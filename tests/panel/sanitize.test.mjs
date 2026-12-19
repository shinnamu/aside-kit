import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatWorkedForDuration,
  formatWorkedForFooter,
  normalizeModelLabel,
  sanitizeSlackMarkdown,
  splitSlackMarkdownChunks,
  trimTrailingLoneSurrogate,
} from "../../panel/slack/sanitize.mjs";
import {
  buildContainerBlock,
  buildDataTableBlock,
  buildDataVisualizationBlock,
  buildTableBlock,
  tableCell,
  tableNumberCell,
  validateExtraBlocks,
} from "../../panel/slack/cards/table.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(path.dirname(here));
const cli = path.join(root, "panel/slack/cli/slack.mjs");

test("sanitizeSlackMarkdown normalizes iOS-breaking headings, rules, lists, dead links, and cross-backtick strike leaks", () => {
  const input = [
    "### Section Title",
    "",
    "---",
    "",
    "- 1. First numbered item",
    "  - Nested bullet",
    "See [local doc](file:///tmp/demo.md) and [ext](chrome-extension://abc/main.html).",
    "~~ 취소선은 되고 취소선은 `~~`로만 써.",
    "정상 ~~취소선~~ 은 유지해.",
    "",
    "```md",
    "### Keep Heading In Fence",
    "---",
    "  - Keep indent",
    "```",
  ].join("\n");

  const out = sanitizeSlackMarkdown(input);
  assert.equal(
    out,
    [
      "**Section Title**",
      "",
      "1. First numbered item",
      "- Nested bullet",
      "See local doc and ext.",
      "`~~` 취소선은 되고 취소선은 `~~`로만 써.",
      "정상 ~~취소선~~ 은 유지해.",
      "",
      "```md",
      "### Keep Heading In Fence",
      "---",
      "  - Keep indent",
      "```",
    ].join("\n"),
  );
});

test("trimTrailingLoneSurrogate and splitSlackMarkdownChunks split cleanly without dropping tail or breaking surrogates", () => {
  assert.equal(trimTrailingLoneSurrogate("abc\ud83d"), "abc");
  assert.equal(trimTrailingLoneSurrogate("abc\ud83d\ude00"), "abc\ud83d\ude00");

  const paraA = "a".repeat(30);
  const paraB = "b".repeat(30);
  const chunks = splitSlackMarkdownChunks(`${paraA}\n\n${paraB}`, 40);
  assert.deepEqual(chunks, [paraA, paraB]);

  const emojis = "😀".repeat(6);
  const emojiChunks = splitSlackMarkdownChunks(emojis, 5);
  assert.equal(emojiChunks.join(""), emojis);
  for (const piece of emojiChunks) {
    assert.equal(piece.charCodeAt(piece.length - 1) >= 0xd800 && piece.charCodeAt(piece.length - 1) <= 0xdbff, false);
  }
});

test("Worked-for footer helper formats duration and normalizes provider/group labels", () => {
  assert.equal(formatWorkedForDuration(400), "1s");
  assert.equal(formatWorkedForDuration(12400), "12s");
  assert.equal(formatWorkedForDuration(83000), "1m 23s");
  assert.equal(formatWorkedForDuration(120000), "2m");
  assert.equal(normalizeModelLabel("magpie/group/letta"), "group/letta");
  assert.equal(normalizeModelLabel("claude-sonnet-4"), "claude-sonnet-4");

  assert.deepEqual(formatWorkedForFooter(16200, "magpie/group/letta"), {
    type: "context",
    elements: [{ type: "mrkdwn", text: "Worked for 16s · group/letta" }],
  });
});

test("verified Slack block builders produce valid Block Kit structures and reject invalid inputs", () => {
  const container = buildContainerBlock({
    title: "Details",
    subtitle: "Collapsed by default",
    childBlocks: [{ type: "section", text: { type: "mrkdwn", text: "Body" } }],
  });
  assert.equal(container.type, "container");
  assert.equal(container.is_collapsible, true);
  assert.equal(container.default_collapsed, true);
  assert.equal(container.child_blocks.length, 1);

  const dataTable = buildDataTableBlock({
    caption: "Weekly summary",
    rows: [
      [tableCell("Item"), tableCell("Cost")],
      [tableCell("Food"), tableNumberCell(42.5, "42.50")],
    ],
  });
  assert.equal(dataTable.type, "data_table");
  assert.equal(dataTable.rows[1][1].type, "raw_number");

  const viz = buildDataVisualizationBlock({
    title: "Weekly Spend",
    chart: {
      type: "bar",
      series: [{ name: "Spend", data: [{ label: "Mon", value: 20 }] }],
      axis_config: { categories: ["Mon"], y_label: "EUR" },
    },
  });
  assert.equal(viz.type, "data_visualization");

  assert.throws(() => buildDataVisualizationBlock({ title: "x".repeat(51), chart: { type: "pie", segments: [{ label: "A", value: 1 }] } }), RangeError);
  assert.throws(() => validateExtraBlocks([viz, viz, viz]), RangeError);
  assert.equal(validateExtraBlocks([container, buildTableBlock({ rows: [[tableCell("A")]] }), viz]).length, 3);
});

