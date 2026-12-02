# aside-kit `pulse/`

[한국어 README](./README.md)

macOS + Aside Browser only.

`pulse/` (internal name Pulse) is an internal part of `aside-kit`: a local piece that shows, as a small status dot in the browser toolbar, whether this Mac is being kept awake for Aside work. The popup also offers the local Aside routine list and an Awake/Sleep toggle. The human-facing surface (the browser extension) lives in `panel/extension/`; this folder is the invisible wiring (contract, daemon, host, installer).

This package is an unofficial community kit, not an official package made or supported by the Aside team. It is not affiliated with or endorsed by the Aside team.

## Layout

- `contract.mjs`: the shared contract as code, exported as `aside-kit/pulse/contract`. No Node builtin imports at all.
- `contract/`: shared identifiers (`identity.json`), the part catalog (`parts.json`), the schema document (`schema.md`)
- `daemon/`: the loopback Node.js daemon bound only to `127.0.0.1:24719`. `daemon/sessions.mjs`'s `createSessions` is the single place that reads session states (idle/working/blocked).
- `host.mjs`: a Node.js Native Messaging host.
- `daemon/macos.swift`: a single-file optional macOS helper. On macOS, `install.sh` compiles it only to `$STATE_DIR/pulse-macos` when `swiftc` exists; the binary is never committed. Without `swiftc`, or on non-macOS, Pulse uses the clean Node fallback.
- `install.sh`: the Native Messaging manifest installer. It writes a small launcher that uses the Node executable found at install time.
- `../panel/extension/`: the unpacked Manifest V3 browser extension.

Requirements: macOS, Node.js 20 or newer, Aside Browser. No external npm dependencies.

## One-minute verification before installing

Run the local verification before installing a launchd plist or actually registering the Native Messaging host. Run from the repository root.

```bash
npm run test:pulse
pulse/install.sh --ext-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --dry-run
```

`--dry-run` prints the launcher, Native Messaging manifest and launchd plist it would create, without writing any files.

## Installation

1. Open the extension management page in Aside Browser.
2. Turn on developer mode.
3. Choose **Load unpacked** and pick the `panel/extension/` directory.
4. Copy the generated 32-character extension ID.
5. Install the Native Messaging host manifest.

```bash
./install.sh --ext-id <32_character_extension_ID>
```

6. Run the local daemon.

```bash
node daemon/server.mjs
```

Keep the daemon running while you use the extension. `install.sh` also generates a `com.asidepulse.daemon.plist` in this directory that uses the same Node executable. Review its contents yourself before registering it with launchd.

The toolbar dot is a filled 8pt circle: red for Pulse unreachable or Aside Daemon stopped, gray for Sleep, orange for offline or low-battery warning, and green for normal Awake. The popup shows `Keep Mac awake`, power, Personal Hotspot, routines, and settings, and the switch follows the real Mac awake state.

### Extension user slots

`panel/extension/custom.css` and `panel/extension/custom.js` are the user slots opened for hand-editing. They load after the core files, and after every render an `aside-pulse:render` event is dispatched on `window` so user code can reapply itself. These two files are the only ones that may carry comments.

## Awake/Sleep behavior and power display

The default driver covers the full macOS power stack.

- Awake: when the passwordless sudoers rule is installed, Pulse runs `sudo -n /usr/bin/pmset -a disablesleep 1` and starts `/usr/bin/caffeinate -d`. This keeps the system awake even with the lid closed while preventing idle display sleep and the screensaver. Without that rule it falls back to `/usr/bin/caffeinate -di`, and the popup honestly scopes the state to `While the lid is open`.
- Sleep: Pulse runs `sudo -n /usr/bin/pmset -a disablesleep 0`, terminates only the recorded package-managed caffeinate PID, and restores brightness if it was dimmed. It never mutates the user's `displaysleep` value or Lock Screen password settings.
- The optional `pulse-macos` helper respects the user's `displaysleep` minutes from `pmset -g custom` and dims only brightness after that idle boundary. Manual screen locks (`Ctrl+Cmd+Q`, power button, Hot Corner) cannot be blocked by macOS assertions.
- Battery auto-sleep uses exact boundaries. At 20%, Pulse shows `Sleeping soon` at 25% or below and automatically transitions to Sleep at 20% or below. With `Off`, it never auto-sleeps and shows `Low battery` only at 5% or below. On AC power the warning clears immediately.
- Status reads `/usr/bin/pmset -g`, `/usr/bin/pmset -g batt`, the package-managed caffeinate process, the standalone `Aside Daemon` process, and internet reachability.
- The Power row shows AC power (`Plugged in · 80%` or `Fully charged`) or battery charge (`Battery 68%`).
- `slackConnected` is a local heuristic and does not call the Slack API; it can differ from the real Slack connection state.

The sudoers rule strictly allows only `/usr/bin/pmset -a disablesleep 0` and `/usr/bin/pmset -a disablesleep 1`:

```bash
./install.sh --install-power
./install.sh --uninstall
```

