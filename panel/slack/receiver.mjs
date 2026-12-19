import tls from "node:tls";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, renameSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ensureStateDir, resolveStateDir } from "./state-dir.mjs";
import { actorId, allowAnyUser, isOwner, ownerConfigured, ownerId } from "./owner.mjs";
import { api } from "./api.mjs";
import { setAgentStatus } from "./stream.mjs";
import { unbutton, selectedNote, shortChoiceLabel } from "./unbutton.mjs";
import { listAsks } from "./asks.mjs";
import { createGateInternal, haltOnStop, scrubText, sha256 } from "./trace.mjs";
import { isValidResponseUrl } from "./gate.mjs";
import { renderClosed } from "./render.mjs";
import { createCards } from "./cards.mjs";
import { isTrackedThread, touchThread } from "./threads.mjs";

export { actorId, allowAnyUser, isOwner, ownerConfigured, ownerId };
export { api };

export const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
export const QUEUE_MAX_BYTES = 1024 * 1024;
export const DEFAULT_WS_IDLE_TIMEOUT_MS = 60000;
const DEFAULT_NATIVE_WS_IDLE_TIMEOUT_MS = 1800000;
export const HANDLED_TTL_MS = 30000;
const handled = new Map();

export function wsIdleTimeoutMs(env = process.env, { hasFrameEvents = true } = {}) {
  const raw = Number(env.SLACK_WS_IDLE_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  return hasFrameEvents ? DEFAULT_WS_IDLE_TIMEOUT_MS : DEFAULT_NATIVE_WS_IDLE_TIMEOUT_MS;
}

export function createInactivityWatchdog(onIdle, timeoutMs = wsIdleTimeoutMs()) {
  let timer = null;
  let stopped = false;
  const arm = () => {
    if (stopped || !(timeoutMs > 0)) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!stopped) onIdle();
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  };
  arm();
  return {
    reset: arm,
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export function pruneHandledEntries(map, nowMs = Date.now(), ttlMs = HANDLED_TTL_MS) {
  let removed = 0;
  for (const [key, at] of map) {
    if (nowMs - at > ttlMs) {
      map.delete(key);
      removed += 1;
    }
  }
  return removed;
}

export function defaultStateDir(env = process.env) {
  return resolveStateDir(env);
}

const scrub = (value) => scrubText(String(value).replace(/wss?:\/\/\S+/g, "wss://..."));
export const log = (event, detail = "") => {
  const date = new Date();
  const pad = (number) => String(number).padStart(2, "0");
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  console.log(`${stamp} ${event}${detail ? " " + scrub(detail) : ""}`);
};

export function inspectFrameHeader(buffer, maxBytes = MAX_WS_FRAME_BYTES) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  const fin = !!(first & 0x80);
  const opcode = first & 0x0f;
  const masked = !!(second & 0x80);
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(maxBytes)) {
      return {
        fin,
        opcode,
        masked,
        offset: 10,
        length: big > BigInt(Number.MAX_SAFE_INTEGER) ? Infinity : Number(big),
        tooLarge: true,
      };
    }
    length = Number(big);
    offset = 10;
  }
  return { fin, opcode, masked, offset, length, tooLarge: length > maxBytes };
}

