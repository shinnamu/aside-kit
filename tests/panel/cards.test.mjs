import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCards } from "../../panel/slack/cards.mjs";
import { createGate } from "../../panel/slack/gate.mjs";
import { buildRoutineDetailsModal, buildRoutineHistoryModal, buildRoutinesHomeView, readEdgesFromCmd, readRoutineById, readRoutineRuns, readRoutinesFromDb } from "../../panel/slack/cards/routines.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const OWNER = "UOWNER";
const sandbox = () => mkdtempSync(path.join(os.tmpdir(), "aside-kit-cards-"));
const makeGate = () => createGate({ ownerId: OWNER, stateDir: sandbox(), onError: () => {} });
const ownerPayload = { user: { id: OWNER }, user_id: OWNER };

async function createTempStateDb(t) {
  const dir = sandbox();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "state.db");
  const schemaAndData = [
    "CREATE TABLE routines (id TEXT PRIMARY KEY, name TEXT, status TEXT, rrule TEXT, next_run_at TEXT, prompt TEXT, session_config TEXT, channel_id TEXT, deleted_at TEXT);",
    "CREATE TABLE sessions (id TEXT PRIMARY KEY, routine_id TEXT, title TEXT, status TEXT, created_at INTEGER, updated_at INTEGER);",
    "INSERT INTO routines (id, name, status, rrule, next_run_at, prompt, session_config, channel_id, deleted_at) VALUES ('r1', 'Daily check', 'active', 'RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0', '2026-11-29T09:00:00Z', 'Check status.', '{\"model\":{\"modelId\":\"claude-sonnet-4\",\"thinkingLevel\":\"medium\"}}', 'C0123456789', NULL);",
    "INSERT INTO routines (id, name, status, rrule, next_run_at, prompt, session_config, channel_id, deleted_at) VALUES ('r2', 'Weekly review', 'paused', 'RRULE:FREQ=WEEKLY;BYDAY=MO;BYHOUR=10;BYMINUTE=0', NULL, 'Review tasks.', NULL, NULL, NULL);",
    "INSERT INTO routines (id, name, status, rrule, next_run_at, prompt, session_config, channel_id, deleted_at) VALUES ('r3', 'Deleted routine', 'active', 'RRULE:FREQ=DAILY', '2026-11-29T11:00:00Z', 'Skip me.', NULL, NULL, '2026-11-28T00:00:00Z');",
    "INSERT INTO sessions (id, routine_id, title, status, created_at, updated_at) VALUES ('s1', 'r1', 'Run 1', 'completed', 1764400000, 1764400095);",
    "INSERT INTO sessions (id, routine_id, title, status, created_at, updated_at) VALUES ('s2', 'r1', 'Run 2', 'failed', 1764313600, 1764313630);",
  ].join("\n");
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(schemaAndData);
    } finally {
      db.close();
    }
  } catch {
    execFileSync("sqlite3", [dbPath, schemaAndData], { encoding: "utf8" });
  }
  return dbPath;
}

test("createCards throws without a gate or with a gate that lacks the fail-closed checks", () => {
  assert.throws(() => createCards(), TypeError);
  assert.throws(() => createCards({}), TypeError);
  assert.throws(() => createCards({ gate: {} }), TypeError);
  assert.throws(() => createCards({ gate: { isHalted: () => false } }), TypeError);
  assert.throws(() => createCards({ gate: { isOwner: () => true } }), TypeError);
});

test("a halted gate refuses all four dispatch paths", async () => {
  const gate = makeGate();
  const cards = createCards({ gate, api: async () => ({ ok: true }), token: "T" });
  gate.halt("stop button");
  assert.equal(await cards.dispatchSlashCommand({ ...ownerPayload, command: "/routines", text: "ls" }), false);
  assert.equal(await cards.dispatchAction(ownerPayload, { action_id: "plan_feedback", value: "positive_feedback" }), false);
  assert.equal(await cards.dispatchViewSubmission({ ...ownerPayload, view: {} }), false);
  assert.equal(await cards.dispatchEvent({ type: "app_home_opened", user: OWNER }), false);
});

