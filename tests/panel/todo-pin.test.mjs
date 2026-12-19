import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  EXPIRE_MS,
  PRUNE_MS,
  SAVED_EXPIRE_MS,
  createTodoPin,
  readJsonObject,
} from "../../panel/slack/todo-pin.mjs";

function makeTempDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aside-kit-todo-pin-"));
  return {
    root,
    todosFile: path.join(root, "slack-todos.json"),
    lockDir: path.join(root, "todos.lock"),
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("pin adds saved item with source/meta, swaps on second reply, and noops on duplicate ts", async () => {
  const fx = makeTempDir();
  try {
    let nowMs = 1_800_000_000_000;
    const calls = [];
    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      defaultSource: "letta",
      now: () => nowMs,
      client: {
        async apiCall(method, params) {
          calls.push({ method, params });
          return { ok: true };
        },
      },
    });

    const r1 = await pinApi.pin({
      key: "letta:D0123456789:1797000000.000100",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
      meta: { agentId: "agent-1" },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.op, "add");
    assert.equal(r1.apiCalls, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "saved.add");
    assert.deepEqual(calls[0].params, {
      item_id: "D0123456789",
      item_type: "message",
      ts: "1797000010.000200",
      todo_state: "to_do",
      date_due: 1_800_000_000,
    });

    const state1 = readJsonObject(fx.todosFile);
    assert.deepEqual(state1["letta:D0123456789:1797000000.000100"], {
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
      source: "letta",
      agentId: "agent-1",
      addedAt: 1_800_000_000_000,
      updatedAt: 1_800_000_000_000,
    });

    nowMs += 5_000;
    const rDup = await pinApi.pin({
      key: "letta:D0123456789:1797000000.000100",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
      meta: { agentId: "agent-1" },
    });
    assert.equal(rDup.ok, true);
    assert.equal(rDup.op, "noop");
    assert.equal(rDup.apiCalls, 0);
    assert.equal(calls.length, 1);

    nowMs += 5_000;
    const r2 = await pinApi.pin({
      key: "letta:D0123456789:1797000000.000100",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000020.000300",
      source: "custom-agent",
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.op, "swap");
    assert.equal(r2.fromTs, "1797000010.000200");
    assert.equal(r2.apiCalls, 2);
    assert.equal(calls.length, 3);
    assert.equal(calls[1].method, "saved.add");
    assert.equal(calls[1].params.ts, "1797000020.000300");
    assert.equal(calls[2].method, "saved.delete");
    assert.equal(calls[2].params.ts, "1797000010.000200");

    const state2 = readJsonObject(fx.todosFile);
    assert.equal(state2["letta:D0123456789:1797000000.000100"].source, "custom-agent");
    assert.equal(state2["letta:D0123456789:1797000000.000100"].ts, "1797000020.000300");
  } finally {
    fx.cleanup();
  }
});

test("pin cleans up rootTs on first channel reply but not on first DM reply", async () => {
  const fx = makeTempDir();
  try {
    const calls = [];
    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      now: () => 1_800_000_000_000,
      client: {
        async apiCall(method, params) {
          calls.push({ method, params });
          return { ok: true };
        },
      },
    });

    const chanRes = await pinApi.pin({
      key: "bot:C0123456789:1797000000.000100",
      channelId: "C0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
    });
    assert.equal(chanRes.op, "add");
    assert.equal(chanRes.apiCalls, 2);
    assert.deepEqual(
      calls.map((c) => [c.method, c.params.item_id, c.params.ts]),
      [
        ["saved.add", "C0123456789", "1797000010.000200"],
        ["saved.delete", "C0123456789", "1797000000.000100"],
      ]
    );

    const dmRes = await pinApi.pin({
      key: "bot:D0123456789:1797000000.000100",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
    });
    assert.equal(dmRes.op, "add");
    assert.equal(dmRes.apiCalls, 1);
    assert.equal(calls.length, 3);
  } finally {
    fx.cleanup();
  }
});

