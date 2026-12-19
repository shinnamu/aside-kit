# aside-kit rules

aside-kit is a dependency-free, no-build parts kit for a local working environment. Node.js >=20 and bash are the whole runtime. This file says what the kit refuses to do, how the three axes fit together, and where the hard floor ends and user slots begin.

## What aside-kit refuses to do

- No external npm dependencies. No build step. No transpiler.
- No Python. `order/output.mjs` is the one enforcement source for the output rules.
- No comments in kit code. A rule worth keeping is a precedent in `order/precedents/` or a test name, not a comment.
- No environment reads inside library files. Environment variables are read at the CLI and receiver boundary and passed in as plain arguments.
- No multi-use buttons. Consent is single-use: an ask is spent once and replay is refused.
- No raw Slack API access in the public surface. The public path to Slack runs through `composeMessage` and `renderMessage`.
- No root posts over 450 visible characters. There is no environment override and no automatic splitting; a human splits with `===THREAD===`.
- No streaming outside threads. Streamed text may only reply inside a thread.

## The 3-axis grammar

| axis | folder | boundary |
|---|---|---|
| order | `order/` | directives, editorial rules, the executable output contract, precedents |
| panel | `panel/slack/` | every human-facing surface: the 3-app Slack control panel (`agent`, `browser`, `routines`), CLI, receiver, streaming, and built-in cards |
| magpie | `magpie/` | option-driven Magpie gateway middleware and hooks (`tool-guard`, `skill-read-gate`, `slack-thread`, `voice-transcribe`) |

order governs panel. magpie guards the gateway boundary. panel shows. Neither panel nor magpie rewrites the rules of order.

## Hard floor vs user slots

The hard floor is everything the kit enforces: the output rules in `order/output.mjs`, the single-use gate, the halt latch, and the zero-dependency rule. Nobody tunes the hard floor, because a tunable floor is not a floor.

User slots are the documented open points above the floor:

- User cards passed as the `createCards({ cards })` argument. A card is `{ id, onSlashCommand, onAction, onViewSubmission, onEvent }`. Cards run behind the gate: a halted gate or a non-owner actor refuses every dispatch. `panel/slack/cards/` holds the built-in plan, table and routines cards; it is not a user folder.
- Hook environment variables at the receiver boundary (`ON_ACTION_CMD`, `ON_POST_CMD`, `ON_EDIT_CMD`, `ON_HALT_CMD`, `SLACK_SAVE_TODO_CMD`).
- Option bags passed to `magpie/` plugins (`toolNotes`, `extraBashGuards`, `shotHelperPath`, `rules`, `transcribeBin`).

Everything not listed as a user slot is hard floor.
