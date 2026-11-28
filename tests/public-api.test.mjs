// Outside judge: everything here goes through the package name, exactly like a consumer would.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const slackPost = path.join(root, "slack/scripts/slack-post.sh");

const EXPECTED_EXPORTS = {
  "./slack": "./slack/index.mjs",
  "./slack/output": "./slack/lib/output.mjs",
  "./slack/render": "./slack/lib/render.mjs",
  "./slack/stream": "./slack/lib/slack-stream.mjs",
  "./slack/gate": "./slack/lib/gate.mjs",
  "./slack/receiver": "./slack/lib/slack-buttons.mjs",
  "./pulse/contract": "./pulse/lib/contract.mjs",
  "./package.json": "./package.json",
};

const postDryRun = (body, env = {}) =>
  spawnSync("bash", [slackPost, "--dry-run", "CTEST"], { input: body, encoding: "utf8", env: { ...process.env, ...env } });

test("package is v1.1.0, dependency-free, and exports exactly the curated map", () => {
  assert.equal(pkg.version, "1.1.0");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.deepEqual(pkg.exports, EXPECTED_EXPORTS);
  assert.match(pkg.scripts.test, /test:slack/);
  assert.match(pkg.scripts.test, /test:pulse/);
  assert.match(pkg.scripts.test, /test:public/);
});

test("every curated subpath resolves through package self-reference", async () => {
  const expectations = {
    "aside-kit/slack": ["validateOutput", "renderUnbuttonedReply", "createKillSwitch", "GET_METHODS", "setAgentStatus"],
    "aside-kit/slack/output": ["parseHeader", "formatHeader", "validateOutput", "splitThread"],
    "aside-kit/slack/render": ["extractChoices", "renderMessageBlocks", "renderChoiceButtons", "renderUnbuttonedReply"],
    "aside-kit/slack/stream": ["GET_METHODS", "api", "setAgentStatus", "streamReply"],
    "aside-kit/slack/gate": ["isOwner", "isValidResponseUrl", "createTraceSink", "verifyTrace", "createKillSwitch"],
    "aside-kit/slack/receiver": ["autoUnbuttonOnReply", "dispatchActionEvent", "onAgentSessionStopped", "commandArgv"],
    "aside-kit/pulse/contract": ["validateSnapshot", "loadContracts"],
  };
  for (const [specifier, names] of Object.entries(expectations)) {
    const mod = await import(specifier);
    for (const name of names) {
      const expected = name === "GET_METHODS" ? "object" : "function";
      assert.equal(typeof mod[name], expected, `${specifier} should export ${name}`);
    }
  }
});

