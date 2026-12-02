import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContext, handleCommand } from '../../pulse/host.mjs';

test('native host supports prefs and hotspot commands in local fallback mode', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-pulse-host-cmds-'));
  try {
    let prefs = { lowBattery: 20, routineLimit: 3, showHotspot: true };
    const actions = [];
    const measurer = {
      loadPrefs: () => prefs,
      writePrefs(patch) {
        prefs = { ...prefs, ...patch };
        return prefs;
      },
      hotspotJoin: async () => actions.push('join'),
      hotspotDisconnect: async () => actions.push('disconnect'),
      getSnapshot: async () => ({
        ok: true,
        mode: 'aside_awake',
        lit: false,
        headline: 'test',
        measuredAt: '00:00',
        measuredAtMs: Date.now(),
        options: []
      })
    };
    const context = createContext({
      env: { ASIDE_PULSE_NO_DAEMON: '1' },
      homeDir: root,
      stateDir: path.join(root, 'state'),
      measurer
    });
    assert.deepEqual(await handleCommand({ cmd: 'get_prefs' }, context), { ok: true, prefs });
    const set = await handleCommand({ cmd: 'set_prefs', prefs: { lowBattery: 10, routineLimit: 5 } }, context);
    assert.equal(set.ok, true);
    assert.deepEqual(set.prefs, { lowBattery: 10, routineLimit: 5, showHotspot: true });
    assert.equal((await handleCommand({ cmd: 'hotspot_join' }, context)).ok, true);
    assert.equal((await handleCommand({ cmd: 'hotspot_disconnect' }, context)).ok, true);
    assert.deepEqual(actions, ['join', 'disconnect']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
