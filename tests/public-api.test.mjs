import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { postDryRun } from "./post-dry-run.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const exampleFile = path.join(root, "examples/minimal-bot.mjs");

const EXPECTED_EXPORTS = {
  "./order/output": "./order/output.mjs",
  "./panel/slack/render": "./panel/slack/render.mjs",
  "./panel/slack/gate": "./panel/slack/gate.mjs",
  "./panel/slack/stream": "./panel/slack/stream.mjs",
  "./panel/slack/cards": "./panel/slack/cards.mjs",
  "./package.json": "./package.json",
};

const EXPECTED_NAMES = {
  "aside-kit/order/output": ["OUTPUT_LIMITS", "composeMessage", "formatHeader", "isComposedMessage", "parseHeader", "validateOutput"],
  "aside-kit/panel/slack/render": ["renderClosed", "renderMessage"],
  "aside-kit/panel/slack/gate": ["HaltedError", "createGate", "isValidResponseUrl", "verifyTrace"],
  "aside-kit/panel/slack/stream": ["setAgentStatus", "streamPlan", "streamReply"],
  "aside-kit/panel/slack/cards": ["createCards"],
};

const NEVER_PUBLIC = ["bindKillSwitch", "bindGate", "api", "GET_METHODS", "rootMax", "loadContracts", "boundUntrusted", "TRACE_GENESIS", "MiniWebSocket", "createKillSwitch", "createTraceSink", "createGateInternal", "extractChoices", "splitThread", "renderUnbuttonedReply", "buildUnbuttonBlocks", "ALLOW_ANY_USER", "allowAnyUser", "isOwner", "ownerId", "resolveStateDir", "streamStructuredChunks", "THREAD_MARKER", "parseClosing", "buildApiRequest", "createRegistry", "buildTableBlock", "buildLayoutBlock", "taskUpdateChunk", "feedbackButtonsBlock"];

const dryRun = (body, env = {}) => postDryRun(body, { ...process.env, ...env });

test("package is v2.0.0, dependency-free, and exports exactly the five curated subpaths", () => {
  assert.equal(pkg.version, "2.0.0");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.deepEqual(pkg.exports, EXPECTED_EXPORTS);
  assert.equal(Object.keys(pkg.exports).filter((key) => key !== "./package.json").length, 5);
  assert.match(pkg.scripts.test, /test:order/);
  assert.match(pkg.scripts.test, /test:panel/);
  assert.match(pkg.scripts.test, /test:magpie/);
  assert.match(pkg.scripts.test, /test:public/);
});

test("one Node floor: engines, the CI matrix minimum and every README agree", () => {
  const floor = Number(pkg.engines.node.match(/^>=(\d+)$/)[1]);
  assert.equal(floor, 20);
  const ci = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
  const matrix = ci.match(/node-version:\s*\[([^\]]+)\]/)[1].split(",").map(Number);
  assert.equal(Math.min(...matrix), floor);
  for (const file of ["README.md", "README.en.md", "panel/slack/README.md", "panel/slack/README.en.md"]) {
    const text = readFileSync(path.join(root, file), "utf8");
    assert.ok(text.includes(`Node.js ${floor}`), `${file} should state Node.js ${floor}`);
    assert.doesNotMatch(text, /Node(\.js)? ?1\d\b/, file);
  }
});

test("B5: the exact export-key snapshot of every subpath, 16 names in all", async () => {
  let total = 0;
  for (const [specifier, names] of Object.entries(EXPECTED_NAMES)) {
    const mod = await import(specifier);
    assert.deepEqual(Object.keys(mod).sort(), names, specifier);
    total += names.length;
  }
  assert.equal(total, 16);
  const everything = new Set((await Promise.all(Object.keys(EXPECTED_NAMES).map((specifier) => import(specifier)))).flatMap((mod) => Object.keys(mod)));
  for (const name of NEVER_PUBLIC) assert.equal(everything.has(name), false, `${name} must stay internal`);
});

test("B5: the public modules list their names one by one, with no export-star", () => {
  for (const file of ["order/output.mjs", "panel/slack/render.mjs", "panel/slack/gate.mjs", "panel/slack/stream.mjs", "panel/slack/cards.mjs"]) {
    const code = readFileSync(path.join(root, file), "utf8");
    assert.equal(/export\s*\*/.test(code), false, `${file} must not use export *`);
  }
});

