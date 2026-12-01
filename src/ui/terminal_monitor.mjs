import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';

function sessionProjectInfo(s) {
  const root = s.containerKey || s.projectRoot || s.projectRoots?.[0] || (s.kind === 'local' ? s.cwd : '');
  const clean = String(root || '').replace(/[/\\]+$/, '');
  const name = clean ? clean.split(/[/\\]/).pop() || '' : '';
  if (name) return { key: `proj:${clean}`, name, path: clean, icon: 'folder' };
  if (s.kind === 'ssh') return { key: 'ssh', name: 'SSH Sessions', path: '', icon: 'remote-explorer' };
  return { key: 'other', name: 'Other Sessions', path: '', icon: 'terminal' };
}

function groupSessionsByProject(sessions) {
  const groups = new Map();
  for (const s of sessions) {
    const info = sessionProjectInfo(s);
    let grp = groups.get(info.key);
    if (!grp) {
      grp = { ...info, sessions: [] };
      groups.set(info.key, grp);
    }
    grp.sessions.push(s);
  }
  return [...groups.values()];
}

function formatRelativeAge(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (secs < 60) return 'just now';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function createTerminalMonitorController({
  state,
  callTool,
  renderAll,
  renderViewer,
  showToast,
  isLocalDrawerSession,
  focusLocalDrawerSession,
  closeLocalDrawerSession,
  findSshTabBySession,
  focusSshTab,
}) {
  const monState = {
    sessions: [],
    maxSessions: 12,
    loading: false,
    loaded: false,
    error: null,
    busyIds: new Set(),
    confirmKillAll: false,
  };

  function isMonitorActive() {
    return state.activeTabKey === 'terminals';
  }

  async function refresh({ silent = false } = {}) {
    if (monState.loading) return;
    monState.loading = true;
    monState.error = null;
    if (!silent && isMonitorActive()) renderViewer();

    try {
      const res = await callTool('sidekick_term_io', { action: 'list' });
      const list = Array.isArray(res?.sessions) ? res.sessions : [];
      list.sort((a, b) => {
        if (Boolean(a.alive) !== Boolean(b.alive)) return a.alive ? -1 : 1;
        return (b.createdAt || 0) - (a.createdAt || 0);
      });
      monState.sessions = list;
      monState.maxSessions = Number(res?.maxSessions) || 12;
      monState.loaded = true;
      if (monState.sessions.length === 0) monState.confirmKillAll = false;
    } catch (err) {
      monState.error = err?.message || 'Failed to list terminal sessions.';
    } finally {
      monState.loading = false;
      if (isMonitorActive()) renderViewer();
    }
  }

  function openTerminalMonitorTab() {
    const key = 'terminals';
    let tab = state.tabs.find((t) => t.key === key);
    if (!tab) {
      tab = {
        key,
        kind: 'terminals',
        workspace: null,
        workspaceName: 'Sidekick',
        relPath: 'Terminal Monitor',
        name: 'Terminals',
        loading: false,
        error: null,
      };
      state.tabs.push(tab);
    }
    state.activeTabKey = key;
    if (state.isNarrow) state.narrowMode = 'viewer';
    renderAll();
    refresh({ silent: false });
    return tab;
  }

  async function closeSingleSession(sessionId) {
    if (!sessionId || monState.busyIds.has(sessionId)) return;
    monState.busyIds.add(sessionId);
    if (isMonitorActive()) renderViewer();
    try {
      if (isLocalDrawerSession?.(sessionId)) {
        closeLocalDrawerSession?.(sessionId);
      } else {
        await callTool('sidekick_term_io', { action: 'close', sessionId });
      }
      await refresh({ silent: true });
    } catch (err) {
      showToast?.(`Failed to close terminal: ${err?.message || err}`);
    } finally {
      monState.busyIds.delete(sessionId);
      if (isMonitorActive()) renderViewer();
    }
  }

  async function closeExitedSessions() {
    const exited = monState.sessions.filter((s) => !s.alive);
    if (!exited.length) return;
    for (const s of exited) monState.busyIds.add(s.sessionId);
    if (isMonitorActive()) renderViewer();
    try {
      await Promise.allSettled(
        exited.map((s) =>
          isLocalDrawerSession?.(s.sessionId)
            ? Promise.resolve(closeLocalDrawerSession?.(s.sessionId))
            : callTool('sidekick_term_io', { action: 'close', sessionId: s.sessionId }),
        ),
      );
      showToast?.(`Closed ${exited.length} exited terminal(s)`);
    } finally {
      for (const s of exited) monState.busyIds.delete(s.sessionId);
      await refresh({ silent: true });
    }
  }

  async function killAllSessions() {
    const list = [...monState.sessions];
    monState.confirmKillAll = false;
    if (!list.length) return;
    for (const s of list) monState.busyIds.add(s.sessionId);
    if (isMonitorActive()) renderViewer();
    try {
      await Promise.allSettled(
        list.map((s) =>
          isLocalDrawerSession?.(s.sessionId)
            ? Promise.resolve(closeLocalDrawerSession?.(s.sessionId))
            : callTool('sidekick_term_io', { action: 'close', sessionId: s.sessionId }),
        ),
      );
      showToast?.(`Closed ${list.length} terminal session(s)`);
    } finally {
      for (const s of list) monState.busyIds.delete(s.sessionId);
      await refresh({ silent: true });
    }
  }

  function focusSession(sessionId) {
    if (isLocalDrawerSession?.(sessionId)) {
      focusLocalDrawerSession?.(sessionId);
      return;
    }
    const sshTab = findSshTabBySession?.(sessionId);
    if (sshTab) {
      focusSshTab?.(sshTab, sessionId);
    }
  }

  function renderSessionRow(s) {
    const busy = monState.busyIds.has(s.sessionId);
    const inDrawer = Boolean(isLocalDrawerSession?.(s.sessionId));
    const sshTab = !inDrawer ? findSshTabBySession?.(s.sessionId) : null;
    const canFocus = inDrawer || Boolean(sshTab);
    const locLabel = inDrawer ? 'Drawer' : sshTab ? 'SSH Tab' : 'Background / Other';

    const titleText =
      s.processTitle && s.processTitle !== s.title ? `${s.title || 'shell'} (${s.processTitle})` : s.title || s.sessionId;
    const kindLabel = s.kind === 'ssh' ? 'SSH' : 'Local';
    const stateLabel = s.alive
      ? s.kind === 'ssh' && s.sshState && s.sshState !== 'connected'
        ? s.sshState
        : 'Running'
      : `Exited ${s.exitCode ?? 0}`;

    const descParts = [
      s.cwd || s.projectRoot || '',
      s.pid ? `PID ${s.pid}` : '',
      formatRelativeAge(s.createdAt),
      s.sessionId,
    ].filter(Boolean);

    return `
      <div class="settings-row${busy ? ' is-busy' : ''}">
        <div class="settings-row-info">
          <div class="svc-row-main">
            <span class="svc-state-dot ${s.alive ? 'running' : 'stopped'}" aria-hidden="true"></span>
            <span class="settings-row-label" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(titleText)}</span>
            <span class="host-meta-tag">${esc(kindLabel)}</span>
            <span class="host-meta-tag">${esc(stateLabel)}</span>
            <span class="host-meta-tag">${esc(locLabel)}</span>
          </div>
          <div class="settings-row-desc" style="font-family:var(--sk-font-mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(descParts.join(' · '))}">${esc(descParts.join(' · '))}</div>
        </div>
        <div class="settings-row-control settings-row-actions">
          ${
            canFocus
              ? `<button type="button" class="btn-sm secondary" data-tm-focus="${esc(s.sessionId)}" ${busy ? 'disabled' : ''}>Focus</button>`
              : ''
          }
          <button type="button" class="btn-sm danger" data-tm-close="${esc(s.sessionId)}" ${busy ? 'disabled' : ''}>Close</button>
        </div>
      </div>`;
  }

  function renderProjectCard(group) {
    const count = group.sessions.length;
    return `
      <div class="wg-card" data-tm-project="${esc(group.name)}">
        <div class="wg-card-head" style="display:flex;align-items:center;justify-content:space-between;gap:8px;text-transform:none" title="${esc(group.path || group.name)}">
          <span class="svc-row-main">${ci(group.icon)}<span>${esc(group.name)}</span></span>
          <span class="host-meta-tag">${count} ${count === 1 ? 'session' : 'sessions'}</span>
        </div>
        <div class="settings-rows" style="border:none;border-radius:0">
          ${group.sessions.map(renderSessionRow).join('')}
        </div>
      </div>`;
  }

  function renderTerminalMonitorBody(_tab, body) {
    body.classList.add('settings-mode');
    if (!monState.loaded && !monState.loading) {
      queueMicrotask(() => refresh({ silent: false }));
    }

    const total = monState.sessions.length;
    const max = monState.maxSessions || 12;
    const liveCount = monState.sessions.filter((s) => s.alive).length;
    const exitedCount = total - liveCount;
    const atLimit = total >= max;

    const listHtml =
      monState.loading && !monState.loaded
        ? '<div class="sidebar-empty">Loading active terminal sessions…</div>'
        : monState.error && !monState.loaded
          ? `
            <div class="sidebar-empty" role="alert">
              <div style="color:var(--sk-git-deleted);margin-bottom:8px">${esc(monState.error)}</div>
              <button type="button" class="btn-sm secondary" id="btnTermMonRetry">Retry</button>
            </div>`
          : total === 0
            ? '<div class="sidebar-empty">No active backend terminal sessions.</div>'
            : `<div style="display:flex;flex-direction:column;gap:12px">${groupSessionsByProject(monState.sessions).map(renderProjectCard).join('')}</div>`;

    body.innerHTML = `
      <div class="settings-page">
        <div class="settings-header">
          <div class="settings-header-top">
            <div>
              <h2 class="settings-title">Terminal Sessions</h2>
              <p class="settings-subtitle">
                ${esc(String(total))} / ${esc(String(max))} sessions used (${esc(String(liveCount))} running, ${esc(String(exitedCount))} exited)
                ${atLimit ? ' · <span style="color:var(--sk-git-deleted);font-weight:600">Limit reached</span>' : ''}
              </p>
            </div>
            <div class="settings-row-actions">
              <button type="button" class="btn-sm secondary" id="btnTermMonRefresh" ${monState.loading ? 'disabled' : ''}>${ci('refresh')} Refresh</button>
              ${
                exitedCount > 0
                  ? `<button type="button" class="btn-sm secondary" id="btnTermMonCloseExited">Close Exited (${exitedCount})</button>`
                  : ''
              }
              ${
                total > 0
                  ? '<button type="button" class="btn-sm danger" id="btnTermMonAskKillAll">Close All</button>'
                  : ''
              }
            </div>
          </div>
          ${
            monState.confirmKillAll
              ? `
            <div class="svc-confirm" role="alert" style="margin:0">
              <span>Close all ${total} backend terminal session(s) across all tabs and conversations?</span>
              <div class="svc-confirm-btns">
                <button type="button" class="btn-sm danger" id="btnTermMonDoKillAll">Close All (${total})</button>
                <button type="button" class="btn-sm secondary" id="btnTermMonCancelKillAll">Cancel</button>
              </div>
            </div>`
              : ''
          }
        </div>
        <div class="settings-content">
          <section class="settings-section">
            <h3 class="settings-section-title">Active Sessions</h3>
            ${listHtml}
          </section>
        </div>
      </div>`;

    const retryBtn = body.querySelector('#btnTermMonRetry');
    if (retryBtn) retryBtn.onclick = () => refresh({ silent: false });

    const refreshBtn = body.querySelector('#btnTermMonRefresh');
    if (refreshBtn) refreshBtn.onclick = () => refresh({ silent: false });

    const closeExitedBtn = body.querySelector('#btnTermMonCloseExited');
    if (closeExitedBtn) closeExitedBtn.onclick = () => closeExitedSessions();

    const askKillAllBtn = body.querySelector('#btnTermMonAskKillAll');
    if (askKillAllBtn) {
      askKillAllBtn.onclick = () => {
        monState.confirmKillAll = !monState.confirmKillAll;
        renderViewer();
      };
    }

    const doKillAllBtn = body.querySelector('#btnTermMonDoKillAll');
    if (doKillAllBtn) doKillAllBtn.onclick = () => killAllSessions();

    const cancelKillAllBtn = body.querySelector('#btnTermMonCancelKillAll');
    if (cancelKillAllBtn) {
      cancelKillAllBtn.onclick = () => {
        monState.confirmKillAll = false;
        renderViewer();
      };
    }

    body.onclick = (e) => {
      const focusBtn = e.target.closest('[data-tm-focus]');
      if (focusBtn) {
        focusSession(focusBtn.dataset.tmFocus);
        return;
      }
      const closeBtn = e.target.closest('[data-tm-close]');
      if (closeBtn) {
        closeSingleSession(closeBtn.dataset.tmClose);
      }
    };
  }

  return {
    openTerminalMonitorTab,
    renderTerminalMonitorBody,
    refresh,
    getState: () => monState,
  };
}
