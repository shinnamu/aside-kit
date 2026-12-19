(function initShotHelper() {
  const isPage = (o) =>
    Boolean(
      o &&
        typeof o.screenshot === "function" &&
        typeof o.evaluate === "function" &&
        typeof o.locator === "function" &&
        typeof o.boundingBox !== "function"
    );

  const isLocator = (o) =>
    Boolean(
      o &&
        typeof o.screenshot === "function" &&
        typeof o.boundingBox === "function" &&
        typeof o.evaluate === "function"
    );

  function resolveType(opts, isLoc) {
    const t = opts && typeof opts.type === "string" ? opts.type.toLowerCase() : "";
    if (t === "png" || t === "webp") return t;
    if (t === "jpeg" || t === "jpg") return "jpeg";
    const p = opts && typeof opts.path === "string" ? opts.path.toLowerCase() : "";
    if (p.endsWith(".png")) return "png";
    if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "jpeg";
    if (p.endsWith(".webp")) return "webp";
    return isLoc ? "webp" : "png";
  }

  function resolveQuality(opts) {
    if (opts && typeof opts.quality === "number" && Number.isFinite(opts.quality)) {
      return opts.quality > 1 ? Math.min(1, Math.max(0, opts.quality / 100)) : Math.min(1, Math.max(0, opts.quality));
    }
    return 0.9;
  }

  async function findPageForLocator(loc) {
    const candidates = [];
    if (typeof page !== "undefined" && isPage(page)) candidates.push(page);
    if (typeof tabs !== "undefined" && Array.isArray(tabs)) {
      for (const t of tabs) {
        if (isPage(t) && !candidates.includes(t)) candidates.push(t);
      }
    }
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const tok = "sp_" + Math.random().toString(36).slice(2) + "_" + Date.now();
    const marked = await loc
      .evaluate((el, t) => {
        const doc = (el && el.ownerDocument) || document;
        const root = doc.documentElement || doc.body;
        if (!root) return false;
        root.setAttribute("data-aside-shot-probe", t);
        try {
          const topRoot = window.top && window.top.document && window.top.document.documentElement;
          if (topRoot && topRoot !== root) topRoot.setAttribute("data-aside-shot-probe", t);
        } catch {}
        return true;
      }, tok)
      .catch(() => false);
    if (!marked) return candidates[0];
    for (const cand of candidates) {
      const hit = await cand
        .evaluate((expected) => {
          const root = document.documentElement || document.body;
          if (root && root.getAttribute("data-aside-shot-probe") === expected) {
            root.removeAttribute("data-aside-shot-probe");
            return true;
          }
          return false;
        }, tok)
        .catch(() => false);
      if (hit) return cand;
    }
    return candidates[0];
  }

  function sniffImageMime(buf) {
    if (!buf || buf.length < 12) return "";
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
    if (
      buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) {
      return "image/webp";
    }
    return "";
  }

  async function cropPageRect(pg, rect, opts, isLoc) {
    const useFullPage = Boolean(opts && opts.fullPage);
    const rawFull = await pg.screenshot({ type: "png", ...(useFullPage ? { fullPage: true } : {}) });
    const full = rawFull ? Buffer.from(rawFull) : null;
    const srcMime = sniffImageMime(full);
    if (!srcMime) {
      throw new Error("shot: full screenshot did not return PNG, JPEG, or WebP bytes");
    }
    const metrics = await pg.evaluate(() => ({
      iw: window.innerWidth,
      ih: window.innerHeight,
      sw: Math.max(window.innerWidth, document.documentElement ? document.documentElement.scrollWidth : 0),
      sh: Math.max(window.innerHeight, document.documentElement ? document.documentElement.scrollHeight : 0),
    }));
    const refW = useFullPage ? metrics.sw : metrics.iw;
    const refH = useFullPage ? metrics.sh : metrics.ih;
    if (!refW || !refH) throw new Error("shot: invalid viewport metrics");

    const x0 = Math.max(0, rect.x);
    const y0 = Math.max(0, rect.y);
    const x1 = Math.min(refW, rect.x + rect.width);
    const y1 = Math.min(refH, rect.y + rect.height);
    if (x1 <= x0 || y1 <= y0) {
      throw new Error("shot: crop region is outside the captured area");
    }

    const outType = resolveType(opts, isLoc);
    const mime = outType === "jpeg" ? "image/jpeg" : outType === "webp" ? "image/webp" : "image/png";
    const quality = resolveQuality(opts);

    const b64 = await pg.evaluate(
      async ({ src, srcMime, box, mime, quality }) => {
        const bin = atob(src);
        const u = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        const bmp = await createImageBitmap(new Blob([u], { type: srcMime }));
        let blob;
        try {
          const fw = bmp.width;
          const fh = bmp.height;
          if (!fw || !fh) throw new Error("shot: decoded image has zero dimensions");
          const sx = fw / box.refW;
          const sy = fh / box.refH;
          const rx = Math.max(0, Math.min(fw - 1, Math.round(box.x0 * sx)));
          const ry = Math.max(0, Math.min(fh - 1, Math.round(box.y0 * sy)));
          const rx2 = Math.max(rx + 1, Math.min(fw, Math.round(box.x1 * sx)));
          const ry2 = Math.max(ry + 1, Math.min(fh, Math.round(box.y1 * sy)));
          const rw = rx2 - rx;
          const rh = ry2 - ry;
          if (typeof OffscreenCanvas !== "undefined") {
            const c = new OffscreenCanvas(rw, rh);
            c.getContext("2d").drawImage(bmp, rx, ry, rw, rh, 0, 0, rw, rh);
            blob = await c.convertToBlob(mime === "image/png" ? { type: mime } : { type: mime, quality });
          } else {
            const c = document.createElement("canvas");
            c.width = rw;
            c.height = rh;
            c.getContext("2d").drawImage(bmp, rx, ry, rw, rh, 0, 0, rw, rh);
            blob = await new Promise((resolve, reject) =>
              c.toBlob((b) => (b ? resolve(b) : reject(new Error("canvas.toBlob failed"))), mime, quality)
            );
          }
        } finally {
          if (typeof bmp.close === "function") bmp.close();
        }
        const out = new Uint8Array(await blob.arrayBuffer());
        let s = "";
        for (let i = 0; i < out.length; i += 0x8000) {
          s += String.fromCharCode(...out.subarray(i, i + 0x8000));
        }
        return btoa(s);
      },
      { src: full.toString("base64"), srcMime, box: { x0, y0, x1, y1, refW, refH }, mime, quality }
    );

    const buf = Buffer.from(b64, "base64");
    if (opts && typeof opts.path === "string" && opts.path) {
      await fs.mkdir(path.dirname(opts.path), { recursive: true }).catch(() => {});
      await fs.writeFile(opts.path, buf);
    }
    return buf;
  }

  async function captureLocator(pg, loc, opts) {
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    await pg
      .evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      .catch(() => {});
    const box = await loc.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) {
      throw new Error("shot: target element is not visible");
    }
    const margin = opts && typeof opts.margin === "number" && Number.isFinite(opts.margin) ? opts.margin : 8;
    const info = await pg
      .evaluate(() => ({
        iw: window.innerWidth,
        ih: window.innerHeight,
        sx: window.scrollX,
        sy: window.scrollY,
        sh: document.documentElement ? document.documentElement.scrollHeight : window.innerHeight,
      }))
      .catch(() => null);

    let useFullPage = false;
    let rect = {
      x: box.x - margin,
      y: box.y - margin,
      width: box.width + margin * 2,
      height: box.height + margin * 2,
    };

    if (info && box.height > info.ih + 4 && info.sh > info.ih + 4) {
      const isFixed = await loc
        .evaluate((el) => {
          let cur = el;
          while (cur && cur.nodeType === 1) {
            const pos = getComputedStyle(cur).position;
            if (pos === "fixed" || pos === "sticky") return true;
            cur = cur.parentElement;
          }
          return false;
        })
        .catch(() => true);
      if (!isFixed) {
        useFullPage = true;
        rect = {
          x: box.x + info.sx - margin,
          y: box.y + info.sy - margin,
          width: box.width + margin * 2,
          height: box.height + margin * 2,
        };
      }
    }

    return cropPageRect(pg, rect, { ...(opts || {}), fullPage: useFullPage }, true);
  }

  globalThis.shot = async function shot(pg, target, outPath, opts = {}) {
    const loc = typeof target === "string" ? pg.locator(target) : target;
    const merged = { ...(opts || {}) };
    if (outPath && !merged.path) merged.path = outPath;
    if (!merged.type && !merged.path) merged.type = "png";
    return captureLocator(pg, loc, merged);
  };

  globalThis.__shotCall = async function __shotCall(recv, ...args) {
    const callOrig = () => (args.length ? recv.screenshot(...args) : recv.screenshot());
    const opts = args[0];
    if (isPage(recv)) {
      if (!opts || !opts.clip || typeof opts.clip !== "object") {
        return callOrig();
      }
      const c = opts.clip;
      if (
        typeof c.x !== "number" ||
        typeof c.y !== "number" ||
        typeof c.width !== "number" ||
        typeof c.height !== "number"
      ) {
        return callOrig();
      }
      return cropPageRect(recv, c, opts, false);
    }
    if (isLocator(recv)) {
      const pg = await findPageForLocator(recv);
      if (!pg) return callOrig();
      return captureLocator(pg, recv, opts || {});
    }
    return callOrig();
  };

  globalThis.__shotOpt = async function __shotOpt(recv, ...args) {
    if (recv == null) return undefined;
    return globalThis.__shotCall(recv, ...args);
  };
})();
