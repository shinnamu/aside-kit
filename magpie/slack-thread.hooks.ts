import { execFile } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_TOKEN_ENV = "SLACK_USER_TOKEN";
const TOKEN_CMD_TIMEOUT_MS = 1000;
const FETCH_LIMIT = 12;
const MAX_PRIOR_MESSAGES = 8;
const MAX_BODY_CHARS = 4000;
const MAX_SESSIONS = 500;
const THREAD_MARKER_PREFIX = "<system_message>\nSlack thread context (";
const NATIVE_CONTEXT_PREFIX = "[Context] Chat messages since your last reply:";
const TRUNCATED_SUFFIX = "\n... (truncated)";

export interface SlackThreadMeta {
  channelId: string;
  threadTs: string;
  channelName?: string;
}

export type SlackThreadFetcher = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type SlackThreadTokenLoader = () => string | undefined | Promise<string | undefined>;

export interface SlackThreadOptions {
  fetcher?: SlackThreadFetcher;
  tokenLoader?: SlackThreadTokenLoader;
  ownerUserId?: string;
  ownerName?: string;
  tokenEnv?: string;
  keychainService?: string;
  timeoutMs?: number;
}

interface SlackThreadPlacement {
  afterIdx: number;
  anchorSig: string;
  content: string;
}

interface SlackThreadSessionState {
  attempted: boolean;
  placements: SlackThreadPlacement[];
}

const sessionStates = new Map<string, SlackThreadSessionState>();
const cachedTokens = new Map<string, string | undefined>();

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
      if (hasImageBlock(m) || isWrapperUserMsg(m)) {
        i--;
        continue;
      }
      return false;
    }
    return false;
  }
  return false;
}

export function resetSlackThreadState(): void {
  sessionStates.clear();
  cachedTokens.clear();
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

function stateFor(key: string, create = false): SlackThreadSessionState | undefined {
  let st = sessionStates.get(key);
  if (!st && create) {
    if (sessionStates.size >= MAX_SESSIONS) {
      const oldest = sessionStates.keys().next().value;
      if (oldest !== undefined) sessionStates.delete(oldest);
    }
    st = { attempted: false, placements: [] };
    sessionStates.set(key, st);
  }
  return st;
}

function rememberPlacement(key: string, placement: SlackThreadPlacement): void {
  stateFor(key, true)!.placements.push(placement);
}

export function sigOf(m: any): string {
  const t = textOf(m);
  return `${m?.role ?? ""}:${t.length}:${t.slice(0, 80)}:${t.slice(-80)}`;
}

function restorePlacements(body: any, key: string, baseMsgs: any[]): boolean {
  const st = stateFor(key);
  if (!st || st.placements.length === 0) return false;

  const valid: SlackThreadPlacement[] = [];
  const byAfter = new Map<number, SlackThreadPlacement[]>();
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

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function extractChannelBlockMeta(text: string): SlackThreadMeta | undefined {
  if (!text || !text.includes("channel:") || !text.includes("thread_id:") || !text.includes("slack:")) {
    return undefined;
  }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(/^(\s*)channel:\s*$/);
    if (!head) continue;
    const baseIndent = head[1].length;
    const fields: Record<string, string> = {};
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) continue;
      if (line.trim().startsWith("```") || line.trim().startsWith("</system_message>")) break;
      const indentMatch = line.match(/^(\s*)/);
      const indent = indentMatch ? indentMatch[1].length : 0;
      if (indent <= baseIndent) break;
      const kv = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.*?)\s*$/);
      if (kv) {
        fields[kv[1]] = unquoteYamlScalar(kv[2]);
      }
    }
    if ((fields.platform ?? "").toLowerCase() !== "slack") continue;
    const idMatch = (fields.id ?? "").match(/^slack:([CG][A-Za-z0-9]+)$/);
    if (!idMatch) continue;
    const threadMatch = (fields.thread_id ?? "").match(/^slack:([CG][A-Za-z0-9]+):(\d+\.\d+)$/);
    if (!threadMatch || threadMatch[1] !== idMatch[1]) continue;
    const rawName = fields.name ?? "";
    const channelName = rawName && rawName !== "null" && rawName !== "~" ? rawName : undefined;
    return {
      channelId: idMatch[1],
      threadTs: threadMatch[2],
      ...(channelName ? { channelName } : {}),
    };
  }
  return undefined;
}

export function parseSlackThreadMeta(body: any): SlackThreadMeta | undefined {
  if (Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      const meta = extractChannelBlockMeta(textOf(msg));
      if (meta) return meta;
    }
  }
  const sysText = textOfContent(body?.system);
  if (sysText) {
    const meta = extractChannelBlockMeta(sysText);
    if (meta) return meta;
  }
  return undefined;
}

