import { renderActionImageData, toolbarTitle } from "./icons.js";

const HOST = "com.asidepulse.host";
let lastState = null;

function sendNative(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(HOST, payload, (res) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(res);
      }
    });
  });
}

async function renderIconsForAllWindows(state, focusedWindowId) {
  if (!state || !state.ok) return;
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
        // Tab may have closed mid-update
      }
    }),
  );
}

async function applyState(state, focusedWindowId) {
  if (!state || !state.ok) return;
  lastState = state;
  await renderIconsForAllWindows(state, focusedWindowId);
  await chrome.action.setTitle({ title: toolbarTitle(state) });
}

async function syncStatus(focusedWindowId) {
  try {
    const state = await sendNative({ cmd: "status" });
    await applyState(state, focusedWindowId);
    return state;
  } catch (err) {
    console.warn("Aside Pulse sync failed:", err);
    return { ok: false, error: err.message };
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
  chrome.alarms.create("aside-pulse-poll", { periodInMinutes: 0.5 });
  syncStatus();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("aside-pulse-poll", { periodInMinutes: 0.5 });
  syncStatus();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "aside-pulse-poll") syncStatus();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "aside-pulse-cmd") {
    if (msg.payload?.cmd === "routines") {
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
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});
