import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildLivePlanBlocks,
  extractWrapperChoices,
  extractWrapperReactions,
  parseAsideStderrLine,
  renderChoiceCardBlocks,
  runAsideTurn,
  stopActiveSessions,
} from "../../panel/slack/aside-runner.mjs";
import {
  acquireThreadLock,
  drainPendingEvents,
  enqueuePendingEvent,
  getThreadRecord,
  isTrackedThread,
  listActiveLocks,
  lockPathFor,
  readThreadLock,
  releaseThreadLock,
  touchThread,
} from "../../panel/slack/threads.mjs";
import { ASK_TTL_MS, listAsks, newAskId, readAsk, saveAsk } from "../../panel/slack/asks.mjs";
import { createGate } from "../../panel/slack/gate.mjs";
import { onBlockActions } from "../../panel/slack/receiver.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sandbox = () => mkdtempSync(path.join(os.tmpdir(), "aside-kit-runner-"));

function fakeSpawn(handlers) {
  const spawned = [];
  let index = 0;
  const spawnFn = (bin, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    spawned.push({ bin, args, env: options?.env });
    const handler = Array.isArray(handlers) ? handlers[Math.min(index, handlers.length - 1)] : handlers;
    index += 1;
    queueMicrotask(async () => {
      await handler({ bin, args, options, child });
    });
    return child;
  };
  return { spawned, spawnFn };
}

function mockApi(plan = {}) {
  const calls = [];
  let seq = 0;
  const apiFn = async (method, token, body) => {
    calls.push({ method, token, body });
    const entry = plan[method];
    if (typeof entry === "function") return entry(body, calls.length);
    if (entry !== undefined) return entry;
    if (method === "chat.update" && body?.ts) return { ok: true, ts: body.ts };
    seq += 1;
    return { ok: true, ts: `1700.${String(seq).padStart(4, "0")}` };
  };
  return { calls, apiFn };
}

test("threads.mjs persists atomically, preserves sessionId, falls back to dm-threads.json, and cleans dead locks", () => {
  const dir = sandbox();
  writeFileSync(path.join(dir, "dm-threads.json"), JSON.stringify({ "D1:1.1": "legacy_sess", "D2:2.2": { sessionId: "legacy_obj" } }));
  assert.equal(getThreadRecord(dir, "D1", "1.1").sessionId, "legacy_sess");
  assert.equal(getThreadRecord(dir, "D2", "2.2").sessionId, "legacy_obj");

  touchThread(dir, "C1", "10.1", { kind: "mention", sessionId: "sess_1" });
  touchThread(dir, "C1", "10.1", { kind: "thread", sessionId: "" });
  const rec = getThreadRecord(dir, "C1", "10.1");
  assert.equal(rec.sessionId, "sess_1");
  assert.equal(rec.kind, "thread");
  assert.equal(isTrackedThread(dir, "C1", "10.1"), true);
  assert.equal(isTrackedThread(dir, "C1", "99.9"), false);
  assert.equal(statSync(path.join(dir, "threads.json")).mode & 0o777, 0o600);

  const askId = newAskId();
  saveAsk(dir, { v: 1, id: askId, channel: "C2", ts: "20.2", thread_ts: "20.1", createdAt: 1000, expiresAt: 1000 + ASK_TTL_MS, text: "pick" });
  assert.equal(isTrackedThread(dir, "C2", "20.1"), true);
  saveAsk(dir, { v: 1, id: newAskId(), channel: "C2", ts: "20.3", thread_ts: "20.1", createdAt: 1000, expiresAt: 1000 + ASK_TTL_MS, text: "pick again" });
  saveAsk(dir, { v: 1, id: newAskId(), channel: "C3", ts: "20.4", thread_ts: "20.1", createdAt: 1000, expiresAt: 1000 + ASK_TTL_MS, text: "wrong channel" });
  assert.equal(listAsks(dir, { channel: "C2", thread: "20.1" }).length, 2);
  assert.deepEqual(listAsks(dir, { channel: "C2", thread: "20.1", limit: 1 }), listAsks(dir, { channel: "C2", thread: "20.1" }).slice(0, 1));
  assert.equal(isTrackedThread(dir, "C2", "20.3"), true);
  assert.equal(isTrackedThread(dir, "C9", "20.1"), false);

  const acquired = acquireThreadLock(dir, "C1", "10.1", { pid: 55555, sessionId: "sess_1", isAlive: () => false });
  assert.equal(acquired.acquired, true);
  assert.equal(existsSync(lockPathFor(dir, "C1", "10.1")), true);
  assert.equal(readThreadLock(dir, "C1", "10.1", { isAlive: () => false }), null);
  assert.equal(existsSync(lockPathFor(dir, "C1", "10.1")), false);

  const live = acquireThreadLock(dir, "C1", "10.1", { pid: process.pid, sessionId: "sess_live" });
  assert.equal(live.acquired, true);
  const blocked = acquireThreadLock(dir, "C1", "10.1", { pid: process.pid + 1, sessionId: "other" });
  assert.equal(blocked.acquired, false);
  assert.equal(blocked.lock.sessionId, "sess_live");
  assert.equal(listActiveLocks(dir).length, 1);
  assert.equal(releaseThreadLock(dir, "C1", "10.1", { pid: process.pid }), true);
  assert.equal(listActiveLocks(dir).length, 0);
});

