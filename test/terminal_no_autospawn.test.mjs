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

test('split panes survive a stale remote pull and wake syncs without turning into extra terminals', { skip: skipDom }, async () => {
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
    const serverSessions = new Map();
    let seq = 1;
    let openCalls = 0;
    const wsA = '/proj/app-a';
    const log = [];
    const ctrl = createTerminalController({
      callTool: async (name, args) => {
        if (name === 'sidekick_term_io') {
          if (args.action === 'list') return { sessions: [...serverSessions.values()] };
          if (args.action === 'close') { serverSessions.delete(args.sessionId); return { closed: true }; }
          return { ok: true };
        }
        if (name === 'sidekick_term_open') {
          openCalls++;
          if (args.sessionId && serverSessions.has(args.sessionId)) {
            return { ...serverSessions.get(args.sessionId), reused: true, wsUrl: 'ws://127.0.0.1:9999' };
          }
          const id = `term_${seq++}`;
          const sv = { sessionId: id, kind: 'local', title: 'zsh', cwd: args.cwd || wsA, projectRoot: args.projectRoot || wsA, projectRoots: args.projectRoots || [wsA], alive: true };
          serverSessions.set(id, sv);
          return { ...sv, reused: false, wsUrl: 'ws://127.0.0.1:9999' };
        }
        return {};
      },
      getWorkspace: () => wsA,
      getWorkspaces: () => [wsA],
      getDefaultTerminalCwd: () => wsA,
      getSettings: () => ({}),
      showToast: () => {},
      onStateChange: () => {},
    });
    ctrl.mount();
    const snap = (label) => log.push(`${label}: panes=${ctrl.getCounts().total} groups=${ctrl.getCounts().groups} server=${serverSessions.size} opens=${openCalls}`);
    await ctrl.toggleDrawer();
    snap('1 open');
    const sidebar = document.getElementById('termSidebar');
    sidebar.onclick({ target: sidebar.querySelector('[data-term-split-id]'), stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    snap('2 split');
    const layoutAfterSplit = ctrl.getLayout();
    const ids = layoutAfterSplit.groups[0].panes.map((p) => p.sessionId);
    // stale pull from state store: layout still has only the first pane
    await ctrl.syncWithServer({
      workspaces: [wsA], restoreOpen: true, fromRemote: true,
      restoreLayout: { groups: [{ panes: [{ kind: 'local', cwd: wsA, sessionId: ids[0] }] }], activeGroupIdx: 0 },
    });
    snap('3 stale remote pull');
    // window focus / wake sync
    await ctrl.syncWithServer({ workspaces: [wsA] });
    snap('4 wake sync');
    await ctrl.syncWithServer({ workspaces: [wsA] });
    snap('5 wake sync again');
    assert.equal(ctrl.getCounts().total, 2, log.join(' | '));
    assert.equal(ctrl.getCounts().groups, 1, log.join(' | '));
    assert.equal(openCalls, 2, log.join(' | '));
    assert.equal(serverSessions.size, 2);

    // A session that is gone from the server is still removed by a remote sync
    serverSessions.delete(ids[1]);
    await ctrl.syncWithServer({
      workspaces: [wsA], restoreOpen: true, fromRemote: true,
      restoreLayout: { groups: [{ panes: [{ kind: 'local', cwd: wsA, sessionId: ids[0] }] }], activeGroupIdx: 0 },
    });
    assert.equal(ctrl.getCounts().total, 1);

    // Holding Cmd+\ (keydown repeat) splits once, not once per repeat
    const before = openCalls;
    const handler = globalThis.__skKeyHandlers.at(-1);
    const key = (repeat) => ({ type: 'keydown', key: '\\', metaKey: true, repeat, preventDefault() {}, stopPropagation() {} });
    handler(key(false));
    handler(key(true));
    handler(key(true));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openCalls - before, 1);
  } finally {
    env.restore();
  }
});

test('showDrawer (Problems / Output) opens the drawer without starting a terminal', { skip: skipDom }, async () => {
  const env = setupDom();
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
                      loadAddon() {} open(el) { el.innerHTML = '<div class="xterm"></div>'; } write() {} focus() {}
                      reset() {} dispose() {} hasSelection() { return false; }
                      attachCustomKeyEventHandler() {} onData() {}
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
    const opened = [];
    let reveals = 0;
    ctrl = createTerminalController({
      onRevealTerminal: () => {
        reveals++;
      },
      callTool: async (name) => {
        if (name === 'sidekick_term_open') opened.push(name);
        return {};
      },
      getWorkspace: () => '/proj/a',
      getWorkspaces: () => ['/proj/a'],
      getDefaultTerminalCwd: () => '/proj/a',
      getSettings: () => ({}),
      showToast: () => {},
      onStateChange: () => {},
    });
    ctrl.mount();
    assert.equal(ctrl.isOpen(), false);
    ctrl.showDrawer();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctrl.isOpen(), true);
    assert.equal(document.getElementById('terminalDrawer').hidden, false);
    assert.equal(ctrl.getCounts().total, 0, 'no terminal may be created');
    assert.deepEqual(opened, []);
    assert.equal(reveals, 0, 'showing Problems / Output must not switch back to the Terminal tab');
    ctrl.showDrawer(); // idempotent
    assert.equal(ctrl.getCounts().total, 0);
    // The terminal itself still starts on demand from the same state
    await ctrl.openDrawer();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctrl.getCounts().total, 1);
    assert.ok(reveals >= 1, 'opening a terminal brings the Terminal tab forward');
  } finally {
    ctrl?.disposeAll(); // closes the control socket / timers so the test process can exit
    env.restore();
  }
});
