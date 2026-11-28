import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, "scripts/slack-feature.mjs");

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-slack-feature-"));
  const configPath = path.join(dir, "features.json");
  const env = { ...process.env, ASIDE_SLACK_FEATURES_CONFIG: configPath };
  delete env.SLACK_FEATURES_CONFIG;
  return { dir, configPath, env };
}

function run(env, args) {
  return execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
}

test("slack-feature ls --json lists the three bundled lab plugins", () => {
  const { env } = fixture();
  const rows = JSON.parse(run(env, ["ls", "--json"]));
  assert.deepEqual(rows.map((row) => row.id), ["streaming-plan", "block-kit-demo", "slash-commands"]);
  assert.deepEqual(rows.map((row) => row.enabled), [false, false, false]);
  assert.ok(rows.every((row) => row.name && row.version && Array.isArray(row.scopes)));
});

test("slack-feature on, off and toggle update the configured features.json", () => {
  const { env, configPath } = fixture();
  assert.match(run(env, ["on", "streaming-plan"]), /streaming-plan is now ON/);
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).features["streaming-plan"], true);

  assert.match(run(env, ["toggle", "streaming-plan"]), /streaming-plan is now OFF/);
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).features["streaming-plan"], false);

  assert.match(run(env, ["toggle", "streaming-plan"]), /streaming-plan is now ON/);
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).features["streaming-plan"], true);

  assert.match(run(env, ["off", "streaming-plan"]), /streaming-plan is now OFF/);
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).features["streaming-plan"], false);

  const rows = JSON.parse(run(env, ["ls", "--json"]));
  assert.equal(rows.find((row) => row.id === "streaming-plan").enabled, false);
});

test("slack-feature rejects unknown features and invalid arguments without writing config", () => {
  const { env, configPath } = fixture();
  const unknown = spawnSync(process.execPath, [cli, "on", "missing"], { env, encoding: "utf8" });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown feature/);
  const invalid = spawnSync(process.execPath, [cli, "toggle"], { env, encoding: "utf8" });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /usage: toggle <id>/);
  assert.equal(JSON.parse(run(env, ["ls", "--json"])).length, 3);
  assert.equal(existsSync(configPath), false);
});
