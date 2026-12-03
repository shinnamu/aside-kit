import net from 'node:net';

const DEFAULT_PROBE_TARGETS = Object.freeze([
  Object.freeze({ host: '1.1.1.1', port: 443 }),
  Object.freeze({ host: '8.8.8.8', port: 443 })
]);

function probeTcpTarget({ host, port }, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
      }
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

export async function defaultProbeInternet({
  targets = DEFAULT_PROBE_TARGETS,
  timeoutMs = 2500
} = {}) {
  for (const target of targets) {
    if (await probeTcpTarget(target, timeoutMs)) return true;
  }
  return false;
}

export function createHotspotKeeper({
  getSnapshot,
  invalidateCache = () => {},
  joinHotspot,
  onReconnected = () => {},
  probeInternet = defaultProbeInternet,
  log = () => {},
  onlineIntervalMs = 25_000,
  confirmIntervalMs = 8_000,
  retryBackoffMs = [15_000, 30_000, 60_000],
  confirmFailures = 2,
  setTimer = (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimer = (t) => clearTimeout(t)
} = {}) {
  let running = false;
  let timer = null;
  let inFlight = false;
  let consecutiveFailures = 0;
  let retryIndex = 0;
  let userDisconnected = false;

  function clearScheduled() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function schedule(delayMs) {
    if (!running) return;
    clearScheduled();
    timer = setTimer(() => {
      timer = null;
      void tick();
    }, delayMs);
  }

  function isEligible(snapshot) {
    if (!snapshot || snapshot.ok !== true) return false;
    if (snapshot.prefs?.showHotspot !== true) return false;
    if (snapshot.facts?.sleepDisabled !== true) return false;
    if (userDisconnected) return false;
    if (snapshot.external?.network?.usbHotspot?.connected === true) return false;
    return true;
  }

  async function tickOnce() {
    if (inFlight) return { status: 'busy', nextDelayMs: onlineIntervalMs };
    inFlight = true;
    try {
      const snapshot = await getSnapshot({ includeHotspotRefresh: false });
      if (!isEligible(snapshot)) {
        consecutiveFailures = 0;
        retryIndex = 0;
        return { status: 'idle', nextDelayMs: onlineIntervalMs };
      }

      const online = Boolean(await probeInternet());
      if (online) {
        if (consecutiveFailures > 0 || retryIndex > 0) {
          log({ ok: true, event: 'hotspot_keeper_online' });
        }
        consecutiveFailures = 0;
        retryIndex = 0;
        return { status: 'online', nextDelayMs: onlineIntervalMs };
      }

      invalidateCache();
      const fresh = await getSnapshot({ includeHotspotRefresh: false });
      if (!isEligible(fresh)) {
        consecutiveFailures = 0;
        retryIndex = 0;
        return { status: 'idle', nextDelayMs: onlineIntervalMs };
      }

      consecutiveFailures += 1;
      if (consecutiveFailures < confirmFailures) {
        log({
          ok: true,
          event: 'hotspot_keeper_probe_failed',
          failures: consecutiveFailures,
          confirmFailures
        });
        return { status: 'confirming', nextDelayMs: confirmIntervalMs };
      }

      const attempt = retryIndex + 1;
      log({ ok: true, event: 'hotspot_keeper_reconnect_start', attempt });
      try {
        await joinHotspot({ force: true });
        consecutiveFailures = 0;
        retryIndex = 0;
        log({ ok: true, event: 'hotspot_keeper_reconnect_ok', attempt });
        try {
          await onReconnected();
        } catch {
        }
        return { status: 'reconnected', nextDelayMs: onlineIntervalMs };
      } catch (err) {
        const idx = Math.min(retryIndex, retryBackoffMs.length - 1);
        const delay = retryBackoffMs[idx] ?? 60_000;
        retryIndex = Math.min(retryIndex + 1, retryBackoffMs.length - 1);
        log({
          ok: false,
          event: 'hotspot_keeper_reconnect_failed',
          attempt,
          error: err?.message || 'hotspot join failed',
          nextRetryMs: delay
        });
        return { status: 'retry', nextDelayMs: delay };
      }
    } catch (err) {
      log({
        ok: false,
        event: 'hotspot_keeper_error',
        error: err?.message || String(err)
      });
      return { status: 'error', nextDelayMs: onlineIntervalMs };
    } finally {
      inFlight = false;
    }
  }

  async function tick() {
    if (!running) return;
    const outcome = await tickOnce();
    if (running) schedule(outcome.nextDelayMs);
  }

  function start() {
    if (running) return;
    running = true;
    schedule(onlineIntervalMs);
  }

  function stop() {
    running = false;
    clearScheduled();
  }

  function markUserDisconnected() {
    userDisconnected = true;
    consecutiveFailures = 0;
    retryIndex = 0;
  }

  function markUserJoined() {
    userDisconnected = false;
    consecutiveFailures = 0;
    retryIndex = 0;
  }

  function getState() {
    return {
      running,
      inFlight,
      consecutiveFailures,
      retryIndex,
      userDisconnected
    };
  }

  return {
    start,
    stop,
    tickOnce,
    markUserDisconnected,
    markUserJoined,
    getState
  };
}
