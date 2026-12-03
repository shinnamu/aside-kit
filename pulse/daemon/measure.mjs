import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWriteFileSync, ensureStateDir } from './auth.mjs';
import { createBatteryControlReader } from './battery-control.mjs';
import { createNetworkRouteReader } from './network-route.mjs';
import { createSessions, sessionDirsFromEnv } from './sessions.mjs';

const defaultExecFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTRACTS_DIR = path.resolve(__dirname, '..', 'contract');

export const VALID_MODES = Object.freeze(['aside_awake', 'agent_working']);
export const VALID_INDICATE = Object.freeze(['on', 'off', 'clear']);
export const VALID_AWAKE_MODES = Object.freeze(['awake', 'sleep']);

export function parsePmsetBatt(stdout) {
  const text = String(stdout ?? '');
  let source = 'unknown';
  if (/AC Power/i.test(text)) source = 'ac';
  else if (/Battery Power/i.test(text)) source = 'battery';
  else if (/UPS Power/i.test(text)) source = 'ups';

  const pctMatch = /(\d{1,3})%/.exec(text);
  const percent = pctMatch ? Math.min(100, Math.max(0, Number(pctMatch[1]))) : null;

  let state = null;
  if (/\bdischarging\b/i.test(text)) state = 'discharging';
  else if (/\bnot charging\b/i.test(text)) state = 'not charging';
  else if (/\bfinishing charge\b/i.test(text)) state = 'finishing charge';
  else if (/\bcharging\b/i.test(text)) state = 'charging';
  else if (/\bcharged\b/i.test(text)) state = 'charged';
  else if (/\bAC attached\b/i.test(text)) state = 'not charging';

  const remMatch = /(\d+:\d{2})\s+remaining/i.exec(text);
  const remaining = remMatch ? remMatch[1] : null;

  return { source, percent, state, remaining };
}

export const DEFAULT_PREFS = Object.freeze({ lowBattery: 20, routineLimit: 3, showHotspot: true });

export function validatePrefs(value) {
  const errors = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: ['prefs must be an object'] };
  }
  if (![0, 10, 20, 30].includes(value.lowBattery)) errors.push('lowBattery must be one of 0, 10, 20, 30');
  if (![1, 3, 5, 10].includes(value.routineLimit)) errors.push('routineLimit must be one of 1, 3, 5, 10');
  if (typeof value.showHotspot !== 'boolean') errors.push('showHotspot must be a boolean');
  return { ok: errors.length === 0, errors };
}

export function evaluateBatteryAutoSleep({ awake, powerSource, batteryPct, lowBattery }) {
  if (powerSource === 'ac') return { lowBatteryWarning: false, autoSleep: false };
  if (!awake || powerSource !== 'battery' || typeof batteryPct !== 'number') {
    return { lowBatteryWarning: false, autoSleep: false };
  }
  if (lowBattery === 0) {
    return { lowBatteryWarning: batteryPct <= 5, autoSleep: false };
  }
  return {
    lowBatteryWarning: batteryPct <= lowBattery + 5,
    autoSleep: batteryPct <= lowBattery
  };
}

export function expandHome(filePath, homeDir = os.homedir()) {
  if (!filePath) return filePath;
  if (filePath === '~') return homeDir;
  if (filePath.startsWith('~/')) return path.join(homeDir, filePath.slice(2));
  return filePath;
}

export function loadIdentityContract() {
  return JSON.parse(fs.readFileSync(path.join(CONTRACTS_DIR, 'identity.json'), 'utf8'));
}

export function loadPartsContract() {
  return JSON.parse(fs.readFileSync(path.join(CONTRACTS_DIR, 'parts.json'), 'utf8'));
}

