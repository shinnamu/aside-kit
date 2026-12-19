import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isValidResponseUrl } from "../gate.mjs";
import { buildTableBlock, tableCell, tableLinkCell } from "./table.mjs";

const DAY_MS = 86_400_000;

const LIST_ROUTINES_SQL =
  "SELECT r.id, r.name, r.status, r.rrule, r.next_run_at, r.prompt, r.session_config, r.channel_id, " +
  "(SELECT COUNT(*) FROM sessions s WHERE s.routine_id = r.id) AS run_count, " +
  "(SELECT MAX(s.created_at) FROM sessions s WHERE s.routine_id = r.id) AS last_run_at, " +
  "(SELECT s.status FROM sessions s WHERE s.routine_id = r.id ORDER BY s.created_at DESC LIMIT 1) AS last_run_status " +
  "FROM routines r " +
  "WHERE r.deleted_at IS NULL AND r.status IN ('active', 'paused') " +
  "ORDER BY CASE r.status WHEN 'active' THEN 0 ELSE 1 END, " +
  "CASE WHEN r.next_run_at IS NULL THEN 1 ELSE 0 END, r.next_run_at ASC";

const ROUTINE_BY_ID_SQL =
  "SELECT r.id, r.name, r.status, r.rrule, r.next_run_at, r.prompt, r.session_config, r.channel_id, " +
  "(SELECT COUNT(*) FROM sessions s WHERE s.routine_id = r.id) AS run_count, " +
  "(SELECT MAX(s.created_at) FROM sessions s WHERE s.routine_id = r.id) AS last_run_at, " +
  "(SELECT s.status FROM sessions s WHERE s.routine_id = r.id ORDER BY s.created_at DESC LIMIT 1) AS last_run_status " +
  "FROM routines r WHERE r.id = ? AND r.deleted_at IS NULL LIMIT 1";

const ROUTINE_RUNS_SQL =
  "SELECT id, title, status, created_at, updated_at FROM sessions " +
  "WHERE routine_id = ? ORDER BY created_at DESC LIMIT ?";

let sqliteModulePromise = null;

async function getDatabaseSync() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import("node:sqlite")
      .then((mod) => (typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null))
      .catch(() => null);
  }
  return sqliteModulePromise;
}

const errorText = (error) => String(error?.message || error || "unknown").split("\n")[0];

const expandHome = (value, homeDir = os.homedir()) => {
  if (value === "~") return homeDir;
  if (typeof value === "string" && value.startsWith("~/")) return path.join(homeDir, value.slice(2));
  return value;
};

export const defaultStateDbPath = (homeDir = os.homedir()) => path.join(homeDir, ".aside", "u", "0", "state.db");

const sqlLiteral = (value) => {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return `'${String(value).replace(/'/g, "''")}'`;
};

function interpolateSql(sql, params) {
  let idx = 0;
  return sql.replace(/\?/g, () => sqlLiteral(params[idx++]));
}

async function queryAllSqlite(dbPath, sql, params = []) {
  const DatabaseSync = await getDatabaseSync();
  if (DatabaseSync) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      return db.prepare(sql).all(...params);
    } finally {
      try { db?.close(); } catch {}
    }
  }
  const rendered = interpolateSql(sql, params);
  const raw = execFileSync("sqlite3", ["-readonly", "-json", dbPath, rendered], { encoding: "utf8", timeout: 10000 }).trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

function normalizeRoutine(row) {
  if (!row || typeof row !== "object") return row;
  const nextRunAt = row.nextRunAt ?? row.next_run_at ?? "";
  const channelId = row.channelId ?? row.channel_id ?? "";
  const sessionConfig = row.sessionConfig ?? row.session_config ?? null;
  const runCount = Number(row.runCount ?? row.run_count ?? 0) || 0;
  const lastRunAt = row.lastRunAt ?? row.last_run_at ?? null;
  const lastRunStatus = row.lastRunStatus ?? row.last_run_status ?? "";
  return {
    ...row,
    id: row.id ?? "",
    name: row.name ?? "",
    status: row.status ?? "",
    rrule: row.rrule ?? "",
    prompt: row.prompt ?? "",
    nextRunAt,
    channelId,
    sessionConfig,
    runCount,
    lastRunAt,
    lastRunStatus,
  };
}

function normalizeRun(row) {
  if (!row || typeof row !== "object") return row;
  const createdAt = row.createdAt ?? row.created_at ?? null;
  const updatedAt = row.updatedAt ?? row.updated_at ?? null;
  return {
    ...row,
    id: row.id ?? "",
    title: row.title ?? "",
    status: row.status ?? "",
    createdAt,
    updatedAt,
  };
}

function normalizeEdge(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rawStatus = raw.status !== undefined && raw.status !== null ? String(raw.status).trim().toLowerCase() : "";
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : rawStatus !== "disabled";
  const status = rawStatus || (enabled ? "active" : "disabled");
  return {
    id: raw.id ?? "",
    name: raw.name ?? "",
    enabled,
    status,
    expires: raw.expires ?? null,
    once: Boolean(raw.once),
    firedAt: raw.firedAt ?? raw.fired_at ?? null,
    lastState: raw.lastState ?? raw.last_state ?? "",
    lastCheckedAt: raw.lastCheckedAt ?? raw.last_checked_at ?? null,
    lastError: raw.lastError ?? raw.last_error ?? null,
    channel: raw.channel ?? "",
    channelName: raw.channelName ?? raw.channel_name ?? "",
  };
}

function normalizeEdgesPayload(raw) {
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) {
    return { ok: true, watches: raw.map(normalizeEdge).filter(Boolean) };
  }
  if (typeof raw === "object") {
    if (raw.ok === false) {
      return { ok: false, error: errorText(raw.error || "unknown error") };
    }
    if (raw.ok === true || Array.isArray(raw.watches)) {
      const list = Array.isArray(raw.watches) ? raw.watches : [];
      return { ...raw, ok: true, watches: list.map(normalizeEdge).filter(Boolean) };
    }
    return { ok: false, error: errorText(raw.error || "invalid edges payload") };
  }
  return { ok: false, error: "invalid edges payload" };
}

