// block-kit-demo: layout/table Block Kit and modal interaction demo.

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

const mrkdwnSection = (text) => ({ type: "section", text: { type: "mrkdwn", text } });

export function buildLayoutBlock({ label = "Feature status summary", rows, fallback } = {}) {
  const defaultRows = [
    {
      items: [
        { width: "standard", block: mrkdwnSection("*Streaming Plan*\n`task_update` chunks") },
        { width: "standard", block: mrkdwnSection("*Block Kit*\n`layout` + `table`") },
        { width: "standard", block: mrkdwnSection("*Slash Commands*\nFeature toggles") },
      ],
    },
    {
      items: [
        { width: "standard", block: mrkdwnSection("*Modals*\nStructured input") },
        { width: "standard", block: mrkdwnSection("*Select menus*\nInline choices") },
        { width: "standard", block: mrkdwnSection("*Date input*\nUser-selected dates") },
      ],
    },
  ];
  return {
    type: "layout",
    label,
    is_label_visible: false,
    grid_lines: "rows",
    rows: rows || defaultRows,
    fallback: fallback || [
      mrkdwnSection("*Feature status summary*\nStreaming Plan, Block Kit, Slash Commands, modals, select menus, and date input"),
    ],
  };
}

export function buildTableBlock() {
  const linkCell = (text, url) => ({
    type: "rich_text",
    elements: [
      {
        type: "rich_text_section",
        elements: [{ type: "link", text, url }],
      },
    ],
  });
  return {
    type: "table",
    column_settings: [
      { is_wrapped: true },
      { align: "center" },
      { align: "right", is_wrapped: true },
    ],
    rows: [
      [
        { type: "raw_text", text: "Feature" },
        { type: "raw_text", text: "Format" },
        { type: "raw_text", text: "Reference" },
      ],
      [
        { type: "raw_text", text: "layout block" },
        { type: "raw_text", text: "grid" },
        linkCell("layout reference", "https://docs.slack.dev/reference/block-kit/blocks/layout-block/"),
      ],
      [
        { type: "raw_text", text: "table block" },
        { type: "raw_text", text: "rich_text" },
        linkCell("table reference", "https://docs.slack.dev/reference/block-kit/blocks/table-block/"),
      ],
    ],
  };
}

const demoOptions = () => [
  { text: { type: "plain_text", text: "Alpha" }, value: "alpha" },
  { text: { type: "plain_text", text: "Beta" }, value: "beta" },
  { text: { type: "plain_text", text: "Gamma" }, value: "gamma" },
];

export function buildActionsBlock() {
  return {
    type: "actions",
    elements: [
      {
        type: "button",
        style: "primary",
        text: { type: "plain_text", text: "Open input modal" },
        action_id: "demo_open_modal",
        value: "open_modal",
      },
      {
        type: "static_select",
        action_id: "demo_select",
        placeholder: { type: "plain_text", text: "Choose an option" },
        options: demoOptions(),
      },
      {
        type: "datepicker",
        action_id: "demo_date",
        placeholder: { type: "plain_text", text: "Choose a date" },
      },
    ],
  };
}

export function buildCardBlocks() {
  return [
    { type: "header", text: { type: "plain_text", text: "Block Kit demo card" } },
    mrkdwnSection("This card demonstrates `layout` and `table` blocks plus modal, select, and datepicker interactions."),
    buildLayoutBlock(),
    buildTableBlock(),
    buildActionsBlock(),
    { type: "context", elements: [{ type: "mrkdwn", text: "Slack Feature Lab - block-kit-demo - zero external dependencies" }] },
  ];
}

export const buildDemoBlocks = buildCardBlocks;