test("a non-owner is refused before any card runs", async () => {
  const gate = makeGate();
  let ran = 0;
  const cards = createCards({ cards: [{ id: "probe", onSlashCommand: () => { ran += 1; return true; } }], gate });
  assert.equal(await cards.dispatchSlashCommand({ user: { id: "UOTHER" }, command: "/routines", text: "ls" }), false);
  assert.equal(ran, 0);
});

test("a card that throws is logged and the other cards still run", async () => {
  const gate = makeGate();
  const logs = [];
  let ran = 0;
  const cards = createCards({
    cards: [
      { id: "broken", onSlashCommand: () => { throw new Error("boom"); } },
      { id: "healthy", onSlashCommand: () => { ran += 1; return true; } },
    ],
    gate,
    log: (...args) => logs.push(args),
  });
  assert.equal(await cards.dispatchSlashCommand({ ...ownerPayload, command: "/x" }), true);
  assert.equal(ran, 1);
  assert.equal(logs.some(([name, detail]) => name === "error" && /broken\.onSlashCommand boom/.test(detail)), true);
});

test("a user card passed in cards runs alongside the built-ins", async () => {
  const gate = makeGate();
  let seen = null;
  const cards = createCards({ cards: [{ id: "mine", onSlashCommand: (payload) => { seen = payload.command; return true; } }], gate });
  assert.deepEqual(cards.cards, ["plan", "table", "routines", "mine"]);
  assert.equal(await cards.dispatchSlashCommand({ ...ownerPayload, command: "/mine" }), true);
  assert.equal(seen, "/mine");
});

test("routines card has zero pulse references and zero direct process.env reads", () => {
  const routinesSrc = readFileSync(path.join(here, "../../panel/slack/cards/routines.mjs"), "utf8");
  const cardsSrc = readFileSync(path.join(here, "../../panel/slack/cards.mjs"), "utf8");
  assert.doesNotMatch(routinesSrc, /pulse/i);
  assert.doesNotMatch(routinesSrc, /24719/);
  assert.doesNotMatch(routinesSrc, /process\.env/);
  assert.doesNotMatch(cardsSrc, /process\.env/);
});

