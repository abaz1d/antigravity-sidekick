import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { realPath as realpathSync } from '../src/shared.mjs';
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

// A server from before slot keys: forceNew always spawns (even with a session id) and slotKey is ignored.
const KINDS = ['current', 'pre-slot'];
function openArgsFor(kind, a) {
  if (kind === 'current') return a;
  const { slotKey: _ignored, ...rest } = a;
  return rest.forceNew ? { ...rest, sessionId: undefined } : rest;
}
function listFor(kind, tm) {
  return kind === 'current' ? { sessions: tm.listSessions(), closedSessionIds: tm.recentlyClosed() } : { sessions: tm.listSessions() };
}

for (const serverKind of KINDS) test(`with the real terminal server, picking up a split pane from another view attaches it instead of spawning [${serverKind} server]`, { skip: skipDom }, async () => {
  const env = setupDom();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-split-attach-')));
  const tm = new TerminalManager();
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
    const roots = [dir];
    // the drawer talks to a real TerminalManager, like sidekick_term_open / sidekick_term_io in server.mjs
    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') {
          if (a.action === 'list') return listFor(serverKind, tm);
          if (a.action === 'close') { tm.closeSession(a.sessionId); return {}; }
          return {};
        }
        if (name === 'sidekick_term_open') {
          const { wsUrl, ...rest } = await tm.openSession(openArgsFor(serverKind, a));
          return { ...rest, wsUrl: 'ws://x' };
        }
        return {};
      },
      getWorkspace: () => dir, getWorkspaces: () => roots, getDefaultTerminalCwd: () => dir,
      getSettings: () => ({}), showToast: () => {}, onStateChange: () => {},
    });
    ctrl.mount();
    await ctrl.toggleDrawer();
    const first = ctrl.getLayout().groups[0].panes[0].sessionId;
    // another view of the project split it: the server has a second session, the saved layout lists both
    const other = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    assert.equal(tm.sessions.size, 2);
    const shared = { groups: [{ panes: [{ kind: 'local', cwd: dir, sessionId: first }, { kind: 'local', cwd: dir, sessionId: other.sessionId }] }], activeGroupIdx: 0 };
    for (let i = 0; i < 3; i++) {
      await ctrl.syncWithServer({ workspaces: roots, restoreOpen: true, fromRemote: true, restoreLayout: shared });
      await ctrl.syncWithServer({ workspaces: roots });
    }
    assert.equal(tm.sessions.size, 2, 'no extra PTY was spawned');
    assert.equal(ctrl.getCounts().total, 2);
    assert.equal(ctrl.getCounts().groups, 1, 'the second pane is shown as the split');
    assert.deepEqual(ctrl.getLayout().groups[0].panes.map((p) => p.sessionId), [first, other.sessionId]);
  } finally {
    await tm.disposeAll();
    env.restore();
  }
});

for (const serverKind of KINDS) test(`a second conversation restoring the shared layout attaches the live terminals instead of doubling them [${serverKind} server]`, { skip: skipDom }, async () => {
  const env = setupDom();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-second-view-')));
  const tm = new TerminalManager();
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
    const roots = [dir];
    // conversation A already runs a split (2 panes) and a second tab
    const a1 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const a2 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const a3 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const saved = {
      groups: [
        { panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: a1.sessionId }, { kind: 'local', cwd: dir, projectRoot: dir, sessionId: a2.sessionId }] },
        { panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: a3.sessionId }] },
      ],
      activeGroupIdx: 0,
    };
    // conversation B: its drawer restores the layout A saved (here via a sync whose roots miss A's sessions,
    // which takes the same restore path as focusing an empty terminal panel)
    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') return a.action === 'list' ? listFor(serverKind, tm) : {};
        if (name === 'sidekick_term_open') {
          const { wsUrl, ...rest } = await tm.openSession(openArgsFor(serverKind, a));
          return { ...rest, wsUrl: 'ws://x' };
        }
        return {};
      },
      getWorkspace: () => dir, getWorkspaces: () => roots, getDefaultTerminalCwd: () => dir,
      getSettings: () => ({}), showToast: () => {}, onStateChange: () => {},
    });
    ctrl.mount();
    await ctrl.syncWithServer({ workspaces: ['/not/this/project'], restoreOpen: true, restoreLayout: saved });
    await ctrl.toggleDrawer();
    await ctrl.toggleDrawer();
    assert.equal(tm.sessions.size, 3, 'B shows A\'s terminals, it does not start its own copies');
    assert.equal(ctrl.getCounts().total, 3);
    assert.equal(ctrl.getCounts().groups, 2);
    assert.deepEqual(
      ctrl.getLayout().groups.map((g) => g.panes.map((p) => p.sessionId)),
      [[a1.sessionId, a2.sessionId], [a3.sessionId]],
    );
  } finally {
    await tm.disposeAll();
    env.restore();
  }
});

