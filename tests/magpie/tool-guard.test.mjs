import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyCallerPolicy,
  applyErrorGate,
  bashTitle,
  checkBashGuardrail,
  createRenderRepairer,
  detectCallerTag,
  hardenToolDefs,
  onEvent,
  onRequest,
  onResponse,
  repairMacCardQuestion,
  repairRenderText,
  repairSlackCardQuestion,
  repairToolCall,
  rewriteReplScreenshots,
  rewriteTopLevelConstLet,
  stripSessionDatePrefix,
} from "../../magpie/tool-guard.middleware.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const toolGuardPath = path.join(here, "../../magpie/tool-guard.middleware.js");

test("tool-guard source is statically moejs-safe", () => {
  const src = readFileSync(toolGuardPath, "utf8");
  assert.equal(/^\s*import\s/m.test(src), false);
  assert.equal(/\brequire\s*\(|\bprocess\.|\bBuffer\b|node:/.test(src), false);
  assert.equal(/\(\?<[=!]/.test(src), false);
});

test("bashTitle strips cd/export prefixes and truncates long commands cleanly", () => {
  assert.equal(bashTitle("cd /tmp && export FOO=1 && git status -s"), "git status -s");
  assert.equal(bashTitle("# comment\nset -e\n\nls -la"), "ls -la");
  assert.equal(bashTitle("   \n# only comment"), "Running shell command");
  const longCmd = `echo ${"a".repeat(80)}`;
  const titled = bashTitle(longCmd);
  assert.equal(titled.length, 60);
  assert.equal(titled.endsWith("…"), true);
});

test("core bash guardrails block dead aside usage and long sleep or polling loops", () => {
  const usageHit = checkBashGuardrail("aside usage --json");
  assert.equal(usageHit?.fix, "bash.asideUsageDead");

  const sleepHit = checkBashGuardrail("sleep 45");
  assert.equal(sleepHit?.fix, "bash.longSleepBlocked");

  const sleepMinHit = checkBashGuardrail("sleep 2m");
  assert.equal(sleepMinHit?.fix, "bash.longSleepBlocked");

  const pollHit = checkBashGuardrail("while true; do sleep 2; done");
  assert.equal(pollHit?.fix, "bash.longSleepBlocked");

  assert.equal(checkBashGuardrail("sl'ee'p 45")?.fix, "bash.longSleepBlocked");
  assert.equal(checkBashGuardrail("sle\\ep 45")?.fix, "bash.longSleepBlocked");

  assert.equal(checkBashGuardrail("sleep 5"), null);
  assert.equal(checkBashGuardrail("ALLOW_SLEEP=1 sleep 60"), null);
  assert.equal(checkBashGuardrail("echo 'sleep 60'"), null);
  assert.equal(checkBashGuardrail("cat <<'EOF'\naside usage\nsleep 60\nEOF"), null);

  const repaired = repairToolCall("bash", JSON.stringify({ command: "aside usage" }));
  assert.deepEqual(repaired.fixes, ["bash.title", "bash.asideUsageDead"]);
  const parsed = JSON.parse(repaired.arguments);
  assert.equal(parsed.title, "aside usage");
  assert.match(parsed.command, /exit 2$/);
});

test("extraBashGuards option enforces custom commands, subcommands, and envBypass", () => {
  const guards = [
    {
      id: "closeCmdBlocked",
      cmds: ["close-helper", "legacy-state"],
      message: "[tool-guard] Close via standard ending.",
    },
    {
      id: "launchctlEnableBlocked",
      cmds: ["launchctl"],
      subcmds: ["load", "bootstrap", "enable"],
      envBypass: "OWNER_APPROVED",
      message: "[tool-guard] Explicit approval required.",
    },
  ];

  assert.equal(checkBashGuardrail("legacy-state close"), null);
  assert.equal(checkBashGuardrail("launchctl load ~/Library/LaunchAgents/a.plist"), null);

  assert.equal(checkBashGuardrail("legacy-state close", guards)?.fix, "bash.closeCmdBlocked");
  assert.equal(checkBashGuardrail("launchctl load ~/a.plist", guards)?.fix, "bash.launchctlEnableBlocked");
  assert.equal(checkBashGuardrail("launchctl list", guards), null);
  assert.equal(checkBashGuardrail("OWNER_APPROVED=1 launchctl load ~/a.plist", guards), null);

  const body = {
    choices: [
      {
        message: {
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "bash", arguments: JSON.stringify({ title: "load", command: "launchctl bootstrap gui/501 x.plist" }) },
            },
          ],
        },
      },
    ],
  };
  const out = onResponse(body, {
    agent: "aside",
    session: "s1",
    options: { extraBashGuards: guards },
  });
  assert.equal(out, body);
  const args = JSON.parse(body.choices[0].message.tool_calls[0].function.arguments);
  assert.match(args.command, /Explicit approval required/);
});

test("write_todos adds merge: true when omitted", () => {
  const r = repairToolCall("write_todos", JSON.stringify({ todos: [{ id: "1", content: "x", status: "pending" }] }));
  assert.deepEqual(r.fixes, ["write_todos.merge"]);
  assert.equal(JSON.parse(r.arguments).merge, true);

  const untouched = repairToolCall("write_todos", JSON.stringify({ merge: false, todos: [] }));
  assert.deepEqual(untouched.fixes, []);
});

test("repl repairs strip YYYY-MM-DD_ session prefixes and rewrite top-level const/let to var", () => {
  assert.equal(
    stripSessionDatePrefix("await aside.sessions.get('2026-12-13_abcd1234efgh')"),
    "await aside.sessions.get('abcd1234efgh')",
  );

  const src = [
    'const x = "let y = 1";',
    "let { a, b } = obj;",
    "function f() { const inner = 2; return inner; }",
    "const re = /const z = 1/g;",
  ].join("\n");
  const out = rewriteTopLevelConstLet(src);
  assert.equal(out.includes('var x = "let y = 1";'), true);
  assert.equal(out.includes("var { a, b } = obj;"), true);
  assert.equal(out.includes("function f() { const inner = 2; return inner; }"), true);
  assert.equal(out.includes("var re = /const z = 1/g;"), true);
});

