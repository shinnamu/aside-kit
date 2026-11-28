// Public facade: slack/output. Exact named exports only (no `export *`), so a new name here is a
// reviewed change. The implementation lives in lib/output.mjs.
export { OUTPUT_LIMITS, composeMessage, formatHeader, parseHeader, validateOutput } from "./lib/output.mjs";
