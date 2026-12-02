import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const slackPost = path.join(root, "panel/slack/cli/post.sh");
const exampleFile = path.join(root, "examples/minimal-bot.mjs");

const EXPECTED_EXPORTS = {
  "./order/output": "./order/output.mjs",
  "./pulse/contract": "./pulse/contract.mjs",
  "./panel/slack/render": "./panel/slack/render.mjs",
  "./panel/slack/gate": "./panel/slack/gate.mjs",
  "./panel/slack/stream": "./panel/slack/stream.mjs",
  "./panel/slack/cards": "./panel/slack/cards.mjs",
  "./package.json": "./package.json",
};

const EXPECTED_NAMES = {
  "aside-kit/order/output": ["OUTPUT_LIMITS", "composeMessage", "formatHeader", "isComposedMessage", "parseHeader", "validateOutput"],
  "aside-kit/pulse/contract": ["PULSE_CONTRACT", "isStale", "validateSignal", "validateSnapshot"],
  "aside-kit/panel/slack/render": ["renderClosed", "renderMessage"],
  "aside-kit/panel/slack/gate": ["HaltedError", "createGate", "isValidResponseUrl", "verifyTrace"],
  "aside-kit/panel/slack/stream": ["setAgentStatus", "streamPlan", "streamReply"],
  "aside-kit/panel/slack/cards": ["createCards"],
};

const NEVER_PUBLIC = ["bindKillSwitch", "bindGate", "api", "GET_METHODS", "rootMax", "loadContracts", "boundUntrusted", "TRACE_GENESIS", "MiniWebSocket", "createKillSwitch", "createTraceSink", "createGateInternal", "extractChoices", "splitThread", "renderUnbuttonedReply", "buildUnbuttonBlocks", "ALLOW_ANY_USER", "allowAnyUser", "isOwner", "ownerId", "resolveStateDir", "streamStructuredChunks", "THREAD_MARKER", "parseClosing", "buildApiRequest", "createRegistry", "buildTableBlock", "buildLayoutBlock", "taskUpdateChunk", "feedbackButtonsBlock"];

const postDryRun = (body, env = {}) =>
  spawnSync("bash", [slackPost, "--dry-run", "CTEST"], { input: body, encoding: "utf8", env: { ...process.env, ...env } });

test("package is v2.0.0, dependency-free, and exports exactly the six curated subpaths", () => {
  assert.equal(pkg.version, "2.0.0");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.deepEqual(pkg.exports, EXPECTED_EXPORTS);
  assert.equal(Object.keys(pkg.exports).filter((key) => key !== "./package.json").length, 6);
  assert.match(pkg.scripts.test, /test:order/);
  assert.match(pkg.scripts.test, /test:pulse/);
  assert.match(pkg.scripts.test, /test:panel/);
  assert.match(pkg.scripts.test, /test:public/);
});

test("one Node floor: engines, the CI matrix minimum and every README agree", () => {
  const floor = Number(pkg.engines.node.match(/^>=(\d+)$/)[1]);
  assert.equal(floor, 20);
  const ci = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
  const matrix = ci.match(/node-version:\s*\[([^\]]+)\]/)[1].split(",").map(Number);
  assert.equal(Math.min(...matrix), floor);
  for (const file of ["README.md", "README.en.md", "panel/slack/README.md", "panel/slack/README.en.md", "pulse/README.md", "pulse/README.en.md"]) {
    const text = readFileSync(path.join(root, file), "utf8");
    assert.ok(text.includes(`Node.js ${floor}`), `${file} should state Node.js ${floor}`);
    assert.doesNotMatch(text, /Node(\.js)? ?1\d\b/, file);
  }
});

test("B5: the exact export-key snapshot of every subpath, 20 names in all", async () => {
  let total = 0;
  for (const [specifier, names] of Object.entries(EXPECTED_NAMES)) {
    const mod = await import(specifier);
    assert.deepEqual(Object.keys(mod).sort(), names, specifier);
    total += names.length;
  }
  assert.equal(total, 20);
  const everything = new Set((await Promise.all(Object.keys(EXPECTED_NAMES).map((specifier) => import(specifier)))).flatMap((mod) => Object.keys(mod)));
  for (const name of NEVER_PUBLIC) assert.equal(everything.has(name), false, `${name} must stay internal`);
});

test("B5: the public modules list their names one by one, with no export-star", () => {
  for (const file of ["order/output.mjs", "pulse/contract.mjs", "panel/slack/render.mjs", "panel/slack/gate.mjs", "panel/slack/stream.mjs", "panel/slack/cards.mjs"]) {
    const code = readFileSync(path.join(root, file), "utf8");
    assert.equal(/export\s*\*/.test(code), false, `${file} must not use export *`);
  }
});

