import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createFrameDecoder, encodeFrame } from './aside-pulse-host.mjs';

const execFileP = promisify(execFile);
const hostPath = fileURLToPath(new URL('./aside-pulse-host.mjs', import.meta.url));

function makeTempDir(prefix = 'aside-pulse-host-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function decodeOneFrame(buffer) {
  assert.ok(buffer.length >= 4, 'response has a frame header');
  const len = buffer.readUInt32LE(0);
  assert.equal(buffer.length, 4 + len, 'exactly one complete frame');
  return JSON.parse(buffer.subarray(4).toString('utf8'));
}

async function roundTrip(payload, env = {}) {
  const child = spawn(process.execPath, [hostPath], {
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
    assert.equal(typeof response.workmode.mode, 'string');
  });

  it('delegates fallback set_workmode to ASIDE_WORKMODE_CMD without touching system power settings', async () => {
    const root = makeTempDir();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const logPath = path.join(root, 'workmode.log');
    const scriptPath = path.join(root, 'custom-workmode');
    fs.writeFileSync(scriptPath, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(logPath)}\n`, { mode: 0o755 });

    const response = await roundTrip({ cmd: 'set_workmode', mode: 'awake' }, {
      ASIDE_PULSE_STATE_DIR: stateDir,
      ASIDE_PULSE_NO_DAEMON: '1',
      ASIDE_WORKMODE_CMD: scriptPath,
      HOME: homeDir
    });
    assert.equal(response.ok, true);
    assert.equal(fs.readFileSync(logPath, 'utf8').trim(), 'awake');
    assert.equal(response.workmode.mode, 'awake');
    assert.equal(response.workmode.customCommand, true);
  });

  it('supports CLI workmode mode and prints JSON', async () => {
    const root = makeTempDir();
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const logPath = path.join(root, 'cli-workmode.log');
    const scriptPath = path.join(root, 'custom-workmode');
    fs.writeFileSync(scriptPath, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(logPath)}\n`, { mode: 0o755 });

    const { stdout } = await execFileP(process.execPath, [hostPath, 'workmode', 'awake'], {
      env: {
        ...process.env,
        ASIDE_PULSE_STATE_DIR: stateDir,
        ASIDE_PULSE_NO_DAEMON: '1',
        ASIDE_WORKMODE_CMD: scriptPath,
        HOME: homeDir
      },
      timeout: 5000
    });
    const parsed = JSON.parse(stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.workmode.customCommand, true);
    assert.equal(fs.readFileSync(logPath, 'utf8').trim(), 'awake');
  });
});
