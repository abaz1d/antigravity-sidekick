import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { esc } from '../highlight.mjs';
import { SK_SCROLLBAR_SIZE } from './scrollbar_size.mjs';
import { resolveXtermTheme } from './settings_view.mjs';
import {
  buildTerminalContextMenuItems,
  copyFromTerminal,
  createTerminalFindController,
  isTerminalCopyShortcut,
  isTerminalFindShortcut,
} from './terminal_copy.mjs';
import { ci } from './codicons.mjs';
import { VSCODE_EDITOR_FONT } from './monaco_host.mjs';
import { attachShellIntegration } from './terminal_shell_integration.mjs';
import { wireSashDrag } from './sash_drag.mjs';
import { createPanelVisibilitySync } from './motion.mjs';
import {
  SIDEBAR_DEFAULT_WIDTH,
  clampSidebarWidth,
  equalWeights,
  loadSidebarWidth,
  loadSplitWeights,
  normalizeWeights,
  resizeAdjacent,
  saveSidebarWidth,
  saveSplitWeights,
  toWeights,
} from './terminal_resize.mjs';

const TERM_ICONS = {
  prompt: ci('terminal'),
  split: ci('split-horizontal'),
  trash: ci('trash'),
};

const IS_MAC = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '');

/** xterm options VS Code / Antigravity IDE use for the integrated terminal (terminal.integrated.* defaults). */
export function vscodeXtermOptions(settings = {}, { mac = IS_MAC } = {}) {
  return {
    allowProposedApi: true,
    fontFamily: VSCODE_EDITOR_FONT, // terminal.integrated.fontFamily falls back to editor.fontFamily
    fontSize: Number(settings.terminalFontSize) || (mac ? 12 : 14),
    fontWeight: 'normal',
    fontWeightBold: 'bold',
    lineHeight: 1,
    letterSpacing: 0,
    overviewRuler: { width: SK_SCROLLBAR_SIZE }, // xterm's scrollbar thickness (FitAddon also reads it)
    cursorBlink: Boolean(settings.terminalCursorBlink),
    cursorStyle: 'block',
    cursorInactiveStyle: 'outline',
    cursorWidth: 1,
    drawBoldTextInBrightColors: true,
    minimumContrastRatio: 4.5,
    tabStopWidth: 8,
    scrollback: 3000,
    scrollSensitivity: 1,
    fastScrollSensitivity: 5,
    macOptionIsMeta: false,
    macOptionClickForcesSelection: false,
    rightClickSelectsWord: mac,
    wordSeparator: " ()[]{}',\"`\u2500\u2018\u2019\u201C\u201D|",
  };
}

/** VS Code's tab label for a terminal in a split group: "┌", "├", "└" before the icon. */
export function splitPrefix(index, length) {
  if (length < 2) return '';
  if (index === 0) return '┌';
  return index === length - 1 ? '└' : '├';
}

const IDLE_SHELL_NAMES = new Set([
  'zsh', 'bash', 'sh', 'fish', 'nu', 'pwsh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'login',
]);

/** True when a live terminal session is actively running a command (via OSC 633 or non-shell foreground process). */
export function isTerminalCommandRunning(session) {
  if (!session || session.alive === false) return false;
  if (session.commandRunning) return true;
  const proc = String(session.processTitle || '').trim().toLowerCase();
  if (!proc) return false;
  return !IDLE_SHELL_NAMES.has(proc);
}

export function terminalRunningTitle(session) {
  if (!isTerminalCommandRunning(session)) return '';
  if (session.runningCommand) return `Running: ${session.runningCommand}`;
  if (session.processTitle && !IDLE_SHELL_NAMES.has(String(session.processTitle).trim().toLowerCase())) {
    return `Running: ${session.processTitle}`;
  }
  return 'Command running';
}

function runningIndicatorHtml(session) {
  const tip = terminalRunningTitle(session);
  if (!tip) return '';
  return `<span class="term-running-dot" title="${esc(tip)}" aria-label="${esc(tip)}"></span>`;
}

/** The tab title VS Code shows: custom agent/task title if set, else foreground process ("node", "vim"), else shell name. */
export function terminalLabel(session) {
  if (session?.customTitle && session?.title) return session.title;
  return session?.processTitle || session?.title || 'zsh';
}

/**
 * VS Code's terminal keybindings on top of xterm's own: clear (⌘K, mac only), scroll to previous / next
 * command (⌘↑ / ⌘↓, Ctrl+↑ / Ctrl+↓ elsewhere) and split (⌘\\, Ctrl+Shift+5 elsewhere).
 */
export function terminalKeybindingFor(ev, mac = IS_MAC) {
  if (!ev || ev.altKey) return null;
  const key = String(ev.key || '').toLowerCase();
  if (mac) {
    if (!ev.metaKey || ev.ctrlKey || ev.shiftKey) return null;
    if (key === 'k') return 'clear';
    if (key === 'arrowup') return 'prevCommand';
    if (key === 'arrowdown') return 'nextCommand';
    if (key === '\\') return 'split';
    return null;
  }
  if (!ev.ctrlKey || ev.metaKey) return null;
  if (!ev.shiftKey && key === 'arrowup') return 'prevCommand';
  if (!ev.shiftKey && key === 'arrowdown') return 'nextCommand';
  if (ev.shiftKey && (key === '%' || ev.code === 'Digit5')) return 'split';
  return null;
}

function currentXtermTheme(themeId) {
  // overviewRuler.width (see vscodeXtermOptions) sizes xterm's scrollbar; its separator line is not wanted
  return { ...resolveXtermTheme(themeId, document.documentElement.dataset.theme), overviewRulerBorder: 'rgba(0, 0, 0, 0)' };
}

function shortPathName(p) {
  if (!p) return '';
  const clean = String(p).replace(/\/+$/, '');
  return clean.split('/').pop() || clean;
}

function normPath(p) {
  return p ? String(p).replace(/\/+$/, '') : '';
}

function parentDir(p) {
  const idx = p.lastIndexOf('/');
  return idx > 0 ? p.slice(0, idx) : '';
}

function computeMultiRootContainer(roots) {
  if (!Array.isArray(roots) || roots.length < 2) return '';
  const firstParent = parentDir(roots[0]);
  if (!firstParent || firstParent.split('/').filter(Boolean).length < 2) return '';
  return roots.every((r) => parentDir(r) === firstParent) ? firstParent : '';
}

function sessionMatchesWorkspaces(session, workspaces) {
  const targets = [...new Set((Array.isArray(workspaces) ? workspaces : []).map(normPath).filter(Boolean))];
  if (targets.length === 0) return false;
  const explicitRoots = [
    session.projectRoot,
    ...(Array.isArray(session.projectRoots) ? session.projectRoots : []),
  ]
    .map(normPath)
    .filter(Boolean);
  const sessRoots = [...new Set(explicitRoots.length > 0 ? explicitRoots : [normPath(session.cwd)].filter(Boolean))];
  for (const sr of sessRoots) {
    for (const tr of targets) {
      if (sr === tr) return true;
    }
  }
  const targetContainer = computeMultiRootContainer(targets);
  const sessContainer = session.containerKey || computeMultiRootContainer(sessRoots);
  return Boolean(targetContainer && sessContainer && targetContainer === sessContainer);
}

function sessionMatchesEvent(ev, workspaces) {
  if (sessionMatchesWorkspaces(ev, workspaces)) return true;
  const targets = [...new Set((Array.isArray(workspaces) ? workspaces : []).map(normPath).filter(Boolean))];
  const cwd = normPath(ev?.cwd);
  if (!cwd || targets.length === 0) return false;
  return targets.some((tr) => cwd === tr || cwd.startsWith(`${tr}/`));
}

function isSessionNotFoundError(err) {
  return /terminal session not found/i.test(String(err?.message || err || ''));
}

function isSessionClosedError(err) {
  return /terminal session was closed/i.test(String(err?.message || err || ''));
}

