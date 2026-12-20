import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_CACHE_ENTRIES = 200;
const VOICE_TAG = "Voice transcript:";
const LEGACY_VOICE_TAG = "[voice-inject]";
const DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}_/;

const AUDIO_EXT_RE = "(?:m4a|mp3|wav|ogg|webm|aac|flac|opus)";
const AUDIO_EXT_QUICK_RE = /\.(?:m4a|mp3|wav|ogg|webm|aac|flac|opus)\b/i;
const QUOTED_FILE_RE = new RegExp(
  `File:\\s*["']((?:\\./attachments/|/)[^"']+\\.${AUDIO_EXT_RE})["']`,
  "gi",
);
const BARE_PATH_RE = new RegExp(
  `(?:^|[\\s"'(\\[])((?:\\./attachments/|/)[^\\s"'<>()\\[\\]]+\\.${AUDIO_EXT_RE})(?=$|[\\s"'),.\\]])`,
  "gi",
);
const ATTACHMENTS_DIR_RE = /([^\s:,"']+\/\.aside\/u\/\d+\/sessions\/[^\s/:"']+\/attachments)/;
const PLATFORM_RE = /\bplatform:\s*(slack|discord)\b/i;

const transcriptCache = new Map<string, { kind: "ok"; text: string } | { kind: "no_speech" }>();

interface VoicePlacement {
  afterIdx: number;
  anchorSig: string;
  content: string;
}

interface VoiceSessionState {
  placements: VoicePlacement[];
}

const sessionStates = new Map<string, VoiceSessionState>();
const MAX_SESSIONS = 500;

function defaultSessionsRoot(): string {
  return path.join(os.homedir(), ".aside", "u", "0", "sessions");
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function normalizeSessionId(sessionId: string): string {
  return String(sessionId || "").trim().replace(DATE_PREFIX_RE, "");
}

function readJsonlRecords(filePath: string): any[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8");
    const out: any[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") out.push(parsed);
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function textOfContent(c: any): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((b: any) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
      .join("\n");
  }
  return "";
}

function textOf(m: any): string {
  return textOfContent(m?.content);
}

function hasImageBlock(m: any): boolean {
  if (!Array.isArray(m?.content)) return false;
  return m.content.some((b: any) => b?.type === "image_url" || b?.type === "image");
}

function isWrapperUserMsg(m: any): boolean {
  const t = textOf(m).trim();
  if (!t) return false;
  return /^<(?:system-reminder|system_message)>[\s\S]*<\/(?:system-reminder|system_message)>$/.test(t);
}

function isAttachmentWrapperText(t: string): boolean {
  return /^<system_message>\s*User attached the following files:/i.test(t.trim());
}

export function isToolTurn(msgs: any[]): boolean {
  if (!Array.isArray(msgs) || msgs.length === 0) return false;
  let i = msgs.length - 1;
  while (i >= 0) {
    const m = msgs[i];
    if (m?.role === "tool") return true;
    if (m?.role === "user") {
      if (Array.isArray(m.content) && m.content.some((b: any) => b?.type === "tool_result")) {
        return true;
      }
      if (hasImageBlock(m) || (isWrapperUserMsg(m) && !isAttachmentWrapperText(textOf(m)))) {
        i--;
        continue;
      }
      return false;
    }
    return false;
  }
  return false;
}

export function getCacheSize(): number {
  return transcriptCache.size;
}

export function resetVoiceTranscribeState(): void {
  transcriptCache.clear();
  sessionStates.clear();
}

function cacheGet(key: string): { kind: "ok"; text: string } | { kind: "no_speech" } | undefined {
  if (!transcriptCache.has(key)) return undefined;
  const val = transcriptCache.get(key)!;
  transcriptCache.delete(key);
  transcriptCache.set(key, val);
  return val;
}

function cacheSet(key: string, val: { kind: "ok"; text: string } | { kind: "no_speech" }): void {
  if (transcriptCache.has(key)) {
    transcriptCache.delete(key);
  } else if (transcriptCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = transcriptCache.keys().next().value;
    if (oldest !== undefined) transcriptCache.delete(oldest);
  }
  transcriptCache.set(key, val);
}

function sessionKey(body: any, ctx: any): string {
  if (typeof ctx?.session === "string" && ctx.session.trim()) return ctx.session.trim();
  const msgs = body?.messages;
  if (Array.isArray(msgs)) {
    const firstUser = msgs.find((m: any) => m?.role === "user");
    if (firstUser) return `u:${textOf(firstUser).slice(0, 80)}`;
  }
  return "default";
}

function stateFor(key: string, create = false): VoiceSessionState | undefined {
  let st = sessionStates.get(key);
  if (!st && create) {
    if (sessionStates.size >= MAX_SESSIONS) {
      const oldest = sessionStates.keys().next().value;
      if (oldest !== undefined) sessionStates.delete(oldest);
    }
    st = { placements: [] };
    sessionStates.set(key, st);
  }
  return st;
}

function rememberPlacement(key: string, placement: VoicePlacement) {
  stateFor(key, true)!.placements.push(placement);
}

export function sigOf(m: any): string {
  const t = textOf(m);
  return `${m?.role ?? ""}:${t.length}:${t.slice(0, 80)}:${t.slice(-80)}`;
}

function restorePlacements(body: any, key: string, baseMsgs: any[]): boolean {
  const st = stateFor(key);
  if (!st || st.placements.length === 0) return false;

  const valid: VoicePlacement[] = [];
  const byAfter = new Map<number, VoicePlacement[]>();
  for (const p of st.placements) {
    if (p.afterIdx >= 0 && p.afterIdx < baseMsgs.length && sigOf(baseMsgs[p.afterIdx]) === p.anchorSig) {
      valid.push(p);
      const arr = byAfter.get(p.afterIdx) ?? [];
      arr.push(p);
      byAfter.set(p.afterIdx, arr);
    }
  }
  st.placements = valid;
  if (valid.length === 0) return false;

  const out: any[] = [];
  let changed = false;
  for (let i = 0; i < baseMsgs.length; i++) {
    out.push(baseMsgs[i]);
    for (const p of byAfter.get(i) ?? []) {
      const next = baseMsgs[i + 1];
      const already = next?.role === "user" && textOf(next) === p.content;
      if (!already) {
        out.push({ role: "user", content: p.content });
        changed = true;
      }
    }
  }
  body.messages = out;
  return changed;
}

export function extractAudioRefsFromText(text: string): string[] {
  if (!text || !AUDIO_EXT_QUICK_RE.test(text)) return [];
  const found: string[] = [];
  const seen = new Set<string>();

  for (const re of [QUOTED_FILE_RE, BARE_PATH_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const ref = m[1];
      if (ref && !seen.has(ref)) {
        seen.add(ref);
        found.push(ref);
      }
    }
  }
  return found;
}

function getAlreadyInjectedFiles(msgs: any[]): Set<string> {
  const injected = new Set<string>();
  for (const m of msgs) {
    if (m?.role !== "user") continue;
    const t = textOf(m);
    if (t.includes(VOICE_TAG)) {
      for (const line of t.split("\n")) {
        const match = line.match(/(?:no speech,\s*)?file:([^)\n]+)\)\s*$/);
        if (match?.[1]) injected.add(match[1].trim());
      }
    }
    if (t.includes(LEGACY_VOICE_TAG)) {
      for (const line of t.split("\n")) {
        const match = line.match(/^\s*-\s+([^:\n]+):/);
        if (match?.[1]) injected.add(match[1].trim());
      }
    }
  }
  return injected;
}

export function findPendingAudioRefs(msgs: any[]): string[] {
  let lastAssistantIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }

  const candidateRefs: string[] = [];
  for (let i = lastAssistantIdx + 1; i < msgs.length; i++) {
    const m = msgs[i];
    if (m?.role !== "user") continue;
    const t = textOf(m);
    if (!AUDIO_EXT_QUICK_RE.test(t)) continue;
    if (t.includes(VOICE_TAG) || t.includes(LEGACY_VOICE_TAG)) continue;
    if (isWrapperUserMsg(m) && !isAttachmentWrapperText(t)) continue;
    for (const ref of extractAudioRefsFromText(t)) candidateRefs.push(ref);
  }
  if (candidateRefs.length === 0) return [];

  const alreadyInjected = getAlreadyInjectedFiles(msgs);
  const refs: string[] = [];
  const seenFiles = new Set<string>();
  for (const ref of candidateRefs) {
    const name = path.basename(ref);
    if (alreadyInjected.has(name) || seenFiles.has(name)) continue;
    seenFiles.add(name);
    refs.push(ref);
  }
  return refs;
}

export function extractAttachmentsDir(body: any): string | undefined {
  const sysText = textOfContent(body?.system);
  if (sysText) {
    const m = sysText.match(ATTACHMENTS_DIR_RE);
    if (m?.[1]) return m[1];
  }
  if (Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      const t = textOf(msg);
      const m = t.match(ATTACHMENTS_DIR_RE);
      if (m?.[1]) return m[1];
    }
  }
  return undefined;
}

