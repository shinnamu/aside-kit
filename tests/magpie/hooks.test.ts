import { test, expect, beforeEach } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applySlackThread,
  applySlackThreadResult,
  onRequest as slackOnRequest,
  parseSlackThreadMeta,
  resetSlackThreadState,
  type SlackThreadFetcher,
} from "../../magpie/slack-thread.hooks.ts";
import { onRequest as slackEntryOnRequest } from "../../magpie/entry-slack-thread/slack-thread.hooks.ts";
import {
  applyVoiceTranscribe,
  detectSource,
  extractAudioRefsFromText,
  findPendingAudioRefs,
  getCacheSize,
  isToolTurn,
  onRequest as voiceOnRequest,
  resetVoiceTranscribeState,
  type TranscribeRunner,
} from "../../magpie/voice-transcribe.hooks.ts";
import { onRequest as voiceEntryOnRequest } from "../../magpie/entry-voice/voice-transcribe.hooks.ts";

const U = (content: any) => ({ role: "user", content });
const A = (content: any = "ok") => ({ role: "assistant", content });
const T = { role: "tool", tool_call_id: "c0", content: "ok" };

function slackChannelMetaMsg(opts: {
  channelId?: string;
  threadTs?: string | null;
  channelName?: string | null;
  platform?: string;
} = {}) {
  const channelId = opts.channelId ?? "C0123456789";
  const threadTs = opts.threadTs === undefined ? "1797110818.698779" : opts.threadTs;
  const platform = opts.platform ?? "slack";
  const nameLine =
    opts.channelName === undefined
      ? '  name: "#ops"'
      : opts.channelName === null
        ? "  name: null"
        : `  name: ${JSON.stringify(opts.channelName)}`;
  const threadLine =
    threadTs === null ? "  thread_id: null" : `  thread_id: slack:${channelId}:${threadTs}`;
  return U(
    [
      "<system_message>",
      'User sent this message in "#ops" channel on Slack.',
      "",
      "metadata:",
      "```yaml",
      "user:",
      "  id: U0123456789",
      "  name: Owner",
      "channel:",
      `  platform: ${platform}`,
      `  id: slack:${channelId}`,
      threadLine,
      nameLine,
      "```",
      "</system_message>",
    ].join("\n"),
  );
}

function jsonResponse(payload: any, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  resetSlackThreadState();
  resetVoiceTranscribeState();
  delete process.env.SLACK_USER_TOKEN;
  delete process.env.CUSTOM_SLACK_TOK;
  delete process.env.VOICE_TRANSCRIBE_BIN;
});

test("entry wrappers re-export onRequest for both Slack thread and voice hooks", () => {
  expect(slackEntryOnRequest).toBe(slackOnRequest);
  expect(voiceEntryOnRequest).toBe(voiceOnRequest);
});

test("parseSlackThreadMeta parses channel and group threads and ignores DMs and non-threads", () => {
  expect(parseSlackThreadMeta({ messages: [slackChannelMetaMsg()] })).toEqual({
    channelId: "C0123456789",
    threadTs: "1797110818.698779",
    channelName: "#ops",
  });
  expect(parseSlackThreadMeta({ messages: [slackChannelMetaMsg({ channelId: "D0123456789" })] })).toBeUndefined();
  expect(parseSlackThreadMeta({ messages: [slackChannelMetaMsg({ threadTs: null })] })).toBeUndefined();
  expect(parseSlackThreadMeta({ messages: [slackChannelMetaMsg({ platform: "discord" })] })).toBeUndefined();
});

test("slack-thread fails open silently when no token env or keychainService is configured", async () => {
  let called = 0;
  const fetcher: SlackThreadFetcher = async () => {
    called++;
    return jsonResponse({ ok: true, messages: [] });
  };
  const body = { messages: [slackChannelMetaMsg(), U("check this")] };
  const res = await applySlackThreadResult(body, { agent: "aside", session: "s-no-token" }, { fetcher });
  expect(res).toEqual({ changed: false, newInjection: false });
  expect(called).toBe(0);
  expect(body.messages).toHaveLength(2);
});

