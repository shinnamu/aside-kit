const str = (v) => (typeof v === "string" ? v : "");
const isObj = (v) => v !== null && typeof v === "object";

function isAside(ctx) {
  return ctx?.agent === "aside";
}

function isAuxSession(ctx) {
  const sess = typeof ctx?.session === "string" ? ctx.session.trim() : "";
  return sess.startsWith("aside:aux:");
}

function isWorkerSession(ctx) {
  const sess = typeof ctx?.session === "string" ? ctx.session.trim() : "";
  return sess.startsWith("aside:worker:");
}

function eligible(ctx) {
  return isAside(ctx) && !isAuxSession(ctx) && !isWorkerSession(ctx);
}

const on = (ctx, key) => ctx?.options?.[key] !== false;
const chatProtocol = (ctx) => ctx?.protocol === undefined || ctx.protocol === "chat";

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const b of content) {
      if (typeof b === "string") out += b;
      else if (typeof b?.text === "string") out += b.text + "\n";
      else if (typeof b?.content === "string") out += b.content + "\n";
    }
    return out;
  }
  return "";
}

const SESSION_DATE =
  /(\baside\.sessions\.(?:get|messages|messageRows|childSessions|update|archive|unarchive|markRead|markUnread)\s*\(\s*)(['"`])20\d\d-\d\d-\d\d_([A-Za-z0-9_-]{8,})\2/g;

export function stripSessionDatePrefix(code) {
  if (typeof code !== "string" || code.indexOf("aside.sessions.") < 0) return code;
  return code.replace(SESSION_DATE, "$1$2$3$2");
}

const isSpace = (c) => c === " " || c === "\t" || c === "\f" || c === "\v" || c === "\u00a0" || c === "\ufeff";
const isNewline = (c) => c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029";
const isDigit = (c) => c >= "0" && c <= "9";
const isIdStart = (c) => c !== undefined && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "$" || c > "\x7f");
const isIdPart = (c) => isIdStart(c) || (c !== undefined && isDigit(c));
const REGEX_AFTER = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

function regexOk(prev, word) {
  if (prev === "" || prev === "o" || prev === "}") return true;
  if (prev === "w") return REGEX_AFTER.has(word);
  return false;
}

function skipString(s, i) {
  const q = s[i];
  let j = i + 1;
  while (j < s.length) {
    const c = s[j];
    if (c === "\\") {
      j += s[j + 1] === "\r" && s[j + 2] === "\n" ? 3 : 2;
    } else if (c === q) {
      return j + 1;
    } else if (c === "\n" || c === "\r") {
      return -1;
    } else j++;
  }
  return -1;
}

function skipRegex(s, i) {
  let j = i + 1;
  let inClass = false;
  while (j < s.length) {
    const c = s[j];
    if (isNewline(c)) return -1;
    if (c === "\\") j += 2;
    else if (c === "[") {
      inClass = true;
      j++;
    } else if (c === "]") {
      inClass = false;
      j++;
    } else if (c === "/" && !inClass) {
      j++;
      while (j < s.length && isIdPart(s[j])) j++;
      return j;
    } else j++;
  }
  return -1;
}

function skipTemplate(s, i) {
  let j = i + 1;
  while (j < s.length) {
    const c = s[j];
    if (c === "\\") j += 2;
    else if (c === "`") return j + 1;
    else if (c === "$" && s[j + 1] === "{") {
      const e = scan(s, j + 2, true, null);
      if (e < 0) return -1;
      j = e;
    } else j++;
  }
  return -1;
}

function declFollows(s, j) {
  const c = s[j];
  if (c === "{" || c === "[") return true;
  if (!(isSpace(c) || isNewline(c))) return false;
  let k = j;
  while (k < s.length && (isSpace(s[k]) || isNewline(s[k]))) k++;
  const d = s[k];
  return isIdStart(d) || d === "{" || d === "[";
}

function scan(s, i, nested, edits) {
  const n = s.length;
  let depth = 0;
  let atStart = !nested;
  let prev = "";
  let word = "";
  while (i < n) {
    const c = s[i];
    if (isNewline(c)) {
      atStart = true;
      i++;
      continue;
    }
    if (isSpace(c) || c < " ") {
      i++;
      continue;
    }
    if (c === "/") {
      const d = s[i + 1];
      if (d === "/") {
        while (i < n && !isNewline(s[i])) i++;
        continue;
      }
      if (d === "*") {
        const e = s.indexOf("*/", i + 2);
        if (e < 0) return -1;
        i = e + 2;
        continue;
      }
      if (regexOk(prev, word)) {
        const e = skipRegex(s, i);
        if (e < 0) return -1;
        i = e;
        prev = "v";
      } else {
        i++;
        prev = "o";
      }
      atStart = false;
      continue;
    }
    if (c === "'" || c === '"') {
      const e = skipString(s, i);
      if (e < 0) return -1;
      i = e;
      prev = "v";
      atStart = false;
      continue;
    }
    if (c === "`") {
      const e = skipTemplate(s, i);
      if (e < 0) return -1;
      i = e;
      prev = "v";
      atStart = false;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(s[j])) j++;
      const w = s.slice(i, j);
      if (edits && atStart && depth === 0 && (w === "const" || w === "let") && declFollows(s, j)) edits.push([i, j]);
      word = w;
      prev = "w";
      atStart = false;
      i = j;
      continue;
    }
    if (isDigit(c)) {
      let j = i + 1;
      while (j < n && (isIdPart(s[j]) || s[j] === ".")) j++;
      prev = "v";
      atStart = false;
      i = j;
      continue;
    }
    if ((c === "+" || c === "-") && s[i + 1] === c) {
      prev = "v";
      atStart = false;
      i += 2;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      prev = "o";
      atStart = false;
    } else if (c === ")" || c === "]") {
      depth = depth > 0 ? depth - 1 : 0;
      prev = c;
      atStart = false;
    } else if (c === "}") {
      if (nested && depth === 0) return i + 1;
      depth = depth > 0 ? depth - 1 : 0;
      prev = "}";
      atStart = true;
    } else if (c === ";") {
      prev = "o";
      atStart = true;
    } else {
      prev = "o";
      atStart = false;
    }
    i++;
  }
  return nested ? -1 : n;
}

export function rewriteTopLevelConstLet(code) {
  if (typeof code !== "string" || (code.indexOf("const") < 0 && code.indexOf("let") < 0)) return code;
  const edits = [];
  if (scan(code, 0, false, edits) < 0 || edits.length === 0) return code;
  let out = "";
  let last = 0;
  for (const [a, b] of edits) {
    out += code.slice(last, a) + "var";
    last = b;
  }
  return out + code.slice(last);
}

const RECEIVER_STOP_KW = new Set([
  "await", "return", "throw", "yield", "typeof", "void", "delete", "in", "of",
  "instanceof", "case", "else", "do", "new", "const", "let", "var", "export",
  "default", "if", "while", "for", "switch", "catch", "with", "function", "class",
]);
const CTRL_PAREN_KW = new Set(["if", "while", "for", "with", "switch", "catch"]);
const BROWSER_EVAL_FNS = new Set(["evaluate", "evaluateHandle", "$eval", "$$eval", "addScriptTag"]);

function buildShotPrelude(shotHelperPath) {
  const safePath = JSON.stringify(shotHelperPath.trim());
  return `if (!globalThis.__shotCall) { try { eval(await fs.readFile(${safePath}, "utf8")); } catch {} if (!globalThis.__shotCall) { globalThis.__shotCall = (r, ...a) => r["screenshot"](...a); globalThis.__shotOpt = (r, ...a) => (r == null ? undefined : r["screenshot"](...a)); } }\n`;
}

function tokenizeForShot(s) {
  const n = s.length;
  const toks = [];
  const stack = [];
  let i = 0;
  let prev = "";
  let word = "";
  while (i < n) {
    const c = s[i];
    if (isSpace(c) || isNewline(c) || c < " ") {
      i++;
      continue;
    }
    if (c === "/") {
      const d = s[i + 1];
      if (d === "/") {
        while (i < n && !isNewline(s[i])) i++;
        continue;
      }
      if (d === "*") {
        const e = s.indexOf("*/", i + 2);
        if (e < 0) return null;
        i = e + 2;
        continue;
      }
      if (regexOk(prev, word)) {
        const e = skipRegex(s, i);
        if (e < 0) return null;
        toks.push({ kind: "lit", start: i, end: e, match: -1 });
        i = e;
        prev = "v";
        continue;
      }
      toks.push({ kind: "op", start: i, end: i + 1, match: -1 });
      i++;
      prev = "o";
      continue;
    }
    if (c === "'" || c === '"') {
      const e = skipString(s, i);
      if (e < 0) return null;
      toks.push({ kind: "lit", start: i, end: e, match: -1 });
      i = e;
      prev = "v";
      continue;
    }
    if (c === "`") {
      const e = skipTemplate(s, i);
      if (e < 0) return null;
      toks.push({ kind: "lit", start: i, end: e, match: -1 });
      i = e;
      prev = "v";
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(s[j])) j++;
      const w = s.slice(i, j);
      toks.push({ kind: "id", text: w, start: i, end: j, match: -1 });
      word = w;
      prev = "w";
      i = j;
      continue;
    }
    if (isDigit(c)) {
      let j = i + 1;
      while (j < n && (isIdPart(s[j]) || s[j] === ".")) j++;
      toks.push({ kind: "lit", start: i, end: j, match: -1 });
      prev = "v";
      i = j;
      continue;
    }
    if (c === "?" && s[i + 1] === "." && !isDigit(s[i + 2])) {
      toks.push({ kind: "?.", start: i, end: i + 2, match: -1 });
      i += 2;
      prev = "o";
      continue;
    }
    if (c === ".") {
      if (s[i + 1] === "." && s[i + 2] === ".") {
        toks.push({ kind: "op", start: i, end: i + 3, match: -1 });
        i += 3;
      } else {
        toks.push({ kind: ".", start: i, end: i + 1, match: -1 });
        i++;
      }
      prev = "o";
      continue;
    }
    if ((c === "+" || c === "-") && s[i + 1] === c) {
      toks.push({ kind: "op", start: i, end: i + 2, match: -1 });
      i += 2;
      prev = "v";
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      const idx = toks.length;
      toks.push({ kind: c, start: i, end: i + 1, match: -1 });
      stack.push({ kind: c, idx });
      i++;
      prev = "o";
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      const expected = c === ")" ? "(" : c === "]" ? "[" : "{";
      if (stack.length === 0 || stack[stack.length - 1].kind !== expected) return null;
      const open = stack.pop();
      const idx = toks.length;
      toks.push({ kind: c, start: i, end: i + 1, match: open.idx });
      toks[open.idx].match = idx;
      i++;
      prev = c;
      continue;
    }
    toks.push({ kind: "op", start: i, end: i + 1, match: -1 });
    i++;
    prev = "o";
  }
  if (stack.length !== 0) return null;
  return toks;
}

