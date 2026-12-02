const errorText = (error) => String(error?.message || error || "unknown").split("\n")[0];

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

export function feedbackButtonsBlock(actionId = "plan_feedback") {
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

const actionContext = (payload, ctx) => ({
  channel: ctx.channel || payload?.channel?.id || payload?.container?.channel_id,
  thread: ctx.thread || payload?.message?.thread_ts || payload?.message?.ts || payload?.container?.message_ts,
});

export const planCard = {
  id: "plan",

  async onAction(payload, act, ctx) {
    if (act?.action_id !== "plan_feedback") return false;
    const value = act?.value || act?.text?.text || "no value";
    ctx.log?.("feedback", `${act.action_id} ${value}`);
    const target = actionContext(payload, ctx);
    if (target.channel) {
      try {
        await ctx.api("chat.postMessage", ctx.token || ctx.bot, {
          channel: target.channel,
          thread_ts: target.thread,
          text: `Feedback received: \`${value}\`. Thank you.`,
        });
      } catch (error) {
        ctx.log?.("error", `plan feedback ${errorText(error)}`);
      }
    }
    return true;
  },
};

export default planCard;
