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

export function tableNumberCell(value, text) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) throw new RangeError("tableNumberCell: value must be a finite number");
  return { type: "raw_number", value: numeric, text: String(text ?? numeric) };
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

export function buildTableBlock({ columnSettings, rows, blockId } = {}) {
  if (!Array.isArray(rows) || !rows.length) throw new RangeError("buildTableBlock: rows are required");
  return {
    type: "table",
    ...(blockId ? { block_id: String(blockId) } : {}),
    column_settings: columnSettings || [
      { is_wrapped: true },
      { align: "center" },
      { align: "right", is_wrapped: true },
    ],
    rows,
  };
}

export function buildContainerBlock({
  title,
  subtitle = "",
  childBlocks,
  isCollapsible = true,
  defaultCollapsed = true,
  width,
  blockId,
} = {}) {
  const titleText = String(title ?? "").trim().slice(0, 150);
  if (!titleText) throw new RangeError("buildContainerBlock: title is required");
  if (!Array.isArray(childBlocks) || childBlocks.length === 0 || childBlocks.length > 10) {
    throw new RangeError("buildContainerBlock: childBlocks must contain 1 to 10 blocks");
  }
  const block = {
    type: "container",
    ...(blockId ? { block_id: String(blockId) } : {}),
    title: { type: "plain_text", text: titleText },
    is_collapsible: Boolean(isCollapsible),
    child_blocks: childBlocks,
  };
  if (isCollapsible && defaultCollapsed) block.default_collapsed = true;
  const sub = String(subtitle ?? "").trim().slice(0, 150);
  if (sub) block.subtitle = { type: "plain_text", text: sub };
  if (width && ["narrow", "standard", "wide", "full"].includes(width)) block.width = width;
  return block;
}

export function buildDataTableBlock({
  caption,
  rows,
  pageSize = 5,
  rowHeaderColumnIndex = 0,
  blockId,
} = {}) {
  const captionText = String(caption ?? "").trim();
  if (!captionText) throw new RangeError("buildDataTableBlock: caption is required");
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > 201) {
    throw new RangeError("buildDataTableBlock: rows must contain 2 to 201 rows (header + data)");
  }
  const clampedPageSize = Math.min(100, Math.max(1, Math.trunc(Number(pageSize) || 5)));
  return {
    type: "data_table",
    ...(blockId ? { block_id: String(blockId) } : {}),
    caption: captionText,
    page_size: clampedPageSize,
    row_header_column_index: Math.max(0, Math.trunc(Number(rowHeaderColumnIndex) || 0)),
    rows,
  };
}

const CHART_TYPES = new Set(["pie", "bar", "area", "line"]);

export function buildDataVisualizationBlock({ title, chart, blockId } = {}) {
  const titleText = String(title ?? "").trim();
  if (!titleText || titleText.length > 50) {
    throw new RangeError("buildDataVisualizationBlock: title must be 1 to 50 characters");
  }
  if (!chart || typeof chart !== "object" || !CHART_TYPES.has(chart.type)) {
    throw new RangeError("buildDataVisualizationBlock: chart.type must be pie, bar, area, or line");
  }
  if (chart.type === "pie") {
    if (!Array.isArray(chart.segments) || chart.segments.length < 1 || chart.segments.length > 12) {
      throw new RangeError("buildDataVisualizationBlock: pie chart requires 1 to 12 segments");
    }
  } else {
    if (!Array.isArray(chart.series) || chart.series.length < 1 || chart.series.length > 12) {
      throw new RangeError("buildDataVisualizationBlock: chart requires 1 to 12 series");
    }
    const categories = chart.axis_config?.categories;
    if (!Array.isArray(categories) || categories.length < 1 || categories.length > 20) {
      throw new RangeError("buildDataVisualizationBlock: axis_config.categories requires 1 to 20 labels");
    }
  }
  return {
    type: "data_visualization",
    ...(blockId ? { block_id: String(blockId) } : {}),
    title: titleText,
    chart,
  };
}

export function validateExtraBlocks(blocks, { maxBlocks = 10 } = {}) {
  if (!Array.isArray(blocks) || blocks.length === 0) return [];
  const valid = [];
  let vizCount = 0;
  for (const item of blocks) {
    if (!item || typeof item !== "object" || typeof item.type !== "string" || !item.type.trim()) {
      throw new TypeError("validateExtraBlocks: each block must be an object with a non-empty type");
    }
    if (item.type === "data_visualization") {
      vizCount += 1;
      if (vizCount > 2) throw new RangeError("validateExtraBlocks: at most 2 data_visualization blocks per message");
    }
    valid.push(item);
    if (valid.length > maxBlocks) {
      throw new RangeError(`validateExtraBlocks: at most ${maxBlocks} extra blocks allowed`);
    }
  }
  return valid;
}

export const tableCard = {
  id: "table",
};

export default tableCard;