function findReceiverStart(toks, dotIdx) {
  let r = dotIdx - 1;
  if (r < 0) return -1;
  while (r >= 0) {
    const t = toks[r];
    if (t.kind === "id") {
      if (RECEIVER_STOP_KW.has(t.text)) return -1;
      if (r >= 2 && (toks[r - 1].kind === "." || toks[r - 1].kind === "?.")) {
        r -= 2;
        continue;
      }
      return r;
    }
    if (t.kind === ")" || t.kind === "]") {
      const open = t.match;
      if (open < 0) return -1;
      if (open === 0) return 0;
      const prev = toks[open - 1];
      if (t.kind === ")") {
        if (prev.kind === "id") {
          if (CTRL_PAREN_KW.has(prev.text) || RECEIVER_STOP_KW.has(prev.text)) return open;
          r = open - 1;
          continue;
        }
        if (prev.kind === ")" || prev.kind === "]") {
          if (
            prev.kind === ")" &&
            prev.match > 0 &&
            toks[prev.match - 1].kind === "id" &&
            CTRL_PAREN_KW.has(toks[prev.match - 1].text)
          ) {
            return open;
          }
          r = open - 1;
          continue;
        }
        if (prev.kind === "?." && open >= 2) {
          r = open - 2;
          continue;
        }
        return open;
      }
      if (prev.kind === "id" && !RECEIVER_STOP_KW.has(prev.text)) {
        r = open - 1;
        continue;
      }
      if (prev.kind === ")" || prev.kind === "]") {
        r = open - 1;
        continue;
      }
      if (prev.kind === "?." && open >= 2) {
        r = open - 2;
        continue;
      }
      return open;
    }
    return -1;
  }
  return -1;
}

function hasTopLevelOptionalChain(toks, startIdx, endIdx) {
  let depth = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const k = toks[i].kind;
    if (k === "(" || k === "[" || k === "{") depth++;
    else if (k === ")" || k === "]" || k === "}") depth--;
    else if (depth === 0 && k === "?.") return true;
  }
  return false;
}

function insideBrowserEval(toks, idx) {
  for (let i = 0; i < idx; i++) {
    const t = toks[i];
    if (t.kind === "(" && t.match > idx && i > 0) {
      const prev = toks[i - 1];
      if (prev.kind === "id" && BROWSER_EVAL_FNS.has(prev.text)) return true;
    }
  }
  return false;
}

function rewriteReplScreenshotsPass(code) {
  const toks = tokenizeForShot(code);
  if (!toks) return { code, count: 0 };
  const rawEdits = [];
  for (let k = 1; k < toks.length - 2; k++) {
    const dot = toks[k];
    if (dot.kind !== "." && dot.kind !== "?.") continue;
    const nameTok = toks[k + 1];
    const openTok = toks[k + 2];
    if (nameTok.kind !== "id" || nameTok.text !== "screenshot" || openTok.kind !== "(" || openTok.match <= k + 2) {
      continue;
    }
    if (insideBrowserEval(toks, k)) continue;
    let recvStart = findReceiverStart(toks, k);
    if (recvStart < 0) continue;
    if (recvStart > 0 && toks[recvStart - 1].kind === "id" && toks[recvStart - 1].text === "new") {
      recvStart -= 1;
    }
    const closeTok = toks[openTok.match];
    const start = toks[recvStart].start;
    const end = closeTok.end;
    const recvText = code.slice(start, dot.start).trim();
    if (!recvText) continue;
    const argsText = code.slice(openTok.end, closeTok.start).trim();
    const useOpt = dot.kind === "?." || hasTopLevelOptionalChain(toks, recvStart, k);
    const fn = useOpt ? "globalThis.__shotOpt" : "globalThis.__shotCall";
    const safeRecv = recvText.indexOf("//", recvText.lastIndexOf("\n") + 1) >= 0 ? recvText + "\n" : recvText;
    const safeArgs = argsText.indexOf("//", argsText.lastIndexOf("\n") + 1) >= 0 ? argsText + "\n" : argsText;
    const repl = argsText ? `${fn}(${safeRecv}, ${safeArgs})` : `${fn}(${safeRecv})`;
    rawEdits.push({ start, end, repl });
  }
  if (rawEdits.length === 0) return { code, count: 0 };

  rawEdits.sort((a, b) => a.end - a.start - (b.end - b.start) || a.start - b.start);
  const chosen = [];
  for (const e of rawEdits) {
    if (chosen.some((c) => !(e.end <= c.start || e.start >= c.end))) continue;
    chosen.push(e);
  }
  chosen.sort((a, b) => a.start - b.start);
  let out = "";
  let last = 0;
  for (const e of chosen) {
    out += code.slice(last, e.start) + e.repl;
    last = e.end;
  }
  out += code.slice(last);
  return { code: out, count: chosen.length };
}

export function rewriteReplScreenshots(code, shotHelperPath) {
  if (typeof shotHelperPath !== "string" || !shotHelperPath.trim()) return code;
  if (typeof code !== "string" || code.indexOf("screenshot") < 0) return code;
  let cur = code;
  let total = 0;
  for (let pass = 0; pass < 4; pass++) {
    const r = rewriteReplScreenshotsPass(cur);
    if (r.count === 0) break;
    cur = r.code;
    total += r.count;
  }
  if (total === 0) return code;
  const prelude = buildShotPrelude(shotHelperPath);
  if (cur.indexOf(prelude) >= 0) return cur;
  return prelude + cur;
}

const TITLE_MAX = 60;
const TITLE_DEFAULT = "Running shell command";
const CD_PREFIX = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/;
const EXPORT_PREFIX = /^export\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s*)+(?:&&|;)\s*/;
const SET_LINE = /^set\s+[-+][A-Za-z]/;
const EXPORT_LINE = /^export(?:\s|$)/;
const CD_LINE = /^cd(?:\s|$)/;

export function bashTitle(command) {
  if (typeof command !== "string") return TITLE_DEFAULT;
  for (const raw of command.split("\n")) {
    let l = raw.trim();
    for (let k = 0; k < 8; k++) {
      const before = l;
      l = l.replace(CD_PREFIX, "").replace(EXPORT_PREFIX, "").trim();
      if (l === before) break;
    }
    if (!l || l.startsWith("#") || SET_LINE.test(l) || EXPORT_LINE.test(l) || CD_LINE.test(l)) continue;
    if (l.length <= TITLE_MAX) return l;
    let cut = l.slice(0, TITLE_MAX - 1);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return cut.trimEnd() + "…";
  }
  return TITLE_DEFAULT;
}

const SLACK_CTX_RE = /^User sent this message in (?:a direct message|"[^"\n]*" channel) on Slack\./m;
const SLACK_SENDER_RE = /Current sender:\s*```yaml\s*\nid:\s*U[A-Z0-9]{6,}/;

function isSlackConversation(msgs) {
  if (!Array.isArray(msgs)) return false;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m?.role !== "user" && m?.role !== "system" && i >= 6) continue;
    const c = m?.content;
    if (typeof c === "string") {
      if ((c.indexOf("Slack.") >= 0 || c.indexOf("Current sender:") >= 0) && (SLACK_CTX_RE.test(c) || SLACK_SENDER_RE.test(c))) return true;
      continue;
    }
    if (Array.isArray(c)) {
      if (m?.role === "user" && c.length > 0 && c[0]?.type === "tool_result") continue;
      const t = textOf(c);
      if ((t.indexOf("Slack.") >= 0 || t.indexOf("Current sender:") >= 0) && (SLACK_CTX_RE.test(t) || SLACK_SENDER_RE.test(t))) return true;
    }
  }
  return false;
}

const SLACK_CARD_BOLD_RE = /\*\*([^*\n]+)\*\*/g;
const SLACK_CARD_HEADING_RE = /^#{1,6}\s+(.*)$/;
const SLACK_CARD_HR_RE = /^-{3,}$/;
const SLACK_CARD_FILE_LINK_RE = /\[([^\]\n]+)\]\(\s*file:\/\/[^)\s]*\s*\)/g;
const SLACK_CARD_WIKI_RE = /\[\[([^\]\n]+)\]\]/g;
const SLACK_CARD_STANDALONE_BOLD_RE = /^\*([^*\n]+)\*$/;
const NUMBERED_APPROVAL_BTN_RE = /^\s*\d+[.)]\s*(Confirm|Send|Post|Save|Delete|Run|Approve|Hold|Skip|Discard|Submit|Cancel|Don't\s+\w+)\s*$/i;

function repairSlackCardSegment(seg) {
  return seg
    .replace(SLACK_CARD_BOLD_RE, "*$1*")
    .replace(SLACK_CARD_FILE_LINK_RE, "$1")
    .replace(SLACK_CARD_WIKI_RE, "$1");
}

function repairSlackCardLine(line) {
  const s = line.trim();
  const hm = SLACK_CARD_HEADING_RE.exec(s);
  const base = hm ? `*${hm[1].trim()}*` : line;
  const out = [];
  let pos = 0;
  const codeRe = /`[^`\n]*`/g;
  let m;
  while ((m = codeRe.exec(base)) !== null) {
    out.push(repairSlackCardSegment(base.slice(pos, m.index)));
    out.push(m[0]);
    pos = m.index + m[0].length;
  }
  out.push(repairSlackCardSegment(base.slice(pos)));
  return out.join("").replace(/[ \t]+$/, "");
}

