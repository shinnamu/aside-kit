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

- `npm test` checks Slack payload construction, owner checks, Feature Lab, the Pulse daemon, extension structure, and Native Messaging framing.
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

## Roadmap (v1.1)

- Reintroduce experimental Lab plugins 01, 04, and 05 after live Slack workspace verification.
- Evaluate a Letta bridge as a separate experimental feature.
- v1 currently includes only three Lab plugins: `02-streaming-plan`, `03-block-kit-demo`, and `06-slash-commands`.

## License

[MIT](./LICENSE)
