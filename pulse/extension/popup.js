// Aside Pulse popup: English-only minimal card with status + one Awake/Sleep switch.
// create(root, { send, poll }) mounts on any root, so the extension popup
// (chrome.runtime) and the live preview (mock) share this exact code.
(function () {
  const SVG_NS = "http://www.w3.org/2000/svg";
  let uid = 0;

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children) if (c != null) el.append(c);
    return el;
  }

  // The extension popup root is a polite live region: writing the same text
  // again on every poll would re-announce it, so only write real changes.
  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  function svg(w, h2, viewBox, inner) {
    const s = document.createElementNS(SVG_NS, "svg");
    s.setAttribute("width", w);
    s.setAttribute("height", h2);
    s.setAttribute("viewBox", viewBox);
    s.setAttribute("fill", "none");
    s.setAttribute("aria-hidden", "true");
    s.innerHTML = inner;
    return s;
  }

  const laptopIcon = () =>
    svg(14, 14, "0 0 14 14",
      '<rect x="2.25" y="2" width="9.5" height="7" rx="1.25" stroke="currentColor" stroke-width="1.5"/>' +
      '<path d="M1 11.75h12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>');

  const chevronIcon = () => {
    const s = svg(12, 12, "0 0 12 12",
      '<path d="M3 4.5l3 3 3-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>');
    s.setAttribute("class", "ap-rt-chev");
    return s;
  };

  const extIcon = () => {
    const s = svg(11, 11, "0 0 12 12",
      '<path d="M4.5 2.5H9.5V7.5M9.25 2.75L2.75 9.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>');
    s.setAttribute("class", "ap-rt-ext");
    return s;
  };

  function formatNextRunLocal(iso) {
    if (!iso) return "";
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return "";
    try {
      const fmt = new Intl.DateTimeFormat("en-GB", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const toParts = (ms) => {
        const o = {};
        for (const p of fmt.formatToParts(ms)) o[p.type] = p.value;
        return o;
      };
      const p = toParts(t);
      const nowP = toParts(Date.now());
      const hhmm = `${p.hour}:${p.minute}`;
      if (p.year === nowP.year && p.month === nowP.month && p.day === nowP.day) {
        return hhmm;
      }
      return `${p.month}/${p.day} ${hhmm}`;
    } catch (_) {
      return "";
    }
  }

  // ---- refraction map: 64x42 pill, R/G = x/y displacement (128 = neutral) ----
  // Near the rim the sample point is pulled toward the centre, which bends the
  // backdrop like the edge of a glass lens. Generated once with a canvas.
  let lensMapUrl = null;
  function lensMap() {
    if (lensMapUrl !== null) return lensMapUrl;
    lensMapUrl = "";
    try {
      const W = 64, H = 42, R = H / 2, BAND = 11;
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext("2d");
      const img = ctx.createImageData(W, H);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const px = x + 0.5, py = y + 0.5;
          const qx = Math.min(Math.max(px, R), W - R); // nearest point on the pill's spine
          const dx = px - qx, dy = py - R;
          const dist = Math.hypot(dx, dy);
          const depth = R - dist; // > 0 inside the pill
          let r = 128, g = 128;
          if (dist > 0 && depth >= 0 && depth < BAND) {
            const k = Math.pow(1 - depth / BAND, 2);
            r = Math.round(128 - (dx / dist) * k * 127);
            g = Math.round(128 - (dy / dist) * k * 127);
          }
          const i = (y * W + x) * 4;
          img.data[i] = r;
          img.data[i + 1] = g;
          img.data[i + 2] = 128;
          img.data[i + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      lensMapUrl = canvas.toDataURL("image/png");
    } catch (_) {
      lensMapUrl = "";
    }
    return lensMapUrl;
  }

  // ---- Aside-style Liquid Glass switch ----------------------------------------
  // Idle: white 24x16 thumb. Pressed/dragging: the thumb fades out and a 36x24
  // glass knob swells in its place. Knob centre travels 14..26 (off..on).
  function createSwitch(onCommit) {
    const id = "ap-lens-" + ++uid;
    const thumb = h("span", { class: "ap-sw-thumb" });
    const lens = h("span", { class: "ap-sw-lens" });
    const sheen = h("span", { class: "ap-sw-sheen" });
    const glass = h("span", { class: "ap-sw-glass", "aria-hidden": "true" }, lens, sheen);
    const btn = h("button", {
      class: "ap-switch", type: "button", role: "switch",
      "aria-label": "Keep awake", "aria-checked": "false", "data-k": "switch",
    }, thumb, glass);

    // Displacement filter lives in an inline <svg>, referenced from the lens layer.
    const defs = document.createElementNS(SVG_NS, "svg");
    defs.setAttribute("class", "ap-sw-defs");
    defs.setAttribute("width", "0");
    defs.setAttribute("height", "0");
    defs.setAttribute("aria-hidden", "true");
    defs.setAttribute("focusable", "false");
    const map = lensMap();
    if (map && window.CSS && CSS.supports && CSS.supports("backdrop-filter", `url(#${id})`)) {
      defs.innerHTML =
        `<filter id="${id}" x="0" y="0" width="36" height="24" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">` +
        `<feImage href="${map}" x="0" y="0" width="36" height="24" preserveAspectRatio="none" result="map"/>` +
        `<feDisplacementMap in="SourceGraphic" in2="map" scale="12" xChannelSelector="R" yChannelSelector="G"/>` +
        `</filter>`;
      lens.style.setProperty("backdrop-filter", `url(#${id})`);
      lens.style.setProperty("-webkit-backdrop-filter", `url(#${id})`);
    }

    let on = false;
    let press = null;

    const clamp = (v) => Math.min(26, Math.max(14, v));

    function setOn(next) {
      on = next;
      btn.setAttribute("aria-checked", String(next));
    }

    function release() {
      btn.classList.remove("pressed");
      btn.removeAttribute("data-preview");
      btn.style.removeProperty("--cx");
      press = null;
    }

    function commit(next) {
      setOn(next); // optimistic: flips immediately
      onCommit(next);
    }

    btn.addEventListener("pointerdown", (e) => {
      if (btn.disabled || press || (e.pointerType === "mouse" && e.button !== 0)) return;
      const cx0 = on ? 26 : 14;
      press = { pid: e.pointerId, x0: e.clientX, cx0, cx: cx0, dragged: false };
      try { btn.setPointerCapture(e.pointerId); } catch (_) { /* synthetic events */ }
      btn.classList.add("pressed");
      btn.setAttribute("data-preview", on ? "on" : "off");
    });

    btn.addEventListener("pointermove", (e) => {
      if (!press || e.pointerId !== press.pid) return;
      const dx = e.clientX - press.x0;
      if (Math.abs(dx) >= 3) press.dragged = true;
      if (!press.dragged) return;
      press.cx = clamp(press.cx0 + dx);
      btn.style.setProperty("--cx", String(press.cx));
      btn.setAttribute("data-preview", press.cx >= 20 ? "on" : "off");
    });

    btn.addEventListener("pointerup", (e) => {
      if (!press || e.pointerId !== press.pid) return;
      const next = press.dragged ? press.cx >= 20 : !on;
      const changed = next !== on;
      release(); // same style pass as the aria-checked flip, so the spring plays
      if (changed) commit(next);
    });

    const cancel = (e) => {
      if (press && e.pointerId === press.pid) release();
    };
    btn.addEventListener("pointercancel", cancel);
    btn.addEventListener("lostpointercapture", cancel);

    // Keyboard (Space/Enter) and programmatic clicks have detail === 0.
    // Real pointer clicks are already handled on pointerup.
    btn.addEventListener("click", (e) => {
      if (e.detail !== 0 || btn.disabled) return;
      commit(!on);
    });

    return {
      el: btn,
      defs,
      // Server truth. Ignored while the user is mid-gesture.
      set(next, disabled) {
        btn.disabled = !!disabled;
        if (press) return;
        setOn(!!next);
      },
    };
  }

  // ---- card ---------------------------------------------------------------------
  function formatPower(power) {
    if (!power || typeof power !== "object" || power.source === "unknown") {
      return { text: "Unavailable", muted: true };
    }
    if (power.source === "ac") {
      if (typeof power.percent === "number" && power.state === "charging" && power.percent < 100) {
        return { text: `Plugged in · ${power.percent}%`, muted: false };
      }
      return { text: "Plugged in", muted: false };
    }
    if (power.source === "battery") {
      const parts = ["Battery"];
      if (typeof power.percent === "number") parts[0] = `Battery ${power.percent}%`;
      if (power.remaining) parts.push(power.remaining);
      return { text: parts.join(" · "), muted: false };
    }
    return { text: "Unavailable", muted: true };
  }

  function derive(s) {
    const f = s.facts || {};
    const wm = s.workmode;
    const awake = f.sleepDisabled != null
      ? !!f.sleepDisabled
      : wm ? wm.mode === "awake" : s.lit === true;
    const awakeScope = f.awakeScope || (wm && wm.awakeScope) || (
      !awake
        ? "sleep"
        : f.pmsetSleepDisabled === true
          ? "on_close"
          : f.caffeinateRunning === true
            ? "while_open"
            : "on_close"
    );
    return {
      awake,
      awakeScope,
      displayDimmed: f.displayDimmed === true,
      power: f.power || null,
      asideRunning: f.asideRunning === true,
      lit: s.lit === true,
      canControl: !(wm && wm.canControl === false),
    };
  }

  // Optimistic copy of a status reply with the new Awake setting applied.
  function patch(s, awake) {
    const prevF = s.facts || {};
    const nextScope = !awake
      ? "sleep"
      : (s.workmode && s.workmode.customCommand) || prevF.pmsetSleepDisabled
        ? "on_close"
        : "while_open";
    const f = Object.assign({}, prevF, {
      sleepDisabled: awake,
      awakeScope: nextScope,
      displayDimmed: awake ? prevF.displayDimmed === true : false,
    });
    const next = Object.assign({}, s, { facts: f });
    if (s.workmode) {
      next.workmode = Object.assign({}, s.workmode, {
        mode: awake ? "awake" : "sleep",
        awakeScope: nextScope,
        sleepDisabled: awake,
      });
    }
    if (!s.mode || s.mode === "aside_awake") next.lit = awake && f.asideRunning === true;
    return next;
  }

  function create(root, opts) {
    const send = opts.send;
    let state = null;
    let ui = null;
    let timer = null;
    let inflight = 0;
    let epoch = 0;
    let errKey = null;
    let routinesData = null;
    let routinesOpen = false;
    let routinesLoading = false;

    function kv(label, dd) {
      return h("div", { class: "ap-row" }, h("dt", { class: "ap-k", text: label }), dd);
    }

    function openChannelUrl(url, routine) {
      if (!url) return;
      if (typeof opts.openUrl === "function") {
        opts.openUrl(url, routine);
        return;
      }
      if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.create && !window.__ASIDE_PULSE_PREVIEW__) {
        chrome.tabs.create({ url });
        return;
      }
      window.open(url, "_blank", "noopener,noreferrer");
    }

    function buildRoutineItem(r, paused) {
      const when = paused ? "Paused" : formatNextRunLocal(r.nextRunAt);
      const metaLeft = h("span", { class: "ap-rt-meta-left" },
        when ? h("span", { text: when }) : null,
        r.isOneOff ? h("span", { class: "ap-rt-badge", text: "once" }) : null,
      );
      const hasUrl = Boolean(r.channelUrl);
      const meta = h("span", { class: "ap-rt-meta" },
        metaLeft,
        hasUrl ? extIcon() : null,
      );
      const nameEl = h("span", { class: "ap-rt-name", text: r.name || "(untitled)" });
      const cls = "ap-rt-item" + (paused ? " paused" : "");
      if (hasUrl) {
        return h("button", {
          class: cls,
          type: "button",
          title: r.name || "",
          "data-k": "routine-item",
          onclick: () => openChannelUrl(r.channelUrl, r),
        }, nameEl, meta);
      }
      return h("div", { class: cls, title: r.name || "", "data-k": "routine-item" }, nameEl, meta);
    }

    function renderRoutines() {
      if (!ui) return;
      ui.rtToggle.setAttribute("aria-expanded", String(routinesOpen));
      ui.rtPanel.hidden = !routinesOpen;

      if (!routinesData) {
        setText(ui.rtCount, routinesLoading ? "…" : "-");
        ui.rtSummary.classList.add("muted");
        if (routinesOpen) {
          ui.rtPanel.replaceChildren(h("div", { class: "ap-rt-empty", text: routinesLoading ? "Loading…" : "Unavailable" }));
        }
        return;
      }

      if (!routinesData.ok) {
        setText(ui.rtCount, "-");
        ui.rtSummary.classList.add("muted");
        if (routinesOpen) {
          ui.rtPanel.replaceChildren(h("div", { class: "ap-rt-empty", text: "Unable to load routines." }));
        }
        return;
      }

      const list = Array.isArray(routinesData.routines) ? routinesData.routines : [];
      const activeList = list.filter((r) => r.status !== "paused");
      const pausedList = list.filter((r) => r.status === "paused");
      const activeCount = routinesData.counts && typeof routinesData.counts.active === "number"
        ? routinesData.counts.active
        : activeList.length;

      setText(ui.rtCount, `${activeCount} active`);
      ui.rtSummary.classList.toggle("muted", activeCount === 0);

      if (!routinesOpen) return;

      if (activeList.length === 0 && pausedList.length === 0) {
        ui.rtPanel.replaceChildren(h("div", { class: "ap-rt-empty", text: "No active routines." }));
        return;
      }

      const children = [];
      if (activeList.length > 0) {
        children.push(h("div", { class: "ap-rt-list" }, ...activeList.map((r) => buildRoutineItem(r, false))));
      }
      if (pausedList.length > 0) {
        children.push(h("div", { class: "ap-rt-paused-label", text: `Paused (${pausedList.length})` }));
        children.push(h("div", { class: "ap-rt-list" }, ...pausedList.map((r) => buildRoutineItem(r, true))));
      }
      ui.rtPanel.replaceChildren(...children);
    }

    async function refreshRoutines() {
      routinesLoading = true;
      renderRoutines();
      let res;
      try {
        res = await send({ cmd: "routines" });
      } catch (err) {
        res = { ok: false, error: err && err.message, routines: [] };
      }
      routinesLoading = false;
      routinesData = res && typeof res === "object" ? res : { ok: false, routines: [] };
      renderRoutines();
    }

    function toggleRoutines() {
      routinesOpen = !routinesOpen;
      renderRoutines();
      if (routinesOpen) refreshRoutines();
    }

    function buildUI() {
      const sw = createSwitch(commitSwitch);
      const dot = h("span", { class: "dot" });
      const stateText = h("span", { class: "ap-state-text" });
      const stateEl = h("span", { class: "ap-state unlit" }, dot, stateText);
      const modeV = h("dd", { class: "ap-v" });
      const powerV = h("dd", { class: "ap-v", "data-k": "power" });

      const rtPanelId = "ap-rt-panel-" + ++uid;
      const rtCount = h("span", { class: "ap-rt-count", text: "-" });
      const rtSummary = h("span", { class: "ap-rt-summary muted" }, rtCount, chevronIcon());
      const rtToggle = h("button", {
        class: "ap-rt-toggle",
        type: "button",
        "aria-expanded": String(routinesOpen),
        "aria-controls": rtPanelId,
        "data-k": "routines-toggle",
        onclick: toggleRoutines,
      }, h("span", { class: "ap-k", text: "Routines" }), rtSummary);
      const rtPanel = h("div", {
        class: "ap-rt-panel",
        id: rtPanelId,
        "data-k": "routines-panel",
        hidden: !routinesOpen,
      });
      const rtSection = h("section", { class: "ap-rt-section", "aria-label": "Routines" }, rtToggle, rtPanel);

      ui = { sw, stateEl, stateText, modeV, powerV, rtToggle, rtSummary, rtCount, rtPanel };
      root.replaceChildren(
        h("div", { class: "ap-head" },
          h("span", { class: "ap-title", text: "Aside Pulse" }),
          sw.el, sw.defs),
        h("dl", { class: "ap-rows" },
          kv("Status", h("dd", { class: "ap-v" }, stateEl)),
          kv("Mode", modeV),
          kv("Power", powerV),
          kv("Runs on", h("dd", { class: "ap-v" },
            h("span", { class: "ap-link" }, laptopIcon(), "This computer")))),
        rtSection);
      renderRoutines();
    }

    function update(s) {
      const d = derive(s);
      let text, cls;
      if (d.awake && d.asideRunning) {
        text = d.displayDimmed ? "Active · Dimmed" : "Active";
        cls = "lit";
      } else if (!d.awake) {
        text = "Sleep";
        cls = "unlit";
      } else {
        text = "Aside off";
        cls = "unlit";
      }
      ui.stateEl.className = "ap-state " + cls;
      setText(ui.stateText, text);

      if (!d.awake) {
        setText(ui.modeV, "Sleep");
      } else if (d.awakeScope === "while_open") {
        setText(ui.modeV, "Awake while open");
      } else {
        setText(ui.modeV, "Awake on close");
      }

      const pwr = formatPower(d.power);
      setText(ui.powerV, pwr.text);
      ui.powerV.classList.toggle("muted", pwr.muted);

      ui.sw.set(d.awake, !d.canControl);
    }

    function renderError(res) {
      ui = null;
      const msg = res && res.error ? String(res.error) : "Unable to reach Aside Pulse.";
      root.replaceChildren(
        h("div", { class: "ap-head" }, h("span", { class: "ap-title", text: "Aside Pulse" })),
        h("p", { class: "ap-err", text: msg }),
        h("button", {
          class: "ap-retry",
          type: "button",
          "data-k": "retry",
          text: "Retry",
          onclick: () => { refresh(); refreshRoutines(); },
        }),
      );
    }

    function render(res) {
      if (!res || !res.ok) {
        state = null;
        const k = JSON.stringify(res || null);
        if (ui || k !== errKey) {
          errKey = k;
          renderError(res);
        }
        return;
      }
      errKey = null;
      state = res;
      if (!ui) buildUI();
      update(state);
    }

    async function commitSwitch(next) {
      epoch++;
      inflight++;
      if (state) {
        state = patch(state, next);
        update(state); // Status / Mode follow immediately
      }
      let res;
      try {
        res = await send({ cmd: "set_workmode", mode: next ? "awake" : "sleep" });
      } catch (err) {
        res = { ok: false, error: err && err.message };
      }
      inflight--;
      if (inflight === 0) render(res); // only the latest command's reply wins
    }

    async function refresh() {
      const e = epoch;
      let res;
      try {
        res = await send({ cmd: "status" });
      } catch (err) {
        res = { ok: false, error: err && err.message };
      }
      if (e !== epoch || inflight > 0) return; // a command raced us; its reply is newer
      render(res);
    }

    function destroy() {
      if (timer) clearInterval(timer);
    }

    refresh();
    refreshRoutines();
    if (opts.poll !== false) timer = setInterval(refresh, 2000);
    return { refresh, refreshRoutines, render, destroy };
  }

  window.AsidePulsePopup = { create };

  // Auto-start only in the extension popup document (the preview sets __ASIDE_PULSE_PREVIEW__).
  const rootEl = document.getElementById("root");
  const hasChrome = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage;
  if (rootEl && hasChrome && !window.__ASIDE_PULSE_PREVIEW__) {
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
