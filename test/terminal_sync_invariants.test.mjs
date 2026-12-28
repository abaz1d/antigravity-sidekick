import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { realPath as realpathSync } from '../src/shared.mjs';
import { TerminalManager } from '../src/terminal.mjs';

// Fake PTY: this test verifies layout/sync invariants across 90 rapid ops, not real shells or ConPTY teardown.
const fakePty = {
  spawn() {
    const exitListeners = [];
    let dead = false;
    return {
      pid: 0,
      onData() {},
      onExit(fn) { exitListeners.push(fn); },
      write() {},
      resize() {},
      kill() {
        if (dead) return;
        dead = true;
        queueMicrotask(() => { for (const fn of exitListeners) fn({ exitCode: 0 }); });
      },
    };
  },
};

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

// Needs the current server: only it records sessions that were closed on purpose (the UI warns when it is older)
for (const rootsKind of ['single', 'multi']) for (const serverKind of ['current']) test(`[${rootsKind}-root] random user actions in this view and another view never make the real server add, flatten or merge terminals on their own [${serverKind} server]`, { skip: skipDom }, async () => {
  const env = setupDom();
  // "multi": a multi-root workspace, three sibling repos under one folder (like komcad-2026/*)
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sk-invariants-')));
  const dirs =
    rootsKind === 'multi'
      ? ['web', 'pim', 'pub'].map((n) => {
          const d = join(base, 'ws', n);
          mkdirSync(d, { recursive: true });
          return d;
        })
      : [base];
  const dir = dirs[0];
  const roots = dirs;
  let tm = new TerminalManager({ pty: fakePty });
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
    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') {
          if (a.action === 'list') return listFor(serverKind, tm);
          if (a.action === 'close') { tm.closeSession(a.sessionId); return {}; }
          if (a.sessionId && !tm.sessions.has(a.sessionId)) throw new Error('Session not found');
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
    let rs = Number(process.env.SK_SEED || 4242);
    const rnd = (n) => { rs = (rs * 1664525 + 1013904223) >>> 0; return rs % n; };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const sidebar = document.getElementById('termSidebar');
    const live = () => tm.listSessions().filter((s) => s.alive).length;
    const counts = () => ({ panes: ctrl.getCounts().total, groups: ctrl.getCounts().groups, server: live() });
    const violations = [];
    // what "the other view" last published for this project
    let published = null;
    await ctrl.toggleDrawer();
    const ops = ['new', 'split', 'close', 'wake', 'pullMine', 'otherSplit', 'otherClose', 'pullOther', 'restart', 'wake'];
    for (let i = 0; i < 90; i++) {
      const before = counts();
      let op = ops[rnd(ops.length)];
      if (before.server >= 7 && ['new', 'split', 'otherSplit'].includes(op)) op = 'close';
      if (op === 'new') { await ctrl.openTerminal({ kind: 'local', forceNew: true }); continue; }
      if (op === 'split') {
        const btn = sidebar.querySelector('[data-term-split-id]');
        if (btn) { sidebar.onclick({ target: btn, stopPropagation() {} }); await sleep(5); }
        continue;
      }
      if (op === 'close') {
        const btns = sidebar.querySelectorAll('[data-term-close]');
        if (btns.length > 1) { sidebar.onclick({ target: btns[rnd(btns.length)], stopPropagation() {} }); await sleep(5); }
        continue;
      }
      if (op === 'otherSplit' || op === 'otherClose') {
        // the other view acts on the shared server and publishes its layout
        const layout = ctrl.getLayout();
        if (!layout.groups.length) continue;
        const g = layout.groups[rnd(layout.groups.length)];
        if (op === 'otherSplit') {
          const s = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: roots, forceNew: true });
          g.panes.push({ kind: 'local', cwd: dir, sessionId: s.sessionId });
        } else if (layout.groups.flatMap((x) => x.panes).length > 1) {
          const victim = g.panes.splice(rnd(g.panes.length), 1)[0];
          tm.closeSession(victim.sessionId);
        }
        published = { groups: layout.groups.filter((x) => x.panes.length), activeGroupIdx: 0 };
        continue;
      }
      if (before.panes === 0) { await ctrl.toggleDrawer(); continue; }
      const mid = counts();
      if (op === 'wake') await ctrl.syncWithServer({ workspaces: roots });
      if (op === 'pullMine') await ctrl.syncWithServer({ workspaces: roots, restoreOpen: true, fromRemote: true, restoreLayout: ctrl.getLayout() });
      if (op === 'pullOther' && published) await ctrl.syncWithServer({ workspaces: roots, restoreOpen: true, fromRemote: true, restoreLayout: published });
      if (op === 'restart') {
        await tm.disposeAll();
        tm = new TerminalManager({ pty: fakePty });
        await ctrl.syncWithServer({ workspaces: roots });
        await sleep(10);
      }
      await sleep(5);
      const after = counts();
      // automatic syncs may attach the other view's sessions, never create PTYs of their own
      const cap = op === 'restart' ? mid.panes : mid.server;
      if (after.server > cap) violations.push(`#${i} ${op}: server ${mid.server}->${after.server}`);
      // a wake sync must not bring back sessions that are alive on the server but not part of this view
      if ((op === 'wake' || op === 'pullMine') && after.panes > mid.panes) violations.push(`#${i} ${op}: panes ${mid.panes}->${after.panes} (sessions not in this view were attached)`);
      if (op === 'restart' && after.panes !== mid.panes) violations.push(`#${i} restart: panes ${mid.panes}->${after.panes}`);
      if (after.panes > after.server) violations.push(`#${i} ${op}: ${after.panes} panes for ${after.server} sessions`);
      if (op === 'pullOther' && published) { for (const g of published.groups) { const where = new Set(g.panes.map((p) => ctrl.getLayout().groups.findIndex((x) => x.panes.some((q) => q.sessionId === p.sessionId))).filter((x) => x >= 0)); if (where.size > 1) violations.push(`#${i} pullOther: a split group was torn apart`); } }
    }
    assert.equal(violations.length, 0, violations.slice(0, 5).join(' | '));
  } finally {
    await tm.disposeAll();
    env.restore();
  }
});
