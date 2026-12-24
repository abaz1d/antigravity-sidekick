/**
 * Pure VS Code / Antigravity IDE editor-tab batch close & pin helpers.
 */

export function selectTabKeysToClose(tabs, mode, targetKey, isDirtyFn = () => false) {
  if (!Array.isArray(tabs) || tabs.length === 0) return [];
  const idx = tabs.findIndex((t) => t.key === targetKey);

  if (mode === 'close') {
    return idx >= 0 ? [tabs[idx].key] : [];
  }
  if (mode === 'others') {
    if (idx === -1) return [];
    return tabs.filter((t) => t.key !== targetKey && !t.pinned).map((t) => t.key);
  }
  if (mode === 'right') {
    if (idx === -1) return [];
    return tabs
      .slice(idx + 1)
      .filter((t) => !t.pinned)
      .map((t) => t.key);
  }
  if (mode === 'saved') {
    return tabs.filter((t) => !t.pinned && !isDirtyFn(t)).map((t) => t.key);
  }
  if (mode === 'all') {
    const unpinned = tabs.filter((t) => !t.pinned).map((t) => t.key);
    return unpinned.length > 0 ? unpinned : tabs.map((t) => t.key);
  }
  return [];
}

/**
 * Toggles `pinned` on `targetKey` and keeps pinned tabs grouped at the left
 * while preserving relative order inside both groups (VS Code parity).
 */
export function toggleTabPinned(tabs, targetKey) {
  if (!Array.isArray(tabs)) return false;
  const tab = tabs.find((t) => t.key === targetKey);
  if (!tab) return false;
  tab.pinned = !tab.pinned;
  const pinned = tabs.filter((t) => t.pinned);
  const regular = tabs.filter((t) => !t.pinned);
  tabs.splice(0, tabs.length, ...pinned, ...regular);
  return tab.pinned;
}

/** Returns the best remoteable Sidekick ID for a tab (live session/conn ID when available, else tab.key). */
export function getTabSidekickId(tab) {
  if (!tab || typeof tab !== 'object') return '';
  if (tab.kind === 'ssh') {
    const panes = Array.isArray(tab.ssh?.panes) ? tab.ssh.panes : [];
    const active = panes.find((p) => p.id === tab.ssh?.activePaneId && p.sessionId);
    const any = panes.find((p) => p.sessionId);
    return String(active?.sessionId || any?.sessionId || tab.key || '');
  }
  if (tab.kind === 'sftp') {
    const panes = tab.sftp?.panes;
    const active = panes?.[tab.sftp?.activeSlot];
    const connId =
      (active?.mode === 'remote' && active.connId) ||
      (panes?.right?.mode === 'remote' && panes.right.connId) ||
      (panes?.left?.mode === 'remote' && panes.left.connId) ||
      tab.sftp?.connId ||
      '';
    return String(connId || tab.key || '');
  }
  return String(tab.key || '');
}

/** Deterministic tab key matching buildRestoredTab() for serialized UI session entries. */
export function sessionTabKey(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (entry.kind === 'settings') return 'settings';
  if (
    (entry.kind === 'untitled' ||
      entry.kind === 'db-query' ||
      entry.kind === 'search-editor' ||
      entry.kind === 'compare') &&
    entry.key
  ) {
    return entry.key;
  }
  if (entry.kind === 'db-table' && entry.connId && entry.table) {
    const schema = entry.schema || (entry.driver === 'sqlite' ? 'main' : 'public');
    return `db-table:${entry.connId}:${schema}:${entry.table}`;
  }
  if (entry.kind === 'commit' && entry.workspace && entry.commitHash) {
    return `commit:${entry.workspace}::${entry.commitHash}`;
  }
  if (entry.kind === 'api' && entry.workspace && entry.relPath) {
    return `api:${entry.workspace}::${entry.relPath}`;
  }
  if (entry.kind === 'diff' && entry.workspace && entry.relPath) {
    return entry.commitHash
      ? `commitdiff:${entry.workspace}::${entry.commitHash}::${entry.relPath}`
      : `diff:${entry.workspace}::${entry.staged ? 'staged:' : ''}${entry.relPath}`;
  }
  if (entry.workspace && entry.relPath) {
    return `file:${entry.workspace}::${entry.relPath}`;
  }
  return '';
}

/**
 * 3-way tab merge when saving against a newer remote revision:
 * keeps remote/local closures closed while preserving newly opened local tabs and local entry edits.
 */
export function mergeSessionTabsOnConflict(baseEntries = [], localEntries = [], remoteEntries = []) {
  const indexByKey = (list) => {
    const m = new Map();
    for (const e of Array.isArray(list) ? list : []) {
      const k = sessionTabKey(e);
      if (k && !m.has(k)) m.set(k, e);
    }
    return m;
  };
  const baseMap = indexByKey(baseEntries);
  const localMap = indexByKey(localEntries);
  const remoteMap = indexByKey(remoteEntries);

  const out = [];
  const seen = new Set();

  for (const r of Array.isArray(remoteEntries) ? remoteEntries : []) {
    const k = sessionTabKey(r);
    if (!k || seen.has(k)) continue;
    const inBase = baseMap.has(k);
    const local = localMap.get(k);
    if (inBase && !local) continue; // closed locally
    seen.add(k);
    if (local && (!inBase || JSON.stringify(local) !== JSON.stringify(baseMap.get(k)))) {
      out.push(local);
    } else {
      out.push(r);
    }
  }

  for (const l of Array.isArray(localEntries) ? localEntries : []) {
    const k = sessionTabKey(l);
    if (!k || seen.has(k)) continue;
    if (!baseMap.has(k) && !remoteMap.has(k)) {
      seen.add(k);
      out.push(l);
    }
  }

  return out;
}

const HOST_TAB_KINDS = new Set(['ssh', 'sftp']);

/**
 * Auto-switches sidebar to `hosts` when focusing an SSH/SFTP tab (when sidebar is visible),
 * and restores the prior non-hosts view when returning to a non-SSH/SFTP tab.
 */
export function syncSidebarForActiveTab(state, tracker) {
  if (!state || !tracker) return false;
  const activeKey = state.activeTabKey || null;
  if (activeKey === tracker.lastTabKey) return false;
  tracker.lastTabKey = activeKey;

  if (state.sidebarCollapsed || state.isNarrow) return false;

  const activeTab = Array.isArray(state.tabs) ? state.tabs.find((t) => t.key === activeKey) : null;
  if (activeTab && HOST_TAB_KINDS.has(activeTab.kind)) {
    if (state.activeView !== 'hosts') {
      tracker.returnView = state.activeView;
      state.activeView = 'hosts';
      return true;
    }
    return false;
  }

  if (tracker.returnView && state.activeView === 'hosts') {
    state.activeView = tracker.returnView;
    tracker.returnView = null;
    return true;
  }
  tracker.returnView = null;
  return false;
}
