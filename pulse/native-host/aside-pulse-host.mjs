#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  createMeasurer,
  expandHome,
  loadIdentityContract,
  VALID_INDICATE,
  VALID_MODES,
  VALID_WORKMODES
} from '../daemon/measure.mjs';
import { readRoutinesSnapshot } from '../daemon/server.mjs';

const execFileP = promisify(execFile);
const MAX_MESSAGE_BYTES = 1024 * 1024;

export function encodeFrame(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function createFrameDecoder(onMessage, { maxBytes = MAX_MESSAGE_BYTES } = {}) {
  let buffer = Buffer.alloc(0);
  return {
    feed(chunk) {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (buffer.length >= 4) {
        const len = buffer.readUInt32LE(0);
        if (len === 0 || len > maxBytes) {
          throw new Error(`invalid native message length: ${len}`);
        }
        if (buffer.length < 4 + len) return;
        const body = buffer.subarray(4, 4 + len);
        buffer = buffer.subarray(4 + len);
        let parsed;
        try {
          parsed = JSON.parse(body.toString('utf8'));
        } catch {
          throw new Error('invalid native message json');
        }
        onMessage(parsed);
      }
    },
    get pendingBytes() {
      return buffer.length;
    }
  };
}

function resolveStateDir(identity, homeDir, env) {
  return env.ASIDE_PULSE_STATE_DIR ?? expandHome(identity.stateDir, homeDir);
}

function readDaemonEndpoint(context) {
  const { stateDir, env } = context;
  if (env.ASIDE_PULSE_NO_DAEMON === '1') return null;
  let token = '';
  try {
    token = fs.readFileSync(path.join(stateDir, 'daemon.token'), 'utf8').trim();
  } catch {
    return null;
  }
  if (!token) return null;
  let host = '127.0.0.1';
  let port = 24719;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'));
    if (typeof meta?.host === 'string' && meta.host) host = meta.host;
    if (Number.isInteger(meta?.port)) port = meta.port;
  } catch {
    // Use the default port when metadata is absent or malformed.
  }
  if (env.ASIDE_PULSE_DAEMON_PORT) {
    const parsed = Number(env.ASIDE_PULSE_DAEMON_PORT);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) port = parsed;
  }
  if (host !== '127.0.0.1') return null;
  return { baseUrl: `http://${host}:${port}`, token };
}

