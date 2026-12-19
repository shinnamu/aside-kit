import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EVENT_ROUTES, EVENT_SUBSCRIPTIONS, api, autoUnbuttonOnReply, buildMentionPrompt, buildReactionPrompt, buildThreadPrompt, createReceiverGate, dispatchActionEvent, hookEnv, markProcessing, onAgentSessionStopped, onAppMention, onBlockActions, onDirectMessage, onReactionAdded, onSlashCommand, onViewSubmission, runActionHook, runHaltHook, stripBotMention } from "../../panel/slack/receiver.mjs";
import { getThreadRecord, isTrackedThread, touchThread } from "../../panel/slack/threads.mjs";
import { GET_METHODS } from "../../panel/slack/api.mjs";
import { createGate } from "../../panel/slack/gate.mjs";
import { sha256 } from "../../panel/slack/trace.mjs";
import { composeMessage } from "../../order/output.mjs";
import { renderMessage } from "../../panel/slack/render.mjs";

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
  const source = readFileSync(path.join(here, "../../panel/slack/receiver.mjs"), "utf8");
  assert.equal(source.includes("reactions.add"), false);
});

test("autoUnbuttonOnReply spends the ask, strips the buttons and Waiting line, and hides trace anchor by default", async () => {
  const { dir, gate, calls, apiFn, logs } = rig();
  const result = await autoUnbuttonOnReply({ gate, user: OWNER, channel: "D1", thread: "1.1", text: "do option 1 right away", stateDir: dir, apiFn, token: "T", logFn: () => {}, now: new Date(2026, 10, 28, 13, 55), env: {} });
  assert.equal(result.cleared, true);
  assert.deepEqual(names(calls), ["chat.update"]);
  assert.equal(calls[0].body.ts, "1.1");
  assert.equal(calls[0].body.blocks.some((block) => block.type === "actions"), false);
  assert.equal(calls[0].body.blocks[0].text.includes("Waiting on you."), false);
  const note = calls[0].body.blocks.at(-1).elements[0].text;
  assert.equal(note, 'Replied "do option 1 right away" · 13:55');
  assert.equal(readdirSync(path.join(dir, "posts")).filter((name) => name.endsWith(".json")).length, 0);
  assert.equal(readdirSync(path.join(dir, "posts", "done")).length, 1);

  const again = await autoUnbuttonOnReply({ gate, user: OWNER, channel: "D1", thread: "1.1", text: "second reply", stateDir: dir, apiFn, token: "T", logFn: () => {}, env: {} });
  assert.deepEqual([again.cleared, again.reason, calls.length], [false, "no-open-post", 1]);
  assert.deepEqual(logs, []);

  const anchored = rig();
  const anchoredRes = await autoUnbuttonOnReply({ gate: anchored.gate, user: OWNER, channel: "D1", thread: "1.1", text: "do option 1 right away", stateDir: anchored.dir, apiFn: anchored.apiFn, token: "T", logFn: () => {}, now: new Date(2026, 10, 28, 13, 55), env: { SLACK_TRACE_ANCHOR: "1" } });
  assert.equal(anchoredRes.cleared, true);
  const anchoredNote = anchored.calls[0].body.blocks.at(-1).elements[0].text;
  assert.match(anchoredNote, /^Replied "do option 1 right away" · 13:55 · trace [0-9a-f]{12}$/);
  const closed = traceEvents(anchored.dir).find((entry) => entry.event === "ask.closed");
  assert.equal(anchoredNote.endsWith(closed.hash.slice(0, 12)), true);
  assert.equal(anchored.gate.verify({ anchor: anchoredNote.slice(-12) }).ok, true);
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

test("a click runs claim, trace, dispatch, then updates the screen cleanly and stamps trace anchor only when SLACK_TRACE_ANCHOR=1", async () => {
  const setup = rig();
  await withEnv({ ON_ACTION_CMD: "true", SLACK_TRACE_ANCHOR: undefined }, () => onBlockActions(setup.click(), setup.deps));
  assert.deepEqual(names(setup.calls), ["assistant.threads.setStatus", "chat.update"]);
  assert.deepEqual(traceEvents(setup.dir).map((entry) => entry.event), ["action.accepted", "hook.result", "ask.closed"]);
  const note = setup.calls[1].body.blocks.at(-1).elements[0].text;
  assert.equal(note, 'Selected "Delete" · 03:04');
  assert.equal(setup.calls[1].body.blocks[0].text.includes("Waiting on you."), false);
  assert.equal(setup.calls[1].body.blocks.some((block) => block.type === "actions"), false);
  assert.equal(traceEvents(setup.dir)[1].data.route, "hook");

  const anchored = rig();
  await withEnv({ ON_ACTION_CMD: "true", SLACK_TRACE_ANCHOR: "1" }, () => onBlockActions(anchored.click(), anchored.deps));
  const anchoredNote = anchored.calls[1].body.blocks.at(-1).elements[0].text;
  assert.match(anchoredNote, /^Selected "Delete" · 03:04 · trace [0-9a-f]{12}$/);
  assert.equal(anchoredNote.endsWith(traceEvents(anchored.dir)[2].hash.slice(0, 12)), true);
  assert.equal(anchored.gate.verify({ anchor: anchoredNote.slice(-12) }).ok, true);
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

  const script = path.join(here, "../../panel/slack/receiver.mjs");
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
  await onSlashCommand({ user_id: OWNER, command: "/routines", response_url: "https://hooks.slack.com/commands/T1/2/3" }, { ...setup.deps, fetchFn });
  await onSlashCommand({ user_id: OWNER, command: "/routines", response_url: "https://evil.example/x" }, { ...setup.deps, fetchFn });
  await onSlashCommand({ user_id: "UOTHER", command: "/routines", response_url: "https://hooks.slack.com/commands/T1/2/3" }, { ...setup.deps, fetchFn });
  assert.deepEqual(posted, [["https://hooks.slack.com/commands/T1/2/3", { response_type: "ephemeral", text: "Halted." }]]);

  await onViewSubmission({ user: { id: OWNER }, view: { callback_id: "routines_submit" } }, setup.deps);
  await onSlashCommand({ user_id: OWNER, command: "/routines" }, { ...setup.deps, fetchFn });
  assert.deepEqual(calls, []);
  assert.equal(posted.length, 1, "a halted slash command without a response_url posts nothing more");
  assert.equal(setup.logs.some(([name]) => name === "halted"), true);
});

test("B2.5: every event the receiver dispatches is subscribed in both manifests", () => {
  assert.deepEqual(Object.keys(EVENT_ROUTES).sort(), ["agent_session_stopped", "app_home_opened", "app_mention", "message", "reaction_added"]);
  assert.deepEqual([...EVENT_SUBSCRIPTIONS].sort(), ["agent_session_stopped", "app_home_opened", "app_mention", "message.im", "reaction_added"]);
  const appsDir = path.join(here, "../../panel/slack/apps");
  const manifests = readdirSync(appsDir).filter((name) => name.endsWith(".yaml")).map((name) => readFileSync(path.join(appsDir, name), "utf8"));
  for (const event of EVENT_SUBSCRIPTIONS) {
    const subscribed = manifests.some((manifest) => new RegExp(`^\\s+-\\s+${event.replaceAll(".", "\\.")}\\s*$`, "m").test(manifest));
    assert.equal(subscribed, true, `some app manifest should subscribe ${event}`);
  }
  const source = readFileSync(path.join(here, "../../panel/slack/receiver.mjs"), "utf8");
  assert.equal(/event\?\.type\s*===/.test(source), false, "events are routed only through EVENT_ROUTES");
  for (const route of Object.values(EVENT_ROUTES)) assert.equal(typeof route.handle, "function");
});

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
  calls.length = 0;
  const disabled = await markProcessing({ ...base, env: { SLACK_STATUS_BAR: "0", SLACK_AGENT_SESSIONS: "1" }, title: "demo / task" });
  assert.equal(disabled.mode, "disabled");
  assert.deepEqual(calls, []);
});

