import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { validateOutput } from "../../order/output.mjs";
import { api, callApi } from "./api.mjs";
import { ASK_TTL_MS, newAskId, saveAsk } from "./asks.mjs";
import { resolveStateDir } from "./state-dir.mjs";
import { setAgentStatus, streamReply } from "./stream.mjs";
import {
  acquireThreadLock,
  drainPendingEvents,
  enqueuePendingEvent,
  getThreadRecord,
  hasPendingEvents,
  isPidAlive,
  listActiveLocks,
  releaseThreadLock,
  touchThread,
  updateThreadLock,
} from "./threads.mjs";
import { scrubText } from "./trace.mjs";

const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const SESSION_LINE_RE = /^(?:created new session|continuing existing session):\s*(\S+)/i;
const THINKING_LINE_RE = /^Thinking:\s*(.+)$/i;
const TOOL_CALL_RE = /^([a-z][a-z0-9_]*(?:(?:__|:)[a-zA-Z0-9_-]+)?)\(([\s\S]*)\)(?:\s*\[([A-Za-z0-9_.:-]+)\])?$/;
const NAMED_ARG_START_RE = /^[a-zA-Z_][a-zA-Z0-9_]*:\s/;
const ZERO_ARG_TOOLS = new Set(["get_time", "list_models"]);
const TOOL_TITLE_RE = /["']?(?:title|toolSummary)["']?\s*:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/;
const TOOL_PATH_RE = /["']?(?:path|file_path)["']?\s*:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/;
const TOOL_CMD_RE = /["']?command["']?\s*:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/;
const TOOL_URL_RE = /["']?url["']?\s*:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/;
const TOOL_QUERY_RE = /["']?(?:objective|query|description)["']?\s*:\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/;
const TOOL_QUERIES_FIRST_RE = /["']?(?:queries|search_queries)["']?\s*:\s*\[\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/;
const SESSION_MISSING_RE = /\b(?:not found|does not exist|no(?: such)? session|invalid session|unknown session|session .* expired)\b/i;
const MAX_PLAN_TASKS = 50;
const CHOICES_FENCE_RE = /^[ \t]*```choices[ \t]*\n([\s\S]*?)\n[ \t]*```[ \t]*$/m;
const REACTION_LINE_RE = /^[ \t]*\[react:([a-z0-9_+-]+)\][ \t]*$/i;
const LETTER_OPTION_RE = /^\s*-\s+\*{0,2}([A-Z])\.\*{0,2}\s+(.+)$/;
const REASON_LINE_RE = /^\s*>\s*이유\s*:/;
const FENCE_TOGGLE_RE = /^\s*```/;
const FENCE_REC_PATTERNS = [
  /^>\s*이유:\s*(\d+)번/,
  /^\**추천은\s*(\d+)번/,
  /^\**recommend(?:ed|ation)?\s*:?\s*(?:option\s*)?(\d+)\b/i,
];

const truncatePoints = (value, max, ellipsis = false) => {
  const chars = [...String(value ?? "")];
  if (chars.length <= max) return String(value ?? "");
  return ellipsis ? `${chars.slice(0, max - 1).join("")}…` : chars.slice(0, max).join("");
};

const nowMs = (now) => {
  if (typeof now === "function") {
    const value = now();
    return value instanceof Date ? value.getTime() : Number(value);
  }
  if (now instanceof Date) return now.getTime();
  return Number.isFinite(now) ? Number(now) : Date.now();
};

export function stripAnsi(value) {
  return String(value ?? "").replace(ANSI_RE, "").replace(/\r/g, "");
}

export function parseAsideStderrLine(rawLine) {
  const clean = stripAnsi(rawLine);
  if (/^\s/.test(clean) || /^>/.test(clean)) return null;
  const line = clean.trim();
  if (!line) return null;
  const sessionMatch = SESSION_LINE_RE.exec(line);
  if (sessionMatch) {
    return { type: "session", sessionId: sessionMatch[1] };
  }
  const thinkingMatch = THINKING_LINE_RE.exec(line);
  if (thinkingMatch) {
    return { type: "thinking", text: thinkingMatch[1].trim() };
  }
  const toolMatch = TOOL_CALL_RE.exec(line);
  if (toolMatch) {
    const tool = toolMatch[1];
    const args = toolMatch[2].trim();
    const callId = toolMatch[3] || "";
    if (args) {
      if (!NAMED_ARG_START_RE.test(args)) return null;
    } else if (!callId && !ZERO_ARG_TOOLS.has(tool)) {
      return null;
    }
    const titleMatch = TOOL_TITLE_RE.exec(args);
    const rawTitle = titleMatch ? (titleMatch[1] ?? titleMatch[2] ?? "") : "";
    const title = rawTitle.replace(/\\(['"\\])/g, "$1").trim() || tool;
    return { type: "tool", tool, title };
  }
  return null;
}

function extractCallId(rawLine) {
  const clean = stripAnsi(rawLine).trim();
  const match = TOOL_CALL_RE.exec(clean);
  return match?.[3] || "";
}

function unescapeArg(value) {
  return String(value ?? "").replace(/\\n/g, "\n").replace(/\\(['"\\])/g, "$1").trim();
}

function extractRegexArg(raw, regex) {
  const match = regex.exec(raw);
  return match ? unescapeArg(match[1] ?? match[2] ?? "") : "";
}

function shortenPath(rawPath) {
  const value = String(rawPath || "").trim();
  if (!value) return "";
  const compact = value.replace(/^\/Users\/[^/]+(?=\/)/, "~");
  const parts = compact.split("/").filter(Boolean);
  if (parts.length <= 3) return compact;
  return `…/${parts.slice(-3).join("/")}`;
}

function hostOfUrl(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function firstCommandLine(cmd) {
  const lines = String(cmd || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !/^set\s+-[a-zA-Z]+/.test(line));
  return scrubText(lines[0] || "");
}

function parseChoicesFence(inner) {
  const body = String(inner ?? "").trim();
  if (!body) return null;
  if (body.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.choices)) return null;
    const labels = parsed.choices
      .map((item) => (typeof item === "string" ? item.trim() : String(item?.label || item?.text || "").trim()))
      .filter(Boolean);
    if (labels.length < 2 || labels.length > 5) return null;
    const rec = Number.isInteger(parsed.recommended) && parsed.recommended >= 1 && parsed.recommended <= labels.length
      ? parsed.recommended
      : null;
    return {
      choices: labels.map((label, index) => ({ number: index + 1, label })),
      recommended: rec,
    };
  }
  const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
  const choices = [];
  let recommended = null;
  for (const line of lines) {
    let recFromLine = null;
    for (const pattern of FENCE_REC_PATTERNS) {
      const match = pattern.exec(line);
      if (match) {
        recFromLine = Number(match[1]);
        break;
      }
    }
    if (recFromLine !== null && choices.length > 0) {
      if (recommended === null) recommended = recFromLine;
      continue;
    }
    let starred = false;
    let working = line;
    if (/^\*\s*/.test(working)) {
      starred = true;
      working = working.replace(/^\*\s*/, "");
    }
    const numbered = /^(\d+)\.\s+(.+)$/.exec(working);
    if (!numbered) return null;
    let label = numbered[2].trim();
    let suffixRec = false;
    if (/\s*\((?:추천|recommended)\)\s*$/i.test(label)) {
      suffixRec = true;
      label = label.replace(/\s*\((?:추천|recommended)\)\s*$/i, "").trim();
    }
    if (!label) return null;
    const number = choices.length + 1;
    choices.push({ number, label });
    if ((starred || suffixRec) && recommended === null) recommended = number;
  }
  if (choices.length < 2 || choices.length > 5) return null;
  const validRec = Number.isInteger(recommended) && recommended >= 1 && recommended <= choices.length ? recommended : null;
  return { choices, recommended: validRec };
}

function extractLetterChoices(text) {
  const lines = text.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (FENCE_TOGGLE_RE.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const first = LETTER_OPTION_RE.exec(lines[i]);
    if (!first || first[1] !== "A") continue;
    const cleanFirst = first[2].trim().replace(/^\*\*|\*\*$/g, "").trim();
    if (!cleanFirst) continue;
    const items = [{ number: 1, label: `A. ${cleanFirst}` }];
    let recommended = null;
    let canAttachReason = true;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (FENCE_TOGGLE_RE.test(lines[j])) break;
      const line = lines[j];
      if (!line.trim()) {
        canAttachReason = false;
        continue;
      }
      if (canAttachReason && REASON_LINE_RE.test(line)) {
        if (recommended === null) recommended = items.length;
        canAttachReason = false;
        continue;
      }
      const next = LETTER_OPTION_RE.exec(line);
      const expectedLetter = String.fromCharCode(65 + items.length);
      if (next && next[1] === expectedLetter) {
        const cleanNext = next[2].trim().replace(/^\*\*|\*\*$/g, "").trim();
        if (!cleanNext) break;
        items.push({ number: items.length + 1, label: `${expectedLetter}. ${cleanNext}` });
        canAttachReason = true;
        continue;
      }
      break;
    }
    if (items.length >= 2 && items.length <= 5 && recommended !== null) {
      return { text: text.trim(), choices: items, recommended };
    }
  }
  return null;
}

export function extractWrapperChoices(rawText) {
  const normalized = String(rawText ?? "").replace(/\r\n/g, "\n");
  if (!normalized.trim()) return null;

  const fenceMatch = CHOICES_FENCE_RE.exec(normalized);
  if (fenceMatch) {
    const parsed = parseChoicesFence(fenceMatch[1]);
    if (!parsed) return null;
    const before = normalized.slice(0, fenceMatch.index);
    const after = normalized.slice(fenceMatch.index + fenceMatch[0].length);
    const text = `${before}\n${after}`.replace(/\n{3,}/g, "\n\n").trim();
    return { text, choices: parsed.choices, recommended: parsed.recommended };
  }

  const report = validateOutput(normalized, { requireHeader: false, requireClosing: false, maxRoot: Infinity });
  const standard = report?.choices;
  if (standard && Array.isArray(standard.choices) && standard.choices.length >= 2 && standard.choices.length <= 5) {
    const choices = standard.choices.map((item) => ({ number: item.number, label: item.label }));
    const recommended = Number.isInteger(standard.recommended) && standard.recommended >= 1 && standard.recommended <= choices.length
      ? standard.recommended
      : null;
    return { text: normalized.trim(), choices, recommended };
  }

  return extractLetterChoices(normalized);
}

export function renderChoiceCardBlocks({ text, choices, recommended = null, askId = "" }) {
  const list = Array.isArray(choices) ? choices : [];
  if (list.length < 2) throw new RangeError("renderChoiceCardBlocks: at least two choices are required");
  const bodyText = String(text ?? "").trim() || "Choose an option:";
  const blockId = askId ? `choices:${askId}` : "choices";
  const elements = list.map((choice, index) => {
    const number = Number.isInteger(choice?.number) ? choice.number : index + 1;
    const label = String(choice?.label ?? choice ?? "").trim() || `Option ${number}`;
    const button = {
      type: "button",
      action_id: `choice_${number}`,
      text: { type: "plain_text", text: truncatePoints(label, 75, true) },
      value: truncatePoints(label, 2000),
    };
    if (number === recommended) button.style = "primary";
    return button;
  });
  return [
    { type: "markdown", text: bodyText },
    { type: "actions", block_id: blockId, elements },
  ];
}

export function buildSessionTitle(event = {}) {
  const clean = String(event?.label || "").replace(/\s+/g, " ").trim();
  const kind = String(event?.kind || "slack").trim();
  if (clean) return truncatePoints(`Slack ${kind}: ${clean}`, 60, true);
  const channel = String(event?.channel || "").trim();
  const thread = String(event?.thread || event?.ts || "").trim();
  return truncatePoints(`Slack ${kind} ${channel}:${thread}`.trim(), 60, true);
}

export function buildPlanTitle(event = {}) {
  const clean = String(event?.label || "").replace(/\s+/g, " ").trim();
  if (clean) return truncatePoints(clean, 48, true);
  return "작업 진행 중";
}

let planRevSeq = 0;

export function buildLivePlanBlocks({ title = "작업 진행 중", steps = [], text = "", extraBlocks = [], revision = "" } = {}) {
  const rev = String(revision || `${Date.now().toString(36)}_${++planRevSeq}`).replace(/[^A-Za-z0-9_-]+/g, "_");
  const prefix = `plan_${rev}`;
  const visible = Array.isArray(steps) ? steps.slice(-MAX_PLAN_TASKS) : [];
  const tasks = visible.map((step, index) => ({
    task_id: String(step?.id || `step_${index + 1}`),
    title: truncatePoints(String(step?.title || step?.tool || `Step ${index + 1}`).trim() || `Step ${index + 1}`, 80, true),
    status: step?.status === "complete" || step?.status === "error" ? step.status : "in_progress",
  }));
  const blocks = [
    {
      type: "plan",
      block_id: prefix,
      title: truncatePoints(String(title || "작업 진행 중").trim() || "작업 진행 중", 80, true),
      tasks,
    },
  ];
  const body = String(text ?? "").trim();
  if (body) {
    blocks.push({ type: "markdown", block_id: `${prefix}_markdown`, text: body });
  }
  if (Array.isArray(extraBlocks) && extraBlocks.length > 0) {
    blocks.push(...extraBlocks);
  }
  return blocks;
}

function formatLiveStep(rawLine, parsed) {
  const clean = stripAnsi(rawLine).trim();
  const rawPath = extractRegexArg(clean, TOOL_PATH_RE);
  const base = rawPath ? path.basename(rawPath) : "";
  const shortPath = shortenPath(rawPath);
  const rawCmd = extractRegexArg(clean, TOOL_CMD_RE);
  const cmdLine = rawCmd ? truncatePoints(firstCommandLine(rawCmd), 120, true) : "";
  const rawUrl = extractRegexArg(clean, TOOL_URL_RE);
  const rawQuery = extractRegexArg(clean, TOOL_QUERY_RE) || extractRegexArg(clean, TOOL_QUERIES_FIRST_RE);

  if (parsed.title && parsed.title !== parsed.tool) {
    return {
      title: parsed.title,
      ...(parsed.tool === "bash" && cmdLine ? { details: cmdLine } : {}),
    };
  }
  if (parsed.tool === "read_file") {
    return { title: base ? `파일 읽기 · ${base}` : "파일 읽기", ...(shortPath ? { details: shortPath } : {}) };
  }
  if (parsed.tool === "edit_file") {
    return { title: base ? `파일 수정 · ${base}` : "파일 수정", ...(shortPath ? { details: shortPath } : {}) };
  }
  if (parsed.tool === "write_file") {
    return { title: base ? `파일 작성 · ${base}` : "파일 작성", ...(shortPath ? { details: shortPath } : {}) };
  }
  if (parsed.tool === "websearch") {
    return { title: rawQuery ? `웹 검색 · ${truncatePoints(rawQuery, 48, true)}` : "웹 검색" };
  }
  if (parsed.tool === "webfetch") {
    const host = hostOfUrl(rawUrl);
    return { title: host ? `페이지 읽기 · ${host}` : "페이지 읽기", ...(rawUrl ? { details: scrubText(rawUrl) } : {}) };
  }
  if (parsed.tool === "memory_search") {
    return { title: rawQuery ? `기억 검색 · ${truncatePoints(rawQuery, 48, true)}` : "기억 검색" };
  }
  if (parsed.tool === "history_search") {
    return { title: rawQuery ? `기록 검색 · ${truncatePoints(rawQuery, 48, true)}` : "기록 검색" };
  }
  if (parsed.tool === "history_read") {
    return { title: "기록 읽기" };
  }
  if (parsed.tool === "search_tools") {
    return { title: rawQuery ? `도구 찾기 · ${truncatePoints(rawQuery, 48, true)}` : "도구 찾기" };
  }
  if (parsed.tool === "subagent") {
    return { title: rawQuery ? `서브에이전트 · ${truncatePoints(rawQuery, 48, true)}` : "서브에이전트" };
  }
  if (parsed.tool === "subagent_wait") {
    return { title: "서브에이전트 대기" };
  }
  if (parsed.tool === "message_agent") {
    return { title: "에이전트 메시지" };
  }
  if (parsed.tool === "write_todos") {
    return { title: "할 일 정리" };
  }
  if (parsed.tool === "get_time") {
    return { title: "현재 시각 확인" };
  }
  if (parsed.tool === "routine_update") {
    return { title: "루틴 변경" };
  }
  if (parsed.tool === "ask_user_question") {
    return { title: "질문 준비" };
  }
  if (parsed.tool === "bash") {
    return { title: cmdLine ? `터미널 · ${truncatePoints(cmdLine, 48, true)}` : "터미널 실행", ...(cmdLine ? { details: cmdLine } : {}) };
  }
  if (parsed.tool === "repl") {
    return { title: "브라우저 실행" };
  }
  if (base) {
    return { title: `${parsed.tool} · ${base}`, ...(shortPath ? { details: shortPath } : {}) };
  }
  return { title: parsed.title || parsed.tool };
}

function mergePendingEvents(baseEvent, pendingEvents) {
  const list = Array.isArray(pendingEvents) ? pendingEvents.filter(Boolean) : [];
  if (list.length === 0) return null;
  if (list.length === 1) return list[0];
  const last = list[list.length - 1];
  const prompts = list.map((item) => String(item?.prompt || item?.label || "").trim()).filter(Boolean);
  const labels = list.map((item) => String(item?.label || "").trim()).filter(Boolean);
  return {
    ...baseEvent,
    ...last,
    label: labels[labels.length - 1] || last?.label || baseEvent?.label || "",
    prompt: prompts.join("\n\n"),
  };
}

export function extractWrapperReactions(answer) {
  const lines = String(answer ?? "").split("\n");
  const reactions = [];
  const kept = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE_TOGGLE_RE.test(line)) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (!inFence) {
      const match = REACTION_LINE_RE.exec(line);
      if (match) {
        const name = match[1].toLowerCase();
        if (!reactions.includes(name) && reactions.length < 3) reactions.push(name);
        continue;
      }
    }
    kept.push(line);
  }
  return {
    reactions,
    text: kept.join("\n").replace(/^\n+|\n+$/g, "").trim(),
  };
}

export function buildWrapperPrompt(event = {}) {
  const body = String(event?.prompt || event?.label || "").trim();
  const guidance = [
    "Respond directly with the final Slack reply on stdout.",
    "The Slack wrapper posts your stdout back to the thread automatically, so do not call Slack posting tools unless explicitly requested.",
    "When asking the user to pick between 2 to 5 options or approve an action, end with a ```choices block or numbered options plus a recommendation line so the wrapper renders interactive buttons.",
    "To add a Slack emoji reaction to the user's message, put [react:<emoji_name>] on its own line (for example [react:thumbsup]); omit other text when a reaction alone is enough.",
  ].join(" ");
  return body ? `${guidance}\n\n${body}` : guidance;
}

function runChild(spawnFn, bin, args, { env, onStderrLine } = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let stdout = "";
    let stderr = "";
    let stderrBuf = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      child = spawnFn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env });
    } catch (error) {
      finish({ code: null, signal: null, stdout: "", stderr: "", error: error?.message || String(error) });
      return;
    }
    const emitLine = (line) => {
      if (typeof onStderrLine !== "function") return;
      try { onStderrLine(line); } catch {}
    };
    const flushStderr = () => {
      if (stderrBuf) {
        emitLine(stderrBuf);
        stderrBuf = "";
      }
    };
    child.stdout?.on("data", (chunk) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      stderr += text;
      stderrBuf += text;
      const parts = stderrBuf.split("\n");
      stderrBuf = parts.pop() || "";
      for (const line of parts) emitLine(line);
    });
    child.stderr?.on("end", flushStderr);
    child.on("error", (error) => {
      flushStderr();
      finish({ code: null, signal: null, stdout, stderr, error: error?.message || String(error) });
    });
    child.on("close", (code, signal) => {
      flushStderr();
      finish({ code, signal: signal || null, stdout, stderr, error: "" });
    });
  });
}