export function repairSlackCardQuestion(text, opts = {}) {
  if (typeof text !== "string" || !text) return text;
  const out = [];
  let inFence = false;
  for (const rawLine of text.split("\n")) {
    const s = rawLine.trim();
    if (s.startsWith("```")) {
      inFence = !inFence;
      out.push(rawLine);
      continue;
    }
    if (inFence) {
      out.push(rawLine);
      continue;
    }
    if (s.startsWith(">")) {
      out.push(rawLine);
      continue;
    }
    if (SLACK_CARD_HR_RE.test(s)) continue;
    const fixed = repairSlackCardLine(rawLine);
    if (fixed.trim() || (out.length && out[out.length - 1].trim())) out.push(fixed);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  if (opts?.hasHeader && out.length > 0) {
    const first = out[0].trim();
    const bm = SLACK_CARD_STANDALONE_BOLD_RE.exec(first);
    if (bm) out[0] = bm[1].trim();
  }
  return out.join("\n");
}

const MAC_CARD_STAR_BOLD_RE = /(^|[\s([{"'])\*([^*\n]+)\*(?=$|[\s.,!?:;)\]}"'])/g;

function repairMacCardSegment(seg) {
  return seg
    .replace(SLACK_CARD_BOLD_RE, "$1")
    .replace(MAC_CARD_STAR_BOLD_RE, "$1$2")
    .replace(SLACK_CARD_FILE_LINK_RE, "$1")
    .replace(SLACK_CARD_WIKI_RE, "$1");
}

function repairMacCardLine(line) {
  let s = line.trim();
  if (!s || SLACK_CARD_HR_RE.test(s)) return "";
  s = s.replace(/^>\s?/, "");
  const hm = SLACK_CARD_HEADING_RE.exec(s);
  const base = hm ? hm[1].trim() : s;
  const out = [];
  let pos = 0;
  const codeRe = /`[^`\n]*`/g;
  let m;
  while ((m = codeRe.exec(base)) !== null) {
    out.push(repairMacCardSegment(base.slice(pos, m.index)));
    out.push(m[0]);
    pos = m.index + m[0].length;
  }
  out.push(repairMacCardSegment(base.slice(pos)));
  return out.join("").replace(/[ \t]+/g, " ").trim();
}

export function repairMacCardQuestion(text) {
  if (typeof text !== "string" || !text) return text;
  const parts = [];
  for (const rawLine of text.split("\n")) {
    const s = rawLine.trim();
    if (s.startsWith("```")) continue;
    const fixed = repairMacCardLine(rawLine);
    if (fixed) parts.push(fixed);
  }
  return parts.join(" ").replace(/[ \t]+/g, " ").trim();
}

const SLACK_BOLD_JOINER = "\u2060";

function isBoldFlankWs(ch) {
  if (!ch) return true;
  const c = ch.charCodeAt(0);
  return (
    c === 0x20 ||
    c === 0x09 ||
    c === 0x0a ||
    c === 0x0d ||
    c === 0x0c ||
    c === 0x0b ||
    c === 0x00a0 ||
    c === 0x3000
  );
}

function isBoldFlankPunct(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  if (
    (c >= 0x21 && c <= 0x2f) ||
    (c >= 0x3a && c <= 0x40) ||
    (c >= 0x5b && c <= 0x60) ||
    (c >= 0x7b && c <= 0x7e)
  ) {
    return true;
  }
  if (c >= 0x2010 && c <= 0x2027) return true;
  if (c >= 0x2030 && c <= 0x205e) return true;
  if (c >= 0x20a0 && c <= 0x20cf) return true;
  if (c >= 0x2190 && c <= 0x27bf) return true;
  if (c >= 0x3001 && c <= 0x303f) return true;
  if (
    (c >= 0xfe30 && c <= 0xfe6f) ||
    (c >= 0xff01 && c <= 0xff0f) ||
    (c >= 0xff1a && c <= 0xff20) ||
    (c >= 0xff3b && c <= 0xff40) ||
    (c >= 0xff5b && c <= 0xff65)
  ) {
    return true;
  }
  if (c === 0x00d7 || c === 0x00f7) return true;
  if (c >= 0x00a1 && c <= 0x00bf) {
    return (
      c !== 0x00aa &&
      c !== 0x00b2 &&
      c !== 0x00b3 &&
      c !== 0x00b5 &&
      c !== 0x00b9 &&
      c !== 0x00ba &&
      c !== 0x00bc &&
      c !== 0x00bd &&
      c !== 0x00be
    );
  }
  return false;
}

function isBoldFlankWord(ch) {
  return Boolean(ch) && !isBoldFlankWs(ch) && !isBoldFlankPunct(ch);
}

const SYS_TAG_OPEN = "<system_message>";
const SYS_TAG_CLOSE = "</system_message>";

function createSysTagEscaper() {
  let buf = "";
  let fixes = 0;

  return {
    push(chunk) {
      if (typeof chunk !== "string" || !chunk) return "";
      if (!buf && chunk.indexOf("<") < 0) return chunk;
      const out = [];
      let i = 0;
      const n = chunk.length;
      while (i < n) {
        if (!buf) {
          const lt = chunk.indexOf("<", i);
          if (lt < 0) {
            out.push(chunk.slice(i));
            break;
          }
          if (lt > i) out.push(chunk.slice(i, lt));
          buf = "<";
          i = lt + 1;
          continue;
        }
        const cand = buf + chunk[i];
        const low = cand.toLowerCase();
        if (low === SYS_TAG_OPEN || low === SYS_TAG_CLOSE) {
          out.push("\u2039" + cand.slice(1, -1) + "\u203a");
          fixes += 1;
          buf = "";
          i += 1;
        } else if (SYS_TAG_OPEN.startsWith(low) || SYS_TAG_CLOSE.startsWith(low)) {
          buf = cand;
          i += 1;
        } else {
          out.push(buf);
          buf = "";
        }
      }
      return out.join("");
    },
    flush() {
      const rest = buf;
      buf = "";
      return rest;
    },
    get fixes() {
      return fixes;
    },
  };
}

function isDeadLinkPrefix(rawUrl) {
  const ltrim = rawUrl.replace(/^[ \t]+/, "");
  if (!ltrim) return true;
  const low = ltrim.toLowerCase();
  if (low.startsWith("file://") || low.startsWith("chrome-extension://")) {
    return !/\s\S/.test(ltrim);
  }
  return "file://".startsWith(low) || "chrome-extension://".startsWith(low);
}

function isCompleteDeadLink(rawUrl) {
  const t = rawUrl.trim();
  const low = t.toLowerCase();
  if (low.startsWith("file://")) return t.length > 7 && !/\s/.test(t);
  if (low.startsWith("chrome-extension://")) return t.length > 19 && !/\s/.test(t);
  return false;
}

function createSlackMarkdownRepairer(opts = {}) {
  const joiner = typeof opts.joiner === "string" && opts.joiner ? opts.joiner : SLACK_BOLD_JOINER;
  let atLineStart = true;
  let leadSpaces = 0;
  let fence = null;
  let pendingFenceCh = "";
  let pendingFenceCount = 0;
  let codeTicks = 0;
  let pendingCodeTicks = 0;
  let inBold = false;
  let prev = "";
  let pendingBackslash = false;
  let pendingStars = 0;
  let pendingHigh = "";
  let linkPhase = 0;
  let linkBuf = "";
  let linkUrl = "";
  let replayingLink = false;
  let boldFixes = 0;
  let fileLinkFixes = 0;

  function replayChars(text, out) {
    const prevReplay = replayingLink;
    replayingLink = true;
    try {
      let i = 0;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
          const next = text.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            stepChar(text.slice(i, i + 2), out);
            i += 2;
            continue;
          }
        }
        stepChar(text[i], out);
        i += 1;
      }
    } finally {
      replayingLink = prevReplay;
    }
  }

  function stepChar(ch, out) {
    if (linkPhase > 0) {
      if (linkPhase === 1) {
        if (!ch || ch === "\n" || ch === "\r" || linkBuf.length >= 160) {
          const saved = linkBuf;
          linkPhase = 0;
          linkBuf = "";
          replayChars(saved, out);
          if (ch) stepChar(ch, out);
          else stepChar("", out);
          return;
        }
        if (ch === "[") {
          const saved = linkBuf;
          linkPhase = 0;
          linkBuf = "";
          replayChars(saved, out);
          stepChar(ch, out);
          return;
        }
        if (ch === "]") {
          if (linkBuf.length === 1) {
            linkPhase = 0;
            linkBuf = "";
            replayChars("[]", out);
            return;
          }
          linkBuf += "]";
          linkPhase = 2;
          return;
        }
        linkBuf += ch;
        return;
      }
      if (linkPhase === 2) {
        if (ch === "(") {
          linkPhase = 3;
          linkUrl = "";
          return;
        }
        const saved = linkBuf;
        linkPhase = 0;
        linkBuf = "";
        replayChars(saved, out);
        if (ch) stepChar(ch, out);
        else stepChar("", out);
        return;
      }
      if (linkPhase === 3) {
        if (ch === ")") {
          const savedLabel = linkBuf.slice(1, -1);
          const savedRaw = linkBuf + "(" + linkUrl + ")";
          const matched = isCompleteDeadLink(linkUrl);
          linkPhase = 0;
          linkBuf = "";
          linkUrl = "";
          if (matched) {
            fileLinkFixes += 1;
            replayChars(savedLabel, out);
          } else {
            replayChars(savedRaw, out);
          }
          return;
        }
        if (!ch || ch === "\n" || ch === "\r" || linkUrl.length >= 512) {
          const saved = linkBuf + "(" + linkUrl;
          linkPhase = 0;
          linkBuf = "";
          linkUrl = "";
          replayChars(saved, out);
          if (ch) stepChar(ch, out);
          else stepChar("", out);
          return;
        }
        linkUrl += ch;
        if (!isDeadLinkPrefix(linkUrl)) {
          const saved = linkBuf + "(" + linkUrl;
          linkPhase = 0;
          linkBuf = "";
          linkUrl = "";
          replayChars(saved, out);
        }
        return;
      }
    }

    if (fence !== null) {
      if (!ch) return;
      out.push(ch);
      if (fence.openingLine) {
        if (ch === "\n") {
          fence.openingLine = false;
          fence.leadSpaces = 0;
          fence.closeCount = 0;
          fence.seenTrailingWs = false;
          fence.lineValid = true;
        }
        return;
      }
      if (ch === "\n") {
        if (fence.lineValid && fence.closeCount >= fence.len) {
          fence = null;
          atLineStart = true;
          leadSpaces = 0;
          prev = "\n";
        } else {
          fence.leadSpaces = 0;
          fence.closeCount = 0;
          fence.seenTrailingWs = false;
          fence.lineValid = true;
        }
        return;
      }
      if (fence.lineValid) {
        if (fence.closeCount === 0 && ch === " " && fence.leadSpaces < 3) {
          fence.leadSpaces += 1;
        } else if (!fence.seenTrailingWs && ch === fence.ch) {
          fence.closeCount += 1;
        } else if (fence.closeCount >= fence.len && (ch === " " || ch === "\t" || ch === "\r")) {
          fence.seenTrailingWs = true;
        } else {
          fence.lineValid = false;
        }
      }
      return;
    }

    if (pendingFenceCount > 0) {
      if (ch === pendingFenceCh) {
        pendingFenceCount += 1;
        return;
      }
      const fch = pendingFenceCh;
      const fcnt = pendingFenceCount;
      pendingFenceCh = "";
      pendingFenceCount = 0;
      if (fcnt >= 3) {
        out.push(fch.repeat(fcnt));
        fence = {
          ch: fch,
          len: fcnt,
          openingLine: true,
          leadSpaces: 0,
          closeCount: 0,
          seenTrailingWs: false,
          lineValid: true,
        };
        inBold = false;
        codeTicks = 0;
        atLineStart = false;
        leadSpaces = 0;
        if (ch) stepChar(ch, out);
        return;
      }
      out.push(fch.repeat(fcnt));
      atLineStart = false;
      leadSpaces = 0;
      if (fch === "`") {
        codeTicks = fcnt;
        prev = "`";
      } else {
        prev = fch;
      }
    }

    if (codeTicks > 0) {
      if (ch === "`") {
        pendingCodeTicks += 1;
        return;
      }
      if (pendingCodeTicks > 0) {
        const run = pendingCodeTicks;
        pendingCodeTicks = 0;
        out.push("`".repeat(run));
        prev = "`";
        if (run === codeTicks) {
          codeTicks = 0;
        }
      }
      if (codeTicks > 0) {
        if (!ch) return;
        out.push(ch);
        if (ch === "\n") {
          if (prev === "\n") {
            codeTicks = 0;
            inBold = false;
            prev = "";
          } else {
            prev = "\n";
          }
          atLineStart = true;
          leadSpaces = 0;
        } else {
          prev = ch;
          atLineStart = false;
          leadSpaces = 0;
        }
        return;
      }
    }

    if (pendingCodeTicks > 0) {
      if (ch === "`") {
        pendingCodeTicks += 1;
        return;
      }
      const run = pendingCodeTicks;
      pendingCodeTicks = 0;
      out.push("`".repeat(run));
      prev = "`";
      atLineStart = false;
      leadSpaces = 0;
      if (!ch) return;
      codeTicks = run;
      stepChar(ch, out);
      return;
    }

    if (pendingBackslash) {
      pendingBackslash = false;
      if (!ch) {
        out.push("\\");
        prev = "\\";
        return;
      }
      out.push("\\" + ch);
      if (ch === "\n") {
        prev = "\n";
        atLineStart = true;
        leadSpaces = 0;
      } else {
        prev = ch;
        atLineStart = false;
        leadSpaces = 0;
      }
      return;
    }

    if (pendingStars > 0) {
      if (ch === "*") {
        pendingStars += 1;
        return;
      }
      const run = pendingStars;
      pendingStars = 0;
      if (run === 2) {
        if (!inBold) {
          if (!isBoldFlankWs(ch)) {
            if (isBoldFlankPunct(ch) && isBoldFlankWord(prev)) {
              out.push("**" + joiner);
              boldFixes += 1;
              prev = joiner;
            } else {
              out.push("**");
              prev = "*";
            }
            inBold = true;
          } else {
            out.push("**");
            prev = "*";
          }
        } else if (!isBoldFlankWs(prev)) {
          if (isBoldFlankPunct(prev) && isBoldFlankWord(ch)) {
            out.push(joiner + "**");
            boldFixes += 1;
          } else {
            out.push("**");
          }
          inBold = false;
          prev = "*";
        } else {
          out.push("**");
          prev = "*";
        }
      } else {
        out.push("*".repeat(run));
        prev = "*";
      }
      atLineStart = false;
      leadSpaces = 0;
    }

    if (!ch) return;
    if (ch === "\n") {
      out.push("\n");
      if (prev === "\n") {
        inBold = false;
        prev = "";
      } else {
        prev = "\n";
      }
      atLineStart = true;
      leadSpaces = 0;
      return;
    }
    if (atLineStart) {
      if (ch === " " && leadSpaces < 3) {
        out.push(" ");
        prev = " ";
        leadSpaces += 1;
        return;
      }
      if ((ch === "`" || ch === "~") && leadSpaces <= 3) {
        pendingFenceCh = ch;
        pendingFenceCount = 1;
        return;
      }
      atLineStart = false;
      leadSpaces = 0;
    }
    if (ch === "\\") {
      pendingBackslash = true;
      return;
    }
    if (ch === "`") {
      pendingCodeTicks = 1;
      return;
    }
    if (ch === "*") {
      pendingStars = 1;
      return;
    }
    if (!replayingLink && ch === "[" && prev !== "!") {
      linkPhase = 1;
      linkBuf = "[";
      return;
    }
    out.push(ch);
    prev = ch;
  }

  return {
    push(chunk) {
      if (typeof chunk !== "string" || !chunk) return "";
      const s = pendingHigh ? pendingHigh + chunk : chunk;
      pendingHigh = "";
      const out = [];
      let i = 0;
      while (i < s.length) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          if (i + 1 >= s.length) {
            pendingHigh = s[i];
            break;
          }
          const next = s.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            stepChar(s.slice(i, i + 2), out);
            i += 2;
            continue;
          }
        }
        stepChar(s[i], out);
        i += 1;
      }
      return out.join("");
    },
    flush() {
      const out = [];
      if (pendingHigh) {
        const hi = pendingHigh;
        pendingHigh = "";
        stepChar(hi, out);
      }
      stepChar("", out);
      return out.join("");
    },
    get boldFixes() {
      return boldFixes;
    },
    get fileLinkFixes() {
      return fileLinkFixes;
    },
  };
}

