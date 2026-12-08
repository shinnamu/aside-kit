import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMeasurer, evaluateBatteryAutoSleep, validatePrefs, DEFAULT_PREFS } from '../../pulse/daemon/measure.mjs';
import { validateSnapshot } from '../../pulse/contract.mjs';

function tempState() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-pulse-power-test-'));
  return {
    root,
    stateDir: path.join(root, 'state'),
    homeDir: path.join(root, 'home'),
    cleanup() { fs.rmSync(root, { recursive: true, force: true }); }
  };
}

function batteryStdout(source, pct) {
  if (source === 'ac') return `Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t${pct}%; charging; 0:30 remaining present: true\n`;
  return `Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t${pct}%; discharging; 2:00 remaining present: true\n`;
}

function networkRouteFixture({ usbConnected = true, usbPrimary = true } = {}) {
  return {
    status: usbConnected ? 'usb+wifi' : 'wifi',
    detail: usbConnected
      ? usbPrimary
        ? 'iPhone USB (primary) + Wi-Fi'
        : 'Wi-Fi (primary) + iPhone USB'
      : 'Wi-Fi',
    primary: usbPrimary
      ? { service: 'iPhone USB', device: 'en9', kind: 'usb', address: '172.20.10.14' }
      : { service: 'Wi-Fi', device: 'en0', kind: 'wifi', address: '10.101.1.105' },
    services: [
      {
        service: 'iPhone USB',
        device: 'en9',
        kind: 'usb',
        enabled: true,
        connected: usbConnected,
        primary: usbConnected && usbPrimary,
        address: usbConnected ? '172.20.10.14' : null
      },
      {
        service: 'Wi-Fi',
        device: 'en0',
        kind: 'wifi',
        enabled: true,
        connected: true,
        primary: !usbPrimary,
        address: '10.101.1.105'
      }
    ],
    usbHotspot: {
      connected: usbConnected,
      primary: usbConnected && usbPrimary,
      service: 'iPhone USB',
      device: 'en9',
      address: usbConnected ? '172.20.10.14' : null
    },
    canSwitch: false
  };
}

function makeHarness({ source = 'battery', pct = 68, sudoOk = false, measureBatteryControl, measureNetworkRoute, measureHotspot } = {}) {
  const t = tempState();
  fs.mkdirSync(t.homeDir, { recursive: true });
  const sudoCalls = [];
  const spawnCalls = [];
  const killed = [];
  let pidAliveValue = false;
  const execFileAsync = async (bin, args) => {
    if (bin === '/usr/bin/pmset' && args.includes('batt')) return { stdout: batteryStdout(source, pct), stderr: '' };
    if (bin === '/usr/bin/pmset') return { stdout: 'System-wide power settings:\n SleepDisabled\t\t0\n', stderr: '' };
    if (bin === '/usr/bin/sudo') {
      sudoCalls.push(args);
      if (sudoOk) return { stdout: '', stderr: '' };
      const err = new Error('password required');
      err.code = 1;
      throw err;
    }
    throw new Error(`unexpected command: ${bin}`);
  };
  const measurer = createMeasurer({
    homeDir: t.homeDir,
    stateDir: t.stateDir,
    execFileAsync,
    measureAsideRunning: async () => true,
    measureOffline: async () => false,
    measureBatteryControl,
    measureNetworkRoute,
    measureHotspot,
    readDefaults: async () => ({ theme: 'dark' }),
    spawnFn: (bin, args) => {
      spawnCalls.push([bin, args]);
      pidAliveValue = true;
      return { pid: 321123, unref() {} };
    },
    pidAlive: () => pidAliveValue,
    caffeinateProcessMatches: () => pidAliveValue,
    killProcess: (pid, signal) => {
      killed.push([pid, signal]);
      pidAliveValue = false;
    }
  });
  return { ...t, measurer, sudoCalls, spawnCalls, killed };
}