test("pin ignores not_found during cleanup and preserves success on non-not_found cleanup error", async () => {
  const fx = makeTempDir();
  try {
    let failMode = "not_found";
    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      now: () => 1_800_000_000_000,
      client: {
        async apiCall(method) {
          if (method === "saved.delete") {
            throw new Error(failMode);
          }
          return { ok: true };
        },
      },
    });

    const r1 = await pinApi.pin({
      key: "k1",
      channelId: "C0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.cleanupError, undefined);

    failMode = "ratelimited";
    const r2 = await pinApi.pin({
      key: "k1",
      channelId: "C0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000020.000300",
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.op, "swap");
    assert.equal(r2.cleanupError, "ratelimited");
    assert.equal(readJsonObject(fx.todosFile).k1.ts, "1797000020.000300");
  } finally {
    fx.cleanup();
  }
});

test("unpin removes saved item, sets ts to null, and is noop when already unpinned", async () => {
  const fx = makeTempDir();
  try {
    let nowMs = 1_800_000_000_000;
    const calls = [];
    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      defaultSource: "letta",
      now: () => nowMs,
      client: {
        async apiCall(method, params) {
          calls.push({ method, params });
          return { ok: true };
        },
      },
    });

    await pinApi.pin({
      key: "k1",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
    });

    nowMs += 10_000;
    const u1 = await pinApi.unpin({ key: "k1", reason: "manual_done" });
    assert.equal(u1.ok, true);
    assert.equal(u1.op, "remove");
    assert.equal(u1.ts, "1797000010.000200");
    assert.equal(u1.apiCalls, 1);
    assert.equal(calls.at(-1).method, "saved.delete");
    assert.equal(readJsonObject(fx.todosFile).k1.ts, null);
    assert.equal(readJsonObject(fx.todosFile).k1.source, "letta");

    nowMs += 10_000;
    const u2 = await pinApi.unpin({ key: "k1" });
    assert.equal(u2.ok, true);
    assert.equal(u2.op, "noop");
    assert.equal(u2.ts, null);
    assert.equal(u2.apiCalls, 0);
    assert.equal(calls.length, 2);
  } finally {
    fx.cleanup();
  }
});

test("expire unpins >24h active entries preserving source/custom fields, prunes >7d inactive, and respects filter", async () => {
  const fx = makeTempDir();
  try {
    const baseMs = 1_800_000_000_000;
    fs.writeFileSync(
      fx.todosFile,
      JSON.stringify({
        "letta:expired": {
          channelId: "D0123456789",
          rootTs: "1797000000.000100",
          ts: "1797000010.000200",
          source: "letta",
          agentId: "agent-a",
          addedAt: baseMs - EXPIRE_MS - 1_000,
          updatedAt: baseMs - EXPIRE_MS - 1_000,
        },
        "other:skipped": {
          channelId: "C0123456789",
          rootTs: "1797000000.000100",
          ts: "1797000030.000200",
          source: "other",
          addedAt: baseMs - EXPIRE_MS - 1_000,
          updatedAt: baseMs - EXPIRE_MS - 1_000,
        },
        "letta:fresh": {
          channelId: "D0123456789",
          rootTs: "1797000000.000100",
          ts: "1797000040.000200",
          source: "letta",
          addedAt: baseMs - 60_000,
          updatedAt: baseMs - 60_000,
        },
        "letta:prune": {
          channelId: "D0123456789",
          rootTs: "1797000000.000100",
          ts: null,
          source: "letta",
          addedAt: 0,
          updatedAt: baseMs - PRUNE_MS - 1_000,
        },
      }, null, 2)
    );

    const calls = [];
    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      now: () => baseMs,
      client: {
        async apiCall(method, params) {
          calls.push({ method, params });
          return { ok: true };
        },
      },
    });

    const res = await pinApi.expire({
      filter: (key) => key.startsWith("letta:"),
    });
    assert.equal(res.ok, true);
    assert.equal(res.apiCalls, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "saved.delete");
    assert.equal(calls[0].params.ts, "1797000010.000200");
    assert.deepEqual(res.ops, [{
      id: "letta:expired",
      op: "remove",
      reason: "expired_24h",
      channelId: "D0123456789",
      ts: "1797000010.000200",
    }]);

    assert.equal(res.state["letta:expired"].ts, null);
    assert.equal(res.state["letta:expired"].source, "letta");
    assert.equal(res.state["letta:expired"].agentId, "agent-a");
    assert.equal(res.state["other:skipped"].ts, "1797000030.000200");
    assert.equal(res.state["letta:fresh"].ts, "1797000040.000200");
    assert.equal(res.state["letta:prune"], undefined);
  } finally {
    fx.cleanup();
  }
});

