import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMeasurer } from "../daemon/measure.mjs";
import { loadContracts, validateSnapshot } from "../lib/contract.mjs";

const schema = readFileSync(fileURLToPath(new URL("../contracts/schema.md", import.meta.url)), "utf8");

function documentedSnapshot() {
  const section = schema.split("### `GET /v1/snapshot`")[1];
  const block = /```json\n([\s\S]*?)\n```/.exec(section);
  assert.ok(block, "schema.md must keep a JSON example under GET /v1/snapshot");
  return JSON.parse(block[1]);
}

test("loadContracts reads the 1-bit identity and the three-part catalog", () => {
  const contracts = loadContracts();
  assert.equal(contracts.identity.signalLayer, "1-bit");
  assert.deepEqual(contracts.partIds, ["aside-pulse", "awake", "aside"]);
  assert.deepEqual([...contracts.modes], ["aside_awake", "agent_working"]);
});

test("the snapshot documented in schema.md passes validateSnapshot", () => {
  const result = validateSnapshot(documentedSnapshot());
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
});

test("a snapshot measured by the daemon passes validateSnapshot", async () => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "aside-pulse-contract-"));
  const measurer = createMeasurer({
    homeDir: sandbox,
    stateDir: path.join(sandbox, "state"),
    execFileAsync: async () => { throw new Error("offline"); },
    readDefaults: async () => ({ theme: "dark" }),
    workmodeCommand: "",
  });
  const result = validateSnapshot(await measurer.getSnapshot());
  assert.deepEqual(result.errors, []);
});

test("validateSnapshot rejects anything that is not exactly one bit or not this contract", () => {
  const bad = documentedSnapshot();
  bad.lit = 1;
  bad.mode = "dimmer";
  bad.identity.signalLayer = "8-bit";
  bad.options = [{ id: "aside_awake", label: "Aside awake", value: "on", lit: "yes" }];
  bad.parts = [{ id: "unknown-part", status: "running", detail: "x" }];
  const paths = validateSnapshot(bad).errors.map((error) => error.path);
  for (const expected of ["lit", "mode", "identity.signalLayer", "options[0].lit", "options", "parts[0].id"]) {
    assert.ok(paths.includes(expected), `expected an error at ${expected}, got ${paths.join(", ")}`);
  }
  assert.equal(validateSnapshot(null).ok, false);
  assert.equal(validateSnapshot([]).ok, false);
});
