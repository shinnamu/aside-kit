// contract: the 1-bit Pulse signal contract as code, for third-party UIs. This file has no imports
// and touches no Node API, so a browser page, a Chrome extension or a worker can import it directly.
// No network, no process access, no disk: the constants below are the contract, frozen inline, and
// tests hold them equal to contracts/identity.json, contracts/parts.json and the schema.md examples.
//
// Two honest layers:
//   validateSignal(signal)      only the core 1-bit fields (ok, mode, lit, headline, measuredAt, options,
//                               and the optional measuredAtMs). Any other key is allowed.
//   validateSnapshot(snapshot)  the signal plus the reference daemon's own fields (facts, identity, ...).
//                               Unknown keys are allowed here too.
// isStale(snapshot) says when a lit bit is too old to believe: stale means unknown, never lit.

const freeze = Object.freeze;

export const PULSE_CONTRACT = freeze({
  identity: freeze({
    displayName: "aside-pulse",
    signalLayer: "1-bit",
    bundleId: "com.asidepulse.host",
    nativeHostName: "com.asidepulse.host",
  }),
  partsVersion: "1b",
  partIds: freeze(["aside-pulse", "awake", "aside"]),
  modes: freeze(["aside_awake", "agent_working"]),
  awakeScopes: freeze(["on_close", "while_open", "sleep"]),
  workmodes: freeze(["awake", "sleep"]),
  themes: freeze(["dark", "light"]),
  signalFields: freeze(["ok", "mode", "lit", "headline", "measuredAt", "options"]),
  staleAfterMs: 120000,
});

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value) => typeof value === "string";
const isBool = (value) => typeof value === "boolean";

function collector() {
  const errors = [];
  return {
    errors,
    fail: (where, message) => errors.push({ path: where, message }),
    expect(where, condition, message) {
      if (!condition) errors.push({ path: where, message });
    },
  };
}

function checkSignal(signal, { fail, expect }) {
  const { modes } = PULSE_CONTRACT;
  expect("ok", signal.ok === true, "must be true");
  expect("mode", modes.includes(signal.mode), `must be one of ${modes.join(", ")}`);
  expect("lit", isBool(signal.lit), "must be a boolean: the signal is exactly one bit");
  expect("headline", isString(signal.headline), "must be a string");
  expect("measuredAt", isString(signal.measuredAt) && /^\d{2}:\d{2}$/.test(signal.measuredAt), "must be HH:MM");
  if (signal.measuredAtMs !== undefined) {
    expect("measuredAtMs", Number.isFinite(signal.measuredAtMs) && signal.measuredAtMs >= 0, "must be epoch milliseconds (a non-negative number)");
  }
  if (!Array.isArray(signal.options)) return fail("options", "must be an array");
  const seen = new Set();
  signal.options.forEach((option, index) => {
    const where = `options[${index}]`;
    if (!isObject(option)) return fail(where, "must be an object");
    expect(`${where}.id`, modes.includes(option.id), `must be one of ${modes.join(", ")}`);
    expect(`${where}.label`, isString(option.label), "must be a string");
    expect(`${where}.value`, isString(option.value), "must be a string");
    expect(`${where}.lit`, isBool(option.lit), "must be a boolean");
    seen.add(option.id);
  });
  for (const mode of modes) expect("options", seen.has(mode), `must include ${mode}`);
}

// Returns { ok, errors: [{ path, message }] }. Never throws for a bad signal.
export function validateSignal(signal) {
  if (!isObject(signal)) return { ok: false, errors: [{ path: "$", message: "signal must be an object" }] };
  const check = collector();
  checkSignal(signal, check);
  return { ok: check.errors.length === 0, errors: check.errors };
}