test("/routines ls reads Aside state.db directly and formats active and paused routines", async (t) => {
  const dbPath = await createTempStateDb(t);
  const gate = makeGate();
  const seen = [];
  const fetchFn = async (url, init = {}) => {
    seen.push({ url, init });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const cards = createCards({ gate, fetch: fetchFn, routinesDbPath: dbPath, timeZone: "UTC" });
  const handled = await cards.dispatchSlashCommand({
    ...ownerPayload,
    command: "/routines",
    text: "ls",
    response_url: "https://hooks.slack.com/commands/T1/2/3",
  });
  assert.equal(handled, true);
  assert.equal(seen.length, 1);
  const reply = seen[0];
  assert.match(String(reply.url), /hooks\.slack\.com/);
  const text = JSON.parse(reply.init.body).text;
  assert.match(text, /2 routines \(1 active, 1 paused\)/);
  assert.match(text, /Daily check - active, next 2026-11-29T09:00:00Z/);
  assert.match(text, /Weekly review - paused, no next run/);
  assert.doesNotMatch(text, /Deleted routine/);
});

test("missing state.db gives an honest error message", async (t) => {
  const dir = sandbox();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missingDb = path.join(dir, "missing.db");
  const gate = makeGate();
  const seen = [];
  const fetchFn = async (url, init = {}) => {
    seen.push({ url, init });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const cards = createCards({ gate, fetch: fetchFn, routinesDbPath: missingDb });
  await cards.dispatchSlashCommand({
    ...ownerPayload,
    command: "/routines",
    text: "ls",
    response_url: "https://hooks.slack.com/commands/T1/2/3",
  });
  const text = JSON.parse(seen[0].init.body).text;
  assert.match(text, /Routine list unavailable: Aside state\.db unavailable/);

  const direct = await readRoutinesFromDb(missingDb);
  assert.equal(direct.ok, false);
  assert.match(direct.error, /Aside state\.db unavailable/);
  assert.equal(await readRoutineById("r1", missingDb), null);
  assert.deepEqual(await readRoutineRuns("r1", missingDb), []);
});

test("plan_feedback is handled by the plan card", async () => {
  const gate = makeGate();
  const logs = [];
  const calls = [];
  const apiFn = async (method, token, body) => { calls.push({ method, body }); return { ok: true }; };
  const cards = createCards({ gate, api: apiFn, token: "T", log: (...args) => logs.push(args) });
  const payload = { user: { id: OWNER }, channel: { id: "D1" }, message: { ts: "1.1" } };
  const handled = await cards.dispatchAction(payload, { action_id: "plan_feedback", value: "positive_feedback" });
  assert.equal(handled, true);
  assert.equal(logs.some(([name, detail]) => name === "feedback" && /positive_feedback/.test(detail)), true);
  const unrelated = await cards.dispatchAction(payload, { action_id: "choice_1" });
  assert.equal(unrelated, false);
});

test("routines App Home, details modal (with Model chip), and history modal read real state.db", async (t) => {
  const dbPath = await createTempStateDb(t);
  const gate = makeGate();
  const apiCalls = [];
  const apiFn = async (method, token, body) => {
    apiCalls.push({ method, body });
    return { ok: true };
  };
  const cards = createCards({ gate, api: apiFn, token: "T", routinesDbPath: dbPath, timeZone: "UTC" });

  assert.equal(await cards.dispatchEvent({ type: "app_home_opened", tab: "home", user: OWNER }), true);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].method, "views.publish");
  const homeView = apiCalls[0].body.view;
  const serializedHome = JSON.stringify(homeView);
  assert.equal(homeView.blocks[0].type, "context");
  assert.equal(homeView.blocks[0].elements[0].text, "*1 active* · 1 paused");
  assert.equal(homeView.blocks.at(-1).elements[0].action_id, "routines_refresh");
  assert.match(serializedHome, /routines_refresh/);
  assert.match(serializedHome, /routine_menu/);
  assert.match(serializedHome, /Daily check/);
  assert.match(serializedHome, /<#C0123456789>/);

  assert.equal(await cards.dispatchAction(ownerPayload, { action_id: "routines_refresh" }), true);
  assert.equal(apiCalls.at(-1).method, "views.publish");

  assert.equal(
    await cards.dispatchAction(
      { ...ownerPayload, trigger_id: "trig_details" },
      { action_id: "routine_menu", selected_option: { value: "details:r1" } },
    ),
    true,
  );
  assert.equal(apiCalls.at(-1).method, "views.open");
  const detailsJson = JSON.stringify(apiCalls.at(-1).body.view);
  assert.match(detailsJson, /Check status\./);
  assert.match(detailsJson, /\*Model\*\\n`claude-sonnet-4` \(medium\)/);
  assert.match(detailsJson, /2 total/);

  assert.equal(
    await cards.dispatchAction(
      { ...ownerPayload, trigger_id: "trig_history" },
      { action_id: "routine_menu", selected_option: { value: "history:r1" } },
    ),
    true,
  );
  assert.equal(apiCalls.at(-1).method, "views.open");
  const historyView = apiCalls.at(-1).body.view;
  const historyJson = JSON.stringify(historyView);
  assert.equal(historyView.title.text, "Run history");
  assert.match(historyJson, /Completed/);
  assert.match(historyJson, /1m 35s/);
  assert.match(historyJson, /Failed/);
  assert.match(historyJson, /30s/);
  assert.match(historyJson, /Showing latest 2 runs · UTC/);

  assert.equal(
    await cards.dispatchAction(
      { ...ownerPayload, trigger_id: "trig_history_empty" },
      { action_id: "routine_menu", selected_option: { value: "history:r2" } },
    ),
    true,
  );
  assert.match(JSON.stringify(apiCalls.at(-1).body.view), /No runs yet/);
});

test("routines card accepts injectable loaders and normalizes both snake_case and camelCase rows", async () => {
  const gate = makeGate();
  const apiCalls = [];
  const apiFn = async (method, token, body) => {
    apiCalls.push({ method, body });
    return { ok: true };
  };
  const snakeRow = {
    id: "r9",
    name: "Snake routine",
    status: "active",
    rrule: "RRULE:FREQ=DAILY;BYHOUR=8;BYMINUTE=30",
    next_run_at: "2026-11-29T08:30:00Z",
    prompt: "Run checks.",
    session_config: { model: { modelId: "gpt-5", thinkingLevel: "high" } },
    channel_id: "C0123456789",
    run_count: 1,
    last_run_at: 1764400000,
    last_run_status: "completed",
  };
  const cards = createCards({
    gate,
    api: apiFn,
    token: "T",
    timeZone: "UTC",
    readRoutines: async () => [snakeRow],
    readRoutineById: async (id) => (id === "r9" ? snakeRow : null),
    readRoutineRuns: async () => [{ id: "s9", status: "idle", created_at: 1764400000, updated_at: 1764400045 }],
  });

  assert.equal(await cards.dispatchEvent({ type: "app_home_opened", tab: "home", user: OWNER }), true);
  assert.match(JSON.stringify(apiCalls[0].body.view), /Snake routine/);
  assert.match(JSON.stringify(apiCalls[0].body.view), /<#C0123456789>/);

  const details = buildRoutineDetailsModal(snakeRow, { timeZone: "UTC", now: Date.parse("2026-11-29T07:00:00Z") });
  assert.match(JSON.stringify(details), /`gpt-5` \(high\)/);

  const history = buildRoutineHistoryModal(snakeRow, [{ id: "s9", status: "completed", createdAt: 1764400000, updatedAt: 1764400045 }], { timeZone: "UTC" });
  assert.match(JSON.stringify(history), /Completed · 45s/);
});

test("exported readRoutineById and readRoutineRuns work directly as createCards loaders", async (t) => {
  const dbPath = await createTempStateDb(t);
  const gate = makeGate();
  const apiCalls = [];
  const cards = createCards({
    gate,
    api: async (method, _token, body) => {
      apiCalls.push({ method, body });
      return { ok: true };
    },
    token: "T",
    routinesDbPath: dbPath,
    timeZone: "UTC",
    readRoutineById,
    readRoutineRuns,
  });

  assert.equal((await readRoutineById("r1", dbPath))?.name, "Daily check");
  assert.equal((await readRoutineRuns("r1", dbPath)).length, 2);

  await cards.dispatchAction(
    { ...ownerPayload, trigger_id: "trig_d" },
    { action_id: "routine_menu", selected_option: { value: "details:r1" } },
  );
  assert.match(JSON.stringify(apiCalls.at(-1).body.view), /Check status\./);

  await cards.dispatchAction(
    { ...ownerPayload, trigger_id: "trig_h" },
    { action_id: "routine_menu", selected_option: { value: "history:r1" } },
  );
  assert.match(JSON.stringify(apiCalls.at(-1).body.view), /Showing latest 2 runs · UTC/);
});

test("Korean App Home formats RRULE schedules, preserves #channel tags, maps channel IDs, and renders describeRoutine metadata", async () => {
  const gate = makeGate();
  const apiCalls = [];
  const apiFn = async (method, _token, body) => {
    apiCalls.push({ method, body });
    return { ok: true };
  };
  const rows = [
    {
      id: "rk1",
      name: "아침 요약 · #inbox · 매일 11:00 (Light medium)",
      status: "active",
      rrule: "DTSTART;TZID=Asia/Seoul:20261214T110000\nRRULE:FREQ=DAILY;BYHOUR=11;BYMINUTE=0",
      next_run_at: "2026-12-18T02:00:00Z",
      prompt: "Read inbox desk.",
      channel_id: null,
      run_count: 4,
    },
    {
      id: "rk2",
      name: "출근 브리핑 · #work · 화~일 13:30 (Default high)",
      status: "active",
      rrule: "DTSTART;TZID=Asia/Seoul:20261216T133000\nRRULE:FREQ=WEEKLY;BYDAY=TU,WE,TH,FR,SA,SU;BYHOUR=13;BYMINUTE=30",
      next_run_at: "2026-12-17T04:30:00Z",
      prompt: "Read work desk.",
      channel_id: null,
      run_count: 2,
    },
    {
      id: "rk3",
      name: "야간 점검 · #ops · 매일 22:20 (Default high)",
      status: "active",
      rrule: "DTSTART;TZID=Asia/Seoul:20261215T222000\nRRULE:FREQ=DAILY;BYHOUR=22;BYMINUTE=20",
      next_run_at: "2026-12-17T13:20:00Z",
      prompt: "Read ops desk.",
      channel_id: null,
      run_count: 1,
    },
  ];
  const cards = createCards({
    gate,
    api: apiFn,
    token: "T",
    locale: "ko",
    timeZone: "Asia/Seoul",
    channelMap: { inbox: "C1111111111", work: "C2222222222" },
    describeRoutine: async (routine) => {
      if (routine.id === "rk1") {
        return {
          subtitle: "한시 점검 1 · 베타 체험 (~01/05)",
          summary: "매일 1건 요약 점검",
          notes: ["베타 체험 기간 감시 (~2027-01-05)"],
        };
      }
      if (routine.id === "rk2") throw new Error("ignore me");
      return null;
    },
    readRoutines: async () => rows,
    readRoutineById: async (id) => rows.find((r) => r.id === id) || null,
  });

  const now = Date.parse("2026-12-17T03:00:00Z");
  assert.equal(await cards.dispatchEvent({ type: "app_home_opened", tab: "home", user: OWNER }, { now }), true);
  const homeBlocks = apiCalls[0].body.view.blocks;
  const row1 = homeBlocks.find((b) => b.block_id === "routine_row_rk1").text.text;
  const row2 = homeBlocks.find((b) => b.block_id === "routine_row_rk2").text.text;
  const row3 = homeBlocks.find((b) => b.block_id === "routine_row_rk3").text.text;

  assert.equal(row1, "*아침 요약*  <#C1111111111>\n매일 11:00 · 다음 내일 11:00\n한시 점검 1 · 베타 체험 (~01/05)");
  assert.equal(row2, "*출근 브리핑*  <#C2222222222>\n화~일 13:30 · 다음 오늘 13:30");
  assert.equal(row3, "*야간 점검*  #ops\n매일 22:20 · 다음 오늘 22:20");

  assert.equal(
    await cards.dispatchAction(
      { ...ownerPayload, trigger_id: "trig_ko_details" },
      { action_id: "routine_menu", selected_option: { value: "details:rk1" } },
      { now },
    ),
    true,
  );
  const detailsJson = JSON.stringify(apiCalls.at(-1).body.view);
  assert.match(detailsJson, /\*일정\*\\n매일 11:00/);
  assert.match(detailsJson, /\*채널\*\\n<#C1111111111>/);
  assert.match(detailsJson, /\*요약\*/);
  assert.match(detailsJson, /매일 1건 요약 점검/);
  assert.match(detailsJson, /베타 체험 기간 감시/);

  const enCards = createCards({
    gate,
    api: apiFn,
    token: "T",
    timeZone: "Asia/Seoul",
    channelMap: { work: "C2222222222" },
    readRoutines: async () => [rows[1]],
  });
  assert.equal(await enCards.dispatchEvent({ type: "app_home_opened", tab: "home", user: OWNER }, { now }), true);
  const enRow = apiCalls.at(-1).body.view.blocks.find((b) => b.block_id === "routine_row_rk2").text.text;
  assert.equal(enRow, "*출근 브리핑*  <#C2222222222>\nEvery Tue-Sun 13:30 · Next today 13:30");
});

test("Edge section is omitted when neither edgeCmd nor readEdges is configured", async () => {
  const gate = makeGate();
  const apiCalls = [];
  const cards = createCards({
    gate,
    api: async (method, _token, body) => {
      apiCalls.push({ method, body });
      return { ok: true };
    },
    token: "T",
    timeZone: "UTC",
    readRoutines: async () => [{ id: "r1", name: "Daily check", status: "active", rrule: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0", next_run_at: "2026-12-19T09:00:00Z" }],
  });
  const now = Date.parse("2026-12-19T08:00:00Z");
  assert.equal(await cards.dispatchEvent({ type: "app_home_opened", tab: "home", user: OWNER }, { now }), true);
  const blocks = apiCalls[0].body.view.blocks;
  assert.equal(blocks.some((b) => b.block_id === "edge_home_header"), false);
  assert.equal(blocks.some((b) => String(b.block_id || "").startsWith("edge_")), false);
  assert.equal(blocks[0].elements[0].text, "*1 active*");
});

test("Edge section renders read-only rows in English and Korean across all statuses", async () => {
  const gate = makeGate();
  const apiCalls = [];
  const apiFn = async (method, _token, body) => {
    apiCalls.push({ method, body });
    return { ok: true };
  };
  const routines = [
    { id: "r1", name: "Daily check", status: "active", rrule: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0", next_run_at: "2026-12-19T09:00:00Z" },
  ];
  const longError = "timeout waiting for upstream endpoint " + "x".repeat(100);
  const watches = [
    {
      id: "w-active",
      name: "Active watch",
      enabled: true,
      status: "active",
      expires: "2027-01-03",
      once: true,
      fired_at: null,
      last_state: "0",
      last_checked_at: "2026-12-19T02:08:30Z",
      last_error: null,
      channel: "C1111111111",
      channel_name: "#journeys",
    },
    {
      id: "w-fired",
      name: "Fired watch",
      enabled: false,
      status: "fired",
      expires: null,
      once: true,
      firedAt: "2026-12-18T14:30:00Z",
      lastState: "1",
      lastCheckedAt: "2026-12-18T14:30:00Z",
      lastError: null,
      channel: "",
      channelName: "#alerts",
    },
    {
      id: "w-expired",
      name: "Expired watch",
      enabled: false,
      status: "expired",
      expires: "2026-12-01",
      last_checked_at: "not-a-timestamp",
    },
    {
      id: "w-disabled",
      name: "Disabled watch",
      enabled: false,
      status: "disabled",
    },
    {
      id: "w-error",
      name: "Error watch",
      enabled: true,
      status: "active",
      last_state: "error",
      last_error: longError,
      last_checked_at: 1766110110,
    },
  ];

  const enCards = createCards({
    gate,
    api: apiFn,
    token: "T",
    timeZone: "UTC",
    channelMap: { alerts: "C2222222222" },
    readRoutines: async () => routines,
    readEdges: async () => ({ ok: true, watches }),
  });
  const now = Date.parse("2026-12-19T08:00:00Z");
  assert.equal(await enCards.dispatchEvent({ type: "app_home_opened", tab: "home", user: OWNER }, { now }), true);
  const enBlocks = apiCalls.at(-1).body.view.blocks;
  assert.equal(enBlocks[0].elements[0].text, "*1 active* · Edge 2 active");
  assert.equal(enBlocks.find((b) => b.block_id === "edge_home_header").elements[0].text, "*Edge* · 5");

  const enRowBlocks = enBlocks.filter((b) => String(b.block_id || "").startsWith("edge_row_"));
  assert.equal(enRowBlocks.length, 5);
  for (const row of enRowBlocks) assert.equal(row.accessory, undefined);

  assert.equal(
    enBlocks.find((b) => b.block_id === "edge_row_w-active").text.text,
    "*Active watch*  <#C1111111111>\nActive · Checked Dec 19, 02:08 · Until 2027-01-03",
  );
  assert.equal(
    enBlocks.find((b) => b.block_id === "edge_row_w-fired").text.text,
    "*Fired watch*  <#C2222222222>\nFired · Fired Dec 18, 14:30",
  );
  assert.equal(
    enBlocks.find((b) => b.block_id === "edge_row_w-expired").text.text,
    "*Expired watch*\nExpired · Expired 2026-12-01",
  );
  assert.equal(
    enBlocks.find((b) => b.block_id === "edge_row_w-disabled").text.text,
    "*Disabled watch*\nOff",
  );
  const enErrLine = enBlocks.find((b) => b.block_id === "edge_row_w-error").text.text.split("\n")[1];
  assert.match(enErrLine, /Error: timeout waiting for upstream endpoint/);
  assert.match(enErrLine, /…$/);

  const koCards = createCards({
    gate,
    api: apiFn,
    token: "T",
    locale: "ko",
    timeZone: "UTC",
    channelMap: { alerts: "C2222222222" },
    readRoutines: async () => routines,
    readEdges: async () => watches,
  });
  assert.equal(await koCards.dispatchEvent({ type: "app_home_opened", tab: "home", user: OWNER }, { now }), true);
  const koBlocks = apiCalls.at(-1).body.view.blocks;
  assert.equal(koBlocks[0].elements[0].text, "*활성 1개* · Edge 활성 2개");
  assert.equal(
    koBlocks.find((b) => b.block_id === "edge_row_w-active").text.text,
    "*Active watch*  <#C1111111111>\n활성 · 최근 확인 12/19 02:08 · ~2027-01-03",
  );
  assert.equal(
    koBlocks.find((b) => b.block_id === "edge_row_w-fired").text.text,
    "*Fired watch*  <#C2222222222>\n발화됨 · 발화 12/18 14:30",
  );
  assert.equal(
    koBlocks.find((b) => b.block_id === "edge_row_w-expired").text.text,
    "*Expired watch*\n만료 · 만료 2026-12-01",
  );
  assert.equal(
    koBlocks.find((b) => b.block_id === "edge_row_w-disabled").text.text,
    "*Disabled watch*\n꺼짐",
  );
  assert.match(koBlocks.find((b) => b.block_id === "edge_row_w-error").text.text, /오류: timeout waiting for upstream endpoint/);

  const emptyView = buildRoutinesHomeView(
    { ok: true, measuredAt: "08:00", routines },
    { locale: "en", timeZone: "UTC", now, edges: [] },
  );
  assert.equal(emptyView.blocks[0].elements[0].text, "*1 active*");
  assert.equal(emptyView.blocks.find((b) => b.block_id === "edge_home_empty").elements[0].text, "No edge watches.");

  const koEmptyView = buildRoutinesHomeView(
    { ok: true, measuredAt: "08:00", routines },
    { locale: "ko", timeZone: "UTC", now, edges: [] },
  );
  assert.equal(koEmptyView.blocks.find((b) => b.block_id === "edge_home_empty").elements[0].text, "등록된 Edge 감시 없음.");

  const zeroActiveEn = buildRoutinesHomeView(
    { ok: true, measuredAt: "08:00", routines },
    { locale: "en", timeZone: "UTC", now, edges: [{ id: "d1", name: "Off watch", enabled: false, status: "disabled" }] },
  );
  assert.equal(zeroActiveEn.blocks[0].elements[0].text, "*1 active* · Edge 1");

  const zeroActiveKo = buildRoutinesHomeView(
    { ok: true, measuredAt: "08:00", routines },
    { locale: "ko", timeZone: "UTC", now, edges: [{ id: "d1", name: "Off watch", enabled: false, status: "disabled" }] },
  );
  assert.equal(zeroActiveKo.blocks[0].elements[0].text, "*활성 1개* · Edge 1개");
});

test("readEdges error or throw shows edge_home_error while preserving routines", async () => {
  const gate = makeGate();
  const apiCalls = [];
  const apiFn = async (method, _token, body) => {
    apiCalls.push({ method, body });
    return { ok: true };
  };
  const routines = [{ id: "r1", name: "Daily check", status: "active", rrule: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0", next_run_at: "2026-12-19T09:00:00Z" }];

  const errCards = createCards({
    gate,
    api: apiFn,
    token: "T",
    timeZone: "UTC",
    readRoutines: async () => routines,
    readEdges: async () => ({ ok: false, error: "edge backend down" }),
  });
  assert.equal(await errCards.dispatchEvent({ type: "app_home_opened", tab: "home", user: OWNER }), true);
  const errBlocks = apiCalls.at(-1).body.view.blocks;
  assert.ok(errBlocks.find((b) => b.block_id === "routine_row_r1"));
  assert.match(errBlocks.find((b) => b.block_id === "edge_home_error").text.text, /edge backend down/);

  const throwCards = createCards({
    gate,
    api: apiFn,
    token: "T",
    timeZone: "UTC",
    readRoutines: async () => routines,
    readEdges: async () => { throw new Error("boom edges"); },
  });
  assert.equal(await throwCards.dispatchEvent({ type: "app_home_opened", tab: "home", user: OWNER }), true);
  const throwBlocks = apiCalls.at(-1).body.view.blocks;
  assert.ok(throwBlocks.find((b) => b.block_id === "routine_row_r1"));
  assert.match(throwBlocks.find((b) => b.block_id === "edge_home_error").text.text, /boom edges/);
});

test("readEdgesFromCmd parses mock ls --json output and fails safely on error or bad JSON", async (t) => {
  const dir = sandbox();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writeScript = (name, body) => {
    const filePath = path.join(dir, name);
    writeFileSync(filePath, `#!/bin/sh\n${body}\n`, "utf8");
    chmodSync(filePath, 0o755);
    return filePath;
  };

  const okCmd = writeScript(
    "edge-ok.sh",
    `if [ "$1" = "ls" ] && [ "$2" = "--json" ]; then\n` +
    `  printf '{"watches":[{"id":"w1","name":"Sample watch","enabled":true,"status":"active","expires":"2027-01-03","once":true,"fired_at":null,"last_state":"0","last_checked_at":"2026-12-19T02:08:30+01:00","last_error":null,"channel":"C1111111111","channel_name":"#journeys"}]}'\n` +
    `else\n  exit 2\nfi`,
  );
  const okRes = await readEdgesFromCmd(okCmd);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.watches.length, 1);
  assert.equal(okRes.watches[0].id, "w1");
  assert.equal(okRes.watches[0].channelName, "#journeys");
  assert.equal(okRes.watches[0].lastCheckedAt, "2026-12-19T02:08:30+01:00");

  const failCmd = writeScript("edge-fail.sh", `echo "boom" >&2\nexit 1`);
  const failRes = await readEdgesFromCmd(failCmd);
  assert.equal(failRes.ok, false);
  assert.ok(failRes.error.length > 0);

  const badJsonCmd = writeScript("edge-bad.sh", `printf '{not-json'`);
  const badJsonRes = await readEdgesFromCmd(badJsonCmd);
  assert.equal(badJsonRes.ok, false);
  assert.ok(badJsonRes.error.length > 0);
});

test("buildRoutinesHomeView preserves bottom Refresh footer when blocks exceed 100", () => {
  const routines = Array.from({ length: 40 }, (_, i) => ({
    id: `r${i}`,
    name: `Routine ${i}`,
    status: "active",
    rrule: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    next_run_at: "2026-12-19T09:00:00Z",
  }));
  const watches = Array.from({ length: 20 }, (_, i) => ({
    id: `w${i}`,
    name: `Watch ${i}`,
    enabled: true,
    status: "active",
  }));
  const view = buildRoutinesHomeView(
    { ok: true, measuredAt: "08:00", routines },
    { locale: "en", timeZone: "UTC", now: Date.parse("2026-12-19T07:00:00Z"), edges: watches },
  );
  assert.equal(view.blocks.length, 100);
  const actionsBlock = view.blocks.at(-1);
  assert.equal(actionsBlock.type, "actions");
  assert.equal(actionsBlock.block_id, "routines_home_actions");
  assert.equal(actionsBlock.elements[0].action_id, "routines_refresh");
});