export async function daemonRequest(method, endpointPath, body, context) {
  const endpoint = readDaemonEndpoint(context);
  if (!endpoint) return null;
  const fetchImpl = context.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), context.daemonTimeoutMs ?? 700);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${endpoint.baseUrl}${endpointPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    if (!res || res.status !== 200) return null;
    const parsed = await res.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function routinesDbPath(context) {
  return (
    context.env.ASIDE_PULSE_ROUTINES_DB ??
    expandHome(context.identity.routinesDbPath, context.homeDir) ??
    path.join(context.homeDir, '.aside', 'u', '0', 'state.db')
  );
}

async function localSnapshot(context) {
  return context.measurer.getSnapshot({ daemonRunning: false });
}

async function localCommand(req, context) {
  const measurer = context.measurer;
  switch (req.cmd) {
    case 'status':
      return localSnapshot(context);
    case 'routines':
      return readRoutinesSnapshot({
        dbPath: routinesDbPath(context),
        execFileAsync: context.execFileAsync ?? execFileP,
        workspaceBase: context.env.ASIDE_SLACK_WORKSPACE_URL ?? null
      });
    case 'set_mode': {
      if (!VALID_MODES.includes(req.mode)) return { ok: false, error: 'invalid mode' };
      const prev = measurer.loadModeState();
      measurer.writeModeState({ mode: req.mode, override: prev.override });
      return localSnapshot(context);
    }
    case 'indicate': {
      if (!VALID_INDICATE.includes(req.value)) return { ok: false, error: 'invalid indicate value' };
      const prev = measurer.loadModeState();
      const override = req.value === 'on' ? true : req.value === 'off' ? false : null;
      measurer.writeModeState({ mode: prev.mode, override });
      return localSnapshot(context);
    }
    case 'set_workmode': {
      if (!VALID_WORKMODES.includes(req.mode)) return { ok: false, error: 'invalid workmode' };
      try {
        await measurer.setWorkmode(req.mode);
      } catch (err) {
        return { ok: false, error: err?.message || 'workmode command failed' };
      }
      return localSnapshot(context);
    }
    default:
      return { ok: false, error: 'unknown cmd' };
  }
}

function proxySpec(req) {
  switch (req?.cmd) {
    case 'status':
      return ['GET', '/v1/snapshot', null];
    case 'routines':
      return ['GET', '/v1/routines', null];
    case 'set_mode':
      return VALID_MODES.includes(req.mode) ? ['POST', '/v1/mode', { mode: req.mode }] : null;
    case 'indicate':
      return VALID_INDICATE.includes(req.value) ? ['POST', '/v1/indicate', { value: req.value }] : null;
    case 'set_workmode':
      return VALID_WORKMODES.includes(req.mode) ? ['POST', '/v1/workmode', { mode: req.mode }] : null;
    default:
      return undefined;
  }
}

export async function handleCommand(req, context = createContext()) {
  if (!req || typeof req !== 'object' || typeof req.cmd !== 'string') {
    return { ok: false, error: 'bad json' };
  }
  const spec = proxySpec(req);
  if (spec === undefined) return { ok: false, error: 'unknown cmd' };
  if (spec === null) {
    if (req.cmd === 'set_mode') return { ok: false, error: 'invalid mode' };
    if (req.cmd === 'indicate') return { ok: false, error: 'invalid indicate value' };
    return { ok: false, error: 'invalid workmode' };
  }
  const proxied = await daemonRequest(spec[0], spec[1], spec[2], context);
  if (proxied) return proxied;
  return localCommand(req, context);
}

export function createContext(overrides = {}) {
  const env = overrides.env ?? process.env;
  const homeDir = overrides.homeDir ?? os.homedir();
  const identity = overrides.identity ?? loadIdentityContract();
  const stateDir = overrides.stateDir ?? resolveStateDir(identity, homeDir, env);
  const context = {
    env,
    homeDir,
    identity,
    stateDir,
    fetchImpl: overrides.fetchImpl,
    execFileAsync: overrides.execFileAsync,
    daemonTimeoutMs: overrides.daemonTimeoutMs
  };
  context.measurer =
    overrides.measurer ??
    createMeasurer({
      identityContract: identity,
      homeDir,
      stateDir,
      execFileAsync: overrides.measurerExecFileAsync,
      spawnFn: overrides.spawnFn,
      killProcess: overrides.killProcess,
      pidAlive: overrides.pidAlive,
      caffeinateProcessMatches: overrides.caffeinateProcessMatches,
      readDefaults: overrides.readDefaults
    });
  return context;
}

function writeFrame(output, payload) {
  output.write(encodeFrame(payload));
}

export function runNativeHost({
  input = process.stdin,
  output = process.stdout,
  context = createContext()
} = {}) {
  let queue = Promise.resolve();
  const decoder = createFrameDecoder((message) => {
    queue = queue.then(async () => {
      const response = await handleCommand(message, context);
      writeFrame(output, response);
    });
  });
  input.on('data', (chunk) => {
    try {
      decoder.feed(chunk);
    } catch (err) {
      writeFrame(output, { ok: false, error: err?.message || 'invalid native message' });
      input.destroy?.();
    }
  });
  return {
    context,
    get pendingBytes() {
      return decoder.pendingBytes;
    },
    flush() {
      return queue;
    }
  };
}

function printUsage() {
  process.stderr.write(`Usage:
  aside-pulse-host.mjs status
  aside-pulse-host.mjs routines
  aside-pulse-host.mjs workmode [awake|sleep]
  aside-pulse-host.mjs mode aside_awake|agent_working
  aside-pulse-host.mjs indicate on|off|clear

With no command, stdin/stdout use the Native Messaging binary protocol.
`);
}

async function printJsonForCommand(args) {
  const context = createContext();
  let req;
  switch (args[0]) {
    case 'status':
      req = { cmd: 'status' };
      break;
    case 'routines':
      req = { cmd: 'routines' };
      break;
    case 'workmode':
      req = args[1] ? { cmd: 'set_workmode', mode: args[1] } : { cmd: 'status' };
      break;
    case 'mode':
      req = { cmd: 'set_mode', mode: args[1] };
      break;
    case 'indicate':
      req = { cmd: 'indicate', value: args[1] };
      break;
    default:
      printUsage();
      process.exitCode = 1;
      return;
  }
  const result = await handleCommand(req, context);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result?.ok === false) process.exitCode = 1;
}

const isMain =
  typeof process.argv[1] === 'string' &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--native-host') || args[0] === 'host') {
    runNativeHost();
  } else {
    printJsonForCommand(args).catch((err) => {
      process.stderr.write(`${err?.message ?? err}\n`);
      process.exitCode = 1;
    });
  }
}