export function createTerminalController({
  callTool,
  getWorkspace,
  getWorkspaces,
  getDefaultTerminalCwd,
  getSettings,
  showToast,
  onStateChange,
  openContextMenu,
  openExternalUrl,
  openTerminalSettings,
  openTerminalMonitor,
  onApprovals,
  onRevealTerminal,
}) {
  const $ = (id) => document.getElementById(id);
  const activeWsList = () => {
    const raw = typeof getWorkspaces === 'function' ? getWorkspaces() : [];
    const list = (Array.isArray(raw) ? raw : []).map(normPath).filter(Boolean);
    if (list.length > 0) return list;
    const single = normPath(getWorkspace?.());
    return single ? [single] : [];
  };

  let nextGroupSeq = 1;
  const termState = {
    open: false,
    maximized: false,
    sidebarVisible: true,
    sidebarWidth: loadSidebarWidth(),
    height: 260,
    width: 340,
    groups: [], // [{ id, panes: [session, ...] }]
    activeGroupId: null,
    activeSessionId: null,
    opening: false,
  };

  function isRightDocked() {
    return (
      document.documentElement?.dataset?.terminalDock === 'right' &&
      window.innerWidth >= 640 &&
      !$('app')?.classList?.contains('is-narrow')
    );
  }

  let resizeObserver = null;
  let fitFrame = null;
  let syncingServer = false;
  let pendingRestoreLayout = null;
  let restoringLayout = false;
  let queuedRemoteSync = null;
  let shellProfiles = [];
  let controlWs = null;
  let controlWsUrl = null;
  let controlWsConnected = false;
  let lastAgentEventSeq = 0;
  let agentEventQueue = Promise.resolve();
  let openingCount = 0;
  const beginOpening = () => {
    openingCount++;
    termState.opening = true;
  };
  const endOpening = () => {
    openingCount = Math.max(0, openingCount - 1);
    termState.opening = openingCount > 0;
  };
  let listMenuOpen = false;
  let listMenuToken = 0;
  let closeActiveListMenu = null;

  function closeListMenu() {
    listMenuToken++;
    listMenuOpen = false;
    const close = closeActiveListMenu;
    closeActiveListMenu = null;
    close?.();
  }

  function openListMenu(btn) {
    if (!openContextMenu || !btn) return;
    const token = ++listMenuToken;
    listMenuOpen = true;
    closeActiveListMenu = openContextMenu(btn, termListMenuItems(), {
      onClose: () => {
        if (listMenuToken !== token) return;
        listMenuOpen = false;
        closeActiveListMenu = null;
      },
    });
  }

  const findCtrl = createTerminalFindController({
    getContainer: () => $('termViewport'),
    getActiveTerm: () => findSessionAndGroup(termState.activeSessionId)?.session?.xterm || null,
    focusActiveTerm: () => findSessionAndGroup(termState.activeSessionId)?.session?.xterm?.focus(),
  });

  let warnedOldServer = false;

  function allSessions() {
    const out = [];
    for (const g of termState.groups) {
      for (const s of g.panes) out.push(s);
    }
    return out;
  }

  function findGroup(groupId) {
    return termState.groups.find((g) => g.id === groupId) || null;
  }

  function findSessionAndGroup(sessionId) {
    for (const g of termState.groups) {
      const idx = g.panes.findIndex((s) => s.id === sessionId);
      if (idx !== -1) return { group: g, session: g.panes[idx], idx };
    }
    return null;
  }

  function notifyChange() {
    if (restoringLayout || termState.opening) return;
    const all = allSessions();
    onStateChange?.({
      open: termState.open,
      count: all.length,
      liveCount: all.filter((s) => s.alive).length,
      groups: termState.groups.length,
    });
  }

  function getLayout() {
    const groups = [];
    let remaining = 6;
    for (const g of termState.groups) {
      if (groups.length >= 4 || remaining <= 0) break;
      const panes = [];
      for (const p of g.panes) {
        if (remaining <= 0) break;
        if (p.kind !== 'local' || !p.cwd) continue;
        panes.push({
          kind: 'local',
          cwd: p.cwd,
          ...(p.alive && p.id ? { sessionId: p.id } : {}),
          ...(p.projectRoot ? { projectRoot: p.projectRoot } : {}),
          ...(p.title ? { title: p.title } : {}),
        });
        remaining--;
      }
      if (panes.length > 0) groups.push({ panes });
    }
    if (groups.length === 0 && pendingRestoreLayout?.groups?.length) {
      return {
        ...pendingRestoreLayout,
        sidebarVisible: termState.sidebarVisible,
        maximized: termState.maximized,
      };
    }
    const localGroups = termState.groups.filter((g) => g.panes.some((p) => p.kind === 'local' && p.cwd));
    const idx = localGroups.findIndex((g) => g.id === termState.activeGroupId);
    return {
      groups,
      activeGroupIdx: idx >= 0 ? idx : 0,
      activeSessionId: termState.activeSessionId || null,
      sidebarVisible: termState.sidebarVisible,
      maximized: termState.maximized,
    };
  }

  // ---- Resizing: split terminals (border between panes) ----------------------------------------------

  /** Content width of a pane: flex shares only the space left after padding and border, so weights follow that. */
  function paneContentWidth(session) {
    const el = session.paneEl;
    let frame = 0;
    try {
      const cs = getComputedStyle(el);
      for (const k of ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth']) frame += parseFloat(cs[k]) || 0;
    } catch {
      // no layout engine (tests): treat as 0
    }
    return Math.max(0, (el.offsetWidth || 0) - frame);
  }

  /** The proportions of a split group: its own, else the last ones used for that many terminals, else equal. */
  function groupWeights(group) {
    const n = group.panes.length;
    if (n < 2) return null;
    if (!normalizeWeights(group.weights, n)) group.weights = loadSplitWeights(n) || equalWeights(n);
    return group.weights;
  }

  function applyGroupWeights(group) {
    const weights = groupWeights(group);
    group.panes.forEach((s, i) => {
      s.paneEl.style.flex = weights ? `${weights[i]} 1 0` : '';
    });
  }

  function wirePaneSash(sash, sessionId) {
    let drag = null;
    wireSashDrag(sash, {
      start: (e) => {
        const found = findSessionAndGroup(sessionId);
        if (!found || found.idx < 1) return;
        drag = { group: found.group, index: found.idx - 1, startX: e.clientX, widths: found.group.panes.map(paneContentWidth) };
      },
      move: (e) => {
        if (!drag) return;
        const weights = toWeights(resizeAdjacent(drag.widths, drag.index, e.clientX - drag.startX));
        if (!weights) return;
        drag.group.weights = weights;
        applyGroupWeights(drag.group);
        scheduleFitActive();
      },
      end: () => {
        if (drag) saveSplitWeights(drag.group.panes.length, drag.group.weights);
        drag = null;
        scheduleFitActive({ focus: true });
      },
    });
    sash.ondblclick = () => {
      const found = findSessionAndGroup(sessionId);
      if (!found) return;
      found.group.weights = equalWeights(found.group.panes.length);
      applyGroupWeights(found.group);
      saveSplitWeights(found.group.panes.length, found.group.weights);
      scheduleFitActive({ focus: true });
    };
  }

  /** The draggable border sits inside the left edge of every pane after the first, so it moves with the layout. */
  function syncPaneSash(session, wanted) {
    const el = session.paneEl;
    const existing = [...el.children].find((c) => c.classList?.contains('term-pane-sash'));
    if (!wanted) {
      existing?.remove();
      return;
    }
    if (existing) return;
    const sash = document.createElement('div');
    sash.className = 'term-pane-sash';
    sash.setAttribute('role', 'separator');
    sash.setAttribute('aria-orientation', 'vertical');
    sash.title = 'Drag to resize · double-click to reset';
    wirePaneSash(sash, session.id);
    el.appendChild(sash);
  }

  const drawerVisibility = createPanelVisibilitySync({ hideMode: 'hidden', timeoutMs: 150 });

  function renderDrawerChrome() {
    const drawer = $('terminalDrawer');
    const sash = $('termSash');
    const sidebarEl = $('termSidebar');
    const compactEl = $('termCompactTabs');
    const badgeEl = $('termTransportBadge');
    const viewport = $('termViewport');
    if (!drawer || !viewport) return;

    const rightDock = isRightDocked();
    drawerVisibility.sync(drawer, !termState.open);
    if (sash) {
      sash.hidden = !termState.open || termState.maximized;
      sash.setAttribute('aria-orientation', rightDock ? 'vertical' : 'horizontal');
    }
    drawer.classList.toggle('maximized', termState.maximized);
    drawer.classList.toggle('sidebar-hidden', !termState.sidebarVisible);
    drawer.style.setProperty('--sk-term-sidebar-w', `${termState.sidebarWidth}px`);
    if (!termState.maximized) {
      if (rightDock) {
        drawer.style.height = '';
        drawer.style.width = `${termState.width}px`;
      } else {
        drawer.style.width = '';
        drawer.style.height = `${termState.height}px`;
      }
    }

    const maxBtn = $('btnTermMax');
    if (maxBtn) {
      maxBtn.title = termState.maximized ? 'Restore Panel Size' : 'Maximize Panel Size';
      maxBtn.classList.toggle('active', termState.maximized);
      const maxIcon = maxBtn.querySelector('.codicon');
      if (maxIcon) {
        maxIcon.classList.toggle('codicon-screen-full', !termState.maximized);
        maxIcon.classList.toggle('codicon-screen-normal', termState.maximized);
      }
    }
    const listToggleBtn = $('btnTermListToggle');
    if (listToggleBtn) {
      listToggleBtn.classList.toggle('active', termState.sidebarVisible);
    }

    const activeGroup = findGroup(termState.activeGroupId);
    const activePair = findSessionAndGroup(termState.activeSessionId);
    const activeSession = activePair?.session || activeGroup?.panes[0] || null;

    const killBtn = $('btnTermKill');
    if (killBtn) killBtn.disabled = !activeSession;
    const copyBtn = $('btnTermCopy');
    if (copyBtn) copyBtn.disabled = !activeSession;

    if (badgeEl) {
      badgeEl.textContent = activeSession
        ? activeSession.transport === 'ws'
          ? 'WS'
          : activeSession.transport === 'ipc'
            ? 'IPC'
            : 'connecting'
        : '';
      badgeEl.title = activeSession?.transport === 'ws'
        ? 'Connected via local WebSocket'
        : activeSession?.transport === 'ipc'
          ? 'Connected via MCP IPC fallback'
          : 'Connecting terminal transport';
    }

    // Update visible split panes in viewport without detaching xterm DOM nodes
    const isSplit = Boolean(activeGroup && activeGroup.panes.length > 1);
    viewport.classList.toggle('is-split', isSplit);
    const mountedPaneEls = new Set();
    for (const g of termState.groups) {
      const showGroup = g.id === termState.activeGroupId;
      const weights = showGroup ? groupWeights(g) : null;
      for (let i = 0; i < g.panes.length; i++) {
        const s = g.panes[i];
        mountedPaneEls.add(s.paneEl);
        s.paneEl.classList.toggle('visible', showGroup);
        s.paneEl.classList.toggle('has-left-border', showGroup && i > 0);
        s.paneEl.classList.toggle('focused', s.id === termState.activeSessionId);
        s.paneEl.style.order = String(i);
        s.paneEl.style.flex = weights ? `${weights[i]} 1 0` : '';
        syncPaneSash(s, showGroup && i > 0);
      }
    }
    for (const child of [...viewport.children]) {
      if (child.classList?.contains('term-pane') && !mountedPaneEls.has(child)) {
        child.remove();
      }
    }

    // Render VS Code / Antigravity right-side terminal tree (groups + split connectors)
    if (sidebarEl && (termState.open || !sidebarEl.hasChildNodes())) {
      const rows = [];
      for (const g of termState.groups) {
        const splitLen = g.panes.length;
        for (let i = 0; i < splitLen; i++) {
          const s = g.panes[i];
          const isActive = s.id === termState.activeSessionId;
          const prefix = splitPrefix(i, splitLen);
          const label = terminalLabel(s);
          const runningTip = terminalRunningTitle(s);
          const statusTitle = s.alive ? (runningTip ? `\n${runningTip}` : '') : ` (Exited ${s.exitCode ?? 0})`;
          rows.push(`
            <div class="term-tree-row ${isActive ? 'active' : ''} ${s.alive ? '' : 'exited'} ${runningTip ? 'is-running' : ''}"
              role="button" tabindex="0"
              data-term-select="${esc(s.id)}"
              title="${esc(label)}${s.cwd ? `\n${esc(s.cwd)}` : ''}${statusTitle}">
              ${prefix ? `<span class="term-tree-prefix" aria-hidden="true">${prefix}</span>` : ''}
              <span class="term-tree-icon">${TERM_ICONS.prompt}</span>
              ${
                termState.renamingId === s.id
                  ? `<input type="text" class="term-rename-input" data-term-rename="${esc(s.id)}" value="${esc(termState.renameValue)}" maxlength="60" aria-label="Terminal name" spellcheck="false" />`
                  : `<span class="term-tree-title">${esc(label)}</span>`
              }
              ${runningIndicatorHtml(s)}
              ${agentBadge(s)}
              ${s.subLabel ? `<span class="term-tree-sub">${esc(s.subLabel)}</span>` : ''}
              <span class="row-actions">
                <button type="button" class="row-action-btn" data-term-split-id="${esc(s.id)}" title="Split Terminal (${IS_MAC ? '⌘\\' : 'Ctrl+Shift+5'})" aria-label="Split ${esc(label)}">${TERM_ICONS.split}</button>
                <button type="button" class="row-action-btn" data-term-close="${esc(s.id)}" title="Kill Terminal" aria-label="Kill ${esc(label)}">${TERM_ICONS.trash}</button>
              </span>
            </div>
          `);
        }
      }
      // Keep the rows while a name is being typed, so output or title events don't eat the input
      if (!(termState.renamingId && sidebarEl.querySelector('[data-term-rename]'))) {
        sidebarEl.innerHTML = rows.join('');
        bindRenameInput(sidebarEl);
      }
    }

    // Narrow viewports / collapsed sidebar: one dropdown button for the active terminal
    const total = allSessions().length;
    if (compactEl && (termState.open || !compactEl.hasChildNodes())) {
      const activeSession = findSessionAndGroup(termState.activeSessionId)?.session || null;
      const label = activeSession ? terminalLabel(activeSession) : 'Terminal';
      compactEl.innerHTML = total
        ? `
          <button type="button" class="term-compact-tab term-list-dropdown active" data-term-list-toggle aria-haspopup="menu" title="Show all terminals (${total})">
            <span class="term-list-label">${esc(label)}</span>
            ${runningIndicatorHtml(activeSession)}
            ${agentBadge(activeSession)}
            <span class="codicon codicon-chevron-down" aria-hidden="true"></span>
          </button>
        `
        : '';
      if (listMenuOpen) {
        const toggleBtn = termState.open && total > 0 ? compactEl.querySelector('[data-term-list-toggle]') : null;
        if (toggleBtn) openListMenu(toggleBtn);
        else closeListMenu();
      }
    } else if (listMenuOpen && (!termState.open || total === 0)) {
      closeListMenu();
    }

    // Manage honest empty state when drawer has no sessions
    let emptyEl = viewport.querySelector('.term-empty');
    if (termState.groups.length === 0) {
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.className = 'term-empty';
        emptyEl.innerHTML = `
          <div>${termState.opening ? 'Starting terminal session…' : 'No active terminal sessions.'}</div>
          ${
            termState.opening
              ? ''
              : '<button type="button" class="btn-sm primary" id="btnTermEmptyNew">New Local Terminal</button>'
          }
        `;
        viewport.appendChild(emptyEl);
        const btn = emptyEl.querySelector('#btnTermEmptyNew');
        if (btn) btn.onclick = () => { if (!termState.opening) openTerminal({ kind: 'local' }); };
      } else if (termState.opening) {
        emptyEl.innerHTML = '<div>Starting terminal session…</div>';
      }
    } else if (emptyEl) {
      emptyEl.remove();
    }

    notifyChange();
  }

  function scheduleFitActive({ focus = false } = {}) {
    cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(() => {
      if (!termState.open) return;
      const activeGroup = findGroup(termState.activeGroupId);
      if (!activeGroup) return;
      for (const s of activeGroup.panes) {
        try {
          s.fit.fit();
          sendResize(s, s.xterm.cols, s.xterm.rows);
        } catch {
          // Ignore fit error when container has 0 dimensions
        }
      }
      if (focus) {
        const focused = findSessionAndGroup(termState.activeSessionId)?.session;
        if (!termState.renamingId && !listMenuOpen) focused?.xterm.focus(); // never steal focus from the rename input or open dropdown
      }
    });
  }

  function sendResize(session, cols, rows) {
    if (!session.alive || !cols || !rows) return;
    if (session.ws && session.ws.readyState === WebSocket.OPEN) {
      try {
        session.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
        return;
      } catch {
        // Fall through to IPC resize
      }
    }
    if (session.transport === 'ipc') {
      callTool('sidekick_term_io', {
        action: 'resize',
        sessionId: session.id,
        cols,
        rows,
      }).catch((err) => {
        if (isSessionClosedError(err)) { session.closedElsewhere = true; detachClientPane(session.id); return; }
        if (isSessionNotFoundError(err)) recoverMissingSession(session);
      });
    }
  }

  function flushIpcInput(session) {
    session.flushTimer = null;
    if (session.recovering) return;
    if (!session.pendingInput || !session.alive) {
      session.pendingInput = '';
      return;
    }
    const payload = session.pendingInput;
    session.pendingInput = '';
    callTool('sidekick_term_io', {
      action: 'write',
      sessionId: session.id,
      data: payload,
    }).catch((err) => {
      if (isSessionClosedError(err)) { session.closedElsewhere = true; detachClientPane(session.id); return; }
      if (isSessionNotFoundError(err)) {
        recoverMissingSession(session, { pendingInput: payload });
        return;
      }
      showToast(`Terminal input failed: ${err.message}`);
    });
  }

  function writeToSession(session, data) {
    if (!session || !session.alive) return false;
    if (!session.recovering && session.ws && session.ws.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify({ type: 'input', data }));
      return true;
    }
    session.pendingInput += data;
    if (!session.recovering && !session.flushTimer) {
      session.flushTimer = setTimeout(() => flushIpcInput(session), 25);
    }
    return true;
  }

  function setProcessTitle(session, title) {
    if (session.kind !== 'local' || !title || title === session.processTitle) return;
    session.processTitle = String(title);
    renderDrawerChrome();
  }

  async function copyPlainText(text, label = 'Copied to clipboard') {
    try {
      await navigator.clipboard.writeText(String(text ?? ''));
      showToast(label, 'success');
    } catch {
      showToast('Copy failed', 'error');
    }
  }

  /** VS Code's terminal keybindings on top of xterm's own (mac: ⌘K clear, ⌘↑/⌘↓ commands, ⌘\\ split). */
  function terminalKeybinding(ev) {
    return terminalKeybindingFor(ev, IS_MAC);
  }

  function runTerminalAction(action, session = findSessionAndGroup(termState.activeSessionId)?.session) {
    if (!session) return;
    if (action === 'clear') {
      session.xterm.clear();
      session.si?.refresh();
    } else if (action === 'prevCommand') {
      if (!session.si?.scrollToCommand(-1)) session.xterm.scrollLines(-1);
    } else if (action === 'nextCommand') {
      if (!session.si?.scrollToCommand(1)) session.xterm.scrollLines(1);
    } else if (action === 'split') {
      if (termState.opening) return;
      const pair = findSessionAndGroup(session.id);
      openTerminal({ kind: 'local', split: true, targetGroupId: pair?.group.id || termState.activeGroupId });
    }
  }

  function startIpcPolling(session) {
    if (session.disposed || session.pollTimer || session.recovering) return;
    session.transport = 'ipc';
    renderDrawerChrome();

    if (session.pendingInput && !session.flushTimer) {
      flushIpcInput(session);
    }

    let idleTicks = 0;
    const pollOnce = async () => {
      if (session.disposed || session.transport !== 'ipc' || session.recovering) return;
      try {
        const res = await callTool('sidekick_term_io', {
          action: 'poll',
          sessionId: session.id,
          cursor: session.cursor,
        });
        if (session.disposed) return;
        if (typeof res.cursor === 'number') session.cursor = res.cursor;
        if (res.processTitle) setProcessTitle(session, res.processTitle);
        if (res.data) {
          session.xterm.write(res.data);
          idleTicks = 0;
        } else {
          idleTicks = Math.min(idleTicks + 1, 10);
        }
        if (res.alive === false && session.alive) {
          markSessionExited(session, res.exitCode ?? 0);
          return;
        }
      } catch (err) {
        if (isSessionClosedError(err)) { session.pollTimer = null; session.closedElsewhere = true; detachClientPane(session.id); return; }
        if (isSessionNotFoundError(err)) {
          session.pollTimer = null;
          recoverMissingSession(session);
          return;
        }
        idleTicks = Math.min(idleTicks + 2, 10);
      }
      if (!session.disposed && session.alive && session.transport === 'ipc' && !session.recovering) {
        const delay = idleTicks < 3 ? 90 : idleTicks < 6 ? 220 : 450;
        session.pollTimer = setTimeout(pollOnce, delay);
      }
    };
    session.pollTimer = setTimeout(pollOnce, 40);
  }

  function markSessionExited(session, exitCode) {
    if (!session.alive) return;
    session.alive = false;
    session.exitCode = exitCode;
    session.commandRunning = false;
    session.runningCommand = '';
    clearTimeout(session.pollTimer);
    session.pollTimer = null;
    session.xterm.write(`\r\n\x1b[2m[Process exited with code ${exitCode}]\x1b[0m\r\n`);
    renderDrawerChrome();
  }

  function attachWebSocket(session, wsUrl, since = session.cursor || 0) {
    if (!wsUrl) {
      startIpcPolling(session);
      return;
    }
    if (session.wsFallbackTimer) {
      clearTimeout(session.wsFallbackTimer);
      session.wsFallbackTimer = null;
    }
    if (session.ws) {
      try {
        session.ws.onopen = null;
        session.ws.onmessage = null;
        session.ws.onerror = null;
        session.ws.onclose = null;
        session.ws.close();
      } catch {}
      session.ws = null;
    }

    let opened = false;
    const fallbackTimer = setTimeout(() => {
      if (!opened && !session.disposed && session.ws === ws) {
        try {
          ws.close();
        } catch {}
        session.ws = null;
        startIpcPolling(session);
      }
    }, 1200);
    session.wsFallbackTimer = fallbackTimer;

    let ws = null;
    try {
      let finalWsUrl = wsUrl;
      if (since > 0) {
        finalWsUrl += (wsUrl.includes('?') ? '&' : '?') + `since=${encodeURIComponent(since)}`;
      }
      ws = new WebSocket(finalWsUrl);
      session.ws = ws;

      ws.onopen = () => {
        if (session.disposed) {
          ws.close();
          return;
        }
        opened = true;
        clearTimeout(fallbackTimer);
        clearTimeout(session.pollTimer);
        session.pollTimer = null;
        session.transport = 'ws';
        renderDrawerChrome();
        sendResize(session, session.xterm.cols, session.xterm.rows);
        if (session.pendingInput) {
          clearTimeout(session.flushTimer);
          session.flushTimer = null;
          const queued = session.pendingInput;
          session.pendingInput = '';
          try {
            ws.send(JSON.stringify({ type: 'input', data: queued }));
          } catch {
            session.pendingInput = queued + session.pendingInput;
          }
        }
      };

      ws.onmessage = (ev) => {
        if (session.disposed) return;
        try {
          const msg = JSON.parse(ev.data);
          if (typeof msg.seq === 'number') session.cursor = msg.seq;
          if ((msg.type === 'data' || msg.type === 'replay') && msg.data) {
            session.xterm.write(msg.data);
          } else if (msg.type === 'title') {
            setProcessTitle(session, msg.title);
          } else if (msg.type === 'exit') {
            markSessionExited(session, msg.exitCode ?? 0);
          }
        } catch {
          // Ignore malformed message
        }
      };

      ws.onerror = () => {
        if (!opened && !session.disposed) {
          clearTimeout(fallbackTimer);
          session.ws = null;
          startIpcPolling(session);
        }
      };

      ws.onclose = () => {
        clearTimeout(fallbackTimer);
        session.ws = null;
        if (!session.disposed && session.alive && session.transport !== 'ipc') {
          startIpcPolling(session);
        }
      };
    } catch {
      clearTimeout(fallbackTimer);
      startIpcPolling(session);
    }
  }

  async function openTerminal({
    kind = 'local',
    existingSessionId = null,
    cwd,
    projectRoot,
    projectRoots,
    forceNew = false,
    attachOnly = false,
    open = true,
    hostId,
    host,
    quickInput,
    title,
    customTitle = false,
    split = false,
    targetGroupId = null,
    shell,
    slotKey = '',
    autoDefault = false,
  } = {}) {
    const prevOpen = termState.open;
    if (open && !attachOnly) {
      termState.open = true;
      revealTerminal();
    }
    beginOpening();
    renderDrawerChrome();

    const targetGroup = split
      ? findGroup(targetGroupId || termState.activeGroupId)
      : null;
    const splitDivisor = targetGroup ? targetGroup.panes.length + 1 : 1;

    const viewport = $('termViewport');
    const approxCols = Math.max(30, Math.floor(((viewport?.clientWidth || 720) / splitDivisor - 16) / 8));
    const approxRows = Math.max(8, Math.floor(((viewport?.clientHeight || 220) - 12) / 17));

    const activePair = findSessionAndGroup(termState.activeSessionId);
    const wsList = activeWsList();
    const defaultTermCwd = normPath(
      typeof getDefaultTerminalCwd === 'function' ? getDefaultTerminalCwd() : '',
    );
    const wsRoot = normPath(projectRoot || defaultTermCwd || wsList[0] || getWorkspace());
    const inheritedCwd =
      kind === 'local'
        ? cwd || (split && activePair?.session?.kind === 'local' ? activePair.session.cwd : null) || wsRoot || undefined
        : undefined;
    const effectiveProjectRoot = kind === 'local' ? normPath(wsRoot || inheritedCwd) : '';
    const explicitRoots = Array.isArray(projectRoots) ? projectRoots.map(normPath).filter(Boolean) : [];
    const effectiveRoots =
      kind === 'local'
        ? existingSessionId
          ? [...new Set([...explicitRoots, effectiveProjectRoot].filter(Boolean))]
          : [...new Set([...wsList, effectiveProjectRoot].filter(Boolean))]
        : [];

    if (kind === 'local' && !forceNew && !split && !existingSessionId && effectiveRoots.length > 0) {
      const mounted = allSessions().find(
        (s) =>
          s.kind === 'local' &&
          s.alive &&
          sessionMatchesWorkspaces(s, effectiveRoots),
      );
      if (mounted) {
        const pair = findSessionAndGroup(mounted.id);
        if (pair) {
          termState.activeGroupId = pair.group.id;
          termState.activeSessionId = mounted.id;
        }
        endOpening();
        if (open) termState.open = true;
        renderDrawerChrome();
        if (termState.open) scheduleFitActive({ focus: open });
        flushQueuedRemoteSync();
        return mounted;
      }
    }

    try {
      const res = await callTool('sidekick_term_open', {
        kind,
        sessionId: existingSessionId || undefined,
        cwd: inheritedCwd,
        projectRoot: effectiveProjectRoot || undefined,
        projectRoots: effectiveRoots.length ? effectiveRoots : undefined,
        // An id means "attach to that session": an older server treats forceNew as "spawn another one" even then,
        // which doubled the terminals of a split whenever another conversation restored it. "split" is only about
        // where the pane is shown here.
        forceNew: (!existingSessionId && Boolean(forceNew || split)) || undefined,
        attachOnly: attachOnly || undefined,
        cols: approxCols,
        rows: approxRows,
        hostId: hostId || undefined,
        host: host || undefined,
        quickInput: quickInput || undefined,
        title: title || undefined,
        customTitle: customTitle || undefined,
        shell: shell || undefined,
        shellIntegration: getSettings?.()?.terminalShellIntegration !== false,
        slotKey: slotKey || undefined,
      });
      if (Array.isArray(res.profiles)) shellProfiles = res.profiles;

      const alreadyMounted = findSessionAndGroup(res.sessionId);
      if (alreadyMounted) {
        const existing = alreadyMounted.session;
        if (Array.isArray(res.projectRoots)) existing.projectRoots = res.projectRoots;
        if (res.containerKey !== undefined) existing.containerKey = res.containerKey;
        if (res.processTitle) existing.processTitle = res.processTitle;
        if (title && customTitle) {
          existing.title = title;
          existing.customTitle = true;
        } else if (res.title && res.customTitle) {
          existing.title = res.title;
          existing.customTitle = true;
        }
        if (res.cwd) {
          existing.cwd = res.cwd;
          existing.subLabel = shortPathName(res.cwd);
        }
        termState.activeGroupId = alreadyMounted.group.id;
        termState.activeSessionId = existing.id;
        if (open) termState.open = true;
        endOpening();
        existing.alive = res.alive !== false;
        if (!existing.ws || existing.ws.readyState !== WebSocket.OPEN) {
          attachWebSocket(existing, res.wsUrl, existing.cursor);
        }
        renderDrawerChrome();
        if (termState.open) scheduleFitActive({ focus: open });
        flushQueuedRemoteSync();
        return existing;
      }

      const paneEl = document.createElement('div');
      paneEl.className = 'term-pane';
      viewport.appendChild(paneEl);

      const termSettings = getSettings?.() || {};
      const xterm = new Terminal({
        ...vscodeXtermOptions(termSettings),
        theme: currentXtermTheme(termSettings.terminalTheme),
      });
      applyTermBackground(xterm.options.theme);
      const fit = new FitAddon();
      xterm.loadAddon(fit);
      xterm.open(paneEl);

      const isSsh = (res.kind || kind) === 'ssh';
      const hasCustomTitle = Boolean(res.customTitle || (customTitle && title));
      const displayTitle = isSsh ? 'ssh' : (hasCustomTitle ? (title || res.title) : res.title) || 'zsh';
      const subLabel = isSsh
        ? (res.title || title || '').replace(/^ssh\s+/i, '')
        : shortPathName(res.cwd || inheritedCwd || '');

      const session = {
        id: res.sessionId,
        title: displayTitle,
        customTitle: hasCustomTitle,
        processTitle: isSsh ? '' : res.processTitle || '',
        commandRunning: false,
        runningCommand: '',
        subLabel,
        kind: res.kind || kind,
        cwd: res.cwd || inheritedCwd || '',
        projectRoot: normPath(res.projectRoot || effectiveProjectRoot),
        projectRoots: Array.isArray(res.projectRoots) ? res.projectRoots : effectiveRoots,
        containerKey: res.containerKey || computeMultiRootContainer(effectiveRoots) || null,
        alive: true,
        exitCode: null,
        transport: 'connecting',
        xterm,
        fit,
        paneEl,
        ws: null,
        cursor: 0,
        pollTimer: null,
        pendingInput: '',
        flushTimer: null,
        recovering: false,
        agentAccess: Boolean(res.agentAccess),
        disposed: false,
        // a stand-in terminal opened only because no saved layout was known yet; the user has not used it
        autoDefault: Boolean(autoDefault),
      };

      paneEl.addEventListener('mousedown', () => {
        if (termState.activeSessionId !== session.id) {
          termState.activeSessionId = session.id;
          renderDrawerChrome();
        }
      });

      if (session.kind === 'local' && xterm.parser?.registerOscHandler) {
        xterm.parser.registerOscHandler(7, (data) => {
          const m = /^file:\/\/[^/]*(\/.*)$/.exec(String(data || ''));
          if (!m) return false;
          try {
            const nextCwd = normPath(decodeURIComponent(m[1]));
            if (nextCwd && nextCwd !== session.cwd) {
              session.cwd = nextCwd;
              session.subLabel = shortPathName(nextCwd);
              renderDrawerChrome();
              notifyChange();
            }
          } catch {}
          return false;
        });
      }

      session.si = attachShellIntegration(xterm, paneEl, {
        isMac: IS_MAC,
        getTheme: () => xterm.options.theme || {},
        getCellSize: () => xterm._core?._renderService?.dimensions?.css?.cell || null,
        onCwd: (nextCwd) => {
          const clean = normPath(nextCwd);
          if (session.kind !== 'local' || !clean || clean === session.cwd) return;
          session.cwd = clean;
          session.subLabel = shortPathName(clean);
          renderDrawerChrome();
        },
        onRunningChange: (running, cmdLine) => {
          if (session.kind !== 'local') return;
          if (session.commandRunning === running && session.runningCommand === cmdLine) return;
          session.commandRunning = running;
          session.runningCommand = cmdLine;
          renderDrawerChrome();
        },
        openMenu: openContextMenu ? (e, items) => openContextMenu(e, items) : null,
        writeInput: (txt) => writeToSession(session, txt),
        copyText: (txt) => copyPlainText(txt),
        openUrl: openExternalUrl ? (url) => openExternalUrl(url) : null,
      });

      if (openContextMenu) {
        paneEl.oncontextmenu = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (termState.activeSessionId !== session.id) {
            termState.activeSessionId = session.id;
            renderDrawerChrome();
          }
          openContextMenu(e, [
            ...buildTerminalContextMenuItems({
              term: xterm,
              onPaste: (txt) => writeToSession(session, txt),
              showToast,
            }),
            ...agentAccessMenuItems(session),
            ...(session.id
              ? [
                  { sep: true },
                  {
                    label: 'Copy Sidekick ID',
                    onClick: () => copyPlainText(session.id, `Copied Sidekick ID: ${session.id}`),
                  },
                ]
              : []),
          ]);
        };
      }

      xterm.attachCustomKeyEventHandler((ev) => {
        const vsAction = ev.type === 'keydown' ? terminalKeybinding(ev) : null;
        if (vsAction) {
          ev.preventDefault();
          ev.stopPropagation();
          // Holding the split shortcut fires keydown repeatedly: only the first press may spawn a terminal.
          if (vsAction === 'split' && ev.repeat) return false;
          runTerminalAction(vsAction, session);
          return false;
        }
        if (isTerminalFindShortcut(ev)) {
          ev.preventDefault();
          ev.stopPropagation();
          findCtrl.open();
          return false;
        }
        if (isTerminalCopyShortcut(ev) && xterm.hasSelection()) {
          ev.preventDefault();
          ev.stopPropagation();
          copyFromTerminal(xterm, showToast, { selectionOnly: true });
          return false;
        }
        return true;
      });

      xterm.onData((data) => {
        session.autoDefault = false;
        writeToSession(session, data);
      });

      if (targetGroup) {
        targetGroup.panes.push(session);
        termState.activeGroupId = targetGroup.id;
      } else {
        const groupId = `tgrp_${nextGroupSeq++}`;
        termState.groups.push({ id: groupId, panes: [session] });
        termState.groups.sort((a, b) => {
          const pa = a.panes[0];
          const pb = b.panes[0];
          const la = `${pa?.title || ''} ${pa?.subLabel || ''}`.trim();
          const lb = `${pb?.title || ''} ${pb?.subLabel || ''}`.trim();
          return la.localeCompare(lb, undefined, { sensitivity: 'base', numeric: true });
        });
        termState.activeGroupId = groupId;
      }

      termState.activeSessionId = session.id;
      if (open) termState.open = true;
      endOpening();
      renderDrawerChrome();

      attachWebSocket(session, res.wsUrl, 0);
      if (termState.open) scheduleFitActive({ focus: open });
      flushQueuedRemoteSync();
      return session;
    } catch (err) {
      endOpening();
      const msg = String(err?.message || err || 'Unknown error');
      if (attachOnly && (isSessionClosedError(err) || isSessionNotFoundError(err))) {
        if (termState.groups.length === 0) termState.open = prevOpen;
        renderDrawerChrome();
        flushQueuedRemoteSync();
        return null;
      }
      renderDrawerChrome();
      if (/maximum of \d+ terminal sessions/i.test(msg) && openTerminalMonitor) {
        showToast(`Terminal failed: ${msg}`, {
          type: 'error',
          duration: 8000,
          action: { label: 'Monitor Terminals', onClick: () => openTerminalMonitor() },
        });
      } else {
        showToast(`Terminal failed: ${msg}`);
      }
      flushQueuedRemoteSync();
      return null;
    }
  }

  function detachClientPane(sessionId) {
    const found = findSessionAndGroup(sessionId);
    if (!found) return;
    const { group, session, idx } = found;

    session.disposed = true;
    clearTimeout(session.pollTimer);
    clearTimeout(session.flushTimer);
    clearTimeout(session.wsFallbackTimer);
    session.wsFallbackTimer = null;
    try {
      session.ws?.close();
    } catch {}
    try {
      session.si?.dispose();
    } catch {}
    try {
      session.xterm.dispose();
    } catch {}
    session.paneEl.remove();
    group.panes.splice(idx, 1);

    if (group.panes.length === 0) {
      const gIdx = termState.groups.indexOf(group);
      termState.groups.splice(gIdx, 1);
      if (termState.activeGroupId === group.id) {
        const nextGroup = termState.groups[gIdx] || termState.groups[gIdx - 1] || null;
        termState.activeGroupId = nextGroup ? nextGroup.id : null;
        termState.activeSessionId = nextGroup ? nextGroup.panes[0]?.id || null : null;
      }
    } else if (termState.activeSessionId === sessionId) {
      const nextPane = group.panes[idx] || group.panes[idx - 1] || group.panes[0];
      termState.activeSessionId = nextPane ? nextPane.id : null;
    }

    if (termState.groups.length === 0) {
      termState.open = false;
      termState.maximized = false;
    }

    renderDrawerChrome();
    if (termState.activeSessionId) scheduleFitActive({ focus: true });
  }

  function moveSessionToGroup(sessionId, groupId) {
    const found = findSessionAndGroup(sessionId);
    const target = findGroup(groupId);
    if (!found || !target || found.group === target) return;
    found.group.panes.splice(found.idx, 1);
    if (found.group.panes.length === 0) {
      termState.groups.splice(termState.groups.indexOf(found.group), 1);
      if (termState.activeGroupId === found.group.id) termState.activeGroupId = target.id;
    }
    target.panes.push(found.session);
    if (termState.activeSessionId === sessionId) termState.activeGroupId = target.id;
  }

  function closeSession(sessionId) {
    if (!findSessionAndGroup(sessionId)) return;
    detachClientPane(sessionId);
    return callTool('sidekick_term_io', { action: 'close', sessionId }).catch(() => {});
  }

  async function recoverMissingSession(session, { pendingInput = '' } = {}) {
    if (!session || session.disposed) return;
    if (session.closedElsewhere) {
      detachClientPane(session.id);
      return;
    }
    if (session.recovering) {
      if (pendingInput) session.pendingInput = (session.pendingInput || '') + pendingInput;
      return;
    }
    session.recovering = true;
    clearTimeout(session.pollTimer);
    session.pollTimer = null;
    clearTimeout(session.flushTimer);
    session.flushTimer = null;
    try {
      session.ws?.close();
    } catch {}
    session.ws = null;

    if (session.kind !== 'local') {
      session.recovering = false;
      markSessionExited(session, 1);
      showToast('SSH terminal session disconnected.');
      return;
    }

    try {
      const cols = session.xterm?.cols || 100;
      const rows = session.xterm?.rows || 24;
      const wsRoot = normPath(session.projectRoot || getWorkspace() || session.cwd);
      const wsList = activeWsList();
      // After a server restart every pane of this workspace is missing. Without forceNew the server hands the
      // first recovered session to all of them ("reused") and the conflict check below then drops the extras,
      // so splits and tabs collapsed into a single terminal. Only a lone terminal may reuse the shared session.
      const keepSeparate = allSessions().filter((s2) => s2.kind === 'local' && !s2.disposed).length > 1;
      const res = await callTool('sidekick_term_open', {
        kind: 'local',
        cwd: session.cwd || wsRoot || undefined,
        projectRoot: wsRoot || undefined,
        projectRoots: wsList.length ? wsList : undefined,
        forceNew: keepSeparate || undefined,
        // Every Sidekick view of this project recovers the same lost session: the server maps them to one new PTY
        slotKey: `recover:${session.id}`,
        cols,
        rows,
        title: session.title || undefined,
      });
      if (session.disposed) return;

      const conflict = findSessionAndGroup(res.sessionId);
      if (conflict && conflict.session !== session) {
        const existing = conflict.session;
        detachClientPane(session.id);
        termState.activeGroupId = conflict.group.id;
        termState.activeSessionId = existing.id;
        termState.open = true;
        revealTerminal();
        renderDrawerChrome();
        if (pendingInput) writeToSession(existing, pendingInput);
        scheduleFitActive({ focus: true });
        return;
      }

      const sameId = res.sessionId === session.id;
      session.id = res.sessionId;
      // A respawned PTY starts without agent access, like any new tab
      if (!sameId) session.agentAccess = false;
      session.cwd = res.cwd || session.cwd;
      session.projectRoot = normPath(res.projectRoot || wsRoot || session.projectRoot);
      session.alive = true;
      session.exitCode = null;
      session.commandRunning = false;
      session.runningCommand = '';
      session.transport = 'connecting';
      if (!sameId) {
        session.cursor = 0;
        if (res.reused) {
          session.xterm.reset();
        } else {
          session.xterm.write('\r\n\x1b[2m[Terminal session restored]\x1b[0m\r\n');
        }
      }
      if (pendingInput) {
        session.pendingInput = (session.pendingInput || '') + pendingInput;
      }
      renderDrawerChrome();
      attachWebSocket(session, res.wsUrl, sameId ? session.cursor : 0);
      if (termState.open) scheduleFitActive({ focus: true });
    } catch (err) {
      if (!session.disposed) {
        markSessionExited(session, 1);
        showToast(`Terminal reconnect failed: ${err.message}`);
      }
    } finally {
      session.recovering = false;
    }
  }

  function applyAgentAccess(sessionId, allow) {
    const found = findSessionAndGroup(sessionId);
    if (!found || Boolean(found.session.agentAccess) === Boolean(allow)) return;
    found.session.agentAccess = Boolean(allow);
    renderDrawerChrome();
  }

  /** Approvals and per-tab agent access as reported by a `list` call. */
  function applyAgentState(res) {
    if (Array.isArray(res?.approvals)) onApprovals?.(res.approvals);
    for (const s of res?.sessions || []) {
      if (s.kind === 'ssh') applyAgentAccess(s.sessionId, s.agentAccess);
    }
  }

  async function toggleAgentAccess(session) {
    const allow = !session.agentAccess;
    try {
      await callTool('sidekick_term_io', { action: 'agent_access', sessionId: session.id, allow });
      applyAgentAccess(session.id, allow);
      showToast(allow ? 'The agent can now read and type into this SSH tab' : 'Agent access to this SSH tab revoked');
    } catch (err) {
      showToast(`Could not change agent access: ${err.message}`, 'error');
    }
  }

  function agentAccessMenuItems(session) {
    if (session?.kind !== 'ssh') return [];
    return [
      { sep: true },
      { label: session.agentAccess ? 'Revoke Agent Access' : 'Allow Agent Access', disabled: !session.alive, onClick: () => toggleAgentAccess(session) },
    ];
  }

  const agentBadge = (session) =>
    session?.agentAccess ? '<span class="term-agent-badge" title="The agent can read and type into this tab">AGENT</span>' : '';

  function connectControlWs(url) {
    if (!url || typeof WebSocket === 'undefined') return;
    if (
      controlWs &&
      controlWsUrl === url &&
      (controlWs.readyState === WebSocket.OPEN || controlWs.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    if (controlWs) {
      try {
        controlWs.onopen = null;
        controlWs.onmessage = null;
        controlWs.onerror = null;
        controlWs.onclose = null;
        controlWs.close();
      } catch {}
      controlWs = null;
      controlWsConnected = false;
    }
    controlWsUrl = url;
    try {
      const ws = new WebSocket(url);
      controlWs = ws;
      ws.onopen = () => {
        if (controlWs === ws) controlWsConnected = true;
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'agent_approvals') {
            onApprovals?.(msg.approvals);
          } else if (msg.type === 'agent_access') {
            applyAgentAccess(msg.sessionId, msg.allow);
          } else if (msg.type === 'agent_terminal_sync') {
            onApprovals?.(msg.approvals || []);
            for (const closedId of msg.closedSessionIds || []) {
              if (findSessionAndGroup(closedId)) detachClientPane(closedId);
            }
            if (Array.isArray(msg.events) && msg.events.length > 0) {
              applyAgentEvents(msg.events);
            }
          } else if (msg.type === 'agent_terminal' && msg.event) {
            applyAgentEvents([msg.event]);
          }
        } catch {
          // Ignore malformed control frame
        }
      };
      ws.onerror = () => {
        if (controlWs === ws) controlWsConnected = false;
      };
      ws.onclose = () => {
        if (controlWs === ws) {
          controlWs = null;
          controlWsConnected = false;
        }
      };
    } catch {
      controlWs = null;
      controlWsConnected = false;
    }
  }

  async function processAgentEvent(ev, { forceAttachAll = false } = {}) {
    if (!ev || typeof ev.seq !== 'number' || ev.seq <= lastAgentEventSeq) return false;
    lastAgentEventSeq = ev.seq;
    if (ev.action === 'close') {
      if (ev.sessionId && findSessionAndGroup(ev.sessionId)) {
        detachClientPane(ev.sessionId);
        return true;
      }
      return false;
    }
    if (ev.action !== 'open' || !ev.sessionId) return false;
    const wsList = activeWsList();
    if (!forceAttachAll && wsList.length > 0 && !sessionMatchesEvent(ev, wsList)) {
      return false;
    }
    const mounted = findSessionAndGroup(ev.sessionId);
    if (mounted) {
      const existing = mounted.session;
      if (ev.title && ev.customTitle) {
        existing.title = ev.title;
        existing.customTitle = true;
      }
      if (ev.cwd && normPath(ev.cwd) !== existing.cwd) {
        existing.cwd = normPath(ev.cwd);
        existing.subLabel = shortPathName(existing.cwd);
      }
      if (ev.focusDrawer !== false) {
        termState.activeGroupId = mounted.group.id;
        termState.activeSessionId = existing.id;
        termState.open = true;
        revealTerminal();
      }
      renderDrawerChrome();
      if (termState.open) scheduleFitActive({ focus: ev.focusDrawer !== false });
      return true;
    }
    const sess = await openTerminal({
      kind: 'local',
      existingSessionId: ev.sessionId,
      cwd: ev.cwd,
      projectRoot: ev.projectRoot || ev.cwd,
      projectRoots: ev.projectRoots,
      title: ev.title || undefined,
      customTitle: Boolean(ev.customTitle),
      attachOnly: true,
      open: ev.focusDrawer !== false,
    });
    return Boolean(sess);
  }

  function applyAgentEvents(events) {
    const incoming = (Array.isArray(events) ? events : [])
      .filter((ev) => ev && typeof ev.seq === 'number' && ev.seq > lastAgentEventSeq)
      .sort((a, b) => a.seq - b.seq);
    if (incoming.length === 0) return Promise.resolve(false);
    const run = agentEventQueue
      .catch(() => false)
      .then(async () => {
        let changed = false;
        for (const ev of incoming) {
          if (await processAgentEvent(ev)) changed = true;
        }
        return changed;
      });
    agentEventQueue = run.catch(() => false);
    return run;
  }

  async function syncAgentEvents() {
    if (syncingServer || termState.opening) return false;
    try {
      const res = await callTool('sidekick_term_io', { action: 'list' });
      if (res?.controlWsUrl) connectControlWs(res.controlWsUrl);
      applyAgentState(res);
      for (const closedId of res?.closedSessionIds || []) {
        if (findSessionAndGroup(closedId)) detachClientPane(closedId);
      }
      if (Array.isArray(res?.agentEvents) && res.agentEvents.length > 0) {
        return await applyAgentEvents(res.agentEvents);
      }
    } catch {
      // Non-fatal fallback
    }
    return false;
  }

  function flushQueuedRemoteSync() {
    if (!queuedRemoteSync || syncingServer || termState.opening) return;
    const { args, resolve } = queuedRemoteSync;
    queuedRemoteSync = null;
    syncWithServer(args).finally(() => resolve?.());
  }

  async function restorePendingTerminalLayout() {
    const layout = pendingRestoreLayout;
    pendingRestoreLayout = null;
    if (!layout?.groups?.length) return false;
    const wsList = activeWsList();
    const prevRestoring = restoringLayout;
    restoringLayout = true;
    const spawnedGroupIds = [];
    let liveIds = new Set();
    try {
      const listed = await callTool('sidekick_term_io', { action: 'list' });
      liveIds = new Set((listed?.sessions || []).filter((x) => x.alive).map((x) => x.sessionId));
    } catch {
      // no list: every pane is started afresh, as before
    }
    try {
      for (const grp of layout.groups) {
        const panes = Array.isArray(grp?.panes) ? grp.panes : [];
        let groupId = null;
        for (let i = 0; i < panes.length; i++) {
          const p = panes[i];
          if (!p?.cwd) continue;
          if (wsList.length > 0 && !sessionMatchesWorkspaces({ projectRoot: p.projectRoot, cwd: p.cwd }, wsList)) {
            continue;
          }
          const sess = await openTerminal({
            kind: 'local',
            // The saved layout is shared by every conversation of the project. If its session is still alive
            // (another conversation runs it) the server attaches it; only a dead one is started afresh.
            existingSessionId: p.sessionId && liveIds.has(p.sessionId) ? p.sessionId : null,
            cwd: p.cwd,
            projectRoot: p.projectRoot || p.cwd,
            title: p.title || undefined,
            forceNew: !groupId,
            split: Boolean(groupId),
            targetGroupId: groupId,
            open: true,
            // Several views of one project restoring the same saved layout must end up with the same PTYs
            slotKey: p.sessionId ? `restore:${p.sessionId}` : '',
          });
          if (sess && !groupId) {
            groupId = findSessionAndGroup(sess.id)?.group.id || null;
          }
        }
        if (groupId) spawnedGroupIds.push(groupId);
      }
      const targetId = spawnedGroupIds[layout.activeGroupIdx || 0];
      if (targetId) selectGroup(targetId);
    } finally {
      restoringLayout = prevRestoring;
      if (!prevRestoring) notifyChange();
    }
    return spawnedGroupIds.length > 0;
  }

  async function syncWithServer({
    workspaces = [],
    restoreOpen,
    restoreHeight,
    restoreSidebarVisible,
    restoreMaximized,
    restoreActiveSessionId,
    restoreLayout,
    fromRemote = false,
  } = {}) {
    if (typeof restoreHeight === 'number' && Number.isFinite(restoreHeight)) {
      termState.height = Math.max(120, Math.min(600, Math.round(restoreHeight)));
    }
    if (typeof restoreSidebarVisible === 'boolean') {
      termState.sidebarVisible = restoreSidebarVisible;
    }
    if (typeof restoreMaximized === 'boolean') {
      termState.maximized = restoreMaximized;
    }
    // The saved layout stays known while the drawer is closed: reopening it (or saving the session meanwhile)
    // must give back the split, not an empty drawer that then overwrites the layout.
    if (restoreLayout !== undefined) {
      pendingRestoreLayout = restoreLayout?.groups?.length ? restoreLayout : null;
    }
    if (syncingServer || termState.opening) {
      if (fromRemote) {
        return new Promise((resolve) => {
          const prevResolve = queuedRemoteSync?.resolve;
          queuedRemoteSync = {
            args: {
              workspaces,
              restoreOpen,
              restoreHeight,
              restoreSidebarVisible,
              restoreMaximized,
              restoreActiveSessionId,
              restoreLayout,
              fromRemote: true,
            },
            resolve: () => {
              prevResolve?.();
              resolve();
            },
          };
          renderDrawerChrome();
        });
      }
      return;
    }
    syncingServer = true;
    const prevRestoring = restoringLayout;
    restoringLayout = true;
    // Only an empty drawer (first open of this view) may pick up sessions it knows nothing about. Once it shows
    // terminals, new ones arrive through the shared layout; attaching every live session on each wake brought
    // back leftover sessions and other conversations' terminals as if they had been created on their own.
    const drawerWasEmpty = termState.groups.length === 0;
    try {
      const res = await callTool('sidekick_term_io', { action: 'list' });
      if (res?.controlWsUrl) connectControlWs(res.controlWsUrl);
      applyAgentState(res);
      let serverList = Array.isArray(res?.sessions) ? res.sessions : [];
      const agentEvents = Array.isArray(res?.agentEvents) ? res.agentEvents : [];
      const closedIds = new Set(Array.isArray(res?.closedSessionIds) ? res.closedSessionIds : []);
      if (res && !Array.isArray(res.closedSessionIds) && !warnedOldServer) {
        warnedOldServer = true;
        showToast('Sidekick server is older than this UI. Restart the "sidekick_sidekick" MCP server so terminals stop duplicating.', 'error');
      }
      let serverById = new Map(serverList.map((s) => [s.sessionId, s]));
      const targetRoots = (Array.isArray(workspaces) && workspaces.length ? workspaces : activeWsList())
        .map(normPath)
        .filter(Boolean);
      const primaryWorkspace = targetRoots[0] || normPath(getWorkspace());
      const wantedIds = new Set();
      for (const grp of restoreLayout?.groups || []) {
        for (const p of grp?.panes || []) {
          if (p?.sessionId) wantedIds.add(p.sessionId);
        }
      }

      // The saved layout can arrive after the first sync already opened a stand-in terminal. If nothing of the
      // layout is running and the stand-in was never used, swap it for the saved panes (split included).
      let replacedStandIn = false;
      if (restoreOpen === true && restoreLayout?.groups?.length) {
        const mounted = allSessions().filter((x) => x.kind === 'local' && !x.disposed);
        const layoutRunning =
          [...wantedIds].some((id) => findSessionAndGroup(id) || serverById.get(id)?.alive) ||
          mounted.some((x) => !x.autoDefault);
        if (mounted.length > 0 && !layoutRunning) {
          for (const x of mounted) {
            closeSession(x.id);
            serverList = serverList.filter((sv) => sv.sessionId !== x.id);
          }
          serverById = new Map(serverList.map((sv) => [sv.sessionId, sv]));
          replacedStandIn = true;
        }
      }

      const liveMatches = serverList.filter(
        (sv) => sv.kind === 'local' && sv.alive && sessionMatchesWorkspaces(sv, targetRoots),
      );
      const liveMatchIds = new Set(liveMatches.map((sv) => sv.sessionId));
      const hasWantedLiveMatch = wantedIds.size > 0 && liveMatches.some((sv) => wantedIds.has(sv.sessionId));
      const shouldOpenAttach = restoreOpen === false ? false : Boolean(termState.open || restoreOpen === true);

      for (const s of allSessions()) {
        if (s.kind !== 'local') continue;
        if (targetRoots.length > 0 && !sessionMatchesWorkspaces(s, targetRoots)) {
          detachClientPane(s.id);
          continue;
        }
        const sv = serverById.get(s.id);
        // A pane missing from the pulled layout is only "removed" if the server session is gone too.
        // Closing a tab kills its server session, whereas a pane that was split a moment ago can be absent
        // from a stale snapshot while still alive; detaching it here made the wake sync re-attach it later
        // as a separate top-level terminal.
        const liveOnServer = Boolean(sv && sv.alive);
        const remoteRemoved =
          fromRemote &&
          (restoreOpen === false ||
            (restoreLayout &&
              (restoreLayout.groups?.length === 0 ||
                (hasWantedLiveMatch && !wantedIds.has(s.id) && !liveOnServer))));
        if (remoteRemoved) {
          detachClientPane(s.id);
          continue;
        }
        if (!sv) {
          // closed on purpose (in another conversation): drop the pane. Only a session lost to a server restart
          // is recovered, otherwise every view would bring back terminals the user just killed.
          if (fromRemote || !termState.open || s.recovering || closedIds.has(s.id)) {
            detachClientPane(s.id);
          } else {
            await recoverMissingSession(s);
          }
        } else if (!sv.alive && s.alive) {
          markSessionExited(s, sv.exitCode ?? 0);
        } else {
          if (sv.cwd && normPath(sv.cwd) !== s.cwd) {
            s.cwd = normPath(sv.cwd);
            s.subLabel = shortPathName(s.cwd);
          }
          if (sv.title && sv.customTitle) {
            s.title = sv.title;
            s.customTitle = true;
          }
          if (Array.isArray(sv.projectRoots)) s.projectRoots = sv.projectRoots;
          if (sv.containerKey !== undefined) s.containerKey = sv.containerKey;
          const wsActive = s.ws && (s.ws.readyState === WebSocket.OPEN || s.ws.readyState === WebSocket.CONNECTING);
          if (sv.alive && !wsActive && s.transport !== 'ipc') {
            await openTerminal({
              kind: 'local',
              existingSessionId: sv.sessionId,
              cwd: sv.cwd,
              projectRoot: sv.projectRoot || s.projectRoot,
              projectRoots: sv.projectRoots,
              title: sv.title,
              customTitle: Boolean(sv.customTitle),
              open: Boolean(termState.open || restoreOpen === true),
            });
          }
        }
      }

      if (restoreLayout?.groups?.length && liveMatches.length > 0) {
        for (const grp of restoreLayout.groups) {
          let groupId = null;
          for (const p of grp?.panes || []) {
            const existing = p?.sessionId ? findSessionAndGroup(p.sessionId) : null;
            if (existing) {
              groupId = existing.group.id;
              break;
            }
          }
          for (const p of grp?.panes || []) {
            const sv = p?.sessionId && liveMatchIds.has(p.sessionId) ? serverById.get(p.sessionId) : null;
            const mounted = sv ? findSessionAndGroup(sv.sessionId) : null;
            if (mounted && fromRemote && groupId && mounted.group.id !== groupId) {
              // the other conversation shows this pane as a split of that group: follow it here too
              moveSessionToGroup(mounted.session.id, groupId);
              continue;
            }
            if (!sv || mounted) continue;
            const sess = await openTerminal({
              kind: 'local',
              existingSessionId: sv.sessionId,
              cwd: sv.cwd,
              projectRoot: sv.projectRoot || sv.cwd,
              projectRoots: sv.projectRoots,
              title: sv.title,
              customTitle: Boolean(sv.customTitle),
              split: Boolean(groupId),
              targetGroupId: groupId,
              open: shouldOpenAttach,
            });
            if (sess && !groupId) {
              groupId = findSessionAndGroup(sess.id)?.group.id || null;
            }
          }
        }
      }

      const attachUnlistedLive =
        !fromRemote &&
        drawerWasEmpty &&
        restoreOpen !== false &&
        (termState.open || restoreOpen === true) &&
        (!restoreLayout?.groups?.length || !hasWantedLiveMatch);
      if (attachUnlistedLive) {
        for (const sv of liveMatches) {
          if (findSessionAndGroup(sv.sessionId)) continue;
          await openTerminal({
            kind: 'local',
            existingSessionId: sv.sessionId,
            cwd: sv.cwd,
            projectRoot: sv.projectRoot || sv.cwd,
            projectRoots: sv.projectRoots,
            title: sv.title,
            customTitle: Boolean(sv.customTitle),
            open: shouldOpenAttach,
          });
        }
      }

      if (liveMatches.length > 0) {
        pendingRestoreLayout = null;
      } else if ((!fromRemote || replacedStandIn) && restoreOpen === true && termState.groups.length === 0 && primaryWorkspace) {
        const restored = await restorePendingTerminalLayout();
        if (!restored) {
          await openTerminal({
            kind: 'local',
            cwd: primaryWorkspace,
            projectRoot: primaryWorkspace,
            open: true,
            autoDefault: true,
          });
        }
      }

      if (typeof restoreOpen === 'boolean') {
        if (restoreOpen && termState.groups.length > 0) termState.open = true;
        else if (!restoreOpen) termState.open = false;
      }
      let agentFocusedDrawer = false;
      if (agentEvents.length > 0) {
        const unseen = agentEvents
          .filter((ev) => ev && typeof ev.seq === 'number' && ev.seq > lastAgentEventSeq)
          .sort((a, b) => a.seq - b.seq);
        if (unseen.length > 0) {
          lastAgentEventSeq = unseen[unseen.length - 1].seq;
        }
        for (const ev of unseen) {
          if (ev.action === 'close') {
            if (ev.sessionId && findSessionAndGroup(ev.sessionId)) detachClientPane(ev.sessionId);
            continue;
          }
          if (ev.action !== 'open' || !ev.sessionId) continue;
          if (targetRoots.length > 0 && !sessionMatchesEvent(ev, targetRoots)) continue;
          if (!serverById.has(ev.sessionId)) continue;
          const mounted = findSessionAndGroup(ev.sessionId);
          if (mounted) {
            if (ev.title && ev.customTitle) {
              mounted.session.title = ev.title;
              mounted.session.customTitle = true;
            }
            if (ev.focusDrawer !== false) {
              termState.activeGroupId = mounted.group.id;
              termState.activeSessionId = mounted.session.id;
              agentFocusedDrawer = true;
            }
          } else {
            const attached = await openTerminal({
              kind: 'local',
              existingSessionId: ev.sessionId,
              cwd: ev.cwd,
              projectRoot: ev.projectRoot || ev.cwd,
              projectRoots: ev.projectRoots,
              title: ev.title || undefined,
              customTitle: Boolean(ev.customTitle),
              attachOnly: true,
              open: ev.focusDrawer !== false,
            });
            if (attached && ev.focusDrawer !== false) agentFocusedDrawer = true;
          }
        }
      }
      if (agentFocusedDrawer) {
        termState.open = true;
        revealTerminal();
      }
      if (restoreActiveSessionId) {
        const found = findSessionAndGroup(restoreActiveSessionId);
        if (found) {
          termState.activeGroupId = found.group.id;
          termState.activeSessionId = found.session.id;
        }
      } else if (typeof restoreLayout?.activeGroupIdx === 'number' && termState.groups[restoreLayout.activeGroupIdx]) {
        const g = termState.groups[restoreLayout.activeGroupIdx];
        termState.activeGroupId = g.id;
        if (!g.panes.some((p) => p.id === termState.activeSessionId)) {
          termState.activeSessionId = g.panes[0]?.id || null;
        }
      }
      renderDrawerChrome();
      if (termState.open) scheduleFitActive();
    } catch {
      // Non-fatal; next focus or toggle retries
    } finally {
      restoringLayout = prevRestoring;
      syncingServer = false;
      if (!prevRestoring && !fromRemote) notifyChange();
      flushQueuedRemoteSync();
    }
  }

  function selectSession(sessionId) {
    const found = findSessionAndGroup(sessionId);
    if (!found) return;
    termState.activeGroupId = found.group.id;
    termState.activeSessionId = found.session.id;
    termState.open = true;
    revealTerminal();
    renderDrawerChrome();
    scheduleFitActive({ focus: true });
  }

  function selectGroup(groupId) {
    const g = findGroup(groupId);
    if (!g || !g.panes.length) return;
    termState.activeGroupId = g.id;
    if (!g.panes.some((p) => p.id === termState.activeSessionId)) {
      termState.activeSessionId = g.panes[0].id;
    }
    termState.open = true;
    revealTerminal();
    renderDrawerChrome();
    scheduleFitActive({ focus: true });
  }

  async function sendToActive(command, { run = false, all = false, sessionId = null } = {}) {
    const payload = run ? `${command}\r` : command;

    if (all) {
      const live = allSessions().filter((s) => s.alive);
      if (live.length === 0) {
        const created = await openTerminal({ kind: 'local' });
        if (!created) return 0;
        await new Promise((r) => setTimeout(r, 320));
        writeToSession(created, payload);
        created.xterm.focus();
        return 1;
      }
      termState.open = true;
      revealTerminal();
      renderDrawerChrome();
      for (const s of live) writeToSession(s, payload);
      scheduleFitActive({ focus: true });
      return live.length;
    }

    let target =
      (sessionId ? findSessionAndGroup(sessionId)?.session : null) ||
      findSessionAndGroup(termState.activeSessionId)?.session ||
      null;
    if (!target || !target.alive) {
      target = allSessions().find((s) => s.alive) || null;
    }
    if (!target) {
      target = await openTerminal({ kind: 'local' });
      if (!target) return 0;
      await new Promise((r) => setTimeout(r, 320));
    } else {
      const pair = findSessionAndGroup(target.id);
      if (pair) {
        termState.activeGroupId = pair.group.id;
        termState.activeSessionId = pair.session.id;
      }
      termState.open = true;
      revealTerminal();
      renderDrawerChrome();
      for (let i = 0; i < 10; i++) {
        if (target.ws?.readyState === WebSocket.OPEN || target.transport === 'ipc') break;
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    writeToSession(target, payload);
    scheduleFitActive({ focus: true });
    return 1;
  }

  async function openDrawer() {
    termState.open = true;
    renderDrawerChrome();
    if (termState.opening) return true;
    if (termState.groups.length === 0) {
      const restored = await restorePendingTerminalLayout();
      if (!restored) {
        await openTerminal({ kind: 'local', autoDefault: true });
      }
    } else {
      scheduleFitActive({ focus: true });
      notifyChange();
    }
    return true;
  }

  /** A terminal was opened, selected or driven (by the user or the agent): the panel must show it, not Problems / Output. */
  function revealTerminal() {
    try {
      onRevealTerminal?.();
    } catch {
      // The panel switch is cosmetic; never break terminal handling for it
    }
  }

  /** Shows the drawer for a non-terminal panel (Problems / Output): never starts a terminal. */
  function showDrawer() {
    if (termState.open) return;
    termState.open = true;
    renderDrawerChrome();
    notifyChange();
  }

  async function toggleDrawer() {
    if (termState.open) {
      termState.open = false;
      renderDrawerChrome();
      notifyChange();
      return false;
    }
    return openDrawer();
  }

  /** The panel area around xterm (gutter, splits, empty state) takes the terminal background. */
  function applyTermBackground(theme) {
    const drawer = $('terminalDrawer');
    if (drawer && theme?.background) drawer.style.setProperty('--sk-term-bg', theme.background);
  }

  function syncTheme() {
    const theme = currentXtermTheme(getSettings?.().terminalTheme);
    applyTermBackground(theme);
    for (const s of allSessions()) {
      s.xterm.options.theme = theme;
      s.si?.refresh();
    }
  }

  function applySettings(settings) {
    const opts = vscodeXtermOptions(settings || {});
    const theme = currentXtermTheme(settings?.terminalTheme);
    applyTermBackground(theme);
    for (const s of allSessions()) {
      s.xterm.options.fontSize = opts.fontSize;
      s.xterm.options.cursorBlink = opts.cursorBlink;
      s.xterm.options.theme = theme;
      s.si?.refresh();
    }
    if (termState.open) scheduleFitActive();
  }

  function profileMenuItems() {
    const items = [];
    const profiles = shellProfiles.length ? shellProfiles : [{ name: 'zsh' }];
    for (const p of profiles) {
      items.push({
        label: p.name,
        hint: p.path || '',
        onClick: () => {
          if (!termState.opening) openTerminal({ kind: 'local', forceNew: true, shell: p.path || p.name });
        },
      });
    }
    items.push({ sep: true });
    items.push({
      label: 'Split Terminal',
      hint: IS_MAC ? '⌘\\' : 'Ctrl+Shift+5',
      disabled: termState.groups.length === 0,
      onClick: () => runTerminalAction('split'),
    });
    if (openTerminalSettings) {
      items.push({ sep: true });
      items.push({ label: 'Configure Terminal Settings', onClick: () => openTerminalSettings() });
    }
    return items;
  }

  function moreMenuItems() {
    const active = findSessionAndGroup(termState.activeSessionId)?.session || null;
    const transport = active?.transport === 'ws' ? 'Local WebSocket' : active?.transport === 'ipc' ? 'MCP IPC fallback' : 'Connecting';
    return [
      { label: 'Clear Terminal', hint: IS_MAC ? '⌘K' : '', disabled: !active, onClick: () => runTerminalAction('clear', active) },
      { label: 'Find', hint: IS_MAC ? '⌘F' : 'Ctrl+F', disabled: !active, onClick: () => findCtrl.open() },
      { label: 'Select All', disabled: !active, onClick: () => active?.xterm.selectAll() },
      { label: 'Copy All Output', disabled: !active, onClick: () => copyFromTerminal(active?.xterm, showToast) },
      { sep: true },
      { label: 'Scroll to Previous Command', hint: IS_MAC ? '⌘↑' : 'Ctrl+↑', disabled: !active, onClick: () => runTerminalAction('prevCommand', active) },
      { label: 'Scroll to Next Command', hint: IS_MAC ? '⌘↓' : 'Ctrl+↓', disabled: !active, onClick: () => runTerminalAction('nextCommand', active) },
      { sep: true },
      {
        label: termState.sidebarVisible ? 'Hide Terminal Tabs' : 'Show Terminal Tabs',
        onClick: () => {
          termState.sidebarVisible = !termState.sidebarVisible;
          renderDrawerChrome();
          scheduleFitActive({ focus: true });
          notifyChange();
        },
      },
      ...agentAccessMenuItems(active),
      {
        label: 'Clear Always-Allowed Agent Commands',
        onClick: async () => {
          try {
            const res = await callTool('sidekick_term_approval', { action: 'clear_rules' });
            showToast(`Cleared ${res?.cleared ?? 0} always-allowed command(s)`);
          } catch (err) {
            showToast(`Could not clear: ${err.message}`, 'error');
          }
        },
      },
      { sep: true },
      { label: 'Kill Terminal', disabled: !active, onClick: () => active && closeSession(active.id) },
      {
        label: 'Kill All Terminals',
        danger: true,
        disabled: allSessions().length === 0,
        onClick: () => {
          for (const s2 of allSessions()) closeSession(s2.id);
        },
      },
      ...(openTerminalMonitor
        ? [{ sep: true }, { label: 'Monitor Terminal Sessions…', onClick: () => openTerminalMonitor() }]
        : []),
      { sep: true },
      { label: `Connection: ${active ? transport : 'none'}`, disabled: true },
    ];
  }

  function splitSession(sessionId) {
    if (termState.opening) return;
    const pair = findSessionAndGroup(sessionId);
    if (!pair) return;
    termState.activeGroupId = pair.group.id;
    termState.activeSessionId = pair.session.id;
    openTerminal({ kind: 'local', split: true, targetGroupId: pair.group.id });
  }

  // Daftar semua terminal untuk menu dropdown (dipakai saat sidebar sempit)
  function termListMenuItems() {
    const items = [];
    // names line up: when any group is split every row gets a connector column, blank for lone terminals
    const anySplit = termState.groups.some((g) => g.panes.length > 1);
    for (const g of termState.groups) {
      g.panes.forEach((s, i) => {
        const label = terminalLabel(s);
        const cwdHint = s.subLabel || shortPathName(s.cwd);
        const runningTip = terminalRunningTitle(s);
        const hint = s.alive
          ? (runningTip ? (cwdHint ? `Running · ${cwdHint}` : 'Running') : cwdHint)
          : `Exited ${s.exitCode ?? 0}`;
        items.push({
          label,
          prefix: anySplit ? splitPrefix(i, g.panes.length) || '' : undefined,
          checked: s.id === termState.activeSessionId,
          hint,
          title: `${label}${s.cwd ? ` — ${s.cwd}` : ''}${s.alive ? (runningTip ? ` (${runningTip})` : '') : ` (Exited ${s.exitCode ?? 0})`}`,
          onClick: () => selectSession(s.id),
          actions: [
            {
              icon: TERM_ICONS.split,
              title: `Split Terminal (${IS_MAC ? '⌘\\' : 'Ctrl+Shift+5'})`,
              ariaLabel: `Split ${label}`,
              keepOpen: true,
              onClick: () => splitSession(s.id),
            },
            {
              icon: TERM_ICONS.trash,
              title: 'Kill Terminal',
              ariaLabel: `Kill ${label}`,
              danger: true,
              keepOpen: true,
              onClick: () => closeSession(s.id),
            },
          ],
        });
      });
    }
    if (!items.length) items.push({ label: 'No terminals', disabled: true });
    items.push({ sep: true });
    items.push({
      label: 'New Terminal',
      onClick: () => {
        if (!termState.opening) openTerminal({ kind: 'local', split: false, forceNew: true });
      },
    });
    return items;
  }

  // ---- Rename (F2 / double-click / context menu), like VS Code's terminal list ----
  function startRename(sessionId) {
    const session = findSessionAndGroup(sessionId)?.session;
    if (!session) return;
    termState.renamingId = sessionId;
    termState.renameValue = terminalLabel(session);
    termState.renameFocus = true;
    renderDrawerChrome();
  }

  function finishRename(commit) {
    const id = termState.renamingId;
    if (!id) return;
    termState.renamingId = null;
    const session = findSessionAndGroup(id)?.session;
    const title = String(termState.renameValue || '').trim().slice(0, 60);
    if (commit && session && title && title !== terminalLabel(session)) {
      session.title = title;
      session.customTitle = true;
      callTool('sidekick_term_io', { action: 'rename', sessionId: id, data: title }).catch((err) => showToast(err.message, 'error'));
    }
    renderDrawerChrome();
  }

  function bindRenameInput(root) {
    const input = root.querySelector('[data-term-rename]');
    if (!input) return;
    input.oninput = () => {
      termState.renameValue = input.value;
    };
    input.onclick = (e) => e.stopPropagation();
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        finishRename(e.key === 'Enter');
      }
    };
    input.onblur = () => {
      // A re-render replaces the input (blur on a detached node): only a real focus loss commits
      if (input.isConnected) finishRename(true);
    };
    input.focus();
    if (termState.renameFocus) {
      termState.renameFocus = false;
      input.select();
    }
  }

  function mount() {
    const sidebarEl = $('termSidebar');
    if (sidebarEl) {
      // The first click re-renders the list, so the browser never raises `dblclick`: time it here
      let lastRowClick = { id: null, at: 0 };
      sidebarEl.oncontextmenu = (e) => {
        const row = e.target.closest('[data-term-select]');
        if (!row || !openContextMenu) return;
        e.preventDefault();
        e.stopPropagation();
        const id = row.dataset.termSelect;
        openContextMenu(e, [
          { label: 'Rename…', hint: 'F2', onClick: () => startRename(id) },
          { label: 'Split Terminal', onClick: () => splitSession(id) },
          {
            label: 'Copy Sidekick ID',
            onClick: () => copyPlainText(id, `Copied Sidekick ID: ${id}`),
          },
          { sep: true },
          { label: 'Kill Terminal', danger: true, onClick: () => closeSession(id) },
        ]);
      };
      sidebarEl.onclick = (e) => {
        const splitBtn = e.target.closest('[data-term-split-id]');
        if (splitBtn) {
          e.stopPropagation();
          splitSession(splitBtn.dataset.termSplitId);
          return;
        }
        const closeBtn = e.target.closest('[data-term-close]');
        if (closeBtn) {
          e.stopPropagation();
          closeSession(closeBtn.dataset.termClose);
          return;
        }
        const row = e.target.closest('[data-term-select]');
        if (!row || e.target.closest('input')) return;
        const id = row.dataset.termSelect;
        const isDouble = lastRowClick.id === id && e.timeStamp - lastRowClick.at < 450;
        lastRowClick = { id: isDouble ? null : id, at: e.timeStamp };
        if (isDouble) startRename(id);
        else selectSession(id);
      };
      sidebarEl.onkeydown = (e) => {
        if (e.key === 'F2' && e.target.dataset.termSelect) {
          e.preventDefault();
          e.stopPropagation();
          startRename(e.target.dataset.termSelect);
          return;
        }
        if ((e.key === 'Enter' || e.key === ' ') && e.target.dataset.termSelect) {
          e.preventDefault();
          selectSession(e.target.dataset.termSelect);
        }
      };
    }

    const compactEl = $('termCompactTabs');
    if (compactEl) {
      compactEl.onclick = (e) => {
        const btn = e.target.closest('[data-term-list-toggle]');
        if (!btn || !openContextMenu) return;
        // Stop here so the document-level click handler doesn't close the menu right away
        e.stopPropagation();
        openListMenu(btn);
      };
    }

    const btnNew = $('btnTermNew');
    if (btnNew) {
      btnNew.onclick = () => {
        if (termState.opening) return;
        openTerminal({ kind: 'local', split: false, forceNew: true });
      };
    }

    // VS Code's "Launch Profile..." dropdown next to + : shells, split, terminal settings
    const btnProfiles = $('btnTermProfiles');
    if (btnProfiles && openContextMenu) {
      btnProfiles.onclick = (e) => {
        e.stopPropagation();
        openContextMenu(btnProfiles, profileMenuItems());
      };
    }

    // "Views and More Actions..." (…)
    const btnMore = $('btnTermMore');
    if (btnMore && openContextMenu) {
      btnMore.onclick = (e) => {
        e.stopPropagation();
        openContextMenu(btnMore, moreMenuItems());
      };
    }

    const btnMax = $('btnTermMax');
    if (btnMax) {
      btnMax.onclick = () => {
        termState.maximized = !termState.maximized;
        renderDrawerChrome();
        scheduleFitActive({ focus: true });
        notifyChange();
      };
    }

    const btnClose = $('btnTermClose');
    if (btnClose) {
      btnClose.onclick = () => {
        termState.open = false;
        renderDrawerChrome();
        notifyChange();
      };
    }

    // Width of the terminals list: drag its left edge, double-click to reset
    const listSash = $('termSidebarSash');
    if (listSash) {
      const setListWidth = (px) => {
        const bodyWidth = listSash.parentElement?.getBoundingClientRect?.().width || 0;
        termState.sidebarWidth = clampSidebarWidth(px, bodyWidth);
        $('terminalDrawer')?.style.setProperty('--sk-term-sidebar-w', `${termState.sidebarWidth}px`);
        scheduleFitActive();
      };
      wireSashDrag(listSash, {
        move: (e) => {
          const rect = listSash.parentElement?.getBoundingClientRect?.();
          if (rect) setListWidth(rect.right - e.clientX);
        },
        end: () => {
          saveSidebarWidth(termState.sidebarWidth);
          scheduleFitActive({ focus: true });
        },
      });
      listSash.ondblclick = () => {
        setListWidth(SIDEBAR_DEFAULT_WIDTH);
        saveSidebarWidth(termState.sidebarWidth);
        scheduleFitActive({ focus: true });
      };
    }

    // Resize sash for terminal drawer (vertical split when right-docked, horizontal when bottom-docked)
    const sash = $('termSash');
    if (sash) {
      wireSashDrag(sash, {
        move: (e) => {
          const pane = $('editorPane');
          if (!pane) return;
          let rect = pane.getBoundingClientRect();
          // When narrow-sidebar uses display: contents on #editorPane, measure #workbenchContent instead
          if (rect.height === 0 && pane.parentElement) {
            rect = pane.parentElement.getBoundingClientRect();
          }
          if (isRightDocked()) {
            const maxW = Math.max(260, Math.floor(rect.width * 0.72));
            const nextW = Math.max(240, Math.min(maxW, Math.floor(rect.right - e.clientX)));
            termState.width = nextW;
            $('terminalDrawer').style.width = `${nextW}px`;
          } else {
            const maxH = Math.max(160, Math.floor(rect.height * 0.8));
            const nextH = Math.max(120, Math.min(maxH, Math.floor(rect.bottom - e.clientY)));
            termState.height = nextH;
            $('terminalDrawer').style.height = `${nextH}px`;
          }
          scheduleFitActive();
        },
        end: () => {
          scheduleFitActive({ focus: true });
          notifyChange();
        },
      });
    }

    const viewport = $('termViewport');
    if (viewport && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (termState.open) scheduleFitActive();
      });
      resizeObserver.observe(viewport);
    }

    try {
      applyTermBackground(currentXtermTheme(getSettings?.()?.terminalTheme));
    } catch {}
    renderDrawerChrome();
  }

  function disposeAll() {
    drawerVisibility.cancel($('terminalDrawer'));
    closeListMenu();
    if (fitFrame) {
      cancelAnimationFrame(fitFrame);
      fitFrame = null;
    }
    try {
      resizeObserver?.disconnect();
    } catch {}
    resizeObserver = null;
    if (controlWs) {
      try {
        controlWs.onopen = null;
        controlWs.onmessage = null;
        controlWs.onerror = null;
        controlWs.onclose = null;
        controlWs.close();
      } catch {}
      controlWs = null;
      controlWsConnected = false;
    }
    for (const s of allSessions()) {
      detachClientPane(s.id);
    }
  }

  return {
    mount,
    disposeAll,
    openTerminal,
    closeSession,
    selectSession,
    hasSession: (id) => Boolean(findSessionAndGroup(id)),
    openDrawer,
    showDrawer,
    toggleDrawer,
    sendToActive,
    syncTheme,
    syncLayout: () => {
      renderDrawerChrome();
      scheduleFitActive();
    },
    applySettings,
    syncWithServer,
    applyAgentEvents,
    syncAgentEvents,
    isControlWsConnected: () => controlWsConnected,
    openFind: () => findCtrl.open(),
    isOpen: () => termState.open,
    getHeight: () => termState.height,
    getLayout,
    getCounts: () => {
      const all = allSessions();
      return {
        total: all.length,
        live: all.filter((s) => s.alive).length,
        groups: termState.groups.length,
      };
    },
  };
}
