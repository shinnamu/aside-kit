import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "./state-dir.mjs";

export const DEFAULT_LOCK_DIR = path.join(os.tmpdir(), "aside-kit-slack-todos.lock");
export const EXPIRE_MS = 24 * 3600 * 1000;
export const SAVED_EXPIRE_MS = 72 * 3600 * 1000;
export const PRUNE_MS = 7 * 24 * 3600 * 1000;

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 2_500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const validSlackTs = (ts) => typeof ts === "string" && /^\d+\.\d+$/.test(ts);
export const entryTouchedAt = (entry) => Number(entry?.updatedAt || entry?.addedAt || 0);

export function readJsonObject(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o755 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

export async function withSlackTodosLock(lockDir = DEFAULT_LOCK_DIR, fn) {
  if (typeof fn !== "function") throw new TypeError("withSlackTodosLock requires fn");
  const started = Date.now();
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lockDir).mtimeMs > LOCK_STALE_MS;
      } catch {}
      if (stale) {
        try { fs.rmdirSync(lockDir); } catch {}
        continue;
      }
      if (Date.now() - started >= LOCK_WAIT_MS) throw new Error("slack_todos_lock_timeout");
      await sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.rmdirSync(lockDir); } catch {}
  }
}

export async function patchSlackTodosFile(filePath, patches, opts = {}) {
  const lockDir = opts.lockDir || DEFAULT_LOCK_DIR;
  const list = Array.isArray(patches) ? patches : [];
  return withSlackTodosLock(lockDir, async () => {
    const current = readJsonObject(filePath);
    const next = { ...current };
    const applied = [];
    const skipped = [];
    for (const patch of list) {
      if (!patch || typeof patch !== "object" || !patch.id) continue;
      const id = String(patch.id);
      const existing = current[id];
      if (existing && entryTouchedAt(existing) > Number(patch.baseAt || 0)) {
        skipped.push({ id, reason: "newer_on_disk" });
        continue;
      }
      if (patch.op === "set") {
        if (!patch.entry || typeof patch.entry !== "object") {
          skipped.push({ id, reason: "missing_entry" });
          continue;
        }
        next[id] = { ...patch.entry };
        applied.push({ id, op: "set" });
      } else if (patch.op === "delete") {
        if (patch.expectedTs && existing && existing.ts !== patch.expectedTs) {
          skipped.push({ id, reason: "ts_mismatch" });
          continue;
        }
        if (existing) {
          delete next[id];
          applied.push({ id, op: "delete" });
        }
      } else {
        skipped.push({ id, reason: "unknown_op" });
      }
    }
    if (applied.length || Object.keys(current).length !== Object.keys(next).length) {
      atomicWriteJson(filePath, next);
    }
    return { state: next, applied, skipped };
  });
}

export function isNotFoundError(err) {
  const msg = String(err?.message || err || "");
  return msg.includes("not_found") || msg.includes("item_not_found");
}

export async function deleteSavedIgnoringMissing(client, channelId, ts) {
  try {
    await client.apiCall("saved.delete", { item_id: channelId, item_type: "message", ts });
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
  }
}

