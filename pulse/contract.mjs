// Public facade: pulse/contract. Exact named exports only (no `export *`).
// The implementation in lib/contract.mjs has no imports at all, so a browser, a Chrome extension
// or a worker can load this file directly.
export { PULSE_CONTRACT, isStale, validateSignal, validateSnapshot } from "./lib/contract.mjs";
