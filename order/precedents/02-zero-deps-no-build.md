# Precedent 02: zero dependencies, no build

The kit ships as plain files that run as they are: Node.js >=20 for `.mjs`/`.js` and bash only for thin entry points. `package.json` has no `dependencies` and no `devDependencies`, and a test holds it so.

Why: every dependency is code the owner has not read, and a build step is a second truth that can drift from the first. A dependency-free kit is auditable end to end and runs the day it is cloned.

Consequences:

- The WebSocket client for Socket Mode (`MiniWebSocket` in `panel/slack/receiver.mjs`) implements the small RFC 6455 subset Socket Mode needs instead of pulling in `ws`. Inbound frames are capped at 4 MB: the 64-bit extended length is checked before conversion so an oversized frame cannot allocate or stall the process.
- Node.js >=20 is the single floor. `String.prototype.isWellFormed` (Node 20) is used directly instead of a hand-rolled surrogate check.