test('prefs validation accepts only the approved values', () => {
  assert.equal(validatePrefs(DEFAULT_PREFS).ok, true);
  assert.equal(validatePrefs({ lowBattery: 15, routineLimit: 3, showHotspot: true }).ok, false);
  assert.equal(validatePrefs({ lowBattery: 20, routineLimit: 4, showHotspot: true }).ok, false);
  assert.equal(validatePrefs({ lowBattery: 20, routineLimit: 3, showHotspot: 'yes' }).ok, false);
});

test('battery warning and auto-sleep boundaries are exact', () => {
  assert.deepEqual(evaluateBatteryAutoSleep({ awake: true, powerSource: 'battery', batteryPct: 25, lowBattery: 20 }), { lowBatteryWarning: true, autoSleep: false });
  assert.deepEqual(evaluateBatteryAutoSleep({ awake: true, powerSource: 'battery', batteryPct: 26, lowBattery: 20 }), { lowBatteryWarning: false, autoSleep: false });
  assert.deepEqual(evaluateBatteryAutoSleep({ awake: true, powerSource: 'battery', batteryPct: 20, lowBattery: 20 }), { lowBatteryWarning: true, autoSleep: true });
  assert.deepEqual(evaluateBatteryAutoSleep({ awake: true, powerSource: 'battery', batteryPct: 5, lowBattery: 0 }), { lowBatteryWarning: true, autoSleep: false });
  assert.deepEqual(evaluateBatteryAutoSleep({ awake: true, powerSource: 'battery', batteryPct: 1, lowBattery: 0 }), { lowBatteryWarning: true, autoSleep: false });
  assert.deepEqual(evaluateBatteryAutoSleep({ awake: true, powerSource: 'ac', batteryPct: 1, lowBattery: 20 }), { lowBatteryWarning: false, autoSleep: false });
  assert.deepEqual(evaluateBatteryAutoSleep({ awake: false, powerSource: 'battery', batteryPct: 1, lowBattery: 20 }), { lowBatteryWarning: false, autoSleep: false });
});

test('snapshot persists prefs and automatically transitions to sleep at the configured boundary', async () => {
  const h = makeHarness({ pct: 20 });
  try {
    assert.deepEqual(h.measurer.loadPrefs(), DEFAULT_PREFS);
    const prefs = h.measurer.writePrefs({ routineLimit: 5, showHotspot: false });
    assert.deepEqual(prefs, { lowBattery: 20, routineLimit: 5, showHotspot: false });
    assert.equal(fs.statSync(path.join(h.stateDir, 'prefs.json')).mode & 0o777, 0o600);
    assert.throws(() => h.measurer.writePrefs({ lowBattery: 15 }), /invalid prefs/);

    await h.measurer.setAwake('awake');
    const snapshot = await h.measurer.getSnapshot();
    assert.equal(snapshot.awake.mode, 'sleep');
    assert.equal(snapshot.facts.autoSlept, true);
    assert.equal(snapshot.facts.lowBatteryWarning, false);
    assert.equal(snapshot.prefs.routineLimit, 5);
    assert.equal(snapshot.prefs.showHotspot, false);
    assert.deepEqual(h.killed, [[321123, 'SIGTERM']]);
  } finally {
    h.cleanup();
  }
});

test('offline and hotspot measurements are injectable and fall back cleanly', async () => {
  const h = makeHarness({ pct: 68 });
  try {
    const offlineMeasurer = createMeasurer({
      homeDir: h.homeDir,
      stateDir: path.join(h.root, 'offline-state'),
      execFileAsync: async () => { throw new Error('unavailable'); },
      measureAsideRunning: async () => true,
      measureOffline: async () => true,
      measureHotspot: async () => ({ state: 'ready', name: 'test-device' }),
      readDefaults: async () => ({ theme: 'light' })
    });
    const injected = await offlineMeasurer.getSnapshot();
    assert.equal(injected.facts.offline, true);
    assert.deepEqual(injected.facts.hotspot, { state: 'ready', name: 'test-device' });

    const fallback = await h.measurer.getSnapshot();
    assert.equal(fallback.facts.offline, false);
    assert.deepEqual(fallback.facts.hotspot, { state: 'none', name: null });
  } finally {
    h.cleanup();
  }
});

