export const OUTPUT_LIMITS = Object.freeze({
  MAX_ROOT_CHARS: 450,
  MAX_REPLIES: 5,
  MAX_CHOICES: 5,
  MIN_CHOICES: 2,
  TASK_MIN_CHARS: 2,
  TASK_MAX_CHARS: 40,
});

const THREAD_MARKER = "===THREAD===";

const MARKER_SINGLE_LINE = /^[ \t]*===THREAD===[ \t]*$/;
const FENCE_LINE = /^\s*```/;
const MARKDOWN_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const HEADER_LINE = /^\*\*([a-z][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)?)\s+\/\s+([^*\n]+)\*\*$/u;
const HEADER_SHAPED = /^\*\*[^*\n]+\s\/\s[^*\n]+\*\*$/;
const OWNER_SHAPE = /^[a-z][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)?$/;
const CODE_SPANS = /```[\s\S]*?```|`[^`]*`/g;
const RECOMMENDATION_PATTERNS = [
  /^>\s*이유:\s*(\d+)번/,
  /^\**추천은\s*(\d+)번/,
  /^\**recommend(?:ed|ation)?\s*:?\s*(?:option\s*)?(\d+)\b\s*:?/i,
];

const toText = (value) => String(value ?? "").replace(/\r\n/g, "\n");
const pointLength = (value) => /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(value) ? [...value].length : value.length;

function fail(rule, message, Type = Error) {
  const error = new Type(message);
  error.code = `ERR_OUTPUT_${rule.toUpperCase()}`;
  error.rule = rule;
  return error;
}

function unescapeLineBreaks(raw) {
  if (!raw.includes("\\n")) return raw.trim();
  return String(raw ?? "").replace(/(```[\s\S]*?```|`[^`]*`)|\\n/g, (match, code) => (code ? code : "\n")).trim();
}

function visibleLength(text) {
  return pointLength(toText(text).replace(MARKDOWN_LINK, "$1").trim());
}

export function parseHeader(text) {
  const lines = toText(text).split("\n");
  const index = lines.findIndex((line) => line.trim().length > 0);
  if (index === -1) return null;
  const match = HEADER_LINE.exec(lines[index].trim());
  if (!match) return null;
  const owner = match[1];
  const task = match[2].replace(/\s+/g, " ").trim();
  const taskLen = pointLength(task);
  if (taskLen < OUTPUT_LIMITS.TASK_MIN_CHARS || taskLen > OUTPUT_LIMITS.TASK_MAX_CHARS) return null;
  const rest = lines.slice(index + 1);
  const next = rest.find((line) => line.trim().length > 0);
  const blankAfter = next === undefined || rest[0].trim() === "";
  return { owner, task, bare: `${owner} / ${task}`, blankAfter, body: rest.join("\n").trim() };
}

export function formatHeader(owner, task) {
  const cleanOwner = String(owner ?? "").trim();
  const cleanTask = String(task ?? "").replace(/\s+/g, " ").trim();
  if (!OWNER_SHAPE.test(cleanOwner)) throw new TypeError("formatHeader: owner must be lowercase letters, digits, . _ - and at most one /");
  const cleanTaskLen = pointLength(cleanTask);
  if (cleanTaskLen < OUTPUT_LIMITS.TASK_MIN_CHARS || cleanTaskLen > OUTPUT_LIMITS.TASK_MAX_CHARS || cleanTask.includes("*")) {
    throw new TypeError("formatHeader: task must be 2 to 40 characters without asterisks");
  }
  return `**${cleanOwner} / ${cleanTask}**\n\n`;
}

function parseClosing(text) {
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

function isValidChoiceBlock(block) {
  return (
    block.length >= OUTPUT_LIMITS.MIN_CHOICES &&
    block.length <= OUTPUT_LIMITS.MAX_CHOICES &&
    block[0].number === 1 &&
    block.every((item, idx) => item.number === idx + 1)
  );
}

function extractChoices(text) {
  const lines = toText(text).split("\n");
  const at = lines.findIndex((line) => recommendationNumber(line) !== null);
  let recommended = null;
  let found = [];
  if (at !== -1) {
    recommended = recommendationNumber(lines[at]);
    for (const line of lines.slice(0, at).reverse()) {
      const stripped = line.trim();
      if (!stripped) continue;
      const match = /^(\d+)\.\s+\S/.exec(stripped);
      if (!match) break;
      found.push({ number: Number(match[1]), label: stripped });
    }
    found.reverse();
  } else {
    let current = [];
    let lastNeutral = null;
    let inFence = false;
    const flush = () => {
      if (!current.length) return false;
      const hit = current.find((item) => /\((?:추천|recommended)\)/i.test(item.label));
      if (hit) {
        found = current;
        recommended = hit.number;
        return true;
      }
      if (isValidChoiceBlock(current)) lastNeutral = current;
      current = [];
      return false;
    };
    for (const line of lines) {
      if (FENCE_LINE.test(line)) {
        inFence = !inFence;
        if (flush()) break;
        continue;
      }
      if (inFence) continue;
      const stripped = line.trim();
      const match = /^(\d+)\.\s+\S/.exec(stripped);
      if (match) {
        current.push({ number: Number(match[1]), label: stripped });
      } else if (stripped) {
        if (flush()) break;
      }
    }
    if (!found.length) flush();
    if (found.length) {
      return isValidChoiceBlock(found) ? { choices: found, recommended } : null;
    }
    if (parseClosing(text)?.kind === "waiting" && lastNeutral) {
      return { choices: lastNeutral, recommended: null };
    }
    return null;
  }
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
  if (!raw.includes(THREAD_MARKER)) return { splitSeen: false, parts: raw.trim() ? [raw.trim()] : [] };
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

function splitThread(text) {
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

function withHeaderGap(root) {
  const first = root.indexOf("\n");
  if (first < 0 || root[first + 1] === "\n") return root;
  const lines = root.split("\n");
  if (lines.length > 1 && lines[1].trim()) lines.splice(1, 0, "");
  return lines.join("\n");
}

const BOLD_FLANK_PUNCT = /[\p{P}\p{S}]/u;
const BOLD_FLANK_WS = /\s/;
const isFlankWs = (ch) => !ch || BOLD_FLANK_WS.test(ch);
const isFlankPunct = (ch) => Boolean(ch) && BOLD_FLANK_PUNCT.test(ch);
const isFlankWord = (ch) => Boolean(ch) && !isFlankWs(ch) && !isFlankPunct(ch);

function hasBoldFlankingError(part) {
  if (!part.includes("**")) return false;
  const text = part.replace(/```[\s\S]*?```/g, "");
  let inBold = false;
  let codeTicks = 0;
  let prev = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") {
      if (prev === "\n") {
        inBold = false;
        codeTicks = 0;
        prev = "";
      } else {
        prev = "\n";
      }
      i += 1;
      continue;
    }
    if (codeTicks > 0) {
      if (ch === "`") {
        let j = i;
        while (j < text.length && text[j] === "`") j += 1;
        if (j - i === codeTicks) codeTicks = 0;
        prev = "`";
        i = j;
        continue;
      }
      const cp = text.codePointAt(i);
      const step = cp > 0xffff ? 2 : 1;
      prev = text.slice(i, i + step);
      i += step;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      const cp = text.codePointAt(i + 1);
      const step = cp > 0xffff ? 2 : 1;
      prev = text.slice(i + 1, i + 1 + step);
      i += 1 + step;
      continue;
    }
    if (ch === "`") {
      let j = i;
      while (j < text.length && text[j] === "`") j += 1;
      const run = j - i;
      const nextPara = text.indexOf("\n\n", j);
      const limit = nextPara < 0 ? text.length : nextPara;
      const rest = text.slice(j, limit);
      const closeRe = new RegExp(`(?<!\`)\`{${run}}(?!\`)`);
      if (closeRe.test(rest)) codeTicks = run;
      prev = "`";
      i = j;
      continue;
    }
    if (ch === "*") {
      let j = i;
      while (j < text.length && text[j] === "*") j += 1;
      const run = j - i;
      if (run === 2) {
        const nextCp = j < text.length ? text.codePointAt(j) : 0;
        const next = j < text.length ? text.slice(j, j + (nextCp > 0xffff ? 2 : 1)) : "";
        if (!inBold) {
          if (!isFlankWs(next)) {
            if (isFlankPunct(next) && isFlankWord(prev)) return true;
            inBold = true;
          }
        } else if (!isFlankWs(prev)) {
          if (isFlankPunct(prev) && isFlankWord(next)) return true;
          inBold = false;
        }
      }
      prev = "*";
      i = j;
      continue;
    }
    const cp = text.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    prev = text.slice(i, i + step);
    i += step;
  }
  return false;
}

