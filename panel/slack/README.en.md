# aside-kit `panel/slack/`

[한국어 README](./README.md)

`panel/slack/` is a dependency-free parts kit for a personal Slack agent control panel. It uses only Node.js 20 or newer and bash, with no external npm packages. It runs directly on macOS and Linux; on Windows use an environment with bash, such as Git Bash or WSL.

This package is part of an unofficial community kit, not affiliated with the Aside team.

## Run the one-minute verification first

Before creating a Slack app or tokens, run the local verification. No network calls or tokens are needed. Run it from the repository root.

```bash
npm run test:panel
```

## File layout

- `apps/`: minimal-permission Slack manifests (`*.yaml`) and SVG icons (`*.svg`) for the four role-split apps (`agent`, `agents`, `browser`, `routines`).
- `agents.mjs`: resolves `SLACK_AGENT` against `<stateDir>/agents.json` (or `SLACK_AGENTS_CONFIG`) into custom `username`, `icon_url`, and `icon_emoji` for the `Agents` handoff app.
- `cli/slack.mjs`: the post/edit/stream/state-dir implementation. Node standard library only; validation is done by `validateOutput` from `order/output.mjs`.
- `cli/post.sh`, `cli/edit.sh`: thin wrappers that call `slack.mjs`.
- `receiver.mjs`: the long-running Socket Mode receiver. Routes buttons, DMs, slash commands and modal submissions to a command hook or to cards.
- `unbutton.mjs`: collects the button blocks when the user replies in text instead of clicking.
- `stream.mjs`: Slack streaming replies and the `streamPlan` helper.
- `render.mjs`: the pure part that turns structured messages into Block Kit. Button construction and closed-state rendering.
- `gate.mjs`: the single gate for multiple agents (`createGate`). Owner check, halt latch, single-use claim, hash-chained trace with locking and anchors, response URL allowlist.
- `asks.mjs`: single-use ask records (`posts/<id>.json`) and the atomic claim.
- `cards.mjs` and `cards/`: the always-on cards. `plan` (feedback buttons), `table` (table blocks) and `routines` (the `/routines` command) are built in; user cards are added through the `createCards({ cards })` argument.
- `owner.mjs`: the single implementation of the owner check.
- `state-dir.mjs`: the state directory contract.
- `trace.mjs`, `api.mjs`: the hash-chained trace and the Slack Web API transport.

The source of the output rules is not this folder but `order/` at the repository root. `order/output.mjs` stamps the `**owner / task**` header through `composeMessage` and enforces the 450-character root cap and the `===THREAD===` split, and `order/output-cases.json` is the shared case list the CLI and the library must pass identically.

## Creating the Slack app