test('battery control appears under external.battery, validates, caches, and invalidates cleanly', async () => {
  const batteryControl = {
    status: 'holding',
    detail: 'batt · range 75-80%',
    provider: 'batt',
    chargeLimit: 80,
    lowerLimit: 75,
    sailing: true,
    temperatureC: null,
    chargeOnceTarget: null,
    mode: 'adapter'
  };
  let batteryReads = 0;
  const h = makeHarness({
    measureBatteryControl: async () => {
      batteryReads += 1;
      return batteryControl;
    }
  });
  try {
    const snapshot = await h.measurer.getSnapshot();
    assert.deepEqual(snapshot.external.battery, batteryControl);
    assert.deepEqual(validateSnapshot(snapshot).errors, []);
    await h.measurer.getSnapshot();
    assert.equal(batteryReads, 1);
    h.measurer.invalidateCache();
    await h.measurer.getSnapshot();
    assert.equal(batteryReads, 2);
  } finally {
    h.cleanup();
  }
});

test('network route upgrades ready hotspot state to connected usb and validates under external.network', async () => {
  const networkRoute = networkRouteFixture();
  let networkReads = 0;
  const h = makeHarness({
    measureNetworkRoute: async () => {
      networkReads += 1;
      return networkRoute;
    },
    measureHotspot: async () => ({ state: 'ready', name: 'test-phone' })
  });
  try {
    const snapshot = await h.measurer.getSnapshot();
    assert.deepEqual(snapshot.facts.hotspot, { state: 'connected', name: 'test-phone', transport: 'usb' });
    assert.deepEqual(snapshot.external.network, networkRoute);
    assert.deepEqual(validateSnapshot(snapshot).errors, []);
    await h.measurer.getSnapshot();
    assert.equal(networkReads, 1);
    h.measurer.invalidateCache();
    await h.measurer.getSnapshot();
    assert.equal(networkReads, 2);
  } finally {
    h.cleanup();
  }
});

test('network route marks an already-connected hotspot as usb only when usb is primary', async () => {
  const primary = makeHarness({
    measureNetworkRoute: async () => networkRouteFixture({ usbPrimary: true }),
    measureHotspot: async () => ({ state: 'connected', name: 'test-phone' })
  });
  try {
    const usbSnapshot = await primary.measurer.getSnapshot();
    assert.deepEqual(usbSnapshot.facts.hotspot, { state: 'connected', name: 'test-phone', transport: 'usb' });
  } finally {
    primary.cleanup();
  }

  const secondary = makeHarness({
    measureNetworkRoute: async () => networkRouteFixture({ usbPrimary: false }),
    measureHotspot: async () => ({ state: 'connected', name: 'test-phone', transport: 'wifi' })
  });
  try {
    const wifiSnapshot = await secondary.measurer.getSnapshot();
    assert.deepEqual(wifiSnapshot.facts.hotspot, { state: 'connected', name: 'test-phone', transport: 'wifi' });
  } finally {
    secondary.cleanup();
  }
});

test('showHotspot false keeps hotspot hidden even when usb tethering is connected', async () => {
  const h = makeHarness({
    measureNetworkRoute: async () => networkRouteFixture(),
    measureHotspot: async () => ({ state: 'ready', name: 'test-phone' })
  });
  try {
    h.measurer.writePrefs({ showHotspot: false });
    const snapshot = await h.measurer.getSnapshot();
    assert.deepEqual(snapshot.facts.hotspot, { state: 'none', name: null });
    assert.equal(snapshot.prefs.showHotspot, false);
    assert.deepEqual(validateSnapshot(snapshot).errors, []);
  } finally {
    h.cleanup();
  }
});

test('a custom exec harness without injected battery or network readers never probes host backends', async () => {
  const h = makeHarness();
  try {
    const snapshot = await h.measurer.getSnapshot();
    assert.equal(Object.hasOwn(snapshot.external, 'battery'), false);
    assert.equal(Object.hasOwn(snapshot.external, 'network'), false);
    assert.deepEqual(validateSnapshot(snapshot).errors, []);
  } finally {
    h.cleanup();
  }
});

