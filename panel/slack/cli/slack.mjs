import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { validateOutput } from "../../../order/output.mjs";
import { readHaltLatch } from "../trace.mjs";
import { resolveStateDir } from "../state-dir.mjs";
import { saveAsk } from "../asks.mjs";
import { streamReply } from "../stream.mjs";
import { stdinChunks } from "../api.mjs";

const ASK_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REPLIES = 5;

const POST_USAGE = `usage: post.sh [--dry-run] <channel> [thread_ts] < body.md

Environment:
  SLACK_BOT_TOKEN       required unless --dry-run
  SLACK_OWNER_ID        required only when MENTION is set
  MENTION               mention reason for a root post
  REQUIRE_HEADER=1      require the line-1 **owner / task** header on root posts
  REQUIRE_CLOSING=1     require a lone closing line: All set. | Handed off. | Waiting on <target>.
  ON_POST_CMD           optional hook receiving JSON on stdin after a successful post
  (exit 3)              nothing is sent while <state dir>/halted.json exists (the Stop button was pressed)
  SLACK_SAVE_TODO_CMD   optional hook for successful root posts with MENTION
`;

const EDIT_USAGE = `usage: edit.sh [--dry-run] <channel> <ts> < body.md

Environment:
  SLACK_BOT_TOKEN       required unless --dry-run
  SLACK_OWNER_ID        required only when MENTION is set
  MENTION               mention reason
  REQUIRE_HEADER=1      require the line-1 **owner / task** header
  REQUIRE_CLOSING=1     require a lone closing line: All set. | Handed off. | Waiting on <target>.
  (exit 3)              nothing is sent while <state dir>/halted.json exists (the Stop button was pressed)
  ON_EDIT_CMD           optional hook receiving JSON on stdin after a successful edit
`;

const STREAM_USAGE = `usage: slack.mjs stream <channel> <thread_ts> < body.md

Environment:
  SLACK_BOT_TOKEN       required
  SLACK_OWNER_ID        recipient user id for DM threads
  SLACK_SESSION_TITLE   optional agent session title
  (exit 3)              nothing is sent while <state dir>/halted.json exists (the Stop button was pressed)
`;

const GENERAL_USAGE = `usage: slack.mjs <post|edit|stream|state-dir> [arguments]

Use cli/post.sh or cli/edit.sh for the public CLI.
`;

function fail(tool, message) {
  process.stderr.write(`${tool}: ${message}\n`);
  process.exit(2);
}

function usageOrFail(tool, usage, argv, minimum, maximum) {
  let dryRun = false;
  const positional = [];
  for (const arg of argv) {
    if (arg === "--help") {
      process.stdout.write(usage);
      process.exit(0);
    }
    if (arg === "--dry-run" && positional.length === 0) {
      dryRun = true;
      continue;
    }
    if (arg.startsWith("--")) fail(tool, `unknown option: ${arg}`);
    positional.push(arg);
  }
  if (positional.length < minimum || positional.length > maximum) {
    process.stderr.write(usage);
    process.exit(2);
  }
  return { dryRun, positional };
}

function exitIfHalted(tool) {
  const latch = readHaltLatch(resolveStateDir());
  if (latch) {
    process.stderr.write(`${tool}: halted: ${latch.reason}; nothing was sent. The owner must resume (node panel/slack/receiver.mjs resume) first.\n`);
    process.exit(3);
  }
}

function validateOrFail(tool, text, { requireHeader, requireClosing }) {
  const report = validateOutput(text, { requireHeader, requireClosing });
  if (!report.ok) fail(tool, report.errors[0].message);
  return report;
}

function buttonsBlock(text, tool) {
  const report = validateOutput(text, { requireHeader: false, requireClosing: false, maxRoot: Infinity });
  const found = report.choices;
  if (!found) return null;
  const elements = found.choices.map(({ number, label }) => {
    const chars = [...label];
    const button = {
      type: "button",
      action_id: `choice_${number}`,
      text: { type: "plain_text", text: chars.length <= 75 ? label : `${chars.slice(0, 74).join("")}…` },
      value: [...label].slice(0, 2000).join(""),
    };
    if (number === found.recommended) button.style = "primary";
    return button;
  });
  return { type: "actions", block_id: "choices", elements };
}

function buildPayload(channel, thread, text, isRoot, tool, env) {
  if (!text) fail(tool, "message body is empty");
  const blocks = [{ type: "markdown", text }];
  const actionBlock = buttonsBlock(text, tool);
  const mentionReason = isRoot ? (env.MENTION || "").trim() : "";
  const owner = (env.SLACK_OWNER_ID || "").trim();
  if (mentionReason && !owner) fail(tool, "SLACK_OWNER_ID is required when MENTION is set");
  if (actionBlock) blocks.push(actionBlock);
  const mention = mentionReason ? `<@${owner}>` : "";
  if (mention) {
    blocks.push({ type: "context", block_id: "mention", elements: [{ type: "mrkdwn", text: `${mention} ${mentionReason}` }] });
  }
  const payload = { channel, text: (mention ? `${mention} ` : "") + text, blocks };
  if (thread) payload.thread_ts = thread;
  return { payload, text };
}