export function createTodoPin(opts = {}) {
  const todosFile = opts.todosFile || path.join(opts.stateDir || resolveStateDir({}), "slack-todos.json");
  const lockDir = opts.lockDir || DEFAULT_LOCK_DIR;
  const expireMs = Number.isFinite(Number(opts.expireMs)) ? Number(opts.expireMs) : EXPIRE_MS;
  const savedExpireMs = Number.isFinite(Number(opts.savedExpireMs)) ? Number(opts.savedExpireMs) : SAVED_EXPIRE_MS;
  const pruneMs = Number.isFinite(Number(opts.pruneMs)) ? Number(opts.pruneMs) : PRUNE_MS;
  const defaultSource = typeof opts.defaultSource === "string" && opts.defaultSource.trim() ? opts.defaultSource.trim() : "";
  const chains = new Map();
  const pending = new Map();

  function cancelPendingPin(key) {
    const entry = pending.get(key);
    if (!entry) return false;
    pending.delete(key);
    clearTimeout(entry.timer);
    entry.resolve({ ok: true, op: "cancelled", key, apiCalls: 0 });
    return true;
  }

  function close() {
    for (const key of pending.keys()) cancelPendingPin(key);
  }

  function assertPinArgs(method, { key, channelId, ts } = {}) {
    if (typeof key !== "string" || !key.trim()) throw new TypeError(`todoPin.${method}: key is required`);
    if (typeof channelId !== "string" || !channelId.trim()) throw new TypeError(`todoPin.${method}: channelId is required`);
    if (!validSlackTs(ts)) throw new TypeError(`todoPin.${method}: valid ts is required`);
  }

  function schedulePin({ delayMs = 0, ...params } = {}) {
    if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < 0 || delayMs > 2_147_483_647) {
      return Promise.reject(new TypeError("todoPin.schedulePin: delayMs must be a finite number between 0 and 2147483647"));
    }
    if (delayMs === 0) return pin(params);
    try {
      assertPinArgs("schedulePin", params);
    } catch (err) {
      return Promise.reject(err);
    }
    const { key } = params;
    cancelPendingPin(key);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(key);
        resolve(pin(params));
      }, delayMs);
      timer.unref?.();
      pending.set(key, { timer, resolve });
    });
  }

  let resolvedClient = null;

  function resolveClient() {
    if (!resolvedClient) {
      const candidate = typeof opts.client === "function" ? opts.client() : opts.client;
      if (!candidate || typeof candidate.apiCall !== "function") {
        throw new TypeError("todoPin: client.apiCall is required");
      }
      resolvedClient = candidate;
    }
    return resolvedClient;
  }

  function currentNow(override) {
    if (override !== undefined && override !== null) return Number(override);
    if (typeof opts.now === "function") return Number(opts.now());
    if (opts.now !== undefined && opts.now !== null) return Number(opts.now);
    return Date.now();
  }

  function enqueue(key, fn) {
    const prev = chains.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    chains.set(key, next);
    const cleanup = () => {
      if (chains.get(key) === next) chains.delete(key);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  async function pin({ key, channelId, rootTs, ts, tile = "to_do", source, meta, reason = "reply", now } = {}) {
    assertPinArgs("pin", { key, channelId, ts });
    cancelPendingPin(key);
    const effectiveRootTs = validSlackTs(rootTs) ? rootTs : ts;
    const resolvedTile = tile === "saved" ? "saved" : "to_do";

    return enqueue(key, async () => {
      const tsNow = currentNow(now);
      const prev = readJsonObject(todosFile)[key] || null;
      const baseAt = entryTouchedAt(prev);
      const prevTile = prev?.tile === "saved" ? "saved" : "to_do";
      const resolvedSource = source || defaultSource;
      const extra = {
        ...(resolvedSource ? { source: resolvedSource } : {}),
        ...(meta && typeof meta === "object" ? meta : {}),
      };
      if (prev?.ts === ts && prev?.channelId === channelId && prevTile === resolvedTile) {
        const nextEntry = { ...prev, ...extra, channelId, rootTs: effectiveRootTs, ts, updatedAt: tsNow };
        if (resolvedTile === "saved") nextEntry.tile = "saved";
        else delete nextEntry.tile;
        const patchRes = await patchSlackTodosFile(
          todosFile,
          [{ op: "set", id: key, baseAt, entry: nextEntry }],
          { lockDir }
        );
        if (patchRes.skipped.length > 0) {
          return {
            ok: false,
            op: "skipped",
            key,
            channelId,
            rootTs: effectiveRootTs,
            ts,
            tile: resolvedTile,
            reason,
            apiCalls: 0,
            patchSkipped: patchRes.skipped,
          };
        }
        return {
          ok: true,
          op: "noop",
          key,
          channelId,
          rootTs: effectiveRootTs,
          ts,
          tile: resolvedTile,
          reason,
          apiCalls: 0,
          patchApplied: patchRes.applied,
          patchSkipped: patchRes.skipped,
        };
      }
      const c = resolveClient();
      let apiCalls = 1;
      const addParams = resolvedTile === "saved"
        ? { item_id: channelId, item_type: "message", ts }
        : {
            item_id: channelId,
            item_type: "message",
            ts,
            todo_state: "to_do",
            date_due: Math.floor(tsNow / 1000),
          };
      const res = await c.apiCall("saved.add", addParams);
      if (res?.ok === false) throw new Error("saved.add not ok");
      const entry = {
        ...extra,
        channelId,
        rootTs: effectiveRootTs,
        ts,
        ...(resolvedTile === "saved" ? { tile: "saved" } : {}),
        addedAt: tsNow,
        updatedAt: tsNow,
      };
      const takeoverChannelRoot = !prev?.ts && !channelId.startsWith("D") && effectiveRootTs !== ts;
      const patchRes = await patchSlackTodosFile(
        todosFile,
        [{ op: "set", id: key, baseAt, entry }],
        { lockDir }
      );
      if (patchRes.skipped.length > 0) {
        return {
          ok: false,
          op: "skipped",
          key,
          channelId,
          rootTs: effectiveRootTs,
          ts,
          tile: resolvedTile,
          ...(prev?.ts ? { fromTs: prev.ts } : {}),
          reason,
          apiCalls,
          patchSkipped: patchRes.skipped,
        };
      }
      const siblingPatches = [];
      if (takeoverChannelRoot) {
        for (const [otherKey, otherEntry] of Object.entries(patchRes.state || {})) {
          if (
            otherKey !== key &&
            otherEntry?.ts === effectiveRootTs &&
            (!otherEntry.channelId || otherEntry.channelId === channelId)
          ) {
            siblingPatches.push({
              op: "set",
              id: otherKey,
              baseAt: entryTouchedAt(otherEntry),
              entry: { ...otherEntry, ts: null, addedAt: 0, updatedAt: tsNow },
            });
          }
        }
      }
      const oldTs = prev?.ts && prev.ts !== ts
        ? prev.ts
        : (takeoverChannelRoot ? effectiveRootTs : null);
      const deleteChannelId = prev?.ts && prev.ts !== ts ? (prev.channelId || channelId) : channelId;
      let cleanupError = null;
      if (oldTs) {
        try {
          apiCalls += 1;
          await deleteSavedIgnoringMissing(c, deleteChannelId, oldTs);
        } catch (err) {
          cleanupError = String(err?.message || err);
        }
      }
      const patchApplied = [...patchRes.applied];
      const patchSkipped = [...patchRes.skipped];
      if (siblingPatches.length > 0 && !cleanupError) {
        const siblingRes = await patchSlackTodosFile(todosFile, siblingPatches, { lockDir });
        patchApplied.push(...siblingRes.applied);
        patchSkipped.push(...siblingRes.skipped);
      }
      return {
        ok: true,
        op: prev?.ts ? "swap" : "add",
        key,
        channelId,
        rootTs: effectiveRootTs,
        ts,
        tile: resolvedTile,
        ...(prev?.ts ? { fromTs: prev.ts } : {}),
        reason,
        apiCalls,
        patchApplied,
        patchSkipped,
        ...(cleanupError ? { cleanupError, cleanupTs: oldTs } : {}),
      };
    });
  }

  async function unpin({ key, channelId, rootTs, source, meta, reason = "unpin", now } = {}) {
    if (typeof key !== "string" || !key.trim()) throw new TypeError("todoPin.unpin: key is required");
    cancelPendingPin(key);

    return enqueue(key, async () => {
      const tsNow = currentNow(now);
      const prev = readJsonObject(todosFile)[key] || null;
      const baseAt = entryTouchedAt(prev);
      let apiCalls = 0;
      if (prev?.ts) {
        const c = resolveClient();
        apiCalls += 1;
        await deleteSavedIgnoringMissing(c, prev.channelId || channelId, prev.ts);
      }
      const resolvedSource = source || prev?.source || defaultSource;
      let patchApplied = [];
      let patchSkipped = [];
      if (prev || channelId) {
        const patchRes = await patchSlackTodosFile(
          todosFile,
          [{
            op: "set",
            id: key,
            baseAt,
            entry: {
              ...(meta && typeof meta === "object" ? meta : {}),
              ...(resolvedSource ? { source: resolvedSource } : {}),
              channelId: channelId || prev?.channelId || "",
              rootTs: rootTs || prev?.rootTs || "",
              ts: null,
              addedAt: 0,
              updatedAt: tsNow,
            },
          }],
          { lockDir }
        );
        patchApplied = patchRes.applied;
        patchSkipped = patchRes.skipped;
      }
      if (patchSkipped.length > 0) {
        return {
          ok: false,
          op: "skipped",
          key,
          channelId: prev?.channelId || channelId || "",
          ts: prev?.ts || null,
          reason,
          apiCalls,
          patchApplied,
          patchSkipped,
        };
      }
      return {
        ok: true,
        op: prev?.ts ? "remove" : "noop",
        key,
        channelId: prev?.channelId || channelId || "",
        ts: prev?.ts || null,
        reason,
        apiCalls,
        patchApplied,
        patchSkipped,
      };
    });
  }

  async function expire({ now, filter } = {}) {
    const tsNow = currentNow(now);
    const todos = readJsonObject(todosFile);
    const ops = [];
    const patches = [];
    let apiCalls = 0;
    for (const [key, entry] of Object.entries(todos)) {
      if (typeof filter === "function" && !filter(key, entry)) continue;
      const ttl = entry?.tile === "saved" ? savedExpireMs : expireMs;
      if (entry?.ts && entry?.channelId && Number(entry.addedAt) > 0 && tsNow - Number(entry.addedAt) > ttl) {
        const baseAt = entryTouchedAt(entry);
        const expireReason = entry.tile === "saved" ? "expired_saved" : "expired_24h";
        try {
          const c = resolveClient();
          apiCalls += 1;
          await deleteSavedIgnoringMissing(c, entry.channelId, entry.ts);
          patches.push({
            op: "set",
            id: key,
            baseAt,
            entry: { ...entry, ts: null, addedAt: 0, updatedAt: tsNow },
          });
          ops.push({ id: key, op: "remove", reason: expireReason, channelId: entry.channelId, ts: entry.ts });
        } catch (err) {
          ops.push({ id: key, op: "remove_error", error: String(err?.message || err) });
        }
      } else if (entry && !entry.ts && tsNow - entryTouchedAt(entry) > pruneMs) {
        patches.push({ op: "delete", id: key, baseAt: entryTouchedAt(entry) });
      }
    }
    const patchResult = patches.length
      ? await patchSlackTodosFile(todosFile, patches, { lockDir })
      : { state: todos, applied: [], skipped: [] };
    return {
      ok: !ops.some((op) => String(op.op).endsWith("error")),
      ops,
      apiCalls,
      state: patchResult.state,
      patchApplied: patchResult.applied,
      patchSkipped: patchResult.skipped,
    };
  }

  return { pin, unpin, expire, schedulePin, cancelPendingPin, close };
}
