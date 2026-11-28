import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const NOTIFYUTIL_PATH = '/usr/bin/notifyutil';

export async function postDarwinNotify(key, options = {}) {
  const disabled = options.disabled ?? process.env.ASIDE_PULSE_DISABLE_NOTIFY_POST === '1';
  if (disabled || !key) {
    return { posted: false, skipped: true };
  }
  const run = options.execFileAsync ?? execFileAsync;
  try {
    await run(NOTIFYUTIL_PATH, ['-p', key], { timeout: 1500 });
    return { posted: true, skipped: false };
  } catch (err) {
    return { posted: false, skipped: false, error: err?.message ?? String(err) };
  }
}

export function createDarwinNotifyWatcher(keys, onNotify, options = {}) {
  const disabled = options.disabled ?? process.env.ASIDE_PULSE_DISABLE_NOTIFY_WATCH === '1';
  if (disabled || !Array.isArray(keys) || keys.length === 0) {
    return {
      activeCount: 0,
      close() {}
    };
  }

  const spawnFn = options.spawnFn ?? spawn;
  const children = new Set();
  let closed = false;

  for (const key of keys) {
    if (!key) continue;
    let child;
    try {
      child = spawnFn(NOTIFYUTIL_PATH, ['-w', key], {
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch {
      continue;
    }

    children.add(child);
    let buffer = '';

    child.stdout?.on('data', (chunk) => {
      if (closed) return;
      buffer += chunk.toString('utf8');
      let nlIndex = buffer.indexOf('\n');
      while (nlIndex !== -1) {
        const line = buffer.slice(0, nlIndex).trim();
        buffer = buffer.slice(nlIndex + 1);
        if (line.length > 0) {
          onNotify(key, line);
        }
        nlIndex = buffer.indexOf('\n');
      }
    });

    child.on('error', () => {
      children.delete(child);
    });

    child.on('exit', () => {
      children.delete(child);
    });
  }

  return {
    get activeCount() {
      return children.size;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const child of children) {
        try {
          child.stdout?.removeAllListeners();
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      children.clear();
    }
  };
}