export function readEdgesFromCmd(edgeCmd, { timeoutMs = 5000 } = {}) {
  const rawCmd = typeof edgeCmd === "string" ? edgeCmd.trim() : "";
  if (!rawCmd) return Promise.resolve({ ok: false, error: "edge command missing" });
  const cmd = expandHome(rawCmd);
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        ["ls", "--json"],
        { encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            resolve({ ok: false, error: errorText(error) });
            return;
          }
          try {
            const parsed = JSON.parse(String(stdout || ""));
            const list = Array.isArray(parsed) ? parsed : parsed?.watches;
            if (!Array.isArray(list)) {
              resolve({ ok: false, error: "edge ls --json: watches array missing" });
              return;
            }
            resolve({ ok: true, watches: list.map(normalizeEdge).filter(Boolean) });
          } catch (parseError) {
            resolve({ ok: false, error: errorText(parseError) });
          }
        },
      );
    } catch (spawnError) {
      resolve({ ok: false, error: errorText(spawnError) });
    }
  });
}

const escapeMrkdwn = (value) => String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const clipText = (value, max = 2900) => {
  const text = String(value || "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const clipPlain = (value, max = 24) => {
  const text = String(value || "").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const resolveLocale = (locale) => {
  const raw = String(locale || "").trim().toLowerCase();
  return raw.startsWith("ko") ? "ko" : "en";
};

const resolveNowMs = (now) => {
  if (now instanceof Date) return now.getTime();
  if (typeof now === "number" && Number.isFinite(now)) return now;
  return Date.now();
};

function zonedParts(ms, timeZone) {
  const opts = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  if (timeZone) opts.timeZone = timeZone;
  const parts = {};
  for (const p of new Intl.DateTimeFormat("en-GB", opts).formatToParts(ms)) {
    parts[p.type] = p.value;
  }
  return parts;
}

function formatClockNow(now, timeZone) {
  const parts = zonedParts(resolveNowMs(now), timeZone);
  return `${parts.hour}:${parts.minute}`;
}

const DAY_NAMES = { SU: "Sunday", MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday" };
const SHORT_DAYS = { SU: "Sun", MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat" };
const KO_DAYS = { SU: "일", MO: "월", TU: "화", WE: "수", TH: "목", FR: "금", SA: "토" };
const KO_DAY_ORDER = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const WEEKDAY_SET = new Set(["MO", "TU", "WE", "TH", "FR"]);
const WEEKEND_SET = new Set(["SA", "SU"]);
const CHANNEL_ID_RE = /^[CGD][A-Z0-9]+$/i;
const SCHEDULE_SEGMENT_RE = /^(?:(?:매일|평일|주말|매주|매달|격주|1회|[월화수목금토일](?:[·,/\s~-]+[월화수목금토일])*|every\s+\S+)\s+.*\d{1,2}:\d{2}|(?:매일|평일|주말|1회)\s*$|\d{1,2}:\d{2}(?:[·,\s]+\d{1,2}:\d{2})*)$/i;

function formatDayRange(days, map, joiner, rangeJoiner) {
  const ordered = [...days].sort((a, b) => KO_DAY_ORDER.indexOf(a) - KO_DAY_ORDER.indexOf(b));
  if (ordered.length >= 3) {
    const first = KO_DAY_ORDER.indexOf(ordered[0]);
    const contiguous = ordered.every((day, idx) => KO_DAY_ORDER.indexOf(day) === first + idx);
    if (contiguous) return `${map[ordered[0]]}${rangeJoiner}${map[ordered[ordered.length - 1]]}`;
  }
  return ordered.map((day) => map[day]).join(joiner);
}

const isOneOffRoutineItem = (item) => {
  if (item?.isOneOff) return true;
  const rrule = String(item?.rrule || "");
  const name = String(item?.name || "");
  return /(?:^|;)COUNT=1(?:;|$)/i.test(rrule) || /(?:^|;)UNTIL=/i.test(rrule) || /(?:^|\s)1회(?:\s|·|$)/.test(name);
};

function countRoutines(routines) {
  let active = 0;
  let oneOff = 0;
  let paused = 0;
  for (const item of routines) {
    if (item?.status === "active") {
      active += 1;
      if (isOneOffRoutineItem(item)) oneOff += 1;
    } else if (item?.status === "paused") {
      paused += 1;
    }
  }
  return { active, regular: active - oneOff, oneOff, paused };
}

export async function readRoutinesFromDb(dbPath = defaultStateDbPath(), options = {}) {
  const resolved = expandHome(dbPath || defaultStateDbPath());
  if (!resolved || !existsSync(resolved)) {
    return { ok: false, error: `Aside state.db unavailable: ${resolved || "missing path"} not found` };
  }
  try {
    const rows = await queryAllSqlite(resolved, LIST_ROUTINES_SQL, []);
    const routines = rows.map(normalizeRoutine);
    return {
      ok: true,
      measuredAt: formatClockNow(options.now, options.timeZone),
      counts: countRoutines(routines),
      routines,
    };
  } catch (error) {
    return { ok: false, error: `Aside state.db unavailable: ${errorText(error)}` };
  }
}

export async function readRoutineById(id, dbPath = defaultStateDbPath()) {
  const resolved = expandHome(dbPath || defaultStateDbPath());
  if (!resolved || !id || !existsSync(resolved)) return null;
  try {
    const rows = await queryAllSqlite(resolved, ROUTINE_BY_ID_SQL, [String(id)]);
    return rows[0] ? normalizeRoutine(rows[0]) : null;
  } catch {
    return null;
  }
}

export async function readRoutineRuns(id, dbPath = defaultStateDbPath(), limit = 10) {
  const resolved = expandHome(dbPath || defaultStateDbPath());
  if (!resolved || !id || !existsSync(resolved)) return [];
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 10)));
  try {
    const rows = await queryAllSqlite(resolved, ROUTINE_RUNS_SQL, [String(id), safeLimit]);
    return rows.map(normalizeRun);
  } catch {
    return [];
  }
}

const parseRruleMap = (rrule) => {
  const source = String(rrule || "").trim();
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line = lines.find((l) => /^RRULE:/i.test(l)) || lines.find((l) => /(?:^|;)FREQ=/i.test(l)) || "";
  const map = {};
  for (const part of line.replace(/^RRULE:/i, "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) map[part.slice(0, idx).trim().toUpperCase()] = part.slice(idx + 1).trim().toUpperCase();
  }
  return map;
};

const formatRruleClock = (map, nextRunIso, timeZone) => {
  if (map.BYHOUR) {
    const hours = [...new Set(
      map.BYHOUR.split(",").map((v) => Number(v.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 23),
    )].sort((a, b) => a - b);
    const minuteRaw = Number(String(map.BYMINUTE ?? "0").split(",")[0].trim());
    const mm = String(Number.isInteger(minuteRaw) && minuteRaw >= 0 && minuteRaw <= 59 ? minuteRaw : 0).padStart(2, "0");
    if (hours.length > 0) return hours.map((h) => `${String(h).padStart(2, "0")}:${mm}`).join(", ");
  }
  if (nextRunIso) {
    const ms = Date.parse(nextRunIso);
    if (!Number.isNaN(ms)) {
      const p = zonedParts(ms, timeZone);
      return `${p.hour}:${p.minute}`;
    }
  }
  return "";
};

const formatScheduleText = (rawItem, lang, timeZone) => {
  const item = normalizeRoutine(rawItem);
  if (item?.scheduleLabel) return String(item.scheduleLabel);
  const map = parseRruleMap(item?.rrule);
  const ko = lang === "ko";
  if (Number(map.COUNT || 0) === 1) return ko ? "1회" : "Once";
  const freq = map.FREQ || "";
  if (!freq) return "";
  const interval = Math.max(1, Number(map.INTERVAL || 1) || 1);
  const clock = formatRruleClock(map, item?.nextRunAt, timeZone);
  if (freq === "DAILY") {
    const base = ko ? (interval === 1 ? "매일" : `${interval}일마다`) : (interval === 1 ? "Every day" : `Every ${interval} days`);
    return clock ? `${base} ${clock}` : base;
  }
  if (freq === "WEEKLY") {
    const days = [...new Set(String(map.BYDAY || "").split(",").map((d) => d.trim()).filter((d) => Boolean(DAY_NAMES[d])))];
    if (days.length === 0) {
      const base = ko ? (interval === 1 ? "매주" : `${interval}주마다`) : (interval === 1 ? "Every week" : `Every ${interval} weeks`);
      return clock ? `${base} ${clock}` : base;
    }
    if (interval === 1 && days.length === 5 && days.every((d) => WEEKDAY_SET.has(d))) {
      const base = ko ? "평일" : "Every weekday";
      return clock ? `${base} ${clock}` : base;
    }
    if (interval === 1 && days.length === 2 && days.every((d) => WEEKEND_SET.has(d))) {
      const base = ko ? "주말" : "Every weekend";
      return clock ? `${base} ${clock}` : base;
    }
    if (ko) {
      const dayLabel = days.length === 1 ? KO_DAYS[days[0]] : formatDayRange(days, KO_DAYS, "·", "~");
      const base = interval === 1 ? (days.length === 1 ? `매주 ${dayLabel}` : dayLabel) : `${interval}주마다 ${dayLabel}`;
      return clock ? `${base} ${clock}` : base;
    }
    const dayLabel = days.length === 1 ? DAY_NAMES[days[0]] : formatDayRange(days, SHORT_DAYS, ", ", "-");
    const base = interval === 1 ? `Every ${dayLabel}` : `Every ${interval} weeks on ${dayLabel}`;
    return clock ? `${base} ${clock}` : base;
  }
  if (freq === "HOURLY") return ko ? (interval === 1 ? "매시간" : `${interval}시간마다`) : (interval === 1 ? "Every hour" : `Every ${interval} hours`);
  if (freq === "MINUTELY") return ko ? (interval === 1 ? "매분" : `${interval}분마다`) : (interval === 1 ? "Every minute" : `Every ${interval} minutes`);
  if (freq === "MONTHLY") return ko ? (interval === 1 ? "매달" : `${interval}개월마다`) : (interval === 1 ? "Every month" : `Every ${interval} months`);
  if (freq === "YEARLY") return ko ? (interval === 1 ? "매년" : `${interval}년마다`) : (interval === 1 ? "Every year" : `Every ${interval} years`);
  return "";
};

const formatNextRunLabel = (iso, lang, nowMs = Date.now(), timeZone) => {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const p = zonedParts(ms, timeZone);
  const np = zonedParts(nowMs, timeZone);
  const diff = (
    Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) -
    Date.UTC(Number(np.year), Number(np.month) - 1, Number(np.day))
  ) / DAY_MS;
  const hhmm = `${p.hour}:${p.minute}`;
  if (lang === "ko") {
    if (diff === 0) return `다음 오늘 ${hhmm}`;
    if (diff === 1) return `다음 내일 ${hhmm}`;
    const weekday = new Intl.DateTimeFormat("ko-KR", { ...(timeZone ? { timeZone } : {}), weekday: "short" }).format(ms);
    return `다음 ${Number(p.month)}/${Number(p.day)}(${weekday}) ${hhmm}`;
  }
  if (diff === 0) return `today ${hhmm}`;
  if (diff === 1) return `tomorrow ${hhmm}`;
  const dateLabel = new Intl.DateTimeFormat("en-US", { ...(timeZone ? { timeZone } : {}), month: "short", day: "numeric" }).format(ms);
  return `${dateLabel} ${hhmm}`;
};

const formatEpoch = (value, lang, timeZone) => {
  if (value === null || value === undefined || value === "") return "";
  let ms = NaN;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    ms = value > 1e12 ? value : value * 1000;
  } else if (typeof value === "string") {
    const asNum = Number(value);
    if (Number.isFinite(asNum) && asNum > 0) ms = asNum > 1e12 ? asNum : asNum * 1000;
    else ms = Date.parse(value);
  }
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const p = zonedParts(ms, timeZone);
  if (lang === "ko") return `${Number(p.month)}/${Number(p.day)} ${p.hour}:${p.minute}`;
  const datePart = new Intl.DateTimeFormat("en-US", { ...(timeZone ? { timeZone } : {}), month: "short", day: "numeric" }).format(ms);
  return `${datePart}, ${p.hour}:${p.minute}`;
};

const formatRunStatus = (status, lang) => {
  const s = String(status || "").toLowerCase();
  if (lang === "ko") {
    if (s === "idle" || s === "completed") return "완료";
    if (s === "running" || s === "working" || s === "active") return "실행 중";
    if (s === "error" || s === "failed") return "실패";
    return s || "알 수 없음";
  }
  if (s === "idle" || s === "completed") return "Completed";
  if (s === "running" || s === "working" || s === "active") return "Running";
  if (s === "error" || s === "failed") return "Failed";
  return s ? s[0].toUpperCase() + s.slice(1) : "Unknown";
};

const toEpochSeconds = (value) => {
  if (value === null || value === undefined || value === "") return NaN;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n / 1000 : n;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? NaN : parsed / 1000;
};

const formatDuration = (startVal, endVal) => {
  const startSec = toEpochSeconds(startVal);
  const endSec = toEpochSeconds(endVal);
  const diff = endSec - startSec;
  if (!Number.isFinite(diff) || diff <= 0) return "";
  if (diff < 60) return `${Math.round(diff)}s`;
  const mins = Math.floor(diff / 60);
  const secs = Math.round(diff % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
};

function formatModelMrkdwn(sessionConfigRaw) {
  if (!sessionConfigRaw) return "";
  let cfg;
  try {
    cfg = typeof sessionConfigRaw === "string" ? JSON.parse(sessionConfigRaw) : sessionConfigRaw;
  } catch {
    return "";
  }
  const m = cfg?.model;
  if (!m) return "";
  const id = String(m.modelId || m.provider || "").replace(/`/g, "").trim();
  if (!id) return "";
  const effort = m.thinkingLevel && m.thinkingLevel !== "off" ? ` (${escapeMrkdwn(m.thinkingLevel)})` : "";
  return `\`${escapeMrkdwn(id)}\`${effort}`;
}

const resolveChannelMarkup = (channelId, channelTag, channelMap) => {
  if (channelId) return `<#${channelId}>`;
  if (!channelTag) return "";
  const key = channelTag.toLowerCase();
  const mapped = channelMap && typeof channelMap === "object" ? (channelMap[key] || channelMap[channelTag] || "") : "";
  if (typeof mapped === "string" && CHANNEL_ID_RE.test(mapped.trim())) return `<#${mapped.trim()}>`;
  return escapeMrkdwn(`#${channelTag}`);
};

const parseRoutineDisplay = (rawItem, hasSchedule, channelMap) => {
  const item = normalizeRoutine(rawItem);
  const rawName = String(item?.name || "").replace(/\s*\([^()\n]{1,60}\)\s*$/, "").trim();
  const match = /^\[([^\]]+)\]\s*(.*)$/.exec(rawName);
  let title = rawName;
  let channelTag = "";
  const extractChannelTag = (segment) => {
    const ch = /^#([a-z0-9_-]+)$/i.exec(segment);
    if (!ch) return false;
    if (!channelTag) channelTag = ch[1];
    return true;
  };
  if (match) {
    const restParts = match[2]
      .split(/\s+·\s+/)
      .map((s) => s.replace(/^·?\s*1회\s*·\s*/, "").replace(/^·\s*/, "").trim())
      .filter((s) => s && !extractChannelTag(s) && !(hasSchedule && SCHEDULE_SEGMENT_RE.test(s)));
    title = restParts.length ? `${match[1]} · ${restParts.join(" · ")}` : match[1];
  } else {
    const parts = rawName
      .split(/\s+·\s+/)
      .map((s) => s.trim())
      .filter((s) => s && !extractChannelTag(s) && !(hasSchedule && SCHEDULE_SEGMENT_RE.test(s)));
    title = parts.join(" · ") || rawName;
  }
  const channel = resolveChannelMarkup(item?.channelId, channelTag, channelMap);
  return { title: title || rawName, channel };
};

const normalizeRoutineMeta = (raw) => {
  if (!raw || typeof raw !== "object") return null;
  const subtitle = typeof raw.subtitle === "string" ? raw.subtitle.trim() : "";
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  const notes = Array.isArray(raw.notes)
    ? raw.notes.map((line) => String(line || "").trim()).filter(Boolean)
    : [];
  if (!subtitle && !summary && notes.length === 0) return null;
  return { subtitle, summary, notes };
};

async function resolveRoutineMeta(routine, describeRoutine) {
  if (!routine || typeof describeRoutine !== "function") return null;
  try {
    return normalizeRoutineMeta(await describeRoutine(routine));
  } catch {
    return null;
  }
}

const formatRoutineRowText = (rawItem, lang, nowMs = Date.now(), timeZone, options = {}) => {
  const item = normalizeRoutine(rawItem);
  const schedule = formatScheduleText(item, lang, timeZone);
  const { title, channel } = parseRoutineDisplay(item, Boolean(schedule), options.channelMap);
  const titleMarkup = item?.channelUrl && !item?.channelId
    ? `<${item.channelUrl}|*${escapeMrkdwn(title)}*>`
    : `*${escapeMrkdwn(title)}*`;
  const head = channel ? `${titleMarkup}  ${channel}` : titleMarkup;
  const meta = [];
  if (schedule) meta.push(schedule);
  if (item?.status === "paused") {
    meta.push(lang === "ko" ? "멈춤" : "Paused");
  } else {
    const next = formatNextRunLabel(item?.nextRunAt, lang, nowMs, timeZone);
    if (next) {
      meta.push(lang === "ko" ? next : (schedule === "Once" ? next.replace(/^t/, (c) => c.toUpperCase()) : `Next ${next}`));
    }
  }
  if (item?.lastRunStatus === "error" || item?.lastRunStatus === "failed") {
    meta.push(lang === "ko" ? "최근 실행 실패" : "Last run failed");
  }
  const extra = normalizeRoutineMeta(options.meta);
  const lines = [head];
  if (meta.length) lines.push(meta.join(" · "));
  if (extra?.subtitle) lines.push(escapeMrkdwn(extra.subtitle));
  return lines.join("\n");
};

const buildRoutineRowBlock = (item, lang, nowMs, timeZone, options = {}) => {
  const block = {
    type: "section",
    text: { type: "mrkdwn", text: clipText(formatRoutineRowText(item, lang, nowMs, timeZone, options)) },
  };
  if (item?.id) {
    block.block_id = `routine_row_${item.id}`;
    block.accessory = {
      type: "overflow",
      action_id: "routine_menu",
      options: [
        { text: { type: "plain_text", text: lang === "ko" ? "상세 보기" : "Details" }, value: `details:${item.id}` },
        { text: { type: "plain_text", text: lang === "ko" ? "실행 기록" : "Run history" }, value: `history:${item.id}` },
      ],
    };
  }
  return block;
};

const formatEdgeStatusLabel = (edge, lang) => {
  const ko = lang === "ko";
  const status = String(edge?.status || "").toLowerCase();
  if (status === "active") return ko ? "활성" : "Active";
  if (status === "fired") return ko ? "발화됨" : "Fired";
  if (status === "expired") return ko ? "만료" : "Expired";
  if (status === "disabled") return ko ? "꺼짐" : "Off";
  if (edge?.enabled === false) return ko ? "꺼짐" : "Off";
  return status ? escapeMrkdwn(status) : (ko ? "알 수 없음" : "Unknown");
};

const formatEdgeRowText = (rawEdge, lang, nowMs, timeZone, options = {}) => {
  const edge = normalizeEdge(rawEdge) || {};
  const ko = lang === "ko";
  const title = `*${escapeMrkdwn(edge.name || edge.id)}*`;
  const rawChannel = String(edge.channel || "").trim();
  const channelId = CHANNEL_ID_RE.test(rawChannel) ? rawChannel : "";
  const channelTag = String(edge.channelName || (!channelId ? rawChannel : "") || "").trim().replace(/^#/, "");
  const channel = resolveChannelMarkup(channelId, channelTag, options.channelMap);
  const head = channel ? `${title}  ${channel}` : title;
  const meta = [formatEdgeStatusLabel(edge, lang)];
  if (edge.status === "fired" && edge.firedAt) {
    const fired = formatEpoch(edge.firedAt, lang, timeZone);
    if (fired) meta.push(ko ? `발화 ${fired}` : `Fired ${fired}`);
  } else if (edge.lastCheckedAt) {
    const checked = formatEpoch(edge.lastCheckedAt, lang, timeZone);
    if (checked) meta.push(ko ? `최근 확인 ${checked}` : `Checked ${checked}`);
  }
  if (String(edge.lastState || "").toLowerCase() === "error" || edge.lastError) {
    const errRaw = String(edge.lastError || "").replace(/\s+/g, " ").trim();
    const errSummary = errRaw ? escapeMrkdwn(clipPlain(errRaw, 80)) : "";
    if (ko) meta.push(errSummary ? `오류: ${errSummary}` : "오류");
    else meta.push(errSummary ? `Error: ${errSummary}` : "Error");
  }
  if (edge.expires) {
    const exp = escapeMrkdwn(String(edge.expires).trim());
    if (exp) {
      if (edge.status === "expired") meta.push(ko ? `만료 ${exp}` : `Expired ${exp}`);
      else meta.push(ko ? `~${exp}` : `Until ${exp}`);
    }
  }
  return meta.length ? `${head}\n${meta.join(" · ")}` : head;
};

const buildEdgeRowBlock = (edge, lang, nowMs, timeZone, options = {}) => {
  const normalized = normalizeEdge(edge);
  const block = {
    type: "section",
    text: { type: "mrkdwn", text: clipText(formatEdgeRowText(normalized, lang, nowMs, timeZone, options)) },
  };
  if (normalized?.id) block.block_id = `edge_row_${normalized.id}`;
  return block;
};

export function buildRoutineDetailsModal(rawRoutine, options = {}) {
  const lang = resolveLocale(options.locale);
  const ko = lang === "ko";
  const nowMs = resolveNowMs(options.now);
  const timeZone = options.timeZone;
  if (!rawRoutine) {
    return {
      type: "modal",
      title: { type: "plain_text", text: ko ? "루틴 상세" : "Routine details" },
      close: { type: "plain_text", text: ko ? "닫기" : "Close" },
      blocks: [{ type: "section", text: { type: "mrkdwn", text: ko ? "루틴을 찾지 못했어." : "Routine not found." } }],
    };
  }
  const routine = normalizeRoutine(rawRoutine);
  const schedule = formatScheduleText(routine, lang, timeZone) || (ko ? "사용자 지정" : "Custom schedule");
  const { title, channel } = parseRoutineDisplay(routine, Boolean(schedule), options.channelMap);
  const nextRaw = routine.status === "paused"
    ? (ko ? "멈춤" : "Paused")
    : (formatNextRunLabel(routine.nextRunAt, lang, nowMs, timeZone) || (ko ? "없음" : "None"));
  const nextLabel = ko ? nextRaw : nextRaw.replace(/^t/, (c) => c.toUpperCase());
  const modelMarkup = formatModelMrkdwn(routine.sessionConfig);
  const fields = [
    { type: "mrkdwn", text: `*${ko ? "상태" : "Status"}*\n${routine.status === "paused" ? (ko ? "멈춤" : "Paused") : (ko ? "활성" : "Active")}` },
    { type: "mrkdwn", text: `*${ko ? "일정" : "Schedule"}*\n${escapeMrkdwn(schedule)}` },
    { type: "mrkdwn", text: `*${ko ? "다음 실행" : "Next run"}*\n${escapeMrkdwn(nextLabel)}` },
  ];
  if (routine.runCount > 0) {
    const lastRun = formatEpoch(routine.lastRunAt, lang, timeZone);
    const runsText = ko
      ? `총 ${routine.runCount}회${lastRun ? ` · 최근 ${lastRun}` : ""}`
      : `${routine.runCount} total${lastRun ? ` · Last ${lastRun}` : ""}`;
    fields.push({ type: "mrkdwn", text: `*${ko ? "실행" : "Runs"}*\n${escapeMrkdwn(runsText)}` });
  }
  if (channel) fields.push({ type: "mrkdwn", text: `*${ko ? "채널" : "Channel"}*\n${channel}` });
  if (modelMarkup) fields.push({ type: "mrkdwn", text: `*${ko ? "모델" : "Model"}*\n${modelMarkup}` });
  const blocks = [{ type: "section", fields }];
  const extra = normalizeRoutineMeta(options.meta);
  if (extra?.summary || extra?.notes?.length) {
    const bodyParts = [];
    if (extra.summary) bodyParts.push(escapeMrkdwn(extra.summary));
    if (extra.notes.length) bodyParts.push(extra.notes.map((line) => `• ${escapeMrkdwn(line)}`).join("\n"));
    blocks.push(
      { type: "divider" },
      { type: "context", elements: [{ type: "mrkdwn", text: `*${ko ? "요약" : "Summary"}*` }] },
      { type: "section", text: { type: "mrkdwn", text: clipText(bodyParts.join("\n")) } },
    );
  }
  if (routine.prompt) {
    blocks.push(
      { type: "divider" },
      { type: "context", elements: [{ type: "mrkdwn", text: `*${ko ? "프롬프트" : "Prompt"}*` }] },
      { type: "section", text: { type: "mrkdwn", text: clipText(escapeMrkdwn(routine.prompt)) } },
    );
  }
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: ko ? "읽기 전용 · 수정과 멈춤은 Aside에서" : "Read-only · Edit or pause in Aside" }],
  });
  return {
    type: "modal",
    title: { type: "plain_text", text: clipPlain(title, 24) || (ko ? "루틴 상세" : "Routine details") },
    close: { type: "plain_text", text: ko ? "닫기" : "Close" },
    blocks,
  };
}