test("B5: internal files and the removed umbrella and receiver paths fail with ERR_PACKAGE_PATH_NOT_EXPORTED", async () => {
  for (const specifier of [
    "aside-kit/slack",
    "aside-kit/order",
    "aside-kit/panel",
    "aside-kit/panel/slack/receiver",
    "aside-kit/panel/slack/receiver.mjs",
    "aside-kit/panel/slack/cards/plan.mjs",
    "aside-kit/panel/slack/cli/slack.mjs",
    "aside-kit/pulse/daemon/auth.mjs",
    "aside-kit/pulse/daemon/sessions.mjs",
  ]) {
    await assert.rejects(import(specifier), (error) => error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED", specifier);
  }
});

test("S6: examples/minimal-bot.mjs is the real flow in 25 lines, offline, with 3 aside-kit imports", () => {
  const run = spawnSync(process.execPath, [exampleFile], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), [
    "owner click: true",
    "same click again: replayed",
    "someone else: not_owner",
    "after halt: halted",
    "trace intact: true",
  ]);
  const source = readFileSync(exampleFile, "utf8");
  const lines = source.trimEnd().split("\n");
  assert.ok(lines.length <= 25, `example has ${lines.length} lines`);
  assert.deepEqual([...source.matchAll(/from "(aside-kit[^"]*)"/g)].map((match) => match[1]).sort(), ["aside-kit/order/output", "aside-kit/panel/slack/gate", "aside-kit/panel/slack/render"]);
  assert.equal(/from "\.\.?\//.test(source), false, "example must not use relative imports");
  for (const line of lines) {
    assert.ok(line.length <= 120, `no folded line: ${line.slice(0, 40)}`);
    assert.ok((line.match(/;/g) || []).length <= 1, `one statement per line: ${line.slice(0, 40)}`);
  }
  for (const step of ["createGate(", "composeMessage(", "renderMessage(msg, { ask: gate.ask(msg) })", "gate.admit(click)", "gate.halt(", "gate.verify()"]) assert.ok(source.includes(step), step);
});

test("the example also runs from outside the repo through a node_modules link, the way a consumer sees it", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-consumer-"));
  try {
    mkdirSync(path.join(dir, "node_modules"));
    symlinkSync(root, path.join(dir, "node_modules", "aside-kit"), "dir");
    cpSync(exampleFile, path.join(dir, "app.mjs"));
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    const run = spawnSync(process.execPath, ["app.mjs"], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /after halt: halted/);
    const reach = spawnSync(process.execPath, ["--input-type=module", "-e", 'await import("aside-kit/panel/slack/receiver.mjs")'], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.match(reach.stderr, /ERR_PACKAGE_PATH_NOT_EXPORTED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the public path to Slack runs through the editorial rules: composeMessage, then renderMessage, nothing else", async () => {
  const { composeMessage } = await import("aside-kit/order/output");
  const { renderMessage, renderClosed } = await import("aside-kit/panel/slack/render");
  assert.throws(() => renderMessage("**demo / raw**\n\nbody\n\nAll set."), TypeError);
  assert.throws(() => composeMessage({ owner: "demo", task: "no closing", body: "hi" }), (error) => error.code === "ERR_OUTPUT_MISSING_CLOSING");
  const message = composeMessage({ owner: "demo", task: "public flow", body: "Fine?", closing: "All set." });
  assert.deepEqual(renderMessage(message).blocks.map((block) => block.type), ["markdown"]);
  assert.equal(renderClosed(message, "<!channel>").at(-1).elements[0].text, "&lt;!channel&gt;");
});

test("B4: trace claims through the package name: in-place edits are caught, truncation needs the anchor", async () => {
  const { createGate, verifyTrace } = await import("aside-kit/panel/slack/gate");
  const { composeMessage } = await import("aside-kit/order/output");
  const { renderMessage } = await import("aside-kit/panel/slack/render");
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-public-"));
  try {
    const gate = createGate({ ownerId: "UOWNER", stateDir: dir });
    const message = composeMessage({ owner: "demo", task: "trace claims", body: "Ship?", choices: ["Yes", "No"], recommended: 1, closing: "Waiting on you." });
    const ask = gate.ask(message);
    const block = renderMessage(message, { ask }).blocks[1];
    const verdict = gate.admit({ user: { id: "UOWNER" }, actions: [{ ...block.elements[0], block_id: block.block_id }] });
    gate.halt("stop button");
    const lines = readFileSync(path.join(dir, "trace.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    assert.equal(verifyTrace(lines).ok, true);
    for (const entry of lines.map((line) => JSON.parse(line))) assert.deepEqual(Object.keys(entry).sort(), ["at", "data", "event", "hash", "prevHash", "seq"]);

    const edited = [lines[0].replace("Yes", "No"), lines[1]];
    assert.deepEqual({ ok: verifyTrace(edited).ok, brokenAt: verifyTrace(edited).brokenAt }, { ok: false, brokenAt: 0 });
    const extra = [lines[0], JSON.stringify({ ...JSON.parse(lines[1]), approved: true })];
    assert.equal(verifyTrace(extra).reason, "unknown_field");
    const anchor = verdict.traceHead.slice(0, 12);
    assert.equal(verifyTrace(lines, { anchor }).ok, true);
    assert.equal(verifyTrace([], { anchor }).reason, "anchor_mismatch", "truncation is only visible against an anchor kept elsewhere");
    assert.equal(gate.verify({ anchor }).ok, true);
    assert.equal(existsSync(path.join(dir, "halted.json")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pulse contract loads by package name and keeps its two layers apart", async () => {
  const { PULSE_CONTRACT, isStale, validateSignal, validateSnapshot } = await import("aside-kit/pulse/contract");
  const signal = { ok: true, mode: "aside_awake", lit: true, headline: "Aside is awake", measuredAt: "06:25", measuredAtMs: 1_000_000, options: [{ id: "aside_awake", label: "Aside awake", value: "on", lit: true }, { id: "agent_working", label: "Agents working", value: "idle", lit: false }], vendorKey: "kept" };
  assert.deepEqual(validateSignal(signal), { ok: true, errors: [] });
  assert.equal(validateSnapshot(signal).ok, false, "the reference daemon layer wants its own fields");
  assert.equal(isStale(signal, { now: 1_000_000 + 119_000 }), false);
  assert.equal(isStale(signal, { now: 1_000_000 + 121_000 }), true);
  assert.equal(PULSE_CONTRACT.staleAfterMs, 120_000);
});

test("450 character root gate: the CLI and the library agree, with ===THREAD=== guidance", async () => {
  const { validateOutput } = await import("aside-kit/order/output");
  const header = "**demo / long post**\n\n";
  const relaxed = { requireClosing: false };
  const long = `${header}${"가".repeat(440)}`;

  const js = validateOutput(long, relaxed);
  assert.equal(js.ok, false);
  assert.match(js.errors[0].message, /===THREAD===/);
  const rejected = postDryRun(long);
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /450/);
  assert.match(rejected.stderr, /===THREAD===/);

  const exact = `${header}${"가".repeat(450 - header.length)}`;
  const over = `${header}${"가".repeat(451 - header.length)}`;
  assert.equal(validateOutput(over, relaxed).ok, false);
  assert.equal(postDryRun(over).status, 2);
  assert.equal(validateOutput(exact, relaxed).ok, true);
  assert.equal(postDryRun(exact).status, 0);

  const split = postDryRun(`${header}short root\n\n===THREAD===\n\n${"세부 ".repeat(300)}`);
  assert.equal(split.status, 0, split.stderr);
  assert.equal(JSON.parse(split.stdout).replies.length, 1);

  assert.equal(postDryRun(long, { SLACK_POST_MAX_ROOT: "600" }).status, 2, "the SLACK_POST_MAX_ROOT bypass no longer works");
  assert.equal(validateOutput(long, { ...relaxed, maxRoot: 600 }).ok, true);
  const saved = process.env.SLACK_POST_MAX_ROOT;
  process.env.SLACK_POST_MAX_ROOT = "600";
  try {
    assert.equal(validateOutput(long, relaxed).ok, false, "the library ignores the environment");
  } finally {
    if (saved === undefined) delete process.env.SLACK_POST_MAX_ROOT;
    else process.env.SLACK_POST_MAX_ROOT = saved;
  }
  assert.equal(postDryRun(long, { SLACK_POST_ALLOW_LONG: "1" }).status, 2, "the SLACK_POST_ALLOW_LONG bypass no longer works");

  const url = `https://example.com/${"a".repeat(400)}`;
  assert.equal(postDryRun(`${header}[one](${url}) and [two](${url})`).status, 0);
  const rule = postDryRun(`${header}one\n\n---\n\ntwo`);
  assert.equal(rule.status, 2);
  assert.match(rule.stderr, /horizontal rules/);
  assert.equal(validateOutput(`${header}one\n\n---\n\ntwo`, relaxed).errors[0].code, "horizontal_rule");
});

test("**owner / task** headers parse in output.mjs and satisfy REQUIRE_HEADER in the Node CLI", async () => {
  const { formatHeader, parseHeader, validateOutput } = await import("aside-kit/order/output");
  const text = `${formatHeader("billing", "invoice export")}Exported 12 invoices.\n\nAll set.`;
  assert.equal(parseHeader(text).bare, "billing / invoice export");
  assert.equal(validateOutput(text).ok, true);

  assert.equal(postDryRun(text, { REQUIRE_HEADER: "1", REQUIRE_CLOSING: "1" }).status, 0);
  assert.notEqual(postDryRun("free first line\n\nbody", { REQUIRE_HEADER: "1" }).status, 0);
  assert.equal(validateOutput("free first line\n\nbody\n\nAll set.").ok, false);
  assert.equal(postDryRun("free first line\n\nbody").status, 0, "the CLI stays opt-in; the library is strict by default");
});

test("output rules document the unified header, closing signals and 450 gate in both languages", () => {
  for (const file of ["order/output.md", "order/output.ko.md"]) {
    const rules = readFileSync(path.join(root, file), "utf8");
    for (const needle of [file.endsWith(".ko.md") ? "**주인 / 작업명**" : "**owner / task**", "All set.", "Handed off.", "Waiting on", "450", "===THREAD==="]) {
      assert.ok(rules.includes(needle), `${file} should mention ${needle}`);
    }
  }
});
