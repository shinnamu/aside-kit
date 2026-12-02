import fsModule from 'node:fs';
import path from 'node:path';

const STATES = new Set(['idle', 'working', 'blocked']);

export function sessionDirsFromEnv(env = process.env, delimiter = path.delimiter) {
  const raw = env.ASIDE_PULSE_SESSION_DIRS || '';
  return raw.split(delimiter).map((dir) => dir.trim()).filter(Boolean);
}

export function createSessions({ dirs = [], now = () => Date.now(), staleAfterMs = 180_000, fs = fsModule } = {}) {
  function readStateFile(file) {
    try {
      const stat = fs.statSync(file);
      if (now() - stat.mtimeMs >= staleAfterMs) return null;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const state = parsed?.state;
      return STATES.has(state) ? state : null;
    } catch {
      return null;
    }
  }

  function read() {
    const counts = { idle: 0, working: 0, blocked: 0 };
    for (const dir of dirs) {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.json')) {
          const state = readStateFile(path.join(dir, entry.name));
          if (state) counts[state] += 1;
        } else if (entry.isDirectory()) {
          const state = readStateFile(path.join(dir, entry.name, 'status.json'));
          if (state) counts[state] += 1;
        }
      }
    }
    const state = counts.blocked > 0 ? 'blocked' : counts.working > 0 ? 'working' : 'idle';
    return { state, counts };
  }

  return { read };
}