test("parseAsideStderrLine handles ANSI, session lines, tool titles, and ignores output/blank lines", () => {
  assert.deepEqual(
    parseAsideStderrLine("\x1b[36mcreated new session: sess_abc123\x1b[0m"),
    { type: "session", sessionId: "sess_abc123" },
  );
  assert.deepEqual(
    parseAsideStderrLine("continuing existing session: sess_xyz789"),
    { type: "session", sessionId: "sess_xyz789" },
  );
  assert.deepEqual(
    parseAsideStderrLine("bash(command: 'echo hi', title: 'Running echo hi')"),
    { type: "tool", tool: "bash", title: "Running echo hi" },
  );
  assert.deepEqual(
    parseAsideStderrLine('\x1b[33mrepl(title: "Inspecting data")\x1b[0m'),
    { type: "tool", tool: "repl", title: "Inspecting data" },
  );
  assert.deepEqual(
    parseAsideStderrLine("read_file(path: 'package.json')"),
    { type: "tool", tool: "read_file", title: "read_file" },
  );
  assert.deepEqual(
    parseAsideStderrLine("websearch(query: 'node', toolSummary: 'Searching docs')"),
    { type: "tool", tool: "websearch", title: "Searching docs" },
  );
  assert.deepEqual(
    parseAsideStderrLine("bash(command: 'echo a\\necho b', title: '멀티라인 확인 중') [toolu_0123abcd]"),
    { type: "tool", tool: "bash", title: "멀티라인 확인 중" },
  );
  assert.deepEqual(
    parseAsideStderrLine("read_file(path: 'SKILL.md') [toolu_9a67d898]"),
    { type: "tool", tool: "read_file", title: "read_file" },
  );
  assert.deepEqual(
    parseAsideStderrLine("Thinking: reviewing plan"),
    { type: "thinking", text: "reviewing plan" },
  );
  assert.equal(parseAsideStderrLine(" > echo output line"), null);
  assert.equal(parseAsideStderrLine("    read_file(path: 'indented.js')"), null);
  assert.equal(parseAsideStderrLine("os.makedirs('/tmp/x')"), null);
  assert.equal(parseAsideStderrLine("sys.stderr.write('err')"), null);
  assert.equal(parseAsideStderrLine("print('hello')"), null);
  assert.equal(parseAsideStderrLine("main()"), null);
  assert.deepEqual(
    parseAsideStderrLine("get_time()"),
    { type: "tool", tool: "get_time", title: "get_time" },
  );
  assert.equal(parseAsideStderrLine("> output"), null);
  assert.equal(parseAsideStderrLine("   "), null);
  assert.equal(parseAsideStderrLine(""), null);
});

