import crypto from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ASK_TTL_MS, claimAsk, isAskId, listAsks, newAskId, readAsk, saveAsk } from "./asks.mjs";
import { isComposedMessage } from "../../order/output.mjs";
import { actorId } from "./owner.mjs";

const MAX_URL_LENGTH = 2048;

export function boundUntrusted(value, { maxChars = 2000 } = {}) {
  const clean = String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const chars = [...clean];
  return chars.length <= maxChars ? clean : `${chars.slice(0, maxChars).join("")} [truncated]`;
}

const TOKEN_LIKE = /x(?:ox[a-z]|app)-[\w-]+/g;
const HOOK_URL = /hooks\.slack\.com\/(actions|commands|services)\/[^\s"'<>)\\]*/g;

export function scrubText(value) {
  return String(value).replace(HOOK_URL, "hooks.slack.com/$1/...").replace(TOKEN_LIKE, "xox...");
}

function scrubDeep(value) {
  if (typeof value === "string") return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrubText(key), scrubDeep(item)]));
  }
  return value;
}

export const TRACE_GENESIS = "0".repeat(64);
const ENTRY_KEYS = ["at", "data", "event", "hash", "prevHash", "seq"];

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const entryHash = (entry) =>
  crypto.createHash("sha256")
    .update(canonical({ seq: entry.seq, at: entry.at, event: entry.event, data: entry.data, prevHash: entry.prevHash }))
    .digest("hex");

export const sha256 = (value) => crypto.createHash("sha256").update(String(value ?? "")).digest("hex");