function parseFenceOpen(line) {
  const noCr = line.endsWith("\r") ? line.slice(0, -1) : line;
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(noCr);
  if (!m) return null;
  const ch = m[1][0];
  if (ch === "`" && m[2].includes("`")) return null;
  return { ch, len: m[1].length };
}

function isFenceClose(line, fence) {
  const noCr = line.endsWith("\r") ? line.slice(0, -1) : line;
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(noCr);
  return Boolean(m && m[1][0] === fence.ch && m[1].length >= fence.len);
}

function hasClosingBacktickRun(str, from, run) {
  let k = from;
  while (k < str.length) {
    if (str[k] === "`") {
      let end = k;
      while (end < str.length && str[end] === "`") end += 1;
      if (end - k === run) return true;
      k = end;
      continue;
    }
    k += 1;
  }
  return false;
}

function parseStandaloneBoldHeader(line) {
  const noCr = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (/ {2,}$/.test(noCr)) return null;
  const trimmedEnd = noCr.replace(/[ \t]+$/, "");
  if (trimmedEnd.length < 5) return null;
  let listIndent = 0;
  let body = "";
  const listMatch = /^( {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+)(.*)$/.exec(trimmedEnd);
  if (listMatch) {
    listIndent = listMatch[1].length;
    body = listMatch[2];
  } else {
    const plainMatch = /^( {0,3})(.*)$/.exec(trimmedEnd);
    if (!plainMatch) return null;
    body = plainMatch[2];
  }
  if (body.length < 5 || !body.startsWith("**") || !body.endsWith("**")) return null;
  if (body.startsWith("***") || body.endsWith("***")) return null;
  const inner = body.slice(2, -2);
  if (!inner || isBoldFlankWs(inner[0]) || isBoldFlankWs(inner[inner.length - 1])) return null;
  let ticks = 0;
  let i = 0;
  while (i < inner.length) {
    const c = inner[i];
    if (ticks > 0) {
      if (c === "`") {
        let j = i;
        while (j < inner.length && inner[j] === "`") j += 1;
        if (j - i === ticks) ticks = 0;
        i = j;
        continue;
      }
      i += 1;
      continue;
    }
    if (c === "\\" && i + 1 < inner.length) {
      i += 2;
      continue;
    }
    if (c === "`") {
      let j = i;
      while (j < inner.length && inner[j] === "`") j += 1;
      const run = j - i;
      if (hasClosingBacktickRun(inner, j, run)) ticks = run;
      i = j;
      continue;
    }
    if (c === "*" && inner[i + 1] === "*") return null;
    i += 1;
  }
  return { listIndent };
}

function classifyThematicBreakPrefix(rest, ch, atEof) {
  let count = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const c = rest[i];
    if (c === ch) {
      count += 1;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") continue;
    if (c === "\n") return count >= 3 ? "keep" : "insert";
    return "insert";
  }
  if (atEof || rest.length >= 24) return count >= 3 ? "keep" : "insert";
  return "wait";
}

function classifyNextLinePrefix(buf, listIndent, atEof) {
  let i = 0;
  while (i < buf.length && (buf[i] === " " || buf[i] === "\t")) i += 1;
  const lead = buf.slice(0, i);
  const rest = buf.slice(i);
  if (!rest) {
    if (atEof || lead.length >= 16) return "keep";
    return "wait";
  }
  if (rest[0] === "\n") return "keep";
  if (rest[0] === "\r") {
    if (rest.length === 1 && !atEof) return "wait";
    return "keep";
  }
  if (listIndent === 0 && (lead.length >= 4 || lead.includes("\t"))) return "keep";
  const first = rest[0];
  if (first === ">") return "keep";
  if (first === "`" || first === "~") {
    if (lead.length <= listIndent + 3) {
      let j = 0;
      while (j < rest.length && rest[j] === first) j += 1;
      if (j >= 3) return "keep";
      if (j === rest.length && !atEof) return "wait";
    }
    return "insert";
  }
  if (first === "#") {
    let j = 0;
    while (j < rest.length && rest[j] === "#") j += 1;
    if (j <= 6) {
      if (j === rest.length) return atEof ? "keep" : "wait";
      const next = rest[j];
      if (next === " " || next === "\t" || next === "\n" || next === "\r") return "keep";
    }
    return "insert";
  }
  if (first === "-" || first === "*" || first === "+") {
    if (rest.length === 1) return atEof ? "insert" : "wait";
    if (rest[1] === " " || rest[1] === "\t") return "keep";
    if (first === "-" || first === "*") return classifyThematicBreakPrefix(rest, first, atEof);
    return "insert";
  }
  if (first === "_") return classifyThematicBreakPrefix(rest, "_", atEof);
  if (first >= "0" && first <= "9") {
    let j = 0;
    while (j < rest.length && rest[j] >= "0" && rest[j] <= "9") j += 1;
    if (j <= 9) {
      if (j === rest.length) return atEof ? "insert" : "wait";
      const sep = rest[j];
      if (sep === "." || sep === ")") {
        if (j + 1 === rest.length) return atEof ? "insert" : "wait";
        const after = rest[j + 1];
        if (after === " " || after === "\t") return "keep";
      }
    }
    return "insert";
  }
  return "insert";
}

function createMacBoldBreakRepairer() {
  let inFence = null;
  let curLine = "";
  let curLineOverflow = false;
  let pendingAfterBold = null;
  let pendingNext = "";
  let pendingHigh = "";
  let boldBreakFixes = 0;

  function emitPending(decision, out) {
    const buf = pendingNext;
    const info = pendingAfterBold;
    pendingAfterBold = null;
    pendingNext = "";
    if (decision === "insert") {
      let leadLen = 0;
      while (leadLen < buf.length && (buf[leadLen] === " " || buf[leadLen] === "\t")) leadLen += 1;
      const pad = info.listIndent > leadLen ? " ".repeat(info.listIndent - leadLen) : "";
      out.push("\n" + pad + buf);
      boldBreakFixes += 1;
    } else {
      out.push(buf);
    }
  }

  function finishLine() {
    if (!curLineOverflow) {
      if (inFence !== null) {
        if (isFenceClose(curLine, inFence)) inFence = null;
      } else {
        const opened = parseFenceOpen(curLine);
        if (opened) {
          inFence = opened;
        } else {
          const boldHeader = parseStandaloneBoldHeader(curLine);
          if (boldHeader) pendingAfterBold = boldHeader;
        }
      }
    }
    curLine = "";
    curLineOverflow = false;
  }

  function stepChar(ch, out) {
    if (!ch) {
      if (pendingAfterBold !== null) {
        const decision = classifyNextLinePrefix(pendingNext, pendingAfterBold.listIndent, true);
        emitPending(decision, out);
      }
      return;
    }
    if (pendingAfterBold !== null) {
      pendingNext += ch;
      const decision = classifyNextLinePrefix(pendingNext, pendingAfterBold.listIndent, false);
      if (decision !== "wait") emitPending(decision, out);
    } else {
      out.push(ch);
    }
    if (ch === "\n") {
      finishLine();
    } else if (!curLineOverflow) {
      if (curLine.length < 320) curLine += ch;
      else curLineOverflow = true;
    }
  }

  return {
    push(chunk) {
      if (typeof chunk !== "string" || !chunk) return "";
      const s = pendingHigh ? pendingHigh + chunk : chunk;
      pendingHigh = "";
      const out = [];
      let i = 0;
      while (i < s.length) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          if (i + 1 >= s.length) {
            pendingHigh = s[i];
            break;
          }
          const next = s.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            stepChar(s.slice(i, i + 2), out);
            i += 2;
            continue;
          }
        }
        stepChar(s[i], out);
        i += 1;
      }
      return out.join("");
    },
    flush() {
      const out = [];
      if (pendingHigh) {
        const hi = pendingHigh;
        pendingHigh = "";
        stepChar(hi, out);
      }
      stepChar("", out);
      return out.join("");
    },
    get boldBreakFixes() {
      return boldBreakFixes;
    },
  };
}

export function createRenderRepairer(opts = {}) {
  const isSlack = Boolean(opts.isSlack);
  const md = isSlack ? createSlackMarkdownRepairer(opts) : null;
  const mac = isSlack ? null : createMacBoldBreakRepairer();
  const sys = createSysTagEscaper();

  return {
    push(chunk) {
      if (typeof chunk !== "string" || !chunk) return "";
      const mid = md ? md.push(chunk) : mac ? mac.push(chunk) : chunk;
      return mid ? sys.push(mid) : "";
    },
    flush() {
      const mTail = md ? md.flush() : mac ? mac.flush() : "";
      const sMid = mTail ? sys.push(mTail) : "";
      const sTail = sys.flush();
      return sMid + sTail;
    },
    get counts() {
      return {
        bold: md ? md.boldFixes : 0,
        fileLink: md ? md.fileLinkFixes : 0,
        boldBreak: mac ? mac.boldBreakFixes : 0,
        sysTag: sys.fixes,
      };
    },
    get fixes() {
      return (md ? md.boldFixes + md.fileLinkFixes : 0) + (mac ? mac.boldBreakFixes : 0) + sys.fixes;
    },
  };
}

