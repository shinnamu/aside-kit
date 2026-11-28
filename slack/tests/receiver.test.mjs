import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EVENT_ROUTES, EVENT_SUBSCRIPTIONS, GET_METHODS, api, autoUnbuttonOnReply, createReceiverGate, dispatchActionEvent, hookEnv, markProcessing, onAgentSessionStopped, onBlockActions, onDirectMessage, onSlashCommand, onViewSubmission, runActionHook, runHaltHook } from "../lib/slack-buttons.mjs";
import { createGate, sha256 } from "../lib/gate.mjs";
import { composeMessage } from "../lib/output.mjs";
import { renderMessage } from "../lib/render.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sandbox = () => mkdtempSync(path.join(os.tmpdir(), "aside-kit-buttons-"));
const OWNER = "UOWNER";
const traceEvents = (dir) => (existsSync(path.join(dir, "trace.jsonl")) ? readFileSync(path.join(dir, "trace.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
const names = (calls) => calls.map((call) => call.method);

function withEnv(values, work) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  return Promise.resolve().then(work).finally(restore);
}

// One gate, one open ask bound to message 1.1 in DM D1, and a recording Slack API.
function rig({ dir = sandbox() } = {}) {
  const logs = [];
  const calls = [];
  const apiFn = async (method, token, body) => {
    calls.push({ method, token, body });
    return { ok: true, ts: "9.9", messages: [{ text: "parent text" }] };
  };
  const gate = createGate({ ownerId: OWNER, stateDir: dir, onError: () => {} });
  const message = composeMessage({ owner: "demo", task: "approval", body: "Delete the cache?", choices: ["Delete", "Keep"], recommended: 2, closing: "Waiting on you." });
  const ask = gate.ask(message, { channel: "D1" });
  gate.bind(ask, { channel: "D1", ts: "1.1", thread: "1.1" });
  const rendered = renderMessage(message, { ask });
  const block = rendered.blocks[1];
  const click = (user = OWNER, index = 0) => ({
    user: { id: user },
    channel: { id: "D1" },
    message: { ts: "1.1", text: message.root, blocks: rendered.blocks },
    actions: [{ ...block.elements[index], block_id: block.block_id }],
  });
  const deps = { gate, apiFn, token: "T", logFn: (...args) => logs.push(args), stateDir: dir, now: new Date(2026, 0, 2, 3, 4) };
  return { dir, logs, calls, apiFn, gate, message, ask, click, deps };
}

test("the receiver shares the GET-aware transport and no longer calls reactions.add", () => {
  assert.equal(GET_METHODS.has("conversations.replies"), true);
  assert.equal(typeof api, "function");
  const source = readFileSync(path.join(here, "../lib/slack-buttons.mjs"), "utf8");
  assert.equal(source.includes("reactions.add"), false);
});

// ---- typed replies --------------------------------------------------------------------------------------

test("autoUnbuttonOnReply spends the ask, strips the buttons and stamps the trace anchor", async () => {
  const { dir, gate, calls, apiFn, logs } = rig();
  const result = await autoUnbuttonOnReply({ gate, user: OWNER, channel: "D1", thread: "1.1", text: "do option 1 right away", stateDir: dir, apiFn, token: "T", logFn: () => {}, now: new Date(2026, 10, 28, 13, 55) });
  assert.equal(result.cleared, true);
  assert.deepEqual(names(calls), ["chat.update"]);
  assert.equal(calls[0].body.ts, "1.1");
  assert.equal(calls[0].body.blocks.some((block) => block.type === "actions"), false);
  const note = calls[0].body.blocks.at(-1).elements[0].text;
  assert.match(note, /^Replied in text "do option 1 right away" at 13:55 · trace [0-9a-f]{12}$/);
  const closed = traceEvents(dir).find((entry) => entry.event === "ask.closed");
  assert.equal(note.endsWith(closed.hash.slice(0, 12)), true);
  assert.equal(gate.verify({ anchor: note.slice(-12) }).ok, true);
  assert.equal(readdirSync(path.join(dir, "posts")).filter((name) => name.endsWith(".json")).length, 0);
  assert.equal(readdirSync(path.join(dir, "posts", "done")).length, 1);

  const again = await autoUnbuttonOnReply({ gate, user: OWNER, channel: "D1", thread: "1.1", text: "second reply", stateDir: dir, apiFn, token: "T", logFn: () => {} });
  assert.deepEqual([again.cleared, again.reason, calls.length], [false, "no-open-post", 1]);
  assert.deepEqual(logs, []);
});

test("autoUnbuttonOnReply makes no API call when nothing is open, and keeps the ask when it cannot act", async () => {
  const { dir, gate, apiFn, calls } = rig();
  const none = await autoUnbuttonOnReply({ gate, user: OWNER, channel: "D1", thread: "9.9", text: "plain reply", stateDir: dir, apiFn, token: "T", logFn: () => {} });
  assert.deepEqual([none.cleared, none.reason, calls.length], [false, "no-open-post", 0]);
  assert.equal((await autoUnbuttonOnReply({ gate, channel: "D1", stateDir: dir, apiFn, token: "T" })).reason, "missing-target");
  assert.equal((await autoUnbuttonOnReply({ channel: "D1", thread: "1.1", stateDir: dir, apiFn, token: "T" })).reason, "missing-gate");
  const noToken = await autoUnbuttonOnReply({ gate, user: OWNER, channel: "D1", thread: "1.1", stateDir: dir, apiFn });
  assert.deepEqual([noToken.reason, calls.length], ["missing-token", 0]);
  assert.equal(readdirSync(path.join(dir, "posts")).filter((name) => name.endsWith(".json")).length, 1, "no token means nothing was spent");
  const stranger = await autoUnbuttonOnReply({ gate, user: "UOTHER", channel: "D1", thread: "1.1", stateDir: dir, apiFn, token: "T", logFn: () => {} });
  assert.deepEqual([stranger.cleared, stranger.reason, calls.length], [false, "not_owner", 0]);
  assert.equal(readdirSync(path.join(dir, "posts")).filter((name) => name.endsWith(".json")).length, 1, "a stranger cannot spend the ask");
});

test("when Slack rejects the update the ask stays spent (fail closed) and the error is logged", async () => {
  const { dir, gate } = rig();
  const logs = [];
  const result = await autoUnbuttonOnReply({ gate, user: OWNER, channel: "D1", thread: "1.1", text: "x", stateDir: dir, apiFn: async () => ({ ok: false, error: "message_not_found" }), token: "T", logFn: (...args) => logs.push(args) });
  assert.deepEqual([result.cleared, result.reason], [false, "message_not_found"]);
  assert.equal(readdirSync(path.join(dir, "posts", "done")).length, 1);
  assert.equal(logs[0][0], "error");
});

test("B3: a typed reply finds an open ask by thread_ts even when the button post was itself a thread reply", async () => {
  const dir = sandbox();
  const gate = createGate({ ownerId: OWNER, stateDir: dir, onError: () => {} });
  const message = composeMessage({ owner: "demo", task: "in a thread", body: "Pick one", choices: ["a", "b"], recommended: 1, closing: "Waiting on you." });
  const ask = gate.ask(message);
  gate.bind(ask, { channel: "D1", ts: "5.5", thread: "4.4" });
  const calls = [];
  const result = await autoUnbuttonOnReply({ gate, user: OWNER, channel: "D1", thread: "4.4", text: "b", stateDir: dir, apiFn: async (method, token, body) => { calls.push({ method, body }); return { ok: true }; }, token: "T", logFn: () => {} });
  assert.equal(result.cleared, true);
  assert.deepEqual(calls.map((call) => [call.method, call.body.ts]), [["chat.update", "5.5"]]);
});

// ---- clicks (B3, B4) ------------------------------------------------------------------------------------

test("a click runs claim, trace, dispatch, then the screen, and stamps the closing trace anchor", async () => {
  const setup = rig();
  await withEnv({ ON_ACTION_CMD: "true" }, () => onBlockActions(setup.click(), setup.deps));
  assert.deepEqual(names(setup.calls), ["assistant.threads.setStatus", "chat.update"]);
  assert.deepEqual(traceEvents(setup.dir).map((entry) => entry.event), ["action.accepted", "hook.result", "ask.closed"]);
  const note = setup.calls[1].body.blocks.at(-1).elements[0].text;
  assert.match(note, /^Selected "1\. Delete" at 03:04 · trace [0-9a-f]{12}$/);
  assert.equal(note.endsWith(traceEvents(setup.dir)[2].hash.slice(0, 12)), true);
  assert.equal(setup.gate.verify({ anchor: note.slice(-12) }).ok, true);
  assert.equal(setup.calls[1].body.blocks.some((block) => block.type === "actions"), false);
  assert.equal(traceEvents(setup.dir)[1].data.route, "hook");
});

test("B3: a second click, a retry and a click with no open ask never dispatch again", async () => {
  const setup = rig();
  await withEnv({ ON_ACTION_CMD: "true" }, async () => {
    await onBlockActions(setup.click(), setup.deps);
    await onBlockActions(setup.click(), setup.deps);
    const forged = setup.click();
    forged.actions[0].block_id = `choices:${"ab".repeat(8)}`;
    await onBlockActions(forged, setup.deps);
    const stranger = setup.click("UOTHER");
    await onBlockActions(stranger, setup.deps);
  });
  assert.deepEqual(names(setup.calls), ["assistant.threads.setStatus", "chat.update"], "only the first click touched Slack");
  const log = traceEvents(setup.dir);
  assert.deepEqual(log.filter((entry) => entry.event === "hook.result").length, 1);
  assert.deepEqual(log.filter((entry) => entry.event === "action.rejected").map((entry) => entry.data.reason), ["replayed", "unknown", "not_owner"]);
  assert.equal(existsSync(path.join(setup.dir, "queue.jsonl")), false);
});

test("B3: a click and a typed reply racing each other dispatch exactly once", async () => {
  const setup = rig();
  await withEnv({ ON_ACTION_CMD: "true" }, () => Promise.all([
    autoUnbuttonOnReply({ gate: setup.gate, user: OWNER, channel: "D1", thread: "1.1", text: "delete it", stateDir: setup.dir, apiFn: setup.apiFn, token: "T", logFn: () => {} }),
    onBlockActions(setup.click(), setup.deps),
  ]));
  const log = traceEvents(setup.dir);
  assert.equal(log.filter((entry) => entry.event === "action.accepted").length, 1);
  assert.equal(log.filter((entry) => entry.event === "hook.result").length, 0, "the reply won the claim, so the click never dispatched");
  assert.equal(log.find((entry) => entry.event === "action.rejected").data.reason, "replayed");
  assert.deepEqual(names(setup.calls), ["chat.update"]);
});

test("B4-1: hook.result stores a hash of the text, never the body", async () => {
  const setup = rig();
  const secret = "move the secret launch to friday";
  await withEnv({ ON_ACTION_CMD: "true" }, () => onDirectMessage({ type: "message", channel_type: "im", channel: "D1", ts: "7.7", user: OWNER, text: secret }, setup.deps));
  const raw = readFileSync(path.join(setup.dir, "trace.jsonl"), "utf8");
  assert.equal(raw.includes(secret), false);
  const hook = traceEvents(setup.dir).find((entry) => entry.event === "hook.result");
  assert.equal(hook.data.textSha256, sha256(secret));
  assert.equal(hook.data.kind, "dm");
});

// ---- halt (B1, B2) --------------------------------------------------------------------------------------

test("B1: halting while the hook runs returns route halted and never requeues the work", async () => {
  const dir = sandbox();
  const gate = createGate({ ownerId: OWNER, stateDir: dir, onError: () => {} });
  const event = { kind: "button", channel: "D1", ts: "1.1", thread: "1.1", label: "1. Delete prod" };
  const run = dispatchActionEvent(event, { gate, cmd: `${process.execPath} -e setTimeout(()=>{},30000)`, stateDir: dir });
  setTimeout(() => gate.halt("stop"), 200);
  const result = await run;
  assert.equal(result.route, "halted");
  assert.equal(result.ran, false);
  assert.match(result.error, /abort/i);
  assert.equal(existsSync(path.join(dir, "queue.jsonl")), false);
  const hook = traceEvents(dir).find((entry) => entry.event === "hook.result");
  assert.equal(hook.data.route, "halted");
  assert.equal(hook.data.textSha256, sha256("1. Delete prod"));
});

test("a hook that fails without a halt is still held for retry, and a halted gate blocks before running", async () => {
  const dir = sandbox();
  const gate = createGate({ ownerId: OWNER, stateDir: dir, onError: () => {} });
  const event = { kind: "dm", channel: "D1", ts: "1.2", thread: "1.2", label: "x" };
  const held = await dispatchActionEvent(event, { gate, cmd: "", stateDir: dir });
  assert.equal(held.route, "held");
  assert.equal(existsSync(path.join(dir, "queue.jsonl")), true);
  gate.halt("stop");
  const blocked = await dispatchActionEvent(event, { gate, cmd: "echo should-not-run", stateDir: dir });
  assert.deepEqual({ route: blocked.route, ran: blocked.ran, reason: blocked.reason }, { route: "halted", ran: false, reason: "kill-switch" });
});

test("B2: agent_session_stopped halts the gate, persists the latch, and blocks the next action", async () => {
  const dir = sandbox();
  const gate = createGate({ ownerId: OWNER, stateDir: dir, onError: () => {} });
  const logs = [];
  const stopped = await onAgentSessionStopped({ type: "agent_session_stopped", channel_id: "D1", thread_ts: "1.2" }, { gate, logFn: (...args) => logs.push(args) });
  assert.equal(stopped.halted, true);
  assert.equal(JSON.parse(readFileSync(path.join(dir, "halted.json"), "utf8")).thread, "1.2");
  assert.equal(logs.some(([name]) => name === "halt"), true);
  const after = await dispatchActionEvent({ kind: "button", channel: "D1", ts: "1.2", thread: "1.2", label: "go" }, { gate, cmd: "echo nope", stateDir: dir });
  assert.equal(after.route, "halted");
  assert.deepEqual(traceEvents(dir).map((entry) => entry.event), ["halt"]);
});

test("agent_session_stopped from someone who is not the owner is ignored; no actor is accepted", async () => {
  const gate = createGate({ ownerId: OWNER, stateDir: sandbox(), onError: () => {} });
  const stranger = await onAgentSessionStopped({ type: "agent_session_stopped", user: "UOTHER" }, { gate, logFn: () => {} });
  assert.equal(stranger.halted, false);
  assert.equal(gate.isHalted(), false);
  assert.equal((await onAgentSessionStopped({ type: "agent_session_stopped", user: OWNER }, { gate, logFn: () => {} })).halted, true);
  const anonymous = createGate({ ownerId: OWNER, stateDir: sandbox(), onError: () => {} });
  assert.equal((await onAgentSessionStopped({ type: "agent_session_stopped" }, { gate: anonymous, logFn: () => {} })).halted, true);
});

test("B2.3: the receiver starts halted when a latch is present, and resume is an explicit act that is traced", () => {
  const dir = sandbox();
  writeFileSync(path.join(dir, "halted.json"), JSON.stringify({ reason: "stop button", channel: "D1", thread: "1.1", at: "2026-01-01T00:00:00.000Z" }));
  const gate = createReceiverGate({ SLACK_OWNER_ID: OWNER }, { stateDir: dir, logFn: () => {} });
  assert.equal(gate.isHalted(), true);
  assert.equal(gate.signal.aborted, true);
  assert.equal(gate.admit({ user: { id: OWNER }, actions: [] }).reason, "halted");

  const script = path.join(here, "../lib/slack-buttons.mjs");
  const run = (env) => spawnSync(process.execPath, [script, "resume"], { encoding: "utf8", env: { PATH: process.env.PATH, SLACK_BUTTONS_STATE_DIR: dir, ...env } });
  const refused = run({});
  assert.equal(refused.status, 2);
  assert.equal(existsSync(path.join(dir, "halted.json")), true);
  const resumed = run({ SLACK_OWNER_ID: OWNER });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /resumed/);
  assert.equal(existsSync(path.join(dir, "halted.json")), false);
  assert.equal(traceEvents(dir).some((entry) => entry.event === "resume"), true);
  assert.equal(createReceiverGate({ SLACK_OWNER_ID: OWNER }, { stateDir: dir, logFn: () => {} }).isHalted(), false);
  assert.match(run({ SLACK_OWNER_ID: OWNER }).stdout, /not halted/);
});

test("B2.1: ON_HALT_CMD runs on halt with the same template pattern and without SLACK_APP_TOKEN", async () => {
  const dir = sandbox();
  const out = path.join(dir, "halt-hook.json");
  const script = "require('fs').writeFileSync(process.argv[1], JSON.stringify({ argv: process.argv.slice(2), env: process.env }))";
  const env = { SLACK_OWNER_ID: OWNER, SLACK_APP_TOKEN: "app-token-sentinel", SLACK_BOT_TOKEN: "bot-token-sentinel", ON_HALT_CMD: `${process.execPath} -e "${script}" ${out} {kind} {channel} {label}` };
  const logs = [];
  const gate = createReceiverGate(env, { stateDir: dir, logFn: (...args) => logs.push(args) });
  gate.halt("stop button", { channel: "D1", thread: "1.1" });
  for (let i = 0; i < 100 && !existsSync(out); i += 1) await new Promise((resolve) => setTimeout(resolve, 30));
  const seen = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(seen.argv, ["halt", "D1", "stop button"]);
  assert.equal(seen.env.SLACK_APP_TOKEN, undefined);
  assert.equal(seen.env.SLACK_BOT_TOKEN, "bot-token-sentinel");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(traceEvents(dir).some((entry) => entry.event === "hook.result" && entry.data.route === "halt-hook"), true);
  assert.deepEqual(await runHaltHook({ reason: "x" }, { env: {} }), { ran: false, reason: "missing-hook" });
});

test("B2.4: when halted, every handler answers with Halted. or nothing, before any other Slack call", async () => {
  const setup = rig();
  setup.gate.halt("stop button");
  const calls = setup.calls;

  const halted = setup.click();
  halted.message.thread_ts = "0.5";
  await onBlockActions(halted, setup.deps);
  assert.deepEqual(calls.map((call) => [call.method, call.body.text || call.body.status]), [["chat.postMessage", "Halted."], ["agents.sessions.setStatus", "suspended"]]);
  assert.equal(calls[0].body.thread_ts, "0.5");
  assert.equal(readdirSync(path.join(setup.dir, "posts")).filter((name) => name.endsWith(".json")).length, 1, "a halted click spends nothing");
  assert.equal(traceEvents(setup.dir).filter((entry) => entry.event === "action.rejected").at(-1).data.reason, "halted");

  calls.length = 0;
  await onDirectMessage({ type: "message", channel_type: "im", channel: "D1", ts: "8.8", thread_ts: "1.1", user: OWNER, text: "go on" }, setup.deps);
  assert.deepEqual(calls.map((call) => call.method), ["chat.postMessage", "agents.sessions.setStatus"]);
  assert.equal(calls.some((call) => call.method === "conversations.replies" || call.method === "chat.update" || call.method === "assistant.threads.setStatus"), false);
  assert.equal(readdirSync(path.join(setup.dir, "posts")).filter((name) => name.endsWith(".json")).length, 1, "a halted reply does not run autoUnbuttonOnReply");

  calls.length = 0;
  await onDirectMessage({ type: "message", channel_type: "im", channel: "D1", ts: "8.9", user: "UOTHER", text: "hello" }, setup.deps);
  await onDirectMessage({ type: "message", channel_type: "channel", channel: "C1", ts: "8.9", user: OWNER, text: "hello" }, setup.deps);
  assert.deepEqual(calls, [], "strangers and non-DM messages get no answer");

  const posted = [];
  const fetchFn = async (url, init) => { posted.push([url, JSON.parse(init.body)]); return { ok: true }; };
  await onSlashCommand({ user_id: OWNER, command: "/lab", response_url: "https://hooks.slack.com/commands/T1/2/3" }, { ...setup.deps, fetchFn });
  await onSlashCommand({ user_id: OWNER, command: "/lab", response_url: "https://evil.example/x" }, { ...setup.deps, fetchFn });
  await onSlashCommand({ user_id: "UOTHER", command: "/lab", response_url: "https://hooks.slack.com/commands/T1/2/3" }, { ...setup.deps, fetchFn });
  assert.deepEqual(posted, [["https://hooks.slack.com/commands/T1/2/3", { response_type: "ephemeral", text: "Halted." }]]);

  await withEnv({ ASIDE_SLACK_LAB: "1" }, async () => {
    await onViewSubmission({ user: { id: OWNER }, view: { callback_id: "feature_lab_submit" } }, setup.deps);
    await onSlashCommand({ user_id: OWNER, command: "/lab" }, { ...setup.deps, fetchFn });
  });
  assert.deepEqual(calls, []);
  assert.equal(setup.logs.some(([name]) => name === "halted"), true);
});

test("B2.5: every event the receiver dispatches is subscribed in both manifests", () => {
  assert.deepEqual(Object.keys(EVENT_ROUTES).sort(), ["agent_session_stopped", "app_home_opened", "message"]);
  assert.deepEqual([...EVENT_SUBSCRIPTIONS].sort(), ["agent_session_stopped", "app_home_opened", "message.im"]);
  for (const file of ["slack-app-manifest.yaml", "slack-app-manifest.lab.yaml"]) {
    const manifest = readFileSync(path.join(here, "..", file), "utf8");
    for (const event of EVENT_SUBSCRIPTIONS) assert.match(manifest, new RegExp(`^\\s+-\\s+${event.replaceAll(".", "\\.")}\\s*$`, "m"), `${file} should subscribe ${event}`);
  }
  const source = readFileSync(path.join(here, "../lib/slack-buttons.mjs"), "utf8");
  assert.equal(/event\?\.type\s*===/.test(source), false, "events are routed only through EVENT_ROUTES");
  for (const route of Object.values(EVENT_ROUTES)) assert.equal(typeof route.handle, "function");
});

// ---- hook environment (B8) -------------------------------------------------------------------------------

test("B8: the hook child does not inherit SLACK_APP_TOKEN or trace keys, but keeps the bot token", async () => {
  const dir = sandbox();
  const out = path.join(dir, "env.json");
  const script = "require('fs').writeFileSync(process.argv[1], JSON.stringify(process.env))";
  const cmd = `${process.execPath} -e "${script}" ${out}`;
  const event = { kind: "dm", channel: "D1", ts: "1", thread: "1", label: "x" };
  const secrets = { SLACK_APP_TOKEN: "app-token-sentinel", SLACK_BOT_TOKEN: "bot-token-sentinel", TRACE_KEY: "trace-key-sentinel", SLACK_TRACE_KEY: "trace-key-two" };

  const viaDeps = await runActionHook(event, { cmd, env: { ...process.env, ...secrets } });
  assert.deepEqual(viaDeps, { ran: true, code: 0 });
  let seen = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual([seen.SLACK_APP_TOKEN, seen.TRACE_KEY, seen.SLACK_TRACE_KEY], [undefined, undefined, undefined]);
  assert.equal(seen.SLACK_BOT_TOKEN, "bot-token-sentinel");
  rmSync(out);

  await withEnv(secrets, () => runActionHook(event, { cmd }));
  seen = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual([seen.SLACK_APP_TOKEN, seen.TRACE_KEY, seen.SLACK_TRACE_KEY], [undefined, undefined, undefined]);
  assert.equal(seen.SLACK_BOT_TOKEN, "bot-token-sentinel");
  assert.equal(process.env.SLACK_APP_TOKEN, undefined, "the parent environment is left alone");
  assert.deepEqual(Object.keys(hookEnv({ SLACK_APP_TOKEN: "a", SLACK_BOT_TOKEN: "b", KEEP: "c" })).sort(), ["KEEP", "SLACK_BOT_TOKEN"]);
});

// ---- status ----------------------------------------------------------------------------------------------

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