export function verifyTrace(lines, { anchor = "" } = {}) {
  const list = typeof lines === "string" ? lines.split("\n") : [...(lines || [])];
  while (list.length && String(list[list.length - 1]).trim() === "") list.pop();
  const wanted = String(anchor || "").trim().toLowerCase();
  if (wanted && !/^[0-9a-f]{12,64}$/.test(wanted)) return { ok: false, brokenAt: null, count: list.length, head: TRACE_GENESIS, reason: "bad_anchor" };
  let previous = TRACE_GENESIS;
  let anchored = false;
  for (let index = 0; index < list.length; index += 1) {
    const broken = (reason) => ({ ok: false, brokenAt: index, count: index, head: previous, reason });
    let entry;
    try {
      entry = JSON.parse(list[index]);
    } catch {
      return broken("invalid_json");
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return broken("bad_entry");
    const keys = Object.keys(entry).sort();
    if (keys.length > ENTRY_KEYS.length && ENTRY_KEYS.every((key) => keys.includes(key))) return broken("unknown_field");
    const shaped = keys.join() === ENTRY_KEYS.join() && entry.seq === index && typeof entry.event === "string" && typeof entry.at === "string"
      && typeof entry.prevHash === "string" && typeof entry.hash === "string" && entry.data && typeof entry.data === "object" && !Array.isArray(entry.data);
    if (!shaped) return broken("bad_entry");
    if (entry.prevHash !== previous) return broken("prev_hash_mismatch");
    if (entryHash(entry) !== entry.hash) return broken("hash_mismatch");
    previous = entry.hash;
    if (wanted && previous.startsWith(wanted)) anchored = true;
  }
  if (wanted && !anchored) return { ok: false, brokenAt: list.length, count: list.length, head: previous, reason: "anchor_mismatch" };
  return { ok: true, brokenAt: null, count: list.length, head: previous };
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function createTraceSink({ filePath, now = () => new Date(), lockTimeoutMs = 3000, staleLockMs = 10000 } = {}) {
  if (!filePath || typeof filePath !== "string") throw new TypeError("createTraceSink: filePath is required");
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  const readLines = () => (existsSync(filePath) ? readFileSync(filePath, "utf8").split("\n").filter((line) => line.trim()) : []);

  function acquire() {
    const deadline = Date.now() + lockTimeoutMs;
    for (;;) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try { writeFileSync(fd, `${process.pid}\n`); } catch {}
        return fd;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > staleLockMs) {
            const aside = `${lockPath}.stale-${process.pid}-${Date.now()}`;
            renameSync(lockPath, aside);
            unlinkSync(aside);
            continue;
          }
        } catch {}
        if (Date.now() >= deadline) throw Object.assign(new Error(`trace lock timeout: ${lockPath}`), { code: "ERR_TRACE_LOCK" });
        sleepSync(3 + Math.floor(Math.random() * 8));
      }
    }
  }

  function locked(work) {
    const fd = acquire();
    try {
      return work();
    } finally {
      try { closeSync(fd); } catch {}
      try { unlinkSync(lockPath); } catch {}
    }
  }

  const writeEntry = (entry, prefix = "") => {
    appendFileSync(filePath, `${prefix}${JSON.stringify(entry)}\n`, { mode: 0o600 });
    try { chmodSync(filePath, 0o600); } catch {}
  };

  const parsesAsObject = (text) => {
    try {
      const value = JSON.parse(text);
      return Boolean(value) && typeof value === "object";
    } catch {
      return false;
    }
  };

  function load() {
    const raw = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
    const parts = raw.split("\n");
    const unterminated = raw !== "" && !raw.endsWith("\n");
    const tail = unterminated ? parts.pop() : null;
    const body = parts.filter((line) => line.trim());
    let fragment = null;
    let needsNewline = false;
    if (tail !== null && tail.trim()) {
      if (parsesAsObject(tail)) {
        body.push(tail);
        needsNewline = true;
      } else {
        fragment = tail;
      }
    }
    if (fragment === null && body.length && !parsesAsObject(body[body.length - 1]) && verifyTrace(body.slice(0, -1)).ok) {
      fragment = body.pop();
    }
    const check = verifyTrace(body);
    if (!check.ok) {
      throw Object.assign(new Error(`trace is broken at entry ${check.brokenAt} (${check.reason}); refusing to append`), { code: "ERR_TRACE_BROKEN", brokenAt: check.brokenAt, reason: check.reason });
    }
    let seq = check.count;
    let head = check.head;
    if (fragment !== null) {
      const stamp = now().toISOString().replace(/[:.]/g, "-");
      let quarantine = path.join(dir, `trace.torn-${stamp}`);
      for (let counter = 1; existsSync(quarantine); counter += 1) quarantine = path.join(dir, `trace.torn-${stamp}-${counter}`);
      writeFileSync(quarantine, `${fragment}\n`, { mode: 0o600 });
      const rewritten = `${filePath}.${process.pid}.tmp`;
      writeFileSync(rewritten, body.length ? `${body.join("\n")}\n` : "", { mode: 0o600 });
      renameSync(rewritten, filePath);
      const recovered = { seq, at: now().toISOString(), event: "trace.recovered", data: { quarantined: path.basename(quarantine), bytes: Buffer.byteLength(fragment), sha256: sha256(fragment) }, prevHash: head };
      recovered.hash = entryHash(recovered);
      writeEntry(recovered);
      seq += 1;
      head = recovered.hash;
      needsNewline = false;
    }
    return { seq, head, needsNewline };
  }

  return {
    filePath,
    append(event, data = {}) {
      if (!event || typeof event !== "string") throw new TypeError("trace.append: event name is required");
      const clean = scrubDeep(JSON.parse(JSON.stringify(data ?? {})));
      return locked(() => {
        const state = load();
        const entry = { seq: state.seq, at: now().toISOString(), event, data: clean, prevHash: state.head };
        entry.hash = entryHash(entry);
        writeEntry(entry, state.needsNewline ? "\n" : "");
        return entry;
      });
    },
    lines: readLines,
    verify: (options) => verifyTrace(readLines(), options),
    head() {
      const lines = readLines();
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          const entry = JSON.parse(lines[index]);
          if (typeof entry?.hash === "string") return entry.hash;
        } catch {}
      }
      return TRACE_GENESIS;
    },
  };
}

export class HaltedError extends Error {
  constructor(reason = "halted", meta = {}) {
    super(`halted: ${reason}`);
    this.name = "HaltedError";
    this.code = "ERR_KILL_SWITCH_HALTED";
    this.reason = reason;
    this.meta = meta;
  }
}

