// output: pure editorial primitives for Slack replies. No network, no filesystem, no state.
// They encode the output rules in slack/prompt/slack-output-rules.md as executable checks:
// a one-line `**owner / task**` header, a root budget (default 450 characters), no `---`
// rules, and `===THREAD===` as the only way to say more.

export const THREAD_MARKER = "===THREAD===";
export const DEFAULT_ROOT_MAX = 450;
export const DEFAULT_REPLY_MAX = 3000;
export const MAX_THREAD_REPLIES = 5;

const MARKER_LINE = /^[ \t]*===THREAD===[ \t]*$/m;
const MARKDOWN_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const HEADER_LINE = /^\*\*([a-z][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)?)\s+\/\s+([^*\n]{2,40})\*\*$/;
const OWNER_SHAPE = /^[a-z][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)?$/;
const CODE_SPANS = /```[\s\S]*?```|`[^`]*`/g;

const toText = (value) => String(value ?? "").replace(/\r\n/g, "\n");
const codePoints = (value) => [...value];

// SLACK_POST_MAX_ROOT overrides the root budget. Anything that is not a positive integer is ignored.
export function rootMax(env = process.env) {
  const raw = Number.parseInt(String(env?.SLACK_POST_MAX_ROOT ?? "").trim(), 10);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_ROOT_MAX;
}

// Characters a reader sees: markdown link targets are hidden, so only the link name counts.
export function visibleLength(text) {
  return codePoints(toText(text).replace(MARKDOWN_LINK, "$1").trim()).length;
}

// Parse the first non-empty line as `**owner / task**`. Returns null when it has another shape.
export function parseHeader(text) {
  const lines = toText(text).split("\n");
  const index = lines.findIndex((line) => line.trim().length > 0);
  if (index === -1) return null;
  const match = HEADER_LINE.exec(lines[index].trim());
  if (!match) return null;
  const owner = match[1];
  const task = match[2].replace(/\s+/g, " ").trim();
  if (task.length < 2 || task.length > 40) return null;
  const rest = lines.slice(index + 1);
  const next = rest.find((line) => line.trim().length > 0);
  const blankAfter = next === undefined || rest[0].trim() === "";
  return { owner, task, bare: `${owner} / ${task}`, blankAfter, body: rest.join("\n").trim() };
}

// Build the unified header line followed by one blank line, ready to prepend to a body.
export function formatHeader(owner, task) {
  const cleanOwner = String(owner ?? "").trim();
  const cleanTask = String(task ?? "").replace(/\s+/g, " ").trim();
  if (!OWNER_SHAPE.test(cleanOwner)) throw new TypeError("formatHeader: owner must be lowercase letters, digits, . _ - and at most one /");
  if (cleanTask.length < 2 || cleanTask.length > 40 || cleanTask.includes("*")) {
    throw new TypeError("formatHeader: task must be 2 to 40 characters without asterisks");
  }
  return `**${cleanOwner} / ${cleanTask}**\n\n`;
}

// Closing and waiting signals: a lone last line after a blank line.
//   All set.  |  Handed off.  |  Waiting on <target>.
export function parseClosing(text) {
  const lines = toText(text).trimEnd().split("\n");
  const last = lines.length - 1;
  if (last < 0) return null;
  if (last > 0 && lines[last - 1].trim() !== "") return null;
  const line = lines[last].trim();
  if (line === "All set.") return { kind: "done", target: "" };
  if (line === "Handed off.") return { kind: "handoff", target: "" };
  const waiting = /^Waiting on(?: (.+?))?\.$/.exec(line);
  return waiting ? { kind: "waiting", target: waiting[1] || "" } : null;
}

function cutAt(text, max) {
  const chars = codePoints(text);
  if (chars.length <= max) return [text, ""];
  const head = chars.slice(0, max).join("");
  const space = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(" "));
  const at = space > head.length * 0.5 ? space : head.length;
  return [head.slice(0, at).trim(), text.slice(at).trim()];
}

function chunkParagraphs(paragraphs, max) {
  const chunks = [];
  let current = "";
  const flush = () => {
    if (current) chunks.push(current);
    current = "";
  };
  for (let paragraph of paragraphs) {
    while (codePoints(paragraph).length > max) {
      flush();
      const [head, rest] = cutAt(paragraph, max);
      chunks.push(head);
      paragraph = rest;
    }
    if (!paragraph) continue;
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (codePoints(candidate).length <= max) current = candidate;
    else {
      flush();
      current = paragraph;
    }
  }
  flush();
  return chunks;
}

// Split a body into a root post and thread replies.
//   - An `===THREAD===` line always splits (at most 5 replies).
//   - With autoSplit, an over-budget root is cut at paragraph boundaries and the rest becomes replies.
export function splitThread(text, { autoSplit = false, maxRoot = rootMax(), maxReplies = MAX_THREAD_REPLIES, replyMax = DEFAULT_REPLY_MAX } = {}) {
  const raw = toText(text).trim();
  if (!raw) return { root: "", replies: [], explicit: false, auto: false };
  if (MARKER_LINE.test(raw)) {
    const parts = raw.split(MARKER_LINE).map((part) => part.trim()).filter(Boolean);
    const [root = "", ...replies] = parts;
    if (replies.length > maxReplies) throw new RangeError(`a thread post can contain at most ${maxReplies} replies`);
    return { root, replies, explicit: true, auto: false };
  }
  if (!autoSplit || visibleLength(raw) <= maxRoot) return { root: raw, replies: [], explicit: false, auto: false };

  const paragraphs = raw.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  let root = "";
  let used = 0;
  while (used < paragraphs.length) {
    const candidate = root ? `${root}\n\n${paragraphs[used]}` : paragraphs[used];
    if (visibleLength(candidate) > maxRoot) break;
    root = candidate;
    used += 1;
  }
  const remaining = paragraphs.slice(used);
  if (!root) {
    const [head, rest] = cutAt(remaining[0], maxRoot);
    root = head;
    remaining[0] = rest;
  }
  const replies = chunkParagraphs(remaining.filter(Boolean), replyMax);
  if (replies.length > maxReplies) throw new RangeError(`text needs ${replies.length} thread replies, but at most ${maxReplies} are supported`);
  return { root, replies, explicit: false, auto: replies.length > 0 };
}

// Check a body against the output rules. Never throws for bad content; read `ok`, `errors`, `warnings`.
export function validateOutput(text, { maxRoot = rootMax(), requireHeader = false, requireClosing = false, allowLong = false } = {}) {
  const errors = [];
  const warnings = [];
  const flag = (list, code, message) => list.push({ code, message });

  let parts = { root: "", replies: [] };
  try {
    parts = splitThread(text);
  } catch (error) {
    flag(errors, "too_many_replies", error.message);
    parts = { root: toText(text).split(MARKER_LINE)[0].trim(), replies: [] };
  }
  const { root, replies } = parts;
  if (!root) flag(errors, "empty", "message body is empty");

  const everything = [root, ...replies].join("\n\n");
  const plain = everything.replace(CODE_SPANS, "");
  if (/[\u2014\u2013]/.test(plain)) flag(errors, "dash", "em dashes and en dashes are not allowed; use commas or colons");
  if (/^---+\s*$/m.test(plain)) flag(errors, "horizontal_rule", `--- horizontal rules are not allowed; use a blank line or ${THREAD_MARKER}`);
  if (/^#{1,6}\s/m.test(plain)) flag(errors, "heading", "markdown # headings are not allowed; use one bold header line");

  const length = visibleLength(root);
  if (length > maxRoot) {
    const message = `root is ${length} characters, over the ${maxRoot} limit; keep the root short and put details after a ${THREAD_MARKER} line`;
    flag(allowLong ? warnings : errors, "over_budget", message);
  }

  const header = parseHeader(root);
  if (!header) {
    if (requireHeader) flag(errors, "missing_header", "first line must be **owner / task**");
  } else if (!header.blankAfter) {
    flag(requireHeader ? errors : warnings, "header_blank_line", "put one blank line after the **owner / task** header");
  }

  const closing = parseClosing(replies.length ? replies[replies.length - 1] : root);
  if (!closing && requireClosing) flag(errors, "missing_closing", "end with a lone line: All set. | Handed off. | Waiting on <target>.");

  return { ok: errors.length === 0, errors, warnings, length, max: maxRoot, root, replies, header, closing };
}
