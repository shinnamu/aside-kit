// output: the editorial rules for Slack replies as executable code. No network, no filesystem, no
// state, and no environment reads: the limits below are constants and nothing in this file looks at
// process.env (the CLI may override them for its own run; the library never does).
//
// The only way to build a message that render can send is composeMessage(): it stamps the
// `**owner / task**` header from explicit arguments, enforces the 450 character root budget, forbids
// `---` rules, allows `===THREAD===` as the one way to say more, and requires a closing signal.

export const OUTPUT_LIMITS = Object.freeze({
  MAX_ROOT_CHARS: 450,
  MAX_REPLIES: 5,
  MAX_CHOICES: 5,
  MIN_CHOICES: 2,
  TASK_MIN_CHARS: 2,
  TASK_MAX_CHARS: 40,
});

export const THREAD_MARKER = "===THREAD===";

const MARKER_SINGLE_LINE = /^[ \t]*===THREAD===[ \t]*$/;
const FENCE_LINE = /^\s*```/;
const MARKDOWN_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const HEADER_LINE = /^\*\*([a-z][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)?)\s+\/\s+([^*\n]+)\*\*$/u;
const HEADER_SHAPED = /^\*\*[^*\n]+\s\/\s[^*\n]+\*\*$/;
const OWNER_SHAPE = /^[a-z][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)?$/;
const CODE_SPANS = /```[\s\S]*?```|`[^`]*`/g;
const RECOMMENDATION_PATTERNS = [
  /^\**추천은\s*(\d+)번/,
  /^\**recommend(?:ed|ation)?\s*:?\s*(?:option\s*)?(\d+)\b\s*:?/i,
];

const toText = (value) => String(value ?? "").replace(/\r\n/g, "\n");
const codePoints = (value) => [...value];

// Deterministic errors: `.code` is ERR_OUTPUT_<RULE> and `.rule` is the lowercase rule name.
function fail(rule, message, Type = Error) {
  const error = new Type(message);
  error.code = `ERR_OUTPUT_${rule.toUpperCase()}`;
  error.rule = rule;
  return error;
}

// Agents sometimes emit a literal backslash-n for a line break. Outside code it becomes a real newline.
function unescapeLineBreaks(raw) {
  return String(raw ?? "").replace(/(```[\s\S]*?```|`[^`]*`)|\\n/g, (match, code) => (code ? code : "\n")).trim();
}

// Characters a reader sees: markdown link targets are hidden, so only the link name counts.
function visibleLength(text) {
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
  const taskLen = codePoints(task).length;
  if (taskLen < OUTPUT_LIMITS.TASK_MIN_CHARS || taskLen > OUTPUT_LIMITS.TASK_MAX_CHARS) return null;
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
  const cleanTaskLen = codePoints(cleanTask).length;
  if (cleanTaskLen < OUTPUT_LIMITS.TASK_MIN_CHARS || cleanTaskLen > OUTPUT_LIMITS.TASK_MAX_CHARS || cleanTask.includes("*")) {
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

function recommendationNumber(line) {
  for (const pattern of RECOMMENDATION_PATTERNS) {
    const match = pattern.exec(line.trim());
    if (match) return Number(match[1]);
  }
  return null;
}

// Find numbered choices directly above a `Recommendation: option N:` line.
// Returns { choices: [{ number, label }], recommended } or null when the text has no choice card.
// Throws a coded RangeError for a card with fewer than two or more than five choices.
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
  if (found.length < OUTPUT_LIMITS.MIN_CHOICES) {
    throw fail("too_few_choices", "button choices need at least two numbered lines; put each choice on its own line", RangeError);
  }
  if (found.length > OUTPUT_LIMITS.MAX_CHOICES) {
    throw fail("too_many_choices", `button choices allow at most ${OUTPUT_LIMITS.MAX_CHOICES} numbered lines (found ${found.length})`, RangeError);
  }
  return { choices: found, recommended };
}

function splitOutsideFences(raw) {
  const sections = [];
  let current = [];
  let inFence = false;
  let splitSeen = false;
  for (const line of raw.split("\n")) {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence && MARKER_SINGLE_LINE.test(line)) {
      splitSeen = true;
      sections.push(current.join("\n"));
      current = [];
      continue;
    }
    current.push(line);
  }
  sections.push(current.join("\n"));
  return { splitSeen, parts: sections.map((part) => part.trim()).filter(Boolean) };
}

// Split a body into a root post and thread replies. Only an explicit `===THREAD===` line outside code fences splits.
export function splitThread(text) {
  const raw = toText(text).trim();
  if (!raw) return { root: "", replies: [] };
  const { splitSeen, parts } = splitOutsideFences(raw);
  if (!splitSeen) return { root: raw, replies: [] };
  const [root = "", ...replies] = parts;
  if (replies.length > OUTPUT_LIMITS.MAX_REPLIES) {
    throw fail("too_many_replies", `a thread post can contain at most ${OUTPUT_LIMITS.MAX_REPLIES} replies`, RangeError);
  }
  return { root, replies };
}

// A root whose second line is not blank gets one blank line after the first line (the Python CLI does the same).
function withHeaderGap(root) {
  const lines = root.split("\n");
  if (lines.length > 1 && lines[1].trim()) lines.splice(1, 0, "");
  return lines.join("\n");
}

function commonErrors(part, flag) {
  const plain = part.replace(CODE_SPANS, "");
  if (/[—–]/.test(plain)) flag("dash", "em dashes and en dashes are not allowed; use commas or colons");
  if (/^#{1,6}\s/m.test(plain)) flag("heading", "markdown # headings are not allowed; use one bold header line");
  if (/^---+\s*$/m.test(plain)) flag("horizontal_rule", `--- horizontal rules are not allowed; use a blank line or ${THREAD_MARKER}`);
  if (/^1\.\s+[^/\n]+\/\s*2\.\s+/m.test(plain)) flag("inline_choices", "numbered choices must not be packed onto one slash-separated line");
  if (/\*\*[^*\n]*`\*\*|\*\*`[^`\n]*\*\*/.test(part)) flag("bold_backtick", "bold markers overlap backticks and break Slack markdown; keep labels plain");
  let previousNumbered = false;
  for (const line of part.split("\n")) {
    const stripped = line.trim();
    const match = /^(\d+)\.\s+\S/.exec(stripped);
    if (match) {
      if (!previousNumbered && Number(match[1]) !== 1) flag("numbering", `numbered lists must start at 1 (${stripped.slice(0, 30)})`);
      previousNumbered = true;
    } else if (stripped) {
      previousNumbered = false;
    }
  }
}