export const HALT_LATCH_FILE = "halted.json";
export const haltLatchPath = (stateDir) => path.join(stateDir, HALT_LATCH_FILE);

export function readHaltLatch(stateDir) {
  const file = haltLatchPath(stateDir);
  if (!existsSync(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (value && typeof value === "object") {
      return { reason: String(value.reason ?? "halted"), channel: String(value.channel ?? ""), thread: String(value.thread ?? ""), at: String(value.at ?? "") };
    }
  } catch {}
  return { reason: "unreadable halt latch", channel: "", thread: "", at: "" };
}

function writeHaltLatch(stateDir, state) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = haltLatchPath(stateDir);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ reason: state.reason, channel: state.channel, thread: state.thread, at: state.at })}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

export function haltOnStop(gate, event) {
  if (event?.type !== "agent_session_stopped") return { halted: false };
  const channel = boundUntrusted(event.channel_id || event.channel || "", { maxChars: 64 });
  const thread = boundUntrusted(event.thread_ts || "", { maxChars: 64 });
  return { halted: true, state: gate.halt("agent_session_stopped", { channel, thread }) };
}

const defaultOnError = (where, error) => {
  console.error(`aside-kit gate: ${where}: ${String(error?.message || error).split("\n")[0]}`);
};

const pickAction = (payload) => {
  const actions = Array.isArray(payload?.actions) ? payload.actions : [];
  return actions.find((item) => String(item?.action_id || "").startsWith("choice_")) || actions[0] || null;
};

const askIdFrom = (action) => {
  const blockId = String(action?.block_id || "");
  const id = blockId.startsWith("choices:") ? blockId.slice("choices:".length) : "";
  return isAskId(id) ? id : "";
};

