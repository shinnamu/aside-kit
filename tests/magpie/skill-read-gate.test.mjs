import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apply, check, firedOf, line, message, onRequest } from "../../magpie/skill-read-gate.middleware.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const gatePath = path.join(here, "../../magpie/skill-read-gate.middleware.js");

const U = (content) => ({ role: "user", content });
const tc = (name, args, id = "c1") => ({ id, function: { name, arguments: JSON.stringify(args) } });
const ACall = (name, args, id = "c1") => ({ role: "assistant", content: "", tool_calls: [tc(name, args, id)] });

test("skill-read-gate source is statically moejs-safe", () => {
  const src = readFileSync(gatePath, "utf8");
  assert.equal(/^\s*import\s/m.test(src), false);
  assert.equal(/\brequire\s*\(|\bprocess\.|\bBuffer\b|node:/.test(src), false);
  assert.equal(/\(\?<[=!]/.test(src), false);
});

test("core default gates Aside write APIs until aside SKILL.md is read", () => {
  const sessionWrite = { messages: [U("update"), ACall("repl", { code: "await aside.sessions.update('abc', {})" }), U("next")] };
  const got1 = check(sessionWrite);
  assert.deepEqual(got1, [{ skill: "aside", used: "aside.sessions", path: "~/.aside/u/0/skills/builtin/aside/SKILL.md" }]);
  assert.equal(
    line(got1[0]),
    '- [aside] used "aside.sessions" before reading SKILL.md (read ~/.aside/u/0/skills/builtin/aside/SKILL.md first)',
  );
  assert.deepEqual(firedOf([line(got1[0])]), ["aside:aside.sessions"]);

  const settingsWrite = { messages: [U("set"), ACall("repl", { code: "await aside.settings.set('theme', 'dark')" }), U("next")] };
  assert.equal(check(settingsWrite)[0]?.used, "aside.settings");

  const channelWrite = { messages: [U("send"), ACall("repl", { code: "await aside.channels.post('C1', 'hi')" }), U("next")] };
  assert.equal(check(channelWrite)[0]?.used, "aside.channels");

  const readOnly = {
    messages: [
      U("read"),
      ACall("repl", { code: "await aside.sessions.get('abc'); await aside.settings.get('theme'); await aside.channels.list();" }),
      U("next"),
    ],
  };
  assert.deepEqual(check(readOnly), []);

  const afterRead = {
    messages: [
      U("go"),
      ACall("read_file", { path: "~/.aside/u/0/skills/builtin/aside/SKILL.md" }, "r1"),
      ACall("repl", { code: "await aside.sessions.update('abc', {})" }, "u1"),
      U("next"),
    ],
  };
  assert.deepEqual(check(afterRead), []);
});

test("skillsRoot option customizes built-in and extra rule SKILL.md paths", () => {
  const body = { messages: [U("go"), ACall("repl", { code: "await aside.sessions.update('abc', {})" }), U("next")] };
  const got = check(body, { skillsRoot: "/opt/skills/" });
  assert.equal(got[0]?.path, "/opt/skills/builtin/aside/SKILL.md");
});

test("extraRules option supports custom skills, tools, paths, usedLabel, and fails open on bad regex", () => {
  const options = {
    skillsRoot: "/opt/skills",
    extraRules: [
      {
        skill: "feeds",
        tools: ["webfetch", "bash"],
        pattern: "https?://(?:www\\.)?example\\.com/feed",
        usedLabel: "example.com/feed",
      },
      {
        skill: "ops",
        path: "/custom/ops/SKILL.md",
        tools: ["edit_file", "write_file"],
        pattern: "(?:^|/)deploy\\.yaml$",
        usedLabel: "deploy.yaml",
      },
      {
        skill: "broken",
        pattern: "[unterminated",
      },
    ],
  };

  const feedHit = { messages: [U("fetch"), ACall("webfetch", { url: "https://example.com/feed/1" }), U("next")] };
  assert.deepEqual(check(feedHit, options), [
    { skill: "feeds", used: "example.com/feed", path: "/opt/skills/user/feeds/SKILL.md" },
  ]);

  const opsHit = { messages: [U("edit"), ACall("edit_file", { path: "/srv/app/deploy.yaml" }), U("next")] };
  assert.deepEqual(check(opsHit, options), [
    { skill: "ops", used: "deploy.yaml", path: "/custom/ops/SKILL.md" },
  ]);

  const wrongTool = { messages: [U("edit"), ACall("read_file", { path: "/srv/app/deploy.yaml" }), U("next")] };
  assert.deepEqual(check(wrongTool, options), []);

  const afterBashRead = {
    messages: [
      U("fetch"),
      ACall("bash", { command: "cat /opt/skills/user/feeds/SKILL.md" }, "r1"),
      ACall("webfetch", { url: "https://example.com/feed/1" }, "u1"),
      U("next"),
    ],
  };
  assert.deepEqual(check(afterBashRead, options), []);
});

test("apply preserves cache-stable historical placement and skips non-aside, aux, and worker sessions", () => {
  const msgs = [
    U("start"),
    ACall("repl", { code: "await aside.settings.set('a', 1)" }, "u1"),
    U("tool_ok"),
    { role: "assistant", content: "done" },
    U("follow up"),
  ];
  const first = { messages: structuredClone(msgs) };
  assert.deepEqual(apply(first, {}), []);
  const idx = first.messages.findIndex((m) => typeof m.content === "string" && m.content.includes("Skill required:"));
  assert.equal(idx, 3);
  assert.deepEqual(first.messages[idx], message([{ skill: "aside", used: "aside.settings", path: "~/.aside/u/0/skills/builtin/aside/SKILL.md" }]));

  const make = () => ({ messages: [U("go"), ACall("repl", { code: "await aside.sessions.update('abc', {})" }), U("next")] });
  assert.equal(onRequest(make(), { agent: "claude", session: "s1" }), undefined);
  assert.equal(onRequest(make(), { agent: "aside", session: "aside:aux:1" }), undefined);
  assert.equal(onRequest(make(), { agent: "aside", session: "aside:worker:1" }), undefined);

  const body = make();
  assert.equal(onRequest(body, { agent: "aside", session: "main" }), body);
  assert.equal(body.messages.at(-1).content.includes("Skill required:"), true);
});

test("a read in the same assistant turn settles aside, extra rule fires once historically, and no state leaks across checks", () => {
  const options = { extraRules: [{ skill: "job", pattern: /run-job/g }] };
  const msgs = [
    U("start"),
    {
      role: "assistant",
      content: "",
      tool_calls: [
        tc("repl", { code: "await aside.settings.set('mode', 1)" }, "u1"),
        tc("read_file", { path: "~/.aside/u/0/skills/builtin/aside/SKILL.md" }, "r1"),
      ],
    },
    U("tool results"),
    ACall("bash", { command: "run-job" }, "j1"),
    U("more"),
    ACall("bash", { command: "run-job" }, "j2"),
    U("end"),
  ];
  const body = { messages: structuredClone(msgs) };
  assert.deepEqual(apply(body, options), []);
  const warnings = body.messages.filter((m) => typeof m.content === "string" && m.content.includes("Skill required:"));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].content, /\[job\] used "run-job"/);
  assert.doesNotMatch(warnings[0].content, /\[aside\]/);
  const warningIdx = body.messages.indexOf(warnings[0]);
  assert.equal(body.messages[warningIdx + 1].tool_calls?.[0]?.id, "j2", "the single job warning lands before the last assistant message");
  assert.equal(body.messages.filter((m) => typeof m.content === "string" && m.content.includes("[aside]")).length, 0);

  const fresh = { messages: [U("go"), ACall("bash", { command: "run-job" }, "f1"), U("next")] };
  assert.deepEqual(apply(fresh, options), ["job:run-job"]);
});
