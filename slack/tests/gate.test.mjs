import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HaltedError, TRACE_GENESIS, boundUntrusted, createKillSwitch, createTraceSink, haltOnStop, isOwner, isValidResponseUrl, verifyTrace } from "../lib/gate.mjs";

const tempFile = () => path.join(mkdtempSync(path.join(os.tmpdir(), "aside-kit-gate-")), "nested", "trace.jsonl");

test("trace sink chains entries by SHA-256 and verifies intact logs", () => {
  const file = tempFile();
  const sink = createTraceSink({ filePath: file, now: () => new Date("2026-01-02T03:04:05.000Z") });
  const a = sink.append("post", { channel: "C1" });
  const b = sink.append("click", { choice: 2 });
  assert.equal(a.prevHash, TRACE_GENESIS);
  assert.equal(b.prevHash, a.hash);
  assert.match(b.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual([a.seq, b.seq], [0, 1]);
  const result = sink.verify();
  assert.deepEqual({ ok: result.ok, brokenAt: result.brokenAt, count: result.count }, { ok: true, brokenAt: null, count: 2 });
  assert.equal(result.head, sink.head());
  assert.equal(verifyTrace(readFileSync(file, "utf8")).ok, true);
  assert.equal(verifyTrace([]).ok, true);
});

test("verifyTrace names the first entry that was edited, removed, reordered or forged", () => {
  const sink = createTraceSink({ filePath: tempFile() });
  for (let i = 0; i < 4; i += 1) sink.append("step", { i });
  const lines = sink.lines();

  const edited = [...lines];
  edited[1] = edited[1].replace('"i":1', '"i":9');
  assert.deepEqual([verifyTrace(edited).ok, verifyTrace(edited).brokenAt], [false, 1]);

  const removed = [lines[0], lines[2], lines[3]];
  assert.equal(verifyTrace(removed).brokenAt, 1);

  const swapped = [lines[0], lines[2], lines[1], lines[3]];
  assert.equal(verifyTrace(swapped).ok, false);

  const forged = JSON.parse(lines[1]);
  forged.data = { i: 99 };
  const reHashed = [lines[0], JSON.stringify(forged), ...lines.slice(2)];
  assert.equal(verifyTrace(reHashed).brokenAt, 1);

  assert.equal(verifyTrace([lines[0], "not json", lines[2]]).brokenAt, 1);
  assert.equal(verifyTrace(lines, { anchor: sink.head() }).ok, true);
  const truncated = verifyTrace(lines.slice(0, 3), { anchor: sink.head() });
  assert.deepEqual([truncated.ok, truncated.reason], [false, "anchor_mismatch"]);
});

test("trace sink continues an existing chain and refuses a broken file", () => {
  const file = tempFile();
  const first = createTraceSink({ filePath: file });
  first.append("one");
  const second = createTraceSink({ filePath: file });
  const entry = second.append("two");
  assert.equal(entry.seq, 1);
  assert.equal(second.verify().ok, true);

  writeFileSync(file, readFileSync(file, "utf8").replace('"event":"one"', '"event":"uno"'));
  assert.throws(() => createTraceSink({ filePath: file }), /broken at entry 0/);
  assert.throws(() => createTraceSink({}), TypeError);
});

test("trace sink scrubs token-like strings before hashing", () => {
  const file = tempFile();
  const sink = createTraceSink({ filePath: file });
  const token = ["xo", "xb-123456-abcdef"].join("");
  sink.append("leak", { note: `bearer ${token}` });
  assert.equal(readFileSync(file, "utf8").includes(token), false);
  assert.equal(sink.verify().ok, true);
});

test("kill switch aborts the signal, fires onHalt once and blocks later actions", () => {
  const seen = [];
  const kill = createKillSwitch({ onHalt: (state) => seen.push(state) });
  assert.equal(kill.isHalted(), false);
  assert.equal(kill.signal.aborted, false);
  kill.assertActive();

  const state = kill.halt("stop button", { channel: "C1" });
  assert.equal(kill.isHalted(), true);
  assert.equal(kill.signal.aborted, true);
  assert.ok(kill.signal.reason instanceof HaltedError);
  assert.equal(state.reason, "stop button");
  assert.throws(() => kill.assertActive(), (error) => error instanceof HaltedError && error.code === "ERR_KILL_SWITCH_HALTED" && error.meta.channel === "C1");

  kill.halt("second stop");
  assert.equal(seen.length, 1);
  assert.equal(kill.state().reason, "stop button");
});

test("kill switch survives a failing onHalt and aborts in-flight work", async () => {
  const kill = createKillSwitch({ onHalt: () => { throw new Error("boom"); } });
  const inFlight = new Promise((resolve, reject) => {
    kill.signal.addEventListener("abort", () => reject(kill.signal.reason), { once: true });
  });
  kill.halt("stop");
  await assert.rejects(inFlight, HaltedError);
  const asyncFail = createKillSwitch({ onHalt: async () => { throw new Error("late boom"); } });
  asyncFail.halt("stop");
  assert.equal(asyncFail.isHalted(), true);
});

test("haltOnStop reacts only to agent_session_stopped and bounds its metadata", () => {
  const kill = createKillSwitch();
  assert.deepEqual(haltOnStop(kill, { type: "message" }), { halted: false });
  assert.equal(kill.isHalted(), false);
  const result = haltOnStop(kill, { type: "agent_session_stopped", channel_id: "D1", thread_ts: "1700.0001" });
  assert.equal(result.halted, true);
  assert.deepEqual(result.state.meta, { channel: "D1", thread: "1700.0001" });
  assert.equal(kill.isHalted(), true);
  const long = createKillSwitch();
  haltOnStop(long, { type: "agent_session_stopped", channel_id: "C".repeat(500) });
  assert.ok(long.state().meta.channel.length < 100);
});

test("isValidResponseUrl accepts only https://hooks.slack.com", () => {
  assert.equal(isValidResponseUrl("https://hooks.slack.com/commands/T1/2/3"), true);
  for (const bad of ["http://hooks.slack.com/x", "https://example.com/x", "https://hooks.slack.com.evil.example/x", "https://user:pw@" + "hooks.slack.com/x", "https://hooks.slack.com:8443/x", "not a url", "", undefined, `https://hooks.slack.com/${"a".repeat(3000)}`]) {
    assert.equal(isValidResponseUrl(bad), false, String(bad).slice(0, 40));
  }
});

test("boundUntrusted strips control characters and caps length", () => {
  assert.equal(boundUntrusted("a\u0000b\u0007c\nd\te"), "abc\nd\te");
  assert.equal(boundUntrusted("x".repeat(10), { maxChars: 4 }), "xxxx [truncated]");
  assert.equal(boundUntrusted(undefined), "");
});

test("owner checks stay fail-closed through the gate re-export", () => {
  assert.equal(isOwner("U1", {}), false);
  assert.equal(isOwner("U1", { SLACK_OWNER_ID: "U1" }), true);
  assert.equal(isOwner("U2", { SLACK_OWNER_ID: "U1" }), false);
  assert.equal(isOwner("U2", { ALLOW_ANY_USER: "1" }), true);
});
