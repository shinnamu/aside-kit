import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { VALID_MODES } from '../daemon/measure.mjs';
import { toolbarTitle } from '../extension/icons.js';
import { verifyExtension } from '../extension/verify.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionId = 'a'.repeat(32);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir)) {
    const p = path.join(dir, entry);
    const st = fs.statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function copyInstallFixture(destination) {
  fs.mkdirSync(path.join(destination, 'native-host'), { recursive: true });
  fs.mkdirSync(path.join(destination, 'daemon'), { recursive: true });
  for (const file of ['install.sh', 'com.asidepulse.daemon.plist.example']) {
    fs.copyFileSync(path.join(root, file), path.join(destination, file));
  }
  fs.copyFileSync(
    path.join(root, 'native-host', 'aside-pulse-host.mjs'),
    path.join(destination, 'native-host', 'aside-pulse-host.mjs')
  );
  fs.copyFileSync(
    path.join(root, 'daemon', 'server.mjs'),
    path.join(destination, 'daemon', 'server.mjs')
  );
  fs.chmodSync(path.join(destination, 'install.sh'), 0o755);
}

function installerEnv(fixture) {
  return {
    ...process.env,
    HOME: path.join(fixture, 'home'),
    ASIDE_PULSE_STATE_DIR: path.join(fixture, 'state')
  };
}

