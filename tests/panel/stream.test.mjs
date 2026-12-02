import test from "node:test";
import assert from "node:assert/strict";
import { GET_METHODS, api, buildApiRequest } from "../../panel/slack/api.mjs";
import { setAgentStatus, streamPlan, streamReply } from "../../panel/slack/stream.mjs";

const mockApi = (plan = {}) => {
  const calls = [];
  const fn = async (method, token, body) => {
    calls.push({ method, token, body });
    const value = plan[method];
    return typeof value === "function" ? value(body) : (value ?? { ok: true, ts: "TS1" });
  };
  return { calls, fn };
};
const base = { token: "T", channel: "D1", thread: "1700.0001" };

test("GET_METHODS lists the five read methods and nothing that writes", () => {
  assert.deepEqual([...GET_METHODS].sort(), ["auth.test", "conversations.history", "conversations.info", "conversations.replies", "users.info"]);
  assert.equal(GET_METHODS.has("chat.postMessage"), false);
});

test("buildApiRequest uses GET with query parameters for read methods and JSON POST otherwise", () => {
  const read = buildApiRequest("conversations.replies", "T", { channel: "C1", ts: "1.2", limit: 1, skip: undefined, none: null, inclusive: true });
  assert.equal(read.init.method, "GET");
  assert.equal(read.init.body, undefined);
  assert.equal(read.init.headers.authorization, "Bearer T");
  assert.equal(read.init.headers["content-type"], undefined);
  const url = new URL(read.url);
  assert.equal(`${url.origin}${url.pathname}`, "https://slack.com/api/conversations.replies");
  assert.deepEqual(Object.fromEntries(url.searchParams), { channel: "C1", ts: "1.2", limit: "1", inclusive: "true" });
  assert.equal(buildApiRequest("auth.test", "T").url, "https://slack.com/api/auth.test");

  const write = buildApiRequest("chat.postMessage", "T", { channel: "C1", text: "hi" });
  assert.equal(write.init.method, "POST");
  assert.equal(write.url, "https://slack.com/api/chat.postMessage");
  assert.match(write.init.headers["content-type"], /application\/json/);
  assert.deepEqual(JSON.parse(write.init.body), { channel: "C1", text: "hi" });
});

test("api sends the built request through the supplied fetch", async () => {
  const seen = [];
  const fetchFn = async (url, init) => { seen.push({ url, init }); return { json: async () => ({ ok: true }) }; };
  assert.deepEqual(await api("users.info", "T", { user: "U1" }, { fetch: fetchFn }), { ok: true });
  assert.equal(seen[0].init.method, "GET");
  assert.match(seen[0].url, /users\.info\?user=U1$/);
  await api("chat.update", "T", { ts: "1" }, { fetch: fetchFn });
  assert.equal(seen[1].init.method, "POST");
});

test("setAgentStatus supports processing, active, suspended and closed", async () => {
  const STATUSES = ["processing", "active", "suspended", "closed"];
  for (const status of STATUSES) {
    const { calls, fn } = mockApi();
    const result = await setAgentStatus({ ...base, status, api: fn });
    assert.deepEqual(result, { ok: true, mode: "agents.sessions", renamed: false });
    assert.deepEqual(calls.map((call) => call.method), ["agents.sessions.setStatus"]);
    assert.deepEqual(calls[0].body, { channel_id: "D1", thread_ts: "1700.0001", status });
  }
  await assert.rejects(setAgentStatus({ ...base, status: "sleeping", api: mockApi().fn }), RangeError);
  await assert.rejects(setAgentStatus({ token: "T", channel: "D1", status: "active", api: mockApi().fn }), /thread/);
});

test("setAgentStatus renames the session when a title is supplied", async () => {
  const { calls, fn } = mockApi();
  const result = await setAgentStatus({ ...base, status: "processing", title: "billing / invoice export", api: fn });
  assert.equal(result.renamed, true);
  assert.deepEqual(calls.map((call) => call.method), ["agents.sessions.setStatus", "agents.sessions.rename"]);
  assert.equal(calls[0].body.title, "billing / invoice export");
  assert.deepEqual(calls[1].body, { channel_id: "D1", thread_ts: "1700.0001", title: "billing / invoice export" });
});