test("stripBotMention and prompt builders clean leading mentions and keep context", () => {
  assert.equal(stripBotMention("<@UBOT123> check status"), "check status");
  assert.equal(stripBotMention("  <@UBOT123>:  run tests "), "run tests");
  assert.equal(stripBotMention("<@UBOT123> <@UBOT456>: hello"), "hello");
  assert.equal(stripBotMention("plain text <@UBOT123>"), "plain text <@UBOT123>");
  assert.match(buildMentionPrompt({ channel: "C1", ts: "2.1", thread: "2.1", text: "status", parent: "root" }), /^\[Mention\].*slack:C1:2\.1.*Parent message: root/s);
  assert.match(buildThreadPrompt({ channel: "C1", ts: "2.2", thread: "2.1", text: "follow up" }), /^\[Thread\].*slack:C1:2\.1/);
});

test("onAppMention tracks the thread, dispatches clean text, and ignores bots and strangers", async () => {
  const setup = rig();
  const captured = path.join(setup.dir, "mention-event.json");
  const script = "const fs=require('fs');fs.writeFileSync(process.argv[1],fs.readFileSync(0,'utf8'))";
  const cmd = `${process.execPath} -e "${script}" ${captured}`;

  await withEnv({ ON_ACTION_CMD: cmd }, async () => {
    await onAppMention({ type: "app_mention", channel: "C9", ts: "10.1", user: "UOTHER", text: "<@UBOT1> hi" }, setup.deps);
    await onAppMention({ type: "app_mention", channel: "C9", ts: "10.2", user: OWNER, bot_id: "B1", text: "<@UBOT1> hi" }, setup.deps);
    await onAppMention({ type: "app_mention", channel: "C9", ts: "10.3", user: OWNER, bot_profile: { id: "B1" }, text: "<@UBOT1> hi" }, setup.deps);
  });
  assert.equal(existsSync(captured), false);
  assert.equal(isTrackedThread(setup.dir, "C9", "10.1"), false);

  await withEnv({ ON_ACTION_CMD: cmd }, () =>
    onAppMention({ type: "app_mention", channel: "C9", ts: "10.4", user: OWNER, text: "<@UBOT1>: check build" }, setup.deps),
  );
  const payload = JSON.parse(readFileSync(captured, "utf8"));
  assert.equal(payload.kind, "mention");
  assert.equal(payload.channel, "C9");
  assert.equal(payload.thread, "10.4");
  assert.equal(payload.label, "check build");
  assert.match(payload.prompt, /^\[Mention\]/);
  assert.equal(isTrackedThread(setup.dir, "C9", "10.4"), true);
  assert.equal(getThreadRecord(setup.dir, "C9", "10.4").kind, "mention");
});