test("extractWrapperChoices detects choices fence, order/output numbered choices, and - A./- B. with reason while avoiding false positives", () => {
  const jsonFence = [
    "배포 방식을 골라줘.",
    "",
    "```choices",
    '{"choices":["지금 배포","내일 오전 배포"],"recommended":1}',
    "```",
  ].join("\n");
  const fromJson = extractWrapperChoices(jsonFence);
  assert.equal(fromJson.text, "배포 방식을 골라줘.");
  assert.equal(fromJson.text.includes("```choices"), false);
  assert.deepEqual(fromJson.choices, [
    { number: 1, label: "지금 배포" },
    { number: 2, label: "내일 오전 배포" },
  ]);
  assert.equal(fromJson.recommended, 1);

  const numberedFence = [
    "진행할까?",
    "```choices",
    "1. 바로 진행",
    "* 2. 검토 후 진행",
    "```",
  ].join("\n");
  const fromStar = extractWrapperChoices(numberedFence);
  assert.equal(fromStar.text, "진행할까?");
  assert.equal(fromStar.recommended, 2);
  assert.deepEqual(fromStar.choices.map((item) => item.label), ["바로 진행", "검토 후 진행"]);

  const suffixFence = [
    "Pick one",
    "```choices",
    "1. Ship now (추천)",
    "2. Hold",
    "```",
  ].join("\n");
  const fromSuffix = extractWrapperChoices(suffixFence);
  assert.equal(fromSuffix.recommended, 1);
  assert.deepEqual(fromSuffix.choices.map((item) => item.label), ["Ship now", "Hold"]);

  const standard = [
    "다음 단계를 골라줘.",
    "",
    "1. 테스트 실행",
    "2. 바로 커밋",
    "> 이유: 1번이 안전해.",
  ].join("\n");
  const fromStandard = extractWrapperChoices(standard);
  assert.equal(fromStandard.recommended, 1);
  assert.equal(fromStandard.choices.length, 2);
  assert.equal(fromStandard.choices[0].label, "1. 테스트 실행");

  const lettered = [
    "어떻게 할까?",
    "",
    "- A. 지금 반영한다",
    "  > 이유: 테스트 통과 완료",
    "- B. 보류한다",
    "- C. 별도 브랜치로 뺀다",
  ].join("\n");
  const fromLetter = extractWrapperChoices(lettered);
  assert.equal(fromLetter.recommended, 1);
  assert.deepEqual(fromLetter.choices, [
    { number: 1, label: "A. 지금 반영한다" },
    { number: 2, label: "B. 보류한다" },
    { number: 3, label: "C. 별도 브랜치로 뺀다" },
  ]);

  assert.equal(extractWrapperChoices("1. 첫 번째 단계\n2. 두 번째 단계\n3. 세 번째 단계"), null);
  assert.equal(extractWrapperChoices("- A. 항목 하나\n- B. 항목 둘"), null);
  assert.equal(extractWrapperChoices("```choices\n1. 하나만 있음\n```"), null);
});

test("renderChoiceCardBlocks builds markdown + choices:<askId> actions with truncation and primary style", () => {
  const longLabel = "가".repeat(90);
  const askId = newAskId();
  const blocks = renderChoiceCardBlocks({
    text: "선택해줘",
    choices: [
      { number: 1, label: longLabel },
      { number: 2, label: "취소" },
    ],
    recommended: 1,
    askId,
  });
  assert.equal(blocks[0].type, "markdown");
  assert.equal(blocks[0].text, "선택해줘");
  assert.equal(blocks[1].type, "actions");
  assert.equal(blocks[1].block_id, `choices:${askId}`);
  assert.equal(blocks[1].elements[0].action_id, "choice_1");
  assert.equal(blocks[1].elements[0].style, "primary");
  assert.equal([...blocks[1].elements[0].text.text].length, 75);
  assert.equal(blocks[1].elements[0].text.text.endsWith("…"), true);
  assert.equal(blocks[1].elements[1].style, undefined);
});

