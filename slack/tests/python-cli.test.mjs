import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGate } from "../lib/gate.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, "scripts/slack_cli.py");
const stream = path.join(root, "lib/slack-stream.mjs");
const sandbox = () => mkdtempSync(path.join(os.tmpdir(), "aside-kit-pycli-"));
const body = "**demo / halt probe**\n\nA plain note.\n\nAll set.";
const cleanEnv = (extra) => ({ PATH: process.env.PATH, ...extra });
const run = (args, input, extra) => spawnSync("python3", ["-B", cli, ...args], { input, encoding: "utf8", env: cleanEnv(extra) });

test("B2.2: post and edit exit 3 with a clear halted message while the halt latch exists, before any token check", () => {
  const dir = sandbox();
  writeFileSync(path.join(dir, "halted.json"), JSON.stringify({ reason: "stop button", channel: "D1", thread: "1.1", at: "2026-01-01T00:00:00Z" }));
  const env = { SLACK_BUTTONS_STATE_DIR: dir };
  for (const args of [["post", "C0123456789"], ["post", "C0123456789", "1700.0001"], ["edit", "C0123456789", "1700.0001"]]) {
    const result = run(args, body, env);
    assert.equal(result.status, 3, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, /halted: stop button/);
    assert.match(result.stderr, /nothing was sent/);
  }
  assert.equal(run(["post", "--dry-run", "C0123456789"], body, env).status, 0, "a dry run sends nothing, so it is not blocked");
  writeFileSync(path.join(dir, "halted.json"), "{broken");
  assert.equal(run(["post", "C0123456789"], body, env).status, 3, "an unreadable latch still counts as halted");
  const free = run(["post", "C0123456789"], body, { SLACK_BUTTONS_STATE_DIR: sandbox() });
  assert.equal(free.status, 2, "without a latch the next gate is the missing token");
  assert.match(free.stderr, /SLACK_BOT_TOKEN is required/);
});

test("B2.2: the streaming CLI exits 3 while halted, and needs a thread", () => {
  const dir = sandbox();
  writeFileSync(path.join(dir, "halted.json"), JSON.stringify({ reason: "stop button", channel: "", thread: "", at: "2026-01-01T00:00:00Z" }));
  const exec = (args, env) => spawnSync(process.execPath, [stream, ...args], { input: "hello", encoding: "utf8", env: cleanEnv({ SLACK_BOT_TOKEN: "bot-token-sentinel", ...env }) });
  const halted = exec(["D0123456789", "1700.0001"], { SLACK_BUTTONS_STATE_DIR: dir });
  assert.equal(halted.status, 3, halted.stderr);
  assert.match(halted.stderr, /halted: stop button/);
  const noThread = exec(["D0123456789"], { SLACK_BUTTONS_STATE_DIR: dir });
  assert.equal(noThread.status, 2);
  assert.match(noThread.stderr, /<thread_ts>/);
});

const harness = `
import io, json, os, sys, importlib.util
spec = importlib.util.spec_from_file_location("slack_cli", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
os.environ["SLACK_BOT_TOKEN"] = "test-token"
os.environ["SLACK_BUTTONS_STATE_DIR"] = sys.argv[2]
mode, edit_ts = sys.argv[3], sys.argv[4]
sent = []
def fake(method, token, payload):
    sent.append({"method": method, "payload": json.loads(json.dumps(payload))})
    ts = edit_ts if method == "chat.update" else "111.22" + str(len(sent))
    return {"ok": True, "channel": payload["channel"], "ts": ts}
mod.request_json = fake
sys.stdin = io.StringIO(sys.argv[5])
keep = sys.stdout
sys.stdout = io.StringIO()
rc = mod.post_command(["D0123456789"]) if mode == "post" else mod.edit_command(["D0123456789", edit_ts])
sys.stdout = keep
print(json.dumps({"rc": rc, "sent": sent}))
`;
const card = (task) => `**demo / ${task}**\n\nShip it?\n\n1. Ship now\n2. Test first\nRecommendation: option 2: safer.\n\nWaiting on you.`;
const pyRun = (dir, mode, ts, text) => JSON.parse(spawnSync("python3", ["-B", "-c", harness, cli, dir, mode, ts, text], { encoding: "utf8", env: cleanEnv({}) }).stdout);
const openAsks = (dir) => readdirSync(path.join(dir, "posts")).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(path.join(dir, "posts", name), "utf8")));

test("B3: the Python CLI tags buttons with an ask id and writes a single-use record that the Node gate honours", () => {
  const dir = sandbox();
  const posted = pyRun(dir, "post", "", `${card("root card")}\n===THREAD===\n${card("reply card")}`);
  assert.equal(posted.rc, 0);
  const [rootPost, replyPost] = posted.sent;
  const idOf = (post) => post.payload.blocks.find((block) => block.type === "actions").block_id.replace("choices:", "");
  assert.match(rootPost.payload.blocks[1].block_id, /^choices:[0-9a-f]{16}$/);

  const records = openAsks(dir).sort((a, b) => a.ts.localeCompare(b.ts));
  assert.equal(records.length, 2);
  const [rootRecord, replyRecord] = records;
  assert.deepEqual([rootRecord.id, rootRecord.channel, rootRecord.ts, rootRecord.thread_ts], [idOf(rootPost), "D0123456789", "111.221", "111.221"]);
  assert.equal(rootRecord.expiresAt - rootRecord.createdAt, 24 * 60 * 60 * 1000);
  assert.match(rootRecord.text, /root card/);
  assert.deepEqual([replyRecord.id, replyRecord.ts, replyRecord.thread_ts], [idOf(replyPost), "111.222", "111.221"]);

  const gate = createGate({ ownerId: "UOWNER", stateDir: dir });
  const block = rootPost.payload.blocks.find((item) => item.type === "actions");
  const click = { user: { id: "UOWNER" }, channel: { id: "D0123456789" }, message: { ts: "111.221" }, actions: [{ ...block.elements[0], block_id: block.block_id }] };
  assert.equal(gate.admit(click).ok, true);
  assert.equal(gate.admit(click).reason, "replayed");
  const replies = gate.consume({ user: "UOWNER", channel: "D0123456789", thread: "111.221" });
  assert.deepEqual(replies.asks.map((item) => item.id), [replyRecord.id], "the thread reply's own buttons are found by the parent thread");
});

test("B3: editing a message supersedes its old ask and registers the new one", () => {
  const dir = sandbox();
  pyRun(dir, "post", "", card("first"));
  const [first] = openAsks(dir);
  const edited = pyRun(dir, "edit", first.ts, card("second"));
  assert.equal(edited.rc, 0);
  const open = openAsks(dir);
  assert.equal(open.length, 1);
  assert.notEqual(open[0].id, first.id);
  assert.equal(open[0].ts, first.ts);
  assert.equal(open[0].thread_ts, first.thread_ts);
  assert.equal(existsSync(path.join(dir, "posts", "done", `${first.id}.json`)), true);
  assert.equal(edited.sent[0].payload.blocks[1].block_id, `choices:${open[0].id}`);
});
