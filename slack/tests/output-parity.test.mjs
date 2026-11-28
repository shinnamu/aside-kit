// One list of cases, two implementations: the Node validateOutput and the Python CLI (post --dry-run)
// must accept and refuse exactly the same texts, with the same first failing rule.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateOutput } from "../lib/output.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, "scripts/slack_cli.py");
const { cases } = JSON.parse(readFileSync(path.join(root, "contracts/output-cases.json"), "utf8"));
const CLI_ENV = ["REQUIRE_HEADER", "REQUIRE_CLOSING", "SLACK_POST_ALLOW_LONG", "SLACK_POST_MAX_ROOT"];

function runPython(text, options) {
  const env = { ...process.env };
  for (const key of CLI_ENV) delete env[key];
  if (options.requireHeader) env.REQUIRE_HEADER = "1";
  if (options.requireClosing) env.REQUIRE_CLOSING = "1";
  if (options.allowLong) env.SLACK_POST_ALLOW_LONG = "1";
  if (options.maxRoot) env.SLACK_POST_MAX_ROOT = String(options.maxRoot);
  return spawnSync("python3", ["-B", cli, "post", "--dry-run", "C0123456789"], { input: text, encoding: "utf8", env });
}

test("the shared fixture is non-trivial and covers the four B6-3 mismatches", () => {
  assert.ok(cases.length >= 20);
  const covered = new Set(cases.map((item) => item.expect.code).filter(Boolean));
  for (const code of ["numbering", "bold_backtick", "inline_choices", "missing_header", "missing_closing", "over_budget", "too_many_choices"]) assert.ok(covered.has(code), code);
  assert.ok(cases.some((item) => /blank line inserted/.test(item.name) && item.expect.ok));
});

for (const item of cases) {
  test(`node and python agree: ${item.name}`, () => {
    const text = item.text + (item.repeat ? item.repeat.char.repeat(item.repeat.count) : "");
    const node = validateOutput(text, item.options);
    const python = runPython(text, item.options);
    assert.equal(node.ok, item.expect.ok, `node: ${JSON.stringify(node.errors)}`);
    assert.equal(python.status === 0, item.expect.ok, `python: ${python.stderr}`);
    if (!item.expect.ok) {
      assert.equal(python.status, 2);
      assert.equal(node.errors[0].code, item.expect.code);
      assert.ok(node.errors[0].message.includes(item.expect.message), `node message: ${node.errors[0].message}`);
      assert.ok(python.stderr.includes(item.expect.message), `python message: ${python.stderr}`);
    }
  });
}
