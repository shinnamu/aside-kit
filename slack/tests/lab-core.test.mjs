import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFeatureEnabled, listStates, loadConfig, saveConfig, setFeatureEnabled } from "../lab/config.mjs";
import { buildFeaturePanelBlocks, createRegistry } from "../lab/registry.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "aside-kit-lab-core-"));
const OWNER = "U0123456789";

test("config: missing files and broken JSON fall back to an empty default", () => {
  const dir = tmp();
  const configPath = join(dir, "features.json");
  assert.deepEqual(loadConfig(configPath), { version: 1, features: {} });
  writeFileSync(configPath, "{not json", "utf8");
  utimesSync(configPath, new Date(Date.now() + 3000), new Date(Date.now() + 3000));
  assert.deepEqual(loadConfig(configPath), { version: 1, features: {} });
});

test("config: writes are atomic and listStates merges defaults with explicit values", () => {
  const dir = tmp();
  const configPath = join(dir, "features.json");
  const saved = setFeatureEnabled("alpha", true, configPath);
  assert.equal(saved.features.alpha, true);
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).features.alpha, true);
  assert.equal(readdirSync(dir).filter((file) => file.endsWith(".tmp")).length, 0);
  saveConfig({ version: 1, features: { beta: false }, extra: "kept" }, configPath);
  const states = listStates([
    { id: "alpha", defaultEnabled: false },
    { id: "beta", defaultEnabled: true },
    { id: "gamma", defaultEnabled: true },
  ], configPath);
  assert.deepEqual(states, { alpha: false, beta: false, gamma: true });
  assert.equal(isFeatureEnabled({ id: "gamma", defaultEnabled: true }, configPath), true);
});

test("config: changed mtime hot-reloads features.json", () => {
  const dir = tmp();
  const configPath = join(dir, "features.json");
  setFeatureEnabled("alpha", false, configPath);
  assert.equal(loadConfig(configPath).features.alpha, false);
  writeFileSync(configPath, JSON.stringify({ version: 1, features: { alpha: true } }), "utf8");
  const future = new Date(Date.now() + 5000);
  utimesSync(configPath, future, future);
  assert.equal(loadConfig(configPath).features.alpha, true);
});

function writeMockPlugins(dir, key) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "01-first.mjs"), `const key = ${JSON.stringify(key)};
globalThis[key] ||= [];
export const plugin = {
  id: "first",
  name: "First Feature",
  version: "2026-01",
  description: "first mock",
  defaultEnabled: true,
  requiresPaidPlan: false,
  scopes: ["chat:write"],
  events: ["demo_event", "boom"],
  async onEvent(ev, ctx) {
    globalThis[key].push(["event", "first", ev.type, ctx.channel]);
    if (ev.type === "boom") throw new Error("first exploded");
    return true;
  },
  async onAction(payload, act, ctx) { globalThis[key].push(["action", "first", act.action_id, ctx.channel]); return true; },
  async onViewSubmission(payload, ctx) { globalThis[key].push(["view", "first", payload.view.callback_id]); return true; },
  async onSlashCommand(payload, ctx) { globalThis[key].push(["slash", "first", payload.command, typeof ctx.config?.setFeatureEnabled]); return true; },
  async buildDemo(ctx) { return { ok: true, detail: "first demo " + ctx.channel }; },
};
export default plugin;
`, "utf8");
  writeFileSync(join(dir, "02-second.mjs"), `const key = ${JSON.stringify(key)};
globalThis[key] ||= [];
export const plugin = {
  id: "second",
  name: "Second Feature",
  version: "2026-02",
  description: "second mock",
  defaultEnabled: false,
  scopes: [],
  events: ["demo_event", "boom"],
  async onEvent(ev) { globalThis[key].push(["event", "second", ev.type]); return true; },
  async onAction(payload, act) { globalThis[key].push(["action", "second", act.action_id]); return true; },
  async onViewSubmission(payload) { globalThis[key].push(["view", "second", payload.view.callback_id]); return true; },
  async onSlashCommand(payload) { globalThis[key].push(["slash", "second", payload.command]); return true; },
  async buildDemo() { return { ok: true, detail: "second demo" }; },
};
export default plugin;
`, "utf8");
  writeFileSync(join(dir, "03-broken.mjs"), `throw new Error("broken import");\n`, "utf8");
  writeFileSync(join(dir, "04-invalid.mjs"), `export const plugin = { name: "missing id" };\n`, "utf8");
}

