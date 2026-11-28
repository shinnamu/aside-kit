// slack-unbutton: remove a bot post's actions block and leave a small context note.
// The original text can come from stdin, the saved ask record, or conversations.history.
// Spending the ask (the single-use claim) happens first; the chat.update only tidies the screen.
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveStateDir } from "./state-dir.mjs";
import { claimAsk, listAsks } from "./asks.mjs";
import { noteFor, renderClosed } from "./render.mjs";
import { api } from "./slack-stream.mjs";

// The shared transport (GET for read methods, POST otherwise) lives in slack-stream.mjs.
export { api };

export function defaultStateDir(env = process.env) {
  return resolveStateDir(env);
}

// Close the buttons of one post. Pass `record` when the caller already spent the ask through the gate;
// otherwise the open ask for (channel, ts) is claimed here. `anchor` is the 12 hex characters of the
// trace head to stamp into the note.
export async function unbutton({ token, channel, ts, said = "", body = "", stateDir, record = null, anchor = "", now = new Date(), api: apiFn = api }) {
  if (!token) throw new Error("unbutton: SLACK_BOT_TOKEN is required");
  if (!channel || !ts) throw new Error("unbutton: channel and ts are required");
  const dir = stateDir || defaultStateDir();
  let ask = record;
  if (!ask) {
    const open = listAsks(dir, { channel, ts })[0];
    const claimed = open ? claimAsk(dir, open.id, now.getTime()) : null;
    if (claimed?.ok) ask = claimed.record;
  }
  if (!ask && !body.trim() && listAsks(dir, { done: true, channel, ts }).length) return { ok: true, mode: "already-done" };

  const text = body.trim() || ask?.text || "";
  let message;
  let historyError = "";
  if (text) {
    message = { text, blocks: [{ type: "markdown", text }] };
  } else {
    const history = await apiFn("conversations.history", token, { channel, latest: ts, inclusive: true, limit: 1 });
    historyError = history?.error || "";
    message = (history?.messages || []).find((item) => item.ts === ts);
  }
  if (!message) return { ok: false, error: historyError || "message-not-found" };
  if (!text && !(message.blocks || []).some((block) => block.type === "actions")) return { ok: true, mode: "no-actions" };

  const note = noteFor(said, now, anchor);
  const source = message.blocks?.length ? message.blocks : [{ type: "markdown", text: message.text || "" }];
  const blocks = renderClosed(source, note);
  const update = await apiFn("chat.update", token, { channel, ts, text: message.text || note, blocks });
  if (!update?.ok) return { ok: false, error: update?.error || "chat.update failed" };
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