test("app_mention and message for the same channel event deduplicate to one dispatch", async () => {
  const setup = rig();
  const out = path.join(setup.dir, "events.jsonl");
  const script = "const fs=require('fs');fs.appendFileSync(process.argv[1],fs.readFileSync(0,'utf8'))";
  const cmd = `${process.execPath} -e "${script}" ${out}`;
  touchThread(setup.dir, "C8", "20.0", { kind: "mention" });

  await withEnv({ ON_ACTION_CMD: cmd }, async () => {
    await onAppMention({ type: "app_mention", channel: "C8", ts: "20.1", thread_ts: "20.0", user: OWNER, text: "<@UBOT1> ship it" }, setup.deps);
    await onDirectMessage({ type: "message", channel_type: "channel", channel: "C8", ts: "20.1", thread_ts: "20.0", user: OWNER, text: "<@UBOT1> ship it" }, setup.deps);
  });
  const rows = readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "mention");
  assert.equal(rows[0].label, "ship it");
});

test("tracked channel thread replies dispatch with parent context and ignore untracked channel traffic", async () => {
  const setup = rig();
  const out = path.join(setup.dir, "thread-events.jsonl");
  const script = "const fs=require('fs');fs.appendFileSync(process.argv[1],fs.readFileSync(0,'utf8'))";
  const cmd = `${process.execPath} -e "${script}" ${out}`;

  await withEnv({ ON_ACTION_CMD: cmd }, async () => {
    await onDirectMessage({ type: "message", channel_type: "channel", channel: "C7", ts: "30.1", user: OWNER, text: "root noise" }, setup.deps);
    await onDirectMessage({ type: "message", channel_type: "channel", channel: "C7", ts: "30.2", thread_ts: "30.1", user: OWNER, text: "untracked reply" }, setup.deps);
  });
  assert.equal(existsSync(out), false);
  assert.deepEqual(setup.calls, []);

  touchThread(setup.dir, "C7", "30.1", { kind: "mention", sessionId: "sess_existing" });
  await withEnv({ ON_ACTION_CMD: cmd }, async () => {
    await onDirectMessage({ type: "message", channel_type: "channel", channel: "C7", ts: "30.3", thread_ts: "30.1", user: OWNER, bot_id: "B1", text: "bot echo" }, setup.deps);
    await onDirectMessage({ type: "message", channel_type: "channel", channel: "C7", ts: "30.4", thread_ts: "30.1", user: OWNER, text: "follow up" }, setup.deps);
  });
  const rows = readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "thread");
  assert.equal(rows[0].thread, "30.1");
  assert.equal(rows[0].label, "follow up");
  assert.match(rows[0].prompt, /Parent message: parent text/);
  assert.equal(getThreadRecord(setup.dir, "C7", "30.1").sessionId, "sess_existing");
  assert.equal(setup.calls.some((call) => call.method === "conversations.replies"), true);
});