test("lazy client factory is not invoked during createTodoPin or noop pin", async () => {
  const fx = makeTempDir();
  try {
    let factoryCalls = 0;
    let nowMs = 1_800_000_000_000;
    fs.writeFileSync(
      fx.todosFile,
      JSON.stringify({
        "k1": {
          channelId: "D0123456789",
          rootTs: "1797000000.000100",
          ts: "1797000010.000200",
          addedAt: nowMs - 1_000,
          updatedAt: nowMs - 1_000,
        },
      })
    );

    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      now: () => nowMs,
      client: () => {
        factoryCalls += 1;
        return { async apiCall() { return { ok: true }; } };
      },
    });
    assert.equal(factoryCalls, 0);

    const noopRes = await pinApi.pin({
      key: "k1",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
    });
    assert.equal(noopRes.op, "noop");
    assert.equal(factoryCalls, 0);

    nowMs += 1_000;
    await pinApi.pin({
      key: "k1",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000020.000300",
    });
    assert.equal(factoryCalls, 1);

    nowMs += 1_000;
    await pinApi.pin({
      key: "k1",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000030.000400",
    });
    assert.equal(factoryCalls, 1);
  } finally {
    fx.cleanup();
  }
});

test("concurrent pin calls on the same key serialize in order without corrupting state", async () => {
  const fx = makeTempDir();
  try {
    const opsLog = [];
    let tick = 1_800_000_000_000;
    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      client: {
        async apiCall(method, params) {
          opsLog.push(`${method}:${params.ts}`);
          await new Promise((resolve) => setTimeout(resolve, method === "saved.add" ? 15 : 5));
          return { ok: true };
        },
      },
    });

    const p1 = pinApi.pin({
      key: "shared",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000010.000200",
      now: tick,
    });
    const p2 = pinApi.pin({
      key: "shared",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000020.000300",
      now: tick + 1_000,
    });
    const p3 = pinApi.pin({
      key: "shared",
      channelId: "D0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000030.000400",
      now: tick + 2_000,
    });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.op, "add");
    assert.equal(r2.op, "swap");
    assert.equal(r2.fromTs, "1797000010.000200");
    assert.equal(r3.op, "swap");
    assert.equal(r3.fromTs, "1797000020.000300");

    assert.deepEqual(opsLog, [
      "saved.add:1797000010.000200",
      "saved.add:1797000020.000300",
      "saved.delete:1797000010.000200",
      "saved.add:1797000030.000400",
      "saved.delete:1797000020.000300",
    ]);
    assert.equal(readJsonObject(fx.todosFile).shared.ts, "1797000030.000400");
  } finally {
    fx.cleanup();
  }
});

test("tile saved omits todo_state, expires at 72h, and swaps cleanly into to_do on thread reply", async () => {
  const fx = makeTempDir();
  try {
    const calls = [];
    const client = {
      async apiCall(method, params) {
        calls.push({ method, params });
        return { ok: true };
      },
    };
    const baseMs = 1_800_000_000_000;
    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      defaultSource: "letta",
      client,
    });

    const savedRes = await pinApi.pin({
      key: "letta:C0123456789:1797000000.000100",
      channelId: "C0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000000.000100",
      tile: "saved",
      reason: "proactive",
      now: baseMs,
    });
    assert.equal(savedRes.ok, true);
    assert.equal(savedRes.tile, "saved");
    assert.deepEqual(calls[0], {
      method: "saved.add",
      params: { item_id: "C0123456789", item_type: "message", ts: "1797000000.000100" },
    });
    assert.equal(readJsonObject(fx.todosFile)["letta:C0123456789:1797000000.000100"].tile, "saved");

    const at25h = await pinApi.expire({ now: baseMs + EXPIRE_MS + 3600_000 });
    assert.equal(at25h.ops.length, 0);
    assert.equal(readJsonObject(fx.todosFile)["letta:C0123456789:1797000000.000100"].ts, "1797000000.000100");

    const swapRes = await pinApi.pin({
      key: "letta:C0123456789:1797000000.000100",
      channelId: "C0123456789",
      rootTs: "1797000000.000100",
      ts: "1797000090.000200",
      tile: "to_do",
      reason: "reply",
      now: baseMs + EXPIRE_MS + 3700_000,
    });
    assert.equal(swapRes.op, "swap");
    assert.equal(swapRes.tile, "to_do");
    assert.equal(calls[1].params.todo_state, "to_do");
    assert.equal(calls[2].method, "saved.delete");
    assert.equal(calls[2].params.ts, "1797000000.000100");
    assert.equal(readJsonObject(fx.todosFile)["letta:C0123456789:1797000000.000100"].tile, undefined);

    await pinApi.pin({
      key: "letta:C0123456789:1797000500.000100",
      channelId: "C0123456789",
      rootTs: "1797000500.000100",
      ts: "1797000500.000100",
      tile: "saved",
      now: baseMs,
    });
    const at73h = await pinApi.expire({ now: baseMs + SAVED_EXPIRE_MS + 3600_000 });
    assert.equal(at73h.ops.some((op) => op.id === "letta:C0123456789:1797000500.000100" && op.reason === "expired_saved"), true);
    assert.equal(readJsonObject(fx.todosFile)["letta:C0123456789:1797000500.000100"].ts, null);
  } finally {
    fx.cleanup();
  }
});

function scheduledFixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fx = makeTempDir();
  t.after(fx.cleanup);
  const calls = [];
  const api = createTodoPin({ ...fx, client: {
    async apiCall(method, { ts }) { calls.push([method, ts]); return { ok: true }; },
  } });
  const schedule = (key, ts) => api.schedulePin({ key, ts, channelId: "D1", delayMs: 100 });
  return { api, calls, schedule };
}

test("schedulePin restarts the quiet window only for the same key", async t => {
  const { schedule, calls } = scheduledFixture(t);
  const first = schedule("a", "1.1");
  const other = schedule("b", "1.2");
  t.mock.timers.tick(60);
  const last = schedule("a", "1.3");
  assert.equal((await first).op, "cancelled");
  t.mock.timers.tick(40);
  await other;
  assert.deepEqual(calls, [["saved.add", "1.2"]]);
  t.mock.timers.tick(60);
  await last;
  assert.deepEqual(calls, [["saved.add", "1.2"], ["saved.add", "1.3"]]);
});

test("explicit pin, unpin, cancel, immediate schedule and close discard stale timers", async t => {
  const { api, calls, schedule } = scheduledFixture(t);
  const pending = ["a", "b", "c", "d", "e", "f"].map(key => schedule(key, "1.0"));
  await api.pin({ key: "a", channelId: "D1", ts: "1.1" });
  await api.unpin({ key: "b" });
  await api.schedulePin({ key: "c", channelId: "D1", ts: "1.2" });
  assert.equal(api.cancelPendingPin("d"), true);
  for (const key of ["a", "b", "c", "d"]) assert.equal(api.cancelPendingPin(key), false);
  api.close();
  t.mock.timers.tick(200);
  assert.ok((await Promise.all(pending)).every(result => result.op === "cancelled"));
  assert.deepEqual(calls, [["saved.add", "1.1"], ["saved.add", "1.2"]]);
});

test("invalid pin or schedulePin leaves an existing scheduled pin intact", async t => {
  const { api, calls, schedule } = scheduledFixture(t);
  const valid = schedule("a", "1.1");
  await assert.rejects(() => api.schedulePin({ key: "a", channelId: "D1", ts: "bad", delayMs: 100 }), TypeError);
  for (const delayMs of [NaN, Infinity, -1, 2_147_483_648, "100"]) {
    await assert.rejects(() => api.schedulePin({ key: "a", channelId: "D1", ts: "1.2", delayMs }), TypeError);
  }
  await assert.rejects(() => api.pin({ key: "a", channelId: "", ts: "1.2" }), TypeError);
  t.mock.timers.tick(100);
  const res = await valid;
  assert.equal(res.op, "add");
  assert.deepEqual(calls, [["saved.add", "1.1"]]);
});

test("pin clears sibling root entry on channel thread takeover in the same patch batch", async () => {
  const fx = makeTempDir();
  try {
    const t0 = 1_800_000_000_000;
    const t1 = t0 + 10_000;
    fs.writeFileSync(
      fx.todosFile,
      JSON.stringify({
        "routine:C1:100.1": {
          channelId: "C1",
          rootTs: "100.1",
          ts: "100.1",
          tile: "saved",
          source: "routine",
          addedAt: t0,
          updatedAt: t0,
        },
        "legacy:nochan": {
          rootTs: "100.1",
          ts: "100.1",
          addedAt: t0,
          updatedAt: t0,
        },
        "routine:C2:100.1": {
          channelId: "C2",
          rootTs: "100.1",
          ts: "100.1",
          source: "routine",
          addedAt: t0,
          updatedAt: t0,
        },
        "routine:C1:200.1": {
          channelId: "C1",
          rootTs: "200.1",
          ts: "200.1",
          source: "routine",
          addedAt: t0,
          updatedAt: t0,
        },
        "routine:D1:100.1": {
          channelId: "D1",
          rootTs: "100.1",
          ts: "100.1",
          source: "routine",
          addedAt: t0,
          updatedAt: t0,
        },
      }, null, 2)
    );

    const calls = [];
    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      defaultSource: "aside",
      client: {
        async apiCall(method, params) {
          calls.push([method, params.item_id, params.ts]);
          return { ok: true };
        },
      },
    });

    const chanRes = await pinApi.pin({
      key: "sess1",
      channelId: "C1",
      rootTs: "100.1",
      ts: "100.2",
      now: t1,
    });
    assert.equal(chanRes.ok, true);
    assert.equal(chanRes.op, "add");
    assert.equal(chanRes.apiCalls, 2);
    assert.deepEqual(calls, [
      ["saved.add", "C1", "100.2"],
      ["saved.delete", "C1", "100.1"],
    ]);
    assert.deepEqual(
      chanRes.patchApplied.map((p) => p.id).sort(),
      ["legacy:nochan", "routine:C1:100.1", "sess1"]
    );

    const state = readJsonObject(fx.todosFile);
    assert.equal(state.sess1.ts, "100.2");
    assert.equal(state["routine:C1:100.1"].ts, null);
    assert.equal(state["routine:C1:100.1"].addedAt, 0);
    assert.equal(state["routine:C1:100.1"].updatedAt, t1);
    assert.equal(state["routine:C1:100.1"].source, "routine");
    assert.equal(state["legacy:nochan"].ts, null);
    assert.equal(state["legacy:nochan"].addedAt, 0);
    assert.equal(state["legacy:nochan"].updatedAt, t1);
    assert.equal(state["routine:C2:100.1"].ts, "100.1");
    assert.equal(state["routine:C1:200.1"].ts, "200.1");

    const dmRes = await pinApi.pin({
      key: "dm-sess",
      channelId: "D1",
      rootTs: "100.1",
      ts: "100.2",
      now: t1 + 1_000,
    });
    assert.equal(dmRes.op, "add");
    assert.equal(dmRes.apiCalls, 1);
    assert.equal(readJsonObject(fx.todosFile)["routine:D1:100.1"].ts, "100.1");
  } finally {
    fx.cleanup();
  }
});

