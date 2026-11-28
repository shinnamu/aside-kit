import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createMeasurer } from "../daemon/measure.mjs";
import { PULSE_CONTRACT, isStale, validateSignal, validateSnapshot } from "../lib/contract.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (relative) => readFileSync(path.join(here, relative), "utf8");
const identity = JSON.parse(read("../contracts/identity.json"));
const parts = JSON.parse(read("../contracts/parts.json"));
const schema = read("../contracts/schema.md");

function documentedSnapshot() {
  const section = schema.split("### `GET /v1/snapshot`")[1];
  const block = /```json\n([\s\S]*?)\n```/.exec(section);
  assert.ok(block, "schema.md must keep a JSON example under GET /v1/snapshot");
  return JSON.parse(block[1]);
}

const CORE_SIGNAL = { ok: true, mode: "agent_working", lit: false, headline: "Idle", measuredAt: "09:15", options: [{ id: "aside_awake", label: "Aside awake", value: "off", lit: false }, { id: "agent_working", label: "Agents working", value: "idle", lit: false }] };

test("B7: pulse/contract has zero imports, so a browser or a worker can load it", () => {
  for (const file of ["../lib/contract.mjs", "../contract.mjs"]) {
    const source = read(file);
    const code = source.replace(/\/\/.*$/gm, "");
    assert.equal(/\bnode:/.test(code), false, `${file} must not touch node: built-ins`);
    assert.equal(/\bprocess\b|\brequire\s*\(|\bBuffer\b/.test(code), false, `${file} must not use Node globals`);
    if (file === "../lib/contract.mjs") assert.equal(/^\s*import\b|\bimport\s*\(/m.test(code), false, "lib/contract.mjs has no import at all");
    else assert.deepEqual([...code.matchAll(/from "([^"]+)"/g)].map((match) => match[1]), ["./lib/contract.mjs"]);
  }
});

test("B7: the contract module evaluates in a bare context with no Node API", () => {
  const source = read("../lib/contract.mjs").replace(/^export /gm, "").replace(/\bexport \{[^}]*\};?/g, "");
  const context = vm.createContext({});
  vm.runInContext(`${source}\nthis.out = { PULSE_CONTRACT, validateSignal, isStale };`, context);
  assert.equal(context.out.PULSE_CONTRACT.identity.displayName, "aside-pulse");
  assert.equal(context.out.validateSignal(CORE_SIGNAL).ok, true);
  assert.equal(context.out.isStale({ measuredAtMs: 5 }, { now: 6 }), false);
});

test("B7: the frozen PULSE_CONTRACT constants equal identity.json and parts.json", () => {
  assert.equal(Object.isFrozen(PULSE_CONTRACT), true);
  assert.equal(Object.isFrozen(PULSE_CONTRACT.identity), true);
  assert.equal(Object.isFrozen(PULSE_CONTRACT.partIds), true);
  for (const key of ["displayName", "signalLayer", "bundleId", "nativeHostName"]) assert.equal(PULSE_CONTRACT.identity[key], identity[key], key);
  assert.deepEqual([...PULSE_CONTRACT.partIds], parts.parts.map((part) => part.id));
  assert.equal(PULSE_CONTRACT.partsVersion, parts.version);
  assert.deepEqual([...PULSE_CONTRACT.modes], ["aside_awake", "agent_working"]);
  assert.throws(() => { PULSE_CONTRACT.identity.displayName = "other"; }, TypeError);
});

test("B7: the snapshot and the signal documented in schema.md pass validation", () => {
  const snapshot = documentedSnapshot();
  const result = validateSnapshot(snapshot);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
  assert.deepEqual(validateSignal(snapshot), { ok: true, errors: [] });
  assert.equal(typeof snapshot.measuredAtMs, "number");
  assert.match(schema, /isStale/);
});

test("B7-3: a core 1-bit signal passes validateSignal with unknown keys, and needs no macOS facts", () => {
  assert.deepEqual(validateSignal(CORE_SIGNAL), { ok: true, errors: [] });
  assert.equal(validateSignal({ ...CORE_SIGNAL, vendorExtension: { anything: true }, measuredAtMs: 1_700_000_000_000 }).ok, true);
  assert.equal(validateSnapshot(CORE_SIGNAL).ok, false, "the reference daemon layer is a separate, stricter check");
  const snapshot = documentedSnapshot();
  assert.equal(validateSnapshot({ ...snapshot, vendorExtension: 1 }).ok, true, "unknown keys are allowed at both layers");
});

test("validateSignal checks the core fields only, and says where it fails", () => {
  const paths = (value) => validateSignal(value).errors.map((error) => error.path);
  assert.deepEqual(paths({ ...CORE_SIGNAL, lit: 1, mode: "dimmer", ok: false, headline: 5, measuredAt: "9:15" }).sort(), ["headline", "lit", "measuredAt", "mode", "ok"]);
  assert.ok(paths({ ...CORE_SIGNAL, options: [{ id: "aside_awake", label: "a", value: "on", lit: "yes" }] }).includes("options[0].lit"));
  assert.ok(paths({ ...CORE_SIGNAL, options: [] }).includes("options"));
  assert.ok(paths({ ...CORE_SIGNAL, options: "no" }).includes("options"));
  assert.ok(paths({ ...CORE_SIGNAL, measuredAtMs: "now" }).includes("measuredAtMs"));
  assert.ok(paths({ ...CORE_SIGNAL, measuredAtMs: -1 }).includes("measuredAtMs"));
  assert.equal(validateSignal(null).ok, false);
  assert.equal(validateSignal([]).ok, false);
});

test("a snapshot measured by the daemon passes validateSnapshot and carries measuredAtMs", async () => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "aside-pulse-contract-"));
  const at = new Date("2026-11-28T10:11:12.000Z");
  const measurer = createMeasurer({
    homeDir: sandbox,
    stateDir: path.join(sandbox, "state"),
    execFileAsync: async () => { throw new Error("offline"); },
    readDefaults: async () => ({ theme: "dark" }),
    workmodeCommand: "",
    now: () => at,
  });
  const snapshot = await measurer.getSnapshot();
  assert.deepEqual(validateSnapshot(snapshot).errors, []);
  assert.equal(snapshot.measuredAtMs, at.getTime());
  assert.equal(isStale(snapshot, { now: at.getTime() + 1000 }), false);
});