function conciseErrorDetail(result) {
  if (result?.error) return truncatePoints(scrubText(result.error).replace(/\s+/g, " ").trim(), 160, true);
  const lines = stripAnsi(result?.stderr || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith(">"));
  if (lines.length) return truncatePoints(scrubText(lines[lines.length - 1]), 160, true);
  return `exit ${result?.code ?? "unknown"}`;
}

export async function runAsideTurn(event, deps = {}) {
  const env = deps.env ?? process.env;
  const channel = String(event?.channel || "").trim();
  const thread = String(event?.thread || event?.ts || "").trim();
  if (!channel || !thread) {
    return { ok: false, mode: "invalid", error: "channel and thread are required" };
  }
  const stateDir = deps.stateDir ?? resolveStateDir(env);
  const token = deps.token ?? (env.SLACK_BOT_TOKEN || "");
  const ownerId = deps.ownerId ?? (env.SLACK_OWNER_ID || "");
  const teamId = deps.teamId ?? (env.SLACK_TEAM_ID || "");
  const asideBin = deps.asideBin ?? (env.ASIDE_BIN || "aside");
  const host = deps.host ?? (env.ASIDE_HOST || "local");
  const permission = deps.permission ?? (env.ASIDE_PERMISSION || "full-access");
  const progressMinIntervalMs = deps.progressMinIntervalMs ?? 600;
  const progressBlocks = deps.progressBlocks ?? (env.ASIDE_PROGRESS_BLOCKS !== "0");
  const taskDisplayMode = deps.taskDisplayMode ?? (env.ASIDE_TASK_DISPLAY_MODE || "plan");
  const agentSessions = deps.agentSessions ?? (env.SLACK_AGENT_SESSIONS === "1");
  const statusBar = deps.statusBar ?? (env.SLACK_STATUS_BAR !== "0");
  const rawReceiptReaction = deps.receiptReaction ?? (env.SLACK_RECEIPT_REACTION || "");
  const receiptReaction = rawReceiptReaction && rawReceiptReaction !== "0" && rawReceiptReaction !== "off"
    ? String(rawReceiptReaction).replace(/^:|:$/g, "").trim()
    : "";
  const apiFn = deps.apiFn ?? api;
  const spawnFn = deps.spawnFn ?? spawn;
  const now = deps.now ?? (() => Date.now());
  const logFn = deps.logFn ?? (() => {});
  const isAlive = deps.isAlive ?? isPidAlive;
  const pid = deps.pid ?? process.pid;
  const isDm = channel.startsWith("D");

  const existingRecord = getThreadRecord(stateDir, channel, thread);
  let sessionId = existingRecord?.sessionId || "";
  const childEnv = { ...env, NO_COLOR: "1", FORCE_COLOR: "0" };

  const lockAttempt = acquireThreadLock(stateDir, channel, thread, {
    pid,
    sessionId,
    startedAt: new Date(nowMs(now)).toISOString(),
    isAlive,
  });

  if (!lockAttempt.acquired) {
    const activeSessionId = lockAttempt.lock?.sessionId || sessionId;
    enqueuePendingEvent(stateDir, channel, thread, event);
    return {
      ok: true,
      mode: "queued",
      sessionId: activeSessionId,
      exitCode: 0,
    };
  }

  const clearDmStatus = async () => {
    if (!token || !isDm) return;
    if (statusBar && agentSessions) {
      await setAgentStatus({ token, channel, thread, status: "active", api: apiFn, log: logFn });
    } else {
      await callApi(apiFn, "assistant.threads.setStatus", token, {
        channel_id: channel,
        thread_ts: thread,
        status: "",
      });
    }
  };

  const keepDmProcessing = async () => {
    if (!token || !isDm || !statusBar || !agentSessions) return;
    await setAgentStatus({ token, channel, thread, status: "processing", api: apiFn, log: logFn });
  };

  const buildTaskChunk = (step) => {
    const chunk = {
      type: "task_update",
      id: String(step.id),
      title: truncatePoints(String(step.title || step.tool || step.id).trim() || String(step.id), 80, true),
      status: step.status === "complete" || step.status === "error" || step.status === "pending" ? step.status : "in_progress",
    };
    if (step.details) chunk.details = truncatePoints(String(step.details), 240, true);
    return chunk;
  };

  const executeSingleTurn = async (turnEvent) => {
    const kind = String(turnEvent?.kind || existingRecord?.kind || (isDm ? "dm" : "thread"));
    const wrappedPrompt = buildWrapperPrompt(turnEvent);
    const title = buildSessionTitle(turnEvent);
    const planTitle = buildPlanTitle(turnEvent);
    touchThread(stateDir, channel, thread, { kind, sessionId });

    const recipient = {
      ...(ownerId ? { recipient_user_id: ownerId } : {}),
      ...(teamId ? { recipient_team_id: teamId } : {}),
    };
    const streamTarget = {
      channel,
      thread_ts: thread,
      ...recipient,
    };

    const steps = [];
    const thinkStep = { id: "step_0", tool: "thinking", title: "생각하는 중", status: "in_progress", details: "" };
    let thinkActive = false;
    let streamTs = "";
    let streamFailed = false;
    let streamStopped = false;
    let progressTs = "";
    let progressStarted = false;
    let lastProgressAt = -Infinity;
    let progressChain = Promise.resolve();
    let flushTimer = null;
    let dirtyProgress = false;
    let pendingStreamChunks = [];

    const enqueueProgress = (work) => {
      progressChain = progressChain.then(work).catch((error) => {
        logFn("error", `progress ${String(error?.message || error).split("\n")[0]}`);
      });
    };

    const startLiveStream = () => {
      if (!token || progressBlocks === false) return;
      thinkActive = true;
      const initialChunks = [
        ...(taskDisplayMode === "plan" ? [{ type: "plan_update", title: "진행 중" }] : []),
        buildTaskChunk(thinkStep),
      ];
      enqueueProgress(async () => {
        const res = await callApi(apiFn, "chat.startStream", token, {
          ...streamTarget,
          task_display_mode: taskDisplayMode,
          chunks: initialChunks,
        });
        if (res?.ok && res.ts) {
          streamTs = res.ts;
          await keepDmProcessing();
        } else {
          streamFailed = true;
          logFn("error", `chat.startStream ${res?.error || "?"}`);
        }
      });
    };

    const flushStreamChunks = () => {
      if (!token || pendingStreamChunks.length === 0) return;
      const batch = pendingStreamChunks;
      pendingStreamChunks = [];
      dirtyProgress = false;
      lastProgressAt = nowMs(now);
      enqueueProgress(async () => {
        if (!streamTs || streamFailed || streamStopped) return;
        const res = await callApi(apiFn, "chat.appendStream", token, {
          channel,
          ts: streamTs,
          chunks: batch,
        });
        if (!res?.ok) {
          streamFailed = true;
          logFn("error", `chat.appendStream ${res?.error || "?"}`);
        }
      });
    };

    const pushFallbackCard = () => {
      if (!token) return;
      progressStarted = true;
      dirtyProgress = false;
      lastProgressAt = nowMs(now);
      const snapshotSteps = steps.map((step) => ({ ...step }));
      const shortTitle = truncatePoints(snapshotSteps[snapshotSteps.length - 1]?.title || planTitle, 80, true);
      if (progressBlocks === false) {
        enqueueProgress(async () => {
          if (!progressTs) {
            const res = await callApi(apiFn, "chat.postMessage", token, {
              channel,
              thread_ts: thread,
              text: `⏳ ${shortTitle}`,
            });
            if (res?.ok && res.ts) progressTs = res.ts;
            await keepDmProcessing();
          } else {
            await callApi(apiFn, "chat.update", token, {
              channel,
              ts: progressTs,
              text: `⏳ ${shortTitle}`,
            });
          }
        });
        return;
      }
      const blocks = buildLivePlanBlocks({ title: planTitle, steps: snapshotSteps });
      enqueueProgress(async () => {
        if (streamTs && !streamFailed) return;
        if (!progressTs) {
          const res = await callApi(apiFn, "chat.postMessage", token, {
            channel,
            thread_ts: thread,
            text: planTitle,
            blocks,
          });
          if (res?.ok && res.ts) {
            progressTs = res.ts;
          } else {
            const fallbackRes = await callApi(apiFn, "chat.postMessage", token, {
              channel,
              thread_ts: thread,
              text: `⏳ ${shortTitle}`,
            });
            if (fallbackRes?.ok && fallbackRes.ts) progressTs = fallbackRes.ts;
          }
          await keepDmProcessing();
        } else {
          const res = await callApi(apiFn, "chat.update", token, {
            channel,
            ts: progressTs,
            text: planTitle,
            blocks,
          });
          if (!res?.ok) {
            await callApi(apiFn, "chat.update", token, {
              channel,
              ts: progressTs,
              text: `⏳ ${shortTitle}`,
            });
          }
        }
      });
    };

    const flushProgress = () => {
      if (progressBlocks !== false && !streamFailed) {
        flushStreamChunks();
      } else {
        pushFallbackCard();
      }
    };

    const scheduleProgress = () => {
      if (!token) return;
      const current = nowMs(now);
      const canFlushNow = (!progressStarted && pendingStreamChunks.length > 0)
        || progressMinIntervalMs <= 0
        || current - lastProgressAt >= progressMinIntervalMs;
      if (canFlushNow) {
        progressStarted = true;
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        flushProgress();
        return;
      }
      dirtyProgress = true;
      if (!flushTimer) {
        const waitMs = Math.max(10, progressMinIntervalMs - (current - lastProgressAt));
        flushTimer = setTimeout(() => {
          flushTimer = null;
          if (dirtyProgress) flushProgress();
        }, waitMs);
        if (typeof flushTimer.unref === "function") flushTimer.unref();
      }
    };

    const queueStepChunk = (chunk) => {
      if (progressBlocks === false || streamFailed) return;
      const existingIdx = pendingStreamChunks.findIndex((item) => item.type === "task_update" && item.id === chunk.id);
      if (existingIdx >= 0) pendingStreamChunks[existingIdx] = chunk;
      else pendingStreamChunks.push(chunk);
    };

    const onStderrLine = (rawLine) => {
      const parsed = parseAsideStderrLine(rawLine);
      if (!parsed) return;
      if (parsed.type === "session") {
        sessionId = parsed.sessionId;
        touchThread(stateDir, channel, thread, { kind, sessionId });
        updateThreadLock(stateDir, channel, thread, { sessionId }, { pid });
        return;
      }
      if (parsed.type === "thinking") {
        const detailText = scrubText(parsed.text);
        if (!detailText) return;
        if (thinkActive && thinkStep.status === "in_progress" && steps.length === 0) {
          thinkStep.details = truncatePoints(detailText, 240, true);
          queueStepChunk(buildTaskChunk(thinkStep));
          scheduleProgress();
          return;
        }
        const lastStep = steps[steps.length - 1];
        if (lastStep && lastStep.tool === "thinking" && lastStep.status === "in_progress") {
          lastStep.details = truncatePoints(detailText, 240, true);
          queueStepChunk(buildTaskChunk(lastStep));
          scheduleProgress();
          return;
        }
        for (const step of steps) {
          if (step.status === "in_progress") {
            step.status = "complete";
            if (step.tool === "thinking") step.title = "생각함";
            queueStepChunk(buildTaskChunk(step));
          }
        }
        const nextThink = {
          id: `step_${steps.length + 1}`,
          tool: "thinking",
          title: "생각하는 중",
          status: "in_progress",
          details: truncatePoints(detailText, 240, true),
        };
        steps.push(nextThink);
        queueStepChunk(buildTaskChunk(nextThink));
        scheduleProgress();
        return;
      }
      if (parsed.type === "tool") {
        if (thinkActive && thinkStep.status === "in_progress") {
          thinkStep.status = "complete";
          thinkStep.title = "생각함";
          queueStepChunk(buildTaskChunk(thinkStep));
        }
        const callId = extractCallId(rawLine);
        const formatted = formatLiveStep(rawLine, parsed);
        if (callId) {
          const existing = steps.find((step) => step.callId === callId);
          if (existing) {
            existing.title = formatted.title;
            if (formatted.details) existing.details = formatted.details;
            queueStepChunk(buildTaskChunk(existing));
            scheduleProgress();
            return;
          }
        }
        for (const step of steps) {
          if (step.status === "in_progress") {
            step.status = "complete";
            if (step.tool === "thinking") step.title = "생각함";
            queueStepChunk(buildTaskChunk(step));
          }
        }
        const nextStep = {
          id: `step_${steps.length + 1}`,
          tool: parsed.tool,
          title: formatted.title,
          ...(formatted.details ? { details: formatted.details } : {}),
          ...(callId ? { callId } : {}),
          status: "in_progress",
        };
        steps.push(nextStep);
        queueStepChunk(buildTaskChunk(nextStep));
        scheduleProgress();
      }
    };

    const targetTs = String(turnEvent?.ts || thread).trim();
    let receiptAdded = false;
    const addReceiptReaction = async () => {
      if (!token || !receiptReaction || !targetTs) return;
      const res = await callApi(apiFn, "reactions.add", token, {
        channel,
        timestamp: targetTs,
        name: receiptReaction,
      });
      if (res?.ok) receiptAdded = true;
      else if (res?.error && res.error !== "already_reacted") {
        logFn("warn", `reactions.add(${receiptReaction}) ${res.error}`);
      }
    };
    const clearReceiptReaction = async () => {
      if (!token || !receiptAdded || !receiptReaction || !targetTs) return;
      receiptAdded = false;
      const res = await callApi(apiFn, "reactions.remove", token, {
        channel,
        timestamp: targetTs,
        name: receiptReaction,
      });
      if (!res?.ok && res?.error && res.error !== "no_reaction") {
        logFn("warn", `reactions.remove(${receiptReaction}) ${res.error}`);
      }
    };
    const applyWrapperReactions = async (reactions) => {
      const applied = [];
      if (!token || !targetTs || !reactions?.length) return applied;
      for (const name of reactions) {
        const res = await callApi(apiFn, "reactions.add", token, {
          channel,
          timestamp: targetTs,
          name,
        });
        if (res?.ok || res?.error === "already_reacted") {
          applied.push(name);
        } else {
          logFn("warn", `reactions.add(${name}) ${res?.error || "?"}`);
        }
      }
      return applied;
    };

    await addReceiptReaction();
    startLiveStream();

    const execArgs = ["exec", "--host", host, "--permission", permission, "--title", title, wrappedPrompt];
    const resumeArgs = ["session", "resume", "--host", host, sessionId, wrappedPrompt];
    let invocation = sessionId ? "resume" : "exec";
    let result = await runChild(spawnFn, asideBin, sessionId ? resumeArgs : execArgs, { env: childEnv, onStderrLine });

    if (invocation === "resume" && result.code !== 0 && SESSION_MISSING_RE.test(result.stderr)) {
      invocation = "exec_fallback";
      sessionId = "";
      steps.length = 0;
      result = await runChild(spawnFn, asideBin, execArgs, { env: childEnv, onStderrLine });
    }

    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingStreamChunks.length > 0 && progressBlocks !== false && !streamFailed) {
      flushStreamChunks();
    }
    await progressChain;

    const rawAnswer = result.stdout.trim();
    const extracted = extractWrapperReactions(rawAnswer);
    const answer = extracted.text;
    const wrapperReactions = extracted.reactions;
    const failedEmpty = result.code !== 0 && !rawAnswer;
    const finalCompletionChunks = [];
    if (thinkActive && thinkStep.status === "in_progress") {
      thinkStep.status = failedEmpty ? "error" : "complete";
      if (!failedEmpty) thinkStep.title = "생각함";
      finalCompletionChunks.push(buildTaskChunk(thinkStep));
    }
    for (let index = 0; index < steps.length; index += 1) {
      if (steps[index].status === "in_progress") {
        steps[index].status = failedEmpty && index === steps.length - 1 ? "error" : "complete";
        if (!failedEmpty && steps[index].tool === "thinking") steps[index].title = "생각함";
        finalCompletionChunks.push(buildTaskChunk(steps[index]));
      }
    }
    const toolStepCount = steps.filter((step) => step.tool !== "thinking").length;
    const finalPlanTitle = failedEmpty
      ? "실행 오류"
      : (toolStepCount > 0 ? `도구 ${toolStepCount}개 실행` : "생각 완료");
    if (taskDisplayMode === "plan") {
      finalCompletionChunks.push({ type: "plan_update", title: finalPlanTitle });
    }

    const willContinue = hasPendingEvents(stateDir, channel, thread);

    const finalizeStream = async ({ text, blocks = [] } = {}) => {
      if (!streamTs || streamFailed || streamStopped) return { ok: false, ts: "" };
      const chunks = [...finalCompletionChunks];
      const body = String(text ?? "").trim();
      if (body) chunks.push({ type: "markdown_text", text: body });
      if (chunks.length > 0) {
        const appendRes = await callApi(apiFn, "chat.appendStream", token, {
          channel,
          ts: streamTs,
          chunks,
        });
        if (!appendRes?.ok) {
          streamFailed = true;
          logFn("error", `chat.appendStream final ${appendRes?.error || "?"}`);
          return { ok: false, ts: "" };
        }
      }
      const stopBody = { channel, ts: streamTs };
      if (isDm && statusBar && agentSessions && !willContinue) {
        stopBody.session_status = "active";
      }
      if (blocks.length > 0) stopBody.blocks = blocks;
      const stopRes = await callApi(apiFn, "chat.stopStream", token, stopBody);
      streamStopped = true;
      if (!stopRes?.ok) {
        streamFailed = true;
        logFn("error", `chat.stopStream ${stopRes?.error || "?"}`);
        return { ok: false, ts: "" };
      }
      if (!agentSessions && !willContinue) {
        await clearDmStatus();
      }
      return { ok: true, ts: streamTs };
    };

    if (failedEmpty) {
      await clearReceiptReaction();
      const detail = conciseErrorDetail(result);
      const errText = `Aside 실행 중 오류가 발생했어요 (${detail}).`;
      let postedTs = streamTs || progressTs;
      if (token) {
        const closed = await finalizeStream({ text: errText });
        if (closed.ok) {
          postedTs = closed.ts;
        } else if (progressTs) {
          const blocks = progressBlocks !== false && steps.length > 0
            ? buildLivePlanBlocks({ title: planTitle, steps, text: errText })
            : [{ type: "markdown", text: errText }];
          const updated = await callApi(apiFn, "chat.update", token, {
            channel,
            ts: progressTs,
            text: errText,
            blocks,
          });
          postedTs = updated?.ts || progressTs;
          if (!willContinue) await clearDmStatus();
        } else {
          const posted = await callApi(apiFn, "chat.postMessage", token, {
            channel,
            thread_ts: thread,
            text: errText,
          });
          postedTs = posted?.ts || "";
          if (!willContinue) await clearDmStatus();
        }
      }
      return { ok: false, mode: "error", invocation, sessionId, exitCode: result.code, error: detail, steps, ts: postedTs };
    }

    await clearReceiptReaction();
    const appliedReactions = await applyWrapperReactions(wrapperReactions);

    if (!answer) {
      if (appliedReactions.length > 0 && result.code === 0) {
        if (token && streamTs && !streamFailed && !streamStopped) {
          await callApi(apiFn, "chat.stopStream", token, { channel, ts: streamTs });
          streamStopped = true;
          await callApi(apiFn, "chat.delete", token, { channel, ts: streamTs });
          if (!agentSessions && !willContinue) await clearDmStatus();
        } else if (token && progressTs) {
          await callApi(apiFn, "chat.delete", token, { channel, ts: progressTs });
          if (!willContinue) await clearDmStatus();
        }
        return { ok: true, mode: "reaction", invocation, sessionId, exitCode: result.code, reactions: appliedReactions, steps, ts: "" };
      }
      if (token) {
        const closed = await finalizeStream({ text: "Done." });
        if (!closed.ok) {
          if (progressTs) {
            const blocks = progressBlocks !== false && steps.length > 0
              ? buildLivePlanBlocks({ title: planTitle, steps, text: "Done." })
              : [{ type: "markdown", text: "Done." }];
            await callApi(apiFn, "chat.update", token, {
              channel,
              ts: progressTs,
              text: "Done.",
              blocks,
            });
          }
          if (!willContinue) await clearDmStatus();
        }
      }
      return { ok: true, mode: "empty", invocation, sessionId, exitCode: result.code, steps, ts: streamTs || progressTs };
    }

    if (!token) {
      return { ok: true, mode: "dry", invocation, sessionId, exitCode: result.code, answer, steps, ts: "" };
    }

    const choiceCard = extractWrapperChoices(answer);
    if (choiceCard) {
      const askId = newAskId();
      const choiceBlocks = renderChoiceCardBlocks({
        text: choiceCard.text,
        choices: choiceCard.choices,
        recommended: choiceCard.recommended,
        askId,
      });
      const actionsOnly = choiceBlocks.filter((block) => block.type === "actions");
      const streamedChoice = await finalizeStream({ text: choiceCard.text, blocks: actionsOnly });
      let postedTs = streamedChoice.ok ? streamedChoice.ts : "";
      let ok = streamedChoice.ok;
      if (!ok) {
        const blocks = progressTs && steps.length > 0 && progressBlocks !== false
          ? buildLivePlanBlocks({ title: planTitle, steps, extraBlocks: choiceBlocks })
          : choiceBlocks;
        const fallbackText = (choiceCard.text || answer).slice(0, 3900);
        let res = progressTs
          ? await callApi(apiFn, "chat.update", token, { channel, ts: progressTs, text: fallbackText, blocks })
          : await callApi(apiFn, "chat.postMessage", token, { channel, thread_ts: thread, text: fallbackText, blocks });
        if (!res?.ok && progressTs && blocks !== choiceBlocks) {
          res = await callApi(apiFn, "chat.update", token, { channel, ts: progressTs, text: fallbackText, blocks: choiceBlocks });
        }
        ok = Boolean(res?.ok);
        postedTs = res?.ts || progressTs || "";
        if (!willContinue) await clearDmStatus();
      }
      if (ok && postedTs) {
        const createdAt = nowMs(now);
        saveAsk(stateDir, {
          v: 1,
          id: askId,
          channel,
          ts: postedTs,
          thread_ts: thread,
          createdAt,
          expiresAt: createdAt + ASK_TTL_MS,
          text: choiceCard.text,
        });
      }
      return {
        ok,
        mode: "choices",
        invocation,
        sessionId,
        askId,
        ts: postedTs,
        choices: choiceCard.choices,
        recommended: choiceCard.recommended,
        steps,
        exitCode: result.code,
      };
    }

    const closed = await finalizeStream({ text: answer });
    if (closed.ok) {
      return {
        ok: true,
        mode: "stream",
        invocation,
        sessionId,
        ts: closed.ts,
        steps,
        exitCode: result.code,
      };
    }

    if (progressTs) {
      const usePlan = steps.length > 0 && progressBlocks !== false;
      const blocks = usePlan
        ? buildLivePlanBlocks({ title: planTitle, steps, text: answer })
        : [{ type: "markdown", text: answer }];
      let res = await callApi(apiFn, "chat.update", token, {
        channel,
        ts: progressTs,
        text: answer.slice(0, 3900),
        blocks,
      });
      if (!res?.ok && usePlan) {
        res = await callApi(apiFn, "chat.update", token, {
          channel,
          ts: progressTs,
          text: answer.slice(0, 3900),
          blocks: [{ type: "markdown", text: answer }],
        });
      }
      if (!willContinue) {
        await clearDmStatus();
      }
      return {
        ok: Boolean(res?.ok),
        mode: usePlan ? "plan" : "update",
        invocation,
        sessionId,
        ts: res?.ts || progressTs,
        steps,
        exitCode: result.code,
      };
    }

    const streamed = await streamReply({
      token,
      channel,
      thread,
      chunks: [answer],
      recipient: Object.keys(recipient).length > 0 ? recipient : undefined,
      sessionStatus: isDm && statusBar && agentSessions && !willContinue ? "active" : undefined,
      api: apiFn,
      log: logFn,
    });
    if (!agentSessions && !willContinue) {
      await clearDmStatus();
    }
    return {
      ok: Boolean(streamed?.ok),
      mode: streamed?.mode || "stream",
      invocation,
      sessionId,
      ts: streamed?.ts || "",
      steps,
      exitCode: result.code,
    };
  };

  try {
    let currentEvent = event;
    let lastResult = null;
    let drainedCount = 0;
    while (currentEvent) {
      lastResult = await executeSingleTurn(currentEvent);
      const pending = drainPendingEvents(stateDir, channel, thread);
      if (pending.length === 0) break;
      drainedCount += pending.length;
      currentEvent = mergePendingEvents(currentEvent, pending);
      await keepDmProcessing();
    }
    return drainedCount > 0 ? { ...lastResult, drainedCount } : lastResult;
  } finally {
    releaseThreadLock(stateDir, channel, thread, { pid });
  }
}

