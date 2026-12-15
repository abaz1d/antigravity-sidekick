import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TerminalManager } from '../src/terminal.mjs';

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}

const skipDom = !JSDOM && 'jsdom not installed';

function setupDom() {
  const html = `<!doctype html><html><body>
    <div id="workbenchContent">
      <main id="editorPane">
        <div id="termSash" hidden></div>
        <section id="terminalDrawer" hidden>
          <div id="termCompactTabs"></div>
          <button id="btnTermNew"></button>
          <button id="btnTermProfiles"></button>
          <button id="btnTermMore"></button>
          <button id="btnTermMax"></button>
          <button id="btnTermClose"></button>
          <div id="termViewport"></div>
          <aside id="termSidebar"></aside>
        </section>
      </main>
    </div>
  </body></html>`;
  const dom = new JSDOM(html, { pretendToBeVisual: true, url: 'http://localhost/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.HTMLCanvasElement.prototype.getContext = () => ({
    fillRect() {},
    clearRect() {},
    measureText: (t) => ({ width: String(t || '').length * 8 }),
    save() {},
    restore() {},
    scale() {},
    fillText() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    rect() {},
    clip() {},
    setTransform() {},
  });
  const g = globalThis;
  const saved = {};
  const set = (k, v) => {
    saved[k] = Object.getOwnPropertyDescriptor(g, k);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  };
  set('window', window);
  set('document', window.document);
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

test('the narrow-panel terminal dropdown lists every terminal with aligned names, a check on the active one and split connectors', { skip: skipDom }, async () => {
  const env = setupDom();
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
            build.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, (args) => ({
              path: args.path,
              namespace: 'stub-xterm',
            }));
            build.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, (args) => ({
              contents:
                args.path === '@xterm/xterm'
                  ? `export class Terminal {
                      constructor() { this.cols = 80; this.rows = 24; this.options = {}; }
                      loadAddon() {}
                      open(el) { el.innerHTML = '<div class="xterm"></div>'; }
                      write() {}
                      focus() {}
                      reset() {}
                      dispose() {}
                      hasSelection() { return false; }
                      attachCustomKeyEventHandler(fn) { (globalThis.__skKeyHandlers ||= []).push(fn); }
                      onData() {}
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
    const wsA = '/proj/app-a';
    let seq = 1;
    let menu = null;
    let menuVisible = false;
    let activeOnClose = null;
    let openMenuCalls = 0;
    const closeMenu = () => {
      menuVisible = false;
      const cb = activeOnClose;
      activeOnClose = null;
      cb?.();
    };
    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') return a.action === 'list' ? { sessions: [] } : {};
        if (name === 'sidekick_term_open') {
          const id = `term_${seq++}`;
          return { sessionId: id, kind: 'local', title: 'zsh', cwd: a.cwd || wsA, projectRoot: wsA, projectRoots: [wsA], alive: true, reused: false, wsUrl: 'ws://x' };
        }
        return {};
      },
      getWorkspace: () => wsA, getWorkspaces: () => [wsA], getDefaultTerminalCwd: () => wsA,
      getSettings: () => ({}), showToast: () => {}, onStateChange: () => {},
      openContextMenu: (_anchor, items, opts = {}) => {
        closeMenu();
        menu = items;
        menuVisible = true;
        openMenuCalls++;
        activeOnClose = opts.onClose || null;
        return () => closeMenu();
      },
    });
    ctrl.mount();
    await ctrl.toggleDrawer();
    const listRows = () => menu.filter((m) => !m.sep && !m.disabled && m.label !== 'New Terminal');
    const open = () => {
      const btn = document.querySelector('[data-term-list-toggle]');
      assert.ok(btn, 'the compact header offers one dropdown button');
      document.getElementById('termCompactTabs').onclick({ target: btn, stopPropagation() {} });
      return listRows();
    };
    // one lone terminal: no connector column at all, the active one is checked
    let rows = open();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].checked, true);
    assert.equal(rows[0].prefix, undefined);
    assert.ok(!/[●┌├└]/.test(rows[0].label), 'no marker characters mixed into the label');

    // a split pair plus a separate tab: every row has the connector column so names line up
    const sidebar = document.getElementById('termSidebar');
    sidebar.onclick({ target: sidebar.querySelector('[data-term-split-id]'), stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    await ctrl.openTerminal({ kind: 'local', forceNew: true });
    rows = open();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.prefix).sort(), ['', '└', '┌'].sort());
    assert.equal(rows.filter((r) => r.checked).length, 1, 'exactly one terminal is checked');
    assert.ok(rows.every((r) => typeof r.hint === 'string' && r.hint.length > 0));
    assert.ok(rows.every((r) => !/[●┌├└]/.test(r.label)));
    assert.equal(menu.at(-1).label, 'New Terminal');

    // Every terminal item in the dropdown exposes inline Split and Kill actions that keep the dropdown open and refresh it
    assert.ok(rows.every((r) => r.actions?.length === 2));
    assert.ok(rows.every((r) => r.actions.every((a) => a.keepOpen === true)));
    rows[0].actions[0].onClick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(menuVisible, true, 'split action keeps the dropdown open');
    rows = listRows();
    assert.equal(rows.length, 4, 'split action from dropdown refreshes menu with the new split pane');

    rows[3].actions[1].onClick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(menuVisible, true, 'kill action keeps the dropdown open when terminals remain');
    rows = listRows();
    assert.equal(rows.length, 3, 'kill action from dropdown removes that terminal');

    // Closing the menu via outside click / Escape stops background renders from reopening it
    closeMenu();
    const callsBeforeBg = openMenuCalls;
    await ctrl.openTerminal({ kind: 'local', forceNew: true });
    assert.equal(openMenuCalls, callsBeforeBg, 'closed dropdown is not reopened by subsequent renders');
    assert.equal(menuVisible, false);

    // Reopen and kill every remaining terminal: killing the last terminal closes the dropdown with the drawer
    rows = open();
    while (rows.length > 1) {
      rows[0].actions[1].onClick();
      assert.equal(menuVisible, true);
      rows = listRows();
    }
    rows[0].actions[1].onClick();
    assert.equal(menuVisible, false, 'killing the last terminal closes the dropdown');
  } finally {
    env.restore();
  }
});