test("slack-thread reads tokenEnv option, strips ownerUserId prefix, and restores cache-stable placement", async () => {
  process.env.CUSTOM_SLACK_TOK = "test-user-token";
  let calls = 0;
  let authHeader = "";
  const fetcher: SlackThreadFetcher = async (_url, init) => {
    calls++;
    authHeader = new Headers(init?.headers).get("Authorization") ?? "";
    return jsonResponse({
      ok: true,
      messages: [
        { ts: "1797110818.698779", bot_profile: { name: "Routines" }, text: "Daily summary card." },
        { ts: "1797110820.000100", user: "U0123456789", text: "deploy now" },
      ],
    });
  };
  const ctx = {
    agent: "aside",
    session: "s-owner-strip",
    options: { tokenEnv: "CUSTOM_SLACK_TOK", ownerUserId: "U0123456789", timeoutMs: 2000 },
  };
  const metaMsg = slackChannelMetaMsg();
  const userMsg = U("<@U0123456789>: deploy now");
  const turn1 = { messages: [structuredClone(metaMsg), structuredClone(userMsg)] };

  const res = await applySlackThreadResult(turn1, ctx, { fetcher });
  expect(res).toEqual({ changed: true, newInjection: true });
  expect(calls).toBe(1);
  expect(authHeader).toBe("Bearer test-user-token");
  expect(turn1.messages).toHaveLength(3);
  expect(turn1.messages[2].content).toContain("- Routines: Daily summary card.");
  expect(turn1.messages[2].content).not.toContain("deploy now");

  const injected = turn1.messages[2].content;
  const toolTurn = { messages: [structuredClone(metaMsg), structuredClone(userMsg), A(""), T] };
  expect(await applySlackThreadResult(toolTurn, ctx, { fetcher })).toEqual({ changed: true, newInjection: false });
  expect(calls).toBe(1);
  expect(toolTurn.messages[2].content).toBe(injected);

  const turn2 = { messages: [structuredClone(metaMsg), structuredClone(userMsg), A("Done."), U("Thanks")] };
  expect(await applySlackThread(turn2, ctx, { fetcher })).toBe(true);
  expect(calls).toBe(1);
  expect(turn2.messages[2].content).toBe(injected);
});

