// contract: the 1-bit Pulse signal contract as code, for third-party UIs.
// validateSnapshot() checks a GET /v1/snapshot body against pulse/contracts/schema.md, parts.json
// and identity.json, so a tray icon, a status bar or a web page can prove it reads the same signal
// without copying the Chrome extension. No network and no process access; loadContracts() only
// reads the two JSON files next to the schema.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SIGNAL_MODES = Object.freeze(["aside_awake", "agent_working"]);
export const AWAKE_SCOPES = Object.freeze(["on_close", "while_open", "sleep"]);
export const WORKMODES = Object.freeze(["awake", "sleep"]);
export const THEMES = Object.freeze(["dark", "light"]);

const DEFAULT_DIR = fileURLToPath(new URL("../contracts/", import.meta.url));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Read identity.json and parts.json and check that they describe a 1-bit contract.
export function loadContracts({ dir = DEFAULT_DIR } = {}) {
  const identity = JSON.parse(readFileSync(path.join(dir, "identity.json"), "utf8"));
  const parts = JSON.parse(readFileSync(path.join(dir, "parts.json"), "utf8"));
  if (!isObject(identity) || identity.signalLayer !== "1-bit") throw new TypeError("identity.json must declare signalLayer \"1-bit\"");
  for (const key of ["displayName", "bundleId", "nativeHostName"]) {
    if (typeof identity[key] !== "string" || !identity[key]) throw new TypeError(`identity.json is missing ${key}`);
  }
  if (!isObject(parts) || !Array.isArray(parts.parts) || parts.parts.length === 0) throw new TypeError("parts.json must list parts");
  for (const part of parts.parts) {
    const complete = isObject(part) && ["id", "name", "kind", "surface"].every((key) => typeof part[key] === "string" && part[key]);
    if (!complete || !Array.isArray(part.commands)) throw new TypeError("every part needs id, name, kind, surface and commands");
  }
  return { identity, parts, modes: SIGNAL_MODES, partIds: parts.parts.map((part) => part.id) };
}

// Returns { ok, errors: [{ path, message }] }. Never throws for a bad snapshot.
export function validateSnapshot(snapshot, contracts = loadContracts()) {
  const errors = [];
  const fail = (where, message) => errors.push({ path: where, message });
  const expect = (where, condition, message) => { if (!condition) fail(where, message); };
  const isString = (value) => typeof value === "string";
  const isBool = (value) => typeof value === "boolean";

  if (!isObject(snapshot)) return { ok: false, errors: [{ path: "$", message: "snapshot must be an object" }] };

  expect("ok", snapshot.ok === true, "must be true");
  expect("mode", SIGNAL_MODES.includes(snapshot.mode), `must be one of ${SIGNAL_MODES.join(", ")}`);
  expect("override", snapshot.override === null || isBool(snapshot.override), "must be null or a boolean");
  expect("lit", isBool(snapshot.lit), "must be a boolean: the signal is exactly one bit");
  for (const key of ["headline", "badge", "description"]) expect(key, isString(snapshot[key]), "must be a string");
  expect("measuredAt", isString(snapshot.measuredAt) && /^\d{2}:\d{2}$/.test(snapshot.measuredAt), "must be HH:MM");
  expect("theme", THEMES.includes(snapshot.theme), `must be one of ${THEMES.join(", ")}`);

  const facts = snapshot.facts;
  if (!isObject(facts)) fail("facts", "must be an object");
  else {
    for (const key of ["sleepDisabled", "pmsetSleepDisabled", "caffeinateRunning", "asideRunning", "slackConnected", "daemonRunning"]) {
      expect(`facts.${key}`, isBool(facts[key]), "must be a boolean");
    }
    expect("facts.awakeScope", AWAKE_SCOPES.includes(facts.awakeScope), `must be one of ${AWAKE_SCOPES.join(", ")}`);
    expect("facts.agentActiveCount", Number.isInteger(facts.agentActiveCount) && facts.agentActiveCount >= 0, "must be a non-negative integer");
    expect("facts.agentLabel", isString(facts.agentLabel), "must be a string");
    if (facts.displayDimmed !== undefined) expect("facts.displayDimmed", isBool(facts.displayDimmed), "must be a boolean");
    if (!isObject(facts.power)) fail("facts.power", "must be an object");
    else {
      expect("facts.power.source", isString(facts.power.source), "must be a string");
      expect("facts.power.percent", facts.power.percent === null || Number.isFinite(facts.power.percent), "must be a number or null");
    }
  }

  if (!Array.isArray(snapshot.options)) fail("options", "must be an array");
  else {
    const seen = new Set();
    snapshot.options.forEach((option, index) => {
      const where = `options[${index}]`;
      if (!isObject(option)) return fail(where, "must be an object");
      expect(`${where}.id`, SIGNAL_MODES.includes(option.id), `must be one of ${SIGNAL_MODES.join(", ")}`);
      expect(`${where}.label`, isString(option.label), "must be a string");
      expect(`${where}.value`, isString(option.value), "must be a string");
      expect(`${where}.lit`, isBool(option.lit), "must be a boolean");
      seen.add(option.id);
    });
    for (const mode of SIGNAL_MODES) expect("options", seen.has(mode), `must include ${mode}`);
  }

  const identity = snapshot.identity;
  if (!isObject(identity)) fail("identity", "must be an object");
  else {
    for (const key of ["displayName", "signalLayer", "bundleId"]) {
      expect(`identity.${key}`, identity[key] === contracts.identity[key], `must equal identity.json ${key} (${contracts.identity[key]})`);
    }
  }

  const workmode = snapshot.workmode;
  if (!isObject(workmode)) fail("workmode", "must be an object");
  else {
    expect("workmode.mode", WORKMODES.includes(workmode.mode), `must be one of ${WORKMODES.join(", ")}`);
    expect("workmode.awakeScope", AWAKE_SCOPES.includes(workmode.awakeScope), `must be one of ${AWAKE_SCOPES.join(", ")}`);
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
      expect(`${where}.id`, contracts.partIds.includes(part.id), `must be one of ${contracts.partIds.join(", ")}`);
      expect(`${where}.status`, isString(part.status), "must be a string");
      expect(`${where}.detail`, isString(part.detail), "must be a string");
    });
  }

  return { ok: errors.length === 0, errors };
}