export function buildDemoModal(channel, thread) {
  return {
    type: "modal",
    callback_id: "demo_modal_submit",
    private_metadata: JSON.stringify({ channel, thread }),
    title: { type: "plain_text", text: "Block Kit modal demo" },
    submit: { type: "plain_text", text: "Send to thread" },
    close: { type: "plain_text", text: "Close" },
    blocks: [
      {
        type: "input",
        block_id: "title_block",
        label: { type: "plain_text", text: "One-line title" },
        element: {
          type: "plain_text_input",
          action_id: "title_input",
          placeholder: { type: "plain_text", text: "Example: Weekend migration checklist" },
        },
      },
      {
        type: "input",
        block_id: "project_block",
        label: { type: "plain_text", text: "Option" },
        element: {
          type: "static_select",
          action_id: "project_select",
          initial_option: demoOptions()[0],
          options: demoOptions(),
        },
      },
      {
        type: "input",
        block_id: "date_block",
        optional: true,
        label: { type: "plain_text", text: "Date" },
        element: { type: "datepicker", action_id: "date_input" },
      },
      {
        type: "input",
        block_id: "note_block",
        optional: true,
        label: { type: "plain_text", text: "Note (multiple lines)" },
        element: {
          type: "plain_text_input",
          action_id: "note_input",
          multiline: true,
          placeholder: { type: "plain_text", text: "Submitted values are returned to the thread" },
        },
      },
    ],
  };
}

const actionContext = (payload, ctx) => ({
  channel: ctx.channel || payload?.channel?.id || payload?.container?.channel_id,
  thread: ctx.thread || payload?.message?.thread_ts || payload?.message?.ts || payload?.container?.message_ts,
});

export function parseDemoModalValues(view = {}) {
  const values = view?.state?.values || {};
  return {
    title: values.title_block?.title_input?.value || "(not provided)",
    project: values.project_block?.project_select?.selected_option?.value || "(not provided)",
    date: values.date_block?.date_input?.selected_date || "(not selected)",
    note: values.note_block?.note_input?.value || "(not provided)",
  };
}

export const plugin = {
  id: "block-kit-demo",
  name: "Block Kit Demo",
  version: "1.0",
  description: "Layout/table blocks, input modal, select menu, and datepicker interactions",
  defaultEnabled: false,
  requiresPaidPlan: false,
  scopes: ["chat:write"],
  events: [],

  async onAction(payload, act, ctx) {
    if (!["demo_open_modal", "demo_select", "demo_date"].includes(act?.action_id)) return false;
    const target = actionContext(payload, ctx);
    if (act.action_id === "demo_open_modal") {
      const result = await call(ctx, "views.open", { trigger_id: payload?.trigger_id, view: buildDemoModal(target.channel, target.thread) });
      log(ctx, result?.ok ? "modal-open" : "error", result?.ok ? `${target.channel} ${target.thread}` : `views.open ${result?.error || "?"}`);
      return true;
    }
    if (act.action_id === "demo_select") {
      const picked = act.selected_option?.text?.text || act.selected_option?.value || "unknown";
      await call(ctx, "chat.postMessage", { channel: target.channel, thread_ts: target.thread, text: `Select menu choice received: \`${picked}\`` });
      log(ctx, "demo", `select ${picked}`);
      return true;
    }
    const picked = act.selected_date || "unknown";
    await call(ctx, "chat.postMessage", { channel: target.channel, thread_ts: target.thread, text: `Date choice received: \`${picked}\`` });
    log(ctx, "demo", `date ${picked}`);
    return true;
  },

  async onViewSubmission(payload, ctx) {
    const view = payload?.view || {};
    if (view.callback_id !== "demo_modal_submit") return false;
    let meta = {};
    try { meta = JSON.parse(view.private_metadata || "{}"); } catch {}
    const channel = meta.channel || ctx.channel;
    const thread = meta.thread || ctx.thread;
    const values = parseDemoModalValues(view);
    const result = await call(ctx, "chat.postMessage", {
      channel,
      thread_ts: thread,
      text: `Modal submission received.\n- Title: ${values.title}\n- Option: \`${values.project}\`\n- Date: ${values.date}\n- Note: ${values.note}`,
    });
    log(ctx, result?.ok ? "modal-submit" : "error", result?.ok ? `${channel} ${thread}` : `chat.postMessage ${result?.error || "?"}`);
    return true;
  },

  async buildDemo(ctx) {
    const blocks = buildCardBlocks();
    const result = await call(ctx, "chat.postMessage", {
      channel: ctx.channel,
      thread_ts: ctx.thread,
      text: "Block Kit demo card",
      blocks,
    });
    return { ok: !!result?.ok, detail: result?.ok ? "posted a header/section/layout/table/actions/context card" : `chat.postMessage ${result?.error || "?"}`, ts: result?.ts };
  },
};

export default plugin;