export function buildRoutineHistoryModal(rawRoutine, runs = [], options = {}) {
  const lang = resolveLocale(options.locale);
  const ko = lang === "ko";
  const timeZone = options.timeZone;
  const routine = rawRoutine ? normalizeRoutine(rawRoutine) : null;
  const schedule = routine ? formatScheduleText(routine, lang, timeZone) : "";
  const { title } = routine ? parseRoutineDisplay(routine, Boolean(schedule), options.channelMap) : { title: ko ? "루틴" : "Routine" };
  const list = Array.isArray(runs) ? runs.map(normalizeRun) : [];
  const blocks = [
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `*${escapeMrkdwn(title)}*${schedule ? ` · ${escapeMrkdwn(schedule)}` : ""}` }],
    },
    { type: "divider" },
  ];
  if (list.length === 0) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: ko ? "*실행 기록 없음*\n루틴이 실행되면 여기에 표시돼." : "*No runs yet*\nRuns will appear here after this routine fires.",
      },
    });
  } else {
    const lines = list.slice(0, 15).map((run) => {
      const when = formatEpoch(run.createdAt, lang, timeZone) || (ko ? "알 수 없음" : "Unknown time");
      const status = formatRunStatus(run.status, lang);
      const dur = formatDuration(run.createdAt, run.updatedAt);
      return `• *${escapeMrkdwn(when)}* · ${escapeMrkdwn(status)}${dur ? ` · ${escapeMrkdwn(dur)}` : ""}`;
    });
    blocks.push({ type: "section", text: { type: "mrkdwn", text: clipText(lines.join("\n")) } });
    const tzLabel = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const footer = ko
      ? `최근 ${lines.length}회 실행 · ${tzLabel}`
      : `Showing latest ${lines.length} ${lines.length === 1 ? "run" : "runs"} · ${tzLabel}`;
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: escapeMrkdwn(footer) }],
    });
  }
  return {
    type: "modal",
    title: { type: "plain_text", text: ko ? "실행 기록" : "Run history" },
    close: { type: "plain_text", text: ko ? "닫기" : "Close" },
    blocks,
  };
}

