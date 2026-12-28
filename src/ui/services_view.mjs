import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';
import { createServicesWorkbenchRenderer } from './services_workbench.mjs';

const SVC_ICONS = {
  play: ci('play'),
  stop: ci('debug-stop'),
  restart: ci('debug-restart'),
  logs: ci('output'),
  shell: ci('terminal'),
  external: ci('link-external'),
  kill: ci('trash'),
  usage: ci('device-desktop'),
  pin: ci('pinned'),
  runAll: ci('run-all'),
  loading: ci('loading', 'codicon-modifier-spin'),
  hotReload: ci('flame'),
  hotRestart: ci('debug-rerun'),
  workbench: ci('symbol-structure'),
  task: ci('terminal'),
  port: ci('plug'),
  container: ci('archive'),
  compose: ci('collection'),
};

/** Tasks that accept Flutter's r / R keys while running. */
export function isFlutterRunTask(task) {
  return /^flutter\s+run\b/.test(String(task?.command || ''));
}

// Scripts people usually leave running: offered as pins while nothing is pinned yet.
const LIKELY_LONG_RUNNING_RE = /^(dev|start|serve|watch|air|run|run [\w.-]+|start:dev|dev:.+|serve:.+)$/i;

/**
 * Slot key of the terminal a task runs in. The same task always reuses the same terminal (in every
 * Sidekick view of the project), and the server recognises task terminals by the "task:" prefix.
 * The workspace is hashed (FNV-1a) because the server caps slot keys at 160 characters.
 */
export function taskSlotKey(workspace, taskId) {
  let h = 0x811c9dc5;
  const text = String(workspace || '');
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `task:${h.toString(36)}:${String(taskId || '').slice(0, 140)}`;
}

/**
 * Short, distinct names for task folders, used in terminal titles: words shared with the workspace name
 * or with a sibling folder are dropped ("komcad-mobile-publik-2026" -> "publik"). Falls back to the
 * whole path when nothing distinct is left.
 */
export function shortDirNames(dirs, workspaceName = '') {
  const words = (s) => String(s).split(/[-_ .]+/).filter(Boolean);
  const list = [...new Set((dirs || []).filter(Boolean))];
  const wsWords = new Set(words(String(workspaceName).toLowerCase()));
  const own = list.map((d) => words(d.split('/').pop()).filter((w) => !wsWords.has(w.toLowerCase())));
  const seen = new Map();
  for (const parts of own) {
    for (const w of new Set(parts.map((x) => x.toLowerCase()))) seen.set(w, (seen.get(w) || 0) + 1);
  }
  const short = own.map((parts) => parts.filter((w) => seen.get(w.toLowerCase()) === 1).join('-'));
  return new Map(
    list.map((d, i) => [d, short[i] && short.indexOf(short[i]) === short.lastIndexOf(short[i]) ? short[i] : d]),
  );
}

/** Pin id of a Compose file (pins are stored per workspace, next to task ids). */
export function composePinId(relPath) {
  return `compose:${relPath}`;
}

function insidePath(path, root) {
  if (!path || !root) return false;
  const p = String(path).replace(/[\\/]+$/, '');
  const r = String(root).replace(/[\\/]+$/, '');
  return p === r || p.startsWith(`${r}/`) || p.startsWith(`${r}\\`);
}

