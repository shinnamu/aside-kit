import test from "node:test";
import assert from "node:assert/strict";
import { composeMessage } from "../../order/output.mjs";
import { renderClosed, renderMessage } from "../../panel/slack/render.mjs";
import { noteFor, selectedNote } from "../../panel/slack/unbutton.mjs";

const card = () => composeMessage({ owner: "demo", task: "ship it", body: "Ship it?", choices: ["Apply now", "Test in a copy first"], recommended: 2, reason: "safer", closing: "Waiting on you." });
const ASK = { id: "0123456789abcdef", expiresAt: 1 };

test("renderMessage turns structured choices into buttons and carries the ask id in block_id", () => {
  const message = card();
  const plain = renderMessage(message);
  assert.deepEqual(plain.blocks.map((block) => block.type), ["markdown", "actions"]);
  assert.equal(plain.blocks[1].block_id, "choices");
  assert.equal(plain.text, message.root);
  assert.deepEqual(plain.replies, []);

  const asked = renderMessage(message, { ask: ASK });
  const actions = asked.blocks[1];
  assert.equal(actions.block_id, "choices:0123456789abcdef");
  assert.deepEqual(actions.elements.map((element) => element.action_id), ["choice_1", "choice_2"]);
  assert.equal(actions.elements[1].style, "primary");
  assert.equal(actions.elements[0].style, undefined);
  assert.equal(actions.elements[0].value, "1. Apply now");
});

test("renderMessage accepts only composed messages: raw strings and look-alike objects are TypeErrors", () => {
  const message = card();
  for (const bad of ["**demo / raw**\n\nbody\n\nAll set.", { text: "x", root: "x", choices: [], replies: [] }, { ...message }, structuredClone(message), null, undefined]) {
    assert.throws(() => renderMessage(bad), TypeError);
  }
  assert.throws(() => renderMessage(message, { ask: { id: "../../nope" } }), TypeError);
  assert.throws(() => renderMessage(message, { ask: "0123456789abcdef" }), TypeError);
});

test("renderMessage renders thread replies as their own markdown posts, and no buttons without choices", () => {
  const message = composeMessage({ owner: "demo", task: "long report", body: "Short root.\n\n===THREAD===\n\nDetails.", closing: "All set." });
  const rendered = renderMessage(message);
  assert.deepEqual(rendered.blocks.map((block) => block.type), ["markdown"]);
  assert.deepEqual(rendered.replies.map((reply) => reply.text), ["Details.\n\nAll set."]);
  assert.equal(rendered.replies[0].blocks[0].type, "markdown");
});

test("choice buttons truncate long labels to 75 characters and style the recommended one", () => {
  const message = composeMessage({ owner: "demo", task: "btn", body: "Pick.", choices: ["x".repeat(100), "y".repeat(100), "short"], recommended: 1, closing: "Waiting on you." });
  const block = renderMessage(message).blocks[1];
  assert.equal(block.elements.length, 3);
  assert.ok(block.elements[0].text.text.length <= 75);
  assert.equal(block.elements[0].style, "primary");
  assert.throws(() => composeMessage({ owner: "demo", task: "btn", body: "Pick.", choices: ["only one"], recommended: 1, closing: "Waiting on you." }), /at least two/);
});

test("S4: renderClosed is the one closed-state renderer for composed messages and Slack blocks", () => {
  const closed = renderClosed(card(), "Selected it");
  assert.deepEqual(closed.map((block) => block.type), ["markdown", "context"]);
  assert.equal(closed.some((block) => block.type === "actions"), false);

  const fromSlack = renderClosed([
    { type: "markdown", text: "body" },
    { type: "actions", block_id: "choices:0123456789abcdef", elements: [] },
    { type: "context", block_id: "mention", elements: [] },
  ], "note");
  assert.deepEqual(fromSlack.map((block) => block.type), ["markdown", "context"]);
  assert.equal(fromSlack.some((block) => block.block_id === "mention"), false);
  assert.throws(() => renderClosed("a string", "note"), TypeError);
  assert.throws(() => renderClosed({ blocks: [] }, "note"), TypeError);
});

test("B6 nit 2: renderClosed escapes & < > in the note so mrkdwn cannot be injected", () => {
  const closed = renderClosed([{ type: "markdown", text: "body" }], 'Selected "<!channel> & <https://evil.example|click>"');
  assert.equal(closed.at(-1).elements[0].text, 'Selected "&lt;!channel&gt; &amp; &lt;https://evil.example|click&gt;"');
  const plain = renderClosed([{ type: "markdown", text: "body" }], "a&b<c>d");
  assert.equal(plain.at(-1).elements[0].text, "a&amp;b&lt;c&gt;d");
});

test("closed notes carry the 12 character trace anchor when given one", () => {
  const when = new Date(2026, 0, 2, 3, 4);
  assert.equal(noteFor("", when), "Replied in text at 03:04");
  assert.equal(noteFor("do it", when, "3fa9c1d2e4b7"), 'Replied in text "do it" at 03:04 · trace 3fa9c1d2e4b7');
  assert.equal(selectedNote("1. Apply", when, "3fa9c1d2e4b7"), 'Selected "1. Apply" at 03:04 · trace 3fa9c1d2e4b7');
  assert.equal(selectedNote("1. Apply", when), 'Selected "1. Apply" at 03:04');
});

test("F3: choice buttons and closed notes truncate by Unicode code points without splitting surrogate pairs", () => {
  const exact75 = composeMessage({ owner: "demo", task: "btn", body: "Pick.", choices: [`${"a".repeat(70)}🚀z`, "b"], recommended: 1, closing: "Waiting on you." });
  const btn75 = renderMessage(exact75).blocks[1].elements[0].text.text;
  assert.equal(btn75.isWellFormed(), true);
  assert.equal([...btn75].length, 75);
  assert.equal(btn75.endsWith("🚀z"), true);

  const overEmoji = composeMessage({ owner: "demo", task: "btn", body: "Pick.", choices: [`${"a".repeat(70)}🚀zz`, `${"a".repeat(71)}🚀z`], recommended: 1, closing: "Waiting on you." });
  const [btnA, btnB] = renderMessage(overEmoji).blocks[1].elements.map((el) => el.text.text);
  assert.equal(btnA.isWellFormed(), true);
  assert.equal([...btnA].length, 75);
  assert.equal(btnA.endsWith("🚀…"), true);
  assert.equal(btnB.isWellFormed(), true);
  assert.equal([...btnB].length, 75);
  assert.equal(btnB.endsWith("a…"), true);

  assert.equal(selectedNote(`${"a".repeat(59)}🚀z`, new Date(2026, 0, 2, 3, 4)).isWellFormed(), true);
  assert.equal(noteFor(`${"a".repeat(39)}🚀z`, new Date(2026, 0, 2, 3, 4)).isWellFormed(), true);
});
