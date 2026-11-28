# aside-kit `slack/`

[Korean README](./README.md)

`slack/` is a dependency-free package for a personal Slack agent control room. It uses only Node.js 18 or newer, bash, and python3. There are no external npm packages. It runs on macOS and Linux, and on Windows inside a bash environment such as Git Bash or WSL.

This package is part of an unofficial community kit and is not affiliated with the Aside team.

## Run the 1-minute verification first

Before creating a Slack app or token, run the local checks. They need neither network access nor tokens.

```bash
node --test slack/tests/*.test.mjs slack/test.mjs
```

From the repository root:

```bash
npm run test:slack
```

## File map

- `slack-app-manifest.yaml`: minimal base Slack app manifest. Enables Socket Mode, Agent view, DM events, and button interactivity.
- `slack-app-manifest.lab.yaml`: experimental Feature Lab manifest that adds the `/lab` and `/routines` slash commands to the base manifest.
- `prompt/slack-output-rules.ko.md`: Korean Slack output rules.
- `prompt/slack-output-rules.md`: English Slack output rules.
- `scripts/slack-post.sh`: posts a stdin body to Slack. `--dry-run` prints the payload without network access.
- `scripts/slack-edit.sh`: edits one of the bot's posts using the same format.
- `scripts/slack_cli.py`: implementation of post/edit/state-dir using only the Python standard library.
- `scripts/slack-feature.mjs`: local CLI for listing and toggling Feature Lab plugins.
- `lib/slack-buttons.mjs`: long-running Socket Mode receiver. Routes buttons, DMs, slash commands, and modal submissions to a command hook or Feature Lab.
- `lib/slack-unbutton.mjs`: removes a button block when the user replies in text instead.
- `lib/slack-stream.mjs`: Slack streaming replies and structured stream chunk helpers.
- `index.mjs`: curated umbrella export of the public primitives.
- `lib/output.mjs`: pure output rules: `**owner / task**` header, 450 character root budget, `===THREAD===` splitting.
- `lib/render.mjs`: pure Block Kit primitives for choice buttons and single-use button removal.
- `lib/gate.mjs`: multiagent safety primitives: response URL allowlist, hash-chained trace, kill switch.
- `lib/owner-check.mjs`: single owner-check implementation.
- `lib/state-dir.mjs`: JavaScript state-directory contract, matching the Python implementation.
- `lab/`: experimental Feature Lab registry and three plugins.

## Create the Slack app