export function buildRoutinesHomeView(routinesPayload, options = {}) {
  const lang = resolveLocale(options.locale);
  const ko = lang === "ko";
  const nowMs = resolveNowMs(options.now);
  const timeZone = options.timeZone;
  const blocks = [];
  const stamp = routinesPayload?.measuredAt || "";
  const edgesPayload = options.edges !== undefined && options.edges !== null
    ? normalizeEdgesPayload(options.edges)
    : null;
  const edgeWatches = edgesPayload?.ok ? edgesPayload.watches : [];
  const activeEdges = edgeWatches.filter((item) => item.status === "active" && item.enabled !== false).length;
  const edgeSummary = edgesPayload?.ok && edgeWatches.length > 0
    ? (ko
      ? (activeEdges > 0 ? ` · Edge 활성 ${activeEdges}개` : ` · Edge ${edgeWatches.length}개`)
      : (activeEdges > 0 ? ` · Edge ${activeEdges} active` : ` · Edge ${edgeWatches.length}`))
    : "";
  const refreshButton = {
    type: "button",
    action_id: "routines_refresh",
    text: { type: "plain_text", text: ko ? "새로고침" : "Refresh" },
    value: "refresh",
  };

  if (!routinesPayload?.ok) {
    blocks.push({
      type: "section",
      block_id: "routines_home_summary",
      text: {
        type: "mrkdwn",
        text: ko
          ? `루틴 목록을 못 읽어왔어: ${routinesPayload?.error || "알 수 없는 오류"}`
          : `Routine list unavailable: ${routinesPayload?.error || "unknown error"}`,
      },
    });
  } else {
    const list = (routinesPayload.routines || []).map(normalizeRoutine);
    const active = list.filter((item) => item.status === "active");
    const paused = list.filter((item) => item.status === "paused");
    const regular = active.filter((item) => !isOneOffRoutineItem(item));
    const oneOff = active.filter((item) => isOneOffRoutineItem(item));
    if (list.length === 0) {
      blocks.push({
        type: "section",
        block_id: "routines_home_summary",
        text: {
          type: "mrkdwn",
          text: ko
            ? `*루틴 없음*${edgeSummary}\nAside에서 새 루틴을 만들 수 있어.`
            : `*No routines*${edgeSummary}\nCreate one in Aside to run a task on a schedule.`,
        },
      });
    } else {
      const summary = ko
        ? `*활성 ${active.length}개*${paused.length > 0 ? ` · 멈춤 ${paused.length}개` : ""}${edgeSummary}`
        : `*${active.length} active*${paused.length > 0 ? ` · ${paused.length} paused` : ""}${edgeSummary}`;
      blocks.push({
        type: "context",
        block_id: "routines_home_summary",
        elements: [{ type: "mrkdwn", text: clipText(summary) }],
      });
    }

    const groups = [
      { key: "regular", label: ko ? "상시" : "Recurring", items: regular },
      { key: "oneOff", label: ko ? "1회" : "One-off", items: oneOff },
      { key: "paused", label: ko ? "멈춤" : "Paused", items: paused },
    ].filter((group) => group.items.length > 0);
    const showGroupLabels = groups.length > 1 || (groups.length === 1 && groups[0].key !== "regular");

    for (const group of groups) {
      blocks.push({ type: "divider" });
      if (showGroupLabels) {
        blocks.push({
          type: "context",
          elements: [{ type: "mrkdwn", text: `*${group.label}* · ${group.items.length}` }],
        });
      }
      group.items.forEach((item, idx) => {
        const meta = options.descriptions && item?.id ? options.descriptions[item.id] : null;
        blocks.push(buildRoutineRowBlock(item, lang, nowMs, timeZone, { channelMap: options.channelMap, meta }));
        if (idx < group.items.length - 1) blocks.push({ type: "divider" });
      });
    }
  }

  if (edgesPayload) {
    blocks.push(
      { type: "divider" },
      {
        type: "context",
        block_id: "edge_home_header",
        elements: [
          {
            type: "mrkdwn",
            text: edgesPayload.ok && edgeWatches.length > 0 ? `*Edge* · ${edgeWatches.length}` : "*Edge*",
          },
        ],
      },
    );
    if (!edgesPayload.ok) {
      blocks.push({
        type: "section",
        block_id: "edge_home_error",
        text: {
          type: "mrkdwn",
          text: clipText(
            ko
              ? `Edge 감시 목록을 못 읽어왔어: ${escapeMrkdwn(edgesPayload.error || "알 수 없는 오류")}`
              : `Edge watch list unavailable: ${escapeMrkdwn(edgesPayload.error || "unknown error")}`,
          ),
        },
      });
    } else if (edgeWatches.length === 0) {
      blocks.push({
        type: "context",
        block_id: "edge_home_empty",
        elements: [{ type: "mrkdwn", text: ko ? "등록된 Edge 감시 없음." : "No edge watches." }],
      });
    } else {
      edgeWatches.forEach((edge, idx) => {
        blocks.push(buildEdgeRowBlock(edge, lang, nowMs, timeZone, { channelMap: options.channelMap }));
        if (idx < edgeWatches.length - 1) blocks.push({ type: "divider" });
      });
    }
  }

  const footer = [
    { type: "divider" },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `${stamp ? (ko ? `${stamp} 기준 · ` : `Updated ${stamp} · `) : ""}aside-kit` }],
    },
    {
      type: "actions",
      block_id: "routines_home_actions",
      elements: [refreshButton],
    },
  ];

  return { type: "home", blocks: [...blocks.slice(0, 97), ...footer] };
}

