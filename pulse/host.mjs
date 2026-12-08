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
  VALID_AWAKE_MODES
} from './daemon/measure.mjs';
import { readRoutinesSnapshot } from './daemon/server.mjs';
import { isStale } from './contract.mjs';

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
  const defaultTimeout = endpointPath.startsWith('/v1/hotspot/') ? 30_000 : 1500;
  const timer = setTimeout(() => controller.abort(), context.daemonTimeoutMs ?? defaultTimeout);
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

async function localSnapshot(context, opts = {}) {
  return context.measurer.getSnapshot({ daemonRunning: false, ...opts });
}

async function localCommand(req, context) {
  const measurer = context.measurer;
  switch (req.cmd) {
    case 'status':
      return localSnapshot(context, { includeHotspotRefresh: req.hotspot === true });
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
    case 'set_awake': {
      if (!VALID_AWAKE_MODES.includes(req.mode)) return { ok: false, error: 'invalid awake' };
      try {
        await measurer.setAwake(req.mode);
      } catch (err) {
        return { ok: false, error: err?.message || 'awake command failed' };
      }
      return localSnapshot(context);
    }
    case 'get_prefs':
      return { ok: true, prefs: measurer.loadPrefs() };
    case 'set_prefs': {
      try {
        return { ok: true, prefs: measurer.writePrefs(req.prefs && typeof req.prefs === 'object' ? req.prefs : req) };
      } catch (err) {
        return { ok: false, error: err?.message || 'invalid prefs' };
      }
    }
    case 'hotspot_join':
    case 'hotspot_disconnect': {
      try {
        if (req.cmd === 'hotspot_join') await measurer.hotspotJoin();
        else await measurer.hotspotDisconnect();
      } catch (err) {
        return { ok: false, error: err?.message || 'hotspot action failed' };
      }
      return localSnapshot(context);
    }
    case 'toggle_panel':
      return { ok: true, supported: false, open: false, reason: 'daemon_down' };
    case 'panel_poll':
      return { ok: true, open: false };
    default:
      return { ok: false, error: 'unknown cmd' };
  }
}

function proxySpec(req) {
  switch (req?.cmd) {
    case 'status':
      return [
        'GET',
        req.lite === true ? '/v1/snapshot?lite=1' : req.hotspot === true ? '/v1/snapshot?hotspot=1' : '/v1/snapshot',
        null
      ];
    case 'routines':
      return ['GET', '/v1/routines', null];
    case 'set_mode':
      return VALID_MODES.includes(req.mode) ? ['POST', '/v1/mode', { mode: req.mode }] : null;
    case 'indicate':
      return VALID_INDICATE.includes(req.value) ? ['POST', '/v1/indicate', { value: req.value }] : null;
    case 'set_awake':
      return VALID_AWAKE_MODES.includes(req.mode) ? ['POST', '/v1/awake', { mode: req.mode }] : null;
    case 'get_prefs':
      return ['GET', '/v1/prefs', null];
    case 'set_prefs':
      return ['POST', '/v1/prefs', req.prefs && typeof req.prefs === 'object' ? req.prefs : req];
    case 'hotspot_join':
      return ['POST', '/v1/hotspot/join', {}];
    case 'hotspot_disconnect':
      return ['POST', '/v1/hotspot/disconnect', {}];
    case 'toggle_panel':
      return ['POST', '/v1/panel/toggle', {}];
    case 'panel_poll':
      return ['GET', '/v1/panel/poll', null];
    default:
      return undefined;
  }
}

export function applyStaleRead(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return snapshot;
  if (!isStale(snapshot)) return snapshot;
  const options = Array.isArray(snapshot.options)
    ? snapshot.options.map((option) => ({ ...option, lit: false }))
    : snapshot.options;
  return { ...snapshot, lit: false, options };
}

function isSnapshotLike(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && typeof value.mode === 'string' && Array.isArray(value.options);
}

function withStaleRead(value) {
  return isSnapshotLike(value) ? applyStaleRead(value) : value;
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
    return { ok: false, error: 'invalid awake' };
  }
  const proxied = await daemonRequest(spec[0], spec[1], spec[2], context);
  if (proxied) return withStaleRead(proxied);
  return withStaleRead(await localCommand(req, context));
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
      readDefaults: overrides.readDefaults,
      measureOffline: overrides.measureOffline,
      offline: overrides.offline,
      measureHotspot: overrides.measureHotspot,
      hotspot: overrides.hotspot,
      hotspotAction: overrides.hotspotAction,
      measurePowerInfo: overrides.measurePowerInfo,
      powerInfo: overrides.powerInfo,
      measureDisplaySleepMinutes: overrides.measureDisplaySleepMinutes,
      displaySleepMinutes: overrides.displaySleepMinutes,
      dimDisplay: overrides.dimDisplay,
      undimDisplay: overrides.undimDisplay,
      helperPath: overrides.helperPath,
      prefsPath: overrides.prefsPath
    });
  return context;
}

function writeFrame(output, payload) {
  if (!output || output.destroyed || output.writableEnded) return;
  output.write(encodeFrame(payload));
}

export function runNativeHost({
  input = process.stdin,
  output = process.stdout,
  context = createContext()
} = {}) {
  let queue = Promise.resolve();
  const inFlight = new Set();

  if (output === process.stdout) {
    output.on('error', (err) => {
      if (err?.code === 'EPIPE') input.destroy?.();
    });
  }

  async function safeHandle(message) {
    try {
      return await handleCommand(message, context);
    } catch (err) {
      return { ok: false, error: err?.message || 'native command failed' };
    }
  }

  const decoder = createFrameDecoder((message) => {
    const hasId =
      message && typeof message === 'object' && Object.prototype.hasOwnProperty.call(message, '_id');
    if (hasId) {
      const reqId = message._id;
      const task = (async () => {
        const response = await safeHandle(message);
        const framed =
          response && typeof response === 'object' && !Array.isArray(response)
            ? { ...response, _id: reqId }
            : { ok: false, error: 'invalid response', _id: reqId };
        writeFrame(output, framed);
      })().finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
      return;
    }
    queue = queue.then(async () => {
      const response = await safeHandle(message);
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
      return Promise.all([queue, ...Array.from(inFlight)]).then(() => {});
    }
  };
}

function printUsage() {
  process.stderr.write(`Usage:
  host.mjs status
  host.mjs routines
  host.mjs awake [awake|sleep]
  host.mjs prefs
  host.mjs hotspot join|disconnect
  host.mjs mode aside_awake|agent_working
  host.mjs indicate on|off|clear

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
    case 'awake':
      req = args[1] ? { cmd: 'set_awake', mode: args[1] } : { cmd: 'status' };
      break;
    case 'prefs':
      req = { cmd: 'get_prefs' };
      break;
    case 'hotspot':
      req = args[1] === 'join' ? { cmd: 'hotspot_join' } : args[1] === 'disconnect' ? { cmd: 'hotspot_disconnect' } : null;
      if (!req) {
        printUsage();
        process.exitCode = 1;
        return;
      }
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
  const isNativeHost =
    args.length === 0 ||
    args.includes('--native-host') ||
    args[0] === 'host' ||
    args.some((arg) => arg.startsWith('chrome-extension://') || arg.startsWith('moz-extension://'));
  if (isNativeHost) {
    runNativeHost();
  } else {
    printJsonForCommand(args).catch((err) => {
      process.stderr.write(`${err?.message ?? err}\n`);
      process.exitCode = 1;
    });
  }
}
