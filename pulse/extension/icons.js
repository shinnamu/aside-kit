// Aside Pulse 1-bit dot renderer for the Aside Browser toolbar

export function toolbarTitle(state) {
  if (state?.ok === false) return "Aside Pulse · Disconnected";
  const awake = state?.facts?.sleepDisabled != null
    ? Boolean(state.facts.sleepDisabled)
    : state?.lit === true;
  if (!awake) return "Aside Pulse · Sleep";
  const awakeScope = state?.facts?.awakeScope ?? state?.workmode?.awakeScope;
  return awakeScope === "on_close" ? "Aside Pulse · Awake on close" : "Aside Pulse · Awake while open";
}

// lit: filled #34c759 dot · unlit: #a1a1a1 ring · error: #f59e0b dot
// 16px -> dot diameter 8px, 32px -> 16px, optically centered, faint 0.5px edge
function drawDot(ctx, size, { lit, error, focused }) {
  ctx.clearRect(0, 0, size, size);
  const d = size / 2; // 8px at 16, 16px at 32
  const r = d / 2;
  const cx = size / 2;
  const cy = size / 2;

  if (lit || error) {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    let fill = error ? "#f59e0b" : "#34c759";
    if (!focused) {
      fill = error ? "#c98f3e" : "#52a873";
    }
    ctx.fillStyle = fill;
    ctx.fill();
    // faint 0.5px edge keeps the dot crisp on light and dark toolbars
    ctx.lineWidth = Math.max(0.5, size / 64);
    ctx.strokeStyle = "rgba(10, 10, 10, 0.25)";
    ctx.stroke();
  } else {
    // unlit: neutral ring
    ctx.beginPath();
    ctx.arc(cx, cy, r - Math.max(0.5, size / 32) / 2, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(1, size / 16);
    ctx.strokeStyle = focused ? "#a1a1a1" : "#6e6e6e";
    ctx.stroke();
  }
}

export function renderActionImageData(state, focused = true) {
  const lit = Boolean(state?.lit);
  const error = Boolean(state && state.ok === false);
  const imageData = {};
  for (const size of [16, 32]) {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    drawDot(ctx, size, { lit, error, focused });
    imageData[size] = ctx.getImageData(0, 0, size, size);
  }
  return imageData;
}
