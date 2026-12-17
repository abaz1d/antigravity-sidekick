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

test('TerminalManager exposes maxSessions, pid, createdAt, lastActivityAt, and attachedClients in listSessions()', async () => {
  const tm = new TerminalManager();
  assert.equal(tm.maxSessions, 12);
  try {
    const opened = await tm.openSession({ kind: 'local', cwd: process.cwd(), forceNew: true });
    const list = tm.listSessions();
    assert.equal(list.length, 1);
    assert.equal(list[0].sessionId, opened.sessionId);
    assert.equal(typeof list[0].createdAt, 'number');
    assert.equal(typeof list[0].lastActivityAt, 'number');
    assert.equal(list[0].attachedClients, 0);
    assert.ok(list[0].createdAt > 0);
    assert.ok(list[0].pid === null || typeof list[0].pid === 'number');
    await assert.rejects(
      () => tm.openSession({ kind: 'ssh', sessionId: 'term_missing', attachOnly: true }),
      /Terminal session not found/,
    );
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

test('terminal monitor renders Operations Table with filters, search, inline peek, attach, agent access, focus, and close', { skip: skipDom }, async () => {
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
    lastActivityAt: Date.now() - i * 30_000,
    attachedClients: i === 2 ? 0 : 1,
    ...(i > 0
      ? {
          sshState: i < 10 ? 'connected' : 'disconnected',
          sshTarget: `root@10.0.0.${i}:22`,
          agentAccess: false,
        }
      : {}),
  }));

  const closedCalls = [];
  const focused = [];
  const attached = [];
  const agentCalls = [];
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
      if (args.action === 'peek') {
        return { sessionId: args.sessionId, lines: ['root@srv:~# docker ps', 'api   Up 2d'] };
      }
      if (args.action === 'agent_access') {
        agentCalls.push([args.sessionId, args.allow]);
        const target = sessions.find((s) => s.sessionId === args.sessionId);
        if (target) target.agentAccess = Boolean(args.allow);
        return { sessionId: args.sessionId, agentAccess: Boolean(args.allow) };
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
    closeSshSession: async (tab, sid) => {
      closedCalls.push(`ssh:${tab.key}:${sid}`);
      const idx = sessions.findIndex((s) => s.sessionId === sid);
      if (idx !== -1) sessions.splice(idx, 1);
      return true;
    },
    attachSession: async (s) => {
      attached.push(s.sessionId);
    },
  });

  ctrl.openTerminalMonitorTab();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(state.activeTabKey, 'terminals');
  assert.match(body.textContent, /12 \/ 12 sessions used \(10 running, 2 exited\) · 1 Local · 11 SSH/);
  assert.match(body.textContent, /Limit reached/);
  assert.match(body.textContent, /zsh \(node\)/);
  assert.match(body.textContent, /my-project/);
  assert.match(body.textContent, /root@10\.0\.0\.2:22/);
  assert.match(body.textContent, /Drawer/);
  assert.match(body.textContent, /SSH Tab/);
  assert.match(body.textContent, /Detached/);
  assert.match(body.textContent, /Background \/ Other/);

  // Filter by Detached and search
  body.querySelector('[data-tm-filter="detached"]').click();
  assert.equal(body.querySelectorAll('[data-tm-row]').length, 1);
  assert.ok(body.querySelector('[data-tm-row="term_2"]'));

  // Inline expand peek & toggle agent access
  body.querySelector('[data-tm-toggle="term_2"]').click();
  await new Promise((r) => setTimeout(r, 20));
  const peek = body.querySelector('[data-tm-peek="term_2"]');
  assert.ok(peek);
  assert.match(peek.textContent, /docker ps/);
  const agentCb = body.querySelector('[data-tm-agent="term_2"]');
  assert.ok(agentCb);
  agentCb.checked = true;
  agentCb.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(agentCalls, [['term_2', true]]);

  // Attach detached SSH session
  body.querySelector('[data-tm-attach="term_2"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(attached, ['term_2']);

  // Reset filter to All and search by hostname
  body.querySelector('[data-tm-filter="all"]').click();
  const search = body.querySelector('#tmSearchInput');
  search.value = '10.0.0.3';
  search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(body.querySelectorAll('[data-tm-row]').length, 1);
  assert.ok(body.querySelector('[data-tm-row="term_3"]'));
  search.value = '';
  search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(body.querySelectorAll('[data-tm-row]').length, 12);

  // Focus local drawer session and SSH tab session
  body.querySelector('[data-tm-focus="term_0"]').click();
  body.querySelector('[data-tm-focus="term_1"]').click();
  assert.deepEqual(focused, [
    ['drawer', 'term_0'],
    ['ssh', 'ssh:1', 'term_1'],
  ]);

  // Close a detached session requires inline confirmation first
  body.querySelector('[data-tm-close="term_2"]').click();
  assert.ok(body.querySelector('[data-tm-confirm="term_2"]'));
  assert.ok(!closedCalls.includes('term_2'));
  body.querySelector('[data-tm-close-cancel]').click();
  assert.equal(body.querySelector('[data-tm-confirm="term_2"]'), null);
  body.querySelector('[data-tm-close="term_2"]').click();
  body.querySelector('[data-tm-close-confirm="term_2"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(closedCalls.includes('term_2'));
  assert.match(body.textContent, /11 \/ 12 sessions used/);

  // Close an open SSH tab session closes the SSH tab cleanly
  body.querySelector('[data-tm-close="term_1"]').click();
  assert.ok(body.querySelector('[data-tm-confirm="term_1"]'));
  assert.match(body.querySelector('[data-tm-confirm="term_1"]').textContent, /close the open SSH tab/);
  body.querySelector('[data-tm-close-confirm="term_1"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(closedCalls.includes('ssh:ssh:1:term_1'));
  assert.match(body.textContent, /10 \/ 12 sessions used/);

  // Close exited sessions
  body.querySelector('#btnTermMonCloseExited').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(closedCalls.includes('term_10'));
  assert.ok(closedCalls.includes('term_11'));
  assert.match(body.textContent, /8 \/ 12 sessions used \(8 running, 0 exited\)/);

  // Close all with 2-step confirm
  body.querySelector('#btnTermMonAskKillAll').click();
  assert.ok(body.querySelector('#btnTermMonDoKillAll'));
  body.querySelector('#btnTermMonDoKillAll').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.match(body.textContent, /0 \/ 12 sessions used/);
  assert.ok(toasts.some((m) => /Closed 8 terminal session/.test(m)));

  dom.window.close();
});
