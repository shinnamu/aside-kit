#!/usr/bin/env python3
"""Unified Slack posting/editing CLI for aside-kit-slack.

The implementation intentionally uses only the Python standard library. The bash
entry points in this directory are thin wrappers around the post and edit
subcommands implemented here.
"""

import json
import os
import pathlib
import re
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request

POST_USAGE = """usage: slack-post.sh [--dry-run] <channel> [thread_ts] < body.md

Environment:
  SLACK_BOT_TOKEN       required unless --dry-run
  SLACK_OWNER_ID        required only when MENTION is set
  MENTION               mention reason for a root post
  REQUIRE_HEADER=1      require the line-1 **owner / task** header on root posts
  REQUIRE_CLOSING=1     require a lone closing line: All set. | Handed off. | Waiting on <target>.
  SLACK_POST_MAX_ROOT   root post limit in visible characters (default 450)
  SLACK_POST_ALLOW_LONG=1  skip the root limit for one run
  ON_POST_CMD           optional hook receiving JSON on stdin after a successful post
  (exit 3)              nothing is sent while <state dir>/halted.json exists (the Stop button was pressed)
  SLACK_SAVE_TODO_CMD   optional hook for successful root posts with MENTION
"""

EDIT_USAGE = """usage: slack-edit.sh [--dry-run] <channel> <ts> < body.md

Environment:
  SLACK_BOT_TOKEN       required unless --dry-run
  SLACK_OWNER_ID        required only when MENTION is set
  MENTION               mention reason
  REQUIRE_HEADER=1      require the line-1 **owner / task** header
  REQUIRE_CLOSING=1     require a lone closing line: All set. | Handed off. | Waiting on <target>.
  (exit 3)              nothing is sent while <state dir>/halted.json exists (the Stop button was pressed)
  ON_EDIT_CMD           optional hook receiving JSON on stdin after a successful edit
"""

GENERAL_USAGE = """usage: slack_cli.py <post|edit|state-dir> [arguments]

Use scripts/slack-post.sh or scripts/slack-edit.sh for the public CLI.
"""

RECOMMENDATION_PATTERNS = [
    re.compile(r"^\**추천은\s*(\d+)번"),
    re.compile(r"^\**recommend(?:ed|ation)?\s*:?\s*(?:option\s*)?(\d+)\b\s*:?", re.IGNORECASE),
]
THREAD_SPLIT_RE = re.compile(r"(?m)^\s*===THREAD===\s*$")
DEFAULT_ROOT_MAX = 450
MAX_CHOICES = 5
MAX_REPLIES = 5
ASK_TTL_MS = 24 * 60 * 60 * 1000
MARKDOWN_LINK_RE = re.compile(r"\[([^\]]*)\]\([^)]*\)")
SESSION_HEADER_RE = re.compile(r"^\*\*[a-z][a-z0-9_.-]*(?:/[a-z0-9_.-]+)?\s+/\s+[^*\n]{2,40}\*\*$")


def fail(tool, message):
    sys.stderr.write(f"{tool}: {message}\n")
    sys.exit(2)


def usage_or_fail(tool, usage, argv, minimum, maximum):
    dry_run = False
    positional = []
    for arg in argv:
        if arg == "--help":
            sys.stdout.write(usage)
            sys.exit(0)
        if arg == "--dry-run" and not positional:
            dry_run = True
            continue
        if arg.startswith("--"):
            fail(tool, f"unknown option: {arg}")
        positional.append(arg)
    if not (minimum <= len(positional) <= maximum):
        sys.stderr.write(usage)
        sys.exit(2)
    return dry_run, positional


def recommendation_number(line):
    for pattern in RECOMMENDATION_PATTERNS:
        match = pattern.match(line.strip())
        if match:
            return int(match.group(1))
    return None


def buttons(text, tool):
    lines = text.split("\n")
    rec_index = next((i for i, line in enumerate(lines) if recommendation_number(line) is not None), None)
    if rec_index is None:
        return None
    recommended = recommendation_number(lines[rec_index])
    found = []
    for line in reversed(lines[:rec_index]):
        stripped = line.strip()
        if not stripped:
            continue
        match = re.match(r"^(\d+)\.\s+\S", stripped)
        if not match:
            break
        found.append((int(match.group(1)), stripped))
    found.reverse()
    if not found or found[0][0] != 1:
        return None
    if len(found) < 2:
        fail(tool, "button choices need at least two numbered lines; put each choice on its own line")
    if len(found) > MAX_CHOICES:
        fail(tool, f"button choices allow at most {MAX_CHOICES} numbered lines (found {len(found)})")
    elements = []
    for number, label in found:
        button = {
            "type": "button",
            "action_id": f"choice_{number}",
            "text": {"type": "plain_text", "text": label if len(label) <= 75 else label[:74] + "…"},
            "value": label[:2000],
        }
        if number == recommended:
            button["style"] = "primary"
        elements.append(button)
    return {"type": "actions", "block_id": "choices", "elements": elements}


