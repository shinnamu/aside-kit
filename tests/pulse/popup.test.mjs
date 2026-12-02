import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const popupSource = fs.readFileSync(path.join(rootDir, 'panel', 'extension', 'popup.js'), 'utf8');

class FakeNode {
  constructor(tag) {
    this.tag = tag;
    this.attrs = {};
    this.children = [];
    this.listeners = {};
    this.dataset = {};
    this.className = '';
    this.textContent = '';
    this.style = { setProperty() {} };
    this.classList = {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      contains(c) { return this.set.has(c); }
    };
  }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes.filter(Boolean); }
  click() {
    for (const fn of this.listeners.click || []) fn({ stopPropagation() {}, detail: 1 });
  }
}

function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const child of node.children || []) findNodes(child, pred, out);
  return out;
}

function bootPopup(send) {
  const root = new FakeNode('div');
  const document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => ({ tag: '#text', textContent: String(text), children: [] }),
    getElementById: () => null
  };
  const window = {
    __ASIDE_PULSE_PREVIEW__: true,
    matchMedia: () => ({ matches: true }),
    dispatchEvent() {},
    addEventListener() {}
  };
  const ctx = {
    window,
    document,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setInterval,
    clearInterval
  };
  vm.runInNewContext(popupSource, ctx);
  const popup = window.AsidePulsePopup.create(root, { send, poll: false });
  return { root, popup };
}

function snap(hotspotState) {
  return {
    ok: true,
    facts: {
      asideRunning: true,
      sleepDisabled: true,
      offline: false,
      power: { source: 'ac', percent: 90 },
      hotspot: { state: hotspotState, name: 'Example iPhone' }
    },
    prefs: { lowBattery: 20, routineLimit: 3, showHotspot: true }
  };
}

test('hotspot join locks spinner across polling refreshes and drops stale status after connect', async () => {
  let resolveJoin;
  let resolveStaleRefresh;
  let statusCall = 0;

  const { root, popup } = bootPopup((payload) => {
    if (payload.cmd === 'routines') return Promise.resolve({ ok: true, routines: [], counts: { active: 0 } });
    if (payload.cmd === 'status') {
      statusCall++;
      if (statusCall === 1) return Promise.resolve(snap('ready'));
      if (statusCall === 2) return Promise.resolve(snap('ready'));
      return new Promise((resolve) => { resolveStaleRefresh = resolve; });
    }
    if (payload.cmd === 'hotspot_join') {
      return new Promise((resolve) => { resolveJoin = resolve; });
    }
    return Promise.resolve({ ok: false });
  });

  await new Promise((r) => setTimeout(r, 10));
  const joinBtn = findNodes(root, (n) => n.tag === 'button' && n.textContent === 'Join')[0];
  assert.ok(joinBtn, 'initial Join button should render');

  joinBtn.click();
  let busyBtns = findNodes(root, (n) => n.tag === 'button' && n.className.includes('busy'));
  assert.equal(busyBtns.length, 1);
  assert.equal(busyBtns[0].attrs['aria-label'], 'Joining');

  await popup.refresh();
  busyBtns = findNodes(root, (n) => n.tag === 'button' && n.className.includes('busy'));
  assert.equal(busyBtns.length, 1, 'polling refresh during join must keep spinner locked');
  assert.equal(findNodes(root, (n) => n.tag === 'button' && n.textContent === 'Join').length, 0);

  const staleRefreshPromise = popup.refresh();
  resolveJoin(snap('connected'));
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(findNodes(root, (n) => n.tag === 'button' && n.className.includes('busy')).length, 0);
  assert.equal(findNodes(root, (n) => n.tag === 'button' && n.textContent === 'Disconnect').length, 1);
  assert.equal(findNodes(root, (n) => n.className === 'ap-dot on').length, 1);

  resolveStaleRefresh(snap('ready'));
  await staleRefreshPromise;
  assert.equal(findNodes(root, (n) => n.tag === 'button' && n.textContent === 'Disconnect').length, 1, 'stale pre-connect refresh must not revert connected state');
  assert.equal(findNodes(root, (n) => n.className === 'ap-dot on').length, 1);

  popup.destroy();
});