export function createGateInternal({ ownerCheck, stateDir, onHalt, onError = defaultOnError, now = () => new Date(), askTtlMs = ASK_TTL_MS } = {}) {
  if (typeof ownerCheck !== "function") throw new TypeError("createGate: an owner check is required");
  if (!stateDir || typeof stateDir !== "string") throw new TypeError("createGate: stateDir is required");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const report = (where, error) => {
    try { onError(where, error); } catch {}
  };
  const trace = createTraceSink({ filePath: path.join(stateDir, "trace.jsonl"), now });
  let controller = new AbortController();
  let state = null;

  const adopt = (latch) => {
    const meta = { channel: latch.channel, thread: latch.thread };
    state = { reason: latch.reason, meta, channel: latch.channel, thread: latch.thread, at: latch.at || now().toISOString() };
    controller.abort(new HaltedError(state.reason, meta));
  };

  const current = () => {
    if (!state) {
      const latch = readHaltLatch(stateDir);
      if (latch) adopt(latch);
    }
    return state;
  };
  current();

  const record = (event, data) => {
    try {
      return trace.append(event, data);
    } catch (error) {
      report(`trace ${event}`, error);
      return null;
    }
  };

  const reject = (reason, detail) => {
    record("action.rejected", { reason, ...detail });
    return { ok: false, reason };
  };

  const gate = {
    stateDir,
    tracePath: trace.filePath,
    get signal() {
      return controller.signal;
    },
    isHalted: () => current() !== null,
    isOwner: (user) => Boolean(ownerCheck(user)),
    state: () => current(),
    assertActive() {
      const halted = current();
      if (halted) throw new HaltedError(halted.reason, halted.meta);
    },
    record,

    ask(message, { channel = "", thread = "", ttlMs = askTtlMs } = {}) {
      if (!isComposedMessage(message)) throw new TypeError("gate.ask: expected a message from composeMessage()");
      gate.assertActive();
      const id = newAskId();
      const createdAt = now().getTime();
      const expiresAt = createdAt + ttlMs;
      saveAsk(stateDir, { v: 1, id, channel: String(channel), ts: "", thread_ts: String(thread), createdAt, expiresAt, text: message.root });
      return Object.freeze({ id, expiresAt });
    },

    bind(ask, { channel, ts, thread = "" } = {}) {
      const open = readAsk(stateDir, ask?.id);
      if (!open || !channel || !ts) return false;
      saveAsk(stateDir, { ...open, channel: String(channel), ts: String(ts), thread_ts: String(thread || open.thread_ts || ts) });
      return true;
    },

    admit(payload) {
      const actor = actorId(payload);
      const action = pickAction(payload);
      const channel = String(payload?.channel?.id || payload?.container?.channel_id || "");
      const ts = String(payload?.message?.ts || payload?.container?.message_ts || "");
      let askId = askIdFrom(action);
      const detail = { actor, ...(askId ? { askId } : {}), ...(channel ? { channel } : {}), ...(ts ? { ts } : {}) };

      if (!ownerCheck(actor)) return reject("not_owner", detail);
      if (current()) return reject("halted", detail);
      if (!askId && channel && ts) askId = listAsks(stateDir, { channel, ts })[0]?.id || "";
      if (!askId) return reject("unknown", detail);
      const claimed = claimAsk(stateDir, askId, now().getTime());
      if (!claimed.ok) return reject(claimed.reason, { ...detail, askId });
      if (claimed.expired) return reject("expired", { ...detail, askId });
      const label = String(action?.value || action?.text?.text || "");
      const entry = record("action.accepted", { askId, actor, action: String(action?.action_id || ""), label: boundUntrusted(label, { maxChars: 80 }), labelSha256: sha256(label), channel: claimed.record.channel || channel, ts: claimed.record.ts || ts });
      if (!entry) return { ok: false, reason: "trace_failed" };
      return { ok: true, askId, traceHead: entry.hash, ask: claimed.record };
    },

    consume({ user, channel, thread, text = "" } = {}) {
      const detail = { actor: String(user || ""), channel: String(channel || ""), thread: String(thread || ""), via: "reply" };
      if (!ownerCheck(user)) return { ...reject("not_owner", detail), asks: [] };
      if (current()) return { ...reject("halted", detail), asks: [] };
      const asks = [];
      let traceHead = trace.head();
      for (const open of listAsks(stateDir, { channel, thread })) {
        const claimed = claimAsk(stateDir, open.id, now().getTime());
        if (!claimed.ok) {
          reject(claimed.reason, { ...detail, askId: open.id });
          continue;
        }
        if (claimed.expired) {
          const entry = record("action.rejected", { ...detail, reason: "expired", askId: open.id });
          traceHead = entry?.hash || traceHead;
          asks.push({ ...claimed.record, expired: true });
          continue;
        }
        const entry = record("action.accepted", { ...detail, askId: open.id, textSha256: sha256(text) });
        if (!entry) return { ok: false, reason: "trace_failed", asks };
        traceHead = entry.hash;
        asks.push({ ...claimed.record, expired: false });
      }
      return { ok: true, asks, traceHead };
    },

    halt(reason = "halted", meta = {}) {
      const existing = current();
      if (existing) return existing;
      const safeMeta = { ...(meta ?? {}) };
      const channel = boundUntrusted(safeMeta.channel ?? "", { maxChars: 64 });
      const thread = boundUntrusted(safeMeta.thread ?? "", { maxChars: 64 });
      state = { reason: boundUntrusted(reason, { maxChars: 200 }), meta: safeMeta, channel, thread, at: now().toISOString() };
      try {
        writeHaltLatch(stateDir, state);
      } catch (error) {
        report("halt latch", error);
      }
      controller.abort(new HaltedError(state.reason, state.meta));
      try {
        Promise.resolve(onHalt?.(state)).catch((error) => report("onHalt", error));
      } catch (error) {
        report("onHalt", error);
      }
      record("halt", { reason: state.reason, channel, thread });
      return state;
    },

    resume(by) {
      if (!ownerCheck(by)) {
        reject("not_owner", { actor: String(by || ""), via: "resume" });
        return false;
      }
      const was = current() !== null;
      try { unlinkSync(haltLatchPath(stateDir)); } catch (error) { if (error?.code !== "ENOENT") report("resume latch", error); }
      state = null;
      controller = new AbortController();
      record("resume", { by: String(by || ""), wasHalted: was });
      return was;
    },

    traceHead: () => trace.head(),
    verify: (options) => trace.verify(options),
  };
  return gate;
}

