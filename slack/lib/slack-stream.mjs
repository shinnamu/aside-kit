// slack-stream: dependency-free Slack streaming replies plus a small CLI.
// Regular markdown replies use chat.startStream -> chat.appendStream -> chat.stopStream
// with a chat.postMessage fallback. Structured streaming chunks are exposed for Feature Lab demos.
// CLI: echo "message" | node lib/slack-stream.mjs <channel> <thread_ts>   (thread only; exits 3 when halted)
import { pathToFileURL } from "node:url";

const API = "https://slack.com/api/";

// Read-only Web API methods are called with HTTP GET and query parameters. Slack rejects or
// misreads a JSON POST body for some of them, so this set decides the transport.
export const GET_METHODS = new Set([
  "conversations.replies",
  "conversations.history",
  "conversations.info",
  "users.info",
  "auth.test",
]);

// Pure request builder: { url, init } for fetch. Exported so the transport can be tested offline.
export function buildApiRequest(method, token, body) {
  const headers = { authorization: `Bearer ${token}` };
  if (GET_METHODS.has(method)) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(body ?? {})) {
      if (value !== undefined && value !== null) query.set(key, String(value));
    }
    const text = query.toString();
    return { url: `${API}${method}${text ? `?${text}` : ""}`, init: { method: "GET", headers } };
  }
  return {
    url: API + method,
    init: {
      method: "POST",
      headers: { ...headers, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body ?? {}),
    },
  };
}

export async function api(method, token, body, { fetch: fetchFn = globalThis.fetch } = {}) {
  const { url, init } = buildApiRequest(method, token, body);
  const response = await fetchFn(url, init);
  return response.json();
}

// Agent session states. `processing` shows the working indicator; the others clear it.
export const AGENT_STATUSES = Object.freeze(["processing", "active", "suspended", "closed"]);
const FALLBACK_STATUS_TEXT = { processing: "Working...", active: "", suspended: "", closed: "" };

