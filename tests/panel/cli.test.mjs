import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGate } from "../../panel/slack/gate.mjs";
import { validateOutput } from "../../order/output.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(path.dirname(here));
const cli = path.join(root, "panel/slack/cli/slack.mjs");
const sandbox = () => mkdtempSync(path.join(os.tmpdir(), "aside-kit-cli-"));
const body = "**demo / halt probe**\n\nA plain note.\n\nAll set.";
const cleanEnv = (extra) => ({ PATH: process.env.PATH, ...extra });
const run = (args, input, extra) => spawnSync(process.execPath, [cli, ...args], { input, encoding: "utf8", env: cleanEnv(extra) });

const HARNESS = `import { appendFileSync } from "node:fs";
let counter = 0;
globalThis.fetch = async (url, init) => {
  counter += 1;
  const payload = JSON.parse(init.body);
  const method = url.split("/").pop();
  const ts = method === "chat.update" ? payload.ts : \`111.22\${counter}\`;
  appendFileSync(process.env.SENT_LOG, JSON.stringify({ method, payload }) + "\\n");
  return new Response(JSON.stringify({ ok: true, channel: payload.channel, ts }), { status: 200, headers: { "content-type": "application/json" } });
};
await import(process.env.CLI_PATH);
`;

function harnessed(dir, args, input, extra = {}) {
  const harnessPath = path.join(dir, "harness.mjs");
  const sentLog = path.join(dir, `sent-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(harnessPath, HARNESS);
  const env = cleanEnv({ CLI_PATH: cli, SENT_LOG: sentLog, SLACK_BOT_TOKEN: "test-token", ...extra });
  const result = spawnSync(process.execPath, [harnessPath, ...args], { input, encoding: "utf8", env });
  const sent = existsSync(sentLog) ? readFileSync(sentLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  return { ...result, sent };
}

test("post and edit exit 3 with a clear halted message while the halt latch exists, before any token check", () => {
  const dir = sandbox();
  writeFileSync(path.join(dir, "halted.json"), JSON.stringify({ reason: "stop button", channel: "D1", thread: "1.1", at: "2026-01-01T00:00:00Z" }));
  const env = { SLACK_BUTTONS_STATE_DIR: dir };
  for (const args of [["post", "C0123456789"], ["post", "C0123456789", "1700.0001"], ["edit", "C0123456789", "1700.0001"]]) {
    const result = run(args, body, env);
    assert.equal(result.status, 3, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, /halted: stop button/);
    assert.match(result.stderr, /nothing was sent/);
  }
  assert.equal(run(["post", "--dry-run", "C0123456789"], body, env).status, 0, "a dry run sends nothing, so it is not blocked");
  writeFileSync(path.join(dir, "halted.json"), "{broken");
  assert.equal(run(["post", "C0123456789"], body, env).status, 3, "an unreadable latch still counts as halted");
  const free = run(["post", "C0123456789"], body, { SLACK_BUTTONS_STATE_DIR: sandbox() });
  assert.equal(free.status, 2, "without a latch the next gate is the missing token");
  assert.match(free.stderr, /SLACK_BOT_TOKEN is required/);
});

test("the streaming CLI exits 3 while halted, and needs a thread", () => {
  const dir = sandbox();
  writeFileSync(path.join(dir, "halted.json"), JSON.stringify({ reason: "stop button", channel: "", thread: "", at: "2026-01-01T00:00:00Z" }));
  const exec = (args, env) => spawnSync(process.execPath, [cli, "stream", ...args], { input: "hello", encoding: "utf8", env: cleanEnv({ SLACK_BOT_TOKEN: "bot-token-sentinel", ...env }) });
  const halted = exec(["D0123456789", "1700.0001"], { SLACK_BUTTONS_STATE_DIR: dir });
  assert.equal(halted.status, 3, halted.stderr);
  assert.match(halted.stderr, /halted: stop button/);
  const noThread = exec(["D0123456789"], { SLACK_BUTTONS_STATE_DIR: dir });
  assert.equal(noThread.status, 2);
  assert.match(noThread.stderr, /<thread_ts>/);
});

const card = (task) => `**demo / ${task}**\n\nShip it?\n\n1. Ship now\n2. Test first\nRecommendation: option 2: safer.\n\nWaiting on you.`;
const openAsks = (dir) => readdirSync(path.join(dir, "posts")).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(path.join(dir, "posts", name), "utf8")));

test("the CLI tags buttons with an ask id and writes a single-use record that the gate honours", () => {
  const dir = sandbox();
  const posted = harnessed(dir, ["post", "D0123456789"], `${card("root card")}\n===THREAD===\n${card("reply card")}`, { SLACK_BUTTONS_STATE_DIR: dir });
  assert.equal(posted.status, 0, posted.stderr);
  const [rootPost, replyPost] = posted.sent;
  const idOf = (post) => post.payload.blocks.find((block) => block.type === "actions").block_id.replace("choices:", "");
  assert.match(rootPost.payload.blocks[1].block_id, /^choices:[0-9a-f]{16}$/);

  const records = openAsks(dir).sort((a, b) => a.ts.localeCompare(b.ts));
  assert.equal(records.length, 2);
  const [rootRecord, replyRecord] = records;
  assert.deepEqual([rootRecord.id, rootRecord.channel, rootRecord.ts, rootRecord.thread_ts], [idOf(rootPost), "D0123456789", "111.221", "111.221"]);
  assert.equal(rootRecord.expiresAt - rootRecord.createdAt, 24 * 60 * 60 * 1000);
  assert.match(rootRecord.text, /root card/);
  assert.deepEqual([replyRecord.id, replyRecord.ts, replyRecord.thread_ts], [idOf(replyPost), "111.222", "111.221"]);

  const gate = createGate({ ownerId: "UOWNER", stateDir: dir });
  const block = rootPost.payload.blocks.find((item) => item.type === "actions");
  const click = { user: { id: "UOWNER" }, channel: { id: "D0123456789" }, message: { ts: "111.221" }, actions: [{ ...block.elements[0], block_id: block.block_id }] };
  assert.equal(gate.admit(click).ok, true);
  assert.equal(gate.admit(click).reason, "replayed");
  const replies = gate.consume({ user: "UOWNER", channel: "D0123456789", thread: "111.221" });
  assert.deepEqual(replies.asks.map((item) => item.id), [replyRecord.id], "the thread reply's own buttons are found by the parent thread");
});

test("editing a message supersedes its old ask and registers the new one", () => {
  const dir = sandbox();
  harnessed(dir, ["post", "D0123456789"], card("first"), { SLACK_BUTTONS_STATE_DIR: dir });
  const [first] = openAsks(dir);
  const edited = harnessed(dir, ["edit", "D0123456789", first.ts], card("second"), { SLACK_BUTTONS_STATE_DIR: dir });
  assert.equal(edited.status, 0, edited.stderr);
  const open = openAsks(dir);
  assert.equal(open.length, 1);
  assert.notEqual(open[0].id, first.id);
  assert.equal(open[0].ts, first.ts);
  assert.equal(open[0].thread_ts, first.thread_ts);
  assert.equal(existsSync(path.join(dir, "posts", "done", `${first.id}.json`)), true);
  assert.equal(edited.sent[0].payload.blocks[1].block_id, `choices:${open[0].id}`);
});

const { cases } = JSON.parse(readFileSync(path.join(root, "order/output-cases.json"), "utf8"));

test("the shared fixture is non-trivial and covers the rule mismatches", () => {
  assert.ok(cases.length >= 20);
  const covered = new Set(cases.map((item) => item.expect.code).filter(Boolean));
  for (const code of ["numbering", "bold_backtick", "inline_choices", "missing_header", "missing_closing", "over_budget", "too_many_choices"]) assert.ok(covered.has(code), code);
  assert.ok(cases.some((item) => /blank line inserted/.test(item.name) && item.expect.ok));
});

function runCli(text, options) {
  const env = { PATH: process.env.PATH };
  if (options.requireHeader) env.REQUIRE_HEADER = "1";
  if (options.requireClosing) env.REQUIRE_CLOSING = "1";
  return spawnSync("bash", [path.join(root, "panel/slack/cli/post.sh"), "--dry-run", "C0123456789"], { input: text, encoding: "utf8", env });
}

for (const item of cases) {
  test(`cli and library agree: ${item.name}`, () => {
    const text = item.text + (item.repeat ? item.repeat.char.repeat(item.repeat.count) : "");
    const node = validateOutput(text, item.options);
    assert.equal(node.ok, item.expect.ok, `library: ${JSON.stringify(node.errors)}`);
    if (!item.expect.ok) {
      assert.equal(node.errors[0].code, item.expect.code);
      assert.ok(node.errors[0].message.includes(item.expect.message), `library message: ${node.errors[0].message}`);
    }
    if (item.options?.allowLong || item.options?.maxRoot) {
      const cliResult = runCli(text, item.options);
      assert.equal(cliResult.status, 2, "the CLI has no allowLong or maxRoot bypass any more");
      return;
    }
    const cliResult = runCli(text, item.options);
    assert.equal(cliResult.status === 0, item.expect.ok, `cli: ${cliResult.stderr}`);
    if (!item.expect.ok) {
      assert.equal(cliResult.status, 2);
      assert.ok(cliResult.stderr.includes(item.expect.message), `cli message: ${cliResult.stderr}`);
    }
  });
}
