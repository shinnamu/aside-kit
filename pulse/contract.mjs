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
  awakeModes: freeze(["awake", "sleep"]),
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

export function validateSignal(signal) {
  if (!isObject(signal)) return { ok: false, errors: [{ path: "$", message: "signal must be an object" }] };
  const check = collector();
  checkSignal(signal, check);
  return { ok: check.errors.length === 0, errors: check.errors };
}

export function validateSnapshot(snapshot) {
  if (!isObject(snapshot)) return { ok: false, errors: [{ path: "$", message: "snapshot must be an object" }] };
  const check = collector();
  const { fail, expect } = check;
  const { identity: expectedIdentity, partIds, awakeScopes, awakeModes, themes } = PULSE_CONTRACT;
  checkSignal(snapshot, check);

  expect("override", snapshot.override === null || isBool(snapshot.override), "must be null or a boolean");
  for (const key of ["badge", "description"]) expect(key, isString(snapshot[key]), "must be a string");
  expect("theme", themes.includes(snapshot.theme), `must be one of ${themes.join(", ")}`);

  const facts = snapshot.facts;
  if (!isObject(facts)) fail("facts", "must be an object");
  else {
    for (const key of ["sleepDisabled", "pmsetSleepDisabled", "caffeinateRunning", "asideRunning", "slackConnected", "offline", "lowBatteryWarning", "autoSlept", "daemonRunning"]) {
      expect(`facts.${key}`, isBool(facts[key]), "must be a boolean");
    }
    expect("facts.awakeScope", awakeScopes.includes(facts.awakeScope), `must be one of ${awakeScopes.join(", ")}`);
    expect("facts.agentActiveCount", Number.isInteger(facts.agentActiveCount) && facts.agentActiveCount >= 0, "must be a non-negative integer");
    expect("facts.agentLabel", isString(facts.agentLabel), "must be a string");
    if (facts.displayDimmed !== undefined) expect("facts.displayDimmed", isBool(facts.displayDimmed), "must be a boolean");
    if (!isObject(facts.power)) fail("facts.power", "must be an object");
    else {
      expect("facts.power.source", ["unknown", "ac", "battery", "ups"].includes(facts.power.source), "must be one of unknown, ac, battery, ups");
      expect("facts.power.percent", facts.power.percent === null || Number.isFinite(facts.power.percent), "must be a number or null");
    }
    if (!isObject(facts.hotspot)) fail("facts.hotspot", "must be an object");
    else {
      expect("facts.hotspot.state", ["none", "ready", "waking", "connected"].includes(facts.hotspot.state), "must be one of none, ready, waking, connected");
      expect("facts.hotspot.name", facts.hotspot.name === null || isString(facts.hotspot.name), "must be a string or null");
    }
  }

  const identity = snapshot.identity;
  if (!isObject(identity)) fail("identity", "must be an object");
  else {
    for (const key of ["displayName", "signalLayer", "bundleId"]) {
      expect(`identity.${key}`, identity[key] === expectedIdentity[key], `must equal the contract ${key} (${expectedIdentity[key]})`);
    }
  }

  const prefs = snapshot.prefs;
  if (!isObject(prefs)) fail("prefs", "must be an object");
  else {
    expect("prefs.lowBattery", [0, 10, 20, 30].includes(prefs.lowBattery), "must be one of 0, 10, 20, 30");
    expect("prefs.routineLimit", [1, 3, 5, 10].includes(prefs.routineLimit), "must be one of 1, 3, 5, 10");
    expect("prefs.showHotspot", isBool(prefs.showHotspot), "must be a boolean");
  }

  const awake = snapshot.awake;
  if (!isObject(awake)) fail("awake", "must be an object");
  else {
    expect("awake.mode", awakeModes.includes(awake.mode), `must be one of ${awakeModes.join(", ")}`);
    expect("awake.awakeScope", awakeScopes.includes(awake.awakeScope), `must be one of ${awakeScopes.join(", ")}`);
    for (const key of ["sleepDisabled", "pmsetSleepDisabled", "caffeinateRunning", "customCommand", "canControl"]) {
      expect(`awake.${key}`, isBool(awake[key]), "must be a boolean");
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

export function isStale(snapshot, { now = Date.now(), maxAgeMs = PULSE_CONTRACT.staleAfterMs } = {}) {
  const measuredAtMs = snapshot?.measuredAtMs;
  if (typeof measuredAtMs !== "number" || !Number.isFinite(measuredAtMs)) return true;
  const age = now - measuredAtMs;
  return age > maxAgeMs || age < -maxAgeMs;
}
