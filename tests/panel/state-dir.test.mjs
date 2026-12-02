import test from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureStateDir, resolveStateDir } from "../../panel/slack/state-dir.mjs";

test("the state directory resolves in a fixed precedence: panel override, legacy override, XDG, LOCALAPPDATA, home default", () => {
  const env = {
    ASIDE_PANEL_STATE_DIR: "/tmp/panel-state",
    SLACK_BUTTONS_STATE_DIR: "/tmp/legacy-state",
    XDG_STATE_HOME: "/tmp/xdg",
    LOCALAPPDATA: "/tmp/local-app-data",
  };
  assert.equal(resolveStateDir({ ...env }), "/tmp/panel-state");
  assert.equal(resolveStateDir({ ...env, ASIDE_PANEL_STATE_DIR: "" }), "/tmp/legacy-state");
  assert.equal(resolveStateDir({ ...env, ASIDE_PANEL_STATE_DIR: "", SLACK_BUTTONS_STATE_DIR: "" }), path.join("/tmp/xdg", "aside-kit-slack"));
  assert.equal(resolveStateDir({ ...env, ASIDE_PANEL_STATE_DIR: "", SLACK_BUTTONS_STATE_DIR: "", XDG_STATE_HOME: "" }), path.join("/tmp/local-app-data", "aside-kit-slack"));
  assert.equal(resolveStateDir({}), path.join(os.homedir(), ".local", "state", "aside-kit-slack"));
});

test("empty and whitespace overrides fall through to the next source", () => {
  assert.equal(resolveStateDir({ ASIDE_PANEL_STATE_DIR: "   ", SLACK_BUTTONS_STATE_DIR: "/tmp/legacy-state" }), "/tmp/legacy-state");
  assert.equal(resolveStateDir({ XDG_STATE_HOME: "  ", LOCALAPPDATA: "/tmp/local-app-data" }), path.join("/tmp/local-app-data", "aside-kit-slack"));
});

test("overrides are trimmed", () => {
  assert.equal(resolveStateDir({ ASIDE_PANEL_STATE_DIR: "  /tmp/panel-state  " }), "/tmp/panel-state");
});

test("ensureStateDir creates the directory with owner-only permissions", () => {
  const dir = path.join(os.tmpdir(), `aside-kit-state-test-${process.pid}`, "nested");
  const made = ensureStateDir(dir);
  assert.equal(made, dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});