function mockRegistry(t, options = {}) {
  const dir = tmp();
  const pluginsDir = join(dir, "plugins");
  const configPath = join(dir, "features.json");
  const key = `asideKitLabTest${Date.now()}${Math.random()}`;
  writeMockPlugins(pluginsDir, key);
  const logs = [];
  const registry = createRegistry({
    pluginsDir,
    configPath,
    log: (event, detail) => logs.push(`${event} ${detail}`),
    ownerEnv: options.ownerEnv || { ALLOW_ANY_USER: "1" },
  });
  t.after(() => { delete globalThis[key]; });
  return { dir, pluginsDir, configPath, key, logs, registry, calls: () => globalThis[key] || [] };
}

test("registry: missing and empty plugin directories are valid", async () => {
  const dir = tmp();
  const registry = createRegistry({ pluginsDir: join(dir, "missing"), configPath: join(dir, "features.json"), log: () => {}, ownerEnv: { ALLOW_ANY_USER: "1" } });
  assert.deepEqual(await registry.list(), []);
  assert.equal(await registry.dispatchEvent({ type: "x" }, {}), false);
  mkdirSync(join(dir, "empty"), { recursive: true });
  const empty = createRegistry({ pluginsDir: join(dir, "empty"), configPath: join(dir, "features.json"), log: () => {}, ownerEnv: { ALLOW_ANY_USER: "1" } });
  assert.deepEqual(await empty.list(), []);
});

test("registry: loads sorted files and keeps going after import failures", async (t) => {
  const { registry, logs } = mockRegistry(t);
  assert.deepEqual((await registry.loadPlugins()).map((plugin) => plugin.id), ["first", "second"]);
  const list = await registry.list();
  assert.deepEqual(list.map((feature) => feature.id), ["first", "second"]);
  assert.equal(list[0].enabled, true);
  assert.equal(list[1].enabled, false);
  assert.equal(list[0].requiresPaidPlan, false);
  assert.deepEqual(list[0].scopes, ["chat:write"]);
  assert.ok(logs.some((line) => line.includes("03-broken.mjs")));
  assert.ok(logs.some((line) => line.includes("04-invalid.mjs")));
});

test("registry: dispatches only enabled plugins, hot-toggles and fails open on exceptions", async (t) => {
  const { registry, configPath, calls, logs } = mockRegistry(t);
  assert.equal(await registry.dispatchEvent({ type: "demo_event" }, { channel: "CTEST" }), true);
  assert.deepEqual(calls(), [["event", "first", "demo_event", "CTEST"]]);
  setFeatureEnabled("second", true, configPath);
  assert.equal(await registry.dispatchEvent({ type: "boom" }, { channel: "CTEST" }), true);
  assert.deepEqual(calls().slice(1), [["event", "first", "boom", "CTEST"], ["event", "second", "boom"]]);
  assert.ok(logs.some((line) => line.includes("first exploded")));
  await registry.dispatchAction({}, { action_id: "demo_button" }, { channel: "CTEST" });
  await registry.dispatchViewSubmission({ view: { callback_id: "demo_modal" } }, {});
  await registry.dispatchSlashCommand({ command: "/lab" }, {});
  assert.ok(calls().some((call) => call[0] === "action" && call[1] === "first" && call[2] === "demo_button"));
  assert.ok(calls().some((call) => call[0] === "action" && call[1] === "second"));
  assert.ok(calls().some((call) => call[0] === "view" && call[1] === "first" && call[2] === "demo_modal"));
  assert.ok(calls().some((call) => call[0] === "slash" && call[1] === "first" && call[2] === "/lab" && call[3] === "function"));
});

test("registry: owner check gates action, view, slash and modal entry points", async (t) => {
  const { registry, calls } = mockRegistry(t, { ownerEnv: { SLACK_OWNER_ID: OWNER } });
  const stranger = { user: { id: "U9999999999" } };
  assert.equal(await registry.dispatchAction(stranger, { action_id: "demo_button" }, {}), false);
  assert.equal(await registry.dispatchViewSubmission({ ...stranger, view: { callback_id: "demo_modal" } }, {}), false);
  assert.equal(await registry.dispatchSlashCommand({ ...stranger, command: "/lab" }, {}), false);
  assert.deepEqual(calls(), []);

  const ownerPayload = { user: { id: OWNER } };
  assert.equal(await registry.dispatchAction(ownerPayload, { action_id: "demo_button" }, {}), true);
  assert.ok(calls().some((call) => call[0] === "action"));

  const api = async () => ({ ok: true });
  const denied = await registry.openFeatureLabModal({ ...stranger, trigger_id: "TRIGGER" }, { api, bot: "TOKEN" });
  assert.equal(denied.ok, false);
  assert.equal(denied.error, "not-owner");
});

