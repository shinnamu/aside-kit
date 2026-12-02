import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemonServer } from '../../pulse/daemon/server.mjs';

async function startApiServer() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-pulse-api-test-'));
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const hotspotActions = [];
  const execFileAsync = async (bin, args) => {
    if (bin === '/usr/bin/pmset' && args.includes('batt')) {
      return { stdout: "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true\n", stderr: '' };
    }
    if (bin === '/usr/bin/pmset') return { stdout: 'System-wide power settings:\n SleepDisabled\t\t0\n', stderr: '' };
    if (bin === '/usr/bin/pgrep' && args.join(' ').includes('Aside Daemon')) return { stdout: '101 Aside Daemon\n', stderr: '' };
    throw new Error(`unexpected command: ${bin}`);
  };
  const daemon = createDaemonServer({
    port: 0,
    stateDir,
    homeDir,
    execFileAsync,
    readDefaults: async () => ({ theme: 'dark' }),
    measureOffline: async () => false,
    measureHotspot: async () => ({ state: 'ready', name: 'test-device' }),
    hotspotAction: async (action) => {
      hotspotActions.push(action);
      return { ok: true };
    },
    disableNotifyWatch: true,
    disableNotifyPost: true
  });
  const info = await daemon.start();
  return {
    daemon,
    info,
    hotspotActions,
    headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' },
    url(p) { return `http://${info.host}:${info.port}${p}`; },
    async cleanup() {
      await daemon.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

test('GET and POST /v1/prefs validate, persist, and return full prefs', async () => {
  const api = await startApiServer();
  try {
    const initial = await (await fetch(api.url('/v1/prefs'), { headers: api.headers })).json();
    assert.deepEqual(initial, { ok: true, prefs: { lowBattery: 20, routineLimit: 3, showHotspot: true } });

    const updatedRes = await fetch(api.url('/v1/prefs'), {
      method: 'POST',
      headers: api.headers,
      body: JSON.stringify({ lowBattery: 10, routineLimit: 5, showHotspot: false })
    });
    assert.equal(updatedRes.status, 200);
    assert.deepEqual((await updatedRes.json()).prefs, { lowBattery: 10, routineLimit: 5, showHotspot: false });

    const reread = await (await fetch(api.url('/v1/prefs'), { headers: api.headers })).json();
    assert.deepEqual(reread.prefs, { lowBattery: 10, routineLimit: 5, showHotspot: false });

    const invalid = await fetch(api.url('/v1/prefs'), {
      method: 'POST',
      headers: api.headers,
      body: JSON.stringify({ lowBattery: 15 })
    });
    assert.equal(invalid.status, 400);
  } finally {
    await api.cleanup();
  }
});

test('hotspot join and disconnect endpoints invoke the injected driver and return snapshots', async () => {
  const api = await startApiServer();
  try {
    for (const action of ['join', 'disconnect']) {
      const res = await fetch(api.url(`/v1/hotspot/${action}`), {
        method: 'POST',
        headers: api.headers,
        body: '{}'
      });
      assert.equal(res.status, 200);
      const snapshot = await res.json();
      assert.equal(snapshot.ok, true);
      assert.deepEqual(snapshot.facts.hotspot, { state: 'ready', name: 'test-device' });
    }
    assert.deepEqual(api.hotspotActions, ['join', 'disconnect']);
  } finally {
    await api.cleanup();
  }
});
