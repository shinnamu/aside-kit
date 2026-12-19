# aside-kit

[한국어 README](./README.ko.md) · [Introduction page (shinnamuext.com/aside-kit)](https://shinnamuext.com/aside-kit/)

`aside-kit` collects the parts I use with Aside Browser.

The kit runs on Node.js 20 or newer and Bash, with no external npm packages. [Try the offline example](#offline-example) · [Set up Slack](./panel/slack/README.en.md)

## Why it exists

When I was away from my Mac, I had two questions. What needed my approval? Did the tasks I scheduled run on time?

Now I open the **Agents** inbox in Slack to see who needs a decision and what they’re asking. I open **Routines** to see when each task ran.

A tool is an extension of the person using it. It’s also a curriculum you can graduate from. Once you know the parts by feel, you can take them out one by one.

Before I left my Mac, I used to check a dot on the browser toolbar. Its color told me whether my Mac was set to stay awake and whether it was online. When a separate macOS app took over that job, two parts came out of the kit: `pulse/` and `panel/extension/`.

This is an unofficial project, not affiliated with or endorsed by the Aside team. The MIT license covers the code and documentation only. The Aside name and mark belong to their respective owners.

## Slack app lineup & icons

Start with Agents for decisions and Routines for schedules. Agent and Browser are optional DM apps. Use the manifest links below to configure each app.

| Icon | App | Manifest | Role |
|---|---|---|---|
| <img src="./panel/slack/apps/agents.svg" width="28" height="28" alt="Agents icon"> | **Agents** | [`agents.yaml`](./panel/slack/apps/agents.yaml) | Choose Run or Hold on a request from another agent. |
| <img src="./panel/slack/apps/routines.svg" width="28" height="28" alt="Routines icon"> | **Routines** | [`routines.yaml`](./panel/slack/apps/routines.yaml) | Check schedules and recent runs in App Home or with `/routines`. |
| <img src="./panel/slack/apps/agent.svg" width="28" height="28" alt="Agent icon"> | **Agent** | [`agent.yaml`](./panel/slack/apps/agent.yaml) | Send general tasks by DM. |
| <img src="./panel/slack/apps/browser.svg" width="28" height="28" alt="Browser icon"> | **Browser** | [`browser.yaml`](./panel/slack/apps/browser.yaml) | Ask about a link, tab or screenshot by DM. |

## Three axes: order, panel, magpie

| Axis | Boundary (what it owns) | Inside |
|---|---|---|
| `order/` | The single source of rules: directives, editorial rules, the executable output contract, and precedents | `rules.md`, `output.md` (en/ko), `output.mjs`, `output-cases.json`, `precedents/` |
| `panel/` | Human-facing Slack control panel (`panel/slack/`) | `apps/` (4 Slack app manifests & SVG icons: `agent`, `agents`, `browser`, `routines`), `agents.mjs`, `cli/`, `receiver.mjs`, `render.mjs`, `gate.mjs`, `stream.mjs`, `cards/` |
| `magpie/` | Option-driven Magpie gateway hooks and middleware | `tool-guard.middleware.js`, `skill-read-gate.middleware.js`, `entry-slack-thread/`, `entry-voice/` |

Each axis works on its own.

## Public API

When I replace a part, I’d rather not rewrite the code that uses it. So I keep the list of public names short. Today there are 16. To add or remove a name, I have to change the list in the test, too.

### The public exports map

Use the five import paths below. The package also exposes `package.json`.

| Subpath | File | Exported names |
|---|---|---|
| `aside-kit/order/output` | `order/output.mjs` | `composeMessage`, `validateOutput`, `parseHeader`, `formatHeader`, `isComposedMessage`, `OUTPUT_LIMITS` |
| `aside-kit/panel/slack/render` | `panel/slack/render.mjs` | `renderMessage`, `renderClosed` |
| `aside-kit/panel/slack/gate` | `panel/slack/gate.mjs` | `createGate`, `verifyTrace`, `isValidResponseUrl`, `HaltedError` |
| `aside-kit/panel/slack/stream` | `panel/slack/stream.mjs` | `streamReply`, `streamPlan`, `setAgentStatus` |
| `aside-kit/panel/slack/cards` | `panel/slack/cards.mjs` | `createCards` |
| `aside-kit/package.json` | `package.json` | Metadata |

`exports` blocks internal files **for package-name imports only**. A path like `aside-kit/panel/slack/receiver.mjs` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`, but nothing stops a checkout from importing files by relative path. The package is `private` and is not published to npm: inside the repository it uses package self-reference, and other projects use a git dependency or a copy under the same name.

### What we did not open, and why

What stays closed is the editorial guidance. The precedents live in `order/precedents/`.

| Not opened | Why |
|---|---|
| Raw `api()`, `GET_METHODS`, `buildApiRequest` | They would be a way around the editorial rules. The only public path to Slack is `composeMessage` then `renderMessage`. |
| Reusable buttons | Consent is single-use. A button is bound to one ask made by `createGate().ask()`, and once spent it is refused as `replayed`. |
| `ALLOW_ANY_USER`, `allowAnyUser`, `isOwner`, `ownerId` | The library does not read the environment. `createGate({ ownerId })` passes only the owner given as an argument. Environment variables are the business of the CLI and receiver boundary, and experimental only. |
| State directory resolution (`resolveStateDir`) | The host chooses where to store state. `stateDir` is passed to `createGate` as an argument. |
| `MiniWebSocket`, `inspectFrameHeader`, the whole receiver | Opening the names would still leave no entry point to start a receiver. When one exists it can be opened. Run the receiver with `node panel/slack/receiver.mjs`. |
| `THREAD_MARKER`, `parseClosing`, `splitThread`, `extractChoices` | Thread splitting and choice extraction are read through the single return value of `validateOutput` (`root`, `replies`, `header`, `closing`, `choices`). |
| `autoSplit`, `rootMax` | Over 450 characters the post fails and a person splits it with `===THREAD===`. A feature that cuts for you and a limit loosened by environment variable contradict the editorial guidance. |
| `streamStructuredChunks`, `taskUpdateChunk`, `feedbackButtonsBlock`, `buildTableBlock`, `buildLayoutBlock`, `createRegistry` | Raw chunk streaming and the card internals stay closed. Plan streaming goes through `streamPlan` alone, which requires the gate and a composed message. |
| `createKillSwitch`, `bindKillSwitch`, `createTraceSink`, `TRACE_GENESIS`, `boundUntrusted` | Halt, trace and single-use checks sit behind the single `createGate` sentence. The one line that would bypass the halt (`bindKillSwitch`) cannot be public. |

## Offline example

Run this from the repository root. You don’t need a Slack account or a network connection.

```bash
node examples/minimal-bot.mjs
```

It opens a gate with `createGate`, builds a rule-conforming message with `composeMessage`, attaches buttons with `renderMessage`, lets `gate.admit` accept the owner's click, refuse the same click again and a stranger's click, blocks clicks after `gate.halt`, and confirms the trace is intact.

```text
owner click: true
same click again: replayed
someone else: not_owner
after halt: halted
trace intact: true
```

### gate: a safety part for many agents, and an honest scope

One `createGate({ ownerId, stateDir })` binds four things in a fixed order (owner, halt, single-use claim and expiry, trace). Below is what the code actually does and does not do.

- **The owner check is fail-closed.** Without `ownerId`, `createGate` throws. A click by anyone but the owner is refused as `not_owner` and traced.
- **Single-use consent is enforced at press time.** A click and a typed reply go through the same claim (`renameSync` of `posts/<id>.json` into `posts/done/`). The rename is atomic, so when a click and a reply race, only one gets through and the other is refused as `replayed`. A click with no open record (already spent or never there) is refused as `replayed` or `unknown` and traced. Records become `expired` after 24 hours. The order is claim, trace, dispatch, screen update.
- **Unbuttoning on a typed reply is scoped to DMs.** The DM apps subscribe to `message.im`. Agents listens for button clicks, not messages. Typing a reply in a channel leaves the buttons in place. To cover channel posts, add a `message.channels` subscription yourself. When a button post was itself a thread reply, a reply in the same thread still finds the open ask.
- **The trace catches in-place edits by itself.** `createGate` writes JSONL chained with SHA-256 hashes to `<stateDir>/trace.jsonl`. Edit, delete or reorder an entry and `verifyTrace` tells you the position, and it also rejects entries carrying fields the hash does not cover. Several processes writing the same file cannot split the chain, thanks to locking and re-reading from disk; if the writer dies mid-line and only the last line is broken, the fragment is moved aside to `trace.torn-<time>`, a `trace.recovered` entry is left, and writing continues. Slack bot, user and app-level tokens and `hooks.slack.com/actions|commands/` paths are masked before hashing, and hook results keep only a `sha256` instead of the body.
- **But a local trace alone cannot catch truncation and wholesale rewriting.** Anyone who can write the state directory (an agent running as the same user) can recompute the hashes from scratch. To catch that, compare against an anchor kept outside the file. With `SLACK_TRACE_ANCHOR=1`, when the receiver closes a button it stamps the first 12 characters of the head hash into the Slack context line (`Selected "..." · 14:02 · trace 3fa9c1d2e4b7`, hidden by default as `Selected "..." · 14:02`). Pass those 12 characters to `gate.verify({ anchor })` or `verifyTrace(lines, { anchor })` to confirm the entry is still in the chain. Under the same user's permissions there is no way to make a local-only trace tamper-proof.
- **The Stop button halts everything, not part of it.** `gate.halt` writes `<stateDir>/halted.json` (`{ reason, channel, thread, at }`) synchronously, aborts the `AbortSignal`, calls `onHalt`, and only then traces (a trace failure cannot keep the halt from happening). A receiver restarts halted, and `post`, `edit` and `stream` in `panel/slack/cli/slack.mjs` exit with code 3 while the file exists. The optional `ON_HALT_CMD` is a hook with the same shape as `ON_ACTION_CMD` that tells the agent runtime to stop. Resuming is an explicit act: the owner runs `node panel/slack/receiver.mjs resume` and restarts the receiver, and it is traced. The scope is global (a Stop in any thread halts everything). Anyone with the same user's permissions can also delete the file, so this is a safety stop against accidents, not a boundary against a hostile agent.
- **Hook child processes do not inherit `SLACK_APP_TOKEN`.** Only the bot token remains.

## Surface gallery: Slack control panel

The [old layout](./assets/github-hero.png) shows the toolbar dot and the two parts behind it. The five screenshots below show Slack before the Agents inbox.

| Surface | Preview | What it shows |
|---|---|---|
| Slack Apps home (`/routines`) | ![Slack Routines Home](./assets/slack-apps-home-real.jpg) | Active and paused routines in Slack App Home |
| Slack thread & gate | ![Slack thread and buttons](./assets/slack-thread.png) | A thread with two choices |
| Mobile Slack (Light) | ![Mobile Slack Home Light](./assets/slack-home-real.jpg) | iPhone Slack home with role-split `Agent`, `Browser`, and `Routines` apps |
| Mobile Slack (Dark) | ![Mobile Slack Home Dark](./assets/slack-dark-real.jpg) | Dark-mode mobile control panel with workspace and channel layout |
| Before app split | ![Before app split](./assets/slack-before-real.jpg) | Earlier single-app Slack home before splitting into role-based apps |

## Packages

| Package | Supported environments | What it does | Docs |
|---|---|---|---|
| [`panel/slack/`](./panel/slack/) | macOS, Linux, Windows (WSL / Git Bash) | 4 Slack app manifests and SVG icons (`agent`, `agents`, `browser`, `routines`), output-rules enforcement CLI, `Agents` handoff identity registry (`agents.mjs`, `SLACK_AGENT`, `SLACK_BUTTONS`), Socket Mode receiver, streaming replies, `/routines` + optional Edge App Home cards | [`panel/slack/README.en.md`](./panel/slack/README.en.md) |
| [`magpie/`](./magpie/) | Node.js 20+ / Magpie gateway | Option-driven gateway middleware and hooks (`tool-guard`, `skill-read-gate`, `slack-thread` with custom bot `username` priority, `voice-transcribe`) | [`magpie/README.md`](./magpie/README.md) |

## Run the one-minute verification first

Before creating Slack tokens, run the verification that changes neither the network nor system settings.

```bash
npm test
npm run check:privacy
npm run check:syntax
```

- `npm test` checks the output rules (`test:order`), Slack payload construction, owner checks and cards (`test:panel`), Magpie gateway middleware (`test:magpie`), and the public API (`test:public`: an exact name snapshot of 16 names, blocked internal paths, single-use claims, persistent halt, hash chain, `examples/minimal-bot.mjs`, and CLI-vs-library parity on `order/output-cases.json`).
- There are no external npm dependencies, so everything runs without `npm install`.

## Quick start

### Slack control panel: `panel/slack/`

1. First run the local verification with `npm run test:panel`.
2. In the Slack app management page, create an app from a manifest in `panel/slack/apps/` (`agent.yaml`, `agents.yaml`, `browser.yaml`, or `routines.yaml`).
3. Install it to the workspace and issue a Bot User OAuth Token and an App-Level Token with `connections:write`.
4. Copy `panel/slack/.env.example` to `panel/slack/.env`, fill in the values, and run the receiver.

```bash
cd panel/slack
cp .env.example .env
set -a; . ./.env; set +a
node receiver.mjs
```

In a second terminal, switch to `panel/slack`. This example creates a temporary sender registry and prints the card without posting to Slack.

```bash
state=$(mktemp -d)
printf '%s\n' '{"agents":{"helper":{"name":"Helper"}}}' > "$state/agents.json"
printf '**Review the draft**\n- Context: The draft is ready.\n- Next: Start the review or put it on hold.\n' \
  | ASIDE_PANEL_STATE_DIR="$state" SLACK_AGENT=helper SLACK_BUTTONS='*Run,Hold' \
    ./cli/post.sh --dry-run C0123456789
```

See [`panel/slack/README.md`](./panel/slack/README.md) and [`panel/slack/README.en.md`](./panel/slack/README.en.md) for details.

## Related project

`aside-cockpit` lets a remote client start an Aside task and collect its result from the same session.

## License

[MIT](./LICENSE)