function isEligibleRequest(body: any, ctx: any): boolean {
  if (ctx?.agent !== "aside") return false;
  const sess = typeof ctx?.session === "string" ? ctx.session.trim() : "";
  if (sess.startsWith("aside:aux:") || sess.startsWith("aside:worker:")) return false;
  if (body?.response_format != null || body?.output_config != null) return false;
  return true;
}

function hasSlackThreadMarker(msgs: any[]): boolean {
  if (!Array.isArray(msgs)) return false;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role !== "user") continue;
    if (textOf(m).includes(THREAD_MARKER_PREFIX)) return true;
  }
  return false;
}

function readKeychainToken(service: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "security",
      ["find-generic-password", "-s", service, "-w"],
      { encoding: "utf8", timeout: TOKEN_CMD_TIMEOUT_MS },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        const tok = (stdout ?? "").trim();
        resolve(tok || undefined);
      },
    );
  });
}

async function loadToken(opts: SlackThreadOptions, ctx: any): Promise<string | undefined> {
  if (opts.tokenLoader) {
    try {
      const tok = await opts.tokenLoader();
      return typeof tok === "string" && tok.trim() ? tok.trim() : undefined;
    } catch {
      return undefined;
    }
  }
  const rawEnvName = opts.tokenEnv ?? ctx?.options?.tokenEnv;
  const tokenEnv = typeof rawEnvName === "string" && rawEnvName.trim() ? rawEnvName.trim() : DEFAULT_TOKEN_ENV;
  const envToken = process.env[tokenEnv]?.trim();
  if (envToken) return envToken;
  const rawService = opts.keychainService ?? ctx?.options?.keychainService;
  const service = typeof rawService === "string" ? rawService.trim() : "";
  if (!service || process.platform !== "darwin") return undefined;
  const cached = cachedTokens.get(service);
  if (cached) return cached;
  const tok = await readKeychainToken(service);
  if (tok) cachedTokens.set(service, tok);
  return tok;
}

function extractInlineRichText(el: any): string {
  if (!el || typeof el !== "object") return "";
  if (typeof el.text === "string") return el.text;
  if (Array.isArray(el.elements)) {
    const inner = el.elements.map(extractInlineRichText).join("");
    if (el.type === "rich_text_list") return inner;
    return inner;
  }
  if (el.type === "user" && typeof el.user_id === "string") return `<@${el.user_id}>`;
  if (el.type === "channel" && typeof el.channel_id === "string") return `<#${el.channel_id}>`;
  if (el.type === "link" && typeof el.url === "string") return el.url;
  return "";
}

function extractRichTextBlock(block: any): string {
  if (!Array.isArray(block?.elements)) return "";
  const parts: string[] = [];
  for (const el of block.elements) {
    if (!el || typeof el !== "object") continue;
    if (el.type === "rich_text_list" && Array.isArray(el.elements)) {
      for (const item of el.elements) {
        const line = extractInlineRichText(item).trim();
        if (line) parts.push(line);
      }
      continue;
    }
    const line = extractInlineRichText(el).trim();
    if (line) parts.push(line);
  }
  return parts.join("\n").trim();
}