// The one rule list. Both validateOutput (raw text) and composeMessage (structured input) run it.
// Defaults are strict: a header and a closing signal are required unless the caller opts out by name.
function checkParts({ root, replies }, { maxRoot = OUTPUT_LIMITS.MAX_ROOT_CHARS, requireHeader = true, requireClosing = true, allowLong = false } = {}, seed = []) {
  const errors = [...seed];
  const warnings = [];
  const flagIn = (list) => (code, message) => list.push({ code, message });
  const flag = flagIn(errors);

  if (!root) flag("empty", "message body is empty");
  const header = parseHeader(root);
  if (requireHeader && !header) flag("missing_header", "first line must be **owner / task**");
  commonErrors(root, flag);

  const length = visibleLength(root);
  if (length > maxRoot) {
    flagIn(allowLong ? warnings : errors)("over_budget", `root is ${length} characters, over the ${maxRoot} limit; keep the root short and put details after a ${THREAD_MARKER} line`);
  }

  const checkChoices = (part) => {
    try {
      return extractChoices(part);
    } catch (error) {
      flag(error.rule || "choices", error.message);
      return null;
    }
  };
  const choices = checkChoices(root);
  for (const reply of replies) {
    commonErrors(reply, flag);
    checkChoices(reply);
  }

  const closing = parseClosing(replies.length ? replies[replies.length - 1] : root);
  if (!closing && requireClosing) flag("missing_closing", "end with a lone line: All set. | Handed off. | Waiting on <target>.");

  return { ok: errors.length === 0, errors, warnings, length, max: maxRoot, root, replies, header, closing, choices };
}

// Check raw text against the output rules. Never throws for bad content; read `ok`, `errors`, `warnings`.
// Strict by default (header and closing required). Pass requireHeader:false / requireClosing:false to relax.
export function validateOutput(text, options = {}) {
  const raw = toText(text);
  let root;
  let replies = [];
  const seed = [];
  const { splitSeen, parts } = splitOutsideFences(raw);
  if (splitSeen) {
    [root = "", ...replies] = parts;
    if (replies.length > OUTPUT_LIMITS.MAX_REPLIES) {
      seed.push({ code: "too_many_replies", message: `a thread post can contain at most ${OUTPUT_LIMITS.MAX_REPLIES} replies` });
      replies = replies.slice(0, OUTPUT_LIMITS.MAX_REPLIES);
    }
  } else {
    root = raw;
  }
  root = withHeaderGap(unescapeLineBreaks(root));
  replies = replies.map(unescapeLineBreaks);
  return checkParts({ root, replies }, options, seed);
}

// ---- composeMessage ----------------------------------------------------------------------------

const composed = new WeakSet();
const BRAND = Symbol("aside-kit.composed-message");

// True only for objects that composeMessage returned. Spreading or cloning one loses the brand.
export const isComposedMessage = (value) => Boolean(value) && typeof value === "object" && composed.has(value) && value[BRAND] === true;

const asList = (value, name) => {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  if (!list.every((item) => typeof item === "string")) throw fail("bad_input", `composeMessage: ${name} must be a string or an array of strings`, TypeError);
  return list;
};

const firstLineOf = (text) => text.split("\n").find((line) => line.trim())?.trim() ?? "";

function assertNoHeaderShape(text, where) {
  if (HEADER_SHAPED.test(firstLineOf(text))) {
    throw fail("header_spoof", `${where} must not start with a **owner / task** style line; the header is stamped from the owner and task arguments`, TypeError);
  }
}

