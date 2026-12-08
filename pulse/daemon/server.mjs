import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  atomicWriteFileSync,
  ensureStateDir,
  loadOrCreateToken,
  verifyBearerHeader
} from './auth.mjs';
import {
  createMeasurer,
  expandHome,
  loadIdentityContract,
  loadPartsContract,
  VALID_INDICATE,
  VALID_MODES,
  VALID_AWAKE_MODES
} from './measure.mjs';
import { createDarwinNotifyWatcher, postDarwinNotify } from './notify.mjs';
import { createHotspotKeeper } from './hotspot-keeper.mjs';
import { validateSnapshot } from '../contract.mjs';
import { formatScheduleLabel } from '../schedule-label.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const DAEMON_VERSION = '1b';
const execFileP = promisify(execFile);

export const ROUTINES_SQL = `SELECT id, name, prompt, status, project_id, rrule, next_run_at, updated_at
FROM routines
WHERE deleted_at IS NULL AND status IN ('active', 'paused')
ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END,
         CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END,
         next_run_at ASC`;

function formatHHMM(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function isOneOffRoutine(row) {
  const rrule = String(row?.rrule || '');
  return /\bCOUNT=1\b/i.test(rrule);
}

function resolveRoutineChannel(row, workspaceBase) {
  const prompt = String(row?.prompt || '');
  const archiveMatch = /https:\/\/[a-z0-9-]+\.slack\.com\/archives\/(C[A-Z0-9]+)/i.exec(prompt);
  if (archiveMatch) {
    return {
      channelId: archiveMatch[1],
      channelUrl: archiveMatch[0]
    };
  }
  const postMatch = /slack-post\.sh\s+(C[A-Z0-9]+)/.exec(prompt);
  const looseMatch = /\b(C[A-Z0-9]{8,})\b/.exec(prompt);
  const channelId = postMatch?.[1] ?? looseMatch?.[1] ?? null;
  if (!channelId) return { channelId: null, channelUrl: null };
  const base = typeof workspaceBase === 'string' && workspaceBase.length > 0
    ? workspaceBase.replace(/\/+$/, '')
    : null;
  return {
    channelId,
    channelUrl: base ? `${base}/archives/${channelId}` : null
  };
}

export async function readRoutinesSnapshot({
  dbPath,
  execFileAsync = execFileP,
  now = () => new Date(),
  workspaceBase = process.env.ASIDE_SLACK_WORKSPACE_URL ?? null
}) {
  const measuredAt = formatHHMM(now());
  const emptyCounts = { active: 0, regular: 0, oneOff: 0, paused: 0 };
  if (!dbPath || !fs.existsSync(dbPath)) {
    return {
      ok: false,
      error: 'routines db not found',
      measuredAt,
      counts: emptyCounts,
      routines: []
    };
  }
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/sqlite3',
      ['-readonly', '-json', dbPath, ROUTINES_SQL],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }
    );
    const trimmed = String(stdout ?? '').trim();
    const rows = trimmed ? JSON.parse(trimmed) : [];
    if (!Array.isArray(rows)) {
      throw new Error('unexpected sqlite3 json output');
    }
    let active = 0;
    let regular = 0;
    let oneOff = 0;
    let paused = 0;
    const routines = rows.map((r) => {
      const oneOffFlag = isOneOffRoutine(r);
      const status = String(r?.status || 'active');
      if (status === 'active') {
        active += 1;
        if (oneOffFlag) oneOff += 1;
        else regular += 1;
      } else if (status === 'paused') {
        paused += 1;
      }
      const { channelId, channelUrl } = resolveRoutineChannel(r, workspaceBase);
      return {
        id: String(r?.id ?? ''),
        name: String(r?.name ?? ''),
        status,
        projectId: r?.project_id != null ? String(r.project_id) : null,
        isOneOff: oneOffFlag,
        nextRunAt: r?.next_run_at != null ? String(r.next_run_at) : null,
        rrule: r?.rrule != null ? String(r.rrule) : null,
        scheduleLabel: formatScheduleLabel(r?.rrule, r?.next_run_at),
        channelId,
        channelUrl
      };
    });
    return {
      ok: true,
      measuredAt,
      counts: { active, regular, oneOff, paused },
      routines
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || 'failed to read routines',
      measuredAt,
      counts: emptyCounts,
      routines: []
    };
  }
}

