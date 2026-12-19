import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  EXPIRE_MS,
  PRUNE_MS,
  readJsonObject,
} from "../../panel/slack/todo-pin.mjs";
import {
  createFastSlackTodoSync,
  createTodoPin,
  patchSlackTodosFile,
  syncFastSlackTodos,
  withSlackTodosLock,
} from "../../panel/slack/todo-sync.mjs";

function sqlLit(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
}

async function openWritableDb(dbPath) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    return {
      exec(sql) { db.exec(sql); },
      run(sql, ...params) { db.prepare(sql).run(...params); },
      close() { try { db.close(); } catch {} },
    };
  } catch {
    return {
      exec(sql) { execFileSync("sqlite3", [dbPath, sql], { encoding: "utf8" }); },
      run(sql, ...params) {
        let i = 0;
        const rendered = sql.replace(/\?/g, () => sqlLit(params[i++]));
        execFileSync("sqlite3", [dbPath, rendered], { encoding: "utf8" });
      },
      close() {},
    };
  }
}

async function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aside-kit-todo-sync-"));
  const dbPath = path.join(root, "state.db");
  const todosFile = path.join(root, "slack-todos.json");
  const lockDir = path.join(root, "todos.lock");

  const db = await openWritableDb(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      routine_id TEXT,
      status TEXT,
      suspension TEXT,
      ephemeral INTEGER DEFAULT 0,
      incognito INTEGER DEFAULT 0,
      archived_at INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE channel_conversations (
      id TEXT PRIMARY KEY,
      platform TEXT,
      session_id TEXT,
      transport_channel_id TEXT,
      transport_thread_id TEXT,
      updated_at INTEGER
    );
    CREATE TABLE channel_outbox (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      session_id TEXT,
      state TEXT,
      desired_text TEXT,
      platform_message_ids TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      delivered_at INTEGER
    );
    CREATE TABLE session_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      user_message TEXT
    );
  `);

  function addConversation({ id, convId = `conv_${id}`, channel = "D0123456789", rootTs = "1797000000.000100", status = "idle", suspension = null, archivedAt = null, updatedAt }) {
    const ts = updatedAt ?? Math.floor(Date.now() / 1000);
    db.run(
      "INSERT OR REPLACE INTO sessions (id, status, suspension, archived_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      id, status, suspension ? JSON.stringify(suspension) : null, archivedAt, ts
    );
    db.run(
      "INSERT OR REPLACE INTO channel_conversations (id, platform, session_id, transport_channel_id, transport_thread_id, updated_at) VALUES (?, 'slack', ?, ?, ?, ?)",
      convId, id, `slack:${channel}`, `slack:${channel}:${rootTs}`, ts
    );
  }

  function addOutbox({ id, sessionId, convId = `conv_${sessionId}`, text = "Done.\n\nAll set.", ts = "1797000010.000200", at }) {
    const stamp = at ?? Math.floor(Date.now() / 1000);
    db.run(
      "INSERT OR REPLACE INTO channel_outbox (id, conversation_id, session_id, state, desired_text, platform_message_ids, created_at, updated_at, delivered_at) VALUES (?, ?, ?, 'sent', ?, ?, ?, ?, ?)",
      id, convId, sessionId, text, JSON.stringify([ts]), stamp, stamp, stamp
    );
  }

  return {
    root,
    dbPath,
    todosFile,
    lockDir,
    db,
    addConversation,
    addOutbox,
    cleanup() {
      try { db.close(); } catch {}
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("syncFastSlackTodos rejects missing client fail-closed", async () => {
  await assert.rejects(
    () => syncFastSlackTodos({ dbPath: "/tmp/unused.db" }),
    /client\.apiCall is required/
  );
});

test("syncFastSlackTodos pins, swaps, skips bot-only threads for ownerId, and unpins on archive or 24h expiry", async () => {
  const fx = await makeFixture();
  try {
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;
    const calls = [];
    const client = {
      async apiCall(method, params) {
        calls.push({ method, params });
        return { ok: true };
      },
    };

    fx.addConversation({ id: "sess1", channel: "D0123456789", rootTs: "1799999900.000100", updatedAt: nowSec - 10 });
    fx.addOutbox({ id: "out1", sessionId: "sess1", text: "First reply", ts: "1799999910.000200", at: nowSec - 5 });

    fx.addConversation({ id: "botOnly", channel: "C0123456789", rootTs: "1799999920.000100", updatedAt: nowSec - 10 });
    fx.addOutbox({ id: "outBot", sessionId: "botOnly", text: "Auto notice", ts: "1799999925.000200", at: nowSec - 5 });
    fx.db.run(
      "INSERT INTO session_turns (session_id, user_message) VALUES (?, ?)",
      "botOnly",
      JSON.stringify([{ role: "user", content: "[Context] Chat messages since your last reply:\n[Bot]: Automated post" }])
    );

    const r1 = await syncFastSlackTodos({
      dbPath: fx.dbPath,
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      ownerId: "U0123456789",
      client,
      now: nowMs,
    });
    assert.equal(r1.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "saved.add");
    assert.equal(calls[0].params.ts, "1799999910.000200");
    assert.equal(r1.slackTodos.botOnly.ts, null);

    const r2 = await syncFastSlackTodos({
      dbPath: fx.dbPath,
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      ownerId: "U0123456789",
      client,
      now: nowMs + 5_000,
    });
    assert.equal(r2.apiCalls, 0);

    fx.addOutbox({ id: "out2", sessionId: "sess1", text: "Wrapped up.\n\nAll set.", ts: "1799999950.000300", at: nowSec + 10 });
    const r3 = await syncFastSlackTodos({
      dbPath: fx.dbPath,
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      ownerId: "U0123456789",
      client,
      now: nowMs + 15_000,
    });
    assert.equal(r3.ops[0].op, "swap");
    assert.equal(r3.ops[0].reason, "outbox_closed");
    assert.equal(calls.at(-2).method, "saved.add");
    assert.equal(calls.at(-1).method, "saved.delete");
    assert.equal(calls.at(-1).params.ts, "1799999910.000200");

    fx.db.run("UPDATE sessions SET archived_at = ? WHERE id = 'sess1'", nowSec + 20);
    const r4 = await syncFastSlackTodos({
      dbPath: fx.dbPath,
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      ownerId: "U0123456789",
      client,
      now: nowMs + 25_000,
    });
    assert.equal(r4.ops[0].op, "remove");
    assert.equal(r4.ops[0].reason, "archived");
    assert.equal(r4.slackTodos.sess1.ts, null);
  } finally {
    fx.cleanup();
  }
});

test("patchSlackTodosFile and createFastSlackTodoSync coalesce work cleanly", async () => {
  const fx = await makeFixture();
  try {
    await withSlackTodosLock(fx.lockDir, async () => {
      assert.equal(fs.existsSync(fx.lockDir), true);
    });
    assert.equal(fs.existsSync(fx.lockDir), false);

    const p1 = await patchSlackTodosFile(
      fx.todosFile,
      [{ op: "set", id: "s1", baseAt: 0, entry: { ts: "1799999900.000100", updatedAt: 100 } }],
      { lockDir: fx.lockDir }
    );
    assert.equal(p1.applied.length, 1);

    const p2 = await patchSlackTodosFile(
      fx.todosFile,
      [{ op: "set", id: "s1", baseAt: 50, entry: { ts: "1799999901.000100", updatedAt: 200 } }],
      { lockDir: fx.lockDir }
    );
    assert.equal(p2.skipped[0].reason, "newer_on_disk");

    let runs = 0;
    const syncer = createFastSlackTodoSync({
      dbPath: fx.dbPath,
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      ownerId: "U0123456789",
      client: { async apiCall() { return { ok: true }; } },
      onSuccess() { runs += 1; },
    });
    syncer.schedule("one");
    syncer.schedule("two");
    await syncer.idle();
    assert.ok(runs >= 1 && runs <= 2);
    assert.equal(syncer.health().lastOk, true);
  } finally {
    fx.cleanup();
  }
});

test("syncFastSlackTodos leaves external entries completely untouched while todoPin.expire handles them independently", async () => {
  const fx = await makeFixture();
  try {
    assert.equal(typeof createTodoPin, "function");
    const baseSec = 1_800_000_000;
    const baseMs = baseSec * 1000;
    const extKey = "letta:D0123456789:1797000000.000100";
    const calls = [];
    const client = {
      async apiCall(method, params) {
        calls.push({ method, params });
        return { ok: true };
      },
    };

    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      defaultSource: "letta",
      now: () => baseMs,
      client,
    });
    await pinApi.pin({
      key: extKey,
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
    });

    fx.addConversation({ id: "aside1", channel: "D0123456789", rootTs: "1799999900.000100", updatedAt: baseSec - 10 });
    fx.addOutbox({ id: "out1", sessionId: "aside1", text: "Reply", ts: "1799999910.000200", at: baseSec - 5 });

    const rFresh = await syncFastSlackTodos({
      dbPath: fx.dbPath,
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      ownerId: "U0123456789",
      client,
      now: baseMs + 60_000,
    });
    assert.equal(rFresh.ok, true);
    assert.equal(rFresh.slackTodos[extKey].ts, "1797000010.000200");
    assert.equal(rFresh.slackTodos[extKey].source, "letta");
    assert.equal(rFresh.slackTodos.aside1.ts, "1799999910.000200");

    const after24h = baseMs + EXPIRE_MS + 65_000;
    const rAsideExpired = await syncFastSlackTodos({
      dbPath: fx.dbPath,
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      ownerId: "U0123456789",
      client,
      now: after24h,
    });
    assert.equal(rAsideExpired.ok, true);
    assert.equal(rAsideExpired.slackTodos.aside1.ts, null);
    assert.equal(rAsideExpired.slackTodos[extKey].ts, "1797000010.000200");
    assert.deepEqual(
      calls.filter((c) => c.method === "saved.delete").map((c) => c.params.ts),
      ["1799999910.000200"]
    );

    const rCoreExpired = await pinApi.expire({ now: after24h });
    assert.equal(rCoreExpired.ok, true);
    assert.equal(rCoreExpired.state[extKey].ts, null);
    assert.equal(rCoreExpired.state[extKey].source, "letta");
    assert.deepEqual(
      calls.filter((c) => c.method === "saved.delete").map((c) => c.params.ts),
      ["1799999910.000200", "1797000010.000200"]
    );

    const after7d = after24h + PRUNE_MS + 5_000;
    const rAsidePruned = await syncFastSlackTodos({
      dbPath: fx.dbPath,
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      ownerId: "U0123456789",
      client,
      now: after7d,
    });
    assert.equal(rAsidePruned.ok, true);
    assert.equal(rAsidePruned.slackTodos.aside1, undefined);
    assert.equal(rAsidePruned.slackTodos[extKey].source, "letta");

    const rCorePruned = await pinApi.expire({ now: after7d });
    assert.equal(rCorePruned.ok, true);
    assert.equal(rCorePruned.state[extKey], undefined);
    assert.equal(readJsonObject(fx.todosFile)[extKey], undefined);
  } finally {
    fx.cleanup();
  }
});

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

test("createFastSlackTodoSync with settleMs pins once across 2s re-polls without resetting timer and invokes onSuccess", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fx = await makeFixture();
  t.after(fx.cleanup);

  const nowSec = Math.floor(Date.now() / 1000);
  const calls = [];
  const events = [];
  let resolveSettled;
  const settledDone = new Promise((resolve) => { resolveSettled = resolve; });

  fx.addConversation({ id: "sess1", channel: "D0123456789", rootTs: "1799999900.000100", status: "idle", updatedAt: nowSec - 10 });
  fx.addOutbox({ id: "out1", sessionId: "sess1", text: "First reply", ts: "1799999910.000200", at: nowSec - 5 });

  const syncer = createFastSlackTodoSync({
    dbPath: fx.dbPath,
    todosFile: fx.todosFile,
    lockDir: fx.lockDir,
    settleMs: 15_000,
    client: {
      async apiCall(method, params) {
        calls.push({ method, params });
        return { ok: true };
      },
    },
    onSuccess(result, meta) {
      events.push({ result, meta });
      if (meta?.reason === "settled_pin") resolveSettled({ result, meta });
    },
  });

  syncer.schedule("poll-0");
  await syncer.idle();
  assert.equal(calls.length, 0);

  for (let i = 1; i <= 7; i += 1) {
    t.mock.timers.tick(2_000);
    syncer.schedule(`poll-${i}`);
    await syncer.idle();
  }
  assert.equal(calls.length, 0, "14s elapsed: still waiting for 15s settle window");

  t.mock.timers.tick(1_000);
  const settled = await settledDone;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "saved.add");
  assert.equal(calls[0].params.ts, "1799999910.000200");
  assert.equal(settled.result.ok, true);
  assert.equal(settled.result.ops.length, 1);
  assert.equal(settled.result.ops[0].id, "sess1");
  assert.equal(settled.result.ops[0].op, "add");
  assert.equal(settled.result.ops[0].reason, "outbox");
  assert.equal(readJsonObject(fx.todosFile).sess1.ts, "1799999910.000200");
  assert.equal(readJsonObject(fx.todosFile).sess1.lastOutboxId, "out1");

  t.mock.timers.tick(2_000);
  syncer.schedule("poll-after");
  await syncer.idle();
  assert.equal(calls.length, 1, "re-polling after settle does not duplicate pin");
  assert.equal(events.filter((e) => e.meta?.reason === "settled_pin").length, 1);

  await syncer.close();
});

test("createFastSlackTodoSync delayed pin uses fire-time Date.now() when opts.now is omitted", async (t) => {
  const scheduleAt = 1_800_000_000_000;
  const settleMs = 15_000;
  const fireAt = scheduleAt + settleMs;
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: scheduleAt });
  const fx = await makeFixture();
  t.after(fx.cleanup);

  const nowSec = Math.floor(scheduleAt / 1000);
  const calls = [];
  let resolveSettled;
  const settledDone = new Promise((resolve) => { resolveSettled = resolve; });

  fx.addConversation({ id: "sess1", channel: "D0123456789", rootTs: "1799999900.000100", status: "idle", updatedAt: nowSec - 10 });
  fx.addOutbox({ id: "out1", sessionId: "sess1", text: "Reply", ts: "1799999910.000200", at: nowSec - 5 });

  const syncer = createFastSlackTodoSync({
    dbPath: fx.dbPath,
    todosFile: fx.todosFile,
    lockDir: fx.lockDir,
    settleMs,
    client: {
      async apiCall(method, params) {
        calls.push({ method, params });
        return { ok: true };
      },
    },
    onSuccess(result, meta) {
      if (meta?.reason === "settled_pin") resolveSettled(result);
    },
  });

  syncer.schedule("poll");
  await syncer.idle();
  assert.equal(calls.length, 0);
  assert.equal(readJsonObject(fx.todosFile).sess1, undefined);

  t.mock.timers.tick(settleMs - 1);
  await flushMicrotasks();
  assert.equal(calls.length, 0);
  assert.equal(readJsonObject(fx.todosFile).sess1, undefined);

  t.mock.timers.tick(1);
  const settled = await settledDone;
  const entry = readJsonObject(fx.todosFile).sess1;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "saved.add");
  assert.equal(calls[0].params.date_due, Math.floor(fireAt / 1000));
  assert.equal(settled.now, fireAt);
  assert.equal(entry.addedAt, fireAt);
  assert.equal(entry.updatedAt, fireAt);
  assert.notEqual(entry.addedAt, scheduleAt);
  await syncer.close();
});

test("createFastSlackTodoSync cancels pending scheduled pin with 0 API calls when session transitions to running", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fx = await makeFixture();
  t.after(fx.cleanup);

  const nowSec = Math.floor(Date.now() / 1000);
  const calls = [];
  const settledEvents = [];

  fx.addConversation({ id: "sess1", channel: "D0123456789", rootTs: "1799999900.000100", status: "idle", updatedAt: nowSec - 10 });
  fx.addOutbox({ id: "out1", sessionId: "sess1", text: "Reply", ts: "1799999910.000200", at: nowSec - 5 });

  const syncer = createFastSlackTodoSync({
    dbPath: fx.dbPath,
    todosFile: fx.todosFile,
    lockDir: fx.lockDir,
    settleMs: 15_000,
    client: {
      async apiCall(method, params) {
        calls.push({ method, params });
        return { ok: true };
      },
    },
    onSuccess(result, meta) {
      if (meta?.reason === "settled_pin") settledEvents.push(result);
    },
  });

  syncer.schedule("poll-idle");
  await syncer.idle();
  assert.equal(calls.length, 0);

  t.mock.timers.tick(5_000);
  fx.db.run("UPDATE sessions SET status = 'running', updated_at = ? WHERE id = 'sess1'", nowSec);
  syncer.schedule("poll-running");
  await syncer.idle();

  t.mock.timers.tick(20_000);
  await flushMicrotasks();

  assert.equal(calls.length, 0);
  assert.equal(settledEvents.length, 0);
  assert.equal(readJsonObject(fx.todosFile).sess1, undefined);

  await syncer.close();
});

test("running status immediately unpins existing pin with reason running and skips new pins until idle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fx = await makeFixture();
  t.after(fx.cleanup);

  const nowSec = Math.floor(Date.now() / 1000);
  const calls = [];
  const client = {
    async apiCall(method, params) {
      calls.push({ method, params });
      return { ok: true };
    },
  };

  fx.addConversation({ id: "sess1", channel: "D0123456789", rootTs: "1799999900.000100", status: "idle", updatedAt: nowSec - 10 });
  fx.addOutbox({ id: "out1", sessionId: "sess1", text: "Turn 1", ts: "1799999910.000200", at: nowSec - 5 });

  const rPin = await syncFastSlackTodos({
    dbPath: fx.dbPath,
    todosFile: fx.todosFile,
    lockDir: fx.lockDir,
    client,
    now: nowSec * 1000,
  });
  assert.equal(rPin.ops[0].op, "add");
  assert.equal(readJsonObject(fx.todosFile).sess1.ts, "1799999910.000200");

  fx.addOutbox({ id: "out2", sessionId: "sess1", text: "Turn 2 streaming", ts: "1799999920.000300", at: nowSec + 4 });
  fx.db.run("UPDATE sessions SET status = 'running', updated_at = ? WHERE id = 'sess1'", nowSec + 5);
  const rRun = await syncFastSlackTodos({
    dbPath: fx.dbPath,
    todosFile: fx.todosFile,
    lockDir: fx.lockDir,
    client,
    now: (nowSec + 5) * 1000,
  });
  assert.equal(rRun.ops.length, 1);
  assert.equal(rRun.ops[0].op, "remove");
  assert.equal(rRun.ops[0].reason, "running");
  assert.equal(calls.at(-1).method, "saved.delete");
  assert.equal(calls.at(-1).params.ts, "1799999910.000200");
  assert.equal(rRun.slackTodos.sess1.ts, null);
  assert.equal(rRun.slackTodos.sess1.lastOutboxId, "out1");

  await assert.rejects(
    () => syncFastSlackTodos({
      dbPath: fx.dbPath,
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      settleMs: 15_000,
      client,
      now: (nowSec + 6) * 1000,
    }),
    /settleMs > 0 requires shared todoPin and scheduledOutbox/
  );

  let resolveSettled;
  const settledDone = new Promise((resolve) => { resolveSettled = resolve; });
  const syncer = createFastSlackTodoSync({
    dbPath: fx.dbPath,
    todosFile: fx.todosFile,
    lockDir: fx.lockDir,
    settleMs: 15_000,
    client,
    onSuccess(result, meta) {
      if (meta?.reason === "settled_pin") resolveSettled(result);
    },
  });

  const beforeRunningCalls = calls.length;
  syncer.schedule("still-running");
  await syncer.idle();
  t.mock.timers.tick(20_000);
  await flushMicrotasks();
  assert.equal(calls.length, beforeRunningCalls, "must not pin or schedule while running");

  fx.db.run("UPDATE sessions SET status = 'idle', updated_at = ? WHERE id = 'sess1'", nowSec + 10);
  syncer.schedule("now-idle");
  await syncer.idle();
  assert.equal(calls.length, beforeRunningCalls);

  t.mock.timers.tick(15_000);
  const settled = await settledDone;
  assert.equal(settled.ops[0].op, "add");
  assert.equal(settled.ops[0].ts, "1799999920.000300");
  assert.equal(readJsonObject(fx.todosFile).sess1.ts, "1799999920.000300");

  await syncer.close();
});

test("isSuspended pins immediately without settle delay and cancels any pending outbox timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fx = await makeFixture();
  t.after(fx.cleanup);

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const calls = [];
  const settledEvents = [];

  fx.addConversation({ id: "sess1", channel: "D0123456789", rootTs: "1799999900.000100", status: "idle", updatedAt: nowSec - 10 });
  fx.addOutbox({ id: "out1", sessionId: "sess1", text: "Pre-card reply", ts: "1799999910.000200", at: nowSec - 5 });

  const syncer = createFastSlackTodoSync({
    dbPath: fx.dbPath,
    todosFile: fx.todosFile,
    lockDir: fx.lockDir,
    settleMs: 15_000,
    client: {
      async apiCall(method, params) {
        calls.push({ method, params });
        if (method === "conversations.replies") {
          return {
            ok: true,
            messages: [
              { ts: "1799999930.000400", bot_id: "B0123456789", text: "Approval required" },
            ],
          };
        }
        return { ok: true };
      },
    },
    onSuccess(result, meta) {
      if (meta?.reason === "settled_pin") settledEvents.push(result);
    },
  });

  syncer.schedule("poll-idle");
  await syncer.idle();
  assert.equal(calls.length, 0);

  fx.addConversation({
    id: "sess1",
    channel: "D0123456789",
    rootTs: "1799999900.000100",
    status: "suspended",
    suspension: { id: "susp-1", createdAt: new Date(nowMs - 1_000).toISOString() },
    updatedAt: nowSec,
  });

  syncer.schedule("poll-suspended");
  await syncer.idle();

  assert.deepEqual(
    calls.map((c) => [c.method, c.params.ts]),
    [
      ["conversations.replies", "1799999900.000100"],
      ["saved.add", "1799999930.000400"],
    ]
  );
  assert.equal(readJsonObject(fx.todosFile).sess1.ts, "1799999930.000400");

  t.mock.timers.tick(20_000);
  await flushMicrotasks();
  assert.equal(calls.length, 2, "cancelled outbox timer must not fire after suspended pin");
  assert.equal(settledEvents.length, 0);
  assert.equal(readJsonObject(fx.todosFile).sess1.ts, "1799999930.000400");

  await syncer.close();
});

test("createFastSlackTodoSync.close cancels pending scheduled timers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fx = await makeFixture();
  t.after(fx.cleanup);

  const nowSec = Math.floor(Date.now() / 1000);
  const calls = [];

  fx.addConversation({ id: "sess1", channel: "D0123456789", rootTs: "1799999900.000100", status: "idle", updatedAt: nowSec - 10 });
  fx.addOutbox({ id: "out1", sessionId: "sess1", text: "Reply", ts: "1799999910.000200", at: nowSec - 5 });

  const syncer = createFastSlackTodoSync({
    dbPath: fx.dbPath,
    todosFile: fx.todosFile,
    lockDir: fx.lockDir,
    settleMs: 15_000,
    client: {
      async apiCall(method, params) {
        calls.push({ method, params });
        return { ok: true };
      },
    },
  });

  syncer.schedule("poll");
  await syncer.idle();
  assert.equal(calls.length, 0);

  t.mock.timers.tick(5_000);
  await syncer.close();

  t.mock.timers.tick(20_000);
  await flushMicrotasks();

  assert.equal(calls.length, 0);
  assert.equal(readJsonObject(fx.todosFile).sess1, undefined);
});