export class MiniWebSocket {
  constructor(url) {
    this.listeners = new Map();
    this.buffer = Buffer.alloc(0);
    this.handshakeDone = false;
    this.fragmentOpcode = 0;
    this.fragments = [];
    this.fragmentBytes = 0;
    this.closed = false;
    const target = new URL(url);
    if (target.protocol !== "wss:") throw new Error("MiniWebSocket only supports wss URLs");
    this.key = crypto.randomBytes(16).toString("base64");
    this.socket = tls.connect({ host: target.hostname, port: Number(target.port || 443), servername: target.hostname }, () => {
      const requestPath = `${target.pathname || "/"}${target.search || ""}`;
      this.socket.write(
        `GET ${requestPath} HTTP/1.1\r\n` +
        `Host: ${target.host}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${this.key}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    this.socket.on("data", (chunk) => this.onData(chunk));
    this.socket.on("error", (error) => this.emit("error", { message: error.message }));
    this.socket.on("close", () => this.emit("close", {}));
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  emit(type, event = {}) {
    for (const listener of this.listeners.get(type) || []) {
      try { listener(event); } catch (error) { log("error", `websocket listener ${error.message}`); }
    }
  }

  onData(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (!this.handshakeDone) {
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      const header = this.buffer.subarray(0, end).toString("utf8");
      if (!/^HTTP\/1\.1 101\b/.test(header)) {
        this.emit("error", { message: `unexpected websocket handshake: ${header.split("\r\n")[0]}` });
        this.socket.end();
        return;
      }
      this.handshakeDone = true;
      this.buffer = this.buffer.subarray(end + 4);
      this.emit("open", {});
    }
    this.parseFrames();
  }

  rejectOversizedFrame(length) {
    const message = `websocket frame length ${length} exceeds ${MAX_WS_FRAME_BYTES} bytes`;
    if (!this.closed && !this.socket.destroyed) {
      try {
        const closeCode = Buffer.alloc(2);
        closeCode.writeUInt16BE(1009, 0);
        this.sendFrame(0x8, closeCode);
      } catch {}
    }
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.fragmentOpcode = 0;
    this.fragments = [];
    this.fragmentBytes = 0;
    this.emit("error", { message });
    try { this.socket.end(); } catch {}
  }

  parseFrames() {
    for (;;) {
      const header = inspectFrameHeader(this.buffer);
      if (!header) return;
      if (header.tooLarge) {
        this.rejectOversizedFrame(header.length);
        return;
      }
      const { fin, opcode, masked, offset, length } = header;
      const maskLength = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLength + length) return;
      let payload = this.buffer.subarray(offset + maskLength, offset + maskLength + length);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
      }
      this.buffer = this.buffer.subarray(offset + maskLength + length);
      this.handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  handleFrame(fin, opcode, payload) {
    this.emit("frame", { opcode });
    if (opcode === 0x9) {
      this.sendFrame(0xA, payload);
      return;
    }
    if (opcode === 0x8) {
      this.closed = true;
      this.emit("close", {});
      this.socket.end();
      return;
    }
    if (opcode === 0xA) return;
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this.emit("message", { data: opcode === 0x1 ? payload.toString("utf8") : payload });
      } else {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        this.fragmentBytes = payload.length;
      }
      return;
    }
    if (opcode === 0x0 && this.fragmentOpcode) {
      this.fragments.push(payload);
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > MAX_WS_FRAME_BYTES) {
        this.rejectOversizedFrame(this.fragmentBytes);
        return;
      }
      if (fin) {
        const whole = Buffer.concat(this.fragments);
        const kind = this.fragmentOpcode;
        this.fragmentOpcode = 0;
        this.fragments = [];
        this.fragmentBytes = 0;
        this.emit("message", { data: kind === 0x1 ? whole.toString("utf8") : whole });
      }
    }
  }

  send(data) {
    this.sendFrame(0x1, Buffer.from(String(data), "utf8"));
  }

  sendFrame(opcode, payload) {
    if (this.socket.destroyed) return;
    const mask = crypto.randomBytes(4);
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    const masked = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  close() {
    if (!this.closed && !this.socket.destroyed) this.sendFrame(0x8, Buffer.alloc(0));
    this.closed = true;
    this.socket.end();
  }
}

const SocketImplementation = typeof WebSocket === "function" ? WebSocket : MiniWebSocket;

export function backoffDelay(attempt, { baseMs = 2000, maxMs = 60000, random = Math.random } = {}) {
  const safeAttempt = Math.max(0, Math.min(12, Number.isFinite(attempt) ? Math.floor(attempt) : 0));
  const ceiling = Math.min(maxMs, baseMs * (2 ** safeAttempt));
  const floor = ceiling / 2;
  return Math.floor(floor + random() * (ceiling - floor));
}

export const statusTextFor = (kind) => process.env.STATUS_TEXT || (kind === "dm" ? "Thinking..." : "Working...");

export const triggerTextFor = (label) => `[Button] Handle the selected option "${label}".`;

export function stripBotMention(text) {
  return String(text ?? "").replace(/^(?:\s*<@U[A-Z0-9]+(?:\|[^>\s]+)?>\s*:?\s*)+/, "").trim();
}

export function buildButtonPrompt({ channel, ts, thread, label, text = "" }) {
  return `[Button] The user pressed "${label}" on a Slack message (channel ${channel}, ts ${ts}, thread slack:${channel}:${thread}). Original message: ${text.slice(0, 800)}\n\nPost the result as a reply in the original thread (slack:${channel}:${thread}), not as a new top-level message. The user is waiting in that thread.`;
}

export function buildDmPrompt({ channel, ts, thread, text = "", files = "", parent = "" }) {
  return `[DM] The user wrote in the Slack app DM (channel ${channel}, ts ${ts}, thread slack:${channel}:${thread}): "${text.slice(0, 2000)}"${files ? ` (attachments: ${files})` : ""}${parent ? `\nParent message: ${parent.slice(0, 1500)}` : ""}\n\nReply in this thread (slack:${channel}:${thread}). The user is waiting there.`;
}

export function buildMentionPrompt({ channel, ts, thread, text = "", files = "", parent = "" }) {
  return `[Mention] The user mentioned you in a Slack channel (channel ${channel}, ts ${ts}, thread slack:${channel}:${thread}): "${text.slice(0, 2000)}"${files ? ` (attachments: ${files})` : ""}${parent ? `\nParent message: ${parent.slice(0, 1500)}` : ""}\n\nReply in this thread (slack:${channel}:${thread}). The user is waiting there.`;
}

export function buildThreadPrompt({ channel, ts, thread, text = "", files = "", parent = "" }) {
  return `[Thread] The user replied in a tracked Slack thread (channel ${channel}, ts ${ts}, thread slack:${channel}:${thread}): "${text.slice(0, 2000)}"${files ? ` (attachments: ${files})` : ""}${parent ? `\nParent message: ${parent.slice(0, 1500)}` : ""}\n\nReply in this thread (slack:${channel}:${thread}). The user is waiting there.`;
}

export function buildReactionPrompt({ channel, ts, thread, reaction, itemText = "" }) {
  const cleanReaction = String(reaction || "").replace(/^:|:$/g, "").trim();
  const excerpt = String(itemText || "").slice(0, 800);
  return `[Reaction] The user reacted with :${cleanReaction}: on a Slack message (channel ${channel}, ts ${ts}, thread slack:${channel}:${thread}).${excerpt ? `\nTarget message: ${excerpt}` : ""}\n\nRespond in this thread (slack:${channel}:${thread}) if appropriate, or acknowledge with a reaction.`;
}

export function splitCommandLine(input) {
  const parts = [];
  let current = "";
  let quote = "";
  let escaped = false;
  let hasToken = false;
  for (const char of input) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      hasToken = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (current || hasToken) parts.push(current);
      current = "";
      hasToken = false;
      continue;
    }
    current += char;
    hasToken = true;
  }
  if (escaped) current += "\\";
  if (current || hasToken) parts.push(current);
  return parts;
}

export function commandArgv(template, event) {
  const values = {
    kind: event.kind || "",
    channel: event.channel || "",
    ts: event.ts || "",
    thread: event.thread || "",
    action: event.action || "",
    label: event.label || "",
    prompt: event.prompt || "",
  };
  let replaced = false;
  const argv = splitCommandLine(template).map((part) => part.replace(/\{(kind|channel|ts|thread|action|label|prompt)\}/g, (_, key) => {
    replaced = true;
    return values[key] || "";
  }));
  if (!replaced) argv.push(values.kind, values.channel, values.ts, values.thread, values.action, values.label);
  return argv;
}

export function rotateQueueIfNeeded(stateDir = defaultStateDir(), maxBytes = QUEUE_MAX_BYTES) {
  const queue = path.join(stateDir, "queue.jsonl");
  if (!existsSync(queue)) return false;
  if (statSync(queue).size <= maxBytes) return false;
  const rotated = `${queue}.1`;
  try { unlinkSync(rotated); } catch {}
  renameSync(queue, rotated);
  return true;
}

function hold(entry, stateDir = defaultStateDir()) {
  const state = ensureStateDir(stateDir);
  rotateQueueIfNeeded(state);
  appendFileSync(path.join(state, "queue.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
}

const HOOK_ENV_DENYLIST = ["SLACK_APP_TOKEN", "TRACE_KEY", "SLACK_TRACE_KEY"];

export function hookEnv(env = process.env) {
  const clean = { ...env };
  for (const key of HOOK_ENV_DENYLIST) delete clean[key];
  return clean;
}

export async function runActionHook(event, deps = {}) {
  const env = deps.env ?? process.env;
  const command = deps.cmd ?? env.ON_ACTION_CMD ?? "";
  if (!command.trim()) return { ran: false, reason: "missing-hook" };
  const argv = commandArgv(command, event);
  if (!argv.length) return { ran: false, reason: "empty-hook" };
  const spawnFn = deps.spawnFn || spawn;
  const timeout = deps.timeout || 20000;
  return new Promise((resolve) => {
    let child;
    let timer = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawnFn(argv[0], argv.slice(1), { stdio: ["pipe", "ignore", "ignore"], env: hookEnv(env), ...(deps.signal ? { signal: deps.signal } : {}) });
    } catch (error) {
      resolve({ ran: false, error: error.message });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ran: true, code: null, error: "timeout" });
    }, timeout);
    child.on("error", (error) => finish({ ran: false, error: error.message }));
    child.on("close", (code) => finish({ ran: true, code }));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(event) + "\n");
  });
}

function recordHook(gate, event, routed) {
  gate.record?.("hook.result", {
    kind: event.kind || "",
    route: routed.route,
    ran: Boolean(routed.ran),
    code: routed.code ?? null,
    error: routed.error ? String(routed.error).slice(0, 120) : "",
    channel: event.channel || "",
    ts: event.ts || "",
    textSha256: sha256(event.label || event.prompt || ""),
  });
}

export async function dispatchActionEvent(event, deps = {}) {
  const gate = deps.gate ?? deps.killSwitch ?? getGate();
  if (gate.isHalted()) {
    deps.logFn?.("halted", `${event.kind} ${event.channel || ""} ${event.ts || ""} blocked by kill switch`);
    return { route: "halted", ran: false, reason: "kill-switch" };
  }
  const result = await runActionHook(event, { ...deps, signal: deps.signal ?? gate.signal });
  if (gate.isHalted()) {
    deps.logFn?.("halted", `${event.kind} ${event.channel || ""} ${event.ts || ""} hook stopped by kill switch; not held`);
    const routed = { route: "halted", ...result };
    recordHook(gate, event, routed);
    return routed;
  }
  if (result.ran && result.code === 0) {
    const routed = { route: "hook", ...result };
    recordHook(gate, event, routed);
    return routed;
  }
  if (deps.holdable !== false) {
    hold(event, deps.stateDir ?? defaultStateDir());
    deps.logFn?.("held", `${event.kind} ${event.channel || ""} ${event.ts || ""} -> queue.jsonl`);
  }
  const routed = { route: "held", ...result };
  recordHook(gate, event, routed);
  return routed;
}

export async function setThreadStatus(apiFn, token, channel, thread, status, logFn = log) {
  try {
    const result = await apiFn("assistant.threads.setStatus", token, { channel_id: channel, thread_ts: thread, status });
    if (!result?.ok) {
      logFn("error", `assistant.threads.setStatus ${result?.error || "?"}`);
      return false;
    }
    return true;
  } catch (error) {
    logFn("error", `assistant.threads.setStatus ${String(error?.message || error).split("\n")[0]}`);
    return false;
  }
}

export const agentSessionsEnabled = (env = process.env) => env.SLACK_AGENT_SESSIONS === "1";

export const statusBarEnabled = (env = process.env) => env.SLACK_STATUS_BAR !== "0";

export const traceAnchorEnabled = (env = process.env) => env.SLACK_TRACE_ANCHOR === "1";

const TRAILING_WAITING_RE = /(?:\r?\n)+\s*Waiting on(?: [^\n.]+)?\.\s*$/;

export async function markProcessing({ token, channel, thread, kind = "dm", title = "", env = process.env, apiFn = api, logFn = log }) {
  if (!statusBarEnabled(env)) {
    return { ok: true, mode: "disabled" };
  }
  if (agentSessionsEnabled(env)) {
    return setAgentStatus({ token, channel, thread, status: "processing", title, api: apiFn, log: logFn });
  }
  return { ok: await setThreadStatus(apiFn, token, channel, thread, statusTextFor(kind), logFn), mode: "assistant.threads" };
}

export async function autoUnbuttonOnReply({ gate, user = "", channel, thread, text = "", stateDir = defaultStateDir(), apiFn = api, token, logFn = log, now = new Date(), env = process.env } = {}) {
  if (!channel || !thread) return { cleared: false, reason: "missing-target" };
  if (!gate) return { cleared: false, reason: "missing-gate" };
  if (!listAsks(stateDir, { channel, thread, limit: 1 }).length) return { cleared: false, reason: "no-open-post" };
  if (!token) return { cleared: false, reason: "missing-token" };
  const said = String(text).replace(/\s+/g, " ").trim();
  const taken = gate.consume({ user, channel, thread, text });
  if (!taken.ok) {
    logFn("ignore", `typed reply did not spend the open asks: ${taken.reason}`);
    return { cleared: false, reason: taken.reason };
  }
  let cleared = 0;
  let note = "";
  let lastError = "";
  for (const ask of taken.asks) {
    if (!ask.ts) {
      logFn("error", `ask ${ask.id} has no message ts yet; its buttons were not removed`);
      continue;
    }
    const closed = gate.record("ask.closed", { askId: ask.id, via: "reply", channel: ask.channel, ts: ask.ts, expired: Boolean(ask.expired) });
    const anchor = traceAnchorEnabled(env) ? (closed?.hash || gate.traceHead()).slice(0, 12) : "";
    try {
      const result = await unbutton({ token, channel: ask.channel, ts: ask.ts, said, record: ask, anchor, stateDir, now, api: apiFn });
      if (!result.ok) {
        lastError = result.error;
        logFn("error", `auto-unbutton ${result.error}`);
        continue;
      }
      if (result.mode === "updated") {
        cleared += 1;
        note = result.note;
        logFn("unbutton", `${ask.channel} ${ask.ts}`);
      }
    } catch (error) {
      lastError = "exception";
      logFn("error", `auto-unbutton ${String(error?.message || error).split("\n")[0]}`);
    }
  }
  return { cleared: cleared > 0, mode: cleared ? "updated" : "consumed", note, count: taken.asks.length, ...(cleared || !lastError ? {} : { reason: lastError }) };
}

let boundGate = null;

export function bindGate(gate) {
  boundGate = gate;
  return gate;
}

export async function runHaltHook(state, { env = process.env, gate, logFn = log, spawnFn } = {}) {
  const command = env.ON_HALT_CMD ?? "";
  if (!command.trim()) return { ran: false, reason: "missing-hook" };
  const event = {
    kind: "halt",
    channel: state.channel || "",
    ts: "",
    thread: state.thread || "",
    action: "",
    label: state.reason,
    prompt: `[Halt] The owner stopped the agent (${state.reason}). Stop all running work and do not start new work.`,
  };
  const result = await runActionHook(event, { cmd: command, env, spawnFn });
  recordHook(gate ?? {}, event, { route: "halt-hook", ...result });
  if (!result.ran || result.code !== 0) logFn("error", `ON_HALT_CMD failed ${result.error || `exit ${result.code}`}`);
  else logFn("halt-hook", "ON_HALT_CMD finished");
  return result;
}

export function createReceiverGate(env = process.env, { stateDir = resolveStateDir(env), logFn = log, spawnFn } = {}) {
  const gate = createGateInternal({
    ownerCheck: (user) => isOwner(user, env),
    stateDir,
    onHalt: (state) => runHaltHook(state, { env, gate, logFn, spawnFn }),
    onError: (where, error) => logFn("error", `gate ${where}: ${String(error?.message || error).split("\n")[0]}`),
  });
  return gate;
}

export function getGate() {
  if (!boundGate) boundGate = createReceiverGate();
  return boundGate;
}

export async function onAgentSessionStopped(event, deps = {}) {
  const gate = deps.gate ?? deps.killSwitch ?? getGate();
  const logFn = deps.logFn ?? log;
  const user = actorId(event);
  const fromOwner = gate.isOwner ? gate.isOwner(user) : isOwner(user);
  if (user && !fromOwner) {
    logFn("ignore", `agent_session_stopped from ${user} (not owner)`);
    return { halted: false };
  }
  const result = haltOnStop(gate, event);
  if (result.halted) logFn("halt", `agent_session_stopped ${result.state.meta.channel} ${result.state.meta.thread}`);
  return result;
}

export function ownerAuthorized(payload, kind = "event", logFn = log, gate = null) {
  const user = actorId(payload);
  const allowed = gate?.isOwner ? gate.isOwner(user) : isOwner(user);
  if (!allowed) {
    logFn("ignore", `${kind} from ${user || "unknown"} (not owner)`);
    return false;
  }
  return true;
}

let boundCards = null;

export function bindCards(cards) {
  boundCards = cards;
  return cards;
}

function parseChannelMap(raw) {
  const text = String(raw || "").trim();
  if (!text) return undefined;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
    return undefined;
  }
  const map = {};
  for (const part of text.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim().replace(/^#/, "").toLowerCase();
    const value = part.slice(idx + 1).trim();
    if (key && value) map[key] = value;
  }
  return Object.keys(map).length ? map : undefined;
}

export function getCards() {
  if (!boundCards) {
    boundCards = createCards({
      gate: getGate(),
      api,
      token: process.env.SLACK_BOT_TOKEN || "",
      log,
      locale: process.env.ASIDE_PANEL_LOCALE || undefined,
      routinesDbPath: process.env.ASIDE_STATE_DB || undefined,
      channelMap: parseChannelMap(process.env.ASIDE_CHANNEL_MAP),
      edgeCmd: process.env.ASIDE_EDGE_CMD || undefined,
    });
  }
  return boundCards;
}

async function dispatchCardActions(payload, actions) {
  const cards = getCards();
  let handledAny = false;
  for (const action of actions) {
    const actionId = String(action?.action_id || "");
    if (!actionId || actionId.startsWith("choice_")) continue;
    const handled = await cards.dispatchAction(payload, action, {});
    handledAny = handledAny || handled;
  }
  return handledAny;
}

function receiverContext(deps = {}) {
  return {
    gate: deps.gate ?? getGate(),
    apiFn: deps.apiFn ?? api,
    token: deps.token ?? (process.env.SLACK_BOT_TOKEN || ""),
    logFn: deps.logFn ?? log,
    stateDir: deps.stateDir ?? defaultStateDir(),
    now: deps.now ?? new Date(),
    env: deps.env ?? process.env,
    fetchFn: deps.fetchFn ?? globalThis.fetch,
  };
}

async function noticeHalted(ctx, { channel, thread }) {
  if (!ctx.token || !channel) return false;
  const key = `halted:${channel}:${thread || ""}`;
  if (Date.now() - (handled.get(key) || 0) < HANDLED_TTL_MS) return false;
  handled.set(key, Date.now());
  pruneHandledEntries(handled);
  try {
    await ctx.apiFn("chat.postMessage", ctx.token, { channel, ...(thread ? { thread_ts: thread } : {}), text: "Halted." });
  } catch (error) {
    ctx.logFn("error", `halted notice ${String(error?.message || error).split("\n")[0]}`);
  }
  if (thread) {
    try {
      await setAgentStatus({ token: ctx.token, channel, thread, status: "suspended", api: ctx.apiFn, log: ctx.logFn });
    } catch {}
  }
  return true;
}

function actionDispatchDeps(ctx, deps = {}) {
  return {
    gate: ctx.gate,
    stateDir: ctx.stateDir,
    ...(deps.cmd !== undefined ? { cmd: deps.cmd } : {}),
    ...(deps.spawnFn ? { spawnFn: deps.spawnFn } : {}),
    ...(deps.env ? { env: deps.env } : {}),
  };
}

function closedSource(message, fallback) {
  const content = (message.blocks || []).filter((block) => block.type !== "actions" && block.block_id !== "mention");
  return content.length ? content : [{ type: "markdown", text: message.text || fallback }];
}

export async function onBlockActions(payload, deps = {}) {
  const ctx = receiverContext(deps);
  const { gate, logFn, token } = ctx;
  const message = payload?.message || {};
  const channel = payload?.channel?.id || payload?.container?.channel_id;
  const ts = message.ts || payload?.container?.message_ts;
  const thread = message.thread_ts || ts;
  if (gate.isHalted()) {
    logFn("halted", `block_actions ${channel || ""} ${thread || ""}`);
    if ((payload?.actions || []).some((item) => String(item.action_id || "").startsWith("choice_"))) gate.admit(payload);
    if (gate.isOwner(actorId(payload))) await noticeHalted(ctx, { channel, thread });
    return;
  }
  const actions = payload?.actions || [];
  const action = actions.find((item) => String(item.action_id || "").startsWith("choice_"));
  if (!action) {
    if (!ownerAuthorized(payload, "block_actions", logFn, gate)) return;
    const cardHandled = await dispatchCardActions(payload, actions);
    if (!cardHandled) logFn("ignore", "block_actions without a supported action");
    return;
  }
  if (!channel || !ts) return logFn("error", "block_actions without channel or ts");
  if (!token) return logFn("error", "SLACK_BOT_TOKEN missing");

  const verdict = gate.admit(payload);
  if (!verdict.ok) {
    logFn(verdict.reason === "halted" ? "halted" : "ignore", `button rejected (${verdict.reason}) ${channel} ${ts}`);
    if (verdict.reason === "halted" && gate.isOwner(actorId(payload))) await noticeHalted(ctx, { channel, thread });
    return;
  }

  const label = action.value || action.text?.text || "";
  const displayLabel = shortChoiceLabel(action.text?.text || label) || label;
  touchThread(ctx.stateDir, channel, thread, { kind: "button" });
  if (channel.startsWith("D")) void markProcessing({ token, channel, thread, kind: "button", apiFn: ctx.apiFn, logFn });
  const event = {
    kind: "button",
    channel,
    ts,
    thread,
    action: action.action_id || "",
    label,
    displayLabel,
    user: actorId(payload),
    prompt: buildButtonPrompt({ channel, ts, thread, label, text: message.text || "" }),
  };
  const routed = await dispatchActionEvent(event, actionDispatchDeps(ctx, deps));
  if (routed.route === "halted") return logFn("halted", `${channel} ${thread} "${label}"`);
  logFn(routed.route === "hook" ? "hook" : "held", `${channel} ${thread} "${label}"`);

  const closed = gate.record("ask.closed", { askId: verdict.askId, via: "button", channel, ts });
  const anchor = traceAnchorEnabled(ctx.env) ? (closed?.hash || verdict.traceHead).slice(0, 12) : "";
  const blocks = renderClosed(closedSource(message, displayLabel), selectedNote(displayLabel, ctx.now, anchor));
  const fallbackText = (message.text || displayLabel).replace(TRAILING_WAITING_RE, "");
  const update = await ctx.apiFn("chat.update", token, { channel, ts, text: fallbackText || displayLabel, blocks });
  logFn(update?.ok ? "update" : "error", update?.ok ? `${channel} ${ts}` : `chat.update ${update?.error}`);
}

export async function onViewSubmission(payload, deps = {}) {
  const ctx = receiverContext(deps);
  if (ctx.gate.isHalted()) return ctx.logFn("halted", `view_submission ${payload?.view?.callback_id || "unknown"}`);
  if (!ownerAuthorized(payload, "view_submission", ctx.logFn, ctx.gate)) return;
  const handledView = await getCards().dispatchViewSubmission(payload, {});
  if (!handledView) ctx.logFn("ignore", `view_submission ${payload.view?.callback_id || "unknown"}`);
}

export async function onSlashCommand(payload, deps = {}) {
  const ctx = receiverContext(deps);
  if (ctx.gate.isHalted()) {
    ctx.logFn("halted", `slash command ${payload?.command || "unknown"}`);
    if (ctx.gate.isOwner(actorId(payload)) && isValidResponseUrl(payload?.response_url) && typeof ctx.fetchFn === "function") {
      try {
        await ctx.fetchFn(payload.response_url, { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ response_type: "ephemeral", text: "Halted." }) });
      } catch (error) {
        ctx.logFn("error", `halted notice ${String(error?.message || error).split("\n")[0]}`);
      }
    }
    return;
  }
  if (!ownerAuthorized(payload, "slash_command", ctx.logFn, ctx.gate)) return;
  const handledCommand = await getCards().dispatchSlashCommand(payload, {});
  if (!handledCommand) ctx.logFn("ignore", `slash command ${payload.command || "unknown"}`);
}

const CHANNEL_MESSAGE_TYPES = new Set(["channel", "group", "mpim"]);

export async function onAppMention(event, deps = {}) {
  const ctx = receiverContext(deps);
  const { gate, logFn, token, apiFn } = ctx;
  if (gate.isHalted()) {
    logFn("halted", `app_mention ${event?.channel || ""}`);
    const ownerMention = !event?.bot_id && !event?.bot_profile && gate.isOwner(event?.user);
    if (ownerMention) await noticeHalted(ctx, { channel: event.channel, thread: event.thread_ts || event.ts });
    return;
  }
  if (event?.bot_id || event?.bot_profile) return;
  if (!ownerAuthorized(event, "app_mention", logFn, gate)) return;
  const channel = event.channel;
  const ts = event.ts;
  const thread = event.thread_ts || ts;
  const once = `msg:${channel}:${ts}`;
  if (handled.has(once)) return logFn("ignore", `redelivery ${once}`);
  handled.set(once, Date.now());
  pruneHandledEntries(handled);
  if (!token) return logFn("error", "SLACK_BOT_TOKEN missing");
  const cleanText = stripBotMention(event.text || "");
  touchThread(ctx.stateDir, channel, thread, { kind: "mention" });
  if (event.thread_ts) {
    await autoUnbuttonOnReply({ gate, user: event.user, channel, thread: event.thread_ts, text: cleanText || (event.text || ""), stateDir: ctx.stateDir, apiFn, token, logFn, now: ctx.now, env: ctx.env })
      .catch((error) => logFn("error", `auto-unbutton ${error.message}`));
  }
  let parent = "";
  if (event.thread_ts) {
    const replies = await apiFn("conversations.replies", token, { channel, ts: event.thread_ts, limit: 1 });
    parent = replies.ok ? (replies.messages?.[0]?.text || "") : "";
    if (!replies.ok) logFn("error", `conversations.replies ${replies.error}`);
  }
  const files = (event.files || []).map((file) => file.name || file.id).join(", ");
  const actionEvent = {
    kind: "mention",
    channel,
    ts,
    thread,
    action: "",
    label: cleanText,
    user: event.user,
    prompt: buildMentionPrompt({ channel, ts, thread, text: cleanText, files, parent }),
  };
  const routed = await dispatchActionEvent(actionEvent, actionDispatchDeps(ctx, deps));
  logFn(routed.route === "hook" ? "hook" : routed.route === "halted" ? "halted" : "held", `mention ${channel} ${ts}`);
}

export async function onDirectMessage(event, deps = {}) {
  const ctx = receiverContext(deps);
  const { gate, logFn, token, apiFn } = ctx;
  const channelType = event?.channel_type;
  const isDm = channelType === "im";
  const isChannel = CHANNEL_MESSAGE_TYPES.has(channelType);
  if (isChannel) {
    if (!event.thread_ts || !isTrackedThread(ctx.stateDir, event.channel, event.thread_ts)) {
      return logFn("ignore", `untracked channel message ${event?.channel || ""}`);
    }
  }
  if (gate.isHalted()) {
    logFn("halted", `message ${event?.channel || ""}`);
    const ownerMsg = (isDm || isChannel)
      && !event.bot_id
      && !event.bot_profile
      && (!event.subtype || event.subtype === "file_share")
      && gate.isOwner(event.user);
    if (ownerMsg) await noticeHalted(ctx, { channel: event.channel, thread: event.thread_ts || event.ts });
    return;
  }
  if (!isDm && !isChannel) return logFn("ignore", `message channel_type=${channelType}`);
  if (event.bot_id || event.bot_profile || (event.subtype && event.subtype !== "file_share")) return;
  if (!ownerAuthorized(event, "message", logFn, gate)) return;
  const channel = event.channel;
  const ts = event.ts;
  const thread = event.thread_ts || ts;
  const once = `msg:${channel}:${ts}`;
  if (handled.has(once)) return logFn("ignore", `redelivery ${once}`);
  handled.set(once, Date.now());
  pruneHandledEntries(handled);
  if (!token) return logFn("error", "SLACK_BOT_TOKEN missing");
  const kind = isDm ? "dm" : "thread";
  const rawText = event.text || "";
  const cleanText = isDm ? rawText : stripBotMention(rawText);
  touchThread(ctx.stateDir, channel, thread, { kind });
  if (event.thread_ts) {
    await autoUnbuttonOnReply({ gate, user: event.user, channel, thread: event.thread_ts, text: cleanText || rawText, stateDir: ctx.stateDir, apiFn, token, logFn, now: ctx.now, env: ctx.env })
      .catch((error) => logFn("error", `auto-unbutton ${error.message}`));
  }
  if (isDm) void markProcessing({ token, channel, thread, kind: "dm", apiFn, logFn });

  let parent = "";
  if (event.thread_ts) {
    const replies = await apiFn("conversations.replies", token, { channel, ts: event.thread_ts, limit: 1 });
    parent = replies.ok ? (replies.messages?.[0]?.text || "") : "";
    if (!replies.ok) logFn("error", `conversations.replies ${replies.error}`);
  }
  const files = (event.files || []).map((file) => file.name || file.id).join(", ");
  const actionEvent = {
    kind,
    channel,
    ts,
    thread,
    action: "",
    label: cleanText,
    user: event.user,
    prompt: isDm
      ? buildDmPrompt({ channel, ts, thread, text: rawText, files, parent })
      : buildThreadPrompt({ channel, ts, thread, text: cleanText, files, parent }),
  };
  const routed = await dispatchActionEvent(actionEvent, actionDispatchDeps(ctx, deps));
  logFn(routed.route === "hook" ? "hook" : routed.route === "halted" ? "halted" : "held", `${kind} ${channel} ${ts}`);
}

export async function onHomeOpened(event, deps = {}) {
  const ctx = receiverContext(deps);
  if (!ownerAuthorized(event, "app_home_opened", ctx.logFn, ctx.gate)) return;
  ctx.logFn("home", `${event.user || "unknown"} tab=${event.tab || "unknown"}`);
  if (event?.tab === "home") await getCards().dispatchEvent(event, {});
}

export async function onReactionAdded(event, deps = {}) {
  const ctx = receiverContext(deps);
  const { gate, logFn, token, apiFn } = ctx;
  if (event?.item?.type !== "message") return;
  const channel = String(event.item.channel || "").trim();
  const itemTs = String(event.item.ts || "").trim();
  const reaction = String(event.reaction || "").replace(/^:|:$/g, "").trim();
  if (!channel || !itemTs || !reaction) return;
  if (gate.isHalted()) {
    logFn("halted", `reaction_added ${channel} ${itemTs} :${reaction}:`);
    return;
  }
  if (!ownerAuthorized(event, "reaction_added", logFn, gate)) return;
  const isDm = channel.startsWith("D");
  if (!token) return logFn("error", "SLACK_BOT_TOKEN missing");

  let thread = itemTs;
  let itemText = "";
  const replies = await apiFn("conversations.replies", token, { channel, ts: itemTs, limit: 1 });
  if (replies?.ok && replies.messages?.[0]) {
    const target = replies.messages[0];
    thread = target.thread_ts || itemTs;
    itemText = String(target.text || "");
  } else if (replies && !replies.ok) {
    logFn("error", `conversations.replies ${replies.error}`);
  }

  if (!isDm && !isTrackedThread(ctx.stateDir, channel, thread)) {
    return logFn("ignore", `untracked reaction ${channel} ${thread} :${reaction}:`);
  }

  const once = `react:${channel}:${itemTs}:${reaction}`;
  if (handled.has(once)) return logFn("ignore", `redelivery ${once}`);
  handled.set(once, Date.now());
  pruneHandledEntries(handled);

  touchThread(ctx.stateDir, channel, thread, { kind: "reaction" });
  const actionEvent = {
    kind: "reaction",
    channel,
    ts: itemTs,
    thread,
    action: reaction,
    label: reaction,
    user: event.user,
    prompt: buildReactionPrompt({ channel, ts: itemTs, thread, reaction, itemText }),
  };
  const routed = await dispatchActionEvent(actionEvent, actionDispatchDeps(ctx, deps));
  logFn(routed.route === "hook" ? "hook" : routed.route === "halted" ? "halted" : "held", `reaction ${channel} ${itemTs} :${reaction}:`);
}

export const EVENT_ROUTES = Object.freeze({
  app_home_opened: Object.freeze({ subscription: "app_home_opened", handle: onHomeOpened, label: "home" }),
  app_mention: Object.freeze({ subscription: "app_mention", handle: onAppMention, label: "mention" }),
  agent_session_stopped: Object.freeze({ subscription: "agent_session_stopped", handle: onAgentSessionStopped, label: "stop" }),
  message: Object.freeze({ subscription: "message.im", handle: onDirectMessage, label: "dm" }),
  reaction_added: Object.freeze({ subscription: "reaction_added", handle: onReactionAdded, label: "reaction" }),
});
export const EVENT_SUBSCRIPTIONS = Object.freeze(Object.values(EVENT_ROUTES).map((route) => route.subscription));

async function openSocketUrl() {
  const appToken = process.env.SLACK_APP_TOKEN || "";
  if (!appToken) throw new Error("SLACK_APP_TOKEN missing");
  const result = await api("apps.connections.open", appToken, {});
  if (!result?.ok || !result.url) throw new Error(result?.error || "apps.connections.open failed");
  return result.url;
}

let reconnectAttempt = 0;
const STABLE_CONNECTION_MS = 30000;

function scheduleReconnect(why) {
  const delay = backoffDelay(reconnectAttempt);
  reconnectAttempt = Math.min(reconnectAttempt + 1, 12);
  log("reconnect", `${why}; retrying in ${delay}ms`);
  setTimeout(connect, delay);
}

function connect() {
  openSocketUrl().then((url) => {
    const socket = new SocketImplementation(url);
    let reopened = false;
    let stableTimer = null;
    const idleMs = wsIdleTimeoutMs(process.env, { hasFrameEvents: socket instanceof MiniWebSocket });
    const watchdog = createInactivityWatchdog(() => {
      log("watchdog", `no frame for ${idleMs}ms; closing socket`);
      try { socket.close(); } catch {}
    }, idleMs);
    const again = (why) => {
      if (reopened) return;
      reopened = true;
      watchdog.stop();
      if (stableTimer) clearTimeout(stableTimer);
      scheduleReconnect(why);
    };
    socket.addEventListener("open", () => {
      log("connected");
      watchdog.reset();
      stableTimer = setTimeout(() => {
        reconnectAttempt = 0;
      }, STABLE_CONNECTION_MS);
    });
    socket.addEventListener("frame", () => watchdog.reset());
    socket.addEventListener("message", (event) => {
      watchdog.reset();
      let envelope;
      try {
        const data = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
        envelope = JSON.parse(data);
      } catch {
        return log("error", "unparsable frame");
      }
      if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      if (envelope.type === "hello") return log("hello");
      if (envelope.type === "disconnect") {
        log("disconnect", envelope.reason || "");
        return socket.close();
      }
      if (envelope.type === "interactive" && envelope.payload?.type === "block_actions") {
        onBlockActions(envelope.payload).catch((error) => log("error", `handler ${error.message}`));
      } else if (envelope.type === "interactive" && envelope.payload?.type === "view_submission") {
        onViewSubmission(envelope.payload).catch((error) => log("error", `view ${error.message}`));
      } else if (envelope.type === "slash_commands") {
        onSlashCommand(envelope.payload).catch((error) => log("error", `slash ${error.message}`));
      } else if (envelope.type === "events_api" && Object.hasOwn(EVENT_ROUTES, envelope.payload?.event?.type)) {
        const route = EVENT_ROUTES[envelope.payload.event.type];
        route.handle(envelope.payload.event).catch((error) => log("error", `${route.label} ${error.message}`));
      } else if (envelope.type) {
        log("ignore", `envelope ${envelope.type}`);
      }
    });
    socket.addEventListener("close", () => again("closed"));
    socket.addEventListener("error", (event) => {
      log("error", `socket ${event.message || ""}`);
      again("socket error");
    });
  }).catch((error) => {
    log("error", `apps.connections.open ${error.message}`);
    scheduleReconnect("connection open failed");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.on("unhandledRejection", (error) => log("error", `unhandled ${error?.message || error}`));
  if (process.argv[2] === "resume") {
    const by = ownerId() || "local-owner";
    if (!ownerConfigured()) {
      console.error("SLACK_OWNER_ID is required unless ALLOW_ANY_USER=1 is explicitly set");
      process.exit(2);
    }
    const resumed = createReceiverGate(process.env).resume(by);
    console.log(resumed ? "resumed: halt latch removed and traced. Restart the receiver." : "not halted: nothing to resume");
    process.exit(0);
  }
  const missing = [];
  if (!process.env.SLACK_BOT_TOKEN) missing.push("SLACK_BOT_TOKEN is required");
  if (!process.env.SLACK_APP_TOKEN) missing.push("SLACK_APP_TOKEN is required");
  if (!ownerConfigured()) missing.push("SLACK_OWNER_ID is required unless ALLOW_ANY_USER=1 is explicitly set");
  if (missing.length) {
    console.error(missing.join("\n"));
    process.exit(2);
  }
  const gate = getGate();
  if (gate.isHalted()) log("halted", `starting halted (${gate.state().reason}); the owner resumes with: node panel/slack/receiver.mjs resume, then restarts the receiver`);
  log("start");
  connect();
}
