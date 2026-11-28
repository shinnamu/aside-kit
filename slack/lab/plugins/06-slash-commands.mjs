// slash-commands: controls Feature Lab through /lab (with /routines as a compatibility alias).

const log = (ctx, event, detail = "") => {
  if (typeof ctx?.log === "function") ctx.log(event, detail);
};

const errorText = (error) => String(error?.message || error || "unknown").split("\n")[0];

async function call(ctx, method, body) {
  try {
    return await ctx.api(method, ctx.bot, body);
  } catch (error) {
    log(ctx, "error", `${method} ${errorText(error)}`);
    return { ok: false, error: errorText(error) };
  }
}

export function formatFeatureList(items = []) {
  if (!items.length) return "No Slack Feature Lab plugins are registered.";
  const lines = items.map((feature) => {
    const state = feature.enabled ? "ON" : "OFF";
    const paid = feature.requiresPaidPlan ? " - paid plan" : "";
    return `• \`${feature.id}\` - *${state}*${paid} - ${feature.name || ""}${feature.description ? ` - ${feature.description}` : ""}`;
  });
  return ["*Slack Feature Lab status*", ...lines].join("\n");
}

export function parseSlashText(text = "") {
  const parts = String(text).trim().split(/\s+/).filter(Boolean);
  return { sub: (parts[0] || "").toLowerCase(), id: parts[1] || "", rest: parts.slice(1) };
}

// Slack slash command response URLs always live on hooks.slack.com. Anything
// else means a forged or corrupted payload, so POSTing to it is refused.
export function isValidResponseUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    return parsed.protocol === "https:" && parsed.hostname === "hooks.slack.com";
  } catch {
    return false;
  }
}

export async function sendSlashResponse(payload, ctx, text) {
  if (payload?.response_url) {
    if (!isValidResponseUrl(payload.response_url)) {
      log(ctx, "error", "response_url rejected: not a hooks.slack.com https URL");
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
      log(ctx, "error", `response_url ${errorText(error)}`);
      return { ok: false, mode: "response_url", error: errorText(error) };
    }
  }
  const result = await call(ctx, "chat.postEphemeral", {
    channel: payload?.channel_id || ctx.channel,
    user: payload?.user_id || ctx.user,
    text,
  });
  return { ...result, mode: "postEphemeral" };
}

const usage = "Usage: `/lab ls|status` - `/lab on <id>` - `/lab off <id>` - `/lab panel` - `/lab demo <id>`";

export const plugin = {
  id: "slash-commands",
  name: "Slash Commands",
  version: "1.0",
  description: "Feature list, toggles, panel, and demo execution through slash commands",
  defaultEnabled: false,
  requiresPaidPlan: false,
  scopes: ["commands", "chat:write"],
  events: [],

  async onSlashCommand(payload, ctx) {
    if (!["/lab", "/routines"].includes(payload?.command)) return false;
    const commandCtx = {
      ...ctx,
      channel: ctx.channel || payload.channel_id,
      user: ctx.user || payload.user_id,
      teamId: ctx.teamId || payload.team_id,
    };
    const { sub, id } = parseSlashText(payload?.text || "");
    let text = "";
    try {
      if (!sub || sub === "ls" || sub === "status") {
        text = formatFeatureList(await ctx.registry.list());
      } else if (sub === "on" || sub === "off") {
        if (!id) {
          text = `A feature id is required after \`${sub}\`. ${usage}`;
        } else {
          await ctx.config.setFeatureEnabled(id, sub === "on");
          text = `\`${id}\` is now *${sub === "on" ? "ON" : "OFF"}*. The change applies to the next event immediately.`;
        }
      } else if (sub === "panel") {
        const result = await ctx.registry.openFeatureLabModal(payload, commandCtx);
        text = result?.ok === false ? `Could not open the feature toggle modal: \`${result?.error || "?"}\`` : "Opened the feature toggle modal.";
      } else if (sub === "demo") {
        if (!id) {
          text = `A demo id is required. ${usage}`;
        } else {
          const result = await ctx.registry.runDemo(id, commandCtx);
          text = result?.ok === false ? `\`${id}\` demo failed: ${result?.error || result?.detail || "?"}` : `\`${id}\` demo finished: ${result?.detail || "done"}`;
        }
      } else {
        text = usage;
      }
    } catch (error) {
      text = `Command handling failed: \`${errorText(error)}\``;
      log(ctx, "error", `slash ${sub || "empty"} ${errorText(error)}`);
    }
    const sent = await sendSlashResponse(payload, commandCtx, text);
    log(ctx, sent?.ok === false ? "error" : "slash", `${payload.command} ${payload.text || ""}`.trim());
    return true;
  },

  async buildDemo(ctx) {
    const text = [
      "*Slash Commands demo*",
      "Supported subcommands:",
      "• `/lab ls` or `/lab status` - show the current ON/OFF summary",
      "• `/lab on <id>` or `/lab off <id>` - update features.json immediately",
      "• `/lab panel` - open the feature toggle modal with a trigger id",
      "• `/lab demo <id>` - run a plugin demo",
      "",
      "Slash commands are top-level channel or DM input only; they cannot be invoked inside a thread. `/routines` is a compatibility alias for `/lab`.",
    ].join("\n");
    const result = await call(ctx, "chat.postMessage", { channel: ctx.channel, thread_ts: ctx.thread, text });
    return { ok: !!result?.ok, detail: result?.ok ? "posted slash command usage notes" : `chat.postMessage ${result?.error || "?"}`, ts: result?.ts };
  },
};

export default plugin;
