import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  equalWeights,
  loadSidebarWidth,
  loadSplitWeights,
  normalizeWeights,
  resizeAdjacent,
  saveSidebarWidth,
  saveSplitWeights,
  toWeights,
} from '../src/ui/terminal_resize.mjs';

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}
const skipDom = !JSDOM && 'jsdom not installed';

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

function withStorage(storage, fn) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  try {
    return fn();
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else delete globalThis.localStorage;
  }
}

// ---- Pure helpers --------------------------------------------------------------------------------

test('clampSidebarWidth keeps the list usable: a minimum, 60% of the panel at most, never above the hard cap', () => {
  assert.equal(clampSidebarWidth(40, 800), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSidebarWidth(200, 800), 200);
  assert.equal(clampSidebarWidth(700, 800), 480); // hard cap (60% would be 480 too)
  assert.equal(clampSidebarWidth(700, 500), 300); // 60% of a narrow panel
  assert.equal(clampSidebarWidth(700, 100), SIDEBAR_MIN_WIDTH); // a tiny panel never goes below the minimum
  assert.equal(clampSidebarWidth(900, 0), SIDEBAR_MAX_WIDTH); // not laid out yet
  assert.equal(clampSidebarWidth('abc', 800), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(clampSidebarWidth(150.6, 800), 151);
});

test('resizeAdjacent moves the border: one pane grows by what the other loses, neither goes under the minimum', () => {
  assert.deepEqual(resizeAdjacent([300, 300], 0, 60), [360, 240]);
  assert.deepEqual(resizeAdjacent([300, 300], 0, -60), [240, 360]);
  assert.deepEqual(resizeAdjacent([300, 300], 0, 10000), [520, 80]);
  assert.deepEqual(resizeAdjacent([300, 300], 0, -10000), [80, 520]);
  // Only the two neighbours change
  assert.deepEqual(resizeAdjacent([200, 300, 100], 1, -50), [200, 250, 150]);
  // A pane already under the minimum cannot shrink further, but can still grow
  assert.deepEqual(resizeAdjacent([50, 300], 0, -20), [50, 300]);
  assert.deepEqual(resizeAdjacent([50, 300], 0, 40), [90, 260]);
  // Total is preserved, bad input is harmless
  assert.deepEqual(resizeAdjacent([300, 300], 0, Number.NaN), [300, 300]);
  assert.deepEqual(resizeAdjacent([300], 0, 10), [300]);
});

test('weights: fractions of the measured widths, equal fallback, and validation', () => {
  assert.deepEqual(toWeights([360, 240]), [0.6, 0.4]);
  assert.equal(toWeights([0, 0]), null); // nothing laid out yet (hidden / tests)
  assert.equal(toWeights([100, 0]), null);
  assert.deepEqual(equalWeights(4), [0.25, 0.25, 0.25, 0.25]);
  assert.deepEqual(normalizeWeights([0.6, 0.4], 2), [0.6, 0.4]);
  assert.equal(normalizeWeights([0.6, 0.4], 3), null);
  assert.equal(normalizeWeights([1, 0], 2), null);
  assert.equal(normalizeWeights(null, 2), null);
});

test('sidebar width and split proportions persist, ignore corrupt data and survive missing storage', () => {
  withStorage(fakeStorage(), () => {
    assert.equal(loadSidebarWidth(), SIDEBAR_DEFAULT_WIDTH);
    saveSidebarWidth(260);
    assert.equal(loadSidebarWidth(), 260);
    saveSidebarWidth(5); // clamped on the way in
    assert.equal(loadSidebarWidth(), SIDEBAR_MIN_WIDTH);

    assert.equal(loadSplitWeights(2), null);
    saveSplitWeights(2, [0.7, 0.3]);
    saveSplitWeights(3, [0.5, 0.25, 0.25]);
    assert.deepEqual(loadSplitWeights(2), [0.7, 0.3]);
    assert.deepEqual(loadSplitWeights(3), [0.5, 0.25, 0.25]);
    assert.equal(loadSplitWeights(4), null);
    saveSplitWeights(2, [1, 0]); // invalid: ignored, the last good value stays
    assert.deepEqual(loadSplitWeights(2), [0.7, 0.3]);
  });
  withStorage(fakeStorage({ 'sidekick:terminalSidebarWidth': '{bad', 'sidekick:terminalSplitWeights': 'nope' }), () => {
    assert.equal(loadSidebarWidth(), SIDEBAR_DEFAULT_WIDTH);
    assert.equal(loadSplitWeights(2), null);
    saveSplitWeights(2, [0.5, 0.5]); // recovers from the corrupt value
    assert.deepEqual(loadSplitWeights(2), [0.5, 0.5]);
  });
  withStorage(undefined, () => {
    assert.equal(loadSidebarWidth(), SIDEBAR_DEFAULT_WIDTH);
    saveSidebarWidth(200);
    saveSplitWeights(2, [0.5, 0.5]);
    assert.equal(loadSplitWeights(2), null);
  });
});

// ---- Drawer integration --------------------------------------------------------------------------

function setupDom() {
  const html = `<!doctype html><html><body>
    <div id="workbenchContent"><main id="editorPane">
      <div id="termSash" hidden></div>
      <section id="terminalDrawer" hidden>
        <div id="termCompactTabs"></div>
        <button id="btnTermNew"></button><button id="btnTermProfiles"></button><button id="btnTermMore"></button>
        <button id="btnTermMax"></button><button id="btnTermClose"></button>
        <div class="term-body">
          <div id="termViewport"></div>
          <div id="termSidebarSash"></div>
          <aside id="termSidebar"></aside>
        </div>
      </section>
    </main></div>
  </body></html>`;
  const dom = new JSDOM(html, { pretendToBeVisual: true, url: 'http://localhost/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.HTMLCanvasElement.prototype.getContext = () => ({
    fillRect() {}, clearRect() {}, measureText: (t) => ({ width: String(t || '').length * 8 }), save() {}, restore() {}, scale() {},
    fillText() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, rect() {}, clip() {}, setTransform() {},
  });
  const g = globalThis;
  const saved = {};
  const set = (k, v) => {
    saved[k] = Object.getOwnPropertyDescriptor(g, k);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  };
  set('window', window);
  set('document', window.document);
  set('getComputedStyle', window.getComputedStyle.bind(window));
  set('navigator', { platform: 'MacIntel', userAgent: 'Mac', clipboard: { writeText: async () => {} } });
  set('requestAnimationFrame', (fn) => setTimeout(fn, 0));
  set('cancelAnimationFrame', (id) => clearTimeout(id));
  set('ResizeObserver', undefined);
  set('WebSocket', class FakeWs {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => this.onopen?.());
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  });
  return {
    window,
    restore() {
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(g, k, d);
        else delete g[k];
      }
      window.close();
    },
  };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
