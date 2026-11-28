# Aside Pulse shared contract

`aside-pulse` is a macOS-only local signal package for Aside Browser: a browser extension, a loopback daemon, and a Native Messaging host share this contract.

Aside Pulse is an unofficial community kit. It is not affiliated with, endorsed by, or supported by the Aside team.

## 1. Identity and paths

`contracts/identity.json` is the single source of truth:

| key | value | notes |
| --- | --- | --- |
| `displayName` | `"aside-pulse"` | public package name |
| `signalLayer` | `"1-bit"` | display model |
| `bundleId` | `"com.asidepulse.host"` | public identifier |
| `nativeHostName` | `"com.asidepulse.host"` | Native Messaging host name |
| `notifyKey` | `"com.asidepulse.changed"` | Darwin notification key |
| `workmodeNotifyKey` | `"com.asidepulse.workmode.changed"` | Awake/Sleep notification key |
| `daemonHost` | `"127.0.0.1"` | loopback only |
| `daemonPort` | `24719` | override with `ASIDE_PULSE_DAEMON_PORT` |
| `stateDir` | `"~/.local/state/aside-pulse"` | override with `ASIDE_PULSE_STATE_DIR` |
| `routinesDbPath` | `"~/.aside/u/0/state.db"` | override with `ASIDE_PULSE_ROUTINES_DB` |

### State files

The state directory is created with mode `0700`. State, token, PID, and JSON files written by the daemon are mode `0600`.

- `mode.json`:
  ```json
  { "mode": "aside_awake", "override": null, "updatedAt": "2026-11-28T00:00:00.000Z" }
  ```
- `daemon.token`: 32-byte random hex token.
- `daemon.json`: active daemon metadata, removed on clean shutdown.
- `caffeinate.pid`: PID of the package-managed `caffeinate -di` process.
- `workmode.json`: last requested mode when `ASIDE_WORKMODE_CMD` delegates control to a custom executable.
- `dimmed.json` (optional): `{ "dimmed": true }` written by a custom workmode helper when battery-idle display dimming is active. Override path with `ASIDE_PULSE_DIMMED_PATH`.

## 2. Modes and parts

The only signal modes are:

- `aside_awake` — lit when the Mac is being kept awake and the Aside app is running.
- `agent_working` — lit when at least one active local worker is measured.

The part catalog in `contracts/parts.json` contains exactly:

- `aside-pulse` — local 1-bit signal and control API.
- `awake` — Awake/Sleep control.
- `aside` — local Aside process observation.

## 3. Authentication

- `GET /health` is unauthenticated.
- Every `/v1/*` endpoint requires `Authorization: Bearer <token>`.
- Token comparison uses `crypto.timingSafeEqual`; failures return `401`:
  ```json
  { "ok": false, "error": "unauthorized" }
  ```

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
  "description": "The Mac is being kept awake while Aside is running.",
  "measuredAt": "06:25",
  "measuredAtMs": 1795926300000,
  "theme": "dark",
  "facts": {
    "sleepDisabled": true,
    "pmsetSleepDisabled": false,
    "caffeinateRunning": true,
    "awakeScope": "while_open",
    "displayDimmed": false,
    "power": {
      "source": "ac",
      "percent": 100,
      "state": "charged",
      "remaining": "0:00"
    },
    "asideRunning": true,
    "slackConnected": true,
    "agentActiveCount": 0,
    "agentLabel": "idle",
    "daemonRunning": true
  },
  "options": [
    { "id": "aside_awake", "label": "Aside awake", "value": "on", "lit": true },
    { "id": "agent_working", "label": "Agents working", "value": "idle", "lit": false }
  ],
  "identity": {
    "displayName": "aside-pulse",
    "signalLayer": "1-bit",
    "bundleId": "com.asidepulse.host"
  },
  "workmode": {
    "mode": "awake",
    "awakeScope": "while_open",
    "sleepDisabled": true,
    "pmsetSleepDisabled": false,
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

The snapshot has two layers. The core 1-bit signal is `ok`, `mode`, `lit`, `headline`, `measuredAt`, `options` and the optional `measuredAtMs`: `validateSignal` checks only these and allows any other key, so another implementation can speak the contract without inventing macOS facts. The remaining fields (`facts`, `identity`, `workmode`, `external`, `parts`, ...) belong to the reference daemon and are checked by `validateSnapshot`, which also allows unknown keys.

`measuredAtMs` is the measurement time in epoch milliseconds (additive; older consumers ignore it). `measuredAt` is only `HH:MM` and cannot tell yesterday's reading from today's. A consumer calls `isStale(snapshot, { now, maxAgeMs })` (default 120000 ms): a missing `measuredAtMs`, an older reading, or one far in the future is stale, and stale means unknown, never lit.

### `GET /v1/routines`

Reads the Aside local SQLite database at `~/.aside/u/0/state.db` with `/usr/bin/sqlite3 -readonly -json`. This access is local, read-only, and unofficial. It depends on Aside's internal database schema and may break if Aside changes that schema.

The response contains routine names, statuses, recurrence data, and next run times. Slack links are attached only when a public Slack archive URL is already present in the routine prompt or `ASIDE_SLACK_WORKSPACE_URL` is configured.

### `GET /v1/events`

Server-sent events. The first frame is the current snapshot; later `POST` changes broadcast fresh snapshots. Twenty-five second keepalive comments are emitted.

### `POST /v1/mode`

Body: `{ "mode": "aside_awake" | "agent_working" }`.

### `POST /v1/indicate`

Body: `{ "value": "on" | "off" | "clear" }`.

### `POST /v1/workmode`

Body: `{ "mode": "awake" | "sleep" }`.

Default driver:

- `awake`: start `/usr/bin/caffeinate -di` in the background and write `caffeinate.pid`.
- `sleep`: terminate only that recorded PID and remove the PID file.

If `ASIDE_WORKMODE_CMD` is set, it must be an executable path. The daemon invokes it as `<executable> awake` or `<executable> sleep` instead of managing `caffeinate` itself. No password or sudo is required by the default driver.

### `GET /v1/parts`

Returns the part catalog in `contracts/parts.json` merged with current observed status.

## 5. Native Messaging command envelope

The browser extension sends JSON objects framed as a 4-byte little-endian length plus UTF-8 JSON. Supported commands:

- `{ "cmd": "status" }`
- `{ "cmd": "routines" }`
- `{ "cmd": "set_mode", "mode": "aside_awake" }`
- `{ "cmd": "indicate", "value": "on" }`
- `{ "cmd": "set_workmode", "mode": "awake" }`

The host proxies to the local daemon when `daemon.json` and `daemon.token` are available. Otherwise it performs local measurement and the same Awake/Sleep control as a fallback.

## 6. launchd plist flow

`com.asidepulse.daemon.plist.example` is a static template containing only the placeholders `__NODE_PATH__`, `__DAEMON_PATH__`, and `__STATE_DIR__`. It is tracked and must never be rewritten with local machine paths.

`install.sh` reads that template and writes the resolved local launchd plist to `com.asidepulse.daemon.plist`. The resolved file is local machine configuration and is intentionally gitignored.
