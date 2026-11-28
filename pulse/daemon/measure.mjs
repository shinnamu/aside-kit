import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWriteFileSync, ensureStateDir } from './auth.mjs';

const defaultExecFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTRACTS_DIR = path.resolve(__dirname, '..', 'contracts');

export const VALID_MODES = Object.freeze(['aside_awake', 'agent_working']);
export const VALID_INDICATE = Object.freeze(['on', 'off', 'clear']);
export const VALID_WORKMODES = Object.freeze(['awake', 'sleep']);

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
  const workmodeCommand =
    options.workmodeCommand !== undefined
      ? options.workmodeCommand
      : process.env.ASIDE_WORKMODE_CMD ?? null;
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
      return res.ok && res.stdout.includes('caffeinate') && res.stdout.includes('-di');
    });
  const now = options.now ?? (() => new Date());
  const externalCacheTtlMs = options.externalCacheTtlMs ?? 5000;

  const modePath = path.join(stateDir, 'mode.json');
  const caffeinatePidPath = path.join(stateDir, 'caffeinate.pid');
  const requestedWorkmodePath = path.join(stateDir, 'workmode.json');

  let defaultsCache = null;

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

  async function pgrepExists(args) {
    const res = await runCmd('/usr/bin/pgrep', ['-a', ...args], 1500);
    return res.ok && res.stdout.trim().length > 0;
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

  function readRequestedWorkmode() {
    try {
      const parsed = JSON.parse(fs.readFileSync(requestedWorkmodePath, 'utf8'));
      return VALID_WORKMODES.includes(parsed?.mode) ? parsed.mode : null;
    } catch {
      return null;
    }
  }

  function writeRequestedWorkmode(mode) {
    ensureStateDir(stateDir);
    atomicWriteFileSync(
      requestedWorkmodePath,
      `${JSON.stringify({ mode, updatedAt: now().toISOString() }, null, 2)}\n`,
      0o600
    );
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
      // fall through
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
    const jobsPath = path.join(homeDir, '.local', 'state', 'worker', 'jobs.tsv');
    let content;
    try {
      content = fs.readFileSync(jobsPath, 'utf8');
    } catch {
      return 0;
    }
    const seen = new Set();
    const nowMs = now().getTime();
    let count = 0;
    for (const line of content.split('\n')) {
      if (!line) continue;
      const cols = line.split('\t');
      if (cols.length < 4) continue;
      const dir = cols[3].trim();
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      const statusPath = path.join(dir, 'status.json');
      try {
        const stat = fs.statSync(statusPath);
        if (nowMs - stat.mtimeMs >= 180_000) continue;
        const obj = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
        if (obj?.state === 'working') count += 1;
      } catch {
        // ignore missing or unreadable status files
      }
    }
    return count;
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
    const dimmedPath =
      options.dimmedStatePath ??
      process.env.ASIDE_PULSE_DIMMED_PATH ??
      path.join(stateDir, 'dimmed.json');
    const envMaxAge = Number(process.env.ASIDE_PULSE_DIMMED_MAX_AGE_MS);
    const maxAgeMs =
      options.dimmedMaxAgeMs ??
      (Number.isFinite(envMaxAge) && envMaxAge > 0 ? envMaxAge : 600_000);
    try {
      const parsed = JSON.parse(fs.readFileSync(dimmedPath, 'utf8'));
      if (parsed?.dimmed !== true) return false;
      // A stale dimmed file must never pin the status at Active · Dimmed:
      // the writer is expected to refresh it while the display stays dimmed.
      const ageMs = now().getTime() - fs.statSync(dimmedPath).mtimeMs;
      if (ageMs > maxAgeMs) return false;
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
      return false;
    }
    if (!Number.isInteger(pid) || pid <= 0) return false;
    let alive = false;
    try {
      alive = await pidAlive(pid);
    } catch {
      alive = false;
    }
    const matches = alive ? await caffeinateProcessMatches(pid) : false;
    if (!alive || !matches) {
      try {
        fs.rmSync(caffeinatePidPath, { force: true });
      } catch {
        // ignore stale pid cleanup failure
      }
    }
    return alive && matches;
  }

  async function measureAsideRunning() {
    return pgrepExists(['-f', 'Aside.app/Contents/MacOS/Aside']);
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

  function measureExternal({ asideRunning, slackConnected }) {
    return {
      aside: {
        status: asideRunning ? 'running' : 'stopped',
        detail: asideRunning
          ? slackConnected
            ? 'Aside is running; remote control state is present'
            : 'Aside is running'
          : 'Aside is stopped'
      }
    };
  }

  function composeParts({ facts, headline, lit, mode, workmode, external }) {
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
          status: workmode.sleepDisabled ? 'running' : 'idle',
          detail: workmode.mode === 'awake' ? 'Mac is kept awake' : 'Normal sleep is enabled',
          mode: workmode.mode,
          sleepDisabled: workmode.sleepDisabled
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

  async function startCaffeinate() {
    if (await measureCaffeinateRunning()) {
      return { alreadyRunning: true };
    }
    ensureStateDir(stateDir);
    let child;
    try {
      child = spawnFn('/usr/bin/caffeinate', ['-di'], {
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
      // ignore
    }
    atomicWriteFileSync(caffeinatePidPath, `${child.pid}\n`, 0o600);
    return { alreadyRunning: false, pid: child.pid };
  }

  async function stopCaffeinate() {
    let pid = NaN;
    try {
      pid = Number(fs.readFileSync(caffeinatePidPath, 'utf8').trim());
    } catch {
      return { stopped: false, reason: 'not-running' };
    }
    if (Number.isInteger(pid) && pid > 0) {
      try {
        if ((await pidAlive(pid)) && (await caffeinateProcessMatches(pid))) {
          killProcess(pid, 'SIGTERM');
        }
      } catch {
        // A stale or foreign pid must not make sleep mode unavailable.
      }
    }
    try {
      fs.rmSync(caffeinatePidPath, { force: true });
    } catch {
      // ignore
    }
    return { stopped: true, pid };
  }

  async function setWorkmode(mode) {
    if (!VALID_WORKMODES.includes(mode)) {
      throw invalidError(`invalid workmode: ${mode}`, 400);
    }
    try {
      let result;
      if (workmodeCommand) {
        const res = await execFileAsync(workmodeCommand, [mode], {
          timeout: 5000,
          maxBuffer: 256 * 1024
        });
        writeRequestedWorkmode(mode);
        result = {
          driver: 'custom',
          stdout: String(res.stdout ?? '').trim(),
          stderr: String(res.stderr ?? '').trim()
        };
      } else {
        result = mode === 'awake' ? await startCaffeinate() : await stopCaffeinate();
        result = { driver: 'caffeinate', ...result };
        writeRequestedWorkmode(mode);
      }
      invalidateCache();
      return { ok: true, ...result };
    } catch (err) {
      if (err?.statusCode) throw err;
      const stderr = String(err?.stderr ?? '').trim();
      const stdout = String(err?.stdout ?? '').trim();
      const detail = stderr || stdout || err?.message || 'workmode command failed';
      const wrapped = new Error(detail);
      wrapped.statusCode = 500;
      wrapped.stdout = stdout;
      wrapped.stderr = stderr;
      throw wrapped;
    }
  }

  function invalidateCache() {
    defaultsCache = null;
  }

  async function getSnapshot(snapshotOptions = {}) {
    const st = loadModeState();
    const slackConnected = measureSlackConnected();
    const agentActiveCount = measureAgents();

    const [
      pmsetSleepDisabled,
      caffeinateRunning,
      asideRunning,
      defaults,
      power
    ] = await Promise.all([
      measurePmsetSleepDisabled(),
      measureCaffeinateRunning(),
      measureAsideRunning(),
      measureDefaults(),
      measurePower()
    ]);

    const requestedMode = workmodeCommand ? readRequestedWorkmode() : null;
    const delegatedAwake = requestedMode === 'awake';
    const sleepDisabled = Boolean(pmsetSleepDisabled || caffeinateRunning || delegatedAwake);
    const awakeScope = pmsetSleepDisabled
      ? 'on_close'
      : sleepDisabled
        ? 'while_open'
        : 'sleep';
    const displayDimmed = sleepDisabled && measureDisplayDimmed();

    const external = await measureExternal({ asideRunning, slackConnected });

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

    const workmode = {
      mode: sleepDisabled ? 'awake' : 'sleep',
      awakeScope,
      sleepDisabled,
      pmsetSleepDisabled,
      caffeinateRunning,
      customCommand: Boolean(workmodeCommand),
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
      workmode,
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
      options: optionsList,
      identity,
      workmode,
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
    setWorkmode,
    invalidateCache,
    getSnapshot,
    measureCaffeinateRunning
  };
}