export function repairRenderText(text, opts = {}) {
  if (typeof text !== "string" || !text) {
    return { text, fixes: 0, counts: { bold: 0, fileLink: 0, boldBreak: 0, sysTag: 0 } };
  }
  const isSlack = Boolean(opts.isSlack);
  if (!isSlack && text.indexOf("<") < 0 && (text.indexOf("**") < 0 || text.indexOf("\n") < 0)) {
    return { text, fixes: 0, counts: { bold: 0, fileLink: 0, boldBreak: 0, sysTag: 0 } };
  }
  if (isSlack && text.indexOf("**") < 0 && text.indexOf("[") < 0 && text.indexOf("<") < 0) {
    return { text, fixes: 0, counts: { bold: 0, fileLink: 0, boldBreak: 0, sysTag: 0 } };
  }
  const rep = createRenderRepairer(opts);
  const out = rep.push(text) + rep.flush();
  return { text: out, fixes: rep.fixes, counts: rep.counts };
}

function formatRenderLog(counts) {
  const parts = [];
  if (counts.bold > 0) parts.push(`bold=${counts.bold}`);
  if (counts.fileLink > 0) parts.push(`fileLink=${counts.fileLink}`);
  if (counts.boldBreak > 0) parts.push(`boldBreak=${counts.boldBreak}`);
  if (counts.sysTag > 0) parts.push(`sysTag=${counts.sysTag}`);
  return parts.length ? `renderGuard(${parts.join(",")})` : "";
}

const BASH_ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const BASH_SLEEP_NUM_RE = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/i;
const BASH_PREFIX_KW = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "time", "nohup", "exec", "command", "builtin"]);
const BASH_GUARD_MSGS = {
  asideUsage:
    "[tool-guard] aside usage CLI does not exist. Open Aside Settings (Billing) or run magpie quota.",
  longSleep:
    "[tool-guard] Blocked: do not block parent bash with long sleep or polling loops. Background the job and reply first (or pass ALLOW_SLEEP=1 only when required).",
};