for (const serverKind of KINDS) test(`switching to a conversation whose saved layout is already live attaches its panes and split, it does not clone them [${serverKind} server]`, { skip: skipDom }, async () => {
  const env = setupDom();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-second-view-')));
  const tm = new TerminalManager();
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
    const roots = [dir];
    // conversation A already runs a split (2 panes) and a second tab
    const a1 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const a2 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const a3 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const saved = {
      groups: [
        { panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: a1.sessionId }, { kind: 'local', cwd: dir, projectRoot: dir, sessionId: a2.sessionId }] },
        { panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: a3.sessionId }] },
      ],
      activeGroupIdx: 0,
    };
    // conversation B: its drawer restores the layout A saved (here via a sync whose roots miss A's sessions,
    // which takes the same restore path as focusing an empty terminal panel)
    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') return a.action === 'list' ? listFor(serverKind, tm) : {};
        if (name === 'sidekick_term_open') {
          const { wsUrl, ...rest } = await tm.openSession(openArgsFor(serverKind, a));
          return { ...rest, wsUrl: 'ws://x' };
        }
        return {};
      },
      getWorkspace: () => dir, getWorkspaces: () => roots, getDefaultTerminalCwd: () => dir,
      getSettings: () => ({}), showToast: () => {}, onStateChange: () => {},
    });
    ctrl.mount();
    await ctrl.syncWithServer({ workspaces: roots, restoreOpen: true, restoreLayout: saved });
    await ctrl.toggleDrawer();
    await ctrl.toggleDrawer();
    assert.equal(tm.sessions.size, 3, 'B shows A\'s terminals, it does not start its own copies');
    assert.equal(ctrl.getCounts().total, 3);
    assert.equal(ctrl.getCounts().groups, 2);
    assert.deepEqual(
      ctrl.getLayout().groups.map((g) => g.panes.map((p) => p.sessionId)),
      [[a1.sessionId, a2.sessionId], [a3.sessionId]],
    );
  } finally {
    await tm.disposeAll();
    env.restore();
  }
});

for (const serverKind of KINDS) test(`a split pair does not grow when leftover sessions of the project are alive and the window wakes up [${serverKind} server]`, { skip: skipDom }, async () => {
  const env = setupDom();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-second-view-')));
  const tm = new TerminalManager();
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
    const roots = [dir];
    // conversation A already runs a split (2 panes) and a second tab
    const a1 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const a2 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const a3 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const saved = {
      groups: [
        { panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: a1.sessionId }, { kind: 'local', cwd: dir, projectRoot: dir, sessionId: a2.sessionId }] },
        { panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: a3.sessionId }] },
      ],
      activeGroupIdx: 0,
    };
    // this view shows only the split pair (a1, a2); a3 and a4 are leftovers nobody has in a layout
    const a4 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') return a.action === 'list' ? listFor(serverKind, tm) : {};
        if (name === 'sidekick_term_open') {
          const { wsUrl, ...rest } = await tm.openSession(openArgsFor(serverKind, a));
          return { ...rest, wsUrl: 'ws://x' };
        }
        return {};
      },
      getWorkspace: () => dir, getWorkspaces: () => roots, getDefaultTerminalCwd: () => dir,
      getSettings: () => ({}), showToast: () => {}, onStateChange: () => {},
    });
    ctrl.mount();
    const pair = { groups: [{ panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: a1.sessionId }, { kind: 'local', cwd: dir, projectRoot: dir, sessionId: a2.sessionId }] }], activeGroupIdx: 0 };
    await ctrl.syncWithServer({ workspaces: roots, restoreOpen: true, restoreLayout: pair });
    assert.equal(ctrl.getCounts().total, 2);
    for (let i = 0; i < 3; i++) {
      await ctrl.syncWithServer({ workspaces: roots });
      await ctrl.syncWithServer({ workspaces: roots, restoreOpen: true });
    }
    assert.equal(ctrl.getCounts().total, 2, 'waking up does not add the leftover sessions to the drawer');
    assert.equal(ctrl.getCounts().groups, 1);
    assert.equal(tm.sessions.size, 4, 'nothing was spawned or killed on the server');
    assert.ok(tm.sessions.has(a3.sessionId) && tm.sessions.has(a4.sessionId));
  } finally {
    await tm.disposeAll();
    env.restore();
  }
});

for (const serverKind of KINDS) test(`a view whose drawer is still empty picks up the terminals the project already runs [${serverKind} server]`, { skip: skipDom }, async () => {
  const env = setupDom();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-second-view-')));
  const tm = new TerminalManager();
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
    const roots = [dir];
    // conversation A already runs a split (2 panes) and a second tab
    const a1 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const a2 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const a3 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const saved = {
      groups: [
        { panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: a1.sessionId }, { kind: 'local', cwd: dir, projectRoot: dir, sessionId: a2.sessionId }] },
        { panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: a3.sessionId }] },
      ],
      activeGroupIdx: 0,
    };
    // this view shows only the split pair (a1, a2); a3 and a4 are leftovers nobody has in a layout
    const a4 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') return a.action === 'list' ? listFor(serverKind, tm) : {};
        if (name === 'sidekick_term_open') {
          const { wsUrl, ...rest } = await tm.openSession(openArgsFor(serverKind, a));
          return { ...rest, wsUrl: 'ws://x' };
        }
        return {};
      },
      getWorkspace: () => dir, getWorkspaces: () => roots, getDefaultTerminalCwd: () => dir,
      getSettings: () => ({}), showToast: () => {}, onStateChange: () => {},
    });
    ctrl.mount();
    await ctrl.syncWithServer({ workspaces: roots, restoreOpen: true });
    assert.equal(ctrl.getCounts().total, 4, 'first open shows every live terminal of the project');
    assert.equal(tm.sessions.size, 4);
  } finally {
    await tm.disposeAll();
    env.restore();
  }
});
