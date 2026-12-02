import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSessions, sessionDirsFromEnv } from "../../pulse/daemon/sessions.mjs";

const sandbox = () => mkdtempSync(path.join(os.tmpdir(), "aside-kit-sessions-"));

function writeSession(dir, name, data, { asDir = false, ageMs = 0, now = Date.now() } = {}) {
  if (asDir) {
    mkdirSync(path.join(dir, name), { recursive: true });
    const file = path.join(dir, name, "status.json");
    writeFileSync(file, JSON.stringify(data));
    if (ageMs) { const t = (now - ageMs) / 1000; utimesSync(file, t, t); }
    return file;
  }
  const file = path.join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(data));
  if (ageMs) { const t = (now - ageMs) / 1000; utimesSync(file, t, t); }
  return file;
}

test("no dirs means idle with zero counts", () => {
  assert.deepEqual(createSessions({ dirs: [] }).read(), { state: "idle", counts: { idle: 0, working: 0, blocked: 0 } });
  assert.deepEqual(createSessions().read(), { state: "idle", counts: { idle: 0, working: 0, blocked: 0 } });
});

test("aggregation priority is blocked over working over idle, across flat files and status.json dirs", () => {
  const dir = sandbox();
  writeSession(dir, "a", { state: "idle" });
  assert.equal(createSessions({ dirs: [dir] }).read().state, "idle");
  writeSession(dir, "b", { state: "working" }, { asDir: true });
  assert.equal(createSessions({ dirs: [dir] }).read().state, "working");
  writeSession(dir, "c", { state: "blocked" });
  const read = createSessions({ dirs: [dir] }).read();
  assert.equal(read.state, "blocked");
  assert.deepEqual(read.counts, { idle: 1, working: 1, blocked: 1 });
  rmSync(dir, { recursive: true, force: true });
});

test("files older than staleAfterMs are ignored", () => {
  const dir = sandbox();
  const now = Date.now();
  writeSession(dir, "stale", { state: "working" }, { ageMs: 200_000, now });
  writeSession(dir, "fresh", { state: "idle" }, { ageMs: 10_000, now });
  const read = createSessions({ dirs: [dir], now: () => now }).read();
  assert.equal(read.state, "idle");
  assert.deepEqual(read.counts, { idle: 1, working: 0, blocked: 0 });
  rmSync(dir, { recursive: true, force: true });
});

test("malformed files, unknown states and unreadable dirs are ignored", () => {
  const dir = sandbox();
  writeSession(dir, "bad-state", { state: "running" });
  writeSession(dir, "no-state", { title: "hello" });
  writeSession(dir, "broken", null);
  writeFileSync(path.join(dir, "garbage.json"), "{not json");
  const read = createSessions({ dirs: [dir, path.join(dir, "missing")] }).read();
  assert.deepEqual(read, { state: "idle", counts: { idle: 0, working: 0, blocked: 0 } });
  rmSync(dir, { recursive: true, force: true });
});

test("extra fields in a status file never leak into read() output", () => {
  const dir = sandbox();
  writeSession(dir, "leaky", { state: "working", message: "secret detail", title: "private task", text: "prompt text", path: "/secret" });
  const read = createSessions({ dirs: [dir] }).read();
  assert.deepEqual(Object.keys(read).sort(), ["counts", "state"]);
  assert.deepEqual(Object.keys(read.counts).sort(), ["blocked", "idle", "working"]);
  assert.equal(JSON.stringify(read).includes("secret"), false);
  assert.equal(JSON.stringify(read).includes("private"), false);
  rmSync(dir, { recursive: true, force: true });
});

test("sessionDirsFromEnv reads only ASIDE_PULSE_SESSION_DIRS split on the path delimiter", () => {
  assert.deepEqual(sessionDirsFromEnv({}), []);
  assert.deepEqual(sessionDirsFromEnv({ ASIDE_PULSE_SESSION_DIRS: "" }), []);
  assert.deepEqual(sessionDirsFromEnv({ ASIDE_PULSE_SESSION_DIRS: `/a${path.delimiter}/b` }), ["/a", "/b"]);
  assert.deepEqual(sessionDirsFromEnv({ ASIDE_PULSE_SESSION_DIRS: ` /a ${path.delimiter} ${path.delimiter}/b ` }), ["/a", "/b"]);
});
