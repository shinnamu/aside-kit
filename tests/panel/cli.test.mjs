import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGate } from "../../panel/slack/gate.mjs";
import { validateOutput } from "../../order/output.mjs";
import { postDryRun } from "../post-dry-run.mjs";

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
  return postDryRun(text, env, "C0123456789");
}

describe("shared CLI fixtures", { concurrency: 4 }, () => {
  for (const item of cases) {
    test(`cli and library agree: ${item.name}`, async () => {
      const text = item.text + (item.repeat ? item.repeat.char.repeat(item.repeat.count) : "");
      const node = validateOutput(text, item.options);
      assert.equal(node.ok, item.expect.ok, `library: ${JSON.stringify(node.errors)}`);
      if (!item.expect.ok) {
        assert.equal(node.errors[0].code, item.expect.code);
        assert.ok(node.errors[0].message.includes(item.expect.message), `library message: ${node.errors[0].message}`);
      }
      const cliResult = await runCli(text, item.options);
      if (item.options?.allowLong || item.options?.maxRoot) {
        assert.equal(cliResult.status, 2, "the CLI has no allowLong or maxRoot bypass any more");
        return;
      }
      assert.equal(cliResult.status === 0, item.expect.ok, `cli: ${cliResult.stderr}`);
      if (!item.expect.ok) {
        assert.equal(cliResult.status, 2);
        assert.ok(cliResult.stderr.includes(item.expect.message), `cli message: ${cliResult.stderr}`);
      }
    });
  }
});