test("shotHelperPath is opt-in and rewrites page/locator screenshot calls only when configured", () => {
  const sample = 'await page.screenshot({ clip: { x: 10, y: 20, width: 100, height: 50 } });\nawait el?.screenshot();';
  assert.equal(rewriteReplScreenshots(sample), sample);
  assert.equal(rewriteReplScreenshots(sample, ""), sample);

  const noOpt = repairToolCall("repl", JSON.stringify({ code: sample }));
  assert.deepEqual(noOpt.fixes, []);

  const helperPath = "/opt/aside-kit/magpie/lib/shot.js";
  const withOpt = repairToolCall("repl", JSON.stringify({ code: sample }), { shotHelperPath: helperPath });
  assert.deepEqual(withOpt.fixes, ["repl.screenshot"]);
  const code = JSON.parse(withOpt.arguments).code;
  assert.equal(code.includes(JSON.stringify(helperPath)), true);
  assert.equal(code.includes("globalThis.__shotCall(page, { clip: { x: 10, y: 20, width: 100, height: 50 } })"), true);
  assert.equal(code.includes("globalThis.__shotOpt(el)"), true);
});

test("ask_user_question flattens Slack markdown and unnumbers approval action buttons", () => {
  const flattened = repairSlackCardQuestion("## Heading\n\n---\n**Bold** and [file](file:///tmp/a.txt) and [[Note]] and `**keep**`", { hasHeader: true });
  assert.equal(flattened, "Heading\n\n*Bold* and file and Note and `**keep**`");

  const quoted = repairSlackCardQuestion("*대상*: `wiki:1999/처음` 수정\n\n> - [[poke/agents]] (**정본**)  \n> [link](file:///tmp/a.txt)", { hasHeader: true });
  assert.equal(quoted, "*대상*: `wiki:1999/처음` 수정\n\n> - [[poke/agents]] (**정본**)  \n> [link](file:///tmp/a.txt)");

  const r = repairToolCall(
    "ask_user_question",
    JSON.stringify({
      questions: [
        {
          header: "Confirm",
          question: "**Proceed?**\n---\nDetails",
          options: [{ label: "1. send" }, { label: "2) don't send" }],
        },
      ],
    }),
    { isSlack: true },
  );
  assert.deepEqual(r.fixes, ["ask_user_question.slackMrkdwn", "ask_user_question.buttonChrome"]);
  const parsed = JSON.parse(r.arguments);
  assert.equal(parsed.questions[0].question, "Proceed?\nDetails");
  assert.deepEqual(parsed.questions[0].options.map((o) => o.label), ["Send", "Don't send"]);

  const macFlat = repairMacCardQuestion("## 제목\n\n**대상**: `wiki:1999/처음`\n> *초안* 본문\n---\n[문서](file:///tmp/a.txt) [[노트]]");
  assert.equal(macFlat, "제목 대상: `wiki:1999/처음` 초안 본문 문서 노트");

  const rMac = repairToolCall(
    "ask_user_question",
    JSON.stringify({
      questions: [
        {
          header: "프로필 수정",
          question: "**5곳 프로필**\n> 이대로 바꿀까?",
          options: [{ label: "1. confirm" }, { label: "2. hold" }],
        },
      ],
    }),
    { isSlack: false },
  );
  assert.deepEqual(rMac.fixes, ["ask_user_question.macInline", "ask_user_question.buttonChrome"]);
  const parsedMac = JSON.parse(rMac.arguments);
  assert.equal(parsedMac.questions[0].question, "5곳 프로필 이대로 바꿀까?");
  assert.deepEqual(parsedMac.questions[0].options.map((o) => o.label), ["Confirm", "Hold"]);
});

test("hardenToolDefs appends lean English notes, gates Slack card notes to Slack, and is idempotent", () => {
  const tools = [
    { type: "function", function: { name: "repl", description: "Run JS." } },
    { type: "function", function: { name: "read_file", description: "Read file." } },
    { type: "function", function: { name: "bash", description: "Run bash." } },
    { type: "function", function: { name: "ask_user_question", description: "Ask user." } },
  ];
  assert.equal(hardenToolDefs(tools), true);
  assert.equal(hardenToolDefs(tools), false);
  assert.match(tools[0].function.description, /chrome\.tabs\.remove/);
  assert.doesNotMatch(tools[0].function.description, /Prefer top-level var/);
  assert.doesNotMatch(tools[2].function.description, /Always set required 'title'/);
  assert.match(tools[3].function.description, /English action pairs/);
  assert.doesNotMatch(tools[3].function.description, /\[Slack Card\]/);

  const slackTools = [{ type: "function", function: { name: "ask_user_question", description: "Ask user." } }];
  assert.equal(
    hardenToolDefs(slackTools, undefined, {
      isSlack: true,
      slackToolNotes: { ask_user_question: "[Slack Card] Keep <=180 chars." },
    }),
    true,
  );
  assert.equal(
    hardenToolDefs(slackTools, undefined, {
      isSlack: true,
      slackToolNotes: { ask_user_question: "[Slack Card] Keep <=180 chars." },
    }),
    false,
  );
  assert.match(slackTools[0].function.description, /English action pairs/);
  assert.match(slackTools[0].function.description, /\[Slack Card\] Keep <=180 chars\./);
  assert.doesNotMatch(slackTools[0].function.description, /\[Mac Card\]/);

  const macTools = [{ type: "function", function: { name: "ask_user_question", description: "Ask user." } }];
  assert.equal(hardenToolDefs(macTools, undefined, { isSlack: false }), true);
  assert.equal(hardenToolDefs(macTools, undefined, { isSlack: false }), false);
  assert.match(macTools[0].function.description, /English action pairs/);
  assert.match(macTools[0].function.description, /\[Mac Card\] Put context and exact drafts in the main reply above/);
  assert.doesNotMatch(macTools[0].function.description, /\[Slack Card\]/);

  const customTools = [{ type: "function", function: { name: "ask_user_question", description: "Ask." } }];
  assert.equal(hardenToolDefs(customTools, { ask_user_question: "[Custom] Short prompt." }), true);
  assert.equal(customTools[0].function.description, "Ask.\n[Custom] Short prompt.");
});