test("voice-transcribe fails open cleanly when transcribeBin is unset or missing on disk", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-voice-"));
  try {
    const audio = path.join(dir, "clip.m4a");
    writeFileSync(audio, "fake");

    const bodyUnset = { messages: [U(`File: "${audio}"`)] };
    expect(await voiceOnRequest(bodyUnset, { agent: "aside", session: "s-unset" })).toBeUndefined();
    expect(bodyUnset.messages).toHaveLength(1);

    const bodyMissing = { messages: [U(`File: "${audio}"`)] };
    expect(
      await voiceOnRequest(bodyMissing, {
        agent: "aside",
        session: "s-missing",
        options: { transcribeBin: path.join(dir, "does-not-exist") },
      }),
    ).toBeUndefined();
    expect(bodyMissing.messages).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-transcribe invokes configured transcribeBin with extraArgs and resolves JSONL metadata fallback", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-voice-bin-"));
  try {
    const sessionsRoot = path.join(dir, "sessions");
    const sessDir = path.join(sessionsRoot, "2026-12-13_SESS1");
    const attDir = path.join(sessDir, "attachments");
    mkdirSync(attDir, { recursive: true });
    const actualFile = path.join(attDir, "uuid-voice.m4a");
    writeFileSync(actualFile, "fake-audio");
    writeFileSync(
      path.join(sessDir, "messages.jsonl"),
      JSON.stringify({
        role: "user-message-metadata",
        attachments: [{ name: "memo.m4a", path: "./attachments/uuid-voice.m4a" }],
      }) + "\n",
    );

    const bin = path.join(dir, "fake-transcribe.sh");
    writeFileSync(bin, '#!/bin/sh\necho "args:$*"\n');
    chmodSync(bin, 0o755);

    const body = { messages: [U('platform: slack\nFile: "./attachments/memo.m4a"')] };
    const out = await voiceOnRequest(body, {
      agent: "aside",
      session: "SESS1",
      options: {
        transcribeBin: bin,
        sessionsRoot,
        timeoutMs: 5000,
        extraArgs: ["--lang", "en"],
      },
    });
    expect(out).toBe(body);
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1].content).toContain(`args:--source slack --lang en ${actualFile}`);
    expect(body.messages[1].content).toContain("(file:uuid-voice.m4a)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-transcribe formats ok, no_speech, errors, caches transcripts, and preserves placement", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-voice-runner-"));
  try {
    const audio = path.join(dir, "note.m4a");
    writeFileSync(audio, "fake");

    let calls = 0;
    const okRunner: TranscribeRunner = async () => {
      calls++;
      return { status: "ok", text: 'hello "world"\nnext line' };
    };

    const first = { messages: [U(`platform: slack\nFile: "${audio}"`)] };
    expect(await applyVoiceTranscribe(first, { agent: "aside", session: "s-cache" }, { runner: okRunner })).toBe(true);
    expect(calls).toBe(1);
    expect(getCacheSize()).toBe(1);
    expect(first.messages[1].content).toContain('- "hello \\"world\\" next line" (file:note.m4a)');
    const injected = first.messages[1].content;

    const toolTurn = { messages: [U(`platform: slack\nFile: "${audio}"`), A(""), T] };
    expect(await applyVoiceTranscribe(toolTurn, { agent: "aside", session: "s-cache" }, { runner: okRunner })).toBe(true);
    expect(toolTurn.messages[1].content).toBe(injected);
    expect(calls).toBe(1);

    const silentAudio = path.join(dir, "silent.m4a");
    writeFileSync(silentAudio, "fake");
    const silentBody = { messages: [U(`File: "${silentAudio}"`)] };
    expect(
      await applyVoiceTranscribe(silentBody, { agent: "aside", session: "s-silent" }, { runner: async () => ({ status: "no_speech" }) }),
    ).toBe(true);
    expect(silentBody.messages[1].content).toContain('- "" (no speech, file:silent.m4a)');

    const errAudio = path.join(dir, "err.m4a");
    writeFileSync(errAudio, "fake");
    const errBody = { messages: [U(`platform: discord\nFile: "${errAudio}"`)] };
    expect(
      await applyVoiceTranscribe(
        errBody,
        { agent: "aside", session: "s-err" },
        { transcribeBin: "/usr/local/bin/transcribe", runner: async () => ({ status: "error", reason: "boom" }) },
      ),
    ).toBe(true);
    expect(errBody.messages[1].content).toContain("[failed: boom]");
    expect(errBody.messages[1].content).toContain(`/usr/local/bin/transcribe --source discord "${errAudio}"`);

    expect(detectSource({ messages: [U("platform: slack")] })).toBe("slack");
    expect(detectSource({ messages: [U("plain")] })).toBe("cli");
    expect(extractAudioRefsFromText('File: "./attachments/a.m4a" /tmp/b.ogg')).toEqual(["./attachments/a.m4a", "/tmp/b.ogg"]);
    expect(findPendingAudioRefs([U('<system_message>\nVoice transcript:\n- "hi" (file:a.m4a)\n</system_message>')])).toEqual([]);
    expect(isToolTurn([U("hi"), A(""), T])).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-transcribe falls back to bayside.sqlite metadata when messages.jsonl is absent", async () => {
  const { Database } = await import("bun:sqlite");
  const root = mkdtempSync(path.join(os.tmpdir(), "aside-kit-bayside-"));
  try {
    const sessionsRoot = path.join(root, "sessions");
    const sessDir = path.join(sessionsRoot, "2026-12-13_BSESS99");
    const attachDir = path.join(sessDir, "attachments");
    mkdirSync(attachDir, { recursive: true });
    const actualFile = path.join(attachDir, "uuid-bayside.m4a");
    writeFileSync(actualFile, "fake");

    const db = new Database(path.join(root, "bayside.sqlite"));
    db.exec("CREATE TABLE bayside_sessions (session TEXT, tree TEXT, last_seq INTEGER, open INTEGER)");
    db.exec("CREATE TABLE bayside_events (session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT)");
    db.prepare("INSERT INTO bayside_events (session, seq, at, kind, body) VALUES (?, ?, ?, ?, ?)").run(
      "BSESS99",
      1,
      1700000000000,
      "custom",
      JSON.stringify({
        type: "aside.message",
        data: {
          role: "user-message-metadata",
          attachments: [{ name: "memo.m4a", path: "./attachments/uuid-bayside.m4a" }],
        },
      }),
    );
    db.close();

    const body = { messages: [U('platform: slack\n1. File: "./attachments/memo.m4a"')] };
    const changed = await applyVoiceTranscribe(
      body,
      { agent: "aside", session: "aside:session:BSESS99" },
      { sessionsRoot, runner: async () => ({ status: "ok", text: "from bayside" }) },
    );
    expect(changed).toBe(true);
    expect(body.messages[1].content).toContain('- "from bayside" (file:uuid-bayside.m4a)');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("slack-thread maps ownerUserId to ownerName when configured", async () => {
  const body = {
    messages: [slackChannelMetaMsg(), U("Current turn")],
  };
  const fetcher: SlackThreadFetcher = async () =>
    jsonResponse({
      ok: true,
      messages: [
        { ts: "1797110818.698779", user: "U0123456789", text: "Earlier owner note" },
        { ts: "1797110820.000200", user: "U0123456789", text: "Current turn" },
      ],
    });
  const changed = await applySlackThread(
    body,
    { agent: "aside", session: "s-owner-name" },
    { fetcher, tokenLoader: () => "xoxp-test", ownerUserId: "U0123456789", ownerName: "Owner" },
  );
  expect(changed).toBe(true);
  expect(body.messages[2].content).toContain("- Owner: Earlier owner note");
});

test("voice-transcribe extracts audio refs from separate Aside attachment <system_message> wrappers", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aside-kit-voice-wrap-"));
  try {
    const sessionsRoot = path.join(dir, "sessions");
    const attDir = path.join(sessionsRoot, "2026-12-13_WWRAP1", "attachments");
    mkdirSync(attDir, { recursive: true });
    const actualFile = path.join(attDir, "uuid-Audio_Clip.m4a");
    writeFileSync(actualFile, "fake-audio");

    const attWrapper = U(
      '<system_message>\nUser attached the following files:\n1. File: "./attachments/uuid-Audio_Clip.m4a"\n</system_message>',
    );
    const plainList = U("Attached files:\n1. Audio Clip (2026-12-13 12:25:52).m4a");
    const otherWrapper = U('<system_message>\nOther agents:\nFile: "./attachments/ignored.m4a"\n</system_message>');

    expect(findPendingAudioRefs([otherWrapper, attWrapper, plainList])).toEqual([
      "./attachments/uuid-Audio_Clip.m4a",
    ]);
    expect(isToolTurn([U("hi"), A(""), T, attWrapper])).toBe(false);

    const body = { messages: [slackChannelMetaMsg(), attWrapper, plainList] };
    const changed = await applyVoiceTranscribe(
      body,
      { agent: "aside", session: "WWRAP1" },
      { sessionsRoot, runner: async () => ({ status: "ok", text: "from wrapper" }) },
    );
    expect(changed).toBe(true);
    expect(body.messages).toHaveLength(4);
    expect(body.messages[3].content).toContain('- "from wrapper" (file:uuid-Audio_Clip.m4a)');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slack-thread prefers customized bot username over bot_profile.name and falls back when username is empty or missing", async () => {
  const body = {
    messages: [slackChannelMetaMsg(), U("Current turn")],
  };
  const fetcher: SlackThreadFetcher = async () =>
    jsonResponse({
      ok: true,
      messages: [
        {
          ts: "1797110818.698779",
          bot_id: "B0123456789",
          bot_profile: { name: "Agents" },
          username: "Helper",
          text: "Handed off from Helper.",
        },
        {
          ts: "1797110819.000100",
          bot_profile: { name: "Routines" },
          username: "   ",
          text: "Scheduled digest.",
        },
        {
          ts: "1797110819.500100",
          bot_profile: { name: "Routines" },
          text: "Follow-up digest.",
        },
        { ts: "1797110820.000200", user: "U0123456789", text: "Current turn" },
      ],
    });
  const changed = await applySlackThread(
    body,
    { agent: "aside", session: "s-custom-bot-username" },
    { fetcher, tokenLoader: () => "xoxp-test", ownerUserId: "U0123456789", ownerName: "Owner" },
  );
  expect(changed).toBe(true);
  const injected = body.messages[2].content;
  expect(injected).toContain("- Helper: Handed off from Helper.");
  expect(injected).not.toContain("- Agents:");
  expect(injected).toContain("- Routines: Scheduled digest.");
  expect(injected).toContain("- Routines: Follow-up digest.");
});