test("registry: runDemo explicitly runs disabled features and reports enabled state", async (t) => {
  const { registry } = mockRegistry(t);
  const first = await registry.runDemo("first", { channel: "DTEST" });
  assert.equal(first.ok, true);
  assert.equal(first.enabled, true);
  assert.equal(first.detail, "first demo DTEST");
  const second = await registry.runDemo("second", {});
  assert.equal(second.ok, true);
  assert.equal(second.enabled, false);
  assert.equal((await registry.runDemo("missing", {})).ok, false);
});

test("feature panel blocks summarize ON/OFF features and expose the configure button", async (t) => {
  const { registry } = mockRegistry(t);
  const blocks = buildFeaturePanelBlocks(await registry.list());
  const text = blocks.find((block) => block.type === "section")?.text?.text || "";
  assert.match(text, /ON - 1/);
  assert.match(text, /OFF - 1/);
  assert.match(text, /`first`/);
  assert.match(text, /`second`/);
  const button = blocks.find((block) => block.type === "actions")?.elements?.[0];
  assert.equal(button.action_id, "feature_lab_open");
  assert.equal(button.text.text, "Configure features");
});

test("feature modal: views.open carries checkboxes, callback and private metadata", async (t) => {
  const { registry } = mockRegistry(t, { ownerEnv: { SLACK_OWNER_ID: OWNER } });
  const apiCalls = [];
  const api = async (method, token, body) => { apiCalls.push({ method, token, body }); return { ok: true }; };
  const result = await registry.openFeatureLabModal({
    trigger_id: "TRIGGER",
    user: { id: OWNER },
    channel: { id: "CTEST" },
    message: { ts: "1700.1", thread_ts: "1700.0" },
  }, { api, bot: "TOKEN" });
  assert.equal(result.ok, true);
  assert.equal(apiCalls[0].method, "views.open");
  assert.equal(apiCalls[0].token, "TOKEN");
  const view = apiCalls[0].body.view;
  assert.equal(view.callback_id, "feature_lab_submit");
  assert.deepEqual(JSON.parse(view.private_metadata), { channel: "CTEST", thread: "1700.0" });
  const input = view.blocks.find((block) => block.type === "input");
  assert.equal(input.element.type, "checkboxes");
  assert.deepEqual(input.element.options.map((option) => option.value), ["first", "second"]);
  assert.deepEqual(input.element.initial_options.map((option) => option.value), ["first"]);
});

test("feature submit: saves checked features and reports changes in the source thread", async (t) => {
  const { registry, configPath } = mockRegistry(t, { ownerEnv: { SLACK_OWNER_ID: OWNER } });
  const posts = [];
  const api = async (method, token, body) => { posts.push({ method, token, body }); return { ok: true, ts: "1700.9" }; };
  const result = await registry.handleFeatureLabSubmit({
    user: { id: OWNER },
    view: {
      callback_id: "feature_lab_submit",
      private_metadata: JSON.stringify({ channel: "CTEST", thread: "1700.0" }),
      state: {
        values: {
          feature_lab_features: {
            feature_lab_checkboxes: { type: "checkboxes", selected_options: [{ text: { type: "plain_text", text: "Second" }, value: "second" }] },
          },
        },
      },
    },
  }, { api, bot: "TOKEN" });
  assert.equal(result.ok, true);
  assert.equal(loadConfig(configPath).features.first, false);
  assert.equal(loadConfig(configPath).features.second, true);
  assert.deepEqual(result.changes, ["first OFF", "second ON"]);
  assert.equal(posts[0].method, "chat.postMessage");
  assert.equal(posts[0].body.channel, "CTEST");
  assert.equal(posts[0].body.thread_ts, "1700.0");
  assert.match(posts[0].body.text, /first OFF, second ON/);
});

test("postFeaturePanel posts panel blocks with chat.postMessage", async (t) => {
  const { registry } = mockRegistry(t);
  const posts = [];
  const api = async (method, token, body) => { posts.push({ method, token, body }); return { ok: true, ts: "1700.8" }; };
  const result = await registry.postFeaturePanel("CTEST", "1700.0", { api, bot: "TOKEN" });
  assert.equal(result.ok, true);
  assert.equal(posts[0].method, "chat.postMessage");
  assert.equal(posts[0].body.channel, "CTEST");
  assert.equal(posts[0].body.thread_ts, "1700.0");
  assert.equal(posts[0].body.blocks.find((block) => block.type === "actions").elements[0].action_id, "feature_lab_open");
});