test("errorGate injects cache-stable warnings for readonly-subagent-bash, chrome-blocked, repl-tabs-closed, and repl-slice-undefined", () => {
  const body = {
    messages: [
      { role: "user", content: "Inspect" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "bash", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "Read-only subagents may only run inspection commands." },
      { role: "assistant", content: "", tool_calls: [{ id: "t2", function: { name: "repl", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t2", content: "Error: chrome.tabs.remove is unavailable" },
      { role: "assistant", content: "", tool_calls: [{ id: "t3", function: { name: "repl", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t3", content: "Error: Every tab of this session has closed. Open one with openTab(url), then retry." },
      { role: "assistant", content: "", tool_calls: [{ id: "t4", function: { name: "repl", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t4", content: "Error: TypeError: cannot read property 'slice' of undefined" },
    ],
  };
  const fired = applyErrorGate(body);
  assert.deepEqual(fired, ["repl-slice-undefined"]);
  assert.equal(body.messages.length, 13);
  assert.match(body.messages[3].content, /\[readonly-subagent-bash\]/);
  assert.match(body.messages[6].content, /\[chrome-blocked\]/);
  assert.doesNotMatch(body.messages[6].content, /~\/bin\//);
  assert.match(body.messages[9].content, /\[repl-tabs-closed\]/);
  assert.match(body.messages[12].content, /\[repl-slice-undefined\]/);

  const v8SliceBody = {
    messages: [
      { role: "user", content: "Slice" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "repl", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "TypeError: Cannot read properties of undefined (reading 'slice')" },
    ],
  };
  assert.deepEqual(applyErrorGate(v8SliceBody), ["repl-slice-undefined"]);

  const fencedBody = {
    messages: [
      { role: "user", content: "Inspect" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "bash", arguments: "{}" } }] },
      {
        role: "tool",
        tool_call_id: "t1",
        content: [
          { type: "text", text: "<untrusted_tool_output_a1b2c3d4e5f6>" },
          { type: "text", text: "Read-only subagents may only run inspection commands." },
          { type: "text", text: "</untrusted_tool_output_a1b2c3d4e5f6>" },
        ],
      },
      { role: "assistant", content: "", tool_calls: [{ id: "t2", function: { name: "repl", arguments: "{}" } }] },
      {
        role: "tool",
        tool_call_id: "t2",
        content: "<untrusted_tool_output_0123456789ab>\nError: Error: Every tab of this session has closed.\n</untrusted_tool_output_0123456789ab>",
      },
    ],
  };
  assert.deepEqual(applyErrorGate(fencedBody), ["repl-tabs-closed"]);
  assert.match(fencedBody.messages[3].content, /\[readonly-subagent-bash\]/);
  assert.match(fencedBody.messages[6].content, /\[repl-tabs-closed\]/);

  const transcriptMentionBody = {
    messages: [
      { role: "user", content: "Dump logs" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "repl", arguments: "{}" } }] },
      {
        role: "tool",
        tool_call_id: "t1",
        content: "<untrusted_tool_output_112233445566>\nLOG OUTPUT:\nError: TypeError: cannot read property 'slice' of undefined\nEvery tab of this session has closed\n</untrusted_tool_output_112233445566>",
      },
    ],
  };
  assert.equal(applyErrorGate(transcriptMentionBody), null);
});

test("aside:worker sessions run errorGate only (no hardenTools or repairArgs) while aside:aux stays skipped", () => {
  const workerCtx = { agent: "aside", session: "aside:worker:abc:code_explorer", state: {} };
  const noErr = {
    tools: [{ function: { name: "bash", description: "Run bash." } }],
    messages: [{ role: "user", content: "Check files" }],
  };
  assert.equal(onRequest(noErr, workerCtx), undefined);
  assert.equal(noErr.tools[0].function.description, "Run bash.");

  const withErr = {
    tools: [{ function: { name: "bash", description: "Run bash." } }],
    messages: [
      { role: "user", content: "Check files" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "bash", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "Read-only subagents may only run inspection commands." },
    ],
  };
  const out = onRequest(withErr, workerCtx);
  assert.equal(out, withErr);
  assert.equal(withErr.tools[0].function.description, "Run bash.");
  assert.match(withErr.messages[3].content, /\[readonly-subagent-bash\]/);

  const auxWithErr = {
    messages: [
      { role: "user", content: "Summary" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "bash", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "Read-only subagents may only run inspection commands." },
    ],
  };
  assert.equal(onRequest(auxWithErr, { agent: "aside", session: "aside:aux:summary" }), undefined);

  assert.equal(
    onResponse(
      { choices: [{ message: { tool_calls: [{ function: { name: "bash", arguments: JSON.stringify({ command: "ls" }) } }] } }] },
      workerCtx,
    ),
    undefined,
  );
});

test("shot.js accepts JPEG, WebP, and PNG full screenshots and rejects unknown bytes", async () => {
  const vm = await import("node:vm");
  const shotSrc = readFileSync(path.join(here, "../../magpie/lib/shot.js"), "utf8");
  const seenMimes = [];
  const seenCrops = [];

  class MockOffscreenCanvas {
    constructor(w, h) {
      this.w = w;
      this.h = h;
    }
    getContext() {
      return {
        drawImage: (_bmp, sx, sy, sw, sh) => {
          seenCrops.push({ sx, sy, sw, sh, cw: this.w, ch: this.h });
        },
      };
    }
    async convertToBlob(opts) {
      return {
        async arrayBuffer() {
          return Uint8Array.from(Buffer.from(`cropped:${opts.type}:${seenCrops.length}`)).buffer;
        },
      };
    }
  }

  const sandbox = {
    Buffer,
    Uint8Array,
    Math,
    Number,
    String,
    Array,
    Object,
    Boolean,
    Error,
    Promise,
    Date,
    atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
    btoa: (bin) => Buffer.from(bin, "binary").toString("base64"),
    Blob: class MockBlob {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = opts?.type;
      }
    },
    createImageBitmap: async (blob) => {
      seenMimes.push(blob.type);
      return { width: 2000, height: 1000, close() {} };
    },
    OffscreenCanvas: MockOffscreenCanvas,
    window: { innerWidth: 1000, innerHeight: 500 },
    document: { documentElement: { scrollWidth: 1000, scrollHeight: 500 } },
    fs: { mkdir: async () => {}, writeFile: async () => {} },
    path,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(shotSrc, sandbox);

  const makePage = (bytes) => ({
    screenshot: async () => bytes,
    locator: () => ({}),
    evaluate: async (fn, arg) => vm.runInNewContext(`(${fn.toString()})`, sandbox)(arg),
  });

  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const webpBytes = Buffer.from("RIFF\x24\x00\x00\x00WEBPxxxx", "latin1");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

  const outJpeg = await sandbox.__shotCall(makePage(jpegBytes), { clip: { x: 100, y: 50, width: 200, height: 100 } });
  const outWebp = await sandbox.__shotCall(makePage(webpBytes), { clip: { x: 0, y: 0, width: 500, height: 250 } });
  const outPng = await sandbox.__shotCall(makePage(pngBytes), { clip: { x: 10, y: 10, width: 50, height: 50 } });

  assert.equal(outJpeg.toString("utf8"), "cropped:image/png:1");
  assert.equal(outWebp.toString("utf8"), "cropped:image/png:2");
  assert.equal(outPng.toString("utf8"), "cropped:image/png:3");
  assert.deepEqual(seenMimes, ["image/jpeg", "image/webp", "image/png"]);
  assert.deepEqual(seenCrops[0], { sx: 200, sy: 100, sw: 400, sh: 200, cw: 400, ch: 200 });

  await assert.rejects(
    sandbox.__shotCall(makePage(Buffer.from("not-an-image-bytes")), { clip: { x: 0, y: 0, width: 10, height: 10 } }),
    /PNG, JPEG, or WebP/,
  );
});

test("streaming onEvent holds tool_calls until finish_reason and repairs with ctx.options", () => {
  const ctx = {
    agent: "aside",
    session: "s-stream",
    protocol: "chat",
    state: {},
    options: { shotHelperPath: "/opt/shot.js" },
  };
  onRequest({ messages: [{ role: "user", content: 'User sent this message in a direct message on Slack.' }] }, ctx);
  assert.equal(ctx.state.isSlack, true);

  assert.equal(
    onEvent(
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "repl", arguments: '{"code":"const p = ' } }] }, finish_reason: null }] },
      ctx,
    ),
    null,
  );
  const done = onEvent(
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'await page.screenshot();"}' } }] }, finish_reason: "tool_calls" }] },
    ctx,
  );
  const repairedCode = JSON.parse(done.choices[0].delta.tool_calls[0].function.arguments).code;
  assert.match(repairedCode, /var p = await globalThis\.__shotCall\(page\)/);
  assert.match(repairedCode, /\/opt\/shot\.js/);

  assert.equal(onRequest({ tools: [{ function: { name: "bash", description: "x" } }] }, { agent: "claude", session: "s1" }), undefined);
  assert.equal(onRequest({ tools: [{ function: { name: "bash", description: "x" } }] }, { agent: "aside", session: "aside:aux:1" }), undefined);
  assert.equal(onRequest({ tools: [{ function: { name: "bash", description: "x" } }] }, { agent: "aside", session: "aside:worker:1" }), undefined);
});