test('the full power driver uses pmset plus caffeinate -d when passwordless pmset is available', async () => {
  const h = makeHarness({ sudoOk: true });
  try {
    await h.measurer.setAwake('awake');
    assert.deepEqual(h.sudoCalls[0], ['-n', '/usr/bin/pmset', '-a', 'disablesleep', '1']);
    assert.deepEqual(h.spawnCalls[0], ['/usr/bin/caffeinate', ['-d']]);
    await h.measurer.setAwake('sleep');
    assert.deepEqual(h.sudoCalls[1], ['-n', '/usr/bin/pmset', '-a', 'disablesleep', '0']);
  } finally {
    h.cleanup();
  }
});

test('the fallback power driver uses caffeinate -di when passwordless pmset is unavailable', async () => {
  const h = makeHarness({ sudoOk: false });
  try {
    await h.measurer.setAwake('awake');
    assert.deepEqual(h.spawnCalls[0], ['/usr/bin/caffeinate', ['-di']]);
  } finally {
    h.cleanup();
  }
});

function makeHotspotHarness({ joinStdout = '', disconnectStdout = '', statusStdout = 'not json' } = {}) {
  const t = tempState();
  fs.mkdirSync(t.homeDir, { recursive: true });
  fs.mkdirSync(t.stateDir, { recursive: true });
  const helperPath = path.join(t.stateDir, 'pulse-macos');
  fs.writeFileSync(helperPath, '');
  const helperCalls = [];
  let scutilCalls = 0;
  const execFileAsync = async (bin, args, opts) => {
    if (bin === helperPath) {
      helperCalls.push({ args: [...args], timeout: opts?.timeout });
      const action = args[0];
      if (action === 'hotspot-join') return { stdout: joinStdout, stderr: '' };
      if (action === 'hotspot-disconnect') return { stdout: disconnectStdout, stderr: '' };
      if (action === 'hotspot-status') return { stdout: statusStdout, stderr: '' };
      if (action === 'power-info') return { stdout: '{"lidClosed":false,"externalDisplay":false,"idleSeconds":0}', stderr: '' };
      return { stdout: '', stderr: '' };
    }
    if (bin === '/usr/sbin/scutil') {
      scutilCalls += 1;
      return { stdout: 'Reachable\n', stderr: '' };
    }
    if (bin === '/usr/bin/pmset' && args.includes('batt')) return { stdout: batteryStdout('ac', 100), stderr: '' };
    if (bin === '/usr/bin/pmset') return { stdout: 'System-wide power settings:\n SleepDisabled\t\t0\n', stderr: '' };
    throw new Error(`unexpected command: ${bin}`);
  };
  const measurer = createMeasurer({
    homeDir: t.homeDir,
    stateDir: t.stateDir,
    execFileAsync,
    measureAsideRunning: async () => true,
    readDefaults: async () => ({ theme: 'dark' })
  });
  return { ...t, measurer, helperCalls, scutilCount: () => scutilCalls };
}

test('hotspot join seeds the cache from helper stdout so the next snapshot never flashes none', async () => {
  const h = makeHotspotHarness({ joinStdout: '{"ok":true,"state":"connected","name":"test-phone"}\n' });
  try {
    const before = await h.measurer.getSnapshot();
    assert.deepEqual(before.facts.hotspot, { state: 'none', name: null });
    const scutilBefore = h.scutilCount();

    const result = await h.measurer.hotspotJoin();
    assert.equal(result.ok, true);
    assert.equal(result.action, 'join');
    assert.deepEqual(result.hotspot, { state: 'connected', name: 'test-phone' });

    const after = await h.measurer.getSnapshot();
    assert.deepEqual(after.facts.hotspot, { state: 'connected', name: 'test-phone' });
    assert.ok(h.scutilCount() > scutilBefore, 'offline cache is reset so reachability is re-checked');
  } finally {
    h.cleanup();
  }
});

