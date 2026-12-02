import { api, callApi, streamStructuredChunks } from "./api.mjs";
import { isComposedMessage } from "../../order/output.mjs";
import { HaltedError } from "./trace.mjs";
import { feedbackButtonsBlock, taskUpdateChunk } from "./cards/plan.mjs";

const AGENT_STATUSES = Object.freeze(["processing", "active", "suspended", "closed"]);
const FALLBACK_STATUS_TEXT = { processing: "Working...", active: "", suspended: "", closed: "" };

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

export async function streamReply({ token, channel, thread, chunks, blocks, recipient, sessionStatus, title = "", api: apiFn = api, log = () => {} }) {
  if (!token || !channel) throw new Error("streamReply: token and channel are required");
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

export async function streamPlan({ token, channel, thread, gate, message, title = "Execution plan", tasks = [], recipient, api: apiFn = api, log = () => {} } = {}) {
  if (!token || !channel) throw new Error("streamPlan: token and channel are required");
  if (typeof thread !== "string" || !thread.trim()) throw Object.assign(new Error("streamPlan: thread is required; streamed text may only reply inside a thread"), { code: "ERR_THREAD_REQUIRED" });
  if (!isComposedMessage(message)) throw new TypeError("streamPlan: message must come from composeMessage()");
  if (!gate || typeof gate.isHalted !== "function") throw new TypeError("streamPlan: gate with isHalted() is required; streaming must fail closed");
  if (gate.isHalted()) {
    const state = typeof gate.state === "function" ? gate.state() : null;
    throw new HaltedError(state?.reason || "halted", state?.meta || {});
  }
  const appends = (tasks || []).map((task, index) => [taskUpdateChunk(task, index)]);
  const text = [message.root, ...(message.replies || [])].join("\n\n");
  if (text.trim()) appends.push([{ type: "markdown_text", text }]);
  return streamStructuredChunks({
    token,
    channel,
    thread,
    recipient,
    start: { task_display_mode: "plan", chunks: [{ type: "plan_update", title }] },
    appends,
    stop: { session_status: "active", blocks: [feedbackButtonsBlock()] },
    api: apiFn,
    log,
  });
}
