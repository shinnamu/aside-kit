(function () {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const DEFAULT_PREFS = { lowBattery: 20, routineLimit: 3, showHotspot: true };
  const ASIDE_ROUTINES_URL = "chrome-extension://fjdhphbdlfjogobdofoaagnlnkoibdge/main.html#/u/0/settings/routines";
  let uid = 0;

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === "text") el.textContent = v;
        else if (k === "class") el.className = v;
        else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const c of children) {
      if (c == null || c === false) continue;
      el.append(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return el;
  }

  function svgEl(tag, attrs, ...children) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    for (const c of children) el.append(c);
    return el;
  }

  const ASIDE_GEAR_OUTER = (() => {
    const N = 96, cx = 8, cy = 8, R = 6.25, A = 0.85;
    let d = "";
    for (let i = 0; i < N; i++) {
      const t = (i / N) * Math.PI * 2 - Math.PI / 2;
      const r = R + A * Math.cos(8 * (t + Math.PI / 2));
      d += (i === 0 ? "M" : "L") + (cx + r * Math.cos(t)).toFixed(2) + " " + (cy + r * Math.sin(t)).toFixed(2);
    }
    return d + "Z";
  })();

  const ASIDE_GEAR_SOLID = (() => {
    const N = 96, cx = 8, cy = 8, R = 6.55, A = 0.88, hr = 2.25;
    let d = "";
    for (let i = 0; i < N; i++) {
      const t = (i / N) * Math.PI * 2 - Math.PI / 2;
      const r = R + A * Math.cos(8 * (t + Math.PI / 2));
      d += (i === 0 ? "M" : "L") + (cx + r * Math.cos(t)).toFixed(2) + " " + (cy + r * Math.sin(t)).toFixed(2);
    }
    d += `ZM${(cx + hr).toFixed(2)} ${cy}A${hr} ${hr} 0 1 0 ${(cx - hr).toFixed(2)} ${cy}A${hr} ${hr} 0 1 0 ${(cx + hr).toFixed(2)} ${cy}Z`;
    return d;
  })();

  function asideGearIcon(active) {
    if (active) {
      return svgEl("svg", {
        width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true",
      }, svgEl("path", { d: ASIDE_GEAR_SOLID, fill: "currentColor", "fill-rule": "evenodd" }));
    }
    return svgEl("svg", {
      width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true",
    },
      svgEl("path", { d: ASIDE_GEAR_OUTER, stroke: "currentColor", "stroke-width": "1.35", "stroke-linejoin": "round" }),
      svgEl("circle", { cx: 8, cy: 8, r: 2.1, stroke: "currentColor", "stroke-width": "1.35" }),
    );
  }

  function chevronIcon() {
    return svgEl("svg", {
      class: "ap-rt-chev", width: 14, height: 14, viewBox: "0 0 14 14",
      fill: "none", "aria-hidden": "true",
    }, svgEl("path", {
      d: "M3.5 5.25L7 8.75L10.5 5.25",
      stroke: "currentColor", "stroke-width": "1.5",
      "stroke-linecap": "round", "stroke-linejoin": "round",
    }));
  }

  function extIcon() {
    return svgEl("svg", {
      class: "ap-rt-ext", width: 12, height: 12, viewBox: "0 0 12 12",
      fill: "none", "aria-hidden": "true",
    }, svgEl("path", {
      d: "M3.75 8.25L8.25 3.75M8.25 3.75H4.75M8.25 3.75V7.25",
      stroke: "currentColor", "stroke-width": "1.5",
      "stroke-linecap": "round", "stroke-linejoin": "round",
    }));
  }

  function spokeSpinner() {
    const lines = [];
    for (let i = 0; i < 12; i++) {
      const delay = (-0.96 + i * 0.08).toFixed(2) + "s";
      lines.push(svgEl("line", {
        x1: 8, y1: 2.2, x2: 8, y2: 5.0,
        transform: `rotate(${i * 30} 8 8)`,
        style: `animation-delay: ${delay}`,
      }));
    }
    return svgEl("svg", {
      class: "ap-spoke-spinner", viewBox: "0 0 16 16", "aria-hidden": "true",
    }, ...lines);
  }

  function setText(el, text) {
    const next = String(text ?? "");
    if (el.textContent !== next) el.textContent = next;
  }

  function setClass(el, cls) {
    if (el.className !== cls) el.className = cls;
  }

  function setAttr(el, name, value) {
    if (value == null || value === false) {
      if (typeof el.removeAttribute === "function") el.removeAttribute(name);
      else if (el.attrs) delete el.attrs[name];
      return;
    }
    const next = value === true ? "" : String(value);
    const cur = typeof el.getAttribute === "function" ? el.getAttribute(name) : el.attrs?.[name];
    if (cur !== next) el.setAttribute(name, next);
  }

  function setHidden(el, hide) {
    const flag = Boolean(hide);
    if (el.hidden !== flag) el.hidden = flag;
    setAttr(el, "hidden", flag);
  }

  function setDisabled(el, flag) {
    const next = Boolean(flag);
    if (el.disabled !== next) el.disabled = next;
    setAttr(el, "disabled", next);
  }

  function createSwitch(onChange, labelText) {
    const id = "ap-lens-" + (++uid);
    const thumb = h("span", { class: "ap-sw-thumb" });
    const lens = h("span", { class: "ap-sw-lens" });
    const sheen = h("span", { class: "ap-sw-sheen" });
    const glass = h("span", { class: "ap-sw-glass", "aria-hidden": "true" }, lens, sheen);
    const el = h("button", {
      class: "ap-switch", type: "button", role: "switch", "data-k": "switch",
      "aria-label": labelText || "Keep Mac awake", "aria-checked": "false",
    }, thumb, glass);
    const defs = svgEl("svg", { class: "ap-sw-defs", "aria-hidden": "true" },
      svgEl("defs", null, svgEl("filter", { id })),
    );
    let checked = false;
    function set(val, force) {
      const next = Boolean(val);
      if (!force && el.classList.contains("pressed")) return;
      const attr = typeof el.getAttribute === "function" ? el.getAttribute("aria-checked") : el.attrs?.["aria-checked"];
      if (!force && checked === next && attr === (next ? "true" : "false")) return;
      checked = next;
      el.setAttribute("aria-checked", checked ? "true" : "false");
      el.style.setProperty("--cx", checked ? "26" : "14");
    }
    function toggle() {
      const next = !checked;
      set(next, true);
      onChange(next);
    }
    let startX = 0, dragging = false;
    el.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      if (e.pointerType === "mouse" && e.button !== 0) return;
      try { el.setPointerCapture(e.pointerId); } catch (_) {}
      el.classList.add("pressed");
      startX = e.clientX;
      dragging = false;
    });
    el.addEventListener("pointermove", (e) => {
      if (!el.classList.contains("pressed")) return;
      const dx = e.clientX - startX;
      if (Math.abs(dx) > 3) dragging = true;
      if (dragging) {
        const base = checked ? 26 : 14;
        const cx = Math.max(14, Math.min(26, base + dx));
        el.style.setProperty("--cx", String(cx));
        el.dataset.preview = cx >= 20 ? "on" : "off";
      }
    });
    el.addEventListener("pointerup", (e) => {
      if (!el.classList.contains("pressed")) return;
      e.stopPropagation();
      const preview = el.dataset.preview;
      el.classList.remove("pressed");
      delete el.dataset.preview;
      const next = dragging ? preview === "on" : !checked;
      if (next !== checked) { set(next, true); onChange(next); } else { set(checked, true); }
    });
    el.addEventListener("pointercancel", () => {
      el.classList.remove("pressed");
      delete el.dataset.preview;
      set(checked, true);
    });
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.detail === 0) toggle();
    });
    return { el, defs, set, toggle };
  }

  function validPrefs(value) {
    return {
      lowBattery: [0, 10, 20, 30].includes(value?.lowBattery) ? value.lowBattery : DEFAULT_PREFS.lowBattery,
      routineLimit: [1, 3, 5, 10].includes(value?.routineLimit) ? value.routineLimit : DEFAULT_PREFS.routineLimit,
      showHotspot: typeof value?.showHotspot === "boolean" ? value.showHotspot : DEFAULT_PREFS.showHotspot,
    };
  }

  function preferredTheme() {
    return typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  function derive(snapshot) {
    const facts = snapshot?.facts || {};
    const control = snapshot?.awake || {};
    const power = facts.power || {};
    const awake = facts.sleepDisabled != null
      ? Boolean(facts.sleepDisabled)
      : control.mode === "awake";
    return {
      pulseReachable: snapshot?.ok === true,
      awake,
      awakeScope: facts.awakeScope || control.awakeScope || (awake ? "on_close" : "sleep"),
      asideRunning: facts.asideRunning === true,
      offline: facts.offline === true,
      lowBatteryWarning: facts.lowBatteryWarning === true,
      powerSource: power.source || "unknown",
      batteryPct: typeof power.percent === "number" ? power.percent : null,
      powerState: power.state || null,
      hotspot: facts.hotspot && typeof facts.hotspot === "object"
        ? { state: facts.hotspot.state || "none", name: facts.hotspot.name || null }
        : { state: "none", name: null },
      prefs: validPrefs(snapshot?.prefs),
      theme: snapshot?.theme === "dark" || facts.theme === "dark"
        ? "dark"
        : snapshot?.theme === "light" || facts.theme === "light"
          ? "light"
          : preferredTheme(),
    };
  }

  function powerText(d, prefs) {
    const low = d.awake && d.powerSource === "battery" && d.lowBatteryWarning;
    const sub = low
      ? { text: prefs.lowBattery > 0 ? "Sleeping soon" : "Low battery", warn: true }
      : !d.awake
        ? { text: "Uses Mac settings", warn: false }
        : prefs.lowBattery > 0
          ? { text: `Sleeps at ${prefs.lowBattery}%`, warn: false }
          : { text: "Auto-sleep off", warn: false };
    let value = "Unavailable";
    if (d.powerSource === "ac") {
      value = d.batteryPct === 100 || d.powerState === "charged"
        ? "Fully charged"
        : typeof d.batteryPct === "number"
          ? `Plugged in · ${d.batteryPct}%`
          : "Plugged in";
    } else if (d.powerSource === "battery" || d.powerSource === "ups") {
      value = typeof d.batteryPct === "number" ? `Battery ${d.batteryPct}%` : "Battery";
    }
    return { sub, value };
  }

  function create(root, opts) {
    const send = opts.send;
    let snapshot = null;
    let derived = derive(null);
    let view = "main";
    let rtOpen = false;
    let routinesData = null;
    let routinesLoading = false;
    let retrying = false;
    let timer = null;
    let epoch = 0;
    let hotspotBusy = null;
    let hotspotEpoch = 0;
    let mountedView = null;
    let mainUi = null;
    let settingsUi = null;
    let downUi = null;
    let lastNativeTheme = null;
    let lastResizeKey = null;

    function emitRender(resizeKey) {
      window.dispatchEvent(new CustomEvent("aside-pulse:render", { detail: snapshot && snapshot.ok ? snapshot : null }));
      if (window.__ASIDE_PULSE_NATIVE__) {
        if (derived.theme !== lastNativeTheme) {
          lastNativeTheme = derived.theme;
          window.__ASIDE_PULSE_NATIVE__.setTheme?.(derived.theme);
        }
        if (resizeKey !== lastResizeKey) {
          lastResizeKey = resizeKey;
          window.__ASIDE_PULSE_NATIVE__.resize?.();
        }
      }
    }

    function openAsideRoutines() {
      if (typeof opts.openUrl === "function") {
        opts.openUrl(ASIDE_ROUTINES_URL);
        return;
      }
      if (typeof chrome !== "undefined" && chrome.tabs?.create && !window.__ASIDE_PULSE_PREVIEW__) {
        chrome.tabs.create({ url: ASIDE_ROUTINES_URL });
        return;
      }
      window.open(ASIDE_ROUTINES_URL, "_blank", "noopener,noreferrer");
    }

    function gearButton(active) {
      return h("button", {
        class: "ap-icon-btn",
        type: "button",
        "aria-label": active ? "Close preferences" : "Preferences",
        "aria-pressed": String(active),
        title: active ? "Back to Pulse" : "Preferences",
        onclick: () => { view = active ? "main" : "settings"; render(); },
      }, asideGearIcon(active));
    }

    function renderGearHeader(title, active) {
      return h("div", { class: "ap-head" },
        h("span", { class: "ap-brand", text: title }),
        gearButton(active),
      );
    }

    function commitPrefs(patch) {
      derived = Object.assign({}, derived, { prefs: validPrefs(Object.assign({}, derived.prefs, patch)) });
      render();
      send({ cmd: "set_prefs", prefs: patch }).then((res) => {
        if (res?.ok && res.prefs) {
          derived = Object.assign({}, derived, { prefs: validPrefs(res.prefs) });
          render();
        }
        refresh();
      }).catch(() => refresh());
    }

    function mountSettingsUi() {
      const hsSw = createSwitch((next) => commitPrefs({ showHotspot: next }), "Personal Hotspot");
      const lowBatteryBtns = [0, 10, 20, 30].map((v) => ({
        val: v,
        el: h("button", {
          class: "ap-seg-btn", type: "button",
          "aria-pressed": "false",
          text: v === 0 ? "Off" : `${v}%`,
          onclick: () => commitPrefs({ lowBattery: v }),
        }),
      }));
      const routineLimitBtns = [1, 3, 5, 10].map((n) => ({
        val: n,
        el: h("button", {
          class: "ap-seg-btn", type: "button",
          "aria-pressed": "false",
          text: String(n),
          onclick: () => commitPrefs({ routineLimit: n }),
        }),
      }));
      const hsTile = h("div", {
        class: "ap-tile ap-two-line",
      },
        h("div", { class: "ap-copy" },
          h("span", { class: "ap-label", text: "Personal Hotspot" }),
          h("span", { class: "ap-sub", text: "Show nearby iPhone to join" }),
        ),
        hsSw.el,
        hsSw.defs,
      );
      const head = renderGearHeader("Preferences", true);
      const prefsCard = h("section", { class: "ap-card", "aria-label": "Preferences" },
        h("div", { class: "ap-set-row" },
          h("div", { class: "ap-copy" },
            h("span", { class: "ap-label", text: "Battery auto-sleep" }),
            h("span", { class: "ap-sub", text: "Sleep Mac when battery drops to" }),
          ),
          h("div", { class: "ap-seg full", role: "group", "aria-label": "Sleep Mac when battery drops to" },
            ...lowBatteryBtns.map((b) => b.el),
          ),
        ),
        h("div", { class: "ap-set-inline" },
          h("span", { class: "ap-label", text: "Routines shown" }),
          h("div", { class: "ap-seg", role: "group", "aria-label": "Routines shown" },
            ...routineLimitBtns.map((b) => b.el),
          ),
        ),
      );
      const hsCard = h("section", { class: "ap-card", "aria-label": "Personal Hotspot" }, hsTile);
      settingsUi = { head, prefsCard, hsCard, lowBatteryBtns, routineLimitBtns, hsSw };
      root.replaceChildren(head, prefsCard, hsCard);
      mountedView = "settings";
    }

    function renderSettings() {
      root.classList.remove("ap-compact");
      if (root.dataset.theme !== derived.theme) root.dataset.theme = derived.theme;
      if (mountedView !== "settings" || !settingsUi) mountSettingsUi();
      for (const b of settingsUi.lowBatteryBtns) {
        setAttr(b.el, "aria-pressed", String(derived.prefs.lowBattery === b.val));
      }
      for (const b of settingsUi.routineLimitBtns) {
        setAttr(b.el, "aria-pressed", String(derived.prefs.routineLimit === b.val));
      }
      settingsUi.hsSw.set(derived.prefs.showHotspot);
      emitRender("settings");
    }

    async function fetchStatus() {
      try {
        return await send({ cmd: "status" });
      } catch (err) {
        return { ok: false, error: err && err.message };
      }
    }

    function mountDownUi() {
      const retryBtn = h("button", {
        class: "ap-mini-btn primary",
        type: "button",
        text: "Retry",
        "data-k": "retry",
        onclick: triggerRetry,
      });
      const head = h("div", { class: "ap-head" }, h("span", { class: "ap-brand", text: "Pulse" }));
      const card = h("section", { class: "ap-card", "aria-label": "Pulse status" },
        h("div", { class: "ap-tile ap-two-line" },
          h("div", { class: "ap-copy" },
            h("span", { class: "ap-label err", text: "Pulse isn’t running" }),
            h("span", { class: "ap-sub", text: "Couldn’t reach local service" }),
          ),
          retryBtn,
        ),
      );
      downUi = { head, card, retryBtn, mode: null };
      root.replaceChildren(head, card);
      mountedView = "down";
    }

    function renderPulseDown() {
      root.classList.add("ap-compact");
      if (root.dataset.theme !== derived.theme) root.dataset.theme = derived.theme;
      if (mountedView !== "down" || !downUi) mountDownUi();
      const nextMode = retrying ? "busy" : "idle";
      if (downUi.mode !== nextMode) {
        downUi.mode = nextMode;
        if (retrying) {
          setClass(downUi.retryBtn, "ap-mini-btn busy");
          setDisabled(downUi.retryBtn, true);
          setAttr(downUi.retryBtn, "aria-label", "Retrying");
          downUi.retryBtn.textContent = "";
          downUi.retryBtn.replaceChildren(spokeSpinner());
        } else {
          setClass(downUi.retryBtn, "ap-mini-btn primary");
          setDisabled(downUi.retryBtn, false);
          setAttr(downUi.retryBtn, "aria-label", null);
          downUi.retryBtn.replaceChildren();
          downUi.retryBtn.textContent = "Retry";
        }
      }
      emitRender("down");
    }

    async function triggerRetry() {
      if (retrying) return;
      retrying = true;
      renderPulseDown();
      const res = await fetchStatus();
      retrying = false;
      applyStatus(res);
    }

    async function commitAwake(next) {
      const e = ++epoch;
      derived = Object.assign({}, derived, {
        awake: next,
        awakeScope: next ? derived.awakeScope === "sleep" ? "on_close" : derived.awakeScope : "sleep",
      });
      render();
      let res;
      try {
        res = await send({ cmd: "set_awake", mode: next ? "awake" : "sleep" });
      } catch (err) {
        res = { ok: false, error: err && err.message };
      }
      if (e !== epoch) return;
      if (res?.ok) applyStatus(res);
      else refresh();
    }

    async function triggerHotspot() {
      if (hotspotBusy) return;
      const connected = derived.hotspot.state === "connected";
      if (!connected && derived.hotspot.state !== "ready") return;
      const e = ++hotspotEpoch;
      hotspotBusy = { action: connected ? "disconnect" : "join", name: derived.hotspot.name };
      derived = Object.assign({}, derived, {
        hotspot: {
          state: "waking",
          name: derived.hotspot.name,
        },
      });
      render();
      let res;
      try {
        res = await send({ cmd: connected ? "hotspot_disconnect" : "hotspot_join" });
      } catch (err) {
        res = { ok: false, error: err && err.message };
      }
      if (e !== hotspotEpoch) return;
      hotspotBusy = null;
      epoch++;
      if (res?.ok) applyStatus(res);
      else refresh();
    }

    function routineItem(r) {
      const label = r.status === "paused" ? "Paused" : (r.scheduleLabel || "Scheduled in Aside");
      return h("button", {
        class: "ap-rt-item" + (r.status === "paused" ? " paused" : ""),
        type: "button",
        title: "Open in Aside",
        "data-k": "routine-item",
        onclick: openAsideRoutines,
      },
        h("span", { class: "ap-rt-copy" },
          h("span", { class: "ap-rt-name", text: r.name || "(untitled)" }),
          h("span", { class: "ap-rt-meta", text: label }),
        ),
        extIcon(),
      );
    }

    function mountMainUi() {
      const head = renderGearHeader("Pulse", false);
      const keepSub = h("span", { class: "ap-sub" });
      const keepSw = createSwitch(commitAwake, "Keep Mac awake");
      const keepRow = h("div", { class: "ap-tile ap-two-line" },
        h("div", { class: "ap-copy" },
          h("span", { class: "ap-label", text: "Keep Mac awake" }),
          keepSub,
        ),
        keepSw.el,
        keepSw.defs,
      );
      const powerSub = h("span", { class: "ap-sub" });
      const powerVal = h("span", { class: "ap-v-text" });
      const powerRow = h("div", { class: "ap-tile ap-two-line" },
        h("div", { class: "ap-copy" },
          h("span", { class: "ap-label", text: "Power" }),
          powerSub,
        ),
        h("span", { class: "ap-v", "data-k": "power" }, powerVal),
      );
      const hsSub = h("span", { class: "ap-sub" });
      const hsCopy = h("div", { class: "ap-copy" },
        h("span", { class: "ap-label", text: "Personal Hotspot" }),
        hsSub,
      );
      const hsBtn = h("button", { class: "ap-mini-btn", type: "button", onclick: triggerHotspot });
      const hsDot = h("span", { class: "ap-dot" });
      const hsGroup = h("span", { class: "ap-hotspot-group" }, hsBtn, hsDot);
      const hsRow = h("div", { class: "ap-tile ap-two-line" }, hsCopy);
      const statusCard = h("section", { class: "ap-card", "aria-label": "Keep Mac awake and power" },
        keepRow,
        powerRow,
        hsRow,
      );
      const rtSummaryText = h("span");
      const rtToggle = h("button", {
        class: "ap-rt-toggle", type: "button", "aria-expanded": "false",
        "data-k": "routines-toggle",
        onclick: () => { rtOpen = !rtOpen; render(); if (rtOpen) refreshRoutines(); },
      },
        h("span", { class: "ap-label", text: "Routines" }),
        h("span", { class: "ap-rt-summary" }, rtSummaryText, chevronIcon()),
      );
      const rtPanel = h("div", {
        class: "ap-rt-panel",
        "data-k": "routines-panel",
        hidden: true,
      });
      const rtCard = h("section", { class: "ap-card ap-rt-section", "aria-label": "Routines" }, rtToggle, rtPanel);
      mainUi = {
        head, statusCard, rtCard,
        keepSub, keepSw,
        powerSub, powerVal,
        hsRow, hsCopy, hsSub, hsGroup, hsBtn, hsDot,
        hsGroupMounted: false,
        hsBtnMode: null,
        rtToggle, rtSummaryText, rtPanel,
        routinesKey: null,
      };
      root.replaceChildren(head, statusCard, rtCard);
      mountedView = "main";
    }

    function updateHotspotUi(offlineWarn) {
      const showRow = derived.prefs.showHotspot;
      setHidden(mainUi.hsRow, !showRow);
      const hs = derived.hotspot;
      const isWaking = hs.state === "waking";
      const isConnected = hs.state === "connected";
      const isNone = hs.state === "none";
      setText(mainUi.hsSub, isNone || !hs.name ? "No iPhone nearby" : hs.name);
      const showGroup = showRow && !isNone;
      if (showGroup !== mainUi.hsGroupMounted) {
        mainUi.hsGroupMounted = showGroup;
        if (showGroup) mainUi.hsRow.replaceChildren(mainUi.hsCopy, mainUi.hsGroup);
        else mainUi.hsRow.replaceChildren(mainUi.hsCopy);
      }
      if (!showGroup) {
        mainUi.hsBtnMode = null;
        return;
      }
      const nextMode = isWaking
        ? (hotspotBusy?.action === "disconnect" ? "waking:disconnect" : "waking:join")
        : isConnected
          ? "connected"
          : (offlineWarn ? "ready:primary" : "ready:normal");
      if (mainUi.hsBtnMode !== nextMode) {
        mainUi.hsBtnMode = nextMode;
        if (isWaking) {
          const label = hotspotBusy?.action === "disconnect" ? "Disconnecting" : "Joining";
          setClass(mainUi.hsBtn, "ap-mini-btn busy");
          setDisabled(mainUi.hsBtn, true);
          setAttr(mainUi.hsBtn, "aria-label", label);
          mainUi.hsBtn.textContent = "";
          mainUi.hsBtn.replaceChildren(spokeSpinner());
        } else if (isConnected) {
          setClass(mainUi.hsBtn, "ap-mini-btn");
          setDisabled(mainUi.hsBtn, false);
          setAttr(mainUi.hsBtn, "aria-label", null);
          mainUi.hsBtn.replaceChildren();
          mainUi.hsBtn.textContent = "Disconnect";
        } else {
          setClass(mainUi.hsBtn, "ap-mini-btn" + (offlineWarn ? " primary" : ""));
          setDisabled(mainUi.hsBtn, false);
          setAttr(mainUi.hsBtn, "aria-label", null);
          mainUi.hsBtn.replaceChildren();
          mainUi.hsBtn.textContent = "Join";
        }
      }
      setClass(mainUi.hsDot, "ap-dot" + (isConnected ? " on" : ""));
    }

    function updateRoutinesUi() {
      const list = routinesData?.ok && Array.isArray(routinesData.routines) ? routinesData.routines : [];
      const activeCount = routinesData?.ok && typeof routinesData.counts?.active === "number"
        ? routinesData.counts.active
        : list.filter((r) => r.status !== "paused").length;
      const shown = list.slice(0, derived.prefs.routineLimit);
      const hiddenCount = Math.max(0, list.length - shown.length);
      setAttr(mainUi.rtToggle, "aria-expanded", String(rtOpen));
      setText(mainUi.rtSummaryText, routinesLoading ? "…" : `${activeCount} active`);
      setHidden(mainUi.rtPanel, !rtOpen);
      const nextKey = JSON.stringify([
        shown.map((r) => [r.name || "", r.status || "", r.scheduleLabel || ""]),
        hiddenCount,
      ]);
      if (mainUi.routinesKey !== nextKey) {
        mainUi.routinesKey = nextKey;
        const nodes = shown.map(routineItem);
        if (hiddenCount > 0) {
          nodes.push(h("div", { class: "ap-rt-more", text: `${hiddenCount} more in Aside` }));
        }
        mainUi.rtPanel.replaceChildren(...nodes);
      }
      return `${rtOpen ? 1 : 0}:${shown.length}:${hiddenCount > 0 ? 1 : 0}`;
    }

    function renderMain() {
      root.classList.remove("ap-compact");
      if (root.dataset.theme !== derived.theme) root.dataset.theme = derived.theme;
      if (mountedView !== "main" || !mainUi) mountMainUi();
      const asideErr = !derived.asideRunning;
      const offlineWarn = !asideErr && derived.awake && derived.offline;
      const power = powerText(derived, derived.prefs);
      const showPowerWarn = !asideErr && !offlineWarn && power.sub.warn;
      const modeSub = asideErr
        ? { text: "Aside isn’t running", cls: " err" }
        : offlineWarn
          ? { text: "No internet connection", cls: " warn" }
          : !derived.awake
            ? { text: "Mac sleeps normally", cls: "" }
            : { text: derived.awakeScope === "while_open" ? "While the lid is open" : "Even with the lid closed", cls: "" };
      setClass(mainUi.keepSub, "ap-sub" + modeSub.cls);
      setText(mainUi.keepSub, modeSub.text);
      mainUi.keepSw.set(derived.awake);
      setClass(mainUi.powerSub, "ap-sub" + (showPowerWarn ? " warn" : ""));
      setText(mainUi.powerSub, power.sub.text);
      setText(mainUi.powerVal, power.value);
      updateHotspotUi(offlineWarn);
      const rtLayout = updateRoutinesUi();
      emitRender(`main:${derived.prefs.showHotspot ? 1 : 0}:${rtLayout}`);
    }

    function render() {
      if (!snapshot || snapshot.ok !== true) renderPulseDown();
      else if (view === "settings") renderSettings();
      else renderMain();
    }

    function applyStatus(res) {
      if (res && res.ok === true) {
        snapshot = res;
        const next = derive(res);
        if (hotspotBusy) {
          next.hotspot = { state: "waking", name: hotspotBusy.name || next.hotspot.name };
        }
        derived = next;
      } else {
        snapshot = { ok: false, error: res?.error || "Couldn’t reach local service" };
      }
      render();
    }

    async function refresh() {
      const e = epoch;
      const res = await fetchStatus();
      if (e !== epoch) return;
      applyStatus(res);
    }

    async function refreshRoutines() {
      routinesLoading = true;
      if (rtOpen) render();
      let res;
      try {
        res = await send({ cmd: "routines" });
      } catch (err) {
        res = { ok: false, error: err && err.message, routines: [] };
      }
      routinesLoading = false;
      routinesData = res && typeof res === "object" ? res : { ok: false, routines: [] };
      if (snapshot?.ok) render();
    }

    function startPoll() {
      if (opts.poll === false || timer) return;
      timer = setInterval(refresh, 2000);
    }
    function stopPoll() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    }

    function resetView() {
      stopPoll();
      view = "main";
      rtOpen = false;
      if (snapshot) render();
    }

    function resetToMain() {
      view = "main";
      rtOpen = false;
      if (snapshot) render();
      startPoll();
      refresh();
      refreshRoutines();
    }

    function destroy() {
      stopPoll();
      epoch++;
      hotspotEpoch++;
      hotspotBusy = null;
    }

    refresh();
    refreshRoutines();
    if (opts.startPolling !== false) startPoll();
    return { refresh, refreshRoutines, render, resetView, resetToMain, destroy };
  }

  window.AsidePulsePopup = { create };

  const rootEl = document.getElementById("root");
  const nativeBridge = typeof window !== "undefined" ? window.__ASIDE_PULSE_NATIVE__ : null;
  const hasChrome = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage;
  if (rootEl && nativeBridge && !window.__ASIDE_PULSE_PREVIEW__) {
    const popup = create(rootEl, {
      send: (payload) => nativeBridge.send(payload),
      openUrl: (url) => nativeBridge.openUrl(url),
      startPolling: false,
    });
    window.__ASIDE_PULSE_SHOW__ = () => popup.resetToMain();
    window.__ASIDE_PULSE_HIDE__ = () => popup.resetView();
    window.addEventListener("unload", () => popup.destroy());
  } else if (rootEl && hasChrome && !window.__ASIDE_PULSE_PREVIEW__) {
    const send = (payload) => new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "aside-pulse-cmd", payload }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res);
      });
    });
    const popup = create(rootEl, { send });
    window.addEventListener("unload", () => popup.destroy());
  }
})();
