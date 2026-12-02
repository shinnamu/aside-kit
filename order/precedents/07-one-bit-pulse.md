# Precedent 07: the pulse signal is one bit

The pulse contract is exactly one bit per mode: lit or not lit. `validateSignal` checks the core fields and `validateSnapshot` adds the reference daemon's own fields on top. Both allow unknown keys, so third-party UIs can carry their own data.

- A lit bit nobody has re-measured is the worst kind of wrong, so age decides: missing or unreadable `measuredAtMs`, an age over `staleAfterMs`, or a timestamp far in the future all mean stale. Stale means unknown, never lit. `pulse/host.mjs` applies `isStale` before returning a snapshot.
- The session signal is strictly state-only: `idle`, `working` or `blocked`, plus counts. It never carries session ids, titles, tool names, paths or message previews, because the daemon is loopback-only but the popup is a human surface that anyone standing at the machine can read.
- Session directories come only from `ASIDE_PULSE_SESSION_DIRS` at the daemon boundary. The kit hardcodes no tool-specific or private paths.
- The daemon serves only snapshots that pass `validateSnapshot`.
