import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HaltedError, TRACE_GENESIS, boundUntrusted, createGate, createGateInternal, createTraceSink, haltOnStop, isOwner, isValidResponseUrl, readHaltLatch, scrubText, verifyTrace } from "../lib/gate.mjs";
import { composeMessage } from "../lib/output.mjs";
import { renderMessage } from "../lib/render.mjs";

const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "aside-kit-gate-"));
const tempFile = () => path.join(tempDir(), "nested", "trace.jsonl");
const events = (file) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));

const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
};
// What a writer with file access can do: recompute every hash from the first entry on.
const rewriteChain = (entries) => {
  let previous = TRACE_GENESIS;
  return entries.map((item, seq) => {
    const entry = { seq, at: item.at, event: item.event, data: item.data, prevHash: previous };
    entry.hash = crypto.createHash("sha256").update(canonical(entry)).digest("hex");
    previous = entry.hash;
    return JSON.stringify(entry);
  });
};

function setup(options = {}) {
  const dir = options.dir || tempDir();
  const errors = [];
  const gate = createGate({ ownerId: "UOWNER", stateDir: dir, onError: (where, error) => errors.push(`${where}: ${error.message}`), ...options.gate });
  const message = composeMessage({ owner: "demo", task: "gate test", body: "Ship it?", choices: ["Ship", "Wait"], recommended: 1, closing: "Waiting on you." });
  const ask = gate.ask(message);
  const block = renderMessage(message, { ask }).blocks[1];
  const click = (user = "UOWNER", index = 0) => ({ user: { id: user }, channel: { id: "D1" }, message: { ts: "1.1" }, actions: [{ ...block.elements[index], block_id: block.block_id }] });
  return { dir, gate, message, ask, block, click, errors };
}

// ---- trace ----------------------------------------------------------------------------------------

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
  assert.equal(verifyTrace([lines[0], lines[2], lines[3]]).brokenAt, 1);
  assert.equal(verifyTrace([lines[0], lines[2], lines[1], lines[3]]).ok, false);

  const forged = JSON.parse(lines[1]);
  forged.data = { i: 99 };
  assert.equal(verifyTrace([lines[0], JSON.stringify(forged), ...lines.slice(2)]).brokenAt, 1);
  assert.equal(verifyTrace([lines[0], "not json", lines[2]]).brokenAt, 1);
});

test("B4-5: verifyTrace rejects fields the hash does not cover", () => {
  const sink = createTraceSink({ filePath: tempFile() });
  sink.append("one");
  sink.append("two");
  const lines = sink.lines();
  const extra = JSON.parse(lines[1]);
  extra.approvedBy = "someone";
  const result = verifyTrace([lines[0], JSON.stringify(extra)]);
  assert.deepEqual([result.ok, result.brokenAt, result.reason], [false, 1, "unknown_field"]);
  const missing = JSON.parse(lines[1]);
  delete missing.data;
  assert.equal(verifyTrace([lines[0], JSON.stringify(missing)]).reason, "bad_entry");
});

test("B4-2: a full rewrite passes alone, and is caught by an anchor kept outside the file", () => {
  const sink = createTraceSink({ filePath: tempFile() });
  sink.append("action.accepted", { label: "1. Delete prod" });
  sink.append("action.accepted", { label: "2. Keep prod" });
  sink.append("halt", { reason: "stop" });
  const anchor = sink.head().slice(0, 12);
  const entries = sink.lines().map((line) => JSON.parse(line));

  entries[0].data = { label: "1. Harmless" };
  const rewritten = rewriteChain(entries.slice(0, 2));
  assert.equal(verifyTrace(rewritten).ok, true, "local hashes alone cannot see a rewrite");
  const caught = verifyTrace(rewritten, { anchor });
  assert.deepEqual([caught.ok, caught.reason], [false, "anchor_mismatch"]);

  const truncated = verifyTrace(sink.lines().slice(0, 2), { anchor });
  assert.deepEqual([truncated.ok, truncated.reason], [false, "anchor_mismatch"]);
  assert.equal(verifyTrace(sink.lines(), { anchor }).ok, true);
  assert.equal(verifyTrace(sink.lines(), { anchor: sink.head() }).ok, true);
  assert.equal(verifyTrace(sink.lines(), { anchor: "abc" }).reason, "bad_anchor");
});