def clean_text(raw):
    return re.sub(r"(```[\s\S]*?```|`[^`]*`)|\\n", lambda m: m.group(1) if m.group(1) else "\n", raw).strip()


def check_common(text, tool):
    no_code = re.sub(r"```[\s\S]*?```|`[^`]*`", "", text)
    if "—" in no_code or "–" in no_code:
        fail(tool, "em dashes and en dashes are not allowed; use commas or colons instead")
    if re.search(r"(?m)^#{1,6}\s", no_code):
        fail(tool, "markdown # headings are not allowed in Slack posts; use one bold label line instead")
    if re.search(r"(?m)^---+\s*$", no_code):
        fail(tool, "--- horizontal rules are not allowed in Slack posts; use a blank line or ===THREAD===")
    if re.search(r"(?m)^1\.\s+[^/\n]+/\s*2\.\s+", no_code):
        fail(tool, "numbered choices must not be packed onto one slash-separated line")
    if re.search(r"\*\*[^*\n]*`\*\*|\*\*`[^`\n]*\*\*", text):
        fail(tool, "bold markers overlap backticks and break Slack markdown; keep labels plain")
    previous_numbered = False
    for line in text.split("\n"):
        stripped = line.strip()
        match = re.match(r"^(\d+)\.\s+\S", stripped)
        if match:
            if not previous_numbered and int(match.group(1)) != 1:
                fail(tool, f"numbered lists must start at 1 ({stripped[:30]})")
            previous_numbered = True
        elif stripped:
            previous_numbered = False


def root_max():
    raw = os.environ.get("SLACK_POST_MAX_ROOT", "").strip()
    try:
        value = int(raw)
    except ValueError:
        return DEFAULT_ROOT_MAX
    return value if value > 0 else DEFAULT_ROOT_MAX


def visible_length(text):
    """Characters a reader sees: markdown link targets are hidden, only the link name counts."""
    return len(MARKDOWN_LINK_RE.sub(r"\1", text).strip())


def check_root_length(text, tool):
    if os.environ.get("SLACK_POST_ALLOW_LONG") == "1":
        return
    limit = root_max()
    length = visible_length(text)
    if length > limit:
        fail(tool, f"root post is {length} characters, over the {limit} limit (SLACK_POST_MAX_ROOT); keep the root short and put details after a ===THREAD=== line")


def check_header(text, tool):
    nonempty = [line.strip() for line in text.split("\n") if line.strip()]
    if nonempty and SESSION_HEADER_RE.match(nonempty[0]):
        return
    fail(tool, "first line must be **owner / task** (REQUIRE_HEADER=1)")


CLOSING_WAITING_RE = re.compile(r"^Waiting on(?: (.+?))?\.$")


def has_closing(text):
    """A lone last line after a blank line: All set. | Handed off. | Waiting on <target>."""
    lines = text.rstrip().split("\n")
    last = len(lines) - 1
    if last < 0:
        return False
    if last > 0 and lines[last - 1].strip() != "":
        return False
    line = lines[last].strip()
    return line in ("All set.", "Handed off.") or bool(CLOSING_WAITING_RE.match(line))


def check_closing(text, tool):
    if os.environ.get("REQUIRE_CLOSING") == "1" and not has_closing(text):
        fail(tool, "end with a lone line: All set. | Handed off. | Waiting on <target>. (REQUIRE_CLOSING=1)")


def build_payload(channel, thread, raw, is_root, tool, enforce_root_limit=False):
    text = clean_text(raw)
    if not text:
        fail(tool, "message body is empty")
    if is_root:
        lines = text.split("\n")
        if len(lines) > 1 and lines[1].strip():
            lines.insert(1, "")
            text = "\n".join(lines)
        if os.environ.get("REQUIRE_HEADER") == "1":
            check_header(text, tool)
    check_common(text, tool)
    if is_root and enforce_root_limit:
        check_root_length(text, tool)
    blocks = [{"type": "markdown", "text": text}]
    action_block = buttons(text, tool)
    mention_reason = os.environ.get("MENTION", "").strip() if is_root else ""
    owner = os.environ.get("SLACK_OWNER_ID", "").strip()
    if mention_reason and not owner:
        fail(tool, "SLACK_OWNER_ID is required when MENTION is set")
    if action_block:
        blocks.append(action_block)
    mention = f"<@{owner}>" if mention_reason else ""
    if mention:
        blocks.append({"type": "context", "block_id": "mention", "elements": [{"type": "mrkdwn", "text": f"{mention} {mention_reason}"}]})
    payload = {"channel": channel, "text": ((mention + " ") if mention else "") + text, "blocks": blocks}
    if thread:
        payload["thread_ts"] = thread
    return payload, text


