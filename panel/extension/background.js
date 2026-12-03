import { renderActionImageData, toolbarTitle } from "./icons.js";

const HOST = "com.asidepulse.host";
let lastState = null;
let panelPollTimer = null;
let panelPollTicks = 0;
let panelPollBusy = false;
let nativePanelUnsupported = false;
let nativePort = null;
let nativeReqSeq = 0;
const nativePending = new Map();

function stopPanelPoll() {
  if (panelPollTimer) {
    clearInterval(panelPollTimer);
    panelPollTimer = null;
  }
  panelPollTicks = 0;
  panelPollBusy = false;
}

function startPanelPoll() {
  stopPanelPoll();
  const activeTimer = setInterval(async () => {
    if (panelPollBusy) return;
    panelPollTicks += 1;
    if (panelPollTicks > 120) {
      stopPanelPoll();
      return;
    }
    panelPollBusy = true;
    try {
      const poll = await sendNative({ cmd: "panel_poll" });
      if (panelPollTimer !== activeTimer) return;
      if (poll?.openUrl && typeof poll.openUrl === "string") {
        chrome.tabs.create({ url: poll.openUrl }).catch(() => {});
      }
      if (poll?.snapshot) {
        await applyState(poll.snapshot);
      }
      if (!poll?.open) {
        stopPanelPoll();
        syncStatus();
      }
    } catch {
      if (panelPollTimer === activeTimer) stopPanelPoll();
    } finally {
      if (panelPollTimer === activeTimer) panelPollBusy = false;
    }
  }, 1000);
  panelPollTimer = activeTimer;
}

function rejectPendingForPort(port, message) {
  const err = new Error(message || "Native host disconnected");
  for (const [id, entry] of Array.from(nativePending.entries())) {
    if (entry.port !== port) continue;
    nativePending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(err);
  }
}

function ensureNativePort() {
  if (nativePort) return nativePort;
  const port = chrome.runtime.connectNative(HOST);
  nativePort = port;
  port.onMessage.addListener((msg) => {
    if (msg && typeof msg === "object" && Object.prototype.hasOwnProperty.call(msg, "_id")) {
      const entry = nativePending.get(msg._id);
      if (entry && entry.port === port) {
        nativePending.delete(msg._id);
        clearTimeout(entry.timer);
        const { _id, ...rest } = msg;
        entry.resolve(rest);
      }
      return;
    }
    for (const [id, entry] of nativePending.entries()) {
      if (entry.port !== port) continue;
      nativePending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
      return;
    }
  });
  port.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError?.message || "Native host disconnected";
    if (nativePort === port) nativePort = null;
    rejectPendingForPort(port, errMsg);
  });
  return port;
}

function sendNativeOnce(payload) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = ensureNativePort();
    } catch (err) {
      reject(err);
      return;
    }
    const id = ++nativeReqSeq;
    const isHotspot = payload?.cmd === "hotspot_join" || payload?.cmd === "hotspot_disconnect";
    const timeoutMs = isHotspot ? 32000 : 4000;
    const timer = setTimeout(() => {
      if (nativePending.delete(id)) {
        reject(new Error("Native host request timed out"));
      }
    }, timeoutMs);
    nativePending.set(id, { port, resolve, reject, timer });
    try {
      port.postMessage({ ...payload, _id: id });
    } catch (err) {
      nativePending.delete(id);
      clearTimeout(timer);
      if (nativePort === port) nativePort = null;
      reject(err);
    }
  });
}

async function sendNative(payload) {
  const reused = nativePort !== null;
  try {
    return await sendNativeOnce(payload);
  } catch (err) {
    if (reused && nativePort === null) {
      return await sendNativeOnce(payload);
    }
    throw err;
  }
}

async function renderIconsForAllWindows(state, focusedWindowId) {
  if (!state) return;
  const focusedImg = renderActionImageData(state, true);
  const unfocusedImg = renderActionImageData(state, false);

  let wins = [];
  try {
    wins = await chrome.windows.getAll({ populate: true });
  } catch {
    await chrome.action.setIcon({ imageData: focusedImg });
    return;
  }

  const hasExplicitFocus = typeof focusedWindowId === "number";
  const anyFocused = hasExplicitFocus
    ? focusedWindowId !== chrome.windows.WINDOW_ID_NONE
    : wins.some((w) => w.focused);

  await chrome.action.setIcon({ imageData: anyFocused ? focusedImg : unfocusedImg });

  await Promise.all(
    wins.map(async (w) => {
      const activeTab = w.tabs?.find((t) => t.active);
      if (!activeTab || activeTab.id == null) return;
      const isWinFocused = hasExplicitFocus
        ? w.id === focusedWindowId
        : Boolean(w.focused);
      try {
        await chrome.action.setIcon({
          tabId: activeTab.id,
          imageData: isWinFocused ? focusedImg : unfocusedImg,
        });
      } catch {
      }
    }),
  );
}

async function applyState(state, focusedWindowId) {
  if (!state) return;
  lastState = state;
  await renderIconsForAllWindows(state, focusedWindowId);
  await chrome.action.setTitle({ title: toolbarTitle(state) });
}

async function syncStatus(focusedWindowId) {
  try {
    const state = await sendNative({ cmd: "status", lite: true });
    await applyState(state, focusedWindowId);
    if (state?.ok && state?.daemonRunning && !nativePanelUnsupported) {
      chrome.action.setPopup({ popup: "" }).catch(() => {});
    }
    return state;
  } catch (err) {
    console.warn("Aside Pulse sync failed:", err);
    const state = { ok: false, error: err.message };
    await applyState(state, focusedWindowId);
    return state;
  }
}

function refreshFocus(focusedWindowId) {
  if (lastState) {
    renderIconsForAllWindows(lastState, focusedWindowId).catch(() => {});
  } else {
    syncStatus(focusedWindowId);
  }
}

chrome.windows.onFocusChanged.addListener((windowId) => {
  refreshFocus(windowId);
});

chrome.tabs.onActivated.addListener(() => {
  refreshFocus();
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("aside-pulse-poll", { periodInMinutes: 1 });
  syncStatus();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("aside-pulse-poll", { periodInMinutes: 1 });
  syncStatus();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "aside-pulse-poll") syncStatus();
});

chrome.action.onClicked.addListener(async () => {
  try {
    const res = await sendNative({ cmd: "toggle_panel" });
    if (res && res.supported === false) {
      if (res.reason === "unsupported") nativePanelUnsupported = true;
      await chrome.action.setPopup({ popup: "popup.html" });
      try {
        await chrome.action.openPopup?.();
      } catch {
      }
      return;
    }
    if (res?.open) {
      startPanelPoll();
    } else {
      stopPanelPoll();
      syncStatus();
    }
  } catch (err) {
    const state = { ok: false, error: err.message };
    await applyState(state);
    try {
      await chrome.action.setPopup({ popup: "popup.html" });
      await chrome.action.openPopup?.();
    } catch {
    }
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "aside-pulse-cmd") {
    if (msg.payload?.cmd === "routines") {
      sendNative(msg.payload)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    if (["get_prefs", "set_prefs"].includes(msg.payload?.cmd)) {
      sendNative(msg.payload)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    sendNative(msg.payload)
      .then(async (state) => {
        await applyState(state);
        sendResponse(state);
      })
      .catch(async (err) => {
        const state = { ok: false, error: err.message };
        await applyState(state);
        sendResponse(state);
      });
    return true;
  }
});
