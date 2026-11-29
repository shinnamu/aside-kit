import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createActiveSessionReader } from '../daemon/active-sessions.mjs';

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-sessions-'));
  const dbPath = path.join(dir, 'state.db');
  const sql = `
    create table sessions (id text primary key, title text, status text, archived_at integer, updated_at integer);
    create table session_turns (id integer primary key autoincrement, session_id text, user_message text);
    insert into sessions values ('active1', '열린 세션', 'working', null, 200);
    insert into sessions values ('closed1', '닫힌 세션', 'idle', null, 300);
    insert into sessions values ('archived1', '보관 세션', 'idle', 1, 400);
    insert into session_turns (session_id, user_message) values ('active1', '첫 메시지');
    insert into session_turns (session_id, user_message) values ('active1', 'verbatim 메시지\n줄바꿈 포함');
    insert into session_turns (session_id, user_message) values ('closed1', '닫힌 세션 메시지');
  `;
  execFileSync('/usr/bin/sqlite3', [dbPath, sql]);
  const statesPath = path.join(dir, 'session-states.json');
  fs.writeFileSync(statesPath, JSON.stringify({ closed1: { at: 1, reason: '', state: 'closed' } }));
  const flagsPath = path.join(dir, 'flags-snapshot.tsv');
  return { dir, dbPath, statesPath, flagsPath };
}

test('returns active sessions excluding closed and archived', () => {
  const { dbPath, statesPath } = makeFixture();
  const reader = createActiveSessionReader({ dbPath, statesPath, flagsPath: '/nonexistent/flags.tsv' });
  const result = reader.read();
  assert.equal(result.ok, true);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].sessionId, 'active1');
  assert.equal(result.sessions[0].status, 'working');
});

test('returns verbatim latest user_message including newlines', () => {
  const { dbPath, statesPath } = makeFixture();
  const reader = createActiveSessionReader({ dbPath, statesPath, flagsPath: '/nonexistent/flags.tsv' });
  const result = reader.read();
  assert.equal(result.sessions[0].userMessage, 'verbatim 메시지\n줄바꿈 포함');
});

test('reports missing database without throwing', () => {
  const reader = createActiveSessionReader({ dbPath: '/nonexistent/state.db', statesPath: '/nonexistent.json' });
  const result = reader.read();
  assert.equal(result.ok, false);
  assert.equal(result.detail, 'state.db missing');
});

test('keeps sessions when states file is unreadable', () => {
  const { dbPath } = makeFixture();
  const reader = createActiveSessionReader({ dbPath, statesPath: '/nonexistent.json', flagsPath: '/nonexistent/flags.tsv' });
  const result = reader.read();
  assert.equal(result.ok, true);
  assert.ok(result.sessions.some((s) => s.sessionId === 'active1'));
});

function makeFlagFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-sessions-flags-'));
  const dbPath = path.join(dir, 'state.db');
  const sql = `
    create table sessions (id text primary key, title text, status text, archived_at integer, updated_at integer);
    create table session_turns (id integer primary key autoincrement, session_id text, user_message text);
    insert into sessions values ('flagged1', '깃발 세션', 'idle', null, 200);
    insert into sessions values ('plain1', '일반 세션', 'working', null, 300);
    insert into session_turns (session_id, user_message) values ('flagged1', '깃발 메시지');
    insert into session_turns (session_id, user_message) values ('plain1', '일반 메시지');
  `;
  execFileSync('/usr/bin/sqlite3', [dbPath, sql]);
  const statesPath = path.join(dir, 'session-states.json');
  fs.writeFileSync(statesPath, '{}');
  const flagsPath = path.join(dir, 'flags-snapshot.tsv');
  return { dbPath, statesPath, flagsPath };
}

test('filters to flagged sessions when snapshot has ⚑ rows', () => {
  const { dbPath, statesPath, flagsPath } = makeFlagFixture();
  fs.writeFileSync(flagsPath, 'flagged1|idle|1795973208|⚑ aside / 깃발 세션\nplain1|working|1795973209|일반 세션\n');
  const reader = createActiveSessionReader({ dbPath, statesPath, flagsPath });
  const result = reader.read();
  assert.equal(result.ok, true);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].sessionId, 'flagged1');
  assert.equal(result.sessions[0].userMessage, '깃발 메시지');
  assert.ok(result.detail.includes('filtered by flags-snapshot'));
});

test('⚐ empty flag also counts as flagged', () => {
  const { dbPath, statesPath, flagsPath } = makeFlagFixture();
  fs.writeFileSync(flagsPath, 'flagged1|idle|1795973208|⚐ aside / 깃발 세션\n');
  const reader = createActiveSessionReader({ dbPath, statesPath, flagsPath });
  const result = reader.read();
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].sessionId, 'flagged1');
});

test('empty snapshot preserves fallback (all active sessions)', () => {
  const { dbPath, statesPath, flagsPath } = makeFlagFixture();
  fs.writeFileSync(flagsPath, '');
  const reader = createActiveSessionReader({ dbPath, statesPath, flagsPath });
  const result = reader.read();
  assert.equal(result.sessions.length, 2);
  assert.ok(!result.detail.includes('filtered by flags-snapshot'));
});

test('missing snapshot preserves fallback', () => {
  const { dbPath, statesPath } = makeFlagFixture();
  const reader = createActiveSessionReader({ dbPath, statesPath, flagsPath: '/nonexistent/flags-snapshot.tsv' });
  const result = reader.read();
  assert.equal(result.ok, true);
  assert.equal(result.sessions.length, 2);
});

test('snapshot without any ⚑/⚐ rows preserves fallback', () => {
  const { dbPath, statesPath, flagsPath } = makeFlagFixture();
  fs.writeFileSync(flagsPath, 'flagged1|idle|1795973208|✻ 다른 표시만 있는 세션\n');
  const reader = createActiveSessionReader({ dbPath, statesPath, flagsPath });
  const result = reader.read();
  assert.equal(result.sessions.length, 2);
});
