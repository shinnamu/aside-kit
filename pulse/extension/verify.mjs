#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync
} from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));

function walk(root) {
  const out = [];
  for (const entry of readdirSync(root)) {
    const p = join(root, entry);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function finish(results) {
  const failures = results.filter((r) => !r.ok);
  return { ok: failures.length === 0, results, failures };
}

export function verifyExtension() {
  const results = [];
  function check(name, ok, detail = '') {
    results.push({ name, ok: Boolean(ok), detail });
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    check('manifest.json parses', true);
  } catch (err) {
    check('manifest.json parses', false, err.message);
    return finish(results);
  }

  check('manifest_version 3', manifest.manifest_version === 3);
  check('manifest name Aside Pulse', manifest.name === 'Aside Pulse', manifest.name);
  check('manifest has no fixed key', !('key' in manifest));
  check(
    'permissions',
    JSON.stringify(manifest.permissions) === JSON.stringify(['nativeMessaging', 'alarms']),
    JSON.stringify(manifest.permissions)
  );
  check(
    'background module',
    manifest.background?.service_worker === 'background.js' && manifest.background?.type === 'module'
  );
  check('action popup', manifest.action?.default_popup === 'popup.html');

  const popupJs = readFileSync(join(dir, 'popup.js'), 'utf8');
  const popupCss = readFileSync(join(dir, 'popup.css'), 'utf8');
  const backgroundJs = readFileSync(join(dir, 'background.js'), 'utf8');
  const berlinTimezone = ['Europe/', 'Berlin'].join('');
  const legacyPrefix = ['t', 'g', '-'].join('');
  check('native host name', backgroundJs.includes('com.asidepulse.host'));
  check('popup.js uses set_workmode', popupJs.includes('set_workmode'));
  check('popup.js fetches routines cmd', popupJs.includes('cmd: "routines"'));
  check(
    'popup.js has routines dropdown markup',
    popupJs.includes('routines-toggle') &&
      popupJs.includes('routines-panel') &&
      popupJs.includes('aria-expanded')
  );
  check('popup.js uses local time without a hardcoded timezone', !popupJs.includes(berlinTimezone));
  check('popup.js uses Aside Pulse class prefix', !popupJs.includes(legacyPrefix));
  check(
    'popup.css styles routines dropdown',
    popupCss.includes('.ap-rt-section') && popupCss.includes('.ap-rt-panel')
  );
  check('popup.css uses Aside Pulse class prefix', !popupCss.includes(legacyPrefix));
  check(
    'background.js bypasses applyState for routines cmd',
    /msg\.payload\?\.cmd === ["']routines["']/.test(backgroundJs) &&
      /if\s*\(\s*msg\.payload\?\.cmd === ["']routines["']\s*\)\s*\{[\s\S]*?sendNative\(msg\.payload\)[\s\S]*?sendResponse\(res\)/.test(backgroundJs)
  );

  let tmpDir = null;
  try {
    tmpDir = mkdtempSync(join(os.tmpdir(), 'aside-pulse-verify-'));
    for (const f of ['background.js', 'icons.js', 'popup.js']) {
      const tmp = join(tmpDir, `${f}.mjs`);
      try {
        copyFileSync(join(dir, f), tmp);
        execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
        check(`syntax ${f}`, true);
      } catch (err) {
        check(`syntax ${f}`, false, String(err.stderr || err.message).slice(0, 200));
      }
    }
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }

  for (const s of [16, 32, 48, 128]) {
    const p = join(dir, 'icons', `icon-${s}.png`);
    if (!existsSync(p)) {
      check(`icon-${s}.png exists`, false);
      continue;
    }
    const buf = readFileSync(p);
    const sigOk = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    check(`icon-${s}.png`, sigOk && w === s && h === s, `${w}x${h} sig=${sigOk}`);
  }

  const html = readFileSync(join(dir, 'popup.html'), 'utf8');
  check('popup.html references popup.css', html.includes('popup.css') && existsSync(join(dir, 'popup.css')));
  check('popup.html references popup.js', html.includes('popup.js') && existsSync(join(dir, 'popup.js')));
  check('popup.html uses Aside Pulse root class', html.includes('class="ap"'));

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
    ['\uD55C'],
    ['\uB098\uBB34'],
    ['\uC720\uC9C4']
  ].map((parts) => parts.join('').toLowerCase());

  const hits = [];
  for (const file of walk(dir)) {
    const text = readFileSync(file, 'utf8').toLowerCase();
    for (const needle of forbidden) {
      if (text.includes(needle)) hits.push(`${file}: private marker`);
    }
  }
  check('extension privacy scan', hits.length === 0, hits.length ? `${hits.length} hit(s)` : '0 hits');

  return finish(results);
}

function printResults(verification) {
  for (const result of verification.results) {
    console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.detail ? ` — ${result.detail}` : ''}`);
  }
  console.log(verification.ok ? '\nALL PASS' : `\n${verification.failures.length} FAILED`);
}

const isMain =
  typeof process.argv[1] === 'string' &&
  existsSync(process.argv[1]) &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);

if (isMain) {
  const verification = verifyExtension();
  printResults(verification);
  process.exitCode = verification.ok ? 0 : 1;
}