`--uninstall` restores `pmset -a disablesleep 0` and removes installed artifacts.

To delegate control to another executable:

```bash
export ASIDE_AWAKE_CMD=/path/to/executable
```

It is invoked as `<executable> awake` or `<executable> sleep`.

## Agent session state (1 bit, states only)

The `agent_working` mode reads session directories. Set `ASIDE_PULSE_SESSION_DIRS` to a path-delimiter-separated list of directories; it reads only the `state` field (`idle`/`working`/`blocked`) from `<dir>/*.json` and `<dir>/*/status.json` in each. Files older than 3 minutes, unreadable or broken files, and unknown states are ignored. Aggregation: blocked wins over working, working over idle. The return is exactly `{ state, counts: { idle, working, blocked } }`. No ids, titles, tool names, paths or previews ever ride along. The signal is states, not content.

## Routines and the local Aside DB caveat

Routine data is read from the local file `~/.aside/u/0/state.db` with a command of this form:

```bash
sqlite3 -readonly -json
```

The read is local and read-only, but it is an unofficial method that uses Aside's internal SQLite schema, not a public API. If Aside changes its internal DB schema this can break without notice. Routine names and prompts are your own local data, so they are not masked inside the popup.

For tests, `ASIDE_PULSE_ROUTINES_DB` overrides the database path. Slack links are attached only when the routine prompt already contains a Slack archive URL or `ASIDE_SLACK_WORKSPACE_URL` is set.

## CLI and Native Messaging

The host can also be run directly.

```bash
node host.mjs status
node host.mjs routines
node host.mjs awake
node host.mjs awake awake
node host.mjs awake sleep
```

With no arguments it speaks the browser Native Messaging protocol: a 4-byte little-endian length header followed by UTF-8 JSON. It proxies to the daemon when possible and falls back to local measurement and control when the daemon is absent. The host applies `isStale` before returning a snapshot, so a stale snapshot comes back unlit (unknown) rather than lit.

Useful environment variables:

- `ASIDE_PULSE_STATE_DIR`: state directory override
- `ASIDE_PULSE_SESSION_DIRS`: directories to read session states from (path-delimiter separated)
- `ASIDE_PULSE_DAEMON_PORT`: daemon port override
- `ASIDE_PULSE_ROUTINES_DB`: routines database path override
- `ASIDE_PULSE_NO_DAEMON=1`: makes the native host use only the local fallback
- `ASIDE_PULSE_DIMMED_PATH`: optional `dimmed.json` path override
- `ASIDE_AWAKE_CMD`: custom Awake/Sleep executable

## The 1-bit contract for other UIs

The signal is exactly 1 bit. `lit` is a boolean, and each mode (`aside_awake`, `agent_working`) has one option each for lit or unlit. A tray icon, a status bar, a web page, a Chrome extension or a worker can all show the same signal. `pulse/contract.mjs` has no Node builtin imports at all and its value is the frozen constant `PULSE_CONTRACT`, so a browser can load it directly.

```js
import { validateSignal, validateSnapshot, isStale } from "aside-kit/pulse/contract";

const snapshot = await (await fetch("http://127.0.0.1:24719/v1/snapshot", { headers: { authorization: `Bearer ${token}` } })).json();
const { ok, errors } = validateSnapshot(snapshot);
const showLit = snapshot.lit && !isStale(snapshot);   // stale means unknown, not lit
```

It comes in two layers.

- `validateSignal(signal)` looks only at the core fields (`ok`, `mode`, `lit`, `headline`, `measuredAt`, `options`, optional `measuredAtMs`). Unknown keys are allowed, so another implementation can speak the contract without inventing macOS facts (`pmset`, bundle IDs).
- `validateSnapshot(snapshot)` adds the reference daemon's fields (`facts`, `identity`, `awake`, `parts` and so on) to `validateSignal` and validates the `GET /v1/snapshot` body. Unknown keys are allowed here too.

Both return `{ ok, errors: [{ path, message }] }` and never throw on invalid values. Every snapshot the daemon publishes passes `validateSnapshot`, and a test confirms it.

`measuredAt` is a dateless `HH:MM`, so it cannot tell yesterday's "lit" from a just-measured "lit". That is why the daemon adds epoch-millisecond `measuredAtMs` to the snapshot (an added field, so existing consumers do not break), and `isStale(snapshot, { now, maxAgeMs })` (default 120000 ms) answers stale when `measuredAtMs` is missing, too old or in the future. Adding "unknown" to one bit is the honest contract.

`loadContracts` and the enum constants are not public. The local DB path, port and state folder are the reference daemon's affairs, not the contract. Tests check that `PULSE_CONTRACT` matches `identity.json` and `parts.json`, and that the example snapshot in `schema.md` passes validation, so docs and code cannot drift apart silently.

## Verification

```bash
npm run test:pulse
```

The self tests check the extension manifest and assets, daemon behavior, session state reading, native-message framing, proxy/fallback round trips, shell syntax, install dry-run and real-install fixtures, and the absence of personal information and local absolute paths.
