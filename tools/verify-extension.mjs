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
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

export function verifyExtension(dir) {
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
  const popupJs = readFileSync(join(dir, 'popup.js'), 'utf8');
  const popupCss = readFileSync(join(dir, 'popup.css'), 'utf8');
  const backgroundJs = readFileSync(join(dir, 'background.js'), 'utf8');
  check(
    'action handler uses native panel toggle with popup fallback',
    !manifest.action?.default_popup &&
      backgroundJs.includes('chrome.action.onClicked') &&
      backgroundJs.includes('toggle_panel') &&
      existsSync(join(dir, 'popup.html'))
  );
  const berlinTimezone = ['Europe/', 'Berlin'].join('');
  const legacyPrefix = ['t', 'g', '-'].join('');
  check('native host name', backgroundJs.includes('com.asidepulse.host'));
  check('popup.js uses set_awake', popupJs.includes('set_awake'));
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
    for (const f of ['background.js', 'icons.js', 'popup.js', 'custom.js']) {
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
  check('popup.html loads custom.css after popup.css', html.indexOf('custom.css') > html.indexOf('popup.css') && existsSync(join(dir, 'custom.css')));
  check('popup.html loads custom.js after popup.js', html.indexOf('custom.js') > html.indexOf('popup.js') && existsSync(join(dir, 'custom.js')));
  check('popup.js dispatches aside-pulse:render after render passes', popupJs.includes('aside-pulse:render'));
  check('popup.html uses Aside Pulse root class', html.includes('class="ap"'));
  check(
    'bundled variable fonts exist',
    existsSync(join(dir, 'fonts', 'InterVariable.latin.woff2')) &&
      existsSync(join(dir, 'fonts', 'Geist-Variable.woff2')) &&
      existsSync(join(dir, 'fonts', 'PretendardVariable.subset.woff2'))
  );
  check(
    'v10 fixed layout rails and compact card',
    popupCss.includes('width: 296px') &&
      popupCss.includes('min-height: 268px') &&
      popupCss.includes('padding: 0 12px 8px') &&
      popupCss.includes('margin-right: -5.5px') &&
      popupCss.includes('.ap.ap-compact')
  );
  check(
    'v10 popup vocabulary',
    popupJs.includes('Keep Mac awake') &&
      popupJs.includes('Personal Hotspot') &&
      popupJs.includes('Pulse isn’t running') &&
      popupJs.includes('No internet connection') &&
      popupJs.includes('Battery auto-sleep')
  );
  check(
    'popup matches red-over-sleep priority and Aside routines URL',
    popupJs.includes('const asideErr = !derived.asideRunning;') &&
      popupJs.includes('chrome-extension://fjdhphbdlfjogobdofoaagnlnkoibdge/main.html#/u/0/settings/routines')
  );
  const iconsJs = readFileSync(join(dir, 'icons.js'), 'utf8');
  check(
    'icons use Aside palette filled-dot colors without ring or badge',
    iconsJs.includes('#ff6467') &&
      iconsJs.includes('#e7000b') &&
      iconsJs.includes('#a1a1a1') &&
      iconsJs.includes('#737373') &&
      iconsJs.includes('#ff8904') &&
      iconsJs.includes('#e17100') &&
      iconsJs.includes('#00d492') &&
      iconsJs.includes('#00bc7d') &&
      !iconsJs.includes('stroke(') &&
      !iconsJs.includes('badge')
  );
  check(
    'background applies native failure state immediately',
    /catch\s*\(async \(err\)|catch\s*\(async \(err\)/.test(backgroundJs) ||
      /const state = \{ ok: false, error: err\.message \}[\s\S]*?applyState\(state\)/.test(backgroundJs)
  );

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
    ['awake', '-bar'],
    ['\uD55C'],
    ['\uB098\uBB34'],
    ['\uC720\uC9C4']
  ].map((parts) => parts.join('').toLowerCase());

  const hits = [];
  const userSlots = new Set(['custom.css', 'custom.js']);
  for (const file of walk(dir)) {
    if (userSlots.has(file.split('/').pop())) continue;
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
  const target = process.argv[2];
  if (!target) {
    console.error('usage: node tools/verify-extension.mjs <extension dir>');
    process.exit(2);
  }
  const verification = verifyExtension(target);
  printResults(verification);
  process.exitCode = verification.ok ? 0 : 1;
}