// Set an agent session status, optionally renaming the session. When the agent-session method is
// rejected (workspace without Agent view, missing scope), fall back to assistant.threads.setStatus.
export async function setAgentStatus({ token, channel, thread, status, title = "", statusText, api: apiFn = api, log = () => {} }) {
  if (!AGENT_STATUSES.includes(status)) throw new RangeError(`setAgentStatus: status must be one of ${AGENT_STATUSES.join(", ")}`);
  if (!token || !channel || !thread) throw new Error("setAgentStatus: token, channel and thread are required");
  const target = { channel_id: channel, thread_ts: thread };
  const primary = await callApi(apiFn, "agents.sessions.setStatus", token, { ...target, status, ...(title ? { title } : {}) });
  if (primary?.ok) {
    let renamed = false;
    if (title) {
      const result = await callApi(apiFn, "agents.sessions.rename", token, { ...target, title });
      renamed = !!result?.ok;
      if (!renamed) log("error", `agents.sessions.rename ${result?.error || "?"}`);
    }
    return { ok: true, mode: "agents.sessions", renamed };
  }
  log("error", `agents.sessions.setStatus ${primary?.error || "?"}; falling back to assistant.threads.setStatus`);
  const fallback = await callApi(apiFn, "assistant.threads.setStatus", token, { ...target, status: statusText ?? FALLBACK_STATUS_TEXT[status] });
  if (!fallback?.ok) log("error", `assistant.threads.setStatus ${fallback?.error || "?"}`);
  return { ok: !!fallback?.ok, mode: "assistant.threads", renamed: false, error: fallback?.ok ? undefined : fallback?.error };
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

async function postFallback(apiFn, token, channel, thread, text, blocks, log, session = {}) {
  const body = { channel, text: (text || "...").slice(0, 3900) };
  if (thread) body.thread_ts = thread;
  if (blocks?.length) body.blocks = blocks;
  const result = await callApi(apiFn, "chat.postMessage", token, body);
  if (!result?.ok) log("error", `chat.postMessage fallback ${result?.error || "?"}`);
  else log("fallback", `postMessage ${channel} ${result.ts || ""}`);
  if (result?.ok && session.status && thread) {
    await setAgentStatus({ token, channel, thread, status: session.status, title: session.title, api: apiFn, log });
  }
  return { ok: !!result?.ok, mode: "postMessage", ts: result?.ts, error: result?.error };
}

// chunks accepts a string, string array, or async iterable.
// Returns { ok, mode: "stream"|"postMessage"|"noop", ts?, partial? }.
export async function streamReply({ token, channel, thread, chunks, blocks, recipient, sessionStatus, title = "", api: apiFn = api, log = () => {} }) {
  if (!token || !channel) throw new Error("streamReply: token and channel are required");
  // Streaming is thread-only. A root post must go through the 450 character root rule, and a stream
  // has no such rule, so a missing thread is refused instead of quietly becoming a root post.
  if (typeof thread !== "string" || !thread.trim()) throw Object.assign(new Error("streamReply: thread is required; streamed text may only reply inside a thread"), { code: "ERR_THREAD_REQUIRED" });
  if (sessionStatus && !AGENT_STATUSES.includes(sessionStatus)) throw new RangeError(`streamReply: sessionStatus must be one of ${AGENT_STATUSES.join(", ")}`);
  const session = { status: sessionStatus || undefined, title };
  const hasActions = (blocks || []).some((block) => block.type === "actions");
  if (hasActions) {
    const text = typeof chunks === "string" ? chunks : Array.isArray(chunks) ? chunks.join("") : await drain(toIterable(chunks));
    return postFallback(apiFn, token, channel, thread, text, blocks, log, session);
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
        return postFallback(apiFn, token, channel, thread, rest, blocks, log, session);
      }
      ts = result.ts;
      sent = chunk;
      continue;
    }
    const result = await callApi(apiFn, "chat.appendStream", token, { channel, ts, markdown_text: chunk });
    if (!result?.ok) {
      log("error", `chat.appendStream ${result?.error || "?"}; stopping stream and falling back to postMessage`);
      await callApi(apiFn, "chat.stopStream", token, { channel, ts, ...(sessionStatus ? { session_status: sessionStatus } : {}) });
      const rest = chunk + (await drain(iterable));
      const fallback = await postFallback(apiFn, token, channel, thread, rest, blocks, log, session);
      return { ...fallback, partial: sent, streamTs: ts };
    }
    sent += chunk;
  }

  if (!ts) {
    if (blocks?.length) return postFallback(apiFn, token, channel, thread, "", blocks, log, session);
    return { ok: true, mode: "noop" };
  }
  const stopBody = { channel, ts };
  if (sessionStatus) stopBody.session_status = sessionStatus;
  if (blocks?.length) stopBody.blocks = blocks;
  const stop = await callApi(apiFn, "chat.stopStream", token, stopBody);
  if (!stop?.ok) log("error", `chat.stopStream ${stop?.error || "?"}; text was already streamed`);
  else log("stream", `${channel} ${ts} ${sent.length} chars`);
  if (sessionStatus && title && thread) {
    const renamed = await callApi(apiFn, "agents.sessions.rename", token, { channel_id: channel, thread_ts: thread, title });
    if (!renamed?.ok) log("error", `agents.sessions.rename ${renamed?.error || "?"}`);
  }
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
  if (!channel || !thread) {
    console.error("usage: echo text | node lib/slack-stream.mjs <channel> <thread_ts>");
    process.exit(2);
  }
  // A halted state dir means the owner pressed Stop: send nothing and say so (exit code 3).
  const { resolveStateDir } = await import("./state-dir.mjs");
  const { readHaltLatch } = await import("./gate.mjs");
  const latch = readHaltLatch(resolveStateDir());
  if (latch) {
    console.error(`halted: ${latch.reason}${latch.at ? ` (${latch.at})` : ""}; nothing was sent. The owner must resume before this CLI can post.`);
    process.exit(3);
  }
  const token = process.env.SLACK_BOT_TOKEN || "";
  if (!token) {
    console.error("error: SLACK_BOT_TOKEN is required");
    process.exit(2);
  }
  const log = (event, detail = "") => console.error(`${event}${detail ? " " + detail : ""}`);
  try {
    // In a DM thread, finish with the `active` session status so the working indicator clears.
    const isDm = String(channel).startsWith("D");
    const owner = (process.env.SLACK_OWNER_ID || "").trim();
    const recipient = isDm && owner ? { recipient_user_id: owner } : undefined;
    const sessionStatus = isDm && thread ? "active" : undefined;
    const title = (process.env.SLACK_SESSION_TITLE || "").trim();
    const result = await streamReply({ token, channel, thread, recipient, sessionStatus, title, chunks: stdinChunks(process.stdin), log });
    if (!result.ok) process.exit(1);
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
}