function tagAsk(payload) {
  for (const block of payload.blocks || []) {
    if (block.type === "actions") {
      const askId = crypto.randomBytes(8).toString("hex");
      block.block_id = `choices:${askId}`;
      return askId;
    }
  }
  return null;
}

async function requestJson(method, token, payload) {
  try {
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
    });
    const raw = await response.text();
    try {
      return JSON.parse(raw);
    } catch {
      return { ok: false, error: "non_json_response", raw: raw.slice(0, 500) };
    }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

function runHook(command, detail) {
  if (!command || !command.trim()) return;
  const env = { ...process.env };
  for (const key of ["SLACK_APP_TOKEN", "TRACE_KEY", "SLACK_TRACE_KEY"]) delete env[key];
  try {
    spawnSync("bash", ["-c", command], {
      input: JSON.stringify(detail),
      env,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 10000,
    });
  } catch {}
}

function supersedeAsks(channel, ts) {
  let previous = "";
  try {
    const posts = path.join(resolveStateDir(), "posts");
    const done = path.join(posts, "done");
    for (const name of readdirSync(posts)) {
      if (!name.endsWith(".json")) continue;
      let record;
      try {
        record = JSON.parse(readFileSync(path.join(posts, name), "utf8"));
      } catch {
        continue;
      }
      if (record.channel === channel && record.ts === ts) {
        mkdirSync(done, { recursive: true, mode: 0o700 });
        renameSync(path.join(posts, name), path.join(done, name));
        previous = record.thread_ts || previous;
      }
    }
  } catch {}
  return previous;
}

async function postCommand(argv) {
  const tool = "slack-post";
  const { dryRun, positional } = usageOrFail(tool, POST_USAGE, argv, 1, 2);
  const channel = positional[0];
  const thread = positional[1] || "";
  const rawBody = readFileSync(0, "utf8");
  const env = process.env;
  const requireHeader = env.REQUIRE_HEADER === "1";
  const requireClosing = env.REQUIRE_CLOSING === "1";

  const whole = validateOrFail(tool, rawBody, { requireHeader: requireHeader && !thread, requireClosing });

  const recombined = [whole.root, ...whole.replies].join("\n\n===THREAD===\n\n");
  const parts = thread ? [recombined] : [whole.root, ...whole.replies];
  if (!thread && parts.length - 1 > MAX_REPLIES) fail(tool, `a thread post can contain at most ${MAX_REPLIES} replies`);

  const rootBuilt = buildPayload(channel, thread || "", parts[0], !thread, tool, env);
  const rootPayload = rootBuilt.payload;
  const rootText = rootBuilt.text;
  const replyBuilt = thread ? [] : parts.slice(1).map((part) => buildPayload(channel, "__ROOT_TS__", part, false, tool, env));
  const replies = replyBuilt.map((built) => built.payload);
  const replyTexts = replyBuilt.map((built) => built.text);

  rootPayload.unfurl_links = false;
  rootPayload.unfurl_media = false;
  const rootAsk = tagAsk(rootPayload);
  const replyAsks = replies.map((reply) => tagAsk(reply));

  const document = { root: rootPayload, root_body: rootText, replies };
  if (dryRun) {
    process.stdout.write(`${JSON.stringify(document)}\n`);
    return 0;
  }

  exitIfHalted(tool);
  const token = (env.SLACK_BOT_TOKEN || "").trim();
  if (!token) fail(tool, "SLACK_BOT_TOKEN is required");

  let replyFailed = false;
  const rootResponse = await requestJson("chat.postMessage", token, rootPayload);
  if (rootResponse.ok && rootResponse.ts) {
    for (const [index, reply] of replies.entries()) {
      reply.thread_ts = rootResponse.ts;
      const replyResponse = await requestJson("chat.postMessage", token, reply);
      if (!replyResponse.ok) {
        replyFailed = true;
        process.stderr.write(`slack-post: thread reply ${index + 1} failed: ${JSON.stringify(replyResponse)}\n`);
      } else if (replyAsks[index] && replyResponse.channel && replyResponse.ts) {
        saveAsk(resolveStateDir(), { v: 1, id: replyAsks[index], channel: replyResponse.channel, ts: replyResponse.ts, thread_ts: rootResponse.ts, createdAt: Date.now(), expiresAt: Date.now() + ASK_TTL_MS, text: replyTexts[index] });
      }
    }
  }

  if (rootResponse.ok && rootResponse.channel && rootResponse.ts) {
    if (rootAsk) {
      saveAsk(resolveStateDir(), { v: 1, id: rootAsk, channel: rootResponse.channel, ts: rootResponse.ts, thread_ts: thread || rootResponse.ts, createdAt: Date.now(), expiresAt: Date.now() + ASK_TTL_MS, text: rootText });
    }
    const hookDetail = { kind: "post", payload: rootPayload, root_body: rootText, response: rootResponse, mention: Boolean((env.MENTION || "").trim()) };
    if (hookDetail.mention) {
      hookDetail.todo = { item_id: rootResponse.channel, item_type: "message", ts: rootResponse.ts, todo_state: "to_do", date_due: Math.floor(Date.now() / 1000) };
    }
    runHook(env.ON_POST_CMD || "", hookDetail);
    if (hookDetail.mention && !thread) runHook(env.SLACK_SAVE_TODO_CMD || "", hookDetail);
  }

  process.stdout.write(JSON.stringify(rootResponse));
  process.stdout.write("\n");
  if (replyFailed) return 1;
  return rootResponse.ok ? 0 : 1;
}