def state_dir():
    override = os.environ.get("SLACK_BUTTONS_STATE_DIR", "").strip()
    if override:
        return pathlib.Path(override)
    xdg = os.environ.get("XDG_STATE_HOME", "").strip()
    if xdg:
        return pathlib.Path(xdg) / "aside-kit-slack"
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        return pathlib.Path(local_app_data) / "aside-kit-slack"
    return pathlib.Path.home() / ".local" / "state" / "aside-kit-slack"


def ensure_state_dir(path=None):
    target = path or state_dir()
    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(target, 0o700)
    return target


def halt_reason():
    """Return the reason when the Stop button left a halt latch in the state dir, else None."""
    latch = state_dir() / "halted.json"
    if not latch.exists():
        return None
    try:
        data = json.loads(latch.read_text(encoding="utf-8"))
        return str(data.get("reason") or "halted") if isinstance(data, dict) else "halted"
    except Exception:
        return "unreadable halt latch"


def exit_if_halted(tool):
    reason = halt_reason()
    if reason is not None:
        sys.stderr.write(f"{tool}: halted: {reason}; nothing was sent. The owner must resume (node slack/lib/slack-buttons.mjs resume) first.\n")
        sys.exit(3)


def tag_ask(payload):
    """Give the buttons of a payload a fresh ask id (block_id choices:<id>); return the id or None."""
    for block in payload.get("blocks", []):
        if block.get("type") == "actions":
            ask_id = secrets.token_hex(8)
            block["block_id"] = f"choices:{ask_id}"
            return ask_id
    return None


def request_json(method, token, payload):
    request = urllib.request.Request(
        f"https://slack.com/api/{method}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            raw = response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", "replace")
    except Exception as error:
        return {"ok": False, "error": str(error)}
    try:
        return json.loads(raw)
    except Exception:
        return {"ok": False, "error": "non_json_response", "raw": raw[:500]}


def split_thread_parts(raw_body):
    sections = []
    current = []
    in_fence = False
    split_seen = False
    for line in raw_body.replace("\r\n", "\n").split("\n"):
        if re.match(r"^\s*```", line):
            in_fence = not in_fence
            current.append(line)
            continue
        if not in_fence and re.match(r"^[ \t]*===THREAD===[ \t]*$", line):
            split_seen = True
            sections.append("\n".join(current))
            current = []
            continue
        current.append(line)
    sections.append("\n".join(current))
    return split_seen, [part.strip() for part in sections if part.strip()]