test("when halted, tracked channel threads and owner app_mention receive Halted. while untracked channel messages stay silent", async () => {
  const setup = rig();
  touchThread(setup.dir, "C6", "40.0", { kind: "mention" });
  setup.gate.halt("stop button");

  await onDirectMessage({ type: "message", channel_type: "channel", channel: "C6", ts: "40.9", thread_ts: "99.9", user: OWNER, text: "untracked" }, setup.deps);
  assert.deepEqual(setup.calls, []);

  await onDirectMessage({ type: "message", channel_type: "channel", channel: "C6", ts: "40.1", thread_ts: "40.0", user: OWNER, text: "continue" }, setup.deps);
  assert.equal(setup.calls[0].method, "chat.postMessage");
  assert.equal(setup.calls[0].body.channel, "C6");
  assert.equal(setup.calls[0].body.thread_ts, "40.0");
  assert.equal(setup.calls[0].body.text, "Halted.");

  setup.calls.length = 0;
  await onAppMention({ type: "app_mention", channel: "C6", ts: "41.1", user: OWNER, text: "<@UBOT1> hello" }, setup.deps);
  assert.equal(setup.calls[0].method, "chat.postMessage");
  assert.equal(setup.calls[0].body.channel, "C6");
  assert.equal(setup.calls[0].body.thread_ts, "41.1");
  assert.equal(setup.calls[0].body.text, "Halted.");
});

test("onBlockActions records the thread in threads.json when admitted", async () => {
  const setup = rig();
  await withEnv({ ON_ACTION_CMD: "true" }, () => onBlockActions(setup.click(), setup.deps));
  assert.equal(isTrackedThread(setup.dir, "D1", "1.1"), true);
  assert.equal(getThreadRecord(setup.dir, "D1", "1.1").kind, "button");
});

test("onReactionAdded routes owner DM and tracked channel reactions while ignoring untracked channels and non-owners", async () => {
  const setup = rig();
  touchThread(setup.dir, "C9", "50.0", { kind: "mention", sessionId: "sess_react" });
  const out = path.join(setup.dir, "react-events.jsonl");
  const script = "const fs=require('fs'); fs.appendFileSync(process.argv[1], fs.readFileSync(0,'utf8'));";
  const cmd = `${process.execPath} -e "${script}" ${out}`;

  const apiFn = async (method, _token, body) => {
    setup.calls.push({ method, body });
    if (method === "conversations.replies" && body.channel === "C9") {
      return { ok: true, messages: [{ ts: body.ts, thread_ts: "50.0", text: "tracked reply" }] };
    }
    if (method === "conversations.replies" && body.channel === "D2") {
      return { ok: true, messages: [{ ts: body.ts, text: "dm root message" }] };
    }
    return { ok: true, messages: [] };
  };
  const deps = { ...setup.deps, apiFn, cmd };

  await onReactionAdded({ type: "reaction_added", user: "UOTHER", reaction: "thumbsup", item: { type: "message", channel: "D2", ts: "60.1" } }, deps);
  await onReactionAdded({ type: "reaction_added", user: OWNER, reaction: "thumbsup", item: { type: "message", channel: "C_UNTRACKED", ts: "61.1" } }, deps);
  await onReactionAdded({ type: "reaction_added", user: OWNER, reaction: "thumbsup", item: { type: "message", channel: "D2", ts: "60.1" } }, deps);
  await onReactionAdded({ type: "reaction_added", user: OWNER, reaction: "thumbsup", item: { type: "message", channel: "D2", ts: "60.1" } }, deps);
  await onReactionAdded({ type: "reaction_added", user: OWNER, reaction: "fire", item: { type: "message", channel: "C9", ts: "50.5" } }, deps);

  const rows = readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, "reaction");
  assert.equal(rows[0].channel, "D2");
  assert.equal(rows[0].thread, "60.1");
  assert.equal(rows[0].action, "thumbsup");
  assert.match(rows[0].prompt, /dm root message/);
  assert.equal(rows[1].kind, "reaction");
  assert.equal(rows[1].channel, "C9");
  assert.equal(rows[1].thread, "50.0");
  assert.equal(rows[1].action, "fire");
  assert.match(rows[1].prompt, /tracked reply/);
  assert.equal(getThreadRecord(setup.dir, "C9", "50.0").sessionId, "sess_react");
  assert.match(buildReactionPrompt({ channel: "D2", ts: "60.1", thread: "60.1", reaction: ":eyes:", itemText: "hi" }), /:eyes:/);
});