test("slack.mjs react validates usage and help output", () => {
  const help = spawnSync(process.execPath, [path.join(root, "panel/slack/cli/slack.mjs"), "react", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /slack\.mjs react \[--remove\] <channel> <ts> <emoji>/);

  const missing = spawnSync(process.execPath, [path.join(root, "panel/slack/cli/slack.mjs"), "react", "C123"], { encoding: "utf8" });
  assert.equal(missing.status, 2);
});

test("neutral numbered choice cards render buttons without primary style and respect SLACK_POST_NO_MENTION=1", async () => {
  const neutralCard = "**inbox / 감각 질문**\n\n1. 첫째 방향\n2. 둘째 방향\n3. 셋째 방향\n\n숨김 예측 맞힘: 3개 중 2개\n\nWaiting on Namu.";
  const dryWaiting = await postDryRun(neutralCard, { PATH: process.env.PATH, SLACK_OWNER_ID: "UOWNER", SLACK_AUTO_MENTION_CHOICES: "1" }, "C0123456789");
  assert.equal(dryWaiting.status, 0, dryWaiting.stderr);
  const waitingPayload = JSON.parse(dryWaiting.stdout).root;
  const waitingActions = waitingPayload.blocks.find((block) => block.type === "actions");
  assert.ok(waitingActions);
  assert.equal(waitingActions.elements.length, 3);
  assert.equal(waitingActions.elements.every((button) => !("style" in button)), true);
  assert.ok(waitingPayload.blocks.some((block) => block.block_id === "mention"));

  const dryNoMention = await postDryRun(neutralCard, { PATH: process.env.PATH, SLACK_OWNER_ID: "UOWNER", SLACK_AUTO_MENTION_CHOICES: "1", SLACK_POST_NO_MENTION: "1" }, "C0123456789");
  assert.equal(dryNoMention.status, 0, dryNoMention.stderr);
  const noMentionPayload = JSON.parse(dryNoMention.stdout).root;
  assert.ok(noMentionPayload.blocks.some((block) => block.type === "actions"));
  assert.equal(noMentionPayload.blocks.some((block) => block.block_id === "mention"), false);

  const dir = sandbox();
  const hookOut = path.join(dir, "hook.json");
  const hookCmd = `${JSON.stringify(process.execPath)} -e 'const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(hookOut)}, fs.readFileSync(0, "utf8"));'`;
  const posted = harnessed(dir, ["post", "C0123456789"], neutralCard, {
    SLACK_BUTTONS_STATE_DIR: dir,
    SLACK_OWNER_ID: "UOWNER",
    SLACK_AUTO_MENTION_CHOICES: "1",
    SLACK_POST_NO_MENTION: "1",
    ON_POST_CMD: hookCmd,
  });
  assert.equal(posted.status, 0, posted.stderr);
  const hookDetail = JSON.parse(readFileSync(hookOut, "utf8"));
  assert.equal(hookDetail.mention, false);
  assert.equal("todo" in hookDetail, false);
  assert.ok(hookDetail.payload.blocks.some((block) => block.type === "actions"));
  assert.equal(hookDetail.payload.blocks.some((block) => block.block_id === "mention"), false);

  for (const nonWaiting of [
    "**inbox / 요약**\n\n1. 첫째 항목\n2. 둘째 항목\n\nAll set.",
    "**inbox / 요약**\n\n1. 첫째 항목\n2. 둘째 항목",
  ]) {
    const dryDigest = await postDryRun(nonWaiting, { PATH: process.env.PATH, SLACK_OWNER_ID: "UOWNER", SLACK_AUTO_MENTION_CHOICES: "1" }, "C0123456789");
    assert.equal(dryDigest.status, 0, dryDigest.stderr);
    const digestPayload = JSON.parse(dryDigest.stdout).root;
    assert.equal(digestPayload.blocks.some((block) => block.type === "actions"), false);
  }
});

test("SLACK_BUTTONS renders standalone action buttons, honors mentions, and avoids duplicating onto ===THREAD=== replies", async () => {
  const dir = sandbox();
  const handoffBody = "**helper / handoff**\n\nReady to proceed.\n\n===THREAD===\n\nDetails for the thread.";

  const dry = await postDryRun(handoffBody, {
    PATH: process.env.PATH,
    SLACK_OWNER_ID: "UOWNER",
    SLACK_BUTTONS: "*Run,Hold",
    SLACK_AUTO_MENTION_CHOICES: "1",
  }, "C0123456789");
  assert.equal(dry.status, 0, dry.stderr);
  const dryDoc = JSON.parse(dry.stdout);
  const dryActions = dryDoc.root.blocks.find((block) => block.type === "actions");
  assert.ok(dryActions);
  assert.deepEqual(
    dryActions.elements.map((el) => ({ action_id: el.action_id, text: el.text.text, style: el.style })),
    [
      { action_id: "choice_1", text: "Run", style: "primary" },
      { action_id: "choice_2", text: "Hold", style: undefined },
    ],
  );
  assert.ok(dryDoc.root.blocks.some((block) => block.block_id === "mention"));
  assert.equal(dryDoc.replies.length, 1);
  assert.equal(dryDoc.replies[0].blocks.some((block) => block.type === "actions"), false);

  const dryNoMention = await postDryRun(handoffBody, {
    PATH: process.env.PATH,
    SLACK_OWNER_ID: "UOWNER",
    SLACK_BUTTONS: "*Run,Hold",
    SLACK_AUTO_MENTION_CHOICES: "1",
    SLACK_POST_NO_MENTION: "1",
  }, "C0123456789");
  assert.equal(dryNoMention.status, 0, dryNoMention.stderr);
  const dryNoMentionDoc = JSON.parse(dryNoMention.stdout);
  assert.ok(dryNoMentionDoc.root.blocks.some((block) => block.type === "actions"));
  assert.equal(dryNoMentionDoc.root.blocks.some((block) => block.block_id === "mention"), false);

  const posted = harnessed(dir, ["post", "C0123456789"], handoffBody, {
    SLACK_BUTTONS_STATE_DIR: dir,
    SLACK_OWNER_ID: "UOWNER",
    SLACK_BUTTONS: "*Run,Hold",
    SLACK_AUTO_MENTION_CHOICES: "1",
  });
  assert.equal(posted.status, 0, posted.stderr);
  assert.equal(posted.sent.length, 2);
  const [rootSent, replySent] = posted.sent;
  const rootActions = rootSent.payload.blocks.find((block) => block.type === "actions");
  assert.match(rootActions.block_id, /^choices:[0-9a-f]{16}$/);
  assert.equal(replySent.payload.blocks.some((block) => block.type === "actions"), false);

  const records = openAsks(dir);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, rootActions.block_id.replace("choices:", ""));

  const gate = createGate({ ownerId: "UOWNER", stateDir: dir });
  const click = {
    user: { id: "UOWNER" },
    channel: { id: "C0123456789" },
    message: { ts: rootSent.payload ? "111.221" : "" },
    actions: [{ ...rootActions.elements[0], block_id: rootActions.block_id }],
  };
  assert.equal(gate.admit(click).ok, true);
  assert.equal(gate.admit(click).reason, "replayed");
});

test("SLACK_BUTTONS supports JSON arrays and fails exit 2 on invalid or oversized input", async () => {
  const plainBody = "**planner / step**\n\nChoose next step.\n\nWaiting on you.";
  const jsonStrButtons = await postDryRun(plainBody, {
    PATH: process.env.PATH,
    SLACK_BUTTONS: JSON.stringify(["*Run", "Hold"]),
  }, "C0123456789");
  assert.equal(jsonStrButtons.status, 0, jsonStrButtons.stderr);
  const strActions = JSON.parse(jsonStrButtons.stdout).root.blocks.find((block) => block.type === "actions");
  assert.equal(strActions.elements[0].text.text, "Run");
  assert.equal(strActions.elements[0].style, "primary");
  assert.equal(strActions.elements[1].text.text, "Hold");
  assert.equal("style" in strActions.elements[1], false);

  const jsonObjButtons = await postDryRun(plainBody, {
    PATH: process.env.PATH,
    SLACK_BUTTONS: JSON.stringify([{ label: "Run", primary: true }, { label: "Hold" }]),
  }, "C0123456789");
  assert.equal(jsonObjButtons.status, 0, jsonObjButtons.stderr);
  const objActions = JSON.parse(jsonObjButtons.stdout).root.blocks.find((block) => block.type === "actions");
  assert.equal(objActions.elements[0].text.text, "Run");
  assert.equal(objActions.elements[0].style, "primary");
  assert.equal(objActions.elements[1].text.text, "Hold");
  assert.equal("style" in objActions.elements[1], false);

  for (const bad of [
    "[]",
    "[invalid",
    "Run,,Hold",
    "*",
    "One,Two,Three,Four,Five,Six",
    JSON.stringify(["1", "2", "3", "4", "5", "6"]),
  ]) {
    const failed = await postDryRun(plainBody, { PATH: process.env.PATH, SLACK_BUTTONS: bad }, "C0123456789");
    assert.equal(failed.status, 2, `expected exit 2 for ${bad}`);
  }
});

