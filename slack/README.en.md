# aside-kit `slack/`

[Korean README](./README.md)

`slack/` is a dependency-free package for a personal Slack agent control room. It uses only Node.js 20 or newer, bash, and python3. There are no external npm packages. It runs on macOS and Linux, and on Windows inside a bash environment such as Git Bash or WSL.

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
- `manifests/`: minimal-scope Slack manifests split across four role apps (`agent.yaml`, `browser.yaml`, `routines.yaml`, `pulse.yaml`).
- `prompt/slack-output-rules.ko.md`: Korean Slack output rules.
- `prompt/slack-output-rules.md`: English Slack output rules.
- `scripts/slack-post.sh`: posts a stdin body to Slack. `--dry-run` prints the payload without network access.
- `scripts/slack-edit.sh`: edits one of the bot's posts using the same format.
- `scripts/slack_cli.py`: implementation of post/edit/state-dir using only the Python standard library.
- `scripts/slack-feature.mjs`: local CLI for listing and toggling Feature Lab plugins.
- `lib/slack-buttons.mjs`: long-running Socket Mode receiver. Routes buttons, DMs, slash commands, and modal submissions to a command hook or Feature Lab.
- `lib/slack-unbutton.mjs`: removes a button block when the user replies in text instead.
- `lib/slack-stream.mjs`: Slack streaming replies and structured stream chunk helpers.
- `output.mjs`, `render.mjs`, `gate.mjs`, `stream.mjs`: thin files for the public subpaths. They list names one by one and point at `lib/` (no `export *`).
- `lib/output.mjs`: pure output rules. `composeMessage` stamps the `**owner / task**` header and enforces the 450 character root budget and `===THREAD===` splitting.
- `lib/render.mjs`: pure primitives that turn a structured message into Block Kit: buttons and the closed state.
- `lib/gate.mjs`: the one door for multiple agents (`createGate`): owner check, halt latch, single-use claim, a hash-chained trace with a lock and an anchor, and the response URL allowlist.
- `lib/asks.mjs`: single-use ask records (`posts/<id>.json`) and the atomic claim.
- `contracts/output-cases.json`: shared output-rule cases that Node and Python must treat identically.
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

### 4-app split manifests and icons

When splitting the control room into four focused Slack apps instead of one, pair the minimal-scope manifests under `slack/manifests/` with the matching SVG icons in `assets/icons/`.

| App | Manifest | Icon (`../assets/icons/`) | Role summary |
| --- | --- | --- | --- |
| Agent | `manifests/agent.yaml` | `agent.svg` | General and complex DM, Agent Sessions, `agent_session_stopped`, interactivity |
| Browser | `manifests/browser.yaml` | `browser.svg` | URL, tab, and capture DM, Agent Sessions, `agent_session_stopped`, interactivity |
| Routines | `manifests/routines.yaml` | `routines.svg` | Periodic DM reports, Agent Sessions, `agent_session_stopped`, App Home routine list, `/routines` slash command |
| Pulse | `manifests/pulse.yaml` | `pulse.svg` | 1-bit signal App Home only (`messages_tab_enabled: false`, `app_home_opened` only). You publish the Home content yourself with `views.publish` (the receiver only logs the event). |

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

A root post is limited to 450 visible characters (only the CLI can change it, through `SLACK_POST_MAX_ROOT`; the default is 450 and markdown link targets do not count; the library reads no environment variable). Over the limit, `slack-post.sh` exits with code 2 and tells you to split with `===THREAD===`. `--dry-run` runs the same check, and `SLACK_POST_ALLOW_LONG=1` skips it for one run.

Start a root post with the line `**owner / task**` followed by a blank line, and end it with `All set.`, `Handed off.` or `Waiting on <target>.` as described in `prompt/slack-output-rules.md`. When `REQUIRE_HEADER=1`, root posts must start with the `**owner / task**` header, and when `REQUIRE_CLOSING=1` they must end with a closing line. The CLI default for both is no check; the library defaults (`composeMessage`, `validateOutput`) require both. Since v1.1 Node and Python share one rule set, so the older `owner/desk kind YYYY-MM-DD` header shape is no longer accepted. Choices are at most 5, numbered from 1, and backticks inside bold or choices smashed onto one line are errors. While `halted.json` exists (after the Stop button), `post` and `edit` send nothing and exit with code 3.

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

Streaming is thread-only. Without a `<thread_ts>` the CLI exits with code 2 and `streamReply` stops with `ERR_THREAD_REQUIRED`, because a root post must go through the 450 character rule. While `halted.json` exists the CLI exits with code 3.

Messages that need actions buttons safely fall back to `chat.postMessage` instead of streaming. Importing `aside-kit/slack/stream` exposes `streamReply` and `setAgentStatus` directly.

Read-only Web API methods (`conversations.replies`, `conversations.history`, `conversations.info`, `users.info`, `auth.test`) are sent as HTTP GET with query parameters. In a DM thread the CLI ends the stream with the `active` agent session status, and `SLACK_SESSION_TITLE` renames the session. `SLACK_OWNER_ID` is used as the stream recipient in a DM.