test("runAsideTurn runs aside exec on a new DM, streams live task_update chunks via chat.startStream/appendStream/stopStream", async () => {
  const dir = sandbox();
  let clock = 10000;
  const { calls, apiFn } = mockApi();
  const { spawned, spawnFn } = fakeSpawn(async ({ child }) => {
    child.stderr.emit("data", "created new session: sess_dm_1\n");
    child.stderr.emit("data", "Thinking: Checking test files first\n");
    clock += 1300;
    child.stderr.emit("data", "bash(command: 'npm test', title: 'Running unit tests') [toolu_1]\n");
    clock += 500;
    child.stderr.emit("data", "read_file(path: 'panel/slack/a.mjs') [toolu_2]\n");
    clock += 1500;
    child.stderr.emit("data", "repl(title: 'Formatting summary') [toolu_3]\n");
    child.stdout.emit("data", "테스트가 모두 통과했어요.\n");
    child.emit("close", 0);
  });

  const result = await runAsideTurn(
    { kind: "dm", channel: "D1", ts: "1.1", thread: "1.1", label: "테스트 돌려줘", prompt: "[DM] 테스트 돌려줘" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", teamId: "TTEAM", apiFn, spawnFn, now: () => clock, progressMinIntervalMs: 1200, agentSessions: true },
  );

  assert.equal(result.ok, true);
  assert.equal(result.mode, "stream");
  assert.equal(result.sessionId, "sess_dm_1");
  assert.equal(result.ts, "1700.0001");
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args.slice(0, 6), ["exec", "--host", "local", "--permission", "full-access", "--title"]);
  assert.equal(spawned[0].env.NO_COLOR, "1");
  assert.equal(spawned[0].env.FORCE_COLOR, "0");
  assert.equal(getThreadRecord(dir, "D1", "1.1").sessionId, "sess_dm_1");

  assert.equal(calls.some((call) => call.method === "assistant.threads.setStatus"), false);
  const start = calls.find((call) => call.method === "chat.startStream");
  assert.equal(start.body.task_display_mode, "plan");
  assert.equal(start.body.recipient_user_id, "UOWNER");
  assert.equal(start.body.recipient_team_id, "TTEAM");
  assert.equal(start.body.chunks[0].type, "plan_update");
  assert.equal(start.body.chunks[0].title, "진행 중");
  assert.equal(start.body.chunks[1].type, "task_update");
  assert.equal(start.body.chunks[1].id, "step_0");

  const appended = calls.filter((call) => call.method === "chat.appendStream").flatMap((call) => call.body.chunks);
  assert.equal(appended.some((chunk) => chunk.type === "task_update" && chunk.id === "step_0" && chunk.details?.includes("Checking test files")), true);
  assert.equal(appended.some((chunk) => chunk.type === "task_update" && chunk.id === "step_1" && chunk.title === "Running unit tests" && chunk.details === "npm test"), true);
  assert.equal(appended.some((chunk) => chunk.type === "task_update" && chunk.id === "step_2" && chunk.title === "파일 읽기 · a.mjs"), true);
  assert.equal(appended.some((chunk) => chunk.type === "task_update" && chunk.id === "step_3" && chunk.status === "complete"), true);
  assert.equal(appended.some((chunk) => chunk.type === "plan_update" && chunk.title === "도구 3개 실행"), true);
  assert.equal(appended.some((chunk) => chunk.type === "markdown_text" && chunk.text === "테스트가 모두 통과했어요."), true);

  const stop = calls.find((call) => call.method === "chat.stopStream");
  assert.equal(stop.body.ts, "1700.0001");
  assert.equal(stop.body.session_status, "active");
});

