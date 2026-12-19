const HEADING_RE = /^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const HR_RE = /^[ \t]*(?:[-*_][ \t]*){3,}$/;
const BULLET_NUM_RE = /^[ \t]*[-*+][ \t]+(\d+[.)][ \t]+)/;
const NESTED_BULLET_RE = /^[ \t]{2,}[-*+][ \t]+(.*)$/;
const DEAD_LINK_RE = /\[([^\]\n]+)\]\(\s*(?:file|chrome-extension):\/\/[^)\s]*\s*\)/gi;

export function trimTrailingLoneSurrogate(text) {
  const s = String(text ?? "");
  if (!s) return "";
  const last = s.charCodeAt(s.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    return s.slice(0, -1);
  }
  return s;
}

function splitInlineCodeTokens(line) {
  const tokens = [];
  let i = 0;
  let plainStart = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    let ticks = 1;
    while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
    const delim = "`".repeat(ticks);
    const closeIdx = line.indexOf(delim, i + ticks);
    if (closeIdx < 0) {
      i += ticks;
      continue;
    }
    if (i > plainStart) tokens.push({ code: false, text: line.slice(plainStart, i) });
    tokens.push({ code: true, text: line.slice(i, closeIdx + ticks) });
    i = closeIdx + ticks;
    plainStart = i;
  }
  if (plainStart < line.length) tokens.push({ code: false, text: line.slice(plainStart) });
  return tokens;
}

function findValidStrikeRanges(text) {
  const ranges = [];
  const re = /(?<!~)~~(?!~|\s)([\s\S]*?[^\s~])~~(?!~)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function indexInRanges(idx, ranges) {
  for (const [start, end] of ranges) {
    if (idx >= start && idx < end) return true;
  }
  return false;
}

function guardParagraphCrossBacktickStrikethrough(lines) {
  const joined = lines.join("\n");
  if (!joined.includes("~~") || !joined.includes("`")) return lines;

  const parsedLines = lines.map((line) => splitInlineCodeTokens(line));
  const hasCodeStrike = parsedLines.some((tokens) => tokens.some((t) => t.code && t.text.includes("~~")));
  if (!hasCodeStrike) return lines;

  const bareMatches = [];
  for (let li = 0; li < parsedLines.length; li += 1) {
    const tokens = parsedLines[li];
    for (let ti = 0; ti < tokens.length; ti += 1) {
      const tok = tokens[ti];
      if (tok.code) continue;
      const validRanges = findValidStrikeRanges(tok.text);
      const re = /(?<!~)~~(?!~)/g;
      let m;
      while ((m = re.exec(tok.text)) !== null) {
        if (!indexInRanges(m.index, validRanges)) {
          bareMatches.push({ li, ti, index: m.index });
        }
      }
    }
  }
  if (bareMatches.length === 0) return lines;

  const byToken = new Map();
  for (const hit of bareMatches) {
    const key = `${hit.li}:${hit.ti}`;
    if (!byToken.has(key)) byToken.set(key, []);
    byToken.get(key).push(hit.index);
  }
  for (const [key, indices] of byToken.entries()) {
    const [li, ti] = key.split(":").map(Number);
    const tok = parsedLines[li][ti];
    let updated = tok.text;
    for (let k = indices.length - 1; k >= 0; k -= 1) {
      const idx = indices[k];
      updated = `${updated.slice(0, idx)}\`~~\`${updated.slice(idx + 2)}`;
    }
    tok.text = updated;
  }
  return parsedLines.map((tokens) => tokens.map((t) => t.text).join(""));
}

export function sanitizeSlackMarkdown(rawText) {
  const input = trimTrailingLoneSurrogate(String(rawText ?? "")).replace(/\r\n?/g, "\n");
  if (!input.trim()) return "";

  const out = [];
  let para = [];
  let inFence = false;

  const mayStrike = input.includes("~");
  const flushPara = () => {
    if (!para.length) return;
    const guarded = mayStrike ? guardParagraphCrossBacktickStrikethrough(para) : para;
    for (const line of guarded) {
      out.push(line);
    }
    para = [];
  };

  for (const rawLine of input.split("\n")) {
    const trimmedLeft = rawLine.trimStart();
    if (trimmedLeft.startsWith("```")) {
      flushPara();
      inFence = !inFence;
      out.push(rawLine);
      continue;
    }
    if (inFence) {
      out.push(rawLine);
      continue;
    }

    let line = rawLine;
    if (HR_RE.test(line)) {
      continue;
    }

    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const title = headingMatch[1].trim();
      line = /^\*\*.*\*\*$/.test(title) ? title : `**${title}**`;
    } else if (BULLET_NUM_RE.test(line)) {
      line = line.replace(BULLET_NUM_RE, "$1");
    } else {
      const nestedMatch = line.match(NESTED_BULLET_RE);
      if (nestedMatch) {
        line = `- ${nestedMatch[1].trimStart()}`;
      }
    }

    if (line.includes("[")) line = line.replace(DEAD_LINK_RE, "$1");

    const cleaned = line.trimEnd();
    if (cleaned.trim()) {
      para.push(cleaned);
    } else {
      flushPara();
      if (out.length > 0 && out[out.length - 1].trim()) {
        out.push("");
      }
    }
  }

  flushPara();
  while (out.length > 0 && !out[out.length - 1].trim()) out.pop();
  return out.join("\n");
}

