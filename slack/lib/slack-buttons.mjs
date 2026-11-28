// slack-buttons: dependency-free Slack Socket Mode receiver for button clicks, app DMs,
// slash commands, modal submissions, and optional Feature Lab interactions.
// Runtime configuration comes only from environment variables; no keychain or user id is built in.
import tls from "node:tls";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, renameSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ensureStateDir, resolveStateDir } from "./state-dir.mjs";
import { actorId, allowAnyUser, isOwner, ownerConfigured, ownerId } from "./owner-check.mjs";
import { GET_METHODS, api, setAgentStatus } from "./slack-stream.mjs";
import { unbutton } from "./slack-unbutton.mjs";
import { listAsks } from "./asks.mjs";
import { createGateInternal, haltOnStop, isValidResponseUrl, scrubText, sha256 } from "./gate.mjs";
import { renderClosed, selectedNote } from "./render.mjs";

export { actorId, allowAnyUser, isOwner, ownerConfigured, ownerId };
// One transport for the whole kit: GET for read methods, JSON POST for the rest (see slack-stream.mjs).
export { GET_METHODS, api };

export const API = "https://slack.com/api/";
export const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
export const QUEUE_MAX_BYTES = 1024 * 1024;
export const DEFAULT_WS_IDLE_TIMEOUT_MS = 60000;
export const HANDLED_TTL_MS = 30000;
const handled = new Map();