export function createServicesController({
  callTool,
  ICONS,
  getWorkspaces,
  runCommandInTerminal,
  runTaskInTerminal,
  showTerminal,
  isVisible,
  openExternalUrl,
  showToast,
  rerenderSidebar,
  onBadgeChange,
  openTerminalMonitor,
  openUsage,
  openServicesWorkbench,
  rerenderWorkbench,
  copyText,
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
    sidebarScope: 'all', // 'all' | 'tasks' | 'ports' | 'docker'
    showOtherPorts: false,
    confirmKillPid: null,
    confirmDockerStopId: null,
    confirmComposeDownId: null,
    dockerAvailable: true,
    dockerError: null,
    containers: [],
    composeFiles: [],
    busyDockerIds: new Set(),
    collapsed: new Set(), // 'project' | 'tasks' | 'ports' | 'docker' (expanded by default)
    runs: new Map(), // slotKey -> { sessionId, alive, running, process, pids }
    pins: {}, // workspace -> [task id | compose:<relPath>]
    busyTasks: new Set(), // slot keys being started / stopped
    statusSig: '',
    workbench: {
      mode: 'running', // 'running' | 'stack' | 'map' | 'ports'
      selected: null, // { kind: 'task'|'compose'|'container'|'port', id: string }
      isolate1Hop: true,
      projectOnlyMap: true,
      filter: '',
      inspectorOpen: false, // opens when a row is picked
      mapZoom: 1,
      mapPanX: 0,
      mapPanY: 0,
    },
  };
  let pollTimer = null;
  let disposed = false;

  const rerenderAll = () => {
    rerenderSidebar?.();
    rerenderWorkbench?.();
  };

  function getWorkspaceList() {
    const ws = getWorkspaces?.();
    if (Array.isArray(ws)) return ws.filter(Boolean);
    return ws ? [ws] : [];
  }

  const visible = () => (typeof isVisible === 'function' ? Boolean(isVisible()) : true);

  // ---- Task / pin model ----

  function taskEntries() {
    const out = [];
    for (const g of svcState.taskGroups) {
      for (const t of g.tasks || []) {
        out.push({ kind: 'task', ws: g.workspace, wsName: g.workspaceName, task: t, id: t.id, key: taskSlotKey(g.workspace, t.id) });
      }
    }
    return out;
  }

  function composeEntries() {
    return svcState.composeFiles.map((cf) => {
      const id = composePinId(cf.relPath);
      return { kind: 'compose', ws: cf.workspace, wsName: cf.workspaceName, cf, id, key: taskSlotKey(cf.workspace, id) };
    });
  }

  const pinsOf = (ws) => (Array.isArray(svcState.pins[ws]) ? svcState.pins[ws] : []);
  const isPinned = (ws, id) => pinsOf(ws).includes(id);
  const isRunning = (key) => Boolean(svcState.runs.get(key)?.running);

  /** Pinned tasks and Compose files (in pin order), then running tasks that are not pinned. */
  function projectEntries() {
    const all = [...taskEntries(), ...composeEntries()];
    const byWsId = new Map(all.map((e) => [`${e.ws}\n${e.id}`, e]));
    const out = [];
    const seen = new Set();
    for (const g of svcState.taskGroups) {
      for (const id of pinsOf(g.workspace)) {
        const e = byWsId.get(`${g.workspace}\n${id}`);
        if (e && !seen.has(e.key)) {
          seen.add(e.key);
          out.push(e);
        }
      }
    }
    for (const e of all) {
      if (e.kind === 'task' && !seen.has(e.key) && isRunning(e.key)) {
        seen.add(e.key);
        out.push(e);
      }
    }
    return out;
  }

  function composeContainers(cf) {
    return svcState.containers.filter((c) => c.composeDir && insidePath(c.composeDir, cf.workspace) && insidePath(cf.workspace, c.composeDir));
  }

  function isProjectContainer(c) {
    return Boolean(c.composeDir) && getWorkspaceList().some((ws) => insidePath(c.composeDir, ws));
  }

  function applyRuns(list) {
    const next = new Map();
    const now = Date.now();
    for (const r of Array.isArray(list) ? list : []) next.set(r.slotKey, r);
    // A task that was just started may not show up as running yet (the shell is still reading the command)
    for (const [key, prev] of svcState.runs) {
      if (!prev.startedAt || now - prev.startedAt > 6000) continue;
      const cur = next.get(key);
      if (!cur || (!cur.running && cur.alive !== false)) next.set(key, { ...(cur || prev), running: true, startedAt: prev.startedAt });
    }
    svcState.runs = next;
  }

  function applyPorts(ports) {
    svcState.portsAvailable = ports?.available !== false;
    svcState.portsError = ports?.error || null;
    svcState.ports = Array.isArray(ports?.ports) ? ports.ports : [];
    if (svcState.confirmKillPid !== null && !svcState.ports.some((p) => p.pid === svcState.confirmKillPid)) {
      svcState.confirmKillPid = null;
    }
  }

  function updateBadge() {
    const runningContainers = svcState.containers.filter((c) => c.running).length;
    const runningTasks = [...svcState.runs.values()].filter((r) => r.running).length;
    onBadgeChange?.({
      ports: svcState.ports.length,
      runningContainers,
      runningTasks,
    });
  }

  // ---- Loading & status polling ----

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
      applyPorts(res.ports);
      svcState.dockerAvailable = res.docker?.available !== false;
      svcState.dockerError = res.docker?.error || null;
      svcState.containers = Array.isArray(res.docker?.containers) ? res.docker.containers : [];
      svcState.composeFiles = Array.isArray(res.compose?.files) ? res.compose.files : [];
      if (Array.isArray(res.runs)) applyRuns(res.runs);
      if (res.pins && typeof res.pins === 'object') svcState.pins = { ...res.pins };
      svcState.statusSig = JSON.stringify([res.runs || [], svcState.ports]);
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
      rerenderAll();
      schedulePoll();
    }
  }

  /**
   * Light status poll (one `ps`, one `lsof`): every 4 s while the view is shown, every 15 s in the
   * background while a task runs (for the activity-bar badge), not at all otherwise.
   */
  function schedulePoll(delayMs) {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (disposed || !svcState.loaded) return;
    const anyRunning = [...svcState.runs.values()].some((r) => r.running);
    const ms = delayMs ?? (visible() ? 4000 : anyRunning ? 15000 : 0);
    if (!ms) return;
    pollTimer = setTimeout(pollStatus, ms);
    pollTimer?.unref?.();
  }

  async function pollStatus() {
    pollTimer = null;
    if (disposed) return;
    if (svcState.loading) {
      schedulePoll();
      return;
    }
    try {
      const res = await callTool('sidekick_services', { action: 'task_status', workspaces: getWorkspaceList() });
      const sig = JSON.stringify([res.runs || [], res.ports?.ports || []]);
      const hasOptimistic = [...svcState.runs.values()].some((r) => r.startedAt);
      if (sig !== svcState.statusSig || hasOptimistic) {
        svcState.statusSig = sig;
        applyRuns(res.runs);
        if (res.ports) applyPorts(res.ports);
        updateBadge();
        if (visible()) rerenderSidebar();
        rerenderWorkbench?.();
      }
    } catch {
      // Server restarting or an older server without task_status: the next poll retries
    }
    schedulePoll();
  }

  // ---- Running & stopping tasks ----

  function taskTitle(workspace, task) {
    if (!task.dir) return task.name;
    const group = svcState.taskGroups.find((g) => g.workspace === workspace);
    const names = shortDirNames((group?.tasks || []).map((t) => t.dir), group?.workspaceName);
    return `${task.name} · ${names.get(task.dir) || task.dir}`;
  }

  async function runTask(workspace, task, { focus = true, quiet = false } = {}) {
    if (!task?.command) return;
    const key = taskSlotKey(workspace, task.id);
    const run = svcState.runs.get(key);
    if (run?.running && run.sessionId) {
      showTerminal?.(run.sessionId);
      return;
    }
    if (svcState.busyTasks.has(key)) return;

    if (!runTaskInTerminal) {
      await runCommandInTerminal({ cwd: task.cwd || workspace, title: task.name, command: task.command });
      if (!quiet) showToast(`Running "${task.command}" in terminal`);
      return;
    }

    svcState.busyTasks.add(key);
    rerenderSidebar();
    try {
      const sessionId = await runTaskInTerminal({
        cwd: task.cwd || workspace,
        title: taskTitle(workspace, task),
        command: task.command,
        slotKey: key,
        focus,
      });
      if (sessionId) {
        svcState.runs.set(key, { slotKey: key, sessionId, alive: true, running: true, process: '', pids: [], startedAt: Date.now() });
        updateBadge();
      }
    } catch (err) {
      showToast(`Could not start "${task.name}": ${err.message || err}`, { type: 'error' });
    } finally {
      svcState.busyTasks.delete(key);
      rerenderAll();
      schedulePoll(1500);
    }
  }

  async function stopTask(key, { quiet = false } = {}) {
    const run = svcState.runs.get(key);
    if (!run?.sessionId || svcState.busyTasks.has(key)) return false;
    svcState.busyTasks.add(key);
    rerenderAll();
    let ok = false;
    try {
      const res = await callTool('sidekick_services', { action: 'task_stop', sessionId: run.sessionId });
      ok = res?.stopped !== false;
      if (ok) svcState.runs.set(key, { ...run, running: false, process: '', startedAt: 0 });
      else if (!quiet) showToast('The task did not stop. Check its terminal.', { type: 'warning' });
    } catch (err) {
      if (!quiet) showToast(`Stop failed: ${err.message || err}`, { type: 'error' });
    } finally {
      svcState.busyTasks.delete(key);
      updateBadge();
      rerenderAll();
      schedulePoll(800);
    }
    return ok;
  }

  /** Flutter hot reload ('r') / hot restart ('R') for one running task. */
  async function sendKey(key, char) {
    const run = svcState.runs.get(key);
    if (!run?.running || !run.sessionId) return false;
    try {
      await callTool('sidekick_services', { action: 'task_key', sessionId: run.sessionId, key: char });
      showToast(char === 'R' ? 'Hot restart' : 'Hot reload', { type: 'info', duration: 1500 });
      return true;
    } catch (err) {
      showToast(`Could not send ${char === 'R' ? 'hot restart' : 'hot reload'}: ${err.message || err}`, { type: 'error' });
      return false;
    }
  }

  /** Hot reload / restart every running `flutter run` task (Command Palette). */
  async function flutterKeyAll(char) {
    const targets = taskEntries().filter((e) => isFlutterRunTask(e.task) && isRunning(e.key));
    if (!targets.length) {
      showToast('No running "flutter run" task.');
      return 0;
    }
    const res = await Promise.all(targets.map((e) => sendKey(e.key, char)));
    return res.filter(Boolean).length;
  }

  async function restartTask(workspace, task) {
    const key = taskSlotKey(workspace, task.id);
    if (isRunning(key)) {
      const stopped = await stopTask(key);
      if (!stopped) return;
    }
    await runTask(workspace, task);
  }

  async function runComposeAction(item, action, { quiet = false } = {}) {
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
    if (runTaskInTerminal && action !== 'logs') {
      // One terminal per Compose file, reused for up / restart / down
      await runTaskInTerminal({
        cwd: item.workspace,
        title: `compose ${action}`,
        command: cmd,
        slotKey: taskSlotKey(item.workspace, composePinId(item.relPath)),
        focus: !quiet,
      });
    } else {
      await runCommandInTerminal({ cwd: item.workspace, title: `compose:${action}`, command: cmd });
    }
    if (!quiet) showToast(`Running "${cmd}" in terminal`);
    if (action !== 'logs') setTimeout(() => refresh({ silent: true }), 4000);
  }

  /** Starts every pinned task and Compose file that is not running (Compose first, so databases come up before APIs). */
  async function startAllPinned() {
    const todo = projectEntries().filter((e) => {
      if (!isPinned(e.ws, e.id)) return false;
      if (e.kind === 'compose') return !composeContainers(e.cf).some((c) => c.running);
      return !isRunning(e.key);
    });
    if (!todo.length) {
      showToast(projectEntries().length ? 'All pinned tasks are already running.' : 'Nothing is pinned yet.');
      return 0;
    }
    todo.sort((a, b) => (a.kind === 'compose' ? 0 : 1) - (b.kind === 'compose' ? 0 : 1));
    for (let i = 0; i < todo.length; i++) {
      const e = todo[i];
      const last = i === todo.length - 1;
      if (e.kind === 'compose') await runComposeAction(e.cf, 'up', { quiet: true });
      else await runTask(e.ws, e.task, { focus: last, quiet: true });
    }
    showToast(`Started ${todo.length} pinned item${todo.length === 1 ? '' : 's'}`);
    return todo.length;
  }

  async function stopAllRunning() {
    const keys = new Set(taskEntries().map((e) => e.key));
    const running = [...svcState.runs.values()].filter((r) => r.running && keys.has(r.slotKey));
    if (!running.length) return 0;
    const results = await Promise.all(running.map((r) => stopTask(r.slotKey, { quiet: true })));
    const stopped = results.filter(Boolean).length;
    showToast(
      stopped === running.length ? `Stopped ${stopped} task${stopped === 1 ? '' : 's'}` : `${running.length - stopped} task(s) did not stop`,
      { type: stopped === running.length ? 'info' : 'warning' },
    );
    return stopped;
  }

  async function togglePin(ws, id) {
    const before = pinsOf(ws);
    const next = before.includes(id) ? before.filter((x) => x !== id) : [...before, id];
    svcState.pins = { ...svcState.pins, [ws]: next };
    rerenderAll();
    try {
      const res = await callTool('sidekick_services', { action: 'pins_set', workspace: ws, pins: next });
      if (Array.isArray(res?.pins)) svcState.pins = { ...svcState.pins, [ws]: res.pins };
    } catch (err) {
      svcState.pins = { ...svcState.pins, [ws]: before };
      showToast(`Could not save pins: ${err.message || err}`, { type: 'error' });
      rerenderAll();
    }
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
    rerenderAll();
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
      rerenderAll();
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

  // ---- Rendering ----

  function renderSidebarHeader(actionsEl) {
    actionsEl.innerHTML = `
      ${
        openServicesWorkbench
          ? `<button type="button" class="icon-btn" id="btnSvcWorkbench" title="Open Services Workbench (Stack, Map &amp; Ports)" aria-label="Open Services Workbench">${SVC_ICONS.workbench}</button>`
          : ''
      }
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
    const wbBtn = actionsEl.querySelector('#btnSvcWorkbench');
    if (wbBtn && openServicesWorkbench) wbBtn.onclick = () => openServicesWorkbench();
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
        ${countText ? `<span class="section-count">${esc(countText)}</span>` : ''}
      </button>
    `;
  }

  const actionBtn = (attrs, title, icon, extraClass = '') =>
    `<button type="button" class="row-action-btn ${extraClass}" ${attrs} title="${esc(title)}" aria-label="${esc(title)}">${icon}</button>`;

  const rowStyle = (nActions, depth = 0) => `style="--depth:${depth};padding-right:${12 + nActions * 24}px"`;

  function taskPorts(key) {
    return svcState.ports.filter((p) => p.taskSlot === key);
  }

  function renderTaskRow(e, { showDir = false, multiRoot = false, compact = false, showSource = false, depth = 0 } = {}) {
    const { ws, task, key } = e;
    const run = svcState.runs.get(key);
    const running = Boolean(run?.running);
    const busy = svcState.busyTasks.has(key);
    const pinned = isPinned(ws, task.id);
    const ports = taskPorts(key);
    const portText = ports.map((p) => `:${p.port}`).join(' ');
    const dotState = running ? 'running' : run?.alive ? 'idle' : '';
    const sub = running
      ? `${run.process || 'running'}${portText ? ` · ${portText}` : ''}`
      : task.detail || task.command;

    const acts = [];
    if (busy) {
      acts.push(`<span class="row-action-btn" aria-label="Working">${SVC_ICONS.loading}</span>`);
    } else if (running) {
      if (ports[0]) acts.push(actionBtn(`data-svc-open-url="${esc(ports[0].url)}"`, `Open ${ports[0].url}`, SVC_ICONS.external));
      acts.push(actionBtn(`data-svc-task-term="${esc(key)}"`, 'Show Terminal', SVC_ICONS.shell));
      if (isFlutterRunTask(task)) {
        acts.push(actionBtn(`data-svc-task-key="r" data-svc-task-keyslot="${esc(key)}"`, 'Hot Reload (r)', SVC_ICONS.hotReload));
        acts.push(actionBtn(`data-svc-task-key="R" data-svc-task-keyslot="${esc(key)}"`, 'Hot Restart (R)', SVC_ICONS.hotRestart));
      }
      acts.push(actionBtn(`data-svc-task-restart="${esc(key)}"`, `Restart ${task.name} (stop and run again)`, SVC_ICONS.restart));
      acts.push(actionBtn(`data-svc-task-stop="${esc(key)}"`, `Stop ${task.name}`, SVC_ICONS.stop, 'danger'));
    } else {
      if (run?.alive) acts.push(actionBtn(`data-svc-task-term="${esc(key)}"`, 'Show Terminal (last output)', SVC_ICONS.shell));
      acts.push(actionBtn(`data-svc-run-ws="${esc(ws)}" data-svc-run-id="${esc(task.id)}"`, `${run?.alive ? 'Run again' : 'Run'}: ${task.command}`, SVC_ICONS.play));
    }
    acts.push(
      actionBtn(
        `data-svc-pin-ws="${esc(ws)}" data-svc-pin-id="${esc(task.id)}" aria-pressed="${pinned}"`,
        pinned ? 'Unpin' : 'Pin (Start All starts pinned tasks)',
        SVC_ICONS.pin,
        `svc-pin ${pinned ? 'is-pinned' : ''}`,
      ),
    );

    const portChips =
      !compact && ports.length
        ? ports
            .map(
              (p) =>
                `<button type="button" class="svc-port-pill" data-svc-open-url="${esc(p.url)}" title="Open ${esc(p.url)}">:${esc(String(p.port))}</button>`,
            )
            .join('')
        : '';

    const tags = [
      multiRoot ? `<span class="host-meta-tag">${esc(e.wsName)}</span>` : '',
      showDir && task.dir ? `<span class="host-meta-tag">${esc(task.dir)}/</span>` : '',
      showDir || compact ? '' : `<span class="host-meta-tag">${esc(task.source)}</span>`,
    ].join('');

    return `
      <div class="svc-row sk-row is-leaf has-icon svc-hover-acts ${compact ? 'svc-compact' : 'is-tall'} ${busy ? 'is-busy' : ''} ${running ? 'is-running' : ''}" data-svc-inspect="task" data-svc-inspect-id="${esc(key)}" style="--depth:${depth};--svc-acts:${12 + acts.length * 24}px" title="${compact ? `${esc(task.name)}\n` : ''}${esc(task.command)}${task.detail ? `\n${esc(task.detail)}` : ''}${task.dir ? `\n${esc(task.dir)}/` : ''}${compact ? `\n${esc(task.source)}` : ''}">
        <span class="sk-row-icon" aria-hidden="true">${SVC_ICONS.task}</span>
        <div class="svc-row-main">
          ${dotState ? `<span class="svc-state-dot ${dotState}" aria-hidden="true"></span>` : ''}
          <span class="svc-row-title">${esc(task.name)}</span>
          ${portChips}
          ${tags}
        </div>
        <div class="svc-row-sub">${esc(sub)}</div>
        ${compact && showSource ? `<span class="host-meta-tag">${esc(task.source)}</span>` : ''}
        <div class="svc-row-actions">${acts.join('')}</div>
      </div>
    `;
  }

  function renderComposeProjectRow(e, { multiRoot = false } = {}) {
    const { cf } = e;
    const cs = composeContainers(cf);
    const up = cs.filter((c) => c.running).length;
    const acts = [
      actionBtn(`data-svc-compose-act="up" data-svc-compose-id="${esc(cf.id)}"`, 'Docker Compose Up (-d)', SVC_ICONS.play),
      actionBtn(`data-svc-compose-act="logs" data-svc-compose-id="${esc(cf.id)}"`, 'Tail Compose Logs', SVC_ICONS.logs),
      actionBtn(
        `data-svc-pin-ws="${esc(e.ws)}" data-svc-pin-id="${esc(e.id)}" aria-pressed="true"`,
        'Unpin',
        SVC_ICONS.pin,
        'svc-pin is-pinned',
      ),
    ];
    return `
      <div class="svc-row sk-row is-leaf has-icon is-tall" data-svc-inspect="compose" data-svc-inspect-id="${esc(cf.id)}" ${rowStyle(acts.length)} title="${esc(cf.file)}">
        <span class="sk-row-icon" aria-hidden="true">${SVC_ICONS.compose}</span>
        <div class="svc-row-main">
          <span class="svc-state-dot ${up ? 'running' : 'stopped'}" aria-hidden="true"></span>
          <span class="svc-row-title">${esc(cf.relPath)}</span>
          ${multiRoot ? `<span class="host-meta-tag">${esc(e.wsName)}</span>` : ''}
          <span class="host-meta-tag">compose</span>
        </div>
        <div class="svc-row-sub">${cs.length ? `${up}/${cs.length} container${cs.length === 1 ? '' : 's'} running` : 'not started'}</div>
        <div class="svc-row-actions">${acts.join('')}</div>
      </div>
    `;
  }

  function renderProjectSection() {
    const entries = projectEntries();
    if (!entries.length && !taskEntries().length) return '';
    const multiRoot = svcState.taskGroups.length > 1;
    const runningN = entries.filter((e) => (e.kind === 'task' ? isRunning(e.key) : composeContainers(e.cf).some((c) => c.running))).length;
    const pinnedN = entries.filter((e) => isPinned(e.ws, e.id)).length;
    const collapsed = svcState.collapsed.has('project');
    let body = '';
    if (!collapsed) {
      if (!entries.length) {
        const suggestions = taskEntries()
          .filter((e) => LIKELY_LONG_RUNNING_RE.test(e.task.name))
          .slice(0, 4);
        body = `
          <div class="svc-empty">
            <div>Pin the tasks you start every day ${SVC_ICONS.pin}, then start them together with <strong>Start All</strong>. Running tasks show up here too.</div>
            ${
              suggestions.length
                ? `<div class="svc-chips">${suggestions
                    .map(
                      (e) =>
                        `<button type="button" class="btn-sm secondary" data-svc-pin-ws="${esc(e.ws)}" data-svc-pin-id="${esc(e.id)}">${SVC_ICONS.pin} ${esc(e.task.name)}${e.task.dir ? ` · ${esc(e.task.dir)}` : ''}</button>`,
                    )
                    .join('')}</div>`
                : ''
            }
          </div>`;
      } else {
        const canStart = entries.some(
          (e) => isPinned(e.ws, e.id) && (e.kind === 'task' ? !isRunning(e.key) : !composeContainers(e.cf).some((c) => c.running)),
        );
        const anyTaskRunning = entries.some((e) => e.kind === 'task' && isRunning(e.key));
        const flutterRunning = entries.some((e) => e.kind === 'task' && isFlutterRunTask(e.task) && isRunning(e.key));
        const toolbar =
          canStart || anyTaskRunning || flutterRunning
            ? `<div class="svc-toolbar">
                ${canStart && pinnedN ? `<button type="button" class="btn-sm primary" data-svc-start-all="1">${SVC_ICONS.runAll} Start All</button>` : ''}
                ${anyTaskRunning ? `<button type="button" class="btn-sm secondary" data-svc-stop-all="1">${SVC_ICONS.stop} Stop All</button>` : ''}
                ${
                  flutterRunning
                    ? `<button type="button" class="btn-sm secondary" data-svc-flutter-all="r" title="Hot Reload running Flutter task(s)">${SVC_ICONS.hotReload} r</button>
                       <button type="button" class="btn-sm secondary" data-svc-flutter-all="R" title="Hot Restart running Flutter task(s)">${SVC_ICONS.hotRestart} R</button>`
                    : ''
                }
              </div>`
            : '';
        body =
          toolbar +
          entries
            .map((e) => (e.kind === 'compose' ? renderComposeProjectRow(e, { multiRoot }) : renderTaskRow(e, { showDir: true, multiRoot })))
            .join('');
      }
    }
    return `<section class="svc-section">${renderSectionHeader('project', 'Pinned & Running', entries.length ? `${runningN}/${entries.length}` : '')}${body}</section>`;
  }

  function renderTasksRows() {
    const q = svcState.portFilter.trim().toLowerCase();
    const allTasks = svcState.taskGroups.reduce((sum, g) => sum + (g.tasks?.length || 0), 0);
    if (allTasks === 0) {
      return '<div class="svc-empty">No runnable scripts detected in this workspace.</div>';
    }
    const multiRoot = svcState.taskGroups.length > 1;
    const html = svcState.taskGroups
      .map((g) => {
        const list = (g.tasks || []).filter(
          (t) =>
            !q ||
            t.name.toLowerCase().includes(q) ||
            String(t.command || '').toLowerCase().includes(q) ||
            String(t.dir || '').toLowerCase().includes(q) ||
            String(t.source || '').toLowerCase().includes(q),
        );
        if (!list.length) return '';
        const byDir = new Map();
        for (const t of list) {
          const d = t.dir || '';
          if (!byDir.has(d)) byDir.set(d, []);
          byDir.get(d).push(t);
        }
        const dirs = [...byDir.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
        const showDirLabels = dirs.length > 1 || dirs[0] !== '';
        return dirs
          .map((d) => {
            const label = multiRoot
              ? `${g.workspaceName}${d ? ` / ${d}` : ''}`
              : showDirLabels
                ? d || g.workspaceName
                : '';
            const tasks = byDir.get(d);
            const toggleId = `dir:${g.workspace}::${d}`;
            const folded = Boolean(label) && !q && svcState.collapsed.has(toggleId);
            const showSource = new Set(tasks.map((t) => t.source)).size > 1;
            const running = tasks.filter((t) => isRunning(taskSlotKey(g.workspace, t.id))).length;
            const rows = folded
              ? ''
              : tasks
                  .map((t) =>
                    renderTaskRow(
                      { kind: 'task', ws: g.workspace, wsName: g.workspaceName, task: t, id: t.id, key: taskSlotKey(g.workspace, t.id) },
                      { compact: true, showSource, depth: label ? 1 : 0 },
                    ),
                  )
                  .join('');
            const header = label
              ? `<button type="button" class="svc-group-label sk-row" data-svc-toggle="${esc(toggleId)}" aria-expanded="${!folded}" title="${esc(label)}${d ? '/' : ''}">
                  <span class="tree-chevron">${folded ? ICONS.chevronRight : ICONS.chevronDown}</span>
                  <span class="tree-icon">${ICONS.folderClosed || ''}</span>
                  <span class="svc-group-name">${esc(label)}</span>
                  ${running ? `<span class="sk-row-count svc-group-running">${running} running</span>` : `<span class="sk-row-count">${tasks.length}</span>`}
                </button>`
              : '';
            return `<div class="svc-task-group ${label ? 'has-label' : ''}">${header}${rows}</div>`;
          })
          .join('');
      })
      .join('');
    return html || '<div class="svc-empty">No tasks match this filter.</div>';
  }

  function renderTasksSection() {
    const allTasks = svcState.taskGroups.reduce((sum, g) => sum + (g.tasks?.length || 0), 0);
    const collapsed = svcState.collapsed.has('tasks');
    let body = '';
    let nameWidth = 0;
    if (!collapsed) {
      if (allTasks > 0) {
        const longest = Math.max(...svcState.taskGroups.flatMap((g) => (g.tasks || []).map((t) => t.name.length)));
        nameWidth = Math.min(22, Math.max(8, longest)) * 0.92;
      }
      body = `<div id="svcTasksRows">${renderTasksRows()}</div>`;
    }
    return `<section class="svc-section"${nameWidth ? ` style="--svc-name-w:${nameWidth.toFixed(1)}ch"` : ''}>${renderSectionHeader('tasks', 'Tasks & Scripts', String(allTasks))}${body}</section>`;
  }

  function taskNameForSlot(slotKey) {
    if (!slotKey) return '';
    const e = taskEntries().find((x) => x.key === slotKey);
    return e ? e.task.name : '';
  }

  function renderPortRow(p) {
    const canKill = !p.isSelf && Number.isInteger(p.pid) && p.pid > 1;
    const confirming = canKill && svcState.confirmKillPid === p.pid;
    const subText = p.pid > 0 ? `PID ${esc(String(p.pid))} · ${esc(p.address)}` : esc(p.address);
    const owner = taskNameForSlot(p.taskSlot);
    return `
      <div class="svc-row sk-row is-leaf has-icon is-tall" data-svc-inspect="port" data-svc-inspect-id="${esc(`${p.port}:${p.pid}`)}">
        <span class="sk-row-icon" aria-hidden="true">${SVC_ICONS.port}</span>
        <span class="svc-state-dot ${p.scope === 'project' ? 'running' : 'stopped'}" aria-hidden="true"></span>
        <div class="svc-row-main">
          <span class="svc-port-badge">:${esc(String(p.port))}</span>
          <span class="svc-row-title">${esc(p.command)}</span>
          ${owner ? `<span class="host-meta-tag">${esc(owner)}</span>` : ''}
          ${p.docker ? '<span class="host-meta-tag">docker</span>' : ''}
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
  }

  /** Ports are split into this project's and the rest only when the server marked them and a project is open. */
  function portsAreScoped() {
    return getWorkspaceList().length > 0 && svcState.ports.some((p) => p.scope);
  }

  function renderPortsRows() {
    const q = svcState.portFilter.trim().toLowerCase();
    const matches = (p) =>
      String(p.port).includes(q) ||
      String(p.command || '').toLowerCase().includes(q) ||
      (p.pid > 0 && String(p.pid).includes(q)) ||
      taskNameForSlot(p.taskSlot).toLowerCase().includes(q);

    if (!portsAreScoped() || q) {
      const filtered = q ? svcState.ports.filter(matches) : svcState.ports;
      if (filtered.length === 0) {
        return `<div class="svc-empty">${svcState.ports.length === 0 ? 'No local TCP ports currently listening.' : 'No ports match this filter.'}</div>`;
      }
      const ordered = [...filtered.filter((p) => p.scope === 'project'), ...filtered.filter((p) => p.scope !== 'project')];
      return ordered.map(renderPortRow).join('');
    }

    const proj = svcState.ports.filter((p) => p.scope === 'project');
    const other = svcState.ports.filter((p) => p.scope !== 'project');
    const projHtml = proj.length
      ? proj.map(renderPortRow).join('')
      : '<div class="svc-empty">No ports from this project yet. Run a task to see its ports here.</div>';
    const otherHtml = other.length
      ? `
        <button type="button" class="svc-subtoggle" data-svc-other-ports="1" aria-expanded="${svcState.showOtherPorts}">
          <span class="tree-chevron">${svcState.showOtherPorts ? ICONS.chevronDown : ICONS.chevronRight}</span>
          <span>Other ports on this computer</span>
          <span class="section-count">${other.length}</span>
        </button>
        ${svcState.showOtherPorts ? other.map(renderPortRow).join('') : ''}`
      : '';
    return projHtml + otherHtml;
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
        body = `<div id="svcPortsRows">${renderPortsRows()}</div>`;
      }
    }
    const projN = svcState.ports.filter((p) => p.scope === 'project').length;
    const count = portsAreScoped() ? `${projN}/${svcState.ports.length}` : String(svcState.ports.length);
    return `<section class="svc-section">${renderSectionHeader('ports', 'Listening Ports', count)}${body}</section>`;
  }

  function renderDockerContainerRow(c, { nested = false } = {}) {
    const busy = svcState.busyDockerIds.has(c.id);
    const confirmingStop = svcState.confirmDockerStopId === c.id;
    return `
      <div class="svc-row sk-row is-leaf has-icon is-tall ${nested ? 'svc-nested' : ''} ${busy ? 'is-busy' : ''}" data-svc-inspect="container" data-svc-inspect-id="${esc(c.id)}" ${rowStyle(c.running ? 4 : 2, nested ? 1 : 0)}>
        <span class="sk-row-icon" aria-hidden="true">${SVC_ICONS.container}</span>
        <div class="svc-row-main">
          <span class="svc-state-dot ${c.running ? 'running' : 'stopped'}" aria-hidden="true"></span>
          <span class="svc-row-title">${esc(c.name || c.id.slice(0, 12))}</span>
          ${!nested && isProjectContainer(c) ? '<span class="host-meta-tag">project</span>' : ''}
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
  }

  function renderDockerRows() {
    if (!svcState.dockerAvailable) {
      return `
        <div class="svc-empty">
          <div>${esc(svcState.dockerError || 'Docker is unavailable.')}</div>
          <button type="button" class="btn-sm secondary" data-svc-retry="1">Retry</button>
        </div>`;
    }
    if (svcState.containers.length === 0 && svcState.composeFiles.length === 0) {
      return '<div class="svc-empty">No Docker containers or Compose files found.</div>';
    }
    const q = svcState.portFilter.trim().toLowerCase();
    const matchContainer = (c) =>
      !q ||
      String(c.name || '').toLowerCase().includes(q) ||
      String(c.image || '').toLowerCase().includes(q) ||
      String(c.ports || '').toLowerCase().includes(q);
    const groupedIds = new Set();
    const composeHtml = svcState.composeFiles
      .map((cf) => {
        const allKids = composeContainers(cf);
        for (const c of allKids) groupedIds.add(c.id);
        const kids = allKids.filter(matchContainer);
        if (q && !cf.relPath.toLowerCase().includes(q) && kids.length === 0) return '';
        const up = allKids.filter((c) => c.running).length;
        const confirmingDown = svcState.confirmComposeDownId === cf.id;
        const pinId = composePinId(cf.relPath);
        const pinned = isPinned(cf.workspace, pinId);
        const compFolded = !q && svcState.collapsed.has(`compose:${cf.id}`);
        return `
          <div class="svc-compose-group">
            <div class="svc-row sk-row is-leaf has-icon is-tall" data-svc-inspect="compose" data-svc-inspect-id="${esc(cf.id)}" ${rowStyle(5)} title="${esc(cf.file)}">
        <span class="sk-row-icon" aria-hidden="true">${SVC_ICONS.compose}</span>
              <div class="svc-row-main">
                ${allKids.length ? `<button type="button" class="svc-fold-btn" data-svc-toggle="compose:${esc(cf.id)}" aria-expanded="${!compFolded}" title="Toggle Compose containers">${compFolded ? ICONS.chevronRight : ICONS.chevronDown}</button>` : '<span class="svc-state-dot stopped" aria-hidden="true"></span>'}
                <span class="svc-row-title">${esc(cf.relPath)}</span>
                <span class="host-meta-tag">compose</span>
              </div>
              <div class="svc-row-sub${up ? ' is-up' : ''}">${allKids.length ? `${up}/${allKids.length} running` : esc(cf.workspaceName)}</div>
              <div class="svc-row-actions">
                <button type="button" class="row-action-btn" data-svc-compose-act="up" data-svc-compose-id="${esc(cf.id)}" title="Docker Compose Up (-d)" aria-label="Compose Up ${esc(cf.relPath)}">${SVC_ICONS.play}</button>
                <button type="button" class="row-action-btn" data-svc-compose-act="logs" data-svc-compose-id="${esc(cf.id)}" title="Tail Compose Logs" aria-label="Compose Logs ${esc(cf.relPath)}">${SVC_ICONS.logs}</button>
                <button type="button" class="row-action-btn" data-svc-compose-act="restart" data-svc-compose-id="${esc(cf.id)}" title="Restart Compose Services" aria-label="Compose Restart ${esc(cf.relPath)}">${SVC_ICONS.restart}</button>
                <button type="button" class="row-action-btn danger" data-svc-compose-ask-down="${esc(cf.id)}" title="Docker Compose Down" aria-label="Compose Down ${esc(cf.relPath)}">${SVC_ICONS.stop}</button>
                ${actionBtn(`data-svc-pin-ws="${esc(cf.workspace)}" data-svc-pin-id="${esc(pinId)}" aria-pressed="${pinned}"`, pinned ? 'Unpin' : 'Pin (Start All runs compose up)', SVC_ICONS.pin, `svc-pin ${pinned ? 'is-pinned' : ''}`)}
              </div>
            </div>
            ${
              confirmingDown
                ? `<div class="svc-confirm" role="alert">
                    <span>Stop &amp; remove containers for "${esc(cf.relPath)}"?</span>
                    <div class="svc-confirm-btns">
                      <button type="button" class="btn-sm danger" data-svc-compose-do-down="${esc(cf.id)}">Compose Down</button>
                      <button type="button" class="btn-sm secondary" data-svc-compose-cancel-down="1">Cancel</button>
                    </div>
                  </div>`
                : ''
            }
            ${compFolded ? '' : kids.map((c) => renderDockerContainerRow(c, { nested: true })).join('')}
          </div>
        `;
      })
      .join('');
    const remaining = svcState.containers
      .filter((c) => !groupedIds.has(c.id) && matchContainer(c))
      .sort((a, b) => Number(isProjectContainer(b)) - Number(isProjectContainer(a)));
    return `${composeHtml}${remaining.map((c) => renderDockerContainerRow(c)).join('')}` || '<div class="svc-empty">No containers match this filter.</div>';
  }

  function renderDockerSection() {
    const collapsed = svcState.collapsed.has('docker');
    const runningCount = svcState.containers.filter((c) => c.running).length;
    const countLabel = svcState.dockerAvailable
      ? `${runningCount}/${svcState.containers.length}`
      : 'off';
    const body = collapsed ? '' : `<div id="svcDockerRows">${renderDockerRows()}</div>`;
    return `<section class="svc-section">${renderSectionHeader('docker', 'Docker Containers', countLabel)}${body}</section>`;
  }

  function findEntryByKey(key) {
    return taskEntries().find((e) => e.key === key) || null;
  }

  function handleActionClick(e) {
    if (e.target.closest('[data-svc-retry]')) {
      refresh({ silent: false });
      return true;
    }
    if (e.target.closest('[data-svc-start-all]')) {
      startAllPinned();
      return true;
    }
    if (e.target.closest('[data-svc-stop-all]')) {
      stopAllRunning();
      return true;
    }
    const flutterAllBtn = e.target.closest('[data-svc-flutter-all]');
    if (flutterAllBtn) {
      flutterKeyAll(flutterAllBtn.dataset.svcFlutterAll);
      return true;
    }
    const pinBtn = e.target.closest('[data-svc-pin-id]');
    if (pinBtn) {
      togglePin(pinBtn.dataset.svcPinWs, pinBtn.dataset.svcPinId);
      return true;
    }
    const termBtn = e.target.closest('[data-svc-task-term]');
    if (termBtn) {
      const run = svcState.runs.get(termBtn.dataset.svcTaskTerm);
      if (run?.sessionId) showTerminal?.(run.sessionId);
      return true;
    }
    const keyBtn = e.target.closest('[data-svc-task-key]');
    if (keyBtn) {
      sendKey(keyBtn.dataset.svcTaskKeyslot, keyBtn.dataset.svcTaskKey);
      return true;
    }
    const stopBtn = e.target.closest('[data-svc-task-stop]');
    if (stopBtn) {
      stopTask(stopBtn.dataset.svcTaskStop);
      return true;
    }
    const restartBtn = e.target.closest('[data-svc-task-restart]');
    if (restartBtn) {
      const entry = findEntryByKey(restartBtn.dataset.svcTaskRestart);
      if (entry) restartTask(entry.ws, entry.task);
      return true;
    }
    const runBtn = e.target.closest('[data-svc-run-id]');
    if (runBtn) {
      const ws = runBtn.dataset.svcRunWs;
      const taskId = runBtn.dataset.svcRunId;
      const grp = svcState.taskGroups.find((g) => g.workspace === ws);
      const task = grp?.tasks?.find((t) => t.id === taskId);
      if (task) runTask(ws, task);
      return true;
    }
    const openUrlBtn = e.target.closest('[data-svc-open-url]');
    if (openUrlBtn) {
      openExternalUrl?.(openUrlBtn.dataset.svcOpenUrl);
      return true;
    }
    const askKill = e.target.closest('[data-svc-ask-kill]');
    if (askKill) {
      const pid = Number(askKill.dataset.svcAskKill);
      svcState.confirmKillPid = svcState.confirmKillPid === pid ? null : pid;
      rerenderAll();
      return true;
    }
    if (e.target.closest('[data-svc-cancel-kill]')) {
      svcState.confirmKillPid = null;
      rerenderAll();
      return true;
    }
    const doKill = e.target.closest('[data-svc-kill-pid]');
    if (doKill) {
      killPort(Number(doKill.dataset.svcKillPid), doKill.dataset.svcKillSig || 'SIGTERM');
      return true;
    }
    const askDockerStop = e.target.closest('[data-svc-docker-ask-stop]');
    if (askDockerStop) {
      const id = askDockerStop.dataset.svcDockerAskStop;
      svcState.confirmDockerStopId = svcState.confirmDockerStopId === id ? null : id;
      rerenderAll();
      return true;
    }
    if (e.target.closest('[data-svc-docker-cancel-stop]')) {
      svcState.confirmDockerStopId = null;
      rerenderAll();
      return true;
    }
    const doDockerStop = e.target.closest('[data-svc-docker-do-stop]');
    if (doDockerStop) {
      const id = doDockerStop.dataset.svcDockerDoStop;
      svcState.confirmDockerStopId = null;
      handleDockerAction(id, 'stop');
      return true;
    }
    const execBtn = e.target.closest('[data-svc-docker-exec]');
    if (execBtn) {
      const c = svcState.containers.find((item) => item.id === execBtn.dataset.svcDockerExec);
      if (c) openDockerShell(c);
      return true;
    }
    const askComposeDown = e.target.closest('[data-svc-compose-ask-down]');
    if (askComposeDown) {
      const id = askComposeDown.dataset.svcComposeAskDown;
      svcState.confirmComposeDownId = svcState.confirmComposeDownId === id ? null : id;
      rerenderAll();
      return true;
    }
    if (e.target.closest('[data-svc-compose-cancel-down]')) {
      svcState.confirmComposeDownId = null;
      rerenderAll();
      return true;
    }
    const doComposeDown = e.target.closest('[data-svc-compose-do-down]');
    if (doComposeDown) {
      const cf = svcState.composeFiles.find((item) => item.id === doComposeDown.dataset.svcComposeDoDown);
      svcState.confirmComposeDownId = null;
      rerenderAll();
      if (cf) runComposeAction(cf, 'down');
      return true;
    }
    const composeAct = e.target.closest('[data-svc-compose-act]');
    if (composeAct) {
      const cf = svcState.composeFiles.find((item) => item.id === composeAct.dataset.svcComposeId);
      if (cf) runComposeAction(cf, composeAct.dataset.svcComposeAct);
      return true;
    }
    const logsBtn = e.target.closest('[data-svc-docker-logs]');
    if (logsBtn) {
      const c = svcState.containers.find((item) => item.id === logsBtn.dataset.svcDockerLogs);
      if (c) openDockerLogs(c);
      return true;
    }
    const actBtn = e.target.closest('[data-svc-docker-act]');
    if (actBtn) {
      handleDockerAction(actBtn.dataset.svcDockerId, actBtn.dataset.svcDockerAct);
      return true;
    }
    return false;
  }

  const workbenchRenderer = createServicesWorkbenchRenderer({
    state: svcState,
    taskEntries,
    composeEntries,
    projectEntries,
    composeContainers,
    isProjectContainer,
    isPinned,
    isRunning,
    taskPorts,
    taskNameForSlot,
    isFlutterRunTask,
    refresh,
    rerenderWorkbench,
    handleActionClick,
    copyText: (txt) => {
      if (copyText) copyText(txt);
      else showToast?.(`Copied ${txt}`);
    },
  });

  function renderSidebarBody(container) {
    if (!svcState.loaded && !svcState.loading) {
      queueMicrotask(() => refresh({ silent: false }));
    }
    if (svcState.loaded && !pollTimer) schedulePoll();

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

    const allTasks = svcState.taskGroups.reduce((sum, g) => sum + (g.tasks?.length || 0), 0);
    const scope = svcState.sidebarScope || 'all';
    const showTasks = scope === 'all' || scope === 'tasks';
    const showPorts = scope === 'all' || scope === 'ports';
    const showDocker = scope === 'all' || scope === 'docker';

    const topControls = `
      <div class="svc-top-bar">
        <div class="svc-filter-wrap">
          <input type="text" id="svcPortFilter" class="svc-filter-input" value="${esc(svcState.portFilter)}" placeholder="Filter tasks, ports, PID, or containers..." aria-label="Filter services, ports, and tasks" autocomplete="off" spellcheck="false" />
        </div>
        <div class="svc-scope-row">
          <div class="hosts-subtabs svc-subtabs" role="tablist" aria-label="Services filter scope">
            <button type="button" role="tab" aria-selected="${scope === 'all'}" class="${scope === 'all' ? 'is-active' : ''}" data-svc-scope="all">All</button>
            <button type="button" role="tab" aria-selected="${scope === 'tasks'}" class="${scope === 'tasks' ? 'is-active' : ''}" data-svc-scope="tasks" title="${allTasks} task(s)">Tasks</button>
            <button type="button" role="tab" aria-selected="${scope === 'ports'}" class="${scope === 'ports' ? 'is-active' : ''}" data-svc-scope="ports" title="${svcState.ports.length} listening port(s)">Ports</button>
            <button type="button" role="tab" aria-selected="${scope === 'docker'}" class="${scope === 'docker' ? 'is-active' : ''}" data-svc-scope="docker" title="${svcState.containers.length} container(s)">Docker</button>
          </div>
          ${
            openServicesWorkbench
              ? `<button type="button" class="btn-sm secondary svc-wb-launch" data-svc-open-wb="1" title="Open Services Workbench (Stack, Topology Map & Ports)">${SVC_ICONS.workbench} Map</button>`
              : ''
          }
        </div>
      </div>
    `;

    container.innerHTML = `
      <div class="svc-list scroller">
        ${topControls}
        ${showTasks ? renderProjectSection() : ''}
        ${showTasks ? renderTasksSection() : ''}
        ${showPorts ? renderPortsSection() : ''}
        ${showDocker ? renderDockerSection() : ''}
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
        const portsRowsEl = container.querySelector('#svcPortsRows');
        const tasksRowsEl = container.querySelector('#svcTasksRows');
        const dockerRowsEl = container.querySelector('#svcDockerRows');
        if (portsRowsEl || tasksRowsEl || dockerRowsEl) {
          if (portsRowsEl) portsRowsEl.innerHTML = renderPortsRows();
          if (tasksRowsEl) tasksRowsEl.innerHTML = renderTasksRows();
          if (dockerRowsEl) dockerRowsEl.innerHTML = renderDockerRows();
        } else {
          rerenderSidebar();
        }
      };
    }

    container.onclick = (e) => {
      const scopeBtn = e.target.closest('[data-svc-scope]');
      if (scopeBtn) {
        svcState.sidebarScope = scopeBtn.dataset.svcScope;
        rerenderSidebar();
        return;
      }

      if (e.target.closest('[data-svc-open-wb]')) {
        openServicesWorkbench?.();
        return;
      }

      const toggleBtn = e.target.closest('[data-svc-toggle]');
      if (toggleBtn) {
        const id = toggleBtn.dataset.svcToggle;
        if (svcState.collapsed.has(id)) svcState.collapsed.delete(id);
        else svcState.collapsed.add(id);
        // Folding from a stuck folder header: bring the list back to it instead of jumping further down
        const list = toggleBtn.classList.contains('svc-group-label') && toggleBtn.closest('.svc-list');
        if (list && svcState.collapsed.has(id)) {
          const delta = toggleBtn.parentElement.getBoundingClientRect().top - list.getBoundingClientRect().top;
          if (delta < 0) list.scrollTop += delta;
        }
        rerenderSidebar();
        return;
      }

      if (e.target.closest('[data-svc-other-ports]')) {
        svcState.showOtherPorts = !svcState.showOtherPorts;
        const rowsEl = container.querySelector('#svcPortsRows');
        if (rowsEl) rowsEl.innerHTML = renderPortsRows();
        else rerenderSidebar();
        return;
      }

      if (handleActionClick(e)) return;

      const inspectEl = e.target.closest('[data-svc-inspect]');
      if (inspectEl && openServicesWorkbench) {
        const kind = inspectEl.dataset.svcInspect;
        const id = inspectEl.dataset.svcInspectId;
        svcState.workbench.selected = { kind, id };
        svcState.workbench.inspectorOpen = true;
        openServicesWorkbench({ select: { kind, id } });
      }
    };
  }

  function onWorkspacesChanged() {
    svcState.loaded = false;
    svcState.taskGroups = [];
    svcState.composeFiles = [];
    svcState.pins = {};
    svcState.confirmKillPid = null;
    svcState.confirmDockerStopId = null;
    svcState.confirmComposeDownId = null;
    svcState.workbench.selected = null;
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  /** Every task as a Quick Pick item (for "Tasks: Run Task…"), running ones first. */
  async function getTaskPickItems() {
    if (!svcState.loaded) await refresh({ silent: true });
    const multiRoot = svcState.taskGroups.length > 1;
    return taskEntries()
      .map((e) => ({
        label: `${isRunning(e.key) ? '● ' : isPinned(e.ws, e.id) ? '[pinned] ' : ''}${e.task.name}`,
        description: [multiRoot ? e.wsName : '', e.task.dir ? `${e.task.dir}/` : '', e.task.source, e.task.command].filter(Boolean).join(' · '),
        value: e.key,
        running: isRunning(e.key),
      }))
      .sort((a, b) => Number(b.running) - Number(a.running));
  }

  async function runTaskByKey(key) {
    const e = findEntryByKey(key);
    if (e) await runTask(e.ws, e.task);
  }

  function dispose() {
    disposed = true;
    clearTimeout(pollTimer);
    pollTimer = null;
  }

  return {
    refresh,
    onWorkspacesChanged,
    renderSidebarHeader,
    renderSidebarBody,
    renderWorkbenchBody: workbenchRenderer.renderWorkbenchBody,
    getState: () => svcState,
    taskNameForSlot,
    schedulePoll: () => schedulePoll(),
    getTaskPickItems,
    runTaskByKey,
    startAllPinned: async () => {
      if (!svcState.loaded) await refresh({ silent: true });
      return startAllPinned();
    },
    stopAllRunning: async () => {
      if (!svcState.loaded) await refresh({ silent: true });
      return stopAllRunning();
    },
    flutterHotReload: () => flutterKeyAll('r'),
    flutterHotRestart: () => flutterKeyAll('R'),
    dispose,
  };
}
