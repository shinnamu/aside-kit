import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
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

const failures = [];
function run(command, args, label) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    failures.push(`${label}: ${result.stderr || result.stdout || result.error?.message || "failed"}`.trim());
  }
}

for (const file of files) {
  const relative = path.relative(root, file);
  if (/\.(mjs|js)$/.test(file)) run(process.execPath, ["--check", file], `node --check ${relative}`);
  else if (/\.sh$/.test(file)) run("bash", ["-n", file], `bash -n ${relative}`);
  else if (/\.py$/.test(file)) run("python3", ["-m", "py_compile", file], `python3 -m py_compile ${relative}`);
}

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
