const mrkdwnSection = (text) => ({ type: "section", text: { type: "mrkdwn", text } });

export function buildLayoutBlock({ label = "Feature status summary", rows, fallback } = {}) {
  const defaultRows = rows || [];
  if (!defaultRows.length) throw new RangeError("buildLayoutBlock: rows are required");
  return {
    type: "layout",
    label,
    is_label_visible: false,
    grid_lines: "rows",
    rows: defaultRows,
    fallback: fallback || [mrkdwnSection(`*${label}*`)],
  };
}

export function tableCell(text) {
  return { type: "raw_text", text: String(text ?? "") };
}

export function tableLinkCell(text, url) {
  return {
    type: "rich_text",
    elements: [
      {
        type: "rich_text_section",
        elements: [{ type: "link", text, url }],
      },
    ],
  };
}

export function buildTableBlock({ columnSettings, rows } = {}) {
  if (!Array.isArray(rows) || !rows.length) throw new RangeError("buildTableBlock: rows are required");
    return {
    type: "table",
    column_settings: columnSettings || [
      { is_wrapped: true },
      { align: "center" },
      { align: "right", is_wrapped: true },
    ],
    rows: rows || [],
  };
}

export const tableCard = {
  id: "table",
};

export default tableCard;
