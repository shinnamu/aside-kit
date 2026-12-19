import { isAskId } from "./asks.mjs";
import { isComposedMessage } from "../../order/output.mjs";

const LABEL_MAX = 75;
const truncatePoints = (value, max, ellipsis = false) => {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  const chars = [...text];
  if (chars.length <= max) return text;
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

const WAITING_LINE_ONLY_RE = /^\s*Waiting on(?: [^\n.]+)?\.\s*$/;
const TRAILING_WAITING_RE = /(?:\r?\n)+\s*Waiting on(?: [^\n.]+)?\.\s*$/;

function stripWaitingFromRichText(block) {
  if (!Array.isArray(block?.elements) || block.elements.length === 0) return block;
  const sections = block.elements.slice();
  const lastSec = sections[sections.length - 1];
  if (!lastSec || lastSec.type !== "rich_text_section" || !Array.isArray(lastSec.elements) || lastSec.elements.length === 0) {
    return block;
  }
  const els = lastSec.elements.map((el) => ({ ...el }));
  let idx = els.length - 1;
  while (idx >= 0 && els[idx]?.type === "text" && /^\s*$/.test(els[idx].text || "")) idx -= 1;
  if (idx < 0 || els[idx]?.type !== "text") return block;
  const target = els[idx];
  if (WAITING_LINE_ONLY_RE.test(target.text || "")) {
    els.splice(idx);
    while (els.length > 0 && els[els.length - 1]?.type === "text") {
      const prev = els[els.length - 1];
      const trimmed = String(prev.text || "").replace(/[ \t]*\r?\n[ \t\r\n]*$/, "");
      if (!trimmed) els.pop();
      else {
        prev.text = trimmed;
        break;
      }
    }
  } else if (TRAILING_WAITING_RE.test(target.text || "")) {
    els.splice(idx + 1);
    target.text = target.text.replace(TRAILING_WAITING_RE, "");
    if (!target.text) els.pop();
  } else {
    return block;
  }
  if (els.length === 0) {
    sections.pop();
    if (sections.length === 0) return block;
  } else {
    sections[sections.length - 1] = { ...lastSec, elements: els };
  }
  return { ...block, elements: sections };
}

function stripWaitingFromBlock(block) {
  if (!block || typeof block !== "object") return block;
  if (block.type === "markdown" && typeof block.text === "string") {
    const next = block.text.replace(TRAILING_WAITING_RE, "");
    return next === block.text ? block : { ...block, text: next };
  }
  if (block.type === "section" && typeof block.text?.text === "string") {
    const next = block.text.text.replace(TRAILING_WAITING_RE, "");
    return next === block.text.text ? block : { ...block, text: { ...block.text, text: next } };
  }
  if (block.type === "rich_text") return stripWaitingFromRichText(block);
  return block;
}

function stripTrailingWaiting(blocks) {
  const out = blocks.slice();
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const type = out[i]?.type;
    if (type === "markdown" || type === "rich_text" || type === "section") {
      out[i] = stripWaitingFromBlock(out[i]);
      break;
    }
  }
  return out;
}

export function renderClosed(composedOrBlocks, note) {
  let blocks;
  if (isComposedMessage(composedOrBlocks)) blocks = [{ type: "markdown", text: composedOrBlocks.root }];
  else if (Array.isArray(composedOrBlocks)) blocks = composedOrBlocks;
  else throw new TypeError("renderClosed: expected a composed message or an array of blocks");
  const content = stripTrailingWaiting(blocks.filter((block) => block.type !== "actions" && block.block_id !== "mention"));
  return [...content, { type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(note) }] }];
}