export function wsIdleTimeoutMs(env = process.env) {
  const raw = Number(env.SLACK_WS_IDLE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_WS_IDLE_TIMEOUT_MS;
}

// Inactivity watchdog: onIdle fires when reset() is not called within timeoutMs.
// The timer is unref'd so tests and short-lived scripts are never kept alive by it.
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

// Dedupe entries only matter for a 30 second redelivery window; sweeping older
// rows keeps a long-running receiver from growing the map without bound.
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

// Logs hide socket URLs, Slack tokens (bot, user and app-level) and the secret path of webhook URLs.
const scrub = (value) => scrubText(String(value).replace(/wss?:\/\/\S+/g, "wss://..."));
export const log = (event, detail = "") => {
  const date = new Date();
  const pad = (number) => String(number).padStart(2, "0");
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  console.log(`${stamp} ${event}${detail ? " " + scrub(detail) : ""}`);
};

// Return the frame header without consuming it. The 64-bit extended length branch is
// checked before conversion so an oversized frame cannot allocate or stall the process.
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

// Minimal client-side WebSocket implementation for Node versions without a built-in WebSocket.
// It implements the small RFC 6455 subset Socket Mode needs: TLS upgrade, masked sends, text,
// ping/pong, fragmentation, close, and a strict 4 MB inbound frame limit.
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

export function buildButtonPrompt({ channel, ts, thread, label, text = "" }) {
  return `[Button] The user pressed "${label}" on a Slack message (channel ${channel}, ts ${ts}, thread slack:${channel}:${thread}). Original message: ${text.slice(0, 800)}\n\nPost the result as a reply in the original thread (slack:${channel}:${thread}), not as a new top-level message. The user is waiting in that thread.`;
}

export function buildDmPrompt({ channel, ts, thread, text = "", files = "", parent = "" }) {
  return `[DM] The user wrote in the Slack app DM (channel ${channel}, ts ${ts}, thread slack:${channel}:${thread}): "${text.slice(0, 2000)}"${files ? ` (attachments: ${files})` : ""}${parent ? `\nParent message: ${parent.slice(0, 1500)}` : ""}\n\nReply in this thread (slack:${channel}:${thread}). The user is waiting there.`;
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

// Secrets the supervised hook must never inherit. The app-level token opens Socket Mode connections:
// a hook (or the agent it starts) holding it could open a second connection and receive clicks and
// Stop events meant for this receiver. The bot token stays, because hooks post their replies with it.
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

// One trace entry per hook run. Only a hash of the text is stored, never the body itself.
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
  // A Stop that arrived while the hook ran aborts it. That is a halt, not a hook failure: never requeue it.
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

// SLACK_AGENT_SESSIONS=1 uses the agent session API (processing/active/suspended/closed, rename).
// Otherwise the assistant thread status is used. Failures never throw.
export const agentSessionsEnabled = (env = process.env) => env.SLACK_AGENT_SESSIONS === "1";

export async function markProcessing({ token, channel, thread, kind = "dm", title = "", env = process.env, apiFn = api, logFn = log }) {
  if (agentSessionsEnabled(env)) {
    return setAgentStatus({ token, channel, thread, status: "processing", title, api: apiFn, log: logFn });
  }
  return { ok: await setThreadStatus(apiFn, token, channel, thread, statusTextFor(kind), logFn), mode: "assistant.threads" };
}

// A human answered a button post by typing in its thread. The typed reply spends the open asks of that
// thread through the gate (claim, then trace) before anything else, and only then tidies the screen.
// The claim runs before the first await, so a click racing this reply cannot also be admitted.
export async function autoUnbuttonOnReply({ gate, user = "", channel, thread, text = "", stateDir = defaultStateDir(), apiFn = api, token, logFn = log, now = new Date() } = {}) {
  if (!channel || !thread) return { cleared: false, reason: "missing-target" };
  if (!gate) return { cleared: false, reason: "missing-gate" };
  if (!listAsks(stateDir, { channel, thread }).length) return { cleared: false, reason: "no-open-post" };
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
    const anchor = (closed?.hash || gate.traceHead()).slice(0, 12);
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

// ---- gate wiring --------------------------------------------------------------------------------
// This is the boundary where the environment is read. The gate itself only ever gets plain arguments.

let boundGate = null;

export function bindGate(gate) {
  boundGate = gate;
  return gate;
}

// ON_HALT_CMD uses the same template pattern as ON_ACTION_CMD ({kind} {channel} {thread} {label} ...)
// and the same stripped environment (no SLACK_APP_TOKEN). It tells the agent runtime to stop.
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

// Stop button (agent_session_stopped): halt the gate. The latch file keeps it halted across restarts,
// the signal aborts a running hook, and every later click, message and command is refused.
export async function onAgentSessionStopped(event, deps = {}) {
  const gate = deps.gate ?? deps.killSwitch ?? getGate();
  const logFn = deps.logFn ?? log;
  const user = actorId(event);
  // Stopping is the safe direction, so an event without an actor is accepted (the socket envelope is
  // already authenticated by Slack). When an actor is present it must be the owner.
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

export const labEnabled = (env = process.env) => env.ASIDE_SLACK_LAB === "1";

let labRegistryPromise = null;
async function labRegistry() {
  if (!labRegistryPromise) {
    labRegistryPromise = import("../lab/registry.mjs").then(({ createRegistry }) => createRegistry({ log }));
  }
  return labRegistryPromise;
}

function labContext() {
  return { api, bot: process.env.SLACK_BOT_TOKEN || "", log };
}

async function dispatchLabActions(payload, actions) {
  if (!labEnabled()) return false;
  const registry = await labRegistry();
  const ctx = labContext();
  let handledAny = false;
  for (const action of actions) {
    const actionId = String(action?.action_id || "");
    if (!actionId || actionId.startsWith("choice_")) continue;
    if (actionId === "feature_lab_open") {
      await registry.openFeatureLabModal(payload, ctx);
      handledAny = true;
      continue;
    }
    const handled = await registry.dispatchAction(payload, action, ctx);
    handledAny = handledAny || handled;
  }
  return handledAny;
}

// Everything a handler needs, with test-friendly overrides. Handlers never read the environment twice.
function receiverContext(deps = {}) {
  return {
    gate: deps.gate ?? getGate(),
    apiFn: deps.apiFn ?? api,
    token: deps.token ?? (process.env.SLACK_BOT_TOKEN || ""),
    logFn: deps.logFn ?? log,
    stateDir: deps.stateDir ?? defaultStateDir(),
    now: deps.now ?? new Date(),
    fetchFn: deps.fetchFn ?? globalThis.fetch,
  };
}

// When halted, the only things sent back are a one-line "Halted." and the suspended status.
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

function closedSource(message, fallback) {
  const content = (message.blocks || []).filter((block) => block.type !== "actions" && block.block_id !== "mention");
  return content.length ? content : [{ type: "markdown", text: message.text || fallback }];
}

// A button click. Order is fixed: halted? -> owner -> claim -> trace -> dispatch -> screen.
// The ask is spent (atomic rename) before the hook runs, so a second click, a retry or a typed reply
// racing this click is rejected, and a click with no open ask is refused (fail closed).
export async function onBlockActions(payload, deps = {}) {
  const ctx = receiverContext(deps);
  const { gate, logFn, token } = ctx;
  const message = payload?.message || {};
  const channel = payload?.channel?.id || payload?.container?.channel_id;
  const ts = message.ts || payload?.container?.message_ts;
  const thread = message.thread_ts || ts;
  if (gate.isHalted()) {
    logFn("halted", `block_actions ${channel || ""} ${thread || ""}`);
    // For a button click, admit() only records the rejection (not_owner or halted) in the trace; it spends nothing.
    if ((payload?.actions || []).some((item) => String(item.action_id || "").startsWith("choice_"))) gate.admit(payload);
    if (gate.isOwner(actorId(payload))) await noticeHalted(ctx, { channel, thread });
    return;
  }
  const actions = payload?.actions || [];
  const action = actions.find((item) => String(item.action_id || "").startsWith("choice_"));
  if (!action) {
    if (!ownerAuthorized(payload, "block_actions", logFn, gate)) return;
    const labHandled = await dispatchLabActions(payload, actions);
    if (!labHandled) logFn("ignore", "block_actions without a supported action");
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
  if (channel.startsWith("D")) void markProcessing({ token, channel, thread, kind: "button", apiFn: ctx.apiFn, logFn });
  const event = {
    kind: "button",
    channel,
    ts,
    thread,
    action: action.action_id || "",
    label,
    user: actorId(payload),
    prompt: buildButtonPrompt({ channel, ts, thread, label, text: message.text || "" }),
  };
  const routed = await dispatchActionEvent(event, { gate, stateDir: ctx.stateDir });
  if (routed.route === "halted") return logFn("halted", `${channel} ${thread} "${label}"`);
  logFn(routed.route === "hook" ? "hook" : "held", `${channel} ${thread} "${label}"`);

  const closed = gate.record("ask.closed", { askId: verdict.askId, via: "button", channel, ts });
  const anchor = (closed?.hash || verdict.traceHead).slice(0, 12);
  const blocks = renderClosed(closedSource(message, label), selectedNote(label, ctx.now, anchor));
  const update = await ctx.apiFn("chat.update", token, { channel, ts, text: message.text || label, blocks });
  logFn(update?.ok ? "update" : "error", update?.ok ? `${channel} ${ts}` : `chat.update ${update?.error}`);
}

export async function onViewSubmission(payload, deps = {}) {
  const ctx = receiverContext(deps);
  if (ctx.gate.isHalted()) return ctx.logFn("halted", `view_submission ${payload?.view?.callback_id || "unknown"}`);
  if (!ownerAuthorized(payload, "view_submission", ctx.logFn, ctx.gate)) return;
  if (!labEnabled()) return ctx.logFn("ignore", "view_submission while Feature Lab is disabled");
  const registry = await labRegistry();
  const lab = labContext();
  if (payload.view?.callback_id === "feature_lab_submit") {
    await registry.handleFeatureLabSubmit(payload, lab);
    return;
  }
  const handledView = await registry.dispatchViewSubmission(payload, lab);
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
  if (!labEnabled()) return ctx.logFn("ignore", `slash command ${payload.command || "unknown"} while Feature Lab is disabled`);
  const registry = await labRegistry();
  const handledCommand = await registry.dispatchSlashCommand(payload, labContext());
  if (!handledCommand) ctx.logFn("ignore", `slash command ${payload.command || "unknown"}`);
}

export async function onDirectMessage(event, deps = {}) {
  const ctx = receiverContext(deps);
  const { gate, logFn, token, apiFn } = ctx;
  if (gate.isHalted()) {
    logFn("halted", `message ${event?.channel || ""}`);
    const ownerDm = event?.channel_type === "im" && !event.bot_id && (!event.subtype || event.subtype === "file_share") && gate.isOwner(event.user);
    if (ownerDm) await noticeHalted(ctx, { channel: event.channel, thread: event.thread_ts || event.ts });
    return;
  }
  if (event.channel_type !== "im") return logFn("ignore", `message channel_type=${event.channel_type}`);
  if (event.bot_id || (event.subtype && event.subtype !== "file_share")) return;
  if (!ownerAuthorized(event, "message", logFn, gate)) return;
  const channel = event.channel;
  const ts = event.ts;
  const thread = event.thread_ts || ts;
  const once = `msg:${channel}:${ts}`;
  if (handled.has(once)) return logFn("ignore", `redelivery ${once}`);
  handled.set(once, Date.now());
  pruneHandledEntries(handled);
  if (!token) return logFn("error", "SLACK_BOT_TOKEN missing");
  // A typed reply in the thread of a button post spends those asks first (claim, trace), then the screen follows.
  if (event.thread_ts) {
    void autoUnbuttonOnReply({ gate, user: event.user, channel, thread: event.thread_ts, text: event.text || "", stateDir: ctx.stateDir, apiFn, token, logFn, now: ctx.now })
      .catch((error) => logFn("error", `auto-unbutton ${error.message}`));
  }
  void markProcessing({ token, channel, thread, kind: "dm", apiFn, logFn });

  let parent = "";
  if (event.thread_ts) {
    const replies = await apiFn("conversations.replies", token, { channel, ts: event.thread_ts, limit: 1 });
    parent = replies.ok ? (replies.messages?.[0]?.text || "") : "";
    if (!replies.ok) logFn("error", `conversations.replies ${replies.error}`);
  }
  const files = (event.files || []).map((file) => file.name || file.id).join(", ");
  const actionEvent = {
    kind: "dm",
    channel,
    ts,
    thread,
    action: "",
    label: event.text || "",
    user: event.user,
    prompt: buildDmPrompt({ channel, ts, thread, text: event.text || "", files, parent }),
  };
  const routed = await dispatchActionEvent(actionEvent, { gate, stateDir: ctx.stateDir });
  logFn(routed.route === "hook" ? "hook" : routed.route === "halted" ? "halted" : "held", `dm ${channel} ${ts}`);
}

export async function onHomeOpened(event, deps = {}) {
  const ctx = receiverContext(deps);
  if (!ownerAuthorized(event, "app_home_opened", ctx.logFn, ctx.gate)) return;
  ctx.logFn("home", `${event.user || "unknown"} tab=${event.tab || "unknown"}`);
}

// The events the receiver reacts to, and the manifest subscription each one needs. A test holds the
// two manifests to this table, so an event can never be handled here without being subscribed there.
export const EVENT_ROUTES = Object.freeze({
  app_home_opened: Object.freeze({ subscription: "app_home_opened", handle: onHomeOpened, label: "home" }),
  agent_session_stopped: Object.freeze({ subscription: "agent_session_stopped", handle: onAgentSessionStopped, label: "stop" }),
  message: Object.freeze({ subscription: "message.im", handle: onDirectMessage, label: "dm" }),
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
    const idleMs = wsIdleTimeoutMs();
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
    // MiniWebSocket emits "frame" for every control/data frame (native WebSocket
    // only surfaces messages); either signal proves the connection is alive.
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
  // `resume` is the owner's explicit act: remove the halt latch and trace it. Restart the receiver afterwards.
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
  if (gate.isHalted()) log("halted", `starting halted (${gate.state().reason}); the owner resumes with: node lib/slack-buttons.mjs resume, then restarts the receiver`);
  log("start");
  connect();
}
