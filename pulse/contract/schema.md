# Aside Pulse shared contract

`aside-pulse` is a macOS-only local signal package for Aside Browser: a browser extension, a loopback daemon, and a Native Messaging host share this contract.

Aside Pulse is an unofficial community kit. It is not affiliated with, endorsed by, or supported by the Aside team.

## 1. Identity and paths

`contract/identity.json` is the single source of truth:

| key | value | notes |
| --- | --- | --- |
| `displayName` | `"aside-pulse"` | public package name |
| `signalLayer` | `"1-bit"` | display model |
| `bundleId` | `"com.asidepulse.host"` | public identifier |
| `nativeHostName` | `"com.asidepulse.host"` | Native Messaging host name |
| `notifyKey` | `"com.asidepulse.changed"` | Darwin notification key |
| `awakeNotifyKey` | `"com.asidepulse.awake.changed"` | Awake/Sleep notification key |
| `daemonHost` | `"127.0.0.1"` | loopback only |
| `daemonPort` | `24719` | override with `ASIDE_PULSE_DAEMON_PORT` |
| `stateDir` | `"~/.local/state/aside-pulse"` | override with `ASIDE_PULSE_STATE_DIR` |
| `routinesDbPath` | `"~/.aside/u/0/state.db"` | override with `ASIDE_PULSE_ROUTINES_DB` |

### State files

The state directory is created with mode `0700`. State, token, PID, preference, and JSON files written by the daemon are mode `0600`.

- `mode.json`: `{ "mode": "aside_awake", "override": null, "updatedAt": "2026-11-28T00:00:00.000Z" }`
- `daemon.token`: 32-byte random hex token.
- `daemon.json`: active daemon metadata, removed on clean shutdown.
- `caffeinate.pid`: PID of the package-managed `caffeinate` process.
- `awake.json`: last requested Awake/Sleep mode.
- `prefs.json`: `{ "lowBattery": 20, "routineLimit": 3, "showHotspot": true }`.
- `dimmed.json` (optional): `{ "dimmed": true }` while idle display dimming is active.
- `pulse-macos` (optional): locally compiled Swift helper; never committed to the repository.

## 2. Modes and parts

The only signal modes are:

- `aside_awake`: lit when the Mac is being kept awake and the standalone `Aside Daemon` process is running.
- `agent_working`: lit when at least one active local worker is measured.

The part catalog in `contract/parts.json` contains exactly `aside-pulse`, `awake`, and `aside`.

## 3. Authentication

- `GET /health` is unauthenticated.
- Every `/v1/*` endpoint requires `Authorization: Bearer <token>`.
- Token comparison uses `crypto.timingSafeEqual`; failures return `401`.

## 4. HTTP endpoints

### `GET /health`

```json
{
  "ok": true,
  "displayName": "aside-pulse",
  "signalLayer": "1-bit",
  "pid": 12345,
  "port": 24719,
  "uptimeSec": 12
}
```

### `GET /v1/snapshot`

```json
{
  "ok": true,
  "mode": "aside_awake",
  "override": null,
  "lit": true,
  "headline": "Aside is awake",
  "badge": "pmset measured",
  "description": "The Mac stays awake even when closed while Aside is running.",
  "measuredAt": "06:25",
  "measuredAtMs": 1795926300000,
  "theme": "dark",
  "facts": {
    "sleepDisabled": true,
    "pmsetSleepDisabled": true,
    "caffeinateRunning": true,
    "awakeScope": "on_close",
    "displayDimmed": false,
    "power": {
      "source": "ac",
      "percent": 100,
      "state": "charged",
      "remaining": "0:00"
    },
    "asideRunning": true,
    "slackConnected": true,
    "offline": false,
    "lowBatteryWarning": false,
    "autoSlept": false,
    "hotspot": { "state": "none", "name": null },
    "theme": "dark",
    "agentActiveCount": 0,
    "agentLabel": "idle",
    "daemonRunning": true
  },
  "prefs": { "lowBattery": 20, "routineLimit": 3, "showHotspot": true },
  "options": [
    { "id": "aside_awake", "label": "Aside awake", "value": "on", "lit": true },
    { "id": "agent_working", "label": "Agents working", "value": "idle", "lit": false }
  ],
  "identity": {
    "displayName": "aside-pulse",
    "signalLayer": "1-bit",
    "bundleId": "com.asidepulse.host"
  },
  "awake": {
    "mode": "awake",
    "awakeScope": "on_close",
    "sleepDisabled": true,
    "pmsetSleepDisabled": true,
    "caffeinateRunning": true,
    "customCommand": false,
    "canControl": true
  },
  "external": {
    "aside": { "status": "running", "detail": "Aside is running" }
  },
  "parts": []
}
```

