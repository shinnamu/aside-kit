import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const stateModuleUrl = pathToFileURL(path.join(root, "lib/state-dir.mjs")).href;
const pythonCli = path.join(root, "scripts/slack_cli.py");

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of ["SLACK_BUTTONS_STATE_DIR", "XDG_STATE_HOME", "LOCALAPPDATA"]) delete env[key];
  return { ...env, ...extra };
}

function jsStateDir(env) {
  const out = execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `import { resolveStateDir } from ${JSON.stringify(stateModuleUrl)}; console.log(resolveStateDir());`,
  ], { env, encoding: "utf8" });
  return out.trim();
}

function pythonStateDir(env) {
  const out = execFileSync("python3", [pythonCli, "state-dir"], { env, encoding: "utf8" });
  return out.trim();
}

function assertSameStateDir(name, extra) {
  const env = cleanEnv(extra);
  assert.equal(jsStateDir(env), pythonStateDir(env), name);
  return jsStateDir(env);
}

test("JS and Python resolve the same explicit state directory override", () => {
  const dir = path.join(os.tmpdir(), "aside-kit-state-override");
  assert.equal(assertSameStateDir("override", { SLACK_BUTTONS_STATE_DIR: dir }), dir);
});

test("JS and Python resolve the same XDG state directory", () => {
  const xdg = path.join(os.tmpdir(), "aside-kit-xdg");
  assert.equal(assertSameStateDir("xdg", { XDG_STATE_HOME: xdg }), path.join(xdg, "aside-kit-slack"));
});

test("JS and Python resolve the same LOCALAPPDATA state directory", () => {
  const local = path.join(os.tmpdir(), "aside-kit-local-app-data");
  assert.equal(assertSameStateDir("local app data", { LOCALAPPDATA: local }), path.join(local, "aside-kit-slack"));
});

test("JS and Python resolve the same default home state directory", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "aside-kit-home-"));
  const expected = path.join(home, ".local", "state", "aside-kit-slack");
  assert.equal(assertSameStateDir("home default", { HOME: home }), expected);
});

test("empty overrides fall through in both implementations", () => {
  const xdg = path.join(os.tmpdir(), "aside-kit-xdg-empty-override");
  const env = cleanEnv({ SLACK_BUTTONS_STATE_DIR: "   ", XDG_STATE_HOME: xdg });
  assert.equal(jsStateDir(env), path.join(xdg, "aside-kit-slack"));
  assert.equal(pythonStateDir(env), path.join(xdg, "aside-kit-slack"));
});

test("python state-dir rejects unexpected arguments", () => {
  const result = spawnSync("python3", [pythonCli, "state-dir", "extra"], { encoding: "utf8" });
  assert.equal(result.status, 2);
});