test("channel takeover preserves sibling root entry when primary key CAS is skipped", async () => {
  const fx = makeTempDir();
  try {
    const t0 = 1_800_000_000_000;
    const t1 = t0 + 10_000;
    fs.writeFileSync(
      fx.todosFile,
      JSON.stringify({
        "routine:C1:100.1": {
          channelId: "C1",
          rootTs: "100.1",
          ts: "100.1",
          tile: "saved",
          source: "routine",
          addedAt: t0,
          updatedAt: t0,
        },
      }, null, 2)
    );

    const calls = [];
    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      defaultSource: "aside",
      client: {
        async apiCall(method, params) {
          calls.push([method, params.item_id, params.ts]);
          if (method === "saved.add") {
            const cur = readJsonObject(fx.todosFile);
            cur.sess1 = {
              channelId: "C1",
              rootTs: "100.1",
              ts: "100.9",
              source: "aside",
              addedAt: t1 + 5_000,
              updatedAt: t1 + 5_000,
            };
            fs.writeFileSync(fx.todosFile, JSON.stringify(cur, null, 2));
          }
          return { ok: true };
        },
      },
    });

    const res = await pinApi.pin({
      key: "sess1",
      channelId: "C1",
      rootTs: "100.1",
      ts: "100.2",
      now: t1,
    });
    assert.equal(res.ok, false);
    assert.equal(res.op, "skipped");
    assert.deepEqual(calls, [["saved.add", "C1", "100.2"]]);
    const state = readJsonObject(fx.todosFile);
    assert.equal(state.sess1.ts, "100.9");
    assert.equal(state["routine:C1:100.1"].ts, "100.1");
  } finally {
    fx.cleanup();
  }
});

test("channel takeover preserves sibling root entry when saved.delete fails", async () => {
  const fx = makeTempDir();
  try {
    const t0 = 1_800_000_000_000;
    const t1 = t0 + 10_000;
    fs.writeFileSync(
      fx.todosFile,
      JSON.stringify({
        "routine:C1:100.1": {
          channelId: "C1",
          rootTs: "100.1",
          ts: "100.1",
          tile: "saved",
          source: "routine",
          addedAt: t0,
          updatedAt: t0,
        },
      }, null, 2)
    );

    const pinApi = createTodoPin({
      todosFile: fx.todosFile,
      lockDir: fx.lockDir,
      defaultSource: "aside",
      client: {
        async apiCall(method) {
          if (method === "saved.delete") throw new Error("ratelimited");
          return { ok: true };
        },
      },
    });

    const res = await pinApi.pin({
      key: "sess1",
      channelId: "C1",
      rootTs: "100.1",
      ts: "100.2",
      now: t1,
    });
    assert.equal(res.ok, true);
    assert.equal(res.op, "add");
    assert.match(res.cleanupError, /ratelimited/);
    const state = readJsonObject(fx.todosFile);
    assert.equal(state.sess1.ts, "100.2");
    assert.equal(state["routine:C1:100.1"].ts, "100.1");
  } finally {
    fx.cleanup();
  }
});