describe('aside-pulse integration verification', () => {
  it('passes the reusable extension verification', () => {
    const verification = verifyExtension();
    assert.equal(
      verification.ok,
      true,
      verification.failures.map((f) => `${f.name}: ${f.detail}`).join('\n')
    );
    const extensionFiles = fs.readdirSync(path.join(root, 'extension'));
    assert.equal(extensionFiles.some((f) => f.startsWith('.check-')), false);
  });

  it('toolbarTitle reflects disconnected, sleep, on_close, and while_open states', () => {
    assert.equal(toolbarTitle({ ok: false }), 'Aside Pulse · Disconnected');
    assert.equal(toolbarTitle({ ok: false, facts: { sleepDisabled: true, awakeScope: 'on_close' } }), 'Aside Pulse · Disconnected');

    assert.equal(toolbarTitle({ ok: true, facts: { sleepDisabled: false } }), 'Aside Pulse · Sleep');
    assert.equal(toolbarTitle({ ok: true, lit: false }), 'Aside Pulse · Sleep');
    assert.equal(toolbarTitle(null), 'Aside Pulse · Sleep');
    assert.equal(toolbarTitle({}), 'Aside Pulse · Sleep');

    const onCloseFacts = { sleepDisabled: true, pmsetSleepDisabled: true, awakeScope: 'on_close' };
    assert.equal(toolbarTitle({ ok: true, facts: onCloseFacts }), 'Aside Pulse · Awake on close');

    const whileOpenFacts = { sleepDisabled: true, caffeinateRunning: true, awakeScope: 'while_open' };
    assert.equal(toolbarTitle({ ok: true, facts: whileOpenFacts }), 'Aside Pulse · Awake while open');
    // workmode is the fallback source for awakeScope
    assert.equal(
      toolbarTitle({ ok: true, facts: { sleepDisabled: true }, workmode: { awakeScope: 'while_open' } }),
      'Aside Pulse · Awake while open'
    );
    assert.equal(
      toolbarTitle({ ok: true, facts: { sleepDisabled: true }, workmode: { awakeScope: 'on_close' } }),
      'Aside Pulse · Awake on close'
    );
    // lit-only snapshots without facts default to the honest while_open title
    assert.equal(toolbarTitle({ ok: true, lit: true }), 'Aside Pulse · Awake while open');
  });

  it('keeps contracts, modes, and part ids aligned', () => {
    const identity = JSON.parse(fs.readFileSync(path.join(root, 'contracts', 'identity.json'), 'utf8'));
    const parts = JSON.parse(fs.readFileSync(path.join(root, 'contracts', 'parts.json'), 'utf8'));
    const schema = fs.readFileSync(path.join(root, 'contracts', 'schema.md'), 'utf8');
    const legacyMode = ['input', '_source'].join('');

    assert.equal(identity.nativeHostName, 'com.asidepulse.host');
    assert.equal(identity.bundleId, 'com.asidepulse.host');
    assert.equal(identity.daemonHost, '127.0.0.1');
    assert.equal('workmodeSetPath' in identity, false);
    assert.deepEqual(VALID_MODES, ['aside_awake', 'agent_working']);
    assert.deepEqual(
      parts.parts.map((p) => p.id).sort(),
      ['aside', 'aside-pulse', 'awake']
    );
    assert.equal(schema.includes('aside_awake'), true);
    assert.equal(schema.includes('agent_working'), true);
    assert.equal(schema.includes(legacyMode), false);
  });

  it('keeps the launchd example as a placeholder-only template', () => {
    const example = fs.readFileSync(path.join(root, 'com.asidepulse.daemon.plist.example'), 'utf8');
    const localHomePrefix = ['/', 'Users', '/'].join('');
    const placeholders = [...new Set(example.match(/__[A-Z_]+__/g) ?? [])].sort();
    assert.deepEqual(placeholders, ['__DAEMON_PATH__', '__NODE_PATH__', '__STATE_DIR__']);
    assert.equal(example.includes(localHomePrefix), false);
  });

  it('checks install.sh syntax', () => {
    execFileSync('bash', ['-n', path.join(root, 'install.sh')], { stdio: 'pipe' });
  });

  it('dry-run does not write the local launchd plist or native host files', () => {
    const fixture = makeTempDir('aside-pulse-install-dry-');
    try {
      copyInstallFixture(fixture);
      const targetDir = path.join(fixture, 'hosts');
      const output = execFileSync(path.join(fixture, 'install.sh'), [
        '--ext-id', extensionId,
        '--dir', targetDir,
        '--dry-run'
      ], {
        env: installerEnv(fixture),
        encoding: 'utf8',
        timeout: 10_000
      });
      assert.match(output, /dry run: would write launchd plist:/);
      assert.equal(fs.existsSync(path.join(fixture, 'com.asidepulse.daemon.plist')), false);
      assert.equal(fs.existsSync(targetDir), false);
      assert.equal(fs.existsSync(path.join(fixture, 'state')), false);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('rejects --ext-id and --dir when the value is missing', () => {
    const fixture = makeTempDir('aside-pulse-install-args-');
    try {
      copyInstallFixture(fixture);
      for (const args of [['--ext-id'], ['--ext-id', extensionId, '--dir']]) {
        const result = spawnSync(path.join(fixture, 'install.sh'), args, {
          env: installerEnv(fixture),
          encoding: 'utf8',
          timeout: 10_000
        });
        assert.equal(result.status, 2, `expected exit 2 for ${args.join(' ')}`);
        assert.match(result.stderr, /requires a value/);
      }
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('expands a tilde --dir argument against HOME', () => {
    const fixture = makeTempDir('aside-pulse-install-tilde-');
    try {
      copyInstallFixture(fixture);
      const output = execFileSync(path.join(fixture, 'install.sh'), [
        '--ext-id', extensionId,
        '--dir', '~/tilde-hosts',
        '--dry-run'
      ], {
        env: installerEnv(fixture),
        encoding: 'utf8',
        timeout: 10_000
      });
      const home = path.join(fixture, 'home');
      assert.match(output, new RegExp(`would create directory: ${home.replaceAll('/', '\\/')}\\/tilde-hosts`));
      assert.equal(output.includes('~'), false);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('exports ASIDE_PULSE_STATE_DIR and a non-empty ASIDE_WORKMODE_CMD in the launcher wrapper', () => {
    const fixture = makeTempDir('aside-pulse-install-wrapper-');
    try {
      copyInstallFixture(fixture);
      const targetDir = path.join(fixture, 'hosts');
      const env = installerEnv(fixture);
      const plain = execFileSync(path.join(fixture, 'install.sh'), [
        '--ext-id', extensionId,
        '--dir', targetDir,
        '--dry-run'
      ], { env, encoding: 'utf8', timeout: 10_000 });
      assert.match(plain, new RegExp(`export ASIDE_PULSE_STATE_DIR='${path.join(fixture, 'state').replaceAll('/', '\\/')}'`));
      assert.equal(plain.includes('export ASIDE_WORKMODE_CMD'), false);

      const withCmd = execFileSync(path.join(fixture, 'install.sh'), [
        '--ext-id', extensionId,
        '--dir', targetDir,
        '--dry-run'
      ], {
        env: { ...env, ASIDE_WORKMODE_CMD: '/usr/local/bin/custom-workmode' },
        encoding: 'utf8',
        timeout: 10_000
      });
      assert.match(withCmd, /export ASIDE_WORKMODE_CMD='\/usr\/local\/bin\/custom-workmode'/);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('install writes a resolved local plist without modifying the example', () => {
    const fixture = makeTempDir('aside-pulse-install-');
    try {
      copyInstallFixture(fixture);
      const targetDir = path.join(fixture, 'hosts');
      const examplePath = path.join(fixture, 'com.asidepulse.daemon.plist.example');
      const before = fs.readFileSync(examplePath, 'utf8');

      execFileSync(path.join(fixture, 'install.sh'), [
        '--ext-id', extensionId,
        '--dir', targetDir
      ], {
        env: installerEnv(fixture),
        encoding: 'utf8',
        timeout: 10_000
      });

      assert.equal(fs.readFileSync(examplePath, 'utf8'), before);
      const localPlistPath = path.join(fixture, 'com.asidepulse.daemon.plist');
      assert.equal(fs.existsSync(localPlistPath), true);
      const localPlist = fs.readFileSync(localPlistPath, 'utf8');
      assert.equal(localPlist.includes('__NODE_PATH__'), false);
      assert.equal(localPlist.includes('__DAEMON_PATH__'), false);
      assert.equal(localPlist.includes('__STATE_DIR__'), false);
      assert.equal(localPlist.includes(path.join(fixture, 'daemon', 'server.mjs')), true);
      assert.equal(localPlist.includes(path.join(fixture, 'state')), true);
      assert.equal(fs.statSync(localPlistPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(fixture, 'state')).mode & 0o777, 0o700);

      const manifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'com.asidepulse.host.json'), 'utf8'));
      assert.equal(manifest.name, 'com.asidepulse.host');
      assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${extensionId}/`]);
      assert.equal(fs.existsSync(path.join(targetDir, 'aside-pulse-host')), true);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('has no private remnants or local machine paths in tracked package files', () => {
    const forbidden = [
      ['tiny', 'green'],
      ['t', 'g', '-'],
      ['Europe/', 'Berlin'],
      ['is', 'Korean'],
      ['input', '_source'],
      ['input', 'Label'],
      ['led', 'Inverted'],
      ['caps', 'LockControllerRunning'],
      ['Tail', 'scale'],
      ['na', 'mushin'],
      ['shin', 'namu'],
      ['/', 'Users', '/'],
      ['ts', '.net'],
      ['.ro', 'bots'],
      ['security find-generic', '-password'],
      ['ohmbajljaeiollpag', 'fkoibfhlipmeghc'],
      ['mag', 'pie'],
      ['bat', 'fi'],
      ['workmode', '-bar'],
      ['\uB098\uBB34'],
      ['\uC720\uC9C4']
    ].map((parts) => parts.join('').toLowerCase());

    const hits = [];
    let scannedFiles = 0;
    for (const file of walk(root)) {
      const rel = path.relative(root, file);
      if (rel === 'com.asidepulse.daemon.plist' || rel.endsWith('.log')) continue;
      scannedFiles += 1;
      const text = fs.readFileSync(file, 'utf8').toLowerCase();
      for (const needle of forbidden) {
        if (text.includes(needle)) hits.push(rel);
      }
      if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) hits.push(rel);
    }
    assert.equal(scannedFiles > 0, true);
    assert.deepEqual([...new Set(hits)], []);
  });
});
