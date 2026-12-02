const API = "https://slack.com/api/";

export const GET_METHODS = new Set([
  "conversations.replies",
  "conversations.history",
  "conversations.info",
  "users.info",
  "auth.test",
]);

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

export const errorText = (error) => String(error?.message || error || "unknown").split("\n")[0];

export async function callApi(apiFn, method, token, body) {
  try {
    return await apiFn(method, token, body);
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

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

