import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GET_METHODS, api, autoUnbuttonOnReply, bindKillSwitch, dispatchActionEvent, getKillSwitch, markProcessing, onAgentSessionStopped } from "../lib/slack-buttons.mjs";
import { createKillSwitch } from "../lib/gate.mjs";

const sandbox = () => mkdtempSync(path.join(os.tmpdir(), "aside-kit-buttons-"));
const withPost = (dir, channel, ts, body) => {
  mkdirSync(path.join(dir, "posts"), { recursive: true });
  const file = path.join(dir, "posts", `${channel}_${ts}.md`);
  writeFileSync(file, body, "utf8");
  return file;
};

test("the receiver shares the GET-aware transport and no longer calls reactions.add", () => {
  assert.equal(GET_METHODS.has("conversations.replies"), true);
  assert.equal(typeof api, "function");
  const source = readFileSync(fileURLToPath(new URL("../lib/slack-buttons.mjs", import.meta.url)), "utf8");
  assert.equal(source.includes("reactions.add"), false);
});

test("autoUnbuttonOnReply strips the buttons of a saved post when a human types a reply", async () => {
  const dir = sandbox();
  try {
    const saved = withPost(dir, "D1", "1700.0001", "**demo / handoff**\n\nbody");
    const calls = [];
    const apiFn = async (method, token, body) => { calls.push({ method, token, body }); return { ok: true }; };
    const result = await autoUnbuttonOnReply({ channel: "D1", thread: "1700.0001", text: "do option 1 right away", stateDir: dir, apiFn, token: "T", logFn: () => {}, now: new Date(2026, 10, 28, 13, 55) });
    assert.equal(result.cleared, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "chat.update");
    assert.equal(calls[0].body.blocks.some((block) => block.type === "actions"), false);
    assert.match(calls[0].body.blocks.at(-1).elements[0].text, /Replied in text "do option 1 right away" at 13:55/);
    assert.equal(existsSync(saved), false);
    assert.equal(existsSync(path.join(dir, "posts", "done", "D1_1700.0001.md")), true);

    const again = await autoUnbuttonOnReply({ channel: "D1", thread: "1700.0001", text: "second reply", stateDir: dir, apiFn, token: "T", logFn: () => {} });
    assert.deepEqual([again.cleared, calls.length], [false, 1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("autoUnbuttonOnReply makes no API call when no button post is open", async () => {
  const dir = sandbox();
  try {
    let called = 0;
    const apiFn = async () => { called += 1; return { ok: true }; };
    const none = await autoUnbuttonOnReply({ channel: "D1", thread: "1700.9999", text: "plain reply", stateDir: dir, apiFn, token: "T", logFn: () => {} });
    assert.deepEqual([none.cleared, none.reason, called], [false, "no-open-post", 0]);
    const noTarget = await autoUnbuttonOnReply({ channel: "D1", stateDir: dir, apiFn, token: "T" });
    assert.equal(noTarget.reason, "missing-target");
    withPost(dir, "D1", "1700.0002", "body");
    const noToken = await autoUnbuttonOnReply({ channel: "D1", thread: "1700.0002", stateDir: dir, apiFn });
    assert.deepEqual([noToken.reason, called], ["missing-token", 0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("autoUnbuttonOnReply keeps the saved post when Slack rejects the update", async () => {
  const dir = sandbox();
  try {
    const saved = withPost(dir, "D1", "1700.0003", "body");
    const logs = [];
    const result = await autoUnbuttonOnReply({ channel: "D1", thread: "1700.0003", text: "x", stateDir: dir, apiFn: async () => ({ ok: false, error: "message_not_found" }), token: "T", logFn: (...args) => logs.push(args) });
    assert.deepEqual([result.cleared, result.reason], [false, "message_not_found"]);
    assert.equal(existsSync(saved), true);
    assert.equal(logs[0][0], "error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("markProcessing uses assistant.threads by default and agent sessions when enabled", async () => {
  const calls = [];
  const apiFn = async (method, token, body) => { calls.push({ method, body }); return { ok: true }; };
  const base = { token: "T", channel: "D1", thread: "1.2", apiFn, logFn: () => {} };
  const plain = await markProcessing({ ...base, env: {} });
  assert.equal(plain.mode, "assistant.threads");
  assert.deepEqual(calls.map((call) => call.method), ["assistant.threads.setStatus"]);
  calls.length = 0;
  const sessions = await markProcessing({ ...base, env: { SLACK_AGENT_SESSIONS: "1" }, title: "demo / task" });
  assert.equal(sessions.mode, "agents.sessions");
  assert.deepEqual(calls.map((call) => call.method), ["agents.sessions.setStatus", "agents.sessions.rename"]);
});

test("agent_session_stopped halts the kill switch and blocks the next action event", async () => {
  const kill = createKillSwitch();
  const logs = [];
  const event = { kind: "button", channel: "D1", ts: "1.2", thread: "1.2", label: "go" };
  const before = await dispatchActionEvent(event, { killSwitch: kill, cmd: "", holdable: false });
  assert.equal(before.route, "held");

  const stopped = await onAgentSessionStopped({ type: "agent_session_stopped", channel_id: "D1", thread_ts: "1.2" }, { killSwitch: kill, logFn: (...args) => logs.push(args) });
  assert.equal(stopped.halted, true);
  assert.equal(kill.isHalted(), true);
  assert.equal(logs.some(([name]) => name === "halt"), true);

  const after = await dispatchActionEvent(event, { killSwitch: kill, cmd: "echo should-not-run", holdable: false });
  assert.deepEqual({ route: after.route, ran: after.ran, reason: after.reason }, { route: "halted", ran: false, reason: "kill-switch" });
});

test("agent_session_stopped from someone who is not the owner is ignored", async () => {
  const saved = { owner: process.env.SLACK_OWNER_ID, any: process.env.ALLOW_ANY_USER };
  delete process.env.ALLOW_ANY_USER;
  process.env.SLACK_OWNER_ID = "UOWNER";
  try {
    const kill = createKillSwitch();
    const stranger = await onAgentSessionStopped({ type: "agent_session_stopped", user: "UOTHER" }, { killSwitch: kill, logFn: () => {} });
    assert.equal(stranger.halted, false);
    assert.equal(kill.isHalted(), false);
    const owner = await onAgentSessionStopped({ type: "agent_session_stopped", user: "UOWNER" }, { killSwitch: kill, logFn: () => {} });
    assert.equal(owner.halted, true);
  } finally {
    for (const [key, value] of [["SLACK_OWNER_ID", saved.owner], ["ALLOW_ANY_USER", saved.any]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a halted kill switch aborts a running hook through its signal", async () => {
  const kill = createKillSwitch();
  const event = { kind: "dm", channel: "D1", ts: "1.2", thread: "1.2", label: "x" };
  const run = dispatchActionEvent(event, { killSwitch: kill, cmd: `${process.execPath} -e setTimeout(()=>{},30000)`, holdable: false });
  setTimeout(() => kill.halt("stop"), 150);
  const result = await run;
  assert.equal(result.route, "held");
  assert.equal(result.ran, false);
  assert.match(result.error, /abort/i);
});

test("bindKillSwitch replaces the receiver switch so a new session can start", () => {
  const first = getKillSwitch();
  const fresh = createKillSwitch();
  assert.equal(bindKillSwitch(fresh), fresh);
  assert.equal(getKillSwitch(), fresh);
  bindKillSwitch(first);
});