function sessionLookupKeys(session: string): string[] {
  if (!session) return [];
  const norm = normalizeSessionId(session);
  const slashLeaf = norm.includes("/") ? norm.slice(norm.lastIndexOf("/") + 1) : norm;
  const colonLeaf = slashLeaf.includes(":") ? slashLeaf.slice(slashLeaf.lastIndexOf(":") + 1) : slashLeaf;
  return Array.from(new Set([colonLeaf, slashLeaf, norm, session].filter(Boolean)));
}

function sessionMatchDirs(session: string, sessionsRoot: string): string[] {
  if (!session || !existsSync(sessionsRoot)) return [];
  const keys = sessionLookupKeys(session);
  try {
    const entries = readdirSync(sessionsRoot);
    return entries.filter((e) =>
      keys.some((k) => e === k || e.endsWith(`_${k}`) || e.includes(k)),
    );
  } catch {
    return [];
  }
}

function extractMetadataRecords(row: any): any[] {
  if (!row || typeof row.body !== "string") return [];
  let parsed: any;
  try {
    parsed = JSON.parse(row.body);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const kind = row.kind || parsed.kind || "";
  if (kind === "custom" && parsed.type === "aside.message" && parsed.data && typeof parsed.data === "object") {
    return [parsed.data];
  }
  if (kind === "message" && parsed.message && typeof parsed.message === "object") {
    return [parsed.message];
  }
  if (kind === "input") {
    const out: any[] = [];
    if (Array.isArray(parsed.context)) out.push(...parsed.context);
    if (parsed.message && typeof parsed.message === "object") out.push(parsed.message);
    if (Array.isArray(parsed.after)) out.push(...parsed.after);
    return out;
  }
  return [];
}

function readBaysideMetadataRecords(session: string, sessionsRoot: string): any[] {
  const keys = sessionLookupKeys(session);
  if (keys.length === 0) return [];
  const dbPath = path.join(path.dirname(sessionsRoot), "bayside.sqlite");
  if (!existsSync(dbPath)) return [];
  const req = createRequire(import.meta.url);
  let db: any;
  try {
    try {
      const bunSqlite = req("bun:sqlite");
      db = new bunSqlite.Database(dbPath, { readonly: true });
    } catch {
      const nodeSqlite = req("node:sqlite");
      db = new nodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    }
    const out: any[] = [];
    for (const key of keys) {
      let rows = db
        .prepare("SELECT kind, body FROM bayside_events WHERE session = ? AND kind IN ('custom', 'message', 'input') ORDER BY seq ASC")
        .all(key);
      if ((!Array.isArray(rows) || rows.length === 0) && !key.includes("/")) {
        const meta = db
          .prepare("SELECT session FROM bayside_sessions WHERE session LIKE ? AND session NOT LIKE '%/.migrated' LIMIT 1")
          .get(`%/${key}`);
        if (meta && typeof meta.session === "string" && meta.session !== key) {
          rows = db
            .prepare("SELECT kind, body FROM bayside_events WHERE session = ? AND kind IN ('custom', 'message', 'input') ORDER BY seq ASC")
            .all(meta.session);
        }
      }
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        for (const rec of extractMetadataRecords(row)) {
          if (rec?.role === "user-message-metadata" && Array.isArray(rec.attachments)) {
            out.push(rec);
          }
        }
      }
      if (out.length > 0) break;
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function matchAttachmentInRecords(
  records: any[],
  filename: string,
  attachmentsDir: string | undefined,
  matchedDirs: string[],
  sessionsRoot: string,
): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    if (rec?.role !== "user-message-metadata" || !Array.isArray(rec.attachments)) continue;
    for (const att of rec.attachments) {
      if (!att || typeof att !== "object" || typeof att.path !== "string") continue;
      const attBase = path.basename(att.path);
      if (att.name !== filename && attBase !== filename) continue;
      if (att.path.startsWith("/")) {
        if (existsSync(att.path)) return att.path;
        continue;
      }
      const relName = att.path.replace(/^\.\/attachments\//, "");
      if (attachmentsDir) {
        const candidate = path.join(attachmentsDir, relName);
        if (existsSync(candidate)) return candidate;
      }
      for (const d of matchedDirs) {
        const candidate = path.join(sessionsRoot, d, "attachments", relName);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function resolveAttachmentViaTranscript(
  filename: string,
  session: string,
  attachmentsDir: string | undefined,
  matchedDirs: string[],
  sessionsRoot: string,
): string | undefined {
  if (!session) return undefined;
  try {
    for (const dir of matchedDirs) {
      const records = readJsonlRecords(path.join(sessionsRoot, dir, "messages.jsonl"));
      const hit = matchAttachmentInRecords(records, filename, attachmentsDir, matchedDirs, sessionsRoot);
      if (hit) return hit;
    }
    const baysideRecords = readBaysideMetadataRecords(session, sessionsRoot);
    if (baysideRecords.length > 0) {
      return matchAttachmentInRecords(baysideRecords, filename, attachmentsDir, matchedDirs, sessionsRoot);
    }
  } catch {}
  return undefined;
}

export function resolveAudioPath(
  ref: string,
  body: any,
  ctx: any,
  sessionsRoot = defaultSessionsRoot(),
): string | undefined {
  if (ref.startsWith("/")) {
    return existsSync(ref) ? ref : undefined;
  }

  const filename = ref.replace(/^\.\/attachments\//, "");
  const attachmentsDir = extractAttachmentsDir(body);
  if (attachmentsDir) {
    const candidate = path.join(attachmentsDir, filename);
    if (existsSync(candidate)) return candidate;
  }

  const session = typeof ctx?.session === "string" ? ctx.session.trim() : "";
  const matchedDirs = sessionMatchDirs(session, sessionsRoot);
  for (const dir of matchedDirs) {
    const candidate = path.join(sessionsRoot, dir, "attachments", filename);
    if (existsSync(candidate)) return candidate;
  }

  return resolveAttachmentViaTranscript(
    filename,
    session,
    attachmentsDir,
    matchedDirs,
    sessionsRoot,
  );
}

export function detectSource(body: any): "slack" | "discord" | "cli" {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const t = textOf(msgs[i]);
    const m = t.match(PLATFORM_RE);
    if (m?.[1]) {
      const p = m[1].toLowerCase();
      if (p === "slack") return "slack";
      if (p === "discord") return "discord";
    }
  }
  const sysText = textOfContent(body?.system);
  if (sysText) {
    const m = sysText.match(PLATFORM_RE);
    if (m?.[1]) {
      const p = m[1].toLowerCase();
      if (p === "slack") return "slack";
      if (p === "discord") return "discord";
    }
  }
  return "cli";
}

export type TranscribeResult =
  | { status: "ok"; text: string }
  | { status: "no_speech" }
  | { status: "error"; reason?: string };

export type TranscribeRunner = (
  absPath: string,
  source: "slack" | "discord" | "cli",
  timeoutMs: number,
) => Promise<TranscribeResult>;

function defaultRunner(
  transcribeBin: string,
  extraArgs: string[] = [],
): TranscribeRunner {
  return (absPath, source, timeoutMs) =>
    new Promise((resolve) => {
      const args = ["--source", source, ...extraArgs, absPath];
      execFile(
        transcribeBin,
        args,
        { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (err, stdout) => {
          if (!err) {
            const text = (stdout ?? "").trim();
            if (text) {
              resolve({ status: "ok", text });
            } else {
              resolve({ status: "error", reason: "empty stdout" });
            }
            return;
          }
          const code = (err as any)?.code;
          const killed = Boolean((err as any)?.killed || (err as any)?.signal);
          if (!killed && code === 2) {
            resolve({ status: "no_speech" });
            return;
          }
          resolve({ status: "error", reason: err.message });
        },
      );
    });
}

export interface VoiceTranscribeOptions {
  transcribeBin?: string;
  extraArgs?: string[];
  sessionsRoot?: string;
  timeoutMs?: number;
  runner?: TranscribeRunner;
}

async function applyVoiceTranscribeResult(
  body: any,
  ctx: any,
  opts: VoiceTranscribeOptions = {},
): Promise<{ changed: boolean; newInjection: boolean }> {
  const rawMsgs = body?.messages;
  if (!Array.isArray(rawMsgs) || rawMsgs.length === 0) return { changed: false, newInjection: false };
  const key = sessionKey(body, ctx);
  const existing = stateFor(key);
  const hasPlacements = Boolean(existing && existing.placements.length > 0);
  if (!hasPlacements && isToolTurn(rawMsgs)) {
    return { changed: false, newInjection: false };
  }
  const baseMsgs = hasPlacements ? [...rawMsgs] : rawMsgs;
  let restored = false;
  if (hasPlacements) {
    const hasAssistant = baseMsgs.some((m) => m?.role === "assistant");
    if (!hasAssistant) {
      existing!.placements = [];
    } else {
      restored = restorePlacements(body, key, baseMsgs);
    }
  }

  const msgs = body.messages;
  if (isToolTurn(msgs)) return { changed: restored, newInjection: false };

  const refs = findPendingAudioRefs(msgs);
  if (refs.length === 0) return { changed: restored, newInjection: false };

  const rawBin = opts.transcribeBin ?? ctx?.options?.transcribeBin ?? process.env.VOICE_TRANSCRIBE_BIN;
  const rawBinTrimmed = typeof rawBin === "string" ? rawBin.trim() : "";
  const isPathSpec = rawBinTrimmed.includes("/") || rawBinTrimmed.startsWith("~");
  const transcribeBin = rawBinTrimmed ? expandHome(rawBinTrimmed) : "";
  if (!opts.runner && (!transcribeBin || (isPathSpec && !existsSync(transcribeBin)))) {
    return { changed: restored, newInjection: false };
  }

  const rawRoot = opts.sessionsRoot ?? ctx?.options?.sessionsRoot;
  const sessionsRoot = typeof rawRoot === "string" && rawRoot.trim()
    ? expandHome(rawRoot.trim())
    : defaultSessionsRoot();
  const rawTimeout = opts.timeoutMs ?? ctx?.options?.timeoutMs;
  const timeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
    ? rawTimeout
    : DEFAULT_TIMEOUT_MS;
  const rawExtraArgs = opts.extraArgs ?? ctx?.options?.extraArgs;
  const extraArgs = Array.isArray(rawExtraArgs)
    ? rawExtraArgs.filter((a): a is string => typeof a === "string" && a.length > 0)
    : [];

  const source = detectSource(body);
  const runner = opts.runner ?? defaultRunner(transcribeBin, extraArgs);
  const fallbackBinLabel = transcribeBin || "transcribe";

  const items: Array<
    | { filename: string; kind: "ok"; text: string }
    | { filename: string; kind: "no_speech" }
    | { filename: string; kind: "error"; reason: string; absPath: string }
  > = [];

  for (const ref of refs) {
    const absPath = resolveAudioPath(ref, body, ctx, sessionsRoot);
    if (!absPath) continue;

    const filename = path.basename(absPath);
    const cached = cacheGet(absPath);
    if (cached !== undefined) {
      if (cached.kind === "ok") {
        items.push({ filename, kind: "ok", text: cached.text ?? "" });
      } else {
        items.push({ filename, kind: "no_speech" });
      }
      continue;
    }

    const res = await runner(absPath, source, timeoutMs);
    if (res.status === "ok") {
      cacheSet(absPath, { kind: "ok", text: res.text });
      items.push({ filename, kind: "ok", text: res.text });
    } else if (res.status === "no_speech") {
      cacheSet(absPath, { kind: "no_speech" });
      items.push({ filename, kind: "no_speech" });
    } else {
      items.push({ filename, kind: "error", reason: res.reason || "failed", absPath });
    }
  }

  if (items.length === 0) return { changed: restored, newInjection: false };

  const escapeTranscriptLine = (text: string) => text.replace(/\r?\n/g, " ").replace(/"/g, '\\"').trim();
  const lines = items
    .map((it) => {
      if (it.kind === "no_speech") return `- "" (no speech, file:${it.filename})`;
      if (it.kind === "error") {
        const reason = escapeTranscriptLine(it.reason);
        const extraStr = extraArgs.length ? ` ${extraArgs.join(" ")}` : "";
        return `- [failed: ${reason}] (fallback: ${fallbackBinLabel}${extraStr} --source ${source} "${it.absPath}", file:${it.filename})`;
      }
      return `- "${escapeTranscriptLine(it.text)}" (file:${it.filename})`;
    })
    .join("\n");
  const hasError = items.some((it) => it.kind === "error");
  const instruction = hasError
    ? "For failed clips, run the fallback command above; otherwise quote verbatim (`> ...`, omit if no speech) and answer."
    : "Quote verbatim (`> ...`, omit if no speech), then answer. Do not call `transcribe` or `read_file`.";
  const injectedText = [
    "<system_message>",
    "Voice transcript:",
    lines,
    instruction,
    "</system_message>",
  ].join("\n");

  body.messages = [...msgs, { role: "user", content: injectedText }];
  rememberPlacement(key, {
    afterIdx: baseMsgs.length - 1,
    anchorSig: sigOf(baseMsgs[baseMsgs.length - 1]),
    content: injectedText,
  });
  return { changed: true, newInjection: true };
}

export async function applyVoiceTranscribe(
  body: any,
  ctx: any,
  opts: VoiceTranscribeOptions = {},
): Promise<boolean> {
  return (await applyVoiceTranscribeResult(body, ctx, opts)).changed;
}

export async function onRequest(body: any, ctx: any) {
  if (ctx?.agent !== "aside") return undefined;
  const sess = typeof ctx?.session === "string" ? ctx.session.trim() : "";
  if (sess.startsWith("aside:aux:") || sess.startsWith("aside:worker:")) return undefined;
  if (body?.response_format != null || body?.output_config != null) return undefined;
  try {
    const result = await applyVoiceTranscribeResult(body, ctx);
    if (result.newInjection) console.log(`voice-transcribe: ${sess} injected`);
    return result.changed ? body : undefined;
  } catch {
    return undefined;
  }
}