// style.flex is normalised by the engine ('0.6 1 0px'): compare the grow factor
const grow = (el) => Number.parseFloat(el.style.flex);
const ptr = (clientX) => ({ button: 0, buttons: 1, pointerId: 1, clientX, preventDefault() {} });

test('split terminals and the terminals list can be resized by dragging, and reset by double-click', { skip: skipDom }, async () => {
  const env = setupDom();
  const storage = fakeStorage();
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  let ctrl = null;
  try {
    const esbuild = (await import('esbuild')).default;
    const bundled = await esbuild.build({
      entryPoints: [join(process.cwd(), 'src/ui/terminal_drawer.mjs')],
      bundle: true,
      format: 'esm',
      write: false,
      plugins: [
        {
          name: 'stub-xterm',
          setup(build) {
            build.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, (args) => ({ path: args.path, namespace: 'stub-xterm' }));
            build.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, (args) => ({
              contents:
                args.path === '@xterm/xterm'
                  ? `export class Terminal {
                      constructor() { this.cols = 80; this.rows = 24; this.options = {}; }
                      loadAddon() {} open(el) { el.appendChild(document.createElement('div')).className = 'xterm'; } write() {} focus() {}
                      reset() {} dispose() {} hasSelection() { return false; } attachCustomKeyEventHandler() {} onData() {}
                    }`
                  : `export class FitAddon { fit() {} }`,
              loader: 'js',
            }));
          },
        },
      ],
    });
    const modUrl = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text, 'utf8').toString('base64')}`;
    const { createTerminalController } = await import(modUrl);
    const serverSessions = new Map();
    let seq = 1;
    const ws = '/proj/a';
    ctrl = createTerminalController({
      callTool: async (name, args) => {
        if (name === 'sidekick_term_io') {
          if (args.action === 'list') return { sessions: [...serverSessions.values()] };
          return { ok: true };
        }
        if (name === 'sidekick_term_open') {
          const id = `term_${seq++}`;
          const sv = { sessionId: id, kind: 'local', title: 'zsh', cwd: args.cwd || ws, projectRoot: ws, projectRoots: [ws], alive: true };
          serverSessions.set(id, sv);
          return { ...sv, reused: false, wsUrl: 'ws://127.0.0.1:9999' };
        }
        return {};
      },
      getWorkspace: () => ws,
      getWorkspaces: () => [ws],
      getDefaultTerminalCwd: () => ws,
      getSettings: () => ({}),
      showToast: () => {},
      onStateChange: () => {},
    });
    ctrl.mount();
    await ctrl.toggleDrawer();
    document.getElementById('termSidebar').onclick({ target: document.querySelector('[data-term-split-id]'), stopPropagation() {} });
    await tick();

    const panes = [...document.querySelectorAll('.term-pane')];
    assert.equal(panes.length, 2);
    assert.equal(panes[0].querySelector('.term-pane-sash'), null, 'the first pane has no border to drag');
    const sash = panes[1].querySelector('.term-pane-sash');
    assert.ok(sash, 'every pane after the first carries a draggable border');
    assert.equal(grow(panes[0]), 0.5);
    for (const p of panes) Object.defineProperty(p, 'offsetWidth', { value: 300, configurable: true });

    // Drag the border 60px to the right: 360 / 240
    sash.onpointerdown(ptr(500));
    sash.onpointermove(ptr(560));
    assert.equal(grow(panes[0]), 0.6);
    assert.equal(grow(panes[1]), 0.4);
    sash.onpointerup({});
    assert.deepEqual(JSON.parse(storage.getItem('sidekick:terminalSplitWeights'))['2'], [0.6, 0.4]);

    // A re-render (focus change, resize, sync) keeps the chosen proportions and does not duplicate the border
    ctrl.syncLayout();
    assert.equal(grow(panes[0]), 0.6);
    assert.equal(panes[1].querySelectorAll('.term-pane-sash').length, 1);

    // Dragging far enough stops at the minimum width of the other terminal
    sash.onpointerdown(ptr(500));
    sash.onpointermove(ptr(10500));
    sash.onpointerup({});
    const [a, b] = panes.map((p) => Number.parseFloat(p.style.flex));
    assert.ok(Math.abs(b / (a + b) - 80 / 600) < 1e-6, `right pane keeps 80px of 600 (got ${b / (a + b)})`);

    // Double-click resets to equal widths
    sash.ondblclick();
    assert.equal(grow(panes[0]), 0.5);
    assert.deepEqual(JSON.parse(storage.getItem('sidekick:terminalSplitWeights'))['2'], [0.5, 0.5]);

    // The terminals list: dragging its left edge sets its width
    const listSash = document.getElementById('termSidebarSash');
    const drawer = document.getElementById('terminalDrawer');
    listSash.parentElement.getBoundingClientRect = () => ({ width: 800, right: 800, left: 0, top: 0, bottom: 0, height: 0 });
    assert.equal(drawer.style.getPropertyValue('--sk-term-sidebar-w'), '176px');
    listSash.onpointerdown(ptr(620));
    listSash.onpointermove(ptr(600)); // right edge 800 - 600
    assert.equal(drawer.style.getPropertyValue('--sk-term-sidebar-w'), '200px');
    listSash.onpointermove(ptr(790)); // too narrow: clamped to the minimum
    assert.equal(drawer.style.getPropertyValue('--sk-term-sidebar-w'), `${SIDEBAR_MIN_WIDTH}px`);
    listSash.onpointermove(ptr(100)); // too wide: 60% of the panel
    assert.equal(drawer.style.getPropertyValue('--sk-term-sidebar-w'), '480px');
    listSash.onpointermove(ptr(560));
    listSash.onpointerup({});
    assert.equal(JSON.parse(storage.getItem('sidekick:terminalSidebarWidth')), 240);
    ctrl.syncLayout(); // chrome re-render keeps it
    assert.equal(drawer.style.getPropertyValue('--sk-term-sidebar-w'), '240px');
    listSash.ondblclick();
    assert.equal(drawer.style.getPropertyValue('--sk-term-sidebar-w'), '176px');
    assert.equal(JSON.parse(storage.getItem('sidekick:terminalSidebarWidth')), 176);
  } finally {
    ctrl?.disposeAll();
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else delete globalThis.localStorage;
    env.restore();
  }
});
