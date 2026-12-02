import test from 'node:test';
import assert from 'node:assert/strict';
import { renderActionImageData, toolbarStatus, toolbarTitle } from '../../panel/extension/icons.js';

function state(facts, extra = {}) {
  return { ok: true, facts: { asideRunning: true, ...facts }, ...extra };
}

test('toolbar status uses exact v10 titles, priority, and Aside palette colors', () => {
  assert.deepEqual(toolbarStatus({ ok: false }), {
    key: 'pulse-down',
    color: '#ff6467',
    title: 'Pulse isn’t running'
  });
  assert.equal(toolbarStatus(state({ asideRunning: false, sleepDisabled: false })).color, '#ff6467');
  assert.equal(toolbarStatus(state({ asideRunning: false, sleepDisabled: false })).title, 'Aside isn’t running');
  assert.deepEqual(toolbarStatus(state({ sleepDisabled: false })), {
    key: 'sleep',
    color: '#a1a1a1',
    title: 'Mac sleeps normally'
  });
  assert.deepEqual(toolbarStatus(state({ sleepDisabled: true, offline: true, lowBatteryWarning: true })), {
    key: 'offline',
    color: '#ff8904',
    title: 'No internet connection'
  });
  assert.deepEqual(toolbarStatus(state({
    sleepDisabled: true,
    lowBatteryWarning: true,
    power: { source: 'battery', percent: 22 }
  })), {
    key: 'low-battery',
    color: '#ff8904',
    title: 'Low battery · 22%'
  });
  assert.deepEqual(toolbarStatus(state({
    sleepDisabled: true,
    power: { source: 'battery', percent: 68 }
  })), {
    key: 'awake-battery',
    color: '#00d492',
    title: 'Awake · Battery 68%'
  });
  assert.equal(toolbarTitle(state({
    sleepDisabled: true,
    power: { source: 'ac', percent: 80 }
  })), 'Awake · Plugged in');
});

test('toolbar status uses light-theme Aside palette colors', () => {
  assert.equal(toolbarStatus({ ok: false, theme: 'light' }).color, '#e7000b');
  assert.equal(toolbarStatus(state({ sleepDisabled: false, theme: 'light' })).color, '#737373');
  assert.equal(toolbarStatus(state({ sleepDisabled: true, offline: true, theme: 'light' })).color, '#e17100');
  assert.equal(toolbarStatus(state({ sleepDisabled: true, theme: 'light' })).color, '#00bc7d');
  assert.equal(toolbarStatus({ ok: false, facts: { theme: 'light' } }).color, '#e7000b');
});

test('the toolbar icon is one filled 8pt dot with no ring or badge', () => {
  const contexts = [];
  class MockContext {
    constructor(canvas) {
      this.canvas = canvas;
      this.ops = [];
      contexts.push(this);
    }
    clearRect() { this.ops.push(['clear']); }
    beginPath() { this.ops.push(['begin']); }
    arc(x, y, r) { this.ops.push(['arc', x, y, r]); }
    fill() { this.ops.push(['fill', this.fillStyle]); }
    getImageData(x, y, width, height) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    }
  }
  class MockCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.ctx = new MockContext(this);
    }
    getContext(type) {
      return type === '2d' ? this.ctx : null;
    }
  }
  const previous = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = MockCanvas;
  try {
    const out = renderActionImageData(state({ sleepDisabled: true, power: { source: 'ac', percent: 80 } }));
    assert.deepEqual(Object.keys(out), ['16', '32']);
    const arcs = contexts.map((ctx) => ctx.ops.find((op) => op[0] === 'arc'));
    assert.deepEqual(arcs[0], ['arc', 8, 8, 4]);
    assert.deepEqual(arcs[1], ['arc', 16, 16, 8]);
    assert.equal(contexts.every((ctx) => ctx.ops.some((op) => op[0] === 'fill' && op[1] === '#00d492')), true);
    assert.equal(contexts.some((ctx) => typeof ctx.stroke === 'function' && ctx.ops.some((op) => op[0] === 'stroke')), false);
  } finally {
    globalThis.OffscreenCanvas = previous;
  }
});
