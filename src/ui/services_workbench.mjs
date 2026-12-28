import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';

const WB_ICONS = {
  play: ci('play'),
  stop: ci('debug-stop'),
  restart: ci('debug-restart'),
  logs: ci('output'),
  shell: ci('terminal'),
  external: ci('link-external'),
  kill: ci('trash'),
  pin: ci('pinned'),
  runAll: ci('run-all'),
  refresh: ci('refresh'),
  hotReload: ci('flame'),
  hotRestart: ci('debug-rerun'),
  close: ci('close'),
  copy: ci('copy'),
  info: ci('info'),
  map: ci('symbol-structure'),
  server: ci('server-process'),
  eye: ci('eye'),
  filter: ci('filter'),
  chevronRight: ci('chevron-right'),
  chevronDown: ci('chevron-down'),
};

function parseDockerHostPorts(portsText) {
  const out = [];
  const seen = new Set();
  for (const m of String(portsText || '').matchAll(/:(\d+)->\d+\//g)) {
    const port = Number.parseInt(m[1], 10);
    if (Number.isInteger(port) && port > 0 && !seen.has(port)) {
      seen.add(port);
      out.push(port);
    }
  }
  return out;
}

/**
 * Pure graph builder for the Services Topology Map (`Tasks / Compose -> Processes / Containers -> Ports`).
 * Exported for unit testing.
 */
export function buildServiceTopologyGraph({
  tasks = [],
  composeFiles = [],
  containers = [],
  ports = [],
  runs = new Map(),
  pins = {},
  composeContainers = () => [],
  isProjectContainer = () => false,
  projectOnly = false,
} = {}) {
  const nodes = [];
  const edges = [];
  const nodeById = new Map();

  const addNode = (node) => {
    if (nodeById.has(node.id)) return nodeById.get(node.id);
    nodeById.set(node.id, node);
    nodes.push(node);
    return node;
  };
  const addEdge = (from, to, kind = 'task') => {
    if (!from || !to) return;
    if (edges.some((e) => e.from === from && e.to === to && e.kind === kind)) return;
    edges.push({ id: `${from}->${to}`, from, to, kind });
  };

  const portsBySlot = new Map();
  const portsByNum = new Map();
  for (const p of ports) {
    if (p.taskSlot) {
      if (!portsBySlot.has(p.taskSlot)) portsBySlot.set(p.taskSlot, []);
      portsBySlot.get(p.taskSlot).push(p);
    }
    if (!portsByNum.has(p.port)) portsByNum.set(p.port, []);
    portsByNum.get(p.port).push(p);
  }

  const isPinned = (ws, id) => Array.isArray(pins?.[ws]) && pins[ws].includes(id);

  // 1. Active / Pinned Tasks -> Process -> Ports
  for (const e of tasks) {
    const run = runs.get(e.key);
    const running = Boolean(run?.running);
    const pinned = isPinned(e.ws, e.id);
    const ownedPorts = portsBySlot.get(e.key) || [];
    if (!running && !pinned && ownedPorts.length === 0) continue;

    const taskNodeId = `task:${e.key}`;
    addNode({
      id: taskNodeId,
      col: 0,
      kind: 'task',
      refKind: 'task',
      refId: e.key,
      title: e.task.name,
      badge: e.task.dir || e.task.source,
      status: running ? 'running' : run?.alive ? 'idle' : 'stopped',
      rows: [
        { k: 'cmd', v: e.task.command },
        ...(e.task.dir ? [{ k: 'dir', v: `${e.task.dir}/` }] : []),
      ],
    });

    const procNodeId = `proc:${e.key}`;
    const pidText = run?.pids?.length ? `PID ${run.pids[0]}` : running ? 'active' : run?.alive ? 'idle' : 'stopped';
    addNode({
      id: procNodeId,
      col: 1,
      kind: 'process',
      refKind: 'task',
      refId: e.key,
      title: run?.process || e.task.name,
      badge: pidText,
      status: running ? 'running' : run?.alive ? 'idle' : 'stopped',
      rows: [
        { k: 'slot', v: e.task.id },
        { k: 'state', v: running ? 'running' : run?.alive ? 'terminal open' : 'not started' },
      ],
    });
    addEdge(taskNodeId, procNodeId, running ? 'active' : 'idle');

    for (const p of ownedPorts) {
      const portNodeId = `port:${p.port}:${p.pid}`;
      addNode({
        id: portNodeId,
        col: 2,
        kind: 'port',
        refKind: 'port',
        refId: `${p.port}:${p.pid}`,
        title: `:${p.port}`,
        badge: p.scope || 'local',
        status: 'running',
        rows: [
          { k: 'bind', v: `${p.address}:${p.port}` },
          { k: 'proc', v: p.command || 'process' },
        ],
      });
      addEdge(procNodeId, portNodeId, 'active');
    }
  }

  // 2. Compose Files -> Containers -> Published Ports
  const seenContainerIds = new Set();
  for (const cf of composeFiles) {
    const cs = composeContainers(cf);
    const up = cs.filter((c) => c.running).length;
    const compNodeId = `compose:${cf.id}`;
    addNode({
      id: compNodeId,
      col: 0,
      kind: 'compose',
      refKind: 'compose',
      refId: cf.id,
      title: cf.relPath,
      badge: `${up}/${cs.length}`,
      status: up > 0 ? 'running' : 'stopped',
      rows: [
        { k: 'ws', v: cf.workspaceName },
        { k: 'stack', v: cs.length ? `${up} running` : 'not started' },
      ],
    });

    for (const c of cs) {
      seenContainerIds.add(c.id);
      const contNodeId = `container:${c.id}`;
      addNode({
        id: contNodeId,
        col: 1,
        kind: 'container',
        refKind: 'container',
        refId: c.id,
        title: c.name || c.id.slice(0, 12),
        badge: 'docker',
        status: c.running ? 'running' : 'stopped',
        rows: [
          { k: 'image', v: c.image || 'container' },
          { k: 'state', v: c.status || (c.running ? 'running' : 'exited') },
        ],
      });
      addEdge(compNodeId, contNodeId, c.running ? 'active' : 'idle');

      for (const hostPort of parseDockerHostPorts(c.ports)) {
        const matched = (portsByNum.get(hostPort) || [])[0];
        const portNodeId = matched ? `port:${matched.port}:${matched.pid}` : `port:${hostPort}:docker:${c.id}`;
        addNode({
          id: portNodeId,
          col: 2,
          kind: 'port',
          refKind: matched ? 'port' : 'container',
          refId: matched ? `${matched.port}:${matched.pid}` : c.id,
          title: `:${hostPort}`,
          badge: 'docker',
          status: c.running ? 'running' : 'stopped',
          rows: [
            { k: 'bind', v: matched ? `${matched.address}:${matched.port}` : `0.0.0.0:${hostPort}` },
            { k: 'owner', v: c.name || 'docker' },
          ],
        });
        addEdge(contNodeId, portNodeId, c.running ? 'docker' : 'idle');
      }
    }
  }

  // 3. Standalone Containers (project first, optional other)
  for (const c of containers) {
    if (seenContainerIds.has(c.id)) continue;
    if (projectOnly && !isProjectContainer(c)) continue;
    if (!c.running && !isProjectContainer(c)) continue;
    const contNodeId = `container:${c.id}`;
    addNode({
      id: contNodeId,
      col: 1,
      kind: 'container',
      refKind: 'container',
      refId: c.id,
      title: c.name || c.id.slice(0, 12),
      badge: isProjectContainer(c) ? 'project' : 'docker',
      status: c.running ? 'running' : 'stopped',
      rows: [
        { k: 'image', v: c.image || 'container' },
        { k: 'state', v: c.status || 'exited' },
      ],
    });
    for (const hostPort of parseDockerHostPorts(c.ports)) {
      const matched = (portsByNum.get(hostPort) || [])[0];
      const portNodeId = matched ? `port:${matched.port}:${matched.pid}` : `port:${hostPort}:docker:${c.id}`;
      addNode({
        id: portNodeId,
        col: 2,
        kind: 'port',
        refKind: matched ? 'port' : 'container',
        refId: matched ? `${matched.port}:${matched.pid}` : c.id,
        title: `:${hostPort}`,
        badge: 'docker',
        status: c.running ? 'running' : 'stopped',
        rows: [
          { k: 'bind', v: matched ? `${matched.address}:${matched.port}` : `0.0.0.0:${hostPort}` },
          { k: 'owner', v: c.name || 'docker' },
        ],
      });
      addEdge(contNodeId, portNodeId, c.running ? 'docker' : 'idle');
    }
  }

  // 4. Unattached Listening Ports (not already linked via taskSlot or container)
  for (const p of ports) {
    const portNodeId = `port:${p.port}:${p.pid}`;
    if (nodeById.has(portNodeId)) continue;
    if (projectOnly && p.scope !== 'project') continue;
    const procNodeId = `localproc:${p.pid || p.port}`;
    addNode({
      id: procNodeId,
      col: 1,
      kind: 'process',
      refKind: 'port',
      refId: `${p.port}:${p.pid}`,
      title: p.command || `PID ${p.pid}`,
      badge: p.pid > 0 ? `PID ${p.pid}` : 'system',
      status: 'running',
      rows: [
        { k: 'scope', v: p.scope || 'local' },
        { k: 'bind', v: p.address },
      ],
    });
    addNode({
      id: portNodeId,
      col: 2,
      kind: 'port',
      refKind: 'port',
      refId: `${p.port}:${p.pid}`,
      title: `:${p.port}`,
      badge: p.isSelf ? 'self' : p.docker ? 'docker' : p.scope || 'local',
      status: 'running',
      rows: [
        { k: 'bind', v: `${p.address}:${p.port}` },
        { k: 'url', v: p.url },
      ],
    });
    addEdge(procNodeId, portNodeId, p.docker ? 'docker' : 'unattached');
  }

  // Compute deterministic coordinates across 3 columns (fits ~780px stage with inspector open)
  const colNodes = [[], [], []];
  for (const n of nodes) colNodes[n.col].push(n);
  const colX = [24, 272, 520];
  const nodeW = 196;
  const rowGap = 16;
  let maxY = 260;

  for (let c = 0; c < 3; c++) {
    let y = 42;
    for (const n of colNodes[c]) {
      const h = 30 + (n.rows?.length || 0) * 22 + 8;
      n.x = colX[c];
      n.y = y;
      n.w = nodeW;
      n.h = h;
      y += h + rowGap;
      maxY = Math.max(maxY, y + 24);
    }
  }

  return {
    nodes,
    edges,
    width: colX[2] + nodeW + 32,
    height: maxY + 36,
  };
}

export function createServicesWorkbenchRenderer(ctx) {
  let mapDrag = null;

  function ensureSelection(wb) {
    const { state } = ctx;
    const tasks = ctx.taskEntries();
    const compose = ctx.composeEntries();
    const containers = state.containers;
    const ports = state.ports;
    const sel = wb.selected;

    if (sel) {
      if (sel.kind === 'task' && tasks.some((e) => e.key === sel.id)) return sel;
      if (sel.kind === 'compose' && state.composeFiles.some((cf) => cf.id === sel.id)) return sel;
      if (sel.kind === 'container' && containers.some((c) => c.id === sel.id)) return sel;
      if (sel.kind === 'port' && ports.some((p) => `${p.port}:${p.pid}` === sel.id)) return sel;
    }
    const runningTask = tasks.find((e) => ctx.isRunning(e.key));
    if (runningTask) return (wb.selected = { kind: 'task', id: runningTask.key });
    if (compose.length) return (wb.selected = { kind: 'compose', id: compose[0].cf.id });
    if (tasks.length) return (wb.selected = { kind: 'task', id: tasks[0].key });
    const projPort = ports.find((p) => p.scope === 'project') || ports[0];
    if (projPort) return (wb.selected = { kind: 'port', id: `${projPort.port}:${projPort.pid}` });
    if (containers.length) return (wb.selected = { kind: 'container', id: containers[0].id });
    wb.selected = null;
    return null;
  }

  function isSelected(wb, kind, id) {
    return wb.selected?.kind === kind && wb.selected?.id === id;
  }

  // 130 / 137 / 143 = stopped by Ctrl+C, kill or `docker stop`, not a failure
  const failedExit = (status) => {
    const code = Number(/^Exited \((\d+)\)/.exec(String(status || ''))?.[1] || 0);
    return code && ![130, 137, 143].includes(code) ? code : 0;
  };

  /** Everything that runs now (tasks, containers, other project ports) in one table; failed containers first. */
  function renderRunningMode(wb) {
    const { state } = ctx;
    const q = (wb.filter || '').trim().toLowerCase();
    const portPill = (url, port) => `<button type="button" class="svc-port-pill" data-svc-open-url="${esc(url)}" title="Open ${esc(url)}">:${esc(String(port))}</button>`;
    const act = (attrs, title, icon, cls = '') => `<button type="button" class="row-action-btn ${cls}" ${attrs} title="${title}" aria-label="${title}">${icon}</button>`;
    const rows = [];

    for (const e of ctx.taskEntries()) {
      const run = state.runs.get(e.key);
      if (!run?.running) continue;
      const key = esc(e.key);
      rows.push({
        order: 1,
        kind: 'task',
        id: e.key,
        name: e.task.name,
        tag: e.task.dir || (state.taskGroups.length > 1 ? e.wsName : ''),
        type: 'Task',
        ports: ctx.taskPorts(e.key).map((p) => [p.url, p.port]),
        status: run.pids?.length ? `PID ${run.pids[0]}` : 'Running',
        dot: 'running',
        acts:
          act(`data-svc-task-term="${key}"`, 'Show terminal', WB_ICONS.shell) +
          act(`data-svc-task-restart="${key}"`, 'Restart', WB_ICONS.restart) +
          act(`data-svc-task-stop="${key}"`, 'Stop', WB_ICONS.stop, 'danger'),
      });
    }

    const containerPorts = new Set();
    for (const c of state.containers) {
      const hostPorts = parseDockerHostPorts(c.ports);
      if (c.running) for (const p of hostPorts) containerPorts.add(p);
      const mine = ctx.isProjectContainer(c);
      if (!c.running && !mine) continue;
      const failed = !c.running && failedExit(c.status);
      const id = esc(c.id);
      rows.push({
        order: failed ? 0 : c.running ? 1 : 2,
        kind: 'container',
        id: c.id,
        name: c.name || c.id.slice(0, 12),
        tag: '',
        type: 'Docker',
        ports: c.running ? hostPorts.map((p) => [`http://localhost:${p}`, p]) : [],
        status: c.status,
        dot: c.running ? 'running' : 'stopped',
        failed,
        acts:
          act(`data-svc-docker-logs="${id}"`, 'Show logs', WB_ICONS.logs) +
          (c.running
            ? act(`data-svc-docker-exec="${id}"`, 'Open shell', WB_ICONS.shell) + act(`data-svc-docker-act="restart" data-svc-docker-id="${id}"`, 'Restart', WB_ICONS.restart)
            : act(`data-svc-docker-act="start" data-svc-docker-id="${id}"`, 'Start', WB_ICONS.play)),
      });
    }

    for (const p of state.ports) {
      if (p.scope !== 'project' || p.docker || p.isSelf || containerPorts.has(p.port)) continue;
      if (p.taskSlot && state.runs.get(p.taskSlot)?.running) continue;
      rows.push({
        order: 1,
        kind: 'port',
        id: `${p.port}:${p.pid}`,
        name: p.command || 'process',
        tag: '',
        type: 'Process',
        ports: [[p.url, p.port]],
        status: p.pid > 0 ? `PID ${p.pid}` : '',
        dot: 'running',
        acts: p.pid > 1 ? act(`data-svc-wb-ask-kill="${esc(String(p.pid))}"`, 'End process', WB_ICONS.stop, 'danger') : '',
      });
    }

    const shown = rows
      .filter((r) => !q || [r.name, r.tag, r.type, r.status, ...r.ports.map(([, p]) => p)].some((x) => String(x || '').toLowerCase().includes(q)))
      .sort((a, b) => a.order - b.order);
    if (!shown.length) {
      return `
        <div class="ops-empty-card svc-wb-empty">
          <div class="ops-empty-title">${q ? 'Nothing running matches this filter' : 'Nothing is running'}</div>
          <div class="ops-empty-copy">Start a task from the sidebar, or open Stack to see everything this project can run.</div>
          <div class="ops-empty-actions"><button type="button" class="btn-sm secondary" data-svc-wb-mode="stack">Open Stack</button></div>
        </div>`;
    }
    return `
      <div class="svc-wb-scroll scroller svc-run">
        <div class="svc-run-head" aria-hidden="true"><span>Name</span><span>Type</span><span>Port</span><span>Status</span><span></span></div>
        ${shown
          .map(
            (r) => `
          <div class="svc-wb-row is-run ${r.failed ? 'is-failed' : ''} ${isSelected(wb, r.kind, r.id) ? 'is-selected' : ''}" data-svc-wb-select="${r.kind}" data-svc-wb-id="${esc(r.id)}">
            <div class="svc-wb-cell-name">
              <span class="svc-state-dot ${r.dot}"></span>
              <span class="svc-wb-title">${esc(r.name)}</span>
              ${r.tag ? `<span class="host-meta-tag">${esc(r.tag)}</span>` : ''}
            </div>
            <span class="svc-run-type">${r.type}</span>
            <div class="svc-wb-cell-ports">${r.ports.map(([url, port]) => portPill(url, port)).join('')}</div>
            <span class="svc-run-status" title="${esc(r.status || '')}">${esc(r.status || '')}</span>
            <div class="svc-wb-cell-acts">${r.acts}</div>
          </div>`,
          )
          .join('')}
      </div>`;
  }

  function renderStackMode(wb) {
    const { state } = ctx;
    const q = (wb.filter || '').trim().toLowerCase();
    const tasks = ctx.taskEntries();
    const pinnedEntries = ctx.projectEntries();
    const multiRoot = state.taskGroups.length > 1;

    const matchTask = (e) =>
      !q ||
      e.task.name.toLowerCase().includes(q) ||
      e.task.command.toLowerCase().includes(q) ||
      String(e.task.dir || '').toLowerCase().includes(q) ||
      ctx.taskPorts(e.key).some((p) => String(p.port).includes(q));

    const matchContainer = (c) =>
      !q ||
      String(c.name || '').toLowerCase().includes(q) ||
      String(c.image || '').toLowerCase().includes(q) ||
      String(c.ports || '').toLowerCase().includes(q);

    const pinnedHtml = pinnedEntries
      .map((e) => {
        if (e.kind === 'compose') {
          const cf = e.cf;
          const cs = ctx.composeContainers(cf).filter(matchContainer);
          if (q && !cf.relPath.toLowerCase().includes(q) && cs.length === 0) return '';
          const up = cs.filter((c) => c.running).length;
          const sel = isSelected(wb, 'compose', cf.id);
          const childrenHtml = cs
            .map((c) => {
              const cSel = isSelected(wb, 'container', c.id);
              const hostPorts = parseDockerHostPorts(c.ports);
              return `
                <div class="svc-wb-row is-child ${cSel ? 'is-selected' : ''}" data-svc-wb-select="container" data-svc-wb-id="${esc(c.id)}">
                  <span class="svc-strip ${c.running ? 'is-running' : 'is-stopped'}"></span>
                  <div class="svc-wb-cell-name">
                    <span class="svc-state-dot ${c.running ? 'running' : 'stopped'}"></span>
                    <span class="svc-wb-title">${esc(c.name || c.id.slice(0, 12))}</span>
                    <span class="host-meta-tag">${esc(c.image)}</span>
                  </div>
                  <div class="svc-wb-cell-meta">${esc(c.status)}</div>
                  <div class="svc-wb-cell-ports ${hostPorts.length ? '' : 'is-empty'}">${hostPorts.map((hp) => `<button type="button" class="svc-port-pill" data-svc-open-url="http://localhost:${hp}">:${hp}</button>`).join('')}</div>
                  <div class="svc-wb-cell-acts">
                    ${
                      c.running
                        ? `<button type="button" class="row-action-btn" data-svc-docker-exec="${esc(c.id)}" title="Shell">${WB_ICONS.shell}</button>
                           <button type="button" class="row-action-btn" data-svc-docker-logs="${esc(c.id)}" title="Tail Logs">${WB_ICONS.logs}</button>
                           <button type="button" class="row-action-btn" data-svc-docker-act="restart" data-svc-docker-id="${esc(c.id)}" title="Restart">${WB_ICONS.restart}</button>`
                        : `<button type="button" class="row-action-btn" data-svc-docker-act="start" data-svc-docker-id="${esc(c.id)}" title="Start">${WB_ICONS.play}</button>`
                    }
                  </div>
                </div>
              `;
            })
            .join('');
          return `
            <div class="svc-wb-compose-block">
              <div class="svc-wb-row ${sel ? 'is-selected' : ''}" data-svc-wb-select="compose" data-svc-wb-id="${esc(cf.id)}">
                <span class="svc-strip ${up ? 'is-running' : 'is-stopped'}"></span>
                <div class="svc-wb-cell-name">
                  <span class="svc-state-dot ${up ? 'running' : 'stopped'}"></span>
                  <span class="svc-wb-title">${esc(cf.relPath)}</span>
                  <span class="host-meta-tag">compose</span>
                  ${multiRoot ? `<span class="host-meta-tag">${esc(e.wsName)}</span>` : ''}
                </div>
                <div class="svc-wb-cell-meta">${cs.length ? `${up}/${cs.length} containers up` : 'not started'}</div>
                <div class="svc-wb-cell-ports"><span class="svc-muted">${esc(cf.workspaceName)}</span></div>
                <div class="svc-wb-cell-acts">
                  <button type="button" class="row-action-btn" data-svc-compose-act="up" data-svc-compose-id="${esc(cf.id)}" title="Compose Up (-d)">${WB_ICONS.play}</button>
                  <button type="button" class="row-action-btn" data-svc-compose-act="logs" data-svc-compose-id="${esc(cf.id)}" title="Tail Logs">${WB_ICONS.logs}</button>
                  <button type="button" class="row-action-btn" data-svc-compose-act="restart" data-svc-compose-id="${esc(cf.id)}" title="Restart Compose">${WB_ICONS.restart}</button>
                  <button type="button" class="row-action-btn ${ctx.isPinned(e.ws, e.id) ? 'is-pinned' : ''}" data-svc-pin-ws="${esc(e.ws)}" data-svc-pin-id="${esc(e.id)}" title="Unpin">${WB_ICONS.pin}</button>
                </div>
              </div>
              ${childrenHtml}
            </div>
          `;
        }
        if (!matchTask(e)) return '';
        const run = state.runs.get(e.key);
        const running = Boolean(run?.running);
        const ports = ctx.taskPorts(e.key);
        const sel = isSelected(wb, 'task', e.key);
        const pidLabel = run?.pids?.length ? `PID ${run.pids[0]}` : running ? run.process || 'running' : run?.alive ? 'idle' : e.task.source;
        return `
          <div class="svc-wb-row ${sel ? 'is-selected' : ''}" data-svc-wb-select="task" data-svc-wb-id="${esc(e.key)}">
            <span class="svc-strip ${running ? 'is-running' : run?.alive ? 'is-idle' : 'is-stopped'}"></span>
            <div class="svc-wb-cell-name">
              <span class="svc-state-dot ${running ? 'running' : run?.alive ? 'idle' : 'stopped'}"></span>
              <span class="svc-wb-title">${esc(e.task.name)}</span>
              ${e.task.dir ? `<span class="host-meta-tag">${esc(e.task.dir)}/</span>` : ''}
              ${multiRoot ? `<span class="host-meta-tag">${esc(e.wsName)}</span>` : ''}
            </div>
            <div class="svc-wb-cell-meta">${esc(pidLabel)} · ${esc(e.task.command)}</div>
            <div class="svc-wb-cell-ports ${ports.length ? '' : 'is-empty'}">${ports.map((p) => `<button type="button" class="svc-port-pill" data-svc-open-url="${esc(p.url)}" title="Open ${esc(p.url)}">:${p.port}</button>`).join('')}</div>
            <div class="svc-wb-cell-acts">
              ${
                running
                  ? `<button type="button" class="row-action-btn" data-svc-task-term="${esc(e.key)}" title="Focus Terminal">${WB_ICONS.shell}</button>
                     <button type="button" class="row-action-btn" data-svc-task-restart="${esc(e.key)}" title="Restart">${WB_ICONS.restart}</button>
                     <button type="button" class="row-action-btn danger" data-svc-task-stop="${esc(e.key)}" title="Stop">${WB_ICONS.stop}</button>`
                  : `<button type="button" class="row-action-btn" data-svc-run-ws="${esc(e.ws)}" data-svc-run-id="${esc(e.task.id)}" title="Run">${WB_ICONS.play}</button>`
              }
              <button type="button" class="row-action-btn svc-pin is-pinned" data-svc-pin-ws="${esc(e.ws)}" data-svc-pin-id="${esc(e.id)}" title="Unpin">${WB_ICONS.pin}</button>
            </div>
          </div>
        `;
      })
      .filter(Boolean)
      .join('');

    const unpinnedTasks = tasks.filter((e) => !pinnedEntries.some((p) => p.kind === 'task' && p.key === e.key) && matchTask(e));
    const taskDirsMap = new Map();
    for (const e of unpinnedTasks) {
      const grpKey = `${e.ws}::${e.task.dir || ''}`;
      if (!taskDirsMap.has(grpKey)) {
        const label = multiRoot
          ? `${e.wsName}${e.task.dir ? ` / ${e.task.dir}` : ''}`
          : e.task.dir || e.wsName || 'root';
        taskDirsMap.set(grpKey, { key: grpKey, label, items: [] });
      }
      taskDirsMap.get(grpKey).items.push(e);
    }
    const taskDirGroups = [...taskDirsMap.values()].sort((a, b) => a.label.localeCompare(b.label));
    const showGroupHeaders = taskDirGroups.length > 1 || (taskDirGroups.length === 1 && taskDirGroups[0].items.some((e) => e.task.dir));
    const tasksHtml = taskDirGroups
      .map((grp) => {
        const foldKey = `wb-dir:${grp.key}`;
        const folded = showGroupHeaders && !q && state.collapsed.has(foldKey);
        const showSource = new Set(grp.items.map((e) => e.task.source)).size > 1;
        const rows = folded
          ? ''
          : grp.items
              .map((e) => {
                const sel = isSelected(wb, 'task', e.key);
                const run = state.runs.get(e.key);
                const running = Boolean(run?.running);
                const pinned = ctx.isPinned(e.ws, e.id);
                return `
                  <div class="svc-wb-row ${sel ? 'is-selected' : ''}" data-svc-wb-select="task" data-svc-wb-id="${esc(e.key)}">
                    <span class="svc-strip ${running ? 'is-running' : run?.alive ? 'is-idle' : 'is-stopped'}"></span>
                    <div class="svc-wb-cell-name">
                      <span class="svc-state-dot ${running ? 'running' : run?.alive ? 'idle' : 'stopped'}"></span>
                      <span class="svc-wb-title">${esc(e.task.name)}</span>
                      ${!showGroupHeaders && e.task.dir ? `<span class="host-meta-tag">${esc(e.task.dir)}/</span>` : ''}
                      ${showSource || !showGroupHeaders ? `<span class="host-meta-tag">${esc(e.task.source)}</span>` : ''}
                    </div>
                    <div class="svc-wb-cell-meta">${esc(e.task.command)}</div>
                    <div class="svc-wb-cell-ports is-empty"></div>
                    <div class="svc-wb-cell-acts">
                      <button type="button" class="row-action-btn" data-svc-run-ws="${esc(e.ws)}" data-svc-run-id="${esc(e.task.id)}" title="Run">${WB_ICONS.play}</button>
                      <button type="button" class="row-action-btn svc-pin ${pinned ? 'is-pinned' : ''}" data-svc-pin-ws="${esc(e.ws)}" data-svc-pin-id="${esc(e.id)}" title="${pinned ? 'Unpin' : 'Pin'}">${WB_ICONS.pin}</button>
                    </div>
                  </div>
                `;
              })
              .join('');
        const hd = showGroupHeaders
          ? `<button type="button" class="svc-wb-folder-hd" data-svc-wb-fold="${esc(foldKey)}" aria-expanded="${!folded}">
              <span class="tree-chevron">${folded ? WB_ICONS.chevronRight : WB_ICONS.chevronDown}</span>
              <span class="svc-wb-folder-name">${esc(grp.label)}</span>
              <span class="section-count">${grp.items.length}</span>
            </button>`
          : '';
        return `${hd}${rows}`;
      })
      .join('');

    const composeChildIds = new Set(state.composeFiles.flatMap((cf) => ctx.composeContainers(cf).map((c) => c.id)));
    const standaloneContainers = state.containers.filter((c) => !composeChildIds.has(c.id) && matchContainer(c));
    const containersHtml = standaloneContainers
      .map((c) => {
        const sel = isSelected(wb, 'container', c.id);
        const hostPorts = parseDockerHostPorts(c.ports);
        return `
          <div class="svc-wb-row ${sel ? 'is-selected' : ''}" data-svc-wb-select="container" data-svc-wb-id="${esc(c.id)}">
            <span class="svc-strip ${c.running ? 'is-running' : 'is-stopped'}"></span>
            <div class="svc-wb-cell-name">
              <span class="svc-state-dot ${c.running ? 'running' : 'stopped'}"></span>
              <span class="svc-wb-title">${esc(c.name || c.id.slice(0, 12))}</span>
              ${ctx.isProjectContainer(c) ? '<span class="host-meta-tag">project</span>' : '<span class="host-meta-tag">docker</span>'}
            </div>
            <div class="svc-wb-cell-meta">${esc(c.image)} · ${esc(c.status)}</div>
            <div class="svc-wb-cell-ports ${hostPorts.length ? '' : 'is-empty'}">${hostPorts.map((hp) => `<button type="button" class="svc-port-pill" data-svc-open-url="http://localhost:${hp}">:${hp}</button>`).join('')}</div>
            <div class="svc-wb-cell-acts">
              ${
                c.running
                  ? `<button type="button" class="row-action-btn" data-svc-docker-exec="${esc(c.id)}" title="Shell">${WB_ICONS.shell}</button>
                     <button type="button" class="row-action-btn" data-svc-docker-logs="${esc(c.id)}" title="Logs">${WB_ICONS.logs}</button>
                     <button type="button" class="row-action-btn" data-svc-docker-act="restart" data-svc-docker-id="${esc(c.id)}" title="Restart">${WB_ICONS.restart}</button>`
                  : `<button type="button" class="row-action-btn" data-svc-docker-act="start" data-svc-docker-id="${esc(c.id)}" title="Start">${WB_ICONS.play}</button>`
              }
            </div>
          </div>
        `;
      })
      .join('');

    if (!pinnedHtml && !tasksHtml && !containersHtml) {
      return `
        <div class="ops-empty-card svc-wb-empty">
          <div class="ops-empty-title">No services match this view</div>
          <div class="ops-empty-copy">Pin scripts from your workspace manifest, start a dev server, or run Docker containers to manage them here.</div>
          <div class="ops-empty-actions">
            <button type="button" class="btn-sm primary" id="btnSvcWbRefresh">${WB_ICONS.refresh} Refresh Snapshot</button>
          </div>
        </div>
      `;
    }

    return `
      <div class="svc-wb-scroll scroller">
        ${pinnedHtml ? `<div class="svc-wb-group"><div class="svc-wb-group-hd"><span>Pinned &amp; Active Stack</span><span class="section-count">${pinnedEntries.length}</span></div>${pinnedHtml}</div>` : ''}
        ${tasksHtml ? `<div class="svc-wb-group"><div class="svc-wb-group-hd"><span>Workspace Tasks &amp; Scripts</span><span class="section-count">${unpinnedTasks.length}</span></div>${tasksHtml}</div>` : ''}
        ${containersHtml ? `<div class="svc-wb-group"><div class="svc-wb-group-hd"><span>Other Docker Containers</span><span class="section-count">${standaloneContainers.length}</span></div>${containersHtml}</div>` : ''}
      </div>
    `;
  }

  function renderMapMode(wb) {
    const { state } = ctx;
    const graph = buildServiceTopologyGraph({
      tasks: ctx.taskEntries(),
      composeFiles: state.composeFiles,
      containers: state.containers,
      ports: state.ports,
      runs: state.runs,
      pins: state.pins,
      composeContainers: ctx.composeContainers,
      isProjectContainer: ctx.isProjectContainer,
      projectOnly: Boolean(wb.projectOnlyMap),
    });

    if (graph.nodes.length === 0) {
      return `
        <div class="ops-empty-card svc-wb-empty">
          <div class="ops-empty-title">Runtime Topology Map is empty</div>
          <div class="ops-empty-copy">Pin or start a task, open a project with Docker Compose, or toggle off Project Only to inspect local listening ports.</div>
          <div class="ops-empty-actions">
            ${wb.projectOnlyMap ? '<button type="button" class="btn-sm secondary" data-svc-map-proj-only="0">Show All System Ports</button>' : ''}
            <button type="button" class="btn-sm primary" id="btnSvcWbRefresh">${WB_ICONS.refresh} Scan Again</button>
          </div>
        </div>
      `;
    }

    // Determine focus + 1-hop neighbors
    let focusedIds = new Set();
    if (wb.selected) {
      for (const n of graph.nodes) {
        if (n.refKind === wb.selected.kind && n.refId === wb.selected.id) focusedIds.add(n.id);
      }
    }
    const neighborIds = new Set(focusedIds);
    const activeEdgeIds = new Set();
    if (focusedIds.size > 0) {
      for (const ed of graph.edges) {
        if (focusedIds.has(ed.from) || focusedIds.has(ed.to)) {
          neighborIds.add(ed.from);
          neighborIds.add(ed.to);
          activeEdgeIds.add(ed.id);
        }
      }
    }
    const hasFocus = wb.isolate1Hop && focusedIds.size > 0;

    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const edgesSvg = graph.edges
      .map((ed) => {
        const a = nodeById.get(ed.from);
        const b = nodeById.get(ed.to);
        if (!a || !b) return '';
        const x1 = a.x + a.w;
        const y1 = a.y + Math.round(a.h / 2);
        const x2 = b.x;
        const y2 = b.y + Math.round(b.h / 2);
        const dx = Math.max(32, Math.abs(x2 - x1) * 0.5);
        const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
        const isHit = activeEdgeIds.has(ed.id);
        const cls = [
          'svc-map-edge',
          ed.kind === 'docker' ? 'is-docker' : '',
          ed.kind === 'idle' ? 'is-idle' : '',
          isHit ? 'is-focus' : '',
          hasFocus && !isHit ? 'is-dim' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return `<path class="${cls}" d="${d}" />`;
      })
      .join('');

    const nodesHtml = graph.nodes
      .map((n) => {
        const isFocus = focusedIds.has(n.id);
        const isNeighbor = neighborIds.has(n.id);
        const cls = [
          'svc-map-node',
          isFocus ? 'is-focus' : '',
          !isFocus && isNeighbor ? 'is-neighbor' : '',
          hasFocus && !isNeighbor ? 'is-dim' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const rowsHtml = (n.rows || [])
          .map((r) => `<div class="svc-map-node-row"><span class="svc-map-rk">${esc(r.k)}</span><span class="svc-map-rv">${esc(r.v)}</span></div>`)
          .join('');
        return `
          <div class="${cls}" style="left:${n.x}px;top:${n.y}px;width:${n.w}px" data-svc-wb-select="${esc(n.refKind)}" data-svc-wb-id="${esc(n.refId)}">
            <div class="svc-map-node-head">
              <span class="svc-state-dot ${esc(n.status)}"></span>
              <span class="svc-map-node-title">${esc(n.title)}</span>
              ${n.badge ? `<span class="host-meta-tag">${esc(n.badge)}</span>` : ''}
            </div>
            <div class="svc-map-node-rows">${rowsHtml}</div>
          </div>
        `;
      })
      .join('');

    const pct = Math.round((wb.mapZoom || 1) * 100);
    return `
      <div class="svc-map-stage-wrap">
        <div class="svc-map-stage" id="svcMapStage" data-graph-w="${graph.width}" data-graph-h="${graph.height}">
          <div class="svc-map-viewport" id="svcMapViewport" style="width:${graph.width}px;height:${graph.height}px;transform:translate(${wb.mapPanX || 0}px,${wb.mapPanY || 0}px) scale(${wb.mapZoom || 1})">
            <div class="svc-map-col-label" style="left:24px;top:14px">Tasks &amp; Compose</div>
            <div class="svc-map-col-label" style="left:272px;top:14px">Processes &amp; Containers</div>
            <div class="svc-map-col-label" style="left:520px;top:14px">Listening Ports</div>
            <svg class="svc-map-edges" width="${graph.width}" height="${graph.height}" viewBox="0 0 ${graph.width} ${graph.height}">${edgesSvg}</svg>
            <div class="svc-map-nodes">${nodesHtml}</div>
          </div>
        </div>
        <div class="db-erd-legend">
          <span class="db-erd-legend-item"><span class="db-erd-swatch"></span>Task / Process</span>
          <span class="db-erd-legend-item"><span class="db-erd-swatch is-inf"></span>Docker Publish</span>
          <span class="db-erd-legend-tip">Click node to isolate</span>
        </div>
        <div class="db-erd-hud">
          <button type="button" class="db-erd-hud-btn" data-svc-map-zoom="-0.15" title="Zoom Out">-</button>
          <button type="button" class="db-erd-hud-btn is-pct" data-svc-map-fit="1" title="Reset View">${pct}%</button>
          <button type="button" class="db-erd-hud-btn" data-svc-map-zoom="0.15" title="Zoom In">+</button>
          <button type="button" class="db-erd-hud-btn" data-svc-map-fit="1" title="Fit">Fit</button>
        </div>
      </div>
    `;
  }

  function renderPortsMode(wb) {
    const { state } = ctx;
    const q = (wb.filter || '').trim().toLowerCase();
    if (!state.portsAvailable) {
      return `
        <div class="ops-empty-card svc-wb-empty" role="alert">
          <div class="ops-empty-title">Listening Ports Unavailable</div>
          <div class="ops-empty-copy">${esc(state.portsError || 'Unable to read listening ports on this host.')}</div>
          <div class="ops-empty-actions"><button type="button" class="btn-sm primary" id="btnSvcWbRefresh">${WB_ICONS.refresh} Retry</button></div>
        </div>
      `;
    }

    const filtered = state.ports.filter((p) => {
      if (!q) return true;
      const owner = ctx.taskNameForSlot(p.taskSlot).toLowerCase();
      return (
        String(p.port).includes(q) ||
        String(p.command || '').toLowerCase().includes(q) ||
        String(p.pid).includes(q) ||
        String(p.address || '').toLowerCase().includes(q) ||
        owner.includes(q)
      );
    });

    const ordered = [...filtered.filter((p) => p.scope === 'project'), ...filtered.filter((p) => p.scope !== 'project')];
    const portCounts = new Map();
    for (const p of state.ports) portCounts.set(p.port, (portCounts.get(p.port) || 0) + 1);

    const rowsHtml = ordered
      .map((p) => {
        const id = `${p.port}:${p.pid}`;
        const sel = isSelected(wb, 'port', id);
        const owner = ctx.taskNameForSlot(p.taskSlot);
        const multiBind = (portCounts.get(p.port) || 0) > 1;
        const canKill = !p.isSelf && Number.isInteger(p.pid) && p.pid > 1;
        return `
          <div class="svc-wb-port-row ${sel ? 'is-selected' : ''}" data-svc-wb-select="port" data-svc-wb-id="${esc(id)}">
            <span class="svc-port-badge">:${esc(String(p.port))}</span>
            <span class="svc-wb-title">${esc(p.command || 'unknown')}</span>
            <span class="svc-wb-mono">${p.pid > 0 ? esc(String(p.pid)) : '—'}</span>
            <span class="svc-wb-mono">${esc(p.address)}</span>
            <span class="svc-wb-badges">
              ${p.scope === 'project' ? '<span class="host-meta-tag is-project">project</span>' : '<span class="host-meta-tag">system</span>'}
              ${owner ? `<span class="host-meta-tag">${esc(owner)}</span>` : ''}
              ${p.docker ? '<span class="host-meta-tag">docker</span>' : ''}
              ${multiBind ? '<span class="host-meta-tag is-warn">multi-bind</span>' : ''}
            </span>
            <span class="svc-wb-cell-acts">
              <button type="button" class="row-action-btn" data-svc-open-url="${esc(p.url)}" title="Open ${esc(p.url)}">${WB_ICONS.external}</button>
              <button type="button" class="row-action-btn" data-svc-copy-text="${esc(p.url)}" title="Copy URL">${WB_ICONS.copy}</button>
              ${canKill ? `<button type="button" class="row-action-btn danger" data-svc-wb-ask-kill="${esc(String(p.pid))}" title="Inspect / Terminate PID ${esc(String(p.pid))}">${WB_ICONS.kill}</button>` : ''}
            </span>
          </div>
        `;
      })
      .join('');

    return `
      <div class="svc-wb-scroll scroller">
        <div class="svc-wb-port-head">
          <span>Port</span><span>Process</span><span>PID</span><span>Address</span><span>Owner / Scope</span><span style="text-align:right">Actions</span>
        </div>
        ${rowsHtml || '<div class="svc-empty">No listening TCP ports match this filter.</div>'}
      </div>
    `;
  }

  function renderInspector(wb) {
    if (!wb.inspectorOpen) return '';
    const { state } = ctx;
    const sel = ensureSelection(wb);

    if (!sel) {
      return `
        <aside class="svc-inspector" aria-label="Service Inspector">
          <div class="svc-insp-head">
            <span>Inspector</span>
            <button type="button" class="icon-btn" data-svc-wb-toggle-insp="0" title="Close Inspector">${WB_ICONS.close}</button>
          </div>
          <div class="svc-insp-empty">Select any task, Compose file, container, or listening port to inspect its command, PID, bindings, and controls.</div>
        </aside>
      `;
    }

    let bodyHtml = '';
    if (sel.kind === 'task') {
      const entry = ctx.taskEntries().find((e) => e.key === sel.id);
      if (entry) {
        const { ws, task, key } = entry;
        const run = state.runs.get(key);
        const running = Boolean(run?.running);
        const pinned = ctx.isPinned(ws, task.id);
        const ports = ctx.taskPorts(key);
        const flutter = ctx.isFlutterRunTask(task);
        bodyHtml = `
          <div class="svc-insp-summary">
            <span class="svc-state-dot ${running ? 'running' : run?.alive ? 'idle' : 'stopped'}"></span>
            <strong class="svc-insp-name">${esc(task.name)}</strong>
            <span class="host-meta-tag">${esc(task.source)}</span>
          </div>
          <div class="svc-insp-field"><label>Command</label><div class="svc-insp-code">${esc(task.command)}</div></div>
          <div class="svc-insp-field"><label>Working Directory</label><div class="svc-insp-code">${esc(task.cwd || ws)}</div></div>
          <div class="svc-insp-field"><label>Process State</label><div class="svc-insp-code">${running ? `Running (${esc(run.process || 'active')})${run.pids?.length ? ` · PID ${run.pids.join(', ')}` : ''}` : run?.alive ? 'Idle (terminal still open)' : 'Stopped'}</div></div>
          <div class="svc-insp-field">
            <label>Listening Ports</label>
            <div class="svc-insp-ports">
              ${
                ports.length
                  ? ports
                      .map(
                        (p) =>
                          `<button type="button" class="btn-sm secondary" data-svc-open-url="${esc(p.url)}">:${p.port} · ${esc(p.address)} ${WB_ICONS.external}</button>`,
                      )
                      .join('')
                  : '<span class="svc-muted">No active ports bound to this task slot</span>'
              }
            </div>
          </div>
          <div class="svc-insp-actions">
            ${
              running
                ? `<button type="button" class="btn-sm primary" data-svc-task-term="${esc(key)}">${WB_ICONS.shell} Focus Terminal</button>
                   <button type="button" class="btn-sm secondary" data-svc-task-restart="${esc(key)}">${WB_ICONS.restart} Restart</button>
                   <button type="button" class="btn-sm danger" data-svc-task-stop="${esc(key)}">${WB_ICONS.stop} Stop</button>`
                : `<button type="button" class="btn-sm primary" data-svc-run-ws="${esc(ws)}" data-svc-run-id="${esc(task.id)}">${WB_ICONS.play} Run Task</button>
                   ${run?.alive ? `<button type="button" class="btn-sm secondary" data-svc-task-term="${esc(key)}">${WB_ICONS.shell} Terminal</button>` : ''}`
            }
            ${
              running && flutter
                ? `<button type="button" class="btn-sm secondary" data-svc-task-key="r" data-svc-task-keyslot="${esc(key)}">${WB_ICONS.hotReload} Hot Reload (r)</button>
                   <button type="button" class="btn-sm secondary" data-svc-task-key="R" data-svc-task-keyslot="${esc(key)}">${WB_ICONS.hotRestart} Hot Restart (R)</button>`
                : ''
            }
            <button type="button" class="btn-sm secondary" data-svc-pin-ws="${esc(ws)}" data-svc-pin-id="${esc(task.id)}">${WB_ICONS.pin} ${pinned ? 'Unpin' : 'Pin to Stack'}</button>
          </div>
        `;
      }
    } else if (sel.kind === 'compose') {
      const cf = state.composeFiles.find((f) => f.id === sel.id);
      if (cf) {
        const cs = ctx.composeContainers(cf);
        const up = cs.filter((c) => c.running).length;
        const confirming = state.confirmComposeDownId === cf.id;
        bodyHtml = `
          <div class="svc-insp-summary">
            <span class="svc-state-dot ${up ? 'running' : 'stopped'}"></span>
            <strong class="svc-insp-name">${esc(cf.relPath)}</strong>
            <span class="host-meta-tag">compose</span>
          </div>
          <div class="svc-insp-field"><label>File Path</label><div class="svc-insp-code">${esc(cf.file)}</div></div>
          <div class="svc-insp-field"><label>Containers (${up}/${cs.length} up)</label>
            <div class="svc-insp-ports">
              ${cs.map((c) => `<button type="button" class="btn-sm secondary" data-svc-wb-select="container" data-svc-wb-id="${esc(c.id)}">${esc(c.name)} (${c.running ? 'up' : 'off'})</button>`).join('') || '<span class="svc-muted">No containers started yet</span>'}
            </div>
          </div>
          <div class="svc-insp-actions">
            <button type="button" class="btn-sm primary" data-svc-compose-act="up" data-svc-compose-id="${esc(cf.id)}">${WB_ICONS.play} Compose Up</button>
            <button type="button" class="btn-sm secondary" data-svc-compose-act="logs" data-svc-compose-id="${esc(cf.id)}">${WB_ICONS.logs} Tail Logs</button>
            <button type="button" class="btn-sm secondary" data-svc-compose-act="restart" data-svc-compose-id="${esc(cf.id)}">${WB_ICONS.restart} Restart</button>
            <button type="button" class="btn-sm danger" data-svc-compose-ask-down="${esc(cf.id)}">${WB_ICONS.stop} Compose Down</button>
          </div>
          ${
            confirming
              ? `<div class="svc-confirm" role="alert">
                  <span>Stop and remove containers for "${esc(cf.relPath)}"?</span>
                  <div class="svc-confirm-btns">
                    <button type="button" class="btn-sm danger" data-svc-compose-do-down="${esc(cf.id)}">Confirm Down</button>
                    <button type="button" class="btn-sm secondary" data-svc-compose-cancel-down="1">Cancel</button>
                  </div>
                </div>`
              : ''
          }
        `;
      }
    } else if (sel.kind === 'container') {
      const c = state.containers.find((item) => item.id === sel.id);
      if (c) {
        const confirming = state.confirmDockerStopId === c.id;
        const hostPorts = parseDockerHostPorts(c.ports);
        bodyHtml = `
          <div class="svc-insp-summary">
            <span class="svc-state-dot ${c.running ? 'running' : 'stopped'}"></span>
            <strong class="svc-insp-name">${esc(c.name || c.id.slice(0, 12))}</strong>
            <span class="host-meta-tag">docker</span>
          </div>
          <div class="svc-insp-field"><label>Image</label><div class="svc-insp-code">${esc(c.image)}</div></div>
          <div class="svc-insp-field"><label>Status</label><div class="svc-insp-code">${esc(c.status)} · ID ${esc(c.id.slice(0, 12))}</div></div>
          ${c.composeDir ? `<div class="svc-insp-field"><label>Compose Project</label><div class="svc-insp-code">${esc(c.composeProject || 'compose')} · ${esc(c.composeDir)}</div></div>` : ''}
          <div class="svc-insp-field"><label>Published Ports</label>
            <div class="svc-insp-ports">
              ${hostPorts.map((hp) => `<button type="button" class="btn-sm secondary" data-svc-open-url="http://localhost:${hp}">:${hp} ${WB_ICONS.external}</button>`).join('') || `<span class="svc-muted">${esc(c.ports || 'None')}</span>`}
            </div>
          </div>
          <div class="svc-insp-actions">
            ${
              c.running
                ? `<button type="button" class="btn-sm primary" data-svc-docker-exec="${esc(c.id)}">${WB_ICONS.shell} Open Shell</button>
                   <button type="button" class="btn-sm secondary" data-svc-docker-logs="${esc(c.id)}">${WB_ICONS.logs} Tail Logs</button>
                   <button type="button" class="btn-sm secondary" data-svc-docker-act="restart" data-svc-docker-id="${esc(c.id)}">${WB_ICONS.restart} Restart</button>
                   <button type="button" class="btn-sm danger" data-svc-docker-ask-stop="${esc(c.id)}">${WB_ICONS.stop} Stop</button>`
                : `<button type="button" class="btn-sm primary" data-svc-docker-act="start" data-svc-docker-id="${esc(c.id)}">${WB_ICONS.play} Start</button>
                   <button type="button" class="btn-sm secondary" data-svc-docker-logs="${esc(c.id)}">${WB_ICONS.logs} View Logs</button>`
            }
          </div>
          ${
            confirming
              ? `<div class="svc-confirm" role="alert">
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
    } else if (sel.kind === 'port') {
      const p = state.ports.find((item) => `${item.port}:${item.pid}` === sel.id);
      if (p) {
        const canKill = !p.isSelf && Number.isInteger(p.pid) && p.pid > 1;
        const confirming = canKill && state.confirmKillPid === p.pid;
        const owner = ctx.taskNameForSlot(p.taskSlot);
        bodyHtml = `
          <div class="svc-insp-summary">
            <span class="svc-port-badge">:${esc(String(p.port))}</span>
            <strong class="svc-insp-name">${esc(p.command || 'unknown')}</strong>
            <span class="host-meta-tag">${esc(p.scope || 'local')}</span>
          </div>
          <div class="svc-insp-field"><label>Socket Binding</label><div class="svc-insp-code">${esc(p.address)}:${esc(String(p.port))} (LISTEN)</div></div>
          <div class="svc-insp-field"><label>Process</label><div class="svc-insp-code">${p.pid > 0 ? `PID ${p.pid} · ${esc(p.command)}` : esc(p.command || 'System process')}${p.user ? ` · user ${esc(p.user)}` : ''}</div></div>
          ${owner ? `<div class="svc-insp-field"><label>Owning Task</label><div class="svc-insp-ports"><button type="button" class="btn-sm secondary" data-svc-wb-select="task" data-svc-wb-id="${esc(p.taskSlot)}">${esc(owner)}</button></div></div>` : ''}
          <div class="svc-insp-actions">
            <button type="button" class="btn-sm primary" data-svc-open-url="${esc(p.url)}">${WB_ICONS.external} Open in Browser</button>
            <button type="button" class="btn-sm secondary" data-svc-copy-text="${esc(p.url)}">${WB_ICONS.copy} Copy URL</button>
            ${canKill ? `<button type="button" class="btn-sm danger" data-svc-ask-kill="${esc(String(p.pid))}">${WB_ICONS.kill} Terminate PID</button>` : ''}
          </div>
          ${
            confirming
              ? `<div class="svc-confirm" role="alert">
                  <span>Terminate "${esc(p.command)}" (PID ${esc(String(p.pid))}) on :${esc(String(p.port))}?</span>
                  <div class="svc-confirm-btns">
                    <button type="button" class="btn-sm danger" data-svc-kill-pid="${esc(String(p.pid))}" data-svc-kill-sig="SIGTERM">Terminate (SIGTERM)</button>
                    <button type="button" class="btn-sm secondary" data-svc-kill-pid="${esc(String(p.pid))}" data-svc-kill-sig="SIGKILL">Force Kill</button>
                    <button type="button" class="btn-sm secondary" data-svc-cancel-kill="1">Cancel</button>
                  </div>
                </div>`
              : ''
          }
        `;
      }
    }

    return `
      <aside class="svc-inspector" aria-label="Service Inspector">
        <div class="svc-insp-head">
          <span>Inspector</span>
          <button type="button" class="icon-btn" data-svc-wb-toggle-insp="0" title="Close Inspector">${WB_ICONS.close}</button>
        </div>
        <div class="svc-insp-body scroller">${bodyHtml || '<div class="svc-insp-empty">Item no longer active.</div>'}</div>
      </aside>
    `;
  }

  function selectedQuickActions(wb) {
    const sel = wb.selected;
    if (!sel) return { portUrl: '', portNum: 0, termKey: '' };
    const { state } = ctx;
    if (sel.kind === 'task') {
      const ports = ctx.taskPorts(sel.id);
      const run = state.runs.get(sel.id);
      return {
        portUrl: ports[0]?.url || '',
        portNum: ports[0]?.port || 0,
        termKey: run?.sessionId ? sel.id : '',
      };
    }
    if (sel.kind === 'port') {
      const p = state.ports.find((item) => `${item.port}:${item.pid}` === sel.id);
      const run = p?.taskSlot ? state.runs.get(p.taskSlot) : null;
      return {
        portUrl: p?.url || '',
        portNum: p?.port || 0,
        termKey: run?.sessionId ? p.taskSlot : '',
      };
    }
    if (sel.kind === 'container') {
      const c = state.containers.find((item) => item.id === sel.id);
      const hp = c ? parseDockerHostPorts(c.ports)[0] : 0;
      return {
        portUrl: hp ? `http://localhost:${hp}` : '',
        portNum: hp || 0,
        termKey: '',
      };
    }
    return { portUrl: '', portNum: 0, termKey: '' };
  }

  function renderWorkbenchBody(_tab, body) {
    const { state } = ctx;
    if (!state.loaded && !state.loading) {
      queueMicrotask(() => ctx.refresh({ silent: false }));
    }
    const wb = state.workbench;
    ensureSelection(wb);

    const prevScroll = body.querySelector('.svc-wb-scroll')?.scrollTop || 0;
    const prevFilter = body.querySelector('#svcWbFilter');
    const wasFocused = Boolean(prevFilter && body.ownerDocument?.activeElement === prevFilter);
    const selStart = wasFocused ? prevFilter.selectionStart : null;
    const selEnd = wasFocused ? prevFilter.selectionEnd : null;

    const runningTasks = [...state.runs.values()].filter((r) => r.running).length;
    const runningContainers = state.containers.filter((c) => c.running).length;
    const projPorts = state.ports.filter((p) => p.scope === 'project').length;
    const flutterRunning = ctx.taskEntries().some((e) => ctx.isFlutterRunTask(e.task) && ctx.isRunning(e.key));
    const canStartPinned = ctx.projectEntries().some(
      (e) => ctx.isPinned(e.ws, e.id) && (e.kind === 'task' ? !ctx.isRunning(e.key) : !ctx.composeContainers(e.cf).some((c) => c.running)),
    );

    const quick = wb.mode === 'map' ? selectedQuickActions(wb) : null;
    const ctxBarHtml =
      wb.mode === 'map' && wb.selected
        ? `<div class="svc-wb-ctx">
            <span class="svc-wb-ctx-title">${esc(wb.selected.kind.toUpperCase())}: ${esc(wb.selected.id.split(':').pop())}</span>
            <span class="svc-muted">${wb.isolate1Hop ? '1-hop neighborhood isolated' : 'Showing full runtime graph'}</span>
            <span class="svc-wb-ctx-acts">
              ${quick.portUrl ? `<button type="button" class="btn-sm secondary" data-svc-open-url="${esc(quick.portUrl)}">Open :${quick.portNum} ${WB_ICONS.external}</button>` : ''}
              ${quick.termKey ? `<button type="button" class="btn-sm secondary" data-svc-task-term="${esc(quick.termKey)}">${WB_ICONS.shell} Terminal</button>` : ''}
              <button type="button" class="btn-sm ${wb.isolate1Hop ? 'primary' : 'secondary'}" data-svc-map-isolate="1">${wb.isolate1Hop ? 'Show All Nodes' : 'Isolate 1-Hop'}</button>
              <button type="button" class="btn-sm secondary" data-svc-map-proj-only="${wb.projectOnlyMap ? '0' : '1'}">${wb.projectOnlyMap ? 'Project Only: On' : 'Project Only: Off'}</button>
            </span>
          </div>`
        : '';

    const stageHtml =
      wb.mode === 'map' ? renderMapMode(wb) : wb.mode === 'ports' ? renderPortsMode(wb) : wb.mode === 'stack' ? renderStackMode(wb) : renderRunningMode(wb);

    body.innerHTML = `
      <div class="svc-workbench ${wb.inspectorOpen ? 'has-inspector' : ''}">
        <div class="svc-wb-bar">
          <div class="ssh-wb-seg" role="tablist" aria-label="Services Workbench Mode">
            <button type="button" role="tab" aria-selected="${wb.mode === 'running'}" class="${wb.mode === 'running' ? 'is-active' : ''}" data-svc-wb-mode="running">Running</button>
            <button type="button" role="tab" aria-selected="${wb.mode === 'stack'}" class="${wb.mode === 'stack' ? 'is-active' : ''}" data-svc-wb-mode="stack">Stack</button>
            <button type="button" role="tab" aria-selected="${wb.mode === 'map'}" class="${wb.mode === 'map' ? 'is-active' : ''}" data-svc-wb-mode="map">Map</button>
            <button type="button" role="tab" aria-selected="${wb.mode === 'ports'}" class="${wb.mode === 'ports' ? 'is-active' : ''}" data-svc-wb-mode="ports">Ports</button>
          </div>
          ${
            wb.mode !== 'map'
              ? `<input type="text" id="svcWbFilter" class="svc-wb-search" value="${esc(wb.filter || '')}" placeholder="Filter stack, PID, or port..." aria-label="Filter Services Workbench" autocomplete="off" spellcheck="false" />`
              : `<span class="svc-wb-meta">${runningTasks} running · ${projPorts} project port(s) · ${runningContainers}/${state.containers.length} containers</span>`
          }
          <div class="svc-wb-actions">
            ${canStartPinned ? `<button type="button" class="btn-sm primary" data-svc-start-all="1">${WB_ICONS.runAll} Start Stack</button>` : ''}
            ${runningTasks ? `<button type="button" class="btn-sm danger" data-svc-stop-all="1">${WB_ICONS.stop} Stop All (${runningTasks})</button>` : ''}
            ${
              flutterRunning
                ? `<button type="button" class="btn-sm secondary" data-svc-flutter-all="r" title="Hot Reload all Flutter tasks">${WB_ICONS.hotReload} r</button>
                   <button type="button" class="btn-sm secondary" data-svc-flutter-all="R" title="Hot Restart all Flutter tasks">${WB_ICONS.hotRestart} R</button>`
                : ''
            }
            <button type="button" class="icon-btn" id="btnSvcWbRefresh" title="Refresh Services">${WB_ICONS.refresh}</button>
            <button type="button" class="btn-sm ${wb.inspectorOpen ? 'primary' : 'secondary'}" data-svc-wb-toggle-insp="${wb.inspectorOpen ? '0' : '1'}">${WB_ICONS.info} Inspector</button>
          </div>
        </div>
        ${ctxBarHtml}
        <div class="svc-wb-main">
          <div class="svc-wb-stage">${stageHtml}</div>
          ${renderInspector(wb)}
        </div>
      </div>
    `;

    const nextScroll = body.querySelector('.svc-wb-scroll');
    if (nextScroll && prevScroll > 0) nextScroll.scrollTop = prevScroll;

    const filterInput = body.querySelector('#svcWbFilter');
    if (filterInput) {
      if (wasFocused) {
        filterInput.focus();
        if (typeof selStart === 'number' && typeof selEnd === 'number') {
          try {
            filterInput.setSelectionRange(selStart, selEnd);
          } catch {}
        }
      }
      filterInput.oninput = () => {
        wb.filter = filterInput.value;
        renderWorkbenchBody(_tab, body);
      };
    }

    const stage = body.querySelector('#svcMapStage');
    const viewport = body.querySelector('#svcMapViewport');
    const applyFitToStage = () => {
      if (!stage || !viewport) return;
      const gw = Number(stage.dataset?.graphW || 0);
      const gh = Number(stage.dataset?.graphH || 0);
      const sw = stage.clientWidth || 0;
      const sh = stage.clientHeight || 0;
      if (gw > 0 && gh > 0 && sw > 80 && sh > 80) {
        const fit = Math.max(0.62, Math.min(1, Number(Math.min((sw - 20) / gw, (sh - 44) / gh).toFixed(2))));
        wb.mapZoom = fit;
        wb.mapPanX = Math.max(10, Math.round((sw - gw * fit) / 2));
        wb.mapPanY = 12;
        viewport.style.transform = `translate(${wb.mapPanX}px,${wb.mapPanY}px) scale(${wb.mapZoom})`;
        const pctEl = body.querySelector('.db-erd-hud-btn.is-pct');
        if (pctEl) pctEl.textContent = `${Math.round(wb.mapZoom * 100)}%`;
      }
    };
    if (stage && viewport) {
      if (!wb.mapUserScaled) applyFitToStage();
      const applyTransform = () => {
        viewport.style.transform = `translate(${wb.mapPanX || 0}px,${wb.mapPanY || 0}px) scale(${wb.mapZoom || 1})`;
      };
      const endDrag = () => {
        if (!mapDrag) return;
        mapDrag = null;
        stage.classList.remove('is-dragging');
        window.removeEventListener('blur', endDrag);
      };
      stage.onpointerdown = (e) => {
        if (e.button !== 0 || e.target.closest('[data-svc-wb-select], button')) return;
        mapDrag = { x: e.clientX, y: e.clientY, px: wb.mapPanX || 0, py: wb.mapPanY || 0, moved: false };
        stage.classList.add('is-dragging');
        window.addEventListener('blur', endDrag);
        stage.setPointerCapture?.(e.pointerId);
      };
      stage.onpointermove = (e) => {
        if (!mapDrag) return;
        if (e.buttons !== undefined && !(e.buttons & 1)) return endDrag();
        const dx = e.clientX - mapDrag.x;
        const dy = e.clientY - mapDrag.y;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) mapDrag.moved = true;
        wb.mapPanX = mapDrag.px + dx;
        wb.mapPanY = mapDrag.py + dy;
        wb.mapUserScaled = true;
        applyTransform();
      };
      stage.onpointerup = endDrag;
      stage.onpointercancel = endDrag;
      stage.onlostpointercapture = endDrag;
      stage.onwheel = (e) => {
        wb.mapUserScaled = true;
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          wb.mapZoom = Math.max(0.55, Math.min(1.6, Number(((wb.mapZoom || 1) + (e.deltaY < 0 ? 0.08 : -0.08)).toFixed(2))));
          const pctEl = body.querySelector('.db-erd-hud-btn.is-pct');
          if (pctEl) pctEl.textContent = `${Math.round(wb.mapZoom * 100)}%`;
          applyTransform();
        } else {
          wb.mapPanX = (wb.mapPanX || 0) - e.deltaX;
          wb.mapPanY = (wb.mapPanY || 0) - e.deltaY;
          applyTransform();
        }
      };
    }

    body.onclick = (e) => {
      const modeBtn = e.target.closest('[data-svc-wb-mode]');
      if (modeBtn) {
        wb.mode = modeBtn.dataset.svcWbMode;
        ctx.rerenderWorkbench?.();
        return;
      }
      if (e.target.closest('#btnSvcWbRefresh')) {
        ctx.refresh({ silent: false });
        return;
      }
      const inspBtn = e.target.closest('[data-svc-wb-toggle-insp]');
      if (inspBtn) {
        wb.inspectorOpen = inspBtn.dataset.svcWbToggleInsp === '1';
        renderWorkbenchBody(_tab, body);
        return;
      }
      const foldBtn = e.target.closest('[data-svc-wb-fold]');
      if (foldBtn) {
        const k = foldBtn.dataset.svcWbFold;
        if (state.collapsed.has(k)) state.collapsed.delete(k);
        else state.collapsed.add(k);
        renderWorkbenchBody(_tab, body);
        return;
      }
      const isoBtn = e.target.closest('[data-svc-map-isolate]');
      if (isoBtn) {
        wb.isolate1Hop = !wb.isolate1Hop;
        renderWorkbenchBody(_tab, body);
        return;
      }
      const projBtn = e.target.closest('[data-svc-map-proj-only]');
      if (projBtn) {
        wb.projectOnlyMap = projBtn.dataset.svcMapProjOnly === '1';
        renderWorkbenchBody(_tab, body);
        return;
      }
      const zoomBtn = e.target.closest('[data-svc-map-zoom]');
      if (zoomBtn) {
        wb.mapUserScaled = true;
        wb.mapZoom = Math.max(0.55, Math.min(1.6, Number(((wb.mapZoom || 1) + Number(zoomBtn.dataset.svcMapZoom)).toFixed(2))));
        renderWorkbenchBody(_tab, body);
        return;
      }
      if (e.target.closest('[data-svc-map-fit]')) {
        wb.mapUserScaled = false;
        applyFitToStage();
        return;
      }
      const copyBtn = e.target.closest('[data-svc-copy-text]');
      if (copyBtn) {
        ctx.copyText?.(copyBtn.dataset.svcCopyText);
        return;
      }
      const wbAskKill = e.target.closest('[data-svc-wb-ask-kill]');
      if (wbAskKill) {
        const pid = Number(wbAskKill.dataset.svcWbAskKill);
        state.confirmKillPid = pid;
        wb.inspectorOpen = true;
        const p = state.ports.find((item) => item.pid === pid);
        if (p) wb.selected = { kind: 'port', id: `${p.port}:${p.pid}` };
        renderWorkbenchBody(_tab, body);
        return;
      }
      if (ctx.handleActionClick(e)) return;
      const selEl = e.target.closest('[data-svc-wb-select]');
      if (selEl) {
        const kind = selEl.dataset.svcWbSelect;
        const id = selEl.dataset.svcWbId;
        if (wb.mode === 'map' && isSelected(wb, kind, id)) {
          wb.isolate1Hop = !wb.isolate1Hop;
        } else {
          wb.selected = { kind, id };
          wb.inspectorOpen = true;
          if (wb.mode === 'map') wb.isolate1Hop = true;
        }
        renderWorkbenchBody(_tab, body);
      }
    };
  }

  return { renderWorkbenchBody };
}