test("B5: internal files and the removed umbrella, pulse and receiver paths fail with ERR_PACKAGE_PATH_NOT_EXPORTED", async () => {
  for (const specifier of [
    "aside-kit/slack",
    "aside-kit/order",
    "aside-kit/panel",
    "aside-kit/pulse/contract",
    "aside-kit/panel/slack/receiver",
    "aside-kit/panel/slack/receiver.mjs",
    "aside-kit/panel/slack/cards/plan.mjs",
    "aside-kit/panel/slack/cli/slack.mjs",
  ]) {
    await assert.rejects(import(specifier), (error) => error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED", specifier);
  }
});

test("S6: examples/minimal-bot.mjs is the real flow in 25 lines, offline, with 3 aside-kit imports", () => {
  const run = spawnSync(process.execPath, [exampleFile], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: os.tmpdir() } });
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
    const run = spawnSync(process.execPath, ["app.mjs"], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: os.tmpdir() } });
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

test("450 character root gate: the CLI and the library agree, with ===THREAD=== guidance", async () => {
  const { validateOutput } = await import("aside-kit/order/output");
  const header = "**demo / long post**\n\n";
  const relaxed = { requireClosing: false };
  const long = `${header}${"가".repeat(440)}`;
  const exact = `${header}${"가".repeat(450 - header.length)}`;
  const over = `${header}${"가".repeat(451 - header.length)}`;
  const url = `https://example.com/${"a".repeat(400)}`;

  const [rejected, tooLong, atLimit, split, maxBypass, allowBypass, linked, rule] = await Promise.all([
    dryRun(long), dryRun(over), dryRun(exact),
    dryRun(`${header}short root\n\n===THREAD===\n\n${"세부 ".repeat(300)}`),
    dryRun(long, { SLACK_POST_MAX_ROOT: "600" }), dryRun(long, { SLACK_POST_ALLOW_LONG: "1" }),
    dryRun(`${header}[one](${url}) and [two](${url})`), dryRun(`${header}one\n\n---\n\ntwo`),
  ]);

  const js = validateOutput(long, relaxed);
  assert.equal(js.ok, false);
  assert.match(js.errors[0].message, /===THREAD===/);
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /450/);
  assert.match(rejected.stderr, /===THREAD===/);

  assert.equal(validateOutput(over, relaxed).ok, false);
  assert.equal(tooLong.status, 2);
  assert.equal(validateOutput(exact, relaxed).ok, true);
  assert.equal(atLimit.status, 0);

  assert.equal(split.status, 0, split.stderr);
  assert.equal(JSON.parse(split.stdout).replies.length, 1);

  assert.equal(maxBypass.status, 2, "the SLACK_POST_MAX_ROOT bypass no longer works");
  assert.equal(validateOutput(long, { ...relaxed, maxRoot: 600 }).ok, true);
  const saved = process.env.SLACK_POST_MAX_ROOT;
  process.env.SLACK_POST_MAX_ROOT = "600";
  try {
    assert.equal(validateOutput(long, relaxed).ok, false, "the library ignores the environment");
  } finally {
    if (saved === undefined) delete process.env.SLACK_POST_MAX_ROOT;
    else process.env.SLACK_POST_MAX_ROOT = saved;
  }
  assert.equal(allowBypass.status, 2, "the SLACK_POST_ALLOW_LONG bypass no longer works");

  assert.equal(linked.status, 0);
  assert.equal(rule.status, 2);
  assert.match(rule.stderr, /horizontal rules/);
  assert.equal(validateOutput(`${header}one\n\n---\n\ntwo`, relaxed).errors[0].code, "horizontal_rule");
});

test("**owner / task** headers parse in output.mjs and satisfy REQUIRE_HEADER in the Node CLI", async () => {
  const { formatHeader, parseHeader, validateOutput } = await import("aside-kit/order/output");
  const text = `${formatHeader("billing", "invoice export")}Exported 12 invoices.\n\nAll set.`;
  assert.equal(parseHeader(text).bare, "billing / invoice export");
  assert.equal(validateOutput(text).ok, true);

  const [strict, missing, relaxed] = await Promise.all([dryRun(text, { REQUIRE_HEADER: "1", REQUIRE_CLOSING: "1" }), dryRun("free first line\n\nbody", { REQUIRE_HEADER: "1" }), dryRun("free first line\n\nbody")]);
  assert.equal(strict.status, 0);
  assert.notEqual(missing.status, 0);
  assert.equal(validateOutput("free first line\n\nbody\n\nAll set.").ok, false);
  assert.equal(relaxed.status, 0, "the CLI stays opt-in; the library is strict by default");
});