function openFenceMarkerAtEnd(text) {
  let openMarker = "";
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```")) {
      openMarker = openMarker ? "" : trimmed.trimEnd();
    }
  }
  return openMarker;
}

export function splitSlackMarkdownChunks(rawText, maxChars = 3800) {
  const text = trimTrailingLoneSurrogate(String(rawText ?? "")).trim();
  if (!text) return [];
  const limit = Math.floor(Number(maxChars));
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return [text];

  const chunks = [];
  let rest = text;
  while (rest.length > limit) {
    let windowLimit = limit;
    let openFence = openFenceMarkerAtEnd(rest.slice(0, windowLimit));
    if (openFence && windowLimit > 4) {
      windowLimit = limit - 4;
    }
    const windowText = rest.slice(0, windowLimit);
    let cut = -1;
    const minBreak = Math.floor(windowLimit * 0.5);
    const paraIdx = windowText.lastIndexOf("\n\n");
    if (paraIdx >= minBreak) {
      cut = paraIdx;
    } else {
      const nlIdx = windowText.lastIndexOf("\n");
      if (nlIdx >= minBreak) {
        cut = nlIdx;
      } else {
        const spIdx = windowText.lastIndexOf(" ");
        if (spIdx >= minBreak) cut = spIdx;
      }
    }
    if (cut <= 0) cut = windowLimit;
    if (cut > 1) {
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    const rawSlice = rest.slice(0, cut);
    openFence = openFenceMarkerAtEnd(rawSlice);
    let piece = trimTrailingLoneSurrogate(rawSlice).trim();
    rest = rest.slice(cut).trimStart();
    if (openFence && piece) {
      piece = `${piece}\n\`\`\``;
      if (rest && !rest.trimStart().startsWith("```")) {
        rest = `${openFence}\n${rest}`;
      }
    }
    if (piece) chunks.push(piece);
  }
  const tail = trimTrailingLoneSurrogate(rest).trim();
  if (tail) chunks.push(tail);
  return chunks;
}

export function formatWorkedForDuration(elapsedMs) {
  const totalSec = Math.max(1, Math.round(Math.max(0, Number(elapsedMs) || 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function normalizeModelLabel(model) {
  const raw = String(model ?? "").trim();
  if (!raw) return "";
  const parts = raw.split("/").filter(Boolean);
  if (parts.length >= 3 && parts[1] === "group") {
    return parts.slice(1).join("/");
  }
  return raw;
}

export function formatWorkedForFooter(elapsedMs, modelLabel = "") {
  const duration = formatWorkedForDuration(elapsedMs);
  const label = normalizeModelLabel(modelLabel);
  const text = label ? `Worked for ${duration} · ${label}` : `Worked for ${duration}`;
  return {
    type: "context",
    elements: [{ type: "mrkdwn", text }],
  };
}