1. In [Slack app management](https://api.slack.com/apps), choose **Create New App → From a manifest**.
2. Paste one of the role manifests from `apps/`.
3. Install the app to the workspace and copy the Bot User OAuth Token.
4. Under **Basic Information → App-Level Tokens**, create a token with `connections:write`.
5. Copy `.env.example` to `.env` and fill in the values.

```bash
cp .env.example .env
set -a; . ./.env; set +a
```

Pass tokens through environment variables, never directly in files or command-line arguments. This package does not read the OS keychain.

### The four app manifests and icons

| Icon | App | Manifest | Role summary |
| --- | --- | --- | --- |
| <img src="./apps/agent.svg" width="24" height="24" alt="Agent icon"> | Agent | `apps/agent.yaml` | General/compound DMs, Agent Sessions, `agent_session_stopped`, Interactivity |
| <img src="./apps/agents.svg" width="24" height="24" alt="Agents icon"> | Agents | `apps/agents.yaml` | Remote approval and handoff inbox for external agents (`chat:write`, `chat:write.customize`, Socket Mode, Interactivity, `home_tab_enabled: false`) |
| <img src="./apps/browser.svg" width="24" height="24" alt="Browser icon"> | Browser | `apps/browser.yaml` | URL/tab/capture DMs, Agent Sessions, `agent_session_stopped`, Interactivity |
| <img src="./apps/routines.svg" width="24" height="24" alt="Routines icon"> | Routines | `apps/routines.yaml` | Periodic report DMs, Agent Sessions, `agent_session_stopped`, App Home routine list (+ optional read-only Edge section), `/routines [ls\|status]` |

## The owner check is fail-closed

By default the receiver does not start without `SLACK_OWNER_ID`. Buttons, DMs, slash commands and modals from anyone but the configured owner are ignored.

```bash
export SLACK_OWNER_ID=U0123456789
```

To allow every user in a local experiment, set `ALLOW_ANY_USER=1` explicitly. Do not use it in a shared workspace.

## Posting and editing

```bash
printf 'Hello. First post.' | ./cli/post.sh C0123456789
printf 'A thread reply.' | ./cli/post.sh C0123456789 1712345678.000100
printf 'Edited body.' | ./cli/edit.sh C0123456789 1712345678.000100
```

To see the generated JSON without sending to Slack, use `--dry-run`.

```bash
printf '1. Do it now\n2. Do it later\nRecommendation: option 2: it is safer.\n' \
  | ./cli/post.sh --dry-run C0123456789
```

A `===THREAD===` line splits the text: above it becomes the root post, below it the thread replies. At most 5 replies.

A root post is capped at 450 visible characters (a constant; markdown link targets do not count). Over the cap, `post.sh` exits with code 2 and tells you to split with `===THREAD===`. `--dry-run` runs the same check. There is no environment variable that loosens the cap.

A root post starts with one `**owner / task**` line and a blank line, and closes with one of `All set.`, `Handed off.`, `Waiting on <target>.` as written in `order/output.md`. With `REQUIRE_HEADER=1` the root post must start with the `**owner / task**` header; with `REQUIRE_CLOSING=1` the closing line is required. The CLI default for both is unchecked; the library (`composeMessage`, `validateOutput`) requires both by default. At most 5 choices, numbered from 1; backticks inside bold and choices crammed on one line are errors. While `halted.json` exists (after the Stop button), `post` and `edit` send nothing and exit with code 3.

Setting `MENTION='things to approve myself'` mentions the `SLACK_OWNER_ID` user. Without `SLACK_OWNER_ID` a mention post fails, which reduces missed notifications.

## Agents handoff hub (`SLACK_AGENT`, `SLACK_BUTTONS`, `agents.json`)

Agents collects requests in a Slack channel, not in an App Home tab. With `chat:write.customize`, each card can show the sender’s name and icon. A display name is not proof of identity.

Place `agents.json` in the state directory (or point `SLACK_AGENTS_CONFIG` to it) with each agent's `name` (or `username`) and optional `https://` `icon_url` (or `icon_emoji`):

```json
{
  "agents": {
    "helper": {
      "name": "Helper",
      "icon_url": "https://example.com/icons/helper.png"
    }
  }
}
```

Pass `SLACK_AGENT` to select the sender identity, and optionally `SLACK_BUTTONS` (comma-separated string such as `"*Run,Hold"` or a JSON array of 1 to 5 strings / `{ label, primary }` objects; leading `*` marks the primary button) for standalone action buttons without numbered prose choices:

```bash
state=$(mktemp -d)
printf '%s\n' '{"agents":{"helper":{"name":"Helper"}}}' > "$state/agents.json"
printf '**Review the draft**\n- Context: The draft is ready.\n- Next: Start the review or put it on hold.\n' \
  | ASIDE_PANEL_STATE_DIR="$state" SLACK_AGENT=helper SLACK_BUTTONS='*Run,Hold' \
    ./cli/post.sh --dry-run C0123456789
```

This example does not post to Slack. For live use, invite the app to the channel and point the sender and receiver at the same state directory. `Run` and `Hold` are labels. Your `ON_ACTION_CMD` hook decides what each click does.

When hydrating thread context, `magpie/entry-slack-thread/slack-thread.hooks.ts` resolves custom `username` before `bot_profile.name` so each handoff card keeps its real sender identity.

## Numbered choice buttons

Write `추천은 N번:` or `Recommendation: option N:` right below the numbered choices and buttons appear.

```text
1. Apply now
2. Test more in a copy
Recommendation: option 2: the original stays safe.
```

Run the receiver.

```bash
node receiver.mjs
```

Button clicks and DMs are passed to `ON_ACTION_CMD`. Inside the command you can substitute `{kind}`, `{channel}`, `{ts}`, `{thread}`, `{action}`, `{label}`, `{prompt}`, and the full event JSON arrives on stdin. Without placeholders, the arguments `kind channel ts thread action label` are appended to the command.

Example:

```bash
export ON_ACTION_CMD='aside session queue SESSION_ID {prompt}'
```

Replace `SESSION_ID` with a real session id. To route to several sessions, connect a small wrapper script to `ON_ACTION_CMD`. When a button is pressed, the actions block disappears and the press time remains as a context line.

If the command hook is missing or fails, the event is kept in `queue.jsonl` in the state directory. When the queue exceeds 1 MB it rotates to `queue.jsonl.1`.

## Cards and `/routines`

Slash commands, non-`choice_` button actions and modal submissions go to the cards. Cards are always on. The built-in cards are `plan` (the streaming plan's feedback buttons), `table` (table blocks) and `routines`. User cards are passed to `createCards({ cards })` in the shape `{ id, onSlashCommand, onAction, onViewSubmission, onEvent }`. A card that throws is logged and skipped, and every dispatch is refused when the gate is halted or the actor is not the owner.

`/routines ls` and `/routines status` read the local Aside `state.db` in read-only mode to show routines and recent runs. When the database is absent or unreadable they honestly say so.

## Streaming replies

```bash
printf 'streaming body' | node cli/slack.mjs stream D0123456789 1712345678.000100
```

Streams are thread-only. Without `<thread_ts>` the CLI exits with code 2 and `streamReply` stops with `ERR_THREAD_REQUIRED`, because root posts must go through the 450-character rule. While `halted.json` exists the CLI exits with code 3.

A message that needs actions buttons falls back safely to `chat.postMessage` instead of streaming. Import the public path `aside-kit/panel/slack/stream` to use `streamReply`, `streamPlan` and `setAgentStatus` directly. `streamPlan` requires the gate and a message made by `composeMessage`, and streams the plan update, the task update chunks and the feedback buttons.

Read-only Web API methods (`conversations.replies`, `conversations.history`, `conversations.info`, `users.info`, `auth.test`) are sent as HTTP GET with query parameters. In a DM thread the CLI ends the stream in the `active` agent session status, and renames the session when `SLACK_SESSION_TITLE` is set. In DMs, `SLACK_OWNER_ID` is used as the stream recipient.

## Collecting buttons

Without a body on stdin, the body is looked up in the ask record (`posts/<id>.json`) saved in the state directory; failing that, `conversations.history` is tried. This path also claims the open ask first (moved to `posts/done/`) before fixing the screen.

The receiver does this itself too. Reply in text to a thread of a post that still has buttons and `autoUnbuttonOnReply` claims the thread's open ask first, traces it, collects the stale buttons, and leaves a note like `Replied "..." · 13:55` (adding `· trace 3fa9c1d2e4b7` when `SLACK_TRACE_ANCHOR=1`). The scope is DMs (see "single-use consent and its scope" below).

## The public parts

Outside code should import the curated subpaths, not the files behind them. `examples/minimal-bot.mjs` in the repository root runs these parts without a network. The full map of 16 names is in the root README.

| Subpath | Exported names |
|---|---|
| `aside-kit/order/output` | `composeMessage`, `validateOutput`, `parseHeader`, `formatHeader`, `isComposedMessage`, `OUTPUT_LIMITS` |
| `aside-kit/panel/slack/render` | `renderMessage`, `renderClosed` |
| `aside-kit/panel/slack/gate` | `createGate`, `verifyTrace`, `isValidResponseUrl`, `HaltedError` |
| `aside-kit/panel/slack/stream` | `streamReply`, `streamPlan`, `setAgentStatus` |
| `aside-kit/panel/slack/cards` | `createCards` |

```js
import { composeMessage } from "aside-kit/order/output";
import { renderMessage, renderClosed } from "aside-kit/panel/slack/render";
import { createGate, verifyTrace } from "aside-kit/panel/slack/gate";
import { streamReply, setAgentStatus } from "aside-kit/panel/slack/stream";
```

### What we did not open, and why

| Not opened | Why |
|---|---|
| Raw `api()`, `GET_METHODS` | They would be a way around the editorial rules. The only public path to Slack is `composeMessage` then `renderMessage`. |
| Reusable buttons | Consent is single-use. A spent ask is refused as `replayed`. |
| `ALLOW_ANY_USER` | The library does not read the environment. Environment variables are the business of the CLI and receiver boundary, and experimental only. |
| State directory resolution | The reference implementation's affair. Passed as `createGate({ stateDir })`. |
| `MiniWebSocket` and the receiver | Names with no entry point. When one exists they can be opened. |
| `autoSplit`, `rootMax` | Over 450 characters a person splits with `===THREAD===`. Cutting for you or a limit loosened by environment variable contradicts the editorial guidance. |

### output and render: the editorial rules are invariants

- `composeMessage({ owner, task, body, choices, recommended, reason, closing, thread })` validates and splits in one step and returns a frozen result on success; otherwise it throws an error with a `.code` of the form `ERR_OUTPUT_<rule>`. The `**owner / task**` header is stamped from the arguments, so a body starting with a header-shaped line is refused (a model-written text cannot sign as another agent). The rules: 450 characters in the root post (a constant, never loosened by environment variables), no `---`, dashes or `#` headings, 2 to 5 choices numbered from 1, no backticks inside bold, no choices crammed on one line, header and closing line (`All set.`, `Handed off.`, `Waiting on <target>.`) required. To omit the header or the closing, say so by name with `requireHeader: false` or `requireClosing: false`. The way to say more is one `===THREAD===` (at most 5 replies); there is no feature that cuts for you.
- `validateOutput(text, options)` is the path that checks raw text (the CLI path). Strict by default (header and closing required), it returns `{ ok, errors, warnings, length, max }`. The CLI's `post --dry-run` uses the same function, and a test confirms both paths treat every case in `order/output-cases.json` identically.
- `renderMessage(message, { ask })` accepts only what `composeMessage` returned. Raw strings or look-alike objects are `TypeError`s. The button block's `block_id` is `choices:<ask id>`, so a click is attributable to its ask.
- `renderClosed(messageOrBlocks, note)` is the one function that builds the closed state with the buttons collected. `&`, `<` and `>` in `note` are escaped, so mrkdwn like `<!channel>` cannot be injected.
- `streamReply` is thread-only. Without `thread` it stops with `ERR_THREAD_REQUIRED`, because a stream must not become a way around the 450-character rule. `setAgentStatus` sets `processing`, `active`, `suspended` or `closed`, renames the session when a `title` is given, and falls back to `assistant.threads.setStatus` when the session API refuses.

### gate

`createGate({ ownerId, stateDir, onHalt })` binds owner, halt, single-use claim and expiry, and trace in this order in one sentence. It does not read environment variables.

- `gate.ask(message, { channel, thread })` registers one ask (`{ id, expiresAt }`). 24 hours by default. After posting, `gate.bind(ask, { channel, ts, thread })` tells the location so a typed reply can find the ask.
- `gate.admit(payload)` judges a `block_actions` click and returns `{ ok: true, askId, traceHead }` or `{ ok: false, reason }`. `reason` is one of `not_owner`, `halted`, `replayed`, `expired`, `unknown` (no open record). If the trace cannot be written, the action is refused as `trace_failed` rather than allowed untraced.
- `gate.halt(reason, meta)`, `gate.signal`, `gate.isHalted()`, `gate.verify({ anchor })`, `gate.traceHead()` are available.

### Single-use consent and its scope

On a click the receiver goes **claim, trace, dispatch, screen update**. The claim is a `renameSync` of `posts/<ask id>.json` into `posts/done/`; the rename is atomic, so when a click and a typed reply race, only one gets through. The second fails with `ENOENT` and is refused as `replayed`. A click with no open record is refused and traced. The record holds `thread_ts` and `expiresAt` (24 hours by default), so an approval button from last week is refused as `expired`, and when a button post was itself a thread reply, a typed reply in the same thread still finds the open ask. The CLI writes the same record when it posts (`block_id` is `choices:<id>`). An edit (`edit.sh`) marks the message's earlier asks as spent and registers the new one.

The scope is DMs. The bundle manifest subscribes only to `message.im`, so unbuttoning on a typed reply happens only in DMs. To collect buttons on channel posts by typed reply, add a `message.channels` subscription yourself (the manifest stays honestly minimal). The single-use guarantee of clicks is the same in channels. Button posts from before this version have no record, so clicks on them are refused as `unknown`.

### The Stop button

The receiver listens for `agent_session_stopped`. When the event arrives, `gate.halt` does the following. If the event carries an actor, it must be the owner.

1. Writes `<stateDir>/halted.json` (`{ reason, channel, thread, at }`) synchronously. The receiver restarts halted and logs as much.
2. Aborts running hooks through the `AbortSignal`. Aborted hooks end as `route: "halted"` without entering the retry queue.
3. Runs the optional `ON_HALT_CMD`. It uses the same placeholders as `ON_ACTION_CMD` (`{kind}` is `halt`, `{channel}`, `{thread}`, `{label}` the reason), receives the same stdin JSON, and runs without `SLACK_APP_TOKEN` in the environment. If `ON_ACTION_CMD` is the dispatcher that hands work off and exits, this hook is what tells the actual agent to stop.
4. Writes `halt` to the trace. The halt comes first and the trace after, so a trace failure cannot keep the halt from happening.

While halted, `onBlockActions`, `onDirectMessage`, `onSlashCommand` and `onViewSubmission` check the halt at the very top and answer only with a one-line `Halted.` and the `suspended` status, before touching status calls, `conversations.replies` or cards. `post`, `edit` and `stream` in `cli/slack.mjs` (the paths an agent uses to post) end with a `halted` message and exit code 3 while `halted.json` exists (`--dry-run` sends nothing, so it is not blocked).

Resuming is the owner's explicit act: `node receiver.mjs resume` deletes `halted.json` and writes a `resume` entry to the trace, and then the receiver must be restarted. The scope is global (a Stop in any thread halts everything). Anyone with the same user's permissions can also delete the file, so this is a safety stop against accidents, not a boundary against a hostile agent. The Stop event arrives over the Slack socket, so it cannot reach you during a reconnect wait (up to 60 seconds).

Hook child processes do not inherit `SLACK_APP_TOKEN` (nor `TRACE_KEY`, `SLACK_TRACE_KEY`). `SLACK_BOT_TOKEN` remains because hooks use it to post replies.

### The trace file

`<stateDir>/trace.jsonl` is the SHA-256 hash-chained JSONL written by the receiver and `createGate`. Entries carry exactly `seq`, `at`, `event`, `data`, `prevHash`, `hash`; any other field makes `verifyTrace` reject with `unknown_field`. The events recorded are `action.accepted`, `action.rejected` (`not_owner`, `replayed`, `halted`, `expired`), `ask.closed`, `halt`, `resume`, `hook.result` (`sha256` instead of a body). Every write takes the lock file and re-reads the last line from disk, so the receiver and other processes can write the same file without splitting the chain. If the writer dies mid-line and only the last line is broken, the fragment is moved aside to `trace.torn-<time>`, a `trace.recovered` entry is left, and writing continues. A break anywhere else is a real tamper signal and stops with `ERR_TRACE_BROKEN`. Slack bot, user and app-level tokens and `hooks.slack.com/actions|commands/` paths are masked before hashing.

What this chain proves is in-place edits, deletion and reordering. **Truncation of the tail and wholesale rewriting cannot be caught with local hashes alone**, because anyone who can write the file can recompute the hashes from scratch. To catch that, compare against an anchor outside the file. With `SLACK_TRACE_ANCHOR=1`, when the receiver closes a button it stamps the first 12 characters of the head hash into the Slack context line (`Selected "..." · 14:02 · trace 3fa9c1d2e4b7`, hidden by default as `Selected "..." · 14:02`). `gate.verify({ anchor: "3fa9c1d2e4b7" })` or `verifyTrace(lines, { anchor })` confirms the entry is still in the chain. Under the same user's permissions there is no way to make a local-only trace tamper-proof.

## State directory

The precedence is:

1. `ASIDE_PANEL_STATE_DIR`
2. `SLACK_BUTTONS_STATE_DIR` (documented fallback)
3. `XDG_STATE_HOME/aside-kit-slack`
4. `LOCALAPPDATA/aside-kit-slack`
5. `~/.local/state/aside-kit-slack`

The resolved result can be checked with:

```bash
node cli/slack.mjs state-dir
```

## The Aside dark theme

Paste the following 4-color string into the Slack desktop custom theme (Preferences → Themes → Create a custom theme) to match the Aside dark tone (the selection color `#0069A8` meets WCAG AA at a 5.86:1 contrast against white text. Slack custom themes are a desktop personal setting; on the mobile app only the workspace name and bot icons are shared).

```text
#171717,#0069A8,#00C950,#FB2C36
```

## Verification scope

The self tests check the manifests and icons, the output rules, shell script syntax, dry-run payloads, hook arguments and stdin, the WebSocket 4 MB limit, reconnect backoff, queue rotation, fail-closed owner behavior, card dispatch and `/routines`, the CLI's halt latch and single-use ask records, and CLI-vs-library rule agreement (`order/output-cases.json`).