test("setAgentStatus falls back to assistant.threads.setStatus when the session API fails", async () => {
  const logs = [];
  const rejected = mockApi({ "agents.sessions.setStatus": { ok: false, error: "not_allowed" } });
  const processing = await setAgentStatus({ ...base, status: "processing", api: rejected.fn, log: (...args) => logs.push(args) });
  assert.deepEqual(processing, { ok: true, mode: "assistant.threads", renamed: false, error: undefined });
  assert.deepEqual(rejected.calls.map((call) => call.method), ["agents.sessions.setStatus", "assistant.threads.setStatus"]);
  assert.equal(rejected.calls[1].body.status, "Working...");
  assert.match(logs[0][1], /not_allowed/);

  const thrown = mockApi({ "agents.sessions.setStatus": () => { throw new Error("network down"); } });
  const active = await setAgentStatus({ ...base, status: "active", api: thrown.fn });
  assert.equal(active.mode, "assistant.threads");
  assert.equal(thrown.calls[1].body.status, "");

  const bothFail = mockApi({ "agents.sessions.setStatus": { ok: false, error: "a" }, "assistant.threads.setStatus": { ok: false, error: "b" } });
  const failed = await setAgentStatus({ ...base, status: "closed", api: bothFail.fn });
  assert.deepEqual([failed.ok, failed.error], [false, "b"]);
});

test("streamReply carries session_status on stopStream so the stream ends in the active state", async () => {
  const { calls, fn } = mockApi();
  const result = await streamReply({ ...base, sessionStatus: "active", chunks: ["hi"], api: fn });
  assert.equal(result.mode, "stream");
  assert.equal(calls.find((call) => call.method === "chat.stopStream").body.session_status, "active");
  assert.equal(calls.some((call) => call.method === "agents.sessions.rename"), false);
});

test("streamReply renames the session after streaming when a title is supplied", async () => {
  const { calls, fn } = mockApi();
  await streamReply({ ...base, sessionStatus: "active", title: "billing / invoice export", chunks: ["hi"], api: fn });
  assert.deepEqual(calls.map((call) => call.method), ["chat.startStream", "chat.stopStream", "agents.sessions.rename"]);
  assert.equal(calls[2].body.title, "billing / invoice export");
});

test("streamReply restores the active status after a postMessage fallback", async () => {
  const { calls, fn } = mockApi({ "chat.startStream": { ok: false, error: "not_allowed" } });
  const result = await streamReply({ ...base, sessionStatus: "active", chunks: ["fallback"], api: fn });
  assert.equal(result.mode, "postMessage");
  assert.deepEqual(calls.map((call) => call.method), ["chat.startStream", "chat.postMessage", "agents.sessions.setStatus"]);
  assert.equal(calls[2].body.status, "active");

  const buttons = mockApi();
  await streamReply({ ...base, sessionStatus: "active", chunks: "pick", blocks: [{ type: "actions", elements: [] }], api: buttons.fn });
  assert.deepEqual(buttons.calls.map((call) => call.method), ["chat.postMessage", "agents.sessions.setStatus"]);
});

test("streamReply without sessionStatus never touches session APIs, and rejects unknown statuses", async () => {
  const { calls, fn } = mockApi({ "chat.startStream": { ok: false, error: "x" } });
  await streamReply({ ...base, chunks: ["plain"], api: fn });
  assert.deepEqual(calls.map((call) => call.method), ["chat.startStream", "chat.postMessage"]);
  await assert.rejects(streamReply({ ...base, sessionStatus: "bogus", chunks: ["x"], api: fn }), RangeError);
});

