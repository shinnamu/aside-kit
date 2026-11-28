// streaming-plan: demonstrates streaming plan/task updates, source chips, and feedback buttons.
// Slack stream API calls are centralized in ../../lib/slack-stream.mjs.

import { streamStructuredChunks } from "../../lib/slack-stream.mjs";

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

const sourceChunk = (source) => {
  if (!source) return null;
  if (typeof source === "string") return { type: "url", url: source, text: source.replace(/^https?:\/\//, "").split("/")[0] };
  return { type: "url", url: source.url, text: source.text || source.title || source.url };
};

export function taskUpdateChunk(task = {}, index = 0) {
  const out = {
    type: "task_update",
    id: task.id || task.task_id || `task_${index + 1}`,
    title: task.title || `Task ${index + 1}`,
    status: task.status || "in_progress",
  };
  if (task.hide_title !== undefined) out.hide_title = !!task.hide_title;
  if (task.details) out.details = String(task.details);
  if (task.output) out.output = String(task.output);
  const sources = (task.sources || []).map(sourceChunk).filter((source) => source?.url);
  if (sources.length) out.sources = sources;
  return out;
}

export function feedbackButtonsBlock(actionId = "lab_feedback") {
  return {
    type: "context_actions",
    elements: [
      {
        type: "feedback_buttons",
        action_id: actionId,
        positive_button: {
          text: { type: "plain_text", text: "Helpful" },
          value: "positive_feedback",
          accessibility_label: "Mark response as helpful",
        },
        negative_button: {
          text: { type: "plain_text", text: "Needs work" },
          value: "negative_feedback",
          accessibility_label: "Mark response as needing work",
        },
      },
    ],
  };
}

export async function streamWithPlan(ctx, { planTitle = "Execution plan", tasks = [], markdownText = "", feedbackActionId = "lab_feedback" } = {}) {
  const recipient = {};
  if (ctx.user) recipient.recipient_user_id = ctx.user;
  if (ctx.teamId) recipient.recipient_team_id = ctx.teamId;
  const appends = (tasks || []).map((task, index) => [taskUpdateChunk(task, index)]);
  if (markdownText) appends.push([{ type: "markdown_text", text: markdownText }]);
  return streamStructuredChunks({
    token: ctx.bot,
    channel: ctx.channel,
    thread: ctx.thread,
    recipient,
    start: {
      task_display_mode: "plan",
      chunks: [{ type: "plan_update", title: planTitle }],
    },
    appends,
    stop: {
      session_status: "active",
      blocks: [feedbackButtonsBlock(feedbackActionId)],
    },
    api: ctx.api,
    log: ctx.log || (() => {}),
  });
}

const actionContext = (payload, ctx) => ({
  channel: ctx.channel || payload?.channel?.id || payload?.container?.channel_id,
  thread: ctx.thread || payload?.message?.thread_ts || payload?.message?.ts || payload?.container?.message_ts,
});

export const plugin = {
  id: "streaming-plan",
  name: "Streaming Plan",
  version: "1.0",
  description: "Streaming plan/task updates with source chips and feedback buttons",
  defaultEnabled: false,
  requiresPaidPlan: false,
  scopes: ["assistant:write", "chat:write"],
  events: [],

  async onAction(payload, act, ctx) {
    if (!["demo1_feedback", "lab_feedback"].includes(act?.action_id)) return false;
    const value = act?.value || act?.text?.text || "no value";
    log(ctx, "feedback", `${act.action_id} ${value}`);
    const target = actionContext(payload, ctx);
    if (target.channel) {
      await call(ctx, "chat.postMessage", {
        channel: target.channel,
        thread_ts: target.thread,
        text: `Feedback received: \`${value}\`. Thank you.`,
      });
    }
    return true;
  },

  async buildDemo(ctx) {
    const result = await streamWithPlan(ctx, {
      planTitle: "Slack Feature Lab streaming plan",
      feedbackActionId: "lab_feedback",
      tasks: [
        {
          id: "task_contract",
          title: "Step 1: Check the plugin contract",
          status: "in_progress",
          details: "Confirming the shared context and Slack API adapter",
        },
        {
          id: "task_contract",
          title: "Step 1: Check the plugin contract",
          status: "complete",
          output: "The shared streaming helper is ready",
          sources: [{ type: "url", url: "https://docs.slack.dev/reference/methods/chat.startStream", text: "chat.startStream" }],
        },
        {
          id: "task_plan",
          title: "Step 2: Stream plan updates",
          status: "in_progress",
          details: "Grouping task cards with task_display_mode=plan",
        },
        {
          id: "task_plan",
          title: "Step 2: Stream plan updates",
          status: "complete",
          output: "URL source chips and feedback buttons were sent",
          sources: [{ type: "url", url: "https://docs.slack.dev/reference/block-kit/blocks/plan-block/", text: "Plan block" }],
        },
      ],
      markdownText: "The streaming plan demo is complete. Use the feedback buttons below to rate it.",
    });
    return { ...result, detail: result.ok ? "streamed a two-step plan with source chips and feedback buttons" : `stream failed: ${result.error}` };
  },
};

export default plugin;