function formatHHMM(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function invalidError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function createMeasurer(options = {}) {
  const identityContract = options.identityContract ?? loadIdentityContract();
  const partsContract = options.partsContract ?? loadPartsContract();
  const homeDir = options.homeDir ?? os.homedir();
  const stateDir =
    options.stateDir ??
    process.env.ASIDE_PULSE_STATE_DIR ??
    expandHome(identityContract.stateDir, homeDir);
  const awakeCommand =
    options.awakeCommand !== undefined
      ? options.awakeCommand
      : process.env.ASIDE_AWAKE_CMD ?? null;
  const execFileAsync = options.execFileAsync ?? defaultExecFileAsync;
  const spawnFn = options.spawnFn ?? spawn;
  const killProcess = options.killProcess ?? ((pid, signal) => process.kill(pid, signal));
  const pidAlive =
    options.pidAlive ??
    ((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  const caffeinateProcessMatches =
    options.caffeinateProcessMatches ??
    (async (pid) => {
      const res = await runCmd('/bin/ps', ['-p', String(pid), '-o', 'args='], 1000);
      if (!res.ok) return null;
      return res.stdout.includes('caffeinate') && /(?:^|\s)-[a-z]*d[a-z]*(?:\s|$)/.test(res.stdout);
    });
  const now = options.now ?? (() => new Date());
  const sessionsReader = options.sessionsReader ?? createSessions({
    dirs: options.sessionDirs ?? sessionDirsFromEnv(),
    now: () => now().getTime()
  });
  const externalCacheTtlMs = options.externalCacheTtlMs ?? 5000;
  const hotspotCacheTtlMs = options.hotspotCacheTtlMs ?? 30_000;
  const batteryControlCacheTtlMs = options.batteryControlCacheTtlMs ?? 15_000;
  const networkRouteCacheTtlMs = options.networkRouteCacheTtlMs ?? 10_000;
  const hasCustomExec = typeof options.execFileAsync === 'function';
  const hasCustomCaffeinateMatcher = typeof options.caffeinateProcessMatches === 'function';

  const modePath = path.join(stateDir, 'mode.json');
  const caffeinatePidPath = path.join(stateDir, 'caffeinate.pid');
  const requestedAwakePath = path.join(stateDir, 'awake.json');
  const prefsPath = options.prefsPath ?? path.join(stateDir, 'prefs.json');
  const helperPath = options.helperPath ?? path.join(stateDir, 'pulse-macos');
  const dimmedPath =
    options.dimmedStatePath ??
    process.env.ASIDE_PULSE_DIMMED_PATH ??
    path.join(stateDir, 'dimmed.json');

  let defaultsCache = null;
  let offlineCache = null;
  let hotspotCache = null;
  let hotspotRefresh = null;
  let batteryControlCache = null;
  let batteryControlReader = null;
  let networkRouteCache = null;
  let networkRouteReader = null;
  let caffeinateVerifyCache = null;
  let ownedCaffeinatePid = null;
  let asidePidCache = null;
  let awakeQueue = Promise.resolve();

  async function runCmd(bin, args, timeout = 1500) {
    try {
      const res = await execFileAsync(bin, args, {
        timeout,
        maxBuffer: 256 * 1024
      });
      return { ok: true, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
    } catch (err) {
      return {
        ok: false,
        code: err?.code,
        stdout: String(err?.stdout ?? ''),
        stderr: String(err?.stderr ?? ''),
        error: err?.message ?? String(err)
      };
    }
  }

  async function pgrepFirstPid(args) {
    const res = await runCmd('/usr/bin/pgrep', ['-a', ...args], 1500);
    if (!res.ok) return null;
    const trimmed = res.stdout.trim();
    if (!trimmed) return null;
    const match = /^(\d+)\b/.exec(trimmed);
    return match ? Number(match[1]) : 1;
  }

  function loadModeState() {
    try {
      const raw = fs.readFileSync(modePath, 'utf8');
      const parsed = JSON.parse(raw);
      const mode = VALID_MODES.includes(parsed?.mode) ? parsed.mode : 'aside_awake';
      const override = typeof parsed?.override === 'boolean' ? parsed.override : null;
      return {
        mode,
        override,
        updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null
      };
    } catch {
      return { mode: 'aside_awake', override: null, updatedAt: null };
    }
  }

  function writeModeState({ mode, override }) {
    ensureStateDir(stateDir);
    const payload = {
      mode: VALID_MODES.includes(mode) ? mode : 'aside_awake',
      override: typeof override === 'boolean' ? override : null,
      updatedAt: now().toISOString()
    };
    atomicWriteFileSync(modePath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
    return payload;
  }

  function readRequestedAwake() {
    try {
      const parsed = JSON.parse(fs.readFileSync(requestedAwakePath, 'utf8'));
      return VALID_AWAKE_MODES.includes(parsed?.mode) ? parsed.mode : null;
    } catch {
      return null;
    }
  }

  function writeRequestedAwake(mode) {
    ensureStateDir(stateDir);
    atomicWriteFileSync(
      requestedAwakePath,
      `${JSON.stringify({ mode, updatedAt: now().toISOString() }, null, 2)}\n`,
      0o600
    );
  }

  function loadPrefs() {
    try {
      const parsed = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      const candidate = {
        lowBattery: parsed?.lowBattery,
        routineLimit: parsed?.routineLimit,
        showHotspot: parsed?.showHotspot
      };
      if (validatePrefs(candidate).ok) return candidate;
    } catch {
    }
    return { ...DEFAULT_PREFS };
  }

  function writePrefs(patch) {
    const current = loadPrefs();
    const next = { ...current };
    for (const key of ['lowBattery', 'routineLimit', 'showHotspot']) {
      if (patch && Object.hasOwn(patch, key)) next[key] = patch[key];
    }
    const check = validatePrefs(next);
    if (!check.ok) throw invalidError(`invalid prefs: ${check.errors.join('; ')}`, 400);
    ensureStateDir(stateDir);
    atomicWriteFileSync(prefsPath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
    invalidateCache();
    return next;
  }

  function normalizeHotspot(value) {
    const state = ['none', 'ready', 'waking', 'connected'].includes(value?.state) ? value.state : 'none';
    const name = typeof value?.name === 'string' && value.name.length > 0 ? value.name : null;
    const normalized = { state, name };
    if (value?.transport === 'usb' || value?.transport === 'wifi') normalized.transport = value.transport;
    return normalized;
  }

  function applyNetworkRouteToHotspot(hotspot, networkRoute, showHotspot) {
    if (!showHotspot || networkRoute?.usbHotspot?.connected !== true) return hotspot;
    if (hotspot.state !== 'connected') {
      return {
        state: 'connected',
        name: hotspot.name ?? networkRoute.usbHotspot.service ?? 'iPhone USB',
        transport: 'usb'
      };
    }
    if (networkRoute.usbHotspot.primary === true) return { ...hotspot, transport: 'usb' };
    return hotspot;
  }

  function measureSlackConnected() {
    const rcPath = path.join(homeDir, '.aside', 'u', '0', 'remote-control.json');
    try {
      if (fs.existsSync(rcPath)) {
        const obj = JSON.parse(fs.readFileSync(rcPath, 'utf8'));
        if (obj && typeof obj === 'object') {
          for (const [k, v] of Object.entries(obj)) {
            if (k.toLowerCase().includes('slack')) {
              if (typeof v === 'boolean') return v;
              if (v && typeof v === 'object') return true;
              if (typeof v === 'string' && v.length > 0) return true;
            }
          }
          return true;
        }
      }
    } catch {
    }
    const chPath = path.join(homeDir, '.aside', 'u', '0', 'ch.json');
    try {
      if (fs.existsSync(chPath)) {
        const parsed = JSON.parse(fs.readFileSync(chPath, 'utf8'));
        if (Array.isArray(parsed)) return parsed.length > 0;
        return true;
      }
    } catch {
      if (fs.existsSync(chPath)) return true;
    }
    return false;
  }

  function measureAgents() {
    return sessionsReader.read().counts.working;
  }

  async function measurePmsetSleepDisabled() {
    const res = await runCmd('/usr/bin/pmset', ['-g'], 1500);
    if (!res.ok) return false;
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('SleepDisabled')) {
        const tokens = trimmed.split(/\s+/);
        return tokens[tokens.length - 1] === '1';
      }
    }
    return false;
  }

  async function measurePower() {
    const res = await runCmd('/usr/bin/pmset', ['-g', 'batt'], 1500);
    if (!res.ok) {
      return { source: 'unknown', percent: null, state: null, remaining: null };
    }
    return parsePmsetBatt(res.stdout);
  }

  function measureDisplayDimmed() {
    const envMaxAge = Number(process.env.ASIDE_PULSE_DIMMED_MAX_AGE_MS);
    const maxAgeMs =
      options.dimmedMaxAgeMs ??
      (Number.isFinite(envMaxAge) && envMaxAge > 0 ? envMaxAge : null);
    try {
      const parsed = JSON.parse(fs.readFileSync(dimmedPath, 'utf8'));
      if (parsed?.dimmed !== true) return false;
      if (maxAgeMs !== null) {
        const ageMs = now().getTime() - fs.statSync(dimmedPath).mtimeMs;
        if (ageMs > maxAgeMs) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async function measureCaffeinateRunning() {
    let pid = NaN;
    try {
      pid = Number(fs.readFileSync(caffeinatePidPath, 'utf8').trim());
    } catch {
      caffeinateVerifyCache = null;
      return false;
    }
    if (!Number.isInteger(pid) || pid <= 0) {
      caffeinateVerifyCache = null;
      return false;
    }
    let alive = false;
    try {
      alive = await pidAlive(pid);
    } catch {
      alive = false;
    }
    if (!alive) {
      caffeinateVerifyCache = null;
      if (ownedCaffeinatePid === pid) ownedCaffeinatePid = null;
      try {
        fs.rmSync(caffeinatePidPath, { force: true });
      } catch {
      }
      return false;
    }
    const nowMs = now().getTime();
    if (
      !hasCustomCaffeinateMatcher &&
      caffeinateVerifyCache &&
      caffeinateVerifyCache.pid === pid &&
      nowMs - caffeinateVerifyCache.at < 30_000
    ) {
      return true;
    }
    const matches = await caffeinateProcessMatches(pid);
    if (matches === null) {
      return true;
    }
    if (!matches) {
      caffeinateVerifyCache = null;
      try {
        fs.rmSync(caffeinatePidPath, { force: true });
      } catch {
      }
      return false;
    }
    caffeinateVerifyCache = { pid, at: nowMs };
    return true;
  }

  async function measureAsideRunning() {
    if (typeof options.measureAsideRunning === 'function') {
      return Boolean(await options.measureAsideRunning());
    }
    if (!hasCustomExec && Number.isInteger(asidePidCache) && asidePidCache > 1) {
      try {
        if (await pidAlive(asidePidCache)) return true;
      } catch {
      }
      asidePidCache = null;
    }
    const exactPid = await pgrepFirstPid(['-x', 'Aside Daemon']);
    if (exactPid !== null) {
      asidePidCache = exactPid > 1 ? exactPid : null;
      return true;
    }
    const fallbackPid = await pgrepFirstPid(['-f', 'Aside Daemon']);
    if (fallbackPid !== null) {
      asidePidCache = fallbackPid > 1 ? fallbackPid : null;
      return true;
    }
    asidePidCache = null;
    return false;
  }

  async function measureOffline() {
    if (typeof options.measureOffline === 'function') return Boolean(await options.measureOffline());
    if (typeof options.offline === 'boolean') return options.offline;
    if (process.platform !== 'darwin') return false;
    const nowMs = now().getTime();
    if (offlineCache && nowMs - offlineCache.at < externalCacheTtlMs) return offlineCache.value;
    const res = await runCmd('/usr/sbin/scutil', ['-r', '1.1.1.1'], 800);
    const value = !(res.ok && /\bReachable\b/.test(res.stdout));
    offlineCache = { at: nowMs, value };
    return value;
  }

  function helperExists() {
    try {
      return Boolean(helperPath) && fs.statSync(helperPath).isFile();
    } catch {
      return false;
    }
  }

  function refreshHotspotBackground() {
    if (hotspotRefresh || !helperExists()) return;
    hotspotRefresh = runCmd(helperPath, ['hotspot-status'], 4000)
      .then((res) => {
        if (!res.ok) return;
        const parsed = normalizeHotspot(JSON.parse(res.stdout));
        hotspotCache = { at: now().getTime(), value: parsed };
      })
      .catch(() => {})
      .finally(() => {
        hotspotRefresh = null;
      });
  }

  async function measureHotspot(showHotspot = true, { allowRefresh = true } = {}) {
    try {
      if (!showHotspot) return { state: 'none', name: null };
      if (typeof options.measureHotspot === 'function') return normalizeHotspot(await options.measureHotspot());
      if (options.hotspot && typeof options.hotspot === 'object') return normalizeHotspot(options.hotspot);
      if (!helperExists()) return { state: 'none', name: null };
      const nowMs = now().getTime();
      if (hotspotCache && nowMs - hotspotCache.at < hotspotCacheTtlMs) return hotspotCache.value;
      if (allowRefresh) refreshHotspotBackground();
      return hotspotCache ? hotspotCache.value : { state: 'none', name: null };
    } catch {
      return { state: 'none', name: null };
    }
  }

  async function runHotspotAction(action, actionOptions = {}) {
    if (typeof options.hotspotAction === 'function') {
      const result = await options.hotspotAction(action, actionOptions);
      return result && typeof result === 'object' ? result : { ok: true };
    }
    if (!helperExists()) throw invalidError('hotspot helper unavailable', 501);
    const args = [`hotspot-${action}`];
    if (action === 'join' && actionOptions?.force === true) args.push('--force');
    const res = await runCmd(helperPath, args, 25_000);
    if (!res.ok) throw invalidError(res.stderr.trim() || res.error || `hotspot ${action} failed`, 500);
    let seeded = false;
    let restoredNetwork = null;
    try {
      const raw = JSON.parse(res.stdout);
      if (typeof raw?.restoredNetwork === 'string' && raw.restoredNetwork.length > 0) {
        restoredNetwork = raw.restoredNetwork;
      }
      if (['connected', 'ready', 'none'].includes(raw?.state)) {
        hotspotCache = { at: now().getTime(), value: normalizeHotspot(raw) };
        seeded = true;
      }
    } catch {
    }
    if (!seeded) {
      hotspotCache = null;
      const status = await runCmd(helperPath, ['hotspot-status'], 4000);
      if (status.ok) {
        try {
          hotspotCache = { at: now().getTime(), value: normalizeHotspot(JSON.parse(status.stdout)) };
        } catch {
        }
      }
    }
    offlineCache = null;
    invalidateCache();
    const out = { ok: true, action, hotspot: hotspotCache?.value ?? null };
    if (restoredNetwork) out.restoredNetwork = restoredNetwork;
    return out;
  }

  async function measurePowerInfo() {
    if (typeof options.measurePowerInfo === 'function') {
      const value = await options.measurePowerInfo();
      return {
        lidClosed: value?.lidClosed === true,
        externalDisplay: value?.externalDisplay === true,
        idleSeconds: Number.isFinite(value?.idleSeconds) ? value.idleSeconds : 0
      };
    }
    if (options.powerInfo && typeof options.powerInfo === 'object') {
      return {
        lidClosed: options.powerInfo.lidClosed === true,
        externalDisplay: options.powerInfo.externalDisplay === true,
        idleSeconds: Number.isFinite(options.powerInfo.idleSeconds) ? options.powerInfo.idleSeconds : 0
      };
    }
    if (!helperExists()) return null;
    const res = await runCmd(helperPath, ['power-info'], 1500);
    if (!res.ok) return null;
    try {
      const value = JSON.parse(res.stdout);
      return {
        lidClosed: value?.lidClosed === true,
        externalDisplay: value?.externalDisplay === true,
        idleSeconds: Number.isFinite(value?.idleSeconds) ? value.idleSeconds : 0
      };
    } catch {
      return null;
    }
  }

  async function measureDisplaySleepMinutes(powerSource) {
    if (typeof options.measureDisplaySleepMinutes === 'function') {
      const value = Number(await options.measureDisplaySleepMinutes(powerSource));
      return Number.isFinite(value) && value >= 0 ? value : 0;
    }
    if (Number.isFinite(options.displaySleepMinutes)) return Math.max(0, options.displaySleepMinutes);
    const res = await runCmd('/usr/bin/pmset', ['-g', 'custom'], 1500);
    if (!res.ok) return 0;
    const sectioned = powerSource === 'battery' ? /Battery Power:[\s\S]*?(?:AC Power:|$)/.exec(res.stdout)?.[0] : /AC Power:[\s\S]*?(?:Battery Power:|$)/.exec(res.stdout)?.[0];
    const text = sectioned || res.stdout;
    const match = /^\s*displaysleep\s+(\d+)/m.exec(text) || /^\s*displaysleep\s+(\d+)/m.exec(res.stdout);
    return match ? Number(match[1]) : 0;
  }

  function writeDisplayDimmed(dimmed) {
    ensureStateDir(stateDir);
    if (dimmed) {
      atomicWriteFileSync(dimmedPath, `${JSON.stringify({ dimmed: true, updatedAt: now().toISOString() }, null, 2)}\n`, 0o600);
    } else {
      try {
        fs.rmSync(dimmedPath, { force: true });
      } catch {
      }
    }
  }

  async function dimDisplay() {
    if (typeof options.dimDisplay === 'function') {
      const result = await options.dimDisplay();
      if (result !== false) writeDisplayDimmed(true);
      return result !== false;
    }
    if (!helperExists()) return false;
    const res = await runCmd(helperPath, ['dim'], 2000);
    if (!res.ok) return false;
    writeDisplayDimmed(true);
    return true;
  }

  async function undimDisplay() {
    if (typeof options.undimDisplay === 'function') {
      await options.undimDisplay();
      writeDisplayDimmed(false);
      return true;
    }
    if (helperExists()) await runCmd(helperPath, ['undim'], 2000);
    writeDisplayDimmed(false);
    return true;
  }

  function isBrightnessSupervised() {
    if (typeof options.isBrightnessSupervised === 'function') {
      return Boolean(options.isBrightnessSupervised());
    }
    return false;
  }

  async function maybeDimDisplay(awake, powerSource) {
    if (!awake) return false;
    if (isBrightnessSupervised()) return measureDisplayDimmed();
    const [info, minutes] = await Promise.all([
      measurePowerInfo(),
      measureDisplaySleepMinutes(powerSource)
    ]);
    if (!info) return measureDisplayDimmed();
    if (info.lidClosed && info.externalDisplay) {
      if (measureDisplayDimmed()) writeDisplayDimmed(false);
      return false;
    }
    if (info.lidClosed && !info.externalDisplay) {
      await dimDisplay();
      return measureDisplayDimmed();
    }
    if (minutes <= 0) {
      if (measureDisplayDimmed()) await undimDisplay();
      return false;
    }
    if (info.idleSeconds >= minutes * 60) {
      await dimDisplay();
    } else if (measureDisplayDimmed()) {
      await undimDisplay();
    }
    return measureDisplayDimmed();
  }

  async function measureDefaults() {
    const nowMs = now().getTime();
    if (defaultsCache && nowMs - defaultsCache.at < externalCacheTtlMs) {
      return defaultsCache.value;
    }
    if (typeof options.readDefaults === 'function') {
      const provided = await options.readDefaults();
      const value = { theme: provided?.theme === 'dark' ? 'dark' : 'light' };
      defaultsCache = { at: nowMs, value };
      return value;
    }
    const styleRes = await runCmd('/usr/bin/defaults', ['read', '-g', 'AppleInterfaceStyle'], 1000);
    const value = {
      theme: styleRes.ok && styleRes.stdout.trim() === 'Dark' ? 'dark' : 'light'
    };
    defaultsCache = { at: nowMs, value };
    return value;
  }

  async function measureBatteryControl() {
    const nowMs = now().getTime();
    if (batteryControlCache && nowMs - batteryControlCache.at < batteryControlCacheTtlMs) {
      return batteryControlCache.value;
    }
    let value = null;
    try {
      if (typeof options.measureBatteryControl === 'function') {
        value = await options.measureBatteryControl();
      } else if (!hasCustomExec && process.platform === 'darwin') {
        if (!batteryControlReader) {
          batteryControlReader = createBatteryControlReader({
            homeDir,
            execFileAsync,
            now,
            cacheTtlMs: batteryControlCacheTtlMs
          });
        }
        value = await batteryControlReader.read();
      }
    } catch {
      value = null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.status !== 'string' || typeof value.detail !== 'string') {
      value = null;
    }
    batteryControlCache = { at: nowMs, value };
    return value;
  }

  async function measureNetworkRoute() {
    const nowMs = now().getTime();
    if (networkRouteCache && nowMs - networkRouteCache.at < networkRouteCacheTtlMs) {
      return networkRouteCache.value;
    }
    let value = null;
    try {
      if (typeof options.measureNetworkRoute === 'function') {
        value = await options.measureNetworkRoute();
      } else if (!hasCustomExec && process.platform === 'darwin') {
        if (!networkRouteReader) {
          networkRouteReader = createNetworkRouteReader({
            execFileAsync,
            now,
            cacheTtlMs: networkRouteCacheTtlMs
          });
        }
        value = await networkRouteReader.read();
      }
    } catch {
      value = null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.status !== 'string' || typeof value.detail !== 'string') {
      value = null;
    }
    networkRouteCache = { at: nowMs, value };
    return value;
  }

  function measureExternal({ asideRunning, slackConnected, batteryControl, networkRoute }) {
    const external = {
      aside: {
        status: asideRunning ? 'running' : 'stopped',
        detail: asideRunning
          ? slackConnected
            ? 'Aside is running; remote control state is present'
            : 'Aside is running'
          : 'Aside is stopped'
      }
    };
    if (batteryControl) external.battery = batteryControl;
    if (networkRoute) external.network = networkRoute;
    return external;
  }

  function composeParts({ facts, headline, lit, mode, awake, external }) {
    const catalog = Array.isArray(partsContract?.parts) ? partsContract.parts : [];
    return catalog.map((part) => {
      if (part.id === 'aside-pulse') {
        return {
          ...part,
          status: facts.daemonRunning ? 'running' : 'idle',
          detail: headline,
          lit,
          mode
        };
      }
      if (part.id === 'awake') {
        return {
          ...part,
          status: awake.sleepDisabled ? 'running' : 'idle',
          detail: awake.mode === 'awake' ? 'Mac is kept awake' : 'Normal sleep is enabled',
          mode: awake.mode,
          sleepDisabled: awake.sleepDisabled
        };
      }
      const ext = external[part.id];
      if (ext) {
        return {
          ...part,
          status: ext.status,
          detail: ext.detail
        };
      }
      return {
        ...part,
        status: 'unknown',
        detail: 'Status unavailable'
      };
    });
  }

  async function startCaffeinate(args = ['-di']) {
    if (await measureCaffeinateRunning()) {
      return { alreadyRunning: true, args };
    }
    ensureStateDir(stateDir);
    let child;
    try {
      child = spawnFn('/usr/bin/caffeinate', args, {
        detached: true,
        stdio: 'ignore'
      });
    } catch (err) {
      throw invalidError(`failed to start caffeinate: ${err?.message ?? err}`, 500);
    }
    if (!child || !Number.isInteger(child.pid) || child.pid <= 0) {
      throw invalidError('failed to start caffeinate: no process id', 500);
    }
    try {
      child.unref?.();
    } catch {
    }
    atomicWriteFileSync(caffeinatePidPath, `${child.pid}\n`, 0o600);
    ownedCaffeinatePid = child.pid;
    caffeinateVerifyCache = { pid: child.pid, at: now().getTime() };
    return { alreadyRunning: false, pid: child.pid, args };
  }

  async function stopCaffeinate() {
    const pids = new Set();
    let filePid = NaN;
    try {
      filePid = Number(fs.readFileSync(caffeinatePidPath, 'utf8').trim());
    } catch {
    }
    if (Number.isInteger(filePid) && filePid > 0) pids.add(filePid);
    if (Number.isInteger(ownedCaffeinatePid) && ownedCaffeinatePid > 0) pids.add(ownedCaffeinatePid);
    if (pids.size === 0) {
      caffeinateVerifyCache = null;
      return { stopped: false, reason: 'not-running' };
    }
    for (const pid of pids) {
      try {
        if (await pidAlive(pid)) {
          const matches = await caffeinateProcessMatches(pid);
          if (matches !== false) killProcess(pid, 'SIGTERM');
        }
      } catch {
      }
    }
    ownedCaffeinatePid = null;
    caffeinateVerifyCache = null;
    try {
      fs.rmSync(caffeinatePidPath, { force: true });
    } catch {
    }
    return { stopped: true, pid: Number.isInteger(filePid) && filePid > 0 ? filePid : [...pids][0] };
  }

  async function runSudoPmsetDisable(value) {
    return runCmd('/usr/bin/sudo', ['-n', '/usr/bin/pmset', '-a', 'disablesleep', String(value)], 2000);
  }

  async function applyAwakeDriver() {
    const pmset = await runSudoPmsetDisable(1);
    const args = pmset.ok ? ['-d'] : ['-di'];
    const caffeinate = await startCaffeinate(args);
    return {
      driver: pmset.ok ? 'pmset+caffeinate' : 'caffeinate',
      pmset: pmset.ok,
      caffeinateArgs: args,
      ...caffeinate
    };
  }

  async function applySleepDriver() {
    const pmset = await runSudoPmsetDisable(0);
    const caffeinate = await stopCaffeinate();
    if (!isBrightnessSupervised()) await undimDisplay();
    return {
      driver: 'power',
      pmset: pmset.ok,
      ...caffeinate
    };
  }

  async function applySetAwake(mode) {
    if (!VALID_AWAKE_MODES.includes(mode)) {
      throw invalidError(`invalid awake mode: ${mode}`, 400);
    }
    try {
      let result;
      if (awakeCommand) {
        const res = await execFileAsync(awakeCommand, [mode], {
          timeout: 5000,
          maxBuffer: 256 * 1024
        });
        result = {
          driver: 'custom',
          stdout: String(res.stdout ?? '').trim(),
          stderr: String(res.stderr ?? '').trim()
        };
      } else {
        result = mode === 'awake' ? await applyAwakeDriver() : await applySleepDriver();
      }
      writeRequestedAwake(mode);
      invalidateCache();
      return { ok: true, ...result };
    } catch (err) {
      if (err?.statusCode) throw err;
      const stderr = String(err?.stderr ?? '').trim();
      const stdout = String(err?.stdout ?? '').trim();
      const detail = stderr || stdout || err?.message || 'awake command failed';
      const wrapped = new Error(detail);
      wrapped.statusCode = 500;
      wrapped.stdout = stdout;
      wrapped.stderr = stderr;
      throw wrapped;
    }
  }

  function setAwake(mode) {
    const run = awakeQueue.then(() => applySetAwake(mode));
    awakeQueue = run.catch(() => {});
    return run;
  }

  function invalidateCache() {
    defaultsCache = null;
    offlineCache = null;
    batteryControlCache = null;
    batteryControlReader?.invalidate();
    networkRouteCache = null;
    networkRouteReader?.invalidate();
    caffeinateVerifyCache = null;
    asidePidCache = null;
  }

  async function getSnapshot(snapshotOptions = {}) {
    const st = loadModeState();
    const prefs = loadPrefs();
    const slackConnected = measureSlackConnected();
    const agentActiveCount = measureAgents();
    const allowHotspotRefresh = snapshotOptions.includeHotspotRefresh !== false;

    const [
      initialPmsetSleepDisabled,
      initialCaffeinateRunning,
      asideRunning,
      defaults,
      power,
      offline,
      measuredHotspot,
      batteryControl,
      networkRoute
    ] = await Promise.all([
      measurePmsetSleepDisabled(),
      measureCaffeinateRunning(),
      measureAsideRunning(),
      measureDefaults(),
      measurePower(),
      measureOffline(),
      measureHotspot(prefs.showHotspot, { allowRefresh: allowHotspotRefresh }),
      measureBatteryControl(),
      measureNetworkRoute()
    ]);
    const hotspot = applyNetworkRouteToHotspot(measuredHotspot, networkRoute, prefs.showHotspot);

    const requestedMode = awakeCommand ? readRequestedAwake() : null;
    const delegatedAwake = requestedMode === 'awake';
    let pmsetSleepDisabled = initialPmsetSleepDisabled;
    let caffeinateRunning = initialCaffeinateRunning;
    let sleepDisabled = Boolean(pmsetSleepDisabled || caffeinateRunning || delegatedAwake);
    let autoSlept = false;
    const beforeAutoSleep = evaluateBatteryAutoSleep({
      awake: sleepDisabled,
      powerSource: power.source,
      batteryPct: power.percent,
      lowBattery: prefs.lowBattery
    });
    if (beforeAutoSleep.autoSleep) {
      try {
        await setAwake('sleep');
        autoSlept = true;
        pmsetSleepDisabled = false;
        caffeinateRunning = false;
        sleepDisabled = false;
      } catch {
      }
    }
    const batteryState = evaluateBatteryAutoSleep({
      awake: sleepDisabled,
      powerSource: power.source,
      batteryPct: power.percent,
      lowBattery: prefs.lowBattery
    });
    const lowBatteryWarning = batteryState.lowBatteryWarning;
    const awakeScope = pmsetSleepDisabled
      ? 'on_close'
      : sleepDisabled
        ? 'while_open'
        : 'sleep';
    const displayDimmed = sleepDisabled && await maybeDimDisplay(sleepDisabled, power.source);

    const external = await measureExternal({ asideRunning, slackConnected, batteryControl, networkRoute });

    const asideLit = sleepDisabled && asideRunning;
    let asideHeadline;
    if (asideLit) {
      asideHeadline = displayDimmed ? 'Aside is awake (display dimmed)' : 'Aside is awake';
    } else if (!asideRunning) {
      asideHeadline = 'Aside is not running';
    } else {
      asideHeadline = 'Mac will sleep when closed';
    }

    const agentLit = agentActiveCount > 0;

    let lit = false;
    let headline = '';
    let badge = '';
    let description = '';

    if (st.override !== null) {
      lit = st.override;
      badge = 'manual override';
      headline = st.override ? 'Manual signal on' : 'Manual signal off';
    }

    switch (st.mode) {
      case 'agent_working':
        if (st.override === null) {
          lit = agentLit;
          badge = 'worker measured';
          headline = agentLit ? 'Agents are working' : 'Agents are idle';
        }
        description = agentLit
          ? `${agentActiveCount} local worker${agentActiveCount === 1 ? ' is' : 's are'} active.`
          : 'No active local workers were measured.';
        break;
      default:
        if (st.override === null) {
          lit = asideLit;
          badge = caffeinateRunning ? 'caffeinate measured' : 'pmset measured';
          headline = asideHeadline;
        }
        if (asideLit) {
          description =
            awakeScope === 'on_close'
              ? 'The Mac stays awake even when closed while Aside is running.'
              : 'The Mac stays awake while open (caffeinate) while Aside is running.';
        } else {
          description = 'The Mac can sleep when closed, or Aside is not running.';
        }
        break;
    }

    const facts = {
      sleepDisabled,
      pmsetSleepDisabled,
      caffeinateRunning,
      awakeScope,
      displayDimmed,
      power,
      asideRunning,
      slackConnected,
      offline,
      lowBatteryWarning,
      autoSlept,
      hotspot,
      theme: defaults.theme,
      agentActiveCount,
      agentLabel: agentLit ? `working ${agentActiveCount}` : 'idle',
      daemonRunning: snapshotOptions.daemonRunning !== false
    };

    const optionsList = [
      {
        id: 'aside_awake',
        label: 'Aside awake',
        value: asideLit ? 'on' : 'off',
        lit: asideLit
      },
      {
        id: 'agent_working',
        label: 'Agents working',
        value: agentLit ? `working ${agentActiveCount}` : 'idle',
        lit: agentLit
      }
    ];

    const awake = {
      mode: sleepDisabled ? 'awake' : 'sleep',
      awakeScope,
      sleepDisabled,
      pmsetSleepDisabled,
      caffeinateRunning,
      customCommand: Boolean(awakeCommand),
      canControl: true
    };

    const identity = {
      displayName: identityContract.displayName,
      signalLayer: identityContract.signalLayer,
      bundleId: identityContract.bundleId
    };

    const parts = composeParts({
      facts,
      headline,
      lit,
      mode: st.mode,
      awake,
      external
    });

    return {
      ok: true,
      mode: st.mode,
      override: st.override,
      lit,
      headline,
      badge,
      description,
      measuredAt: formatHHMM(now()),
      measuredAtMs: now().getTime(),
      theme: defaults.theme,
      facts,
      prefs,
      options: optionsList,
      identity,
      awake,
      external,
      parts
    };
  }

  return {
    stateDir,
    identityContract,
    partsContract,
    caffeinatePidPath,
    loadModeState,
    writeModeState,
    loadPrefs,
    writePrefs,
    setAwake,
    hotspotJoin: (actionOptions) => runHotspotAction('join', actionOptions),
    hotspotDisconnect: () => runHotspotAction('disconnect'),
    invalidateCache,
    getSnapshot,
    measureCaffeinateRunning
  };
}