async function loadRoutinesPayload(ctx) {
  if (typeof ctx?.readRoutines === "function") {
    const raw = await ctx.readRoutines(ctx.routinesDbPath);
    if (Array.isArray(raw)) {
      const routines = raw.map(normalizeRoutine);
      return {
        ok: true,
        measuredAt: formatClockNow(ctx.now, ctx.timeZone),
        counts: countRoutines(routines),
        routines,
      };
    }
    if (raw && typeof raw === "object") {
      if (!raw.ok) return raw;
      const routines = (raw.routines || []).map(normalizeRoutine);
      return {
        ...raw,
        ok: true,
        measuredAt: raw.measuredAt || formatClockNow(ctx.now, ctx.timeZone),
        counts: raw.counts || countRoutines(routines),
        routines,
      };
    }
    return { ok: false, error: "Aside state.db unavailable: empty response" };
  }
  return readRoutinesFromDb(ctx?.routinesDbPath || defaultStateDbPath(), {
    now: ctx?.now,
    timeZone: ctx?.timeZone,
  });
}

async function loadRoutineById(routineId, ctx) {
  if (typeof ctx?.readRoutineById === "function") {
    const row = await ctx.readRoutineById(routineId, ctx.routinesDbPath);
    return row ? normalizeRoutine(row) : null;
  }
  if (typeof ctx?.readRoutines === "function") {
    const payload = await loadRoutinesPayload(ctx);
    return (payload?.routines || []).find((item) => item.id === routineId) || null;
  }
  return readRoutineById(routineId, ctx?.routinesDbPath || defaultStateDbPath());
}

