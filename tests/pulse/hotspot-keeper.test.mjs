import assert from 'node:assert/strict';
import test from 'node:test';
import { createHotspotKeeper } from '../../pulse/daemon/hotspot-keeper.mjs';

function snapshotFixture({
  sleepDisabled = true,
  showHotspot = true,
  usbConnected = false,
  networkStatus = null,
  wifiAddress = null,
  hotspotState = 'ready',
  hotspotTransport = null,
  services = null
} = {}) {
  const status = networkStatus ?? (usbConnected ? 'usb' : 'wifi');
  const resolvedServices = services ?? (
    usbConnected
      ? [{ service: 'iPhone USB', device: 'en9', kind: 'usb', enabled: true, connected: true, primary: true, address: '172.20.10.2' }]
      : status === 'wifi'
        ? [{ service: 'Wi-Fi', device: 'en0', kind: 'wifi', enabled: true, connected: true, primary: true, address: wifiAddress }]
        : status === 'other'
          ? [{ service: 'Ethernet', device: 'en5', kind: 'other', enabled: true, connected: true, primary: true, address: '10.0.0.5' }]
          : []
  );
  const hotspot = hotspotTransport
    ? { state: hotspotState, name: 'Hello-1', transport: hotspotTransport }
    : { state: hotspotState, name: hotspotState === 'none' ? null : 'Hello-1' };
  return {
    ok: true,
    prefs: { lowBattery: 20, routineLimit: 3, showHotspot },
    facts: { sleepDisabled, hotspot },
    external: {
      network: {
        status,
        detail: usbConnected ? 'iPhone USB' : status === 'wifi' ? 'Wi-Fi' : 'Offline',
        usbHotspot: { connected: usbConnected, primary: usbConnected },
        services: resolvedServices
      }
    }
  };
}

test('hotspot keeper stays idle when awake is off, showHotspot is off, USB hotspot is active, or on normal Wi-Fi', async () => {
  let probes = 0;
  let joins = 0;
  let current = snapshotFixture({ sleepDisabled: false, hotspotState: 'connected', wifiAddress: '172.20.10.2' });
  const keeper = createHotspotKeeper({
    getSnapshot: async () => current,
    joinHotspot: async () => { joins += 1; },
    probeInternet: async () => { probes += 1; return false; }
  });

  assert.equal((await keeper.tickOnce()).status, 'idle');
  current = snapshotFixture({ showHotspot: false, hotspotState: 'connected', wifiAddress: '172.20.10.2' });
  assert.equal((await keeper.tickOnce()).status, 'idle');
  current = snapshotFixture({ usbConnected: true, hotspotState: 'connected', hotspotTransport: 'usb' });
  assert.equal((await keeper.tickOnce()).status, 'idle');
  current = snapshotFixture({ networkStatus: 'wifi', wifiAddress: '192.168.178.52', hotspotState: 'ready' });
  assert.equal((await keeper.tickOnce()).status, 'idle');
  assert.equal((await keeper.tickOnce()).status, 'idle');
  assert.equal(keeper.getState().armed, false);
  assert.equal(probes, 0);
  assert.equal(joins, 0);
});

test('hotspot keeper stays idle when offline without an active hotspot session', async () => {
  let probes = 0;
  let joins = 0;
  const keeper = createHotspotKeeper({
    getSnapshot: async () => snapshotFixture({ networkStatus: 'offline', hotspotState: 'ready' }),
    joinHotspot: async () => { joins += 1; },
    probeInternet: async () => { probes += 1; return false; }
  });

  assert.equal((await keeper.tickOnce()).status, 'idle');
  assert.equal(probes, 0);
  assert.equal(joins, 0);
});

test('hotspot keeper confirms three consecutive probe failures on active wireless hotspot and honors post-reconnect grace', async () => {
  let online = false;
  let nowMs = 1_000_000;
  const joinCalls = [];
  let reconnected = 0;
  let invalidations = 0;
  const keeper = createHotspotKeeper({
    getSnapshot: async () => snapshotFixture({ networkStatus: 'wifi', wifiAddress: '172.20.10.2', hotspotState: 'connected' }),
    invalidateCache: () => { invalidations += 1; },
    joinHotspot: async (opts) => { joinCalls.push(opts); },
    onReconnected: async () => { reconnected += 1; },
    probeInternet: async () => online,
    now: () => nowMs,
    onlineIntervalMs: 45_000,
    confirmIntervalMs: 15_000,
    postReconnectGraceMs: 90_000,
    confirmFailures: 3
  });

  const first = await keeper.tickOnce();
  assert.equal(first.status, 'confirming');
  assert.equal(first.nextDelayMs, 15_000);
  assert.equal(joinCalls.length, 0);
  assert.equal(invalidations, 1);

  const second = await keeper.tickOnce();
  assert.equal(second.status, 'confirming');
  assert.equal(second.nextDelayMs, 15_000);
  assert.equal(joinCalls.length, 0);

  const third = await keeper.tickOnce();
  assert.equal(third.status, 'reconnected');
  assert.equal(third.nextDelayMs, 90_000);
  assert.deepEqual(joinCalls, [{ force: true }]);
  assert.equal(reconnected, 1);
  assert.equal(keeper.getState().consecutiveFailures, 0);

  nowMs += 30_000;
  const duringGrace = await keeper.tickOnce();
  assert.equal(duringGrace.status, 'grace');
  assert.equal(duringGrace.nextDelayMs, 60_000);
  assert.equal(joinCalls.length, 1);

  nowMs += 60_000;
  online = true;
  const fourth = await keeper.tickOnce();
  assert.equal(fourth.status, 'online');
  assert.equal(keeper.getState().retryIndex, 0);
  assert.equal(keeper.getState().unverifiedReconnects, 0);
  assert.equal(joinCalls.length, 1);
});

