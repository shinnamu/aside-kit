import assert from 'node:assert/strict';
import test from 'node:test';
import { createHotspotKeeper } from '../../pulse/daemon/hotspot-keeper.mjs';

function snapshotFixture({
  sleepDisabled = true,
  showHotspot = true,
  usbConnected = false
} = {}) {
  return {
    ok: true,
    prefs: { lowBattery: 20, routineLimit: 3, showHotspot },
    facts: { sleepDisabled },
    external: {
      network: {
        status: usbConnected ? 'usb' : 'wifi',
        detail: usbConnected ? 'iPhone USB' : 'Wi-Fi',
        usbHotspot: { connected: usbConnected, primary: usbConnected }
      }
    }
  };
}

test('hotspot keeper stays idle when awake is off, showHotspot is off, or USB hotspot is active', async () => {
  let probes = 0;
  let joins = 0;
  let current = snapshotFixture({ sleepDisabled: false });
  const keeper = createHotspotKeeper({
    getSnapshot: async () => current,
    joinHotspot: async () => { joins += 1; },
    probeInternet: async () => { probes += 1; return false; }
  });

  assert.equal((await keeper.tickOnce()).status, 'idle');
  current = snapshotFixture({ showHotspot: false });
  assert.equal((await keeper.tickOnce()).status, 'idle');
  current = snapshotFixture({ usbConnected: true });
  assert.equal((await keeper.tickOnce()).status, 'idle');
  assert.equal(probes, 0);
  assert.equal(joins, 0);
});

test('hotspot keeper confirms two consecutive probe failures before calling forced hotspot join', async () => {
  let online = false;
  const joinCalls = [];
  let reconnected = 0;
  let invalidations = 0;
  const keeper = createHotspotKeeper({
    getSnapshot: async () => snapshotFixture(),
    invalidateCache: () => { invalidations += 1; },
    joinHotspot: async (opts) => { joinCalls.push(opts); },
    onReconnected: async () => { reconnected += 1; },
    probeInternet: async () => online,
    onlineIntervalMs: 25_000,
    confirmIntervalMs: 8_000
  });

  const first = await keeper.tickOnce();
  assert.equal(first.status, 'confirming');
  assert.equal(first.nextDelayMs, 8_000);
  assert.equal(joinCalls.length, 0);
  assert.equal(invalidations, 1);

  const second = await keeper.tickOnce();
  assert.equal(second.status, 'reconnected');
  assert.equal(second.nextDelayMs, 25_000);
  assert.deepEqual(joinCalls, [{ force: true }]);
  assert.equal(reconnected, 1);
  assert.equal(keeper.getState().consecutiveFailures, 0);

  online = true;
  const third = await keeper.tickOnce();
  assert.equal(third.status, 'online');
  assert.equal(joinCalls.length, 1);
});

test('hotspot keeper backs off on failed reconnect and resets once internet returns', async () => {
  let online = false;
  let failJoin = true;
  const keeper = createHotspotKeeper({
    getSnapshot: async () => snapshotFixture(),
    joinHotspot: async () => {
      if (failJoin) throw new Error('no iphone nearby');
    },
    probeInternet: async () => online,
    retryBackoffMs: [15_000, 30_000, 60_000],
    confirmFailures: 2
  });

  assert.equal((await keeper.tickOnce()).status, 'confirming');

  const r1 = await keeper.tickOnce();
  assert.equal(r1.status, 'retry');
  assert.equal(r1.nextDelayMs, 15_000);

  const r2 = await keeper.tickOnce();
  assert.equal(r2.status, 'retry');
  assert.equal(r2.nextDelayMs, 30_000);

  const r3 = await keeper.tickOnce();
  assert.equal(r3.status, 'retry');
  assert.equal(r3.nextDelayMs, 60_000);

  online = true;
  const recovered = await keeper.tickOnce();
  assert.equal(recovered.status, 'online');
  assert.equal(keeper.getState().retryIndex, 0);
  assert.equal(keeper.getState().consecutiveFailures, 0);
});

test('hotspot keeper pauses after manual disconnect and resumes after manual join', async () => {
  let joins = 0;
  const keeper = createHotspotKeeper({
    getSnapshot: async () => snapshotFixture(),
    joinHotspot: async () => { joins += 1; },
    probeInternet: async () => false,
    confirmFailures: 1
  });

  keeper.markUserDisconnected();
  assert.equal((await keeper.tickOnce()).status, 'idle');
  assert.equal(joins, 0);

  keeper.markUserJoined();
  assert.equal((await keeper.tickOnce()).status, 'reconnected');
  assert.equal(joins, 1);
});
