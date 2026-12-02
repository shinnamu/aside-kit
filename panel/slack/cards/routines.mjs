import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidResponseUrl } from "../gate.mjs";
import { buildTableBlock, tableCell, tableLinkCell } from "./table.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const identity = JSON.parse(readFileSync(path.join(here, "../../../pulse/contract/identity.json"), "utf8"));

const errorText = (error) => String(error?.message || error || "unknown").split("\n")[0];

const expandHome = (value, homeDir = os.homedir()) => {
  if (value === "~") return homeDir;
  if (typeof value === "string" && value.startsWith("~/")) return path.join(homeDir, value.slice(2));
  return value;
};

export function readDaemonToken(stateDir = expandHome(process.env.ASIDE_PULSE_STATE_DIR || identity.stateDir)) {
  try {
    return readFileSync(path.join(stateDir, "daemon.token"), "utf8").trim();
  } catch {
    return "";
  }
}

export async function fetchRoutines({ fetch = globalThis.fetch, host = identity.daemonHost, port = identity.daemonPort, token = readDaemonToken() } = {}) {
  if (typeof fetch !== "function") return { ok: false, error: "fetch is unavailable" };
  try {
    const response = await fetch(`http://${host}:${port}/v1/routines`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return await response.json();
  } catch (error) {
    return { ok: false, error: `pulse daemon unreachable: ${errorText(error)}` };
  }
}

export function formatRoutinesText(payload) {
  if (!payload?.ok) return `Routine list unavailable: ${payload?.error || "unknown error"}`;
  const { counts, routines } = payload;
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
  for (const routine of payload.routines || []) {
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
    const data = await fetchRoutines({ fetch: ctx.fetch });
    await sendSlashResponse(payload, ctx, formatRoutinesText(data));
    ctx.log?.("routines", data.ok ? `${sub} ok` : `${sub} ${data.error}`);
    return true;
  },
};

export default routinesCard;
