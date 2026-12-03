import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const defaultExecFileAsync = promisify(execFile);
const BATFI_DOMAIN = 'software.micropixels.BatFi';
const BATFI_SQL = 'SELECT ZBATTERYLEVEL, ZCHARGERCONNECTED, ZISCHARGING, ZBATTERYTEMPERATURE, ZAPPMODE, ZTIMESTAMP FROM ZPOWERSTATE ORDER BY Z_PK DESC LIMIT 1;';

function decodeXmlEntities(value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, body) => {
    const lower = body.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return entity;
  });
}

export function parsePlistXmlDict(xml) {
  const out = {};
  const text = String(xml ?? '');
  const pattern = /<key(?:\s[^>]*)?>([\s\S]*?)<\/key>\s*<(integer|real|string|true|false)(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/\2>)/g;
  for (const match of text.matchAll(pattern)) {
    const key = decodeXmlEntities(match[1]);
    const type = match[2];
    const raw = match[3] ?? '';
    if (!key) continue;
    if (type === 'true') out[key] = true;
    else if (type === 'false') out[key] = false;
    else if (type === 'integer' || type === 'real') {
      const value = Number(raw.trim());
      if (Number.isFinite(value)) out[key] = value;
    } else {
      out[key] = decodeXmlEntities(raw);
    }
  }
  return out;
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function finiteNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function percentNumber(value) {
  const number = finiteNumber(value);
  if (number === null) return null;
  return Math.min(100, Math.max(0, number));
}

function truthy(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function roundOne(value) {
  const number = finiteNumber(value);
  return number === null ? null : Math.round(number * 10) / 10;
}

function formatPercent(value) {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

function temperatureDetail(value) {
  return value === null ? null : `${value.toFixed(1)}°C`;
}

function stringOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeMode(value) {
  const string = stringOrNull(value);
  return string ? string.toLowerCase() : null;
}

export function normalizeBatFi({ prefs, row } = {}) {
  const p = objectOrEmpty(prefs);
  const r = objectOrEmpty(row);
  const rawMode = stringOrNull(r.ZAPPMODE);
  const mode = normalizeMode(r.ZAPPMODE);
  const chargeLimit = percentNumber(p.chargeLimit);
  const resumeLevel = percentNumber(p.sailingResumeLevel);
  const sailingEnabled = truthy(p.sailingEnabled);
  const lowerLimit = sailingEnabled && chargeLimit !== null && resumeLevel !== null && resumeLevel < chargeLimit ? resumeLevel : null;
  const temperatureC = roundOne(r.ZBATTERYTEMPERATURE);
  const batteryLevel = percentNumber(r.ZBATTERYLEVEL);
  const charging = truthy(r.ZISCHARGING);
  const chargerConnected = truthy(r.ZCHARGERCONNECTED);
  const hasPowerState = ['ZBATTERYLEVEL', 'ZCHARGERCONNECTED', 'ZISCHARGING', 'ZBATTERYTEMPERATURE', 'ZAPPMODE'].some((key) => r[key] !== undefined && r[key] !== null);

  let status = 'active';
  if (mode?.includes('inhibit')) {
    status = 'inhibit';
  } else if (mode?.includes('discharg') || (hasPowerState && !chargerConnected && !charging)) {
    status = 'discharging';
  } else if (mode?.includes('charg') || charging) {
    status = 'charging';
  } else if (chargeLimit !== null && chargeLimit < 100) {
    const holdFloor = lowerLimit ?? chargeLimit;
    status = chargerConnected && !charging && batteryLevel !== null && batteryLevel >= holdFloor ? 'holding' : 'limiting';
  }

  const parts = ['BatFi'];
  if (chargeLimit !== null && chargeLimit < 100) {
    parts.push(lowerLimit !== null ? `range ${formatPercent(lowerLimit)}-${formatPercent(chargeLimit)}%` : `limit ${formatPercent(chargeLimit)}%`);
  } else {
    parts.push(status === 'inhibit' ? 'inhibiting' : 'active');
  }
  const temperature = temperatureDetail(temperatureC);
  if (temperature) parts.push(temperature);

  return {
    status,
    detail: parts.join(' · '),
    provider: 'batfi',
    chargeLimit,
    lowerLimit,
    sailing: sailingEnabled,
    temperatureC,
    chargeOnceTarget: null,
    mode: rawMode
  };
}

export function normalizeBatt(json) {
  const root = objectOrEmpty(json);
  const battery = objectOrEmpty(root.battery);
  const configuration = objectOrEmpty(root.configuration);
  const chargingInfo = objectOrEmpty(root.charging);
  const compatibility = objectOrEmpty(root.compatibility);
  const enabled = configuration.enabled === true;
  const upperLimit = percentNumber(configuration.upperLimitPercent);
  const lower = percentNumber(configuration.lowerLimitPercent);
  const chargeLimit = upperLimit === null ? null : upperLimit < 100 ? upperLimit : 100;
  const lowerLimit = enabled && upperLimit !== null && lower !== null && lower < upperLimit ? lower : null;
  const sailing = enabled && upperLimit !== null && lower !== null && lower < upperLimit;
  const chargeOnceTarget = percentNumber(configuration.chargeOnceTargetPercent);
  const state = normalizeMode(battery.state);
  const pluggedIn = truthy(chargingInfo.pluggedIn);
  const mode = stringOrNull(compatibility.chargeControlMode) ?? stringOrNull(battery.state);

  let status = 'active';
  if (configuration.enabled === false) {
    status = 'disabled';
  } else if (state === 'charging') {
    status = 'charging';
  } else if (state === 'discharging' || (!pluggedIn && state !== null && state !== 'full')) {
    status = 'discharging';
  } else if (state === 'full' || state === 'notcharging') {
    status = chargeLimit !== null && chargeLimit < 100 && pluggedIn ? 'holding' : 'active';
  } else if (chargeLimit !== null && chargeLimit < 100) {
    status = 'limiting';
  }

  const parts = ['batt'];
  if (lowerLimit !== null && chargeLimit !== null) {
    parts.push(`range ${formatPercent(lowerLimit)}-${formatPercent(chargeLimit)}%`);
  } else if (chargeLimit !== null && chargeLimit < 100) {
    parts.push(`limit ${formatPercent(chargeLimit)}%`);
  } else {
    parts.push(status === 'disabled' ? 'disabled' : 'active');
  }
  if (chargeOnceTarget !== null) parts.push(`once ${formatPercent(chargeOnceTarget)}%`);

  return {
    status,
    detail: parts.join(' · '),
    provider: 'batt',
    chargeLimit,
    lowerLimit,
    sailing,
    temperatureC: null,
    chargeOnceTarget,
    mode
  };
}

function hasUsefulBatFiPrefs(prefs) {
  if (!prefs || typeof prefs !== 'object') return false;
  return ['chargeLimit', 'sailingEnabled', 'sailingResumeLevel', 'automationActiveRuleID', 'lastKnownChargeBackend'].some((key) => prefs[key] !== undefined);
}

function hasUsefulBatFiRow(row) {
  if (!row || typeof row !== 'object') return false;
  return ['ZBATTERYLEVEL', 'ZCHARGERCONNECTED', 'ZISCHARGING', 'ZBATTERYTEMPERATURE', 'ZAPPMODE', 'ZTIMESTAMP'].some((key) => row[key] !== undefined && row[key] !== null);
}

function timeMs(now) {
  const value = now();
  if (value instanceof Date) return value.getTime();
  const number = Number(value);
  return Number.isFinite(number) ? number : Date.now();
}

export function createBatteryControlReader({
  homeDir = os.homedir(),
  execFileAsync = defaultExecFileAsync,
  fsImpl = fs,
  now = Date.now,
  cacheTtlMs = 15000,
  batfiAppPaths,
  battBinPaths
} = {}) {
  const appPaths = batfiAppPaths ?? ['/Applications/BatFi.app', path.join(homeDir, 'Applications', 'BatFi.app')];
  const battPaths = battBinPaths ?? ['/opt/homebrew/bin/batt', '/usr/local/bin/batt'];
  const dbPath = path.join(homeDir, 'Library', 'Application Support', 'BatFi', 'Model.sqlite');
  let cached = null;
  let pending = null;

  function exists(filePath) {
    try {
      return typeof fsImpl?.existsSync === 'function' && fsImpl.existsSync(filePath);
    } catch {
      return false;
    }
  }

  async function runCommand(bin, args) {
    try {
      const result = await execFileAsync(bin, args, {
        timeout: 1000,
        maxBuffer: 256 * 1024
      });
      return { ok: true, stdout: String(result?.stdout ?? ''), stderr: String(result?.stderr ?? '') };
    } catch {
      return null;
    }
  }

  function parseBatFiRow(stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (!Array.isArray(parsed) || parsed.length === 0) return null;
      return objectOrEmpty(parsed[0]);
    } catch {
      return null;
    }
  }

  async function readBatFi() {
    const probes = [...appPaths, dbPath];
    if (!probes.some((probe) => exists(probe))) return null;
    const [prefsResult, rowResult] = await Promise.all([
      runCommand('/usr/bin/defaults', ['export', BATFI_DOMAIN, '-']),
      runCommand('/usr/bin/sqlite3', ['-readonly', '-json', dbPath, BATFI_SQL])
    ]);
    const prefs = prefsResult?.ok ? parsePlistXmlDict(prefsResult.stdout) : null;
    const row = rowResult?.ok ? parseBatFiRow(rowResult.stdout) : null;
    if (!hasUsefulBatFiPrefs(prefs) && !hasUsefulBatFiRow(row)) return null;
    return normalizeBatFi({ prefs, row });
  }

  async function readBatt() {
    for (const bin of battPaths) {
      if (!exists(bin)) continue;
      const result = await runCommand(bin, ['status', '--json']);
      if (!result?.ok) continue;
      try {
        return normalizeBatt(JSON.parse(result.stdout));
      } catch {
      }
    }
    return null;
  }

  async function detect() {
    try {
      const batfi = await readBatFi();
      if (batfi) return batfi;
      return await readBatt();
    } catch {
      return null;
    }
  }

  function read() {
    const at = timeMs(now);
    if (cached && at - cached.at < cacheTtlMs) return Promise.resolve(cached.value);
    if (pending) return pending;
    pending = detect()
      .then((value) => {
        cached = { at: timeMs(now), value };
        return value;
      })
      .catch(() => {
        cached = { at: timeMs(now), value: null };
        return null;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  }

  function invalidate() {
    cached = null;
  }

  return { read, invalidate };
}