async function loadRoutineRuns(routineId, ctx) {
  if (typeof ctx?.readRoutineRuns === "function") {
    const rows = await ctx.readRoutineRuns(routineId, ctx.routinesDbPath);
    return Array.isArray(rows) ? rows.map(normalizeRun) : [];
  }
  return readRoutineRuns(routineId, ctx?.routinesDbPath || defaultStateDbPath());
}

async function loadEdgesPayload(ctx) {
  if (typeof ctx?.readEdges === "function") {
    try {
      const raw = await ctx.readEdges(ctx.edgeCmd);
      return normalizeEdgesPayload(raw) ?? { ok: false, error: "empty response" };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }
  if (typeof ctx?.edgeCmd === "string" && ctx.edgeCmd.trim()) {
    return readEdgesFromCmd(ctx.edgeCmd);
  }
  return null;
}

async function publishRoutinesHome(userId, ctx) {
  if (!userId || !ctx?.api || !ctx?.token) return false;
  const [routines, edges] = await Promise.all([
    loadRoutinesPayload(ctx),
    loadEdgesPayload(ctx),
  ]);
  let descriptions;
  if (routines?.ok && typeof ctx.describeRoutine === "function" && Array.isArray(routines.routines)) {
    const entries = await Promise.all(
      routines.routines.map(async (item) => [item.id, await resolveRoutineMeta(item, ctx.describeRoutine)]),
    );
    descriptions = Object.fromEntries(entries.filter(([, meta]) => Boolean(meta)));
  }
  const view = buildRoutinesHomeView(routines, {
    locale: ctx.locale,
    now: ctx.now,
    timeZone: ctx.timeZone,
    channelMap: ctx.channelMap,
    descriptions,
    ...(edges ? { edges } : {}),
  });
  const res = await ctx.api("views.publish", ctx.token, { user_id: userId, view });
  ctx.log?.("home", res?.ok ? `published ${userId}` : `views.publish ${res?.error || "failed"}`);
  return Boolean(res?.ok);
}

export function formatRoutinesText(payload) {
  if (!payload?.ok) return `Routine list unavailable: ${payload?.error || "unknown error"}`;
  const routines = (payload.routines || []).map(normalizeRoutine);
  const counts = payload.counts || countRoutines(routines);
  const head = `${routines.length} routines (${counts.active} active, ${counts.paused} paused) measured at ${payload.measuredAt}`;
  if (!routines.length) return `${head}\nNo routines yet.`;
  const lines = routines.map((routine) => {
    const next = routine.nextRunAt ? `next ${routine.nextRunAt}` : "no next run";
    return `• ${routine.name} - ${routine.status}, ${next}`;
  });
  return [head, ...lines].join("\n");
}

export function routinesTableBlocks(payload) {
  const rows = [[tableCell("Routine"), tableCell("Status"), tableCell("Next run")]];
  for (const raw of payload.routines || []) {
    const routine = normalizeRoutine(raw);
    rows.push([
      routine.channelUrl ? tableLinkCell(routine.name, routine.channelUrl) : tableCell(routine.name),
      tableCell(routine.status),
      tableCell(routine.nextRunAt || "-"),
    ]);
  }
  return [buildTableBlock({ rows })];
}

export async function sendSlashResponse(payload, ctx, text) {
  if (payload?.response_url) {
    if (!isValidResponseUrl(payload.response_url)) {
      ctx.log?.("error", "response_url rejected: not a hooks.slack.com https URL");
      return { ok: false, mode: "response_url", error: "invalid response_url" };
    }
    try {
      const fetcher = ctx.fetch || globalThis.fetch;
      const response = await fetcher(payload.response_url, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ response_type: "ephemeral", text }),
      });
      return { ok: response?.ok !== false, mode: "response_url" };
    } catch (error) {
      ctx.log?.("error", `response_url ${errorText(error)}`);
      return { ok: false, mode: "response_url", error: errorText(error) };
    }
  }
  try {
    const result = await ctx.api("chat.postEphemeral", ctx.token || ctx.bot, {
      channel: payload?.channel_id || ctx.channel,
      user: payload?.user_id || ctx.user,
      text,
    });
    return { ...result, mode: "postEphemeral" };
  } catch (error) {
    return { ok: false, mode: "postEphemeral", error: errorText(error) };
  }
}

