const COLORS = Object.freeze({
  dark: Object.freeze({
    red: "#ff6467",
    gray: "#a1a1a1",
    orange: "#ff8904",
    green: "#00d492",
  }),
  light: Object.freeze({
    red: "#e7000b",
    gray: "#737373",
    orange: "#e17100",
    green: "#00bc7d",
  }),
});

function factsOf(state) {
  return state?.facts && typeof state.facts === "object" ? state.facts : {};
}

function isAwake(state) {
  const facts = factsOf(state);
  if (facts.sleepDisabled != null) return Boolean(facts.sleepDisabled);
  if (state?.awake?.mode) return state.awake.mode === "awake";
  return state?.lit === true;
}

export function toolbarStatus(state) {
  const facts = factsOf(state);
  const theme = facts.theme === "light" || state?.theme === "light" ? "light" : "dark";
  const colors = COLORS[theme];
  const awake = isAwake(state);
  const power = facts.power && typeof facts.power === "object" ? facts.power : {};
  const percent = typeof power.percent === "number" ? power.percent : null;

  if (state?.ok === false) {
    return { key: "pulse-down", color: colors.red, title: "Pulse isn’t running" };
  }
  if (facts.asideRunning === false) {
    return { key: "aside-down", color: colors.red, title: "Aside isn’t running" };
  }
  if (!awake) {
    return { key: "sleep", color: colors.gray, title: "Mac sleeps normally" };
  }
  if (facts.offline === true) {
    return { key: "offline", color: colors.orange, title: "No internet connection" };
  }
  if (facts.lowBatteryWarning === true) {
    return {
      key: "low-battery",
      color: colors.orange,
      title: percent == null ? "Low battery" : `Low battery · ${percent}%`,
    };
  }
  if (power.source === "ac") {
    return { key: "awake-ac", color: colors.green, title: "Awake · Plugged in" };
  }
  if ((power.source === "battery" || power.source === "ups") && percent != null) {
    return { key: "awake-battery", color: colors.green, title: `Awake · Battery ${percent}%` };
  }
  return { key: "awake", color: colors.green, title: "Awake" };
}

export function toolbarTitle(state) {
  return toolbarStatus(state).title;
}

function drawDot(ctx, size, color) {
  ctx.clearRect(0, 0, size, size);
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 4, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

export function renderActionImageData(state) {
  const status = toolbarStatus(state);
  const imageData = {};
  for (const size of [16, 32]) {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    drawDot(ctx, size, status.color);
    imageData[size] = ctx.getImageData(0, 0, size, size);
  }
  return imageData;
}