def run_hook(command, detail):
    if not command or not command.strip():
        return
    env = dict(os.environ)
    for key in ("SLACK_APP_TOKEN", "TRACE_KEY", "SLACK_TRACE_KEY"):
        env.pop(key, None)
    try:
        subprocess.run(
            ["bash", "-c", command],
            input=json.dumps(detail, ensure_ascii=False),
            text=True,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
    except Exception:
        pass


def save_ask(ask_id, channel, ts, thread_ts, text):
    """Register the single-use ask record for a posted message: posts/<askId>.json, written atomically."""
    try:
        posts = ensure_state_dir() / "posts"
        posts.mkdir(parents=True, exist_ok=True)
        now_ms = int(time.time() * 1000)
        record = {"v": 1, "id": ask_id, "channel": channel, "ts": ts, "thread_ts": thread_ts or ts,
                  "createdAt": now_ms, "expiresAt": now_ms + ASK_TTL_MS, "text": text}
        target = posts / f"{ask_id}.json"
        temp = posts / f"{ask_id}.json.{os.getpid()}.tmp"
        temp.write_text(json.dumps(record, ensure_ascii=False) + "\n", encoding="utf-8")
        os.chmod(temp, 0o600)
        os.replace(temp, target)
    except Exception:
        pass


def supersede_asks(channel, ts):
    """An edit replaces the buttons of a message, so its older open asks are spent. Returns their thread_ts."""
    previous = ""
    try:
        posts = state_dir() / "posts"
        done = posts / "done"
        for path in posts.glob("*.json"):
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            if record.get("channel") == channel and record.get("ts") == ts:
                done.mkdir(parents=True, exist_ok=True)
                os.replace(path, done / path.name)
                previous = record.get("thread_ts") or previous
    except Exception:
        pass
    return previous


def post_command(argv):
    tool = "slack-post"
    dry_run, positional = usage_or_fail(tool, POST_USAGE, argv, 1, 2)
    channel = positional[0]
    thread = positional[1] if len(positional) > 1 else ""
    raw_body = sys.stdin.read()

    split_seen, split_parts = (split_thread_parts(raw_body) if not thread else (False, []))
    if not thread and split_seen:
        parts = split_parts
        if not parts:
            fail(tool, "message body is empty")
        if len(parts) - 1 > MAX_REPLIES:
            fail(tool, f"a thread post can contain at most {MAX_REPLIES} replies")
        root_payload, root_text = build_payload(channel, "", parts[0], True, tool, enforce_root_limit=True)
        built = [build_payload(channel, "__ROOT_TS__", part, False, tool) for part in parts[1:]]
        replies = [payload for payload, _ in built]
        reply_texts = [text for _, text in built]
        last_text = reply_texts[-1] if reply_texts else root_text
    else:
        root_payload, root_text = build_payload(channel, thread, raw_body, not thread, tool, enforce_root_limit=not thread)
        replies = []
        reply_texts = []
        last_text = root_text
    check_closing(last_text, tool)
    root_payload["unfurl_links"] = False
    root_payload["unfurl_media"] = False
    root_ask = tag_ask(root_payload)
    reply_asks = [tag_ask(reply) for reply in replies]

    document = {"root": root_payload, "root_body": root_text, "replies": replies}
    if dry_run:
        print(json.dumps(document, ensure_ascii=False))
        return 0

    exit_if_halted(tool)
    token = os.environ.get("SLACK_BOT_TOKEN", "").strip()
    if not token:
        fail(tool, "SLACK_BOT_TOKEN is required")

    reply_failed = False
    root_response = request_json("chat.postMessage", token, root_payload)
    if root_response.get("ok") and root_response.get("ts"):
        for index, reply in enumerate(replies, 1):
            reply["thread_ts"] = root_response["ts"]
            reply_response = request_json("chat.postMessage", token, reply)
            if not reply_response.get("ok"):
                reply_failed = True
                sys.stderr.write(f"slack-post: thread reply {index} failed: {json.dumps(reply_response, ensure_ascii=False)}\n")
            elif reply_asks[index - 1] and reply_response.get("channel") and reply_response.get("ts"):
                save_ask(reply_asks[index - 1], reply_response["channel"], reply_response["ts"], root_response["ts"], reply_texts[index - 1])

    if root_response.get("ok") and root_response.get("channel") and root_response.get("ts"):
        if root_ask:
            save_ask(root_ask, root_response["channel"], root_response["ts"], thread, root_text)
        hook_detail = {"kind": "post", "payload": root_payload, "root_body": root_text, "response": root_response, "mention": bool(os.environ.get("MENTION", "").strip())}
        if hook_detail["mention"]:
            hook_detail["todo"] = {"item_id": root_response["channel"], "item_type": "message", "ts": root_response["ts"], "todo_state": "to_do", "date_due": int(time.time())}
        run_hook(os.environ.get("ON_POST_CMD", ""), hook_detail)
        if hook_detail["mention"] and not thread:
            run_hook(os.environ.get("SLACK_SAVE_TODO_CMD", ""), hook_detail)

    print(json.dumps(root_response, ensure_ascii=False, separators=(",", ":")))
    if reply_failed:
        return 1
    return 0 if root_response.get("ok") else 1


def edit_command(argv):
    tool = "slack-edit"
    dry_run, positional = usage_or_fail(tool, EDIT_USAGE, argv, 2, 2)
    channel, ts = positional
    raw_body = sys.stdin.read()
    payload, text = build_payload(channel, "", raw_body, True, tool)
    payload["ts"] = ts
    check_closing(text, tool)
    ask = tag_ask(payload)

    if dry_run:
        print(json.dumps(payload, ensure_ascii=False))
        return 0

    exit_if_halted(tool)
    token = os.environ.get("SLACK_BOT_TOKEN", "").strip()
    if not token:
        fail(tool, "SLACK_BOT_TOKEN is required")
    response = request_json("chat.update", token, payload)

    if response.get("ok"):
        previous_thread = supersede_asks(channel, ts)
        if ask:
            save_ask(ask, channel, ts, previous_thread, text)
        run_hook(os.environ.get("ON_EDIT_CMD", ""), {"kind": "edit", "payload": payload, "response": response, "mention": bool(os.environ.get("MENTION", "").strip())})

    print(json.dumps(response, ensure_ascii=False, separators=(",", ":")))
    return 0 if response.get("ok") else 1


def main(argv):
    if not argv or argv[0] in {"--help", "-h", "help"}:
        sys.stdout.write(GENERAL_USAGE)
        return 0 if argv else 2
    command, rest = argv[0], argv[1:]
    if command == "post":
        return post_command(rest)
    if command == "edit":
        return edit_command(rest)
    if command == "state-dir":
        if rest:
            sys.stderr.write("usage: slack_cli.py state-dir\n")
            return 2
        print(state_dir())
        return 0
    sys.stderr.write(GENERAL_USAGE)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