function shSingleQuote(s) {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function unquoteShellWord(w) {
  let out = "";
  let i = 0;
  while (i < w.length) {
    const ch = w[i];
    if (ch === "'") {
      i++;
      while (i < w.length && w[i] !== "'") out += w[i++];
      if (i < w.length) i++;
    } else if (ch === '"') {
      i++;
      while (i < w.length && w[i] !== '"') {
        if (w[i] === "\\" && i + 1 < w.length) {
          out += w[i + 1];
          i += 2;
        } else {
          out += w[i++];
        }
      }
      if (i < w.length) i++;
    } else if (ch === "\\" && i + 1 < w.length) {
      out += w[i + 1];
      i += 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function shellBaseName(word) {
  const s = unquoteShellWord(word);
  const slash = s.lastIndexOf("/");
  return slash >= 0 ? s.slice(slash + 1) : s;
}

function parseSleepSeconds(tok) {
  const m = BASH_SLEEP_NUM_RE.exec(unquoteShellWord(tok || ""));
  if (!m) return NaN;
  const n = Number(m[1]);
  const unit = (m[2] || "s").toLowerCase();
  if (unit === "m") return n * 60;
  if (unit === "h") return n * 3600;
  if (unit === "d") return n * 86400;
  return n;
}

function scanBashCommands(src) {
  if (typeof src !== "string" || !src) return [];
  const tokens = [];
  const n = src.length;
  let i = 0;
  const pendingHeredocs = [];

  const consumeHeredocs = () => {
    while (pendingHeredocs.length > 0 && i < n) {
      const hd = pendingHeredocs.shift();
      while (i < n) {
        let nl = src.indexOf("\n", i);
        if (nl < 0) nl = n;
        let line = src.slice(i, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        i = nl < n ? nl + 1 : n;
        if (hd.stripTabs) {
          let k = 0;
          while (k < line.length && line[k] === "\t") k++;
          line = line.slice(k);
        }
        if (line === hd.delim) break;
      }
    }
  };

  while (i < n) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "\n") {
      tokens.push({ type: "sep", val: "\n" });
      i++;
      if (pendingHeredocs.length > 0) consumeHeredocs();
      continue;
    }
    if (ch === "#") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "`") {
      if ((ch === "&" || ch === "|") && i + 1 < n && src[i + 1] === ch) {
        tokens.push({ type: "sep", val: ch + ch });
        i += 2;
      } else {
        tokens.push({ type: "sep", val: ch });
        i++;
      }
      continue;
    }
    if (ch === "$" && i + 1 < n && src[i + 1] === "(") {
      tokens.push({ type: "sep", val: "$(" });
      i += 2;
      continue;
    }
    if (ch === "<" && i + 1 < n && src[i + 1] === "<") {
      if (i + 2 < n && src[i + 2] === "<") {
        tokens.push({ type: "op", val: "<<<" });
        i += 3;
        continue;
      }
      i += 2;
      let stripTabs = false;
      if (i < n && src[i] === "-") {
        stripTabs = true;
        i++;
      }
      while (i < n && (src[i] === " " || src[i] === "\t")) i++;
      let rawDelim = "";
      while (i < n) {
        const c = src[i];
        if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || c === "<" || c === ">") break;
        if (c === "'" || c === '"') {
          const q = c;
          rawDelim += c;
          i++;
          while (i < n && src[i] !== q) {
            if (q === '"' && src[i] === "\\" && i + 1 < n) {
              rawDelim += src[i] + src[i + 1];
              i += 2;
            } else {
              rawDelim += src[i++];
            }
          }
          if (i < n) rawDelim += src[i++];
        } else if (c === "\\" && i + 1 < n) {
          rawDelim += src[i] + src[i + 1];
          i += 2;
        } else {
          rawDelim += c;
          i++;
        }
      }
      const delim = unquoteShellWord(rawDelim);
      if (delim) pendingHeredocs.push({ delim, stripTabs });
      tokens.push({ type: "op", val: "<<" });
      continue;
    }
    if (ch === "<" || ch === ">") {
      if (i + 1 < n && (src[i + 1] === ">" || src[i + 1] === "&")) {
        tokens.push({ type: "op", val: ch + src[i + 1] });
        i += 2;
      } else {
        tokens.push({ type: "op", val: ch });
        i++;
      }
      continue;
    }
    let word = "";
    while (i < n) {
      const c = src[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || c === "<" || c === ">" || c === "`") break;
      if (c === "$" && i + 1 < n && src[i + 1] === "(") break;
      if (c === "'") {
        word += c;
        i++;
        while (i < n && src[i] !== "'") word += src[i++];
        if (i < n) word += src[i++];
      } else if (c === '"') {
        word += c;
        i++;
        while (i < n && src[i] !== '"') {
          if (src[i] === "\\" && i + 1 < n) {
            word += src[i] + src[i + 1];
            i += 2;
          } else {
            word += src[i++];
          }
        }
        if (i < n) word += src[i++];
      } else if (c === "\\" && i + 1 < n) {
        if (src[i + 1] === "\n") {
          i += 2;
        } else {
          word += src[i] + src[i + 1];
          i += 2;
        }
      } else {
        word += c;
        i++;
      }
    }
    if (word) tokens.push({ type: "word", val: word });
  }

  const cmds = [];
  const exportedEnvs = Object.create(null);
  const loopStack = [];
  let atCmdPos = true;
  let cur = null;
  let cmdEnvs = Object.create(null);
  let skipNextRedirTarget = false;
  let inEnvPrefix = false;
  let skipEnvFlagArg = false;
  let inSudoPrefix = false;
  let skipSudoFlagArg = false;

  const flushCmd = () => {
    if (!cur) return;
    if (cur.cmd === "export") {
      for (const a of cur.args) {
        const m = BASH_ENV_ASSIGN_RE.exec(a);
        if (m) exportedEnvs[m[1]] = unquoteShellWord(m[2]);
      }
    }
    cmds.push(cur);
    cur = null;
  };

  for (const tok of tokens) {
    if (tok.type === "sep") {
      flushCmd();
      atCmdPos = true;
      cmdEnvs = Object.create(null);
      skipNextRedirTarget = false;
      inEnvPrefix = false;
      skipEnvFlagArg = false;
      inSudoPrefix = false;
      skipSudoFlagArg = false;
      continue;
    }
    if (tok.type === "op") {
      skipNextRedirTarget = tok.val !== "<<" && tok.val !== ">&" && tok.val !== "<&";
      continue;
    }
    if (skipNextRedirTarget) {
      skipNextRedirTarget = false;
      continue;
    }
    const w = tok.val;
    if (atCmdPos) {
      if (skipEnvFlagArg) {
        skipEnvFlagArg = false;
        continue;
      }
      if (inEnvPrefix) {
        if (w === "-u" || w === "--unset") {
          skipEnvFlagArg = true;
          continue;
        }
        if (w === "-i" || w === "-0" || w === "--") continue;
        const em = BASH_ENV_ASSIGN_RE.exec(w);
        if (em) {
          cmdEnvs[em[1]] = unquoteShellWord(em[2]);
          continue;
        }
        inEnvPrefix = false;
      }
      if (skipSudoFlagArg) {
        skipSudoFlagArg = false;
        continue;
      }
      if (inSudoPrefix) {
        if (w === "-u" || w === "-g" || w === "-p" || w === "-C") {
          skipSudoFlagArg = true;
          continue;
        }
        if (w.startsWith("-") && w.length > 1) continue;
        inSudoPrefix = false;
      }

      const plain = unquoteShellWord(w);
      if (plain === "while" || plain === "until") {
        loopStack.push("while");
        continue;
      }
      if (plain === "for" || plain === "select") {
        loopStack.push("for");
        atCmdPos = false;
        continue;
      }
      if (plain === "done") {
        if (loopStack.length > 0) loopStack.pop();
        continue;
      }
      if (plain === "fi" || plain === "esac") continue;
      if (BASH_PREFIX_KW.has(plain)) continue;
      if (plain === "env") {
        inEnvPrefix = true;
        continue;
      }
      if (plain === "sudo") {
        inSudoPrefix = true;
        continue;
      }
      const am = BASH_ENV_ASSIGN_RE.exec(w);
      if (am) {
        cmdEnvs[am[1]] = unquoteShellWord(am[2]);
        continue;
      }

      const mergedEnvs = Object.assign(Object.create(null), exportedEnvs, cmdEnvs);
      cur = {
        cmd: shellBaseName(w),
        rawCmd: w,
        args: [],
        envs: mergedEnvs,
        inWhile: loopStack.includes("while"),
      };
      atCmdPos = false;
      cmdEnvs = Object.create(null);
    } else if (cur) {
      cur.args.push(w);
    }
  }
  flushCmd();
  return cmds;
}

function matchExtraBashGuards(c, extraBashGuards) {
  if (!Array.isArray(extraBashGuards) || extraBashGuards.length === 0) return null;
  for (const g of extraBashGuards) {
    if (!isObj(g)) continue;
    const id = typeof g.id === "string" && g.id.trim() ? g.id.trim() : "";
    const msg = typeof g.message === "string" && g.message.trim() ? g.message.trim() : "";
    if (!id || !msg) continue;
    const cmdList = Array.isArray(g.cmds) ? g.cmds : typeof g.cmds === "string" ? [g.cmds] : [];
    if (!cmdList.includes(c.cmd)) continue;
    if (Array.isArray(g.subcmds) && g.subcmds.length > 0) {
      const sub = unquoteShellWord(c.args[0] || "");
      if (!g.subcmds.includes(sub)) continue;
    }
    if (typeof g.envBypass === "string" && g.envBypass && c.envs[g.envBypass] === "1") {
      continue;
    }
    return { fix: `bash.${id}`, message: msg };
  }
  return null;
}

export function checkBashGuardrail(command, extraBashGuards) {
  if (typeof command !== "string" || !command.trim()) return null;
  if ((!Array.isArray(extraBashGuards) || !extraBashGuards.length) && !/aside|sleep|['"\\]/.test(command)) return null;
  const cmds = scanBashCommands(command);
  for (const c of cmds) {
    if (c.cmd === "aside") {
      const sub = unquoteShellWord(c.args[0] || "");
      if (sub === "usage") {
        return { fix: "bash.asideUsageDead", message: BASH_GUARD_MSGS.asideUsage };
      }
    }
    if (c.cmd === "sleep" && c.envs.ALLOW_SLEEP !== "1") {
      const secs = parseSleepSeconds(c.args[0]);
      if (c.inWhile || (!Number.isNaN(secs) && secs >= 30)) {
        return { fix: "bash.longSleepBlocked", message: BASH_GUARD_MSGS.longSleep };
      }
    }
    const extra = matchExtraBashGuards(c, extraBashGuards);
    if (extra) return extra;
  }
  return null;
}

const BLOCKED_READ_SENTINEL = "/nonexistent/blocked-by-caller-policy";

export function repairToolCall(name, raw, opts = {}) {
  const same = { arguments: raw, fixes: [] };
  if (typeof raw !== "string" || raw.length === 0) return same;
  const lowerName = typeof name === "string" ? name.toLowerCase() : "";
  const isReadTool = lowerName === "read_file" || lowerName === "view_file";
  if (
    name !== "bash" &&
    name !== "write_todos" &&
    name !== "repl" &&
    name !== "ask_user_question" &&
    !isReadTool
  ) {
    return same;
  }
  let args;
  try {
    args = JSON.parse(raw);
  } catch {
    return same;
  }
  if (!isObj(args) || Array.isArray(args)) return same;
  const fixes = [];
  if (isReadTool) {
    const denyReadPaths = opts?.callerPolicy?.policy?.denyReadPaths;
    if (Array.isArray(denyReadPaths) && denyReadPaths.length > 0) {
      let readBlocked = false;
      if (typeof args.path === "string" && isReadPathBlocked(args.path, denyReadPaths)) {
        args.path = BLOCKED_READ_SENTINEL;
        readBlocked = true;
      }
      if (typeof args.Path === "string" && isReadPathBlocked(args.Path, denyReadPaths)) {
        args.Path = BLOCKED_READ_SENTINEL;
        readBlocked = true;
      }
      if (readBlocked) fixes.push("callerReadBlocked");
    }
  } else if (name === "ask_user_question") {
    if (!Array.isArray(args.questions)) return same;
    let cardChanged = false;
    let macCardChanged = false;
    let btnChanged = false;
    for (const q of args.questions) {
      if (!isObj(q)) continue;
      if (opts?.isSlack && typeof q.question === "string") {
        const hasHeader = typeof q.header === "string" && q.header.trim().length > 0;
        const fixed = repairSlackCardQuestion(q.question, { hasHeader });
        if (fixed !== q.question) {
          q.question = fixed;
          cardChanged = true;
        }
      } else if (opts?.isSlack === false && typeof q.question === "string") {
        const fixed = repairMacCardQuestion(q.question);
        if (fixed !== q.question) {
          q.question = fixed;
          macCardChanged = true;
        }
      }
      if (Array.isArray(q.options)) {
        for (const opt of q.options) {
          if (!isObj(opt) || typeof opt.label !== "string") continue;
          const m = NUMBERED_APPROVAL_BTN_RE.exec(opt.label);
          if (m) {
            const canonical = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
            if (opt.label !== canonical) {
              opt.label = canonical;
              btnChanged = true;
            }
          }
        }
      }
    }
    if (cardChanged) fixes.push("ask_user_question.slackMrkdwn");
    if (macCardChanged) fixes.push("ask_user_question.macInline");
    if (btnChanged) fixes.push("ask_user_question.buttonChrome");
  } else if (name === "bash") {
    if (typeof args.title !== "string" || args.title.trim() === "") {
      args.title = bashTitle(args.command);
      fixes.push("bash.title");
    }
    const baseGuards = Array.isArray(opts?.extraBashGuards) ? opts.extraBashGuards : [];
    const callerGuards = Array.isArray(opts?.callerPolicy?.policy?.extraBashGuards)
      ? opts.callerPolicy.policy.extraBashGuards
      : [];
    const mergedGuards = callerGuards.length > 0 ? baseGuards.concat(callerGuards) : opts?.extraBashGuards;
    const blocked = checkBashGuardrail(args.command, mergedGuards);
    if (blocked) {
      args.command = `printf '%s\\n' ${shSingleQuote(blocked.message)} >&2; exit 2`;
      fixes.push(blocked.fix);
    }
  } else if (name === "write_todos") {
    if (typeof args.merge !== "boolean" && Array.isArray(args.todos)) {
      args.merge = true;
      fixes.push("write_todos.merge");
    }
  } else if (typeof args.code === "string") {
    let code = args.code;
    const a = stripSessionDatePrefix(code);
    if (a !== code) {
      code = a;
      fixes.push("repl.sessionDate");
    }
    const b = rewriteTopLevelConstLet(code);
    if (b !== code) {
      code = b;
      fixes.push("repl.constLet");
    }
    const c = rewriteReplScreenshots(code, opts?.shotHelperPath);
    if (c !== code) {
      code = c;
      fixes.push("repl.screenshot");
    }
    if (fixes.length) args.code = code;
  }
  if (fixes.length === 0) return same;
  return { arguments: JSON.stringify(args), fixes };
}

function accumulate(buf, tcs) {
  for (const tc of tcs) {
    if (!isObj(tc)) continue;
    let idx = Number.isInteger(tc.index) ? tc.index : -1;
    if (idx < 0) {
      const keys = Object.keys(buf);
      idx = keys.length === 0 ? 0 : tc.id && buf[keys[keys.length - 1]].id ? keys.length : Number(keys[keys.length - 1]);
    }
    let e = buf[idx];
    if (!e) e = buf[idx] = { index: idx, id: "", type: "function", function: { name: "", arguments: "" } };
    if (typeof tc.id === "string" && tc.id) e.id = tc.id;
    if (typeof tc.type === "string" && tc.type) e.type = tc.type;
    const f = tc.function;
    if (isObj(f)) {
      if (typeof f.name === "string" && f.name && f.name !== e.function.name) e.function.name += f.name;
      if (typeof f.arguments === "string") e.function.arguments += f.arguments;
    }
  }
}

function heldCalls(buf) {
  return Object.keys(buf)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => buf[k]);
}

function repairHeld(calls, fixed, opts) {
  return calls.map((c) => {
    let args = c.function.arguments;
    try {
      const r = repairToolCall(c.function.name, args, opts);
      if (r.fixes.length) {
        args = r.arguments;
        for (const f of r.fixes) fixed.push(f);
      }
    } catch {}
    return { index: c.index, id: c.id, type: "function", function: { name: c.function.name, arguments: args } };
  });
}

function buildRepairOpts(ctx) {
  const baseGuards = Array.isArray(ctx?.options?.extraBashGuards) ? ctx.options.extraBashGuards : [];
  const callerPolicy = isObj(ctx?.state?.callerPolicy) ? ctx.state.callerPolicy : null;
  const callerGuards = Array.isArray(callerPolicy?.policy?.extraBashGuards)
    ? callerPolicy.policy.extraBashGuards
    : [];
  const extraBashGuards = callerGuards.length > 0 ? baseGuards.concat(callerGuards) : ctx?.options?.extraBashGuards;
  return {
    isSlack: Boolean(ctx?.state?.isSlack),
    shotHelperPath: ctx?.options?.shotHelperPath,
    extraBashGuards,
    callerPolicy,
  };
}

function onEventInner(ev, ctx) {
  if (!eligible(ctx) || !chatProtocol(ctx)) return undefined;
  const wantArgs = on(ctx, "repairArgs");
  const wantRender = ctx?.options?.renderGuard === true;
  if (!wantArgs && !wantRender) return undefined;
  const ch = ev?.choices?.[0];
  if (!isObj(ch)) return undefined;
  const state = ctx.state;
  if (!isObj(state)) return undefined;
  const delta = isObj(ch.delta) ? ch.delta : null;
  const tcs = wantArgs && delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0 ? delta.tool_calls : null;
  const finished = ch.finish_reason !== null && ch.finish_reason !== undefined;
  let mutated = false;

  if (wantRender) {
    const hasContent = delta && typeof delta.content === "string" && delta.content.length > 0;
    if (hasContent) {
      if (!state.renderGuard) state.renderGuard = createRenderRepairer({ isSlack: Boolean(state.isSlack) });
      const repaired = state.renderGuard.push(delta.content);
      if (repaired !== delta.content) {
        delta.content = repaired;
        mutated = true;
      }
    }
    if (finished && state.renderGuard) {
      const tail = state.renderGuard.flush();
      const logLabel = formatRenderLog(state.renderGuard.counts);
      state.renderGuard = null;
      if (tail) {
        ch.delta = delta || {};
        ch.delta.content = (typeof ch.delta.content === "string" ? ch.delta.content : "") + tail;
        mutated = true;
      }
      if (logLabel) {
        console.log(`tool-guard: ${str(ctx.session).trim()} repair ${logLabel}`);
      }
    }
  }

  if (tcs) {
    if (!isObj(state.tcBuf)) state.tcBuf = {};
    accumulate(state.tcBuf, tcs);
  }

  if (!finished) {
    if (tcs) {
      const other = Object.keys(delta).some((k) => k !== "tool_calls" && delta[k] !== null && delta[k] !== undefined && delta[k] !== "");
      if (!other) return null;
      delete delta.tool_calls;
      return ev;
    }
    if (mutated) {
      if (delta && delta.content === "") {
        const other = Object.keys(delta).some((k) => k !== "content" && delta[k] !== null && delta[k] !== undefined && delta[k] !== "");
        if (!other) return null;
        delete delta.content;
      }
      return ev;
    }
    return undefined;
  }

  if (wantArgs) {
    const buf = state.tcBuf;
    if (isObj(buf) && Object.keys(buf).length > 0) {
      const calls = heldCalls(buf);
      state.tcBuf = {};
      const fixed = [];
      const out = repairHeld(calls, fixed, buildRepairOpts(ctx));
      ch.delta = ch.delta || delta || {};
      ch.delta.tool_calls = out;
      if (fixed.length) console.log(`tool-guard: ${str(ctx.session).trim()} repair ${fixed.join(",")}`);
      mutated = true;
    }
  }
  return mutated ? ev : undefined;
}

export function onEvent(ev, ctx) {
  try {
    return onEventInner(ev, ctx);
  } catch {
    return undefined;
  }
}

export function onResponse(body, ctx) {
  if (!eligible(ctx) || !chatProtocol(ctx)) return undefined;
  const wantArgs = on(ctx, "repairArgs");
  const wantRender = ctx?.options?.renderGuard === true;
  if (!wantArgs && !wantRender) return undefined;
  try {
    if (!Array.isArray(body?.choices)) return undefined;
    const fixed = [];
    const baseOpts = wantArgs ? buildRepairOpts(ctx) : null;
    const isSlack = Boolean(ctx?.state?.isSlack);
    for (const ch of body.choices) {
      if (wantRender && typeof ch?.message?.content === "string") {
        const rr = repairRenderText(ch.message.content, { isSlack });
        if (rr.fixes > 0) {
          ch.message.content = rr.text;
          fixed.push(formatRenderLog(rr.counts));
        }
      }
      if (!wantArgs) continue;
      const tcs = ch?.message?.tool_calls;
      if (!Array.isArray(tcs)) continue;
      for (const tc of tcs) {
        const f = tc?.function;
        if (!isObj(f) || typeof f.arguments !== "string") continue;
        const r = repairToolCall(str(f.name), f.arguments, baseOpts);
        if (r.fixes.length) {
          f.arguments = r.arguments;
          for (const x of r.fixes) fixed.push(x);
        }
      }
    }
    if (fixed.length === 0) return undefined;
    console.log(`tool-guard: ${str(ctx.session).trim()} repair ${fixed.join(",")}`);
    return body;
  } catch {
    return undefined;
  }
}

const TOOL_NOTES = {
  repl: "[Pitfalls] chrome.tabs.remove and chrome.windows.create are blocked (use closeTab). page.url() is a function. Verify Array.isArray before .slice().",
  read_file:
    "[Pitfall] Check the total line count from the previous truncation footer before passing offset; never pass an offset beyond EOF.",
  bash: "[Pitfalls] Use heredoc (python3 - <<'PY') for multi-line scripts. Append '|| true' to grep/rg when 0 matches is expected.",
  ask_user_question:
    "[Card] Use unnumbered English action pairs for approvals (e.g. Confirm / Hold, Send / Don't send; never Submit / Cancel, which duplicate Mac footer chrome; no filler buttons).",
};

const SLACK_TOOL_NOTES = {
  ask_user_question:
    "[Slack Card] Keep questions concise so buttons stay visible on one screen, and never open line 1 with a standalone bold heading under header.",
};

const MAC_TOOL_NOTES = {
  ask_user_question:
    "[Mac Card] Put context and exact drafts in the main reply above (markdown or draft-preview); keep card question to one short line naming the target, with no line breaks or duplicated draft body.",
};

export function hardenToolDefs(tools, customNotes, opts) {
  if (!Array.isArray(tools)) return false;
  const notes = Object.assign({}, TOOL_NOTES);
  if (isObj(customNotes)) {
    for (const key of Object.keys(customNotes)) {
      const val = customNotes[key];
      if (typeof val === "string" && val.trim()) notes[key] = val;
    }
  }
  const surfaceNotes = opts?.isSlack === true
    ? Object.assign({}, SLACK_TOOL_NOTES)
    : opts?.isSlack === false
      ? Object.assign({}, MAC_TOOL_NOTES)
      : null;
  const customSurface = opts?.isSlack === true
    ? opts?.slackToolNotes
    : opts?.isSlack === false
      ? opts?.macToolNotes
      : null;
  if (surfaceNotes && isObj(customSurface)) {
    for (const key of Object.keys(customSurface)) {
      const val = customSurface[key];
      if (typeof val === "string" && val.trim()) surfaceNotes[key] = val;
    }
  }
  let changed = false;
  for (const t of tools) {
    if (!isObj(t)) continue;
    const holder = isObj(t.function) ? t.function : t;
    const extras = [];
    if (Object.prototype.hasOwnProperty.call(notes, holder.name) && notes[holder.name]) {
      extras.push(notes[holder.name]);
    }
    if (surfaceNotes && Object.prototype.hasOwnProperty.call(surfaceNotes, holder.name) && surfaceNotes[holder.name]) {
      extras.push(surfaceNotes[holder.name]);
    }
    for (const note of extras) {
      const d = holder.description;
      if (typeof d === "string" && (d.endsWith(note) || d.includes(note))) continue;
      holder.description = typeof d === "string" && d !== "" ? `${d}\n${note}` : note;
      changed = true;
    }
  }
  return changed;
}

const GATES = [
  {
    id: "readonly-subagent-bash",
    tool: "bash",
    needles: ["Read-only subagents may only run inspection commands."],
    exact: true,
    line: "- [readonly-subagent-bash] read-only subagent bash blocks redirections/heredocs, chaining (&&, ||, ;), and writes (use one plain read command or read_file)",
  },
  {
    id: "chrome-blocked",
    tool: "repl",
    needles: ["chrome.tabs.remove is unavailable", "chrome.windows.create is unavailable"],
    line: "- [chrome-blocked] chrome.tabs.remove / chrome.windows.create blocked in REPL (use closeTab)",
  },
  {
    id: "repl-tabs-closed",
    tool: "repl",
    firstLine: true,
    needles: ["Every tab of this session has closed"],
    line: "- [repl-tabs-closed] previous page handle is dead after tabs closed; call listBrowserTabs() + attachBrowserTab(id) or openTab(url) before reusing page",
  },
  {
    id: "repl-slice-undefined",
    tool: "repl",
    firstLine: true,
    needles: ["cannot read property 'slice' of undefined", "Cannot read properties of undefined (reading 'slice')"],
    line: "- [repl-slice-undefined] check the returned value (Array.isArray(x) or typeof x === 'string') before calling .slice(); snapshot() returns { tree, diff }, not a string",
  },
];
const GATE_TOOLS = new Set(GATES.map((g) => g.tool));
const UNTRUSTED_OPEN_RE = /^<untrusted_tool_output_([0-9a-f]{12})>/;

function stripUntrustedFence(text) {
  const t = text.trim();
  const m = UNTRUSTED_OPEN_RE.exec(t);
  if (!m) return t;
  const closeTag = `</untrusted_tool_output_${m[1]}>`;
  if (!t.endsWith(closeTag)) return t;
  return t.slice(m[0].length, t.length - closeTag.length).trim();
}

function resultsOf(m, names) {
  if (m?.role === "tool") {
    const id = str(m.tool_call_id);
    return [{ id, name: names.get(id) || str(m.name), text: null, content: m.content }];
  }
  if (m?.role === "user" && Array.isArray(m.content) && m.content.some((b) => b?.type === "tool_result")) {
    const out = [];
    for (const b of m.content) {
      if (b?.type !== "tool_result") continue;
      const id = str(b.tool_use_id);
      out.push({ id, name: names.get(id) || "", text: null, content: b.content });
    }
    return out;
  }
  return null;
}

function noteCalls(m, names) {
  if (Array.isArray(m?.tool_calls)) {
    for (const tc of m.tool_calls) if (typeof tc?.id === "string") names.set(tc.id, str(tc?.function?.name));
  }
  if (Array.isArray(m?.content)) {
    for (const b of m.content) if (b?.type === "tool_use" && typeof b.id === "string") names.set(b.id, str(b.name));
  }
}

function gateMatches(g, target) {
  if (g.exact) {
    return g.needles.some((x) => target === x);
  }
  if (g.all) return g.needles.every((x) => target.includes(x));
  return g.needles.some((x) => target.includes(x));
}

function errorPlan(msgs) {
  const names = new Map();
  const seen = new Set();
  const plan = new Map();
  let i = 0;
  while (i < msgs.length && seen.size < GATES.length) {
    const m = msgs[i];
    if (m?.role === "assistant") {
      noteCalls(m, names);
      i++;
      continue;
    }
    let rs = resultsOf(m, names);
    if (rs === null) {
      i++;
      continue;
    }
    let j = i;
    const hits = [];
    while (j < msgs.length) {
      if (j > i) rs = resultsOf(msgs[j], names);
      if (rs === null) break;
      for (const r of rs) {
        if (!GATE_TOOLS.has(r.name)) continue;
        let text = null;
        let firstLine;
        for (const g of GATES) {
          if (g.tool !== r.name || seen.has(g.id)) continue;
          if (text === null) text = stripUntrustedFence(textOf(r.content));
          if (g.firstLine && firstLine === undefined) {
            const end = text.indexOf("\n");
            firstLine = end < 0 ? text : text.slice(0, end > 0 && text[end - 1] === "\r" ? end - 1 : end);
          }
          if (gateMatches(g, g.firstLine ? firstLine : text)) {
            seen.add(g.id);
            hits.push(g.id);
          }
        }
      }
      j++;
    }
    if (hits.length) plan.set(j, hits);
    i = j;
  }
  return plan;
}

export function applyErrorGate(body) {
  const msgs = body?.messages;
  if (!Array.isArray(msgs)) return null;
  const plan = errorPlan(msgs);
  if (plan.size === 0) return null;
  const out = [];
  for (let i = 0; i <= msgs.length; i++) {
    const ids = plan.get(i);
    if (ids) {
      const lines = GATES.filter((g) => ids.includes(g.id)).map((g) => g.line);
      out.push({ role: "user", content: `<system_message>\nTool guard:\n${lines.join("\n")}\n</system_message>` });
    }
    if (i < msgs.length) out.push(msgs[i]);
  }
  body.messages = out;
  return plan.get(msgs.length) || [];
}

const CALLER_WRAPPER_PREFIX_RE =
  /^(?:\s*(?:<system_message>[\s\S]*?<\/system_message>|<system-reminder>[\s\S]*?<\/system-reminder>))*\s*/i;
const CALLER_TAG_RE = /^\[([a-zA-Z0-9_-]{1,32})\]/;
const PROMPT_TAG_RE = /<prompt\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)\s*>|<\/prompt\s*>/gi;
const PROMPT_ATTR_RE = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function extractPromptPath(attrs) {
  if (typeof attrs !== "string" || !attrs) return null;
  PROMPT_ATTR_RE.lastIndex = 0;
  let m;
  while ((m = PROMPT_ATTR_RE.exec(attrs)) !== null) {
    if (m[1].toLowerCase() === "path") {
      return m[2] !== undefined ? m[2] : m[3];
    }
  }
  return null;
}

function isTextBlockObj(b) {
  return isObj(b) && (b.type === undefined || b.type === "text" || b.type === "input_text");
}

function extractCallerUserText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const b of content) {
    if (typeof b === "string") parts.push(b);
    else if (isTextBlockObj(b)) {
      if (typeof b.text === "string") parts.push(b.text);
      else if (typeof b.content === "string") parts.push(b.content);
    }
  }
  return parts.join("\n");
}

