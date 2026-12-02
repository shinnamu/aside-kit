import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const EXCEPTIONS = new Set(["panel/extension/custom.css", "panel/extension/custom.js"]);

function scanJsComments(text) {
  const hits = [];
  const stack = ["code"];
  let i = 0, line = 1;
  const n = text.length;
  let lastToken = "";
  const regexAllowedAfter = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "^", "~", "<", ">", "return", "typeof", "case", "=>", "in", "of", "delete", "void", "new", "instanceof", "yield", "await", "else", "do"]);
  const tok = (ch) => {
    if (/[A-Za-z0-9_$]/.test(ch)) lastToken = (lastToken + ch).slice(-20);
    else if (/\s/.test(ch)) {}
    else lastToken = ch;
  };
  while (i < n) {
    const ch = text[i], next = text[i + 1];
    if (ch === "\n") line++;
    const top = stack[stack.length - 1];
    if (top === "template") {
      if (ch === "\\") { i += 2; continue; }
      if (ch === "`") { stack.pop(); lastToken = "str"; i++; continue; }
      if (ch === "$" && next === "{") { stack.push("code"); i += 2; continue; }
      i++; continue;
    }
    if (top === "string") {
      if (ch === "\\") { i += 2; continue; }
      if (ch === stack.quote) { stack.pop(); lastToken = "str"; }
      i++; continue;
    }
    if (top === "regex") {
      if (ch === "\\") { i += 2; continue; }
      if (ch === "[") { stack.push("regexclass"); i++; continue; }
      if (ch === "/") { stack.pop(); lastToken = "str"; i++; while (i < n && /[a-z]/i.test(text[i])) i++; continue; }
      i++; continue;
    }
    if (top === "regexclass") {
      if (ch === "\\") { i += 2; continue; }
      if (ch === "]") stack.pop();
      i++; continue;
    }
    if (ch === "/" && next === "/") {
      const startLine = line;
      while (i < n && text[i] !== "\n") i++;
      hits.push(startLine);
      continue;
    }
    if (ch === "/" && next === "*") {
      hits.push(line);
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) { if (text[i] === "\n") line++; i++; }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') { stack.push("string"); stack.quote = ch; i++; continue; }
    if (ch === "`") { stack.push("template"); i++; continue; }
    if (ch === "/" && next !== "/" && next !== "*" && regexAllowedAfter.has(lastToken)) { stack.push("regex"); i++; continue; }
    if (ch === "}" && stack.length > 1 && top === "code") { stack.pop(); lastToken = "str"; i++; continue; }
    if (!/\s/.test(ch)) tok(ch);
    i++;
  }
  return hits;
}

function scanShellComments(text) {
  const hits = [];
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (idx === 0 && line.startsWith("#!")) continue;
    if (/^\s*#/.test(line)) { hits.push(idx + 1); continue; }
    let state = "code", q = "";
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (state === "code") {
        if (c === "'" || c === '"') { state = "str"; q = c; continue; }
        if (c === "#" && (j === 0 || line[j - 1] === " " || line[j - 1] === "\t")) { hits.push(idx + 1); break; }
      } else if (c === q) state = "code";
    }
  }
  return hits;
}

function scanCssComments(text) {
  const hits = [];
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") line++;
    if (text[i] === "/" && text[i + 1] === "*") hits.push(line);
  }
  return hits;
}

function scanHtmlComments(text) {
  const hits = [];
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") line++;
    if (text[i] === "<" && text[i + 1] === "!" && text[i + 2] === "-" && text[i + 3] === "-") hits.push(line);
  }
  return hits;
}

function commentLines(file, text) {
  if (/\.(mjs|js|swift)$/.test(file)) return scanJsComments(text);
  if (file.endsWith(".sh")) return scanShellComments(text);
  if (file.endsWith(".css")) return scanCssComments(text);
  if (file.endsWith(".html")) return scanHtmlComments(text);
  return [];
}

test("zero comments in kit code: only the custom.css and custom.js user slots may carry comments", () => {
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\n").filter(Boolean)
    .filter((file) => /\.(mjs|js|swift|sh|css|html)$/.test(file))
    .filter((file) => !EXCEPTIONS.has(file));
  const offenders = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    for (const line of commentLines(file, text)) offenders.push(`${file}:${line}`);
  }
  assert.deepEqual(offenders, [], `comments found:\n${offenders.join("\n")}`);
});

test("the scanner does not false-positive on comment markers inside strings, regex literals and URLs", () => {
  const sample = [
    'const a = "https://example.com/x";',
    "const b = `https://example.com/${id}`;",
    "const c = /\\/\\/(yes)/;",
    "const d = 'not // a comment';",
    "/* real */ const e = 1;",
    "const f = 2; // trailing",
  ].join("\n");
  assert.deepEqual(scanJsComments(sample), [5, 6]);
  assert.deepEqual(scanJsComments('const t = `outer ${`inner ${x}`} tail`;'), []);
  assert.deepEqual(scanJsComments('const r = /a[/]b/; // c'), [1]);
});