test("S7: streamReply is thread-only, so streaming cannot bypass the 450 character root rule", async () => {
  const { calls, fn } = mockApi();
  for (const thread of [undefined, "", "   ", null]) {
    await assert.rejects(streamReply({ token: "T", channel: "D1", thread, chunks: ["root post"], api: fn }), (error) => error.code === "ERR_THREAD_REQUIRED" && /thread is required/.test(error.message));
  }
  await assert.rejects(streamReply({ token: "T", channel: "D1", chunks: "x", blocks: [{ type: "actions", elements: [] }], api: fn }), (error) => error.code === "ERR_THREAD_REQUIRED");
  assert.deepEqual(calls, [], "nothing reaches Slack without a thread");
  assert.equal((await streamReply({ ...base, chunks: ["ok"], api: fn })).mode, "stream");
});

test("streamPlan requires a thread, a composed message and a gate, and fail-closes on halt", async () => {
  const { composeMessage } = await import("../../order/output.mjs");
  const { createGate } = await import("../../panel/slack/gate.mjs");
  const { mkdtempSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const gate = createGate({ ownerId: "UOWNER", stateDir: mkdtempSync(path.join(os.tmpdir(), "aside-kit-plan-")), onError: () => {} });
  const message = composeMessage({ owner: "demo", task: "plan", body: "Doing the work.", closing: "All set." });
  const base = { token: "T", channel: "D1", thread: "1700.0001", gate, message, api: mockApi().fn };

  await assert.rejects(streamPlan({ ...base, thread: "" }), (error) => error.code === "ERR_THREAD_REQUIRED");
  await assert.rejects(streamPlan({ ...base, thread: undefined }), (error) => error.code === "ERR_THREAD_REQUIRED");
  await assert.rejects(streamPlan({ ...base, message: { root: "raw" } }), TypeError);
  await assert.rejects(streamPlan({ ...base, message: "**demo / raw**\n\nx" }), TypeError);
  await assert.rejects(streamPlan({ ...base, gate: undefined }), TypeError);
  await assert.rejects(streamPlan({ ...base, gate: {} }), TypeError);

  gate.halt("stop button");
  await assert.rejects(streamPlan(base), (error) => error.name === "HaltedError" || error.constructor.name === "HaltedError");
});

test("streamPlan happy path streams the plan update, the task updates and the feedback block", async () => {
  const { composeMessage } = await import("../../order/output.mjs");
  const { createGate } = await import("../../panel/slack/gate.mjs");
  const { mkdtempSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const gate = createGate({ ownerId: "UOWNER", stateDir: mkdtempSync(path.join(os.tmpdir(), "aside-kit-plan-")), onError: () => {} });
  const message = composeMessage({ owner: "demo", task: "plan", body: "Doing the work.", closing: "All set." });

  const calls = [];
  const fakeApi = async (method, token, body) => {
    calls.push({ method, body });
    return { ok: true, ts: "TS1" };
  };
  const result = await streamPlan({
    token: "T", channel: "D1", thread: "1700.0001", gate, message,
    title: "Ship the change",
    tasks: [{ id: "t1", title: "Write the code", status: "in_progress" }, { id: "t2", title: "Run the tests", status: "pending" }],
    api: fakeApi,
  });
  assert.equal(result.mode, "stream");
  assert.equal(calls[0].method, "chat.startStream");
  assert.deepEqual(calls[0].body.task_display_mode, "plan");
  assert.deepEqual(calls[0].body.chunks, [{ type: "plan_update", title: "Ship the change" }]);

  const appends = calls.filter((call) => call.method === "chat.appendStream");
  const taskChunks = appends.flatMap((call) => call.body.chunks || []).filter((chunk) => chunk.type === "task_update");
  assert.deepEqual(taskChunks.map((chunk) => [chunk.id, chunk.title]), [["t1", "Write the code"], ["t2", "Run the tests"]]);
  const markdown = appends.flatMap((call) => call.body.chunks || []).filter((chunk) => chunk.type === "markdown_text");
  assert.equal(markdown.length, 1);
  assert.match(markdown[0].text, /Doing the work/);

  const stop = calls.find((call) => call.method === "chat.stopStream");
  assert.equal(stop.body.session_status, "active");
  const feedback = stop.body.blocks.find((block) => block.type === "context_actions");
  assert.equal(feedback.elements[0].type, "feedback_buttons");
  assert.equal(feedback.elements[0].action_id, "plan_feedback");
});
