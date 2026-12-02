# Precedent 04: one source for the output rules

`order/output.mjs` is the only enforcement of the Slack output rules. The CLI, the renderers and the gate all import it; there is no second implementation in another language.

Why: until v2 the rules lived in two places (`lib/output.mjs` and `slack_cli.py`). Two implementations drift, and the drift is always in the lenient direction. The Python CLI is deleted; `panel/slack/cli/slack.mjs` is a Node port that calls `validateOutput` directly.

The rules themselves:

- a root post is at most 450 visible characters; markdown link targets are hidden, so only the link name counts;
- `===THREAD===` on its own line, outside code fences, is the one way to say more, with at most five thread replies;
- `---` rules, `#` headings, em and en dashes, slash-packed choices and bold overlapping backticks are refused;
- numbered lists start at 1;
- every root post opens with `**owner / task**` and closes with a lone `All set.` | `Handed off.` | `Waiting on <target>.` line, unless the caller opts out by name;
- agents sometimes emit a literal backslash-n for a line break; outside code spans it becomes a real newline.

`composeMessage` is the only way to build a message `renderMessage` accepts. The returned object is branded, so spreading or cloning it loses the brand and raw strings are rejected. The limits are constants: nothing in `order/output.mjs` reads `process.env`. The removed `SLACK_POST_ALLOW_LONG` and `SLACK_POST_MAX_ROOT` bypasses stay removed, because a limit with an environment override is a suggestion.
