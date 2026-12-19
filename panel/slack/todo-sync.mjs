import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "./state-dir.mjs";
import {
  DEFAULT_LOCK_DIR,
  EXPIRE_MS,
  createTodoPin,
  entryTouchedAt,
  patchSlackTodosFile,
  readJsonObject,
  validSlackTs,
  withSlackTodosLock,
} from "./todo-pin.mjs";

export { createTodoPin, patchSlackTodosFile, withSlackTodosLock };

let sqliteModulePromise = null;

async function getDatabaseSync() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import("node:sqlite")
      .then((mod) => (typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null))
      .catch(() => null);
  }
  return sqliteModulePromise;
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
}

function interpolateSql(sql, params) {
  let idx = 0;
  return sql.replace(/\?/g, () => sqlLiteral(params[idx++]));
}

async function openReadonlyDb(dbPath) {
  const DatabaseSync = await getDatabaseSync();
  if (DatabaseSync) {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    return {
      all(sql, ...params) {
        return db.prepare(sql).all(...params);
      },
      get(sql, ...params) {
        return db.prepare(sql).get(...params);
      },
      close() {
        try { db.close(); } catch {}
      },
    };
  }
  return {
    all(sql, ...params) {
      const rendered = interpolateSql(sql, params);
      const raw = execFileSync("sqlite3", ["-readonly", "-json", dbPath, rendered], { encoding: "utf8", timeout: 10000 }).trim();
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    },
    get(sql, ...params) {
      return this.all(sql, ...params)[0];
    },
    close() {},
  };
}

export const CLOSE_RE = /(?:^|\n)\s*(?:All set|Handed off)\.\s*$/;

const BOT_CONTEXT = "[Context] Chat messages since your last reply:";
const SUSP_CARD_GRACE_MS = 30_000;

function epochMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return NaN;
  return num > 1e12 ? num : num * 1000;
}

function parseJsonSafe(raw, fallback = null) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function extractUserText(raw) {
  const parsed = parseJsonSafe(raw, null);
  if (!Array.isArray(parsed)) return String(raw || "");
  return parsed
    .filter((entry) => entry?.role === "user")
    .map((entry) => (Array.isArray(entry.content) ? entry.content.map((part) => part?.text || "").join("\n") : String(entry.content || "")))
    .filter(Boolean)
    .join("\n");
}

function isBotOnlySession(db, sessionId, ownerId) {
  if (!ownerId) return false;
  try {
    const rows = db.all(
      "SELECT user_message FROM session_turns WHERE session_id = ? ORDER BY id DESC LIMIT 50",
      sessionId
    );
    if (!rows.length) return false;
    return rows.every((row) => {
      const text = extractUserText(row.user_message).trimStart();
      return text.startsWith(BOT_CONTEXT) && !text.includes(ownerId);
    });
  } catch {
    return false;
  }
}

function loadCandidates(db, todos, now) {
  const activeIds = Object.entries(todos)
    .filter(([id, entry]) => entry?.ts && /^[A-Za-z0-9_-]{4,80}$/.test(id))
    .map(([id]) => id);
  const cutoff = Math.floor(now / 1000) - 24 * 3600;
  const inClause = activeIds.length ? ` OR cc.session_id IN (${activeIds.map((id) => `'${id}'`).join(",")})` : "";
  const cols = new Set(db.all("PRAGMA table_info(sessions)").map((col) => col?.name));
  const archivedSelect = cols.has("archived_at") ? "s.archived_at," : "NULL AS archived_at,";
  const rows = db.all(`
    SELECT cc.id AS conversation_id, cc.session_id, cc.transport_channel_id, cc.transport_thread_id,
           s.status, ${archivedSelect} s.suspension, s.updated_at AS session_updated_at
    FROM channel_conversations cc
    JOIN sessions s ON s.id = cc.session_id
    WHERE cc.platform = 'slack'
      AND cc.session_id IS NOT NULL AND cc.session_id != ''
      AND s.parent_id IS NULL AND s.routine_id IS NULL
      AND s.ephemeral = 0 AND s.incognito = 0
      AND (s.updated_at >= ? OR cc.updated_at >= ?${inClause})
    ORDER BY cc.updated_at DESC
    LIMIT 200
  `, cutoff, cutoff);
  const seen = new Map();
  for (const row of rows) {
    if (!seen.has(row.session_id)) seen.set(row.session_id, row);
  }
  return [...seen.values()];
}

