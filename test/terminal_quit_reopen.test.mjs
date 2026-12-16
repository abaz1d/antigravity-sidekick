import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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


async function loadController() {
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
                ? `export class Terminal { constructor(){this.cols=80;this.rows=24;this.options={};} loadAddon(){} open(el){el.innerHTML='<div class="xterm"></div>';} write(){} focus(){} reset(){} dispose(){} hasSelection(){return false;} attachCustomKeyEventHandler(fn){(globalThis.__skKeyHandlers ||= []).push(fn);} onData(fn){(globalThis.__skData ||= []).push(fn);} }`
                : `export class FitAddon { fit() {} }`,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const modUrl = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text, 'utf8').toString('base64')}`;
  return (await import(modUrl)).createTerminalController;
}

function makeCtrl(createTerminalController, holder, wsA) {
  return createTerminalController({
    callTool: async (name, a) => {
      const tm = holder.tm;
      if (name === 'sidekick_term_io') {
        if (a.action === 'list') return { sessions: tm.listSessions(), closedSessionIds: tm.recentlyClosed() };
        if (a.action === 'close') { await tm.closeSession(a.sessionId); return {}; }
        if (a.sessionId && !tm.sessions.has(a.sessionId)) throw new Error('Session not found');
        return {};
      }
      if (name === 'sidekick_term_open') {
        const { wsUrl, ...rest } = await tm.openSession(a);
        return { ...rest, wsUrl: 'ws://x' };
      }
      return {};
    },
    getWorkspace: () => wsA, getWorkspaces: () => [wsA], getDefaultTerminalCwd: () => wsA,
    getSettings: () => ({}), showToast: () => {}, onStateChange: () => {},
  });
}

for (const scenario of ['layout saved while alive', 'layout saved after the panes died', 'layout arrives after the first sync']) {
  test(`quit and reopen Antigravity with a split terminal: ${scenario}`, { skip: skipDom }, async () => {
    const env = setupDom();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-quit-')));
    let tm1 = new TerminalManager();
    let tm2 = null;
    try {
      const createTerminalController = await loadController();
      const holder1 = { tm: tm1 };
      const ctrl1 = makeCtrl(createTerminalController, holder1, dir);
      ctrl1.mount();
      await ctrl1.toggleDrawer();
      const sidebar = document.getElementById('termSidebar');
      sidebar.onclick({ target: sidebar.querySelector('[data-term-split-id]'), stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ctrl1.getCounts().total, 2);
      assert.equal(ctrl1.getCounts().groups, 1, 'split before quitting');
      let saved = ctrl1.getLayout();
      if (scenario === 'layout saved after the panes died') {
        // the MCP server dies with the window; the panes learn it on the next poll, no one closed them on purpose
        holder1.tm = new TerminalManager();
        await ctrl1.syncWithServer({ workspaces: [dir], restoreOpen: true });
        await new Promise((r) => setTimeout(r, 30));
        saved = ctrl1.getLayout();
        await holder1.tm.disposeAll();
      } else {
        await tm1.disposeAll();
      }
      assert.equal(saved.groups.length, 1);
      assert.equal(saved.groups[0].panes.length, 2, 'the saved layout still describes the split');
      document.getElementById('termSidebar').innerHTML = '';
      document.getElementById('termViewport').innerHTML = '';

      // Antigravity starts again: new MCP server, new window
      tm2 = new TerminalManager();
      const ctrl2 = makeCtrl(createTerminalController, { tm: tm2 }, dir);
      ctrl2.mount();
      if (scenario === 'layout arrives after the first sync') {
        await ctrl2.syncWithServer({ workspaces: [dir], restoreOpen: true });
        await ctrl2.syncWithServer({ workspaces: [dir], restoreOpen: true, restoreLayout: saved, fromRemote: true });
      } else {
        await ctrl2.syncWithServer({ workspaces: [dir], restoreOpen: true, restoreLayout: { groups: saved.groups, activeGroupIdx: saved.activeGroupIdx } });
      }
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ctrl2.getCounts().total, 2);
      assert.equal(ctrl2.getCounts().groups, 1, 'still one split group, not two separate terminals');
      assert.equal(tm2.sessions.size, 2);
    } finally {
      await tm1.disposeAll();
      await tm2?.disposeAll();
      env.restore();
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });
}

test('a split saved while the drawer was closed comes back as a split and is not wiped by the next save', { skip: skipDom }, async () => {
  const env = setupDom();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-closed-')));
  const tm = new TerminalManager();
  try {
    const createTerminalController = await loadController();
    const ctrl = makeCtrl(createTerminalController, { tm }, dir);
    ctrl.mount();
    const saved = {
      groups: [{ panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: 'old_1' }, { kind: 'local', cwd: dir, projectRoot: dir, sessionId: 'old_2' }] }],
      activeGroupIdx: 0,
    };
    await ctrl.syncWithServer({ workspaces: [dir], restoreOpen: false, restoreLayout: saved });
    assert.equal(ctrl.getCounts().total, 0, 'closed drawer starts nothing');
    assert.equal(ctrl.getLayout().groups.length, 1, 'the layout is still what gets saved');
    assert.equal(ctrl.getLayout().groups[0].panes.length, 2);
    await ctrl.toggleDrawer();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctrl.getCounts().total, 2);
    assert.equal(ctrl.getCounts().groups, 1, 'opening the drawer brings the split back');
    assert.equal(tm.sessions.size, 2);
  } finally {
    await tm.disposeAll();
    env.restore();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('a terminal the user has typed in is never swapped for a layout that arrives later', { skip: skipDom }, async () => {
  const env = setupDom();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-used-')));
  const tm = new TerminalManager();
  try {
    const createTerminalController = await loadController();
    globalThis.__skData = [];
    const ctrl = makeCtrl(createTerminalController, { tm }, dir);
    ctrl.mount();
    await ctrl.syncWithServer({ workspaces: [dir], restoreOpen: true });
    assert.equal(ctrl.getCounts().total, 1);
    const sid = [...tm.sessions.keys()][0];
    globalThis.__skData[0]('ls\r'); // the user starts working in it
    const layout = {
      groups: [{ panes: [{ kind: 'local', cwd: dir, projectRoot: dir, sessionId: 'old_1' }, { kind: 'local', cwd: dir, projectRoot: dir, sessionId: 'old_2' }] }],
      activeGroupIdx: 0,
    };
    await ctrl.syncWithServer({ workspaces: [dir], restoreOpen: true, restoreLayout: layout, fromRemote: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctrl.getCounts().total, 1, 'the terminal in use stays');
    assert.ok(tm.sessions.has(sid), 'and its process is not killed');
  } finally {
    await tm.disposeAll();
    env.restore();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