function extractBlockText(block: any): string {
  if (!block || typeof block !== "object") return "";
  if (block.type === "markdown" && typeof block.text === "string") {
    return block.text.trim();
  }
  if (block.type === "rich_text") {
    return extractRichTextBlock(block);
  }
  const parts: string[] = [];
  if (typeof block.text?.text === "string" && block.text.text.trim()) {
    parts.push(block.text.text.trim());
  } else if (typeof block.text === "string" && block.text.trim()) {
    parts.push(block.text.trim());
  }
  if (Array.isArray(block.fields)) {
    for (const f of block.fields) {
      if (typeof f?.text === "string" && f.text.trim()) parts.push(f.text.trim());
    }
  }
  if (block.type === "context" && Array.isArray(block.elements)) {
    for (const el of block.elements) {
      if (typeof el?.text === "string" && el.text.trim()) parts.push(el.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function extractSlackMessageText(m: any): string {
  const direct = typeof m?.text === "string" ? m.text.replace(/\r\n/g, "\n").trim() : "";
  if (direct) return direct;
  if (!Array.isArray(m?.blocks)) return "";
  const parts: string[] = [];
  for (const b of m.blocks) {
    const t = extractBlockText(b);
    if (t) parts.push(t);
  }
  return parts.join("\n").replace(/\r\n/g, "\n").trim();
}

function resolveSlackAuthor(m: any, ownerUserId?: string, ownerName?: string): string {
  const isBot = Boolean(m?.bot_id || m?.bot_profile || m?.subtype === "bot_message");
  const username = typeof m?.username === "string" ? m.username.trim() : "";
  if (isBot && username) return username;

  const botProfileName = typeof m?.bot_profile?.name === "string" ? m.bot_profile.name.trim() : "";
  if (botProfileName) return botProfileName;

  const user = typeof m?.user === "string" ? m.user.trim() : "";
  if (!isBot && ownerUserId && ownerName && user === ownerUserId) return ownerName;

  if (isBot) return "Bot";
  if (username) return username;

  return user || "User";
}

function stripSystemWrappers(text: string): string {
  return text
    .replace(/<(?:system_message|system-reminder|recalled_memories)>[\s\S]*?<\/(?:system_message|system-reminder|recalled_memories)>/g, "\n")
    .trim();
}

function getLatestUserText(msgs: any[]): string {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role !== "user" || isWrapperUserMsg(m)) continue;
    return stripSystemWrappers(textOf(m).replace(/\r\n/g, "\n"));
  }
  return "";
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function consumeMatchingUserTail(
  m: any,
  msgText: string,
  remainingUserText: string,
  ownerUserId?: string,
): { matched: boolean; nextRemaining: string } {
  if (!msgText || !remainingUserText) return { matched: false, nextRemaining: remainingUserText };
  if (remainingUserText === msgText) return { matched: true, nextRemaining: "" };

  const isOwner = Boolean(ownerUserId && m?.user === ownerUserId);
  if (!isOwner) {
    return { matched: false, nextRemaining: remainingUserText };
  }

  const ownerTag = `<@${escapeRegex(ownerUserId!)}>`;
  const prefixRe = new RegExp(`(?:${ownerTag}|[^\\n:]+):\\s*$`);

  if (remainingUserText.endsWith(msgText)) {
    const boundaryIdx = remainingUserText.length - msgText.length;
    const prevChar = boundaryIdx > 0 ? remainingUserText[boundaryIdx - 1] : "\n";
    if (boundaryIdx === 0 || /\s|:/.test(prevChar)) {
      const next = remainingUserText
        .slice(0, boundaryIdx)
        .replace(prefixRe, "")
        .trim();
      return { matched: true, nextRemaining: next };
    }
  }

  const idx = remainingUserText.lastIndexOf(msgText);
  if (idx !== -1) {
    const before = idx === 0 ? "\n" : remainingUserText[idx - 1];
    const afterIdx = idx + msgText.length;
    const after = afterIdx >= remainingUserText.length ? "\n" : remainingUserText[afterIdx];
    if ((idx === 0 || /\s|:/.test(before)) && (afterIdx === remainingUserText.length || after === "\n")) {
      const next = (remainingUserText.slice(0, idx) + remainingUserText.slice(afterIdx)).trim();
      return { matched: true, nextRemaining: next };
    }
  }

  return { matched: false, nextRemaining: remainingUserText };
}

function extractNativeContextText(msgs: any[]): string {
  const parts: string[] = [];
  for (const m of msgs) {
    if (m?.role !== "user" || isWrapperUserMsg(m)) continue;
    const t = textOf(m).replace(/\r\n/g, "\n");
    const idx = t.indexOf(NATIVE_CONTEXT_PREFIX);
    if (idx !== -1) {
      parts.push(t.slice(idx));
    }
  }
  return parts.join("\n");
}

function formatEntry(author: string, text: string): string {
  const lines = text.split("\n");
  const formatted = lines.map((line, idx) => {
    if (idx === 0) return `- ${author}: ${line}`;
    return line.length > 0 ? `  ${line}` : "";
  });
  return formatted.join("\n");
}

function formatSlackThreadMessage(
  meta: SlackThreadMeta,
  entries: Array<{ author: string; text: string }>,
): string {
  const selected =
    entries.length > MAX_PRIOR_MESSAGES
      ? [entries[0], ...entries.slice(-(MAX_PRIOR_MESSAGES - 1))]
      : entries;

  let bodyText = selected.map((e) => formatEntry(e.author, e.text)).join("\n");
  if (bodyText.length > MAX_BODY_CHARS) {
    const keepLen = Math.max(0, MAX_BODY_CHARS - TRUNCATED_SUFFIX.length);
    bodyText = bodyText.slice(0, keepLen).trimEnd() + TRUNCATED_SUFFIX;
  }

  const channelLabel = meta.channelName || meta.channelId;
  return [
    "<system_message>",
    `Slack thread context (${channelLabel}, ${meta.threadTs}):`,
    bodyText,
    "Do not call `channel.fetchMessages` unless you need newer messages or reactions.",
    "</system_message>",
  ].join("\n");
}

export async function applySlackThreadResult(
  body: any,
  ctx: any,
  opts: SlackThreadOptions = {},
): Promise<{ changed: boolean; newInjection: boolean }> {
  if (!isEligibleRequest(body, ctx)) return { changed: false, newInjection: false };

  const rawMsgs = body?.messages;
  if (!Array.isArray(rawMsgs) || rawMsgs.length === 0) {
    return { changed: false, newInjection: false };
  }

  const key = sessionKey(body, ctx);
  const existing = stateFor(key);
  const hasPlacements = Boolean(existing && existing.placements.length > 0);
  if (!hasPlacements && isToolTurn(rawMsgs)) {
    return { changed: false, newInjection: false };
  }

  const baseMsgs = hasPlacements ? [...rawMsgs] : rawMsgs;
  let restored = false;
  if (hasPlacements) {
    restored = restorePlacements(body, key, baseMsgs);
  }

  const msgs = body.messages;
  if (isToolTurn(msgs)) return { changed: restored, newInjection: false };

  if (existing?.attempted) {
    return { changed: restored, newInjection: false };
  }

  const hasAssistant = baseMsgs.some((m) => m?.role === "assistant");
  if (hasAssistant) {
    return { changed: restored, newInjection: false };
  }

  if (hasSlackThreadMarker(msgs)) {
    stateFor(key, true)!.attempted = true;
    return { changed: restored, newInjection: false };
  }

  const meta = parseSlackThreadMeta(body);
  if (!meta) {
    return { changed: restored, newInjection: false };
  }

  const st = stateFor(key, true)!;
  st.attempted = true;

  const token = await loadToken(opts, ctx);
  if (!token) {
    return { changed: restored, newInjection: false };
  }

  const rawTimeout = opts.timeoutMs ?? ctx?.options?.timeoutMs;
  const timeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
    ? rawTimeout
    : DEFAULT_TIMEOUT_MS;
  const rawOwner = opts.ownerUserId ?? ctx?.options?.ownerUserId;
  const ownerUserId = typeof rawOwner === "string" && rawOwner.trim() ? rawOwner.trim() : undefined;
  const rawOwnerName = opts.ownerName ?? ctx?.options?.ownerName;
  const ownerName = typeof rawOwnerName === "string" && rawOwnerName.trim() ? rawOwnerName.trim() : undefined;
  const fetcher = opts.fetcher ?? fetch;
  const url =
    `https://slack.com/api/conversations.replies` +
    `?channel=${encodeURIComponent(meta.channelId)}` +
    `&ts=${encodeURIComponent(meta.threadTs)}` +
    `&limit=${FETCH_LIMIT}`;

  let data: any;
  try {
    const res = await fetcher(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res?.ok) return { changed: restored, newInjection: false };
    data = await res.json();
  } catch {
    return { changed: restored, newInjection: false };
  }

  if (!data?.ok || !Array.isArray(data.messages) || data.messages.length <= 1) {
    return { changed: restored, newInjection: false };
  }

  let remainingUserText = getLatestUserText(msgs);
  const rawSlackMsgs = [...data.messages];
  while (rawSlackMsgs.length > 0) {
    const tail = rawSlackMsgs[rawSlackMsgs.length - 1];
    const tailText = extractSlackMessageText(tail);
    if (!tailText) {
      rawSlackMsgs.pop();
      continue;
    }
    const match = consumeMatchingUserTail(tail, tailText, remainingUserText, ownerUserId);
    if (!match.matched) break;
    rawSlackMsgs.pop();
    remainingUserText = match.nextRemaining;
  }

  const priorEntries = rawSlackMsgs
    .map((m) => ({ author: resolveSlackAuthor(m, ownerUserId, ownerName), text: extractSlackMessageText(m) }))
    .filter((e) => e.text.length > 0);

  if (priorEntries.length === 0) {
    return { changed: restored, newInjection: false };
  }

  const nativeContext = extractNativeContextText(msgs);
  if (nativeContext && priorEntries.every((e) => nativeContext.includes(e.text))) {
    return { changed: restored, newInjection: false };
  }

  const injectedText = formatSlackThreadMessage(meta, priorEntries);
  const anchorIdx = baseMsgs.length - 1;
  body.messages = [...msgs, { role: "user", content: injectedText }];
  rememberPlacement(key, {
    afterIdx: anchorIdx,
    anchorSig: sigOf(baseMsgs[anchorIdx]),
    content: injectedText,
  });

  return { changed: true, newInjection: true };
}

export async function applySlackThread(
  body: any,
  ctx: any,
  opts: SlackThreadOptions = {},
): Promise<boolean> {
  return (await applySlackThreadResult(body, ctx, opts)).changed;
}

export async function onRequest(body: any, ctx: any) {
  if (!isEligibleRequest(body, ctx)) return undefined;
  const sess = typeof ctx?.session === "string" ? ctx.session.trim() : "";
  try {
    const result = await applySlackThreadResult(body, ctx);
    if (result.newInjection) console.log(`slack-thread: ${sess} injected`);
    return result.changed ? body : undefined;
  } catch {
    return undefined;
  }
}
