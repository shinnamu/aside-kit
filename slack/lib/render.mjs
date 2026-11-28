// render: pure Block Kit primitives. Numbered choices become buttons, and a typed reply
// consumes them. No network, no filesystem, no state.

const RECOMMENDATION_PATTERNS = [
  /^\**추천은\s*(\d+)번/,
  /^\**recommend(?:ed|ation)?\s*:?\s*(?:option\s*)?(\d+)\b\s*:?/i,
];

export const MAX_BUTTONS = 5;
const LABEL_MAX = 75;

function recommendationNumber(line) {
  for (const pattern of RECOMMENDATION_PATTERNS) {
    const match = pattern.exec(line.trim());
    if (match) return Number(match[1]);
  }
  return null;
}

// Find numbered choices directly above a `Recommendation: option N:` line.
// Returns { choices: [{ number, label }], recommended } or null when the text has no choice card.
export function extractChoices(text) {
  const lines = String(text ?? "").split("\n");
  const at = lines.findIndex((line) => recommendationNumber(line) !== null);
  if (at === -1) return null;
  const recommended = recommendationNumber(lines[at]);
  const found = [];
  for (const line of lines.slice(0, at).reverse()) {
    const stripped = line.trim();
    if (!stripped) continue;
    const match = /^(\d+)\.\s+\S/.exec(stripped);
    if (!match) break;
    found.push({ number: Number(match[1]), label: stripped });
  }
  found.reverse();
  if (!found.length || found[0].number !== 1) return null;
  if (found.length < 2) throw new RangeError("button choices need at least two numbered lines; put each choice on its own line");
  return { choices: found.slice(0, MAX_BUTTONS), recommended };
}

// Build the Slack `actions` block. The recommended choice gets the primary style.
export function renderChoiceButtons(choices, recommended = null) {
  const list = (choices || []).slice(0, MAX_BUTTONS);
  if (list.length < 2) throw new RangeError("renderChoiceButtons: at least two choices are required");
  return {
    type: "actions",
    block_id: "choices",
    elements: list.map(({ number, label }) => {
      const button = {
        type: "button",
        action_id: `choice_${number}`,
        text: { type: "plain_text", text: label.length <= LABEL_MAX ? label : `${label.slice(0, LABEL_MAX - 1)}…` },
        value: label.slice(0, 2000),
      };
      if (number === recommended) button.style = "primary";
      return button;
    }),
  };
}

// Markdown block, optional choice buttons, optional owner mention context.
export function renderMessageBlocks(text, { ownerId = "", mentionReason = "" } = {}) {
  const body = String(text ?? "").trim();
  if (!body) throw new RangeError("renderMessageBlocks: text is empty");
  const blocks = [{ type: "markdown", text: body }];
  const found = extractChoices(body);
  if (found) blocks.push(renderChoiceButtons(found.choices, found.recommended));
  if (mentionReason) {
    if (!ownerId) throw new RangeError("renderMessageBlocks: ownerId is required when mentionReason is set");
    blocks.push({ type: "context", block_id: "mention", elements: [{ type: "mrkdwn", text: `<@${ownerId}> ${mentionReason}` }] });
  }
  return blocks;
}

export function noteFor(said = "", now = new Date()) {
  const pad = (number) => String(number).padStart(2, "0");
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return said ? `Replied in text "${said.slice(0, 40)}" at ${time}` : `Replied in text at ${time}`;
}

export function buildUnbuttonBlocks(message, note) {
  const content = (message.blocks || []).filter((block) => block.type !== "actions" && block.block_id !== "mention");
  return [
    ...(content.length ? content : [{ type: "markdown", text: message.text || "" }]),
    { type: "context", elements: [{ type: "mrkdwn", text: note }] },
  ];
}

// A human answered in text instead of pressing a button. The buttons are consumed exactly once:
// the first call strips them and adds a note, a second call on the result changes nothing.
export function renderUnbuttonedReply(message, said = "", { now = new Date() } = {}) {
  const blocks = message?.blocks || [];
  if (!blocks.some((block) => block.type === "actions")) {
    return { consumed: false, note: "", text: message?.text || "", blocks };
  }
  const note = noteFor(said, now);
  return { consumed: true, note, text: message.text || note, blocks: buildUnbuttonBlocks(message, note) };
}
