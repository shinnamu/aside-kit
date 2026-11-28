# aside-kit

[Korean README](./README.md) · [Project page (shinnamuext.com/aside-kit)](https://shinnamuext.com/aside-kit/)

![aside-kit hero](./assets/github-hero.png)

`aside-kit` is a dependency-free open parts kit for a local working environment centered on Aside Browser. It uses only Node.js 18 or newer, bash, and python3. There are no external npm packages.

This is an unofficial community kit. It is not created or supported by the Aside team and is not affiliated with or endorsed by them.

The Aside name and marks belong to their respective owners. The MIT license covers this repository's code and documentation only.

The only product name used outside is `aside-kit`. `slack/` (in-slack) and `pulse/` (Pulse) are internal components inside it.

## Why this exists

A tool is an extension of a human, and a curriculum you can graduate from. `aside-kit` did not start from a technical spec. It started from gaps a designer-engineer without a computer science background ran into while using Aside every day: there was no way to see what the agent was doing, and no way to open the Mac while away from it.

So instead of waiting for official features, it builds workaround tools. A browser extension turns state into a dot in the toolbar, and Slack becomes a command surface you hold in your hand. These parts make the hidden structure of the system readable to people. Once the structure feels familiar, you can take a part off and move on.

## Three-role model

| Role | Meaning | Parts in this repository |
|---|---|---|
| Browser | The execution environment with the user's local browser and signed-in state | `pulse/` reads and displays Aside Browser state |
| Routines | Local routines repeatedly run in the browser | `pulse/` lists local routines in the popup |
| Agent | The operating surface for an agent that receives work and reports results | `slack/` connects Slack DMs, buttons, threads, and streaming replies |

The two packages can be used independently. `slack/` is an OS-agnostic Slack control-room package, while `pulse/` is a local status package that only works on macOS with Aside Browser.

## Selective exposure as an editorial guide

Since v1.1, `aside-kit` is a dependency-free ESM library that exposes a narrow set of curated parts instead of a flat bundle of scripts. Like `libghostty` or Apple's curated APIs, it does not publish every file inside. It promises a few small, well-shaped primitives. The narrow `"exports"` map is the editorial guide: rules for output length, headers, choice buttons and owner checks live in executable functions, not only in prose. Node.js blocks every file outside the map with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

### Public exports map

| Subpath | File | What it exposes |
|---|---|---|
| `aside-kit/slack` | `slack/index.mjs` | Umbrella entry that re-exports the parts below |
| `aside-kit/slack/output` | `slack/lib/output.mjs` | `parseHeader`, `formatHeader`, `validateOutput` (450 character root limit, no `---`, over-budget flag), `splitThread` (`===THREAD===`, optional auto-split) |
| `aside-kit/slack/render` | `slack/lib/render.mjs` | `extractChoices`, `renderMessageBlocks`, `renderChoiceButtons`, `renderUnbuttonedReply` (a typed reply consumes the buttons once) |
| `aside-kit/slack/stream` | `slack/lib/slack-stream.mjs` | `GET_METHODS` (read methods use HTTP GET), `api`, `setAgentStatus` (`processing`, `active`, `suspended`, `closed`, rename, fallback), `streamReply` |
| `aside-kit/slack/gate` | `slack/lib/gate.mjs` | Owner checks, `isValidResponseUrl`, `createTraceSink`, `verifyTrace`, `createKillSwitch` |
| `aside-kit/slack/receiver` | `slack/lib/slack-buttons.mjs` | Socket Mode receiver, `autoUnbuttonOnReply`, Stop button kill switch wiring |
| `aside-kit/pulse/contract` | `pulse/lib/contract.mjs` | `validateSnapshot`, `loadContracts` (the 1-bit Pulse contract) |
| `aside-kit/package.json` | `package.json` | Metadata |

Internal files such as `slack/lib/state-dir.mjs` and `pulse/daemon/auth.mjs` are deliberately not exported. The package is `private`, so it is not published to the npm registry. Inside this repository the name resolves through package self-reference. Other projects can use the same name through a git dependency or a copy.

### 30-second consumer quickstart

`examples/minimal-bot.mjs` is an example of at most 35 lines that imports only public subpaths. It runs with no network and no tokens.

```bash
node examples/minimal-bot.mjs
```

It walks through header and 450 character validation, rendering choice buttons, consuming them with a typed reply, a hash-chained trace with tamper detection, and a kill switch that blocks the next call.

```text
header: demo / minimal bot | valid: true | 145/450 chars
buttons: choice_1,choice_2
buttons left after typed reply: 0
second typed reply consumed: false
trace intact: true
trace tampered: false
blocked after halt: ERR_KILL_SWITCH_HALTED aborted=true onHalt=1
```

### gate: safety primitives for multiple agents

- The owner check is fail-closed. Without `SLACK_OWNER_ID`, nobody passes.
- Consent is single-use. Buttons are consumed once, when a person picks one or answers in text, and cannot be reused on the same post (`renderUnbuttonedReply`, `autoUnbuttonOnReply`).
- The trace is tamper-evident. `createTraceSink` writes append-only JSONL linked by a SHA-256 hash chain, and `verifyTrace` reports the position of the first changed entry.
- The Stop button is a kill switch. `createKillSwitch` aborts an `AbortSignal` and blocks later actions, and the receiver wires it to the `agent_session_stopped` event.

## Packages

| Package | Supported environment | What it does | Docs |
|---|---|---|---|
| [`slack/`](./slack/) | macOS, Linux, bash environments on Windows | Slack app manifest, output rules, automatic buttons for numbered choices, Socket Mode receiver, streaming replies, experimental Feature Lab | [`slack/README.en.md`](./slack/README.en.md) |
| [`pulse/`](./pulse/) | macOS + Aside Browser only | Browser toolbar status dot, Awake/Sleep toggle, local Aside routine list, loopback daemon, Native Messaging host | [`pulse/README.en.md`](./pulse/README.en.md) |

## Run the 1-minute verification first

Before creating Slack tokens or installing anything into launchd, run the checks that do not use the network or change system settings:

```bash
npm test
npm run check:privacy
npm run check:syntax
# macOS only:
pulse/install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

- `npm test` checks Slack payload construction, owner checks, Feature Lab, the Pulse daemon, extension structure, and Native Messaging framing. It also checks the public API (self-reference imports, blocked internal paths, hash chain, kill switch) and runs `examples/minimal-bot.mjs`.
- `--dry-run` prints the Native Messaging host manifest and launchd plist without writing them.
- There are no external npm dependencies, so you can run everything without `npm install`.

## Quick start

### Slack control room: `slack/`

1. Run `node --test slack/tests/*.test.mjs slack/test.mjs` first.
2. Create a Slack app from a manifest and use `slack/slack-app-manifest.yaml`.
3. Install it to your workspace, then issue a Bot User OAuth Token and an App-Level Token with `connections:write`.
4. Copy `slack/.env.example` to `slack/.env`, fill it in, and start the receiver.

```bash
cd slack
cp .env.example .env
set -a; . ./.env; set +a
node lib/slack-buttons.mjs
```

See [`slack/README.en.md`](./slack/README.en.md) and [`slack/README.md`](./slack/README.md) for details.

### Aside status display: `pulse/`

![aside-kit pulse demo](./assets/pulse-demo.gif)

1. Run `node pulse/test.mjs` and the install dry-run first.
2. In the Aside Browser extension management page, enable developer mode and load `pulse/extension/` as an unpacked extension.
3. Register the Native Messaging host with the generated 32-letter extension ID.
4. Start the local daemon.

```bash
cd pulse
./install.sh --ext-id <32-letter-extension-id>
node daemon/server.mjs
```

See [`pulse/README.en.md`](./pulse/README.en.md) and [`pulse/README.md`](./pulse/README.md) for details, including the local database read warning.

## Roadmap

- v1.1 added the selective `"exports"` map, `examples/minimal-bot.mjs`, the `gate` safety primitives, and four Slack upgrades (GET reads, automatic button removal on typed replies, the 450 character root limit, the unified first-line header).
- Reintroduce experimental Lab plugins 01, 04, and 05 after live Slack workspace verification.
- Evaluate a Letta bridge as a separate experimental feature.
- Only three Lab plugins ship today: `02-streaming-plan`, `03-block-kit-demo`, and `06-slash-commands`.

## License

[MIT](./LICENSE)