test("B4-3: two writers extend one chain instead of forking it", () => {
  const file = tempFile();
  const first = createTraceSink({ filePath: file });
  const second = createTraceSink({ filePath: file });
  first.append("a");
  second.append("b");
  first.append("c");
  second.append("d");
  const result = createTraceSink({ filePath: file }).verify();
  assert.deepEqual([result.ok, result.count], [true, 4]);
  assert.deepEqual(events(file).map((entry) => entry.event), ["a", "b", "c", "d"]);
});

test("B4-3: a torn final line is quarantined, recorded as trace.recovered, and appending continues", () => {
  const file = tempFile();
  const sink = createTraceSink({ filePath: file, now: () => new Date("2026-02-03T04:05:06.789Z") });
  sink.append("one");
  sink.append("two");
  appendFileSync(file, '{"seq":2,"at":"2026-02-03T04:05');
  const reopened = createTraceSink({ filePath: file, now: () => new Date("2026-02-03T04:05:06.789Z") });
  reopened.append("three");

  assert.deepEqual(events(file).map((entry) => entry.event), ["one", "two", "trace.recovered", "three"]);
  assert.equal(reopened.verify().ok, true);
  const torn = readdirSync(path.dirname(file)).filter((name) => name.startsWith("trace.torn-"));
  assert.equal(torn.length, 1);
  assert.match(readFileSync(path.join(path.dirname(file), torn[0]), "utf8"), /"seq":2/);
  assert.equal(events(file)[2].data.quarantined, torn[0]);
});

test("a chain broken before the last line is a real tamper signal, not a torn write", () => {
  const file = tempFile();
  const sink = createTraceSink({ filePath: file });
  sink.append("one");
  sink.append("two");
  writeFileSync(file, readFileSync(file, "utf8").replace('"event":"one"', '"event":"uno"'));
  assert.doesNotThrow(() => createTraceSink({ filePath: file }));
  assert.throws(() => createTraceSink({ filePath: file }).append("three"), (error) => error.code === "ERR_TRACE_BROKEN" && /broken at entry 0/.test(error.message));
  assert.throws(() => createTraceSink({}), TypeError);
});

test("the trace lock recovers from a stale lock and times out on a live one", () => {
  const file = tempFile();
  const sink = createTraceSink({ filePath: file, lockTimeoutMs: 80, staleLockMs: 5000 });
  sink.append("first");
  const lock = `${file}.lock`;
  writeFileSync(lock, "999999\n");
  assert.throws(() => sink.append("blocked"), (error) => error.code === "ERR_TRACE_LOCK");
  const old = new Date(Date.now() - 60000);
  utimesSync(lock, old, old);
  sink.append("after stale lock");
  assert.equal(existsSync(lock), false);
  assert.deepEqual(events(file).map((entry) => entry.event), ["first", "after stale lock"]);
});

test("B4-4: scrubbing covers bot, user and app-level tokens and webhook secret paths", () => {
  const file = tempFile();
  const sink = createTraceSink({ filePath: file });
  const appToken = ["xa", "pp-1-A0123-456-deadbeef"].join("");
  const botToken = ["xo", "xb-123-abc"].join("");
  const hook = "https://hooks.slack.com/actions/T1/B2/secretpart";
  const command = "hooks.slack.com/commands/T1/B2/anothersecret";
  sink.append("leak", { app: appToken, bot: botToken, list: [hook, command], nested: { note: `see ${hook}` } });
  const text = readFileSync(file, "utf8");
  for (const secret of [appToken, botToken, "secretpart", "anothersecret"]) assert.equal(text.includes(secret), false, secret);
  assert.equal(sink.verify().ok, true);
  assert.equal(scrubText(`x ${appToken} ${hook}`), "x xox... https://hooks.slack.com/actions/...");
  assert.equal(scrubText(command), "hooks.slack.com/commands/...");
});

