import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCards } from "../../panel/slack/cards.mjs";
import { createGate } from "../../panel/slack/gate.mjs";

const OWNER = "UOWNER";
const sandbox = () => mkdtempSync(path.join(os.tmpdir(), "aside-kit-cards-"));
const makeGate = () => createGate({ ownerId: OWNER, stateDir: sandbox(), onError: () => {} });
const ownerPayload = { user: { id: OWNER }, user_id: OWNER };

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

function routinesEnv(t) {
  const stateDir = sandbox();
  writeFileSync(path.join(stateDir, "daemon.token"), "t".repeat(64));
  const saved = process.env.ASIDE_PULSE_STATE_DIR;
  process.env.ASIDE_PULSE_STATE_DIR = stateDir;
  t.after(() => {
    if (saved === undefined) delete process.env.ASIDE_PULSE_STATE_DIR;
    else process.env.ASIDE_PULSE_STATE_DIR = saved;
  });
}

const routinePayload = {
  ok: true,
  measuredAt: "09:15",
  counts: { active: 1, regular: 1, oneOff: 0, paused: 1 },
  routines: [
    { name: "Daily check", status: "active", nextRunAt: "2026-11-29T09:00:00Z" },
    { name: "Weekly review", status: "paused", nextRunAt: "" },
  ],
};

test("/routines ls sends the Bearer header to the contract host and port and formats the list", async (t) => {
  routinesEnv(t);
  const gate = makeGate();
  const seen = [];
  const fetchFn = async (url, init = {}) => {
    seen.push({ url, init });
    if (String(url).includes("/v1/routines")) {
      return { json: async () => routinePayload, ok: true };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const cards = createCards({ gate, fetch: fetchFn });
  const handled = await cards.dispatchSlashCommand({ ...ownerPayload, command: "/routines", text: "ls", response_url: "https://hooks.slack.com/commands/T1/2/3" });
  assert.equal(handled, true);
  const daemonCall = seen.find((call) => String(call.url).includes("/v1/routines"));
  assert.equal(daemonCall.url, "http://127.0.0.1:24719/v1/routines");
  assert.equal(daemonCall.init.headers.authorization, `Bearer ${"t".repeat(64)}`);
  const reply = seen.find((call) => String(call.url).includes("hooks.slack.com"));
  const text = JSON.parse(reply.init.body).text;
  assert.match(text, /2 routines \(1 active, 1 paused\)/);
  assert.match(text, /Daily check - active, next 2026-11-29T09:00:00Z/);
  assert.match(text, /Weekly review - paused, no next run/);
});

test("daemon down gives an honest error text", async (t) => {
  routinesEnv(t);
  const gate = makeGate();
  const seen = [];
  const fetchFn = async (url, init = {}) => {
    if (String(url).includes("/v1/routines")) throw new Error("connect ECONNREFUSED");
    seen.push({ url, init });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const cards = createCards({ gate, fetch: fetchFn });
  await cards.dispatchSlashCommand({ ...ownerPayload, command: "/routines", text: "ls", response_url: "https://hooks.slack.com/commands/T1/2/3" });
  const reply = seen.find((call) => String(call.url).includes("hooks.slack.com"));
  const text = JSON.parse(reply.init.body).text;
  assert.match(text, /Routine list unavailable: pulse daemon unreachable/);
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
