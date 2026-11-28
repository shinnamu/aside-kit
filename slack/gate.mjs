// Public facade: slack/gate. Exact named exports only (no `export *`).
export { HaltedError, createGate, isValidResponseUrl, verifyTrace } from "./lib/gate.mjs";
