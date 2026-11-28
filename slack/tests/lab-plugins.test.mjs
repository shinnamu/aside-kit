import test from "node:test";
import assert from "node:assert/strict";

import streamingPlugin, { streamWithPlan, feedbackButtonsBlock } from "../lab/plugins/02-streaming-plan.mjs";
import blockPlugin, { buildLayoutBlock, buildTableBlock, buildActionsBlock, buildCardBlocks, buildDemoModal, parseDemoModalValues } from "../lab/plugins/03-block-kit-demo.mjs";
import slashPlugin, { parseSlashText, formatFeatureList, sendSlashResponse, isValidResponseUrl } from "../lab/plugins/06-slash-commands.mjs";

const CHANNEL = "C0123456789";
const USER = "U0123456789";
const TEAM = "T0123456789";

const mockApi = (plan = {}) => {
  const calls = [];
  const fn = async (method, token, body) => {
    calls.push({ method, token, body });
    const value = plan[method];
    return typeof value === "function" ? value(body, calls) : (value ?? { ok: true, ts: "1700.9999" });
  };
  return { calls, fn };
};

const makeCtx = (api, overrides = {}) => ({
  api,
  bot: "TOKEN",
  channel: CHANNEL,
  thread: "1700.0001",
  user: USER,
  teamId: TEAM,
  log: () => {},
  config: { setFeatureEnabled: async () => ({}) },
  registry: {
    list: () => [],
    openFeatureLabModal: async () => ({ ok: true }),
    runDemo: async () => ({ ok: true, detail: "done" }),
  },
  ...overrides,
});

test("three lab plugins expose the public contract", () => {
  const expected = [
    [streamingPlugin, "streaming-plan", ["assistant:write", "chat:write"]],
    [blockPlugin, "block-kit-demo", ["chat:write"]],
    [slashPlugin, "slash-commands", ["commands", "chat:write"]],
  ];
  for (const [plugin, id, scopes] of expected) {
    assert.equal(plugin.id, id);
    assert.equal(plugin.defaultEnabled, false);
    assert.equal(plugin.version, "1.0");
    assert.deepEqual(plugin.scopes, scopes);
    assert.deepEqual(plugin.events, []);
    assert.equal(plugin.requiresPaidPlan, false);
    assert.equal(typeof plugin.buildDemo, "function");
  }
});

