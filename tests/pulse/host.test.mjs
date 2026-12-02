import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createFrameDecoder, encodeFrame } from '../../pulse/host.mjs';

const execFileP = promisify(execFile);
const hostPath = fileURLToPath(new URL('../../pulse/host.mjs', import.meta.url));

function makeTempDir(prefix = 'aside-pulse-host-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function decodeOneFrame(buffer) {
  assert.ok(buffer.length >= 4, 'response has a frame header');
  const len = buffer.readUInt32LE(0);
  assert.equal(buffer.length, 4 + len, 'exactly one complete frame');
  return JSON.parse(buffer.subarray(4).toString('utf8'));
}

async function roundTrip(payload, env = {}, extraArgs = []) {
  const child = spawn(process.execPath, [hostPath, ...extraArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  child.stdin.end(encodeFrame(payload));
  const [code] = await Promise.race([
    new Promise((resolve) => child.once('close', (code, signal) => resolve([code, signal]))),
    new Promise((_, reject) => setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('native host round trip timed out'));
    }, 5000))
  ]);
  assert.equal(code, 0, `stderr: ${Buffer.concat(stderr).toString('utf8')}`);
  return decodeOneFrame(Buffer.concat(stdout));
}

describe('aside-pulse native messaging host', () => {
  const cleanups = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      await fn();
    }
  });

  it('encodes and decodes little-endian framed messages across chunk boundaries', () => {
    const payload = { cmd: 'status', unicode: 'caf\u00e9', n: 42 };
    const frame = encodeFrame(payload);
    assert.equal(frame.readUInt32LE(0), Buffer.byteLength(JSON.stringify(payload), 'utf8'));
    const messages = [];
    const decoder = createFrameDecoder((msg) => messages.push(msg));
    decoder.feed(frame.subarray(0, 3));
    assert.equal(messages.length, 0);
    decoder.feed(frame.subarray(3, 9));
    assert.equal(messages.length, 0);
    decoder.feed(frame.subarray(9));
    assert.deepEqual(messages, [payload]);
    assert.equal(decoder.pendingBytes, 0);

    const bad = Buffer.alloc(4);
    bad.writeUInt32LE(0, 0);
    assert.throws(() => createFrameDecoder(() => {}).feed(bad), /invalid native message length/);
  });

  it('proxies status to a running daemon using daemon.json and bearer token', async () => {
    const root = makeTempDir();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const token = 'a'.repeat(64);
    fs.writeFileSync(path.join(stateDir, 'daemon.token'), `${token}\n`, { mode: 0o600 });

    let sawAuthorization = null;
    const server = http.createServer((req, res) => {
      sawAuthorization = req.headers.authorization;
      const body = JSON.stringify({ ok: true, proxied: true, marker: 'daemon-response' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const port = server.address().port;
    fs.writeFileSync(
      path.join(stateDir, 'daemon.json'),
      JSON.stringify({ host: '127.0.0.1', port, pid: process.pid })
    );

    const response = await roundTrip({ cmd: 'status' }, {
      ASIDE_PULSE_STATE_DIR: stateDir
    });
    assert.equal(response.proxied, true);
    assert.equal(response.marker, 'daemon-response');
    assert.equal(sawAuthorization, `Bearer ${token}`);
  });

  it('falls open to local measurement when the daemon is unavailable', async () => {
    const root = makeTempDir();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const response = await roundTrip({ cmd: 'status' }, {
      ASIDE_PULSE_STATE_DIR: stateDir,
      ASIDE_PULSE_NO_DAEMON: '1',
      HOME: homeDir
    });
    assert.equal(response.ok, true);
    assert.equal(response.identity.displayName, 'aside-pulse');
    assert.equal(response.facts.daemonRunning, false);
    assert.equal(typeof response.awake.mode, 'string');
  });

  it('delegates fallback set_awake to ASIDE_AWAKE_CMD without touching system power settings', async () => {
    const root = makeTempDir();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const logPath = path.join(root, 'awake.log');
    const scriptPath = path.join(root, 'custom-awake');
    fs.writeFileSync(scriptPath, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(logPath)}\n`, { mode: 0o755 });

    const response = await roundTrip({ cmd: 'set_awake', mode: 'awake' }, {
      ASIDE_PULSE_STATE_DIR: stateDir,
      ASIDE_PULSE_NO_DAEMON: '1',
      ASIDE_AWAKE_CMD: scriptPath,
      HOME: homeDir
    });
    assert.equal(response.ok, true);
    assert.equal(fs.readFileSync(logPath, 'utf8').trim(), 'awake');
    assert.equal(response.awake.mode, 'awake');
    assert.equal(response.awake.customCommand, true);
  });

  it('supports CLI awake mode and prints JSON', async () => {
    const root = makeTempDir();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const logPath = path.join(root, 'cli-awake.log');
    const scriptPath = path.join(root, 'custom-awake');
    fs.writeFileSync(scriptPath, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(logPath)}\n`, { mode: 0o755 });

    const { stdout } = await execFileP(process.execPath, [hostPath, 'awake', 'awake'], {
      env: {
        ...process.env,
        ASIDE_PULSE_STATE_DIR: stateDir,
        ASIDE_PULSE_NO_DAEMON: '1',
        ASIDE_AWAKE_CMD: scriptPath,
        HOME: homeDir
      },
      timeout: 5000
    });
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.awake.customCommand, true);
    assert.equal(fs.readFileSync(logPath, 'utf8').trim(), 'awake');
  });

  it('runs native messaging mode when browser passes extension origin arg', async () => {
    const root = makeTempDir();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const response = await roundTrip(
      { cmd: 'status' },
      {
        ASIDE_PULSE_STATE_DIR: stateDir,
        ASIDE_PULSE_NO_DAEMON: '1',
        HOME: homeDir
      },
      ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/']
    );
    assert.equal(response.ok, true);
  });

  it('returns fallback toggle_panel and panel_poll when daemon is unavailable', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-pulse-host-panel-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const env = {
      ASIDE_PULSE_STATE_DIR: stateDir,
      ASIDE_PULSE_NO_DAEMON: '1',
      HOME: homeDir
    };
    const toggle = await roundTrip({ cmd: 'toggle_panel' }, env);
    assert.equal(toggle.ok, true);
    assert.equal(toggle.supported, false);
    assert.equal(toggle.open, false);

    const poll = await roundTrip({ cmd: 'panel_poll' }, env);
    assert.equal(poll.ok, true);
    assert.equal(poll.open, false);
  });

  it('serves multiple _id-correlated requests concurrently over one persistent native port', async () => {
    const root = makeTempDir();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const token = 'b'.repeat(64);
    fs.writeFileSync(path.join(stateDir, 'daemon.token'), `${token}\n`, { mode: 0o600 });

    const server = http.createServer((req, res) => {
      const delay = req.url === '/v1/routines' ? 120 : 5;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      }, delay);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const port = server.address().port;
    fs.writeFileSync(
      path.join(stateDir, 'daemon.json'),
      JSON.stringify({ host: '127.0.0.1', port, pid: process.pid })
    );

    const child = spawn(process.execPath, [hostPath], {
      env: { ...process.env, ASIDE_PULSE_STATE_DIR: stateDir },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const received = [];
    const decoder = createFrameDecoder((msg) => received.push(msg));
    child.stdout.on('data', (chunk) => decoder.feed(chunk));

    child.stdin.write(encodeFrame({ cmd: 'routines', _id: 1 }));
    child.stdin.write(encodeFrame({ cmd: 'toggle_panel', _id: 2 }));
    child.stdin.write(encodeFrame({ cmd: 'status', _id: 3 }));
    child.stdin.end();

    const [code] = await Promise.race([
      new Promise((resolve) => child.once('close', (c, s) => resolve([c, s]))),
      new Promise((_, reject) => setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('persistent port test timed out'));
      }, 5000))
    ]);
    assert.equal(code, 0);
    assert.equal(received.length, 3);
    assert.notEqual(received[0]._id, 1);
    const byId = new Map(received.map((m) => [m._id, m]));
    assert.equal(byId.get(1).path, '/v1/routines');
    assert.equal(byId.get(2).path, '/v1/panel/toggle');
    assert.equal(byId.get(3).path, '/v1/snapshot');
  });
});
