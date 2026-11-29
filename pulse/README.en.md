# aside-kit `pulse/`

[Korean README](./README.md)

macOS + Aside Browser only.

`pulse/` (internal name: Pulse) is an internal component of `aside-kit`. It shows whether this Mac is being kept awake for Aside work as a small status dot in the browser toolbar. Its popup also shows local Aside routines and an Awake/Sleep toggle.

This package is an unofficial community kit. It is not created or supported by the Aside team and is not affiliated with or endorsed by them.

## Contents

- `extension/`: unpacked Manifest V3 browser extension
- `daemon/`: loopback-only Node.js daemon bound to `127.0.0.1:24719`
- `native-host/aside-pulse-host.mjs`: Node.js Native Messaging host; no Xcode or Swift compile step
- `contracts/`: shared identifiers, endpoints, state files, and part catalog
- `lib/contract.mjs`: the same contract as code, exported as `aside-kit/pulse/contract`
- `install.sh`: Native Messaging manifest installer. It creates a small launcher using the exact Node executable found at install time.

Requirements: macOS, Node.js 20 or newer, and Aside Browser. There are no external npm dependencies.

## Run the 1-minute verification before installing

Before installing a launchd plist or registering the Native Messaging host, run the local checks:

```bash
node test.mjs
./install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

From the repository root:

```bash
npm run test:pulse
pulse/install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

`--dry-run` prints the launcher, Native Messaging manifest, and launchd plist without writing files.

## Install

1. Open the extension management page in Aside Browser.
2. Enable developer mode.
3. Choose **Load unpacked** and select this package's `extension/` directory.
4. Copy the generated 32-letter extension ID.
5. Install the Native Messaging host manifest:

```bash
./install.sh --ext-id <32-letter-extension-id>
```

6. Start the local daemon:

```bash
node daemon/server.mjs
```

Keep the daemon running while using the extension. `install.sh` writes `com.asidepulse.daemon.plist` in this directory using the same resolved Node executable. Review it before registering it with launchd.

The toolbar dot turns green when Aside is running and the Mac is being kept awake. Open the popup to see Status (`Active` / `Active · Dimmed` / `Aside off` / `Sleep`), Mode (`Awake on close` / `Awake while open` / `Sleep`), Power (`Plugged in` / `Battery N% · H:MM`), Routines, and the Awake/Sleep switch.

## Awake/Sleep behavior and power status

The default driver needs no password and does not use sudo:

- Awake: starts `/usr/bin/caffeinate -di` in the background and records its PID in `~/.local/state/aside-pulse/caffeinate.pid`. Because `caffeinate -di` keeps the Mac awake while open rather than with the lid closed, the popup honestly displays `Awake while open`.
- Sleep: terminates only that recorded PID and removes the PID file.
- Status reads `/usr/bin/pmset -g`, `/usr/bin/pmset -g batt`, and the package-managed `caffeinate` process. The popup displays `Awake on close` only when `pmset` reports `SleepDisabled=1`.
- The Power row shows AC power (`Plugged in`) or battery percentage and remaining time (`Battery 65% · 4:31`) measured from `pmset -g batt`.
- Optionally, if a custom workmode helper writes `{"dimmed": true}` to `dimmed.json` in the state directory while awake, Status displays `Active · Dimmed` so battery-idle dimmed state stays distinguishable from sleep.
- The snapshot's `slackConnected` is a local heuristic that never calls the Slack API: it infers the connection from the existence of `~/.aside/u/0/remote-control.json`, so it can differ from the actual Slack connection state.

To delegate control to a custom executable:

```bash
export ASIDE_WORKMODE_CMD=/path/to/executable
```

That executable is called as `<executable> awake` or `<executable> sleep`.

## Local Aside database warning for routines

Routine data is read from the local file `~/.aside/u/0/state.db` using the form:

```bash
sqlite3 -readonly -json
```

This read is local and read-only, but it is unofficial because it relies on Aside's internal SQLite schema rather than a public API. It may break without notice if Aside changes that schema. Routine names and prompts are not redacted inside the popup because they are the user's own local data.

Override the database path with `ASIDE_PULSE_ROUTINES_DB` when testing. Slack links are attached only when a Slack archive URL is already present in the routine prompt or `ASIDE_SLACK_WORKSPACE_URL` is configured.

## CLI and Native Messaging

The host can be used directly:

```bash
node native-host/aside-pulse-host.mjs status
node native-host/aside-pulse-host.mjs routines
node native-host/aside-pulse-host.mjs workmode
node native-host/aside-pulse-host.mjs workmode awake
node native-host/aside-pulse-host.mjs workmode sleep
```

With no arguments it speaks the browser Native Messaging protocol: a 4-byte little-endian length header followed by UTF-8 JSON. It proxies to the daemon when possible and otherwise falls back to direct local measurement and control.

Useful environment variables:

- `ASIDE_PULSE_STATE_DIR`: state directory override
- `ASIDE_PULSE_DAEMON_PORT`: daemon port override
- `ASIDE_PULSE_ROUTINES_DB`: routine database path override
- `ASIDE_PULSE_NO_DAEMON=1`: force the native host to use local fallback
- `ASIDE_PULSE_DIMMED_PATH`: optional `dimmed.json` path override
- `ASIDE_WORKMODE_CMD`: custom Awake/Sleep executable

## The 1-bit contract for other UIs

The signal is exactly one bit: `lit` is a boolean, and each mode (`aside_awake`, `agent_working`) has one lit or unlit option. A tray icon, a status bar, a web page, a Chrome extension or a worker can show the same signal. `pulse/lib/contract.mjs` has no Node built-in import at all and holds its values as the frozen constant `PULSE_CONTRACT`, so a browser can load it directly.

```js
import { validateSignal, validateSnapshot, isStale } from "aside-kit/pulse/contract";

const snapshot = await (await fetch("http://127.0.0.1:24719/v1/snapshot", { headers: { authorization: `Bearer ${token}` } })).json();
const { ok, errors } = validateSnapshot(snapshot);
const showLit = snapshot.lit && !isStale(snapshot);   // stale means unknown, never lit
```

There are two layers.

- `validateSignal(signal)` checks only the core fields (`ok`, `mode`, `lit`, `headline`, `measuredAt`, `options`, and the optional `measuredAtMs`). Unknown keys are allowed, so another implementation can speak the contract without inventing macOS facts (`pmset`, a bundle ID).
- `validateSnapshot(snapshot)` is `validateSignal` plus the reference daemon's fields (`facts`, `identity`, `workmode`, `parts` and so on) for a `GET /v1/snapshot` body. Unknown keys are allowed here too.

Both return `{ ok, errors: [{ path, message }] }` and never throw for a bad value.

`measuredAt` is a date-less `HH:MM`, so it cannot tell yesterday's "lit" from one measured just now. The daemon therefore adds `measuredAtMs`, epoch milliseconds (an additive field, so existing consumers keep working), and `isStale(snapshot, { now, maxAgeMs })` (default 120000 ms) answers stale when `measuredAtMs` is missing, old, or in the future. Adding "unknown" to the one bit is the honest contract.

`loadContracts` and the enum constants are not exported. The local DB path, port and state directory are the reference daemon's business, not part of the contract. Tests check that `PULSE_CONTRACT` equals `identity.json` and `parts.json` and that the example snapshot in `schema.md` passes validation, so the documents and the code cannot drift apart silently.

## Verify

```bash
node test.mjs
```

The self-tests cover the extension manifest and assets, daemon behavior, native-message framing, proxy/fallback round trips, shell syntax, install dry-run and real-install fixtures, and the absence of private identifiers or absolute home-directory paths.