export function detectCallerTag(msgs) {
  if (!Array.isArray(msgs)) return null;
  for (const m of msgs) {
    if (m?.role !== "user") continue;
    if (Array.isArray(m.content) && m.content.length > 0 && m.content.every((b) => b?.type === "tool_result")) {
      continue;
    }
    const raw = extractCallerUserText(m.content);
    if (!raw || !raw.trim()) continue;
    const stripped = raw.replace(CALLER_WRAPPER_PREFIX_RE, "").trim();
    if (!stripped) continue;
    const match = CALLER_TAG_RE.exec(stripped);
    return match ? match[1].toLowerCase() : null;
  }
  return null;
}

function resolveCallerPolicy(callerPolicies, tag) {
  if (!isObj(callerPolicies) || Array.isArray(callerPolicies) || typeof tag !== "string" || !tag) return null;
  const want = tag.toLowerCase();
  let found = null;
  if (Object.prototype.hasOwnProperty.call(callerPolicies, want)) {
    found = callerPolicies[want];
  } else {
    for (const k of Object.keys(callerPolicies)) {
      if (k.toLowerCase() === want) {
        found = callerPolicies[k];
        break;
      }
    }
  }
  return isObj(found) && !Array.isArray(found) ? found : null;
}

function normalizePathSegs(raw) {
  if (typeof raw !== "string") return null;
  const norm = raw.normalize("NFC").replace(/\\/g, "/").trim().toLowerCase();
  if (!norm) return null;
  if (norm.includes("\0")) return { traversal: true, segs: [] };
  const rawSegs = norm.split("/");
  if (rawSegs.some((s) => s === "..")) return { traversal: true, segs: [] };
  return { traversal: false, segs: rawSegs.filter((s) => s !== "" && s !== ".") };
}