test("runAsideTurn resumes an existing session on the second turn and falls back to exec once if resume says not found", async () => {
  const dir = sandbox();
  touchThread(dir, "D1", "2.1", { kind: "dm", sessionId: "sess_old" });

  const { calls: calls1, apiFn: api1 } = mockApi();
  const { spawned: spawned1, spawnFn: spawn1 } = fakeSpawn(async ({ child }) => {
    child.stderr.emit("data", "continuing existing session: sess_old\n");
    child.stdout.emit("data", "이어서 확인했어요.\n");
    child.emit("close", 0);
  });
  const turn2 = await runAsideTurn(
    { kind: "dm", channel: "D1", ts: "2.2", thread: "2.1", label: "계속", prompt: "[DM] 계속" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", apiFn: api1, spawnFn: spawn1 },
  );
  assert.equal(turn2.ok, true);
  assert.equal(turn2.invocation, "resume");
  assert.deepEqual(spawned1[0].args.slice(0, 5), ["session", "resume", "--host", "local", "sess_old"]);
  assert.equal(calls1.some((call) => call.method === "chat.startStream"), true);

  const { apiFn: api2 } = mockApi();
  const { spawned: spawned2, spawnFn: spawn2 } = fakeSpawn([
    async ({ child }) => {
      child.stderr.emit("data", "Error: session not found: sess_old\n");
      child.emit("close", 1);
    },
    async ({ child }) => {
      child.stderr.emit("data", "created new session: sess_fresh\n");
      child.stdout.emit("data", "새 세션으로 이어서 답했어요.\n");
      child.emit("close", 0);
    },
  ]);
  const fallback = await runAsideTurn(
    { kind: "dm", channel: "D1", ts: "2.3", thread: "2.1", label: "다시", prompt: "[DM] 다시" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", apiFn: api2, spawnFn: spawn2 },
  );
  assert.equal(fallback.ok, true);
  assert.equal(fallback.invocation, "exec_fallback");
  assert.equal(fallback.sessionId, "sess_fresh");
  assert.equal(spawned2.length, 2);
  assert.equal(spawned2[0].args[0], "session");
  assert.equal(spawned2[1].args[0], "exec");
  assert.equal(getThreadRecord(dir, "D1", "2.1").sessionId, "sess_fresh");
});

test("runAsideTurn streams choice cards on stopStream with saveAsk and clicking them passes receiver.onBlockActions gate", async () => {
  const dir = sandbox();
  const { calls, apiFn } = mockApi();
  const { spawnFn } = fakeSpawn(async ({ child }) => {
    child.stderr.emit("data", "created new session: sess_choice\n");
    child.stdout.emit("data", '캐시를 비울까요?\n\n```choices\n{"choices":["비우기","유지하기"],"recommended":2}\n```\n');
    child.emit("close", 0);
  });

  const result = await runAsideTurn(
    { kind: "dm", channel: "D1", ts: "3.1", thread: "3.1", label: "캐시 정리", prompt: "[DM] 캐시 정리" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", apiFn, spawnFn, now: () => 1000000, agentSessions: true },
  );

  assert.equal(result.ok, true);
  assert.equal(result.mode, "choices");
  const appended = calls.filter((call) => call.method === "chat.appendStream").flatMap((call) => call.body.chunks);
  assert.equal(appended.some((chunk) => chunk.type === "markdown_text" && chunk.text === "캐시를 비울까요?"), true);
  const stop = calls.find((call) => call.method === "chat.stopStream");
  assert.equal(stop.body.blocks[0].type, "actions");
  assert.equal(stop.body.blocks[0].block_id, `choices:${result.askId}`);
  assert.equal(stop.body.blocks[0].elements[1].style, "primary");
  assert.equal(stop.body.session_status, "active");

  const saved = readAsk(dir, result.askId);
  assert.equal(saved.ts, result.ts);
  assert.equal(saved.thread_ts, "3.1");

  const gate = createGate({ ownerId: "UOWNER", stateDir: dir, now: () => new Date(1001000), onError: () => {} });
  const clickCalls = [];
  const clickApi = async (method, token, body) => { clickCalls.push({ method, body }); return { ok: true }; };
  const renderedBlocks = [{ type: "markdown", text: "캐시를 비울까요?" }, stop.body.blocks[0]];
  const clickPayload = {
    user: { id: "UOWNER" },
    channel: { id: "D1" },
    message: { ts: result.ts, thread_ts: "3.1", text: "캐시를 비울까요?", blocks: renderedBlocks },
    actions: [{ ...stop.body.blocks[0].elements[0], block_id: stop.body.blocks[0].block_id }],
  };
  await onBlockActions(clickPayload, { gate, apiFn: clickApi, token: "T", logFn: () => {}, stateDir: dir, cmd: "true", now: new Date(2026, 0, 2, 3, 4) });
  assert.equal(clickCalls.some((call) => call.method === "chat.update" && !call.body.blocks.some((b) => b.type === "actions")), true);
  assert.equal(readAsk(dir, result.askId), null);
});

test("runAsideTurn in a channel streams live task_update chunks and closes with markdown_text", async () => {
  const dir = sandbox();
  let clock = 50000;
  const { calls, apiFn } = mockApi();
  const { spawnFn } = fakeSpawn(async ({ child }) => {
    child.stderr.emit("data", "created new session: sess_chan\n");
    child.stderr.emit("data", "bash(command: 'git status', title: 'Checking git status')\n");
    clock += 2000;
    child.stderr.emit("data", "bash(command: 'npm test', title: 'Running tests')\n");
    child.stdout.emit("data", "채널 작업 완료했어요.\n");
    child.emit("close", 0);
  });

  const result = await runAsideTurn(
    { kind: "mention", channel: "C1", ts: "5.1", thread: "5.1", label: "상태 확인", prompt: "[Mention] 상태 확인" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", teamId: "TTEAM", apiFn, spawnFn, now: () => clock, progressMinIntervalMs: 1200 },
  );

  assert.equal(result.ok, true);
  assert.equal(result.mode, "stream");
  assert.equal(result.ts, "1700.0001");
  const start = calls.find((call) => call.method === "chat.startStream");
  assert.equal(start.body.thread_ts, "5.1");
  assert.equal(start.body.recipient_user_id, "UOWNER");
  assert.equal(start.body.recipient_team_id, "TTEAM");
  const appended = calls.filter((call) => call.method === "chat.appendStream").flatMap((call) => call.body.chunks);
  assert.equal(appended.some((chunk) => chunk.type === "task_update" && chunk.title === "Checking git status"), true);
  assert.equal(appended.some((chunk) => chunk.type === "task_update" && chunk.title === "Running tests"), true);
  assert.equal(appended.some((chunk) => chunk.type === "markdown_text" && chunk.text === "채널 작업 완료했어요."), true);
  assert.equal(calls.some((call) => call.method === "chat.stopStream" && call.body.ts === "1700.0001"), true);
});

test("runAsideTurn in a channel attaches choice actions on chat.stopStream and saves the ask", async () => {
  const dir = sandbox();
  const { calls, apiFn } = mockApi();
  const { spawnFn } = fakeSpawn(async ({ child }) => {
    child.stderr.emit("data", "created new session: sess_chan_choice\n");
    child.stderr.emit("data", "bash(command: 'git diff', title: 'Inspecting diff')\n");
    child.stdout.emit("data", "어떻게 반영할까요?\n\n1. 바로 머지\n2. PR 생성\n> 이유: 2번이 안전합니다.\n");
    child.emit("close", 0);
  });

  const result = await runAsideTurn(
    { kind: "mention", channel: "C2", ts: "5.5", thread: "5.5", label: "머지 확인", prompt: "[Mention] 머지 확인" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", teamId: "TTEAM", apiFn, spawnFn },
  );

  assert.equal(result.ok, true);
  assert.equal(result.mode, "choices");
  const stop = calls.find((call) => call.method === "chat.stopStream");
  assert.equal(stop.body.ts, "1700.0001");
  assert.equal(stop.body.blocks[0].block_id, `choices:${result.askId}`);
  assert.equal(stop.body.blocks[0].elements[1].style, "primary");
  assert.equal(readAsk(dir, result.askId).ts, "1700.0001");
});

test("runAsideTurn falls back to chat.postMessage/chat.update when chat.startStream is rejected", async () => {
  const dir = sandbox();
  let updateAttempt = 0;
  const { calls, apiFn } = mockApi({
    "chat.startStream": () => ({ ok: false, error: "not_allowed" }),
    "chat.postMessage": (body) => {
      if (body.blocks?.[0]?.type === "plan") return { ok: false, error: "invalid_blocks" };
      return { ok: true, ts: "1700.0001" };
    },
    "chat.update": (body) => {
      updateAttempt += 1;
      if (body.blocks?.[0]?.type === "plan") return { ok: false, error: "invalid_blocks" };
      return { ok: true, ts: body.ts };
    },
  });
  const { spawnFn } = fakeSpawn(async ({ child }) => {
    child.stderr.emit("data", "created new session: sess_fb\n");
    await new Promise((resolve) => setTimeout(resolve, 10));
    child.stderr.emit("data", "bash(command: 'ls', title: 'Listing files')\n");
    child.stdout.emit("data", "폴백 응답입니다.\n");
    child.emit("close", 0);
  });

  const result = await runAsideTurn(
    { kind: "dm", channel: "D1", ts: "5.9", thread: "5.9", label: "목록", prompt: "[DM] 목록" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", apiFn, spawnFn, agentSessions: true },
  );

  assert.equal(result.ok, true);
  assert.equal(updateAttempt >= 2, true);
  assert.equal(calls.some((call) => call.method === "chat.update" && call.body.blocks?.[0]?.type === "markdown" && call.body.blocks[0].text === "폴백 응답입니다."), true);
  assert.equal(calls.some((call) => call.method === "agents.sessions.setStatus" && call.body.status === "active"), true);
});

test("runAsideTurn enqueues concurrent messages locally and active turn drains burst follow-ups with Slack replies", async () => {
  const dir = sandbox();
  acquireThreadLock(dir, "C1", "6.1", { pid: process.pid, sessionId: "sess_busy" });
  const { calls, apiFn } = mockApi();
  const { spawned, spawnFn } = fakeSpawn(async ({ child }) => {
    child.emit("close", 0);
  });

  const queued = await runAsideTurn(
    { kind: "thread", channel: "C1", ts: "6.2", thread: "6.1", label: "추가 요청", prompt: "[Thread] 추가 요청" },
    { stateDir: dir, token: "T", apiFn, spawnFn, pid: process.pid + 1 },
  );

  assert.equal(queued.ok, true);
  assert.equal(queued.mode, "queued");
  assert.equal(queued.sessionId, "sess_busy");
  assert.equal(spawned.length, 0);
  assert.deepEqual(calls, []);
  const pending = drainPendingEvents(dir, "C1", "6.1");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].label, "추가 요청");
  releaseThreadLock(dir, "C1", "6.1", { pid: process.pid });

  const { calls: drainCalls, apiFn: drainApi } = mockApi();
  const { spawned: drainSpawned, spawnFn: drainSpawn } = fakeSpawn([
    async ({ child }) => {
      child.stderr.emit("data", "created new session: sess_drain\n");
      enqueuePendingEvent(dir, "D1", "6.5", { kind: "dm", channel: "D1", ts: "6.6", thread: "6.5", label: "둘째", prompt: "[DM] 둘째" });
      enqueuePendingEvent(dir, "D1", "6.5", { kind: "dm", channel: "D1", ts: "6.7", thread: "6.5", label: "셋째", prompt: "[DM] 셋째" });
      child.stdout.emit("data", "첫 번째 답입니다.\n");
      child.emit("close", 0);
    },
    async ({ child }) => {
      child.stderr.emit("data", "continuing existing session: sess_drain\n");
      child.stdout.emit("data", "이어진 두 메시지까지 처리했어요.\n");
      child.emit("close", 0);
    },
  ]);

  const drained = await runAsideTurn(
    { kind: "dm", channel: "D1", ts: "6.5", thread: "6.5", label: "첫째", prompt: "[DM] 첫째" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", apiFn: drainApi, spawnFn: drainSpawn, agentSessions: true },
  );

  assert.equal(drained.ok, true);
  assert.equal(drained.drainedCount, 2);
  assert.equal(drainSpawned.length, 2);
  assert.equal(drainSpawned[1].args[0], "session");
  assert.equal(drainSpawned[1].args[1], "resume");
  assert.equal(drainSpawned[1].args[4], "sess_drain");
  assert.equal(drainSpawned[1].args[5].includes("[DM] 둘째"), true);
  assert.equal(drainSpawned[1].args[5].includes("[DM] 셋째"), true);
  const streams = drainCalls.filter((call) => call.method === "chat.startStream");
  assert.equal(streams.length, 2);
  const stops = drainCalls.filter((call) => call.method === "chat.stopStream");
  assert.equal(stops[0].body.session_status, undefined);
  assert.equal(stops[1].body.session_status, "active");
  assert.equal(buildLivePlanBlocks({ title: "t", steps: [{ id: "s1", title: "step", status: "complete" }] })[0].type, "plan");
});

test("runAsideTurn with statusBar disabled streams live plan in timeline and clears stale DM status on finish", async () => {
  const dir = sandbox();
  const { calls, apiFn } = mockApi();
  const { spawnFn } = fakeSpawn(async ({ child }) => {
    child.stderr.emit("data", "created new session: sess_inline\n");
    child.stderr.emit("data", "bash(command: 'pwd', title: '경로 확인 중') [toolu_inline1]\n");
    child.stderr.emit("data", " > /tmp\n");
    child.stderr.emit("data", "os.makedirs('/tmp/ignored')\n");
    child.stdout.emit("data", "안쪽 화면에서만 실시간 렌더 완료.\n");
    child.emit("close", 0);
  });

  const result = await runAsideTurn(
    { kind: "dm", channel: "D1", ts: "6.9", thread: "6.9", label: "실시간 확인", prompt: "[DM] 실시간 확인" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", apiFn, spawnFn, agentSessions: false, statusBar: false },
  );

  assert.equal(result.ok, true);
  assert.equal(result.mode, "stream");
  assert.equal(calls.some((call) => call.method === "agents.sessions.setStatus"), false);
  const threadStatuses = calls.filter((call) => call.method === "assistant.threads.setStatus");
  assert.equal(threadStatuses.length, 1);
  assert.equal(threadStatuses[0].body.status, "");
  assert.equal(calls.some((call) => call.method === "chat.startStream" && call.body.task_display_mode === "plan"), true);
  const appended = calls.filter((call) => call.method === "chat.appendStream").flatMap((call) => call.body.chunks);
  assert.equal(appended.some((chunk) => chunk.type === "task_update" && chunk.title === "경로 확인 중"), true);
  assert.equal(appended.some((chunk) => chunk.type === "task_update" && chunk.title.includes("makedirs")), false);
  assert.equal(appended.some((chunk) => chunk.type === "markdown_text" && chunk.text === "안쪽 화면에서만 실시간 렌더 완료."), true);
  const stop = calls.find((call) => call.method === "chat.stopStream");
  assert.equal(stop.body.session_status, undefined);
});

test("runAsideTurn reports concise errors and releases DM active status when aside exits non-zero with no stdout", async () => {
  const dir = sandbox();
  const { calls, apiFn } = mockApi();
  const { spawnFn } = fakeSpawn(async ({ child }) => {
    child.stderr.emit("data", "fatal: backend unavailable\n");
    child.emit("close", 1);
  });

  const result = await runAsideTurn(
    { kind: "dm", channel: "D1", ts: "7.1", thread: "7.1", label: "실패 테스트", prompt: "[DM] 실패 테스트" },
    { stateDir: dir, token: "T", ownerId: "UOWNER", apiFn, spawnFn, agentSessions: true },
  );

  assert.equal(result.ok, false);
  assert.equal(result.mode, "error");
  const appended = calls.filter((call) => call.method === "chat.appendStream").flatMap((call) => call.body.chunks);
  assert.equal(appended.some((chunk) => chunk.type === "markdown_text" && chunk.text.includes("backend unavailable")), true);
  assert.equal(appended.some((chunk) => chunk.type === "task_update" && chunk.status === "error"), true);
  assert.equal(calls.some((call) => call.method === "chat.stopStream" && call.body.session_status === "active"), true);
});

test("stopActiveSessions and --halt CLI call aside session stop for live locks and ignore dead locks", async () => {
  const dir = sandbox();
  acquireThreadLock(dir, "D1", "8.1", { pid: process.pid, sessionId: "sess_live_1" });
  acquireThreadLock(dir, "C1", "8.2", { pid: process.pid, sessionId: "sess_live_2" });
  const deadPath = lockPathFor(dir, "C9", "8.3");
  mkdirSync(path.dirname(deadPath), { recursive: true, mode: 0o700 });
  writeFileSync(deadPath, JSON.stringify({ pid: 999999, sessionId: "sess_dead", channel: "C9", thread: "8.3", startedAt: "" }));

  const { spawned, spawnFn } = fakeSpawn(async ({ child }) => {
    child.emit("close", 0);
  });
  const stopped = await stopActiveSessions(dir, {
    spawnFn,
    isAlive: (pid) => pid === process.pid,
  });

  assert.equal(stopped.ok, true);
  assert.equal(stopped.count, 2);
  assert.deepEqual(
    spawned.map((entry) => entry.args).sort((a, b) => a[4].localeCompare(b[4])),
    [
      ["session", "stop", "--host", "local", "sess_live_1"],
      ["session", "stop", "--host", "local", "sess_live_2"],
    ],
  );
  assert.equal(existsSync(deadPath), false);

  const cliOut = path.join(dir, "cli-stop.log");
  const fakeBin = path.join(dir, "fake-aside.sh");
  writeFileSync(fakeBin, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(cliOut)}\n`);
  chmodSync(fakeBin, 0o755);
  const runnerScript = path.join(here, "../../panel/slack/aside-runner.mjs");
  const cli = spawnSync(process.execPath, [runnerScript, "--halt"], {
    encoding: "utf8",
    env: { ...process.env, SLACK_BUTTONS_STATE_DIR: dir, ASIDE_BIN: fakeBin },
  });
  assert.equal(cli.status, 0, cli.stderr);
  const lines = readFileSync(cliOut, "utf8").trim().split("\n").sort();
  assert.deepEqual(lines, ["session stop --host local sess_live_1", "session stop --host local sess_live_2"]);
});

test("extractWrapperReactions parses reaction directives outside code fences and runAsideTurn applies receipt + contextual reactions", async () => {
  const extracted = extractWrapperReactions("[react:thumbsup]\n```\n[react:ignored]\n```\n확인했어.\n[react:sparkles]");
  assert.deepEqual(extracted.reactions, ["thumbsup", "sparkles"]);
  assert.equal(extracted.text, "```\n[react:ignored]\n```\n확인했어.");

  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-runner-react-"));
  const calls = [];
  const apiFn = async (method, _token, body) => {
    calls.push({ method, body });
    if (method === "chat.startStream") return { ok: true, ts: "stream-r1" };
    return { ok: true };
  };
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    process.nextTick(() => {
      child.stderr.emit("data", "created new session: sess_react_1\n");
      child.stdout.emit("data", "[react:thumbsup]\n");
      child.emit("close", 0, null);
    });
    return child;
  };

  const res = await runAsideTurn(
    { kind: "dm", channel: "D1", ts: "10.1", thread: "10.1", prompt: "고마워" },
    { stateDir: dir, token: "T", ownerId: "U1", receiptReaction: "eyes", apiFn, spawnFn, env: { ...process.env, SLACK_STATUS_BAR: "0" } },
  );
  assert.equal(res.ok, true);
  assert.equal(res.mode, "reaction");
  assert.deepEqual(res.reactions, ["thumbsup"]);
  const reactCalls = calls.filter((c) => c.method.startsWith("reactions.")).map((c) => `${c.method}:${c.body.name}`);
  assert.deepEqual(reactCalls, ["reactions.add:eyes", "reactions.remove:eyes", "reactions.add:thumbsup"]);
  assert.equal(calls.some((c) => c.method === "chat.delete" && c.body.ts === "stream-r1"), true);
});