test("SLACK_AGENT resolves identity from SLACK_AGENTS_CONFIG or <stateDir>/agents.json and respects SLACK_USERNAME override", async () => {
  const dir = sandbox();
  const customConfig = path.join(dir, "custom-agents.json");
  writeFileSync(customConfig, JSON.stringify({
    agents: {
      helper: { name: "Helper", icon_url: "https://example.com/helper.png" },
      reviewer: { username: "Reviewer", icon_emoji: ":mag:" },
    },
  }));
  const defaultConfig = path.join(dir, "agents.json");
  writeFileSync(defaultConfig, JSON.stringify({
    planner: { name: "Planner", icon_url: "https://example.com/planner.png" },
  }));

  const handoffBody = "**helper / handoff**\n\nStatus update.\n\n===THREAD===\n\nMore details.";
  const withCustom = await postDryRun(handoffBody, {
    PATH: process.env.PATH,
    SLACK_AGENT: "helper",
    SLACK_AGENTS_CONFIG: customConfig,
  }, "C0123456789");
  assert.equal(withCustom.status, 0, withCustom.stderr);
  const customDoc = JSON.parse(withCustom.stdout);
  assert.equal(customDoc.root.username, "Helper");
  assert.equal(customDoc.root.icon_url, "https://example.com/helper.png");
  assert.equal(customDoc.replies[0].username, "Helper");
  assert.equal(customDoc.replies[0].icon_url, "https://example.com/helper.png");

  const withDefault = await postDryRun(body, {
    PATH: process.env.PATH,
    SLACK_BUTTONS_STATE_DIR: dir,
    SLACK_AGENT: "PLANNER",
  }, "C0123456789");
  assert.equal(withDefault.status, 0, withDefault.stderr);
  const defaultDoc = JSON.parse(withDefault.stdout);
  assert.equal(defaultDoc.root.username, "Planner");
  assert.equal(defaultDoc.root.icon_url, "https://example.com/planner.png");

  const withOverride = await postDryRun(body, {
    PATH: process.env.PATH,
    SLACK_AGENT: "helper",
    SLACK_AGENTS_CONFIG: customConfig,
    SLACK_USERNAME: "Custom Helper",
  }, "C0123456789");
  assert.equal(withOverride.status, 0, withOverride.stderr);
  const overrideDoc = JSON.parse(withOverride.stdout);
  assert.equal(overrideDoc.root.username, "Custom Helper");
  assert.equal(overrideDoc.root.icon_url, "https://example.com/helper.png");

  const unknownAgent = await postDryRun(body, {
    PATH: process.env.PATH,
    SLACK_AGENT: "missing-agent",
    SLACK_AGENTS_CONFIG: customConfig,
  }, "C0123456789");
  assert.equal(unknownAgent.status, 2);

  const missingConfig = await postDryRun(body, {
    PATH: process.env.PATH,
    SLACK_AGENT: "helper",
    SLACK_AGENTS_CONFIG: path.join(dir, "does-not-exist.json"),
  }, "C0123456789");
  assert.equal(missingConfig.status, 2);
});

test("choice buttons show short title before colon while preserving full choice text in value", async () => {
  const cardWithColons = [
    "**robots / 예측**",
    "",
    "1. **짧은 질문 2~3개 먼저**: 계기·소개·거리감을 끌어낸 뒤 초안 작성",
    "2. 14:30에 바로 발주: 시간 콜론은 유지",
    "3. 14:30에 확인만 하기",
    "",
    "Waiting on Namu.",
  ].join("\n");
  const dry = await postDryRun(cardWithColons, { PATH: process.env.PATH }, "C0123456789");
  assert.equal(dry.status, 0, dry.stderr);
  const actions = JSON.parse(dry.stdout).root.blocks.find((block) => block.type === "actions");
  assert.deepEqual(
    actions.elements.map((el) => ({ text: el.text.text, value: el.value })),
    [
      { text: "짧은 질문 2~3개 먼저", value: "짧은 질문 2~3개 먼저: 계기·소개·거리감을 끌어낸 뒤 초안 작성" },
      { text: "14:30에 바로 발주", value: "14:30에 바로 발주: 시간 콜론은 유지" },
      { text: "14:30에 확인만 하기", value: "14:30에 확인만 하기" },
    ],
  );
});