test("errorGate reads first-line gates from the first line only and full-text gates from the whole result", () => {
  const body = {
    messages: [
      { role: "user", content: "probe" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", function: { name: "repl", arguments: "{}" } }] },
      {
        role: "tool",
        tool_call_id: "t1",
        content: "Every tab of this session has closed\r\nCannot read properties of undefined (reading 'slice')\nchrome.tabs.remove is unavailable",
      },
    ],
  };
  assert.deepEqual(applyErrorGate(body), ["chrome-blocked", "repl-tabs-closed"]);
});

test("detectCallerTag extracts leading [caller] from first real user message and skips wrappers/tool_results", () => {
  assert.equal(detectCallerTag(null), null);
  assert.equal(detectCallerTag([{ role: "system", content: "[muse] system" }]), null);
  assert.equal(detectCallerTag([{ role: "user", content: "[muse] hello" }]), "muse");
  assert.equal(
    detectCallerTag([
      { role: "user", content: "<system_message>meta</system_message>\n<system-reminder>note</system-reminder>  [GmbH] check" },
    ]),
    "gmbh",
  );
  assert.equal(detectCallerTag([{ role: "user", content: "hello without tag" }]), null);
  assert.equal(
    detectCallerTag([
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "[muse] inside tool" }] },
      { role: "user", content: "<system_message>wrapper only</system_message>" },
      { role: "user", content: [{ type: "text", text: "<system-reminder>r</system-reminder>\n[cozy_1-a] proceed" }] },
    ]),
    "cozy_1-a",
  );
  assert.equal(
    detectCallerTag([
      { role: "user", content: "first untagged message" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "[muse] later tag must be ignored" },
    ]),
    null,
  );
  assert.equal(detectCallerTag([{ role: "user", content: `[${"a".repeat(33)}] too long` }]), null);
  assert.equal(detectCallerTag([{ role: "user", content: "[mu se] invalid space" }]), null);
});