test("CLI post --dry-run sanitizes markdown and appends validated SLACK_EXTRA_BLOCKS_JSON", () => {
  const extra = [
    buildContainerBlock({
      title: "More details",
      childBlocks: [{ type: "section", text: { type: "mrkdwn", text: "Hidden detail" } }],
    }),
  ];
  const input = "**demo / check**\n\n- 1. Item\nSee [doc](file:///tmp/demo.md)\n~~ strike and `~~` note.\n\nAll set.";
  const res = spawnSync(process.execPath, [cli, "post", "--dry-run", "C0123456789"], {
    input,
    encoding: "utf8",
    env: { PATH: process.env.PATH, SLACK_EXTRA_BLOCKS_JSON: JSON.stringify(extra) },
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.root.blocks[0].type, "markdown");
  assert.match(parsed.root.blocks[0].text, /^1\. Item$/m);
  assert.match(parsed.root.blocks[0].text, /See doc/);
  assert.match(parsed.root.blocks[0].text, /`~~` strike and `~~` note\./);
  assert.equal(parsed.root.blocks[1].type, "container");
  assert.equal(parsed.root.blocks[1].default_collapsed, true);
});

test("sanitizeSlackMarkdown guards mixed and multi-line cross-backtick strikethrough without breaking valid spans", () => {
  assert.equal(
    sanitizeSlackMarkdown("~~ 앞쪽 단독이고 정상 ~~취소선~~ 뒤에는 `~~` 코드"),
    "`~~` 앞쪽 단독이고 정상 ~~취소선~~ 뒤에는 `~~` 코드",
  );
  assert.equal(
    sanitizeSlackMarkdown("첫 줄 ~~ 단독\n둘째 줄 `~~` 코드"),
    "첫 줄 `~~` 단독\n둘째 줄 `~~` 코드",
  );
  assert.equal(
    sanitizeSlackMarkdown("정상 ~~취소선~~ 있고 `~~` 있고 또 ~~단독"),
    "정상 ~~취소선~~ 있고 `~~` 있고 또 `~~`단독",
  );
  assert.equal(
    sanitizeSlackMarkdown("정상 ~~취소선~~ 과 `~~` 코드"),
    "정상 ~~취소선~~ 과 `~~` 코드",
  );
});

test("splitSlackMarkdownChunks preserves balanced code fences when splitting long fenced blocks", () => {
  const longFence = "```js\n" + "const line = 1;\n".repeat(30) + "```";
  const chunks = splitSlackMarkdownChunks(longFence, 180);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 180, `chunk exceeded limit: ${chunk.length}`);
    const fenceLines = chunk.split("\n").filter((l) => l.trimStart().startsWith("```"));
    assert.equal(fenceLines.length % 2, 0, `unbalanced fence in chunk:\n${chunk}`);
  }
  assert.ok(chunks[0].startsWith("```js\n"));
  assert.ok(chunks[1].startsWith("```js\n"));
});

test("CLI post --dry-run supports extra blocks on direct thread replies and ===THREAD=== replies", () => {
  const tableBlock = buildTableBlock({
    rows: [
      [tableCell("Account"), tableCell("Balance")],
      [tableCell("N26"), tableCell("1,200.00")],
    ],
  });
  const containerBlock = buildContainerBlock({
    title: "Evidence",
    childBlocks: [{ type: "section", text: { type: "mrkdwn", text: "Line 1" } }],
  });

  const directThread = spawnSync(process.execPath, [cli, "post", "--dry-run", "C0123456789", "1700000000.000001"], {
    input: "**demo / reply**\n\nThread body.",
    encoding: "utf8",
    env: { PATH: process.env.PATH, SLACK_EXTRA_BLOCKS_JSON: JSON.stringify([containerBlock]) },
  });
  assert.equal(directThread.status, 0, directThread.stderr);
  const directParsed = JSON.parse(directThread.stdout);
  assert.equal(directParsed.root.thread_ts, "1700000000.000001");
  assert.equal(directParsed.root.blocks[1].type, "container");

  const splitThread = spawnSync(process.execPath, [cli, "post", "--dry-run", "C0123456789"], {
    input: "**demo / root**\n\nShort root summary.\n\n===THREAD===\n\nThread overview.",
    encoding: "utf8",
    env: { PATH: process.env.PATH, SLACK_THREAD_EXTRA_BLOCKS_JSON: JSON.stringify([tableBlock]) },
  });
  assert.equal(splitThread.status, 0, splitThread.stderr);
  const splitParsed = JSON.parse(splitThread.stdout);
  assert.equal(splitParsed.root.blocks.length, 1);
  assert.equal(splitParsed.replies.length, 1);
  assert.equal(splitParsed.replies[0].blocks[0].type, "markdown");
  assert.equal(splitParsed.replies[0].blocks[1].type, "table");

  const missingThread = spawnSync(process.execPath, [cli, "post", "--dry-run", "C0123456789"], {
    input: "**demo / root**\n\nNo thread delimiter here.",
    encoding: "utf8",
    env: { PATH: process.env.PATH, SLACK_THREAD_EXTRA_BLOCKS_JSON: JSON.stringify([tableBlock]) },
  });
  assert.equal(missingThread.status, 2);
  assert.match(missingThread.stderr, /===THREAD===/);
});

test("sanitizeSlackMarkdown keeps ordinary paragraphs verbatim while guarding strikes and dead links in mixed input", () => {
  const input = [
    "Just a plain sentence.",
    "Another ordinary line.",
    "",
    "~~ 취소선은 되고 취소선은 `~~`로만 써.",
    "See [local doc](file:///tmp/demo.md).",
  ].join("\n");
  assert.equal(
    sanitizeSlackMarkdown(input),
    [
      "Just a plain sentence.",
      "Another ordinary line.",
      "",
      "`~~` 취소선은 되고 취소선은 `~~`로만 써.",
      "See local doc.",
    ].join("\n"),
  );
  assert.equal(sanitizeSlackMarkdown("~[~](file:///tmp/doc) and `~[~](file:///tmp/doc)`"), "`~~` and `~~`");
});