// Build a message that satisfies every rule or throw an Error with a deterministic `.code`.
//   composeMessage({ owner, task, body, choices, recommended, reason, closing, thread })
// `choices` is an array of 2 to 5 plain labels (numbered 1..N for you), `recommended` is a 1-based index,
// `closing` is one of "All set." | "Handed off." | "Waiting on <target>.", `thread` holds extra replies.
// A body that contains an `===THREAD===` line is split there. Opt out of the header or the closing
// signal only by name: requireHeader:false, requireClosing:false.
export function composeMessage(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw fail("bad_input", "composeMessage: an options object is required", TypeError);
  const { owner, task, body, choices, recommended, reason, closing, thread, requireHeader = true, requireClosing = true } = input;

  if (typeof body !== "string" || !body.trim()) throw fail("empty", "message body is empty", RangeError);
  const pieces = splitOutsideFences(toText(body)).parts;
  const [rootBody = "", ...bodyReplies] = pieces;
  const threadReplies = asList(thread, "thread").flatMap((item) => splitOutsideFences(toText(item)).parts);
  const replyBodies = [...bodyReplies, ...threadReplies];
  if (replyBodies.length > OUTPUT_LIMITS.MAX_REPLIES) {
    throw fail("too_many_replies", `a thread post can contain at most ${OUTPUT_LIMITS.MAX_REPLIES} replies`, RangeError);
  }
  assertNoHeaderShape(rootBody, "body");
  replyBodies.forEach((reply) => assertNoHeaderShape(reply, "a thread reply"));

  let header = "";
  if (requireHeader || owner !== undefined || task !== undefined) {
    try {
      header = formatHeader(owner, task);
    } catch (error) {
      throw fail("bad_header", error.message, TypeError);
    }
  }

  let labels = [];
  if (choices !== undefined && choices !== null) {
    if (!Array.isArray(choices)) throw fail("bad_choices", "composeMessage: choices must be an array of labels", TypeError);
    labels = choices.map((label) => (typeof label === "string" ? label.trim() : ""));
    if (labels.some((label) => !label || /[\r\n]/.test(label) || /^\d+\.\s/.test(label))) {
      throw fail("bad_choices", "each choice must be one non-empty plain line without its own number", TypeError);
    }
    if (labels.length === 1) throw fail("too_few_choices", "button choices need at least two numbered lines; put each choice on its own line", RangeError);
    if (labels.length > OUTPUT_LIMITS.MAX_CHOICES) {
      throw fail("too_many_choices", `button choices allow at most ${OUTPUT_LIMITS.MAX_CHOICES} numbered lines (got ${labels.length})`, RangeError);
    }
  }
  if (labels.length) {
    if (!Number.isInteger(recommended) || recommended < 1 || recommended > labels.length) {
      throw fail("bad_recommended", `recommended must be an integer from 1 to ${labels.length}`, RangeError);
    }
  } else if (recommended !== undefined && recommended !== null) {
    throw fail("bad_recommended", "recommended needs choices", RangeError);
  }

  let closingLine = "";
  if (closing !== undefined && closing !== null) {
    closingLine = String(closing).trim();
    if (!parseClosing(`x\n\n${closingLine}`)) throw fail("bad_closing", "closing must be one of: All set. | Handed off. | Waiting on <target>.", TypeError);
  } else if (requireClosing) {
    throw fail("missing_closing", "end with a lone line: All set. | Handed off. | Waiting on <target>.", TypeError);
  }

  const reasonText = typeof reason === "string" ? reason.replace(/\s+/g, " ").trim() : "";
  const card = labels.length
    ? `\n\n${labels.map((label, index) => `${index + 1}. ${label}`).join("\n")}\nRecommendation: option ${recommended}${reasonText ? `: ${reasonText}` : "."}`
    : "";
  const parts = [`${header}${rootBody}${card}`, ...replyBodies];
  if (closingLine) parts[parts.length - 1] = `${parts[parts.length - 1]}\n\n${closingLine}`;
  const [root, ...replies] = [withHeaderGap(parts[0]), ...parts.slice(1)];

  const report = checkParts({ root, replies }, { maxRoot: OUTPUT_LIMITS.MAX_ROOT_CHARS, requireHeader, requireClosing });
  if (!report.ok) {
    const [first] = report.errors;
    const error = fail(first.code, first.message);
    error.errors = report.errors;
    throw error;
  }

  const message = {
    owner: header ? String(owner).trim() : "",
    task: header ? String(task).replace(/\s+/g, " ").trim() : "",
    header: header.trimEnd(),
    body: rootBody,
    choices: Object.freeze(labels.map((label, index) => Object.freeze({ number: index + 1, label: `${index + 1}. ${label}` }))),
    recommended: labels.length ? recommended : null,
    closing: closingLine,
    root,
    replies: Object.freeze([...replies]),
    text: [root, ...replies].join(`\n\n${THREAD_MARKER}\n\n`),
    length: report.length,
  };
  Object.defineProperty(message, BRAND, { value: true, enumerable: false });
  Object.freeze(message);
  composed.add(message);
  return message;
}