const usage = "Usage: `/routines ls` or `/routines status`";

export const routinesCard = {
  id: "routines",

  async onSlashCommand(payload, ctx) {
    if (payload?.command !== "/routines") return false;
    const sub = String(payload.text || "").trim().split(/\s+/)[0]?.toLowerCase() || "ls";
    if (!["ls", "status"].includes(sub)) {
      await sendSlashResponse(payload, ctx, usage);
      return true;
    }
    const data = await loadRoutinesPayload(ctx);
    await sendSlashResponse(payload, ctx, formatRoutinesText(data));
    ctx.log?.("routines", data.ok ? `${sub} ok` : `${sub} ${data.error}`);
    return true;
  },

  async onEvent(event, ctx) {
    if (event?.type !== "app_home_opened" || event?.tab !== "home") return false;
    return publishRoutinesHome(event.user, ctx);
  },

  async onAction(payload, action, ctx) {
    if (action?.action_id === "routines_refresh") {
      return publishRoutinesHome(payload?.user?.id, ctx);
    }
    if (action?.action_id === "routine_menu") {
      const selected = String(action.selected_option?.value || "");
      const sep = selected.indexOf(":");
      const kind = sep > 0 ? selected.slice(0, sep) : "";
      const routineId = sep > 0 ? selected.slice(sep + 1) : "";
      if (!routineId || !payload?.trigger_id || !ctx?.api || !ctx?.token) return false;
      if (kind !== "details" && kind !== "history") return false;
      const routine = await loadRoutineById(routineId, ctx);
      const meta = kind === "details" ? await resolveRoutineMeta(routine, ctx.describeRoutine) : null;
      const modalOptions = { locale: ctx.locale, now: ctx.now, timeZone: ctx.timeZone, channelMap: ctx.channelMap, meta };
      const view = kind === "history"
        ? buildRoutineHistoryModal(routine, await loadRoutineRuns(routineId, ctx), modalOptions)
        : buildRoutineDetailsModal(routine, modalOptions);
      const res = await ctx.api("views.open", ctx.token, { trigger_id: payload.trigger_id, view });
      ctx.log?.("modal", res?.ok ? `opened ${kind} ${routineId}` : `views.open ${res?.error || "failed"}`);
      return Boolean(res?.ok);
    }
    return false;
  },
};

export default routinesCard;