async function measuredSnapshot(measurer, options) {
  const snapshot = await measurer.getSnapshot(options);
  const check = validateSnapshot(snapshot);
  if (!check.ok) {
    const details = check.errors.map((error) => `${error.path}: ${error.message}`).join('; ');
    throw Object.assign(new Error(`snapshot failed validateSnapshot: ${details}`), { statusCode: 500 });
  }
  return snapshot;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        const err = new Error('request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        const err = new Error('empty request body');
        err.statusCode = 400;
        reject(err);
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('json body must be an object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('invalid json');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function createDaemonServer(options = {}) {
  const identityContract = options.identityContract ?? loadIdentityContract();
  const partsContract = options.partsContract ?? loadPartsContract();

  const host = options.host ?? identityContract.daemonHost ?? '127.0.0.1';
  if (host !== '127.0.0.1') {
    throw new Error(`aside-pulse daemon must bind to 127.0.0.1 only (got: ${host})`);
  }

  const requestedPort =
    options.port !== undefined
      ? Number(options.port)
      : Number(process.env.ASIDE_PULSE_DAEMON_PORT ?? identityContract.daemonPort ?? 24719);

  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`invalid port: ${requestedPort}`);
  }

  const homeDir = options.homeDir ?? os.homedir();
  const stateDir =
    options.stateDir ??
    process.env.ASIDE_PULSE_STATE_DIR ??
    expandHome(identityContract.stateDir, homeDir);

  ensureStateDir(stateDir);
  const token = loadOrCreateToken(stateDir);
  const daemonMetaPath = path.join(stateDir, 'daemon.json');

  let brightnessChild = null;
  let brightnessRestartTimer = null;
  let brightnessRestartDelayMs = 2000;
  let brightnessStartedAt = 0;

  const isBrightnessSupervised = () =>
    Boolean(
      brightnessChild &&
      !brightnessChild.killed &&
      brightnessChild.exitCode === null &&
      pidIsAlive(brightnessChild.pid)
    );

  const measurer =
    options.measurer ??
    createMeasurer({
      identityContract,
      partsContract,
      homeDir,
      stateDir,
      awakeCommand: options.awakeCommand,
      execFileAsync: options.execFileAsync,
      spawnFn: options.spawnFn,
      killProcess: options.killProcess,
      pidAlive: options.pidAlive,
      caffeinateProcessMatches: options.caffeinateProcessMatches,
      now: options.now,
      externalCacheTtlMs: options.externalCacheTtlMs,
      readDefaults: options.readDefaults,
      sessionDirs: options.sessionDirs,
      sessionsReader: options.sessionsReader,
      measureOffline: options.measureOffline,
      offline: options.offline,
      measureHotspot: options.measureHotspot,
      hotspot: options.hotspot,
      hotspotAction: options.hotspotAction,
      measurePowerInfo: options.measurePowerInfo,
      powerInfo: options.powerInfo,
      measureDisplaySleepMinutes: options.measureDisplaySleepMinutes,
      displaySleepMinutes: options.displaySleepMinutes,
      dimDisplay: options.dimDisplay,
      undimDisplay: options.undimDisplay,
      isBrightnessSupervised,
      helperPath: options.helperPath,
      prefsPath: options.prefsPath
    });

  const keepaliveMs = options.keepaliveMs ?? 25_000;
  const disableNotifyWatch = options.disableNotifyWatch;
  const disableNotifyPost = options.disableNotifyPost;
  const daemonDir = path.dirname(fileURLToPath(import.meta.url));
  const extDir =
    options.extDir ??
    process.env.ASIDE_PULSE_EXT_DIR ??
    path.resolve(daemonDir, '..', '..', 'panel', 'extension');
  const helperPath =
    options.helperPath ??
    process.env.ASIDE_PULSE_MACOS_HELPER ??
    path.join(stateDir, 'pulse-macos');
  const panelStatePath = path.join(stateDir, 'panel-state.json');
  const panelPidPath = path.join(stateDir, 'panel.pid');

  const disableBrightnessWatch =
    options.disableBrightnessWatch ??
    process.env.ASIDE_PULSE_DISABLE_BRIGHTNESS_WATCH === '1';

  const disablePanelWarm =
    options.disablePanelWarm ??
    process.env.ASIDE_PULSE_DISABLE_PANEL_WARM === '1';

  const disableHotspotKeeper =
    options.disableHotspotKeeper ??
    process.env.ASIDE_PULSE_DISABLE_HOTSPOT_KEEPER === '1';

  const enableHotspotKeeper =
    options.enableHotspotKeeper === true ||
    (!disableHotspotKeeper &&
      !options.execFileAsync &&
      process.platform === 'darwin' &&
      fs.existsSync(helperPath));

  const hotspotKeeper = enableHotspotKeeper
    ? createHotspotKeeper({
        getSnapshot: (snapOpts) => measuredSnapshot(measurer, snapOpts),
        invalidateCache: () => {
          invalidatePanelPollCache();
          measurer.invalidateCache();
        },
        joinHotspot: (joinOpts) => measurer.hotspotJoin(joinOpts),
        onReconnected: async () => {
          const snapshot = await measuredSnapshot(measurer);
          panelPollCache = { at: Date.now(), snapshot };
          broadcastSnapshot(snapshot);
        },
        probeInternet: options.probeInternet,
        now: options.now ? () => options.now().getTime() : undefined,
        onlineIntervalMs: options.hotspotKeeperOnlineIntervalMs,
        confirmIntervalMs: options.hotspotKeeperConfirmIntervalMs,
        postReconnectGraceMs: options.hotspotKeeperPostReconnectGraceMs,
        retryBackoffMs: options.hotspotKeeperRetryBackoffMs,
        confirmFailures: options.hotspotKeeperConfirmFailures,
        log:
          options.hotspotKeeperLog ??
          ((entry) => {
            try {
              process.stdout.write(`${JSON.stringify({ ...entry, at: new Date().toISOString() })}\n`);
            } catch {
            }
          })
      })
    : null;

  function startBrightnessWatcher() {
    if (closed || disableBrightnessWatch || process.platform !== 'darwin') return;
    if (!fs.existsSync(helperPath)) return;
    if (isBrightnessSupervised()) return;
    try {
      const child = spawn(
        helperPath,
        ['brightness-watch', stateDir, '--parent-pid', String(process.pid)],
        { stdio: 'ignore' }
      );
      brightnessChild = child;
      brightnessStartedAt = Date.now();
      child.on('exit', () => {
        if (brightnessChild === child) brightnessChild = null;
        if (!closed && !brightnessRestartTimer) {
          const livedMs = Date.now() - brightnessStartedAt;
          const delay = livedMs >= 10_000 ? 2000 : brightnessRestartDelayMs;
          brightnessRestartDelayMs = Math.min(delay * 2, 30_000);
          brightnessRestartTimer = setTimeout(() => {
            brightnessRestartTimer = null;
            startBrightnessWatcher();
          }, delay);
          brightnessRestartTimer.unref?.();
        }
      });
      child.on('error', () => {
        if (brightnessChild === child) brightnessChild = null;
      });
      child.unref?.();
    } catch {
      brightnessChild = null;
    }
  }

  function stopBrightnessWatcher() {
    if (brightnessRestartTimer) {
      clearTimeout(brightnessRestartTimer);
      brightnessRestartTimer = null;
    }
    if (brightnessChild) {
      try {
        brightnessChild.kill('SIGTERM');
      } catch {
      }
      brightnessChild = null;
    }
    const watchPidPath = path.join(stateDir, 'brightness-watch.pid');
    try {
      const pid = Number(fs.readFileSync(watchPidPath, 'utf8').trim());
      if (pidIsAlive(pid)) process.kill(pid, 'SIGTERM');
    } catch {
    }
  }

  const sseClients = new Set();
  let keepaliveTimer = null;
  let notifyWatcher = null;
  let notifyDebounceTimer = null;
  let panelChild = null;
  let panelRestartTimer = null;
  let panelRestartDelayMs = 2000;
  let panelStartedAt = 0;
  let pendingOpenUrl = null;
  let panelPollCache = null;
  const panelPollCacheTtlMs = options.panelPollCacheTtlMs ?? 2000;
  let startedAtMs = Date.now();
  let actualPort = requestedPort;
  let started = false;
  let closed = false;

  function invalidatePanelPollCache() {
    panelPollCache = null;
  }

  function ensureKeepaliveTimer() {
    if (closed || keepaliveTimer || sseClients.size === 0) return;
    keepaliveTimer = setInterval(() => {
      for (const res of Array.from(sseClients)) {
        if (res.writableEnded || res.destroyed) {
          sseClients.delete(res);
          continue;
        }
        try {
          res.write(': keepalive\n\n');
        } catch {
          sseClients.delete(res);
        }
      }
      if (sseClients.size === 0) stopKeepaliveTimer();
    }, keepaliveMs);
    keepaliveTimer.unref?.();
  }

  function stopKeepaliveTimer() {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  }

  function pidIsAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  function readPanelState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(panelStatePath, 'utf8'));
      const pid = Number(parsed?.pid);
      if (!pidIsAlive(pid)) return { open: false, pid: null, seq: 0 };
      const seq = Number.isInteger(parsed?.seq) ? parsed.seq : 0;
      return { open: parsed?.open === true, pid, seq };
    } catch {
      return { open: false, pid: null, seq: 0 };
    }
  }

  function isOwnPanelAlive() {
    return Boolean(
      panelChild &&
      !panelChild.killed &&
      panelChild.exitCode === null &&
      pidIsAlive(panelChild.pid)
    );
  }

  function readPanelPidFile() {
    try {
      const pid = Number(fs.readFileSync(panelPidPath, 'utf8').trim());
      if (pidIsAlive(pid)) return pid;
    } catch {
    }
    return null;
  }

  function readPanelPid() {
    if (isOwnPanelAlive()) return panelChild.pid;
    return readPanelPidFile();
  }

  function canUseNativePanel() {
    return (
      process.platform === 'darwin' &&
      fs.existsSync(helperPath) &&
      fs.existsSync(path.join(extDir, 'popup.html'))
    );
  }

  function spawnNativePanel(showImmediately) {
    const args = ['panel', extDir, stateDir, '--parent-pid', String(process.pid)];
    if (showImmediately) args.push('--show');
    const child = spawn(helperPath, args, { stdio: 'ignore' });
    panelChild = child;
    panelStartedAt = Date.now();
    child.on('exit', () => {
      if (panelChild === child) panelChild = null;
      if (!closed && !disablePanelWarm && !panelRestartTimer) {
        const livedMs = Date.now() - panelStartedAt;
        const delay = livedMs >= 10_000 ? 2000 : panelRestartDelayMs;
        panelRestartDelayMs = Math.min(delay * 2, 30_000);
        panelRestartTimer = setTimeout(() => {
          panelRestartTimer = null;
          warmNativePanel();
        }, delay);
        panelRestartTimer.unref?.();
      }
    });
    child.on('error', () => {
      if (panelChild === child) panelChild = null;
    });
    child.unref?.();
    return child;
  }

  function warmNativePanel() {
    if (closed || disablePanelWarm || !canUseNativePanel()) return;
    if (isOwnPanelAlive()) return;
    const stalePid = readPanelPidFile();
    if (stalePid) {
      try {
        process.kill(stalePid, 'SIGTERM');
      } catch {
      }
    }
    try {
      spawnNativePanel(false);
    } catch {
      panelChild = null;
    }
  }

  async function waitForPanelChange(before, timeoutMs = 180) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
      const cur = readPanelState();
      if (cur.open !== before.open || (cur.seq > 0 && cur.seq !== before.seq)) {
        return cur.open;
      }
    }
    return readPanelState().open;
  }

  async function toggleNativePanel() {
    if (!canUseNativePanel()) {
      return { ok: true, supported: false, open: false, reason: 'unsupported' };
    }
    const existingPid = readPanelPid();
    if (existingPid) {
      const before = readPanelState();
      try {
        process.kill(existingPid, 'SIGUSR1');
        const open = await waitForPanelChange(before, 180);
        return { ok: true, supported: true, open };
      } catch {
      }
    }
    try {
      spawnNativePanel(true);
      const open = await waitForPanelChange({ open: false, seq: 0 }, 400);
      return { ok: true, supported: true, open: open || true };
    } catch (err) {
      return { ok: false, supported: false, error: err?.message || 'panel launch failed' };
    }
  }

  function writeSseEvent(res, eventName, dataObj) {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }

  function broadcastSnapshot(snapshot) {
    for (const res of Array.from(sseClients)) {
      writeSseEvent(res, 'snapshot', snapshot);
    }
  }

  function scheduleNotifyBroadcast() {
    invalidatePanelPollCache();
    measurer.invalidateCache();
    if (closed || sseClients.size === 0) return;
    if (notifyDebounceTimer) clearTimeout(notifyDebounceTimer);
    notifyDebounceTimer = setTimeout(async () => {
      notifyDebounceTimer = null;
      if (closed || sseClients.size === 0) return;
      try {
        measurer.invalidateCache();
        const snapshot = await measuredSnapshot(measurer);
        broadcastSnapshot(snapshot);
      } catch {
      }
    }, 50);
    notifyDebounceTimer.unref?.();
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://${host}:${actualPort || 80}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        displayName: identityContract.displayName,
        signalLayer: identityContract.signalLayer,
        pid: process.pid,
        port: actualPort,
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000)
      });
    }

    if (pathname.startsWith('/v1/')) {
      if (!verifyBearerHeader(req.headers.authorization, token)) {
        return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      }
    }

    if (method === 'GET' && pathname === '/v1/snapshot') {
      const lite = url.searchParams.get('lite') === '1';
      const includeHotspotRefresh = !lite && url.searchParams.get('hotspot') === '1';
      const snapshot = await measuredSnapshot(measurer, { includeHotspotRefresh });
      panelPollCache = { at: Date.now(), snapshot };
      return sendJson(res, 200, snapshot);
    }

    if (method === 'GET' && pathname === '/v1/parts') {
      const snapshot = await measuredSnapshot(measurer);
      return sendJson(res, 200, { ok: true, parts: snapshot.parts });
    }

    if (method === 'GET' && pathname === '/v1/routines') {
      const configuredDb = expandHome(identityContract.routinesDbPath, homeDir);
      const dbPath =
        options.routinesDbPath ??
        process.env.ASIDE_PULSE_ROUTINES_DB ??
        configuredDb ??
        path.join(homeDir, '.aside', 'u', '0', 'state.db');
      const payload = await readRoutinesSnapshot({
        dbPath,
        execFileAsync: options.execFileAsync ?? execFileP,
        now: options.now,
        workspaceBase: options.slackWorkspaceBase ?? process.env.ASIDE_SLACK_WORKSPACE_URL ?? null
      });
      return sendJson(res, 200, payload);
    }

    if (method === 'GET' && pathname === '/v1/prefs') {
      return sendJson(res, 200, { ok: true, prefs: measurer.loadPrefs() });
    }

    if (method === 'POST' && pathname === '/v1/prefs') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
      try {
        const prefs = measurer.writePrefs(body);
        invalidatePanelPollCache();
        return sendJson(res, 200, { ok: true, prefs });
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message || 'invalid prefs' });
      }
    }

    if (method === 'POST' && pathname === '/v1/panel/toggle') {
      const result = await toggleNativePanel();
      return sendJson(res, 200, result);
    }

    if (method === 'GET' && pathname === '/v1/panel/poll') {
      const state = readPanelState();
      const openUrl = pendingOpenUrl;
      pendingOpenUrl = null;
      const nowMs = Date.now();
      let snapshot;
      if (panelPollCache && nowMs - panelPollCache.at < panelPollCacheTtlMs) {
        snapshot = panelPollCache.snapshot;
      } else {
        snapshot = await measuredSnapshot(measurer, { includeHotspotRefresh: false });
        panelPollCache = { at: nowMs, snapshot };
      }
      return sendJson(res, 200, { ok: true, open: state.open, openUrl, snapshot });
    }

    if (method === 'POST' && pathname === '/v1/panel/open-url') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
      const targetUrl = typeof body.url === 'string' ? body.url.trim() : '';
      if (!/^(chrome-extension|https?):\/\//i.test(targetUrl)) {
        return sendJson(res, 400, { ok: false, error: 'invalid url' });
      }
      pendingOpenUrl = targetUrl;
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && (pathname === '/v1/hotspot/join' || pathname === '/v1/hotspot/disconnect')) {
      try {
        if (pathname.endsWith('/join')) {
          await measurer.hotspotJoin();
          hotspotKeeper?.markUserJoined();
        } else {
          hotspotKeeper?.markUserDisconnected();
          await measurer.hotspotDisconnect();
        }
      } catch (err) {
        return sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'hotspot action failed' });
      }
      const snapshot = await measuredSnapshot(measurer);
      panelPollCache = { at: Date.now(), snapshot };
      broadcastSnapshot(snapshot);
      return sendJson(res, 200, snapshot);
    }

    if (method === 'GET' && pathname === '/v1/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders?.();
      sseClients.add(res);
      ensureKeepaliveTimer();

      const cleanup = () => {
        sseClients.delete(res);
        if (sseClients.size === 0) stopKeepaliveTimer();
        req.off('close', cleanup);
        res.off('close', cleanup);
        res.off('error', cleanup);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);

      try {
        const snapshot = await measuredSnapshot(measurer);
        if (sseClients.has(res)) {
          writeSseEvent(res, 'snapshot', snapshot);
        }
      } catch {
        cleanup();
        if (!res.writableEnded) res.end();
      }
      return;
    }

    if (method === 'POST' && pathname === '/v1/mode') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
      if (!VALID_MODES.includes(body.mode)) {
        return sendJson(res, 400, {
          ok: false,
          error: `invalid mode: expected one of ${VALID_MODES.join(', ')}`
        });
      }
      const prev = measurer.loadModeState();
      measurer.writeModeState({ mode: body.mode, override: prev.override });
      await postDarwinNotify(identityContract.notifyKey, {
        disabled: disableNotifyPost,
        execFileAsync: options.notifyExecFileAsync
      });
      const snapshot = await measuredSnapshot(measurer);
      panelPollCache = { at: Date.now(), snapshot };
      broadcastSnapshot(snapshot);
      return sendJson(res, 200, snapshot);
    }

    if (method === 'POST' && pathname === '/v1/indicate') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
      if (!VALID_INDICATE.includes(body.value)) {
        return sendJson(res, 400, {
          ok: false,
          error: `invalid indicate value: expected one of ${VALID_INDICATE.join(', ')}`
        });
      }
      const prev = measurer.loadModeState();
      const override = body.value === 'on' ? true : body.value === 'off' ? false : null;
      measurer.writeModeState({ mode: prev.mode, override });
      await postDarwinNotify(identityContract.notifyKey, {
        disabled: disableNotifyPost,
        execFileAsync: options.notifyExecFileAsync
      });
      const snapshot = await measuredSnapshot(measurer);
      panelPollCache = { at: Date.now(), snapshot };
      broadcastSnapshot(snapshot);
      return sendJson(res, 200, snapshot);
    }

    if (method === 'POST' && pathname === '/v1/awake') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      }
      if (!VALID_AWAKE_MODES.includes(body.mode)) {
        return sendJson(res, 400, {
          ok: false,
          error: `invalid awake: expected one of ${VALID_AWAKE_MODES.join(', ')}`
        });
      }
      try {
        await measurer.setAwake(body.mode);
      } catch (err) {
        return sendJson(res, err.statusCode || 500, {
          ok: false,
          error: err.message || 'awake command failed'
        });
      }
      await postDarwinNotify(identityContract.awakeNotifyKey, {
        disabled: disableNotifyPost,
        execFileAsync: options.notifyExecFileAsync
      });
      const snapshot = await measuredSnapshot(measurer);
      panelPollCache = { at: Date.now(), snapshot };
      broadcastSnapshot(snapshot);
      return sendJson(res, 200, snapshot);
    }

    return sendJson(res, 404, { ok: false, error: 'not_found' });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err?.message || 'internal_error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  async function start() {
    if (started) {
      return { host, port: actualPort, token, stateDir };
    }
    started = true;
    closed = false;
    startedAtMs = Date.now();

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(requestedPort, host);
    });

    const addr = server.address();
    actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

    atomicWriteFileSync(
      daemonMetaPath,
      `${JSON.stringify(
        {
          host,
          port: actualPort,
          pid: process.pid,
          version: DAEMON_VERSION,
          startedAt: new Date(startedAtMs).toISOString()
        },
        null,
        2
      )}\n`,
      0o600
    );

    notifyWatcher = createDarwinNotifyWatcher(
      [identityContract.notifyKey, identityContract.awakeNotifyKey],
      () => scheduleNotifyBroadcast(),
      { disabled: disableNotifyWatch, spawnFn: options.notifySpawnFn }
    );

    startBrightnessWatcher();
    warmNativePanel();
    hotspotKeeper?.start();

    return { host, port: actualPort, token, stateDir };
  }

  async function close() {
    if (closed) return;
    closed = true;

    hotspotKeeper?.stop();

    if (notifyDebounceTimer) {
      clearTimeout(notifyDebounceTimer);
      notifyDebounceTimer = null;
    }
    stopKeepaliveTimer();
    if (notifyWatcher) {
      notifyWatcher.close();
      notifyWatcher = null;
    }
    stopBrightnessWatcher();
    if (panelRestartTimer) {
      clearTimeout(panelRestartTimer);
      panelRestartTimer = null;
    }
    const ownPid = isOwnPanelAlive() ? panelChild.pid : null;
    if (ownPid) {
      try {
        process.kill(ownPid, 'SIGTERM');
      } catch {
      }
    }
    const filePid = readPanelPidFile();
    if (filePid && filePid !== ownPid) {
      try {
        process.kill(filePid, 'SIGTERM');
      } catch {
      }
    }
    panelChild = null;

    for (const res of Array.from(sseClients)) {
      try {
        res.end();
      } catch {
      }
    }
    sseClients.clear();

    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }

    try {
      fs.rmSync(daemonMetaPath, { force: true });
    } catch {
    }
  }

  return {
    server,
    host,
    get port() {
      return actualPort;
    },
    token,
    stateDir,
    daemonMetaPath,
    get sseClientCount() {
      return sseClients.size;
    },
    start,
    close
  };
}

const isMain =
  typeof process.argv[1] === 'string' &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isMain) {
  const daemon = createDaemonServer();
  let shuttingDown = false;

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await daemon.close();
    } finally {
      process.exit(signal === 'SIGTERM' || signal === 'SIGINT' ? 0 : 1);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  daemon
    .start()
    .then(({ host, port, stateDir }) => {
      process.stdout.write(
        JSON.stringify({
          ok: true,
          event: 'listening',
          host,
          port,
          pid: process.pid,
          stateDir
        }) + '\n'
      );
    })
    .catch((err) => {
      process.stderr.write(`aside-pulse daemon failed to start: ${err?.message ?? err}\n`);
      process.exit(1);
    });
}
