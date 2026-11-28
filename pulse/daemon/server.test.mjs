import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { loadOrCreateToken, verifyBearerHeader } from './auth.mjs';
import { parsePmsetBatt } from './measure.mjs';
import { createDaemonServer } from './server.mjs';

function makeTempDir(prefix = 'aside-pulse-daemon-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeEnv() {
  const root = makeTempDir();
  const stateDir = path.join(root, 'state');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(path.join(homeDir, '.aside', 'u', '0'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.aside', 'u', '0', 'remote-control.json'),
    JSON.stringify({ slack: true })
  );
  fs.writeFileSync(path.join(homeDir, '.aside', 'u', '0', 'state.db'), 'mock db');
  const workerDir = path.join(root, 'worker-1');
  fs.mkdirSync(workerDir, { recursive: true });
  fs.writeFileSync(path.join(workerDir, 'status.json'), JSON.stringify({ state: 'working' }));
  fs.mkdirSync(path.join(homeDir, '.local', 'state', 'worker'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.local', 'state', 'worker', 'jobs.tsv'),
    `job1\trunning\t123\t${workerDir}\n`
  );

  let pmsetSleepDisabled = false;
  let pmsetBattStdout = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true\n";
  const workmodeCalls = [];
  let workmodeShouldFail = false;
  const customWorkmodePath = path.join(root, 'custom-workmode');
  fs.writeFileSync(customWorkmodePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const execFileAsync = async (bin, args) => {
    if (bin === '/usr/bin/pmset') {
      if (args.includes('batt')) {
        return { stdout: pmsetBattStdout, stderr: '' };
      }
      return {
        stdout: `System-wide power settings:\n SleepDisabled\t\t${pmsetSleepDisabled ? 1 : 0}\n`,
        stderr: ''
      };
    }
    if (bin === '/usr/bin/pgrep') {
      const joined = args.join(' ');
      if (joined.includes('Aside.app/Contents/MacOS/Aside')) {
        return { stdout: '101 /Applications/Aside.app/Contents/MacOS/Aside\n', stderr: '' };
      }
      const err = new Error('not found');
      err.code = 1;
      throw err;
    }
    if (bin === customWorkmodePath) {
      workmodeCalls.push(args[0]);
      if (workmodeShouldFail) {
        const err = new Error('custom failed');
        err.code = 1;
        err.stderr = 'custom workmode failed';
        throw err;
      }
      return { stdout: `${args[0]}\n`, stderr: '' };
    }
    if (bin === '/usr/bin/sqlite3') {
      return {
        stdout: JSON.stringify([
          {
            id: 'r1',
            name: 'Daily check',
            prompt: 'plain prompt',
            status: 'active',
            project_id: 'aside',
            rrule: 'FREQ=DAILY',
            next_run_at: '2026-11-29T09:00:00Z',
            updated_at: '2026-11-28T00:00:00Z'
          },
          {
            id: 'r2',
            name: 'Paused item',
            prompt: '',
            status: 'paused',
            project_id: null,
            rrule: 'FREQ=WEEKLY',
            next_run_at: null,
            updated_at: '2026-11-28T00:00:00Z'
          }
        ]),
        stderr: ''
      };
    }
    throw new Error(`unexpected command in test: ${bin} ${args.join(' ')}`);
  };

  return {
    root,
    stateDir,
    homeDir,
    customWorkmodePath,
    execFileAsync,
    workmodeCalls,
    setPmsetSleepDisabled(v) {
      pmsetSleepDisabled = v;
    },
    setPmsetBattStdout(v) {
      pmsetBattStdout = v;
    },
    setWorkmodeShouldFail(v) {
      workmodeShouldFail = v;
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

function serverOptions(env, extra = {}) {
  return {
    port: 0,
    stateDir: env.stateDir,
    homeDir: env.homeDir,
    workmodeCommand: env.customWorkmodePath,
    execFileAsync: env.execFileAsync,
    readDefaults: async () => ({ theme: 'dark' }),
    disableNotifyWatch: true,
    disableNotifyPost: true,
    ...extra
  };
}

describe('aside-pulse daemon', () => {
  const cleanups = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn();
    }
  });

  it('creates a private state directory and daemon.token with 0600 permissions', () => {
    const root = makeTempDir('aside-pulse-auth-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, 'state');

    const token = loadOrCreateToken(dir);
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    const stat = fs.statSync(path.join(dir, 'daemon.token'));
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(loadOrCreateToken(dir), token);
    assert.equal(verifyBearerHeader(`Bearer ${token}`, token), true);
    assert.equal(verifyBearerHeader(`Bearer ${'0'.repeat(64)}`, token), false);
    assert.equal(verifyBearerHeader('Bearer short', token), false);
    assert.equal(verifyBearerHeader(undefined, token), false);
    assert.equal(verifyBearerHeader(`Basic ${token}`, token), false);
  });

  it('refuses to bind outside loopback', () => {
    const env = createFakeEnv();
    cleanups.push(() => env.cleanup());
    assert.throws(
      () => createDaemonServer(serverOptions(env, { host: '0.0.0.0' })),
      /127\.0\.0\.1 only/
    );
  });

  it('serves health, authenticated snapshot, parts, and routines', async () => {
    const env = createFakeEnv();
    cleanups.push(() => env.cleanup());
    const daemon = createDaemonServer(serverOptions(env));
    const info = await daemon.start();
    cleanups.push(() => daemon.close());
    const baseUrl = `http://${info.host}:${info.port}`;

    assert.equal(fs.existsSync(daemon.daemonMetaPath), true);
    const meta = JSON.parse(fs.readFileSync(daemon.daemonMetaPath, 'utf8'));
    assert.equal(meta.host, '127.0.0.1');
    assert.equal(meta.port, info.port);
    assert.equal(fs.statSync(daemon.daemonMetaPath).mode & 0o777, 0o600);

    const health = await (await fetch(`${baseUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.displayName, 'aside-pulse');
    assert.equal(health.signalLayer, '1-bit');

    const unauth = await fetch(`${baseUrl}/v1/snapshot`);
    assert.equal(unauth.status, 401);

    const headers = { Authorization: `Bearer ${info.token}` };
    const snapRes = await fetch(`${baseUrl}/v1/snapshot`, { headers });
    assert.equal(snapRes.status, 200);
    const snap = await snapRes.json();
    assert.equal(snap.ok, true);
    assert.equal(snap.identity.displayName, 'aside-pulse');
    assert.equal(snap.identity.bundleId, 'com.asidepulse.host');
    assert.equal(snap.facts.asideRunning, true);
    assert.equal(snap.facts.slackConnected, true);
    assert.equal(snap.facts.agentActiveCount, 1);
    assert.equal(snap.workmode.mode, 'sleep');
    assert.equal(snap.external.aside.status, 'running');
    assert.equal(snap.parts.length, 3);
    assert.equal(snap.parts.find((p) => p.id === 'awake')?.mode, 'sleep');

    const parts = await (await fetch(`${baseUrl}/v1/parts`, { headers })).json();
    assert.equal(parts.ok, true);
    assert.equal(parts.parts.length, 3);

    const routines = await (await fetch(`${baseUrl}/v1/routines`, { headers })).json();
    assert.equal(routines.ok, true);
    assert.deepEqual(routines.counts, { active: 1, regular: 1, oneOff: 0, paused: 1 });
    assert.equal(routines.routines[0].name, 'Daily check');
    assert.equal(routines.routines[1].status, 'paused');

    await daemon.close();
    assert.equal(fs.existsSync(daemon.daemonMetaPath), false);
  });

  it('handles mode, indicate, workmode validation and custom workmode delegation', async () => {
    const env = createFakeEnv();
    cleanups.push(() => env.cleanup());
    const daemon = createDaemonServer(serverOptions(env, {
      readDefaults: async () => ({ theme: 'light' })
    }));
    const info = await daemon.start();
    cleanups.push(() => daemon.close());
    const baseUrl = `http://${info.host}:${info.port}`;
    const headers = {
      Authorization: `Bearer ${info.token}`,
      'Content-Type': 'application/json'
    };

    const modeRes = await fetch(`${baseUrl}/v1/mode`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'agent_working' })
    });
    assert.equal(modeRes.status, 200);
    const modeSnap = await modeRes.json();
    assert.equal(modeSnap.mode, 'agent_working');
    assert.equal(modeSnap.headline, 'Agents are working');
    assert.equal(fs.statSync(path.join(env.stateDir, 'mode.json')).mode & 0o777, 0o600);

    const badMode = await fetch(`${baseUrl}/v1/mode`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'bogus' })
    });
    assert.equal(badMode.status, 400);

    const offRes = await fetch(`${baseUrl}/v1/indicate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ value: 'off' })
    });
    assert.equal((await offRes.json()).override, false);
    const clearRes = await fetch(`${baseUrl}/v1/indicate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ value: 'clear' })
    });
    assert.equal((await clearRes.json()).override, null);

    const awakeRes = await fetch(`${baseUrl}/v1/workmode`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'awake' })
    });
    assert.equal(awakeRes.status, 200);
    const awakeSnap = await awakeRes.json();
    assert.deepEqual(env.workmodeCalls, ['awake']);
    assert.equal(awakeSnap.workmode.mode, 'awake');
    assert.equal(awakeSnap.workmode.customCommand, true);
    assert.equal(fs.statSync(path.join(env.stateDir, 'workmode.json')).mode & 0o777, 0o600);

    const badWorkmode = await fetch(`${baseUrl}/v1/workmode`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'hibernate' })
    });
    assert.equal(badWorkmode.status, 400);

    env.setWorkmodeShouldFail(true);
    const failed = await fetch(`${baseUrl}/v1/workmode`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'sleep' })
    });
    assert.equal(failed.status, 500);
    assert.match((await failed.json()).error, /custom workmode failed/);
  });

  it('starts and stops the default caffeinate driver with an isolated pid file', async () => {
    const env = createFakeEnv();
    cleanups.push(() => env.cleanup());
    const spawned = [];
    const killed = [];
    const daemon = createDaemonServer(serverOptions(env, {
      workmodeCommand: null,
      spawnFn: () => {
        const child = { pid: 424242, unref() {} };
        spawned.push(child);
        return child;
      },
      pidAlive: (pid) => pid === 424242 && killed.length === 0,
      caffeinateProcessMatches: (pid) => pid === 424242 && killed.length === 0,
      killProcess: (pid, signal) => killed.push([pid, signal])
    }));
    const info = await daemon.start();
    cleanups.push(() => daemon.close());
    const headers = {
      Authorization: `Bearer ${info.token}`,
      'Content-Type': 'application/json'
    };
    const url = `http://${info.host}:${info.port}/v1/workmode`;

    const awake = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'awake' })
    });
    assert.equal(awake.status, 200);
    assert.equal(spawned.length, 1);
    const pidPath = path.join(env.stateDir, 'caffeinate.pid');
    assert.equal(fs.readFileSync(pidPath, 'utf8').trim(), '424242');
    assert.equal(fs.statSync(pidPath).mode & 0o777, 0o600);
    assert.equal((await awake.json()).workmode.caffeinateRunning, true);

    const sleep = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'sleep' })
    });
    assert.equal(sleep.status, 200);
    assert.deepEqual(killed, [[424242, 'SIGTERM']]);
    assert.equal(fs.existsSync(path.join(env.stateDir, 'caffeinate.pid')), false);
    assert.equal((await sleep.json()).workmode.mode, 'sleep');
  });

  it('streams an initial snapshot and broadcasts updates over SSE', async () => {
    const env = createFakeEnv();
    cleanups.push(() => env.cleanup());
    const daemon = createDaemonServer(serverOptions(env, { keepaliveMs: 60_000 }));
    const info = await daemon.start();
    cleanups.push(() => daemon.close());

    const events = [];
    let resolveFirst;
    let resolveSecond;
    const firstPromise = new Promise((r) => { resolveFirst = r; });
    const secondPromise = new Promise((r) => { resolveSecond = r; });

    const sseReq = http.request({
      host: info.host,
      port: info.port,
      path: '/v1/events',
      method: 'GET',
      headers: { Authorization: `Bearer ${info.token}` }
    }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type']), /^text\/event-stream/);
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const frames = buf.split('\n\n');
        buf = frames.pop() ?? '';
        for (const frame of frames) {
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const parsed = JSON.parse(dataLine.slice('data: '.length));
          events.push(parsed);
          if (events.length === 1) resolveFirst(parsed);
          if (events.length === 2) resolveSecond(parsed);
        }
      });
    });
    sseReq.end();

    assert.equal((await firstPromise).mode, 'aside_awake');
    assert.equal(daemon.sseClientCount, 1);

    const postRes = await fetch(`http://${info.host}:${info.port}/v1/mode`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${info.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ mode: 'agent_working' })
    });
    assert.equal(postRes.status, 200);
    assert.equal((await secondPromise).mode, 'agent_working');

    sseReq.destroy();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(daemon.sseClientCount, 0);
  });

  it('parses pmset -g batt output for AC, battery, charging, and unknown states', () => {
    assert.deepEqual(
      parsePmsetBatt("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t65%; discharging; 4:31 remaining present: true\n"),
      { source: 'battery', percent: 65, state: 'discharging', remaining: '4:31' }
    );
    assert.deepEqual(
      parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t82%; charging; 0:42 remaining present: true\n"),
      { source: 'ac', percent: 82, state: 'charging', remaining: '0:42' }
    );
    assert.deepEqual(
      parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true\n"),
      { source: 'ac', percent: 100, state: 'charged', remaining: '0:00' }
    );
    assert.deepEqual(
      parsePmsetBatt(''),
      { source: 'unknown', percent: null, state: null, remaining: null }
    );
  });

  it('parses not charging before charging and recognizes UPS power', () => {
    assert.deepEqual(
      parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; AC attached; not charging present: true\n"),
      { source: 'ac', percent: 100, state: 'not charging', remaining: null }
    );
    assert.deepEqual(
      parsePmsetBatt("Now drawing from 'UPS Power'\n -InternalBattery-0 (id=1)\t80%; discharging; 1:20 remaining present: true\n"),
      { source: 'ups', percent: 80, state: 'discharging', remaining: '1:20' }
    );
    // a plain charging line must still win the charging branch
    assert.deepEqual(
      parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t55%; charging; 1:10 remaining present: true\n"),
      { source: 'ac', percent: 55, state: 'charging', remaining: '1:10' }
    );
  });

  it('distinguishes awakeScope (on_close vs while_open vs sleep), power, and displayDimmed', async () => {
    const env = createFakeEnv();
    cleanups.push(() => env.cleanup());
    env.setPmsetBattStdout(
      "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t64%; discharging; 3:45 remaining present: true\n"
    );
    let caffeinateActive = false;
    const daemon = createDaemonServer(serverOptions(env, {
      workmodeCommand: null,
      spawnFn: () => {
        caffeinateActive = true;
        return { pid: 515151, unref() {} };
      },
      pidAlive: (pid) => caffeinateActive && pid === 515151,
      caffeinateProcessMatches: (pid) => caffeinateActive && pid === 515151,
      killProcess: () => { caffeinateActive = false; }
    }));
    const info = await daemon.start();
    cleanups.push(() => daemon.close());
    const baseUrl = `http://${info.host}:${info.port}`;
    const headers = { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' };

    const dimmedFile = path.join(env.stateDir, 'dimmed.json');
    fs.writeFileSync(dimmedFile, JSON.stringify({ dimmed: true }));

    // When sleeping, displayDimmed must remain false and awakeScope must be sleep
    const sleepSnap = await (await fetch(`${baseUrl}/v1/snapshot`, { headers })).json();
    assert.equal(sleepSnap.facts.awakeScope, 'sleep');
    assert.equal(sleepSnap.workmode.awakeScope, 'sleep');
    assert.equal(sleepSnap.facts.displayDimmed, false);
    assert.deepEqual(sleepSnap.facts.power, {
      source: 'battery',
      percent: 64,
      state: 'discharging',
      remaining: '3:45'
    });

    // Default caffeinate driver reports while_open (honest) + displayDimmed when dimmed.json is true
    const awakeRes = await fetch(`${baseUrl}/v1/workmode`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'awake' })
    });
    const whileOpenSnap = await awakeRes.json();
    assert.equal(whileOpenSnap.facts.awakeScope, 'while_open');
    assert.equal(whileOpenSnap.workmode.awakeScope, 'while_open');
    assert.equal(whileOpenSnap.facts.displayDimmed, true);
    assert.equal(whileOpenSnap.headline, 'Aside is awake (display dimmed)');

    // pmset SleepDisabled=1 reports on_close
    env.setPmsetSleepDisabled(true);
    const onCloseSnap = await (await fetch(`${baseUrl}/v1/snapshot`, { headers })).json();
    assert.equal(onCloseSnap.facts.awakeScope, 'on_close');
    assert.equal(onCloseSnap.workmode.awakeScope, 'on_close');
  });

  it('ignores a stale dimmed.json older than ASIDE_PULSE_DIMMED_MAX_AGE_MS', async () => {
    const env = createFakeEnv();
    cleanups.push(() => env.cleanup());
    env.setPmsetSleepDisabled(true);
    const daemon = createDaemonServer(serverOptions(env));
    const info = await daemon.start();
    cleanups.push(() => daemon.close());
    const headers = { Authorization: `Bearer ${info.token}` };
    const url = `http://${info.host}:${info.port}/v1/snapshot`;

    const dimmedFile = path.join(env.stateDir, 'dimmed.json');
    fs.mkdirSync(env.stateDir, { recursive: true });
    fs.writeFileSync(dimmedFile, JSON.stringify({ dimmed: true }));

    // a fresh dimmed file is honored
    const fresh = await (await fetch(url, { headers })).json();
    assert.equal(fresh.facts.displayDimmed, true);

    // once the file is older than the default 10 minute ceiling it no longer counts
    const stale = (Date.now() - 11 * 60 * 1000) / 1000;
    fs.utimesSync(dimmedFile, stale, stale);
    const aged = await (await fetch(url, { headers })).json();
    assert.equal(aged.facts.displayDimmed, false);

    // refreshing the content (and therefore the mtime) re-enables the dimmed state
    fs.writeFileSync(dimmedFile, JSON.stringify({ dimmed: true }));
    const refreshed = await (await fetch(url, { headers })).json();
    assert.equal(refreshed.facts.displayDimmed, true);
  });
});