1. Open [Slack app management](https://api.slack.com/apps) and choose **Create New App → From a manifest**.
2. Use `slack-app-manifest.yaml` for the base setup. Use `slack-app-manifest.lab.yaml` if you also want to test Feature Lab slash commands.
3. Install the app to your workspace and copy the Bot User OAuth Token.
4. In **Basic Information → App-Level Tokens**, create a token with `connections:write`.
5. Copy `.env.example` to `.env` and fill it in.

```bash
cp .env.example .env
set -a; . ./.env; set +a
```

Pass tokens through environment variables rather than files or command-line arguments. This package does not read OS keychains.

## Owner checks are fail-closed

The receiver refuses to start without `SLACK_OWNER_ID` by default. Buttons, DMs, slash commands, and modals from anyone else are ignored.

```bash
export SLACK_OWNER_ID=U0123456789
```

For local experiments only, you can explicitly set `ALLOW_ANY_USER=1` to allow every user. Do not use it in a shared workspace.

## Posting and editing

```bash
printf 'Hello. This is the first post.' | ./scripts/slack-post.sh C0123456789
printf 'Thread reply.' | ./scripts/slack-post.sh C0123456789 1712345678.000100
printf 'Edited body.' | ./scripts/slack-edit.sh C0123456789 1712345678.000100
```

Use `--dry-run` to print generated JSON without sending it to Slack:

```bash
printf '1. Do it now\n2. Do it later\nRecommendation: option 2: safer.\n' \
  | ./scripts/slack-post.sh --dry-run C0123456789
```

A line containing `===THREAD===` splits the body into a root post and thread replies. At most five replies are supported.

A root post is limited to 450 visible characters (`SLACK_POST_MAX_ROOT`, default 450; markdown link targets do not count). Over the limit, `slack-post.sh` exits with code 2 and tells you to split with `===THREAD===`. `--dry-run` runs the same check, and `SLACK_POST_ALLOW_LONG=1` skips it for one run.

Start a root post with the line `**owner / task**` followed by a blank line, and end it with `All set.`, `Handed off.` or `Waiting on <target>.` as described in `prompt/slack-output-rules.md`. When `REQUIRE_HEADER=1`, root posts must start with the `**owner / task**` header (the older `owner/desk kind YYYY-MM-DD` shape is still accepted). The default is no header check.

Setting `MENTION='manual approval needed'` mentions the `SLACK_OWNER_ID` user. If `SLACK_OWNER_ID` is missing, mention posts fail so missing notifications are easier to notice.

## Numbered choice buttons

Put `추천은 N번:` or `Recommendation: option N:` immediately below numbered choices to create buttons.

```text
1. Apply now
2. Test in a copy first
Recommendation: option 2: the original stays safe.
```

Start the receiver:

```bash
node lib/slack-buttons.mjs
```

Button clicks and DMs are passed to `ON_ACTION_CMD`. The command can interpolate `{kind}`, `{channel}`, `{ts}`, `{thread}`, `{action}`, `{label}`, and `{prompt}`. The complete event JSON is written to stdin. Without placeholders, the command receives `kind channel ts thread action label` as trailing arguments.

Example:

```bash
export ON_ACTION_CMD='aside session queue SESSION_ID {prompt}'
```

Replace `SESSION_ID` with a real session id. To route to multiple sessions, connect a small wrapper script as `ON_ACTION_CMD`. After a button press, the actions block is removed and the selection time remains as a context line.

If the command hook is missing or fails, the event is appended to `queue.jsonl` in the state directory. Queues larger than 1 MB rotate to `queue.jsonl.1`.

## Streaming replies

```bash
printf 'streaming body' | node lib/slack-stream.mjs D0123456789 1712345678.000100
```

Messages that need actions buttons safely fall back to `chat.postMessage` instead of streaming. When imported as a module, `streamReply` and `streamStructuredChunks` are available directly.

Read-only Web API methods (`conversations.replies`, `conversations.history`, `conversations.info`, `users.info`, `auth.test`) are sent as HTTP GET with query parameters. In a DM thread the CLI ends the stream with the `active` agent session status, and `SLACK_SESSION_TITLE` renames the session. `SLACK_OWNER_ID` is used as the stream recipient in a DM.

## Removing buttons

```bash
printf 'original body' | node lib/slack-unbutton.mjs C0123456789 1712345678.000100 'replied in text'
```

If stdin does not provide the original body, the tool looks for the cached body in the state directory. If no cache exists, it tries `conversations.history`.

The receiver also does this by itself: when you type a reply in the thread of a post that still has buttons, `autoUnbuttonOnReply` removes the stale buttons once, leaves a note such as `Replied in text "..." at 13:55`, and moves the saved post to `posts/done/`.

## Public primitives

Outside code should import the curated subpaths, not the files behind them. `examples/minimal-bot.mjs` in the repository root exercises them offline.

```js
import { validateOutput, splitThread } from "aside-kit/slack/output";
import { renderMessageBlocks, renderUnbuttonedReply } from "aside-kit/slack/render";
import { GET_METHODS, setAgentStatus, streamReply } from "aside-kit/slack/stream";
import { createKillSwitch, createTraceSink, verifyTrace } from "aside-kit/slack/gate";
```

- `output`: `parseHeader`, `formatHeader`, `parseClosing`, `validateOutput`, `splitThread`. `validateOutput` returns `{ ok, errors, warnings, length, max }`. The root budget is 450 visible characters (`SLACK_POST_MAX_ROOT` or `{ maxRoot }`), link targets do not count, `---` rules and dashes are errors, and an over-budget root points to `===THREAD===`. `splitThread` splits on `===THREAD===` and, with `{ autoSplit: true }`, cuts an over-budget root at paragraph boundaries.
- `render`: `extractChoices` finds numbered lines above a `Recommendation: option N:` line. `renderChoiceButtons` and `renderMessageBlocks` build Block Kit. `renderUnbuttonedReply` strips the buttons once when a person answers in text; a second call changes nothing.
- `stream`: `GET_METHODS` are `conversations.replies`, `conversations.history`, `conversations.info`, `users.info` and `auth.test`; `api()` sends them as HTTP GET with query parameters. `setAgentStatus` sets `processing`, `active`, `suspended` or `closed`, renames the session when `title` is given, and falls back to `assistant.threads.setStatus` when the session API is rejected. `streamReply({ sessionStatus: "active", title })` ends a stream in the active state.
- `gate`: fail-closed owner checks, the `isValidResponseUrl` allowlist (`https://hooks.slack.com`), `boundUntrusted`, the hash-chained trace (`createTraceSink`, `verifyTrace`) and `createKillSwitch`. See the root README for the full list.
- `receiver`: the Socket Mode receiver. It no longer adds an `eyes` reaction. Set `SLACK_AGENT_SESSIONS=1` to show progress through the agent session status instead of the assistant thread status.

### Stop button

The receiver listens for the `agent_session_stopped` event. It halts a kill switch, aborts any running `ON_ACTION_CMD` hook through its `AbortSignal`, and refuses every later button or DM action until the receiver restarts. Subscribe your Slack app to that event in its settings; the bundled manifests do not subscribe to it by default. If an actor is present on the event, it must be the owner.

### Trace files

`createTraceSink({ filePath })` appends one JSON line per entry with `seq`, `at`, `event`, `data`, `prevHash` and `hash`. Token-like strings are scrubbed before hashing. `verifyTrace(lines)` returns `{ ok, brokenAt }`. To also catch removal of the newest entries, keep `sink.head()` somewhere else and pass it as `{ anchor }`.

## State directory

The JavaScript and Python implementations use the same rule:

1. `SLACK_BUTTONS_STATE_DIR`
2. `XDG_STATE_HOME/aside-kit-slack`
3. `LOCALAPPDATA/aside-kit-slack`
4. `~/.local/state/aside-kit-slack`

Print the resolved value with:

```bash
python3 scripts/slack_cli.py state-dir
```

## Feature Lab

Feature Lab is experimental. v1 includes only three plugins:

- `streaming-plan`: plan/task update chunks, source chips, and feedback buttons
- `block-kit-demo`: layout/table blocks, modal, select menu, and datepicker
- `slash-commands`: status, toggles, panel, and demo execution through `/lab` and `/routines`

Local CLI:

```bash
node scripts/slack-feature.mjs ls --json
node scripts/slack-feature.mjs on streaming-plan
node scripts/slack-feature.mjs off streaming-plan
node scripts/slack-feature.mjs toggle streaming-plan
```

The config file is `features.json` in the state directory by default. Override it with `ASIDE_SLACK_FEATURES_CONFIG` or `SLACK_FEATURES_CONFIG`.

To receive Lab events in the receiver, set the following and use an app created from `slack-app-manifest.lab.yaml`:

```bash
export ASIDE_SLACK_LAB=1
```

`/routines` is a compatibility alias for `/lab`. Slash commands cannot be invoked inside a thread.

## Three-split bot icons and Aside dark theme

[`assets/icons/`](../assets/icons/) in the repository root provides three ready-to-upload SVGs for workspace and bot profiles:

- `browser.svg`: outer circle (`Browser` / harness)
- `routines.svg`: tilted ellipse (`Routines` bot)
- `agent.svg`: X-shaped four-point star (`Agent` bot)

To match the Aside dark tone in Slack Desktop (Preferences → Themes → Create a custom theme), paste this four-color string (`#0069A8` gives 5.86:1 contrast with white text for WCAG AA; Slack custom themes apply per user on desktop only, while workspace name and bot icons carry over to mobile):

```text
#171717,#0069A8,#00C950,#FB2C36
```

## Verification scope

The self-tests cover manifests, output rules, shell syntax, dry-run payloads, hook arguments and stdin, the WebSocket 4 MB limit, reconnect backoff, queue rotation, fail-closed owner behavior, JavaScript/Python state-path parity, Feature Lab core and plugins, and the Feature Lab CLI.