## Removing buttons

```bash
printf 'original body' | node lib/slack-unbutton.mjs C0123456789 1712345678.000100 'replied in text'
```

If stdin does not provide the original body, the tool looks for the body in the saved ask record (`posts/<id>.json`) in the state directory. If there is none, it tries `conversations.history`. This CLI also claims the open ask first (moving it to `posts/done/`) before it edits the screen.

The receiver also does this by itself: when you type a reply in the thread of a post that still has buttons, `autoUnbuttonOnReply` first claims the open asks of that thread, traces it, removes the stale buttons, and leaves a note such as `Replied in text "..." at 13:55 · trace 3fa9c1d2e4b7`. The scope is DM (see "Single-use consent and its scope" below).

## Public primitives

Outside code imports the curated subpaths, not the files behind them. `examples/minimal-bot.mjs` in the repository root runs these primitives offline. The full map of 17 names is in the root README.

| Subpath | File | Names |
|---|---|---|
| `aside-kit/slack/output` | `output.mjs` | `composeMessage`, `validateOutput`, `parseHeader`, `formatHeader`, `OUTPUT_LIMITS` |
| `aside-kit/slack/render` | `render.mjs` | `renderMessage`, `renderClosed` |
| `aside-kit/slack/gate` | `gate.mjs` | `createGate`, `verifyTrace`, `isValidResponseUrl`, `HaltedError` |
| `aside-kit/slack/stream` | `stream.mjs` | `streamReply`, `setAgentStatus` |

```js
import { composeMessage } from "aside-kit/slack/output";
import { renderMessage, renderClosed } from "aside-kit/slack/render";
import { createGate, verifyTrace } from "aside-kit/slack/gate";
import { streamReply, setAgentStatus } from "aside-kit/slack/stream";
```

### What is intentionally NOT exported (and why)

| Not exported | Why |
|---|---|
| Raw `api()`, `GET_METHODS` | They would be a way around the editorial rules. The one public path to Slack is `composeMessage` then `renderMessage`. |
| Reusable buttons | Consent is single-use. A spent ask is refused as `replayed`. |
| `ALLOW_ANY_USER` | The library never reads the environment. Environment variables belong to the CLI and receiver boundary, for experiments only. |
| State directory paths | The reference implementation's business. You pass `createGate({ stateDir })` as an argument. |
| `MiniWebSocket` and the receiver | 44 names with no entry point. `startReceiver` can open them when it exists. |
| `autoSplit`, `rootMax` | Past 450 characters a person splits with `===THREAD===`. Cutting for you, or a limit the environment can loosen, contradicts the guide. |

### output and render: the editorial rules are invariants

- `composeMessage({ owner, task, body, choices, recommended, reason, closing, thread })` validates and splits in one step and returns a frozen result, or throws an error whose `.code` looks like `ERR_OUTPUT_<RULE>`. The `**owner / task**` header is stamped from the arguments, and a body that starts with a header-shaped line is rejected (model-written text cannot sign as another agent). The rules: a 450 character root (a constant the environment cannot loosen), no `---`, dashes or `#` headings, 2 to 5 choices numbered from 1 for you, no backticks inside bold and no choices smashed onto one line, and a required header and closing line (`All set.`, `Handed off.`, `Waiting on <target>.`). To drop the header or the closing you must say so by name: `requireHeader: false`, `requireClosing: false`. The one way to say more is `===THREAD===` (at most 5 replies); nothing cuts a long message for you.
- `validateOutput(text, options)` checks raw text (the CLI path). It is strict by default (header and closing required) and returns `{ ok, errors, warnings, length, max }`. The Python `slack_cli.py post --dry-run` uses the same rules, and a test checks that both implementations treat every case in `slack/contracts/output-cases.json` identically.
- `renderMessage(message, { ask })` accepts only what `composeMessage` returned. A raw string or a look-alike object is a `TypeError`. The buttons' `block_id` is `choices:<ask id>`, so a click says which ask it answers.
- `renderClosed(messageOrBlocks, note)` is the single closed-state renderer. `&`, `<` and `>` in `note` are escaped, so `<!channel>` and similar mrkdwn cannot be injected.
- `streamReply` is thread-only. Without a `thread` it stops with `ERR_THREAD_REQUIRED`, because streaming must not be a way around the 450 character rule. `setAgentStatus` sets `processing`, `active`, `suspended` and `closed`, renames the session when given a `title`, and falls back to `assistant.threads.setStatus` when the session API is rejected.

### gate

`createGate({ ownerId, stateDir, onHalt })` joins owner, halted, single-use claim and expiry, and trace in that order behind one door. It reads no environment variable.