function latestSentOutbox(db, sessionId, conversationId) {
  const row = db.get(`
    SELECT id, desired_text, platform_message_ids, created_at, updated_at, delivered_at
    FROM channel_outbox
    WHERE session_id = ? AND conversation_id = ? AND state = 'sent'
      AND platform_message_ids IS NOT NULL AND platform_message_ids != ''
    ORDER BY updated_at DESC, rowid DESC
    LIMIT 1
  `, sessionId, conversationId);
  if (!row) return null;
  const ids = parseJsonSafe(row.platform_message_ids, []);
  const ts = Array.isArray(ids) ? ids.filter(validSlackTs).at(-1) || null : null;
  if (!ts) return null;
  return {
    id: String(row.id),
    ts,
    text: typeof row.desired_text === "string" ? row.desired_text : "",
    atMs: epochMs(row.delivered_at || row.updated_at || row.created_at),
  };
}

async function resolveSuspendedCardTs(client, channelId, rootTs, susp, prevTs, now) {
  const res = await client.apiCall("conversations.replies", { channel: channelId, ts: rootTs, limit: 200 });
  const botMsgs = (res?.messages || []).filter(
    (msg) => msg && validSlackTs(msg.ts) && (msg.bot_id || msg.subtype === "bot_message" || msg.app_id) &&
      ((typeof msg.text === "string" && msg.text.trim()) || (Array.isArray(msg.blocks) && msg.blocks.length > 0))
  );
  const createdMs = susp?.createdAt ? Date.parse(susp.createdAt) : NaN;
  if (Number.isFinite(createdMs)) {
    const fresh = botMsgs.filter((msg) => Number(msg.ts) * 1000 >= createdMs - 5_000 && msg.ts !== prevTs).at(-1);
    if (fresh) return { ready: true, ts: fresh.ts };
    if (now - createdMs < SUSP_CARD_GRACE_MS) return { ready: false, ts: null };
  }
  return { ready: true, ts: botMsgs.at(-1)?.ts || rootTs };
}

export async function syncFastSlackTodos(opts = {}) {
  const withMutex = typeof opts.withSlackTodoMutex === "function" ? opts.withSlackTodoMutex : (fn) => fn();
  return withMutex(() => syncFastSlackTodosUnlocked(opts));
}