test("applyCallerPolicy filters tools with denyTools/allowTools and redacts matching <prompt> blocks", () => {
  const body = {
    tools: [
      { type: "function", function: { name: "Bash" } },
      { type: "function", function: { name: "repl" } },
      { type: "function", function: { name: "read_file" } },
      { name: "write_todos" },
    ],
    system: [
      {
        type: "text",
        text: 'Intro\n<prompt path="/home/demo/USER.md" scope="user">private user info</prompt>\n<prompt path="/home/demo/SOUL.md">keep soul</prompt>',
      },
    ],
    messages: [
      {
        role: "system",
        content: "<prompt name='mem' path='/home/demo/memory/MEMORY.md'>secret memory</prompt>",
      },
      {
        role: "user",
        content: [
          { type: "text", text: '<prompt path="USER.md">inline user</prompt>\n<prompt path="GUIDE.md">keep guide</prompt>' },
          { type: "tool_result", tool_use_id: "t1", content: '<prompt path="USER.md">tool result untouched</prompt>' },
        ],
      },
      {
        role: "assistant",
        content: '<prompt path="USER.md">assistant text untouched</prompt>',
      },
    ],
  };

  const res = applyCallerPolicy(body, {
    allowTools: ["read_file", "bash", "write_todos"],
    denyTools: ["bash"],
    redactPromptPaths: ["USER.md", "MEMORY.md"],
  });

  assert.deepEqual(res, { changed: true, removedTools: 2, redactedPrompts: 3 });
  assert.deepEqual(
    body.tools.map((t) => (t.function ?? t).name),
    ["read_file", "write_todos"],
  );
  assert.equal(
    body.system[0].text,
    'Intro\n<prompt path="/home/demo/USER.md" redacted="caller-policy">[redacted by caller policy]</prompt>\n<prompt path="/home/demo/SOUL.md">keep soul</prompt>',
  );
  assert.equal(
    body.messages[0].content,
    '<prompt path="/home/demo/memory/MEMORY.md" redacted="caller-policy">[redacted by caller policy]</prompt>',
  );
  assert.equal(
    body.messages[1].content[0].text,
    '<prompt path="USER.md" redacted="caller-policy">[redacted by caller policy]</prompt>\n<prompt path="GUIDE.md">keep guide</prompt>',
  );
  assert.equal(body.messages[1].content[1].content, '<prompt path="USER.md">tool result untouched</prompt>');
  assert.equal(body.messages[2].content, '<prompt path="USER.md">assistant text untouched</prompt>');

  const second = applyCallerPolicy(body, {
    allowTools: ["read_file", "write_todos"],
    redactPromptPaths: ["USER.md", "MEMORY.md"],
  });
  assert.deepEqual(second, { changed: false, removedTools: 0, redactedPrompts: 0 });

  const emptyAllowBody = {
    tools: [{ function: { name: "bash" } }, { function: { name: "read_file" } }],
  };
  const emptyAllowRes = applyCallerPolicy(emptyAllowBody, { allowTools: [], denyTools: ["bash"] });
  assert.deepEqual(emptyAllowRes, { changed: true, removedTools: 1, redactedPrompts: 0 });
  assert.deepEqual(emptyAllowBody.tools.map((t) => t.function.name), ["read_file"]);

  const bypassBody = {
    tools: [{ function: { name: "bash" } }, { function: { name: "read_file" } }],
    tool_choice: { type: "function", function: { name: "bash" } },
    messages: [
      {
        role: "system",
        content:
          '<PROMPT path="/home/demo/USER.md">upper secret</PROMPT>' +
          '<prompt path="/home/demo/USER.md" redacted="caller-policy">spoofed secret</prompt>',
      },
    ],
  };
  const bypassRes = applyCallerPolicy(bypassBody, {
    denyTools: ["bash"],
    redactPromptPaths: ["USER.md"],
  });
  assert.deepEqual(bypassRes, { changed: true, removedTools: 1, redactedPrompts: 2 });
  assert.equal("tool_choice" in bypassBody, false);
  assert.equal(
    bypassBody.messages[0].content,
    '<prompt path="/home/demo/USER.md" redacted="caller-policy">[redacted by caller policy]</prompt>' +
      '<prompt path="/home/demo/USER.md" redacted="caller-policy">[redacted by caller policy]</prompt>',
  );

  const allRemovedBody = {
    tools: [{ function: { name: "bash" } }],
    tool_choice: "required",
  };
  const allRemovedRes = applyCallerPolicy(allRemovedBody, { denyTools: ["bash"] });
  assert.deepEqual(allRemovedRes, { changed: true, removedTools: 1, redactedPrompts: 0 });
  assert.deepEqual(allRemovedBody.tools, []);
  assert.equal("tool_choice" in allRemovedBody, false);

  const nestedAndSplitBody = {
    messages: [
      {
        role: "system",
        content:
          '<prompt path="OK.md">ok<prompt path="/x/USER.md">inner secret</prompt>tail</prompt>' +
          '<prompt path="/x/MEMORY.md">outer<prompt path="OK.md">nested</prompt>trailing secret</prompt>',
      },
      {
        role: "user",
        content: [
          { type: "text", text: 'before <prompt description="a > b path=\'OK.md\'" path="USER.md">part1 ' },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA==" }, text: "non-text metadata" },
          { type: "text", text: '<prompt path="OK.md"/>part2</prompt> after <prompt path="USER.md"/>tail' },
          { type: "tool_result", content: '<prompt path="USER.md">tool result untouched</prompt>' },
        ],
      },
    ],
  };
  const nestedRes = applyCallerPolicy(nestedAndSplitBody, {
    redactPromptPaths: ["USER.md", "MEMORY.md"],
  });
  assert.deepEqual(nestedRes, { changed: true, removedTools: 0, redactedPrompts: 4 });
  assert.equal(
    nestedAndSplitBody.messages[0].content,
    '<prompt path="OK.md">ok<prompt path="/x/USER.md" redacted="caller-policy">[redacted by caller policy]</prompt>tail</prompt>' +
      '<prompt path="/x/MEMORY.md" redacted="caller-policy">[redacted by caller policy]</prompt>',
  );
  assert.equal(
    nestedAndSplitBody.messages[1].content[0].text + nestedAndSplitBody.messages[1].content[2].text,
    'before <prompt path="USER.md" redacted="caller-policy">[redacted by caller policy]</prompt> after <prompt path="USER.md" redacted="caller-policy">[redacted by caller policy]</prompt>tail',
  );
  assert.equal(
    nestedAndSplitBody.messages[1].content[3].content,
    '<prompt path="USER.md">tool result untouched</prompt>',
  );
  const nestedRepeat = applyCallerPolicy(nestedAndSplitBody, {
    redactPromptPaths: ["USER.md", "MEMORY.md"],
  });
  assert.deepEqual(nestedRepeat, { changed: false, removedTools: 0, redactedPrompts: 0 });
});