test('hotspot keeper arms on USB unplug only when no non-hotspot Wi-Fi is available', async () => {
  let current = snapshotFixture({ usbConnected: true, hotspotState: 'connected', hotspotTransport: 'usb' });
  let joins = 0;
  const keeper = createHotspotKeeper({
    getSnapshot: async () => current,
    joinHotspot: async () => { joins += 1; },
    probeInternet: async () => false,
    confirmFailures: 1,
    postReconnectGraceMs: 0
  });

  assert.equal((await keeper.tickOnce()).status, 'idle');
  assert.equal(keeper.getState().sawUsbHotspot, true);

  current = snapshotFixture({ networkStatus: 'wifi', wifiAddress: '192.168.178.52', hotspotState: 'ready' });
  assert.equal((await keeper.tickOnce()).status, 'idle');
  assert.equal(keeper.getState().armed, false);
  assert.equal(keeper.getState().sawUsbHotspot, false);
  assert.equal(joins, 0);

  current = snapshotFixture({ usbConnected: true, hotspotState: 'connected', hotspotTransport: 'usb' });
  assert.equal((await keeper.tickOnce()).status, 'idle');

  current = snapshotFixture({ networkStatus: 'offline', hotspotState: 'ready' });
  assert.equal((await keeper.tickOnce()).status, 'reconnected');
  assert.equal(joins, 1);
});

test('hotspot keeper disarms when Mac switches to non-hotspot Wi-Fi even if cached hotspot state is stale', async () => {
  let nowMs = 1_000_000;
  let current = snapshotFixture({ networkStatus: 'wifi', wifiAddress: '172.20.10.2', hotspotState: 'connected' });
  let joins = 0;
  const events = [];
  const keeper = createHotspotKeeper({
    getSnapshot: async () => current,
    joinHotspot: async () => { joins += 1; },
    probeInternet: async () => false,
    log: (entry) => events.push(entry),
    now: () => nowMs,
    confirmFailures: 2,
    postReconnectGraceMs: 0
  });

  assert.equal((await keeper.tickOnce()).status, 'confirming');
  assert.equal(keeper.getState().armed, true);

  current = snapshotFixture({ networkStatus: 'wifi', wifiAddress: '192.168.178.52', hotspotState: 'connected' });
  assert.equal((await keeper.tickOnce()).status, 'idle');
  assert.equal(keeper.getState().armed, false);
  assert.equal(joins, 0);
  assert.ok(events.some((e) => e.event === 'hotspot_keeper_disarmed'));
});

test('hotspot keeper backs off on failed and unverified reconnects and resets only once internet returns', async () => {
  let online = false;
  let failJoin = true;
  let nowMs = 1_000_000;
  const keeper = createHotspotKeeper({
    getSnapshot: async () => snapshotFixture({ networkStatus: 'wifi', wifiAddress: '172.20.10.2', hotspotState: 'connected' }),
    joinHotspot: async () => {
      if (failJoin) throw new Error('no iphone nearby');
    },
    probeInternet: async () => online,
    now: () => nowMs,
    retryBackoffMs: [30_000, 60_000, 120_000, 300_000],
    postReconnectGraceMs: 90_000,
    confirmFailures: 2
  });

  assert.equal((await keeper.tickOnce()).status, 'confirming');

  const r1 = await keeper.tickOnce();
  assert.equal(r1.status, 'retry');
  assert.equal(r1.nextDelayMs, 30_000);

  const r2 = await keeper.tickOnce();
  assert.equal(r2.status, 'retry');
  assert.equal(r2.nextDelayMs, 60_000);

  failJoin = false;
  const ok1 = await keeper.tickOnce();
  assert.equal(ok1.status, 'reconnected');
  assert.equal(ok1.nextDelayMs, 90_000);

  nowMs += 90_000;
  assert.equal((await keeper.tickOnce()).status, 'confirming');
  const ok2 = await keeper.tickOnce();
  assert.equal(ok2.status, 'reconnected');
  assert.equal(ok2.nextDelayMs, 300_000);

  nowMs += 300_000;
  online = true;
  const recovered = await keeper.tickOnce();
  assert.equal(recovered.status, 'online');
  assert.equal(keeper.getState().retryIndex, 0);
  assert.equal(keeper.getState().unverifiedReconnects, 0);
  assert.equal(keeper.getState().consecutiveFailures, 0);
});

test('hotspot keeper pauses after manual disconnect and resumes after manual join with grace period', async () => {
  let nowMs = 1_000_000;
  let joins = 0;
  const keeper = createHotspotKeeper({
    getSnapshot: async () => snapshotFixture({ networkStatus: 'offline', hotspotState: 'ready' }),
    joinHotspot: async () => { joins += 1; },
    probeInternet: async () => false,
    now: () => nowMs,
    confirmFailures: 1,
    postReconnectGraceMs: 90_000
  });

  keeper.markUserDisconnected();
  assert.equal((await keeper.tickOnce()).status, 'idle');
  assert.equal(joins, 0);

  keeper.markUserJoined();
  assert.equal((await keeper.tickOnce()).status, 'grace');
  assert.equal(joins, 0);

  nowMs += 90_000;
  assert.equal((await keeper.tickOnce()).status, 'reconnected');
  assert.equal(joins, 1);
});
