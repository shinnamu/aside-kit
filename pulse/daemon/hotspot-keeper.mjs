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
  timeoutMs = 4000
} = {}) {
  for (const target of targets) {
    if (await probeTcpTarget(target, timeoutMs)) return true;
  }
  return false;
}

function isHotspotAddress(address) {
  return typeof address === 'string' && /^172\.20\.10\./.test(address.trim());
}

function isUsbHotspotConnected(snapshot) {
  return snapshot?.external?.network?.usbHotspot?.connected === true;
}

function classifyNetwork(snapshot) {
  const network = snapshot?.external?.network;
  const services = Array.isArray(network?.services) ? network.services : [];
  let sawConnectedWifi = false;
  for (const svc of services) {
    if (!svc || svc.connected !== true) continue;
    if (svc.kind === 'other') return 'non_hotspot';
    if (svc.kind === 'wifi') {
      sawConnectedWifi = true;
      if (typeof svc.address === 'string' && svc.address.trim().length > 0) {
        return isHotspotAddress(svc.address) ? 'wireless_hotspot' : 'non_hotspot';
      }
    }
  }
  if (network?.status === 'other') return 'non_hotspot';
  const hotspot = snapshot?.facts?.hotspot;
  if (hotspot?.state === 'connected' && hotspot?.transport !== 'usb') {
    return 'wireless_hotspot';
  }
  if (sawConnectedWifi || network?.status === 'wifi') return 'non_hotspot';
  return 'offline';
}

export function createHotspotKeeper({
  getSnapshot,
  invalidateCache = () => {},
  joinHotspot,
  onReconnected = () => {},
  probeInternet = defaultProbeInternet,
  log = () => {},
  now = () => Date.now(),
  onlineIntervalMs = 45_000,
  confirmIntervalMs = 15_000,
  postReconnectGraceMs = 90_000,
  retryBackoffMs = [30_000, 60_000, 120_000, 300_000],
  confirmFailures = 3,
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
  let armed = false;
  let sawUsbHotspot = false;
  let consecutiveFailures = 0;
  let retryIndex = 0;
  let unverifiedReconnects = 0;
  let userDisconnected = false;
  let graceUntilMs = 0;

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

  function resetFailureState() {
    consecutiveFailures = 0;
    retryIndex = 0;
    unverifiedReconnects = 0;
    graceUntilMs = 0;
  }

  function evaluateEligibility(snapshot) {
    if (!snapshot || snapshot.ok !== true) return false;
    if (snapshot.prefs?.showHotspot !== true) return false;
    if (snapshot.facts?.sleepDisabled !== true) return false;
    if (isUsbHotspotConnected(snapshot)) {
      if (!userDisconnected) sawUsbHotspot = true;
      return false;
    }
    const netKind = classifyNetwork(snapshot);
    if (netKind === 'non_hotspot') {
      if (armed) {
        log({ ok: true, event: 'hotspot_keeper_disarmed', reason: 'non_hotspot_network' });
      }
      armed = false;
      sawUsbHotspot = false;
      return false;
    }
    if (userDisconnected) return false;
    if (netKind === 'wireless_hotspot') {
      armed = true;
      sawUsbHotspot = false;
    } else if (sawUsbHotspot) {
      armed = true;
      sawUsbHotspot = false;
    }
    return armed;
  }

  async function tickOnce() {
    if (inFlight) return { status: 'busy', nextDelayMs: onlineIntervalMs };
    inFlight = true;
    try {
      const snapshot = await getSnapshot({ includeHotspotRefresh: false });
      if (!evaluateEligibility(snapshot)) {
        resetFailureState();
        return { status: 'idle', nextDelayMs: onlineIntervalMs };
      }

      const remainingGrace = graceUntilMs - now();
      if (remainingGrace > 0) {
        return { status: 'grace', nextDelayMs: remainingGrace };
      }

      const online = Boolean(await probeInternet());
      if (online) {
        if (consecutiveFailures > 0 || retryIndex > 0 || unverifiedReconnects > 0) {
          log({ ok: true, event: 'hotspot_keeper_online' });
        }
        resetFailureState();
        return { status: 'online', nextDelayMs: onlineIntervalMs };
      }

      invalidateCache();
      const fresh = await getSnapshot({ includeHotspotRefresh: false });
      if (!evaluateEligibility(fresh)) {
        resetFailureState();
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
        unverifiedReconnects += 1;
        const backoffIdx = Math.min(retryIndex, retryBackoffMs.length - 1);
        const backoffDelay = retryBackoffMs[backoffIdx] ?? 300_000;
        retryIndex = Math.min(retryIndex + 1, retryBackoffMs.length - 1);
        const nextDelay = unverifiedReconnects === 1
          ? postReconnectGraceMs
          : Math.max(postReconnectGraceMs, backoffDelay);
        graceUntilMs = now() + nextDelay;
        log({
          ok: true,
          event: 'hotspot_keeper_reconnect_ok',
          attempt,
          unverifiedReconnects,
          nextCheckMs: nextDelay
        });
        try {
          await onReconnected();
        } catch {
        }
        return { status: 'reconnected', nextDelayMs: nextDelay };
      } catch (err) {
        const idx = Math.min(retryIndex, retryBackoffMs.length - 1);
        const delay = retryBackoffMs[idx] ?? 300_000;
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
    armed = false;
    sawUsbHotspot = false;
    resetFailureState();
  }

  function markUserJoined() {
    userDisconnected = false;
    armed = true;
    sawUsbHotspot = false;
    resetFailureState();
    graceUntilMs = now() + postReconnectGraceMs;
  }

  function getState() {
    return {
      running,
      inFlight,
      armed,
      sawUsbHotspot,
      consecutiveFailures,
      retryIndex,
      unverifiedReconnects,
      userDisconnected,
      graceUntilMs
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