async function editCommand(argv) {
  const tool = "slack-edit";
  const { dryRun, positional } = usageOrFail(tool, EDIT_USAGE, argv, 2, 2);
  const [channel, ts] = positional;
  const rawBody = readFileSync(0, "utf8");
  const env = process.env;
  const whole = validateOrFail(tool, rawBody, { requireHeader: env.REQUIRE_HEADER === "1", requireClosing: env.REQUIRE_CLOSING === "1" });
  const recombined = [whole.root, ...whole.replies].join("\n\n===THREAD===\n\n");
  const { payload, text } = buildPayload(channel, "", recombined, true, tool, env);
  payload.ts = ts;
  const ask = tagAsk(payload);

  if (dryRun) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return 0;
  }

  exitIfHalted(tool);
  const token = (env.SLACK_BOT_TOKEN || "").trim();
  if (!token) fail(tool, "SLACK_BOT_TOKEN is required");
  const response = await requestJson("chat.update", token, payload);

  if (response.ok) {
    const previousThread = supersedeAsks(channel, ts);
    if (ask) {
      saveAsk(resolveStateDir(), { v: 1, id: ask, channel, ts, thread_ts: previousThread || ts, createdAt: Date.now(), expiresAt: Date.now() + ASK_TTL_MS, text });
    }
    runHook(env.ON_EDIT_CMD || "", { kind: "edit", payload, response, mention: Boolean((env.MENTION || "").trim()) });
  }

  process.stdout.write(JSON.stringify(response));
  process.stdout.write("\n");
  return response.ok ? 0 : 1;
}

async function streamCommand(argv) {
  const tool = "slack-stream";
  const [channel, thread] = argv;
  if (!channel || !thread) {
    process.stderr.write(STREAM_USAGE);
    return 2;
  }
  const latch = readHaltLatch(resolveStateDir());
  if (latch) {
    process.stderr.write(`halted: ${latch.reason}${latch.at ? ` (${latch.at})` : ""}; nothing was sent. The owner must resume before this CLI can post.\n`);
    return 3;
  }
  const token = process.env.SLACK_BOT_TOKEN || "";
  if (!token) {
    process.stderr.write("error: SLACK_BOT_TOKEN is required\n");
    return 2;
  }
  const log = (event, detail = "") => process.stderr.write(`${event}${detail ? ` ${detail}` : ""}\n`);
  try {
    const isDm = String(channel).startsWith("D");
    const owner = (process.env.SLACK_OWNER_ID || "").trim();
    const recipient = isDm && owner ? { recipient_user_id: owner } : undefined;
    const sessionStatus = isDm && thread ? "active" : undefined;
    const title = (process.env.SLACK_SESSION_TITLE || "").trim();
    const result = await streamReply({ token, channel, thread, recipient, sessionStatus, title, chunks: stdinChunks(process.stdin), log });
    return result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 1;
  }
}

async function main(argv) {
  if (!argv.length || ["--help", "-h", "help"].includes(argv[0])) {
    process.stdout.write(GENERAL_USAGE);
    return argv.length ? 0 : 2;
  }
  const [command, ...rest] = argv;
  if (command === "post") return postCommand(rest);
  if (command === "edit") return editCommand(rest);
  if (command === "stream") return streamCommand(rest);
  if (command === "state-dir") {
    if (rest.length) {
      process.stderr.write("usage: slack.mjs state-dir\n");
      return 2;
    }
    process.stdout.write(`${resolveStateDir()}\n`);
    return 0;
  }
  process.stderr.write(GENERAL_USAGE);
  return 2;
}

process.exit(await main(process.argv.slice(2)));