test('polling refreshes and clicks preserve button and switch DOM identity without redraw spam', async () => {
  const nativeCalls = { setTheme: 0, resize: 0 };
  const root = new FakeNode('div');
  const document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => ({ tag: '#text', textContent: String(text), children: [] }),
    getElementById: () => null
  };
  const window = {
    __ASIDE_PULSE_PREVIEW__: true,
    __ASIDE_PULSE_NATIVE__: {
      setTheme() { nativeCalls.setTheme++; },
      resize() { nativeCalls.resize++; }
    },
    matchMedia: () => ({ matches: true }),
    dispatchEvent() {},
    addEventListener() {}
  };
  const ctx = {
    window,
    document,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setInterval,
    clearInterval
  };
  vm.runInNewContext(popupSource, ctx);

  let currentSnap = snap('ready');
  const popup = window.AsidePulsePopup.create(root, {
    poll: false,
    send: (payload) => {
      if (payload.cmd === 'routines') {
        return Promise.resolve({
          ok: true,
          routines: [{ name: 'Morning', status: 'active', scheduleLabel: 'Daily 09:00' }],
          counts: { active: 1 }
        });
      }
      if (payload.cmd === 'status') return Promise.resolve(currentSnap);
      if (payload.cmd === 'set_prefs') {
        currentSnap = { ...currentSnap, prefs: { ...currentSnap.prefs, ...payload.prefs } };
        return Promise.resolve({ ok: true, prefs: currentSnap.prefs });
      }
      return Promise.resolve(currentSnap);
    }
  });

  await new Promise((r) => setTimeout(r, 10));
  const gearBefore = findNodes(root, (n) => n.className === 'ap-icon-btn')[0];
  const swBefore = findNodes(root, (n) => n.attrs['data-k'] === 'switch')[0];
  const joinBefore = findNodes(root, (n) => n.tag === 'button' && n.textContent === 'Join')[0];
  const rtToggleBefore = findNodes(root, (n) => n.attrs['data-k'] === 'routines-toggle')[0];
  const themeCallsBefore = nativeCalls.setTheme;
  const resizeCallsBefore = nativeCalls.resize;

  await popup.refresh();
  await popup.refresh();

  assert.equal(findNodes(root, (n) => n.className === 'ap-icon-btn')[0], gearBefore);
  assert.equal(findNodes(root, (n) => n.attrs['data-k'] === 'switch')[0], swBefore);
  assert.equal(findNodes(root, (n) => n.tag === 'button' && n.textContent === 'Join')[0], joinBefore);
  assert.equal(findNodes(root, (n) => n.attrs['data-k'] === 'routines-toggle')[0], rtToggleBefore);
  assert.equal(nativeCalls.setTheme, themeCallsBefore);
  assert.equal(nativeCalls.resize, resizeCallsBefore);

  rtToggleBefore.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(findNodes(root, (n) => n.attrs['data-k'] === 'routines-toggle')[0], rtToggleBefore);
  const rtItemBefore = findNodes(root, (n) => n.attrs['data-k'] === 'routine-item')[0];
  await popup.refreshRoutines();
  assert.equal(findNodes(root, (n) => n.attrs['data-k'] === 'routine-item')[0], rtItemBefore);

  gearBefore.click();
  const segBtn = findNodes(root, (n) => n.className === 'ap-seg-btn' && n.textContent === '10%')[0];
  segBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(findNodes(root, (n) => n.className === 'ap-seg-btn' && n.textContent === '10%')[0], segBtn);
  assert.equal(segBtn.attrs['aria-pressed'], 'true');

  popup.destroy();
});

test('popup CSS keeps hover binary without active shades or hover transitions', () => {
  const css = fs.readFileSync(path.join(rootDir, 'panel', 'extension', 'popup.css'), 'utf8');
  assert.equal(css.includes(':active'), false);
  assert.equal(css.includes('translate(1px, -1px)'), false);
  assert.equal(css.includes('transition: background-color 120ms'), false);
});

test('pre-warmed native popup pauses 2s polling while hidden and resumes only when shown', async () => {
  let intervals = 0;
  let clears = 0;
  const fakeInterval = () => { intervals += 1; return intervals; };
  const fakeClear = () => { clears += 1; };
  const root = new FakeNode('div');
  const document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (text) => ({ tag: '#text', textContent: String(text), children: [] }),
    getElementById: () => null
  };
  const window = {
    __ASIDE_PULSE_PREVIEW__: true,
    matchMedia: () => ({ matches: true }),
    dispatchEvent() {},
    addEventListener() {}
  };
  const ctx = {
    window,
    document,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setInterval: fakeInterval,
    clearInterval: fakeClear
  };
  vm.runInNewContext(popupSource, ctx);

  const popup = window.AsidePulsePopup.create(root, {
    startPolling: false,
    send: (payload) => {
      if (payload.cmd === 'routines') return Promise.resolve({ ok: true, routines: [], counts: { active: 0 } });
      return Promise.resolve(snap('ready'));
    }
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(intervals, 0, 'hidden pre-warmed panel must not start 2s polling');

  popup.resetToMain();
  assert.equal(intervals, 1, 'showing panel starts 2s polling');

  popup.resetView();
  assert.equal(clears, 1, 'hiding panel stops 2s polling');

  popup.destroy();
});