test('hotspot disconnect seeds the cache and forwards restoredNetwork when reported', async () => {
  const h = makeHotspotHarness({ disconnectStdout: '{"ok":true,"state":"ready","name":"test-phone","restoredNetwork":"HomeNet"}\n' });
  try {
    const result = await h.measurer.hotspotDisconnect();
    assert.equal(result.ok, true);
    assert.deepEqual(result.hotspot, { state: 'ready', name: 'test-phone' });
    assert.equal(result.restoredNetwork, 'HomeNet');

    const after = await h.measurer.getSnapshot();
    assert.deepEqual(after.facts.hotspot, { state: 'ready', name: 'test-phone' });
  } finally {
    h.cleanup();
  }
});

test('hotspot action falls back to hotspot-status when stdout lacks a valid state', async () => {
  const h = makeHotspotHarness({
    joinStdout: '{"ok":true}\n',
    statusStdout: '{"state":"connected","name":"test-phone"}\n'
  });
  try {
    const result = await h.measurer.hotspotJoin();
    assert.equal(result.ok, true);
    assert.deepEqual(result.hotspot, { state: 'connected', name: 'test-phone' });
    assert.ok(h.helperCalls.some((c) => c.args[0] === 'hotspot-status' && c.timeout === 4000));

    const after = await h.measurer.getSnapshot();
    assert.deepEqual(after.facts.hotspot, { state: 'connected', name: 'test-phone' });
  } finally {
    h.cleanup();
  }
});

test('hotspot helper timeouts are 25s for join and 25s for disconnect', async () => {
  const h = makeHotspotHarness({
    joinStdout: '{"ok":true,"state":"connected","name":"test-phone"}\n',
    disconnectStdout: '{"ok":true,"state":"none","name":null,"restoredNetwork":null}\n'
  });
  try {
    await h.measurer.hotspotJoin();
    const disconnectResult = await h.measurer.hotspotDisconnect();
    assert.equal(Object.hasOwn(disconnectResult, 'restoredNetwork'), false);
    const join = h.helperCalls.find((c) => c.args[0] === 'hotspot-join');
    const disconnect = h.helperCalls.find((c) => c.args[0] === 'hotspot-disconnect');
    assert.equal(join.timeout, 25000);
    assert.equal(disconnect.timeout, 25000);
  } finally {
    h.cleanup();
  }
});

