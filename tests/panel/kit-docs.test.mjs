import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(path.dirname(here));
const cliDir = path.join(repoRoot, "panel", "slack", "cli");
const read = (relative) => readFileSync(path.join(repoRoot, relative), "utf8");

test("output rules are bilingual, generic and use placeholders", () => {
  const english = read("order/output.md");
  const korean = read("order/output.ko.md");
  for (const rules of [english, korean]) {
    assert.match(rules, /<SLACK_OWNER_ID>/);
    assert.match(rules, /1\. … \/ 2\. …/);
  }
  assert.match(english, /Recommendation: option N/);
  assert.match(korean, /추천은 N번/);
});

test("shell scripts pass bash syntax checks", () => {
  execFileSync("bash", ["-n", path.join(cliDir, "post.sh")]);
  execFileSync("bash", ["-n", path.join(cliDir, "edit.sh")]);
});

test("slack-post dry-run builds markdown, buttons and thread split payloads", () => {
  const body = "첫 줄\\n둘째\n\n1. 지금 하기\n2. 나중에 하기\n추천은 2번: 더 안전해.";
  const out = execFileSync("bash", [path.join(cliDir, "post.sh"), "--dry-run", "CTEST"], { input: body, encoding: "utf8" });
  const payload = JSON.parse(out);
  assert.equal(payload.root.channel, "CTEST");
  assert.equal(payload.root.blocks[0].type, "markdown");
  assert.match(payload.root.blocks[0].text, /첫 줄\n둘째/);
  const actions = payload.root.blocks.find((block) => block.type === "actions");
  assert.equal(actions.elements.length, 2);
  assert.equal(actions.elements[1].style, "primary");
  assert.equal(actions.elements[0].action_id, "choice_1");

  const split = execFileSync("bash", [path.join(cliDir, "post.sh"), "--dry-run", "CTEST"], { input: "요약\n===THREAD===\n자세한 내용", encoding: "utf8" });
  const splitPayload = JSON.parse(split);
  assert.equal(splitPayload.replies.length, 1);
  assert.equal(splitPayload.replies[0].thread_ts, "__ROOT_TS__");
  assert.equal(splitPayload.root.unfurl_links, false);
  assert.equal(splitPayload.root.unfurl_media, false);
});

test("slack-post optional header guard rejects bad roots only when enabled", () => {
  const script = path.join(cliDir, "post.sh");
  const open = spawnSync("bash", [script, "--dry-run", "CTEST"], { input: "자유로운 첫 줄\n\n본문", encoding: "utf8" });
  assert.equal(open.status, 0, open.stderr);
  const guarded = spawnSync("bash", [script, "--dry-run", "CTEST"], {
    input: "자유로운 첫 줄\n\n본문",
    encoding: "utf8",
    env: { ...process.env, REQUIRE_HEADER: "1" },
  });
  assert.notEqual(guarded.status, 0);
});

test("slack-edit dry-run builds update payload and buttons", () => {
  const body = "고친 본문\n\n1. 계속\n2. 멈춤\n추천은 1번: 이미 확인했어.";
  const out = execFileSync("bash", [path.join(cliDir, "edit.sh"), "--dry-run", "CTEST", "123.456"], { input: body, encoding: "utf8" });
  const payload = JSON.parse(out);
  assert.equal(payload.channel, "CTEST");
  assert.equal(payload.ts, "123.456");
  assert.equal(payload.blocks[0].type, "markdown");
  assert.equal(payload.blocks.find((block) => block.type === "actions").elements.length, 2);
});

const receiverModule = await import(pathToFileURL(path.join(repoRoot, "panel/slack/receiver.mjs")).href);
const unbuttonModule = await import(pathToFileURL(path.join(repoRoot, "panel/slack/unbutton.mjs")).href);
const streamModule = await import(pathToFileURL(path.join(repoRoot, "panel/slack/stream.mjs")).href);
const renderModule = await import(pathToFileURL(path.join(repoRoot, "panel/slack/render.mjs")).href);

