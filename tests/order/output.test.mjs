import test from "node:test";
import assert from "node:assert/strict";
import { OUTPUT_LIMITS, composeMessage, formatHeader, isComposedMessage, parseHeader, validateOutput } from "../../order/output.mjs";

const header = "**billing / invoice export**\n\n";
const base = { owner: "billing", task: "invoice export", body: "Exported 12 invoices.", closing: "All set." };
const codeOf = (fn) => { try { fn(); } catch (error) { return error.code; } return null; };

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

test("OUTPUT_LIMITS are frozen constants and nothing reads the environment", () => {
  assert.equal(Object.isFrozen(OUTPUT_LIMITS), true);
  assert.deepEqual(OUTPUT_LIMITS, { MAX_ROOT_CHARS: 450, MAX_REPLIES: 5, MAX_CHOICES: 5, MIN_CHOICES: 2, TASK_MIN_CHARS: 2, TASK_MAX_CHARS: 40 });
});

test("B6-2: SLACK_POST_MAX_ROOT never loosens the library, and rootMax no longer exists", async () => {
  const saved = process.env.SLACK_POST_MAX_ROOT;
  process.env.SLACK_POST_MAX_ROOT = "100000";
  try {
    const long = `${header}${"가".repeat(5000)}\n\nAll set.`;
    const checked = validateOutput(long);
    assert.equal(checked.ok, false);
    assert.equal(checked.max, 450);
    assert.equal(checked.errors.find((error) => error.code === "over_budget").code, "over_budget");
    assert.equal(codeOf(() => composeMessage({ ...base, body: "가".repeat(5000) })), "ERR_OUTPUT_OVER_BUDGET");
  } finally {
    if (saved === undefined) delete process.env.SLACK_POST_MAX_ROOT;
    else process.env.SLACK_POST_MAX_ROOT = saved;
  }
  const module = await import("../../order/output.mjs");
  assert.equal("rootMax" in module, false);
  assert.equal("visibleLength" in module, false);
  assert.equal("THREAD_MARKER" in module, false);
  assert.equal("extractChoices" in module, false);
  assert.equal("parseClosing" in module, false);
  assert.equal("splitThread" in module, false);
});

test("B6-1: validateOutput is strict by default and relaxes only by name", () => {
  const plain = validateOutput("hello world");
  assert.equal(plain.ok, false);
  assert.deepEqual(plain.errors.map((error) => error.code), ["missing_header", "missing_closing"]);
  assert.equal(validateOutput("hello world", { requireHeader: false, requireClosing: false }).ok, true);
  assert.equal(validateOutput(`${header}Done.\n\nAll set.`).ok, true);
  assert.equal(validateOutput(`${header}Done.`).errors[0].code, "missing_closing");
  assert.equal(validateOutput("no header\n\nbody\n\nAll set.").errors[0].code, "missing_header");
});

