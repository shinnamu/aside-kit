import { execFile } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const skipDirs = new Set([".git", "node_modules", "__pycache__"]);
const files = [];

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile()) files.push(full);
  }
}
walk(root);

const check = promisify(execFile);
const jobs = [];
function enqueue(command, args, label) {
  jobs.push({ command, args, label });
}

for (const file of files) {
  const relative = path.relative(root, file);
  if (/\.(mjs|js)$/.test(file)) enqueue(process.execPath, ["--check", file], `node --check ${relative}`);
  else if (/\.sh$/.test(file)) enqueue("bash", ["-n", file], `bash -n ${relative}`);
  else if (/\.py$/.test(file)) enqueue("python3", ["-m", "py_compile", file], `python3 -m py_compile ${relative}`);
}

let next = 0;
const errors = [];
async function worker() {
  while (next < jobs.length) {
    const index = next++;
    const { command, args, label } = jobs[index];
    try {
      await check(command, args, { cwd: root, encoding: "utf8" });
    } catch (error) {
      errors[index] = `${label}: ${error.stderr || error.stdout || error.message || "failed"}`.trim();
    }
  }
}
await Promise.all(Array.from({ length: Math.min(8, availableParallelism(), jobs.length) }, worker));
const failures = errors.filter(Boolean);

for (const entry of readdirSync(root, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const maybe = path.join(root, entry.name);
  for (const sub of readdirSync(maybe, { withFileTypes: true })) {
    if (sub.isDirectory() && sub.name === "scripts") {
      const cache = path.join(maybe, "scripts", "__pycache__");
      rmSync(cache, { recursive: true, force: true });
    }
  }
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`syntax gate: ok (${files.length} files scanned)`);
