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

test('TerminalManager isolates parent/sibling repos and keeps session projectRoots clean on sessionId attach', async () => {
  const base = mkdtempSync(join(tmpdir(), 'sidekick-term-iso-'));
  const childA = join(base, 'repo-a');
  const childB = join(base, 'repo-b');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(childA, { recursive: true });
  mkdirSync(childB, { recursive: true });
  const tm = new TerminalManager();
  try {
    const sA = await tm.openSession({ kind: 'local', cwd: childA, projectRoot: childA, projectRoots: [childA] });
    // Opening a session in sibling repo-b or parent base must NOT reuse repo-a
    const sB = await tm.openSession({ kind: 'local', cwd: childB, projectRoot: childB, projectRoots: [childB] });
    const sParent = await tm.openSession({ kind: 'local', cwd: base, projectRoot: base, projectRoots: [base] });
    assert.notEqual(sA.sessionId, sB.sessionId);
    assert.notEqual(sA.sessionId, sParent.sessionId);
    assert.notEqual(sB.sessionId, sParent.sessionId);

    // Explicit sessionId attach must not widen sA.projectRoots with parent or sibling roots
    await tm.openSession({
      kind: 'local',
      sessionId: sA.sessionId,
      cwd: childA,
      projectRoot: base,
      projectRoots: [base, childB],
    });
    assert.equal(tm.sessions.get(sA.sessionId).projectRoots.includes(base), false);
    assert.equal(tm.sessions.get(sA.sessionId).projectRoots.includes(childB), false);
  } finally {
    await tm.disposeAll();
    await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('terminal drawer does not restore all old panes when closed, ignores double-click splits, and syncs remote removals cleanly', { skip: skipDom }, async () => {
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
                      attachCustomKeyEventHandler() {}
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
    let releaseOpen = null;
    let blockNextOpen = false;
    const wsA = '/proj/app-a';
    const wsB = '/proj/app-b';

    let menuItems = null;
    const ctrl = createTerminalController({
      callTool: async (name, args) => {
        if (name === 'sidekick_term_io') {
          if (args.action === 'list') {
            return { sessions: [...serverSessions.values()] };
          }
          if (args.action === 'close') {
            serverSessions.delete(args.sessionId);
            return { closed: true };
          }
          return { ok: true };
        }
        if (name === 'sidekick_term_open') {
          openCalls++;
          if (blockNextOpen) {
            await new Promise((r) => {
              releaseOpen = r;
            });
          }
          if (args.sessionId && serverSessions.has(args.sessionId)) {
            const sv = serverSessions.get(args.sessionId);
            return { ...sv, reused: true, wsUrl: 'ws://127.0.0.1:9999' };
          }
          const id = `term_${seq++}`;
          const sv = {
            sessionId: id,
            kind: 'local',
            title: args.title || 'zsh',
            cwd: args.cwd || wsA,
            projectRoot: args.projectRoot || wsA,
            projectRoots: args.projectRoots || [args.projectRoot || wsA],
            alive: true,
          };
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
      openContextMenu: (_anchor, items) => {
        menuItems = items;
      },
    });
    ctrl.mount();

    // Seed an unrelated sibling session on server + saved stale layout while restoreOpen: false
    serverSessions.set('term_other', {
      sessionId: 'term_other',
      kind: 'local',
      title: 'zsh',
      cwd: wsB,
      projectRoot: wsB,
      projectRoots: [wsB],
      alive: true,
    });
    await ctrl.syncWithServer({
      workspaces: [wsA],
      restoreOpen: false,
      restoreLayout: {
        groups: [
          { panes: [{ kind: 'local', cwd: wsA }, { kind: 'local', cwd: wsA }] },
          { panes: [{ kind: 'local', cwd: wsB }] },
        ],
        activeGroupIdx: 0,
      },
    });
    assert.equal(ctrl.isOpen(), false);
    assert.equal(ctrl.getCounts().total, 0);

    // onWake (restoreOpen: undefined) must NOT pop open a closed drawer
    await ctrl.syncWithServer({ workspaces: [wsA] });
    assert.equal(ctrl.isOpen(), false);
    assert.equal(ctrl.getCounts().total, 0);

    // The closed drawer keeps its saved split, so the next save does not wipe it; panes of other projects stay out.
    assert.equal(ctrl.getLayout().groups.length, 2);
    // Toggling the drawer brings back that project's split, nothing was spawned before it was opened
    assert.equal(openCalls, 0);
    await ctrl.toggleDrawer();
    assert.equal(ctrl.isOpen(), true);
    assert.equal(ctrl.getCounts().total, 2);
    assert.equal(ctrl.getCounts().groups, 1);
    assert.equal(openCalls, 2);

    // Double-clicking Split while first split is in flight spawns only 1 new pane
    blockNextOpen = true;
    // (VS Code keeps Split on the terminal's row in the tabs list, not in the panel toolbar)
    const sidebar = document.getElementById('termSidebar');
    const splitBtn = sidebar.querySelector('[data-term-split-id]');
    const clickSplit = () => sidebar.onclick({ target: splitBtn, stopPropagation() {} });
    clickSplit();
    clickSplit();
    await new Promise((r) => setTimeout(r, 10));
    blockNextOpen = false;
    releaseOpen?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(openCalls, 3);
    assert.equal(ctrl.getCounts().total, 3);
    assert.equal(ctrl.getCounts().groups, 1);

    // Compact terminal dropdown keeps hints short (folder name) with full cwd in title tooltip
    const compactTabs = document.getElementById('termCompactTabs');
    const toggleBtn = compactTabs.querySelector('[data-term-list-toggle]');
    compactTabs.onclick({ target: toggleBtn, stopPropagation() {} });
    assert.equal(menuItems[0].hint, 'app-a');
    assert.equal(menuItems[0].title, `zsh — ${wsA}`);
    // the connector and the active marker are their own columns, not characters inside the label
    assert.equal(menuItems[0].label, 'zsh');
    assert.equal(menuItems[0].prefix, '┌');
    assert.equal(menuItems[0].checked, false);
    assert.equal(menuItems[2].label, 'zsh');
    assert.equal(menuItems[2].prefix, '└');
    assert.equal(menuItems[2].checked, true);
    assert.equal(menuItems[2].hint, 'app-a');

    // Remote sync with empty groups (from another panel closing tabs) detaches local panes
    // and never spawns duplicate sessions from fromRemote
    await ctrl.syncWithServer({
      workspaces: [wsA],
      restoreOpen: false,
      restoreLayout: { groups: [], activeGroupIdx: 0 },
      fromRemote: true,
    });
    assert.equal(ctrl.isOpen(), false);
    assert.equal(ctrl.getCounts().total, 0);
    assert.equal(openCalls, 3);

    // Sash resize falls back to parent container height when #editorPane uses display: contents (0 rect)
    await ctrl.toggleDrawer();
    const sash = document.getElementById('termSash');
    const editorPane = document.getElementById('editorPane');
    const wbContent = document.getElementById('workbenchContent');
    editorPane.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 0, width: 0 });
    wbContent.getBoundingClientRect = () => ({ top: 0, bottom: 800, height: 800, width: 420 });
    sash.setPointerCapture = () => {};
    sash.releasePointerCapture = () => {};
    sash.onpointerdown({ pointerId: 1 });
    sash.onpointermove({ clientY: 480 });
    sash.onpointerup({ pointerId: 1 });
    assert.equal(ctrl.getHeight(), 320);

    ctrl.disposeAll();
    assert.equal(ctrl.getCounts().total, 0);
  } finally {
    env.restore();
  }
});
