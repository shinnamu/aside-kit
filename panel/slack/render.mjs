import { isAskId } from "./asks.mjs";
import { isComposedMessage } from "../../order/output.mjs";

const LABEL_MAX = 75;
const truncatePoints = (value, max, ellipsis = false) => {
  const chars = [...String(value ?? "")];
  if (chars.length <= max) return String(value ?? "");
  return ellipsis ? `${chars.slice(0, max - 1).join("")}…` : chars.slice(0, max).join("");
};

function renderChoiceButtons(choices, recommended = null, blockId = "choices") {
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

const escapeMrkdwn = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const pad = (number) => String(number).padStart(2, "0");
const clock = (now) => `${pad(now.getHours())}:${pad(now.getMinutes())}`;
const anchorSuffix = (anchor) => (anchor ? ` · trace ${anchor}` : "");

export function renderClosed(composedOrBlocks, note) {
  let blocks;
  if (isComposedMessage(composedOrBlocks)) blocks = renderMessage(composedOrBlocks).blocks;
  else if (Array.isArray(composedOrBlocks)) blocks = composedOrBlocks;
  else throw new TypeError("renderClosed: expected a composed message or an array of blocks");
  const content = blocks.filter((block) => block.type !== "actions" && block.block_id !== "mention");
  return [...content, { type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(note) }] }];
}