test("the receiver exposes hook, status and block helpers", () => {
  const argv = receiverModule.commandArgv("aside session queue SESSION_ID {prompt}", {
    kind: "button", channel: "C", ts: "1", thread: "1", action: "choice_1", label: "선택", prompt: "긴 프롬프트",
  });
  assert.deepEqual(argv, ["aside", "session", "queue", "SESSION_ID", "긴 프롬프트"]);
  const appended = receiverModule.commandArgv("worker --json", { kind: "dm", channel: "D", ts: "2", thread: "2", action: "", label: "본문" });
  assert.deepEqual(appended, ["worker", "--json", "dm", "D", "2", "2", "", "본문"]);
  const savedStatusText = process.env.STATUS_TEXT;
  delete process.env.STATUS_TEXT;
  assert.equal(receiverModule.statusTextFor("dm"), "Thinking...");
  assert.equal(receiverModule.statusTextFor("button"), "Working...");
  if (savedStatusText !== undefined) process.env.STATUS_TEXT = savedStatusText;
  const blocks = renderModule.renderClosed([
    { type: "markdown", text: "본문" },
    { type: "actions", block_id: "choices", elements: [] },
    { type: "context", block_id: "mention", elements: [] },
  ], unbuttonModule.selectedNote("1. 선택", new Date(2026, 0, 2, 3, 4)));
  assert.equal(blocks.some((block) => block.type === "actions"), false);
  assert.equal(blocks.some((block) => block.block_id === "mention"), false);
  assert.match(blocks.at(-1).elements[0].text, /03:04/);
});

test("the action hook receives canonical arguments and event JSON on stdin", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aside-kit-slack-test-"));
  const hook = path.join(tmp, "hook.sh");
  const argsOut = path.join(tmp, "args.txt");
  const stdinOut = path.join(tmp, "stdin.json");
  writeFileSync(hook, `#!/usr/bin/env bash\nprintf '%s\\n' "$1|$2|$3|$4|$5|$6" > ${JSON.stringify(argsOut)}\ncat > ${JSON.stringify(stdinOut)}\n`);
  const event = { kind: "dm", channel: "D", ts: "2", thread: "2", action: "", label: "본문", prompt: "프롬프트" };
  const result = await receiverModule.runActionHook(event, { cmd: `bash "${hook}"` });
  assert.deepEqual(result, { ran: true, code: 0 });
  assert.equal(readFileSync(argsOut, "utf8").trim(), "dm|D|2|2||본문");
  assert.equal(JSON.parse(readFileSync(stdinOut, "utf8")).prompt, "프롬프트");
});

test("websocket header limit, reconnect backoff and queue rotation are enforced", () => {
  const small = Buffer.from([0x81, 0x05]);
  assert.deepEqual(receiverModule.inspectFrameHeader(small), { fin: true, opcode: 1, masked: false, offset: 2, length: 5, tooLarge: false });
  const huge = Buffer.alloc(10);
  huge[0] = 0x81;
  huge[1] = 0x7f;
  huge.writeBigUInt64BE(BigInt(receiverModule.MAX_WS_FRAME_BYTES + 1), 2);
  assert.equal(receiverModule.inspectFrameHeader(huge).tooLarge, true);

  const delays = [
    receiverModule.backoffDelay(0, { random: () => 0.5 }),
    receiverModule.backoffDelay(3, { random: () => 0.5 }),
    receiverModule.backoffDelay(20, { random: () => 0.5 }),
  ];
  assert.ok(delays[0] < delays[1]);
  assert.ok(delays[2] <= 60000);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "aside-kit-slack-queue-"));
  const queue = path.join(tmp, "queue.jsonl");
  writeFileSync(queue, "x".repeat(32));
  assert.equal(receiverModule.rotateQueueIfNeeded(tmp, 16), true);
  assert.equal(readFileSync(`${queue}.1`, "utf8").length, 32);
  assert.equal(receiverModule.rotateQueueIfNeeded(tmp, 16), false);
});

test("pruneHandledEntries drops rows older than 30 seconds and keeps fresh ones", () => {
  const now = 1_000_000;
  const map = new Map([
    ["old-button", now - 31_000],
    ["old-msg", now - 30_001],
    ["boundary", now - 30_000],
    ["fresh", now - 5_000],
    ["future", now + 5_000],
  ]);
  const removed = receiverModule.pruneHandledEntries(map, now);
  assert.equal(removed, 2);
  assert.deepEqual([...map.keys()].sort(), ["boundary", "fresh", "future"]);
  const freshOnly = new Map([["a", now]]);
  assert.equal(receiverModule.pruneHandledEntries(freshOnly, now), 0);
  assert.equal(freshOnly.size, 1);
});