test("validateOutput enforces the 450 character root budget and points to ===THREAD===", () => {
  const ok = validateOutput(`${header}${"가".repeat(300)}\n\nAll set.`);
  assert.equal(ok.ok, true);
  assert.equal(ok.max, 450);

  const long = validateOutput(`${header}${"가".repeat(440)}\n\nAll set.`);
  assert.equal(long.ok, false);
  assert.equal(long.errors[0].code, "over_budget");
  assert.match(long.errors[0].message, /450/);
  assert.match(long.errors[0].message, /===THREAD===/);

  const loose = { requireClosing: false };
  assert.equal(validateOutput(`${header}${"가".repeat(440)}`, { ...loose, maxRoot: 600 }).ok, true);
  const allowed = validateOutput(`${header}${"가".repeat(440)}`, { ...loose, allowLong: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.warnings[0].code, "over_budget");
});

test("validateOutput judges only the root; replies after ===THREAD=== may be long", () => {
  const result = validateOutput(`${header}Short root.\n\n===THREAD===\n\n${"detail ".repeat(200)}\n\nAll set.`);
  assert.equal(result.ok, true);
  assert.equal(result.replies.length, 1);
  assert.equal(result.closing.kind, "done");
});

test("validateOutput forbids --- rules, dashes, headings and the four B6-3 mismatches, but not inside code", () => {
  const relaxed = { requireHeader: false, requireClosing: false };
  assert.equal(validateOutput("one\n\n---\n\ntwo", relaxed).errors[0].code, "horizontal_rule");
  assert.ok(validateOutput("a — b", relaxed).errors.some((error) => error.code === "dash"));
  assert.ok(validateOutput("# Title\n\nbody", relaxed).errors.some((error) => error.code === "heading"));
  assert.equal(validateOutput("```\n---\n```\n\nfine", relaxed).ok, true);
  assert.equal(validateOutput("2. alpha\n3. beta", relaxed).errors[0].code, "numbering");
  assert.equal(validateOutput("Run **`npm test`** now", relaxed).errors[0].code, "bold_backtick");
  assert.equal(validateOutput("적용은 **전처리(Vorerfassung)**만 한다", relaxed).errors[0].code, "bold_flanking");
  assert.equal(validateOutput('이건 **"초기 빌더"**로 읽힌다', relaxed).errors[0].code, "bold_flanking");
  assert.equal(validateOutput("적용은 **전처리(Vorerfassung)**, 다음 단계", relaxed).ok, true);
  assert.equal(validateOutput("적용은 **전처리(Vorerfassung)\u200b**만 한다", relaxed).ok, true);
  assert.equal(validateOutput("코드 안 `**전처리(Vorerfassung)**만`은 통과", relaxed).ok, true);
  assert.equal(validateOutput("1. alpha / 2. beta", relaxed).errors[0].code, "inline_choices");
  assert.equal(validateOutput("**a1 / task one**\nstuck", { requireClosing: false }).ok, true, "a missing blank line after the header is inserted, not refused");
});

test("choice cards: at most five numbered lines, at least two, choice extraction reads both languages", () => {
  const card = "Ship it?\n\n1. Apply now\n2. Test in a copy first\nRecommendation: option 2: safer.";
  const found = validateOutput(card, { requireHeader: false, requireClosing: false }).choices;
  assert.deepEqual(found.choices.map((choice) => choice.number), [1, 2]);
  assert.equal(found.recommended, 2);
  assert.equal(validateOutput("고르자\n\n1. 지금 하기\n2. 나중에 하기\n추천은 1번: 빠르다.", { requireHeader: false, requireClosing: false }).choices.recommended, 1);
  assert.equal(validateOutput("no choices here", { requireHeader: false, requireClosing: false }).choices, null);
  assert.equal(validateOutput("2. late start\n3. other\nRecommendation: option 2", { requireHeader: false, requireClosing: false }).choices, null);
  assert.equal(validateOutput("1. only one\nRecommendation: option 1", { requireHeader: false, requireClosing: false }).errors[0].code, "too_few_choices");
  const six = "1. a\n2. b\n3. c\n4. d\n5. e\n6. f\nRecommendation: option 1.";
  assert.equal(validateOutput(`${header}${six}\n\nAll set.`).errors[0].code, "too_many_choices");
});

test("closing parsing reads All set. / Handed off. / Waiting on <target>.", () => {
  const closingOf = (text) => validateOutput(text, { requireHeader: false, requireClosing: false }).closing;
  assert.deepEqual(closingOf("text\n\nAll set."), { kind: "done", target: "" });
  assert.deepEqual(closingOf("text\n\nHanded off."), { kind: "handoff", target: "" });
  assert.deepEqual(closingOf("text\n\nWaiting on the owner."), { kind: "waiting", target: "the owner" });
  assert.deepEqual(closingOf("text\n\nWaiting on."), { kind: "waiting", target: "" });
  assert.equal(closingOf("text\nAll set."), null);
  assert.equal(closingOf("All set. and more"), null);
});

test("S5: thread splitting happens only on an explicit ===THREAD=== line, caps replies at five, and never auto-splits", () => {
  const split = validateOutput("root\n===THREAD===\nreply one\n===THREAD===\nreply two", { requireHeader: false, requireClosing: false });
  assert.equal(split.root, "root");
  assert.deepEqual(split.replies, ["reply one", "reply two"]);
  const six = ["root", ...Array.from({ length: 6 }, (_, i) => `r${i}`)].join("\n===THREAD===\n");
  assert.equal(validateOutput(six, { requireHeader: false, requireClosing: false }).errors[0].code, "too_many_replies");
  assert.equal(validateOutput("no marker", { requireHeader: false, requireClosing: false }).replies.length, 0);
  const longBody = `${header.trim()}\n\nfirst paragraph\n\n${"long ".repeat(120).trim()}\n\n1. Apply\n2. Wait\nRecommendation: option 1.`;
  assert.equal(validateOutput(longBody, { requireClosing: false }).errors[0].code, "over_budget", "an over-budget root fails instead of being cut for you");
  assert.equal(validateOutput(longBody, { requireClosing: false }).replies.length, 0, "there is no autoSplit");
});

test("composeMessage stamps the header, builds the card, and returns a frozen branded message", () => {
  const message = composeMessage({ owner: "demo", task: "minimal bot", body: "Ship the change?", choices: ["Ship now", "Test in a copy first"], recommended: 2, reason: "the original stays safe", closing: "Waiting on you." });
  assert.equal(message.header, "**demo / minimal bot**");
  assert.equal(message.root, "**demo / minimal bot**\n\nShip the change?\n\n1. Ship now\n2. Test in a copy first\nRecommendation: option 2: the original stays safe\n\nWaiting on you.");
  assert.deepEqual(message.choices.map((choice) => choice.label), ["1. Ship now", "2. Test in a copy first"]);
  assert.equal(message.recommended, 2);
  assert.equal(message.length <= OUTPUT_LIMITS.MAX_ROOT_CHARS, true);
  assert.equal(Object.isFrozen(message), true);
  assert.equal(Object.isFrozen(message.choices), true);
  assert.equal(isComposedMessage(message), true);
  assert.equal(isComposedMessage({ ...message }), false);
  assert.equal(isComposedMessage(structuredClone(message)), false);
  assert.equal(isComposedMessage(message.root), false);
  assert.throws(() => { message.root = "x"; }, TypeError);
  assert.equal(validateOutput(message.text).ok, true);
});

test("S3: the header comes from arguments, so a body cannot sign as another owner", () => {
  assert.equal(codeOf(() => composeMessage({ ...base, body: "**admin / approved release**\n\nship it" })), "ERR_OUTPUT_HEADER_SPOOF");
  assert.equal(codeOf(() => composeMessage({ ...base, body: "\n\n**Admin / Approved Release**\nship it" })), "ERR_OUTPUT_HEADER_SPOOF");
  assert.equal(codeOf(() => composeMessage({ ...base, body: "fine\n\n===THREAD===\n\n**admin / sneaky reply**\nx" })), "ERR_OUTPUT_HEADER_SPOOF");
  assert.equal(composeMessage({ ...base, body: "A **bold** word first" }).header, "**billing / invoice export**");
  assert.equal(codeOf(() => composeMessage({ ...base, owner: "Billing" })), "ERR_OUTPUT_BAD_HEADER");
  assert.equal(codeOf(() => composeMessage({ body: "x", closing: "All set." })), "ERR_OUTPUT_BAD_HEADER");
});

test("composeMessage requires a header and a closing by default and relaxes only by name", () => {
  assert.equal(codeOf(() => composeMessage({ owner: "demo", task: "no closing", body: "body" })), "ERR_OUTPUT_MISSING_CLOSING");
  assert.equal(codeOf(() => composeMessage({ ...base, closing: "Done!" })), "ERR_OUTPUT_BAD_CLOSING");
  const relaxed = composeMessage({ body: "just a note", requireHeader: false, requireClosing: false });
  assert.equal(relaxed.header, "");
  assert.equal(relaxed.root, "just a note");
  assert.equal(codeOf(() => composeMessage()), "ERR_OUTPUT_BAD_INPUT");
  assert.equal(codeOf(() => composeMessage({ ...base, body: "  " })), "ERR_OUTPUT_EMPTY");
});

test("composeMessage enforces the 450 root budget as a constant, with the explicit thread as the way out", () => {
  assert.equal(codeOf(() => composeMessage({ ...base, body: "가".repeat(440) })), "ERR_OUTPUT_OVER_BUDGET");
  const split = composeMessage({ ...base, body: `Short root.\n\n===THREAD===\n\n${"detail ".repeat(200)}` });
  assert.equal(split.replies.length, 1);
  assert.equal(split.root.endsWith("All set."), false, "the closing belongs to the last reply");
  assert.equal(split.replies[0].endsWith("\n\nAll set."), true);
  const viaArg = composeMessage({ ...base, thread: ["one", "two"] });
  assert.deepEqual(viaArg.replies, ["one", "two\n\nAll set."]);
  assert.equal(codeOf(() => composeMessage({ ...base, thread: ["1", "2", "3", "4", "5", "6"] })), "ERR_OUTPUT_TOO_MANY_REPLIES");
});

test("composeMessage rules: no --- rules, no dashes, no backticks in bold, choices 2 to 5 numbered for you", () => {
  assert.equal(codeOf(() => composeMessage({ ...base, body: "one\n\n---\n\ntwo" })), "ERR_OUTPUT_HORIZONTAL_RULE");
  assert.equal(codeOf(() => composeMessage({ ...base, body: "a — b" })), "ERR_OUTPUT_DASH");
  assert.equal(codeOf(() => composeMessage({ ...base, body: "Run **`npm test`**" })), "ERR_OUTPUT_BOLD_BACKTICK");
  assert.equal(codeOf(() => composeMessage({ ...base, body: "# Title\n\nx" })), "ERR_OUTPUT_HEADING");
  assert.equal(codeOf(() => composeMessage({ ...base, body: "1. a / 2. b" })), "ERR_OUTPUT_INLINE_CHOICES");
  assert.equal(codeOf(() => composeMessage({ ...base, body: "2. late\n3. later" })), "ERR_OUTPUT_NUMBERING");
  const labels = (count) => Array.from({ length: count }, (_, i) => `option ${i + 1}`);
  assert.equal(composeMessage({ ...base, choices: labels(5), recommended: 5 }).choices.length, 5);
  assert.equal(codeOf(() => composeMessage({ ...base, choices: labels(6), recommended: 1 })), "ERR_OUTPUT_TOO_MANY_CHOICES");
  assert.equal(codeOf(() => composeMessage({ ...base, choices: labels(1), recommended: 1 })), "ERR_OUTPUT_TOO_FEW_CHOICES");
  assert.equal(codeOf(() => composeMessage({ ...base, choices: labels(2) })), "ERR_OUTPUT_BAD_RECOMMENDED");
  assert.equal(codeOf(() => composeMessage({ ...base, choices: labels(2), recommended: 3 })), "ERR_OUTPUT_BAD_RECOMMENDED");
  assert.equal(codeOf(() => composeMessage({ ...base, recommended: 1 })), "ERR_OUTPUT_BAD_RECOMMENDED");
  assert.equal(codeOf(() => composeMessage({ ...base, choices: ["1. already numbered", "two"], recommended: 1 })), "ERR_OUTPUT_BAD_CHOICES");
  assert.equal(codeOf(() => composeMessage({ ...base, choices: ["two\nlines", "two"], recommended: 1 })), "ERR_OUTPUT_BAD_CHOICES");
});

test("choice cards: inline (추천) / (recommended) and > 이유: N번 extract choices and recommendation", () => {
  const inlineKo = validateOutput("1. **소 15kg**(추천): 최근 기준\n2. **소 10kg**: 대안", { requireHeader: false, requireClosing: false });
  assert.equal(inlineKo.ok, true);
  assert.equal(inlineKo.choices.recommended, 1);
  assert.equal(inlineKo.choices.choices.length, 2);

  const inlineEn = validateOutput("1. Keep\n2. Switch (recommended)", { requireHeader: false, requireClosing: false });
  assert.equal(inlineEn.ok, true);
  assert.equal(inlineEn.choices.recommended, 2);

  const reasonLine = validateOutput("1. A\n2. B\n> 이유: 2번이 더 안전해.", { requireHeader: false, requireClosing: false });
  assert.equal(reasonLine.ok, true);
  assert.equal(reasonLine.choices.recommended, 2);

  const singleItem = validateOutput("1. Use LTS (recommended)", { requireHeader: false, requireClosing: false });
  assert.equal(singleItem.ok, true);
  assert.equal(singleItem.choices, null);

  const sixItems = validateOutput("1. A (recommended)\n2. B\n3. C\n4. D\n5. E\n6. F", { requireHeader: false, requireClosing: false });
  assert.equal(sixItems.ok, true);
  assert.equal(sixItems.choices, null);

  const nonConsecutive = validateOutput("1. A (추천)\n3. B", { requireHeader: false, requireClosing: false });
  assert.equal(nonConsecutive.ok, true);
  assert.equal(nonConsecutive.choices, null);

  const insideFence = validateOutput("```\n1. A (recommended)\n2. B\n```", { requireHeader: false, requireClosing: false });
  assert.equal(insideFence.ok, true);
  assert.equal(insideFence.choices, null);
});

test("choice cards: neutral numbered options extract only when closing is Waiting on", () => {
  const relaxed = { requireHeader: false, requireClosing: false };
  const waiting = validateOutput("1. **오전** 집중 처리\n2. **오후** 배치 처리\n3. 보류\n\n숨김 예측 맞힘: 3개 중 2개\n\nWaiting on Namu.", relaxed);
  assert.equal(waiting.ok, true);
  assert.deepEqual(waiting.choices, {
    choices: [
      { number: 1, label: "1. **오전** 집중 처리" },
      { number: 2, label: "2. **오후** 배치 처리" },
      { number: 3, label: "3. 보류" },
    ],
    recommended: null,
  });

  const multipleBlocks = validateOutput("참고 요약:\n1. 이전 항목\n2. 이전 다른 항목\n\n고를 항목:\n1. 옵션 A\n2. 옵션 B\n\nWaiting on.", relaxed);
  assert.equal(multipleBlocks.ok, true);
  assert.deepEqual(multipleBlocks.choices, {
    choices: [
      { number: 1, label: "1. 옵션 A" },
      { number: 2, label: "2. 옵션 B" },
    ],
    recommended: null,
  });

  const priorityInline = validateOutput("1. 옵션 A\n2. 옵션 B (recommended)\n\nWaiting on Namu.", relaxed);
  assert.equal(priorityInline.choices.recommended, 2);

  for (const text of [
    "1. 옵션 A\n2. 옵션 B\n\nAll set.",
    "1. 옵션 A\n2. 옵션 B\n\nHanded off.",
    "1. 옵션 A\n2. 옵션 B",
    "1. 옵션 A\n2. 옵션 B\nWaiting on Namu.",
    "1. 단독\n\nWaiting on Namu.",
    "1. A\n2. B\n3. C\n4. D\n5. E\n6. F\n\nWaiting on Namu.",
    "```\n1. A\n2. B\n```\n\nWaiting on Namu.",
  ]) {
    const report = validateOutput(text, relaxed);
    assert.equal(report.ok, true, text);
    assert.equal(report.choices, null, text);
  }
});

test("validateOutput corrects a missing header blank line once and counts astral text by code points", () => {
  const report = validateOutput("**demo / ship**\\nBody\\n\\nAll set.");
  assert.equal(report.root, "**demo / ship**\n\nBody\n\nAll set.");
  assert.equal(report.header.blankAfter, true);
  assert.deepEqual(report.header, parseHeader(report.root));

  const relaxed = { requireHeader: false, requireClosing: false };
  assert.equal(validateOutput("a\ud800b\udc00\ud83d\ude80", relaxed).length, 5);
});
