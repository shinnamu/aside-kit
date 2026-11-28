import test from "node:test";
import assert from "node:assert/strict";
import { buildUnbuttonBlocks, extractChoices, noteFor, renderChoiceButtons, renderMessageBlocks, renderUnbuttonedReply } from "../lib/render.mjs";

const card = "Ship it?\n\n1. Apply now\n2. Test in a copy first\nRecommendation: option 2: safer.";

test("extractChoices finds numbered lines above the recommendation, in both languages", () => {
  const found = extractChoices(card);
  assert.deepEqual(found.choices.map((choice) => choice.number), [1, 2]);
  assert.equal(found.recommended, 2);
  const korean = extractChoices("고르자\n\n1. 지금 하기\n2. 나중에 하기\n추천은 1번: 빠르다.");
  assert.equal(korean.recommended, 1);
  assert.equal(extractChoices("no choices here"), null);
  assert.equal(extractChoices("2. late start\n3. other\nRecommendation: option 2"), null);
  assert.throws(() => extractChoices("1. only one\nRecommendation: option 1"), /at least two/);
});

test("renderChoiceButtons builds an actions block with a primary recommendation", () => {
  const { choices, recommended } = extractChoices(card);
  const block = renderChoiceButtons(choices, recommended);
  assert.equal(block.type, "actions");
  assert.equal(block.block_id, "choices");
  assert.deepEqual(block.elements.map((element) => element.action_id), ["choice_1", "choice_2"]);
  assert.equal(block.elements[1].style, "primary");
  assert.equal(block.elements[0].style, undefined);
  const many = Array.from({ length: 7 }, (_, i) => ({ number: i + 1, label: `${i + 1}. ${"x".repeat(100)}` }));
  const capped = renderChoiceButtons(many, 1);
  assert.equal(capped.elements.length, 5);
  assert.ok(capped.elements[0].text.text.length <= 75);
  assert.throws(() => renderChoiceButtons([many[0]]), /two choices/);
});

test("renderMessageBlocks returns markdown, buttons and an optional owner mention", () => {
  const plain = renderMessageBlocks("hello");
  assert.deepEqual(plain.map((block) => block.type), ["markdown"]);
  const withButtons = renderMessageBlocks(card, { ownerId: "U1", mentionReason: "approval needed" });
  assert.deepEqual(withButtons.map((block) => block.type), ["markdown", "actions", "context"]);
  assert.equal(withButtons[2].block_id, "mention");
  assert.match(withButtons[2].elements[0].text, /^<@U1> approval needed$/);
  assert.throws(() => renderMessageBlocks(card, { mentionReason: "x" }), /ownerId/);
  assert.throws(() => renderMessageBlocks("  "), /empty/);
});

test("renderUnbuttonedReply consumes buttons exactly once", () => {
  const message = { text: card, blocks: renderMessageBlocks(card, { ownerId: "U1", mentionReason: "approval needed" }) };
  const first = renderUnbuttonedReply(message, "2, test first", { now: new Date(2026, 0, 2, 3, 4) });
  assert.equal(first.consumed, true);
  assert.equal(first.blocks.some((block) => block.type === "actions"), false);
  assert.equal(first.blocks.some((block) => block.block_id === "mention"), false);
  assert.match(first.note, /Replied in text "2, test first" at 03:04/);
  assert.equal(first.blocks.at(-1).elements[0].text, first.note);

  const second = renderUnbuttonedReply({ ...message, blocks: first.blocks }, "again");
  assert.equal(second.consumed, false);
  assert.deepEqual(second.blocks, first.blocks);
  assert.equal(renderUnbuttonedReply(undefined).consumed, false);
});

test("noteFor and buildUnbuttonBlocks keep their original contract", () => {
  assert.equal(noteFor("", new Date(2026, 0, 2, 3, 4)), "Replied in text at 03:04");
  assert.equal(buildUnbuttonBlocks({ text: "body", blocks: [{ type: "actions" }] }, "note")[0].text, "body");
});