- `gate.ask(message, { channel, thread })` registers one ask (`{ id, expiresAt }`), 24 hours by default. After the post exists, `gate.bind(ask, { channel, ts, thread })` tells the gate where it lives so a typed reply can find it.
- `gate.admit(payload)` judges a `block_actions` click and returns `{ ok: true, askId, traceHead }` or `{ ok: false, reason }`, where `reason` is `not_owner`, `halted`, `replayed`, `expired` or `unknown` (no open record). If the trace cannot be written it refuses with `trace_failed` rather than admit an action unrecorded.
- Also `gate.halt(reason, meta)`, `gate.signal`, `gate.isHalted()`, `gate.verify({ anchor })` and `gate.traceHead()`.

### Single-use consent and its scope

On a click the receiver goes **claim, trace, dispatch, screen update**. The claim is a `renameSync` of `posts/<ask id>.json` into `posts/done/`. The rename is atomic, so when a click and a typed reply race, only one gets through; the second fails with `ENOENT` and is refused as `replayed`. A click with no open record is refused and traced. The record holds `thread_ts` and `expiresAt` (24 hours by default), so an approval button from last week is refused as `expired`, and when a button post was itself a thread reply, a typed reply in the same thread still finds the open ask. The Python `slack_cli.py` writes the same record when it posts (`block_id` is `choices:<id>`). An edit (`slack-edit.sh`) marks the message's earlier asks as spent and registers the new one.

The scope is DM. The bundled manifest subscribes to `message.im` only, so closing buttons on a typed reply happens in DMs only. To close a channel post's buttons on a typed reply you would add the `message.channels` subscription yourself (the manifest stays minimal and honest). A click is single-use in channels too. Button posts made before this version have no record, so a click on them is refused as `unknown`.

### Stop button

The receiver listens for `agent_session_stopped`, and both manifests subscribe to it by default. When it arrives, `gate.halt` does the following. If the event has an actor, it must be the owner.

1. It writes `<stateDir>/halted.json` (`{ reason, channel, thread, at }`) synchronously. The receiver starts halted after a restart and says so in its log.
2. It aborts the running hook through the `AbortSignal`. An aborted hook is not queued for retry; it ends as `route: "halted"`.
3. It runs the optional `ON_HALT_CMD`. It uses the same placeholders as `ON_ACTION_CMD` (`{kind}` is `halt`, `{channel}`, `{thread}`, `{label}` is the reason), receives the same stdin JSON, and runs with `SLACK_APP_TOKEN` stripped from its environment. If `ON_ACTION_CMD` is a courier that hands the work over and exits, this hook is what tells the real agent to stop.
4. It traces `halt`. Halting comes first and tracing last, so a trace failure cannot keep the halt from happening.

While halted, `onBlockActions`, `onDirectMessage`, `onSlashCommand` and `onViewSubmission` check the halt at the very top and answer only with a one-line `Halted.` and the `suspended` status, before any status call, `conversations.replies` or Lab plugin. `post` and `edit` in `scripts/slack_cli.py` and the `lib/slack-stream.mjs` CLI (the paths an agent uses to post) end with a `halted` message and exit code 3 when `halted.json` exists (`--dry-run` sends nothing, so it is not blocked).

Resuming is the owner's explicit act: `node lib/slack-buttons.mjs resume` deletes `halted.json` and writes a `resume` entry to the trace, and then the receiver must be restarted. The scope is global (a Stop in any thread halts everything). Anyone with the same user's permissions can also delete the file, so this is a safety stop against accidents, not a boundary against a hostile agent. The Stop event arrives over the Slack socket, so it cannot reach you during a reconnect wait (up to 60 seconds).

Hook child processes do not inherit `SLACK_APP_TOKEN` (or `TRACE_KEY`, `SLACK_TRACE_KEY`). `SLACK_BOT_TOKEN` stays because hooks use it to post replies.

### Trace file

`<stateDir>/trace.jsonl` is a SHA-256 hash-chained JSONL written by the receiver and by `createGate`. An entry has exactly `seq`, `at`, `event`, `data`, `prevHash` and `hash`; any other field makes `verifyTrace` reject it as `unknown_field`. Events are `action.accepted`, `action.rejected` (`not_owner`, `replayed`, `halted`, `expired`), `ask.closed`, `halt`, `resume` and `hook.result` (a `sha256` instead of the body). Every append takes a lock file and re-reads the last line from disk, so the receiver and another process can write one file without forking the chain. If a crash left only the last line torn, the fragment moves to `trace.torn-<time>`, a `trace.recovered` entry is written and writing continues. A break anywhere else is a real tamper signal and stops with `ERR_TRACE_BROKEN`. Slack bot, user and app-level tokens and `hooks.slack.com/actions|commands/` paths are scrubbed before hashing.

What the chain proves is in-place edits, removals and reordering. **Truncating the tail or rewriting the whole file cannot be caught by local hashes alone**, because whoever can write the file can recompute every hash from the start. Catching that takes an anchor kept outside the file. When the receiver closes a button it stamps the first 12 hex characters of the head hash into Slack's context line (`Selected "..." at 14:02 · trace 3fa9c1d2e4b7`). `gate.verify({ anchor: "3fa9c1d2e4b7" })` or `verifyTrace(lines, { anchor })` checks that the entry is still in the chain. Under the same user's permissions, a local trace alone cannot be made tamper-proof.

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
