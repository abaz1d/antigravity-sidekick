import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';

function sessionProjectName(s) {
  const root = s.containerKey || s.projectRoot || s.projectRoots?.[0] || (s.kind === 'local' ? s.cwd : '');
  const clean = String(root || '').replace(/[/\\]+$/, '');
  return clean ? clean.split(/[/\\]/).pop() || '' : '';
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
  closeSshSession,
  attachSession,
}) {
  const monState = {
    sessions: [],
    maxSessions: 12,
    loading: false,
    loaded: false,
    error: null,
    busyIds: new Set(),
    confirmCloseId: null,
    confirmKillAll: false,
    filter: 'all', // all | local | ssh | detached
    query: '',
    expandedId: null,
    peekById: new Map(), // sessionId -> { loading, lines, error }
  };

  function isMonitorActive() {
    return state.activeTabKey === 'terminals';
  }

  function classifyLocation(s) {
    const inDrawer = Boolean(isLocalDrawerSession?.(s.sessionId));
    const sshTab = !inDrawer ? findSshTabBySession?.(s.sessionId) : null;
    const isDetached = !inDrawer && !sshTab && s.attachedClients === 0;
    const locLabel = inDrawer
      ? 'Drawer'
      : sshTab
        ? 'SSH Tab'
        : isDetached
          ? 'Detached'
          : 'Background / Other';
    return { inDrawer, sshTab, isDetached, locLabel };
  }

  async function loadPeek(sessionId, { force = false } = {}) {
    if (!sessionId) return;
    const cur = monState.peekById.get(sessionId);
    if (!force && cur && (cur.loading || cur.lines !== null)) return;
    monState.peekById.set(sessionId, { loading: true, lines: null, error: null });
    if (isMonitorActive()) renderListOnly();
    try {
      const res = await callTool('sidekick_term_io', { action: 'peek', sessionId, tail: 5 });
      const lines = Array.isArray(res?.lines)
        ? res.lines
        : res?.output
          ? String(res.output)
              .split('\n')
              .map((l) => l.trimEnd())
              .filter((l) => l.trim().length > 0)
              .slice(-5)
          : [];
      monState.peekById.set(sessionId, { loading: false, lines, error: null });
    } catch (err) {
      monState.peekById.set(sessionId, {
        loading: false,
        lines: [],
        error: err?.message || 'Failed to read output.',
      });
    }
    if (isMonitorActive()) renderListOnly();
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
      const validIds = new Set(list.map((s) => s.sessionId));
      for (const id of [...monState.peekById.keys()]) {
        if (!validIds.has(id)) monState.peekById.delete(id);
      }
      if (monState.expandedId && !validIds.has(monState.expandedId)) {
        monState.expandedId = null;
      }
      if (monState.confirmCloseId && !validIds.has(monState.confirmCloseId)) {
        monState.confirmCloseId = null;
      }
    } catch (err) {
      monState.error = err?.message || 'Failed to list terminal sessions.';
    } finally {
      monState.loading = false;
      if (isMonitorActive()) renderViewer();
      if (monState.expandedId && isMonitorActive()) {
        loadPeek(monState.expandedId, { force: true });
      }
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

  async function terminateSession(sessionId) {
    if (isLocalDrawerSession?.(sessionId)) {
      await Promise.resolve(closeLocalDrawerSession?.(sessionId));
      return;
    }
    const sshTab = findSshTabBySession?.(sessionId);
    if (sshTab && closeSshSession) {
      const closed = await Promise.resolve(closeSshSession(sshTab, sessionId));
      if (closed) return;
    }
    await callTool('sidekick_term_io', { action: 'close', sessionId });
  }

  async function closeSingleSession(sessionId) {
    if (!sessionId || monState.busyIds.has(sessionId)) return;
    if (monState.confirmCloseId === sessionId) monState.confirmCloseId = null;
    monState.busyIds.add(sessionId);
    if (isMonitorActive()) renderViewer();
    try {
      await terminateSession(sessionId);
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
      await Promise.allSettled(exited.map((s) => terminateSession(s.sessionId)));
      showToast?.(`Closed ${exited.length} exited terminal(s)`);
    } finally {
      for (const s of exited) monState.busyIds.delete(s.sessionId);
      await refresh({ silent: true });
    }
  }

  async function killAllSessions() {
    const list = [...monState.sessions];
    monState.confirmKillAll = false;
    monState.confirmCloseId = null;
    if (!list.length) return;
    for (const s of list) monState.busyIds.add(s.sessionId);
    if (isMonitorActive()) renderViewer();
    try {
      await Promise.allSettled(list.map((s) => terminateSession(s.sessionId)));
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

  async function attachExistingSession(sessionId) {
    if (!attachSession || !sessionId || monState.busyIds.has(sessionId)) return;
    const session = monState.sessions.find((s) => s.sessionId === sessionId);
    if (!session) return;
    monState.busyIds.add(sessionId);
    if (isMonitorActive()) renderViewer();
    try {
      await attachSession(session);
      await refresh({ silent: true });
    } catch (err) {
      showToast?.(`Failed to attach terminal: ${err?.message || err}`);
    } finally {
      monState.busyIds.delete(sessionId);
      if (isMonitorActive()) renderViewer();
    }
  }

  async function toggleAgentAccess(sessionId, allow) {
    if (!sessionId || monState.busyIds.has(sessionId)) return;
    monState.busyIds.add(sessionId);
    if (isMonitorActive()) renderListOnly();
    try {
      const res = await callTool('sidekick_term_io', {
        action: 'agent_access',
        sessionId,
        allow: Boolean(allow),
      });
      const target = monState.sessions.find((s) => s.sessionId === sessionId);
      if (target) target.agentAccess = Boolean(res?.agentAccess ?? allow);
    } catch (err) {
      showToast?.(`Failed to update agent access: ${err?.message || err}`);
    } finally {
      monState.busyIds.delete(sessionId);
      if (isMonitorActive()) renderListOnly();
    }
  }

  function toggleExpanded(sessionId) {
    if (!sessionId) return;
    monState.expandedId = monState.expandedId === sessionId ? null : sessionId;
    if (isMonitorActive()) renderListOnly();
    if (monState.expandedId) loadPeek(monState.expandedId);
  }

  function filteredSessions() {
    const q = monState.query.trim().toLowerCase();
    return monState.sessions.filter((s) => {
      if (monState.filter === 'local' && s.kind !== 'local') return false;
      if (monState.filter === 'ssh' && s.kind !== 'ssh') return false;
      if (monState.filter === 'detached' && !classifyLocation(s).isDetached) return false;
      if (q) {
        const hay = [
          s.title,
          s.processTitle,
          sessionProjectName(s),
          s.sshTarget,
          s.cwd,
          s.projectRoot,
          s.sessionId,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderPeekPanel(s, busy, targetText) {
    const peek = monState.peekById.get(s.sessionId);
    const createdText = formatRelativeAge(s.createdAt);
    const activeText = formatRelativeAge(s.lastActivityAt || s.createdAt);
    const metaParts = [
      s.pid ? `PID ${s.pid}` : '',
      s.sessionId,
      targetText,
      createdText ? `created ${createdText}` : '',
      activeText ? `active ${activeText}` : '',
    ].filter(Boolean);

    const peekContent = !peek || peek.loading
      ? '<div class="tm-peek-status">Loading recent output…</div>'
      : peek.error
        ? `<div class="tm-peek-status is-error">${esc(peek.error)}</div>`
        : peek.lines.length === 0
          ? '<div class="tm-peek-status">No output buffered yet.</div>'
          : peek.lines.map((line) => `<div class="tm-peek-line">${esc(line)}</div>`).join('');

    return `
      <div class="tm-peek-panel" data-tm-peek="${esc(s.sessionId)}">
        <div class="tm-peek-meta">
          <span class="tm-peek-meta-text" title="${esc(metaParts.join(' · '))}">${esc(metaParts.join(' · '))}</span>
          ${
            s.kind === 'ssh'
              ? `<label class="tm-agent-toggle">
                  <input type="checkbox" data-tm-agent="${esc(s.sessionId)}" ${s.agentAccess ? 'checked' : ''} ${busy ? 'disabled' : ''} />
                  <span>Allow Agent Access</span>
                </label>`
              : ''
          }
        </div>
        <div class="tm-peek-box" role="log" aria-label="Recent terminal output">${peekContent}</div>
      </div>`;
  }

  function renderRowConfirm(s, titleText, inDrawer, sshTab) {
    const targetDesc = sshTab
      ? 'This will close the open SSH tab and disconnect the remote session.'
      : inDrawer
        ? 'This will close the terminal pane in the drawer and terminate its shell.'
        : 'This will terminate the backend terminal session.';
    return `
      <div class="svc-confirm tm-row-confirm" role="alert" data-tm-confirm="${esc(s.sessionId)}">
        <span>Close "${esc(titleText)}"? ${esc(targetDesc)}</span>
        <div class="svc-confirm-btns">
          <button type="button" class="btn-sm danger" data-tm-close-confirm="${esc(s.sessionId)}">Close Session</button>
          <button type="button" class="btn-sm secondary" data-tm-close-cancel>Cancel</button>
        </div>
      </div>`;
  }

  function renderSessionRow(s) {
    const busy = monState.busyIds.has(s.sessionId);
    const expanded = monState.expandedId === s.sessionId;
    const confirming = monState.confirmCloseId === s.sessionId;
    const { inDrawer, sshTab, isDetached, locLabel } = classifyLocation(s);
    const canFocus = inDrawer || Boolean(sshTab);
    const canAttach = Boolean(attachSession) && !canFocus && (s.kind === 'ssh' || isDetached);

    const titleText =
      s.processTitle && s.processTitle !== s.title ? `${s.title || 'shell'} (${s.processTitle})` : s.title || s.sessionId;
    const kindTag = s.kind === 'ssh' ? 'SSH' : sessionProjectName(s) || 'Local';
    const stateLabel = s.alive
      ? s.kind === 'ssh' && s.sshState && s.sshState !== 'connected'
        ? s.sshState
        : 'Running'
      : `Exited ${s.exitCode ?? 0}`;
    const targetText = s.kind === 'ssh' ? s.sshTarget || s.cwd || '' : s.cwd || s.projectRoot || '';
    const ageText = formatRelativeAge(s.lastActivityAt || s.createdAt);

    return `
      <div class="tm-row-wrap${expanded ? ' is-expanded' : ''}">
        <div class="settings-row tm-row${busy ? ' is-busy' : ''}" data-tm-row="${esc(s.sessionId)}">
          <div class="tm-row-lead">
            <button type="button" class="tm-expand-btn" data-tm-toggle="${esc(s.sessionId)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-label="${expanded ? 'Collapse details' : 'Expand details'}">
              ${ci(expanded ? 'chevron-down' : 'chevron-right')}
            </button>
            <div class="settings-row-info tm-row-main">
              <div class="svc-row-main">
                <span class="svc-state-dot ${s.alive ? 'running' : 'stopped'}" aria-hidden="true"></span>
                <span class="settings-row-label tm-row-title">${esc(titleText)}</span>
                <span class="host-meta-tag">${esc(kindTag)}</span>
                <span class="host-meta-tag${isDetached ? ' is-warn' : ''}">${esc(locLabel)}</span>
                ${!s.alive || (s.kind === 'ssh' && s.sshState !== 'connected') ? `<span class="host-meta-tag">${esc(stateLabel)}</span>` : ''}
                ${s.kind === 'ssh' && s.agentAccess ? '<span class="host-meta-tag is-on">Agent</span>' : ''}
              </div>
              <div class="settings-row-desc tm-row-sub" title="${esc(targetText)}">
                <span>${esc(targetText || s.sessionId)}</span>
                ${ageText ? `<span> · ${esc(ageText)}</span>` : ''}
              </div>
            </div>
          </div>
          <div class="settings-row-control settings-row-actions">
            ${
              canFocus
                ? `<button type="button" class="btn-sm secondary" data-tm-focus="${esc(s.sessionId)}" ${busy ? 'disabled' : ''}>Focus</button>`
                : canAttach
                  ? `<button type="button" class="btn-sm primary" data-tm-attach="${esc(s.sessionId)}" ${busy ? 'disabled' : ''}>Attach</button>`
                  : ''
            }
            <button type="button" class="btn-sm danger" data-tm-close="${esc(s.sessionId)}" ${busy || confirming ? 'disabled' : ''}>Close</button>
          </div>
        </div>
        ${confirming ? renderRowConfirm(s, titleText, inDrawer, sshTab) : ''}
        ${expanded ? renderPeekPanel(s, busy, targetText) : ''}
      </div>`;
  }

  function renderSessionListHtml() {
    if (monState.loading && !monState.loaded) {
      return '<div class="sidebar-empty">Loading active terminal sessions…</div>';
    }
    if (monState.error && !monState.loaded) {
      return `
        <div class="sidebar-empty" role="alert">
          <div style="color:var(--sk-git-deleted);margin-bottom:8px">${esc(monState.error)}</div>
          <button type="button" class="btn-sm secondary" id="btnTermMonRetry">Retry</button>
        </div>`;
    }
    if (monState.sessions.length === 0) {
      return '<div class="sidebar-empty">No active backend terminal sessions.</div>';
    }
    const items = filteredSessions();
    if (items.length === 0) {
      return '<div class="sidebar-empty">No sessions match the current filter.</div>';
    }
    return `<div class="settings-rows tm-rows">${items.map(renderSessionRow).join('')}</div>`;
  }

  let activeBody = null;

  function renderListOnly() {
    if (!activeBody) return;
    const container = activeBody.querySelector('#tmSessionList');
    if (container) container.innerHTML = renderSessionListHtml();
  }

  function renderTerminalMonitorBody(_tab, body) {
    activeBody = body;
    body.classList.add('settings-mode');
    if (!monState.loaded && !monState.loading) {
      queueMicrotask(() => refresh({ silent: false }));
    }

    const total = monState.sessions.length;
    const max = monState.maxSessions || 12;
    const liveCount = monState.sessions.filter((s) => s.alive).length;
    const exitedCount = total - liveCount;
    const localCount = monState.sessions.filter((s) => s.kind === 'local').length;
    const sshCount = monState.sessions.filter((s) => s.kind === 'ssh').length;
    const detachedCount = monState.sessions.filter((s) => classifyLocation(s).isDetached).length;
    const atLimit = total >= max;

    const filters = [
      ['all', `All (${total})`],
      ['local', `Local (${localCount})`],
      ['ssh', `SSH (${sshCount})`],
      ['detached', `Detached (${detachedCount})`],
    ];

    body.innerHTML = `
      <div class="settings-page">
        <div class="settings-header">
          <div class="settings-header-top">
            <div>
              <h2 class="settings-title">Terminal Sessions</h2>
              <p class="settings-subtitle">
                ${esc(String(total))} / ${esc(String(max))} sessions used (${esc(String(liveCount))} running, ${esc(String(exitedCount))} exited) · ${esc(String(localCount))} Local · ${esc(String(sshCount))} SSH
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
          <div class="tm-toolbar">
            <div class="tm-filter-group" role="tablist" aria-label="Filter terminal sessions">
              ${filters
                .map(
                  ([key, label]) =>
                    `<button type="button" class="btn-sm ${monState.filter === key ? 'primary' : 'secondary'}" data-tm-filter="${key}" role="tab" aria-selected="${monState.filter === key ? 'true' : 'false'}">${esc(label)}</button>`,
                )
                .join('')}
            </div>
            <input type="search" id="tmSearchInput" class="tm-search" value="${esc(monState.query)}" placeholder="Filter name, host, workspace…" aria-label="Filter terminal sessions" />
          </div>
        </div>
        <div class="settings-content">
          <section class="settings-section">
            <div id="tmSessionList">${renderSessionListHtml()}</div>
          </section>
        </div>
      </div>`;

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

    const searchInput = body.querySelector('#tmSearchInput');
    if (searchInput) {
      searchInput.oninput = (e) => {
        monState.query = e.target.value;
        renderListOnly();
      };
    }

    body.onchange = (e) => {
      const agentCb = e.target.closest('[data-tm-agent]');
      if (agentCb) {
        toggleAgentAccess(agentCb.dataset.tmAgent, agentCb.checked);
      }
    };

    body.onclick = (e) => {
      if (e.target.closest('#btnTermMonRetry')) {
        refresh({ silent: false });
        return;
      }
      const filterBtn = e.target.closest('[data-tm-filter]');
      if (filterBtn) {
        monState.filter = filterBtn.dataset.tmFilter;
        renderViewer();
        return;
      }
      const focusBtn = e.target.closest('[data-tm-focus]');
      if (focusBtn) {
        focusSession(focusBtn.dataset.tmFocus);
        return;
      }
      const attachBtn = e.target.closest('[data-tm-attach]');
      if (attachBtn) {
        attachExistingSession(attachBtn.dataset.tmAttach);
        return;
      }
      const closeConfirmBtn = e.target.closest('[data-tm-close-confirm]');
      if (closeConfirmBtn) {
        closeSingleSession(closeConfirmBtn.dataset.tmCloseConfirm);
        return;
      }
      if (e.target.closest('[data-tm-close-cancel]')) {
        monState.confirmCloseId = null;
        renderListOnly();
        return;
      }
      const closeBtn = e.target.closest('[data-tm-close]');
      if (closeBtn) {
        const sid = closeBtn.dataset.tmClose;
        monState.confirmCloseId = monState.confirmCloseId === sid ? null : sid;
        renderListOnly();
        return;
      }
      const toggleBtn = e.target.closest('[data-tm-toggle]');
      if (toggleBtn) {
        toggleExpanded(toggleBtn.dataset.tmToggle);
        return;
      }
      if (e.target.closest('button, input, label, a, [data-tm-peek], [data-tm-confirm]')) return;
      const row = e.target.closest('[data-tm-row]');
      if (row) toggleExpanded(row.dataset.tmRow);
    };
  }

  return {
    openTerminalMonitorTab,
    renderTerminalMonitorBody,
    refresh,
    getState: () => monState,
  };
}
