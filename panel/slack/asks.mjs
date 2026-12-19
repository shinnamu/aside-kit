import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const ASK_TTL_MS = 24 * 60 * 60 * 1000;

const ID_SHAPE = /^[a-f0-9]{8,64}$/;
export const newAskId = () => crypto.randomBytes(8).toString("hex");
export const isAskId = (value) => typeof value === "string" && ID_SHAPE.test(value);

const postsDir = (stateDir) => path.join(stateDir, "posts");
const doneDir = (stateDir) => path.join(postsDir(stateDir), "done");
const fileFor = (dir, id) => path.join(dir, `${id}.json`);

function readRecord(file) {
  try {
    const record = JSON.parse(readFileSync(file, "utf8"));
    return record && typeof record === "object" && isAskId(record.id) ? record : null;
  } catch {
    return null;
  }
}

export function saveAsk(stateDir, record) {
  if (!isAskId(record?.id)) throw new TypeError("saveAsk: record.id must be a hex ask id");
  const dir = postsDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = fileFor(dir, record.id);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  try { chmodSync(file, 0o600); } catch {}
  return file;
}

export function readAsk(stateDir, id) {
  return isAskId(id) ? readRecord(fileFor(postsDir(stateDir), id)) : null;
}

export function listAsks(stateDir, { done = false, channel, ts, thread, limit = Infinity } = {}) {
  const dir = done ? doneDir(stateDir) : postsDir(stateDir);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const record = readRecord(path.join(dir, name));
    if (!record) continue;
    if (channel !== undefined && record.channel !== channel) continue;
    if (ts !== undefined && record.ts !== ts) continue;
    if (thread !== undefined && record.thread_ts !== thread && record.ts !== thread) continue;
    found.push(record);
    if (found.length >= limit) break;
  }
  return found;
}

export function claimAsk(stateDir, id, nowMs = Date.now()) {
  if (!isAskId(id)) return { ok: false, reason: "unknown" };
  mkdirSync(doneDir(stateDir), { recursive: true, mode: 0o700 });
  const open = fileFor(postsDir(stateDir), id);
  const spent = fileFor(doneDir(stateDir), id);
  try {
    renameSync(open, spent);
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, reason: existsSync(spent) ? "replayed" : "unknown" };
    throw error;
  }
  const record = readRecord(spent);
  if (!record) return { ok: false, reason: "unknown" };
  const expiresAt = Number(record.expiresAt);
  return { ok: true, record, expired: !Number.isFinite(expiresAt) || expiresAt <= nowMs };
}
