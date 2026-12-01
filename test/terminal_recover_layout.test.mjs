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

test('splits and tabs survive a server restart instead of collapsing into one terminal', { skip: skipDom }, async () => {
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
    let serverSessions = new Map();
    let seq = 1;
    const openArgs = [];
    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') {
          if (a.action === 'list') return { sessions: [...serverSessions.values()] };
          if (a.action === 'close') { serverSessions.delete(a.sessionId); return {}; }
          // like the real server, an unknown session id is an error the client recovers from
          if (a.sessionId && !serverSessions.has(a.sessionId)) throw new Error('Session not found');
          return {};
        }
        if (name === 'sidekick_term_open') {
          openArgs.push(a);
          // mirrors TerminalManager.openSession: without forceNew an existing live local session of the
          // workspace is reused
          if (!a.forceNew) {
            const byId = a.sessionId ? serverSessions.get(a.sessionId) : null;
            const existing = byId?.alive ? byId : [...serverSessions.values()].find((s) => s.alive);
            if (existing) return { ...existing, reused: true, wsUrl: 'ws://x' };
          }
          const id = `term_${seq++}`;
          const sv = { sessionId: id, kind: 'local', title: 'zsh', cwd: a.cwd || wsA, projectRoot: a.projectRoot || wsA, projectRoots: a.projectRoots || [wsA], alive: true };
          serverSessions.set(id, sv);
          return { ...sv, reused: false, wsUrl: 'ws://x' };
        }
        return {};
      },
      getWorkspace: () => wsA, getWorkspaces: () => [wsA], getDefaultTerminalCwd: () => wsA,
      getSettings: () => ({}), showToast: () => {}, onStateChange: () => {},
    });
    ctrl.mount();
    await ctrl.toggleDrawer();
    const sidebar = document.getElementById('termSidebar');
    sidebar.onclick({ target: sidebar.querySelector('[data-term-split-id]'), stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 20));
    await ctrl.openTerminal({ kind: 'local', forceNew: true });
    assert.equal(ctrl.getCounts().total, 3);
    assert.equal(ctrl.getCounts().groups, 2);

    // The MCP server restarts: every PTY session is gone, then the window syncs on wake
    serverSessions = new Map();
    await ctrl.syncWithServer({ workspaces: [wsA] });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctrl.getCounts().total, 3, 'every pane is recovered, none merged away');
    assert.equal(ctrl.getCounts().groups, 2, 'the split group and the separate tab keep their shape');
    assert.equal(serverSessions.size, 3);
    // every recovery names the lost session it replaces, so other views of the project share the new one
    const recoverKeys = openArgs.map((x) => x.slotKey).filter((k) => String(k || '').startsWith('recover:'));
    assert.equal(recoverKeys.length, 3);
    assert.equal(new Set(recoverKeys).size, 3);

  } finally {
    env.restore();
  }
});

test('restoring a saved layout asks for each pane by slot so several views share the same terminals', { skip: skipDom }, async () => {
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
    const openArgs = [];
    let seq = 1;
    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') return a.action === 'list' ? { sessions: [] } : {};
        if (name === 'sidekick_term_open') {
          openArgs.push(a);
          const id = `term_${seq++}`;
          return { sessionId: id, kind: 'local', title: 'zsh', cwd: a.cwd || wsA, projectRoot: a.projectRoot || wsA, projectRoots: [wsA], alive: true, reused: false, wsUrl: 'ws://x' };
        }
        return {};
      },
      getWorkspace: () => wsA, getWorkspaces: () => [wsA], getDefaultTerminalCwd: () => wsA,
      getSettings: () => ({}), showToast: () => {}, onStateChange: () => {},
    });
    ctrl.mount();
    await ctrl.syncWithServer({
      workspaces: [wsA],
      restoreOpen: true,
      restoreLayout: {
        groups: [
          { panes: [{ kind: 'local', cwd: wsA, sessionId: 'old_a' }, { kind: 'local', cwd: wsA, sessionId: 'old_b' }] },
          { panes: [{ kind: 'local', cwd: wsA }] },
        ],
        activeGroupIdx: 0,
      },
    });
    assert.deepEqual(openArgs.map((x) => x.slotKey), ['restore:old_a', 'restore:old_b', undefined]);
    assert.equal(ctrl.getCounts().total, 3);
    assert.equal(ctrl.getCounts().groups, 2);
    // an explicit "new terminal" never carries a slot
    await ctrl.openTerminal({ kind: 'local', forceNew: true });
    assert.equal(openArgs.at(-1).slotKey, undefined);
  } finally {
    env.restore();
  }
});
