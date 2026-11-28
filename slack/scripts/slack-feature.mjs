#!/usr/bin/env node
// Manage aside-kit-slack Feature Lab plugins from the local shell.
// All Slack credentials and destinations come from environment variables.

import { createRegistry } from "../lab/registry.mjs";
import { setFeatureEnabled } from "../lab/config.mjs";
import { api } from "../lib/slack-stream.mjs";

const registry = createRegistry();

function usage() {
  return `usage: node scripts/slack-feature.mjs <command> [arguments]

Commands:
  ls [--json]     List installed features and their toggle state
  on <id>         Enable a feature
  off <id>        Disable a feature
  toggle <id>     Flip a feature toggle
  panel           Post the Feature Lab panel to Slack
  demo <id>       Run a plugin demo in Slack
  --help          Show this help

Environment for panel/demo:
  SLACK_BOT_TOKEN         Bot token (required)
  SLACK_FEATURE_CHANNEL   Channel or DM id (required; SLACK_CHANNEL_ID also works)
  SLACK_FEATURE_THREAD    Optional thread ts (SLACK_THREAD_TS also works)
  SLACK_OWNER_ID          Optional recipient user id for streaming demos
  SLACK_TEAM_ID           Optional team id for streaming demos

Configuration:
  ASIDE_SLACK_FEATURES_CONFIG or SLACK_FEATURES_CONFIG overrides features.json.
`;
}

const fail = (message, code = 2) => {
  console.error(`slack-feature: ${message}`);
  process.exitCode = code;
};

async function featureRows() {
  return registry.list();
}

async function knownFeature(id) {
  return (await featureRows()).find((feature) => feature.id === id);
}

function slackContext() {
  const token = (process.env.SLACK_BOT_TOKEN || "").trim();
  const channel = (process.env.SLACK_FEATURE_CHANNEL || process.env.SLACK_CHANNEL_ID || "").trim();
  const thread = (process.env.SLACK_FEATURE_THREAD || process.env.SLACK_THREAD_TS || "").trim();
  if (!token) return { error: "SLACK_BOT_TOKEN is required for panel/demo" };
  if (!channel) return { error: "SLACK_FEATURE_CHANNEL or SLACK_CHANNEL_ID is required for panel/demo" };
  return {
    api,
    bot: token,
    channel,
    thread,
    user: (process.env.SLACK_OWNER_ID || "").trim(),
    teamId: (process.env.SLACK_TEAM_ID || "").trim(),
  };
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(usage());
    return command ? 0 : 2;
  }

  if (command === "ls") {
    const json = args.includes("--json");
    if (args.some((arg) => arg !== "--json")) return fail(`unknown arguments for ls: ${args.filter((arg) => arg !== "--json").join(" ")}`), 2;
    const rows = await featureRows();
    if (json) {
      console.log(JSON.stringify(rows, null, 2));
    } else if (!rows.length) {
      console.log("No feature plugins are installed.");
    } else {
      for (const feature of rows) {
        console.log(`${feature.enabled ? "ON " : "OFF"}  ${feature.id}  ${feature.name}${feature.version ? ` (${feature.version})` : ""}`);
      }
    }
    return 0;
  }

  if (["on", "off", "toggle"].includes(command)) {
    const id = args[0];
    if (!id || args.length !== 1) return fail(`usage: ${command} <id>`), 2;
    const feature = await knownFeature(id);
    if (!feature) return fail(`unknown feature: ${id}`, 1);
    const enabled = command === "on" ? true : command === "off" ? false : !feature.enabled;
    setFeatureEnabled(id, enabled);
    console.log(`${id} is now ${enabled ? "ON" : "OFF"}`);
    return 0;
  }

  if (command === "panel") {
    if (args.length) return fail(`unknown arguments for panel: ${args.join(" ")}`), 2;
    const ctx = slackContext();
    if (ctx.error) return fail(ctx.error), 2;
    const result = await registry.postFeaturePanel(ctx.channel, ctx.thread, ctx);
    if (!result?.ok) return fail(`panel failed: ${result?.error || "unknown error"}`, 1);
    console.log(`Feature panel posted to ${ctx.channel}${ctx.thread ? ` thread ${ctx.thread}` : ""}`);
    return 0;
  }

  if (command === "demo") {
    const id = args[0];
    if (!id || args.length !== 1) return fail("usage: demo <id>"), 2;
    const ctx = slackContext();
    if (ctx.error) return fail(ctx.error), 2;
    const result = await registry.runDemo(id, ctx);
    if (!result?.ok) return fail(`demo failed: ${result?.error || result?.detail || "unknown error"}`, 1);
    console.log(result.detail || `${id} demo finished`);
    return 0;
  }

  return fail(`unknown command: ${command}`), 2;
}

main(process.argv.slice(2)).then((code) => {
  if (typeof code === "number" && process.exitCode === undefined) process.exitCode = code;
}).catch((error) => {
  console.error(`slack-feature: ${error?.message || error}`);
  process.exitCode = 1;
});
