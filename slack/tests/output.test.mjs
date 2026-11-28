import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ROOT_MAX, formatHeader, parseClosing, parseHeader, rootMax, splitThread, validateOutput, visibleLength } from "../lib/output.mjs";

const header = "**billing / invoice export**\n\n";

test("parseHeader reads the unified line-1 **owner / task** header", () => {
  const parsed = parseHeader(`${header}Exported 12 invoices.`);
  assert.equal(parsed.owner, "billing");
  assert.equal(parsed.task, "invoice export");
  assert.equal(parsed.bare, "billing / invoice export");
  assert.equal(parsed.blankAfter, true);
  assert.equal(parsed.body, "Exported 12 invoices.");
  assert.equal(parseHeader("**team/desk / weekly report**\n\nbody").owner, "team/desk");
  assert.equal(parseHeader("**billing / invoice export**\nno blank line").blankAfter, false);
});

test("parseHeader rejects other shapes", () => {
  for (const text of ["plain first line\n\nbody", "**only a title**\n\nbody", "**Billing / Title**\n\nbody", "**a / x**\n\nbody", `**a / ${"x".repeat(41)}**\n\nbody`, "", "   \n"]) {
    assert.equal(parseHeader(text), null, JSON.stringify(text));
  }
});

test("formatHeader round-trips through parseHeader and refuses bad input", () => {
  const line = formatHeader("billing", "invoice export");
  assert.equal(line, header);
  assert.equal(parseHeader(line + "body").bare, "billing / invoice export");
  assert.throws(() => formatHeader("Billing", "invoice export"), TypeError);
  assert.throws(() => formatHeader("billing", "x"), TypeError);
  assert.throws(() => formatHeader("billing", "has * star"), TypeError);
});

test("visibleLength hides markdown link targets", () => {
  const url = `https://example.com/${"a".repeat(300)}`;
  assert.equal(visibleLength(`[first](${url}) and [second](${url})`), "first and second".length);
  assert.equal(visibleLength("가".repeat(10)), 10);
});

test("rootMax defaults to 450 and honors SLACK_POST_MAX_ROOT", () => {
  assert.equal(DEFAULT_ROOT_MAX, 450);
  assert.equal(rootMax({}), 450);
  assert.equal(rootMax({ SLACK_POST_MAX_ROOT: "600" }), 600);
  for (const bad of ["", "abc", "0", "-5"]) assert.equal(rootMax({ SLACK_POST_MAX_ROOT: bad }), 450);
});

test("validateOutput enforces the 450 character root budget and points to ===THREAD===", () => {
  const ok = validateOutput(`${header}${"가".repeat(300)}`);
  assert.equal(ok.ok, true);
  assert.equal(ok.max, 450);

  const long = validateOutput(`${header}${"가".repeat(440)}`);
  assert.equal(long.ok, false);
  assert.equal(long.errors[0].code, "over_budget");
  assert.match(long.errors[0].message, /450/);
  assert.match(long.errors[0].message, /===THREAD===/);

  const relaxed = validateOutput(`${header}${"가".repeat(440)}`, { maxRoot: 600 });
  assert.equal(relaxed.ok, true);
  const allowed = validateOutput(`${header}${"가".repeat(440)}`, { allowLong: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.warnings[0].code, "over_budget");
});

test("validateOutput judges only the root; replies after ===THREAD=== may be long", () => {
  const body = `${header}Short root.\n\n===THREAD===\n\n${"detail ".repeat(200)}`;
  const result = validateOutput(body);
  assert.equal(result.ok, true);
  assert.equal(result.replies.length, 1);
});

test("validateOutput forbids --- rules, dashes and headings, but not inside code", () => {
  assert.equal(validateOutput("one\n\n---\n\ntwo").errors[0].code, "horizontal_rule");
  assert.ok(validateOutput("a \u2014 b").errors.some((error) => error.code === "dash"));
  assert.ok(validateOutput("# Title\n\nbody").errors.some((error) => error.code === "heading"));
  assert.equal(validateOutput("```\n---\n```\n\nfine").ok, true);
});

test("validateOutput can require the header and the closing signal", () => {
  assert.equal(validateOutput("no header\n\nbody", { requireHeader: true }).errors[0].code, "missing_header");
  assert.equal(validateOutput("**a1 / task one**\nstuck", { requireHeader: true }).errors[0].code, "header_blank_line");
  assert.equal(validateOutput(`${header}Done.`, { requireClosing: true }).errors[0].code, "missing_closing");
  assert.equal(validateOutput(`${header}Done.\n\nAll set.`, { requireHeader: true, requireClosing: true }).ok, true);
});

test("parseClosing reads All set. / Handed off. / Waiting on <target>.", () => {
  assert.deepEqual(parseClosing("text\n\nAll set."), { kind: "done", target: "" });
  assert.deepEqual(parseClosing("text\n\nHanded off."), { kind: "handoff", target: "" });
  assert.deepEqual(parseClosing("text\n\nWaiting on the owner."), { kind: "waiting", target: "the owner" });
  assert.deepEqual(parseClosing("text\n\nWaiting on."), { kind: "waiting", target: "" });
  assert.equal(parseClosing("text\nAll set."), null);
  assert.equal(parseClosing("All set. and more"), null);
});

test("splitThread splits on ===THREAD=== and caps replies at five", () => {
  const split = splitThread("root\n===THREAD===\nreply one\n===THREAD===\nreply two");
  assert.deepEqual(split, { root: "root", replies: ["reply one", "reply two"], explicit: true, auto: false });
  const six = ["root", ...Array.from({ length: 6 }, (_, i) => `r${i}`)].join("\n===THREAD===\n");
  assert.throws(() => splitThread(six), /at most 5/);
  assert.equal(splitThread("no marker").replies.length, 0);
});

test("splitThread auto-splits an over-budget root at paragraph boundaries when asked", () => {
  const paragraphs = [header.trim(), "first paragraph that stays", `${"long ".repeat(120)}`.trim(), "tail paragraph"];
  const text = paragraphs.join("\n\n");
  const untouched = splitThread(text);
  assert.equal(untouched.auto, false);
  const auto = splitThread(text, { autoSplit: true });
  assert.equal(auto.auto, true);
  assert.ok(visibleLength(auto.root) <= 450);
  assert.ok(auto.root.startsWith("**billing / invoice export**"));
  assert.ok(auto.replies.length >= 1);
  assert.equal(auto.replies.join("\n\n").includes("tail paragraph"), true);
  assert.equal(validateOutput(`${auto.root}\n\n===THREAD===\n\n${auto.replies.join("\n\n===THREAD===\n\n")}`).ok, true);

  const oneHuge = splitThread("word ".repeat(400).trim(), { autoSplit: true });
  assert.ok(visibleLength(oneHuge.root) <= 450);
  assert.ok(oneHuge.replies.length >= 1);
  assert.throws(() => splitThread("word ".repeat(4000), { autoSplit: true, replyMax: 100 }), /thread replies/);
});
