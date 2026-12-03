import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';

const SVC_ICONS = {
  play: ci('play'),
  stop: ci('debug-stop'),
  restart: ci('debug-restart'),
  logs: ci('output'),
  shell: ci('terminal'),
  external: ci('link-external'),
  kill: ci('trash'),
  usage: ci('device-desktop'),
};

export function createServicesController({
  callTool,
  ICONS,
  getWorkspaces,
  runCommandInTerminal,
  openExternalUrl,
  showToast,
  rerenderSidebar,
  onBadgeChange,
  openTerminalMonitor,
  openUsage,
}) {
  const svcState = {
    loaded: false,
    loading: false,
    error: null,
    taskGroups: [],
    portsAvailable: true,
    portsError: null,
    ports: [],
    portFilter: '',
    confirmKillPid: null,
    confirmDockerStopId: null,
    confirmComposeDownId: null,
    dockerAvailable: true,
    dockerError: null,
    containers: [],
    composeFiles: [],
    busyDockerIds: new Set(),
    collapsed: new Set(), // 'tasks' | 'ports' | 'docker' (expanded by default)
  };

  function getWorkspaceList() {
    const ws = getWorkspaces?.();
    if (Array.isArray(ws)) return ws.filter(Boolean);
    return ws ? [ws] : [];
  }

  function updateBadge() {
    const runningContainers = svcState.containers.filter((c) => c.running).length;
    onBadgeChange?.({
      ports: svcState.ports.length,
      runningContainers,
    });
  }

  async function refresh({ silent = false } = {}) {
    if (svcState.loading) return;
    svcState.loading = true;
    svcState.error = null;
    if (!silent) rerenderSidebar();

    try {
      const res = await callTool('sidekick_services', {
        action: 'snapshot',
        workspaces: getWorkspaceList(),
      });
      svcState.taskGroups = Array.isArray(res.tasks?.groups) ? res.tasks.groups : [];
      svcState.portsAvailable = res.ports?.available !== false;
      svcState.portsError = res.ports?.error || null;
      svcState.ports = Array.isArray(res.ports?.ports) ? res.ports.ports : [];
      svcState.dockerAvailable = res.docker?.available !== false;
      svcState.dockerError = res.docker?.error || null;
      svcState.containers = Array.isArray(res.docker?.containers) ? res.docker.containers : [];
      svcState.composeFiles = Array.isArray(res.compose?.files) ? res.compose.files : [];
      if (svcState.confirmKillPid !== null && !svcState.ports.some((p) => p.pid === svcState.confirmKillPid)) {
        svcState.confirmKillPid = null;
      }
      if (
        svcState.confirmDockerStopId !== null &&
        !svcState.containers.some((c) => c.id === svcState.confirmDockerStopId)
      ) {
        svcState.confirmDockerStopId = null;
      }
      if (
        svcState.confirmComposeDownId !== null &&
        !svcState.composeFiles.some((f) => f.id === svcState.confirmComposeDownId)
      ) {
        svcState.confirmComposeDownId = null;
      }
      svcState.loaded = true;
      updateBadge();
    } catch (err) {
      svcState.error = err.message || 'Failed to load services snapshot.';
    } finally {
      svcState.loading = false;
      rerenderSidebar();
    }
  }

  async function runTask(workspace, task) {
    if (!task?.command) return;
    await runCommandInTerminal({
      cwd: workspace,
      title: task.name,
      command: task.command,
    });
    showToast(`Running "${task.command}" in terminal`);
  }

  async function killPort(pid, signal = 'SIGTERM') {
    try {
      await callTool('sidekick_services', {
        action: 'kill_port',
        pid: Number(pid),
        signal,
      });
      svcState.confirmKillPid = null;
      showToast(`Sent ${signal} to PID ${pid}`);
      await refresh({ silent: true });
    } catch (err) {
      showToast(`Kill failed: ${err.message}`);
    }
  }

  async function handleDockerAction(containerId, action) {
    if (svcState.busyDockerIds.has(containerId)) return;
    svcState.busyDockerIds.add(containerId);
    rerenderSidebar();
    try {
      await callTool('sidekick_services', {
        action: `docker_${action}`,
        containerId,
      });
      showToast(`Docker ${action}: ${containerId.slice(0, 12)}`);
      await refresh({ silent: true });
    } catch (err) {
      showToast(`Docker ${action} failed: ${err.message}`);
    } finally {
      svcState.busyDockerIds.delete(containerId);
      rerenderSidebar();
    }
  }

  async function openDockerLogs(container) {
    const safeId = String(container?.id || '').replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!safeId) return;
    await runCommandInTerminal({
      title: `logs:${container.name || safeId.slice(0, 12)}`,
      command: `docker logs -f --tail 100 ${safeId}`,
    });
  }

  async function openDockerShell(container) {
    const safeId = String(container?.id || '').replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!safeId) return;
    await runCommandInTerminal({
      title: `sh:${container.name || safeId.slice(0, 12)}`,
      command: `docker exec -it ${safeId} sh -lc "command -v bash >/dev/null 2>&1 && exec bash || exec sh"`,
    });
  }

  async function runComposeAction(item, action) {
    const safeRel = String(item?.relPath || '').replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!safeRel || !item?.workspace) return;
    const cmdMap = {
      up: `docker compose -f ${safeRel} up -d`,
      down: `docker compose -f ${safeRel} down`,
      restart: `docker compose -f ${safeRel} restart`,
      logs: `docker compose -f ${safeRel} logs -f --tail 100`,
    };
    const cmd = cmdMap[action];
    if (!cmd) return;
    await runCommandInTerminal({
      cwd: item.workspace,
      title: `compose:${action}`,
      command: cmd,
    });
    showToast(`Running "${cmd}" in terminal`);
  }

  function renderSidebarHeader(actionsEl) {
    actionsEl.innerHTML = `
      ${
        openUsage
          ? `<button type="button" class="icon-btn" id="btnSvcUsage" title="Open Usage (AI Quota, Tokens & System)" aria-label="Open Usage">${SVC_ICONS.usage}</button>`
          : ''
      }
      ${
        openTerminalMonitor
          ? `<button type="button" class="icon-btn" id="btnSvcTermMonitor" title="Monitor Terminal Sessions" aria-label="Monitor Terminal Sessions">${SVC_ICONS.shell}</button>`
          : ''
      }
      <button type="button" class="icon-btn" id="btnSvcRefresh" title="Refresh Services, Ports & Tasks" aria-label="Refresh Services, Ports and Tasks">${ICONS.refresh}</button>
    `;
    const usageBtn = actionsEl.querySelector('#btnSvcUsage');
    if (usageBtn && openUsage) usageBtn.onclick = () => openUsage();
    const termBtn = actionsEl.querySelector('#btnSvcTermMonitor');
    if (termBtn && openTerminalMonitor) termBtn.onclick = () => openTerminalMonitor();
    const btn = actionsEl.querySelector('#btnSvcRefresh');
    if (btn) btn.onclick = () => refresh({ silent: false });
  }

  function renderSectionHeader(id, title, countText) {
    const isCollapsed = svcState.collapsed.has(id);
    return `
      <button type="button" class="section-header" data-svc-toggle="${esc(id)}" aria-expanded="${!isCollapsed}">
        <span class="tree-chevron">${isCollapsed ? ICONS.chevronRight : ICONS.chevronDown}</span>
        <span>${esc(title)}</span>
        <span class="section-count">${esc(countText)}</span>
      </button>
    `;
  }

  function renderTasksSection() {
    const allTasks = svcState.taskGroups.reduce((sum, g) => sum + (g.tasks?.length || 0), 0);
    const collapsed = svcState.collapsed.has('tasks');
    let body = '';
    if (!collapsed) {
      if (allTasks === 0) {
        body = '<div class="svc-empty">No scripts found in <code>package.json</code>, <code>Makefile</code>, <code>mise.toml</code>, <code>pyproject.toml</code>, <code>Cargo.toml</code>, <code>Justfile</code>, <code>Taskfile.yml</code>, or <code>composer.json</code>.</div>';
      } else {
        const multiRoot = svcState.taskGroups.length > 1;
        body = svcState.taskGroups
          .map((g) => {
            if (!g.tasks?.length) return '';
            const rootLabel = multiRoot
              ? `<div class="svc-group-label">${esc(g.workspaceName)}</div>`
              : '';
            const rows = g.tasks
              .map(
                (t) => `
                <div class="svc-row" title="${esc(t.command)}${t.detail ? `\n${esc(t.detail)}` : ''}">
                  <div class="svc-row-main">
                    <span class="svc-row-title">${esc(t.name)}</span>
                    <span class="host-meta-tag">${esc(t.source)}</span>
                  </div>
                  <div class="svc-row-sub">${esc(t.detail || t.command)}</div>
                  <div class="svc-row-actions">
                    <button type="button" class="row-action-btn" data-svc-run-ws="${esc(g.workspace)}" data-svc-run-id="${esc(t.id)}" title="Run ${esc(t.command)}" aria-label="Run ${esc(t.name)}">${SVC_ICONS.play}</button>
                  </div>
                </div>
              `,
              )
              .join('');
            return `${rootLabel}${rows}`;
          })
          .join('');
      }
    }
    return `<section class="svc-section">${renderSectionHeader('tasks', 'Tasks & Scripts', String(allTasks))}${body}</section>`;
  }

  function renderPortsRows() {
    const q = svcState.portFilter.trim().toLowerCase();
    const filtered = q
      ? svcState.ports.filter(
          (p) =>
            String(p.port).includes(q) ||
            String(p.command || '').toLowerCase().includes(q) ||
            (p.pid > 0 && String(p.pid).includes(q)),
        )
      : svcState.ports;

    if (filtered.length === 0) {
      return `<div class="svc-empty">${svcState.ports.length === 0 ? 'No local TCP ports currently listening.' : 'No ports match this filter.'}</div>`;
    }

    return filtered
      .map((p) => {
        const canKill = !p.isSelf && Number.isInteger(p.pid) && p.pid > 1;
        const confirming = canKill && svcState.confirmKillPid === p.pid;
        const subText = p.pid > 0 ? `PID ${esc(String(p.pid))} · ${esc(p.address)}` : esc(p.address);
        return `
          <div class="svc-row">
            <div class="svc-row-main">
              <span class="svc-port-badge">:${esc(String(p.port))}</span>
              <span class="svc-row-title">${esc(p.command)}</span>
              ${p.isSelf ? '<span class="host-meta-tag">self</span>' : ''}
            </div>
            <div class="svc-row-sub">${subText}</div>
            <div class="svc-row-actions">
              <button type="button" class="row-action-btn" data-svc-open-url="${esc(p.url)}" title="Open ${esc(p.url)}" aria-label="Open port ${esc(String(p.port))} in browser">${SVC_ICONS.external}</button>
              ${
                canKill
                  ? `<button type="button" class="row-action-btn danger" data-svc-ask-kill="${esc(String(p.pid))}" title="Terminate PID ${esc(String(p.pid))}" aria-label="Kill PID ${esc(String(p.pid))}">${SVC_ICONS.kill}</button>`
                  : ''
              }
            </div>
          </div>
          ${
            confirming
              ? `
            <div class="svc-confirm" role="alert">
              <span>Terminate process "${esc(p.command)}" (PID ${esc(String(p.pid))}) on port :${esc(String(p.port))}?</span>
              <div class="svc-confirm-btns">
                <button type="button" class="btn-sm danger" data-svc-kill-pid="${esc(String(p.pid))}" data-svc-kill-sig="SIGTERM">Terminate</button>
                <button type="button" class="btn-sm secondary" data-svc-kill-pid="${esc(String(p.pid))}" data-svc-kill-sig="SIGKILL">Force Kill (SIGKILL)</button>
                <button type="button" class="btn-sm secondary" data-svc-cancel-kill="1">Cancel</button>
              </div>
            </div>`
              : ''
          }
        `;
      })
      .join('');
  }

  function renderPortsSection() {
    const collapsed = svcState.collapsed.has('ports');
    let body = '';
    if (!collapsed) {
      if (!svcState.portsAvailable) {
        body = `
          <div class="svc-empty" role="alert">
            <div>${esc(svcState.portsError || 'Unable to read listening ports.')}</div>
            <button type="button" class="btn-sm secondary" data-svc-retry="1">Retry</button>
          </div>`;
      } else {
        const filterHtml = `
          <div class="svc-filter-wrap">
            <input type="text" id="svcPortFilter" class="svc-filter-input" value="${esc(svcState.portFilter)}" placeholder="Filter port, process, or PID..." aria-label="Filter listening ports" autocomplete="off" spellcheck="false" />
          </div>
        `;
        body = `${filterHtml}<div id="svcPortsRows">${renderPortsRows()}</div>`;
      }
    }
    return `<section class="svc-section">${renderSectionHeader('ports', 'Listening Ports', String(svcState.ports.length))}${body}</section>`;
  }

  function renderDockerSection() {
    const collapsed = svcState.collapsed.has('docker');
    const runningCount = svcState.containers.filter((c) => c.running).length;
    const countLabel = svcState.dockerAvailable
      ? `${runningCount}/${svcState.containers.length}`
      : 'off';

    let body = '';
    if (!collapsed) {
      if (!svcState.dockerAvailable) {
        body = `
          <div class="svc-empty">
            <div>${esc(svcState.dockerError || 'Docker is unavailable.')}</div>
            <button type="button" class="btn-sm secondary" data-svc-retry="1">Retry</button>
          </div>`;
      } else if (svcState.containers.length === 0 && svcState.composeFiles.length === 0) {
        body = '<div class="svc-empty">No Docker containers or Compose files found.</div>';
      } else {
        const composeHtml = svcState.composeFiles.length
          ? svcState.composeFiles
              .map((cf) => {
                const confirmingDown = svcState.confirmComposeDownId === cf.id;
                return `
                  <div class="svc-row" title="${esc(cf.file)}">
                    <div class="svc-row-main">
                      <span class="svc-row-title">${esc(cf.relPath)}</span>
                      <span class="host-meta-tag">compose</span>
                    </div>
                    <div class="svc-row-sub">${esc(cf.workspaceName)}</div>
                    <div class="svc-row-actions">
                      <button type="button" class="row-action-btn" data-svc-compose-act="up" data-svc-compose-id="${esc(cf.id)}" title="Docker Compose Up (-d)" aria-label="Compose Up ${esc(cf.relPath)}">${SVC_ICONS.play}</button>
                      <button type="button" class="row-action-btn" data-svc-compose-act="logs" data-svc-compose-id="${esc(cf.id)}" title="Tail Compose Logs" aria-label="Compose Logs ${esc(cf.relPath)}">${SVC_ICONS.logs}</button>
                      <button type="button" class="row-action-btn" data-svc-compose-act="restart" data-svc-compose-id="${esc(cf.id)}" title="Restart Compose Services" aria-label="Compose Restart ${esc(cf.relPath)}">${SVC_ICONS.restart}</button>
                      <button type="button" class="row-action-btn danger" data-svc-compose-ask-down="${esc(cf.id)}" title="Docker Compose Down" aria-label="Compose Down ${esc(cf.relPath)}">${SVC_ICONS.stop}</button>
                    </div>
                  </div>
                  ${
                    confirmingDown
                      ? `
                    <div class="svc-confirm" role="alert">
                      <span>Stop &amp; remove containers for "${esc(cf.relPath)}"?</span>
                      <div class="svc-confirm-btns">
                        <button type="button" class="btn-sm danger" data-svc-compose-do-down="${esc(cf.id)}">Compose Down</button>
                        <button type="button" class="btn-sm secondary" data-svc-compose-cancel-down="1">Cancel</button>
                      </div>
                    </div>`
                      : ''
                  }
                `;
              })
              .join('')
          : '';
        const containersHtml = svcState.containers
          .map((c) => {
            const busy = svcState.busyDockerIds.has(c.id);
            const confirmingStop = svcState.confirmDockerStopId === c.id;
            return `
              <div class="svc-row ${busy ? 'is-busy' : ''}">
                <div class="svc-row-main">
                  <span class="svc-state-dot ${c.running ? 'running' : 'stopped'}" aria-hidden="true"></span>
                  <span class="svc-row-title">${esc(c.name || c.id.slice(0, 12))}</span>
                </div>
                <div class="svc-row-sub">${esc(c.image)} · ${esc(c.status)}${c.ports ? ` · ${esc(c.ports)}` : ''}</div>
                <div class="svc-row-actions">
                  ${
                    c.running
                      ? `
                    <button type="button" class="row-action-btn" data-svc-docker-exec="${esc(c.id)}" title="Open Shell (docker exec)" aria-label="Shell in ${esc(c.name)}" ${busy ? 'disabled' : ''}>${SVC_ICONS.shell}</button>
                    <button type="button" class="row-action-btn" data-svc-docker-logs="${esc(c.id)}" title="Tail Container Logs in Terminal" aria-label="Logs for ${esc(c.name)}" ${busy ? 'disabled' : ''}>${SVC_ICONS.logs}</button>
                    <button type="button" class="row-action-btn" data-svc-docker-act="restart" data-svc-docker-id="${esc(c.id)}" title="Restart Container" aria-label="Restart ${esc(c.name)}" ${busy ? 'disabled' : ''}>${SVC_ICONS.restart}</button>
                    <button type="button" class="row-action-btn danger" data-svc-docker-ask-stop="${esc(c.id)}" title="Stop Container" aria-label="Stop ${esc(c.name)}" ${busy ? 'disabled' : ''}>${SVC_ICONS.stop}</button>
                  `
                      : `
                    <button type="button" class="row-action-btn" data-svc-docker-act="start" data-svc-docker-id="${esc(c.id)}" title="Start Container" aria-label="Start ${esc(c.name)}" ${busy ? 'disabled' : ''}>${SVC_ICONS.play}</button>
                    <button type="button" class="row-action-btn" data-svc-docker-logs="${esc(c.id)}" title="View Container Logs" aria-label="Logs for ${esc(c.name)}" ${busy ? 'disabled' : ''}>${SVC_ICONS.logs}</button>
                  `
                  }
                </div>
              </div>
              ${
                confirmingStop
                  ? `
                <div class="svc-confirm" role="alert">
                  <span>Stop container "${esc(c.name || c.id.slice(0, 12))}"?</span>
                  <div class="svc-confirm-btns">
                    <button type="button" class="btn-sm danger" data-svc-docker-do-stop="${esc(c.id)}">Stop Container</button>
                    <button type="button" class="btn-sm secondary" data-svc-docker-cancel-stop="1">Cancel</button>
                  </div>
                </div>`
                  : ''
              }
            `;
          })
          .join('');
        body = `${composeHtml}${containersHtml}`;
      }
    }
    return `<section class="svc-section">${renderSectionHeader('docker', 'Docker Containers', countLabel)}${body}</section>`;
  }

  function renderSidebarBody(container) {
    if (!svcState.loaded && !svcState.loading) {
      queueMicrotask(() => refresh({ silent: false }));
    }

    if (svcState.loading && !svcState.loaded) {
      container.innerHTML = '<div class="sidebar-empty">Scanning workspace tasks, local ports, and Docker...</div>';
      return;
    }

    if (svcState.error && !svcState.loaded) {
      container.innerHTML = `
        <div class="sidebar-empty" role="alert">
          <div style="color:var(--sk-git-deleted);margin-bottom:8px">${esc(svcState.error)}</div>
          <button type="button" class="btn-sm secondary" id="btnSvcRetryAll">Retry</button>
        </div>`;
      const retry = container.querySelector('#btnSvcRetryAll');
      if (retry) retry.onclick = () => refresh({ silent: false });
      return;
    }

    const prevScroller = container.querySelector('.svc-list');
    const prevScrollTop = prevScroller ? prevScroller.scrollTop : 0;
    const prevFilter = container.querySelector('#svcPortFilter');
    const wasFilterFocused = Boolean(prevFilter && container.ownerDocument?.activeElement === prevFilter);
    const selStart = wasFilterFocused ? prevFilter.selectionStart : null;
    const selEnd = wasFilterFocused ? prevFilter.selectionEnd : null;

    container.innerHTML = `
      <div class="svc-list scroller">
        ${renderTasksSection()}
        ${renderPortsSection()}
        ${renderDockerSection()}
      </div>
    `;

    const nextScroller = container.querySelector('.svc-list');
    if (nextScroller && prevScrollTop > 0) {
      nextScroller.scrollTop = prevScrollTop;
    }

    const filterInput = container.querySelector('#svcPortFilter');
    if (filterInput) {
      if (wasFilterFocused) {
        filterInput.focus();
        if (typeof selStart === 'number' && typeof selEnd === 'number') {
          try {
            filterInput.setSelectionRange(selStart, selEnd);
          } catch {}
        }
      }
      filterInput.oninput = () => {
        svcState.portFilter = filterInput.value;
        const rowsEl = container.querySelector('#svcPortsRows');
        if (rowsEl) {
          rowsEl.innerHTML = renderPortsRows();
        } else {
          rerenderSidebar();
        }
      };
    }

    container.onclick = (e) => {
      const toggleBtn = e.target.closest('[data-svc-toggle]');
      if (toggleBtn) {
        const id = toggleBtn.dataset.svcToggle;
        if (svcState.collapsed.has(id)) svcState.collapsed.delete(id);
        else svcState.collapsed.add(id);
        rerenderSidebar();
        return;
      }

      if (e.target.closest('[data-svc-retry]')) {
        refresh({ silent: false });
        return;
      }

      const runBtn = e.target.closest('[data-svc-run-id]');
      if (runBtn) {
        const ws = runBtn.dataset.svcRunWs;
        const taskId = runBtn.dataset.svcRunId;
        const grp = svcState.taskGroups.find((g) => g.workspace === ws);
        const task = grp?.tasks?.find((t) => t.id === taskId);
        if (task) runTask(ws, task);
        return;
      }

      const openUrlBtn = e.target.closest('[data-svc-open-url]');
      if (openUrlBtn) {
        openExternalUrl?.(openUrlBtn.dataset.svcOpenUrl);
        return;
      }

      const askKill = e.target.closest('[data-svc-ask-kill]');
      if (askKill) {
        const pid = Number(askKill.dataset.svcAskKill);
        svcState.confirmKillPid = svcState.confirmKillPid === pid ? null : pid;
        rerenderSidebar();
        return;
      }

      if (e.target.closest('[data-svc-cancel-kill]')) {
        svcState.confirmKillPid = null;
        rerenderSidebar();
        return;
      }

      const doKill = e.target.closest('[data-svc-kill-pid]');
      if (doKill) {
        killPort(Number(doKill.dataset.svcKillPid), doKill.dataset.svcKillSig || 'SIGTERM');
        return;
      }

      const askDockerStop = e.target.closest('[data-svc-docker-ask-stop]');
      if (askDockerStop) {
        const id = askDockerStop.dataset.svcDockerAskStop;
        svcState.confirmDockerStopId = svcState.confirmDockerStopId === id ? null : id;
        rerenderSidebar();
        return;
      }

      if (e.target.closest('[data-svc-docker-cancel-stop]')) {
        svcState.confirmDockerStopId = null;
        rerenderSidebar();
        return;
      }

      const doDockerStop = e.target.closest('[data-svc-docker-do-stop]');
      if (doDockerStop) {
        const id = doDockerStop.dataset.svcDockerDoStop;
        svcState.confirmDockerStopId = null;
        handleDockerAction(id, 'stop');
        return;
      }

      const execBtn = e.target.closest('[data-svc-docker-exec]');
      if (execBtn) {
        const c = svcState.containers.find((item) => item.id === execBtn.dataset.svcDockerExec);
        if (c) openDockerShell(c);
        return;
      }

      const askComposeDown = e.target.closest('[data-svc-compose-ask-down]');
      if (askComposeDown) {
        const id = askComposeDown.dataset.svcComposeAskDown;
        svcState.confirmComposeDownId = svcState.confirmComposeDownId === id ? null : id;
        rerenderSidebar();
        return;
      }

      if (e.target.closest('[data-svc-compose-cancel-down]')) {
        svcState.confirmComposeDownId = null;
        rerenderSidebar();
        return;
      }

      const doComposeDown = e.target.closest('[data-svc-compose-do-down]');
      if (doComposeDown) {
        const cf = svcState.composeFiles.find((item) => item.id === doComposeDown.dataset.svcComposeDoDown);
        svcState.confirmComposeDownId = null;
        rerenderSidebar();
        if (cf) runComposeAction(cf, 'down');
        return;
      }

      const composeAct = e.target.closest('[data-svc-compose-act]');
      if (composeAct) {
        const cf = svcState.composeFiles.find((item) => item.id === composeAct.dataset.svcComposeId);
        if (cf) runComposeAction(cf, composeAct.dataset.svcComposeAct);
        return;
      }

      const logsBtn = e.target.closest('[data-svc-docker-logs]');
      if (logsBtn) {
        const c = svcState.containers.find((item) => item.id === logsBtn.dataset.svcDockerLogs);
        if (c) openDockerLogs(c);
        return;
      }

      const actBtn = e.target.closest('[data-svc-docker-act]');
      if (actBtn) {
        handleDockerAction(actBtn.dataset.svcDockerId, actBtn.dataset.svcDockerAct);
      }
    };
  }

  function onWorkspacesChanged() {
    svcState.loaded = false;
    svcState.taskGroups = [];
    svcState.composeFiles = [];
    svcState.confirmKillPid = null;
    svcState.confirmDockerStopId = null;
    svcState.confirmComposeDownId = null;
  }

  return {
    refresh,
    onWorkspacesChanged,
    renderSidebarHeader,
    renderSidebarBody,
    getState: () => svcState,
  };
}