The snapshot has two layers. The core 1-bit signal is `ok`, `mode`, `lit`, `headline`, `measuredAt`, `options` and the optional `measuredAtMs`: `validateSignal` checks only these and allows any other key. The remaining fields belong to the reference daemon and are checked by `validateSnapshot`, which also allows unknown keys.

`measuredAtMs` is the measurement time in epoch milliseconds. `measuredAt` is only `HH:MM`. A consumer calls `isStale(snapshot, { now, maxAgeMs })` (default 120000 ms): a missing, old, or far-future reading is stale, and stale means unknown, never lit.

### `GET /v1/routines`

Reads the Aside local SQLite database at `~/.aside/u/0/state.db` with `/usr/bin/sqlite3 -readonly -json`. This access is local, read-only, and unofficial. Each row includes `scheduleLabel` in the Aside Settings format, for example `Everyday 9:30AM`, `Every Sunday 8PM`, `Every 3 hours · next 3PM`, or `Dec 1 10AM`.

### `GET /v1/prefs`

Returns `{ "ok": true, "prefs": { "lowBattery": 20, "routineLimit": 3, "showHotspot": true } }`.

### `POST /v1/prefs`

Accepts one or more of `lowBattery` (`0`, `10`, `20`, `30`), `routineLimit` (`1`, `3`, `5`, `10`), and `showHotspot` (boolean), persists `prefs.json`, and returns the validated full preference object.

### `GET /v1/events`

Server-sent events. The first frame is the current snapshot; later `POST` changes broadcast fresh snapshots. Twenty-five second keepalive comments are emitted.

### `POST /v1/mode`

Body: `{ "mode": "aside_awake" | "agent_working" }`.

### `POST /v1/indicate`

Body: `{ "value": "on" | "off" | "clear" }`.

### `POST /v1/awake`

Body: `{ "mode": "awake" | "sleep" }`.

Default full-stack driver:

- `awake`: try passwordless `sudo -n /usr/bin/pmset -a disablesleep 1`; when available use `/usr/bin/caffeinate -d`, otherwise fall back to `/usr/bin/caffeinate -di`. The optional Swift helper may dim the display after the user's configured idle display timeout.
- `sleep`: try passwordless `sudo -n /usr/bin/pmset -a disablesleep 0`, terminate only the recorded caffeinate PID, and restore dimmed brightness.

If `ASIDE_AWAKE_CMD` is set, it must be an executable path. The daemon invokes it as `<executable> awake` or `<executable> sleep` instead of using the default driver.

### `POST /v1/hotspot/join`

Uses the optional `pulse-macos` helper to join a nearby iPhone Personal Hotspot and returns a fresh snapshot.

### `POST /v1/hotspot/disconnect`

Uses the optional `pulse-macos` helper to disconnect from the current hotspot and returns a fresh snapshot.

### `GET /v1/parts`

Returns the part catalog in `contract/parts.json` merged with current observed status.

## 5. Native Messaging command envelope

The browser extension sends JSON objects framed as a 4-byte little-endian length plus UTF-8 JSON. Supported commands:

- `{ "cmd": "status" }`
- `{ "cmd": "routines" }`
- `{ "cmd": "set_mode", "mode": "aside_awake" }`
- `{ "cmd": "indicate", "value": "on" }`
- `{ "cmd": "set_awake", "mode": "awake" }`
- `{ "cmd": "get_prefs" }`
- `{ "cmd": "set_prefs", "prefs": { "lowBattery": 20 } }`
- `{ "cmd": "hotspot_join" }`
- `{ "cmd": "hotspot_disconnect" }`

The host proxies to the local daemon when `daemon.json` and `daemon.token` are available. Otherwise it performs local measurement and the same control as a fallback.

## 6. launchd plist flow

`com.asidepulse.daemon.plist.example` is a static template containing only the placeholders `__NODE_PATH__`, `__DAEMON_PATH__`, and `__STATE_DIR__`. It is tracked and must never be rewritten with local machine paths.

`install.sh` reads that template and writes the resolved local launchd plist to `com.asidepulse.daemon.plist`. The resolved file is local machine configuration and is intentionally gitignored.