async function syncFastSlackTodosUnlocked(opts = {}) {
  const client = typeof opts.client === "function" ? opts.client() : opts.client;
  if (!client || typeof client.apiCall !== "function") {
    throw new TypeError("syncFastSlackTodos: client.apiCall is required");
  }
  const hasExplicitNow = opts.now !== undefined && opts.now !== null;
  const now = hasExplicitNow
    ? Number(typeof opts.now === "function" ? opts.now() : opts.now)
    : Date.now();
  const home = opts.home || os.homedir();
  const asideDir = opts.asideDir || path.join(home, ".aside", "u", "0");
  const dbPath = opts.dbPath || path.join(asideDir, "state.db");
  const todosFile = opts.todosFile || path.join(opts.stateDir || resolveStateDir({}), "slack-todos.json");
  const lockDir = opts.lockDir || DEFAULT_LOCK_DIR;
  const ownerId = typeof opts.ownerId === "string" ? opts.ownerId.trim() : "";
  const settleMs = Number.isFinite(Number(opts.settleMs)) && Number(opts.settleMs) > 0
    ? Number(opts.settleMs)
    : 0;
  const scheduledOutbox = opts.scheduledOutbox instanceof Map ? opts.scheduledOutbox : null;
  if (settleMs > 0 && (!opts.todoPin || !scheduledOutbox)) {
    throw new TypeError("syncFastSlackTodos: settleMs > 0 requires shared todoPin and scheduledOutbox");
  }
  const onSettledPin = typeof opts.onSettledPin === "function" ? opts.onSettledPin : null;

  const todos = readJsonObject(todosFile);
  const todoPin = opts.todoPin || createTodoPin({
    client,
    todosFile,
    lockDir,
    defaultSource: "aside",
    ...(typeof opts.now === "function" ? { now: opts.now } : {}),
  });
  const ops = [];
  const patchApplied = [];
  const patchSkipped = [];
  let apiCalls = 0;
  let considered = 0;

  async function writeBotCheckpoint(sid, baseAt, entry) {
    const res = await patchSlackTodosFile(todosFile, [{ op: "set", id: sid, baseAt, entry }], { lockDir });
    patchApplied.push(...res.applied);
    patchSkipped.push(...res.skipped);
  }

  async function pinSwap(sid, channelId, rootTs, targetTs, extra, reason) {
    const res = await todoPin.pin({
      key: sid,
      channelId,
      rootTs,
      ts: targetTs,
      source: "aside",
      meta: extra,
      reason,
      now,
    });
    apiCalls += Number(res?.apiCalls) || 0;
    if (Array.isArray(res?.patchApplied)) patchApplied.push(...res.patchApplied);
    if (Array.isArray(res?.patchSkipped)) patchSkipped.push(...res.patchSkipped);
    if (res?.cleanupError) {
      ops.push({ id: sid, op: "cleanup_error", channelId, ts: res.cleanupTs, error: String(res.cleanupError) });
    }
    if (res?.op === "add" || res?.op === "swap") {
      ops.push({
        id: sid,
        op: res.op,
        reason,
        channelId,
        ts: targetTs,
        rootTs,
        ...(res.fromTs ? { fromTs: res.fromTs } : {}),
      });
    }
  }

  function scheduleOutboxPin(sid, channelId, rootTs, outbox, meta, reason) {
    if (scheduledOutbox?.get(sid) === outbox.id) return;
    scheduledOutbox?.set(sid, outbox.id);
    const fixedNow = hasExplicitNow && typeof opts.now !== "function" ? { now } : {};
    todoPin.schedulePin({
      delayMs: settleMs,
      key: sid,
      channelId,
      rootTs,
      ts: outbox.ts,
      source: "aside",
      meta,
      reason,
      ...fixedNow,
    }).then(
      (res) => {
        if (scheduledOutbox?.get(sid) === outbox.id) {
          scheduledOutbox.delete(sid);
        }
        if (res?.op === "add" || res?.op === "swap") {
          const settledOps = [];
          if (res.cleanupError) {
            settledOps.push({
              id: sid,
              op: "cleanup_error",
              channelId,
              ts: res.cleanupTs,
              error: String(res.cleanupError),
            });
          }
          settledOps.push({
            id: sid,
            op: res.op,
            reason,
            channelId,
            ts: outbox.ts,
            rootTs,
            ...(res.fromTs ? { fromTs: res.fromTs } : {}),
          });
          const settledNow = hasExplicitNow
            ? Number(typeof opts.now === "function" ? opts.now() : opts.now)
            : Date.now();
          try {
            onSettledPin?.(
              {
                ok: !settledOps.some((item) => String(item.op).endsWith("error")),
                now: settledNow,
                todosFile,
                considered: 1,
                ops: settledOps,
                apiCalls: Number(res?.apiCalls) || 0,
                slackTodos: readJsonObject(todosFile),
                patchApplied: Array.isArray(res?.patchApplied) ? res.patchApplied : [],
                patchSkipped: Array.isArray(res?.patchSkipped) ? res.patchSkipped : [],
              },
              { reason: "settled_pin" }
            );
          } catch {}
        }
      },
      (err) => {
        if (scheduledOutbox?.get(sid) === outbox.id) {
          scheduledOutbox.delete(sid);
        }
        try {
          opts.onError?.(err, { reason: "settled_pin" });
        } catch {}
      }
    );
  }

  async function unpin(sid, channelId, rootTs, extra, reason) {
    const res = await todoPin.unpin({
      key: sid,
      channelId,
      rootTs,
      source: "aside",
      meta: extra,
      reason,
      now,
    });
    apiCalls += Number(res?.apiCalls) || 0;
    if (Array.isArray(res?.patchApplied)) patchApplied.push(...res.patchApplied);
    if (Array.isArray(res?.patchSkipped)) patchSkipped.push(...res.patchSkipped);
    if (res?.op === "remove") {
      ops.push({ id: sid, op: "remove", reason, channelId: res.channelId, ts: res.ts });
    }
  }

  const db = await openReadonlyDb(dbPath);
  try {
    const rows = loadCandidates(db, todos, now);
    considered = rows.length;
    for (const row of rows) {
      const sid = row.session_id;
      const channelId = String(row.transport_channel_id || "").replace(/^slack:/, "");
      const rootTs = String(row.transport_thread_id || "").split(":").pop();
      if (!channelId || !validSlackTs(rootTs)) continue;
      const prev = todos[sid] || null;
      const baseAt = entryTouchedAt(prev);

      if (row.archived_at != null) {
        const pendingOutboxId = scheduledOutbox?.get(sid) || null;
        const cancelled = Boolean(todoPin.cancelPendingPin?.(sid));
        scheduledOutbox?.delete(sid);
        const latestPrev = readJsonObject(todosFile)[sid] || prev;
        const inFlightPin = Boolean(pendingOutboxId) && !cancelled;
        if (latestPrev?.ts || inFlightPin) {
          try {
            await unpin(sid, channelId, rootTs, {
              lastOutboxId: inFlightPin ? pendingOutboxId : (latestPrev?.lastOutboxId ?? null),
              lastSuspId: latestPrev?.lastSuspId ?? null,
            }, "archived");
          } catch (err) {
            ops.push({ id: sid, op: "remove_error", error: String(err?.message || err) });
          }
        }
        continue;
      }

      const susp = parseJsonSafe(row.suspension, null);
      const isSuspended = row.status === "suspended" || Boolean(susp && !susp.resolvedAt);
      if (isSuspended) {
        todoPin.cancelPendingPin?.(sid);
        scheduledOutbox?.delete(sid);
        const suspId = String(susp?.id || susp?.toolCallId || susp?.createdAt || row.session_updated_at);
        if (suspId !== prev?.lastSuspId) {
          if (isBotOnlySession(db, sid, ownerId)) {
            await writeBotCheckpoint(sid, baseAt, {
              source: "aside",
              channelId,
              rootTs,
              ts: prev?.ts ?? null,
              lastOutboxId: prev?.lastOutboxId ?? null,
              lastSuspId: suspId,
              addedAt: prev?.addedAt || 0,
              updatedAt: now,
            });
            continue;
          }
          try {
            apiCalls += 1;
            const resolved = await resolveSuspendedCardTs(client, channelId, rootTs, susp, prev?.ts, now);
            if (resolved.ready && resolved.ts) {
              await pinSwap(sid, channelId, rootTs, resolved.ts, {
                lastOutboxId: prev?.lastOutboxId ?? null,
                lastSuspId: suspId,
              }, "suspended");
            }
          } catch (err) {
            ops.push({ id: sid, op: prev?.ts ? "swap_error" : "add_error", error: String(err?.message || err) });
          }
        }
        continue;
      }

      if (row.status === "running") {
        const pendingOutboxId = scheduledOutbox?.get(sid) || null;
        const cancelled = Boolean(todoPin.cancelPendingPin?.(sid));
        scheduledOutbox?.delete(sid);
        const latestPrev = readJsonObject(todosFile)[sid] || prev;
        const inFlightPin = Boolean(pendingOutboxId) && !cancelled;
        if (latestPrev?.ts || inFlightPin) {
          try {
            await unpin(sid, channelId, rootTs, {
              lastOutboxId: inFlightPin ? pendingOutboxId : (latestPrev?.lastOutboxId ?? null),
              lastSuspId: latestPrev?.lastSuspId ?? null,
            }, "running");
          } catch (err) {
            ops.push({ id: sid, op: "remove_error", error: String(err?.message || err) });
          }
        }
        continue;
      }

      const outbox = latestSentOutbox(db, sid, row.conversation_id);
      if (outbox && outbox.id !== prev?.lastOutboxId) {
        const meta = { lastOutboxId: outbox.id, lastSuspId: prev?.lastSuspId ?? null };
        if (isBotOnlySession(db, sid, ownerId)) {
          todoPin.cancelPendingPin?.(sid);
          scheduledOutbox?.delete(sid);
          await writeBotCheckpoint(sid, baseAt, {
            source: "aside",
            channelId,
            rootTs,
            ts: prev?.ts ?? null,
            ...meta,
            addedAt: prev?.addedAt || 0,
            updatedAt: now,
          });
          continue;
        }
        const staleNew = !prev?.ts && Number.isFinite(outbox.atMs) && now - outbox.atMs > EXPIRE_MS;
        try {
          if (staleNew) {
            todoPin.cancelPendingPin?.(sid);
            scheduledOutbox?.delete(sid);
            await unpin(sid, channelId, rootTs, meta, "expired_24h");
          } else {
            const reason = CLOSE_RE.test(outbox.text) ? "outbox_closed" : "outbox";
            if (settleMs > 0 && typeof todoPin.schedulePin === "function") {
              scheduleOutboxPin(sid, channelId, rootTs, outbox, meta, reason);
            } else {
              scheduledOutbox?.delete(sid);
              await pinSwap(sid, channelId, rootTs, outbox.ts, meta, reason);
            }
          }
        } catch (err) {
          const opName = staleNew ? "remove_error" : (prev?.ts ? "swap_error" : "add_error");
          ops.push({ id: sid, op: opName, error: String(err?.message || err) });
        }
        continue;
      }
    }
  } finally {
    try { db.close(); } catch {}
  }

  const expireResult = await todoPin.expire({
    now,
    filter: (id, entry) => entry?.source === "aside" || (!entry?.source && /^[A-Za-z0-9_-]{1,80}$/.test(id)),
  });
  apiCalls += Number(expireResult?.apiCalls) || 0;
  if (Array.isArray(expireResult?.ops)) ops.push(...expireResult.ops);
  if (Array.isArray(expireResult?.patchApplied)) patchApplied.push(...expireResult.patchApplied);
  if (Array.isArray(expireResult?.patchSkipped)) patchSkipped.push(...expireResult.patchSkipped);

  return {
    ok: !ops.some((op) => String(op.op).endsWith("error")),
    now,
    todosFile,
    considered,
    ops,
    apiCalls,
    slackTodos: expireResult?.state || readJsonObject(todosFile),
    patchApplied,
    patchSkipped,
  };
}

