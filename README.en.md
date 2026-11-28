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

Since v1.1, `aside-kit` is a dependency-free ESM library that exposes a narrow set of curated parts instead of a flat bundle of scripts. Like `libghostty` or Apple's curated APIs, it does not publish every file inside. It promises 17 small, well-shaped names. The narrow `"exports"` map is the editorial guide: rules for output length, headers, choice buttons and owner checks live in executable functions, not only in prose. Opening a name later is free and closing one is a breaking change, so the map starts narrow.

### Public exports map

Five subpaths plus `package.json`, nothing else. Each subpath points to a thin file that lists its names one by one (no `export *`), not to an implementation file. Opening one more name is a reviewed change: it has to edit the name snapshot in `tests/public-api.test.mjs`.

| Subpath | File | Names |
|---|---|---|
| `aside-kit/slack/output` | `slack/output.mjs` | `composeMessage`, `validateOutput`, `parseHeader`, `formatHeader`, `OUTPUT_LIMITS` |
| `aside-kit/slack/render` | `slack/render.mjs` | `renderMessage`, `renderClosed` |
| `aside-kit/slack/gate` | `slack/gate.mjs` | `createGate`, `verifyTrace`, `isValidResponseUrl`, `HaltedError` |
| `aside-kit/slack/stream` | `slack/stream.mjs` | `streamReply`, `setAgentStatus` |
| `aside-kit/pulse/contract` | `pulse/contract.mjs` | `validateSignal`, `validateSnapshot`, `isStale`, `PULSE_CONTRACT` |
| `aside-kit/package.json` | `package.json` | Metadata |

`exports` protects **package-name imports only**. A path such as `aside-kit/slack/lib/gate.mjs` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`, but a checkout can still import files by relative path. The package is `private` and is not published to npm: inside the repository it uses package self-reference, and other projects use a git dependency or a copy under the same name.

### What is intentionally NOT exported (and why)

What stays closed is the editorial guide.

| Not exported | Why |
|---|---|
| Raw `api()`, `GET_METHODS`, `buildApiRequest` | They would be a way around the editorial rules. The one public path to Slack is `composeMessage` then `renderMessage`. |
| Reusable buttons | Consent is single-use. A button is tied to one ask created by `createGate().ask()`, and after it is used it is refused as `replayed`. |
| `ALLOW_ANY_USER` and the owner helpers that read the environment | The library never reads the environment. `createGate({ ownerId })` admits only the owner it was given. Environment variables belong to the CLI and receiver boundary and are for experiments only. |
| State directory paths (`resolveStateDir`) | Paths are the reference implementation's business, not a contract. You pass `stateDir` to `createGate`. |
| `MiniWebSocket`, `inspectFrameHeader`, the whole receiver | Opening its 44 names would still have left no entry point to start a receiver. When `startReceiver` exists it can be opened. The CLI (`node slack/lib/slack-buttons.mjs`) is unchanged. |
| `loadContracts`, enum constants | The local DB path and port belong to the reference daemon. The contract ships as one frozen `PULSE_CONTRACT`. |
| `autoSplit`, `splitThread`, `rootMax` | Past 450 characters the message fails and a person splits it with `===THREAD===`. A feature that cuts for you, or a limit the environment can loosen, contradicts the guide. |
| `createKillSwitch`, `bindKillSwitch`, `createTraceSink`, `TRACE_GENESIS`, `boundUntrusted` | Halt, trace and single-use checks live behind the one door, `createGate`. A one-liner that lifts a halt (`bindKillSwitch`) cannot be public. |

### 30-second consumer quickstart

`examples/minimal-bot.mjs` is an example of at most 25 lines that imports only three public subpaths. It runs with no network and no tokens.

```bash
node examples/minimal-bot.mjs
```

It opens the door with `createGate`, builds a rule-abiding message with `composeMessage`, adds buttons with `renderMessage`, lets `gate.admit` accept the owner's click, refuses the same click again and a click from someone else, blocks a click after `gate.halt`, and confirms the trace is intact.

```text
owner click: true
same click again: replayed
someone else: not_owner
after halt: halted
trace intact: true
```

### gate: safety primitives for multiple agents, and their honest scope

One `createGate({ ownerId, stateDir })` joins four checks in a fixed order (owner, halted, single-use claim and expiry, trace). Below is what the code really does and what it does not.

- **The owner check is fail-closed.** `createGate` throws without an `ownerId`. A click from anyone else is refused as `not_owner` and traced.
- **Single-use consent is enforced at click time.** Clicks and typed replies go through the same claim (`renameSync` of `posts/<id>.json` into `posts/done/`). The rename is atomic, so when a click and a reply race, only one gets through and the other is refused as `replayed`. A click with no open ask (already spent, or never there) is refused as `replayed` or `unknown` and traced. An ask expires after 24 hours (`expired`). The order is claim, trace, dispatch, screen update.
- **Closing buttons on a typed reply is DM-only.** The manifest subscribes to `message.im` only, so typing a reply to a button post in a channel does not remove its buttons (a click is still single-use). To cover channels you would add the `message.channels` subscription yourself. When a button post was itself a thread reply, open asks in the same thread are still found and closed.
- **The trace catches in-place edits by itself.** `createGate` writes `<stateDir>/trace.jsonl` as JSONL linked by a SHA-256 hash chain. Editing, removing or reordering an entry makes `verifyTrace` name the position, and a field the hash does not cover is rejected. Several processes can write one file: a lock and a re-read from disk keep the chain from forking, and if a crash left a torn last line, the fragment moves to `trace.torn-<time>`, a `trace.recovered` entry is written, and writing continues. Slack bot, user and app-level tokens and `hooks.slack.com/actions|commands/` paths are scrubbed before hashing, and hook results store only a `sha256`, never the body.
- **But a local trace alone cannot catch truncation or a full rewrite.** Whoever can write the state directory (an agent running as the same user) can recompute every hash from the start. Catching that takes an anchor kept outside the file. When the receiver closes a button it stamps the first 12 hex characters of the head hash into Slack's context line (`Selected "..." at 14:02 · trace 3fa9c1d2e4b7`). Pass those 12 characters to `gate.verify({ anchor })` or `verifyTrace(lines, { anchor })` to check that the entry is still in the chain. Under the same user's permissions, a local trace alone cannot be made tamper-proof.
- **The Stop button halts everything, not part of it.** `gate.halt` writes `<stateDir>/halted.json` (`{ reason, channel, thread, at }`) synchronously, aborts the `AbortSignal`, calls `onHalt`, and only then traces (a trace failure cannot keep the halt from happening). A receiver restarts halted, and `post` and `edit` in `slack_cli.py` and the streaming CLI exit with code 3 while the file exists. The optional `ON_HALT_CMD` is a hook with the same shape as `ON_ACTION_CMD` that tells the agent runtime to stop. Resuming is an explicit act: the owner runs `node slack/lib/slack-buttons.mjs resume` and restarts the receiver, and it is traced. The scope is global (a Stop in any thread halts everything). Anyone with the same user's permissions can also delete the file, so this is a safety stop against accidents, not a boundary against a hostile agent.
- **Hook child processes do not inherit `SLACK_APP_TOKEN`.** Only the bot token is passed on.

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

- `npm test` checks Slack payload construction, owner checks, Feature Lab, the Pulse daemon, extension structure, and Native Messaging framing. It also checks the public API (an exact name snapshot of 17 names, blocked internal paths, single-use claims, persistent halt, hash chain), runs `examples/minimal-bot.mjs`, and runs one shared case list through both the Node and the Python rules.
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