function commonErrors(part, flag) {
  const plain = part.replace(CODE_SPANS, "");
  if (/[—–]/.test(plain)) flag("dash", "em dashes and en dashes are not allowed; use commas or colons");
  if (/^#{1,6}\s/m.test(plain)) flag("heading", "markdown # headings are not allowed; use one bold header line");
  if (/^---+\s*$/m.test(plain)) flag("horizontal_rule", `--- horizontal rules are not allowed; use a blank line or ${THREAD_MARKER}`);
  if (/^1\.\s+[^/\n]+\/\s*2\.\s+/m.test(plain)) flag("inline_choices", "numbered choices must not be packed onto one slash-separated line");
  const hasBoldBacktick = /\*\*[^*\n]*`\*\*|\*\*`[^`\n]*\*\*/.test(part);
  if (hasBoldBacktick) flag("bold_backtick", "bold markers overlap backticks and break Slack markdown; keep labels plain");
  else if (hasBoldFlankingError(part)) flag("bold_flanking", "bold markers next to punctuation and a following word break Slack markdown; move punctuation outside or avoid bold there");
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

function checkParts({ root, replies, header = parseHeader(root) }, { maxRoot = OUTPUT_LIMITS.MAX_ROOT_CHARS, requireHeader = true, requireClosing = true, allowLong = false } = {}, seed = []) {
  const errors = [...seed];
  const warnings = [];
  const flagIn = (list) => (code, message) => list.push({ code, message });
  const flag = flagIn(errors);

  if (!root) flag("empty", "message body is empty");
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
  root = unescapeLineBreaks(root);
  const header = parseHeader(root);
  if (header && !header.blankAfter) {
    root = withHeaderGap(root);
    header.blankAfter = true;
  }
  replies = replies.map(unescapeLineBreaks);
  return checkParts({ root, replies, header }, options, seed);
}

const composed = new WeakSet();
const BRAND = Symbol("aside-kit.composed-message");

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
