import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SQL_ACTIVE_SESSIONS = `select id, title, status, updated_at from sessions
  where archived_at is null order by updated_at desc`;
const SQL_LATEST_TURN = `select user_message from session_turns
  where session_id = ? order by id desc limit 1`;

function querySqliteReadonly(dbPath, sql, params = []) {
  // sqlite3 CLI in read-only mode: WAL-safe, never writes or locks the database.
  const finalSql = sql.replace(/\?/g, () => `'${String(params.shift() ?? '').replace(/'/g, "''")}'`);
  const out = execFileSync(
    '/usr/bin/sqlite3',
    ['-readonly', '-json', dbPath, finalSql],
    { timeout: 3000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }
  );
  const text = String(out ?? '').trim();
  return text ? JSON.parse(text) : [];
}

function loadFlaggedIds(flagsPath) {
  // flags-snapshot.tsv lines: <sessionId>|<state>|<epoch>|<title-with-flags>
  // A session is preferred when its title carries ⚑ or ⚐. Missing/empty file
  // or no flagged rows means "no preference" and callers keep the fallback.
  try {
    const text = fs.readFileSync(flagsPath, 'utf8');
    const flagged = new Set();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const [id, , , ...titleParts] = line.split('|');
      const title = titleParts.join('|');
      if (id && (title.includes('\u2691') || title.includes('\u2690'))) flagged.add(id.trim());
    }
    return { flagged, present: true };
  } catch {
    return { flagged: new Set(), present: false };
  }
}

function loadClosedStates(statesPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statesPath, 'utf8'));
    const closed = new Set();
    for (const [id, entry] of Object.entries(parsed)) {
      if (entry?.state === 'closed') closed.add(id);
    }
    return { closed, ok: true };
  } catch {
    return { closed: new Set(), ok: false };
  }
}

export function createActiveSessionReader(options = {}) {
  const homeDir = options.homeDir ?? os.homedir();
  const dbPath = options.dbPath ?? path.join(homeDir, '.aside', 'u', '0', 'state.db');
  const statesPath =
    options.statesPath ??
    path.join(homeDir, 'Library', 'Application Support', 'robots', 'session-dots', 'session-states.json');
  const flagsPath =
    options.flagsPath ??
    path.join(homeDir, 'Library', 'Application Support', 'robots', 'session-dots', 'flags-snapshot.tsv');
  const query = options.query ?? querySqliteReadonly;

  function read() {
    const base = { ok: false, sessions: [], detail: 'unavailable' };
    try {
      fs.statSync(dbPath);
    } catch {
      return { ...base, detail: 'state.db missing' };
    }
    try {
      const rows = query(dbPath, SQL_ACTIVE_SESSIONS, []);
      const { closed, ok: statesOk } = loadClosedStates(statesPath);
      const { flagged } = loadFlaggedIds(flagsPath);
      const useFlagFilter = flagged.size > 0;
      const sessions = [];
      for (const row of rows) {
        if (!row?.id || closed.has(String(row.id))) continue;
        if (useFlagFilter && !flagged.has(String(row.id))) continue;
        let userMessage = null;
        try {
          const turns = query(dbPath, SQL_LATEST_TURN, [String(row.id)]);
          userMessage = typeof turns?.[0]?.user_message === 'string' ? turns[0].user_message : null;
        } catch {
          userMessage = null;
        }
        sessions.push({
          sessionId: String(row.id),
          title: typeof row.title === 'string' ? row.title : null,
          status: typeof row.status === 'string' ? row.status : null,
          updatedAt: typeof row.updated_at === 'number' ? row.updated_at : null,
          userMessage
        });
      }
      return {
        ok: true,
        sessions,
        detail: `${sessions.length} active session(s)${useFlagFilter ? '; filtered by flags-snapshot' : ''}${statesOk ? '' : '; session-states.json unreadable'}`
      };
    } catch (err) {
      return { ...base, detail: String(err?.message ?? err).slice(0, 200) };
    }
  }

  return { dbPath, statesPath, flagsPath, read };
}
