# Precedent 06: the single-use gate and the halt latch

`createGate({ ownerId, stateDir })` is the one door between a Slack click and the work it asks for, in a fixed order: owner check, halted check, single-use claim and expiry, trace, verdict.

- The owner check is fail-closed: `createGate` throws without an `ownerId`, and a non-owner click is rejected as `not_owner` and recorded.
- Spending an ask is one `renameSync` from `posts/<id>.json` into `posts/done/`. rename is atomic on POSIX, so when a click and a typed reply race, exactly one of them gets the file and the other gets ENOENT, which means `replayed`. A click with no open record is never accepted. Records expire after 24 hours.
- The trace is a SHA-256 hash-chained JSONL file. It catches an edited, removed or reordered entry, and rejects entries carrying fields the hash does not cover, because such a field could carry a forged claim next to a valid chain. Slack tokens and webhook paths are scrubbed before hashing; hook results store a sha256 of the text, never the body.
- A local chain alone cannot catch a truncated tail or a full rewrite, because whoever can write the file can recompute every hash. The anchor, the first 12 hex characters of the trace head stamped into the closed-button line in Slack, is kept outside the file; verifying against it catches those.
- A torn final line (a crash mid-write) is quarantined to `trace.torn-<time>` and the chain continues with a `trace.recovered` entry.
- `halt` writes `<stateDir>/halted.json` synchronously, aborts the signal, runs `onHalt`, and traces last, so a trace I/O failure can never keep the halt from happening. The latch file is the source of truth, so a halt written by another process is seen after a restart. The CLIs exit with code 3 while the latch exists. Resume is the owner's explicit act and is traced.
- Stopping is the safe direction: an `agent_session_stopped` event without an actor is accepted, because the socket envelope is already authenticated by Slack, but an actor that is present must be the owner.
- Hook child processes never inherit `SLACK_APP_TOKEN`: the app-level token opens Socket Mode connections, so a hook holding it could receive clicks and Stop events meant for the receiver. The bot token stays, because hooks post their replies with it.
- The halt latch is a safety device against accidents, not a boundary against a hostile agent: anyone who can write the state directory as the same user can remove the file.