test("inactivity watchdog fires without reset, and reset or stop prevent it", async () => {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let fired = 0;
  const dog = receiverModule.createInactivityWatchdog(() => { fired += 1; }, 15);
  await delay(60);
  assert.equal(fired, 1);
  dog.stop();

  let resetFired = 0;
  const resetting = receiverModule.createInactivityWatchdog(() => { resetFired += 1; }, 20);
  for (let i = 0; i < 4; i += 1) {
    await delay(10);
    resetting.reset();
  }
  assert.equal(resetFired, 0);
  resetting.stop();
  await delay(40);
  assert.equal(resetFired, 0);

  let stoppedFired = 0;
  const stopped = receiverModule.createInactivityWatchdog(() => { stoppedFired += 1; }, 15);
  stopped.stop();
  await delay(40);
  assert.equal(stoppedFired, 0);
});

test("wsIdleTimeoutMs honors SLACK_WS_IDLE_TIMEOUT_MS and falls back to 60 seconds", () => {
  assert.equal(receiverModule.wsIdleTimeoutMs({}), 60000);
  assert.equal(receiverModule.wsIdleTimeoutMs({}, { hasFrameEvents: false }), 1800000);
  assert.equal(receiverModule.wsIdleTimeoutMs({ SLACK_WS_IDLE_TIMEOUT_MS: "5000" }), 5000);
  assert.equal(receiverModule.wsIdleTimeoutMs({ SLACK_WS_IDLE_TIMEOUT_MS: "5000" }, { hasFrameEvents: false }), 5000);
  assert.equal(receiverModule.wsIdleTimeoutMs({ SLACK_WS_IDLE_TIMEOUT_MS: "bogus" }), 60000);
  assert.equal(receiverModule.wsIdleTimeoutMs({ SLACK_WS_IDLE_TIMEOUT_MS: "-5" }), 60000);
});

test("unbutton imports and rebuilds a closed message", () => {
  assert.equal(typeof unbuttonModule.unbutton, "function");
  const note = unbuttonModule.noteFor("직접 답함", new Date(2026, 0, 2, 3, 4));
  assert.match(note, /^Replied "직접 답함" · 03:04$/);
  const blocks = renderModule.renderClosed([
    { type: "markdown", text: "본문\n\nWaiting on Namu." },
    { type: "actions", elements: [] },
    { type: "context", block_id: "mention", elements: [] },
  ], note);
  assert.equal(blocks[0].type, "markdown");
  assert.equal(blocks[0].text, "본문");
  assert.equal(blocks.some((block) => block.type === "actions"), false);
  assert.equal(blocks.at(-1).type, "context");
});

test("streamReply streams chunks in order and falls back for actions", async () => {
  const calls = [];
  const fakeApi = async (method, token, body) => {
    calls.push({ method, body });
    return { ok: true, ts: "TS1" };
  };
  const result = await streamModule.streamReply({ token: "T", channel: "C", thread: "TH", chunks: ["안", "녕"], api: fakeApi });
  assert.equal(result.mode, "stream");
  assert.deepEqual(calls.map((call) => call.method), ["chat.startStream", "chat.appendStream", "chat.stopStream"]);
  assert.equal(calls[0].body.markdown_text, "안");
  assert.equal(calls[0].body.thread_ts, "TH");
  assert.equal(calls[1].body.ts, "TS1");
  assert.equal(calls[1].body.markdown_text, "녕");

  calls.length = 0;
  const fallback = await streamModule.streamReply({
    token: "T", channel: "C", thread: "TH", chunks: "버튼 본문", blocks: [{ type: "actions", elements: [] }], api: fakeApi,
  });
  assert.equal(fallback.mode, "postMessage");
  assert.deepEqual(calls.map((call) => call.method), ["chat.postMessage"]);
  assert.equal(calls[0].body.blocks[0].type, "actions");
});

test("the kit contains no personal identifiers, local absolute home paths or keychain calls", () => {
  const pieces = [
    "na" + "mushin",
    "U0" + "C3YK",
    "D0" + "AC",
    "C0" + "AB",
    "C0" + "AC",
    "A0" + "AH",
    "/Users" + "/",
    "security find-generic-" + "password",
  ];
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = pieces.map((piece) => new RegExp(escape(piece), "i"));
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", ".scratch"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && statSync(full).size < 1024 * 1024) files.push(full);
    }
  };
  walk(repoRoot);
  assert.ok(files.length >= 10);
  const offenders = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const pattern of patterns) {
      if (pattern.test(text)) offenders.push(`${path.relative(repoRoot, file)}:${pattern.source}`);
    }
  }
  assert.deepEqual(offenders, []);
});
