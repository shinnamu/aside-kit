// slack-unbutton: remove a bot post's actions block and leave a small context note.
// The original text can come from stdin, the local posts cache, or conversations.history.
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveStateDir } from "./state-dir.mjs";

const API = "https://slack.com/api/";

export async function api(method, token, body) {
  const response = await fetch(API + method, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body ?? {}),
  });
  return response.json();
}

export function defaultStateDir(env = process.env) {
  return resolveStateDir(env);
}

export function noteFor(said = "", now = new Date()) {
  const pad = (number) => String(number).padStart(2, "0");
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return said ? `Replied in text "${said.slice(0, 40)}" at ${time}` : `Replied in text at ${time}`;
}

export function buildUnbuttonBlocks(message, note) {
  const content = (message.blocks || []).filter((block) => block.type !== "actions" && block.block_id !== "mention");
  return [
    ...(content.length ? content : [{ type: "markdown", text: message.text || "" }]),
    { type: "context", elements: [{ type: "mrkdwn", text: note }] },
  ];
}

export async function unbutton({ token, channel, ts, said = "", body = "", postsDir, api: apiFn = api }) {
  if (!token) throw new Error("unbutton: SLACK_BOT_TOKEN is required");
  if (!channel || !ts) throw new Error("unbutton: channel and ts are required");
  const posts = postsDir || path.join(defaultStateDir(), "posts");
  const saved = path.join(posts, `${channel}_${ts}.md`);
  const cached = existsSync(saved) ? readFileSync(saved, "utf8").trim() : "";
  const text = body.trim() || cached;
  let message;
  let historyError = "";
  if (text) {
    message = { text, blocks: [{ type: "markdown", text }] };
  } else {
    const history = await apiFn("conversations.history", token, { channel, latest: ts, inclusive: true, limit: 1 });
    historyError = history?.error || "";
    message = (history?.messages || []).find((item) => item.ts === ts);
  }
  if (!message && existsSync(path.join(posts, "done", `${channel}_${ts}.md`))) return { ok: true, mode: "already-done" };
  if (!message) return { ok: false, error: historyError || "message-not-found" };
  if (!text && !(message.blocks || []).some((block) => block.type === "actions")) return { ok: true, mode: "no-actions" };

  const note = noteFor(said);
  const blocks = buildUnbuttonBlocks(message, note);
  const update = await apiFn("chat.update", token, { channel, ts, text: message.text || note, blocks });
  if (!update?.ok) return { ok: false, error: update?.error || "chat.update failed" };
  try {
    mkdirSync(path.join(posts, "done"), { recursive: true });
    renameSync(saved, path.join(posts, "done", `${channel}_${ts}.md`));
  } catch {}
  return { ok: true, mode: "updated", note, blocks, response: update };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [channel, ts, said = ""] = process.argv.slice(2);
  if (!channel || !ts) {
    console.error("usage: printf 'original text' | node lib/slack-unbutton.mjs <channel> <ts> [said]");
    process.exit(2);
  }
  const token = process.env.SLACK_BOT_TOKEN || "";
  if (!token) {
    console.error("error: SLACK_BOT_TOKEN is required");
    process.exit(2);
  }
  const piped = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
  try {
    const result = await unbutton({ token, channel, ts, said, body: piped });
    if (!result.ok) {
      console.error(`error: ${result.error}. You can provide the original text on stdin.`);
      process.exit(1);
    }
    if (result.mode === "already-done") console.log("already closed: nothing to change");
    else if (result.mode === "no-actions") console.log("no actions block: nothing to change");
    else console.log(`ok: actions removed (${result.note})`);
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
}
