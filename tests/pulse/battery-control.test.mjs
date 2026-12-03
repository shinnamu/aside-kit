import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBatteryControlReader, normalizeBatFi, normalizeBatt, parsePlistXmlDict } from '../../pulse/daemon/battery-control.mjs';

function tempState() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-pulse-battery-control-test-'));
  return {
    root,
    homeDir: path.join(root, 'home'),
    cleanup() { fs.rmSync(root, { recursive: true, force: true }); }
  };
}

function batfiXml({ chargeLimit = 80, sailingEnabled = false, sailingResumeLevel = 70 } = {}) {
  const sailing = sailingEnabled ? '<true/>' : '<false/>';
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>chargeLimit</key>
  <integer>${chargeLimit}</integer>
  <key>sailingEnabled</key>
  ${sailing}
  <key>sailingResumeLevel</key>
  <integer>${sailingResumeLevel}</integer>
  <key>lastKnownChargeBackend</key>
  <string>native &amp; adapter</string>
</dict>
</plist>`;
}

function batfiRow(overrides = {}) {
  return {
    ZBATTERYLEVEL: 82,
    ZCHARGERCONNECTED: 1,
    ZISCHARGING: 1,
    ZBATTERYTEMPERATURE: 32.19,
    ZAPPMODE: 'charging',
    ZTIMESTAMP: 790000000,
    ...overrides
  };
}

function battJson(overrides = {}) {
  return {
    charging: {
      allowCharging: true,
      useAdapter: true,
      pluggedIn: true,
      chargingToFullOverride: false,
      chargeLimitPending: false,
      ...(overrides.charging ?? {})
    },
    battery: {
      currentChargePercent: 79,
      state: 'charging',
      timeToLimitMinutes: 8,
      fullCapacityMah: 5000,
      cycleCount: 40,
      chargeRateWatts: 12.5,
      voltageVolts: 12.6,
      ...(overrides.battery ?? {})
    },
    configuration: {
      enabled: true,
      upperLimitPercent: 80,
      lowerLimitPercent: 80,
      chargeOnceTargetPercent: null,
      ...(overrides.configuration ?? {})
    },
    compatibility: {
      chargeControlMode: 'native',
      ...(overrides.compatibility ?? {})
    }
  };
}

function existsOnly(paths) {
  const set = new Set(paths);
  return { existsSync: (filePath) => set.has(filePath) };
}

test('parsePlistXmlDict reads flat scalar values and XML entities from defaults export output', () => {
  const parsed = parsePlistXmlDict(batfiXml());
  assert.equal(parsed.chargeLimit, 80);
  assert.equal(parsed.sailingEnabled, false);
  assert.equal(parsed.sailingResumeLevel, 70);
  assert.equal(parsed.lastKnownChargeBackend, 'native & adapter');
  assert.deepEqual(parsePlistXmlDict('<dict><key>n</key><real>32.19</real><key>off</key><false /></dict>'), { n: 32.19, off: false });
});

test('normalizeBatFi summarizes a normal 80 percent charge limit with temperature', () => {
  const entry = normalizeBatFi({ prefs: parsePlistXmlDict(batfiXml()), row: batfiRow() });
  assert.deepEqual(entry, {
    status: 'charging',
    detail: 'BatFi · limit 80% · 32.2°C',
    provider: 'batfi',
    chargeLimit: 80,
    lowerLimit: null,
    sailing: false,
    temperatureC: 32.2,
    chargeOnceTarget: null,
    mode: 'charging'
  });
});

test('normalizeBatFi summarizes a sailing 70-80 percent range', () => {
  const entry = normalizeBatFi({
    prefs: parsePlistXmlDict(batfiXml({ sailingEnabled: true })),
    row: batfiRow({ ZAPPMODE: 'inhibit', ZISCHARGING: 0, ZBATTERYLEVEL: 75, ZBATTERYTEMPERATURE: 31.04 })
  });
  assert.equal(entry.status, 'inhibit');
  assert.equal(entry.detail, 'BatFi · range 70-80% · 31.0°C');
  assert.equal(entry.lowerLimit, 70);
  assert.equal(entry.sailing, true);
});

test('normalizeBatFi stays useful when the sqlite row or preferences are missing', () => {
  const withoutRow = normalizeBatFi({ prefs: parsePlistXmlDict(batfiXml()), row: null });
  assert.equal(withoutRow.status, 'limiting');
  assert.equal(withoutRow.detail, 'BatFi · limit 80%');
  assert.equal(withoutRow.temperatureC, null);

  const withoutPrefs = normalizeBatFi({
    prefs: null,
    row: batfiRow({ ZAPPMODE: 'discharge', ZISCHARGING: 0, ZCHARGERCONNECTED: 0, ZBATTERYTEMPERATURE: 30.96 })
  });
  assert.equal(withoutPrefs.status, 'discharging');
  assert.equal(withoutPrefs.chargeLimit, null);
  assert.equal(withoutPrefs.detail, 'BatFi · active · 31.0°C');
});

test('normalizeBatt summarizes a native 80 percent limit', () => {
  const entry = normalizeBatt(battJson());
  assert.deepEqual(entry, {
    status: 'charging',
    detail: 'batt · limit 80%',
    provider: 'batt',
    chargeLimit: 80,
    lowerLimit: null,
    sailing: false,
    temperatureC: null,
    chargeOnceTarget: null,
    mode: 'native'
  });
});

test('normalizeBatt summarizes adapter mode as a 75-80 percent range', () => {
  const entry = normalizeBatt(battJson({
    battery: { state: 'notCharging', currentChargePercent: 76 },
    configuration: { lowerLimitPercent: 75 },
    compatibility: { chargeControlMode: 'adapter' }
  }));
  assert.equal(entry.status, 'holding');
  assert.equal(entry.detail, 'batt · range 75-80%');
  assert.equal(entry.lowerLimit, 75);
  assert.equal(entry.sailing, true);
  assert.equal(entry.mode, 'adapter');
});

test('normalizeBatt includes a one-time charge target and reports a 100 percent limit as disabled', () => {
  const once = normalizeBatt(battJson({ configuration: { chargeOnceTargetPercent: 100 } }));
  assert.equal(once.detail, 'batt · limit 80% · once 100%');
  assert.equal(once.chargeOnceTarget, 100);

  const disabled = normalizeBatt(battJson({
    battery: { state: 'notCharging' },
    configuration: { enabled: false, upperLimitPercent: 100, lowerLimitPercent: 100 },
    compatibility: { chargeControlMode: 'native' }
  }));
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.detail, 'batt · disabled');
  assert.equal(disabled.chargeLimit, 100);
  assert.equal(disabled.lowerLimit, null);
  assert.equal(disabled.sailing, false);
});

test('reader prefers BatFi, uses read-only commands, and never invokes batt when BatFi data is useful', async () => {
  const t = tempState();
  try {
    fs.mkdirSync(t.homeDir, { recursive: true });
    const dbPath = path.join(t.homeDir, 'Library', 'Application Support', 'BatFi', 'Model.sqlite');
    const battPath = path.join(t.root, 'batt');
    const calls = [];
    const reader = createBatteryControlReader({
      homeDir: t.homeDir,
      batfiAppPaths: [path.join(t.root, 'missing-app')],
      battBinPaths: [battPath],
      fsImpl: existsOnly([dbPath, battPath]),
      execFileAsync: async (bin, args, options) => {
        calls.push({ bin, args, timeout: options?.timeout });
        if (bin === '/usr/bin/defaults') return { stdout: batfiXml(), stderr: '' };
        if (bin === '/usr/bin/sqlite3') return { stdout: JSON.stringify([batfiRow()]), stderr: '' };
        if (bin === battPath) return { stdout: JSON.stringify(battJson()), stderr: '' };
        throw new Error(`unexpected command: ${bin}`);
      }
    });
    const entry = await reader.read();
    assert.equal(entry.provider, 'batfi');
    assert.equal(entry.chargeLimit, 80);
    assert.equal(calls.some((call) => call.bin === battPath), false);
    const sqlite = calls.find((call) => call.bin === '/usr/bin/sqlite3');
    assert.deepEqual(sqlite.args.slice(0, 3), ['-readonly', '-json', dbPath]);
    assert.match(sqlite.args[3], /^SELECT ZBATTERYLEVEL, ZCHARGERCONNECTED, ZISCHARGING, ZBATTERYTEMPERATURE, ZAPPMODE, ZTIMESTAMP/);
    assert.equal(calls.every((call) => call.timeout === 1000), true);
  } finally {
    t.cleanup();
  }
});

test('reader falls back to batt when BatFi is absent and returns null when neither backend exists', async () => {
  const t = tempState();
  try {
    fs.mkdirSync(t.homeDir, { recursive: true });
    const battPath = path.join(t.root, 'batt');
    const reader = createBatteryControlReader({
      homeDir: t.homeDir,
      batfiAppPaths: [],
      battBinPaths: [battPath],
      fsImpl: existsOnly([battPath]),
      execFileAsync: async (bin, args) => {
        assert.equal(bin, battPath);
        assert.deepEqual(args, ['status', '--json']);
        return { stdout: JSON.stringify(battJson()), stderr: '' };
      }
    });
    const entry = await reader.read();
    assert.equal(entry.provider, 'batt');
    assert.equal(entry.chargeLimit, 80);

    const absent = createBatteryControlReader({
      homeDir: t.homeDir,
      batfiAppPaths: [],
      battBinPaths: [path.join(t.root, 'missing-batt')],
      fsImpl: existsOnly([]),
      execFileAsync: async () => { throw new Error('must not execute'); }
    });
    assert.equal(await absent.read(), null);
  } finally {
    t.cleanup();
  }
});

test('reader treats corrupt sqlite JSON as absent row data while keeping useful BatFi preferences', async () => {
  const t = tempState();
  try {
    fs.mkdirSync(t.homeDir, { recursive: true });
    const dbPath = path.join(t.homeDir, 'Library', 'Application Support', 'BatFi', 'Model.sqlite');
    const reader = createBatteryControlReader({
      homeDir: t.homeDir,
      batfiAppPaths: [],
      battBinPaths: [],
      fsImpl: existsOnly([dbPath]),
      execFileAsync: async (bin) => {
        if (bin === '/usr/bin/defaults') return { stdout: batfiXml(), stderr: '' };
        if (bin === '/usr/bin/sqlite3') return { stdout: '{corrupt', stderr: '' };
        throw new Error(`unexpected command: ${bin}`);
      }
    });
    const entry = await reader.read();
    assert.equal(entry.provider, 'batfi');
    assert.equal(entry.status, 'limiting');
    assert.equal(entry.temperatureC, null);
  } finally {
    t.cleanup();
  }
});

test('reader caches results for the configured TTL and refreshes after it expires', async () => {
  const t = tempState();
  try {
    fs.mkdirSync(t.homeDir, { recursive: true });
    const dbPath = path.join(t.homeDir, 'Library', 'Application Support', 'BatFi', 'Model.sqlite');
    let currentTime = 1000;
    let defaultsCalls = 0;
    let sqliteCalls = 0;
    const reader = createBatteryControlReader({
      homeDir: t.homeDir,
      now: () => currentTime,
      cacheTtlMs: 15000,
      batfiAppPaths: [],
      battBinPaths: [],
      fsImpl: existsOnly([dbPath]),
      execFileAsync: async (bin) => {
        if (bin === '/usr/bin/defaults') {
          defaultsCalls += 1;
          return { stdout: batfiXml(), stderr: '' };
        }
        if (bin === '/usr/bin/sqlite3') {
          sqliteCalls += 1;
          return { stdout: JSON.stringify([batfiRow()]), stderr: '' };
        }
        throw new Error(`unexpected command: ${bin}`);
      }
    });
    assert.equal((await reader.read()).provider, 'batfi');
    assert.equal((await reader.read()).provider, 'batfi');
    assert.equal(defaultsCalls, 1);
    assert.equal(sqliteCalls, 1);
    currentTime += 15001;
    assert.equal((await reader.read()).provider, 'batfi');
    assert.equal(defaultsCalls, 2);
    assert.equal(sqliteCalls, 2);
  } finally {
    t.cleanup();
  }
});

test('reader returns null for corrupt batt JSON instead of throwing', async () => {
  const t = tempState();
  try {
    fs.mkdirSync(t.homeDir, { recursive: true });
    const battPath = path.join(t.root, 'batt');
    const reader = createBatteryControlReader({
      homeDir: t.homeDir,
      batfiAppPaths: [],
      battBinPaths: [battPath],
      fsImpl: existsOnly([battPath]),
      execFileAsync: async () => ({ stdout: '{corrupt', stderr: '' })
    });
    assert.equal(await reader.read(), null);
  } finally {
    t.cleanup();
  }
});
