import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getTabSidekickId,
  mergeSessionTabsOnConflict,
  selectTabKeysToClose,
  sessionTabKey,
  syncSidebarForActiveTab,
  toggleTabPinned,
} from '../src/ui/tab_actions.mjs';

test('selectTabKeysToClose matches VS Code semantics for close, others, right, saved, and all', () => {
  const tabs = [
    { key: 'a', pinned: true, dirty: false },
    { key: 'b', pinned: false, dirty: false },
    { key: 'c', pinned: false, dirty: true },
    { key: 'd', pinned: false, dirty: false },
  ];
  const isDirty = (t) => Boolean(t.dirty);

  assert.deepEqual(selectTabKeysToClose(tabs, 'close', 'a', isDirty), ['a']);
  assert.deepEqual(selectTabKeysToClose(tabs, 'others', 'b', isDirty), ['c', 'd']);
  assert.deepEqual(selectTabKeysToClose(tabs, 'right', 'b', isDirty), ['c', 'd']);
  assert.deepEqual(selectTabKeysToClose(tabs, 'right', 'd', isDirty), []);
  assert.deepEqual(selectTabKeysToClose(tabs, 'saved', 'b', isDirty), ['b', 'd']);
  assert.deepEqual(selectTabKeysToClose(tabs, 'all', 'b', isDirty), ['b', 'c', 'd']);

  // When every tab is pinned, Close All still closes all tabs
  const allPinned = [
    { key: 'x', pinned: true },
    { key: 'y', pinned: true },
  ];
  assert.deepEqual(selectTabKeysToClose(allPinned, 'all', 'x', isDirty), ['x', 'y']);
});

test('toggleTabPinned groups pinned tabs on the left while preserving relative order', () => {
  const tabs = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  assert.equal(toggleTabPinned(tabs, 'c'), true);
  assert.deepEqual(
    tabs.map((t) => `${t.key}:${Boolean(t.pinned)}`),
    ['c:true', 'a:false', 'b:false'],
  );
  assert.equal(toggleTabPinned(tabs, 'b'), true);
  assert.deepEqual(
    tabs.map((t) => `${t.key}:${Boolean(t.pinned)}`),
    ['c:true', 'b:true', 'a:false'],
  );
  assert.equal(toggleTabPinned(tabs, 'c'), false);
  assert.deepEqual(
    tabs.map((t) => `${t.key}:${Boolean(t.pinned)}`),
    ['b:true', 'c:false', 'a:false'],
  );
});

test('mergeSessionTabsOnConflict keeps remote and local tab closures closed without dropping concurrent opens', () => {
  const ws = '/proj';
  const tabA = { kind: 'file', workspace: ws, relPath: 'a.js' };
  const tabB = { kind: 'file', workspace: ws, relPath: 'b.js' };
  const tabC = { kind: 'file', workspace: ws, relPath: 'c.js' };
  const tabD = { kind: 'diff', workspace: ws, relPath: 'd.js', staged: true };

  // Remote closed tabB while stale local panel still had [A, B]
  assert.deepEqual(
    mergeSessionTabsOnConflict([tabA, tabB], [tabA, tabB], [tabA]).map(sessionTabKey),
    [`file:${ws}::a.js`],
  );

  // Remote closed tabB while local panel concurrently opened tabC and kept a draft on tabA
  const tabADraft = { ...tabA, draft: 'edited' };
  const merged = mergeSessionTabsOnConflict([tabA, tabB], [tabADraft, tabB, tabC], [tabA, tabD]);
  assert.deepEqual(
    merged.map(sessionTabKey),
    [`file:${ws}::a.js`, `diff:${ws}::staged:d.js`, `file:${ws}::c.js`],
  );
  assert.equal(merged[0].draft, 'edited');

  // Local closed tabA while remote opened tabC
  assert.deepEqual(
    mergeSessionTabsOnConflict([tabA, tabB], [tabB], [tabA, tabB, tabC]).map(sessionTabKey),
    [`file:${ws}::b.js`, `file:${ws}::c.js`],
  );
});

