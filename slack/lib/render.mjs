// render: pure Block Kit primitives. A composed message becomes Slack blocks, and a closed
// message loses its buttons. No network, no filesystem, no state.
//
// renderMessage only accepts what composeMessage returned, so the one way to Slack from the public
// surface runs through the editorial rules. renderClosed is the single closed-state renderer.
import { isAskId } from "./asks.mjs";
import { isComposedMessage } from "./output.mjs";

const LABEL_MAX = 75;
const truncatePoints = (value, max, ellipsis = false) => {
  const chars = [...String(value ?? "")];
  if (chars.length <= max) return String(value ?? "");
  return ellipsis ? `${chars.slice(0, max - 1).join("")}…` : chars.slice(0, max).join("");
};

// Build the Slack `actions` block. The recommended choice gets the primary style.
// `blockId` carries the ask id ("choices:<id>") so a click says which ask it answers.
export function renderChoiceButtons(choices, recommended = null, blockId = "choices") {
  const list = choices || [];
  if (list.length < 2) throw new RangeError("renderChoiceButtons: at least two choices are required");
  return {
    type: "actions",
    block_id: blockId,
    elements: list.map(({ number, label }) => {
      const button = {
        type: "button",
        action_id: `choice_${number}`,
        text: { type: "plain_text", text: truncatePoints(label, LABEL_MAX, true) },
        value: truncatePoints(label, 2000),
      };
      if (number === recommended) button.style = "primary";
      return button;
    }),
  };
}

// Render a composed message: { text, blocks, replies }. `replies` are the thread posts, in order.
// Pass { ask } from gate.ask() so the buttons carry the ask id and a click can be admitted once.
export function renderMessage(message, { ask } = {}) {
  if (!isComposedMessage(message)) {
    throw new TypeError("renderMessage: expected a message from composeMessage(); raw strings and plain objects are rejected");
  }
  if (ask !== undefined && !isAskId(ask?.id)) throw new TypeError("renderMessage: ask must come from gate.ask()");
  const blocks = [{ type: "markdown", text: message.root }];
  if (message.choices.length) blocks.push(renderChoiceButtons(message.choices, message.recommended, ask ? `choices:${ask.id}` : "choices"));
  const replies = message.replies.map((text) => ({ text, blocks: [{ type: "markdown", text }] }));
  return { text: message.root, blocks, replies };
}

// Slack mrkdwn treats & < > as syntax (<!channel>, <https://x|text>), so a note is escaped, never trusted.
export const escapeMrkdwn = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const pad = (number) => String(number).padStart(2, "0");
const clock = (now) => `${pad(now.getHours())}:${pad(now.getMinutes())}`;
const anchorSuffix = (anchor) => (anchor ? ` · trace ${anchor}` : "");

// Context lines for a closed message. `anchor` is the first 12 hex characters of the trace head.
export function selectedNote(label = "", now = new Date(), anchor = "") {
  return `Selected "${truncatePoints(label, 60)}" at ${clock(now)}${anchorSuffix(anchor)}`;
}

export function noteFor(said = "", now = new Date(), anchor = "") {
  const text = String(said);
  return `${text ? `Replied in text "${truncatePoints(text, 40)}"` : "Replied in text"} at ${clock(now)}${anchorSuffix(anchor)}`;
}

// The single closed-state renderer: keep the content, drop the buttons and the mention line, add one
// context line holding the (escaped) note. Accepts a composed message or an array of Slack blocks.
export function renderClosed(composedOrBlocks, note) {
  let blocks;
  if (isComposedMessage(composedOrBlocks)) blocks = renderMessage(composedOrBlocks).blocks;
  else if (Array.isArray(composedOrBlocks)) blocks = composedOrBlocks;
  else throw new TypeError("renderClosed: expected a composed message or an array of blocks");
  const content = blocks.filter((block) => block.type !== "actions" && block.block_id !== "mention");
  return [...content, { type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(note) }] }];
}