test('native host uses a 30s default timeout for hotspot endpoints', async () => {
  const source = fs.readFileSync(new URL('../../pulse/host.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes("'/v1/hotspot/') ? 30_000"), 'hotspot endpoints use a 30s default timeout');
});

test('macos helper sets 25s disconnect timeout and exposes selftest subcommand', async () => {
  const source = fs.readFileSync(new URL('../../pulse/daemon/macos.swift', import.meta.url), 'utf8');
  assert.ok(source.includes('path = "/v1/hotspot/disconnect"; bodyObj = [:]; timeout = 25.0'));
  assert.ok(source.includes('case "selftest": runSelftest()'));
});

test('maybeDimDisplay dims when lid is closed without external display, skips external display, and undims on input', async () => {
  const t = tempState();
  fs.mkdirSync(t.homeDir, { recursive: true });
  let powerInfo = { lidClosed: true, externalDisplay: false, idleSeconds: 0 };
  let sleepMin = 0;
  let dims = 0;
  let undims = 0;
  const measurer = createMeasurer({
    homeDir: t.homeDir,
    stateDir: t.stateDir,
    execFileAsync: async (bin, args) => {
      if (bin === '/usr/bin/pmset' && args.includes('batt')) return { stdout: batteryStdout('battery', 80), stderr: '' };
      if (bin === '/usr/bin/pmset') return { stdout: 'System-wide power settings:\n SleepDisabled\t\t1\n', stderr: '' };
      throw new Error(`unexpected ${bin}`);
    },
    measureAsideRunning: async () => true,
    measureOffline: async () => false,
    readDefaults: async () => ({ theme: 'dark' }),
    measurePowerInfo: async () => powerInfo,
    measureDisplaySleepMinutes: async () => sleepMin,
    dimDisplay: async () => { dims += 1; return true; },
    undimDisplay: async () => { undims += 1; return true; }
  });
  try {
    const lidClosedSnap = await measurer.getSnapshot();
    assert.equal(lidClosedSnap.facts.displayDimmed, true);
    assert.equal(dims, 1);

    powerInfo = { lidClosed: true, externalDisplay: true, idleSeconds: 0 };
    const externalDisplaySnap = await measurer.getSnapshot();
    assert.equal(externalDisplaySnap.facts.displayDimmed, false);

    powerInfo = { lidClosed: false, externalDisplay: false, idleSeconds: 200 };
    sleepMin = 3;
    const idleDimSnap = await measurer.getSnapshot();
    assert.equal(idleDimSnap.facts.displayDimmed, true);
    assert.equal(dims, 2);

    powerInfo = { lidClosed: false, externalDisplay: false, idleSeconds: 0.1 };
    const wakeSnap = await measurer.getSnapshot();
    assert.equal(wakeSnap.facts.displayDimmed, false);
    assert.equal(undims, 1);
  } finally {
    t.cleanup();
  }
});

test('transient ps error never deletes caffeinate.pid and concurrent setAwake spawns only one caffeinate', async () => {
  const t = tempState();
  fs.mkdirSync(t.homeDir, { recursive: true });
  let spawnCount = 0;
  let psFails = false;
  const measurer = createMeasurer({
    homeDir: t.homeDir,
    stateDir: t.stateDir,
    execFileAsync: async (bin, args) => {
      if (bin === '/usr/bin/pmset' && args.includes('batt')) return { stdout: batteryStdout('ac', 100), stderr: '' };
      if (bin === '/usr/bin/pmset') return { stdout: 'System-wide power settings:\n SleepDisabled\t\t0\n', stderr: '' };
      if (bin === '/usr/bin/sudo') {
        const err = new Error('password required');
        err.code = 1;
        throw err;
      }
      if (bin === '/bin/ps') {
        if (psFails) {
          const err = new Error('ps timeout');
          err.code = 'ETIMEDOUT';
          throw err;
        }
        return { stdout: '/usr/bin/caffeinate -di\n', stderr: '' };
      }
      throw new Error(`unexpected ${bin}`);
    },
    measureAsideRunning: async () => true,
    measureOffline: async () => false,
    readDefaults: async () => ({ theme: 'dark' }),
    spawnFn: () => {
      spawnCount += 1;
      return { pid: 991000 + spawnCount, unref() {} };
    },
    pidAlive: (pid) => pid === 991001,
    killProcess: () => {}
  });
  try {
    await Promise.all([measurer.setAwake('awake'), measurer.setAwake('awake')]);
    assert.equal(spawnCount, 1);
    assert.equal(fs.readFileSync(path.join(t.stateDir, 'caffeinate.pid'), 'utf8').trim(), '991001');

    psFails = true;
    measurer.invalidateCache();
    assert.equal(await measurer.measureCaffeinateRunning(), true);
    assert.equal(fs.existsSync(path.join(t.stateDir, 'caffeinate.pid')), true);
  } finally {
    t.cleanup();
  }
});

test('default and lite snapshots skip background hotspot radio scan unless explicitly requested', async () => {
  const h = makeHotspotHarness({ statusStdout: '{"state":"ready","name":"test-phone"}\n' });
  try {
    await h.measurer.getSnapshot();
    await h.measurer.getSnapshot({ includeHotspotRefresh: false });
    assert.equal(h.helperCalls.filter((c) => c.args[0] === 'hotspot-status').length, 0);

    await h.measurer.getSnapshot({ includeHotspotRefresh: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.helperCalls.filter((c) => c.args[0] === 'hotspot-status').length, 1);
  } finally {
    h.cleanup();
  }
});