test("output rules document the unified header, closing signals and 450 gate in both languages", () => {
  for (const file of ["order/output.md", "order/output.ko.md"]) {
    const rules = readFileSync(path.join(root, file), "utf8");
    for (const needle of [file.endsWith(".ko.md") ? "**주인 / 작업명**" : "**owner / task**", "All set.", "Handed off.", "Waiting on", "450", "===THREAD==="]) {
      assert.ok(rules.includes(needle), `${file} should mention ${needle}`);
    }
  }
});

test("the syntax gate script scans a temp tree in traversal order, reports every failure, and clears __pycache__", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "tools"));
  cpSync(path.join(root, "tools/check-syntax.mjs"), path.join(dir, "tools/check-syntax.mjs"));
  mkdirSync(path.join(dir, "demo/scripts/__pycache__"), { recursive: true });
  writeFileSync(path.join(dir, "demo/scripts/__pycache__/cached.pyc"), "bytes");
  writeFileSync(path.join(dir, "a.mjs"), "const x = ;\n");
  writeFileSync(path.join(dir, "b.mjs"), "export {\n");
  writeFileSync(path.join(dir, "c.sh"), "if then\n");

  const run = spawnSync(process.execPath, [path.join(dir, "tools/check-syntax.mjs")], { encoding: "utf8" });
  assert.equal(run.status, 1, run.stderr);
  const expected = [];
  for (const name of readdirSync(dir)) {
    if (name === "a.mjs") expected.push("node --check a.mjs");
    if (name === "b.mjs") expected.push("node --check b.mjs");
    if (name === "c.sh") expected.push("bash -n c.sh");
  }
  let at = -1;
  for (const label of expected) {
    const found = run.stderr.indexOf(`${label}: `);
    assert.ok(found > at, `${label} missing or out of order in: ${run.stderr}`);
    at = found;
  }
  assert.equal(existsSync(path.join(dir, "demo/scripts/__pycache__")), false);

  writeFileSync(path.join(dir, "a.mjs"), "throw new Error()\n");
  writeFileSync(path.join(dir, "b.mjs"), "throw new Error()\n");
  writeFileSync(path.join(dir, "c.sh"), "exit 42\n");
  const clean = spawnSync(process.execPath, [path.join(dir, "tools/check-syntax.mjs")], { encoding: "utf8" });
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /syntax gate: ok \(\d+ files scanned\)/);
});

test("the privacy gate script flags split-string secrets in a fresh git repo, one line per hit in order", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "tools"));
  cpSync(path.join(root, "tools/privacy-gate.mjs"), path.join(dir, "tools/privacy-gate.mjs"));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir, env }).status, 0);

  const prefix = "XOX" + "B-";
  const id = "C0" + "987654321";
  const mail = "person" + "@invalid.test";
  writeFileSync(path.join(dir, "sample.txt"), `C0123456789 person@example.com\r\n${prefix} ${id} ${mail}\r\n`);

  const run = spawnSync(process.execPath, [path.join(dir, "tools/privacy-gate.mjs")], { encoding: "utf8", env });
  assert.equal(run.status, 1, run.stderr);
  const excerpt = `${prefix} ${id} ${mail}`;
  assert.deepEqual(run.stderr.trim().split("\n"), [
    `sample.txt:2: slack bot token prefix: ${excerpt}`,
    `sample.txt:2: slack id ${id}: ${excerpt}`,
    `sample.txt:2: email ${mail}: ${excerpt}`,
    "privacy gate: 3 hit(s)",
  ]);

  writeFileSync(path.join(dir, "sample.txt"), "C0123456789 person@example.com\n");
  writeFileSync(path.join(dir, "prefix.txt"), prefix);
  writeFileSync(path.join(dir, "id.txt"), id);
  writeFileSync(path.join(dir, "mail.txt"), mail);
  const isolated = spawnSync(process.execPath, [path.join(dir, "tools/privacy-gate.mjs")], { encoding: "utf8", env });
  assert.equal(isolated.status, 1, isolated.stderr);
  assert.ok(isolated.stderr.includes(`prefix.txt:1: slack bot token prefix: ${prefix}`));
  assert.ok(isolated.stderr.includes(`id.txt:1: slack id ${id}: ${id}`));
  assert.ok(isolated.stderr.includes(`mail.txt:1: email ${mail}: ${mail}`));
  assert.match(isolated.stderr, /privacy gate: 3 hit\(s\)\s*$/);
});
