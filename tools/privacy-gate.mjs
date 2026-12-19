import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const decoder = new TextDecoder("utf-8", { fatal: true });
const binaryExtensions = new Set([".png", ".gif", ".mp4", ".jpg", ".jpeg", ".webp", ".ico", ".icns", ".zip", ".woff", ".woff2"]);

const shin = "shin" + "namu";
const allowedRepoNeedles = [
  "github.com/" + shin + "/aside-kit",
  shin + "/aside-kit",
  shin + "ext.com/aside-kit",
];

const simpleNeedles = [
  ["tailnet domain", "ts" + ".net"],
  ["slack bot token prefix", "xoxb" + "-"],
  ["slack app token prefix", "xapp" + "-"],
  ["private timezone", "Europe" + "/" + "Berlin"],
  ["private robots path", "." + "robots"],
  ["keychain binary", "/usr/bin/" + "security"],
  ["keychain command", "security" + " find-generic-" + "password"],
  ["local user path", "/" + "Users" + "/"],
  ["private username", "namu" + "shin"],
  ["private username", shin],
  ["private identifier", "engine" + "armuna"],
  ["private Korean name", "\uB098\uBB34"],
  ["private Korean name", "\uC720\uC9C4"],
  ["private Korean name", "\uBAA8\uB8E8"],
  ["private project", "tiny" + "green"],
  ["private project prefix", "tg" + "-"],
  ["private implementation name", "is" + "Korean"],
  ["private implementation name", "input" + "_source"],
  ["private implementation name", "led" + "Inverted"],
  ["private implementation name", "capsLock" + "ControllerRunning"],
  ["private network product", "Tail" + "scale"],
].map(([rule, needle]) => [rule, needle.toLowerCase()]);

const slackIdPattern = /\b[CDUA]0[A-Z0-9]{8,10}\b/g;
const allowedSlackIds = new Set(["C0123456789", "U0123456789", "D0123456789", "A0123456789"]);
const emailPattern = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

function trackedFiles() {
  const output = execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" });
  return [...new Set(output.split("\0").filter(Boolean))];
}

function textFrom(file) {
  const full = path.join(root, file);
  if (!existsSync(full)) return { error: "tracked file is missing" };
  if (binaryExtensions.has(path.extname(file).toLowerCase())) return { text: null };
  const buffer = readFileSync(full);
  if (buffer.includes(0)) return { text: null };
  try {
    return { text: decoder.decode(buffer) };
  } catch {
    return { text: null };
  }
}

function emailAllowed(domain) {
  const lower = domain.toLowerCase();
  return lower === "example.com" || lower.endsWith(".example.com") || lower === "noreply.github.com" || lower.endsWith(".noreply.github.com");
}

function sanitizedForNeedles(text) {
  let out = text;
  for (const needle of allowedRepoNeedles) out = out.split(needle).join("allowed-repo-url");
  return out;
}

const hits = [];
let scanned = 0;
for (const file of trackedFiles()) {
  const { text, error } = textFrom(file);
  if (error) {
    hits.push({ file, line: 0, rule: error, excerpt: "" });
    continue;
  }
  if (text === null) continue;
  scanned += 1;
  const sanitized = sanitizedForNeedles(text);
  const folded = sanitized.toLowerCase();
  const candidates = simpleNeedles.filter(([, needle]) => folded.includes(needle));
  const checkIds = /[CDUA]0/.test(sanitized);
  if (!candidates.length && !checkIds && !sanitized.includes("@")) continue;
  const lines = sanitized.split(/\r?\n/);
  lines.forEach((line, index) => {
    const lower = candidates.length ? line.toLowerCase() : "";
    for (const [rule, needle] of candidates) {
      if (lower.includes(needle)) {
        hits.push({ file, line: index + 1, rule, excerpt: line.trim().slice(0, 160) });
      }
    }
    if (checkIds) {
      for (const match of line.matchAll(slackIdPattern)) {
        if (!allowedSlackIds.has(match[0])) {
          hits.push({ file, line: index + 1, rule: `slack id ${match[0]}`, excerpt: line.trim().slice(0, 160) });
        }
      }
    }
    if (!line.includes("@")) return;
    for (const match of line.matchAll(emailPattern)) {
      if (!emailAllowed(match[1])) {
        hits.push({ file, line: index + 1, rule: `email ${match[0]}`, excerpt: line.trim().slice(0, 160) });
      }
    }
  });
}

if (hits.length) {
  for (const hit of hits) {
    console.error(`${hit.file}:${hit.line}: ${hit.rule}${hit.excerpt ? `: ${hit.excerpt}` : ""}`);
  }
  console.error(`privacy gate: ${hits.length} hit(s)`);
  process.exit(1);
}
console.log(`privacy gate: 0 hits across ${scanned} text files`);