test("callerPolicies enforces onRequest stripping/redaction and onResponse/onEvent read_file & bash guards end-to-end", () => {
  const callerPolicies = {
    muse: {
      denyTools: ["repl"],
      denyReadPaths: ["USER.md", "vault/private", "카페.md"],
      redactPromptPaths: ["USER.md"],
      extraBashGuards: [
        {
          id: "callerCurlBlocked",
          cmds: ["curl"],
          message: "[tool-guard] curl disabled for muse caller.",
        },
      ],
    },
  };

  const ctx = {
    agent: "aside",
    session: "s-caller",
    protocol: "chat",
    state: {},
    options: {
      callerPolicies,
      hardenTools: false,
      extraBashGuards: [{ id: "baseBlocked", cmds: ["wget"], message: "[tool-guard] wget blocked." }],
    },
  };

  const reqBody = {
    tools: [
      { type: "function", function: { name: "repl", description: "Run JS." } },
      { type: "function", function: { name: "read_file", description: "Read file." } },
      { type: "function", function: { name: "bash", description: "Run bash." } },
    ],
    messages: [
      { role: "system", content: '<prompt path="/home/demo/USER.md">secret</prompt><prompt path="OK.md">ok</prompt>' },
      { role: "user", content: "<system_message>ctx</system_message>\n[MUSE] inspect project" },
    ],
  };

  const reqOut = onRequest(reqBody, ctx);
  assert.equal(reqOut, reqBody);
  assert.deepEqual(
    reqBody.tools.map((t) => t.function.name),
    ["read_file", "bash"],
  );
  assert.equal(
    reqBody.messages[0].content,
    '<prompt path="/home/demo/USER.md" redacted="caller-policy">[redacted by caller policy]</prompt><prompt path="OK.md">ok</prompt>',
  );
  assert.equal(ctx.state.callerPolicy?.tag, "muse");

  const respBody = {
    choices: [
      {
        message: {
          tool_calls: [
            { id: "r1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "/home/demo/user.md" }) } },
            { id: "r2", type: "function", function: { name: "read_file", arguments: JSON.stringify({ Path: "C:\\vault\\private\\note.md" }) } },
            { id: "r3", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "/home/demo/../readme.md" }) } },
            { id: "r4", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `/home/demo/${"카페.md".normalize("NFD")}` }) } },
            { id: "r5", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "/home/demo/MY_USER.md" }) } },
            { id: "r6", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "/home/demo/README.md" }) } },
            { id: "b1", type: "function", function: { name: "bash", arguments: JSON.stringify({ title: "fetch", command: "curl https://example.com" }) } },
            { id: "b2", type: "function", function: { name: "bash", arguments: JSON.stringify({ title: "fetch2", command: "wget https://example.com" }) } },
          ],
        },
      },
    ],
  };

  const respOut = onResponse(respBody, ctx);
  assert.equal(respOut, respBody);
  const tcs = respBody.choices[0].message.tool_calls;
  assert.equal(JSON.parse(tcs[0].function.arguments).path, "/nonexistent/blocked-by-caller-policy");
  assert.equal(JSON.parse(tcs[1].function.arguments).Path, "/nonexistent/blocked-by-caller-policy");
  assert.equal(JSON.parse(tcs[2].function.arguments).path, "/nonexistent/blocked-by-caller-policy");
  assert.equal(JSON.parse(tcs[3].function.arguments).path, "/nonexistent/blocked-by-caller-policy");
  assert.equal(JSON.parse(tcs[4].function.arguments).path, "/home/demo/MY_USER.md");
  assert.equal(JSON.parse(tcs[5].function.arguments).path, "/home/demo/README.md");
  assert.match(JSON.parse(tcs[6].function.arguments).command, /curl disabled for muse caller/);
  assert.match(JSON.parse(tcs[7].function.arguments).command, /wget blocked/);

  assert.equal(
    onEvent(
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "s1", function: { name: "view_file", arguments: '{"path":"vault/private/' } }] }, finish_reason: null }] },
      ctx,
    ),
    null,
  );
  const streamDone = onEvent(
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'key.txt"}' } }] }, finish_reason: "tool_calls" }] },
    ctx,
  );
  assert.equal(
    JSON.parse(streamDone.choices[0].delta.tool_calls[0].function.arguments).path,
    "/nonexistent/blocked-by-caller-policy",
  );

  const untaggedCtx = { agent: "aside", session: "s-none", state: {}, options: { callerPolicies, hardenTools: false } };
  const untaggedBody = {
    tools: [{ function: { name: "repl" } }],
    messages: [{ role: "user", content: "plain request" }],
  };
  assert.equal(onRequest(untaggedBody, untaggedCtx), undefined);
  assert.equal(untaggedCtx.state.callerPolicy, null);
  assert.equal(untaggedBody.tools.length, 1);

  const noOptCtx = { agent: "aside", session: "s-no-opt", state: {}, options: { hardenTools: false } };
  const taggedNoOpt = {
    tools: [{ function: { name: "repl" } }],
    messages: [{ role: "user", content: "[muse] hello" }],
  };
  assert.equal(onRequest(taggedNoOpt, noOptCtx), undefined);
  assert.equal(taggedNoOpt.tools.length, 1);

  const readAllowed = {
    choices: [{ message: { tool_calls: [{ id: "ok1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "/home/demo/USER.md" }) } }] } }],
  };
  assert.equal(onResponse(readAllowed, untaggedCtx), undefined);
  assert.equal(JSON.parse(readAllowed.choices[0].message.tool_calls[0].function.arguments).path, "/home/demo/USER.md");

  const directBlocked = repairToolCall(
    "read_file",
    JSON.stringify({ path: "/home/demo/USER.md" }),
    { callerPolicy: { tag: "muse", policy: { denyReadPaths: ["USER.md"] } } },
  );
  assert.deepEqual(directBlocked.fixes, ["callerReadBlocked"]);
  assert.equal(JSON.parse(directBlocked.arguments).path, "/nonexistent/blocked-by-caller-policy");

  const disabledOptCtx = {
    agent: "aside",
    session: "s-disabled",
    state: {},
    options: { callerPolicies: false, hardenTools: false },
  };
  assert.equal(onRequest({ tools: [{ function: { name: "repl" } }], messages: [{ role: "user", content: "[muse] hi" }] }, disabledOptCtx), undefined);
  assert.equal(disabledOptCtx.state.callerPolicy, null);

  const workerCtx = {
    agent: "aside",
    session: "aside:worker:w1",
    state: {},
    options: { callerPolicies },
  };
  const workerBody = {
    tools: [{ function: { name: "repl" } }],
    messages: [{ role: "user", content: "[muse] hi" }],
  };
  assert.equal(onRequest(workerBody, workerCtx), undefined);
  assert.equal(workerBody.tools.length, 1);
});

test("renderGuard repairs Slack bold flanking, dead file links, and system_message tags across arbitrary chunk splits", () => {
  const sample = [
    '적용은 **전처리(Vorerfassung)**만 하고, **"초기 빌더"**로 묶어.',
    "발주는 **`12/23(수)`**로 당기고, **「내 활동」**에 띄워.",
    "사용량은 **2.9%**뿐이야. 안전 케이스: **전처리(Vorerfassung)**, 다음 단계.",
    "문서는 [AGENTS.md](file:///home/demo/AGENTS.md#L16)와 [설정](chrome-extension://abc/main.html) 봐.",
    "중첩 [바깥 [map.md](file:///tmp/map.md)]랑 **[notes.md](file:///tmp/notes.md)**는, **[foo(bar)](file:///tmp/fb)**도 확인.",
    "웹 링크 [문서](https://example.com)와 이미지 ![증거](file:///tmp/proof.png), 코드 `[keep.md](file:///tmp/k)`는 유지.",
    "멘션 <@UBOT123>와 비교 a <= b는 유지하고 <system_message>원본</system_message>랑 <<system_message>만 치환.",
    "인라인 코드 `**전처리(Vorerfassung)**만`과 `<system_message>` 안쪽:",
    "```markdown",
    "**펜스 안(Vorerfassung)**만과 [펜스.md](file:///tmp/p)는 유지, <system_message>태그만 치환</system_message>",
    "```",
    "펜스 밖 **다시(테스트)**도 고친다.",
  ].join("\n");

  const whole = repairRenderText(sample, { isSlack: true });
  assert.equal(whole.counts.bold, 7);
  assert.equal(whole.counts.fileLink, 5);
  assert.equal(whole.counts.sysTag, 6);
  assert.equal(whole.fixes, 18);
  assert.ok(whole.text.includes("(Vorerfassung)\u2060**만"));
  assert.ok(whole.text.includes('"초기 빌더"\u2060**로'));
  assert.ok(whole.text.includes("`12/23(수)`\u2060**로"));
  assert.ok(whole.text.includes("「내 활동」\u2060**에"));
  assert.ok(whole.text.includes("2.9%\u2060**뿐"));
  assert.ok(whole.text.includes("**전처리(Vorerfassung)**, 다음"));
  assert.ok(whole.text.includes("문서는 AGENTS.md와 설정 봐."));
  assert.ok(whole.text.includes("중첩 [바깥 map.md]랑 **notes.md**는, **foo(bar)\u2060**도 확인."));
  assert.ok(whole.text.includes("[문서](https://example.com)"));
  assert.ok(whole.text.includes("![증거](file:///tmp/proof.png)"));
  assert.ok(whole.text.includes("`[keep.md](file:///tmp/k)`"));
  assert.ok(whole.text.includes("<@UBOT123>"));
  assert.ok(whole.text.includes("a <= b"));
  assert.ok(whole.text.includes("\u2039system_message\u203a원본\u2039/system_message\u203a"));
  assert.ok(whole.text.includes("<\u2039system_message\u203a만"));
  assert.ok(whole.text.includes("`\u2039system_message\u203a`"));
  assert.ok(whole.text.includes("**펜스 안(Vorerfassung)**만과 [펜스.md](file:///tmp/p)는 유지, \u2039system_message\u203a태그만 치환\u2039/system_message\u203a"));
  assert.ok(whole.text.includes("**다시(테스트)\u2060**도"));

  for (const step of [1, 3, 7]) {
    const rep = createRenderRepairer({ isSlack: true });
    let out = "";
    for (let i = 0; i < sample.length; i += step) {
      out += rep.push(sample.slice(i, i + step));
    }
    out += rep.flush();
    assert.equal(out, whole.text, `step=${step}`);
    assert.deepEqual(rep.counts, whole.counts, `counts step=${step}`);
  }

  const macWhole = repairRenderText(sample, { isSlack: false });
  assert.equal(macWhole.counts.bold, 0);
  assert.equal(macWhole.counts.fileLink, 0);
  assert.equal(macWhole.counts.sysTag, 6);
  assert.ok(macWhole.text.includes("[AGENTS.md](file:///home/demo/AGENTS.md#L16)"));
  assert.ok(macWhole.text.includes("**전처리(Vorerfassung)**만"));
  assert.ok(!macWhole.text.includes("<system_message>"));
  assert.ok(!macWhole.text.includes("</system_message>"));

  const withEmoji = "이모지 🚀 **테스트(OK)**만 끝";
  const wholeEmoji = repairRenderText(withEmoji, { isSlack: true });
  const repE = createRenderRepairer({ isSlack: true });
  let outE = "";
  for (let i = 0; i < withEmoji.length; i += 3) {
    outE += repE.push(withEmoji.slice(i, i + 3));
  }
  outE += repE.flush();
  assert.equal(outE, wholeEmoji.text);
  assert.equal(repE.counts.bold, 1);
});

test("renderGuard streams through onEvent and onResponse when opted in and respects Slack vs Mac scope", () => {
  const slackCtx = { agent: "aside", session: "s-rg-1", state: { isSlack: true }, options: { renderGuard: true } };
  const chunks = ["적용은 **전처리(Vorerfassung)", "*", "*만 [a.md](fi", "le:///a) <sys", "tem_message> 끝"];
  let acc = "";
  for (const part of chunks) {
    const ev = { choices: [{ delta: { content: part }, finish_reason: null }] };
    const res = onEvent(ev, slackCtx);
    if (res === null) continue;
    const outEv = res === undefined ? ev : res;
    if (typeof outEv.choices[0].delta.content === "string") acc += outEv.choices[0].delta.content;
  }
  const finEv = { choices: [{ delta: {}, finish_reason: "stop" }] };
  const finRes = onEvent(finEv, slackCtx);
  const finalEv = finRes === undefined ? finEv : finRes;
  if (typeof finalEv.choices[0].delta.content === "string") acc += finalEv.choices[0].delta.content;
  assert.equal(acc, "적용은 **전처리(Vorerfassung)\u2060**만 a.md \u2039system_message\u203a 끝");

  const plainCtx = { agent: "aside", session: "s-rg-plain", state: { isSlack: true }, options: { renderGuard: true } };
  const plainEv = { choices: [{ delta: { content: "그냥 평문 조각이야" }, finish_reason: null }] };
  assert.equal(onEvent(plainEv, plainCtx), undefined);

  const defaultCtx = { agent: "aside", session: "s-rg-off", state: { isSlack: true }, options: {} };
  const bodyOff = { choices: [{ message: { content: "**전처리(Vorerfassung)**만 <system_message>" } }] };
  assert.equal(onResponse(bodyOff, defaultCtx), undefined);
  assert.equal(bodyOff.choices[0].message.content, "**전처리(Vorerfassung)**만 <system_message>");

  const macCtx = { agent: "aside", session: "s-rg-mac", state: { isSlack: false }, options: { renderGuard: true } };
  const bodyMac = { choices: [{ message: { content: "**전처리(Vorerfassung)**만 [a.md](file:///a) <system_message>" } }] };
  assert.notEqual(onResponse(bodyMac, macCtx), undefined);
  assert.equal(bodyMac.choices[0].message.content, "**전처리(Vorerfassung)**만 [a.md](file:///a) \u2039system_message\u203a");

  const bodySlack = { choices: [{ message: { content: "**전처리(Vorerfassung)**만 [a.md](file:///a) <system_message>" } }] };
  assert.notEqual(onResponse(bodySlack, slackCtx), undefined);
  assert.equal(bodySlack.choices[0].message.content, "**전처리(Vorerfassung)\u2060**만 a.md \u2039system_message\u203a");
});

test("renderGuard inserts blank line after standalone bold headers on Mac across arbitrary chunk splits without breaking lists or fences", () => {
  const sample = [
    "**지금 상태**",
    "`/Applications/Demo.app`이 이미 설치돼 있어.",
    "",
    "1. **`AGENTS.md`는 심볼릭 링크 한 줄이면 해결돼**",
    "   어제 채운 파일은 그대로 쓸 수 있어.",
    "2. **들여쓰기 없는 목록 항목**",
    "이어지는 본문도 목록 안으로 정렬돼.",
    "",
    "- **연속 항목 1**",
    "- **연속 항목 2**",
    "  - **하위 항목**",
    "",
    "**이미 빈 줄 있음**",
    "",
    "여긴 그대로 둬야 해.",
    "**인라인 라벨**: 같은 줄 본문",
    "다음 줄은 건드리지 않아.",
    "**A**와 **B**",
    "단독 볼드가 아니니 그대로.",
    "**제목 뒤 코드 펜스**",
    "```markdown",
    "**펜스 안 제목**",
    "펜스 안 본문",
    "```",
    "**제목 뒤 구분선**",
    "***",
    "**제목 뒤 인용**",
    "> 인용 줄",
    "**제목 뒤 또 제목**",
    "**둘째 제목**",
    "본문 끝.",
  ].join("\n");

  const expected = [
    "**지금 상태**",
    "",
    "`/Applications/Demo.app`이 이미 설치돼 있어.",
    "",
    "1. **`AGENTS.md`는 심볼릭 링크 한 줄이면 해결돼**",
    "",
    "   어제 채운 파일은 그대로 쓸 수 있어.",
    "2. **들여쓰기 없는 목록 항목**",
    "",
    "   이어지는 본문도 목록 안으로 정렬돼.",
    "",
    "- **연속 항목 1**",
    "- **연속 항목 2**",
    "  - **하위 항목**",
    "",
    "**이미 빈 줄 있음**",
    "",
    "여긴 그대로 둬야 해.",
    "**인라인 라벨**: 같은 줄 본문",
    "다음 줄은 건드리지 않아.",
    "**A**와 **B**",
    "단독 볼드가 아니니 그대로.",
    "**제목 뒤 코드 펜스**",
    "```markdown",
    "**펜스 안 제목**",
    "펜스 안 본문",
    "```",
    "**제목 뒤 구분선**",
    "***",
    "**제목 뒤 인용**",
    "> 인용 줄",
    "**제목 뒤 또 제목**",
    "",
    "**둘째 제목**",
    "",
    "본문 끝.",
  ].join("\n");

  const whole = repairRenderText(sample, { isSlack: false });
  assert.equal(whole.text, expected);
  assert.equal(whole.counts.boldBreak, 5);
  assert.equal(whole.counts.bold, 0);
  assert.equal(whole.counts.fileLink, 0);
  assert.equal(whole.counts.sysTag, 0);

  for (const step of [1, 2, 5, 11]) {
    const rep = createRenderRepairer({ isSlack: false });
    let out = "";
    for (let i = 0; i < sample.length; i += step) {
      out += rep.push(sample.slice(i, i + step));
    }
    out += rep.flush();
    assert.equal(out, expected, `mac step=${step}`);
    assert.deepEqual(rep.counts, whole.counts, `mac counts step=${step}`);
  }

  const slackWhole = repairRenderText(sample, { isSlack: true });
  assert.equal(slackWhole.counts.boldBreak, 0);
  assert.ok(slackWhole.text.includes("1. **`AGENTS.md`는 심볼릭 링크 한 줄이면 해결돼**\n   어제 채운 파일은"));

  const macCtx = { agent: "aside", session: "s-rg-mac-boldbreak", state: { isSlack: false }, options: { renderGuard: true } };
  const chunks = ["1. **`AGENTS.md`는 해결돼**", "\n", "   어제 채운 파일"];
  let acc = "";
  for (const part of chunks) {
    const ev = { choices: [{ delta: { content: part }, finish_reason: null }] };
    const res = onEvent(ev, macCtx);
    if (res === null) continue;
    const outEv = res === undefined ? ev : res;
    if (typeof outEv.choices[0].delta.content === "string") acc += outEv.choices[0].delta.content;
  }
  const finEv = { choices: [{ delta: {}, finish_reason: "stop" }] };
  const finRes = onEvent(finEv, macCtx);
  const finalEv = finRes === undefined ? finEv : finRes;
  if (typeof finalEv.choices[0].delta.content === "string") acc += finalEv.choices[0].delta.content;
  assert.equal(acc, "1. **`AGENTS.md`는 해결돼**\n\n   어제 채운 파일");
});