test("validateSnapshot rejects anything that is not exactly one bit or not this contract", () => {
  const bad = documentedSnapshot();
  bad.lit = 1;
  bad.mode = "dimmer";
  bad.identity.signalLayer = "8-bit";
  bad.options = [{ id: "aside_awake", label: "Aside awake", value: "on", lit: "yes" }];
  bad.parts = [{ id: "unknown-part", status: "running", detail: "x" }];
  const errorPaths = validateSnapshot(bad).errors.map((error) => error.path);
  for (const expected of ["lit", "mode", "identity.signalLayer", "options[0].lit", "options", "parts[0].id"]) {
    assert.ok(errorPaths.includes(expected), `expected an error at ${expected}, got ${errorPaths.join(", ")}`);
  }
  assert.equal(validateSnapshot(null).ok, false);
  assert.equal(validateSnapshot([]).ok, false);
});

test("B7-4: isStale treats a missing, old or impossible timestamp as unknown, never as lit", () => {
  const now = 10_000_000;
  assert.equal(isStale({ measuredAtMs: now - 1000 }, { now }), false);
  assert.equal(isStale({ measuredAtMs: now - 120_000 }, { now }), false);
  assert.equal(isStale({ measuredAtMs: now - 120_001 }, { now }), true);
  assert.equal(isStale({ measuredAtMs: now - 5000 }, { now, maxAgeMs: 4000 }), true);
  for (const snapshot of [{}, { measuredAt: "09:15" }, { measuredAtMs: "1" }, { measuredAtMs: NaN }, { measuredAtMs: Infinity }, null, undefined]) {
    assert.equal(isStale(snapshot, { now }), true, JSON.stringify(snapshot));
  }
  assert.equal(isStale({ measuredAtMs: now + 600_000 }, { now }), true, "a reading from the future is not trusted either");
  assert.equal(isStale({ measuredAtMs: Date.now() - 1000 }), false, "now defaults to Date.now()");
  assert.equal(isStale({ measuredAtMs: Date.now() - 200_000 }), true);
});