export function createFastSlackTodoSync(opts = {}) {
  const enabled = opts.enabled !== false;
  const todosFile = opts.todosFile || path.join(opts.stateDir || resolveStateDir({}), "slack-todos.json");
  const lockDir = opts.lockDir || DEFAULT_LOCK_DIR;
  const todoPin = opts.todoPin || createTodoPin({
    client: opts.client,
    todosFile,
    lockDir,
    defaultSource: "aside",
    ...(typeof opts.now === "function" ? { now: opts.now } : {}),
  });
  const scheduledOutbox = opts.scheduledOutbox instanceof Map ? opts.scheduledOutbox : new Map();
  const syncOpts = {
    ...opts,
    todosFile,
    lockDir,
    todoPin,
    scheduledOutbox,
    onSettledPin: typeof opts.onSettledPin === "function"
      ? opts.onSettledPin
      : (result, meta) => {
          opts.onSuccess?.(result, meta);
        },
  };
  const health = {
    enabled,
    lastScheduledAt: null,
    lastStartedAt: null,
    lastFinishedAt: null,
    lastReason: null,
    lastOk: null,
    lastError: null,
    runCount: 0,
    successCount: 0,
    errorCount: 0,
    apiCalls: 0,
    considered: 0,
  };
  let running = false;
  let pending = false;
  let closed = false;
  let tail = Promise.resolve();

  async function runLoop(reason) {
    do {
      pending = false;
      health.lastStartedAt = new Date().toISOString();
      try {
        const result = await syncFastSlackTodos(syncOpts);
        health.runCount += 1;
        health.successCount += result.ok ? 1 : 0;
        health.errorCount += result.ok ? 0 : 1;
        health.lastOk = result.ok;
        health.lastError = result.ok ? null : "sync_ops_error";
        health.lastFinishedAt = new Date().toISOString();
        health.apiCalls = result.apiCalls;
        health.considered = result.considered;
        opts.onSuccess?.(result, { reason });
      } catch (err) {
        health.runCount += 1;
        health.errorCount += 1;
        health.lastOk = false;
        health.lastError = String(err?.message || err);
        health.lastFinishedAt = new Date().toISOString();
        try { opts.onError?.(err, { reason }); } catch {}
      }
    } while (pending && !closed);
    running = false;
  }

  function schedule(reason = "schedule") {
    if (!enabled || closed) return false;
    pending = true;
    health.lastScheduledAt = new Date().toISOString();
    health.lastReason = reason;
    if (running) return true;
    running = true;
    tail = runLoop(reason).catch(() => { running = false; });
    return true;
  }

  function close() {
    closed = true;
    pending = false;
    todoPin.close?.();
    scheduledOutbox.clear();
    return tail.finally(() => {
      todoPin.close?.();
      scheduledOutbox.clear();
    });
  }

  return {
    schedule,
    idle: () => tail,
    health: () => ({ ...health }),
    close,
  };
}