// Returns { ok, errors }. The core signal plus the reference daemon's fields. Never throws.
export function validateSnapshot(snapshot) {
  if (!isObject(snapshot)) return { ok: false, errors: [{ path: "$", message: "snapshot must be an object" }] };
  const check = collector();
  const { fail, expect } = check;
  const { identity: expectedIdentity, partIds, awakeScopes, workmodes, themes } = PULSE_CONTRACT;
  checkSignal(snapshot, check);

  expect("override", snapshot.override === null || isBool(snapshot.override), "must be null or a boolean");
  for (const key of ["badge", "description"]) expect(key, isString(snapshot[key]), "must be a string");
  expect("theme", themes.includes(snapshot.theme), `must be one of ${themes.join(", ")}`);

  const facts = snapshot.facts;
  if (!isObject(facts)) fail("facts", "must be an object");
  else {
    for (const key of ["sleepDisabled", "pmsetSleepDisabled", "caffeinateRunning", "asideRunning", "slackConnected", "daemonRunning"]) {
      expect(`facts.${key}`, isBool(facts[key]), "must be a boolean");
    }
    expect("facts.awakeScope", awakeScopes.includes(facts.awakeScope), `must be one of ${awakeScopes.join(", ")}`);
    expect("facts.agentActiveCount", Number.isInteger(facts.agentActiveCount) && facts.agentActiveCount >= 0, "must be a non-negative integer");
    expect("facts.agentLabel", isString(facts.agentLabel), "must be a string");
    if (facts.displayDimmed !== undefined) expect("facts.displayDimmed", isBool(facts.displayDimmed), "must be a boolean");
    if (!isObject(facts.power)) fail("facts.power", "must be an object");
    else {
      expect("facts.power.source", isString(facts.power.source), "must be a string");
      expect("facts.power.percent", facts.power.percent === null || Number.isFinite(facts.power.percent), "must be a number or null");
    }
  }

  const identity = snapshot.identity;
  if (!isObject(identity)) fail("identity", "must be an object");
  else {
    for (const key of ["displayName", "signalLayer", "bundleId"]) {
      expect(`identity.${key}`, identity[key] === expectedIdentity[key], `must equal the contract ${key} (${expectedIdentity[key]})`);
    }
  }

  const workmode = snapshot.workmode;
  if (!isObject(workmode)) fail("workmode", "must be an object");
  else {
    expect("workmode.mode", workmodes.includes(workmode.mode), `must be one of ${workmodes.join(", ")}`);
    expect("workmode.awakeScope", awakeScopes.includes(workmode.awakeScope), `must be one of ${awakeScopes.join(", ")}`);
    for (const key of ["sleepDisabled", "pmsetSleepDisabled", "caffeinateRunning", "customCommand", "canControl"]) {
      expect(`workmode.${key}`, isBool(workmode[key]), "must be a boolean");
    }
  }

  if (!isObject(snapshot.external)) fail("external", "must be an object");
  else {
    for (const [name, value] of Object.entries(snapshot.external)) {
      expect(`external.${name}`, isObject(value) && isString(value.status) && isString(value.detail), "must be { status, detail } strings");
    }
  }

  if (!Array.isArray(snapshot.parts)) fail("parts", "must be an array");
  else {
    snapshot.parts.forEach((part, index) => {
      const where = `parts[${index}]`;
      if (!isObject(part)) return fail(where, "must be an object");
      expect(`${where}.id`, partIds.includes(part.id), `must be one of ${partIds.join(", ")}`);
      expect(`${where}.status`, isString(part.status), "must be a string");
      expect(`${where}.detail`, isString(part.detail), "must be a string");
    });
  }

  return { ok: check.errors.length === 0, errors: check.errors };
}

// A lit bit that nobody has re-measured is the worst kind of wrong, so age decides. Missing or
// unreadable measuredAtMs, an age over maxAgeMs, or a timestamp far in the future all mean stale:
// show "unknown", never "lit".
export function isStale(snapshot, { now = Date.now(), maxAgeMs = PULSE_CONTRACT.staleAfterMs } = {}) {
  const measuredAtMs = snapshot?.measuredAtMs;
  if (typeof measuredAtMs !== "number" || !Number.isFinite(measuredAtMs)) return true;
  const age = now - measuredAtMs;
  return age > maxAgeMs || age < -maxAgeMs;
}
