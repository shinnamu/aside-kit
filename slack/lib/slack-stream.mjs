// slack-stream: dependency-free Slack streaming replies plus a small CLI.
// Regular markdown replies use chat.startStream -> chat.appendStream -> chat.stopStream
// with a chat.postMessage fallback. Structured streaming chunks are exposed for Feature Lab demos.
// CLI: echo "message" | node lib/slack-stream.mjs <channel> [thread_ts]
import { pathToFileURL } from "node:url";

const API = "https://slack.com/api/";

export async function api(method, token, body) {
  const response = await fetch(API + method, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body ?? {}),
  });
  return response.json();
}

const isAsyncIterable = (value) => value && typeof value[Symbol.asyncIterator] === "function";
const errorText = (error) => String(error?.message || error || "unknown").split("\n")[0];

async function callApi(apiFn, method, token, body) {
  try {
    return await apiFn(method, token, body);
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

async function* toIterable(chunks) {
  if (typeof chunks === "string") {
    yield chunks;
    return;
  }
  if (isAsyncIterable(chunks)) {
    for await (const chunk of chunks) yield String(chunk);
    return;
  }
  for (const chunk of chunks || []) yield String(chunk);
}

async function drain(iterable) {
  let rest = "";
  for await (const chunk of iterable) rest += chunk;
  return rest;
}

async function postFallback(apiFn, token, channel, thread, text, blocks, log) {
  const body = { channel, text: (text || "...").slice(0, 3900) };
  if (thread) body.thread_ts = thread;
  if (blocks?.length) body.blocks = blocks;
  const result = await callApi(apiFn, "chat.postMessage", token, body);
  if (!result?.ok) log("error", `chat.postMessage fallback ${result?.error || "?"}`);
  else log("fallback", `postMessage ${channel} ${result.ts || ""}`);
  return { ok: !!result?.ok, mode: "postMessage", ts: result?.ts, error: result?.error };
}

// chunks accepts a string, string array, or async iterable.
// Returns { ok, mode: "stream"|"postMessage"|"noop", ts?, partial? }.
export async function streamReply({ token, channel, thread, chunks, blocks, recipient, api: apiFn = api, log = () => {} }) {
  if (!token || !channel) throw new Error("streamReply: token and channel are required");
  const hasActions = (blocks || []).some((block) => block.type === "actions");
  if (hasActions) {
    const text = typeof chunks === "string" ? chunks : Array.isArray(chunks) ? chunks.join("") : await drain(toIterable(chunks));
    return postFallback(apiFn, token, channel, thread, text, blocks, log);
  }

  const iterable = toIterable(chunks);
  const target = { channel, ...(thread ? { thread_ts: thread } : {}), ...(recipient || {}) };
  let ts = "";
  let sent = "";
  for await (const chunk of iterable) {
    if (!chunk) continue;
    if (!ts) {
      const result = await callApi(apiFn, "chat.startStream", token, { ...target, markdown_text: chunk });
      if (!result?.ok) {
        log("error", `chat.startStream ${result?.error || "?"}; falling back to postMessage`);
        const rest = chunk + (await drain(iterable));
        return postFallback(apiFn, token, channel, thread, rest, blocks, log);
      }
      ts = result.ts;
      sent = chunk;
      continue;
    }
    const result = await callApi(apiFn, "chat.appendStream", token, { channel, ts, markdown_text: chunk });
    if (!result?.ok) {
      log("error", `chat.appendStream ${result?.error || "?"}; stopping stream and falling back to postMessage`);
      await callApi(apiFn, "chat.stopStream", token, { channel, ts });
      const rest = chunk + (await drain(iterable));
      const fallback = await postFallback(apiFn, token, channel, thread, rest, blocks, log);
      return { ...fallback, partial: sent, streamTs: ts };
    }
    sent += chunk;
  }

  if (!ts) {
    if (blocks?.length) return postFallback(apiFn, token, channel, thread, "", blocks, log);
    return { ok: true, mode: "noop" };
  }
  const stopBody = { channel, ts };
  if (blocks?.length) stopBody.blocks = blocks;
  const stop = await callApi(apiFn, "chat.stopStream", token, stopBody);
  if (!stop?.ok) log("error", `chat.stopStream ${stop?.error || "?"}; text was already streamed`);
  else log("stream", `${channel} ${ts} ${sent.length} chars`);
  return { ok: true, mode: "stream", ts, length: sent.length, stopOk: !!stop?.ok };
}

// Start one structured stream, append groups of typed chunks, and stop it.
// This is shared by Feature Lab plugins so they do not duplicate Slack stream API calls.
export async function streamStructuredChunks({
  token,
  channel,
  thread,
  recipient,
  start = {},
  appends = [],
  stop = {},
  api: apiFn = api,
  log = () => {},
}) {
  if (!token || !channel) throw new Error("streamStructuredChunks: token and channel are required");
  const target = { channel, ...(thread ? { thread_ts: thread } : {}), ...(recipient || {}) };
  const startResult = await callApi(apiFn, "chat.startStream", token, { ...target, ...start });
  if (!startResult?.ok || !startResult?.ts) {
    const error = startResult?.error || "start_stream_failed";
    log("error", `chat.startStream ${error}`);
    return { ok: false, mode: "stream", error };
  }

  const ts = startResult.ts;
  let firstError = "";
  for (const chunks of appends || []) {
    if (!Array.isArray(chunks) || chunks.length === 0) continue;
    const result = await callApi(apiFn, "chat.appendStream", token, { channel, ts, chunks });
    if (!result?.ok) {
      log("error", `chat.appendStream ${result?.error || "?"}`);
      if (!firstError) firstError = result?.error || "append_stream_failed";
    }
  }

  const stopResult = await callApi(apiFn, "chat.stopStream", token, { channel, ts, ...stop });
  if (!stopResult?.ok) {
    log("error", `chat.stopStream ${stopResult?.error || "?"}`);
    if (!firstError) firstError = stopResult?.error || "stop_stream_failed";
  }
  return { ok: !firstError, mode: "stream", ts, error: firstError || undefined, stopOk: !!stopResult?.ok };
}

export const streamStructured = streamStructuredChunks;

// Groups piped stdin into small time-based chunks for the CLI.
export async function* stdinChunks(input, interval = 400) {
  let buffer = "";
  let waiter = null;
  let ended = false;
  input.on("data", (data) => {
    buffer += data.toString("utf8");
    if (waiter) {
      waiter();
      waiter = null;
    }
  });
  input.on("end", () => {
    ended = true;
    if (waiter) {
      waiter();
      waiter = null;
    }
  });
  input.resume();
  while (!ended) {
    if (!buffer) await new Promise((resolve) => { waiter = resolve; setTimeout(resolve, interval); });
    if (buffer) {
      const out = buffer;
      buffer = "";
      yield out;
    } else {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  if (buffer) yield buffer;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , channel, thread] = process.argv;
  if (!channel) {
    console.error("usage: echo text | node lib/slack-stream.mjs <channel> [thread_ts]");
    process.exit(2);
  }
  const token = process.env.SLACK_BOT_TOKEN || "";
  if (!token) {
    console.error("error: SLACK_BOT_TOKEN is required");
    process.exit(2);
  }
  const log = (event, detail = "") => console.error(`${event}${detail ? " " + detail : ""}`);
  try {
    const result = await streamReply({ token, channel, thread, chunks: stdinChunks(process.stdin), log });
    if (!result.ok) process.exit(1);
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
}
