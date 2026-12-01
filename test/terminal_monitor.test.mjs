import assert from 'node:assert/strict';
import test from 'node:test';
import { TerminalManager } from '../src/terminal.mjs';
import { createTerminalMonitorController } from '../src/ui/terminal_monitor.mjs';
import { createToastManager } from '../src/ui/toast.mjs';

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}

const skipDom = !JSDOM && 'jsdom not installed';

test('TerminalManager exposes maxSessions and includes pid and createdAt in listSessions()', async () => {
  const tm = new TerminalManager();
  assert.equal(tm.maxSessions, 12);
  try {
    const opened = await tm.openSession({ kind: 'local', cwd: process.cwd(), forceNew: true });
    const list = tm.listSessions();
    assert.equal(list.length, 1);
    assert.equal(list[0].sessionId, opened.sessionId);
    assert.equal(typeof list[0].createdAt, 'number');
    assert.ok(list[0].createdAt > 0);
    assert.ok(list[0].pid === null || typeof list[0].pid === 'number');
  } finally {
    await tm.disposeAll();
  }
});

test('toast manager renders optional action button and dismisses on click', { skip: skipDom }, () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="region" hidden></div></body></html>', {
    url: 'http://localhost/',
  });
  dom.window.matchMedia = () => ({ matches: true });
  const region = dom.window.document.getElementById('region');
  const { showToast } = createToastManager({ region, doc: dom.window.document });

  let clicked = 0;
  showToast('Terminal failed: Maximum of 12 terminal sessions reached.', {
    type: 'error',
    action: { label: 'Monitor Terminals', onClick: () => clicked++ },
  });

  const btn = region.querySelector('.toast-action');
  assert.ok(btn);
  assert.equal(btn.textContent, 'Monitor Terminals');
  btn.click();
  assert.equal(clicked, 1);
  assert.equal(region.querySelector('.toast'), null);
  dom.window.close();
});

test('terminal monitor controller lists sessions, shows limit reached, focuses, and closes sessions', { skip: skipDom }, async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="viewerBody"></div></body></html>', {
    url: 'http://localhost/',
  });
  const body = dom.window.document.getElementById('viewerBody');

  const sessions = Array.from({ length: 12 }, (_, i) => ({
    sessionId: `term_${i}`,
    title: i === 0 ? 'zsh' : `ssh-${i}`,
    processTitle: i === 0 ? 'node' : '',
    kind: i === 0 ? 'local' : 'ssh',
    cwd: `/tmp/ws-${i}`,
    projectRoot: i === 0 ? '/Users/dev/my-project' : null,
    alive: i < 10,
    exitCode: i < 10 ? null : 0,
    pid: 1000 + i,
    createdAt: Date.now() - i * 60_000,
    ...(i > 0 ? { sshState: i < 10 ? 'connected' : 'disconnected' } : {}),
  }));

  const closedCalls = [];
  const focused = [];
  const toasts = [];
  const state = { tabs: [], activeTabKey: null, isNarrow: false, narrowMode: 'viewer' };

  let ctrl;
  const renderViewer = () => {
    const tab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (tab?.kind === 'terminals') ctrl.renderTerminalMonitorBody(tab, body);
  };

  ctrl = createTerminalMonitorController({
    state,
    callTool: async (name, args) => {
      assert.equal(name, 'sidekick_term_io');
      if (args.action === 'list') {
        return { sessions: sessions.map((s) => ({ ...s })), maxSessions: 12 };
      }
      if (args.action === 'close') {
        closedCalls.push(args.sessionId);
        const idx = sessions.findIndex((s) => s.sessionId === args.sessionId);
        if (idx !== -1) sessions.splice(idx, 1);
        return { closed: true };
      }
      throw new Error(`Unexpected action ${args.action}`);
    },
    renderAll: renderViewer,
    renderViewer,
    showToast: (m) => toasts.push(m),
    isLocalDrawerSession: (sid) => sid === 'term_0',
    focusLocalDrawerSession: (sid) => focused.push(['drawer', sid]),
    closeLocalDrawerSession: (sid) => {
      closedCalls.push(`drawer:${sid}`);
      const idx = sessions.findIndex((s) => s.sessionId === sid);
      if (idx !== -1) sessions.splice(idx, 1);
    },
    findSshTabBySession: (sid) => (sid === 'term_1' ? { key: 'ssh:1' } : null),
    focusSshTab: (tab, sid) => focused.push(['ssh', tab.key, sid]),
  });

  ctrl.openTerminalMonitorTab();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(state.activeTabKey, 'terminals');
  const projCard = body.querySelector('[data-tm-project="my-project"]');
  assert.ok(projCard);
  assert.match(projCard.textContent, /1 session/);
  assert.match(projCard.textContent, /zsh \(node\)/);
  assert.ok(body.querySelector('[data-tm-project="SSH Sessions"]'));
  assert.match(body.textContent, /12 \/ 12 sessions used \(10 running, 2 exited\)/);
  assert.match(body.textContent, /Limit reached/);
  assert.match(body.textContent, /Drawer/);
  assert.match(body.textContent, /SSH Tab/);
  assert.match(body.textContent, /Background \/ Other/);

  // Focus local drawer session and SSH tab session
  body.querySelector('[data-tm-focus="term_0"]').click();
  body.querySelector('[data-tm-focus="term_1"]').click();
  assert.deepEqual(focused, [
    ['drawer', 'term_0'],
    ['ssh', 'ssh:1', 'term_1'],
  ]);

  // Close a background session
  body.querySelector('[data-tm-close="term_2"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(closedCalls.includes('term_2'));
  assert.match(body.textContent, /11 \/ 12 sessions used/);

  // Close exited sessions
  body.querySelector('#btnTermMonCloseExited').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(closedCalls.includes('term_10'));
  assert.ok(closedCalls.includes('term_11'));
  assert.match(body.textContent, /9 \/ 12 sessions used \(9 running, 0 exited\)/);

  // Close all with 2-step confirm
  body.querySelector('#btnTermMonAskKillAll').click();
  assert.ok(body.querySelector('#btnTermMonDoKillAll'));
  body.querySelector('#btnTermMonDoKillAll').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(body.textContent, /0 \/ 12 sessions used/);
  assert.ok(toasts.some((m) => /Closed 9 terminal session/.test(m)));

  dom.window.close();
});
