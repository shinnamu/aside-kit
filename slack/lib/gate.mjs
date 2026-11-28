// gate: multiagent safety primitives for a Slack-driven agent.
//   1. fail-closed owner checks (re-exported)
//   2. untrusted input bounds (response_url allowlist, size and control-character limits)
//   3. tamper-evident trace: append-only JSONL with a SHA-256 hash chain
//   4. kill switch: one Stop signal aborts in-flight work and blocks every later action
import crypto from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

export { actorId, allowAnyUser, isOwner, ownerConfigured, ownerId } from "./owner-check.mjs";

// ---- untrusted input -------------------------------------------------------------------------

const MAX_URL_LENGTH = 2048;

// Slack slash command response URLs always live on https://hooks.slack.com. Anything else is a
// forged or corrupted payload, so nothing should ever be POSTed to it.
export function isValidResponseUrl(url) {
  try {
    const text = String(url ?? "");
    if (!text || text.length > MAX_URL_LENGTH) return false;
    const parsed = new URL(text);
    return parsed.protocol === "https:" && parsed.hostname === "hooks.slack.com" && parsed.port === "" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

// Strip control characters and cap the length of text that came from outside.
export function boundUntrusted(value, { maxChars = 2000 } = {}) {
  const clean = String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const chars = [...clean];
  return chars.length <= maxChars ? clean : `${chars.slice(0, maxChars).join("")} [truncated]`;
}

// ---- tamper-evident trace --------------------------------------------------------------------

export const TRACE_GENESIS = "0".repeat(64);
const TOKEN_LIKE = /xox[a-z]-[\w-]+/g;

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

// Verify a trace. `lines` is an array of JSONL lines or one string. Returns { ok, brokenAt, count, head }.
// brokenAt is the 0-based index of the first entry that does not fit the chain, or null when intact.
// Pass `anchor` (a head hash saved elsewhere) to also catch removal of the newest entries.
export function verifyTrace(lines, { anchor = "" } = {}) {
  const list = typeof lines === "string" ? lines.split("\n") : [...(lines || [])];
  while (list.length && String(list[list.length - 1]).trim() === "") list.pop();
  let previous = TRACE_GENESIS;
  for (let index = 0; index < list.length; index += 1) {
    let entry;
    try {
      entry = JSON.parse(list[index]);
    } catch {
      return { ok: false, brokenAt: index, count: index, head: previous, reason: "invalid_json" };
    }
    const shaped = entry && typeof entry === "object" && entry.seq === index && typeof entry.event === "string" && typeof entry.hash === "string";
    if (!shaped) return { ok: false, brokenAt: index, count: index, head: previous, reason: "bad_entry" };
    if (entry.prevHash !== previous) return { ok: false, brokenAt: index, count: index, head: previous, reason: "prev_hash_mismatch" };
    if (entryHash(entry) !== entry.hash) return { ok: false, brokenAt: index, count: index, head: previous, reason: "hash_mismatch" };
    previous = entry.hash;
  }
  if (anchor && anchor !== previous) return { ok: false, brokenAt: list.length, count: list.length, head: previous, reason: "anchor_mismatch" };
  return { ok: true, brokenAt: null, count: list.length, head: previous };
}

// Append-only JSONL trace. Each entry stores the hash of the one before it, so changing, removing
// or reordering any earlier entry is detected by verifyTrace. Token-like strings are scrubbed.
export function createTraceSink({ filePath, now = () => new Date() } = {}) {
  if (!filePath || typeof filePath !== "string") throw new TypeError("createTraceSink: filePath is required");
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let seq = 0;
  let head = TRACE_GENESIS;
  const read = () => (existsSync(filePath) ? readFileSync(filePath, "utf8").split("\n").filter((line) => line.trim()) : []);

  const existing = read();
  if (existing.length) {
    const check = verifyTrace(existing);
    if (!check.ok) throw new Error(`createTraceSink: existing trace is broken at entry ${check.brokenAt} (${check.reason}); refusing to append`);
    seq = check.count;
    head = check.head;
  }

  return {
    filePath,
    append(event, data = {}) {
      if (!event || typeof event !== "string") throw new TypeError("trace.append: event name is required");
      const clean = JSON.parse(JSON.stringify(data ?? {}).replace(TOKEN_LIKE, "xox..."));
      const entry = { seq, at: now().toISOString(), event, data: clean, prevHash: head };
      entry.hash = entryHash(entry);
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      try { chmodSync(filePath, 0o600); } catch {}
      seq += 1;
      head = entry.hash;
      return entry;
    },
    lines: read,
    verify: (options) => verifyTrace(read(), options),
    head: () => head,
  };
}

// ---- kill switch -----------------------------------------------------------------------------

export class HaltedError extends Error {
  constructor(reason = "halted", meta = {}) {
    super(`halted: ${reason}`);
    this.name = "HaltedError";
    this.code = "ERR_KILL_SWITCH_HALTED";
    this.reason = reason;
    this.meta = meta;
  }
}

// One-way switch. halt() aborts `signal` (pass it to fetch, spawn, timers), fires onHalt once, and
// makes assertActive() throw from then on. There is no resume: start a new switch to re-arm.
export function createKillSwitch({ onHalt } = {}) {
  const controller = new AbortController();
  let state = null;
  return {
    get signal() {
      return controller.signal;
    },
    isHalted: () => state !== null,
    state: () => state,
    halt(reason = "halted", meta = {}) {
      if (state) return state;
      state = { reason: boundUntrusted(reason, { maxChars: 200 }), meta: meta ?? {}, at: new Date().toISOString() };
      controller.abort(new HaltedError(state.reason, state.meta));
      try {
        Promise.resolve(onHalt?.(state)).catch(() => {});
      } catch {}
      return state;
    },
    assertActive() {
      if (state) throw new HaltedError(state.reason, state.meta);
    },
  };
}

// Wire a Slack `agent_session_stopped` event (the Stop button) to a kill switch.
export function haltOnStop(killSwitch, event) {
  if (event?.type !== "agent_session_stopped") return { halted: false };
  const channel = boundUntrusted(event.channel_id || event.channel || "", { maxChars: 64 });
  const thread = boundUntrusted(event.thread_ts || "", { maxChars: 64 });
  return { halted: true, state: killSwitch.halt("agent_session_stopped", { channel, thread }) };
}
