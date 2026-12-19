import crypto from "node:crypto";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { listAsks } from "./asks.mjs";

export const threadKey = (channel, thread) => `${channel}:${thread}`;
export const threadsPath = (stateDir) => path.join(stateDir, "threads.json");
const legacyDmThreadsPath = (stateDir) => path.join(stateDir, "dm-threads.json");
const locksDir = (stateDir) => path.join(stateDir, "locks");
const pendingDir = (stateDir) => path.join(stateDir, "pending");

const threadHash = (channel, thread) => crypto.createHash("sha256").update(threadKey(channel, thread)).digest("hex").slice(0, 16);

export function lockPathFor(stateDir, channel, thread) {
  return path.join(locksDir(stateDir), `${threadHash(channel, thread)}.json`);
}

export function pendingPathFor(stateDir, channel, thread) {
  return path.join(pendingDir(stateDir), `${threadHash(channel, thread)}.jsonl`);
}

function readJsonObject(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
  const temp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
  return filePath;
}

function extractLegacyEntry(legacy, channel, thread) {
  if (!legacy) return null;
  const key = threadKey(channel, thread);
  if (Object.hasOwn(legacy, key)) return legacy[key];
  if (String(channel).startsWith("D") && Object.hasOwn(legacy, thread)) return legacy[thread];
  return null;
}

function legacySessionIdFrom(entry) {
  if (typeof entry === "string") return entry.trim();
  if (entry && typeof entry === "object") {
    return String(entry.sessionId || entry.session_id || entry.id || "").trim();
  }
  return "";
}

function readLegacyRecord(stateDir, channel, thread) {
  const legacy = readJsonObject(legacyDmThreadsPath(stateDir));
  const entry = extractLegacyEntry(legacy, channel, thread);
  const sessionId = legacySessionIdFrom(entry);
  if (!sessionId) return null;
  return {
    channel: String(channel),
    thread: String(thread),
    kind: typeof entry?.kind === "string" && entry.kind ? entry.kind : "dm",
    sessionId,
    updatedAt: typeof entry?.updatedAt === "string" ? entry.updatedAt : "",
  };
}

export function readThreads(stateDir) {
  if (!stateDir) return {};
  return readJsonObject(threadsPath(stateDir)) || {};
}

export function getThreadRecord(stateDir, channel, thread) {
  if (!stateDir || !channel || !thread) return null;
  const key = threadKey(channel, thread);
  const threads = readThreads(stateDir);
  const existing = Object.hasOwn(threads, key) ? threads[key] : null;
  if (existing && typeof existing === "object") {
    const existingSession = typeof existing.sessionId === "string" ? existing.sessionId.trim() : "";
    const fallback = existingSession ? "" : (readLegacyRecord(stateDir, channel, thread)?.sessionId || "");
    return {
      channel: String(existing.channel || channel),
      thread: String(existing.thread || thread),
      kind: String(existing.kind || ""),
      sessionId: existingSession || fallback,
      updatedAt: String(existing.updatedAt || ""),
    };
  }
  return readLegacyRecord(stateDir, channel, thread);
}

export function touchThread(stateDir, channel, thread, patch = {}) {
  if (!stateDir || !channel || !thread) return null;
  const key = threadKey(channel, thread);
  const threads = readThreads(stateDir);
  const existing = Object.hasOwn(threads, key) && threads[key] && typeof threads[key] === "object" ? threads[key] : null;
  const existingSession = typeof existing?.sessionId === "string" ? existing.sessionId.trim() : "";
  const patchSession = typeof patch?.sessionId === "string" ? patch.sessionId.trim() : "";
  const fallbackSession = (!patchSession && !existingSession) ? (readLegacyRecord(stateDir, channel, thread)?.sessionId || "") : "";
  const record = {
    channel: String(channel),
    thread: String(thread),
    kind: String((typeof patch?.kind === "string" && patch.kind.trim()) ? patch.kind.trim() : (existing?.kind || "")),
    sessionId: patchSession || existingSession || fallbackSession,
    updatedAt: typeof patch?.updatedAt === "string" && patch.updatedAt ? patch.updatedAt : new Date().toISOString(),
  };
  threads[key] = record;
  writeJsonAtomic(threadsPath(stateDir), threads);
  return record;
}