function isReadPathBlocked(rawPath, denyReadPaths) {
  if (!Array.isArray(denyReadPaths) || denyReadPaths.length === 0) return false;
  const target = normalizePathSegs(rawPath);
  if (!target) return false;
  if (target.traversal) return true;
  if (target.segs.length === 0) return false;
  for (const pat of denyReadPaths) {
    const parsed = normalizePathSegs(pat);
    if (!parsed || parsed.traversal || parsed.segs.length === 0) continue;
    const patSegs = parsed.segs;
    if (patSegs.length > target.segs.length) continue;
    for (let i = 0; i <= target.segs.length - patSegs.length; i++) {
      let match = true;
      for (let j = 0; j < patSegs.length; j++) {
        if (target.segs[i + j] !== patSegs[j]) {
          match = false;
          break;
        }
      }
      if (match) return true;
    }
  }
  return false;
}

function normalizeNameSet(arr) {
  const set = new Set();
  if (!Array.isArray(arr)) return set;
  for (const item of arr) {
    if (typeof item === "string") {
      const s = item.trim().toLowerCase();
      if (s) set.add(s);
    }
  }
  return set;
}

function matchesPromptPath(origPath, patterns) {
  const normOrig = origPath.normalize("NFC").replace(/\\/g, "/").trim().toLowerCase();
  if (!normOrig) return false;
  for (const p of patterns) {
    const suffix = p.startsWith("/") ? p : "/" + p;
    if (normOrig === p || normOrig.endsWith(suffix)) return true;
  }
  return false;
}

const PROMPT_OPEN_TEST_RE = /<prompt\b/i;

function findPromptRedactions(text, patterns) {
  if (typeof text !== "string" || !PROMPT_OPEN_TEST_RE.test(text)) return [];
  PROMPT_TAG_RE.lastIndex = 0;
  const edits = [];
  let blockedDepth = 0;
  let blockedStart = -1;
  let blockedOrigPath = "";
  let m;
  while ((m = PROMPT_TAG_RE.exec(text)) !== null) {
    const isOpen = m[1] !== undefined;
    if (isOpen) {
      const selfClosing = m[2] === "/";
      if (blockedDepth > 0) {
        if (!selfClosing) blockedDepth++;
        continue;
      }
      const origPath = extractPromptPath(m[1]);
      if (typeof origPath !== "string" || !matchesPromptPath(origPath, patterns)) continue;
      if (selfClosing) {
        const end = m.index + m[0].length;
        const safeOrig = origPath.replace(/"/g, "&quot;");
        const replacement = `<prompt path="${safeOrig}" redacted="caller-policy">[redacted by caller policy]</prompt>`;
        if (text.slice(m.index, end) !== replacement) {
          edits.push({ start: m.index, end, replacement });
        }
        continue;
      }
      blockedDepth = 1;
      blockedStart = m.index;
      blockedOrigPath = origPath;
    } else if (blockedDepth > 0) {
      blockedDepth--;
      if (blockedDepth === 0) {
        const end = m.index + m[0].length;
        const safeOrig = blockedOrigPath.replace(/"/g, "&quot;");
        const replacement = `<prompt path="${safeOrig}" redacted="caller-policy">[redacted by caller policy]</prompt>`;
        if (text.slice(blockedStart, end) !== replacement) {
          edits.push({ start: blockedStart, end, replacement });
        }
        blockedStart = -1;
        blockedOrigPath = "";
      }
    }
  }
  if (blockedDepth > 0 && blockedStart >= 0) {
    const safeOrig = blockedOrigPath.replace(/"/g, "&quot;");
    const replacement = `<prompt path="${safeOrig}" redacted="caller-policy">[redacted by caller policy]</prompt>`;
    edits.push({ start: blockedStart, end: text.length, replacement });
  }
  return edits;
}

function applyTextEdits(text, edits) {
  let out = "";
  let pos = 0;
  for (const e of edits) {
    out += text.slice(pos, e.start) + e.replacement;
    pos = e.end;
  }
  out += text.slice(pos);
  return out;
}

function redactPromptText(text, patterns) {
  const edits = findPromptRedactions(text, patterns);
  if (edits.length === 0) return { text, count: 0 };
  return { text: applyTextEdits(text, edits), count: edits.length };
}

function flushPromptRun(content, run, patterns) {
  if (run.length === 0) return 0;
  if (run.length === 1) {
    const item = run[0];
    const r = redactPromptText(item.value, patterns);
    if (r.count > 0) {
      if (item.kind === "str") content[item.idx] = r.text;
      else if (item.kind === "text") content[item.idx].text = r.text;
      else content[item.idx].content = r.text;
    }
    return r.count;
  }
  let joined = "";
  const spans = [];
  for (const item of run) {
    const start = joined.length;
    joined += item.value;
    spans.push({ item, start, end: joined.length });
  }
  const edits = findPromptRedactions(joined, patterns);
  if (edits.length === 0) return 0;
  for (const sp of spans) {
    let out = "";
    let pos = sp.start;
    for (const e of edits) {
      if (e.end <= sp.start) continue;
      if (e.start >= sp.end) break;
      if (e.start > pos) out += joined.slice(pos, e.start);
      if (e.start >= sp.start && e.start < sp.end) out += e.replacement;
      pos = Math.min(sp.end, e.end);
    }
    if (pos < sp.end) out += joined.slice(pos, sp.end);
    if (sp.item.kind === "str") content[sp.item.idx] = out;
    else if (sp.item.kind === "text") content[sp.item.idx].text = out;
    else content[sp.item.idx].content = out;
  }
  return edits.length;
}

function redactPromptContainer(content, patterns, skipToolResults) {
  if (typeof content === "string") {
    const r = redactPromptText(content, patterns);
    return { content: r.text, count: r.count };
  }
  if (!Array.isArray(content)) return { content, count: 0 };
  let total = 0;
  let run = [];
  for (let i = 0; i < content.length; i++) {
    const b = content[i];
    if (typeof b === "string") {
      run.push({ idx: i, kind: "str", value: b });
    } else if (isObj(b)) {
      if (skipToolResults && b.type === "tool_result") {
        total += flushPromptRun(content, run, patterns);
        run = [];
        continue;
      }
      if (!isTextBlockObj(b)) continue;
      if (typeof b.text === "string") {
        run.push({ idx: i, kind: "text", value: b.text });
      } else if (typeof b.content === "string") {
        run.push({ idx: i, kind: "content", value: b.content });
      }
    }
  }
  total += flushPromptRun(content, run, patterns);
  return { content, count: total };
}

export function applyCallerPolicy(body, policy) {
  const none = { changed: false, removedTools: 0, redactedPrompts: 0 };
  if (!isObj(body) || !isObj(policy) || Array.isArray(policy)) return none;

  let removedTools = 0;
  let toolChoiceChanged = false;
  const denySet = normalizeNameSet(policy.denyTools);
  const rawAllow = normalizeNameSet(policy.allowTools);
  const allowSet = rawAllow.size > 0 ? rawAllow : null;

  if (Array.isArray(body.tools) && (denySet.size > 0 || allowSet !== null)) {
    const before = body.tools.length;
    const kept = body.tools.filter((t) => {
      if (!isObj(t)) return !allowSet;
      const holder = isObj(t.function) ? t.function : t;
      const name = typeof holder?.name === "string" ? holder.name.trim().toLowerCase() : "";
      if (name && denySet.has(name)) return false;
      if (allowSet && !allowSet.has(name)) return false;
      return true;
    });
    removedTools = before - kept.length;
    if (removedTools > 0) {
      body.tools = kept;
      const keptNames = new Set();
      for (const t of kept) {
        if (!isObj(t)) continue;
        const holder = isObj(t.function) ? t.function : t;
        if (typeof holder?.name === "string" && holder.name.trim()) {
          keptNames.add(holder.name.trim().toLowerCase());
        }
      }
      const tc = body.tool_choice;
      if (tc !== undefined) {
        const forcedName = isObj(tc)
          ? typeof tc?.function?.name === "string"
            ? tc.function.name
            : typeof tc?.name === "string"
              ? tc.name
              : ""
          : "";
        if (forcedName && !keptNames.has(forcedName.trim().toLowerCase())) {
          delete body.tool_choice;
          toolChoiceChanged = true;
        } else if (
          kept.length === 0 &&
          (tc === "required" || tc === "any" || isObj(tc))
        ) {
          delete body.tool_choice;
          toolChoiceChanged = true;
        }
      }
    }
  }

  let redactedPrompts = 0;
  const promptPatterns = Array.isArray(policy.redactPromptPaths)
    ? policy.redactPromptPaths
        .filter((p) => typeof p === "string")
        .map((p) => p.normalize("NFC").replace(/\\/g, "/").trim().toLowerCase())
        .filter(Boolean)
    : [];

  if (promptPatterns.length > 0) {
    if (typeof body.system === "string" || Array.isArray(body.system)) {
      const r = redactPromptContainer(body.system, promptPatterns, false);
      if (r.count > 0) {
        if (typeof body.system === "string") body.system = r.content;
        redactedPrompts += r.count;
      }
    }
    if (Array.isArray(body.messages)) {
      for (const m of body.messages) {
        if (!isObj(m) || (m.role !== "system" && m.role !== "user")) continue;
        const r = redactPromptContainer(m.content, promptPatterns, m.role === "user");
        if (r.count > 0) {
          if (typeof m.content === "string") m.content = r.content;
          redactedPrompts += r.count;
        }
      }
    }
  }

  return {
    changed: removedTools > 0 || toolChoiceChanged || redactedPrompts > 0,
    removedTools,
    redactedPrompts,
  };
}

export function onRequest(body, ctx) {
  if (!isAside(ctx) || isAuxSession(ctx)) return undefined;
  const worker = isWorkerSession(ctx);
  let isSlack = false;
  let changed = false;
  if (!worker) {
    try {
      isSlack = isSlackConversation(body?.messages);
    } catch {}
    if (isObj(ctx?.state)) {
      try {
        ctx.state.isSlack = isSlack;
      } catch {}
    }
    let resolvedCaller = null;
    if (on(ctx, "callerPolicies") && isObj(ctx?.options?.callerPolicies)) {
      try {
        const tag = detectCallerTag(body?.messages);
        const policy = tag ? resolveCallerPolicy(ctx.options.callerPolicies, tag) : null;
        if (policy) resolvedCaller = { tag, policy };
      } catch {}
    }
    if (isObj(ctx?.state)) {
      try {
        ctx.state.callerPolicy = resolvedCaller;
      } catch {}
    }
    if (resolvedCaller) {
      try {
        const res = applyCallerPolicy(body, resolvedCaller.policy);
        if (res.changed) {
          changed = true;
          const parts = [];
          if (res.removedTools > 0) parts.push(`removedTools=${res.removedTools}`);
          if (res.redactedPrompts > 0) parts.push(`redactedPrompts=${res.redactedPrompts}`);
          console.log(`tool-guard: ${str(ctx.session).trim()} caller=${resolvedCaller.tag} ${parts.join(" ")}`);
        }
      } catch {}
    }
  }
  if (!worker && on(ctx, "hardenTools")) {
    try {
      if (
        hardenToolDefs(body?.tools, ctx?.options?.toolNotes, {
          isSlack,
          slackToolNotes: ctx?.options?.slackToolNotes,
          macToolNotes: ctx?.options?.macToolNotes,
        })
      ) {
        changed = true;
      }
    } catch {}
  }
  if (on(ctx, "errorGate")) {
    try {
      const fired = applyErrorGate(body);
      if (fired !== null) {
        changed = true;
        if (fired.length) console.log(`tool-guard: ${str(ctx.session).trim()} ${fired.join(",")}`);
      }
    } catch {}
  }
  return changed ? body : undefined;
}