export async function stopActiveSessions(stateDir, deps = {}) {
  const env = deps.env ?? process.env;
  const dir = stateDir ?? resolveStateDir(env);
  const asideBin = deps.asideBin ?? (env.ASIDE_BIN || "aside");
  const host = deps.host ?? (env.ASIDE_HOST || "local");
  const spawnFn = deps.spawnFn ?? spawn;
  const isAlive = deps.isAlive ?? isPidAlive;
  const childEnv = { ...env, NO_COLOR: "1", FORCE_COLOR: "0" };

  const locks = listActiveLocks(dir, { isAlive });
  const seen = new Set();
  const stopped = [];
  for (const lock of locks) {
    const sessionId = String(lock.sessionId || "").trim();
    if (!sessionId || seen.has(sessionId)) continue;
    seen.add(sessionId);
    const res = await runChild(spawnFn, asideBin, ["session", "stop", "--host", host, sessionId], { env: childEnv });
    stopped.push({
      sessionId,
      ok: res.code === 0,
      exitCode: res.code,
      error: res.error || "",
    });
  }
  return { ok: stopped.every((item) => item.ok), count: stopped.length, stopped };
}

async function runCli(argv) {
  if (argv.includes("--halt")) {
    const result = await stopActiveSessions(resolveStateDir(process.env));
    return result.ok ? 0 : 1;
  }
  const raw = readFileSync(0, "utf8").trim();
  if (!raw) {
    process.stderr.write("aside-runner: expected receiver action event JSON on stdin\n");
    return 2;
  }
  let event;
  try {
    event = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(`aside-runner: invalid JSON on stdin: ${error.message}\n`);
    return 2;
  }
  const logFn = (level, msg) => {
    process.stderr.write(`${new Date().toISOString()} [${level}] ${scrubText(String(msg || ""))}\n`);
  };
  const result = await runAsideTurn(event, { logFn });
  if (!result.ok) {
    logFn("result", `mode=${result.mode} exit=${result.exitCode ?? ""} err=${result.error || ""}`);
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await runCli(process.argv.slice(2)));
}