export function isTrackedThread(stateDir, channel, thread) {
  if (!stateDir || !channel || !thread) return false;
  const threads = readThreads(stateDir);
  if (Object.hasOwn(threads, threadKey(channel, thread))) return true;
  return listAsks(stateDir, { channel, thread, limit: 1 }).length > 0;
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function normalizeLock(record) {
  if (!record || typeof record !== "object") return null;
  const pid = Number(record.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return {
    pid,
    sessionId: String(record.sessionId || ""),
    channel: String(record.channel || ""),
    thread: String(record.thread || ""),
    startedAt: String(record.startedAt || ""),
  };
}

export function readThreadLock(stateDir, channel, thread, { isAlive = isPidAlive } = {}) {
  if (!stateDir || !channel || !thread) return null;
  const file = lockPathFor(stateDir, channel, thread);
  if (!existsSync(file)) return null;
  const parsed = normalizeLock(readJsonObject(file));
  if (!parsed || !isAlive(parsed.pid)) {
    try { unlinkSync(file); } catch {}
    return null;
  }
  return parsed;
}

export function acquireThreadLock(stateDir, channel, thread, { pid = process.pid, sessionId = "", startedAt = new Date().toISOString(), isAlive = isPidAlive } = {}) {
  if (!stateDir || !channel || !thread) throw new TypeError("acquireThreadLock: stateDir, channel and thread are required");
  const dir = locksDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
  const file = lockPathFor(stateDir, channel, thread);
  const record = {
    pid: Number(pid),
    sessionId: String(sessionId || ""),
    channel: String(channel),
    thread: String(thread),
    startedAt: String(startedAt),
  };
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const temp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    writeFileSync(temp, payload, { mode: 0o600 });
    try {
      linkSync(temp, file);
      try { chmodSync(file, 0o600); } catch {}
      return { acquired: true, lock: record, path: file };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = readThreadLock(stateDir, channel, thread, { isAlive });
      if (existing) return { acquired: false, lock: existing, path: file };
    } finally {
      try { unlinkSync(temp); } catch {}
    }
  }
  return { acquired: false, lock: readThreadLock(stateDir, channel, thread, { isAlive }), path: file };
}

export function updateThreadLock(stateDir, channel, thread, patch = {}, { pid = process.pid } = {}) {
  if (!stateDir || !channel || !thread) return null;
  const file = lockPathFor(stateDir, channel, thread);
  const existing = normalizeLock(readJsonObject(file));
  if (!existing) return null;
  if (pid && existing.pid !== Number(pid)) return null;
  const patchSession = typeof patch?.sessionId === "string" ? patch.sessionId.trim() : "";
  const updated = {
    ...existing,
    sessionId: patchSession || existing.sessionId,
  };
  writeJsonAtomic(file, updated);
  return updated;
}

export function releaseThreadLock(stateDir, channel, thread, { pid = process.pid } = {}) {
  if (!stateDir || !channel || !thread) return false;
  const file = lockPathFor(stateDir, channel, thread);
  if (!existsSync(file)) return false;
  const existing = normalizeLock(readJsonObject(file));
  if (existing && pid && existing.pid !== Number(pid)) return false;
  try {
    unlinkSync(file);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function listActiveLocks(stateDir, { isAlive = isPidAlive } = {}) {
  if (!stateDir) return [];
  const dir = locksDir(stateDir);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const active = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.includes(".tmp.")) continue;
    const file = path.join(dir, name);
    const parsed = normalizeLock(readJsonObject(file));
    if (!parsed || !isAlive(parsed.pid)) {
      try { unlinkSync(file); } catch {}
      continue;
    }
    active.push(parsed);
  }
  return active;
}

export function enqueuePendingEvent(stateDir, channel, thread, event) {
  if (!stateDir || !channel || !thread) throw new TypeError("enqueuePendingEvent: stateDir, channel and thread are required");
  const dir = pendingDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
  const file = pendingPathFor(stateDir, channel, thread);
  appendFileSync(file, `${JSON.stringify(event || {})}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  return file;
}

export function hasPendingEvents(stateDir, channel, thread) {
  if (!stateDir || !channel || !thread) return false;
  return existsSync(pendingPathFor(stateDir, channel, thread));
}

export function drainPendingEvents(stateDir, channel, thread) {
  if (!stateDir || !channel || !thread) return [];
  const file = pendingPathFor(stateDir, channel, thread);
  if (!existsSync(file)) return [];
  const draining = `${file}.draining.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    renameSync(file, draining);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  let raw = "";
  try {
    raw = readFileSync(draining, "utf8");
  } finally {
    try { unlinkSync(draining); } catch {}
  }
  const events = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") events.push(parsed);
    } catch {}
  }
  return events;
}
