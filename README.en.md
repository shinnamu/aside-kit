# aside-kit

[한국어 README](./README.ko.md) · [Introduction page (shinnamuext.com/aside-kit)](https://shinnamuext.com/aside-kit/)

![aside-kit hero](./assets/github-hero.png)

`aside-kit` is a dependency-free open parts kit for a local working environment centered on the Aside Browser. It uses only Node.js 20 or newer and bash, with no external npm packages.

This repository is an unofficial community kit, not an official package made or endorsed by the Aside team. It is not affiliated with or endorsed by the Aside team.

The Aside name and mark belong to their respective owners. The MIT license applies only to the code and documents in this repository.

The product name facing outward is `aside-kit` alone. `order/`, `pulse/`, and `panel/` are the three axes inside it.

## Why it exists

Tools are extensions of people, and a curriculum you can graduate from. `aside-kit` did not start from a technical spec. It started from the lacks a designer-engineer without a computer science degree felt using Aside every day. There was no way to see what state an agent was in, and no way to open the Mac while away.

So instead of waiting for official features, I built tools that route around. The browser extension surfaces state as a dot on the toolbar, and Slack becomes the screen you command from your hand. These parts show the hidden system structure in a form people can read. Once the structure is in your hands, you can detach the parts and move on.

## Three axes: order, pulse, panel

| Axis | Boundary (what it owns) | Inside |
|---|---|---|
| `order/` | The single source of rules: directives, editorial rules, the executable output contract, and precedents | `rules.md`, `output.md` (en/ko), `output.mjs`, `output-cases.json`, `precedents/` |
| `pulse/` | Invisible local wiring: the 1-bit contract, the daemon, the Native Messaging host, the installer | `contract.mjs` and `contract/`, `daemon/`, `host.mjs`, `install.sh` |
| `panel/` | Every human-facing surface | `extension/` (browser toolbar and popup), `slack/` (the 4-app Slack control panel) |

The three-role model is unchanged. Browser (outer ring) is the harness people and agents share, and `panel/extension/` plus `pulse/` show the Awake state and whether anything is running as a 1-bit dot. Routines (tilted ellipse) are the repeating orbit that runs on its own along the time axis, read through `/routines` in `panel/slack/`. Agent (center star) is judgment and conversation exchanged directly with the person, and `panel/slack/` connects automatic numbered choice buttons, long answers split into threads, and streaming.

Each axis works on its own. `panel/slack/` is an OS-agnostic Slack control panel, while `pulse/` and `panel/extension/` are local state parts that run only on macOS with the Aside Browser.

## Selective exposure: the library as an editorial guide

`aside-kit` is not a bundle of scripts but a dependency-free ESM library that exposes only a narrow selection of parts. Like `libghostty` or Apple's curated APIs, it does not open every file inside; it promises only 20 small polished names. This narrow `"exports"` map is the editorial guide. Rules like output length, the header, choice buttons, and the owner check live not only in documents but in functions that run. Opening later is free and closing is a breaking change, so the start is narrow.

### The public exports map

Only six subpaths plus `package.json`. Opening one name is a reviewed change that has to edit the name snapshot in `tests/public-api.test.mjs`.

| Subpath | File | Exported names |
|---|---|---|
| `aside-kit/order/output` | `order/output.mjs` | `composeMessage`, `validateOutput`, `parseHeader`, `formatHeader`, `isComposedMessage`, `OUTPUT_LIMITS` |
| `aside-kit/pulse/contract` | `pulse/contract.mjs` | `validateSignal`, `validateSnapshot`, `isStale`, `PULSE_CONTRACT` |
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
| State directory resolution (`resolveStateDir`) | The path is the reference implementation's affair, not a contract. `stateDir` is passed to `createGate` as an argument. |
| `MiniWebSocket`, `inspectFrameHeader`, the whole receiver | Opening the names would still leave no entry point to start a receiver. When one exists it can be opened. Run the receiver with `node panel/slack/receiver.mjs`. |
| `loadContracts`, enum constants | Local DB paths and ports are the reference daemon's affair. The contract is exposed as the single frozen `PULSE_CONTRACT`. |
| `THREAD_MARKER`, `parseClosing`, `splitThread`, `extractChoices` | Thread splitting and choice extraction are read through the single return value of `validateOutput` (`root`, `replies`, `header`, `closing`, `choices`). |
| `autoSplit`, `rootMax` | Over 450 characters the post fails and a person splits it with `===THREAD===`. A feature that cuts for you and a limit loosened by environment variable contradict the editorial guidance. |
| `streamStructuredChunks`, `taskUpdateChunk`, `feedbackButtonsBlock`, `buildTableBlock`, `buildLayoutBlock`, `createRegistry` | Raw chunk streaming and the card internals stay closed. Plan streaming goes through `streamPlan` alone, which requires the gate and a composed message. |
| `createKillSwitch`, `bindKillSwitch`, `createTraceSink`, `TRACE_GENESIS`, `boundUntrusted` | Halt, trace and single-use checks sit behind the single `createGate` sentence. The one line that would bypass the halt (`bindKillSwitch`) cannot be public. |

### The 30-second consumer check

`examples/minimal-bot.mjs` is an example of 25 lines or fewer that imports only three public subpaths. It runs without a network or tokens.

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
- **Unbuttoning on a typed reply is scoped to DMs.** The manifest subscribes only to `message.im`, so a typed reply to a button post in a channel does not collect the buttons automatically (clicks are still single-use). To cover channel posts, add a `message.channels` subscription yourself. When a button post was itself a thread reply, a reply in the same thread still finds the open ask.
- **The trace catches in-place edits by itself.** `createGate` writes JSONL chained with SHA-256 hashes to `<stateDir>/trace.jsonl`. Edit, delete or reorder an entry and `verifyTrace` tells you the position, and it also rejects entries carrying fields the hash does not cover. Several processes writing the same file cannot split the chain, thanks to locking and re-reading from disk; if the writer dies mid-line and only the last line is broken, the fragment is moved aside to `trace.torn-<time>`, a `trace.recovered` entry is left, and writing continues. Slack bot, user and app-level tokens and `hooks.slack.com/actions|commands/` paths are masked before hashing, and hook results keep only a `sha256` instead of the body.
- **But a local trace alone cannot catch truncation and wholesale rewriting.** Anyone who can write the state directory (an agent running as the same user) can recompute the hashes from scratch. To catch that, compare against an anchor kept outside the file. When the receiver closes a button, it stamps the first 12 characters of the head hash into the Slack context line (`Selected "..." at 14:02 · trace 3fa9c1d2e4b7`). Pass those 12 characters to `gate.verify({ anchor })` or `verifyTrace(lines, { anchor })` to confirm the entry is still in the chain. Under the same user's permissions there is no way to make a local-only trace tamper-proof.
- **The Stop button halts everything, not part of it.** `gate.halt` writes `<stateDir>/halted.json` (`{ reason, channel, thread, at }`) synchronously, aborts the `AbortSignal`, calls `onHalt`, and only then traces (a trace failure cannot keep the halt from happening). A receiver restarts halted, and `post`, `edit` and `stream` in `panel/slack/cli/slack.mjs` exit with code 3 while the file exists. The optional `ON_HALT_CMD` is a hook with the same shape as `ON_ACTION_CMD` that tells the agent runtime to stop. Resuming is an explicit act: the owner runs `node panel/slack/receiver.mjs resume` and restarts the receiver, and it is traced. The scope is global (a Stop in any thread halts everything). Anyone with the same user's permissions can also delete the file, so this is a safety stop against accidents, not a boundary against a hostile agent.
- **Hook child processes do not inherit `SLACK_APP_TOKEN`.** Only the bot token remains.

## Surface gallery: Slack control panel & Pulse

Every asset below is captured from the live local setup and included in [`assets/`](./assets/).

| Surface | Preview | What it shows |
|---|---|---|
| Overview hero | ![aside-kit hero](./assets/github-hero.png) | `order/` output contract, `panel/slack/` buttons, `pulse/` 1-bit status dot, and macOS `NSPanel` |
| Pulse toolbar dot | ![aside-kit pulse demo](./assets/pulse-demo.gif) | Browser toolbar 1-bit status dot and macOS `NSPanel` popover toggle |
| Slack Apps home (`/routines`) | ![Slack Routines Home](./assets/slack-apps-home-real.jpg) | Live Pulse awake/power state alongside active and paused routines |
| Slack thread & gate | ![Slack thread and buttons](./assets/slack-thread.png) | Numbered choice buttons (`Submit` / `Cancel` or `1.` / `2.`) with automatic thread split |
| Mobile Slack (Light) | ![Mobile Slack Home Light](./assets/slack-home-real.jpg) | iPhone Slack home with `Agent`, `Browser`, and `Routines` apps |
| Mobile Slack (Dark) | ![Mobile Slack Home Dark](./assets/slack-dark-real.jpg) | Dark-mode mobile control panel with workspace and channel layout |
| Before 4-app split | ![Before 4-app split](./assets/slack-before-real.jpg) | Earlier single-app Slack home before splitting `Agent`, `Browser`, and `Routines` |

## Packages

| Package | Supported environments | What it does | Docs |
|---|---|---|---|
| [`panel/slack/`](./panel/slack/) | macOS, Linux, Windows (WSL / Git Bash) | 4 Slack app manifests and icons, the output-rules enforcement CLI, automatic numbered choice buttons, the Socket Mode receiver, streaming replies, the `/routines` card | [`panel/slack/README.en.md`](./panel/slack/README.en.md) |
| [`pulse/`](./pulse/) + [`panel/extension/`](./panel/extension/) | macOS + Aside Browser only | Browser toolbar state dot, Awake/Sleep toggle, loopback daemon and Native Messaging host | [`pulse/README.en.md`](./pulse/README.en.md) |

## Run the one-minute verification first

Before creating Slack tokens or installing launchd, run the verification that changes neither the network nor system settings.

```bash
npm test
npm run check:privacy
npm run check:syntax
# macOS only:
pulse/install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

- `npm test` checks the output rules (`test:order`), the Pulse daemon and extension structure (`test:pulse`), and Slack payload construction, owner checks and cards (`test:panel`). It also checks the public API (an exact name snapshot of 20 names, blocked internal paths, single-use claims, persistent halt, hash chain), runs `examples/minimal-bot.mjs`, and checks that the CLI and the library agree on every case in `order/output-cases.json` (`test:public`).
- `--dry-run` prints what the Native Messaging host manifest and the launchd plist would contain without writing them.
- There are no external npm dependencies, so everything runs without `npm install`.

## Quick start

### Slack control panel: `panel/slack/`

1. First run the local verification with `npm run test:panel`.
2. In the Slack app management page, create an app from a manifest in `panel/slack/apps/` (one of the four, such as `agent.yaml`).
3. Install it to the workspace and issue a Bot User OAuth Token and an App-Level Token with `connections:write`.
4. Copy `panel/slack/.env.example` to `panel/slack/.env`, fill in the values, and run the receiver.

```bash
cd panel/slack
cp .env.example .env
set -a; . ./.env; set +a
node receiver.mjs
```

See [`panel/slack/README.md`](./panel/slack/README.md) and [`panel/slack/README.en.md`](./panel/slack/README.en.md) for details.

### Aside status display: `pulse/` and `panel/extension/`

![aside-kit pulse demo](./assets/pulse-demo.gif)

1. First run `npm run test:pulse` and the install dry-run.
2. In the Aside Browser extension management page, enable developer mode and load `panel/extension/` as an unpacked extension.
3. Register the Native Messaging host with the generated 32-character extension ID.
4. Run the local daemon.

```bash
cd pulse
./install.sh --ext-id <32-character extension id>
node daemon/server.mjs
```

See [`pulse/README.md`](./pulse/README.md) and [`pulse/README.en.md`](./pulse/README.en.md) for details and caveats about reading the local DB.

## Roadmap

- v2.0 reorganized the kit into the three axes (`order/`, `pulse/`, `panel/`), removed Python so `order/output.mjs` is the single source of rules, turned cards into always-on built-in parts (`createCards`), and re-stamped the public surface at 20 names.
- [shinnamu/aside-letta-brain](https://github.com/shinnamu/aside-letta-brain): Isolated-inbox MCP bridge connecting Aside Browser to Letta and Are.na taste curation.
- [shinnamu/discord-agent-mcp](https://github.com/shinnamu/discord-agent-mcp): Lean Discord MCP server for Poke and Aside agents.

## License

[MIT](./LICENSE)