test("internal files are not exported and fail with ERR_PACKAGE_PATH_NOT_EXPORTED", async () => {
  for (const specifier of [
    "aside-kit/slack/lib/state-dir.mjs",
    "aside-kit/pulse/daemon/auth.mjs",
    "aside-kit/slack/lib/owner-check.mjs",
    "aside-kit/slack/lib/output.mjs",
    "aside-kit/slack/lab/registry.mjs",
  ]) {
    await assert.rejects(import(specifier), (error) => error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED", specifier);
  }
});

test("node examples/minimal-bot.mjs exits 0 offline with the expected output", () => {
  const run = spawnSync(process.execPath, [path.join(root, "examples/minimal-bot.mjs")], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split("\n");
  assert.match(lines[0], /^header: demo \/ minimal bot \| valid: true \| \d+\/450 chars$/);
  assert.deepEqual(lines.slice(1), [
    "buttons: choice_1,choice_2",
    "buttons left after typed reply: 0",
    "second typed reply consumed: false",
    "trace intact: true",
    "trace tampered: false",
    "blocked after halt: ERR_KILL_SWITCH_HALTED aborted=true onHalt=1",
  ]);
  const source = readFileSync(path.join(root, "examples/minimal-bot.mjs"), "utf8");
  assert.ok(source.trimEnd().split("\n").length <= 35, "example must stay within 35 lines");
  const aside = [...source.matchAll(/from "(aside-kit[^"]*)"/g)].map((match) => match[1]);
  assert.deepEqual(aside.sort(), ["aside-kit/slack/gate", "aside-kit/slack/output", "aside-kit/slack/render"]);
  assert.equal(/from "\.\.?\//.test(source), false, "example must not use relative imports");
});

test("createTraceSink and verifyTrace pass on intact logs and catch a modified line", async () => {
  const { createTraceSink, verifyTrace } = await import("aside-kit/slack/gate");
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-public-"));
  try {
    const sink = createTraceSink({ filePath: path.join(dir, "trace.jsonl") });
    sink.append("consent", { by: "owner", scope: "send message" });
    sink.append("action", { name: "post" });
    sink.append("action", { name: "edit" });
    const lines = readFileSync(sink.filePath, "utf8").trim().split("\n");
    assert.equal(lines.length, 3);
    assert.deepEqual({ ok: verifyTrace(lines).ok, brokenAt: verifyTrace(lines).brokenAt }, { ok: true, brokenAt: null });
    for (const entry of lines.map((line) => JSON.parse(line))) assert.deepEqual(Object.keys(entry).sort(), ["at", "data", "event", "hash", "prevHash", "seq"]);
    const tampered = [...lines];
    tampered[1] = tampered[1].replace("post", "wipe");
    assert.deepEqual({ ok: verifyTrace(tampered).ok, brokenAt: verifyTrace(tampered).brokenAt }, { ok: false, brokenAt: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createKillSwitch aborts the signal, fires onHalt and makes assertActive throw", async () => {
  const { createKillSwitch } = await import("aside-kit/slack/gate");
  const fired = [];
  const kill = createKillSwitch({ onHalt: (state) => fired.push(state.reason) });
  assert.equal(kill.signal.aborted, false);
  kill.assertActive();
  kill.halt("stop button", { channel: "D1" });
  assert.equal(kill.signal.aborted, true);
  assert.deepEqual(fired, ["stop button"]);
  assert.equal(kill.isHalted(), true);
  assert.throws(() => kill.assertActive(), (error) => error.code === "ERR_KILL_SWITCH_HALTED");
});

test("GET_METHODS drive HTTP GET and autoUnbuttonOnReply clears a stale button post", async () => {
  const { GET_METHODS, buildApiRequest } = await import("aside-kit/slack/stream");
  const { autoUnbuttonOnReply } = await import("aside-kit/slack/receiver");
  for (const method of ["conversations.replies", "conversations.history", "conversations.info", "users.info", "auth.test"]) {
    assert.equal(GET_METHODS.has(method), true, method);
    assert.equal(buildApiRequest(method, "T", { channel: "C1" }).init.method, "GET");
  }
  assert.equal(buildApiRequest("chat.postMessage", "T", {}).init.method, "POST");

  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-public-"));
  try {
    mkdirSync(path.join(dir, "posts"), { recursive: true });
    writeFileSync(path.join(dir, "posts", "D1_1700.0001.md"), "**demo / handoff**\n\nbody", "utf8");
    const calls = [];
    const result = await autoUnbuttonOnReply({ channel: "D1", thread: "1700.0001", text: "typed answer", stateDir: dir, token: "T", logFn: () => {}, apiFn: async (method, token, body) => { calls.push({ method, body }); return { ok: true }; } });
    assert.equal(result.cleared, true);
    assert.equal(calls[0].method, "chat.update");
    assert.equal(calls[0].body.blocks.some((block) => block.type === "actions"), false);
    assert.equal(existsSync(path.join(dir, "posts", "done", "D1_1700.0001.md")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("450 character root gate: output.mjs and slack_cli.py agree, with ===THREAD=== guidance", async () => {
  const { validateOutput } = await import("aside-kit/slack/output");
  const header = "**demo / long post**\n\n";
  const long = `${header}${"가".repeat(440)}`;

  const js = validateOutput(long);
  assert.equal(js.ok, false);
  assert.match(js.errors[0].message, /===THREAD===/);

  const rejected = postDryRun(long);
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /450/);
  assert.match(rejected.stderr, /===THREAD===/);

  const exact = `${header}${"가".repeat(450 - header.length)}`;
  const over = `${header}${"가".repeat(451 - header.length)}`;
  assert.equal(validateOutput(over).ok, false);
  assert.equal(postDryRun(over).status, 2);
  assert.equal(validateOutput(exact).ok, true);
  assert.equal(postDryRun(exact).status, 0);

  const split = postDryRun(`${header}short root\n\n===THREAD===\n\n${"세부 ".repeat(300)}`);
  assert.equal(split.status, 0, split.stderr);
  assert.equal(JSON.parse(split.stdout).replies.length, 1);

  assert.equal(postDryRun(long, { SLACK_POST_MAX_ROOT: "600" }).status, 0);
  assert.equal(validateOutput(long, { maxRoot: 600 }).ok, true);
  assert.equal(postDryRun(long, { SLACK_POST_ALLOW_LONG: "1" }).status, 0);

  const url = `https://example.com/${"a".repeat(400)}`;
  assert.equal(postDryRun(`${header}[one](${url}) and [two](${url})`).status, 0);

  const rule = postDryRun(`${header}one\n\n---\n\ntwo`);
  assert.equal(rule.status, 2);
  assert.match(rule.stderr, /horizontal rules/);
  assert.equal(validateOutput(`${header}one\n\n---\n\ntwo`).errors[0].code, "horizontal_rule");
});

test("**owner / task** headers parse in output.mjs and satisfy REQUIRE_HEADER in slack_cli.py", async () => {
  const { formatHeader, parseHeader, validateOutput } = await import("aside-kit/slack/output");
  const text = `${formatHeader("billing", "invoice export")}Exported 12 invoices.\n\nAll set.`;
  assert.equal(parseHeader(text).bare, "billing / invoice export");
  assert.equal(validateOutput(text, { requireHeader: true, requireClosing: true }).ok, true);

  assert.equal(postDryRun(text, { REQUIRE_HEADER: "1" }).status, 0);
  assert.notEqual(postDryRun("free first line\n\nbody", { REQUIRE_HEADER: "1" }).status, 0);
  assert.equal(validateOutput("free first line\n\nbody", { requireHeader: true }).ok, false);
  assert.equal(postDryRun("free first line\n\nbody").status, 0);
});

test("output rules document the unified header, closing signals and 450 gate in both languages", () => {
  for (const file of ["slack/prompt/slack-output-rules.md", "slack/prompt/slack-output-rules.ko.md"]) {
    const rules = readFileSync(path.join(root, file), "utf8");
    for (const needle of [file.endsWith(".ko.md") ? "**주인 / 작업명**" : "**owner / task**", "All set.", "Handed off.", "Waiting on", "450", "===THREAD==="]) {
      assert.ok(rules.includes(needle), `${file} should mention ${needle}`);
    }
  }
});