test('syncSidebarForActiveTab switches to hosts on ssh/sftp tabs and restores prior view on exit', () => {
  const tracker = { lastTabKey: null, returnView: null };
  const state = {
    activeView: 'explorer',
    sidebarCollapsed: false,
    isNarrow: false,
    activeTabKey: 'file:a',
    tabs: [
      { key: 'file:a', kind: 'file' },
      { key: 'ssh:1', kind: 'ssh' },
      { key: 'sftp:1', kind: 'sftp' },
    ],
  };

  assert.equal(syncSidebarForActiveTab(state, tracker), false);
  assert.equal(state.activeView, 'explorer');

  state.activeTabKey = 'ssh:1';
  assert.equal(syncSidebarForActiveTab(state, tracker), true);
  assert.equal(state.activeView, 'hosts');

  // Switching to sftp while already on hosts stays on hosts without clobbering returnView
  state.activeTabKey = 'sftp:1';
  assert.equal(syncSidebarForActiveTab(state, tracker), false);
  assert.equal(state.activeView, 'hosts');

  // Returning to code tab restores explorer
  state.activeTabKey = 'file:a';
  assert.equal(syncSidebarForActiveTab(state, tracker), true);
  assert.equal(state.activeView, 'explorer');

  // Manual sidebar change while on ssh tab is respected when returning to code tab
  state.activeTabKey = 'ssh:1';
  assert.equal(syncSidebarForActiveTab(state, tracker), true);
  assert.equal(state.activeView, 'hosts');
  state.activeView = 'db';
  state.activeTabKey = 'file:a';
  assert.equal(syncSidebarForActiveTab(state, tracker), false);
  assert.equal(state.activeView, 'db');

  // Starting already on hosts keeps hosts after leaving ssh tab
  state.activeView = 'hosts';
  state.activeTabKey = 'ssh:1';
  assert.equal(syncSidebarForActiveTab(state, tracker), false);
  state.activeTabKey = 'file:a';
  assert.equal(syncSidebarForActiveTab(state, tracker), false);
  assert.equal(state.activeView, 'hosts');

  // Collapsed or narrow layout never auto-switches
  state.activeView = 'git';
  state.sidebarCollapsed = true;
  state.activeTabKey = 'ssh:1';
  assert.equal(syncSidebarForActiveTab(state, tracker), false);
  assert.equal(state.activeView, 'git');

  state.sidebarCollapsed = false;
  state.isNarrow = true;
  state.activeTabKey = 'sftp:1';
  assert.equal(syncSidebarForActiveTab(state, tracker), false);
  assert.equal(state.activeView, 'git');

  // Closing last ssh tab (activeTabKey -> null) restores prior view
  state.isNarrow = false;
  state.activeTabKey = 'file:a';
  syncSidebarForActiveTab(state, tracker);
  state.activeTabKey = 'ssh:1';
  assert.equal(syncSidebarForActiveTab(state, tracker), true);
  assert.equal(state.activeView, 'hosts');
  state.activeTabKey = null;
  assert.equal(syncSidebarForActiveTab(state, tracker), true);
  assert.equal(state.activeView, 'git');
});

test('getTabSidekickId returns live SSH/SFTP IDs when available and falls back to tab.key', () => {
  assert.equal(getTabSidekickId(null), '');
  assert.equal(getTabSidekickId({ key: 'file:/repo::src/a.js', kind: 'file' }), 'file:/repo::src/a.js');
  assert.equal(getTabSidekickId({ key: 'db-table:c1:public:users', kind: 'db-table' }), 'db-table:c1:public:users');
  assert.equal(getTabSidekickId({ key: 'settings', kind: 'settings' }), 'settings');

  // SSH prefers active pane sessionId, then any pane sessionId, then tab.key
  assert.equal(
    getTabSidekickId({
      key: 'ssh:2',
      kind: 'ssh',
      ssh: {
        activePaneId: 'p2',
        panes: [
          { id: 'p1', sessionId: 'sess-1' },
          { id: 'p2', sessionId: 'sess-2' },
        ],
      },
    }),
    'sess-2',
  );
  assert.equal(
    getTabSidekickId({
      key: 'ssh:2',
      kind: 'ssh',
      ssh: {
        activePaneId: 'p2',
        panes: [
          { id: 'p1', sessionId: 'sess-1' },
          { id: 'p2', sessionId: null },
        ],
      },
    }),
    'sess-1',
  );
  assert.equal(getTabSidekickId({ key: 'ssh:2', kind: 'ssh', ssh: { panes: [] } }), 'ssh:2');

  // SFTP prefers active remote pane connId, then right/left remote pane, then sftp.connId, then tab.key
  assert.equal(
    getTabSidekickId({
      key: 'sftp:host-1',
      kind: 'sftp',
      sftp: {
        activeSlot: 'left',
        panes: {
          left: { mode: 'remote', connId: 'conn-left' },
          right: { mode: 'remote', connId: 'conn-right' },
        },
      },
    }),
    'conn-left',
  );
  assert.equal(
    getTabSidekickId({
      key: 'sftp:host-1',
      kind: 'sftp',
      sftp: {
        activeSlot: 'left',
        panes: {
          left: { mode: 'local', connId: null },
          right: { mode: 'remote', connId: 'conn-right' },
        },
      },
    }),
    'conn-right',
  );
  assert.equal(
    getTabSidekickId({ key: 'sftp:host-1', kind: 'sftp', sftp: { connId: 'conn-legacy', panes: {} } }),
    'conn-legacy',
  );
  assert.equal(getTabSidekickId({ key: 'sftp:host-1', kind: 'sftp', sftp: { panes: {} } }), 'sftp:host-1');
});