test("streaming-plan sends plan start, task updates, markdown and feedback buttons", async () => {
  const { calls, fn } = mockApi();
  const ctx = makeCtx(fn);
  const result = await streamWithPlan(ctx, {
    planTitle: "Test plan",
    tasks: [{ id: "task_1", title: "Research", status: "complete", output: "done", sources: [{ url: "https://example.com", text: "example" }] }],
    markdownText: "Body",
    feedbackActionId: "lab_feedback",
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map((call) => call.method), ["chat.startStream", "chat.appendStream", "chat.appendStream", "chat.stopStream"]);
  assert.equal(calls[0].body.task_display_mode, "plan");
  assert.deepEqual(calls[0].body.chunks, [{ type: "plan_update", title: "Test plan" }]);
  assert.equal(calls[0].body.recipient_user_id, USER);
  assert.equal(calls[0].body.recipient_team_id, TEAM);
  const task = calls[1].body.chunks[0];
  assert.equal(task.type, "task_update");
  assert.equal(task.id, "task_1");
  assert.equal(task.status, "complete");
  assert.deepEqual(task.sources, [{ type: "url", url: "https://example.com", text: "example" }]);
  assert.deepEqual(calls[2].body.chunks, [{ type: "markdown_text", text: "Body" }]);
  const feedback = calls[3].body.blocks[0];
  assert.equal(feedback.type, "context_actions");
  assert.equal(feedback.elements[0].type, "feedback_buttons");
  assert.equal(feedback.elements[0].action_id, "lab_feedback");
});

test("streaming-plan handles only feedback actions and acknowledges the selected value", async () => {
  const logs = [];
  const { calls, fn } = mockApi();
  const ctx = makeCtx(fn, { log: (event, detail) => logs.push(`${event}:${detail}`) });
  const payload = { channel: { id: CHANNEL }, message: { ts: "1700.0001" } };
  assert.equal(await streamingPlugin.onAction(payload, { action_id: "demo1_feedback", value: "positive_feedback" }, ctx), true);
  assert.equal(calls.at(-1).method, "chat.postMessage");
  assert.match(calls.at(-1).body.text, /positive_feedback/);
  assert.ok(logs.some((line) => line.includes("positive_feedback")));
  assert.equal(await streamingPlugin.onAction(payload, { action_id: "other" }, ctx), false);
});

test("streaming-plan feedback block uses context_actions and feedback_buttons", () => {
  const block = feedbackButtonsBlock("x_feedback");
  assert.equal(block.type, "context_actions");
  assert.equal(block.elements[0].type, "feedback_buttons");
  assert.equal(block.elements[0].positive_button.value, "positive_feedback");
  assert.equal(block.elements[0].negative_button.value, "negative_feedback");
});

test("block-kit builders create layout, table, actions and a complete card", () => {
  const layout = buildLayoutBlock();
  assert.equal(layout.type, "layout");
  assert.equal(layout.grid_lines, "rows");
  assert.equal(layout.rows[0].items.length, 3);
  assert.ok(Array.isArray(layout.fallback));
  assert.equal(layout.fallback[0].type, "section");

  const table = buildTableBlock();
  assert.equal(table.type, "table");
  assert.equal(table.column_settings.length, 3);
  const rich = table.rows[1][2];
  assert.equal(rich.type, "rich_text");
  assert.equal(rich.elements[0].elements[0].type, "link");
  assert.ok(rich.elements[0].elements[0].url.includes("layout-block"));

  const actions = buildActionsBlock();
  assert.deepEqual(actions.elements.map((element) => element.action_id), ["demo_open_modal", "demo_select", "demo_date"]);
  const card = buildCardBlocks();
  assert.deepEqual(card.map((block) => block.type), ["header", "section", "layout", "table", "actions", "context"]);
});

test("block-kit modal builder and parser round-trip the four input fields", () => {
  const view = buildDemoModal(CHANNEL, "THREAD");
  assert.equal(view.callback_id, "demo_modal_submit");
  assert.deepEqual(JSON.parse(view.private_metadata), { channel: CHANNEL, thread: "THREAD" });
  assert.deepEqual(view.blocks.map((block) => block.block_id), ["title_block", "project_block", "date_block", "note_block"]);
  const parsed = parseDemoModalValues({
    state: {
      values: {
        title_block: { title_input: { value: "Title" } },
        project_block: { project_select: { selected_option: { value: "alpha" } } },
        date_block: { date_input: { selected_date: "2026-11-28" } },
        note_block: { note_input: { value: "Note" } },
      },
    },
  });
  assert.deepEqual(parsed, { title: "Title", project: "alpha", date: "2026-11-28", note: "Note" });
});

test("block-kit demo_open_modal passes trigger_id and modal to views.open", async () => {
  const { calls, fn } = mockApi();
  const ctx = makeCtx(fn);
  const payload = { trigger_id: "TRIGGER", channel: { id: CHANNEL }, message: { ts: "1700.0001" } };
  assert.equal(await blockPlugin.onAction(payload, { action_id: "demo_open_modal" }, ctx), true);
  assert.equal(calls[0].method, "views.open");
  assert.equal(calls[0].body.trigger_id, "TRIGGER");
  assert.equal(calls[0].body.view.callback_id, "demo_modal_submit");
  assert.deepEqual(JSON.parse(calls[0].body.view.private_metadata), { channel: CHANNEL, thread: "1700.0001" });
});

test("block-kit select and date actions reply in the source thread", async () => {
  const { calls, fn } = mockApi();
  const ctx = makeCtx(fn);
  const payload = { channel: { id: CHANNEL }, message: { ts: "1700.0001" } };
  assert.equal(await blockPlugin.onAction(payload, { action_id: "demo_select", selected_option: { value: "alpha", text: { text: "alpha" } } }, ctx), true);
  assert.equal(await blockPlugin.onAction(payload, { action_id: "demo_date", selected_date: "2026-11-29" }, ctx), true);
  assert.deepEqual(calls.map((call) => call.method), ["chat.postMessage", "chat.postMessage"]);
  assert.match(calls[0].body.text, /alpha/);
  assert.match(calls[1].body.text, /2026-11-29/);
});

test("block-kit modal submission parses four fields and replies to private_metadata thread", async () => {
  const { calls, fn } = mockApi();
  const ctx = makeCtx(fn);
  const payload = {
    view: {
      callback_id: "demo_modal_submit",
      private_metadata: JSON.stringify({ channel: CHANNEL, thread: "THREAD" }),
      state: {
        values: {
          title_block: { title_input: { value: "Title" } },
          project_block: { project_select: { selected_option: { value: "alpha" } } },
          date_block: { date_input: { selected_date: "2026-11-28" } },
          note_block: { note_input: { value: "Note" } },
        },
      },
    },
  };
  assert.equal(await blockPlugin.onViewSubmission(payload, ctx), true);
  assert.equal(calls[0].method, "chat.postMessage");
  assert.equal(calls[0].body.channel, CHANNEL);
  assert.equal(calls[0].body.thread_ts, "THREAD");
  assert.match(calls[0].body.text, /Title/);
  assert.match(calls[0].body.text, /alpha/);
  assert.equal(await blockPlugin.onViewSubmission({ view: { callback_id: "other" } }, ctx), false);
});

test("slash parser, feature list and response_url helper produce ephemeral JSON", async () => {
  assert.deepEqual(parseSlashText(" on streaming-plan "), { sub: "on", id: "streaming-plan", rest: ["streaming-plan"] });
  assert.match(formatFeatureList([{ id: "streaming-plan", name: "Streaming Plan", enabled: true, description: "desc" }]), /`streaming-plan`.*\*ON\*/);
  const sent = [];
  const fetcher = async (url, options) => { sent.push({ url, options }); return { ok: true }; };
  const result = await sendSlashResponse({ response_url: "https://hooks.slack.com/commands/T0123/4567/resp" }, makeCtx(mockApi().fn, { fetch: fetcher }), "hello");
  assert.equal(result.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://hooks.slack.com/commands/T0123/4567/resp");
  assert.deepEqual(JSON.parse(sent[0].options.body), { response_type: "ephemeral", text: "hello" });
});

test("slash ls sends the registry summary to response_url", async () => {
  const sent = [];
  const fetcher = async (url, options) => { sent.push({ url, options }); return { ok: true }; };
  const ctx = makeCtx(mockApi().fn, {
    fetch: fetcher,
    registry: { list: () => [{ id: "streaming-plan", name: "Streaming Plan", enabled: false, description: "streaming" }] },
  });
  const handled = await slashPlugin.onSlashCommand({ command: "/routines", text: "ls", response_url: "https://hooks.slack.com/commands/T0123/4567/r" }, ctx);
  assert.equal(handled, true);
  assert.equal(sent.length, 1);
  const body = JSON.parse(sent[0].options.body);
  assert.equal(body.response_type, "ephemeral");
  assert.match(body.text, /Slack Feature Lab status/);
  assert.match(body.text, /`streaming-plan`.*\*OFF\*/);
});

test("slash on/off call config.setFeatureEnabled with exact booleans", async () => {
  const changes = [];
  const sent = [];
  const ctx = makeCtx(mockApi().fn, {
    fetch: async (_url, options) => { sent.push(options); return { ok: true }; },
    config: { setFeatureEnabled: async (id, enabled) => { changes.push([id, enabled]); return { features: { [id]: enabled } }; } },
  });
  assert.equal(await slashPlugin.onSlashCommand({ command: "/routines", text: "on streaming-plan", response_url: "https://hooks.slack.com/commands/T0123/4567/u" }, ctx), true);
  assert.equal(await slashPlugin.onSlashCommand({ command: "/lab", text: "off streaming-plan", response_url: "https://hooks.slack.com/commands/T0123/4567/u" }, ctx), true);
  assert.deepEqual(changes, [["streaming-plan", true], ["streaming-plan", false]]);
  assert.equal(sent.length, 2);
});

test("slash panel/demo delegate to the registry and unknown commands return false", async () => {
  const calls = [];
  const sent = [];
  const ctx = makeCtx(mockApi().fn, {
    fetch: async (_url, options) => { sent.push(JSON.parse(options.body).text); return { ok: true }; },
    registry: {
      openFeatureLabModal: async (payload, commandCtx) => { calls.push(["panel", payload.trigger_id, commandCtx.channel]); return { ok: true }; },
      runDemo: async (id) => { calls.push(["demo", id]); return { ok: true, detail: "demo complete" }; },
    },
  });
  assert.equal(await slashPlugin.onSlashCommand({ command: "/routines", text: "panel", trigger_id: "TRIGGER", response_url: "https://hooks.slack.com/commands/T0123/4567/u" }, ctx), true);
  assert.equal(await slashPlugin.onSlashCommand({ command: "/routines", text: "demo streaming-plan", response_url: "https://hooks.slack.com/commands/T0123/4567/u" }, ctx), true);
  assert.deepEqual(calls, [["panel", "TRIGGER", CHANNEL], ["demo", "streaming-plan"]]);
  assert.match(sent[0], /modal/i);
  assert.match(sent[1], /demo complete/);
  assert.equal(await slashPlugin.onSlashCommand({ command: "/other", text: "ls" }, ctx), false);
});

test("response_url validation requires https on hooks.slack.com and rejects other hosts", async () => {
  assert.equal(isValidResponseUrl("https://hooks.slack.com/commands/T1/2/3"), true);
  assert.equal(isValidResponseUrl("http://hooks.slack.com/commands/T1/2/3"), false);
  assert.equal(isValidResponseUrl("https://example.com/commands/T1/2/3"), false);
  assert.equal(isValidResponseUrl("https://hooks.slack.com.evil.example/commands/T1"), false);
  assert.equal(isValidResponseUrl("not a url"), false);
  assert.equal(isValidResponseUrl(""), false);

  const sent = [];
  const fetcher = async (url, options) => { sent.push({ url, options }); return { ok: true }; };
  const ctx = makeCtx(mockApi().fn, { fetch: fetcher });
  const rejected = await sendSlashResponse({ response_url: "https://example.com/commands/T1/2/3" }, ctx, "hello");
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, "invalid response_url");
  assert.equal(sent.length, 0);

  const accepted = await sendSlashResponse({ response_url: "https://hooks.slack.com/commands/T1/2/3" }, ctx, "hello");
  assert.equal(accepted.ok, true);
  assert.equal(sent.length, 1);
});

test("slash response falls back to chat.postEphemeral without response_url", async () => {
  const { calls, fn } = mockApi();
  const ctx = makeCtx(fn, { registry: { list: () => [] } });
  assert.equal(await slashPlugin.onSlashCommand({ command: "/routines", text: "", channel_id: CHANNEL, user_id: USER }, ctx), true);
  assert.equal(calls[0].method, "chat.postEphemeral");
  assert.equal(calls[0].body.channel, CHANNEL);
  assert.equal(calls[0].body.user, USER);
});

test("each lab plugin buildDemo returns a result object after mocked Slack calls", async () => {
  for (const plugin of [streamingPlugin, blockPlugin, slashPlugin]) {
    const { fn } = mockApi();
    const result = await plugin.buildDemo(makeCtx(fn));
    assert.equal(typeof result.detail, "string");
    assert.notEqual(result.ok, undefined);
  }
});