// ---- gate: admit ------------------------------------------------------------------------------------

test("S2: admit judges in a fixed order and traces every verdict", () => {
  const { gate, click, dir, ask } = setup();
  const accepted = gate.admit(click());
  assert.equal(accepted.ok, true);
  assert.equal(accepted.askId, ask.id);
  assert.match(accepted.traceHead, /^[0-9a-f]{64}$/);
  assert.equal(gate.traceHead(), accepted.traceHead);

  assert.deepEqual(gate.admit(click()), { ok: false, reason: "replayed" });
  assert.deepEqual(gate.admit(click("UOTHER")), { ok: false, reason: "not_owner" });
  gate.halt("stop button");
  assert.deepEqual(gate.admit(click()), { ok: false, reason: "halted" });

  const log = events(path.join(dir, "trace.jsonl"));
  assert.deepEqual(log.map((entry) => [entry.event, entry.data.reason].filter(Boolean).join(":")), ["action.accepted", "action.rejected:replayed", "action.rejected:not_owner", "halt:stop button", "action.rejected:halted"]);
  assert.equal(gate.verify().ok, true);
  assert.equal(gate.verify({ anchor: accepted.traceHead.slice(0, 12) }).ok, true);
});

test("owner is checked before halted, and the owner comes from the argument, never from process.env", () => {
  const saved = { owner: process.env.SLACK_OWNER_ID, any: process.env.ALLOW_ANY_USER };
  process.env.SLACK_OWNER_ID = "UENV";
  process.env.ALLOW_ANY_USER = "1";
  try {
    const { gate, click } = setup();
    assert.deepEqual(gate.admit(click("UENV")), { ok: false, reason: "not_owner" });
    gate.halt("stop");
    assert.deepEqual(gate.admit(click("UENV")), { ok: false, reason: "not_owner" });
    assert.deepEqual(gate.admit(click("UOWNER")), { ok: false, reason: "halted" });
  } finally {
    for (const [key, value] of [["SLACK_OWNER_ID", saved.owner], ["ALLOW_ANY_USER", saved.any]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.throws(() => createGate({ stateDir: tempDir() }), (error) => error.code === "ERR_OWNER_REQUIRED");
  assert.throws(() => createGate({ ownerId: "  ", stateDir: tempDir() }), TypeError);
  assert.throws(() => createGate({ ownerId: "U1" }), /stateDir/);
});

test("B3: a click with no open ask record is refused, whether it was spent or never existed", () => {
  const { gate, block, ask } = setup();
  const forged = { user: { id: "UOWNER" }, channel: { id: "D1" }, message: { ts: "9.9" }, actions: [{ ...block.elements[0], block_id: `choices:${"ab".repeat(8)}` }] };
  assert.deepEqual(gate.admit(forged), { ok: false, reason: "unknown" });
  const legacy = { user: { id: "UOWNER" }, channel: { id: "D1" }, message: { ts: "9.9" }, actions: [{ ...block.elements[0], block_id: "choices" }] };
  assert.deepEqual(gate.admit(legacy), { ok: false, reason: "unknown" });
  const traversal = { ...forged, actions: [{ ...block.elements[0], block_id: "choices:../../etc/passwd" }] };
  assert.deepEqual(gate.admit(traversal), { ok: false, reason: "unknown" });
  assert.equal(gate.admit({ user: { id: "UOWNER" }, actions: [{ ...block.elements[0], block_id: block.block_id }] }).ok, true);
  assert.equal(readdirSync(path.join(gate.stateDir, "posts", "done")).includes(`${ask.id}.json`), true);
});

test("B3: an expired ask is rejected as expired and cannot be replayed afterwards", () => {
  let clock = Date.parse("2026-05-01T00:00:00Z");
  const { gate, click, ask } = setup({ gate: { now: () => new Date(clock), askTtlMs: 60_000 } });
  assert.equal(ask.expiresAt, clock + 60_000);
  clock += 61_000;
  assert.deepEqual(gate.admit(click()), { ok: false, reason: "expired" });
  assert.deepEqual(gate.admit(click()), { ok: false, reason: "replayed" });
  const dayLater = setup();
  assert.equal(dayLater.ask.expiresAt - JSON.parse(readFileSync(path.join(dayLater.dir, "posts", `${dayLater.ask.id}.json`), "utf8")).createdAt, 24 * 60 * 60 * 1000);
});

test("B3: two receivers sharing a state dir cannot both admit the same click", () => {
  const first = setup();
  const second = createGate({ ownerId: "UOWNER", stateDir: first.dir });
  const results = [first.gate.admit(first.click()), second.admit(first.click())];
  assert.deepEqual(results.map((result) => result.ok).sort(), [false, true]);
  assert.equal(results.find((result) => !result.ok).reason, "replayed");
});

test("B3: a typed reply and a click race through the same claim, and thread replies are matched", () => {
  const { gate, ask, click } = setup();
  assert.equal(gate.bind(ask, { channel: "D1", ts: "2.2", thread: "1.1" }), true);
  const reply = gate.consume({ user: "UOWNER", channel: "D1", thread: "1.1", text: "do option 1" });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.asks.map((item) => [item.id, item.ts, item.thread_ts]), [[ask.id, "2.2", "1.1"]]);
  assert.deepEqual(gate.admit(click()), { ok: false, reason: "replayed" });
  assert.deepEqual(gate.consume({ user: "UOWNER", channel: "D1", thread: "1.1" }).asks, []);

  const other = setup();
  assert.equal(other.gate.admit(other.click()).ok, true);
  other.gate.bind(other.ask, { channel: "D1", ts: "2.2", thread: "1.1" });
  assert.deepEqual(other.gate.consume({ user: "UOWNER", channel: "D1", thread: "1.1" }).asks, []);

  const stranger = setup();
  stranger.gate.bind(stranger.ask, { channel: "D1", ts: "3.3", thread: "3.3" });
  assert.equal(stranger.gate.consume({ user: "UOTHER", channel: "D1", thread: "3.3" }).reason, "not_owner");
  assert.equal(stranger.gate.consume({ user: "UOWNER", channel: "D1", thread: "3.3" }).asks.length, 1);
});

test("gate.ask only takes composed messages and refuses to register while halted", () => {
  const { gate } = setup();
  assert.throws(() => gate.ask("**demo / raw**\n\nbody\n\nAll set."), TypeError);
  gate.halt("stop");
  const message = composeMessage({ owner: "demo", task: "late ask", body: "body", closing: "All set." });
  assert.throws(() => gate.ask(message), (error) => error instanceof HaltedError);
});

// ---- gate: halt -------------------------------------------------------------------------------------

test("B2: halt writes the latch synchronously, aborts the signal, fires onHalt once, and survives a restart", () => {
  const fired = [];
  const { gate, dir } = setup({ gate: { onHalt: (state) => fired.push(state.reason) } });
  assert.equal(gate.isHalted(), false);
  assert.equal(gate.signal.aborted, false);
  gate.assertActive();

  const state = gate.halt("stop button", { channel: "D1", thread: "1.1" });
  const latch = JSON.parse(readFileSync(path.join(dir, "halted.json"), "utf8"));
  assert.deepEqual(Object.keys(latch).sort(), ["at", "channel", "reason", "thread"]);
  assert.deepEqual([latch.reason, latch.channel, latch.thread], ["stop button", "D1", "1.1"]);
  assert.equal(state.reason, "stop button");
  assert.ok(gate.signal.reason instanceof HaltedError);
  assert.throws(() => gate.assertActive(), (error) => error.code === "ERR_KILL_SWITCH_HALTED" && error.meta.channel === "D1");
  gate.halt("second stop");
  assert.deepEqual(fired, ["stop button"]);
  assert.equal(gate.state().reason, "stop button");

  const restarted = createGate({ ownerId: "UOWNER", stateDir: dir });
  assert.equal(restarted.isHalted(), true);
  assert.equal(restarted.signal.aborted, true);
  assert.equal(restarted.state().reason, "stop button");
  assert.equal(readHaltLatch(dir).thread, "1.1");
});

test("B2: a halt written by another process is seen without a restart", () => {
  const { gate, dir } = setup();
  writeFileSync(path.join(dir, "halted.json"), JSON.stringify({ reason: "from the toolbar", channel: "", thread: "", at: "2026-01-01T00:00:00Z" }));
  assert.equal(gate.isHalted(), true);
  assert.equal(gate.signal.aborted, true);
  writeFileSync(path.join(dir, "halted.json"), "{not json");
  assert.equal(readHaltLatch(dir).reason, "unreadable halt latch");
});

test("B2: only the owner resumes, which removes the latch and leaves a resume entry in the trace", () => {
  const { gate, dir, click } = setup();
  gate.halt("stop");
  assert.equal(gate.resume("UOTHER"), false);
  assert.equal(existsSync(path.join(dir, "halted.json")), true);
  assert.equal(gate.isHalted(), true);
  assert.equal(gate.resume("UOWNER"), true);
  assert.equal(existsSync(path.join(dir, "halted.json")), false);
  assert.equal(gate.isHalted(), false);
  assert.equal(gate.signal.aborted, false);
  assert.equal(createGate({ ownerId: "UOWNER", stateDir: dir }).isHalted(), false);
  assert.equal(events(path.join(dir, "trace.jsonl")).some((entry) => entry.event === "resume" && entry.data.by === "UOWNER"), true);
  assert.equal(gate.admit(click()).ok, true, "an ask that was never clicked is still open after resume");
});

test("B4-1: halting happens before tracing, so a broken trace never blocks a halt", () => {
  const dir = tempDir();
  mkdirSync(path.join(dir, "trace.jsonl"));
  const fired = [];
  const errors = [];
  const gate = createGate({ ownerId: "UOWNER", stateDir: dir, onHalt: (state) => fired.push(state.reason), onError: (where) => errors.push(where) });
  gate.halt("stop");
  assert.equal(gate.isHalted(), true);
  assert.equal(gate.signal.aborted, true);
  assert.equal(existsSync(path.join(dir, "halted.json")), true);
  assert.deepEqual(fired, ["stop"]);
  assert.deepEqual(errors, ["trace halt"]);
});

test("onHalt failures are reported to onError, never swallowed, and never stop the halt", async () => {
  for (const onHalt of [() => { throw new Error("boom"); }, async () => { throw new Error("late boom"); }]) {
    const errors = [];
    const gate = createGate({ ownerId: "UOWNER", stateDir: tempDir(), onHalt, onError: (where, error) => errors.push(`${where}: ${error.message}`) });
    const inFlight = new Promise((resolve, reject) => gate.signal.addEventListener("abort", () => reject(gate.signal.reason), { once: true }));
    gate.halt("stop");
    await assert.rejects(inFlight, HaltedError);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(gate.isHalted(), true);
    assert.match(errors[0], /^onHalt: (late )?boom$/);
  }
});

test("haltOnStop reacts only to agent_session_stopped and bounds its metadata", () => {
  const { gate } = setup();
  assert.deepEqual(haltOnStop(gate, { type: "message" }), { halted: false });
  assert.equal(gate.isHalted(), false);
  const result = haltOnStop(gate, { type: "agent_session_stopped", channel_id: "D1", thread_ts: "1700.0001" });
  assert.equal(result.halted, true);
  assert.deepEqual(result.state.meta, { channel: "D1", thread: "1700.0001" });
  const long = setup();
  haltOnStop(long.gate, { type: "agent_session_stopped", channel_id: "C".repeat(500) });
  assert.ok(long.gate.state().channel.length < 100);
});

test("the internal builder takes an owner check at the boundary; the public door does not", () => {
  const dir = tempDir();
  const open = createGateInternal({ ownerCheck: () => true, stateDir: dir });
  assert.equal(open.isOwner("anyone"), true);
  assert.throws(() => createGateInternal({ stateDir: dir }), TypeError);
  const strict = createGate({ ownerId: "UOWNER", stateDir: tempDir(), ownerCheck: () => true });
  assert.equal(strict.isOwner("anyone"), false);
});

// ---- small helpers ----------------------------------------------------------------------------------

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
