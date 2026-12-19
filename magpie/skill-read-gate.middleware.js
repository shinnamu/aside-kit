const DEFAULT_SKILLS_ROOT = "~/.aside/u/0/skills";

const MAYBE_CORE = /aside\.|SKILL\.md/;
const ASIDE_API = /\baside\.(sessions|routines|projects|channels|settings)\.([A-Za-z_$][\w$]*)\s*\(/g;
const ASIDE_READONLY = new Set([
  "sessions.list", "sessions.get", "sessions.messages", "sessions.messageRows", "sessions.childSessions", "sessions.current", "sessions.search", "sessions.info", "sessions.status",
  "routines.list", "routines.get", "routines.runs", "routines.history", "routines.status",
  "projects.list", "projects.get", "projects.current", "projects.status",
  "channels.list", "channels.get", "channels.status",
  "settings.list", "settings.get", "settings.status",
]);
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g;
const CORE_WATCHED_TOOLS = new Set(["read_file", "bash", "repl", "edit_file", "write_file", "webfetch"]);

const READ_VERB = /\b(?:cat|sed|head|tail|less|more|bat|awk|rg|grep|nl|view)\b/;
const SKILL_FILE = /([\w.-]+)\/SKILL\.md/g;
const SKILL_BRACE = /\{([\w.,-]+)\}\/SKILL\.md/g;
const REPL_READ = /readFile\w*\s*\(\s*[`'"][^`'"]*\/([\w.-]+)\/SKILL\.md/g;
const CD_SKILL = /\bcd\s+["']?[^\s;&|"']*skills\/(?:user|builtin)\/([\w.-]+)\/?["']?(?=[\s;&|]|$)/g;
const BARE_SKILL = /(?:^|[\s;&|'"])SKILL\.md/;
const FOR_LIST = /\bfor\s+(\w+)\s+in\s+([^;\n]+)[;\n]/g;

const str = (v) => (typeof v === "string" ? v : "");

function resolveConfig(options) {
  const rawRoot = typeof options?.skillsRoot === "string" && options.skillsRoot.trim()
    ? options.skillsRoot.trim()
    : DEFAULT_SKILLS_ROOT;
  const skillsRoot = rawRoot.replace(/\/+$/, "");
  const asidePath = `${skillsRoot}/builtin/aside/SKILL.md`;
  const extraRules = [];
  const watchedTools = new Set(CORE_WATCHED_TOOLS);
  if (Array.isArray(options?.extraRules)) {
    for (const r of options.extraRules) {
      if (!r || typeof r !== "object") continue;
      const skill = typeof r.skill === "string" ? r.skill.trim() : "";
      if (!skill) continue;
      let re = null;
      try {
        if (r.pattern instanceof RegExp) {
          re = new RegExp(r.pattern.source, r.pattern.flags.replace(/g/g, ""));
        } else if (typeof r.pattern === "string" && r.pattern.length > 0) {
          re = new RegExp(r.pattern);
        }
      } catch {
        re = null;
      }
      if (!re) continue;
      const rulePath = typeof r.path === "string" && r.path.trim()
        ? r.path.trim()
        : `${skillsRoot}/user/${skill}/SKILL.md`;
      let tools = null;
      if (Array.isArray(r.tools) && r.tools.length > 0) {
        const list = r.tools.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
        if (list.length > 0) {
          tools = new Set(list);
          for (const t of list) watchedTools.add(t);
        }
      }
      const usedLabel = typeof r.usedLabel === "string" && r.usedLabel.trim() ? r.usedLabel.trim() : "";
      extraRules.push({ skill, path: rulePath, tools, re, usedLabel });
    }
  }
  return { skillsRoot, asidePath, extraRules, watchedTools };
}

function callsOf(m, cfg) {
  const out = [];
  const hasExtra = cfg.extraRules.length > 0;
  if (Array.isArray(m?.tool_calls)) {
    for (const tc of m.tool_calls) {
      const name = str(tc?.function?.name);
      if (!cfg.watchedTools.has(name)) continue;
      const raw = tc?.function?.arguments;
      if (typeof raw === "string") {
        if (!hasExtra && !MAYBE_CORE.test(raw)) continue;
        try {
          const a = JSON.parse(raw);
          if (a && typeof a === "object") out.push({ name, args: a });
        } catch {}
      } else if (raw && typeof raw === "object") out.push({ name, args: raw });
    }
  }
  if (Array.isArray(m?.content)) {
    for (const b of m.content) {
      if (b?.type === "tool_use" && b.input && typeof b.input === "object") {
        const name = str(b.name);
        if (cfg.watchedTools.has(name)) out.push({ name, args: b.input });
      }
    }
  }
  return out;
}

function addNames(re, s, into) {
  re.lastIndex = 0;
  for (let m; (m = re.exec(s)); ) for (const n of m[1].split(",")) into.add(n);
}

function readsOf(c, got) {
  if (c.name === "read_file") {
    const p = str(c.args.path || c.args.file_path);
    if (p.endsWith("SKILL.md")) addNames(SKILL_FILE, p, got);
  } else if (c.name === "bash") {
    const s = str(c.args.command);
    if (s.includes("SKILL.md") && READ_VERB.test(s)) {
      addNames(SKILL_FILE, s, got);
      addNames(SKILL_BRACE, s, got);
      if (BARE_SKILL.test(s)) addNames(CD_SKILL, s, got);
      FOR_LIST.lastIndex = 0;
      for (let m; (m = FOR_LIST.exec(s)); ) {
        const v = m[1];
        if (s.includes(`$${v}/SKILL.md`) || s.includes(`\${${v}}/SKILL.md`)) {
          for (const w of m[2].split(/\s+/)) if (/^[\w.-]+$/.test(w)) got.add(w);
        }
      }
    }
  } else if (c.name === "repl") {
    const s = str(c.args.code);
    if (s.includes("SKILL.md")) addNames(REPL_READ, s, got);
  }
}

function targetTextOf(c) {
  if (c.name === "repl") return str(c.args.code);
  if (c.name === "bash") {
    const rawCmd = str(c.args.command);
    return rawCmd.indexOf("<<") >= 0 ? rawCmd.replace(HEREDOC, "") : rawCmd;
  }
  if (c.name === "edit_file" || c.name === "write_file") return str(c.args.path || c.args.file_path);
  if (c.name === "webfetch") return str(c.args.url);
  if (c.name === "read_file") return str(c.args.path || c.args.file_path);
  try {
    return JSON.stringify(c.args);
  } catch {
    return "";
  }
}

function usesOf(c, cfg, got) {
  if (c.name === "repl") {
    const s = str(c.args.code);
    ASIDE_API.lastIndex = 0;
    for (let a; (a = ASIDE_API.exec(s)); ) {
      if (!ASIDE_READONLY.has(`${a[1]}.${a[2]}`)) {
        got.set("aside", { used: `aside.${a[1]}`, path: cfg.asidePath });
        break;
      }
    }
  }
  if (cfg.extraRules.length > 0) {
    let text = null;
    for (const rule of cfg.extraRules) {
      if (got.has(rule.skill)) continue;
      if (rule.tools && !rule.tools.has(c.name)) continue;
      if (text === null) text = targetTextOf(c);
      if (!text) continue;
      const m = rule.re.exec(text);
      if (m) {
        const used = rule.usedLabel || (m[0] ? m[0].slice(0, 60) : rule.skill);
        got.set(rule.skill, { used, path: rule.path });
      }
    }
  }
}

function nextAssistantIdx(msgs, i) {
  for (let j = i + 1; j < msgs.length; j++) {
    if (msgs[j]?.role === "assistant") return j;
  }
  return msgs.length;
}

function skillPlan(msgs, cfg) {
  const out = [];
  if (!Array.isArray(msgs)) return out;
  const settled = new Set();
  const uses = new Map();
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m?.role !== "assistant") continue;
    const calls = callsOf(m, cfg);
    if (calls.length === 0) continue;
    for (const c of calls) readsOf(c, settled);
    for (const c of calls) {
      uses.clear();
      usesOf(c, cfg, uses);
      for (const [skill, info] of uses) {
        if (settled.has(skill)) continue;
        settled.add(skill);
        out.push({
          sourceIdx: i,
          at: nextAssistantIdx(msgs, i),
          item: { skill, used: info.used, path: info.path },
        });
      }
    }
    if (!cfg.extraRules.length && settled.has("aside")) break;
  }
  return out;
}

export function line(f) {
  return `- [${f.skill}] used "${f.used}" before reading SKILL.md (read ${f.path} first)`;
}

export function check(body, options) {
  const msgs = body?.messages;
  if (!Array.isArray(msgs)) return [];
  let last = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "assistant") {
      last = i;
      break;
    }
  }
  if (last < 0) return [];
  const cfg = resolveConfig(options);
  return skillPlan(msgs, cfg).filter((p) => p.sourceIdx === last).map((p) => p.item);
}

export function message(x) {
  const ls = x.map((v) => (typeof v === "string" ? v : line(v)));
  return { role: "user", content: `<system_message>\nSkill required:\n${ls.join("\n")}\n</system_message>` };
}

export function firedOf(lines) {
  return lines.map((l) => {
    const m = /^- \[(\S+)\] used "([^"]*)" before reading SKILL\.md/.exec(l);
    return m ? `${m[1]}:${m[2]}` : "skill-read-gate";
  });
}

export function apply(body, options) {
  const msgs = body?.messages;
  if (!Array.isArray(msgs)) return null;
  const cfg = resolveConfig(options);
  const plan = skillPlan(msgs, cfg);
  if (plan.length === 0) return null;

  const insertions = new Map();
  for (const p of plan) {
    const arr = insertions.get(p.at) ?? [];
    arr.push(line(p.item));
    insertions.set(p.at, arr);
  }
  const out = [];
  for (let i = 0; i <= msgs.length; i++) {
    const lines = insertions.get(i);
    if (lines?.length) out.push(message(lines));
    if (i < msgs.length) out.push(msgs[i]);
  }
  body.messages = out;
  return firedOf(insertions.get(msgs.length) ?? []);
}

export function onRequest(body, ctx) {
  if (ctx?.agent !== "aside") return undefined;
  const sess = typeof ctx?.session === "string" ? ctx.session.trim() : "";
  if (sess.startsWith("aside:aux:") || sess.startsWith("aside:worker:")) return undefined;
  try {
    const fired = apply(body, ctx?.options);
    if (fired === null) return undefined;
    if (fired.length) console.log(`skill-read-gate: ${sess} ${fired.join(",")}`);
    return body;
  } catch {
    return undefined;
  }
}
