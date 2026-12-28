import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { esc, highlightLine } from '../highlight.mjs';
import { setRuntimeFetcher } from './runtime_payload.mjs';
import { createTerminalController } from './terminal_drawer.mjs';
import { createBottomPanel } from './bottom_panel.mjs';
import { createOutputLog } from './output_log.mjs';
import { createTerminalMonitorController } from './terminal_monitor.mjs';
import { createHostsAndSftpController } from './hosts_sftp.mjs';
import { createVpnController } from './vpn_view.mjs';
import { ENV_LABEL, envForHost, envFromText, pickTabForView, pickupItems } from './work_area.mjs';
import { createApiController } from './api_view.mjs';
import { createDbController } from './db_view.mjs';
import { createSshTabController, getSshTabIndicator } from './ssh_tab.mjs';
import { createServicesController } from './services_view.mjs';
import { createSystemMonitor } from './system_monitor.mjs';
import {
  collectPreviewLineMarkers,
  computeEditorScrollTarget,
  computePreviewScrollTop,
  getPreviewKind,
  isMediaOnlyPreviewKind,
  renderRichPreviewBody,
  shouldDefaultToPreview,
} from './rich_preview.mjs';
import { createDragContextController, toFileUri } from './drag_context.mjs';
import { createCodeEditorController } from './code_editor.mjs';
import { createExplorerController } from './explorer.mjs';
import { setExplorerDensity } from './explorer_model.mjs';
import { buildPathMenuItems, revealLabel } from './path_menu.mjs';
import { createSearchController } from './search_view.mjs';
import { createGitUi } from './git_ui.mjs';
import { bindPlan, buildCommitPayload, createPlanState, groupContents, groupPatch, renderPlanHtml } from './split_plan.mjs';
import { createDiffView } from './diff_view.mjs';
import { createEditorGit } from './editor_git.mjs';
import {
  getTabSidekickId,
  mergeSessionTabsOnConflict,
  selectTabKeysToClose,
  syncSidebarForActiveTab,
  toggleTabPinned,
} from './tab_actions.mjs';
import {
  SETTINGS_STORAGE_KEY,
  SIDEBAR_MODE_CHOICES,
  WORKBENCH_LAYOUT_CHOICES,
  computeCodeLineHeight,
  createSettingsController,
  resolveXtermTheme,
} from './settings_view.mjs';
import { fileLimits } from '../file_limits.mjs';
import { LIGHT_UI_THEMES } from './monaco_host.mjs';
import { copyTextReliable, installClipboardBridge, isTerminalFindShortcut } from './terminal_copy.mjs';
import { ci } from './codicons.mjs';
import { fileIconFor, folderIconFor } from './file_icons.mjs';
import { createToastManager } from './toast.mjs';
import {
  buildCommandPaletteItems,
  filterCommandItems,
  isCommandPaletteShortcut,
} from './command_palette.mjs';
import { wireSashDrag } from './sash_drag.mjs';
import { trapDialogTab, wireTabBarKeys } from './focus_trap.mjs';
import { createAgentApprovalDialog } from './agent_approval.mjs';
import { buildIssueUrl } from './error_report.mjs';
import { createErrorCenter, createServerWatch, describeCalls, describeError, isConnectionError } from './error_center.mjs';
import { createRefreshGuard } from './refresh_guard.mjs';
import { installScrollMemory } from './scroll_memory.mjs';
import { createPanelVisibilitySync, createSidebarRowEnterObserver } from './motion.mjs';

const $ = (id) => document.getElementById(id);
const IS_MAC = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '');
const IS_WIN = typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent || '');
const UI_PLATFORM = IS_MAC ? 'mac' : IS_WIN ? 'win' : 'linux';
// Shared AbortController so hotSwapDocument() tears down every window listener cleanly on reload
const windowAbort = new AbortController();
if (typeof window !== 'undefined') {
  try {
    window.__skCleanup?.();
  } catch {}
  window.__skWindowSignal = windowAbort.signal;
  window.__skCleanup = () => windowAbort.abort();
}
if (typeof document !== 'undefined' && document.documentElement) installScrollMemory(document, { signal: windowAbort.signal });

const ICONS = {
  chevronRight: ci('chevron-right'),
  chevronDown: ci('chevron-down'),
  folderClosed: folderIconFor(''),
  folderOpen: ci('folder-opened'),
  refresh: ci('refresh'),
  collapseAll: ci('collapse-all'),
  folderSwitch: ci('folder-opened'),
  folderAdd: ci('new-folder'),
  fileAdd: ci('new-file'),
  clear: ci('clear-all'),
  branch: ci('git-branch'),
  expandAll: ci('expand-all'),
  ellipsis: ci('ellipsis'),
  replace: ci('replace'),
  replaceAll: ci('replace-all'),
  ignoreFiles: ci('exclude'),
  sparkle: ci('sparkle'),
  check: ci('check'),
  plus: ci('add'),
  minus: ci('remove'),
  discard: ci('discard'),
  openFile: ci('go-to-file'),
  sync: ci('sync'),
  cloudUpload: ci('cloud-upload'),
  dismiss: ci('close'),
};

function fileIconSvg(name, ext) {
  // "Symbols" file icon theme, as used by Antigravity IDE
  return fileIconFor(name, ext);
}

const treeKey = (ws, rel = '') => `${ws}::${rel}`;

// ---- Application State ----
import {
  createGroups,
  findReplaceablePreview,
  focusGroup,
  groupOf,
  joinGroups,
  moveTab,
  mruKeys,
  neighbourAfterClose,
  normalizeGroups,
  popClosed,
  rememberClosed,
  restoreGroups,
  serializeGroups,
  splitGroups,
  tabsInGroup,
} from './editor_groups.mjs';
import { createGroupView } from './group_view.mjs';

const state = {
  hydrated: false,
  isGlobalView: false,
  userClearedWorkspace: false,
  conversationId: null,
  userPinned: false,
  workspace: '',
  workspaceName: '',
  terminalDefaultCwd: '',
  workspaces: [],
  roots: [], // [{ workspace, name, entries, git }]
  gitRepos: [], // dynamically discovered Git repositories [{ workspace, name, git }]
  collapsedRoots: new Set(),
  activeView: 'explorer', // 'explorer' | 'search' | 'git'
  sidebarCollapsed: false,
  sidebarWidth: 280,
  isNarrow: false,
  narrowMode: 'sidebar', // 'sidebar' | 'viewer'

  // Explorer tree cache: `${workspace}::${relPath}` -> entries[]
  treeChildren: new Map(),
  expandedDirs: new Set(),
  loadingDirs: new Set(),
  selectedTreeKey: null,

  // Git state (primary + per-root)
  git: { isRepo: false, branch: null, ahead: 0, behind: 0, hasCommits: false, totalChanges: 0, staged: [], unstaged: [], merged: [] },
  collapsedGitSections: new Set(),
  expandedGitSections: new Set(), // repos the user opened even though they are clean
  gitGraphWs: null,
  gitGraphOpen: false,
  gitGraphHeight: 220,
  gitReposScrollTop: 0,
  gitGraphScrollTop: 0,
  commitMessages: new Map(), // workspace -> string
  generatingCommitWs: new Set(),
  busyGitWs: new Set(),
  gitConfirm: null, // { ws, kind, label, payload }
  commitPlan: null, // { ws, batchId, target, source, groups: [{ id, scope, files, relPaths, message, included }] }
  gitLogByWs: new Map(), // workspace -> { loading, loaded, commits: [] }

  // Search state (VS Code / Antigravity parity)
  searchQuery: '',
  searchReplace: '',
  searchReplaceOpen: false,
  searchDetailsOpen: false,
  searchCase: false,
  searchWholeWord: false,
  searchRegex: false,
  searchPreserveCase: false,
  searchInclude: '',
  searchExclude: '',
  searchUseIgnoreFiles: true,
  searchLoading: false,
  searchError: null,
  searchResult: null,
  searchConfirmReplaceAll: false,
  collapsedSearchFiles: new Set(),

  // Open Tabs: { key, kind: 'file'|'diff'|'commit', workspace, workspaceName, relPath, name, data, highlightLine, selStart, selEnd, loading, error, stale }
  tabs: [],
  activeTabKey: null,
  groups: createGroups(), // editor groups, MRU and recently closed (see editor_groups.mjs)

  // Workspaces & Palette
  recentWorkspaces: [],
  clientRoots: [],
  quickFilesCache: null,
  quickFilesTruncated: false,
  paletteMode: null, // 'quickOpen' | 'folderPicker' | 'folderAdder' | 'branchPicker' | null
  paletteBrowse: null,
  paletteBranches: null,
  paletteBranchWs: '',
  paletteActiveIndex: 0,

  // Host Capabilities
  hostCaps: {},
  canToggleAuxPane: true,
};

const sidebarTabSync = { lastTabKey: null, returnView: null };

// ---- MCP App Bridge with 3-slot concurrency queue (Antigravity cap is 4) ----
const app = new App({ name: 'Sidekick', version: '0.1.0' }, {});
let inFlight = 0;
const callQueue = [];

function isTransientFetchError(err) {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /Failed to fetch|NetworkError|ERR_NETWORK_CHANGED|network changed/i.test(msg);
}

// In-flight calls, so a server restart can fail them fast instead of leaving them stuck in the queue.
const inFlightCalls = new Set();
// Set up right after the toast manager; callTool uses it to check on a server that looks stuck.
let serverWatch = null;
const SLOW_CALL_MS = 20000;
const HOST_MAX_CALLS = 4;

/**
 * Call a Sidekick tool through the host. opts.timeoutMs bounds the request; opts.priority skips the
 * 3-slot queue (used by the reload flow, which must not wait behind calls stuck on a dead server).
 */
function callTool(name, args = {}, opts = {}) {
  const { timeoutMs = 0, priority = false, probe = false } = opts;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let controller = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    if (timeoutMs > 0) {
      // The deadline covers waiting in the queue too, and says what is clogging it.
      timer = setTimeout(() => {
        const now = Date.now();
        const busy = [...inFlightCalls].map((e) => `${e.name} ${Math.round((now - e.startedAt) / 1000)}s`).join(', ');
        const err = new Error(
          `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${name} (in flight: ${busy || 'none'}; queued: ${callQueue.length})`,
        );
        finish(reject, err);
        if (!probe) serverWatch?.suspect(err.message);
        try {
          controller?.abort(err);
        } catch {
          // ignore
        }
      }, timeoutMs);
    }
    const run = async () => {
      if (settled) {
        // Gave up while queued: pass the slot on without calling the server.
        const next = callQueue.shift();
        if (next) next();
        return;
      }
      inFlight++;
      controller = new AbortController();
      const entry = { name, controller, startedAt: Date.now() };
      inFlightCalls.add(entry);
      // Many calls are legitimately slow (push, rebuild, queries): this only probes the server, see createServerWatch
      const slowTimer = probe ? null : setTimeout(() => serverWatch?.suspect(`${name} has not answered for ${SLOW_CALL_MS / 1000}s`), SLOW_CALL_MS);
      const reqOpts = { signal: controller.signal };
      if (timeoutMs > 0) reqOpts.timeout = timeoutMs;
      try {
        let res;
        try {
          res = await app.callServerTool({ name, arguments: args }, reqOpts);
        } catch (firstErr) {
          // When macOS switches VPN utun routes, Chromium aborts in-flight localhost fetches with "Failed to fetch".
          // Wait briefly for the socket pool to settle and retry once for read/status/sync calls.
          const isVpnMutate =
            name === 'sidekick_vpn' && ['toggle', 'start', 'stop'].includes(args?.action);
          if (!isVpnMutate && isTransientFetchError(firstErr)) {
            await new Promise((r) => setTimeout(r, 450));
            res = await app.callServerTool({ name, arguments: args }, reqOpts);
          } else {
            throw firstErr;
          }
        }
        if (res?.isError) {
          const msg = res?.structuredContent?.error || res?.content?.[0]?.text || 'Tool call failed';
          const err = new Error(msg);
          if (res?.structuredContent?.detail) err.detail = res.structuredContent.detail;
          finish(reject, err);
        } else {
          finish(resolve, res?.structuredContent ?? {});
        }
      } catch (err) {
        const failure = controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : err;
        if (!probe && !controller.signal.aborted && isConnectionError(failure)) serverWatch?.suspect(`${name} failed: ${failure.message}`);
        finish(reject, failure);
      } finally {
        clearTimeout(slowTimer);
        inFlightCalls.delete(entry);
        inFlight--;
        const next = callQueue.shift();
        if (next) next();
      }
    };
    // Background calls keep one slot free; priority calls may take it but never exceed the host cap,
    // or Antigravity stalls the whole bridge (refresh used to fire 4 priority list_dir calls at once).
    if (inFlight < 3 || (priority && inFlight < HOST_MAX_CALLS)) run();
    else if (priority) callQueue.unshift(run);
    else callQueue.push(run);
  });
}

/** Calls made because the user opened or refreshed a tab: they skip the background queue and give up after 25s. */
function tabCallTool(name, args = {}, opts = {}) {
  return callTool(name, args, { priority: true, timeoutMs: 25000, ...opts });
}
setRuntimeFetcher((args) => tabCallTool('sidekick_ui_runtime', args));

/** Fail every pending tool call (and queued one) — used when the MCP server process is replaced. */
function abortPendingToolCalls(reason = 'Sidekick server restarted') {
  for (const entry of [...inFlightCalls]) {
    try {
      entry.controller.abort(new Error(reason));
    } catch {
      // ignore
    }
  }
}

const toggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

// Every notification is also kept (capped, in memory) in the bottom panel's Output view
const outputLog = createOutputLog();

const toastMgr = createToastManager({
  region: $('toastRegion'),
  politeLive: $('toastLivePolite'),
  assertiveLive: $('toastLiveAssertive'),
  onShow: (entry) => outputLog.add(entry),
});

function showToast(msg, opts) {
  const text = msg instanceof Error ? msg.message : String(msg ?? '');
  const type = typeof opts === 'string' ? opts : opts?.type;
  // A long failure (git, build, SSH output) does not fit a toast: offer the whole text in the error dialog
  if (type === 'error' && !opts?.action && (text.length > 140 || text.trim().includes('\n'))) {
    const action = { label: 'Details', onClick: () => errorCenter.report({ force: true, title: 'Operation failed', reason: text.trim().split('\n')[0].slice(0, 300), detail: text }) };
    return toastMgr.showToast(msg, { ...(typeof opts === 'object' ? opts : { type }), action });
  }
  return toastMgr.showToast(msg, opts);
}

const errorCenter = createErrorCenter({
  copyText: async (text) => {
    if (!(await copyTextReliable(text))) throw new Error('Clipboard blocked');
  },
  reportIssue: (report) => {
    const tabs = state.tabs.flatMap((t) => [t.name, t.workspaceName]);
    const folders = [...state.workspaces, ...state.roots.map((r) => r.name), ...state.gitRepos.map((r) => r.name)];
    const names = [...tabs, ...folders.map((f) => String(f || '').split(/[\\/]/).pop())];
    return openExternalUrl(buildIssueUrl({ ...report, names, version: updateState.currentVersion, platform: UI_PLATFORM }));
  },
  getContext: () => {
    const tab = state.tabs.find((t) => t.key === state.activeTabKey);
    return [tab ? `Active tab: ${tab.kind} ${tab.relPath || tab.name || ''}` : 'Active tab: none', describeCalls([...inFlightCalls], callQueue.length)].join('\n');
  },
});

const restartAction = {
  label: 'Restart Server',
  run: async () => {
    await reloadPlugin({ rebuild: false, restartServer: true });
    return !serverWatch.isDown(); // keep the dialog while the server is still gone
  },
};

serverWatch = createServerWatch({
  ping: () => callTool('sidekick_settings', { action: 'get' }, { priority: true, probe: true, timeoutMs: 8000 }),
  isPaused: () => !appConnected || reloadingPlugin || updateState.updating || document.visibilityState === 'hidden',
  onDown: (why, err) =>
    errorCenter.report({
      key: 'server-down',
      force: true,
      title: 'Sidekick server is not responding',
      reason: `${why}. Two follow-up checks also got no answer. This dialog closes by itself if the server comes back.`,
      detail: `First symptom: ${why}\nLast check: ${err.message}`,
      actions: [restartAction, { label: 'Try Again', run: () => serverWatch.retry() }],
    }),
  onUp: () => {
    errorCenter.resolve('server-down');
    showToast('Sidekick server is responding again', 'success');
  },
});

if (typeof window !== 'undefined') {
  errorCenter.install({
    signal: windowAbort.signal,
    actions: [{ label: 'Reload Sidekick', run: () => reloadPlugin({ rebuild: false, restartServer: false }) }],
    onConnectionError: (err) => serverWatch.suspect(err.message),
  });
  window.addEventListener('sidekick:slow', (e) => errorCenter.note(String(e.detail)), { signal: windowAbort.signal });
}

let lastHostTheme = 'dark';
let lastHostVars = null;

function applyTheme(ctx) {
  if (ctx?.theme) {
    lastHostTheme = ctx.theme === 'light' ? 'light' : 'dark';
  }
  if (ctx?.styles?.variables) {
    lastHostVars = ctx.styles.variables;
  }
  const pref = typeof settingsCtrl !== 'undefined' ? settingsCtrl.getSettings().theme : 'auto';
  const effectiveTheme = pref !== 'auto' ? pref : lastHostTheme;
  if (ctx?.theme || pref !== 'auto' || !ctx) {
    const mode = LIGHT_UI_THEMES.has(effectiveTheme) ? 'light' : 'dark';
    applyDocumentTheme(mode);
    document.documentElement.dataset.theme = effectiveTheme;
    document.documentElement.dataset.themeMode = mode;
    document.documentElement.style.background = '';
    document.documentElement.style.colorScheme = mode;
    if (document.body) {
      document.body.style.background = '';
      document.body.style.color = '';
    }
    const metaCs = document.querySelector('meta[name="color-scheme"]');
    if (metaCs) metaCs.setAttribute('content', mode);
    if (mode === 'light') {
      const ov = $('skBootOverlay');
      if (ov) {
        ov.style.background = 'var(--sk-editor-bg, #f4f5f7)';
        ov.style.color = 'var(--sk-text-muted, #525866)';
      }
    }
  }
  if (pref === 'auto' && (ctx?.styles?.variables || lastHostVars)) {
    applyHostStyleVariables(ctx?.styles?.variables || lastHostVars);
  }
  const termThemeId = typeof settingsCtrl !== 'undefined' ? settingsCtrl.getSettings().terminalTheme : 'auto';
  const termBg = resolveXtermTheme(termThemeId, document.documentElement.dataset.theme).background;
  document.documentElement.style.setProperty('--sk-term-bg', termBg);
  if (typeof terminalCtrl !== 'undefined') terminalCtrl.syncTheme();
  if (typeof sshTabCtrl !== 'undefined') sshTabCtrl.syncTheme();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let workbenchRevealed = false;
let initialBootInFlight = true;
let initialHydrationPromise = Promise.resolve();
let initialTermSyncPromise = null;

function setBootLabel(text) {
  const el = document.querySelector('#skBootOverlay .sk-boot-label');
  if (el && typeof text === 'string' && text) el.textContent = text;
}

function trackInitialHydration(promise) {
  if (!promise) return;
  initialHydrationPromise = Promise.allSettled([initialHydrationPromise, promise]);
}

function revealWorkbench() {
  if (workbenchRevealed) return;
  workbenchRevealed = true;
  const shell = $('app');
  if (shell) shell.classList.add('ready');
  const overlay = $('skBootOverlay');
  if (overlay) {
    overlay.classList.add('hidden');
    setTimeout(() => overlay.remove(), 160);
  }
}

function openSftpTabInWorkbench(host, sftpState) {
  const hostKey = host.id || `${host.username || ''}@${host.hostname}:${host.port || 22}`;
  const key = `sftp:${hostKey}`;
  let tab = state.tabs.find((t) => t.key === key);
  if (!tab) {
    tab = {
      key,
      kind: 'sftp',
      workspace: null,
      workspaceName: 'SFTP',
      relPath: `${host.username ? `${host.username}@` : ''}${host.hostname}:${host.port || 22}`,
      name: `${host.label || host.hostname}`,
      sftp: sftpState,
      loading: false,
      error: null,
      stale: false,
    };
    state.tabs.push(tab);
  }
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  return tab;
}

function isSidebarOverlay(s = typeof settingsCtrl !== 'undefined' ? settingsCtrl.getSettings() : null) {
  const mode = s?.sidebarMode || document.documentElement.dataset.sidebarMode || 'auto';
  const layout = s?.workbenchLayout || document.documentElement.dataset.layout || 'classic';
  if (mode === 'overlay') return true;
  if (mode === 'docked') return false;
  return layout === 'focus' || state.isNarrow;
}

function applyLayoutToDocument(s) {
  const layout = s?.workbenchLayout || 'classic';
  const sidebarMode = s?.sidebarMode || 'auto';
  const sidebarSide = s?.sidebarSide || 'right';
  const terminalDock = s?.terminalPosition || 'bottom';
  if (typeof window !== 'undefined') state.isNarrow = window.innerWidth < 560;
  const overlay = isSidebarOverlay(s);
  const rootEl = document.documentElement;
  rootEl.dataset.layout = layout;
  rootEl.dataset.sidebarMode = sidebarMode;
  rootEl.dataset.sidebarOverlay = overlay ? '1' : '0';
  rootEl.dataset.sidebarSide = sidebarSide;
  rootEl.dataset.terminalDock = terminalDock;
  const layoutBtn = $('btnLayoutSwitch');
  if (layoutBtn) {
    const label = WORKBENCH_LAYOUT_CHOICES.find((x) => x.value === layout)?.label || layout;
    const modeLabel = SIDEBAR_MODE_CHOICES.find((x) => x.value === sidebarMode)?.label || sidebarMode;
    layoutBtn.title = `Switch Workbench Layout (${label} · Sidebar: ${modeLabel})`;
  }
  if ($('app')) updateResponsiveClass();
}

function applySettingsToUi(s) {
  applyLayoutToDocument(s);
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--sk-code-font-size', `${s.editorFontSize}px`);
  rootStyle.setProperty('--sk-code-line-height', `${computeCodeLineHeight(s.editorFontSize)}px`);
  rootStyle.setProperty('--sk-tab-size', String(s.tabSize));
  if (document.body) {
    document.body.classList.toggle('privacy-mode', Boolean(s.privacyMode));
  }
  const reloadBtn = $('btnReloadPlugin');
  if (reloadBtn) reloadBtn.hidden = !s.showReloadPlugin;
  applyTheme(null);
  if (typeof codeEditorCtrl !== 'undefined' && codeEditorCtrl.isWordWrap() !== s.wordWrap) {
    codeEditorCtrl.setWordWrap(s.wordWrap, { silent: true });
  }
  if (typeof codeEditorCtrl !== 'undefined') codeEditorCtrl.applySettings();
  if (typeof terminalCtrl !== 'undefined') {
    terminalCtrl.applySettings(s);
    terminalCtrl.syncLayout?.();
  }
  if (typeof sshTabCtrl !== 'undefined') sshTabCtrl.applySettings(s);
  if (typeof renderActivityBar === 'function' && $('sidebar')) renderActivityBar();
  if (typeof renderStatusBar === 'function' && $('statusPrivacy')) renderStatusBar();
  if (typeof systemMonitor !== 'undefined') systemMonitor.setPillEnabled(s.showSystemStats !== false);
  if (document.body) document.body.dataset.indentGuides = s.explorerIndentGuides || 'onHover';
  if (document.body) document.body.dataset.explorerDensity = s.explorerDensity || 'comfortable';
  setExplorerDensity(s.explorerDensity);
  const explorerSig = `${s.explorerCompactFolders}|${s.explorerFileNesting}|${s.explorerStickyScroll}|${s.explorerProblems}|${s.explorerDensity}`;
  if (lastExplorerSettingsSig !== null && explorerSig !== lastExplorerSettingsSig && typeof renderSidebar === 'function') {
    renderSidebar();
  }
  lastExplorerSettingsSig = explorerSig;
  if (lastFilesExclude !== null && s.filesExclude !== lastFilesExclude && state.workspaces.length) {
    // The server applies files.exclude while listing; refresh once the new settings are persisted
    setTimeout(() => refreshWorkspace(), 400);
  }
  lastFilesExclude = s.filesExclude;
}

let lastExplorerSettingsSig = null;
let lastFilesExclude = null;

function togglePrivacyMode() {
  const next = !settingsCtrl.getSettings().privacyMode;
  settingsCtrl.updateSetting('privacyMode', next);
  if (state.activeTabKey === 'settings') renderViewer();
  showToast(`Privacy Mode: ${next ? 'On' : 'Off'}`);
}

const settingsCtrl = createSettingsController({
  state,
  onSettingsChange: (s) => applySettingsToUi(s),
  persistSettings: (s) =>
    callTool('sidekick_settings', { action: 'save', settings: s }).catch((e) =>
      showToast(`Settings not saved: ${e?.message || e}`, 'error'),
    ),
  onReloadPlugin: () => reloadPlugin({ rebuild: true, restartServer: true }),
  isReloading: () => reloadingPlugin,
  getUpdateState: () => updateState,
  onCheckUpdate: () => checkForUpdates({ force: true, silent: false }),
  onUpdatePlugin: () => updatePlugin(),
  renderAll: () => renderAll(),
  showToast,
});
// The preview viewers and the SFTP size check read their limits from the live settings (Settings → Files & Preview)
fileLimits.setSource(() => settingsCtrl.getSettings());

let lastLiveTermCount = 0;
const agentApprovals = createAgentApprovalDialog({
  decide: (id, decision) => callTool('sidekick_term_approval', { action: 'decide', id, decision }),
});

// Set once the bottom panel exists (just after the Explorer); the terminal and the Explorer report to it
let bottomPanelCtrl = null;

const terminalCtrl = createTerminalController({
  callTool,
  onApprovals: (list) => agentApprovals.update(list),
  onRevealTerminal: () => bottomPanelCtrl?.revealTerminal(),
  getWorkspace: () => state.workspace,
  getWorkspaces: () => (state.workspaces.length ? state.workspaces : state.workspace ? [state.workspace] : []),
  getDefaultTerminalCwd: () => state.terminalDefaultCwd || state.workspace,
  getSettings: () => settingsCtrl.getSettings(),
  showToast,
  openContextMenu,
  openExternalUrl: (url) => openExternalUrl(url),
  openTerminalSettings: () => settingsCtrl.openSettingsTab(),
  openTerminalMonitor: () => termMonitorCtrl.openTerminalMonitorTab(),
  onStateChange: (info) => {
    renderStatusBar();
    scheduleUiSessionSave();
    if (state.activeTabKey === 'terminals' && typeof termMonitorCtrl !== 'undefined') {
      termMonitorCtrl.refresh({ silent: true });
    }
    const nextLive = info?.liveCount || 0;
    if (
      nextLive !== lastLiveTermCount &&
      state.activeView === 'hosts' &&
      typeof hostsCtrl !== 'undefined' &&
      !hostsCtrl.hasInlinePanel()
    ) {
      lastLiveTermCount = nextLive;
      renderSidebar();
    } else {
      lastLiveTermCount = nextLive;
    }
  },
});

const hostsCtrl = createHostsAndSftpController({
  callTool,
  ICONS,
  fileIconSvg,
  getWorkspace: () => state.workspace,
  showToast,
  openSshTerminal: async (host, opts = {}) => {
    if (state.isNarrow) {
      state.narrowMode = 'viewer';
      updateResponsiveClass();
    }
    await sshTabCtrl.openSshTab(host, opts);
  },
  openLocalTerminal: async (cwd) => {
    try {
      await terminalCtrl.openTerminal({ kind: 'local', cwd, forceNew: true });
    } catch (err) {
      showToast(`Could not open terminal: ${err.message}`);
    }
  },
  openContextMenu: (anchor, items) => openContextMenu(anchor, items),
  openLocalFile: async (absPath) => {
    const clean = String(absPath || '').replace(/\\/g, '/');
    const ws = state.workspaces.find((w) => {
      const norm = w.replace(/\\/g, '/').replace(/\/+$/, '');
      return clean.startsWith(`${norm}/`);
    });
    if (ws) {
      const norm = ws.replace(/\\/g, '/').replace(/\/+$/, '');
      await openFileTab(clean.slice(norm.length + 1), null, ws);
    } else {
      await openWithSystemApp(absPath);
    }
  },
  revealLocalPath: (absPath) => revealInFinder(absPath),
  sendSnippetToTerminal: async (command, opts = {}) => {
    if (opts.all) {
      const sshSent = sshTabCtrl.sendSnippet(command, { run: opts.run !== false, all: true });
      const localLive = terminalCtrl.getCounts().live;
      const localSent = localLive > 0 ? await terminalCtrl.sendToActive(command, opts) : 0;
      return sshSent + localSent;
    }
    const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (activeTab?.kind === 'ssh') {
      if (state.isNarrow) {
        state.narrowMode = 'viewer';
        updateResponsiveClass();
      }
      const sent = sshTabCtrl.sendSnippet(command, opts);
      if (sent > 0) return sent;
    }
    return terminalCtrl.sendToActive(command, opts);
  },
  getLiveTerminalCount: () =>
    terminalCtrl.getCounts().live +
    (typeof sshTabCtrl !== 'undefined' ? sshTabCtrl.getLiveSshCount() : 0),
  openSftpTabInWorkbench,
  openRemoteFile: (opts) => openRemoteFile(opts),
  getHostSessionStates: () => {
    const map = new Map();
    for (const t of state.tabs) {
      if (t.kind === 'ssh' && t.ssh?.host?.id) {
        const hid = t.ssh.host.id;
        const panes = t.ssh.panes || [];
        const hasConn = panes.some((p) => p.sshState === 'connected' && p.alive);
        const hasConnecting = panes.some((p) => p.sshState === 'connecting');
        const hasFail = panes.some((p) => p.sshState === 'failed');
        const prev = map.get(hid)?.state;
        const next = hasConn ? 'connected' : hasConnecting ? 'connecting' : hasFail ? 'failed' : prev || 'disconnected';
        if (prev !== 'connected') map.set(hid, { state: next });
      } else if (t.kind === 'sftp' && t.sftp?.host?.id && t.sftp.connId) {
        map.set(t.sftp.host.id, { state: 'connected' });
      }
    }
    return map;
  },
  rerenderSidebar: () => {
    if (state.activeView === 'hosts') renderSidebar();
  },
  rerenderViewer: () => {
    const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (activeTab?.kind === 'sftp') renderViewer();
    else if (activeTab?.kind === 'ssh') sshTabCtrl.refreshEmbeddedSftp(activeTab);
  },
});

let sshTabSeq = 1;
function openSshTabInWorkbench(host, sshStateObj) {
  const key = `ssh:${sshTabSeq++}`;
  const baseName = sshStateObj.customName || host.label || host.hostname || 'SSH';
  const tab = {
    key,
    kind: 'ssh',
    workspace: null,
    workspaceName: 'SSH',
    relPath: `${host.username ? `${host.username}@` : ''}${host.hostname || host.sshAlias || ''}:${host.port || 22}`,
    name: baseName,
    ssh: sshStateObj,
    loading: false,
    error: null,
    stale: false,
  };
  state.tabs.push(tab);
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  return tab;
}

function isSshTabVisible(tab) {
  return Boolean(tab && (tab.key === state.activeTabKey || (state.groups.open && tab.key === state.groups.otherKey)));
}

function sshTabBadgeHtml(t) {
  if (isSshTabVisible(t)) sshTabCtrl.clearTabUnread(t);
  const sshInd = getSshTabIndicator(t);
  return `<span class="tab-badge">SSH</span>${sshInd ? `<span class="tab-activity-dot is-${esc(sshInd.state)}" title="${esc(sshInd.title)}" aria-label="${esc(sshInd.title)}"></span>` : ''}`;
}

const sshTabCtrl = createSshTabController({
  callTool,
  showToast,
  getSnippets: () => hostsCtrl.getSnippets(),
  getHostById: (id) => hostsCtrl.getHosts().find((h) => h.id === id) || null,
  openEditHost: (hostId) => {
    state.activeView = 'hosts';
    state.sidebarCollapsed = false;
    if (state.isNarrow) state.narrowMode = 'sidebar';
    hostsCtrl.openEditHostById(hostId);
    renderAll();
  },
  openSftpForHost: (host) => hostsCtrl.openSftpForHost(host),
  openRemoteFile: (opts) => openRemoteFile(opts),
  openSshTabInWorkbench,
  closeWorkbenchTab: (key) => closeTabDirect(key),
  getAllSshTabs: () => state.tabs.filter((t) => t.kind === 'ssh'),
  getActiveTab: () => state.tabs.find((t) => t.key === state.activeTabKey) || null,
  isTabVisible: isSshTabVisible,
  rerenderChrome: () => {
    renderTabs();
    if (state.groups.open && tabsInGroup(state, 1 - state.groups.focus).some((t) => t.kind === 'ssh')) {
      groupView.render();
    }
    renderStatusBar();
    if (state.activeView === 'hosts' && !hostsCtrl.hasInlinePanel()) renderSidebar();
  },
  onHostsUpdated: () => hostsCtrl.loadHosts({ force: true, silent: true }),
  getSettings: () => settingsCtrl.getSettings(),
  openContextMenu,
  openTerminalMonitor: () => termMonitorCtrl.openTerminalMonitorTab(),
  createEmbeddedSftpTab: (host) => hostsCtrl.createEmbeddedSftpTab(host),
  connectEmbeddedSftpTab: (embTab) => hostsCtrl.connectEmbeddedSftpTab(embTab),
  renderSftpTabBody: (embTab, bodyEl) => hostsCtrl.renderSftpTabBody(embTab, bodyEl),
  disconnectSftpTab: (embTab) => hostsCtrl.disconnectSftpTab(embTab),
  getHostTunnels: (hostId) => hostsCtrl.getHostTunnels(hostId),
  toggleHostTunnel: (host, index) => hostsCtrl.toggleHostTunnel(host, index),
  testHostConnection: (host) => hostsCtrl.testHostConnection(host),
  openAdminPanel: (mode) => {
    state.activeView = 'hosts';
    state.sidebarCollapsed = false;
    if (state.isNarrow) state.narrowMode = 'sidebar';
    hostsCtrl.openAdminPanel(mode);
    renderAll();
  },
});

const termMonitorCtrl = createTerminalMonitorController({
  state,
  callTool,
  renderAll,
  renderViewer,
  showToast,
  isLocalDrawerSession: (sid) => terminalCtrl.hasSession(sid),
  focusLocalDrawerSession: (sid) => terminalCtrl.selectSession(sid),
  closeLocalDrawerSession: (sid) => terminalCtrl.closeSession(sid),
  findSshTabBySession: (sid) =>
    state.tabs.find((t) => t.kind === 'ssh' && t.ssh?.panes?.some((p) => p.sessionId === sid)) || null,
  focusSshTab: (tab, sid) => {
    if (!tab) return;
    const pane = tab.ssh?.panes?.find((p) => p.sessionId === sid);
    if (pane && tab.ssh) tab.ssh.activePaneId = pane.id;
    state.activeTabKey = tab.key;
    if (state.isNarrow) state.narrowMode = 'viewer';
    renderAll();
    pane?.term?.focus?.();
  },
  closeSshSession: (tab, sid) => sshTabCtrl.closeSshSession(tab, sid),
  attachSession: async (session) => {
    if (!session?.sessionId) return;
    if (session.kind === 'ssh') {
      await sshTabCtrl.attachSshSession(session);
    } else {
      await terminalCtrl.openTerminal({
        kind: 'local',
        existingSessionId: session.sessionId,
        attachOnly: true,
        open: true,
      });
    }
  },
});

function openVpnTabInWorkbench(tunnel) {
  const key = `vpn:${tunnel.id}`;
  let tab = state.tabs.find((t) => t.key === key);
  if (!tab) {
    tab = {
      key,
      kind: 'vpn',
      vpnId: tunnel.id,
      workspace: null,
      workspaceName: 'VPN',
      relPath: tunnel.name,
      name: tunnel.name,
      loading: false,
      error: null,
      stale: false,
    };
    state.tabs.push(tab);
  } else {
    tab.name = tunnel.name;
    tab.relPath = tunnel.name;
  }
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  return tab;
}

function closeVpnTabById(vpnId) {
  closeTab(`vpn:${vpnId}`);
}

// Hosts and connections load with their own page; the VPN page needs both to say what depends on a tunnel
let networkTargetsRequested = false;
function loadNetworkTargetsOnce() {
  if (networkTargetsRequested) return;
  networkTargetsRequested = true;
  queueMicrotask(async () => {
    await Promise.allSettled([hostsCtrl.loadHosts({ silent: true }), dbCtrl.refresh({ silent: true })]);
    if (state.tabs.find((t) => t.key === state.activeTabKey)?.kind === 'vpn') renderViewer();
  });
}

const vpnCtrl = createVpnController({
  callTool,
  ICONS,
  showToast,
  openContextMenu,
  openVpnTabInWorkbench,
  closeVpnTabById,
  getNetworkTargets: () => {
    loadNetworkTargetsOnce();
    return [
      ...hostsCtrl.getHosts().map((h) => ({ view: 'hosts', icon: 'remote-explorer', name: h.label || h.hostname, address: h.proxyJump ? '' : h.hostname })),
      ...dbCtrl
        .getState()
        .connections.filter((c) => c.host && !c.sshHostId)
        .map((c) => ({ view: 'db', icon: 'database', name: c.label || c.name || c.database || c.host, address: c.host })),
    ];
  },
  openView: (view) => activateSidebarView(view, { follow: true }),
  rerenderSidebar: () => {
    if (state.activeView === 'vpn') renderSidebar();
  },
  rerenderViewer: () => {
    const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (activeTab?.kind === 'vpn') renderViewer();
  },
  rerenderChrome: () => {
    renderActivityBar();
    renderStatusBar();
  },
});

function openApiTabInWorkbench(key, req, apiTabState) {
  let tab = state.tabs.find(
    (t) =>
      t.key === key ||
      (t.kind === 'api' && req?.relPath && t.relPath === req.relPath && t.workspace === state.workspace),
  );
  if (!tab) {
    tab = {
      key,
      kind: 'api',
      workspace: state.workspace,
      workspaceName: 'API',
      relPath: req?.relPath || req?.name || 'New Request',
      name: req?.name || 'New Request',
      api: apiTabState,
      loading: false,
      error: null,
      stale: false,
    };
    state.tabs.push(tab);
  }
  state.activeTabKey = tab.key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  return tab;
}

function closeApiTabByKey(key) {
  const match = state.tabs.find(
    (t) =>
      t.key === key ||
      (t.kind === 'api' && t.relPath && key === `api:${t.workspace}::${t.relPath}`),
  );
  if (match) closeTab(match.key);
}

function getApiTabState(key) {
  const match = state.tabs.find(
    (t) =>
      t.key === key ||
      (t.kind === 'api' && t.relPath && key === `api:${t.workspace}::${t.relPath}`),
  );
  return match ? { dirty: Boolean(match.api?.dirty) } : null;
}

const apiCtrl = createApiController({
  callTool,
  getSettings: () => settingsCtrl.getSettings(),
  pickFolder: (opts) => pickNativeFolder(opts),
  revealSidebar: () => activateSidebarView('api'),
  ICONS,
  getWorkspace: () => state.workspace,
  showToast,
  openContextMenu,
  openApiTabInWorkbench,
  closeApiTabByKey,
  getApiTabState,
  rerenderSidebar: () => {
    if (state.activeView === 'api') renderSidebar();
  },
  rerenderViewer: () => {
    const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (activeTab?.kind === 'api') {
      renderViewer();
      renderStatusBar();
    }
  },
});

let dbQuerySeq = 1;

function openDbTableTabInWorkbench(conn, tableObj) {
  const schema = tableObj.schema || (conn.driver === 'sqlite' ? 'main' : 'public');
  const database = tableObj.database || '';
  const key = database
    ? `db-table:${conn.id}:${database}:${schema}:${tableObj.name}`
    : `db-table:${conn.id}:${schema}:${tableObj.name}`;
  let tab = state.tabs.find((t) => t.key === key);
  if (!tab) {
    tab = {
      key,
      kind: 'db-table',
      workspace: conn.source === 'saved' ? null : conn.workspace || state.workspace,
      workspaceName: conn.label,
      relPath: database ? `${database}.${schema}.${tableObj.name}` : `${schema}.${tableObj.name}`,
      name: tableObj.name,
      db: {
        connId: conn.id,
        connLabel: conn.label,
        connSnapshot: conn,
        driver: conn.driver,
        ...(database ? { database } : {}),
        schema,
        table: tableObj.name,
        limit: settingsCtrl.getSettings().dbQueryLimit || 100,
        offset: 0,
        orderBy: '',
        orderDir: 'ASC',
        viewMode: 'data',
        data: null,
        selectedCell: null,
      },
      loading: false,
      error: null,
      stale: false,
    };
    state.tabs.push(tab);
  }
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  return tab;
}

function dbQueryTabTitle(conn, mode, driver) {
  if (mode === 'monitor') return { relPath: `${conn.label} · Monitor`, name: `Monitor: ${conn.label}` };
  if (mode === 'info') return { relPath: `${conn.label} · Server Info`, name: `Info: ${conn.label}` };
  if (mode === 'erd') return { relPath: `${conn.label} · ER Diagram`, name: `ERD: ${conn.label}` };
  if (driver === 'mongodb') return { relPath: `${conn.label} · Shell`, name: `Shell: ${conn.label}` };
  if (driver === 'redis') return { relPath: `${conn.label} · CLI`, name: `CLI: ${conn.label}` };
  return { relPath: `${conn.label} · SQL`, name: `SQL: ${conn.label}` };
}

function openDbQueryTabInWorkbench(conn, initialSql = '', opts = {}) {
  const mode = opts?.mode === 'monitor' ? 'monitor' : opts?.mode === 'info' ? 'info' : opts?.mode === 'erd' ? 'erd' : 'query';
  const database = opts?.database || (conn.driver === 'postgres' ? conn.database || '' : '');
  if (mode === 'info' || mode === 'erd') {
    const existing = state.tabs.find(
      (t) =>
        t.kind === 'db-query' &&
        t.dbQuery?.connId === conn.id &&
        t.dbQuery?.mode === mode &&
        (mode !== 'erd' || (t.dbQuery?.database || '') === database),
    );
    if (existing) {
      state.activeTabKey = existing.key;
      renderAll();
      return existing;
    }
  }
  const key = `db-query:${conn.id}:${dbQuerySeq++}`;
  const title = dbQueryTabTitle(conn, mode, conn.driver);
  const tab = {
    key,
    kind: 'db-query',
    workspace: conn.source === 'saved' ? null : conn.workspace || state.workspace,
    workspaceName: conn.label,
    relPath: mode === 'erd' && database ? `${title.relPath} (${database})` : title.relPath,
    name: mode === 'erd' && database ? `${title.name} (${database})` : title.name,
    dbQuery: {
      connId: conn.id,
      connLabel: conn.label,
      driver: conn.driver,
      ...(database ? { database } : {}),
      mode,
      sql: initialSql,
      limit: conn.driver === 'mongodb' ? 50 : settingsCtrl.getSettings().dbQueryLimit || 100,
      running: false,
      result: null,
      error: null,
      selectedCell: null,
    },
    loading: false,
    error: null,
    stale: false,
  };
  state.tabs.push(tab);
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  return tab;
}

function closeDbTabsForConnection(connId) {
  const toClose = state.tabs
    .filter(
      (t) =>
        (t.kind === 'db-table' && t.db?.connId === connId) ||
        (t.kind === 'db-query' && t.dbQuery?.connId === connId),
    )
    .map((t) => t.key);
  for (const k of toClose) closeTab(k);
}

const dbCtrl = createDbController({
  callTool,
  ICONS,
  openContextMenu: (anchor, items) => openContextMenu(anchor, items),
  getWorkspaces: () => (state.workspaces.length ? state.workspaces : state.workspace ? [state.workspace] : []),
  showToast,
  openDbTableTabInWorkbench,
  openDbQueryTabInWorkbench,
  closeDbTabsForConnection,
  getSshHosts: () => hostsCtrl.getHosts(),
  rerenderSidebar: () => {
    if (state.activeView === 'db') renderSidebar();
  },
  rerenderViewer: () => {
    const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (activeTab?.kind === 'db-table' || activeTab?.kind === 'db-query') {
      renderViewer();
    }
  },
  rerenderStatus: () => renderStatusBar(),
  onSessionChange: () => scheduleUiSessionSave(),
});

async function openExternalUrl(url) {
  if (!url) return;
  try {
    if (state.hostCaps?.openLinks && typeof app.openLink === 'function') {
      await app.openLink({ url });
      return;
    }
  } catch {
    // Fallback to clipboard copy
  }
  await copyTextToClipboard(url, `Copied ${url}`);
}

const systemMonitor = createSystemMonitor({
  callTool,
  state,
  renderAll,
  getRoot: () => state.workspace || '',
  // AI usage: the open project's numbers, or everything when no project is pinned (global view)
  getAiRoot: () => (state.isGlobalView ? '' : state.workspace || ''),
});

function openServicesWorkbenchTab(opts = {}) {
  const key = 'services';
  let tab = state.tabs.find((t) => t.key === key);
  if (!tab) {
    tab = {
      key,
      kind: 'services',
      workspace: null,
      workspaceName: 'Sidekick',
      relPath: 'Services & Ports',
      name: 'Services Workbench',
      loading: false,
      error: null,
    };
    state.tabs.push(tab);
  }
  const wb = servicesCtrl?.getState?.()?.workbench;
  if (wb) {
    if (opts.mode) wb.mode = opts.mode;
    if (opts.select) {
      wb.selected = opts.select;
      wb.inspectorOpen = true;
    }
  }
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  scheduleUiSessionSave();
  return tab;
}

const servicesCtrl = createServicesController({
  callTool,
  ICONS,
  getWorkspaces: () => (state.workspaces.length ? state.workspaces : state.workspace ? [state.workspace] : []),
  runCommandInTerminal: async ({ cwd, title, command }) => {
    const session = await terminalCtrl.openTerminal({
      kind: 'local',
      cwd: cwd || state.workspace || undefined,
      title: title || 'task',
      forceNew: true,
    });
    if (!session) return;
    await terminalCtrl.sendToActive(command, { run: true, sessionId: session.id });
  },
  // Each task has its own terminal (slotKey), reused on every run and shared by all views of the project
  runTaskInTerminal: async ({ cwd, title, command, slotKey, focus = true }) => {
    const session = await terminalCtrl.openTerminal({
      kind: 'local',
      cwd: cwd || state.workspace || undefined,
      title: title || 'task',
      customTitle: true,
      slotKey,
      forceNew: true,
      open: focus,
    });
    if (!session) throw new Error('Could not open a terminal.');
    await terminalCtrl.sendToActive(command, { run: true, sessionId: session.id });
    return session.id;
  },
  showTerminal: async (sessionId) => {
    if (terminalCtrl.hasSession(sessionId)) terminalCtrl.selectSession(sessionId);
    else await terminalCtrl.openTerminal({ kind: 'local', existingSessionId: sessionId, attachOnly: true });
  },
  isVisible: () =>
    (state.activeView === 'services' && !state.sidebarCollapsed && !document.hidden) ||
    (state.activeTabKey === 'services' && !document.hidden),
  openExternalUrl,
  showToast,
  openTerminalMonitor: () => termMonitorCtrl.openTerminalMonitorTab(),
  openUsage: () => systemMonitor.openTab(),
  openServicesWorkbench: (opts) => openServicesWorkbenchTab(opts),
  rerenderWorkbench: () => {
    const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (activeTab?.kind === 'services') {
      renderViewer();
      renderStatusBar();
    }
  },
  copyText: (text) => copyTextToClipboard(text, `Copied ${text}`),
  rerenderSidebar: () => {
    if (state.activeView === 'services') renderSidebar();
  },
  onBadgeChange: ({ runningContainers = 0, runningTasks = 0 }) => {
    const badge = $('servicesBadge');
    if (!badge) return;
    const n = runningContainers + runningTasks;
    badge.hidden = !n;
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.title = `${runningTasks} task(s) and ${runningContainers} container(s) running`;
  },
});

// ---- Snapshot Hydration ----
const RELOAD_WS_STORAGE_KEY = 'sidekick:reloadWorkspaces';
// window.name survives document.open()/reload of the same frame and works in opaque (srcdoc) origins,
// where sessionStorage throws.
const RELOAD_WS_WINDOW_NAME_PREFIX = 'sidekick-reload:';
function normalizeReloadHint(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const workspaces = raw.filter((p) => typeof p === 'string' && p);
    return workspaces.length ? { workspaces } : null;
  }
  if (typeof raw === 'object') {
    const workspaces = Array.isArray(raw.workspaces)
      ? raw.workspaces.filter((p) => typeof p === 'string' && p)
      : [];
    const notice = typeof raw.notice === 'string' ? raw.notice : '';
    const noticeType = typeof raw.noticeType === 'string' ? raw.noticeType : 'success';
    const openSettings = Boolean(raw.openSettings);
    if (workspaces.length || notice || openSettings) {
      return { workspaces, notice, noticeType, openSettings };
    }
  }
  return null;
}

function saveReloadHint(workspacesOrHint) {
  const hint = normalizeReloadHint(workspacesOrHint);
  try {
    window.name = hint ? RELOAD_WS_WINDOW_NAME_PREFIX + JSON.stringify(hint) : '';
  } catch {
    // ignore
  }
  try {
    if (hint) {
      sessionStorage.setItem(RELOAD_WS_STORAGE_KEY, JSON.stringify(hint));
    } else {
      sessionStorage.removeItem(RELOAD_WS_STORAGE_KEY);
    }
  } catch {
    // Opaque iframe origin: sessionStorage unavailable
  }
}

function consumeReloadHint() {
  try {
    const name = String(window.name || '');
    if (name.startsWith(RELOAD_WS_WINDOW_NAME_PREFIX)) {
      window.name = '';
      try {
        sessionStorage.removeItem(RELOAD_WS_STORAGE_KEY);
      } catch {
        // ignore
      }
      return normalizeReloadHint(JSON.parse(name.slice(RELOAD_WS_WINDOW_NAME_PREFIX.length)));
    }
  } catch {
    // fall through to sessionStorage
  }
  try {
    const raw = sessionStorage.getItem(RELOAD_WS_STORAGE_KEY);
    sessionStorage.removeItem(RELOAD_WS_STORAGE_KEY);
    if (!raw) return null;
    return normalizeReloadHint(JSON.parse(raw));
  } catch {
    return null;
  }
}

function applyWorkspaceSnapshot(snap, { preserveTabs = false, skipRender = false } = {}) {
  if (!snap || (!snap.workspace && !snap.empty)) return;
  state.hydrated = true;
  if (snap.settings) settingsCtrl.hydrateSettings(snap.settings);
  if (snap.conversationId && snap.conversationId !== state.conversationId) {
    state.userPinned = false;
    state.userClearedWorkspace = false;
    state.conversationId = snap.conversationId;
  } else if (snap.conversationId) {
    state.conversationId = snap.conversationId;
  }

  const incomingRoots = snap.empty
    ? []
    : Array.isArray(snap.roots) && snap.roots.length > 0
      ? snap.roots
      : [{ workspace: snap.workspace, name: snap.name || snap.workspace, entries: snap.entries || [], git: snap.git }];

  const nextWorkspaces = incomingRoots.map((r) => r.workspace);
  const changedWorkspaces =
    nextWorkspaces.length !== state.workspaces.length ||
    nextWorkspaces.some((w, i) => w !== state.workspaces[i]);

  const incomingGitRepos = snap.empty
    ? []
    : Array.isArray(snap.gitRepos) && snap.gitRepos.length > 0
      ? snap.gitRepos
      : incomingRoots.filter((r) => r.git?.isRepo);

  state.roots = incomingRoots;
  state.gitRepos = incomingGitRepos;
  state.workspaces = nextWorkspaces;
  state.workspace = incomingRoots[0]?.workspace || '';
  state.terminalDefaultCwd = snap.terminalDefaultCwd ?? (incomingRoots[0]?.workspace || '');
  state.workspaceName = incomingRoots.map((r) => r.name).join(' + ');
  state.git = incomingRoots[0]?.git?.isRepo
    ? incomingRoots[0].git
    : incomingGitRepos[0]?.git ||
      incomingRoots[0]?.git || {
        isRepo: false,
        branch: null,
        ahead: 0,
        behind: 0,
        hasCommits: false,
        totalChanges: 0,
        staged: [],
        unstaged: [],
        merged: [],
      };
  state.recentWorkspaces = snap.recentWorkspaces || state.recentWorkspaces;
  state.clientRoots = snap.clientRoots || state.clientRoots;

  if (changedWorkspaces && !preserveTabs) {
    state.treeChildren.clear();
    state.expandedDirs.clear();
    state.loadingDirs.clear();
    state.collapsedRoots.clear();
    apiCtrl.onWorkspaceChanged();
    dbCtrl.onWorkspacesChanged();
    servicesCtrl.onWorkspacesChanged();
    const keptTabs = [];
    for (const t of state.tabs) {
      const keep =
        t.kind === 'sftp' ||
        t.kind === 'ssh' ||
        t.kind === 'vpn' ||
        codeEditorCtrl.isTabDirty(t) ||
        (t.kind === 'api' && !t.api?.request?.relPath) ||
        ((t.kind === 'db-table' || t.kind === 'db-query') && !t.workspace) ||
        nextWorkspaces.includes(t.workspace);
      if (keep) keptTabs.push(t);
      else if (t.kind === 'api') apiCtrl.disposeApiTab(t);
    }
    state.tabs = keptTabs;
    if (!state.tabs.some((t) => t.key === state.activeTabKey)) {
      state.activeTabKey = state.tabs[0]?.key || null;
    }
    state.selectedTreeKey = null;
    state.commitMessages.clear();
    state.collapsedGitSections.clear();
    state.expandedGitSections.clear();
    state.gitGraphOpen = false;
    state.gitGraphWs = null;
    state.gitGraphHeight = 220;
    state.gitReposScrollTop = 0;
    state.gitGraphScrollTop = 0;
    state.searchQuery = '';
    state.searchReplace = '';
    state.searchReplaceOpen = false;
    state.searchDetailsOpen = false;
    state.searchCase = false;
    state.searchWholeWord = false;
    state.searchRegex = false;
    state.searchPreserveCase = false;
    state.searchInclude = '';
    state.searchExclude = '';
    state.searchUseIgnoreFiles = true;
    state.searchViewMode = 'list';
    state.searchOnlyOpenEditors = false;
    state.searchResult = null;
    state.searchError = null;
    state.searchConfirmReplaceAll = false;
    state.gitConfirm = null;
    state.commitPlan = null;
    state.gitLogByWs.clear();
    state.quickFilesCache = null;
    state.quickFilesTruncated = false;
    state.narrowMode = 'sidebar';
  }

  for (const r of incomingRoots) {
    state.treeChildren.set(treeKey(r.workspace, ''), r.entries || []);
  }

  const uiSess = changedWorkspaces && !preserveTabs ? snap.uiSession : null;
  const hydrationTasks = [];
  let termSyncTask = null;
  restoringUiSession = true;
  try {
    if (snap.initialView && ['explorer', 'search', 'git', 'hosts', 'vpn', 'api', 'db', 'services'].includes(snap.initialView)) {
      state.activeView = snap.initialView;
      state.sidebarCollapsed = false;
    } else if (uiSess) {
      if (uiSess.activeView && ['explorer', 'search', 'git', 'hosts', 'vpn', 'api', 'db', 'services'].includes(uiSess.activeView)) {
        state.activeView = uiSess.activeView;
      }
      if (typeof uiSess.sidebarCollapsed === 'boolean') {
        state.sidebarCollapsed = uiSess.sidebarCollapsed;
      }
      if (typeof uiSess.sidebarWidth === 'number' && Number.isFinite(uiSess.sidebarWidth)) {
        state.sidebarWidth = Math.max(200, Math.min(560, Math.round(uiSess.sidebarWidth)));
        const sidebarEl = $('sidebar');
        if (sidebarEl) sidebarEl.style.width = `${state.sidebarWidth}px`;
      }
    }

    if (Array.isArray(uiSess?.collapsedRoots)) {
      state.collapsedRoots = new Set(uiSess.collapsedRoots.filter((w) => nextWorkspaces.includes(w)));
    }
    if (uiSess?.explorerPanes) explorerCtrl.setPanes(uiSess.explorerPanes);
    if (typeof uiSess?.selectedTreeKey === 'string') state.selectedTreeKey = uiSess.selectedTreeKey;
    if (uiSess?.diffViewMode) diffView.setViewMode(uiSess.diffViewMode);
    if (uiSess) applySharedSidebarState(uiSess, nextWorkspaces);

    if (uiSess?.expandedDirs?.length) {
      for (const dirKey of uiSess.expandedDirs) {
        const [ws, dirRel] = String(dirKey).split('::');
        if (ws && dirRel && nextWorkspaces.includes(ws)) {
          state.expandedDirs.add(dirKey);
          hydrationTasks.push(
            callTool('sidekick_list_dir', { workspace: ws, relPath: dirRel })
              .then((res) => {
                state.treeChildren.set(dirKey, res.entries || []);
                if (state.activeView === 'explorer') renderSidebar();
              })
              .catch(() => state.expandedDirs.delete(dirKey)),
          );
        }
      }
    }

    const sessionEntries = uiSess?.openTabs?.length ? uiSess.openTabs : uiSess?.openFiles || [];
    const hasProjectTabs = state.tabs.some((t) => Boolean(serializeTabForSession(t)));
    const shouldRestoreTabs = Boolean(uiSess && sessionEntries.length > 0 && !hasProjectTabs);
    if (shouldRestoreTabs) {
      for (const entry of sessionEntries) {
        const restored = buildRestoredTab(entry, nextWorkspaces);
        if (restored && !state.tabs.some((t) => t.key === restored.key)) {
          state.tabs.push(restored);
        }
      }
      if (!snap.initialFile && state.tabs.length > 0) {
        const savedKey = uiSess.activeTabKey;
        state.activeTabKey =
          savedKey && state.tabs.some((t) => t.key === savedKey)
            ? savedKey
            : state.tabs[0].key;
        restoreGroups(state, uiSess.editorGroups);
      }
    }

    if (!skipRender) renderAll();

    if (Array.isArray(snap.missingDeps) && snap.missingDeps.length > 0 && !state.warnedMissingDeps) {
      state.warnedMissingDeps = true;
      const reqMissing = snap.missingDeps.filter((d) => d.required);
      if (reqMissing.length > 0) showToast(reqMissing.map((d) => d.message).join(' '), 'warning');
    }

    // Refresh active non-explorer view when open_sidekick re-targets an already-open panel
    if (state.activeView === 'search' && state.searchQuery.trim() && !state.searchResult && !state.searchLoading) {
      searchCtrl.run({ addHistory: false });
    } else if (state.activeView === 'git' && state.gitGraphOpen && state.gitGraphWs) {
      loadGitLog(state.gitGraphWs);
    } else if (state.activeView !== 'explorer') {
      refreshActiveSidebarView();
    }
    if (changedWorkspaces && state.activeView !== 'services') {
      servicesCtrl.refresh({ silent: true });
    }

    if (nextWorkspaces.length > 0 && (!preserveTabs || changedWorkspaces)) {
      if (uiSess && typeof uiSess === 'object' && 'terminalOpen' in uiSess) {
        state.savedTerminalOpen = uiSess.terminalOpen;
      } else if (changedWorkspaces && !preserveTabs) {
        state.savedTerminalOpen = undefined;
      }
      if (uiSess && typeof uiSess.terminalHeight === 'number') {
        state.savedTerminalHeight = uiSess.terminalHeight;
      } else if (changedWorkspaces && !preserveTabs) {
        state.savedTerminalHeight = undefined;
      }
      state.savedTerminalSidebarVisible = typeof uiSess?.terminalSidebarVisible === 'boolean' ? uiSess.terminalSidebarVisible : undefined;
      state.savedTerminalMaximized = typeof uiSess?.terminalMaximized === 'boolean' ? uiSess.terminalMaximized : undefined;
      state.savedTerminalActiveSessionId = uiSess?.activeTerminalSessionId || undefined;
      if (uiSess?.terminalGroups?.length) {
        state.savedTerminalLayout = {
          groups: uiSess.terminalGroups,
          activeGroupIdx: uiSess.activeTerminalGroupIdx || 0,
        };
      } else if (changedWorkspaces && !preserveTabs) {
        state.savedTerminalLayout = null;
      }
      if (appConnected) {
        termSyncTask = terminalCtrl.syncWithServer({
          workspaces: nextWorkspaces,
          restoreOpen: snap.initialTerminal ? true : state.savedTerminalOpen,
          restoreHeight: state.savedTerminalHeight,
          restoreSidebarVisible: state.savedTerminalSidebarVisible,
          restoreMaximized: state.savedTerminalMaximized,
          restoreActiveSessionId: state.savedTerminalActiveSessionId,
          restoreLayout: state.savedTerminalLayout,
        });
        if (snap.initialTerminal) {
          termSyncTask = termSyncTask.then(() => {
            if (!terminalCtrl.isOpen()) return terminalCtrl.openDrawer();
          });
        }
        initialTermSyncPromise = termSyncTask;
        if (!workbenchRevealed) hydrationTasks.push(termSyncTask);
      }
    } else if (snap.initialTerminal && appConnected) {
      hydrationTasks.push(terminalCtrl.openDrawer());
    }

    if (snap.initialQuery) {
      state.searchQuery = snap.initialQuery;
      state.activeView = 'search';
      renderSidebar();
      searchCtrl.run();
    }

    if (snap.initialFile) {
      hydrationTasks.push(Promise.resolve(openFileTab(snap.initialFile, null, state.workspace)));
    } else if (shouldRestoreTabs) {
      const activeRestored = state.tabs.find((t) => t.key === state.activeTabKey) || null;
      if (activeRestored?.stale) {
        hydrationTasks.push(
          reloadTabData(activeRestored).then(() => {
            if (activeRestored.error && (activeRestored.kind === 'file' || activeRestored.kind === 'api')) {
              closeTabDirect(activeRestored.key);
              return;
            }
            if (state.activeTabKey === activeRestored.key) {
              renderViewer();
              renderStatusBar();
            }
          }),
        );
      }
    }
  } finally {
    restoringUiSession = false;
    if (changedWorkspaces && !preserveTabs && state.workspace) {
      // What we just restored is the shared session: don't echo it back, start pulling from its rev
      markUiSessionBaseline(typeof snap.uiSessionRev === 'number' ? snap.uiSessionRev : 0);
    } else if (
      !preserveTabs &&
      state.workspace &&
      snap.uiSession &&
      typeof snap.uiSessionRev === 'number' &&
      snap.uiSessionRev > uiSessionRev
    ) {
      pullingUiSession = true;
      hydrationTasks.push(
        applyRemoteUiSession(snap.uiSession)
          .then(() => markUiSessionBaseline(snap.uiSessionRev))
          .finally(() => {
            pullingUiSession = false;
          }),
      );
    }
    const batch = Promise.allSettled(hydrationTasks);
    trackInitialHydration(batch);
    const awaitingConvSync = Boolean(
      snap.empty && (!appConnected || (!state.isGlobalView && !state.userClearedWorkspace)),
    );
    if (!workbenchRevealed && !initialBootInFlight && !awaitingConvSync) {
      Promise.race([batch, sleep(3500)]).finally(() => revealWorkbench());
    }
  }
}

function buildRestoredTab(entry, validWorkspaces) {
  const tab = buildRestoredEntry(entry, validWorkspaces);
  if (tab) {
    if (entry.group === 1) tab.group = 1;
    else if (tab.group !== undefined) tab.group = 0;
    if (entry.preview) tab.preview = true;
  }
  return tab;
}

function buildRestoredEntry(entry, nextWorkspaces) {
  if (!entry || typeof entry !== 'object') return null;
  const pinned = Boolean(entry.pinned);
  if (entry.kind === 'services') {
    return {
      key: 'services',
      kind: 'services',
      workspace: null,
      workspaceName: 'Sidekick',
      relPath: 'Services & Ports',
      name: 'Services Workbench',
      loading: false,
      error: null,
      stale: false,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (entry.kind === 'system') {
    return {
      key: 'system',
      kind: 'system',
      workspace: null,
      workspaceName: 'Sidekick',
      relPath: 'Usage',
      name: 'Usage',
      loading: false,
      error: null,
      stale: false,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (entry.kind === 'settings') {
    return {
      key: 'settings',
      kind: 'settings',
      workspace: null,
      workspaceName: 'Sidekick',
      relPath: 'Settings',
      name: 'Settings',
      loading: false,
      error: null,
      stale: false,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (entry.kind === 'untitled' && entry.key) {
    const text = typeof entry.draft === 'string' ? entry.draft : '';
    const ws = entry.workspace || '';
    const rootObj = ws ? state.roots.find((r) => r.workspace === ws) : null;
    return {
      key: entry.key,
      kind: 'file',
      untitled: true,
      suggestedDir: entry.suggestedDir || '',
      workspace: ws,
      workspaceName: rootObj?.name || (ws ? ws.split('/').pop() : '') || state.workspaceName || '',
      relPath: '',
      name: entry.name || 'Untitled',
      loading: false,
      error: null,
      stale: false,
      data: {
        content: '',
        binary: false,
        truncated: false,
        language: 'plaintext',
        lineCount: text.split('\n').length,
        size: text.length,
      },
      savedContent: '',
      savedLines: [''],
      editContent: text,
      dirty: text.length > 0,
      _remoteDraft: text.length > 0,
      cursorLine: entry.cursorLine || 1,
      cursorCol: entry.cursorCol || 1,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (entry.kind === 'db-table' && entry.connId && entry.table) {
    const schema = entry.schema || (entry.driver === 'sqlite' ? 'main' : 'public');
    const database = entry.database || '';
    return {
      key: database ? `db-table:${entry.connId}:${database}:${schema}:${entry.table}` : `db-table:${entry.connId}:${schema}:${entry.table}`,
      kind: 'db-table',
      workspace: entry.workspace || null,
      workspaceName: entry.connLabel || 'DB',
      relPath: database ? `${database}.${schema}.${entry.table}` : `${schema}.${entry.table}`,
      name: entry.table,
      db: {
        connId: entry.connId,
        connLabel: entry.connLabel || entry.connId,
        driver: entry.driver || '',
        ...(database ? { database } : {}),
        schema,
        table: entry.table,
        limit: entry.limit || settingsCtrl.getSettings().dbQueryLimit || 100,
        offset: entry.offset || 0,
        orderBy: entry.orderBy || '',
        orderDir: entry.orderDir === 'DESC' ? 'DESC' : 'ASC',
        viewMode: entry.viewMode === 'schema' ? 'schema' : 'data',
        data: null,
        selectedCell: null,
      },
      loading: false,
      error: null,
      stale: true,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (entry.kind === 'db-query' && entry.key && entry.connId) {
    const m = /:(\d+)$/.exec(entry.key);
    if (m) dbQuerySeq = Math.max(dbQuerySeq, Number(m[1]) + 1);
    const label = entry.connLabel || entry.connId;
    const restoredMode = entry.mode === 'info' ? 'info' : entry.mode === 'erd' ? 'erd' : 'query';
    const title = dbQueryTabTitle({ label }, restoredMode, entry.driver || '');
    return {
      key: entry.key,
      kind: 'db-query',
      workspace: entry.workspace || null,
      workspaceName: label,
      relPath: restoredMode === 'erd' && entry.database ? `${title.relPath} (${entry.database})` : title.relPath,
      name: restoredMode === 'erd' && entry.database ? `${title.name} (${entry.database})` : title.name,
      dbQuery: {
        connId: entry.connId,
        connLabel: label,
        driver: entry.driver || '',
        ...(entry.database ? { database: entry.database } : {}),
        ...(entry.schema ? { schema: entry.schema } : {}),
        mode: restoredMode,
        ...(entry.mongoDb ? { mongoDb: entry.mongoDb } : {}),
        ...(entry.editorHeight ? { editorHeight: entry.editorHeight } : {}),
        sql: entry.sql || '',
        limit: entry.limit || settingsCtrl.getSettings().dbQueryLimit || 100,
        running: false,
        result: null,
        error: null,
        selectedCell: null,
      },
      loading: false,
      error: null,
      stale: false,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (entry.kind === 'search-editor' && entry.key && entry.searchSnapshot) {
    const q = entry.searchSnapshot.query || '';
    return {
      key: entry.key,
      kind: 'search-editor',
      workspace: null,
      relPath: 'Search',
      name: entry.name || (q ? `Search: ${q.split('\n')[0].slice(0, 30)}` : 'Search'),
      searchSnapshot: {
        query: q,
        flags: entry.searchSnapshot.flags || {},
        include: entry.searchSnapshot.include || '',
        exclude: entry.searchSnapshot.exclude || '',
        files: [],
        totalMatches: 0,
      },
      loading: false,
      error: null,
      stale: Boolean(q.trim()),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (entry.kind === 'compare' && entry.key && entry.compareSpec) {
    if (entry.workspace && !nextWorkspaces.includes(entry.workspace)) return null;
    return {
      key: entry.key,
      kind: 'compare',
      workspace: entry.workspace || null,
      workspaceName: entry.workspace ? entry.workspace.split('/').pop() : '',
      relPath: entry.relPath || '',
      name: entry.name || 'Compare',
      badge: entry.badge || 'COMPARE',
      tooltip: entry.tooltip || '',
      compareSpec: entry.compareSpec,
      data: null,
      loading: false,
      error: null,
      stale: true,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  const ws = entry.workspace;
  if (!ws || !nextWorkspaces.includes(ws)) return null;
  const rootObj = state.roots.find((r) => r.workspace === ws);
  const wsName = rootObj?.name || ws.split('/').pop();
  if (entry.kind === 'commit' && entry.commitHash) {
    return {
      key: `commit:${ws}::${entry.commitHash}`,
      kind: 'commit',
      workspace: ws,
      workspaceName: wsName,
      relPath: entry.relPath || `${entry.commitHash.slice(0, 8)} — ${entry.commitSubject || 'commit'}`,
      name: entry.name || entry.commitHash.slice(0, 8),
      commitHash: entry.commitHash,
      commitSubject: entry.commitSubject || '',
      data: null,
      loading: false,
      error: null,
      stale: true,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (!entry.relPath) return null;
  if (entry.kind === 'api') {
    return {
      key: `api:${ws}::${entry.relPath}`,
      kind: 'api',
      workspace: ws,
      workspaceName: 'API',
      relPath: entry.relPath,
      name: entry.name || entry.relPath.split('/').pop()?.replace(/\.bru$/i, '') || 'Request',
      restoredMethod: entry.method || '',
      api: null,
      loading: false,
      error: null,
      stale: true,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (entry.kind === 'diff') {
    const staged = Boolean(entry.staged);
    const commitHash = entry.commitHash || undefined;
    const key = commitHash
      ? `commitdiff:${ws}::${commitHash}::${entry.relPath}`
      : `diff:${ws}::${staged ? 'staged:' : ''}${entry.relPath}`;
    return {
      key,
      kind: 'diff',
      workspace: ws,
      workspaceName: wsName,
      relPath: entry.relPath,
      ...(entry.oldRelPath ? { oldRelPath: entry.oldRelPath } : {}),
      ...(commitHash ? { commitHash } : {}),
      name: entry.name || `${entry.relPath.split('/').pop()} (${commitHash ? commitHash.slice(0, 8) : staged ? 'Staged' : 'Diff'})`,
      staged,
      untracked: Boolean(entry.untracked),
      data: null,
      loading: false,
      error: null,
      stale: true,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (!pinned && /^(?:.*[/\\])?agents?\.md$/i.test(entry.relPath)) {
    return null;
  }
  const hasDraft = typeof entry.draft === 'string';
  return {
    key: `file:${ws}::${entry.relPath}`,
    kind: 'file',
    workspace: ws,
    workspaceName: wsName,
    relPath: entry.relPath,
    name: entry.relPath.split('/').pop(),
    data: null,
    highlightLine: null,
    selStart: null,
    selEnd: null,
    ...(hasDraft ? { _pendingDraft: entry.draft, _remoteDraft: true } : {}),
    ...(typeof entry.previewMode === 'boolean' ? { previewMode: entry.previewMode } : {}),
    ...(typeof entry.splitPreview === 'boolean' ? { splitPreview: entry.splitPreview } : {}),
    ...(entry.cursorLine > 1 ? { cursorLine: entry.cursorLine } : {}),
    ...(entry.cursorCol > 1 ? { cursorCol: entry.cursorCol } : {}),
    loading: false,
    error: null,
    stale: true,
    ...(pinned ? { pinned: true } : {}),
  };
}

let restoringUiSession = false;
let uiSessionSaveTimer = null;
let lastSavedUiSessionJson = '';
let localUiEditSeq = 0;
let uiSaveInFlight = null;
// Every conversation gets its own Sidekick panel; all panels of the same project share one UI
// session on the server and follow each other's changes (rev = last revision this panel has seen).
const UI_INSTANCE_ID = `ui-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
let uiSessionRev = 0;
let uiSessionRevWs = '';
let pullingUiSession = false;

const MAX_SHARED_DRAFT_CHARS = 256 * 1024;

function serializeTabForSession(t) {
  const entry = serializeTabEntry(t);
  if (!entry) return null;
  return { ...entry, ...(t.group === 1 ? { group: 1 } : {}), ...(t.preview ? { preview: true } : {}) };
}

function serializeTabEntry(t) {
  if (!t) return null;
  const pinned = Boolean(t.pinned);
  const cursorLine = t.cursorLine > 1 ? t.cursorLine : undefined;
  const cursorCol = t.cursorCol > 1 ? t.cursorCol : undefined;
  if (t.kind === 'file' && t.untitled) {
    const draft = typeof t.editContent === 'string' && t.editContent.length <= MAX_SHARED_DRAFT_CHARS ? t.editContent : undefined;
    return {
      kind: 'untitled',
      key: t.key,
      name: t.name,
      ...(t.workspace ? { workspace: t.workspace } : {}),
      ...(t.suggestedDir ? { suggestedDir: t.suggestedDir } : {}),
      ...(draft !== undefined ? { draft } : {}),
      ...(cursorLine ? { cursorLine } : {}),
      ...(cursorCol ? { cursorCol } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'file' && !t.remote && !t.virtual && t.workspace && t.relPath) {
    const dirty = codeEditorCtrl.isTabDirty(t);
    const draft = dirty && typeof t.editContent === 'string' && t.editContent.length <= MAX_SHARED_DRAFT_CHARS
      ? t.editContent
      : typeof t._pendingDraft === 'string' && t._pendingDraft.length <= MAX_SHARED_DRAFT_CHARS
        ? t._pendingDraft
        : undefined;
    return {
      kind: 'file',
      workspace: t.workspace,
      relPath: t.relPath,
      ...(draft !== undefined ? { draft } : {}),
      ...(typeof t.previewMode === 'boolean' ? { previewMode: t.previewMode } : {}),
      ...(typeof t.splitPreview === 'boolean' ? { splitPreview: t.splitPreview } : {}),
      ...(cursorLine ? { cursorLine } : {}),
      ...(cursorCol ? { cursorCol } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'diff' && t.workspace && t.relPath) {
    return {
      kind: 'diff',
      workspace: t.workspace,
      relPath: t.relPath,
      ...(t.staged ? { staged: true } : {}),
      ...(t.untracked ? { untracked: true } : {}),
      ...(t.commitHash ? { commitHash: t.commitHash } : {}),
      ...(t.oldRelPath ? { oldRelPath: t.oldRelPath } : {}),
      name: t.name,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'commit' && t.workspace && t.commitHash) {
    return {
      kind: 'commit',
      workspace: t.workspace,
      commitHash: t.commitHash,
      ...(t.commitSubject ? { commitSubject: t.commitSubject } : {}),
      ...(t.relPath ? { relPath: t.relPath } : {}),
      name: t.name,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'compare' && t.compareSpec) {
    return {
      kind: 'compare',
      key: t.key,
      name: t.name,
      ...(t.workspace ? { workspace: t.workspace } : {}),
      ...(t.relPath ? { relPath: t.relPath } : {}),
      ...(t.badge ? { badge: t.badge } : {}),
      ...(t.tooltip ? { tooltip: t.tooltip } : {}),
      compareSpec: t.compareSpec,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'api' && t.workspace && t.relPath && (t.api?.request?.relPath || t.stale)) {
    const method = String(t.api?.request?.method || t.restoredMethod || '').toUpperCase();
    return {
      kind: 'api',
      workspace: t.workspace,
      relPath: t.api?.request?.relPath || t.relPath,
      name: t.name,
      ...(method ? { method } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'db-table' && t.db?.connId && t.db?.table) {
    return {
      kind: 'db-table',
      connId: t.db.connId,
      connLabel: t.db.connLabel || t.workspaceName,
      driver: t.db.driver,
      ...(t.db.database ? { database: t.db.database } : {}),
      schema: t.db.schema,
      table: t.db.table,
      ...(t.workspace ? { workspace: t.workspace } : {}),
      ...(t.db.viewMode === 'schema' ? { viewMode: 'schema' } : {}),
      limit: t.db.limit,
      ...(t.db.offset ? { offset: t.db.offset } : {}),
      ...(t.db.orderBy ? { orderBy: t.db.orderBy } : {}),
      ...(t.db.orderDir === 'DESC' ? { orderDir: 'DESC' } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'db-query' && t.dbQuery?.connId) {
    return {
      kind: 'db-query',
      key: t.key,
      connId: t.dbQuery.connId,
      connLabel: t.dbQuery.connLabel || t.workspaceName,
      driver: t.dbQuery.driver,
      ...(t.dbQuery.database ? { database: t.dbQuery.database } : {}),
      ...(t.workspace ? { workspace: t.workspace } : {}),
      ...(t.dbQuery.sql ? { sql: t.dbQuery.sql } : {}),
      ...(t.dbQuery.mode === 'info' || t.dbQuery.mode === 'erd' ? { mode: t.dbQuery.mode } : {}),
      ...(t.dbQuery.schema ? { schema: t.dbQuery.schema } : {}),
      ...(t.dbQuery.mongoDb ? { mongoDb: t.dbQuery.mongoDb } : {}),
      ...(t.dbQuery.editorHeight ? { editorHeight: t.dbQuery.editorHeight } : {}),
      limit: t.dbQuery.limit,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'search-editor' && t.searchSnapshot) {
    return {
      kind: 'search-editor',
      key: t.key,
      name: t.name,
      searchSnapshot: {
        query: t.searchSnapshot.query || '',
        flags: t.searchSnapshot.flags || {},
        include: t.searchSnapshot.include || '',
        exclude: t.searchSnapshot.exclude || '',
      },
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'settings') {
    return { kind: 'settings', ...(pinned ? { pinned: true } : {}) };
  }
  if (t.kind === 'system') {
    return { kind: 'system', ...(pinned ? { pinned: true } : {}) };
  }
  if (t.kind === 'services') {
    return { kind: 'services', ...(pinned ? { pinned: true } : {}) };
  }
  return null;
}

function serializeSearchSession() {
  const s = {
    query: state.searchQuery || '',
    replace: state.searchReplace || '',
    replaceOpen: Boolean(state.searchReplaceOpen),
    detailsOpen: Boolean(state.searchDetailsOpen),
    caseSensitive: Boolean(state.searchCase),
    wholeWord: Boolean(state.searchWholeWord),
    isRegex: Boolean(state.searchRegex),
    preserveCase: Boolean(state.searchPreserveCase),
    include: state.searchInclude || '',
    exclude: state.searchExclude || '',
    useIgnoreFiles: state.searchUseIgnoreFiles !== false,
    viewMode: state.searchViewMode === 'tree' ? 'tree' : 'list',
    onlyOpenEditors: Boolean(state.searchOnlyOpenEditors),
  };
  const anySet =
    s.query ||
    s.replace ||
    s.replaceOpen ||
    s.detailsOpen ||
    s.caseSensitive ||
    s.wholeWord ||
    s.isRegex ||
    s.preserveCase ||
    s.include ||
    s.exclude ||
    !s.useIgnoreFiles ||
    s.viewMode === 'tree' ||
    s.onlyOpenEditors;
  return anySet ? s : undefined;
}

function serializeUiSession() {
  if (!state.workspace) return undefined;
  const openTabs = state.tabs.map(serializeTabForSession).filter(Boolean);
  const termLayout = terminalCtrl.getLayout?.();
  const commitMessages = {};
  for (const [ws, msg] of state.commitMessages) {
    if (ws && msg) commitMessages[ws] = msg;
  }
  const search = serializeSearchSession();
  return {
    activeView: state.activeView,
    sidebarCollapsed: Boolean(state.sidebarCollapsed),
    sidebarWidth: state.sidebarWidth,
    activeTabKey: state.activeTabKey,
    ...(serializeGroups(state) ? { editorGroups: serializeGroups(state) } : {}),
    terminalOpen: terminalCtrl.isOpen(),
    terminalHeight: terminalCtrl.getHeight?.(),
    ...(typeof termLayout?.sidebarVisible === 'boolean' ? { terminalSidebarVisible: termLayout.sidebarVisible } : {}),
    ...(typeof termLayout?.maximized === 'boolean' ? { terminalMaximized: termLayout.maximized } : {}),
    ...(termLayout?.groups?.length
      ? {
          terminalGroups: termLayout.groups,
          activeTerminalGroupIdx: termLayout.activeGroupIdx,
          ...(termLayout.activeSessionId ? { activeTerminalSessionId: termLayout.activeSessionId } : {}),
        }
      : {}),
    expandedDirs: [...state.expandedDirs],
    collapsedRoots: [...state.collapsedRoots],
    ...(state.selectedTreeKey ? { selectedTreeKey: state.selectedTreeKey } : {}),
    explorerPanes: typeof explorerCtrl !== 'undefined' ? explorerCtrl.getPanes() : undefined,
    ...(Object.keys(commitMessages).length > 0 ? { commitMessages } : {}),
    ...(state.collapsedGitSections.size > 0 ? { collapsedGitSections: [...state.collapsedGitSections] } : {}),
    ...(state.expandedGitSections.size > 0 ? { expandedGitSections: [...state.expandedGitSections] } : {}),
    ...(state.gitGraphOpen ? { gitGraphOpen: true } : {}),
    ...(state.gitGraphWs ? { gitGraphWs: state.gitGraphWs } : {}),
    ...(state.gitGraphHeight !== 220 ? { gitGraphHeight: state.gitGraphHeight } : {}),
    diffViewMode: diffView.getViewMode(),
    ...(search ? { search } : {}),
    openTabs,
    openFiles: openTabs
      .filter((t) => t.kind === 'file' && !t.untitled)
      .map((t) => ({ workspace: t.workspace, relPath: t.relPath })),
  };
}

function applySharedSidebarState(sess, validWorkspaces) {
  state.commitMessages.clear();
  if (sess.commitMessages && typeof sess.commitMessages === 'object') {
    for (const [ws, msg] of Object.entries(sess.commitMessages)) {
      if (validWorkspaces.includes(ws) && typeof msg === 'string' && msg) {
        state.commitMessages.set(ws, msg);
      }
    }
  }
  state.collapsedGitSections = new Set(Array.isArray(sess.collapsedGitSections) ? sess.collapsedGitSections : []);
  state.expandedGitSections = new Set(Array.isArray(sess.expandedGitSections) ? sess.expandedGitSections : []);
  state.gitGraphOpen = Boolean(sess.gitGraphOpen);
  state.gitGraphWs = typeof sess.gitGraphWs === 'string' && validWorkspaces.includes(sess.gitGraphWs) ? sess.gitGraphWs : null;
  state.gitGraphHeight =
    typeof sess.gitGraphHeight === 'number' && Number.isFinite(sess.gitGraphHeight)
      ? Math.max(110, Math.min(800, Math.round(sess.gitGraphHeight)))
      : 220;

  const prevSearchSig = JSON.stringify(serializeSearchSession() || null);
  const s = sess.search || {};
  state.searchQuery = typeof s.query === 'string' ? s.query : '';
  state.searchReplace = typeof s.replace === 'string' ? s.replace : '';
  state.searchReplaceOpen = Boolean(s.replaceOpen);
  state.searchDetailsOpen = Boolean(s.detailsOpen);
  state.searchCase = Boolean(s.caseSensitive);
  state.searchWholeWord = Boolean(s.wholeWord);
  state.searchRegex = Boolean(s.isRegex);
  state.searchPreserveCase = Boolean(s.preserveCase);
  state.searchInclude = typeof s.include === 'string' ? s.include : '';
  state.searchExclude = typeof s.exclude === 'string' ? s.exclude : '';
  state.searchUseIgnoreFiles = s.useIgnoreFiles !== false;
  state.searchViewMode = s.viewMode === 'tree' ? 'tree' : 'list';
  state.searchOnlyOpenEditors = Boolean(s.onlyOpenEditors);
  const nextSearchSig = JSON.stringify(serializeSearchSession() || null);
  return prevSearchSig !== nextSearchSig;
}

function uiSessionBaselineJson() {
  return JSON.stringify({ ws: state.workspace, payload: serializeUiSession() });
}

/** Marks the current state as in sync with the shared session (nothing to send). */
function markUiSessionBaseline(rev = null) {
  lastSavedUiSessionJson = uiSessionBaselineJson();
  if (rev !== null) {
    uiSessionRev = rev;
    uiSessionRevWs = state.workspace;
  }
}

async function reconcileConflictingSave({ ws, payload, baselineJson, remoteRes }) {
  if (ws !== state.workspace || !remoteRes?.session) return;
  if (isUiBusyForRemoteSession()) return;
  let basePayload = null;
  try {
    const parsed = baselineJson ? JSON.parse(baselineJson) : null;
    if (parsed?.ws === ws && parsed.payload) basePayload = parsed.payload;
  } catch {}
  const remoteSess = remoteRes.session;
  const remoteTabs = remoteSess.openTabs?.length ? remoteSess.openTabs : remoteSess.openFiles || [];
  const baseTabs = basePayload
    ? basePayload.openTabs?.length
      ? basePayload.openTabs
      : basePayload.openFiles || []
    : null;
  const localTabs = payload.openTabs || [];
  const mergedTabs = baseTabs
    ? mergeSessionTabsOnConflict(baseTabs, localTabs, remoteTabs)
    : remoteTabs;

  if (JSON.stringify(mergedTabs) === JSON.stringify(remoteTabs)) {
    const seqBefore = localUiEditSeq;
    pullingUiSession = true;
    let applied = false;
    try {
      applied = await applyRemoteUiSession(remoteSess, {
        shouldAbort: () => localUiEditSeq !== seqBefore,
      });
    } finally {
      pullingUiSession = false;
    }
    if (applied !== false && ws === state.workspace) {
      markUiSessionBaseline(remoteRes.rev);
    }
    return;
  }

  const mergedOpenFiles = mergedTabs
    .filter((t) => t.kind === 'file' && !t.untitled && t.workspace && t.relPath)
    .map((t) => ({ workspace: t.workspace, relPath: t.relPath }));
  const mergedSess = {
    ...remoteSess,
    openTabs: mergedTabs,
    openFiles: mergedOpenFiles,
  };
  const seqBefore = localUiEditSeq;
  pullingUiSession = true;
  let applied = false;
  try {
    applied = await applyRemoteUiSession(mergedSess, {
      shouldAbort: () => localUiEditSeq !== seqBefore,
    });
  } finally {
    pullingUiSession = false;
  }
  if (applied === false || ws !== state.workspace) return;

  uiSessionRev = remoteRes.rev;
  uiSessionRevWs = ws;
  const nextPayload = serializeUiSession();
  if (!nextPayload) return;
  const nextJson = JSON.stringify({ ws, payload: nextPayload });
  try {
    const res2 = await callTool('sidekick_ui_session', {
      action: 'save',
      workspace: ws,
      instanceId: UI_INSTANCE_ID,
      knownRev: remoteRes.rev,
      session: nextPayload,
    });
    if (ws !== state.workspace || !res2) return;
    if (res2.conflict) {
      scheduleUiSessionSave();
      return;
    }
    lastSavedUiSessionJson = nextJson;
    if (typeof res2.rev === 'number') {
      uiSessionRev = res2.rev;
      uiSessionRevWs = ws;
    }
    uiSessionSaveFailures = 0;
  } catch (err) {
    noteUiSessionSaveFailure(err);
  }
}

// One failed save is retried by the next change; only a run of them is worth interrupting for.
let uiSessionSaveFailures = 0;
function noteUiSessionSaveFailure(err) {
  const message = `Could not save the open tabs: ${err?.message || err}`;
  outputLog.add({ type: 'warning', text: message });
  uiSessionSaveFailures += 1;
  if (uiSessionSaveFailures === 3) showToast(message, 'error');
}

function flushUiSessionSave() {
  clearTimeout(uiSessionSaveTimer);
  uiSessionSaveTimer = null;
  if (!appConnected || !state.workspace || restoringUiSession || pullingUiSession) return Promise.resolve();
  if (uiSaveInFlight) {
    const prev = uiSaveInFlight;
    return prev.then(() => (uiSaveInFlight === prev ? undefined : flushUiSessionSave()));
  }
  const payload = serializeUiSession();
  if (!payload) return Promise.resolve();
  const ws = state.workspace;
  const json = JSON.stringify({ ws, payload });
  if (json === lastSavedUiSessionJson) return Promise.resolve();
  const knownRev = uiSessionRevWs === ws ? uiSessionRev : 0;
  const baselineJson = lastSavedUiSessionJson;
  const run = callTool('sidekick_ui_session', {
    action: 'save',
    workspace: ws,
    instanceId: UI_INSTANCE_ID,
    knownRev,
    session: payload,
  })
    .then(async (res) => {
      if (ws !== state.workspace || !res) return;
      if (res.conflict && res.session) {
        await reconcileConflictingSave({ ws, payload, baselineJson, remoteRes: res });
        return;
      }
      uiSessionSaveFailures = 0;
      lastSavedUiSessionJson = json;
      if (typeof res.rev === 'number') {
        uiSessionRev = res.rev;
        uiSessionRevWs = ws;
      }
    })
    .catch(noteUiSessionSaveFailure);
  const inflight = run.finally(() => {
    if (uiSaveInFlight === inflight) uiSaveInFlight = null;
  });
  uiSaveInFlight = inflight;
  return inflight;
}

function isUiBusyForRemoteSession() {
  const hasFocus = document.hasFocus();
  return Boolean(
    document.querySelector('#treeEditInput, .sk-dialog-backdrop, .sk-menu, .inline-confirm') ||
      state.paletteMode ||
      (hasFocus &&
        (document.activeElement?.closest?.(
          '#treeFindInput, .scm-msg-input, #searchQueryInput, #searchReplaceInput, #searchIncludeInput, #searchExcludeInput, #dbSqlInput',
        ) ||
          (uiSessionSaveTimer !== null && document.activeElement?.closest?.('.monaco-editor')))),
  );
}

/** Pulls the project's shared UI session and applies it if another conversation's panel changed it. */
let uiPullInFlight = null;
let lastUiPullAt = 0;
function pullUiSession({ minIntervalMs = 0 } = {}) {
  if (uiPullInFlight) return uiPullInFlight;
  if (minIntervalMs && Date.now() - lastUiPullAt < minIntervalMs) return Promise.resolve(false);
  lastUiPullAt = Date.now();
  uiPullInFlight = pullUiSessionOnce().finally(() => {
    uiPullInFlight = null;
  });
  return uiPullInFlight;
}

async function pullUiSessionOnce() {
  if (!appConnected || !state.workspace || restoringUiSession || pullingUiSession) return false;
  if (uiSaveInFlight) await uiSaveInFlight;
  if (!appConnected || !state.workspace || restoringUiSession || pullingUiSession) return false;
  if (uiSessionSaveTimer !== null || isUiBusyForRemoteSession()) return false;
  const ws = state.workspace;
  const seqBeforePull = localUiEditSeq;
  let res;
  try {
    res = await callTool('sidekick_ui_session', {
      action: 'pull',
      workspace: ws,
      instanceId: UI_INSTANCE_ID,
      knownRev: uiSessionRevWs === ws ? uiSessionRev : 0,
    });
  } catch {
    return false;
  }
  if (ws !== state.workspace || !res) return false;
  if (localUiEditSeq !== seqBeforePull || uiSessionSaveTimer !== null) return false;
  if (!res.session) {
    if (typeof res.rev === 'number' && (uiSessionRevWs !== ws || res.rev > uiSessionRev)) {
      uiSessionRev = res.rev;
      uiSessionRevWs = ws;
    }
    return false;
  }
  if (isUiBusyForRemoteSession()) return false;
  pullingUiSession = true;
  let applied = false;
  try {
    applied = await applyRemoteUiSession(res.session, {
      shouldAbort: () => localUiEditSeq !== seqBeforePull,
    });
  } finally {
    pullingUiSession = false;
  }
  if (localUiEditSeq !== seqBeforePull) {
    if (uiSessionSaveTimer === null) scheduleUiSessionSave({ immediate: true });
    return false;
  }
  if (applied === false) return false;
  markUiSessionBaseline(res.rev);
  return true;
}

function refreshActiveSidebarView() {
  if (state.activeView === 'hosts') hostsCtrl.loadHosts({ force: true });
  else if (state.activeView === 'vpn') vpnCtrl.refresh({ silent: true, ensureMenuBar: true });
  else if (state.activeView === 'api') apiCtrl.loadCollections({ force: true });
  else if (state.activeView === 'db') dbCtrl.refresh({ silent: true });
  else if (state.activeView === 'services') servicesCtrl.refresh({ silent: true });
}

async function applyRemoteUiSession(sess, { shouldAbort } = {}) {
  const prevActiveView = state.activeView;
  const views = ['explorer', 'search', 'git', 'hosts', 'vpn', 'api', 'db', 'services'];

  // Load any newly expanded remote directories first before mutating live state
  const wantDirs = new Set(
    (sess.expandedDirs || []).filter((k) => state.workspaces.includes(String(k).split('::')[0])),
  );
  await Promise.all(
    [...wantDirs]
      .filter((k) => !state.treeChildren.has(k))
      .map(async (dirKey) => {
        const [ws, dirRel] = String(dirKey).split('::');
        try {
          const r = await callTool('sidekick_list_dir', { workspace: ws, relPath: dirRel });
          state.treeChildren.set(dirKey, r.entries || []);
        } catch {
          wantDirs.delete(dirKey);
        }
      }),
  );
  if (shouldAbort?.()) return false;

  if (views.includes(sess.activeView)) state.activeView = sess.activeView;
  if (typeof sess.sidebarCollapsed === 'boolean') state.sidebarCollapsed = sess.sidebarCollapsed;
  if (typeof sess.sidebarWidth === 'number' && Number.isFinite(sess.sidebarWidth)) {
    state.sidebarWidth = Math.max(200, Math.min(560, Math.round(sess.sidebarWidth)));
    const sidebarEl = $('sidebar');
    if (sidebarEl) sidebarEl.style.width = `${state.sidebarWidth}px`;
  }
  if (Array.isArray(sess.collapsedRoots)) {
    state.collapsedRoots = new Set(sess.collapsedRoots.filter((w) => state.workspaces.includes(w)));
  }
  if (sess.explorerPanes) explorerCtrl.setPanes(sess.explorerPanes);
  if (sess.diffViewMode) diffView.setViewMode(sess.diffViewMode);
  const searchChanged = applySharedSidebarState(sess, state.workspaces);
  state.expandedDirs = wantDirs;
  if (typeof sess.selectedTreeKey === 'string') state.selectedTreeKey = sess.selectedTreeKey;

  // Tabs: same list and order; keep loaded objects while syncing remote drafts/params and evicting closed ones
  const entries = sess.openTabs?.length ? sess.openTabs : sess.openFiles || [];
  const byKey = new Map(state.tabs.map((t) => [t.key, t]));
  const next = [];
  for (const entry of entries) {
    const built = buildRestoredTab(entry, state.workspaces);
    if (!built || next.some((t) => t.key === built.key)) continue;
    const existing = byKey.get(built.key);
    if (existing) {
      existing.group = built.group;
      existing.preview = built.preview;
      if (typeof entry.pinned === 'boolean') existing.pinned = entry.pinned || undefined;
      if (existing.kind === 'file') {
        const hadRemoteDraft = Boolean(existing._remoteDraft);
        if (typeof entry.previewMode === 'boolean') existing.previewMode = entry.previewMode;
        else if (existing.previewMode !== undefined && typeof entry.previewMode !== 'boolean') delete existing.previewMode;
        codeEditorCtrl.syncTabFromRemoteDraft(existing, entry.draft, {
          cursorLine: entry.cursorLine,
          cursorCol: entry.cursorCol,
        });
        if (!existing.untitled && hadRemoteDraft && entry.draft === undefined) {
          existing.stale = true;
        }
      } else if (existing.kind === 'db-query' && existing.dbQuery) {
        existing.dbQuery.sql = entry.sql || '';
        if (entry.limit) existing.dbQuery.limit = entry.limit;
      } else if (existing.kind === 'db-table' && existing.db) {
        const nextLimit = entry.limit || existing.db.limit;
        const nextOffset = entry.offset || 0;
        const nextOrderBy = entry.orderBy || '';
        const nextOrderDir = entry.orderDir === 'DESC' ? 'DESC' : 'ASC';
        const dataChanged =
          existing.db.limit !== nextLimit ||
          existing.db.offset !== nextOffset ||
          existing.db.orderBy !== nextOrderBy ||
          existing.db.orderDir !== nextOrderDir;
        existing.db.limit = nextLimit;
        existing.db.offset = nextOffset;
        existing.db.orderBy = nextOrderBy;
        existing.db.orderDir = nextOrderDir;
        existing.db.viewMode = entry.viewMode === 'schema' ? 'schema' : 'data';
        if (dataChanged) existing.stale = true;
      } else if (existing.kind === 'compare' && JSON.stringify(existing.compareSpec) !== JSON.stringify(built.compareSpec)) {
        existing.compareSpec = built.compareSpec;
        existing.stale = true;
      } else if (existing.kind === 'search-editor' && JSON.stringify({ q: existing.searchSnapshot?.query, f: existing.searchSnapshot?.flags, i: existing.searchSnapshot?.include, e: existing.searchSnapshot?.exclude }) !== JSON.stringify({ q: built.searchSnapshot.query, f: built.searchSnapshot.flags, i: built.searchSnapshot.include, e: built.searchSnapshot.exclude })) {
        existing.searchSnapshot = built.searchSnapshot;
        existing.stale = built.stale;
      }
      next.push(existing);
    } else {
      next.push(built);
    }
  }
  const nextKeys = new Set(next.map((t) => t.key));
  for (const t of state.tabs) {
    if (nextKeys.has(t.key)) continue;
    const localOnly = !serializeTabForSession(t);
    if (localOnly || (codeEditorCtrl.isTabDirty(t) && !t._remoteDraft)) {
      next.push(t);
    } else {
      codeEditorCtrl.evictTab(t);
      diffView.evictTab(t);
      if (t.kind === 'api') apiCtrl.disposeApiTab(t);
      if (t.kind === 'db-query') dbCtrl.disposeDbQueryTab?.(t);
    }
  }
  state.tabs = next;
  if (sess.activeTabKey && state.tabs.some((t) => t.key === sess.activeTabKey)) {
    state.activeTabKey = sess.activeTabKey;
  } else if (!state.tabs.some((t) => t.key === state.activeTabKey)) {
    state.activeTabKey = state.tabs[0]?.key || null;
  }
  restoreGroups(state, sess.editorGroups);

  const termChanged =
    'terminalOpen' in sess ||
    'terminalGroups' in sess ||
    'terminalHeight' in sess ||
    'terminalSidebarVisible' in sess ||
    'terminalMaximized' in sess;
  if (termChanged) {
    await terminalCtrl.syncWithServer({
      workspaces: state.workspaces,
      restoreOpen: sess.terminalOpen,
      restoreHeight: sess.terminalHeight,
      restoreSidebarVisible: sess.terminalSidebarVisible,
      restoreMaximized: sess.terminalMaximized,
      restoreActiveSessionId: sess.activeTerminalSessionId,
      restoreLayout: sess.terminalGroups?.length
        ? { groups: sess.terminalGroups, activeGroupIdx: sess.activeTerminalGroupIdx || 0 }
        : { groups: [], activeGroupIdx: 0 },
      fromRemote: true,
    });
  }

  restoringUiSession = true;
  try {
    renderAll();
  } finally {
    restoringUiSession = false;
  }
  if (searchChanged) {
    if (!state.searchQuery.trim()) {
      state.searchResult = null;
      state.searchError = null;
    } else if (state.activeView === 'search') {
      searchCtrl.run({ addHistory: false });
    } else {
      state.searchResult = null;
    }
  }
  if (state.activeView === 'git' && state.gitGraphOpen && state.gitGraphWs && !state.gitLogByWs.has(state.gitGraphWs)) {
    loadGitLog(state.gitGraphWs);
  } else if (state.activeView !== prevActiveView) {
    refreshActiveSidebarView();
  }
  const active = state.tabs.find((t) => t.key === state.activeTabKey);
  if (active?.stale || (active && !active.data && !active.loading)) {
    await reloadTabData(active);
    if (state.activeTabKey === active.key) {
      renderViewer();
      renderStatusBar();
    }
  }
  return true;
}

function scheduleUiSessionSave({ immediate = false } = {}) {
  if (!appConnected || !state.workspace || restoringUiSession) return;
  const payload = serializeUiSession();
  if (!payload) return;
  const json = JSON.stringify({ ws: state.workspace, payload });
  if (json === lastSavedUiSessionJson) {
    clearTimeout(uiSessionSaveTimer);
    uiSessionSaveTimer = null;
    return;
  }
  localUiEditSeq++;
  if (pullingUiSession) return;
  clearTimeout(uiSessionSaveTimer);
  uiSessionSaveTimer = setTimeout(() => {
    uiSessionSaveTimer = null;
    flushUiSessionSave();
  }, immediate ? 0 : 400);
}

function getGitRepoRoots() {
  return state.gitRepos.length ? state.gitRepos : state.roots.filter((r) => r.git?.isRepo);
}

function findGitRoot(ws) {
  return state.gitRepos.find((r) => r.workspace === ws) || state.roots.find((r) => r.workspace === ws) || null;
}

function computeRootsSignature(roots, gitRepos = []) {
  if (!Array.isArray(roots) || !roots.length) return '';
  const rootSet = new Set(roots.map((r) => r.workspace));
  const rootSig = roots
    .map((r) => {
      const g = r.git || {};
      const entrySig = (r.entries || [])
        .map((e) => `${e.name}:${e.type}:${e.gitStatus || ''}:${e.gitDirty ? 1 : 0}`)
        .join(',');
      return `${r.workspace}#${g.isRepo ? 1 : 0}:${g.branch || ''}:${g.ahead || 0}:${g.behind || 0}:${g.staged?.length || 0}:${g.unstaged?.length || 0}:${g.merged?.length || 0}#${entrySig}`;
    })
    .join('|');
  const extraRepos = Array.isArray(gitRepos)
    ? gitRepos.filter((r) => r?.workspace && !rootSet.has(r.workspace))
    : [];
  if (!extraRepos.length) return rootSig;
  const repoSig = extraRepos
    .map((r) => {
      const g = r.git || {};
      return `${r.workspace}#${g.branch || ''}:${g.ahead || 0}:${g.behind || 0}:${g.staged?.length || 0}:${g.unstaged?.length || 0}:${g.merged?.length || 0}`;
    })
    .join('|');
  return `${rootSig}||${repoSig}`;
}

function getFileGitStatus(ws, relPath) {
  if (!ws || !relPath) return null;
  const rootObj = state.roots.find((r) => r.workspace === ws);
  let g = rootObj?.git;
  let rel = relPath;
  if (!g?.isRepo && state.gitRepos.length > 0) {
    const absPath = `${ws}/${relPath}`;
    const subRepo = state.gitRepos.find(
      (r) => absPath.startsWith(`${r.workspace}/`),
    );
    if (subRepo?.git?.isRepo) {
      g = subRepo.git;
      rel = absPath.slice(subRepo.workspace.length + 1);
    }
  }
  if (!g?.isRepo && ws === state.workspace) g = state.git;
  if (!g?.isRepo) return null;
  const hit =
    g.merged?.find((i) => i.relPath === rel) ||
    g.unstaged?.find((i) => i.relPath === rel) ||
    g.staged?.find((i) => i.relPath === rel);
  return hit?.code || null;
}

let syncingContext = false;
async function syncActiveConversation({ force = false, allowFallback = false } = {}) {
  if (
    syncingContext ||
    (!force && inFlight > 0) ||
    document.querySelector('.sk-ctx-menu, .sk-tree-inline-input, .inline-confirm')
  ) {
    return;
  }
  if (!force && state.workspaces.length === 0 && (state.isGlobalView || state.userClearedWorkspace)) {
    try {
      const res = await callTool('sidekick_settings', { action: 'get' });
      if (res?.settings) settingsCtrl.hydrateSettings(res.settings);
    } catch {}
    return false;
  }
  syncingContext = true;
  try {
    const snap = await callTool('sidekick_sync', {
      currentConversationId: state.conversationId || undefined,
      currentWorkspace: state.workspace || undefined,
      currentWorkspaces: state.workspaces.length ? state.workspaces : undefined,
      currentSignature: computeRootsSignature(state.roots, state.gitRepos) || undefined,
      force,
      allowFallback,
    });
    if (snap?.settings) settingsCtrl.hydrateSettings(snap.settings);
    if (!snap || snap.unchanged || (!snap.workspace && !snap.empty)) return false;
    if (snap.gitOrFsChanged || snap.workspace === state.workspace) {
      applyWorkspaceSnapshot(snap, { preserveTabs: true });
      if (snap.gitOrFsChanged) {
        for (const t of state.tabs) {
          if (!t.untitled && !t.remote && !codeEditorCtrl.isTabDirty(t) && (t.kind === 'file' || t.kind === 'diff')) {
            t.stale = true;
          }
        }
        const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
        if (activeTab?.stale) await reloadTabData(activeTab);
      }
      for (const dirKey of [...state.expandedDirs]) {
        const [ws, dirRel] = dirKey.split('::');
        if (!state.workspaces.includes(ws)) continue;
        try {
          const res = await callTool('sidekick_list_dir', { workspace: ws, relPath: dirRel });
          state.treeChildren.set(dirKey, res.entries || []);
        } catch (err) {
          outputLog.add({ type: 'warning', text: `Could not refresh folder ${dirRel || ws}: ${err?.message || err}` });
        }
      }
      renderAll();
      return true;
    }
    // Never overwrite a manual user selection inside the same conversation
    if (state.userPinned && (!snap.conversationId || snap.conversationId === state.conversationId)) {
      return false;
    }
    applyWorkspaceSnapshot(snap);
    return true;
  } catch {
    // Ignore transient sync errors
    return false;
  } finally {
    syncingContext = false;
  }
}

// ---- Actions ----
async function applyRefreshedSnapshot(snap) {
  if (!snap || (!snap.workspace && !snap.empty)) return;
  applyWorkspaceSnapshot(snap, { preserveTabs: true, skipRender: true });
  state.quickFilesCache = null;

  // Refresh currently expanded subdirectories in bounded batches with timeout
  const validDirs = [];
  for (const dirKey of [...state.expandedDirs]) {
    const [ws, dirRel] = dirKey.split('::');
    if (!state.workspaces.includes(ws)) {
      state.expandedDirs.delete(dirKey);
      continue;
    }
    validDirs.push({ dirKey, ws, dirRel });
  }
  // Background queue (not priority): expanded folders must not flood the host's 4-call limit
  const DIR_BATCH = 2;
  for (let i = 0; i < validDirs.length; i += DIR_BATCH) {
    const batch = validDirs.slice(i, i + DIR_BATCH);
    await Promise.all(
      batch.map(({ dirKey, ws, dirRel }) =>
        callTool('sidekick_list_dir', { workspace: ws, relPath: dirRel }, { timeoutMs: 10000 })
          .then((res) => {
            state.treeChildren.set(dirKey, res.entries || []);
          })
          .catch(() => {
            state.expandedDirs.delete(dirKey);
            state.treeChildren.delete(dirKey);
          }),
      ),
    );
  }

  explorerCtrl.onWorkspaceRefreshed();

  // Mark all open tabs stale and immediately reload the active tab so disk edits appear
  for (const t of state.tabs) if (isReloadableTab(t)) t.stale = true;
  const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
  if (activeTab) {
    await reloadTabData(activeTab);
  }

  renderAll();
}

const runGuardedRefresh = createRefreshGuard({
  cooldownMs: 1500,
  timeoutMs: 20000,
  run: async () => {
    const snap = await tabCallTool(
      'sidekick_set_workspace',
      {
        paths: state.workspaces,
        conversationId: state.conversationId || undefined,
        pinned: state.userPinned,
      },
      { timeoutMs: 15000 },
    );
    if (!snap || (!snap.workspace && !snap.empty)) {
      throw new Error('Workspace refresh returned an empty snapshot');
    }
    await applyRefreshedSnapshot(snap);
    errorCenter.resolve('workspace-refresh');
    showToast('Refreshed', 'success');
  },
  onError: (err) => {
    const msg = err?.message || String(err || 'Workspace refresh failed');
    errorCenter.note(`Workspace refresh failed: ${msg}`);
    showToast(msg, 'error');
    if (isConnectionError(err)) {
      serverWatch?.suspect(msg);
    }
  },
});

async function refreshWorkspace({ force = true, clearGitLog = false } = {}) {
  if (!state.workspaces.length) return false;
  return runGuardedRefresh({
    force,
    clearGitLog: clearGitLog ? () => state.gitLogByWs.clear() : undefined,
  });
}

let reloadingPlugin = false;
let updateState = {
  checking: false,
  updating: false,
  updateAvailable: false,
  canSelfUpdate: false,
  dirty: false,
  mode: 'unknown',
  currentVersion: '',
  remoteVersion: '',
  localSha: null,
  remoteSha: null,
  behindCount: 0,
  latestSummary: '',
  checkedAt: 0,
  error: null,
};
let lastAnnouncedUpdateKey = null;

function renderUpdateIndicator() {
  const btn = $('statusUpdate');
  const labelEl = $('statusUpdateLabel');
  if (btn) {
    const show = Boolean(updateState.updateAvailable || updateState.updating);
    btn.hidden = !show;
    btn.disabled = Boolean(updateState.updating);
    btn.classList.toggle('is-updating', Boolean(updateState.updating));
    if (labelEl) {
      labelEl.textContent = updateState.updating ? 'Updating…' : 'Update';
    }
    const target = updateState.remoteSha || (updateState.remoteVersion ? `v${updateState.remoteVersion}` : 'latest');
    const summary = updateState.latestSummary ? `: ${updateState.latestSummary}` : '';
    btn.title = updateState.updating
      ? 'Updating Sidekick…'
      : updateState.dirty
        ? `Update available (${target}${summary}) — commit or stash local changes first`
        : `Update Sidekick to ${target}${summary} — Click to update & reload`;
  }
  if (state.activeTabKey === 'settings') {
    renderViewer();
  }
}

async function applyPluginRefreshFlow(res, { verb = 'Reloaded', restartRequested = true } = {}) {
  state.gitLogByWs.clear();

  if (res?.restartScheduled) {
    showToast(res.restartMode === 'in-process' ? 'Reloading Sidekick server…' : 'Restarting Sidekick server…');
    // Calls issued before the restart will never be answered by the old server instance.
    await sleep(res.restartMode === 'in-process' ? 120 : 500);
    abortPendingToolCalls();
    await waitForSidekickServer({ previousInstanceId: res.instanceId || null });
  }

  let postNotice = verb;
  let postNoticeType = 'success';
  if (res?.depsInstalled && res?.restartMode === 'in-process') {
    postNotice = `${verb} (dependencies changed — restart Antigravity if native modules fail)`;
    postNoticeType = 'warning';
  } else if (restartRequested && !res?.restartScheduled) {
    postNotice = 'UI refreshed, but MCP server did not restart — restart Sidekick in MCP Servers for backend changes';
    postNoticeType = 'warning';
  }

  const reloadHint = {
    workspaces: state.userPinned || state.isGlobalView ? state.workspaces : [],
    notice: postNotice,
    noticeType: postNoticeType,
    openSettings: state.activeTabKey === 'settings',
  };

  if (res?.rebuilt || res?.restartScheduled) {
    showToast('Loading new UI…');
    const html = await fetchFreshUiHtml();
    if (html) {
      hotSwapDocument(html, reloadHint);
      return true;
    }
    const canHttpReload =
      window.location.protocol === 'http:' || window.location.protocol === 'https:';
    if (canHttpReload) {
      saveReloadHint(reloadHint);
      window.location.reload();
      return true;
    }
  }

  // No new document: refresh state in place.
  if (res?.snapshot) {
    await applyRefreshedSnapshot(res.snapshot);
  } else if (state.workspaces.length) {
    refreshWorkspace();
  }
  vpnCtrl.refresh({
    silent: true,
    ensureMenuBar: state.activeView === 'vpn' && !state.sidebarCollapsed,
  });
  if (state.activeView === 'services') servicesCtrl.refresh({ silent: true });
  else if (state.activeView === 'hosts') hostsCtrl.refresh?.({ silent: true });
  else if (state.activeView === 'api') apiCtrl.refresh?.({ silent: true });
  else if (state.activeView === 'db') dbCtrl.refresh?.({ silent: true });
  showToast(
    res?.rebuilt || res?.restartScheduled
      ? `${postNotice} — reopen Sidekick to load the new UI`
      : postNotice,
    postNoticeType,
  );
  return false;
}

async function checkForUpdates({ force = false, silent = true } = {}) {
  if (updateState.checking || updateState.updating) return updateState;
  updateState = { ...updateState, checking: true, error: null };
  renderUpdateIndicator();
  try {
    const res = await callTool('sidekick_check_update', { force }, { timeoutMs: 15000 });
    updateState = {
      ...updateState,
      ...(res || {}),
      checking: false,
    };
    renderUpdateIndicator();
    if (updateState.updateAvailable) {
      const key = `${updateState.remoteSha || ''}:${updateState.remoteVersion || ''}`;
      if (!silent || key !== lastAnnouncedUpdateKey) {
        lastAnnouncedUpdateKey = key;
        const target = updateState.remoteSha || (updateState.remoteVersion ? `v${updateState.remoteVersion}` : 'latest');
        showToast(`Sidekick update available (${target})`, 'info');
      }
    } else if (!silent) {
      if (updateState.error) {
        showToast(`Could not check for updates: ${updateState.error}`, 'warning');
      } else {
        showToast('Sidekick is up to date', 'success');
      }
    }
  } catch (err) {
    updateState = {
      ...updateState,
      checking: false,
      error: err?.message || 'Update check failed',
    };
    renderUpdateIndicator();
    if (!silent) {
      showToast(`Update check failed: ${updateState.error}`, 'error');
    }
  }
  return updateState;
}

async function updatePlugin() {
  if (updateState.updating || reloadingPlugin) return;
  if (updateState.dirty) {
    showToast('Local edits in Sidekick folder block auto-update; commit or stash them first.', 'warning');
    return;
  }
  if (updateState.mode === 'copy' && !updateState.canSelfUpdate) {
    showToast(
      `Version v${updateState.remoteVersion || 'latest'} is available — re-run install.sh or install.ps1 to update.`,
      'info',
    );
    return;
  }
  updateState = { ...updateState, updating: true };
  reloadingPlugin = true;
  renderUpdateIndicator();
  let swapped = false;
  try {
    showToast('Updating Sidekick…');
    const res = await callTool(
      'sidekick_update_plugin',
      {
        currentWorkspace: state.workspace || undefined,
        currentWorkspaces: state.workspaces.length ? state.workspaces : undefined,
        instanceId: UI_INSTANCE_ID,
        knownRev: uiSessionRevWs === state.workspace ? uiSessionRev : 0,
        uiSession: serializeUiSession(),
      },
      { priority: true, timeoutMs: 120000 },
    );
    swapped = await applyPluginRefreshFlow(res, { verb: 'Sidekick updated' });
  } catch (err) {
    showToast(`Update failed: ${err.message}`, 'error');
  } finally {
    if (!swapped) {
      reloadingPlugin = false;
      updateState = { ...updateState, updating: false };
      renderUpdateIndicator();
    }
  }
}

/** Wait until the (restarted) MCP server answers, optionally with a different instance id. */
async function waitForSidekickServer({ previousInstanceId = null, deadlineMs = 45000 } = {}) {
  const until = Date.now() + deadlineMs;
  let sawFailure = false;
  while (Date.now() < until) {
    try {
      const res = await callTool('sidekick_settings', { action: 'get' }, { priority: true, timeoutMs: 2500 });
      const id = res?.instanceId || null;
      if (!previousInstanceId) {
        // Old server without instance ids: accept the first answer after a failure, or after a grace period.
        if (sawFailure || Date.now() > until - deadlineMs + 6000) return res;
      } else if (id && id !== previousInstanceId) {
        return res;
      }
    } catch {
      sawFailure = true;
    }
    await sleep(600);
  }
  throw new Error('Sidekick server did not come back after restart');
}

async function fetchFreshUiHtml() {
  try {
    const res = await callTool('sidekick_ui_bundle', {}, { priority: true, timeoutMs: 20000 });
    if (typeof res?.html === 'string' && res.html.includes('<html')) return res.html;
  } catch {
    // fall back to resources/read
  }
  try {
    const res = await app.readServerResource({ uri: 'ui://sidekick/app.html' }, { timeout: 15000 });
    const html = res?.contents?.find((c) => typeof c?.text === 'string')?.text;
    if (html && html.includes('<html')) return html;
  } catch {
    // host may not proxy resources/read
  }
  return null;
}

/** Replace this view's document with a freshly built bundle without the host remounting the iframe. */
function hotSwapDocument(html, reloadHint = null) {
  saveReloadHint(
    reloadHint || {
      workspaces: state.userPinned || state.isGlobalView ? state.workspaces : [],
      openSettings: state.activeTabKey === 'settings',
    },
  );
  abortPendingToolCalls('Sidekick view reloaded');
  try {
    windowAbort.abort();
  } catch {}
  for (const tab of state.tabs) {
    try {
      if (tab.kind === 'sftp') hostsCtrl.disconnectSftpTab(tab);
      if (tab.kind === 'api') apiCtrl.disposeApiTab(tab);
      if (tab.kind === 'ssh') sshTabCtrl.disposeSshTab(tab);
      if (tab.kind === 'db-query') dbCtrl.disposeDbQueryTab?.(tab);
    } catch {}
  }
  try {
    terminalCtrl.disposeAll?.();
  } catch {}
  // Stop every timer of the old bundle: its realm stays alive after document.open().
  const maxId = setTimeout(() => {}, 0);
  for (let i = 0; i <= maxId; i++) {
    clearTimeout(i);
    clearInterval(i);
  }
  try {
    app.close?.();
  } catch {
    // ignore
  }
  document.open();
  document.write(html);
  document.close();
}

function syncReloadButtonsUi() {
  const btn = $('btnReloadPlugin');
  if (btn) {
    btn.classList.toggle('is-reloading', reloadingPlugin);
    btn.disabled = reloadingPlugin;
  }
  const settingsBtn = $('btnSettingsReloadPlugin');
  if (settingsBtn) {
    settingsBtn.disabled = reloadingPlugin || Boolean(updateState.updating);
    settingsBtn.textContent = reloadingPlugin ? 'Reloading…' : 'Reload Plugin';
  }
}

async function reloadPlugin({ rebuild = true, restartServer = true } = {}) {
  if (reloadingPlugin || updateState.updating) return;
  reloadingPlugin = true;
  syncReloadButtonsUi();
  let swapped = false;
  try {
    showToast(rebuild ? 'Rebuilding Sidekick…' : 'Reloading Sidekick…');
    const res = await callTool(
      'sidekick_reload_plugin',
      {
        currentWorkspace: state.workspace || undefined,
        currentWorkspaces: state.workspaces.length ? state.workspaces : undefined,
        instanceId: UI_INSTANCE_ID,
        knownRev: uiSessionRevWs === state.workspace ? uiSessionRev : 0,
        uiSession: serializeUiSession(),
        rebuild,
        restartServer,
      },
      { priority: true, timeoutMs: 90000 },
    );
    swapped = await applyPluginRefreshFlow(res, {
      verb: 'Plugin reloaded',
      restartRequested: restartServer,
    });
  } catch (err) {
    showToast(`Reload failed: ${err.message}`, 'error');
    if (/build failed/i.test(err.message)) console.error(err.message);
  } finally {
    if (!swapped) {
      reloadingPlugin = false;
      syncReloadButtonsUi();
    }
  }
}

let activeMenuEl = null;
let activeMenuOnClose = null;
function closeContextMenu() {
  if (activeMenuEl) {
    activeMenuEl.remove();
    activeMenuEl = null;
  }
  const onClose = activeMenuOnClose;
  activeMenuOnClose = null;
  onClose?.();
}

function openContextMenu(anchorEl, items, opts = {}) {
  closeContextMenu();
  const menu = document.createElement('div');
  menu.className = 'sk-menu';
  menu.setAttribute('role', 'menu');

  for (const item of items) {
    if (item.sep) {
      const sep = document.createElement('div');
      sep.className = 'sk-menu-sep';
      menu.appendChild(sep);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `sk-menu-item${item.danger ? ' danger' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.disabled = Boolean(item.disabled);
    if (item.title) btn.title = item.title;
    if (typeof item.checked === 'boolean') {
      btn.setAttribute('role', 'menuitemcheckbox');
      btn.setAttribute('aria-checked', String(item.checked));
    }
    const checkMark = item.checked ? '<span class="sk-menu-check codicon codicon-check" aria-hidden="true"></span>' : '';
    // `prefix` is a muted fixed-width column before the label (tree connectors); a blank one keeps names aligned
    const prefixCol = typeof item.prefix === 'string' ? `<span class="sk-menu-prefix" aria-hidden="true">${esc(item.prefix)}</span>` : '';
    btn.innerHTML = `${checkMark}<span class="sk-menu-label">${prefixCol}${esc(item.label)}</span>${item.hint ? `<span class="sk-menu-hint">${esc(item.hint)}</span>` : ''}`;
    btn.onclick = (e) => {
      e.stopPropagation();
      closeContextMenu();
      item.onClick?.();
    };
    if (Array.isArray(item.actions) && item.actions.length) {
      const row = document.createElement('div');
      row.className = 'sk-menu-row';
      row.appendChild(btn);
      const actionsEl = document.createElement('span');
      actionsEl.className = 'sk-menu-actions';
      for (const act of item.actions) {
        const actBtn = document.createElement('button');
        actBtn.type = 'button';
        actBtn.className = `sk-menu-action-btn${act.danger ? ' danger' : ''}`;
        if (act.title) actBtn.title = act.title;
        if (act.ariaLabel) actBtn.setAttribute('aria-label', act.ariaLabel);
        actBtn.innerHTML = act.icon || '';
        actBtn.onclick = (e) => {
          e.stopPropagation();
          if (!act.keepOpen) closeContextMenu();
          act.onClick?.();
        };
        actionsEl.appendChild(actBtn);
      }
      row.appendChild(actionsEl);
      menu.appendChild(row);
    } else {
      menu.appendChild(btn);
    }
  }

  document.body.appendChild(menu);
  const isPoint = anchorEl && typeof anchorEl.clientX === 'number';
  const rect = isPoint
    ? { left: anchorEl.clientX, right: anchorEl.clientX, top: anchorEl.clientY, bottom: anchorEl.clientY }
    : anchorEl.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let left = isPoint ? rect.left : rect.right - mw;
  if (left < 8) left = Math.min(rect.left, window.innerWidth - mw - 8);
  if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
  let top = isPoint ? rect.bottom : rect.bottom + 3;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 3);
  menu.style.left = `${Math.max(6, left)}px`;
  menu.style.top = `${Math.max(6, top)}px`;
  activeMenuEl = menu;
  activeMenuOnClose = typeof opts?.onClose === 'function' ? opts.onClose : null;
  return () => {
    if (activeMenuEl === menu) closeContextMenu();
  };
}

/**
 * Copies text: browser clipboard first, then the hidden-textarea fallback, then the OS clipboard
 * through the server (the MCP App iframe is usually not allowed to write the clipboard itself).
 */
async function writeClipboardText(text) {
  try {
    await navigator.clipboard.writeText(String(text ?? ''));
    return true;
  } catch {
    return false;
  }
}


async function copyTextToClipboard(text, label = 'Copied', type = undefined) {
  if (await writeClipboardText(text)) showToast(label, type);
  else showToast('Could not copy to clipboard', 'error');
}

async function revealInFinder(absPath) {
  if (!absPath) return;
  try {
    await callTool('sidekick_browse_fs', { path: absPath, action: 'reveal' });
    showToast(IS_MAC ? 'Revealed in Finder' : IS_WIN ? 'Revealed in File Explorer' : 'Opened containing folder', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openWithSystemApp(absPath) {
  if (!absPath) return;
  try {
    await callTool('sidekick_browse_fs', { path: absPath, action: 'open' });
    showToast('Opened with default application', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function buildPathContextMenuItems(target) {
  return buildPathMenuItems(target, {
    newEntry: (kind, opts) => explorerCtrl.startNewEntry(kind, opts),
    openToSide: (ws, relPath) => openToTheSide(ws, relPath),
    openWith: (absPath) => openWithSystemApp(absPath),
    reveal: (absPath) => revealInFinder(absPath),
    // Like VS Code: always a new terminal whose cwd is the folder (a file's parent). Without forceNew the
    // drawer/server reused the workspace-root terminal, so the chosen folder was ignored.
    openTerminal: async (cwd) => {
      try {
        await terminalCtrl.openTerminal({ kind: 'local', cwd, forceNew: true });
      } catch (err) {
        showToast(`Could not open terminal: ${err.message}`);
      }
    },
    attach: (desc) => dragContextCtrl.attachDescriptor(desc),
    copyText: (text, label) => copyTextToClipboard(text, label),
    duplicate: (ws, relPath) => codeEditorCtrl.duplicateEntry({ ws, relPath }),
    rename: (ws, relPath) => explorerCtrl.startRename(ws, relPath),
    trash: (ws, relPath) => explorerCtrl.moveToTrash(ws, relPath),
    addFolder: () => openFolderPicker(null, 'folderAdder'),
    removeFolder: (ws) => modifyWorkspaceRoots(ws, 'remove'),
    closeFolder: () => closeWorkspace(),
  });
}


function autoGrowTextarea(el) {
  if (!el) return;
  const maxH = 180;
  const isEmpty = !el.value && Boolean(el.placeholder);
  if (isEmpty) {
    el.value = el.placeholder;
  }
  el.style.height = '0px';
  const rawH = Math.max(28, el.scrollHeight);
  if (isEmpty) {
    el.value = '';
  }
  el.style.overflowY = rawH > maxH ? 'auto' : 'hidden';
  el.style.height = `${Math.min(maxH, rawH)}px`;
}

let tabUseSeq = 0;
const MAX_WARM_TABS = 5;

function touchTab(tab) {
  if (tab) tab._lastUsed = ++tabUseSeq;
}

function isTabWarm(t) {
  if (!t || t.stale || t.loading) return false;
  if (t.kind === 'db-table') return Boolean(t.db?.data);
  if (t.kind === 'search-editor') return Boolean(t.searchSnapshot?.files?.length);
  return Boolean(t.data);
}

function evictInactiveTabs({ maxWarm = MAX_WARM_TABS } = {}) {
  const activeKey = state.activeTabKey;
  const evictable = state.tabs.filter(
    (t) =>
      t.key !== activeKey &&
      t.key !== state.groups.otherKey &&
      !t.untitled &&
      !t.remote &&
      !['ssh', 'sftp', 'vpn', 'settings', 'system', 'services', 'api', 'db-query'].includes(t.kind) &&
      !codeEditorCtrl.isTabDirty(t) &&
      !dbCtrl.hasPendingChanges?.(t) &&
      isTabWarm(t),
  );
  const keepInactive = Math.max(0, maxWarm - 1);
  if (evictable.length <= keepInactive) return;
  evictable.sort((a, b) => (a._lastUsed || 0) - (b._lastUsed || 0));
  const dropCount = evictable.length - keepInactive;
  for (let i = 0; i < dropCount; i++) {
    const t = evictable[i];
    codeEditorCtrl.evictTab(t);
    diffView.evictTab(t);
    t.data = null;
    t.savedContent = undefined;
    t.savedLines = undefined;
    t.editContent = undefined;
    t.blameLines = undefined;
    t.blameLoaded = false;
    t._dvRows = null;
    t._dvFirstRowOfChange = null;
    if (t.db) {
      t.db.data = null;
      t.db.selectedCell = null;
    }
    if (t.kind === 'search-editor' && t.searchSnapshot) {
      t.searchSnapshot = { ...t.searchSnapshot, files: [], totalMatches: 0 };
    }
    t.stale = true;
  }
}

async function loadCompareSpec(spec) {
  if (!spec) return null;
  if (spec.kind === 'files') {
    return tabCallTool('sidekick_explorer', { action: 'compare', left: spec.left, right: spec.right });
  }
  if (spec.kind === 'saved') {
    return tabCallTool('sidekick_explorer', {
      action: 'compare',
      left: { workspace: spec.workspace, relPath: spec.relPath },
      right: { content: spec.rightContent, relPath: spec.relPath, label: spec.label || `${spec.relPath} (unsaved)` },
    });
  }
  if (spec.kind === 'timeline') {
    return tabCallTool('sidekick_explorer', {
      action: 'timeline_diff',
      repoRoot: spec.repoRoot,
      hash: spec.hash,
      relPath: spec.relPath,
    });
  }
  if (spec.kind === 'replace_preview') {
    return tabCallTool('sidekick_search_job', {
      action: 'replace_preview',
      workspace: spec.workspace,
      relPath: spec.relPath,
      query: spec.query,
      replaceText: spec.replace,
      caseSensitive: Boolean(spec.caseSensitive),
      wholeWord: Boolean(spec.wholeWord),
      isRegex: Boolean(spec.isRegex),
      preserveCase: Boolean(spec.preserveCase),
    });
  }
  return null;
}

const NON_RELOADABLE_TAB_KINDS = new Set(['settings', 'system', 'services', 'terminals', 'sftp', 'ssh', 'vpn', 'db-query']);

function isReloadableTab(tab) {
  return Boolean(tab) && !tab.untitled && !tab.virtual && !NON_RELOADABLE_TAB_KINDS.has(tab.kind);
}

function reloadTabData(tab) {
  if (!isReloadableTab(tab)) {
    // Nothing to reload: clear the flag, or renderViewer -> reloadTabData().then(renderViewer) spins forever
    // in microtasks and freezes the webview (refresh with the Settings tab open).
    if (tab) tab.stale = false;
    return Promise.resolve();
  }
  if (tab._reloadPromise) return tab._reloadPromise;
  const run = (async () => {
    touchTab(tab);
    tab.loading = true;
    tab.error = null;
    try {
      if (tab.kind === 'search-editor') {
        const snap = tab.searchSnapshot || {};
        if (!snap.query?.trim() || !state.workspaces.length) {
          tab.stale = false;
          return;
        }
        const res = await tabCallTool('sidekick_search', {
          workspace: state.workspace || state.workspaces[0],
          workspaces: state.workspaces,
          query: snap.query,
          caseSensitive: Boolean(snap.flags?.caseSensitive),
          wholeWord: Boolean(snap.flags?.wholeWord),
          isRegex: Boolean(snap.flags?.isRegex),
          includeGlob: snap.include || '',
          excludeGlob: snap.exclude || '',
          useIgnoreFiles: snap.flags?.useIgnoreFiles !== false,
        });
        tab.searchSnapshot = {
          ...snap,
          files: res?.files || [],
          totalMatches: res?.totalMatches || 0,
        };
        tab.stale = false;
        return;
      }
      if (tab.kind === 'api') {
        await apiCtrl.hydrateApiTab(tab);
        return;
      }
      if (tab.remote) {
        tab.data = await tabCallTool('sidekick_sftp', {
          action: 'read_file',
          connId: tab.remote.connId,
          remotePath: tab.remote.remotePath,
        });
        tab.savedContent = undefined;
        tab.stale = false;
        return;
      }
      if (tab.kind === 'db-table') {
        await dbCtrl.loadTableTabData(tab);
        tab.stale = false;
        return;
      }
      if (tab.kind === 'compare') {
        const raw = typeof tab.load === 'function' ? await tab.load() : await loadCompareSpec(tab.compareSpec);
        tab.data = raw?.sides ? diffView.buildData(raw.sides, raw) : raw;
      } else if (tab.kind === 'commit') {
        tab.data = await tabCallTool('sidekick_git_info', {
          workspace: tab.workspace,
          kind: 'show',
          hash: tab.commitHash,
        });
      } else if (tab.kind === 'diff' && !tab.legacyDiff) {
        await diffView.load(tab);
      } else if (tab.kind === 'diff') {
        tab.data = await tabCallTool('sidekick_git_diff', {
          workspace: tab.workspace,
          relPath: tab.relPath,
          staged: Boolean(tab.staged),
          untracked: Boolean(tab.untracked),
        });
      } else {
        tab.data = await tabCallTool('sidekick_read_file', {
          workspace: tab.workspace,
          relPath: tab.relPath,
        });
        tab.blameLoaded = false;
        tab.blameLines = undefined;
        delete tab._blameRetryAt;
      }
      tab.stale = false;
    } catch (err) {
      tab.error = err.message;
    } finally {
      tab.loading = false;
      tab._reloadPromise = null;
      evictInactiveTabs({ maxWarm: document.visibilityState === 'hidden' ? 1 : MAX_WARM_TABS });
    }
  })();
  tab._reloadPromise = run;
  return run;
}

async function toggleDirectory(ws, relPath) {
  const key = treeKey(ws, relPath);
  if (state.expandedDirs.has(key)) {
    state.expandedDirs.delete(key);
    renderSidebar();
    scheduleUiSessionSave();
    return;
  }
  state.expandedDirs.add(key);
  if (!state.treeChildren.has(key)) {
    state.loadingDirs.add(key);
    renderSidebar();
    try {
      const res = await callTool('sidekick_list_dir', { workspace: ws, relPath });
      state.treeChildren.set(key, res.entries || []);
    } catch (err) {
      state.expandedDirs.delete(key);
      showToast(err.message);
    } finally {
      state.loadingDirs.delete(key);
    }
  }
  renderSidebar();
  scheduleUiSessionSave();
}

/**
 * Opens a file from an SFTP connection in the editor. The tab has no workspace; saving goes back
 * over SFTP (see codeEditorCtrl.saveTab) and refuses to overwrite a file changed on the server.
 */
async function openRemoteFile({ connId, remotePath, hostLabel, line = null, dropTabOnError = false }) {
  if (!connId || !remotePath) return { ok: false, error: 'Missing remote file reference' };
  const key = `remote:${connId}:${remotePath}`;
  const prevActiveKey = state.activeTabKey;
  let tab = state.tabs.find((t) => t.key === key);
  const hadTab = Boolean(tab);
  if (!tab) {
    tab = {
      key,
      kind: 'file',
      workspace: null,
      workspaceName: hostLabel || 'SFTP',
      relPath: remotePath,
      name: remotePath.split('/').pop(),
      remote: { connId, remotePath, hostLabel: hostLabel || '' },
      data: null,
      highlightLine: line || null,
      selStart: null,
      selEnd: null,
      loading: true,
      error: null,
      stale: false,
    };
    state.tabs.push(tab);
  } else if (line) {
    tab.highlightLine = line;
  }
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  if (!tab.data || tab.error) {
    await reloadTabData(tab);
    if (tab.error && dropTabOnError && !hadTab) {
      const idx = state.tabs.indexOf(tab);
      if (idx !== -1) state.tabs.splice(idx, 1);
      if (state.activeTabKey === key) state.activeTabKey = prevActiveKey;
      renderAll();
      return { ok: false, error: tab.error };
    }
    renderViewer();
    renderStatusBar();
  }
  if (tab.error) return { ok: false, error: tab.error, tab };
  if (line) scrollToLine(line);
  return { ok: true, tab };
}

async function openFileTab(
  relPath,
  highlightLineNum = null,
  targetWorkspace = null,
  { forceReload = false, select = null, preserveFocus = false, preview = false } = {},
) {
  const ws = targetWorkspace || state.workspace;
  if (!ws || !relPath) return;
  const rootObj = state.roots.find((r) => r.workspace === ws);
  const wsName = rootObj?.name || ws.split('/').pop();
  const key = `file:${ws}::${relPath}`;
  state.selectedTreeKey = treeKey(ws, relPath);

  let tab = state.tabs.find((t) => t.key === key);
  const isDirty = tab && codeEditorCtrl.isTabDirty(tab);
  const asPreview = preview && settingsCtrl.getSettings().previewTabs !== false;
  // Opening the same file "for real" (Quick Open, Enter, …) keeps a preview tab
  if (tab?.preview && !preview && !forceReload) delete tab.preview;
  const shouldReload =
    forceReload || (!isDirty && (!tab || !tab.data || tab.error || tab.stale));

  if (!tab) {
    tab = {
      key,
      kind: 'file',
      workspace: ws,
      workspaceName: wsName,
      relPath,
      name: relPath.split('/').pop(),
      data: null,
      highlightLine: highlightLineNum,
      selStart: null,
      selEnd: null,
      loading: true,
      error: null,
      stale: false,
      ...(asPreview ? { preview: true } : {}),
      ...(state.groups.open ? { group: state.groups.focus } : {}),
    };
    const replaced = asPreview ? findReplaceablePreview(state, (t) => codeEditorCtrl.isTabDirty(t)) : null;
    if (replaced) state.tabs.splice(state.tabs.indexOf(replaced), 1, tab);
    else state.tabs.push(tab);
  } else if (highlightLineNum !== null) {
    tab.highlightLine = highlightLineNum;
  }

  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();

  if (shouldReload) {
    if (forceReload && tab) {
      tab.savedContent = undefined;
      tab.blameLoaded = false;
    }
    await reloadTabData(tab);
    if (state.activeTabKey === tab.key) {
      renderViewer();
      renderStatusBar();
    }
  }

  if (select) {
    // Search result: select the match itself (the editor scrolls it into view)
    requestAnimationFrame(() => {
      if (!codeEditorCtrl.revealRange(tab, select, { focus: !preserveFocus }) && highlightLineNum) {
        scrollToLine(highlightLineNum);
      }
    });
  } else if (highlightLineNum) {
    scrollToLine(highlightLineNum);
  }
}

async function openDiffTab(item, staged = false, targetWorkspace = null, { revealLine = null } = {}) {
  const ws = targetWorkspace || state.workspace;
  if (!ws || !item?.relPath) return;
  const rootObj = findGitRoot(ws);
  const wsName = rootObj?.name || ws.split('/').pop();
  const key = `diff:${ws}::${staged ? 'staged:' : ''}${item.relPath}`;
  let tab = state.tabs.find((t) => t.key === key);
  if (!tab) {
    tab = {
      key,
      kind: 'diff',
      workspace: ws,
      workspaceName: wsName,
      relPath: item.relPath,
      name: `${item.name} (${staged ? 'Staged' : item.code || 'Diff'})`,
      staged,
      untracked: Boolean(item.untracked),
      data: null,
      loading: true,
      error: null,
      stale: false,
    };
    state.tabs.push(tab);
  }
  if (revealLine) {
    tab.revealLine = revealLine;
    tab.diffScrollTop = 0;
    tab.diffFocusChange = -1;
  }

  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();

  await reloadTabData(tab);
  renderViewer();
  renderStatusBar();
}

/** One file as changed by a commit, in the diff editor (graph file list, blame hover "Open Changes"). */
async function openCommitFileDiffTab(ws, hash, relPath, { oldRelPath = '', shortHash = '' } = {}) {
  if (!ws || !hash || !relPath) return;
  const rootObj = findGitRoot(ws);
  const short = shortHash || hash.slice(0, 8);
  const key = `commitdiff:${ws}::${hash}::${relPath}`;
  let tab = state.tabs.find((t) => t.key === key);
  if (!tab) {
    tab = {
      key,
      kind: 'diff',
      workspace: ws,
      workspaceName: rootObj?.name || ws.split('/').pop(),
      relPath,
      oldRelPath,
      name: `${relPath.split('/').pop()} (${short})`,
      commitHash: hash,
      data: null,
      loading: true,
      error: null,
      stale: false,
    };
    state.tabs.push(tab);
  }
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  await reloadTabData(tab);
  renderViewer();
  renderStatusBar();
}

async function openCommitDiffTab(commit, targetWorkspace = null) {
  const ws = targetWorkspace || state.workspace;
  if (!ws || !commit?.hash) return;
  const rootObj = findGitRoot(ws);
  const wsName = rootObj?.name || ws.split('/').pop();
  const key = `commit:${ws}::${commit.hash}`;
  let tab = state.tabs.find((t) => t.key === key);
  if (!tab) {
    tab = {
      key,
      kind: 'commit',
      workspace: ws,
      workspaceName: wsName,
      relPath: `${commit.shortHash} — ${commit.subject || 'commit'}`,
      name: `${commit.shortHash}`,
      commitHash: commit.hash,
      commitSubject: commit.subject || '',
      data: null,
      loading: true,
      error: null,
      stale: false,
    };
    state.tabs.push(tab);
  }
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();

  await reloadTabData(tab);
  renderViewer();
  renderStatusBar();
}

function closeTabDirect(key) {
  const idx = state.tabs.findIndex((t) => t.key === key);
  if (idx === -1) return;
  normalizeGroups(state);
  const next = neighbourAfterClose(state, key);
  const [closed] = state.tabs.splice(idx, 1);
  rememberClosed(state, serializeTabForSession(closed));
  if (closed?.kind === 'sftp') {
    hostsCtrl.disconnectSftpTab(closed);
  }
  if (closed?.kind === 'ssh') {
    sshTabCtrl.disposeSshTab(closed);
  }
  if (closed?.kind === 'api') {
    apiCtrl.disposeApiTab(closed);
  }
  if (closed?.kind === 'db-query') {
    dbCtrl.disposeDbQueryTab?.(closed);
  }
  if (state.activeTabKey === key) {
    // Closing the last tab of a group hands the focus back to the other one
    state.activeTabKey = next ? next.key : state.groups.open ? state.groups.otherKey : null;
    state.selectedTreeKey = next && next.kind === 'file' ? treeKey(next.workspace, next.relPath) : null;
  }
  if (!state.activeTabKey) {
    state.selectedTreeKey = null;
    if (state.isNarrow && !terminalCtrl.isOpen()) {
      state.narrowMode = 'sidebar';
    }
  }
  renderAll();
  scheduleUiSessionSave({ immediate: true });
}

function closeTab(key) {
  codeEditorCtrl.requestCloseTab(key);
}

function closeTabsBatch(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return;
  let firstDirtyKey = null;
  for (const key of [...keys]) {
    const t = state.tabs.find((tab) => tab.key === key);
    if (!t) continue;
    if (codeEditorCtrl.isTabDirty(t)) {
      if (!firstDirtyKey) firstDirtyKey = key;
      continue;
    }
    closeTabDirect(key);
  }
  if (firstDirtyKey) {
    codeEditorCtrl.requestCloseTab(firstDirtyKey);
  }
}

async function revealFileInExplorer(ws, relPath) {
  if (!ws || !relPath) return;
  state.activeView = 'explorer';
  state.sidebarCollapsed = false;
  if (state.isNarrow) state.narrowMode = 'sidebar';
  state.collapsedRoots.delete(ws);

  const parts = relPath.split('/').filter(Boolean);
  let cur = '';
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur ? `${cur}/${parts[i]}` : parts[i];
    const dirKey = treeKey(ws, cur);
    state.expandedDirs.add(dirKey);
    if (!state.treeChildren.has(dirKey)) {
      try {
        const res = await callTool('sidekick_list_dir', { workspace: ws, relPath: cur });
        state.treeChildren.set(dirKey, res.entries || []);
      } catch {
        // Ignore unreadable parent directory
      }
    }
  }
  state.selectedTreeKey = treeKey(ws, relPath);
  renderAll();
  requestAnimationFrame(() => {
    const targetRow = document.querySelector('#treeList .tree-row.selected');
    targetRow?.scrollIntoView({ block: 'center', behavior: 'instant' });
  });
}

/** Markdown (and the other previewable files): the same preview toggles as the toolbar, from the tab's own menu. */
function tabPreviewMenuItems(tab) {
  if (tab.kind !== 'file' || tab.untitled || !tab.data || tab.data.binary) return [];
  const pk = getPreviewKind(tab.relPath, tab.data);
  if (!pk || isMediaOnlyPreviewKind(pk)) return [];
  const apply = async (mode) => {
    if (state.activeTabKey !== tab.key) await activateTabByKey(tab.key);
    if (mode === 'preview') {
      tab.previewMode = !tab.previewMode;
      if (tab.previewMode) tab.splitPreview = false;
    } else {
      tab.splitPreview = !tab.splitPreview;
      if (tab.splitPreview) tab.previewMode = false;
    }
    renderViewer();
    renderStatusBar();
    scheduleUiSessionSave();
    if (mode === 'side') codeEditorCtrl.relayout({ forceRedraw: true });
  };
  return [
    { sep: true },
    { label: tab.previewMode ? 'Show Source' : 'Open Preview', hint: IS_MAC ? '⇧⌘V' : 'Ctrl+Shift+V', onClick: () => apply('preview') },
    { label: tab.splitPreview ? 'Close Preview to the Side' : 'Open Preview to the Side', onClick: () => apply('side') },
  ];
}

function buildTabContextMenuItems(tab) {
  const isDirtyFn = (t) => codeEditorCtrl.isTabDirty(t);
  normalizeGroups(state);
  const groupTabs = state.groups.open ? tabsInGroup(state, groupOf(tab)) : state.tabs;
  const othersKeys = selectTabKeysToClose(groupTabs, 'others', tab.key, isDirtyFn);
  const rightKeys = selectTabKeysToClose(groupTabs, 'right', tab.key, isDirtyFn);
  const savedKeys = selectTabKeysToClose(groupTabs, 'saved', tab.key, isDirtyFn);
  const allKeys = selectTabKeysToClose(groupTabs, 'all', tab.key, isDirtyFn);

  const items = [
    { label: 'Close', hint: '⌃W', onClick: () => closeTab(tab.key) },
    {
      label: 'Close Others',
      hint: '⌥⌘T',
      disabled: othersKeys.length === 0,
      onClick: () => closeTabsBatch(othersKeys),
    },
    {
      label: 'Close to the Right',
      disabled: rightKeys.length === 0,
      onClick: () => closeTabsBatch(rightKeys),
    },
    {
      label: 'Close Saved',
      disabled: savedKeys.length === 0,
      onClick: () => closeTabsBatch(savedKeys),
    },
    {
      label: 'Close All',
      hint: '⇧⌃W',
      disabled: allKeys.length === 0,
      onClick: () => closeTabsBatch(allKeys),
    },
    { sep: true },
    {
      label: tab.pinned ? 'Unpin' : 'Pin',
      onClick: () => {
        toggleTabPinned(state.tabs, tab.key);
        delete tab.preview;
        renderTabs();
        scheduleUiSessionSave();
      },
    },
    ...(tab.preview
      ? [
          {
            label: 'Keep Open',
            onClick: () => {
              delete tab.preview;
              renderTabs();
              scheduleUiSessionSave();
            },
          },
        ]
      : []),
    ...tabPreviewMenuItems(tab),
    { sep: true },
    ...(state.groups.open
      ? [
          {
            label: 'Move to Other Group',
            onClick: () => moveTabAndRender(tab.key, 1 - groupOf(tab)),
          },
          { label: 'Join Editor Groups', onClick: () => runGroupCommand('join') },
        ]
      : [
          { label: 'Split Right', hint: IS_MAC ? '⌘\\' : 'Ctrl+\\', onClick: () => splitFromTab(tab.key, 'row') },
          { label: 'Split Down', hint: IS_MAC ? '⌥⌘\\' : 'Ctrl+Alt+\\', onClick: () => splitFromTab(tab.key, 'column') },
        ]),
    { sep: true },
    {
      label: 'Copy Sidekick ID',
      disabled: !getTabSidekickId(tab),
      onClick: () => {
        const id = getTabSidekickId(tab);
        copyTextToClipboard(id, `Copied Sidekick ID: ${id}`, 'success');
      },
    },
  ];

  if (tab.kind === 'ssh') {
    items.push(
      { sep: true },
      { label: 'Duplicate', onClick: () => sshTabCtrl.duplicateTab(tab) },
      {
        label: 'Rename',
        onClick: () => {
          state.activeTabKey = tab.key;
          tab.ssh.renaming = true;
          renderViewer();
        },
      },
      { label: 'Split Horizontally', onClick: () => sshTabCtrl.splitTab(tab, 'horizontal') },
      { label: 'Split Vertically', onClick: () => sshTabCtrl.splitTab(tab, 'vertical') },
      { sep: true },
      { label: 'Open SFTP', onClick: () => sshTabCtrl.openSftpForTab(tab) },
    );
    return items;
  }

  if (tab.kind === 'file' && tab.remote) {
    items.push(
      { sep: true },
      {
        label: 'Copy Remote Path',
        onClick: () => copyTextToClipboard(tab.remote.remotePath, 'Copied remote path'),
      },
      {
        label: 'Reload from Server',
        disabled: isDirtyFn(tab),
        onClick: async () => {
          await reloadTabData(tab);
          renderViewer();
        },
      },
    );
    return items;
  }

  if (tab.kind === 'file' || tab.kind === 'diff') {
    const ws = tab.workspace || state.workspace;
    const relPath = tab.relPath;
    const absPath = ws && relPath ? `${ws}/${relPath}` : '';
    const isDirty = isDirtyFn(tab);

    items.push(
      { sep: true },
      {
        label: 'Copy Path',
        hint: '⌥⌘C',
        disabled: !absPath,
        onClick: () => copyTextToClipboard(absPath, 'Copied path'),
      },
      {
        label: 'Copy Relative Path',
        hint: '⌥⇧⌘C',
        disabled: !relPath,
        onClick: () => copyTextToClipboard(relPath, 'Copied relative path'),
      },
      { sep: true },
      {
        label: 'Reveal in Explorer View',
        disabled: !ws || !relPath,
        onClick: () => revealFileInExplorer(ws, relPath),
      },
      {
        label: revealLabel(UI_PLATFORM),
        hint: IS_MAC ? '⌥⌘R' : 'Shift+Alt+R',
        disabled: !absPath,
        onClick: () => revealInFinder(absPath),
      },
    );

    if (ws && relPath && findGitRoot(ws)?.git?.isRepo && !tab.untitled) {
      const selLo = tab.selStart ? Math.min(tab.selStart, tab.selEnd || tab.selStart) : tab.cursorLine || 0;
      const selHi = tab.selStart ? Math.max(tab.selStart, tab.selEnd || tab.selStart) : 0;
      const where = { target: 'file', relPath, line: tab.kind === 'file' ? selLo : 0, endLine: tab.kind === 'file' ? selHi : 0 };
      items.push(
        { sep: true },
        { label: 'Open on Remote', onClick: () => gitUi.openRemote(ws, where) },
        { label: 'Copy Remote URL', onClick: () => gitUi.openRemote(ws, where, { copy: true }) },
      );
    }
    if (tab.kind === 'file' && absPath && state.canToggleAuxPane) {
      items.push({
        label: 'Open in Antigravity Tab',
        onClick: () => openInNativeTab(tab.data?.fileUri || toFileUri(absPath)),
      });
    }
    if (absPath) {
      items.push({
        label: 'Open With...',
        onClick: () => openWithSystemApp(absPath),
      });
    }
    if (state.hostCaps?.updateModelContext && ws && relPath) {
      items.push({
        label: 'Attach to Chat Context',
        hint: '⇧⌘A',
        onClick: () =>
          dragContextCtrl.attachDescriptor({
            kind: 'file',
            workspace: ws,
            relPath,
          }),
      });
    }
    if (tab.kind === 'file' && (isDirty || tab.untitled)) {
      items.push(
        { sep: true },
        { label: tab.untitled ? 'Save As…' : 'Save', hint: IS_MAC ? '⌘S' : 'Ctrl+S', onClick: () => codeEditorCtrl.saveTab(tab) },
        ...(!tab.untitled && isDirty
          ? [{ label: 'Revert File', danger: true, onClick: () => codeEditorCtrl.revertTab(tab) }]
          : []),
      );
    }
    return items;
  }

  if (tab.kind === 'commit' && tab.commitHash) {
    items.push(
      { sep: true },
      {
        label: 'Copy Commit Hash',
        hint: '⌥⌘C',
        onClick: () => copyTextToClipboard(tab.commitHash, 'Copied commit hash'),
      },
    );
  }

  return items;
}

function scrollToLine(lineNum) {
  if (codeEditorCtrl.revealLine(lineNum)) return;
  requestAnimationFrame(() => {
    const row = document.querySelector(`.code-line[data-line="${lineNum}"]`);
    if (row) row.scrollIntoView({ block: 'center', behavior: 'instant' });
  });
}


async function refreshTabsAndGitAfterEdit(affectedWorkspaces) {
  const wsSet = new Set(affectedWorkspaces || state.workspaces);
  for (const t of state.tabs) {
    if (wsSet.has(t.workspace)) t.stale = true;
  }
  const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
  if (activeTab && wsSet.has(activeTab.workspace)) {
    await reloadTabData(activeTab);
    renderViewer();
  }
  const gitTargets = new Set();
  for (const ws of wsSet) {
    const direct = findGitRoot(ws);
    if (direct?.git?.isRepo) gitTargets.add(ws);
    for (const r of state.gitRepos) {
      if (r.workspace.startsWith(`${ws}/`)) gitTargets.add(r.workspace);
    }
  }
  for (const ws of gitTargets) {
    try {
      const g = await callTool('sidekick_git_status', { workspace: ws });
      if (g) applyUpdatedGitStatus(ws, g);
    } catch {
      // Non-fatal
    }
  }
  renderActivityBar();
  renderStatusBar();
}






// ---- Source Control Actions ----
function applyUpdatedGitStatus(ws, gitData) {
  if (!gitData) return;
  const rootObj = state.roots.find((r) => r.workspace === ws);
  if (rootObj) rootObj.git = gitData;
  const repoObj = state.gitRepos.find((r) => r.workspace === ws);
  if (repoObj) repoObj.git = gitData;
  if (ws === state.workspace || state.gitRepos[0]?.workspace === ws) {
    state.git = gitData;
  }
  for (const t of state.tabs) {
    if (
      t.kind === 'file' &&
      !t.untitled &&
      !t.remote &&
      (!t.blameTracked || !t.blameLoaded) &&
      (t.workspace === ws || (t.workspace && ws.startsWith(`${t.workspace}/`)))
    ) {
      t.blameLoaded = false;
      delete t._blameRetryAt;
      if (state.activeTabKey === t.key && t.data && !t.data.binary) {
        codeEditorCtrl.ensureTabEditorInitialized(t);
      }
    }
  }
  if (typeof editorGit !== 'undefined') editorGit.invalidate(ws);
}

function loadGitLog(ws, { force = false } = {}) {
  return gitUi.loadLog(ws, { force });
}

async function runGitAction(ws, payload, { clearMsg = false, reloadLog = false, onError = null } = {}) {
  if (state.busyGitWs.has(ws)) return null;
  state.busyGitWs.add(ws);
  state.gitConfirm = null;
  state.commitPlan = null;
  if (state.activeView === 'git') renderGitBody($('sidebarBody'));
  try {
    const res = await callTool('sidekick_git_action', { workspace: ws, ...payload });
    if (res?.git) applyUpdatedGitStatus(ws, res.git);
    if (clearMsg) {
      if (payload.message) gitUi.rememberCommit(ws, payload.message);
      state.commitMessages.set(ws, '');
    }
    if (res?.output) showToast(res.output);

    // Mark open tabs for this workspace stale and reload active tab if needed
    for (const t of state.tabs) {
      if (t.workspace === ws) t.stale = true;
    }
    const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (activeTab && activeTab.workspace === ws) {
      await reloadTabData(activeTab);
    }

    if (reloadLog) {
      state.gitLogByWs.delete(ws);
      const activeGraphWs = state.gitGraphWs || getGitRepoRoots()[0]?.workspace;
      if (state.gitGraphOpen && activeGraphWs === ws) {
        loadGitLog(ws, { force: true });
      }
    }

    renderActivityBar();
    renderStatusBar();
    renderViewer();
    if (state.activeView === 'git') renderGitBody($('sidebarBody'));
    if (clearMsg) scheduleUiSessionSave();
    return res;
  } catch (err) {
    if (err.detail) {
      showToast(err.message, { type: 'error', action: { label: 'Open Log', onClick: () => openGitErrorTab(ws, err) } });
      openGitErrorTab(ws, err);
    } else {
      showToast(err.message, 'error');
    }
    onError?.(err);
    return null;
  } finally {
    state.busyGitWs.delete(ws);
    if (state.activeView === 'git') renderGitBody($('sidebarBody'));
  }
}

async function submitCommitForRepo(ws, { mode = 'commit', amend = false, forceStageAll = false } = {}) {
  const rootObj = findGitRoot(ws);
  const g = rootObj?.git;
  if (!g?.isRepo) return;

  const msg = (state.commitMessages.get(ws) || '').trim();
  if (!amend && !msg) {
    showToast('Please enter a commit message');
    const ta = document.querySelector(`.scm-msg-input[data-scm-ws="${CSS.escape(ws)}"]`);
    if (ta) ta.focus();
    return;
  }

  if (!amend && !forceStageAll && g.staged.length === 0) {
    if (g.unstaged.length > 0) {
      state.gitConfirm = {
        ws,
        kind: 'stageAllAndCommit',
        label: 'There are no staged changes to commit. Stage all changes and commit?',
        payload: { mode, amend },
      };
      renderGitBody($('sidebarBody'));
      return;
    }
    showToast('No changes to commit');
    return;
  }

  await runGitAction(
    ws,
    {
      action: mode,
      message: msg,
      amend,
      stageAll: forceStageAll,
    },
    { clearMsg: true, reloadLog: true },
  );
}

function generateCommitMsgForRepo(ws) {
  return gitUi.generateCommitMessage(ws);
}

async function openCommitSplitPlan(ws) {
  if (state.generatingCommitWs.has(ws) || state.busyGitWs.has(ws)) return;
  state.generatingCommitWs.add(ws);
  if (state.activeView === 'git') renderGitBody($('sidebarBody'));
  try {
    const res = await callTool('sidekick_git_generate_commit_msg', { workspace: ws, mode: 'split' });
    const groups = Array.isArray(res?.groups) ? res.groups : [];
    if (groups.length === 0) {
      showToast('No changes to split.');
      return;
    }
    if (groups.length === 1) {
      state.commitMessages.set(ws, groups[0].message);
      state.commitPlan = null;
      showToast(`Single feature (${groups[0].scope}) — filled commit message`);
      return;
    }
    state.gitConfirm = null;
    state.commitPlan = createPlanState(ws, res);
    showToast(`Split into ${groups.length} feature commits (Batch ${res.batchId})`);
  } catch (err) {
    showToast(err.message);
  } finally {
    state.generatingCommitWs.delete(ws);
    if (state.activeView === 'git') renderGitBody($('sidebarBody'));
  }
}

async function submitCommitPlan(ws) {
  const plan = state.commitPlan;
  if (!plan || plan.ws !== ws) return;
  let groups;
  try {
    groups = buildCommitPayload(plan);
  } catch (err) {
    showToast(err.message);
    return;
  }
  let failure = null;
  await runGitAction(
    ws,
    { action: 'commit_groups', groups },
    { clearMsg: true, reloadLog: true, onError: (err) => (failure = err) },
  );
  if (!failure) return;
  if (/committed before this error/.test(failure.message)) {
    // Some commits landed: the plan no longer matches the repo, so refresh instead of restoring it
    refreshWorkspace();
  } else if (!state.commitPlan) {
    // Nothing was committed (e.g. a hook refused the first commit): keep the edited plan
    state.commitPlan = plan;
    if (state.activeView === 'git') renderGitBody($('sidebarBody'));
  }
}

const regeneratingPlanGroups = new Set();

async function regeneratePlanMessage(key) {
  const plan = state.commitPlan;
  if (!plan || regeneratingPlanGroups.has(key)) return;
  const { relPaths, hunks } = groupContents(plan, key);
  if (!relPaths.length && !hunks.length) return;
  const group = plan.groups.find((g) => g.key === key);
  const trailer = (group?.message || '').match(/^Batch: \S+ \(\d+\/\d+\)$/m)?.[0] || '';
  regeneratingPlanGroups.add(key);
  if (state.activeView === 'git') renderGitBody($('sidebarBody'));
  try {
    const res = await callTool('sidekick_git_generate_commit_msg', {
      workspace: plan.ws,
      mode: 'group',
      relPaths,
      hunks,
      trailer,
    });
    const g = state.commitPlan?.groups.find((x) => x.key === key);
    if (g && res?.message) {
      g.message = res.message;
      g.scope = res.scope || g.scope;
      g.stale = false;
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    regeneratingPlanGroups.delete(key);
    if (state.activeView === 'git') renderGitBody($('sidebarBody'));
  }
}

async function regenerateStalePlanMessages() {
  const plan = state.commitPlan;
  if (!plan) return;
  const staleKeys = plan.groups
    .filter((g) => g.stale && plan.files.some((f) => (f.hunkGroups ? Object.values(f.hunkGroups).includes(g.key) : f.group === g.key)))
    .map((g) => g.key);
  for (const key of staleKeys) {
    await regeneratePlanMessage(key);
  }
}

function applyAgentCommitPlan(ws, res) {
  const groups = Array.isArray(res?.groups) ? res.groups : [];
  if (!groups.length) return;
  if (groups.length === 1) {
    state.commitMessages.set(ws, groups[0].message);
    state.commitPlan = null;
    showToast(`Single feature (${groups[0].scope || 'commit'}) — filled commit message`);
    return;
  }
  state.gitConfirm = null;
  state.commitPlan = createPlanState(ws, res);
  showToast(`Loaded split plan (${groups.length} groups) from agent`);
}

async function openInNativeTab(fileUri) {
  if (!fileUri) return;
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: fileUri },
      },
      toggleAuxPaneResultSchema,
    );
    if (res?.isError) {
      showToast('Native file tab not available in this view');
    } else {
      showToast('Opened in Antigravity tab');
    }
  } catch {
    state.canToggleAuxPane = false;
    renderViewer();
    showToast('Native tab opening unsupported on this host');
  }
}

const dragContextCtrl = createDragContextController({
  app,
  state,
  callTool,
  showToast,
  ICONS,
  fileIconSvg,
  openFileTab: (rel, line, ws) => openFileTab(rel, line, ws),
  openDiffTab: (item, staged, ws) => openDiffTab(item, staged, ws),
  toggleDirectory: (ws, rel) => toggleDirectory(ws, rel),
  downloadUrlFor: (ws, rel) => explorerCtrl.downloadUrlFor(ws, rel),
});

const codeEditorCtrl = createCodeEditorController({
  state,
  callTool,
  showToast,
  ICONS,
  openFileTab: (rel, line, ws, opts) => openFileTab(rel, line, ws, opts),
  closeTabDirect: (key) => closeTabDirect(key),
  refreshWorkspace: () => refreshWorkspace(),
  renderTabs: () => renderTabs(),
  renderBreadcrumbs: (t) => renderBreadcrumbs(t),
  renderStatusBar: () => renderStatusBar(),
  renderSidebar: () => renderSidebar(),
  renderViewer: () => renderViewer(),
  updateLineSelectionDom: (t, b) => updateLineSelectionDom(t, b),
  getSettings: () => settingsCtrl.getSettings(),
  onWordWrapChange: (wrap) => settingsCtrl.updateSetting('wordWrap', wrap),
  openWithSystemApp,
  getSelectedExplorerTargetDir: () => explorerCtrl.getTargetDir(),
  onDraftChange: (tab) => {
    if (tab?.preview && codeEditorCtrl.isTabDirty(tab)) {
      delete tab.preview;
      renderTabs();
    }
    scheduleAutoSave(tab);
    scheduleUiSessionSave();
    scheduleSplitPreviewRefresh();
  },
  onOpenCommandPalette: () => openCommandPalette(),
  onEditorScroll: (tab) => syncSplitPreviewFromEditor(tab),
});

/** The icon for a tab, shared by both editor groups so one tab looks the same in either. */
function tabIconHtml(t) {
  const kinds = {
    'search-editor': 'search',
    compare: 'diff',
    sftp: 'remote-explorer',
    ssh: 'terminal',
    terminals: 'terminal',
    vpn: 'shield',
    api: 'flame',
    'db-table': 'database',
    'db-query': 'database',
    settings: 'settings-gear',
    system: 'device-desktop',
    services: 'server-process',
  };
  if (t.kind === 'commit') return ICONS.branch;
  if (kinds[t.kind]) return ci(kinds[t.kind]);
  const path = t.relPath || t.name;
  return fileIconSvg(path, path?.includes('.') ? `.${path.split('.').pop().toLowerCase()}` : '');
}

const groupView = createGroupView({
  state,
  codeEditorCtrl,
  renderAll: () => renderAll(),
  reloadTab: (tab) => reloadTabData(tab),
  closeTab: (key) => closeTab(key),
  previewOpts: (tab) => previewRenderOpts(tab),
  tabIcon: (t) => tabIconHtml(t),
  tabBadge: (t) => (t.kind === 'ssh' ? sshTabBadgeHtml(t) : ''),
  openTabMenu: (e, key) => {
    const tab = state.tabs.find((t) => t.key === key);
    if (tab) openContextMenu(e, buildTabContextMenuItems(tab));
  },
  onLayoutChange: () => scheduleUiSessionSave(),
});

// ---- Editor group commands ----
function moveTabAndRender(key, group) {
  codeEditorCtrl.saveViewState();
  codeEditorCtrl.releaseMirror();
  if (moveTab(state, key, group)) {
    renderAll();
    scheduleUiSessionSave();
  }
}

/** Split with `key` as the file that moves to the new group. */
function splitFromTab(key, dir) {
  state.activeTabKey = key;
  normalizeGroups(state);
  runGroupCommand(dir === 'column' ? 'splitDown' : 'splitRight');
}

function runGroupCommand(command) {
  normalizeGroups(state);
  const g = state.groups;
  codeEditorCtrl.saveViewState();
  codeEditorCtrl.releaseMirror();
  if (command === 'join') {
    joinGroups(state);
  } else if (command === 'splitRight' || command === 'splitDown') {
    const dir = command === 'splitDown' ? 'column' : 'row';
    if (g.open) g.dir = dir;
    else if (!splitGroups(state, dir)) return;
  } else if (command === 'focusFirst' || command === 'focusSecond') {
    const n = command === 'focusSecond' ? 1 : 0;
    if (!g.open) {
      if (n === 1 && !splitGroups(state, 'row')) return;
    } else {
      focusGroup(state, n);
    }
  }
  renderAll();
  scheduleUiSessionSave();
}

/** "Open to the Side": the file opens in the group that does not have the focus. */
async function openToTheSide(ws, relPath) {
  normalizeGroups(state);
  const target = state.groups.open ? 1 - state.groups.focus : 1;
  await openFileTab(relPath, null, ws);
  const tab = state.tabs.find((t) => t.key === `file:${ws}::${relPath}`);
  normalizeGroups(state);
  if (tab && (!state.groups.open || groupOf(tab) !== target)) moveTabAndRender(tab.key, target);
}

async function reopenClosedTab() {
  for (let entry = popClosed(state); entry; entry = popClosed(state)) {
    const tab = buildRestoredTab(entry, state.workspaces);
    if (!tab || state.tabs.some((t) => t.key === tab.key)) continue;
    delete tab.group;
    delete tab.preview;
    state.tabs.push(tab);
    await activateTabByKey(tab.key);
    return;
  }
  showToast('No recently closed editor');
}

// Ctrl+Tab walks the most-recently-used order until Ctrl is released
let tabCycle = null;
function cycleTabs(step) {
  normalizeGroups(state);
  if (!tabCycle) tabCycle = { keys: mruKeys(state), index: 0 };
  const { keys } = tabCycle;
  if (keys.length < 2) return;
  tabCycle.index = (tabCycle.index + step + keys.length) % keys.length;
  activateTabByKey(keys[tabCycle.index]);
}

// ---- Auto Save ----
const autoSaveTimers = new Map();
let autoSaveLastKey = null;

function autoSaveTab(tab) {
  if (!tab || tab.kind !== 'file' || tab.untitled || tab.remote || tab.conflict || tab.confirmClose) return;
  if (!state.tabs.includes(tab) || !codeEditorCtrl.isTabDirty(tab)) return;
  codeEditorCtrl.saveTab(tab, { quiet: true });
}

function scheduleAutoSave(tab) {
  if (!tab || settingsCtrl.getSettings().autoSave !== 'afterDelay') return;
  clearTimeout(autoSaveTimers.get(tab.key));
  autoSaveTimers.set(
    tab.key,
    setTimeout(() => {
      autoSaveTimers.delete(tab.key);
      autoSaveTab(tab);
    }, 1000),
  );
}

function autoSaveOnSwitch() {
  const previous = autoSaveLastKey;
  autoSaveLastKey = state.activeTabKey;
  if (!previous || previous === state.activeTabKey || settingsCtrl.getSettings().autoSave !== 'onFocusChange') return;
  autoSaveTab(state.tabs.find((t) => t.key === previous));
}

window.addEventListener('keyup', (e) => {
  if (e.key === 'Control') tabCycle = null;
});
window.addEventListener('blur', () => {
  tabCycle = null;
  if (settingsCtrl.getSettings().autoSave === 'onFocusChange') {
    autoSaveTab(state.tabs.find((t) => t.key === state.activeTabKey));
  }
});

function openGitErrorTab(ws, err) {
  const detail = String(err?.detail || err?.message || '').trim();
  if (!detail) return;
  const text = `${detail}\n`;
  const key = `git-error:${ws}`;
  const rootObj = findGitRoot(ws);
  const workspaceName = rootObj?.name || (ws ? ws.split('/').pop() : '') || state.workspaceName || '';
  const data = {
    content: text,
    binary: false,
    truncated: false,
    readOnly: true,
    language: 'plaintext',
    lineCount: text.split('\n').length,
    size: text.length,
  };
  let tab = state.tabs.find((t) => t.key === key);
  if (!tab) {
    tab = {
      key,
      kind: 'file',
      virtual: true,
      workspace: ws,
      workspaceName,
      relPath: '',
      name: 'Git Error',
      badge: 'LOG',
      tooltip: `Git Error · ${workspaceName || ws}`,
      loading: false,
      error: null,
      stale: false,
      data,
      savedContent: text,
      savedLines: text.split('\n'),
      editContent: text,
      dirty: false,
      cursorLine: 1,
      cursorCol: 1,
      ...(state.groups.open ? { group: state.groups.focus } : {}),
    };
    state.tabs.push(tab);
  } else {
    tab.data = data;
    tab.savedContent = text;
    tab.savedLines = text.split('\n');
    tab.editContent = text;
    tab.dirty = false;
    tab.stale = false;
    tab.cursorLine = 1;
    tab.cursorCol = 1;
  }
  if (state.groups.open) state.groups.focus = tab.group === 1 ? 1 : 0;
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
}

async function openVirtualDiffTab({ key, name, workspace = null, relPath = '', badge = 'COMPARE', tooltip = '', compareSpec = null, load = null }) {
  let tab = state.tabs.find((t) => t.key === key);
  if (!tab) {
    tab = {
      key,
      kind: 'compare',
      workspace,
      workspaceName: workspace ? workspace.split('/').pop() : '',
      relPath,
      name,
      badge,
      tooltip,
      compareSpec,
      load,
      data: null,
      loading: true,
      error: null,
      stale: false,
    };
    state.tabs.push(tab);
  } else {
    if (compareSpec) tab.compareSpec = compareSpec;
    if (load) tab.load = load;
  }
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  await reloadTabData(tab);
  renderViewer();
  renderStatusBar();
}

async function activateTabByKey(key) {
  const tab = state.tabs.find((t) => t.key === key);
  if (!tab) return;
  state.activeTabKey = key;
  if (state.isNarrow) state.narrowMode = 'viewer';
  renderAll();
  if (tab.stale) {
    await reloadTabData(tab);
    renderViewer();
  }
}

function findInFolder(ws, rel) {
  // Include patterns are matched against each root's relative paths; "./x" works like VS Code
  state.searchInclude = rel ? `./${rel}` : '';
  state.searchDetailsOpen = true;
  state.activeView = 'search';
  state.sidebarCollapsed = false;
  renderAll();
  if (state.searchQuery.trim()) searchCtrl.run({ addHistory: false });
  requestAnimationFrame(() => $('searchQueryInput')?.focus());
}

const explorerCtrl = createExplorerController({
  state,
  callTool,
  showToast,
  esc,
  ICONS,
  ci,
  fileIconSvg,
  folderIconFor,
  renderSidebar: () => renderSidebar(),
  renderAll: () => renderAll(),
  refreshWorkspace: () => refreshWorkspace(),
  openFileTab: (rel, line, ws, opts) => openFileTab(rel, line, ws, opts),
  closeTabDirect: (key) => closeTabDirect(key),
  closeTab: (key) => closeTab(key),
  activateTab: (key) => activateTabByKey(key),
  openContextMenu: (anchor, items) => openContextMenu(anchor, items),
  buildPathContextMenuItems: (args) => buildPathContextMenuItems(args),
  buildTabContextMenuItems: (tab) => buildTabContextMenuItems(tab),
  copyTextToClipboard: (text, label) => copyTextToClipboard(text, label),
  writeClipboardText: (text) => writeClipboardText(text),
  getSettings: () => settingsCtrl.getSettings(),
  updateSetting: (key, value) => settingsCtrl.updateSetting(key, value),
  openVirtualDiffTab: (opts) => openVirtualDiffTab(opts),
  isTabDirty: (tab) => codeEditorCtrl.isTabDirty(tab),
  saveAllDirtyTabs: () => codeEditorCtrl.saveAllDirtyTabs(),
  findInFolder: (ws, rel) => findInFolder(ws, rel),
  onSessionChange: () => scheduleUiSessionSave(),
  onProblemsChanged: () => bottomPanelCtrl?.refreshProblems(),
});

bottomPanelCtrl = createBottomPanel({
  terminalCtrl,
  openContextMenu: (anchor, items) => openContextMenu(anchor, items),
  outputLog,
  getProblems: () => explorerCtrl.getProblems(),
  openFileAt: (ws, rel, line) => openFileTab(rel, line, ws),
  getWsLabel: (ws) => state.roots.find((r) => r.workspace === ws)?.name || ws.split('/').pop(),
  fileIcon: (name) => fileIconSvg(name, name.includes('.') ? `.${name.split('.').pop().toLowerCase()}` : ''),
});

const diffView = createDiffView({
  state,
  callTool: tabCallTool,
  getSettings: () => settingsCtrl.getSettings(),
  showToast,
  esc,
  ICONS,
  ci,
  openFileTab: (rel, line, ws) => openFileTab(rel, line, ws),
  onViewModeChange: () => scheduleUiSessionSave(),
  refreshAfterGit: async (tab, gitData) => {
    if (gitData) applyUpdatedGitStatus(tab.workspace, gitData);
    for (const t of state.tabs) if (t.workspace === tab.workspace && t !== tab) t.stale = true;
    await reloadTabData(tab);
    renderActivityBar();
    renderStatusBar();
    renderViewer();
    if (state.activeView === 'git') renderGitBody($('sidebarBody'));
  },
});

const editorGit = createEditorGit({
  state,
  callTool,
  esc,
  getSettings: () => settingsCtrl.getSettings(),
  findGitRoot: (ws) => findGitRoot(ws),
  codeEditor: codeEditorCtrl,
  openWorkingDiff: (ws, relPath, line) => {
    const g = findGitRoot(ws)?.git;
    const item = g?.unstaged.find((f) => f.relPath === relPath) || g?.staged.find((f) => f.relPath === relPath);
    if (!item) return;
    openDiffTab(item, !g.unstaged.includes(item), ws, { revealLine: line });
  },
  openCommitFileDiff: (ws, hash, relPath) => openCommitFileDiffTab(ws, hash, relPath),
  openCommit: (ws, hash, subject) => openCommitDiffTab({ hash, shortHash: hash.slice(0, 8), subject }, ws),
  copyText: (text, label) => copyTextToClipboard(text, label),
  openRemote: (ws, args) => gitUi.openRemote(ws, args),
});
codeEditorCtrl.setEditorDecorator((tab, ta, opts) => editorGit.decorate(tab, ta, opts));

const gitUi = createGitUi({
  state,
  app,
  callTool,
  showToast,
  esc,
  renderGitBody: (el) => renderGitBody(el),
  getSettings: () => settingsCtrl.getSettings(),
  openContextMenu: (anchor, items) => openContextMenu(anchor, items),
  copyText: (text, label) => copyTextToClipboard(text, label),
  openExternalUrl: (url) => openExternalUrl(url),
  autoGrowTextarea: (ta) => autoGrowTextarea(ta),
  openCommitSplitPlan: (ws) => openCommitSplitPlan(ws),
  applyCommitPlan: (ws, res) => applyAgentCommitPlan(ws, res),
  findGitRoot: (ws) => findGitRoot(ws),
  getRepoRoots: () => getGitRepoRoots(),
  runGitAction: (ws, payload, opts) => runGitAction(ws, payload, opts),
  openDiffTab: (item, staged, ws) => openDiffTab(item, staged, ws),
  openFileTab: (rel, line, ws) => openFileTab(rel, line, ws),
  openCommitFileDiffTab: (ws, hash, rel, opts) => openCommitFileDiffTab(ws, hash, rel, opts),
  openCommitDiffTab: (commit, ws) => openCommitDiffTab(commit, ws),
  revealInExplorer: (ws, rel) => revealFileInExplorer(ws, rel),
  confirmDiscard: (ws, items) => {
    state.gitConfirm = {
      ws,
      kind: 'discardMany',
      label: `Discard changes in ${items.length} file${items.length === 1 ? '' : 's'}? This cannot be undone.`,
      payload: { items: items.map((f) => ({ relPath: f.relPath, untracked: Boolean(f.untracked) })) },
    };
    renderGitBody($('sidebarBody'));
  },
  promptText: (opts, cb) => openPromptText(opts, cb),
  pickFromList: (opts, cb) => openPickList(opts, cb),
  onSessionChange: () => scheduleUiSessionSave(),
});

const searchCtrl = createSearchController({
  state,
  callTool,
  showToast,
  esc,
  ICONS,
  ci,
  fileIconSvg,
  folderIconFor,
  openFileTab: (rel, line, ws, opts) => openFileTab(rel, line, ws, opts),
  openVirtualDiffTab: (opts) => openVirtualDiffTab(opts),
  openContextMenu: (anchor, items) => openContextMenu(anchor, items),
  copyText: (text, label) => copyTextToClipboard(text, label),
  revealInExplorer: (ws, rel) => revealFileInExplorer(ws, rel),
  findInFolder: (ws, rel) => findInFolder(ws, rel),
  refreshAfterEdit: (wsList) => refreshTabsAndGitAfterEdit(wsList),
  renderSidebar: () => renderSidebar(),
  renderActivityBar: () => renderActivityBar(),
  renderAll: () => renderAll(),
  renderNoFolder: (container) => renderNoFolderSidebarPrompt(container, 'You have not yet opened a folder.'),
  openSettings: () => {
    settingsCtrl.openSettingsTab();
    renderAll();
  },
  getEditorSelection: () => {
    const t = state.tabs.find((x) => x.key === state.activeTabKey);
    return t?.kind === 'file' ? codeEditorCtrl.getSelectedText() : '';
  },
  setEditorDecorations: (spec) => codeEditorCtrl.setSearchDecorations(spec),
  openSearchEditorTab: (tab) => {
    state.tabs.push(tab);
    state.activeTabKey = tab.key;
    if (state.isNarrow) state.narrowMode = 'viewer';
    renderAll();
  },
  onSearchStateChange: () => scheduleUiSessionSave(),
});

async function attachActiveTabToChat() {
  await dragContextCtrl.attachActiveTab();
}

let pickingNativeFolder = false;
async function pickNativeFolder({ defaultPath = null, prompt = 'Open Folder' } = {}) {
  if (pickingNativeFolder) return { cancelled: true, supported: true, path: null };
  pickingNativeFolder = true;
  try {
    const res = await callTool('sidekick_browse_fs', {
      action: 'pick_folder',
      path: defaultPath || state.workspace || undefined,
      prompt,
    });
    return {
      supported: res?.supported !== false,
      cancelled: Boolean(res?.cancelled),
      path: res?.path || null,
      reason: res?.reason || null,
    };
  } catch {
    return { supported: false, cancelled: false, path: null, reason: null };
  } finally {
    pickingNativeFolder = false;
  }
}

async function openNativeFolder(mode = 'replace') {
  const res = await pickNativeFolder({
    prompt: mode === 'add' ? 'Add Folder to Workspace' : 'Open Folder',
  });
  if (res.cancelled) return;
  if (res.path) {
    await modifyWorkspaceRoots(res.path, mode);
    return;
  }
  if (res.reason) showToast(res.reason);
  if (!res.supported) {
    openFolderPicker(null, mode === 'add' ? 'folderAdder' : 'folderPicker');
  }
}

let cloningRepo = false;
let pendingCloneUrl = '';
function openCloneRepoPalette() {
  if (cloningRepo) return;
  state.paletteMode = 'cloneRepo';
  state.paletteActiveIndex = 0;
  showPaletteBackdrop();
  const input = $('paletteInput');
  input.value = '';
  input.placeholder = 'Provide repository URL (https://... or git@host:org/repo.git) and press Enter…';
  renderCloneRepoList();
  input.focus();
}

function renderCloneRepoList() {
  const listEl = $('paletteList');
  const rawUrl = ($('paletteInput')?.value || '').trim();
  if (!rawUrl) {
    listEl.innerHTML =
      '<div class="sidebar-empty">Paste a Git repository URL (HTTPS or SSH), then press Enter to choose destination folder.</div>';
    listEl.onclick = null;
    return;
  }
  listEl.innerHTML = `
    <button type="button" class="palette-row active" data-clone-url="${esc(rawUrl)}">
      <span class="tree-icon">${ICONS.branch}</span>
      <span>Clone from URL</span>
      <span class="palette-sub">${esc(rawUrl)}</span>
    </button>
  `;
  listEl.onclick = (e) => {
    const btn = e.target.closest('[data-clone-url]');
    if (btn?.dataset.cloneUrl) startCloneFlow(btn.dataset.cloneUrl);
  };
}

async function startCloneFlow(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url || cloningRepo) return;
  closePalette();
  const pick = await pickNativeFolder({ prompt: 'Select Repository Destination Folder' });
  if (pick.cancelled) return;
  if (pick.path) {
    await runCloneRepository(url, pick.path);
    return;
  }
  if (!pick.supported) {
    pendingCloneUrl = url;
    openFolderPicker(null, 'cloneDest');
  }
}

async function runCloneRepository(url, parentDir) {
  if (!url || !parentDir || cloningRepo) return;
  cloningRepo = true;
  showToast('Cloning repository…');
  try {
    const res = await callTool('sidekick_git_clone', { url, parentDir });
    if (res?.targetDir) {
      await modifyWorkspaceRoots(res.targetDir, 'replace');
      showToast(`Cloned ${res.repoName}`);
    }
  } catch (err) {
    showToast(`Clone failed: ${err.message}`);
  } finally {
    cloningRepo = false;
    pendingCloneUrl = '';
  }
}

async function closeWorkspace() {
  try {
    saveReloadHint([]);
    state.userPinned = true;
    state.userClearedWorkspace = true;
    const snap = await callTool('sidekick_set_workspace', {
      mode: 'clear',
      conversationId: state.conversationId || undefined,
    });
    closePalette();
    applyWorkspaceSnapshot(snap);
    showToast('Closed folder');
  } catch (err) {
    showToast(err.message);
  }
}

async function modifyWorkspaceRoots(targetPath, mode = 'replace') {
  if (!targetPath) return;
  if (mode === 'replace' && state.workspace) {
    flushUiSessionSave();
  }
  try {
    state.userPinned = true;
    if (mode !== 'remove') state.userClearedWorkspace = false;
    const snap = await callTool('sidekick_set_workspace', {
      path: targetPath,
      mode,
      currentWorkspaces: state.workspaces,
      conversationId: state.conversationId || undefined,
      pinned: true,
    });
    closePalette();
    if (snap?.empty) {
      state.userClearedWorkspace = true;
      saveReloadHint([]);
    }
    applyWorkspaceSnapshot(snap, { preserveTabs: mode !== 'replace' && !snap?.empty });
    showToast(
      snap?.empty
        ? 'Closed folder'
        : mode === 'add'
          ? `Added folder (${snap.roots.length} total)`
          : mode === 'remove'
            ? 'Removed folder from workspace'
            : `Opened ${snap.name}`,
    );
  } catch (err) {
    showToast(err.message);
  }
}

// ---- Rendering ----
let lastAppliedNarrowMode = state.narrowMode;
let autoCollapsedForNarrow = false;

function updateResponsiveClass() {
  const w = window.innerWidth;
  const wasNarrow = state.isNarrow;
  state.isNarrow = w < 560;
  const overlay = isSidebarOverlay();
  document.documentElement.dataset.sidebarOverlay = overlay ? '1' : '0';
  if (state.isNarrow && overlay) {
    if (!wasNarrow && state.tabs.length > 0) {
      autoCollapsedForNarrow = !state.sidebarCollapsed;
      state.sidebarCollapsed = true;
      state.narrowMode = 'viewer';
      lastAppliedNarrowMode = 'viewer';
    } else if (state.narrowMode !== lastAppliedNarrowMode) {
      state.sidebarCollapsed = state.narrowMode === 'viewer';
      lastAppliedNarrowMode = state.narrowMode;
      autoCollapsedForNarrow = false;
    } else {
      state.narrowMode = state.sidebarCollapsed ? 'viewer' : 'sidebar';
      lastAppliedNarrowMode = state.narrowMode;
    }
  } else {
    if (wasNarrow && !state.isNarrow && autoCollapsedForNarrow) {
      state.sidebarCollapsed = false;
      autoCollapsedForNarrow = false;
    }
    lastAppliedNarrowMode = state.narrowMode;
  }
  const shell = $('app');
  shell.classList.toggle('is-narrow', state.isNarrow);
  shell.classList.toggle('narrow-sidebar', state.isNarrow && state.narrowMode === 'sidebar');
  shell.classList.toggle('narrow-viewer', state.isNarrow && state.narrowMode === 'viewer');
  if (!$('paletteBackdrop')?.hidden) syncPaletteAlignment();
}

function renderAll() {
  updateResponsiveClass();
  syncSidebarForActiveTab(state, sidebarTabSync);
  renderActivityBar();
  const shouldHideSidebar = state.sidebarCollapsed && (!state.isNarrow || isSidebarOverlay());
  if (!shouldHideSidebar || !$('sidebarBody')?.hasChildNodes()) renderSidebar();
  renderViewer();
  renderStatusBar();
  scheduleUiSessionSave();
}

function totalGitChangesAcrossRoots() {
  return getGitRepoRoots().reduce((sum, r) => sum + (r.git?.totalChanges || 0), 0);
}

const sidebarVisibility = createPanelVisibilitySync({ hiddenClass: 'collapsed', hideMode: 'class', timeoutMs: 150 });
const sidebarRowEnter = createSidebarRowEnterObserver($('sidebarBody'));
windowAbort.signal.addEventListener('abort', () => {
  sidebarVisibility.cancel($('sidebar'));
  sidebarRowEnter.destroy();
});

function renderActivityBar() {
  const overlay = isSidebarOverlay();
  document.querySelectorAll('.activity-btn[data-view]').forEach((btn) => {
    const active = !(state.sidebarCollapsed && (!state.isNarrow || overlay)) && btn.dataset.view === state.activeView;
    btn.classList.toggle('active', active);
  });
  $('btnSettings')?.classList.toggle('active', state.activeTabKey === 'settings');

  const badge = $('gitBadge');
  const count = totalGitChangesAcrossRoots();
  badge.hidden = count === 0;
  badge.textContent = count > 99 ? '99+' : String(count);

  const sBadge = $('searchBadge');
  if (sBadge && typeof searchCtrl !== 'undefined') {
    const text = searchCtrl.badgeText();
    sBadge.hidden = !text;
    sBadge.textContent = text;
  }

  const vpnDot = $('vpnActivityDot');
  const vpnActBtn = document.querySelector('.activity-btn[data-view="vpn"]');
  const vpnState = vpnCtrl.getState();
  if (vpnActBtn) {
    vpnActBtn.hidden = vpnState.loaded && !vpnState.supported;
  }
  if (vpnDot) {
    vpnDot.hidden = !vpnState.tunnels.some((t) => t.state === 'connected');
  }

  const sidebar = $('sidebar');
  const sash = $('resizeSash');
  const focusBackdrop = $('focusBackdrop');
  const isOverlay = isSidebarOverlay();
  const shouldCollapse = state.sidebarCollapsed && (!state.isNarrow || isOverlay);
  sidebarVisibility.sync(sidebar, shouldCollapse, { animateClose: !isOverlay && !state.isNarrow });
  if (focusBackdrop) focusBackdrop.hidden = !(isOverlay && !state.sidebarCollapsed);
  sash.hidden = state.sidebarCollapsed || (state.isNarrow && !isOverlay);
  document.documentElement.style.setProperty('--sk-overlay-sidebar-w', `${state.sidebarWidth}px`);
  sidebar.style.width = state.isNarrow || isOverlay ? '' : `${state.sidebarWidth}px`;
}

let lastRenderedSidebarView = null;

function triggerEnter(el) {
  if (!el) return;
  el.classList.remove('is-entering');
  void el.offsetWidth;
  el.classList.add('is-entering');
}

function renderSidebar() {
  const titleEl = $('sidebarTitle');
  const actionsEl = $('sidebarActions');
  const bodyEl = $('sidebarBody');
  const switchedView = lastRenderedSidebarView !== null && lastRenderedSidebarView !== state.activeView;
  lastRenderedSidebarView = state.activeView;
  bodyEl.onclick = null;
  bodyEl.dataset.scrollScope = `side:${state.activeView}`;
  if (switchedView) {
    sidebarRowEnter.disarm();
    triggerEnter(titleEl);
    triggerEnter(actionsEl);
    triggerEnter(bodyEl);
  }

  if (state.activeView === 'explorer') {
    titleEl.textContent = 'Explorer';
    if (!state.workspaces.length) {
      actionsEl.innerHTML = '';
      renderExplorerBody(bodyEl);
    } else {
      const allRootsCollapsed =
        state.roots.length > 0 &&
        state.expandedDirs.size === 0 &&
        state.roots.every((r) => state.collapsedRoots.has(r.workspace));
      actionsEl.innerHTML = `
        <button type="button" class="icon-btn" id="actNewFile" title="New File…" aria-label="New File">${ICONS.fileAdd}</button>
        <button type="button" class="icon-btn" id="actNewFolder" title="New Folder…" aria-label="New Folder">${ICONS.folderAdd}</button>
        <button type="button" class="icon-btn" id="actCollapseAll" title="${allRootsCollapsed ? 'Expand Folders in Explorer' : 'Collapse Folders in Explorer'}" aria-label="${allRootsCollapsed ? 'Expand Folders in Explorer' : 'Collapse Folders in Explorer'}">${allRootsCollapsed ? ICONS.expandAll : ICONS.collapseAll}</button>
        <button type="button" class="icon-btn" id="actRefresh" title="Refresh Explorer (⇧⌘R)" aria-label="Refresh Explorer">${ICONS.refresh}</button>
      `;
      $('actNewFile').onclick = () => explorerCtrl.startNewEntry('newFile');
      $('actNewFolder').onclick = () => explorerCtrl.startNewEntry('newDir');
      $('actCollapseAll').onclick = () => {
        if (allRootsCollapsed) {
          state.collapsedRoots.clear();
        } else {
          const hadSubdirs = state.expandedDirs.size > 0;
          state.expandedDirs.clear();
          if (state.roots.length > 1 || !hadSubdirs) {
            for (const r of state.roots) state.collapsedRoots.add(r.workspace);
          }
        }
        renderSidebar();
        scheduleUiSessionSave();
      };
      $('actRefresh').onclick = () => refreshWorkspace({ force: false });
      renderExplorerBody(bodyEl);
    }
  } else if (state.activeView === 'search') {
    titleEl.textContent = 'Search';
    searchCtrl.renderHeaderActions(actionsEl);
    searchCtrl.renderBody(bodyEl);
  } else if (state.activeView === 'git') {
    titleEl.textContent = 'Source Control';
    const primaryRepo = getGitRepoRoots()[0] || null;
    actionsEl.innerHTML = `
      ${primaryRepo ? `<button type="button" class="icon-btn" id="actQuickCommit" title="Commit (⌘Enter)" aria-label="Commit changes">${ICONS.check}</button>` : ''}
      <button type="button" class="icon-btn" id="actRefreshGit" title="Refresh Source Control" aria-label="Refresh Source Control">${ICONS.refresh}</button>
      ${primaryRepo ? `<button type="button" class="icon-btn" id="actMoreGit" title="Views and More Actions..." aria-label="More Source Control actions">${ICONS.ellipsis}</button>` : ''}
    `;
    const btnQuickCommit = $('actQuickCommit');
    if (btnQuickCommit && primaryRepo) {
      btnQuickCommit.onclick = () => submitCommitForRepo(primaryRepo.workspace);
    }
    $('actRefreshGit').onclick = () => {
      refreshWorkspace({ force: false, clearGitLog: true });
    };
    const btnMore = $('actMoreGit');
    if (btnMore && primaryRepo) {
      btnMore.onclick = (e) => {
        e.stopPropagation();
        openGitMoreMenu(btnMore, primaryRepo.workspace);
      };
    }
    renderGitBody(bodyEl);
  } else if (state.activeView === 'hosts') {
    titleEl.textContent = 'SSH Hosts';
    actionsEl.innerHTML = hostsCtrl.getSidebarHeaderActionsHtml();
    hostsCtrl.bindSidebarHeaderActions();
    hostsCtrl.renderHostsBody(bodyEl);
  } else if (state.activeView === 'vpn') {
    titleEl.textContent = 'VPN';
    actionsEl.innerHTML = vpnCtrl.getSidebarHeaderActionsHtml();
    vpnCtrl.bindSidebarHeaderActions();
    vpnCtrl.renderVpnSidebarBody(bodyEl);
  } else if (state.activeView === 'api') {
    titleEl.textContent = 'API Client';
    actionsEl.innerHTML = apiCtrl.getSidebarHeaderActionsHtml();
    apiCtrl.bindSidebarHeaderActions();
    apiCtrl.renderApiSidebarBody(bodyEl);
  } else if (state.activeView === 'db') {
    titleEl.textContent = 'Database';
    actionsEl.innerHTML = dbCtrl.getSidebarHeaderActionsHtml();
    dbCtrl.bindSidebarHeaderActions();
    dbCtrl.renderDbSidebarBody(bodyEl);
  } else if (state.activeView === 'services') {
    titleEl.textContent = 'Services & Tasks';
    servicesCtrl.renderSidebarHeader(actionsEl);
    servicesCtrl.renderSidebarBody(bodyEl);
  }
}

function shouldShowSidebarFolderButtons() {
  // Main pane (#emptyNoFolder) already displays Open Folder / Clone Repo when visible with no tabs open
  return state.isNarrow || state.tabs.length > 0;
}

function renderNoFolderSidebarPrompt(container, message, { showClone = false } = {}) {
  const showButtons = shouldShowSidebarFolderButtons();
  container.innerHTML = `
    <div class="explorer-no-folder">
      <p class="explorer-no-folder-text">${esc(message)}</p>
      ${showButtons ? '<button type="button" class="explorer-open-btn" data-open-folder-btn>Open Folder</button>' : ''}
      ${
        showButtons && showClone
          ? `
      <p class="explorer-no-folder-text" style="margin-top:6px">You can clone a repository locally.</p>
      <button type="button" class="explorer-open-btn" data-clone-repo-btn>Clone Repository</button>`
          : ''
      }
    </div>
  `;
  const openBtn = container.querySelector('[data-open-folder-btn]');
  if (openBtn) openBtn.onclick = () => openNativeFolder('replace');
  const cloneBtn = container.querySelector('[data-clone-repo-btn]');
  if (cloneBtn) cloneBtn.onclick = () => openCloneRepoPalette();
}

function renderExplorerBody(container) {
  if (!state.workspace && !state.roots.length) {
    if (!state.hydrated) {
      container.innerHTML = '<div class="sidebar-empty" style="padding:16px 12px;opacity:0.6">Loading workspace…</div>';
      return;
    }
    const showButtons = shouldShowSidebarFolderButtons();
    container.innerHTML = `
      <div class="section-header" style="cursor:default">
        <span class="tree-chevron">${ICONS.chevronDown}</span>
        <span class="tree-name">No Folder Opened</span>
      </div>
      <div class="explorer-no-folder">
        <p class="explorer-no-folder-text">${
          showButtons
            ? 'You have not yet opened a folder.'
            : 'No folder opened. Choose a folder or workspace from the welcome view (⌘O).'
        }</p>
        ${
          showButtons
            ? `<button type="button" class="explorer-open-btn" data-open-folder-btn>Open Folder</button>
        <p class="explorer-no-folder-text" style="margin-top:6px">You can clone a repository locally.</p>
        <button type="button" class="explorer-open-btn" data-clone-repo-btn>Clone Repository</button>`
            : ''
        }
      </div>
    `;
    const openBtn = container.querySelector('[data-open-folder-btn]');
    if (openBtn) openBtn.onclick = () => openNativeFolder('replace');
    const cloneBtn = container.querySelector('[data-clone-repo-btn]');
    if (cloneBtn) cloneBtn.onclick = () => openCloneRepoPalette();
    return;
  }
  explorerCtrl.render(container);
}




function openGitMoreMenu(anchorEl, ws) {
  const rootObj = findGitRoot(ws);
  const g = rootObj?.git;
  if (!g?.isRepo) return;
  const hasStaged = g.staged.length > 0;
  const hasUnstaged = g.unstaged.length > 0;

  openContextMenu(anchorEl, [
    { label: 'Pull', onClick: () => runGitAction(ws, { action: 'pull' }, { reloadLog: true }) },
    {
      label: g.upstream ? 'Push' : 'Publish Branch',
      onClick: () => runGitAction(ws, { action: g.upstream ? 'push' : 'publish' }, { reloadLog: true }),
    },
    { label: 'Sync (Pull & Push)', onClick: () => runGitAction(ws, { action: 'sync' }, { reloadLog: true }) },
    { label: 'Fetch', onClick: () => runGitAction(ws, { action: 'fetch' }, { reloadLog: true }) },
    { sep: true },
    {
      label: 'Stage All Changes',
      disabled: !hasUnstaged,
      onClick: () => runGitAction(ws, { action: 'stage', all: true }),
    },
    {
      label: 'Unstage All Changes',
      disabled: !hasStaged,
      onClick: () => runGitAction(ws, { action: 'unstage', all: true }),
    },
    {
      label: 'Discard All Changes…',
      danger: true,
      disabled: !hasUnstaged,
      onClick: () => {
        state.gitConfirm = {
          ws,
          kind: 'discardAll',
          label: `Discard all ${g.unstaged.length} unstaged/untracked change(s)? This cannot be undone.`,
        };
        renderGitBody($('sidebarBody'));
      },
    },
    { sep: true },
    {
      label: 'Commit (Amend)',
      disabled: !g.hasCommits,
      onClick: () => submitCommitForRepo(ws, { mode: 'commit', amend: true }),
    },
    {
      label: 'Undo Last Commit',
      disabled: !g.hasCommits,
      onClick: () => runGitAction(ws, { action: 'undo_last_commit' }, { reloadLog: true }),
    },
    { sep: true },
    {
      label: 'Stash Changes',
      disabled: !hasStaged && !hasUnstaged,
      onClick: () => runGitAction(ws, { action: 'stash' }),
    },
    {
      label: 'Pop Latest Stash',
      onClick: () => runGitAction(ws, { action: 'stash_pop' }),
    },
    { label: 'Stash with Message…', disabled: !hasStaged && !hasUnstaged, onClick: () => gitUi.stashWithMessage(ws) },
    { label: 'Stashes…', onClick: () => gitUi.pickStash(ws) },
    { sep: true },
    { label: 'Checkout Branch…', onClick: () => openBranchPicker(ws) },
    { label: 'Merge Branch…', onClick: () => gitUi.pickBranch(ws, 'merge') },
    { label: 'Rebase Branch…', onClick: () => gitUi.pickBranch(ws, 'rebase') },
    { label: 'Rename Branch…', disabled: !g.hasCommits, onClick: () => gitUi.renameBranch(ws) },
    { label: 'Delete Branch…', onClick: () => gitUi.pickBranch(ws, 'delete') },
    ...(g.merged.length ? [{ label: 'Abort Merge', danger: true, onClick: () => gitUi.gitOp(ws, 'merge_abort') }] : []),
    { sep: true },
    { label: 'Open Repository on Remote', onClick: () => gitUi.openRemote(ws, { target: 'repo' }) },
  ]);
}

function openCommitSplitMenu(anchorEl, ws) {
  const rootObj = findGitRoot(ws);
  const g = rootObj?.git;
  if (!g?.isRepo) return;

  openContextMenu(anchorEl, [
    {
      label: 'Commit',
      hint: '⌘Enter',
      onClick: () => submitCommitForRepo(ws, { mode: 'commit' }),
    },
    {
      label: 'Commit & Push',
      onClick: () => submitCommitForRepo(ws, { mode: 'commit_push' }),
    },
    {
      label: 'Commit & Sync',
      onClick: () => submitCommitForRepo(ws, { mode: 'commit_sync' }),
    },
    { sep: true },
    {
      label: 'Commit (Amend)',
      disabled: !g.hasCommits,
      onClick: () => submitCommitForRepo(ws, { mode: 'commit', amend: true }),
    },
    { sep: true },
    {
      label: 'Split & Commit by Feature…',
      disabled: g.totalChanges < 2,
      onClick: () => openCommitSplitPlan(ws),
    },
  ]);
}

function renderGitBody(container) {
  if (!state.workspaces.length && state.hydrated) {
    renderNoFolderSidebarPrompt(
      container,
      'In order to use Git features, you can open a folder containing a Git repository.',
      { showClone: true },
    );
    return;
  }
  const repoRoots = getGitRepoRoots();
  if (repoRoots.length === 0) {
    container.innerHTML = '<div class="sidebar-empty">The active folder is not a Git repository.</div>';
    return;
  }

  const multiRepo = repoRoots.length > 1;
  const parts = [];

  const renderList = (ws, items, mode) =>
    items
      .map((item) => {
        const ext = item.name.includes('.') ? `.${item.name.split('.').pop().toLowerCase()}` : '';
        const stagedFlag = mode === 'staged' ? '1' : '0';
        const actionsHtml =
          mode === 'staged'
            ? `
              <button type="button" class="row-action-btn" data-scm-open-ws="${esc(ws)}" data-scm-open-rel="${esc(item.relPath)}" title="Open File" aria-label="Open ${esc(item.name)}">${ICONS.openFile}</button>
              <button type="button" class="row-action-btn" data-scm-unstage-ws="${esc(ws)}" data-scm-unstage-rel="${esc(item.relPath)}" title="Unstage Changes" aria-label="Unstage ${esc(item.name)}">${ICONS.minus}</button>
            `
            : mode === 'merged'
              ? `
                <button type="button" class="row-action-btn" data-scm-open-ws="${esc(ws)}" data-scm-open-rel="${esc(item.relPath)}" title="Open File" aria-label="Open ${esc(item.name)}">${ICONS.openFile}</button>
                <button type="button" class="row-action-btn" data-scm-stage-ws="${esc(ws)}" data-scm-stage-rel="${esc(item.relPath)}" title="Stage Changes" aria-label="Stage ${esc(item.name)}">${ICONS.plus}</button>
              `
              : `
                <button type="button" class="row-action-btn" data-scm-open-ws="${esc(ws)}" data-scm-open-rel="${esc(item.relPath)}" title="Open File" aria-label="Open ${esc(item.name)}">${ICONS.openFile}</button>
                <button type="button" class="row-action-btn" data-scm-discard-ws="${esc(ws)}" data-scm-discard-rel="${esc(item.relPath)}" data-scm-discard-untracked="${item.untracked ? '1' : '0'}" title="Discard Changes" aria-label="Discard ${esc(item.name)}">${ICONS.discard}</button>
                <button type="button" class="row-action-btn" data-scm-stage-ws="${esc(ws)}" data-scm-stage-rel="${esc(item.relPath)}" title="Stage Changes" aria-label="Stage ${esc(item.name)}">${ICONS.plus}</button>
              `;

        return `
        <div class="tree-row sk-row is-leaf git-${esc(item.code)}${state.scmSelection?.size > 1 && state.scmSelection.has(`${ws}\u0000${mode}\u0000${item.relPath}`) ? ' scm-selected' : ''}" role="button" tabindex="0" data-git-ws="${esc(ws)}" data-git-rel="${esc(item.relPath)}" data-staged="${stagedFlag}" data-group="${mode}" style="--depth:${repoRoots.length > 1 ? 1 : 0}" title="${esc(item.relPath)}">
          <span class="tree-icon">${fileIconSvg(item.name, ext)}</span>
          <span class="tree-name">${esc(item.name)}</span>
          ${item.dir ? `<span class="tree-dir-hint">${esc(item.dir)}</span>` : ''}
          <span class="row-actions">${actionsHtml}</span>
          <span class="git-code git-${esc(item.code)}">${esc(item.code)}</span>
        </div>`;
      })
      .join('');

  for (const r of repoRoots) {
    const g = r.git;
    const ws = r.workspace;
    const repoSecKey = `repo::${ws}`;
    const isBusy = state.busyGitWs.has(ws);
    const isGenerating = state.generatingCommitWs.has(ws);
    const msgVal = state.commitMessages.get(ws) || '';
    const branchLabel = g.branch || 'HEAD';
    const syncText = g.ahead || g.behind ? `↓${g.behind} ↑${g.ahead}` : g.upstream ? 'synced' : 'local';
    const showSyncPrimary =
      g.totalChanges === 0 && !msgVal.trim() && (g.ahead > 0 || g.behind > 0);
    const showPublishPrimary =
      g.totalChanges === 0 && !msgVal.trim() && !g.upstream && g.hasCommits;
    // Multi-repo (VS Code "Source Control Repositories" style): one row per repo with the branch and sync
    // status inline.
    // Every repo starts open; it closes only when the user collapses it
    const repoOpen = !multiRepo || !state.collapsedGitSections.has(repoSecKey);
    const syncCounts = `${g.behind ? `${g.behind}↓` : ''}${g.ahead ? ` ${g.ahead}↑` : ''}`.trim();
    const syncTitle = g.upstream
      ? g.ahead || g.behind
        ? `Synchronize Changes: ${g.behind} to pull, ${g.ahead} to push`
        : 'Synchronize Changes (up to date)'
      : 'Publish Branch';

    if (multiRepo) {
      parts.push(`
        <div class="section-header scm-repo-header" role="button" tabindex="0" data-git-sec="${esc(repoSecKey)}" data-repo-open="${repoOpen ? '1' : '0'}" aria-expanded="${repoOpen}" title="${esc(ws)}">
          <span class="tree-chevron">${repoOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
          <span class="tree-name scm-repo-name">${esc(r.name)}</span>
          <span class="row-actions">
            <button type="button" class="row-action-btn" data-scm-more-ws="${esc(ws)}" title="More Actions..." aria-label="More actions for ${esc(r.name)}">${ICONS.ellipsis}</button>
          </span>
          ${g.totalChanges > 0 ? `<span class="section-count">${g.totalChanges}</span>` : ''}
          <button type="button" class="scm-repo-chip" data-open-branches="${esc(ws)}" title="Checkout Branch (${esc(branchLabel)})">${ICONS.branch}<span>${esc(branchLabel)}</span></button>
          <button type="button" class="scm-repo-chip" data-scm-sync="${esc(ws)}" title="${esc(syncTitle)}">${g.upstream ? ICONS.sync : ICONS.cloudUpload}${syncCounts ? `<span>${esc(syncCounts)}</span>` : ''}</button>
        </div>
      `);
    }

    if (!repoOpen) continue;

    if (!multiRepo) {
      parts.push(`
      <div class="git-branch-bar" title="${esc(ws)}">
        <button type="button" class="git-branch-btn" data-open-branches="${esc(ws)}" title="Checkout branch…">
          ${ICONS.branch}
          <span class="tree-name">${esc(branchLabel)}</span>
        </button>
        <button type="button" class="git-meta-pill clickable" data-scm-sync="${esc(ws)}" title="${g.upstream ? 'Synchronize Changes (Pull & Push)' : 'Publish Branch'}">${esc(syncText)}</button>
      </div>
    `);
    }

    // Commit box (exact VS Code / Antigravity layout with ✨ Generate Commit Message!)
    let primaryBtnHtml;
    if (showSyncPrimary) {
      const counts = `${g.behind ? `↓${g.behind} ` : ''}${g.ahead ? `↑${g.ahead}` : ''}`.trim();
      primaryBtnHtml = `
        <button type="button" class="scm-primary-btn full-radius" data-scm-sync="${esc(ws)}" ${isBusy ? 'disabled' : ''}>
          ${ICONS.sync}
          <span>${isBusy ? 'Syncing…' : `Sync Changes ${counts}`}</span>
        </button>
      `;
    } else if (showPublishPrimary) {
      primaryBtnHtml = `
        <button type="button" class="scm-primary-btn full-radius" data-scm-publish="${esc(ws)}" ${isBusy ? 'disabled' : ''}>
          ${ICONS.cloudUpload}
          <span>${isBusy ? 'Publishing…' : 'Publish Branch'}</span>
        </button>
      `;
    } else {
      const commitLabel = isBusy
        ? 'Working…'
        : g.staged.length > 0
          ? `Commit (${g.staged.length})`
          : 'Commit';
      primaryBtnHtml = `
        <button type="button" class="scm-primary-btn" data-scm-commit="${esc(ws)}" ${isBusy ? 'disabled' : ''}>
          ${ICONS.check}
          <span>${esc(commitLabel)}</span>
        </button>
        <button type="button" class="scm-split-chevron" data-scm-commit-menu="${esc(ws)}" title="More Commit Actions" aria-label="More Commit Actions" ${isBusy ? 'disabled' : ''}>
          ${ICONS.chevronDown}
        </button>
      `;
    }

    const genTargetLabel = g.staged.length > 0 ? 'staged changes' : 'working tree';
    const canGenerate = g.totalChanges > 0 && !isGenerating;
    parts.push(`
      <div class="scm-commit-box">
        <div class="scm-msg-wrap">
          <textarea
            class="scm-msg-input"
            rows="1"
            data-scm-ws="${esc(ws)}"
            aria-label="Commit message for ${esc(branchLabel)}"
            placeholder='Message (⌘Enter to commit on "${esc(branchLabel)}")'
            spellcheck="true">${esc(msgVal)}</textarea>
          <button
            type="button"
            class="scm-sparkle-btn ${isGenerating ? 'loading' : ''}"
            data-scm-gen="${esc(ws)}"
            title="Generate Commit Message (${esc(genTargetLabel)})"
            aria-label="Generate Commit Message"
            ${canGenerate ? '' : 'disabled'}>
            ${ICONS.sparkle}
          </button>
        </div>
        <div class="scm-commit-row">${primaryBtnHtml}</div>
      </div>
      ${gitUi.renderCommitHints(ws)}
    `);

    if (state.gitConfirm && state.gitConfirm.ws === ws) {
      const cf = state.gitConfirm;
      const isDanger = cf.kind === 'discardFile' || cf.kind === 'discardAll' || cf.kind === 'discardMany';
      const yesLabel =
        cf.kind === 'stageAllAndCommit' ? 'Stage All & Commit' : 'Discard';
      parts.push(`
        <div class="inline-confirm">
          <div>${esc(cf.label)}</div>
          <div class="inline-confirm-actions">
            <button type="button" class="btn-sm ${isDanger ? 'danger' : 'primary'}" id="gitConfirmYes">${esc(yesLabel)}</button>
            <button type="button" class="btn-sm secondary" id="gitConfirmNo">Cancel</button>
          </div>
        </div>
      `);
    }

    if (state.commitPlan && state.commitPlan.ws === ws) {
      parts.push(renderPlanHtml(state.commitPlan, { isBusy, regenerating: regeneratingPlanGroups }));
    }

    if (g.merged?.length > 0) {
      const mgKey = `merged::${ws}`;
      const mgOpen = !state.collapsedGitSections.has(mgKey);
      parts.push(`
        <div class="section-header" role="button" tabindex="0" data-git-sec="${esc(mgKey)}" aria-expanded="${mgOpen}">
          <span class="tree-chevron">${mgOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
          <span>Merge Changes</span>
          <span class="section-count">${g.merged.length}</span>
        </div>
      `);
      if (mgOpen) {
        parts.push(`<div class="git-group">${renderList(ws, g.merged, 'merged')}</div>`);
      }
    }

    if (g.staged.length > 0) {
      const stKey = `staged::${ws}`;
      const stOpen = !state.collapsedGitSections.has(stKey);
      parts.push(`
        <div class="section-header" role="button" tabindex="0" data-git-sec="${esc(stKey)}" aria-expanded="${stOpen}">
          <span class="tree-chevron">${stOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
          <span>Staged Changes</span>
          <span class="section-count">${g.staged.length}</span>
          <span class="row-actions">
            <button type="button" class="row-action-btn" data-scm-unstage-all="${esc(ws)}" title="Unstage All Changes" aria-label="Unstage All Changes">${ICONS.minus}</button>
          </span>
        </div>
      `);
      if (stOpen) {
        parts.push(`<div class="git-group">${renderList(ws, g.staged, 'staged')}</div>`);
      }
    }

    if (g.unstaged.length > 0) {
      const unKey = `unstaged::${ws}`;
      const unOpen = !state.collapsedGitSections.has(unKey);
      parts.push(`
        <div class="section-header" role="button" tabindex="0" data-git-sec="${esc(unKey)}" aria-expanded="${unOpen}">
          <span class="tree-chevron">${unOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
          <span>Changes</span>
          <span class="section-count">${g.unstaged.length}</span>
          <span class="row-actions">
            <button type="button" class="row-action-btn" data-scm-discard-all="${esc(ws)}" title="Discard All Changes" aria-label="Discard All Changes">${ICONS.discard}</button>
            <button type="button" class="row-action-btn" data-scm-stage-all="${esc(ws)}" title="Stage All Changes" aria-label="Stage All Changes">${ICONS.plus}</button>
          </span>
        </div>
      `);
      if (unOpen) {
        parts.push(`<div class="git-group">${renderList(ws, g.unstaged, 'unstaged')}</div>`);
      }
    }
  }

  const activeGraphWs =
    (state.gitGraphWs && repoRoots.some((r) => r.workspace === state.gitGraphWs) && state.gitGraphWs) ||
    (repoRoots.find((r) => r.git.totalChanges > 0) || repoRoots[0]).workspace;
  state.gitGraphWs = activeGraphWs;

  let graphBodyHtml = '';
  if (state.gitGraphOpen) graphBodyHtml = gitUi.renderGraph(activeGraphWs, { fileIconSvg });

  const repoSelectHtml = multiRepo
    ? `<select class="scm-graph-select" id="gitGraphRepoSelect" aria-label="Select repository for graph">${repoRoots
        .map(
          (r) =>
            `<option value="${esc(r.workspace)}" ${r.workspace === activeGraphWs ? 'selected' : ''}>${esc(r.name)}</option>`,
        )
        .join('')}</select>`
    : '';

  const prevReposPane = container.querySelector('.scm-repos-pane');
  if (prevReposPane) state.gitReposScrollTop = prevReposPane.scrollTop;
  const prevGraphList = container.querySelector('.scm-graph-list');
  if (prevGraphList) state.gitGraphScrollTop = prevGraphList.scrollTop;

  container.innerHTML = `
    <div class="scm-shell" id="gitList">
      <div class="tree-list scroller scm-repos-pane ${multiRepo ? 'is-multi-repo' : ''}">${parts.join('')}</div>
      ${state.gitGraphOpen ? '<div id="gitGraphSash" class="sash-h" role="separator" aria-orientation="horizontal" aria-label="Resize graph panel"></div>' : ''}
      <section class="scm-graph-pane ${state.gitGraphOpen ? 'open' : ''}"${state.gitGraphOpen ? ` style="height:${state.gitGraphHeight}px"` : ''} aria-label="Source Control Graph">
        <div class="section-header scm-graph-header" role="button" tabindex="0" data-scm-graph-toggle="1" aria-expanded="${state.gitGraphOpen}">
          <span class="tree-chevron">${state.gitGraphOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
          <span class="scm-graph-title">Graph</span>
          ${repoSelectHtml}
          <span class="row-actions">
            <button type="button" class="row-action-btn" data-scm-refresh-log="${esc(activeGraphWs)}" title="Refresh Graph" aria-label="Refresh Graph">${ICONS.refresh}</button>
          </span>
        </div>
        ${graphBodyHtml}
      </section>
    </div>
  `;

  const graphSash = $('gitGraphSash');
  if (graphSash) {
    wireSashDrag(graphSash, {
      move: (e) => {
        const shell = $('gitList');
        const pane = shell?.querySelector('.scm-graph-pane');
        if (!shell || !pane) return;
        const rect = shell.getBoundingClientRect();
        const maxH = Math.max(110, Math.floor(rect.height * 0.75));
        const nextH = Math.max(110, Math.min(maxH, Math.floor(rect.bottom - e.clientY)));
        state.gitGraphHeight = nextH;
        pane.style.height = `${nextH}px`;
      },
      end: () => scheduleUiSessionSave(),
    });
  }

  const graphSelect = $('gitGraphRepoSelect');
  if (graphSelect) {
    graphSelect.onclick = (e) => e.stopPropagation();
    graphSelect.onmousedown = (e) => e.stopPropagation();
    graphSelect.onkeydown = (e) => {
      if (e.key === ' ' || e.key === 'Enter') e.stopPropagation();
    };
    graphSelect.onchange = () => {
      state.gitGraphWs = graphSelect.value;
      state.gitGraphOpen = true;
      loadGitLog(graphSelect.value);
      renderGitBody(container);
    };
  }

  // Wire commit textareas
  container.querySelectorAll('.scm-msg-input').forEach((ta) => {
    autoGrowTextarea(ta);
    ta.oninput = () => {
      state.commitMessages.set(ta.dataset.scmWs, ta.value);
      autoGrowTextarea(ta);
      gitUi.updateLengthHint(ta);
      scheduleUiSessionSave();
    };
    ta.onkeydown = (e) => {
      if (gitUi.commitInputKeydown(e, ta)) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        submitCommitForRepo(ta.dataset.scmWs);
      }
    };
  });

  const confirmYes = $('gitConfirmYes');
  if (confirmYes && state.gitConfirm) {
    confirmYes.onclick = () => {
      const cf = state.gitConfirm;
      if (cf.kind === 'stageAllAndCommit') {
        submitCommitForRepo(cf.ws, {
          mode: cf.payload?.mode || 'commit',
          amend: Boolean(cf.payload?.amend),
          forceStageAll: true,
        });
      } else if (cf.kind === 'discardFile') {
        runGitAction(cf.ws, { action: 'discard', items: [cf.payload] });
      } else if (cf.kind === 'discardMany') {
        state.scmSelection?.clear();
        runGitAction(cf.ws, { action: 'discard', items: cf.payload.items });
      } else if (cf.kind === 'discardAll') {
        runGitAction(cf.ws, { action: 'discard', all: true });
      }
    };
  }
  const confirmNo = $('gitConfirmNo');
  if (confirmNo) {
    confirmNo.onclick = () => {
      state.gitConfirm = null;
      renderGitBody(container);
    };
  }

  if (state.commitPlan) {
    const plan = state.commitPlan;
    bindPlan(container, plan, {
      rerender: () => renderGitBody(container),
      submit: () => submitCommitPlan(plan.ws),
      cancel: () => {
        state.commitPlan = null;
        renderGitBody(container);
      },
      regenerate: (key) => regeneratePlanMessage(key),
      regenerateStale: () => regenerateStalePlanMessages(),
      openDiff: (relPath) => {
        const g = findGitRoot(plan.ws)?.git;
        const item = g?.unstaged.find((f) => f.relPath === relPath) || g?.staged.find((f) => f.relPath === relPath);
        if (item) openDiffTab(item, !g.unstaged.includes(item), plan.ws);
      },
      openGroupDiff: (key) => {
        const index = plan.groups.findIndex((x) => x.key === key);
        if (index < 0) return;
        const name = `Commit ${index + 1}${plan.groups[index].scope ? ` · ${plan.groups[index].scope}` : ''}`;
        openVirtualDiffTab({
          key: `plan-diff:${plan.ws}:${plan.batchId}:${key}`,
          name,
          workspace: plan.ws,
          badge: 'PLAN',
          tooltip: `${name} · changes in this commit of the split plan`,
          load: async () => ({ diff: groupPatch(plan, key) }),
        });
      },
    });
  }

  $('gitList').onclick = (e) => {
    const branchBtn = e.target.closest('[data-open-branches]');
    if (branchBtn) {
      e.stopPropagation();
      openBranchPicker(branchBtn.dataset.openBranches);
      return;
    }
    const syncBtn = e.target.closest('[data-scm-sync]');
    if (syncBtn) {
      e.stopPropagation();
      runGitAction(syncBtn.dataset.scmSync, { action: 'sync' }, { reloadLog: true });
      return;
    }
    const pubBtn = e.target.closest('[data-scm-publish]');
    if (pubBtn) {
      e.stopPropagation();
      runGitAction(pubBtn.dataset.scmPublish, { action: 'publish' }, { reloadLog: true });
      return;
    }
    const moreBtn = e.target.closest('[data-scm-more-ws]');
    if (moreBtn) {
      e.stopPropagation();
      openGitMoreMenu(moreBtn, moreBtn.dataset.scmMoreWs);
      return;
    }
    const hintLink = e.target.closest('[data-scm-hint]');
    if (hintLink) {
      e.preventDefault();
      e.stopPropagation();
      gitUi.onHintClick(hintLink);
      return;
    }
    const genBtn = e.target.closest('[data-scm-gen]');
    if (genBtn) {
      e.stopPropagation();
      generateCommitMsgForRepo(genBtn.dataset.scmGen);
      return;
    }
    const commitBtn = e.target.closest('[data-scm-commit]');
    if (commitBtn) {
      e.stopPropagation();
      submitCommitForRepo(commitBtn.dataset.scmCommit);
      return;
    }
    const commitMenuBtn = e.target.closest('[data-scm-commit-menu]');
    if (commitMenuBtn) {
      e.stopPropagation();
      openCommitSplitMenu(commitMenuBtn, commitMenuBtn.dataset.scmCommitMenu);
      return;
    }
    const openBtn = e.target.closest('[data-scm-open-rel]');
    if (openBtn) {
      e.stopPropagation();
      openFileTab(openBtn.dataset.scmOpenRel, null, openBtn.dataset.scmOpenWs);
      return;
    }
    const stageBtn = e.target.closest('[data-scm-stage-rel]');
    if (stageBtn) {
      e.stopPropagation();
      const row = stageBtn.closest('[data-git-rel]');
      const group = row?.dataset.group || 'unstaged';
      const targets = gitUi.targetsFor(stageBtn.dataset.scmStageWs, group, stageBtn.dataset.scmStageRel).map((f) => f.relPath);
      runGitAction(stageBtn.dataset.scmStageWs, {
        action: 'stage',
        relPaths: targets.length ? targets : [stageBtn.dataset.scmStageRel],
      });
      return;
    }
    const unstageBtn = e.target.closest('[data-scm-unstage-rel]');
    if (unstageBtn) {
      e.stopPropagation();
      const targets = gitUi.targetsFor(unstageBtn.dataset.scmUnstageWs, 'staged', unstageBtn.dataset.scmUnstageRel).map((f) => f.relPath);
      runGitAction(unstageBtn.dataset.scmUnstageWs, {
        action: 'unstage',
        relPaths: targets.length ? targets : [unstageBtn.dataset.scmUnstageRel],
      });
      return;
    }
    const discardBtn = e.target.closest('[data-scm-discard-rel]');
    if (discardBtn) {
      e.stopPropagation();
      const ws = discardBtn.dataset.scmDiscardWs;
      const relPath = discardBtn.dataset.scmDiscardRel;
      const untracked = discardBtn.dataset.scmDiscardUntracked === '1';
      const many = gitUi.targetsFor(ws, 'unstaged', relPath);
      if (many.length > 1) {
        state.gitConfirm = {
          ws,
          kind: 'discardMany',
          label: `Discard changes in ${many.length} files? This cannot be undone.`,
          payload: { items: many.map((f) => ({ relPath: f.relPath, untracked: Boolean(f.untracked) })) },
        };
        renderGitBody(container);
        return;
      }
      state.gitConfirm = {
        ws,
        kind: 'discardFile',
        label: untracked
          ? `Delete untracked file "${relPath}"? This cannot be undone.`
          : `Discard changes to "${relPath}"? This cannot be undone.`,
        payload: { relPath, untracked },
      };
      renderGitBody(container);
      return;
    }
    const stageAllBtn = e.target.closest('[data-scm-stage-all]');
    if (stageAllBtn) {
      e.stopPropagation();
      runGitAction(stageAllBtn.dataset.scmStageAll, { action: 'stage', all: true });
      return;
    }
    const unstageAllBtn = e.target.closest('[data-scm-unstage-all]');
    if (unstageAllBtn) {
      e.stopPropagation();
      runGitAction(unstageAllBtn.dataset.scmUnstageAll, { action: 'unstage', all: true });
      return;
    }
    const discardAllBtn = e.target.closest('[data-scm-discard-all]');
    if (discardAllBtn) {
      e.stopPropagation();
      const ws = discardAllBtn.dataset.scmDiscardAll;
      const rootObj = findGitRoot(ws);
      const n = rootObj?.git?.unstaged?.length || 0;
      state.gitConfirm = {
        ws,
        kind: 'discardAll',
        label: `Discard all ${n} unstaged/untracked change(s)? This cannot be undone.`,
      };
      renderGitBody(container);
      return;
    }
    const refreshLogBtn = e.target.closest('[data-scm-refresh-log]');
    if (refreshLogBtn) {
      e.stopPropagation();
      state.gitGraphOpen = true;
      loadGitLog(refreshLogBtn.dataset.scmRefreshLog, { force: true });
      return;
    }
    const graphToggle = e.target.closest('[data-scm-graph-toggle]');
    if (graphToggle) {
      state.gitGraphOpen = !state.gitGraphOpen;
      if (state.gitGraphOpen) loadGitLog(activeGraphWs);
      renderGitBody(container);
      return;
    }
    if (gitUi.onGraphClick(e)) return;
    const secBtn = e.target.closest('[data-git-sec]');
    if (secBtn) {
      const k = secBtn.dataset.gitSec;
      if (secBtn.dataset.repoOpen !== undefined) {
        // Repo rows: remember both choices so the open state survives re-renders
        if (secBtn.dataset.repoOpen === '1') {
          state.collapsedGitSections.add(k);
          state.expandedGitSections.delete(k);
        } else {
          state.collapsedGitSections.delete(k);
          state.expandedGitSections.add(k);
        }
      } else if (state.collapsedGitSections.has(k)) {
        state.collapsedGitSections.delete(k);
      } else {
        state.collapsedGitSections.add(k);
      }
      renderGitBody(container);
      return;
    }
    const row = e.target.closest('[data-git-rel]');
    if (!row) return;
    if (gitUi.handleRowClick(e, row)) return;
    const ws = row.dataset.gitWs || state.workspace;
    const relPath = row.dataset.gitRel;
    const staged = row.dataset.staged === '1';
    const rootObj = findGitRoot(ws);
    const list = staged
      ? rootObj?.git?.staged || []
      : [...(rootObj?.git?.unstaged || []), ...(rootObj?.git?.merged || [])];
    const found = list.find((i) => i.relPath === relPath);
    if (found) openDiffTab(found, staged, ws);
  };
  $('gitList').oncontextmenu = (e) => {
    if (gitUi.onGraphContextMenu(e)) return;
    const row = e.target.closest('[data-git-rel]');
    if (row) gitUi.changesContextMenu(e, row);
  };
  gitUi.bindGraph(container);
  $('gitList').onkeydown = (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.getAttribute('role') === 'button') {
      e.preventDefault();
      e.target.click();
    }
  };
  const reposPane = container.querySelector('.scm-repos-pane');
  if (reposPane) {
    if (state.gitReposScrollTop) reposPane.scrollTop = state.gitReposScrollTop;
    reposPane.onscroll = () => {
      state.gitReposScrollTop = reposPane.scrollTop;
    };
  }
  const graphList = container.querySelector('.scm-graph-list');
  if (graphList) {
    if (state.gitGraphScrollTop) graphList.scrollTop = state.gitGraphScrollTop;
    graphList.onscroll = () => {
      state.gitGraphScrollTop = graphList.scrollTop;
    };
  }
  scheduleUiSessionSave();
}

// ---- Split Viewer Renderers (Findings #6 & #10) ----
function getAttachButtonLabel(activeTab) {
  if (!activeTab?.selStart) return 'Attach to Chat';
  const lo = Math.min(activeTab.selStart, activeTab.selEnd || activeTab.selStart);
  const hi = Math.max(activeTab.selStart, activeTab.selEnd || activeTab.selStart);
  return lo === hi ? `Attach L${lo}` : `Attach L${lo}–${hi}`;
}

const NARROW_BACK_LABELS = {
  explorer: 'Files',
  search: 'Search',
  git: 'Git',
  vpn: 'VPN',
  hosts: 'Hosts',
  api: 'API',
  db: 'DB',
  services: 'Services',
};

let knownTabKeys = new Set();
let lastTabsActiveKey = null;

function renderTabs() {
  normalizeGroups(state);
  const tabsBar = $('tabsBar');
  const groupTabs = tabsInGroup(state);
  const activeChanged = lastTabsActiveKey !== null && lastTabsActiveKey !== state.activeTabKey;
  lastTabsActiveKey = state.activeTabKey;
  const canAnimateNewTab = knownTabKeys.size > 0;
  const backLabel = NARROW_BACK_LABELS[state.activeView] || 'Sidebar';
  const backBtn = `<button type="button" class="tab-item narrow-back-btn" id="narrowBackBtn" title="Back to ${esc(backLabel)}" aria-label="Back to ${esc(backLabel)}">← ${esc(backLabel)}</button>`;
  tabsBar.innerHTML =
    backBtn +
    groupTabs
      .map((t) => {
        const apiMethod = t.kind === 'api' ? String(t.api?.request?.method || t.restoredMethod || 'GET').toUpperCase() : '';
        const apiShort = apiMethod === 'DELETE' ? 'DEL' : apiMethod === 'OPTIONS' ? 'OPT' : apiMethod;
        const apiMCls =
          apiMethod === 'WS'
            ? 'm-ws'
            : apiMethod === 'GET' || apiMethod === 'HEAD'
            ? 'm-get'
            : apiMethod === 'POST'
              ? 'm-post'
              : apiMethod === 'PUT' || apiMethod === 'PATCH'
                ? 'm-put'
                : apiMethod === 'DELETE'
                  ? 'm-del'
                  : 'm-other';
        const iconHtml = tabIconHtml(t);
        const badgeHtml =
          t.kind === 'search-editor'
            ? '<span class="tab-badge">SEARCH</span>'
            : t.kind === 'compare'
            ? `<span class="tab-badge">${esc(t.badge || 'COMPARE')}</span>`
            : t.kind === 'diff'
            ? '<span class="tab-badge">DIFF</span>'
            : t.kind === 'commit'
              ? '<span class="tab-badge">COMMIT</span>'
              : t.kind === 'sftp'
                ? '<span class="tab-badge">SFTP</span>'
                : t.kind === 'ssh'
                  ? sshTabBadgeHtml(t)
                  : t.kind === 'vpn'
                    ? '<span class="tab-badge">VPN</span>'
                    : t.kind === 'api'
                      ? `<span class="tab-badge ${apiMCls}">${esc(apiShort)}</span>`
                      : t.kind === 'db-table'
                        ? `<span class="tab-badge">${t.db?.driver === 'redis' ? 'KEY' : t.db?.driver === 'mongodb' ? 'COL' : 'DB'}</span>${t.db?.pending?.size ? '<span class="tab-dirty-dot" title="Unsaved table changes"></span>' : ''}`
                        : t.kind === 'db-query'
                          ? `<span class="tab-badge">${t.dbQuery?.mode === 'monitor' ? 'MON' : t.dbQuery?.mode === 'info' ? 'INFO' : t.dbQuery?.mode === 'erd' ? 'ERD' : t.dbQuery?.driver === 'redis' ? 'CLI' : t.dbQuery?.driver === 'mongodb' ? 'MONGO' : 'SQL'}</span>`
                          : t.kind === 'services'
                            ? '<span class="tab-badge">SVC</span>'
                            : t.badge
                              ? `<span class="tab-badge">${esc(t.badge)}</span>`
                              : '';
        const tabTip =
          t.kind === 'search-editor'
            ? `Search Editor · ${t.searchSnapshot?.query || ''}`
            : t.kind === 'compare'
            ? t.tooltip || t.name
            : t.kind === 'settings'
            ? 'Sidekick Settings'
            : t.kind === 'system'
            ? 'Usage: AI tokens, Sidekick and device'
            : t.kind === 'services'
            ? 'Services Workbench: Tasks, Topology Map & Ports'
            : t.kind === 'terminals'
            ? 'Terminal Sessions Monitor'
            : t.kind === 'ssh'
            ? `SSH · ${t.name} (${t.relPath})${getSshTabIndicator(t) ? ` · ${getSshTabIndicator(t).title}` : ''} · Right-click for Duplicate / Split / Rename`
            : t.kind === 'db-table'
            ? `${t.db?.driver === 'redis' ? 'Redis Key' : t.db?.driver === 'mongodb' ? 'MongoDB Collection' : 'Database'} · ${t.db?.connLabel || ''} · ${t.db?.driver === 'redis' ? `${t.db?.schema || 'db0'} › ${t.db?.table || t.name}` : t.relPath}`
            : t.kind === 'db-query'
              ? `${t.dbQuery?.mode === 'monitor' ? 'Redis Monitor' : t.dbQuery?.mode === 'info' ? 'Redis Server Info' : t.dbQuery?.mode === 'erd' ? 'ER Diagram' : t.dbQuery?.driver === 'redis' ? 'Redis CLI' : t.dbQuery?.driver === 'mongodb' ? 'Mongo Shell' : 'SQL Runner'} · ${t.dbQuery?.connLabel || ''}`
              : t.kind === 'api'
            ? `API · ${apiMethod} ${t.name}`
            : t.kind === 'vpn'
              ? `VPN · ${t.name}`
              : t.kind === 'sftp'
                ? `SFTP · ${t.name} (${t.relPath})`
                : t.kind === 'commit'
                  ? `Commit ${t.relPath} (${t.workspaceName || t.workspace})`
                  : t.kind === 'diff'
                    ? `${t.workspace ? `${t.workspace}/` : ''}${t.relPath} (${t.staged ? 'Staged Diff' : 'Working Tree Diff'})`
                    : t.untitled
                      ? `${t.name} (Unsaved)`
                      : t.virtual
                        ? t.tooltip || t.name
                        : `${t.workspace ? `${t.workspace}/` : ''}${t.relPath}`;
        const isDirty = codeEditorCtrl.isTabDirty(t);
        const tabGit = t.kind === 'file' && !t.untitled ? getFileGitStatus(t.workspace || state.workspace, t.relPath) : null;
        const tabGitCls = tabGit ? `git-${tabGit}` : '';
        const tabGitHtml = tabGit ? `<span class="git-code git-${esc(tabGit)}">${esc(tabGit)}</span>` : '';
        const actionBtnHtml = t.pinned
          ? `<button type="button" class="tab-close tab-pin" data-unpin-tab="${esc(t.key)}" title="Unpin Tab" aria-label="Unpin ${esc(t.name)}">${ci('pinned')}</button>`
          : `<button type="button" class="tab-close" data-close-tab="${esc(t.key)}" title="${isDirty ? 'Unsaved changes • Click to close' : 'Close (⌃W)'}" aria-label="Close ${esc(t.name)}">${ICONS.dismiss}</button>`;
        const isTabActive = t.key === state.activeTabKey;
        const isTabNew = canAnimateNewTab && !knownTabKeys.has(t.key);
        const isTabActivating = isTabActive && activeChanged;
        return `
        <div class="tab-item ${isTabActive ? 'active' : ''} ${isTabActivating ? 'is-tab-activating' : ''} ${isTabNew ? 'is-tab-entering' : ''} ${isDirty ? 'is-dirty' : ''} ${t.pinned ? 'is-pinned' : ''} ${t.preview ? 'is-preview' : ''} ${tabGitCls}" draggable="true" data-tab-key="${esc(t.key)}" role="tab" aria-selected="${isTabActive}" tabindex="${isTabActive ? '0' : '-1'}" title="${esc(tabTip + (t.pinned ? ' • Pinned' : '') + (isDirty ? ' • Modified' : ''))}">
          <span class="tree-icon">${iconHtml}</span>
          <span class="tab-label">${esc(t.name)}</span>
          ${badgeHtml}
          ${tabGitHtml}
          ${actionBtnHtml}
        </div>`;
      })
      .join('');
  knownTabKeys = new Set(groupTabs.map((t) => t.key));

  const backEl = $('narrowBackBtn');
  if (backEl) {
    backEl.onclick = () => {
      state.narrowMode = 'sidebar';
      updateResponsiveClass();
      if (state.activeView === 'db' || state.activeView === 'explorer') renderSidebar();
    };
  }

  tabsBar.onclick = async (e) => {
    const unpinBtn = e.target.closest('[data-unpin-tab]');
    if (unpinBtn) {
      e.stopPropagation();
      toggleTabPinned(state.tabs, unpinBtn.dataset.unpinTab);
      renderTabs();
      scheduleUiSessionSave();
      return;
    }
    const closeBtn = e.target.closest('[data-close-tab]');
    if (closeBtn) {
      e.stopPropagation();
      closeTab(closeBtn.dataset.closeTab);
      return;
    }
    const item = e.target.closest('[data-tab-key]');
    if (item) {
      state.activeTabKey = item.dataset.tabKey;
      const tab = state.tabs.find((t) => t.key === state.activeTabKey);
      if (tab?.stale) {
        renderViewer();
        await reloadTabData(tab);
        if (state.activeTabKey !== tab.key) return;
      }
      renderViewer();
      renderStatusBar();
      scheduleUiSessionSave();
    }
  };
  tabsBar.ondblclick = (e) => {
    const item = e.target.closest('[data-tab-key]');
    const tab = item && state.tabs.find((t) => t.key === item.dataset.tabKey);
    if (tab?.preview) {
      delete tab.preview;
      renderTabs();
      scheduleUiSessionSave();
    }
  };
  tabsBar.onauxclick = (e) => {
    if (e.button === 1) {
      const item = e.target.closest('[data-tab-key]');
      if (item) closeTab(item.dataset.tabKey);
    }
  };
  tabsBar.ondblclick = (e) => {
    if (e.target.closest('[data-tab-key], button')) return;
    codeEditorCtrl.openUntitledTab();
  };
  tabsBar.oncontextmenu = (e) => {
    const item = e.target.closest('[data-tab-key]');
    if (!item) return;
    const tab = state.tabs.find((t) => t.key === item.dataset.tabKey);
    if (!tab) return;
    e.preventDefault();
    openContextMenu(e, buildTabContextMenuItems(tab));
  };
  tabsBar.onwheel = (e) => {
    if (tabsBar.scrollWidth <= tabsBar.clientWidth) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      tabsBar.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  };
  wireTabBarKeys(tabsBar, {
    onActivate: async (key) => {
      state.activeTabKey = key;
      const tab = state.tabs.find((t) => t.key === state.activeTabKey);
      if (tab?.stale) {
        renderViewer();
        await reloadTabData(tab);
        if (state.activeTabKey !== tab.key) return;
      }
      renderViewer();
      renderStatusBar();
      scheduleUiSessionSave();
    },
    onClose: (key) => closeTab(key),
  });
  tabsBar.querySelector('.tab-item.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function envForTab(tab) {
  if (tab.kind === 'ssh' || tab.kind === 'sftp') {
    const own = tab.ssh?.host || Object.values(tab.sftp?.panes || {}).find((p) => p?.host)?.host;
    return envForHost(hostsCtrl.getHosts().find((h) => h.id === own?.id) || own);
  }
  const connId = tab.db?.connId || tab.dbQuery?.connId;
  if (connId) return dbCtrl.getState().connections.find((c) => c.id === connId)?.envTag || '';
  if (tab.kind === 'api') return envFromText(apiCtrl.getActiveEnvName());
  return '';
}

// These pages name themselves in their own toolbar, so the path row would only repeat it
const NO_BREADCRUMB_KINDS = new Set(['services', 'settings', 'system', 'terminals', 'vpn', 'api']);

function renderBreadcrumbs(activeTab) {
  const env = envForTab(activeTab);
  $('breadcrumbBar').hidden = NO_BREADCRUMB_KINDS.has(activeTab.kind);
  $('breadcrumbBar').dataset.env = env;
  $('viewerBody').dataset.env = env;
  const segments =
    activeTab.kind === 'settings'
      ? ['Sidekick', 'Settings']
      : activeTab.kind === 'system'
      ? ['Sidekick', 'Usage']
      : activeTab.kind === 'services'
      ? [
          'Sidekick',
          'Services Workbench',
          servicesCtrl.getState().workbench.mode === 'map'
            ? 'Runtime Map'
            : servicesCtrl.getState().workbench.mode === 'ports'
              ? 'Port Radar'
              : 'Stack',
        ]
      : activeTab.kind === 'terminals'
      ? ['Sidekick', 'Terminal Sessions']
      : activeTab.kind === 'ssh'
      ? ['SSH', activeTab.name, activeTab.relPath]
      : activeTab.kind === 'db-table'
      ? activeTab.db?.driver === 'redis'
        ? ['Redis', activeTab.db?.connLabel || 'Redis', activeTab.db?.schema || 'db0', activeTab.db?.table || activeTab.name]
        : ['Database', activeTab.db?.connLabel || 'DB', activeTab.relPath]
      : activeTab.kind === 'db-query'
        ? activeTab.dbQuery?.mode === 'monitor'
          ? ['Redis', activeTab.dbQuery?.connLabel || 'Redis', 'Monitor']
          : activeTab.dbQuery?.mode === 'erd'
            ? ['Database', activeTab.dbQuery?.connLabel || 'DB', 'ER Diagram']
            : activeTab.dbQuery?.driver === 'redis'
              ? ['Redis', activeTab.dbQuery?.connLabel || 'Redis', 'CLI']
              : ['Database', activeTab.dbQuery?.connLabel || 'DB', 'SQL Query']
        : activeTab.kind === 'api'
      ? ['API Client', activeTab.api?.request?.relPath || activeTab.name]
      : activeTab.kind === 'vpn'
        ? ['VPN', activeTab.name]
        : activeTab.kind === 'sftp'
          ? ['SFTP', activeTab.name, activeTab.relPath]
          : activeTab.kind === 'commit'
            ? [activeTab.workspaceName || 'git', activeTab.relPath]
            : activeTab.untitled
              ? [activeTab.name, 'Unsaved']
              : activeTab.virtual
                ? [activeTab.workspaceName || 'Git', activeTab.name]
                : state.roots.length > 1 && activeTab.workspaceName
                ? [activeTab.workspaceName, ...activeTab.relPath.split('/')]
                : activeTab.relPath.split('/');

  $('breadcrumbPath').innerHTML = segments
    .map((seg, i) =>
      i === segments.length - 1
        ? `<span class="crumb-file">${esc(seg)}</span>`
        : `<span class="crumb">${esc(seg)}</span><span class="crumb-sep">${ci('chevron-right')}</span>`,
    )
    .join('');
  if (env) {
    $('breadcrumbPath').insertAdjacentHTML('beforeend', `<span class="env-chip is-${esc(env)}">${esc(ENV_LABEL[env] || env)}</span>`);
  }

  const actions = [];
  if (
    activeTab.kind === 'settings' ||
    activeTab.kind === 'system' ||
    activeTab.kind === 'services' ||
    activeTab.kind === 'terminals' ||
    activeTab.kind === 'vpn' ||
    activeTab.kind === 'api' ||
    activeTab.kind === 'db-table' ||
    activeTab.kind === 'db-query'
  ) {
    $('breadcrumbActions').innerHTML = '';
    return;
  }
  if (activeTab.kind === 'ssh') {
    if (activeTab.ssh?.renaming) {
      $('breadcrumbPath').innerHTML = `
        <span class="crumb">SSH</span><span class="crumb-sep">${ci('chevron-right')}</span>
        <form id="sshRenameForm" class="ssh-rename-form">
          <input type="text" id="sshRenameInput" class="ssh-rename-input" value="${esc(activeTab.name)}" aria-label="Rename SSH tab" />
          <button type="submit" class="btn-sm primary">Save</button>
          <button type="button" class="btn-sm secondary" id="btnSshRenameCancel">Cancel</button>
        </form>`;
      const form = $('sshRenameForm');
      const inp = $('sshRenameInput');
      if (inp) {
        inp.focus();
        inp.select();
        inp.onkeydown = (ev) => {
          if (ev.key === 'Escape') {
            activeTab.ssh.renaming = false;
            renderViewer();
          }
        };
      }
      if (form) {
        form.onsubmit = (ev) => {
          ev.preventDefault();
          const next = (inp?.value || '').trim();
          if (next) {
            activeTab.name = next.slice(0, 60);
            activeTab.ssh.customName = activeTab.name;
          }
          activeTab.ssh.renaming = false;
          renderViewer();
        };
      }
      const cancelBtn = $('btnSshRenameCancel');
      if (cancelBtn) {
        cancelBtn.onclick = () => {
          activeTab.ssh.renaming = false;
          renderViewer();
        };
      }
    }
    actions.push(
      `<button type="button" class="action-chip editor-action" id="btnSshCopy" title="Copy selection or terminal output (⌘C)" aria-label="Copy">${ci('copy')}</button>`,
      `<button type="button" class="action-chip editor-action" id="btnSshDuplicate" title="Duplicate SSH tab" aria-label="Duplicate SSH tab">${ci('multiple-windows')}</button>`,
      `<button type="button" class="action-chip editor-action" id="btnSshSplitH" title="Split horizontally" aria-label="Split horizontally">${ci('split-horizontal')}</button>`,
      `<button type="button" class="action-chip editor-action" id="btnSshSplitV" title="Split vertically" aria-label="Split vertically">${ci('split-vertical')}</button>`,
      `<button type="button" class="action-chip editor-action" id="btnSshRename" title="Rename SSH tab" aria-label="Rename SSH tab">${ci('edit')}</button>`,
      `<button type="button" class="action-chip editor-action" id="btnSshOpenSftp" title="Open SFTP Dual-Pane" aria-label="Open SFTP">${ci('remote-explorer')}</button>`,
    );
    $('breadcrumbActions').innerHTML = actions.join('');
    $('btnSshCopy').onclick = () => sshTabCtrl.copyActivePane(activeTab);
    $('btnSshDuplicate').onclick = () => sshTabCtrl.duplicateTab(activeTab);
    $('btnSshSplitH').onclick = () => sshTabCtrl.splitTab(activeTab, 'horizontal');
    $('btnSshSplitV').onclick = () => sshTabCtrl.splitTab(activeTab, 'vertical');
    $('btnSshRename').onclick = () => {
      activeTab.ssh.renaming = true;
      renderViewer();
    };
    $('btnSshOpenSftp').onclick = () => sshTabCtrl.openSftpForTab(activeTab);
    return;
  }
  if (activeTab.kind === 'sftp') {
    actions.push(`<button type="button" class="action-chip editor-action" id="btnSftpOpenSsh" title="Open SSH session tab" aria-label="Open SSH">${ci('terminal')}</button>`);
    $('breadcrumbActions').innerHTML = actions.join('');
    const btnSftpSsh = $('btnSftpOpenSsh');
    if (btnSftpSsh && activeTab.sftp?.host) {
      btnSftpSsh.onclick = () =>
        sshTabCtrl.openSshTab(activeTab.sftp.host, { cwd: activeTab.sftp.remotePath || undefined });
    }
    return;
  }
  if (activeTab.kind === 'diff' && !activeTab.commitHash) {
    actions.push(
      activeTab.staged
        ? `<button type="button" class="action-chip editor-action" id="btnToggleStageDiff" title="Unstage Changes" aria-label="Unstage Changes">${ci('remove')}</button>`
        : `<button type="button" class="action-chip editor-action" id="btnToggleStageDiff" title="Stage Changes" aria-label="Stage Changes">${ci('add')}</button>`,
    );
    actions.push(`<button type="button" class="action-chip editor-action" id="btnOpenFullFile" title="Open File" aria-label="Open File">${ci('go-to-file')}</button>`);
  }
  const isDirtyFile = activeTab.kind === 'file' && codeEditorCtrl.isTabDirty(activeTab);
  if (activeTab.kind === 'file' && (isDirtyFile || activeTab.untitled)) {
    actions.push(
      `<button type="button" class="action-chip editor-action" id="btnSaveFile" title="${activeTab.untitled ? 'Save As…' : 'Save File'} (${IS_MAC ? '⌘S' : 'Ctrl+S'})" aria-label="Save">${ci('save')}</button>`,
    );
    if (!activeTab.untitled && isDirtyFile) {
      actions.push(`<button type="button" class="action-chip editor-action" id="btnRevertFile" title="Revert File" aria-label="Revert File">${ci('discard')}</button>`);
    }
  }
  const previewKind = activeTab.kind === 'file' && !activeTab.untitled ? getPreviewKind(activeTab.relPath, activeTab.data) : null;
  if (previewKind && !isMediaOnlyPreviewKind(previewKind)) {
    const isPreviewing = Boolean(activeTab.previewMode);
    const isSplitPreview = Boolean(activeTab.splitPreview);
    actions.push(
      `<button type="button" class="action-chip editor-action ${isPreviewing ? 'is-checked' : ''}" id="btnTogglePreview" title="${isPreviewing ? 'Show Source (⇧⌘V)' : 'Open Preview (⇧⌘V)'}" aria-label="${isPreviewing ? 'Show Source' : 'Open Preview'}">${ci(isPreviewing ? 'go-to-file' : 'open-preview')}</button>`,
    );
    actions.push(
      `<button type="button" class="action-chip editor-action ${isSplitPreview ? 'is-checked' : ''}" id="btnSplitPreview" title="${isSplitPreview ? 'Close Split Preview' : 'Open Preview to the Side'}" aria-label="Open Preview to the Side" aria-pressed="${isSplitPreview}">${ci('split-horizontal')}</button>`,
    );
  }
  if ((activeTab.kind === 'file' && !activeTab.data?.binary && !activeTab.previewMode) || (activeTab.kind === 'commit' && activeTab.data)) {
    actions.push(
      `<button type="button" class="action-chip editor-action ${codeEditorCtrl.isWordWrap() ? 'is-checked' : ''}" id="btnToggleWordWrap" title="Toggle Word Wrap (${IS_MAC ? '⌥Z' : 'Alt+Z'})" aria-label="Toggle Word Wrap" aria-pressed="${codeEditorCtrl.isWordWrap()}">${ci('word-wrap')}</button>`,
    );
    actions.push(`<button type="button" class="action-chip editor-action" id="btnFindInFile" title="Find (${IS_MAC ? '⌘F' : 'Ctrl+F'})" aria-label="Find">${ci('search')}</button>`);
  }
  if (activeTab.kind === 'file' && !activeTab.untitled && activeTab.data?.fileUri && state.canToggleAuxPane) {
    actions.push(`<button type="button" class="action-chip editor-action" id="btnOpenNative" title="Open in Antigravity Editor Tab" aria-label="Open in Antigravity Editor Tab">${ci('multiple-windows')}</button>`);
  }
  if (activeTab.kind === 'file' && !activeTab.untitled && activeTab.workspace && activeTab.relPath) {
    actions.push(`<button type="button" class="action-chip editor-action" id="btnOpenDefaultApp" title="Open in Default Application" aria-label="Open in Default Application">${ci('link-external')}</button>`);
  }
  if (state.hostCaps?.updateModelContext && activeTab.data && !activeTab.untitled && !activeTab.virtual) {
    actions.push(`<button type="button" class="action-chip editor-action" id="btnAttachChat" title="${esc(getAttachButtonLabel(activeTab))} (⇧⌘A)" aria-label="${esc(getAttachButtonLabel(activeTab))}">${ci('attach')}</button>`);
  }
  if (!activeTab.untitled && !activeTab.virtual) {
    actions.push(
      `<button type="button" class="action-chip editor-action" id="btnCopyPath" title="${activeTab.kind === 'commit' ? 'Copy Commit Hash (⌥⌘C)' : 'Copy Path (⌥⌘C)'}" aria-label="${activeTab.kind === 'commit' ? 'Copy Commit Hash' : 'Copy Path'}">${ci('copy')}</button>`,
    );
  }
  $('breadcrumbActions').innerHTML = actions.join('');

  const btnSave = $('btnSaveFile');
  if (btnSave) btnSave.onclick = () => codeEditorCtrl.saveTab(activeTab);
  const btnRevert = $('btnRevertFile');
  if (btnRevert) btnRevert.onclick = () => codeEditorCtrl.revertTab(activeTab);
  const btnTogglePreview = $('btnTogglePreview');
  if (btnTogglePreview) {
    btnTogglePreview.onclick = () => {
      activeTab.previewMode = !activeTab.previewMode;
      if (activeTab.previewMode) activeTab.splitPreview = false;
      renderViewer();
      renderStatusBar();
      scheduleUiSessionSave();
    };
  }
  const btnSplitPreview = $('btnSplitPreview');
  if (btnSplitPreview) {
    btnSplitPreview.onclick = () => {
      activeTab.splitPreview = !activeTab.splitPreview;
      if (activeTab.splitPreview) activeTab.previewMode = false;
      renderViewer();
      renderStatusBar();
      scheduleUiSessionSave();
      codeEditorCtrl.relayout({ forceRedraw: true });
    };
  }
  const btnWrap = $('btnToggleWordWrap');
  if (btnWrap) btnWrap.onclick = () => codeEditorCtrl.toggleWordWrap();
  const btnFind = $('btnFindInFile');
  if (btnFind) btnFind.onclick = () => codeEditorCtrl.openFindInEditor();

  const btnStageToggle = $('btnToggleStageDiff');
  if (btnStageToggle) {
    btnStageToggle.onclick = async () => {
      const action = activeTab.staged ? 'unstage' : 'stage';
      const res = await runGitAction(activeTab.workspace, { action, relPaths: [activeTab.relPath] });
      if (!res) return;
      const wasActive = state.activeTabKey === activeTab.key;
      activeTab.staged = !activeTab.staged;
      activeTab.untracked = false;
      activeTab.key = `diff:${activeTab.workspace}::${activeTab.staged ? 'staged:' : ''}${activeTab.relPath}`;
      if (wasActive) state.activeTabKey = activeTab.key;
      activeTab.name = `${activeTab.relPath.split('/').pop()} (${activeTab.staged ? 'Staged' : 'Diff'})`;
      await reloadTabData(activeTab);
      renderViewer();
      scheduleUiSessionSave();
    };
  }
  const btnFull = $('btnOpenFullFile');
  if (btnFull) btnFull.onclick = () => openFileTab(activeTab.relPath, null, activeTab.workspace);
  const btnNative = $('btnOpenNative');
  if (btnNative) btnNative.onclick = () => openInNativeTab(activeTab.data.fileUri);
  const btnDefaultApp = $('btnOpenDefaultApp');
  if (btnDefaultApp && activeTab.workspace && activeTab.relPath) {
    btnDefaultApp.onclick = () => openWithSystemApp(`${activeTab.workspace}/${activeTab.relPath}`);
  }
  const btnAttach = $('btnAttachChat');
  if (btnAttach) btnAttach.onclick = () => attachActiveTabToChat();
  const btnCopy = $('btnCopyPath');
  if (btnCopy) {
    btnCopy.onclick = async () => {
      const textToCopy =
        activeTab.kind === 'commit'
          ? activeTab.commitHash
          : activeTab.remote
            ? activeTab.remote.remotePath
            : `${activeTab.workspace || state.workspace}/${activeTab.relPath}`;
      try {
        await navigator.clipboard.writeText(textToCopy);
        showToast(activeTab.kind === 'commit' ? 'Copied commit hash' : 'Copied absolute path');
      } catch {
        showToast(textToCopy);
      }
    };
  }
}

function renderDiffBody(activeTab, body, notice) {
  if (activeTab.data?.truncated) {
    notice.hidden = false;
    notice.textContent = 'Diff truncated to 256 KB for fast preview.';
  }
  const diffLines = (activeTab.data?.diff || '').split(/\r?\n/);
  body.innerHTML =
    '<div style="padding:6px 0 24px">' +
    diffLines
      .map((line) => {
        let cls = '';
        if (
          line.startsWith('+++') ||
          line.startsWith('---') ||
          line.startsWith('diff ') ||
          line.startsWith('index ') ||
          line.startsWith('new file')
        ) {
          cls = 'meta';
        } else if (line.startsWith('@@')) cls = 'hunk';
        else if (line.startsWith('+')) cls = 'add';
        else if (line.startsWith('-')) cls = 'del';
        return `<div class="diff-line ${cls}">${esc(line || ' ')}</div>`;
      })
      .join('') +
    '</div>';
}

function updateLineSelectionDom(activeTab, body) {
  const selLo = activeTab.selStart
    ? Math.min(activeTab.selStart, activeTab.selEnd || activeTab.selStart)
    : null;
  const selHi = activeTab.selStart
    ? Math.max(activeTab.selStart, activeTab.selEnd || activeTab.selStart)
    : null;

  body.querySelectorAll('.code-line').forEach((row) => {
    const n = Number(row.dataset.line);
    row.classList.toggle('selected-line', selLo !== null && n >= selLo && n <= selHi);
  });

  const btnAttach = $('btnAttachChat');
  if (btnAttach) {
    const label = getAttachButtonLabel(activeTab);
    btnAttach.setAttribute(btnAttach.hasAttribute('data-tooltip') ? 'data-tooltip' : 'title', `${label} (⇧⌘A)`);
    btnAttach.setAttribute('aria-label', label);
  }
}

let splitPreviewTimer = null;

function resolveTabRelativePath(baseRelPath, rawTarget) {
  const clean = String(rawTarget || '').split('#')[0].split('?')[0].trim();
  if (!clean) return null;
  const parts = String(baseRelPath || '').split('/');
  parts.pop();
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length ? parts.join('/') : null;
}

function previewRenderOpts(activeTab) {
  return {
    openExternalUrl,
    openWithSystemApp,
    openRelativeLink: (rel) => {
      if (!activeTab?.workspace) return;
      const target = resolveTabRelativePath(activeTab.relPath, rel);
      if (target) openFileTab(target, null, activeTab.workspace);
    },
  };
}

let splitScrollSyncSuppressPreview = false;
let splitScrollSyncRaf = 0;

function getSplitPreviewScroller(rightHost) {
  return rightHost?.querySelector('.rich-doc-shell, .rich-csv-wrap, .rich-media-stage') || rightHost || null;
}

function syncSplitPreviewFromEditor(tab = null) {
  const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
  if (!activeTab || (tab && tab !== activeTab) || !activeTab.splitPreview) return;
  const rightHost = document.getElementById('skSplitPreviewHost');
  const scroller = getSplitPreviewScroller(rightHost);
  if (!scroller || !scroller.isConnected) return;
  const edInfo = codeEditorCtrl.getScrollLineInfo();
  if (!edInfo) return;
  const maxPreviewScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const markers = collectPreviewLineMarkers(scroller);
  const target = computePreviewScrollTop({ ...edInfo, markers, maxPreviewScroll });
  if (Math.abs(scroller.scrollTop - target) < 0.5) return;
  const prevTop = scroller.scrollTop;
  scroller.scrollTop = target;
  if (scroller.scrollTop !== prevTop) {
    splitScrollSyncSuppressPreview = true;
    if (splitScrollSyncRaf) cancelAnimationFrame(splitScrollSyncRaf);
    splitScrollSyncRaf = requestAnimationFrame(() => {
      splitScrollSyncRaf = 0;
      splitScrollSyncSuppressPreview = false;
    });
  }
}

function bindSplitPreviewScrollSync(activeTab, rightHost) {
  const scroller = getSplitPreviewScroller(rightHost);
  if (!scroller) return;
  scroller.onscroll = () => {
    if (splitScrollSyncSuppressPreview) return;
    const cur = state.tabs.find((t) => t.key === state.activeTabKey);
    if (!cur || cur !== activeTab || !cur.splitPreview) return;
    const maxPreviewScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const markers = collectPreviewLineMarkers(scroller);
    const lineCount = codeEditorCtrl.getScrollLineInfo()?.lineCount || 1;
    const target = computeEditorScrollTarget({
      previewScrollTop: scroller.scrollTop,
      maxPreviewScroll,
      lineCount,
      markers,
    });
    codeEditorCtrl.scrollToLinePosition(target.exactLine, { ratio: target.ratio });
  };
}

function scheduleSplitPreviewRefresh() {
  if (splitPreviewTimer) clearTimeout(splitPreviewTimer);
  splitPreviewTimer = setTimeout(() => {
    splitPreviewTimer = null;
    const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
    const rightHost = document.getElementById('skSplitPreviewHost');
    if (!activeTab?.splitPreview || !rightHost?.isConnected) return;
    renderRichPreviewBody(activeTab, rightHost, previewRenderOpts(activeTab));
    bindSplitPreviewScrollSync(activeTab, rightHost);
    syncSplitPreviewFromEditor(activeTab);
  }, 180);
}

function renderCodeBody(activeTab, body, notice) {
  codeEditorCtrl.renderEditableCodeBody(activeTab, body, notice);
}

function getEmptyStateWorkspaces() {
  const seen = new Set();
  const list = [];
  for (const r of [...(state.recentWorkspaces || []), ...(state.clientRoots || [])]) {
    if (!r?.path || seen.has(r.path)) continue;
    seen.add(r.path);
    list.push(r);
  }
  return list;
}

function renderEmptyNoFolderPanel(container) {
  const workspaces = getEmptyStateWorkspaces();
  const visible = workspaces.slice(0, 5);
  const sig = `${workspaces.length}:${visible.map((w) => w.path).join('|')}`;
  if (container.dataset.sig === sig) return;
  container.dataset.sig = sig;
  const wsHtml = visible.length
    ? `
      <div class="empty-ws-heading">Workspaces</div>
      <div class="empty-ws-list">
        ${visible
          .map(
            (w) => `
          <button type="button" class="empty-ws-card" data-open-recent="${esc(w.path)}" title="${esc(w.path)}">
            <span class="empty-ws-name">${esc(w.name)}</span>
            <span class="empty-ws-path">${esc(w.parentDisplay || w.path)}</span>
          </button>`,
          )
          .join('')}
      </div>
      ${
        workspaces.length > visible.length
          ? '<button type="button" class="empty-show-more" id="btnEmptyShowMore">Show More…</button>'
          : ''
      }
    `
    : '';
  container.innerHTML = `
    <div class="empty-actions-stack">
      <button type="button" class="empty-open-btn" id="btnEmptyOpenFolder">
        ${ICONS.folderSwitch}
        <span>Open Folder</span>
      </button>
      <button type="button" class="empty-secondary-btn" id="btnEmptyCloneRepo">
        ${ICONS.branch}
        <span>Clone Repository</span>
      </button>
    </div>
    ${wsHtml}
  `;
  container.onclick = (e) => {
    if (e.target.closest('#btnEmptyOpenFolder')) {
      openNativeFolder('replace');
      return;
    }
    if (e.target.closest('#btnEmptyCloneRepo')) {
      openCloneRepoPalette();
      return;
    }
    if (e.target.closest('#btnEmptyShowMore')) {
      openFolderPicker(null, 'folderPicker');
      return;
    }
    const card = e.target.closest('[data-open-recent]');
    if (card?.dataset.openRecent) {
      modifyWorkspaceRoots(card.dataset.openRecent, 'replace');
    }
  };
}

function renderEmptyPickup(container, isNoFolder) {
  const { runs } = servicesCtrl.getState();
  const items = isNoFolder
    ? []
    : pickupItems({
        repos: getGitRepoRoots(),
        runningTasks: [...runs.values()].filter((r) => r.running).map((r) => servicesCtrl.taskNameForSlot(r.slotKey) || r.process || 'task'),
      });
  container.hidden = !items.length;
  const html = items.length
    ? `<h2 class="empty-pickup-title">Pick up where you left off</h2>${items
        .map(
          (it) => `<button type="button" class="pickup-row" data-pickup-view="${esc(it.view)}">
            ${ci(it.icon)}
            <span class="pickup-text"><span class="pickup-name">${esc(it.title)}</span><span class="pickup-sub">${esc(it.sub)}</span></span>
            <span class="pickup-action">${esc(it.action)}</span>
          </button>`,
        )
        .join('')}`
    : '';
  if (container.dataset.html === html) return;
  container.dataset.html = html;
  container.innerHTML = html;
  container.onclick = (e) => {
    const row = e.target.closest('[data-pickup-view]');
    if (row) activateSidebarView(row.dataset.pickupView, { follow: true });
  };
}

const VIEWER_MODES = ['editor-mode', 'sftp-mode', 'ssh-mode', 'vpn-mode', 'api-mode', 'db-mode', 'svc-mode', 'settings-mode'];
const VIEWER_MODE_BY_KIND = {
  settings: 'settings-mode',
  system: 'settings-mode',
  terminals: 'settings-mode',
  services: 'svc-mode',
  sftp: 'sftp-mode',
  ssh: 'ssh-mode',
  vpn: 'vpn-mode',
  api: 'api-mode',
  'db-table': 'db-mode',
  'db-query': 'db-mode',
};

let lastRenderedViewerTabKey = null;

function renderViewer() {
  if (syncSidebarForActiveTab(state, sidebarTabSync)) {
    renderActivityBar();
    renderSidebar();
  }
  const tabsBar = $('tabsBar');
  const crumbBar = $('breadcrumbBar');
  const notice = $('viewerNotice');
  const body = $('viewerBody');
  const empty = $('emptyState');
  const emptyWs = $('emptyWorkspace');
  const emptyNoFolder = $('emptyNoFolder');
  const emptyShortcuts = $('emptyShortcuts');
  const isNoFolder = state.hydrated && state.workspaces.length === 0;

  if (emptyWs) {
    emptyWs.hidden = isNoFolder;
    emptyWs.textContent =
      state.workspaces.length > 1
        ? `${state.workspaces.length} folders: ${state.workspaceName}`
        : state.workspace || 'Loading workspace…';
  }
  if (emptyShortcuts) emptyShortcuts.hidden = isNoFolder;
  const emptyPickup = $('emptyPickup');
  if (emptyPickup && !state.tabs.length) renderEmptyPickup(emptyPickup, isNoFolder);
  if (emptyNoFolder) {
    emptyNoFolder.hidden = !isNoFolder;
    if (isNoFolder) renderEmptyNoFolderPanel(emptyNoFolder);
    else delete emptyNoFolder.dataset.sig;
  }

  // Save live editor scroll/cursor state while hostEl is still attached and visible
  codeEditorCtrl.saveViewState();
  diffView.saveViewState();
  normalizeGroups(state);
  autoSaveOnSwitch();
  groupView.render();
  const activeTab = state.tabs.find((t) => t.key === state.activeTabKey) || null;
  if (activeTab) {
    touchTab(activeTab);
    evictInactiveTabs({ maxWarm: document.visibilityState === 'hidden' ? 1 : MAX_WARM_TABS });
  }
  body.onclick = null;
  body.ondragstart = null;
  if (!activeTab) {
    lastRenderedViewerTabKey = null;
    body.classList.remove(...VIEWER_MODES);
    delete body.dataset.scrollScope;
    tabsBar.hidden = true;
    tabsBar.innerHTML = '';
    crumbBar.hidden = true;
    $('breadcrumbPath').innerHTML = '';
    $('breadcrumbActions').innerHTML = '';
    notice.hidden = true;
    notice.textContent = '';
    body.hidden = true;
    body.innerHTML = '';
    empty.hidden = false;
    return;
  }

  empty.hidden = true;
  tabsBar.hidden = false;
  crumbBar.hidden = false;
  body.hidden = false;

  if (activeTab.kind === 'file' && activeTab.data && activeTab.previewMode === undefined) {
    const pk = getPreviewKind(activeTab.relPath, activeTab.data);
    if (pk) activeTab.previewMode = shouldDefaultToPreview(pk);
  }

  const needsFileLoad = activeTab.kind === 'file' && !activeTab.untitled && !activeTab.data;
  if ((activeTab.stale || needsFileLoad) && !activeTab.loading && !activeTab.error) {
    reloadTabData(activeTab).then(() => {
      if (state.activeTabKey === activeTab.key) {
        renderViewer();
        renderStatusBar();
      }
    });
  }

  renderTabs();
  renderBreadcrumbs(activeTab);

  notice.hidden = true;
  const switchedViewerTab = lastRenderedViewerTabKey !== null && lastRenderedViewerTabKey !== activeTab.key;
  lastRenderedViewerTabKey = activeTab.key;
  if (switchedViewerTab) triggerEnter(body);
  const keepMode = VIEWER_MODE_BY_KIND[activeTab.kind];
  body.classList.remove(...VIEWER_MODES.filter((mode) => mode !== keepMode));
  if (keepMode) body.classList.add(keepMode);
  body.dataset.scrollScope = activeTab.key;
  delete body.dataset.scrollPage;
  if (activeTab.kind === 'settings') {
    settingsCtrl.renderSettingsTabBody(activeTab, body);
    return;
  }
  if (activeTab.kind === 'system') {
    systemMonitor.renderTabBody(activeTab, body);
    return;
  }
  if (activeTab.kind === 'services') {
    servicesCtrl.renderWorkbenchBody(activeTab, body);
    return;
  }
  if (activeTab.kind === 'terminals') {
    termMonitorCtrl.renderTerminalMonitorBody(activeTab, body);
    return;
  }
  if (activeTab.kind === 'sftp') {
    hostsCtrl.renderSftpTabBody(activeTab, body);
    return;
  }
  if (activeTab.kind === 'ssh') {
    sshTabCtrl.renderSshTabBody(activeTab, body);
    return;
  }
  if (activeTab.kind === 'vpn') {
    vpnCtrl.renderVpnTabBody(activeTab, body);
    return;
  }
  if (activeTab.kind === 'api') {
    apiCtrl.renderApiTabBody(activeTab, body);
    return;
  }
  if (activeTab.kind === 'db-table') {
    dbCtrl.renderDbTableTabBody(activeTab, body);
    return;
  }
  if (activeTab.kind === 'db-query') {
    dbCtrl.renderDbQueryTabBody(activeTab, body);
    return;
  }
  if (activeTab.loading) {
    body.innerHTML = '<div class="sidebar-empty">Loading…</div>';
    return;
  }
  if (activeTab.error) {
    body.innerHTML = `<div class="sidebar-empty sk-tab-error"><div>Could not open ${esc(activeTab.name || activeTab.relPath || 'this tab')}</div><pre>${esc(activeTab.error)}</pre><button type="button" class="btn-sm primary" data-tab-retry>Try Again</button><button type="button" class="btn-sm secondary" data-tab-details>Details</button></div>`;
    body.querySelector('[data-tab-retry]').onclick = () => {
      activeTab.error = null;
      activeTab.stale = true;
      renderViewer();
    };
    body.querySelector('[data-tab-details]').onclick = () =>
      errorCenter.report({ force: true, title: `Could not open ${activeTab.name || 'tab'}`, reason: activeTab.error.slice(0, 300), detail: `${activeTab.kind} ${activeTab.relPath || ''}\n${activeTab.error}` });
    return;
  }

  if (activeTab.kind === 'search-editor') {
    searchCtrl.renderSearchEditorTab(activeTab, body);
    return;
  }
  if ((activeTab.kind === 'diff' || activeTab.kind === 'compare') && activeTab.data?.sides) {
    diffView.render(activeTab, body, notice);
  } else if (activeTab.kind === 'commit' && activeTab.data) {
    renderCodeBody(activeTab, body, notice);
  } else if (activeTab.kind === 'diff' || activeTab.kind === 'commit' || activeTab.kind === 'compare') {
    renderDiffBody(activeTab, body, notice);
  } else {
    const previewKind = getPreviewKind(activeTab.relPath, activeTab.data);
    if (previewKind && activeTab.previewMode === undefined) {
      activeTab.previewMode = shouldDefaultToPreview(previewKind);
    }
    const mediaOnlyPreview = isMediaOnlyPreviewKind(previewKind);
    if (previewKind && (mediaOnlyPreview || activeTab.previewMode)) {
      body.classList.add('scroller'); // restore after renderEditableCodeBody removes it
      renderRichPreviewBody(activeTab, body, previewRenderOpts(activeTab));
    } else if (previewKind && activeTab.splitPreview && !activeTab.data?.binary) {
      body.classList.remove('scroller');
      let leftHost = body.firstElementChild?.classList?.contains('sk-split-preview')
        ? body.querySelector('#skSplitEditorHost')
        : null;
      let rightHost = leftHost ? body.querySelector('#skSplitPreviewHost') : null;
      if (!leftHost || !rightHost) {
        body.innerHTML = `
          <div class="sk-split-preview">
            <div id="skSplitEditorHost" class="sk-split-pane-left"></div>
            <div id="skSplitPreviewHost" class="sk-split-pane-right scroller"></div>
          </div>
        `;
        leftHost = body.querySelector('#skSplitEditorHost');
        rightHost = body.querySelector('#skSplitPreviewHost');
      }
      renderCodeBody(activeTab, leftHost, notice);
      renderRichPreviewBody(activeTab, rightHost, previewRenderOpts(activeTab));
      bindSplitPreviewScrollSync(activeTab, rightHost);
      codeEditorCtrl.relayout({ forceRedraw: false });
      requestAnimationFrame(() => syncSplitPreviewFromEditor(activeTab));
    } else {
      renderCodeBody(activeTab, body, notice);
    }
  }
}

function renderStatusBar() {
  const hasWorkspace = state.workspaces.length > 0;
  const g = state.git;
  const totalChanges = totalGitChangesAcrossRoots();
  $('statusGit').hidden = !hasWorkspace;
  $('statusRefresh').hidden = !hasWorkspace;
  // VS Code status bar: branch plus incoming ↓ / outgoing ↑ commit counts
  const sync = g?.isRepo && g.upstream && (g.ahead || g.behind) ? `  ${g.behind}↓ ${g.ahead}↑` : '';
  $('statusBranch').textContent = g?.isRepo ? `${g.branch || 'HEAD'}${sync}` : 'no git';
  const changesEl = $('statusChanges');
  changesEl.hidden = !hasWorkspace || totalChanges === 0;
  changesEl.textContent = totalChanges > 0 ? `${totalChanges} changed` : '';

  const termCounts = terminalCtrl.getCounts();
  const termBtn = $('statusTerminal');
  const termLabel = $('statusTermLabel');
  if (termBtn && termLabel) {
    termLabel.textContent = termCounts.total > 0 ? `Terminal (${termCounts.total})` : 'Terminal';
    termBtn.classList.toggle('active-pill', terminalCtrl.isOpen());
  }

  const vpnBtn = $('statusVpn');
  const vpnDot = $('statusVpnDot');
  const vpnLabel = $('statusVpnLabel');
  if (vpnBtn && vpnDot && vpnLabel) {
    const v = vpnCtrl.getState();
    vpnBtn.hidden = v.loaded && !v.supported;
    if (!vpnBtn.hidden) {
      const p = v.primary;
      const isBusy = Boolean(v.busyId);
      const failed = !isBusy && Boolean(p && p.state === 'disconnected' && p.lastError);
      const st = isBusy ? 'connecting' : failed ? 'failed' : p ? p.state : 'disconnected';
      vpnBtn.classList.toggle('connected', st === 'connected');
      vpnBtn.classList.toggle('connecting', st === 'connecting');
      vpnBtn.classList.toggle('failed', failed);
      vpnDot.className = `vpn-dot ${st}`;
      vpnBtn.disabled = isBusy;
      if (!p) {
        vpnLabel.textContent = 'VPN';
        vpnBtn.title = 'VPN: No profiles configured (Click to open VPN tab)';
      } else {
        vpnLabel.textContent = p.name;
        const actionHint =
          st === 'connected'
            ? 'Click to deactivate'
            : st === 'connecting'
              ? 'Switching...'
              : failed
                ? `Failed: ${p.lastError}`
                : 'Click to activate';
        vpnBtn.title = `${p.name}: ${p.status} (${actionHint} · Right-click for menu)`;
      }
    }
  }

  const privBtn = $('statusPrivacy');
  if (privBtn) {
    const privOn = Boolean(settingsCtrl.getSettings().privacyMode);
    privBtn.classList.toggle('active-pill', privOn);
    privBtn.setAttribute('aria-pressed', String(privOn));
    const tip = `Privacy Mode: ${privOn ? 'On' : 'Off'} (⌥⌘P)`;
    privBtn.setAttribute(privBtn.hasAttribute('data-tooltip') ? 'data-tooltip' : 'title', tip);
  }

  const tab = state.tabs.find((t) => t.key === state.activeTabKey);
  const fileInfoEl = $('statusFileInfo');
  if (fileInfoEl) {
    fileInfoEl.classList.toggle('sk-sensitive', tab?.kind === 'ssh' || tab?.kind === 'sftp');
  }
  if (tab?.kind === 'ssh') {
    $('statusFileInfo').textContent = sshTabCtrl.getTabStatusSummary(tab);
  } else if (tab?.kind === 'db-table') {
    const d = tab.db?.data;
    const drvMap = { sqlite: 'SQLite', mysql: 'MySQL', redis: 'Redis', postgres: 'PostgreSQL' };
    const drv = drvMap[tab.db?.driver] || 'PostgreSQL';
    if (tab.db?.driver === 'redis') {
      const kType = d?.keyType ? ` · ${String(d.keyType).toUpperCase()}` : '';
      $('statusFileInfo').textContent = d
        ? `${drv}${kType} · ${d.durationMs ?? 0} ms`
        : `${drv} · ${tab.name}`;
    } else {
      $('statusFileInfo').textContent = d
        ? `${drv} · ${d.rows?.length ?? 0} row(s) · ${d.durationMs ?? 0} ms`
        : `${drv} · ${tab.name}`;
    }
  } else if (tab?.kind === 'db-query') {
    if (tab.dbQuery?.mode === 'monitor') {
      const m = tab.dbQuery.monitor;
      $('statusFileInfo').textContent = `Redis · MONITOR · ${m?.status || 'idle'} · ${m?.events?.length ?? 0} cmd(s)`;
    } else if (tab.dbQuery?.mode === 'erd') {
      const drvMap = { sqlite: 'SQLite', mysql: 'MySQL', postgres: 'PostgreSQL' };
      const drv = drvMap[tab.dbQuery?.driver] || 'SQL';
      const erd = tab.dbQuery?.erd;
      $('statusFileInfo').textContent = erd
        ? `${drv} · ER Diagram · ${erd.tableCount ?? 0} tables · ${erd.relationCount ?? 0} relations`
        : `${drv} · ER Diagram`;
    } else {
      const r = tab.dbQuery?.result;
      const drvMap = { sqlite: 'SQLite', mysql: 'MySQL', redis: 'Redis', postgres: 'PostgreSQL' };
      const drv = drvMap[tab.dbQuery?.driver] || 'PostgreSQL';
      $('statusFileInfo').textContent = r
        ? `${drv} · ${r.command || (tab.dbQuery?.driver === 'redis' ? 'CMD' : 'SQL')} · ${r.durationMs ?? 0} ms`
        : `${drv} · ${tab.dbQuery?.driver === 'redis' ? 'CLI' : 'SQL Runner'}`;
    }
  } else if (tab?.kind === 'api') {
    const m = tab.api?.request?.method || 'GET';
    const st =
      m === 'WS'
        ? ` · ${tab.api?.ws?.status || 'closed'}`
        : tab.api?.response?.status
          ? ` · ${tab.api.response.status}`
          : '';
    $('statusFileInfo').textContent = `API · ${m}${st}`;
  } else if (tab?.kind === 'services') {
    const s = servicesCtrl.getState();
    const runN = [...s.runs.values()].filter((r) => r.running).length;
    const projPorts = s.ports.filter((p) => p.scope === 'project').length;
    const upDocker = s.containers.filter((c) => c.running).length;
    $('statusFileInfo').textContent = `Services · ${runN} running · ${projPorts} project port(s) · ${upDocker}/${s.containers.length} containers`;
  } else if (tab?.kind === 'vpn') {
    const v = vpnCtrl.getState();
    const cur = v.tunnels.find((t) => t.id === tab.vpnId);
    $('statusFileInfo').textContent = cur ? `VPN · ${cur.status}` : 'VPN';
  } else if (tab?.kind === 'sftp') {
    $('statusFileInfo').textContent = tab.sftp?.connId
      ? `SFTP connected · ${tab.sftp.host.hostname}`
      : `SFTP · ${tab.sftp?.host?.hostname || ''}`;
  } else if (tab?.kind === 'file' && tab.data && !tab.data.binary && !tab.previewMode) {
    // VS Code's editor status items: Ln/Col (selection), indentation, encoding, EOL, language
    const info = codeEditorCtrl.getStatusInfo(tab);
    const sel =
      info.selections > 1
        ? ` (${info.selections} selections)`
        : info.selectedChars > 0
          ? ` (${info.selectedChars} selected)`
          : '';
    const items = [`Ln ${info.line}, Col ${info.col}${sel}`, info.indent, info.encoding, info.eol, info.language].filter(Boolean);
    $('statusFileInfo').innerHTML = items.map((t) => `<span class="status-editor-item">${esc(t)}</span>`).join('');
  } else if (tab?.kind === 'diff') {
    $('statusFileInfo').textContent = tab.staged ? 'staged diff' : 'diff';
  } else if (tab?.kind === 'commit') {
    $('statusFileInfo').textContent = `commit ${tab.commitHash?.slice(0, 7) || ''}`;
  } else {
    $('statusFileInfo').textContent = '';
  }
  $('statusFileInfo').hidden = !$('statusFileInfo').textContent;
}

// ---- Palette: Quick Open (Cmd+P) & Folder Picker ----
function syncPaletteAlignment() {
  const backdrop = $('paletteBackdrop');
  const app = $('app');
  const editor = $('editorPane');
  if (!backdrop || !app || !editor) return;
  const editorWidth = editor.getBoundingClientRect().width;
  const appWidth = app.getBoundingClientRect().width;
  const rightSpan = appWidth - editorWidth;
  if (editorWidth >= 360 && rightSpan > 20) {
    backdrop.style.setProperty('--sk-palette-right-offset', `${Math.round(rightSpan)}px`);
  } else {
    backdrop.style.removeProperty('--sk-palette-right-offset');
  }
}

let palettePreviousFocus = null;

function showPaletteBackdrop() {
  const backdrop = $('paletteBackdrop');
  if (!backdrop) return;
  if (backdrop.hidden) palettePreviousFocus = document.activeElement;
  backdrop.hidden = false;
  syncPaletteAlignment();
}

function closePalette() {
  state.paletteMode = null;
  const backdrop = $('paletteBackdrop');
  if (backdrop) backdrop.hidden = true;
  if (palettePreviousFocus?.isConnected) {
    palettePreviousFocus.focus?.();
  }
  palettePreviousFocus = null;
}

/** Generic Quick Pick: items [{ label, description, value }], onPick(value). */
function openPickList({ placeholder = '', items = [] }, onPick) {
  state.paletteMode = 'pick';
  state.palettePick = { items, onPick };
  state.paletteActiveIndex = 0;
  showPaletteBackdrop();
  const input = $('paletteInput');
  input.value = '';
  input.placeholder = placeholder;
  renderPickList();
  input.focus();
}

function renderPickList() {
  const pick = state.palettePick;
  if (!pick) return;
  const q = $('paletteInput').value.trim().toLowerCase();
  const shown = pick.items.filter((it) => !q || `${it.label} ${it.description || ''}`.toLowerCase().includes(q));
  pick.shown = shown;
  if (state.paletteActiveIndex >= shown.length) state.paletteActiveIndex = 0;
  const listEl = $('paletteList');
  listEl.innerHTML = shown.length
    ? shown
        .map(
          (it, i) =>
            `<button type="button" class="palette-row ${i === state.paletteActiveIndex ? 'active' : ''}" data-pick-idx="${i}"><span>${esc(it.label)}</span>${it.description ? `<span class="palette-sub">${esc(it.description)}</span>` : ''}</button>`,
        )
        .join('')
    : '<div class="sidebar-empty">No matching items.</div>';
  listEl.onclick = (e) => {
    const row = e.target.closest('[data-pick-idx]');
    if (row) choosePick(Number(row.dataset.pickIdx));
  };
}

/** Show the page's own tab next to its sidebar, so a list never sits beside an unrelated file. */
function followViewTab(view) {
  if (state.isNarrow || isSidebarOverlay() || !settingsCtrl.getSettings().followView) return;
  const key = pickTabForView(state.tabs, state.activeTabKey, view);
  if (key) {
    state.activeTabKey = key;
  } else if (view === 'services') {
    openServicesWorkbenchTab();
  } else if (view === 'vpn') {
    const { tunnels } = vpnCtrl.getState();
    const tunnel = tunnels.find((t) => t.state === 'connected');
    if (tunnel) openVpnTabInWorkbench(tunnel);
  }
}

function activateSidebarView(targetView, { toggleIfActive = false, follow = false } = {}) {
  if (targetView === 'vpn') {
    const v = vpnCtrl.getState();
    if (v.loaded && !v.supported) return;
  }
  const overlay = isSidebarOverlay();
  if (state.isNarrow && !overlay) {
    if (!toggleIfActive || state.narrowMode === 'viewer' || state.activeView !== targetView) {
      state.activeView = targetView;
      state.sidebarCollapsed = false;
      state.narrowMode = 'sidebar';
    } else if (state.tabs.length > 0) {
      state.narrowMode = 'viewer';
    }
  } else if (toggleIfActive && state.activeView === targetView && !state.sidebarCollapsed) {
    state.sidebarCollapsed = true;
    autoCollapsedForNarrow = false;
    if (state.isNarrow) {
      state.narrowMode = 'viewer';
      lastAppliedNarrowMode = 'viewer';
    }
  } else {
    state.activeView = targetView;
    state.sidebarCollapsed = false;
    autoCollapsedForNarrow = false;
    if (state.isNarrow) {
      state.narrowMode = 'sidebar';
      lastAppliedNarrowMode = 'sidebar';
    }
    if (follow) followViewTab(targetView);
  }
  renderAll();
  if (state.activeView === 'vpn' && !state.sidebarCollapsed) {
    vpnCtrl.refresh({ silent: true, ensureMenuBar: true });
  } else if (state.activeView === 'search' && !state.sidebarCollapsed && state.searchQuery.trim() && !state.searchResult && !state.searchLoading) {
    searchCtrl.run({ addHistory: false });
  } else if (state.activeView === 'git' && !state.sidebarCollapsed && state.gitGraphOpen && state.gitGraphWs && !state.gitLogByWs.has(state.gitGraphWs)) {
    loadGitLog(state.gitGraphWs);
  }
}

function openCommandPalette(initialQuery = '') {
  const activeTab = state.tabs.find((t) => t.key === state.activeTabKey) || null;
  const isTextEditorTab = Boolean(activeTab?.kind === 'file' && !activeTab.data?.binary && !activeTab.previewMode);
  const pk = activeTab?.kind === 'file' ? getPreviewKind(activeTab.relPath, activeTab.data) : null;
  const vpnState = vpnCtrl.getState();
  const primaryRepo = getGitRepoRoots()[0] || null;
  const gitWs = state.git?.isRepo ? state.workspace : primaryRepo?.workspace || '';
  const items = buildCommandPaletteItems({
    isMac: IS_MAC,
    hasWorkspaces: state.workspaces.length > 0,
    hasTabs: state.tabs.length > 0,
    isSplit: state.groups.open,
    tabCount: state.tabs.length,
    activeTab,
    canToggleSidebar: !state.isNarrow || state.tabs.length > 0,
    hasDirtyTabs: codeEditorCtrl.hasAnyDirtyTab(),
    hasGitRepo: Boolean(gitWs),
    vpnSupported: !(vpnState.loaded && !vpnState.supported),
    canSaveActiveTab: Boolean(
      activeTab &&
        ((activeTab.kind === 'file' && !activeTab.data?.binary) || activeTab.kind === 'api'),
    ),
    canRevealActiveTab: Boolean(activeTab?.workspace && activeTab?.relPath),
    canTogglePreview: Boolean(pk && !isMediaOnlyPreviewKind(pk)),
    isTextEditorTab,
    actions: {
      showView: (view) => activateSidebarView(view, { follow: true }),
      toggleSidebar: () => {
        const overlay = isSidebarOverlay();
        if (state.isNarrow && !overlay) {
          if (state.tabs.length > 0) {
            state.narrowMode = state.narrowMode === 'sidebar' ? 'viewer' : 'sidebar';
          }
        } else {
          state.sidebarCollapsed = !state.sidebarCollapsed;
          autoCollapsedForNarrow = false;
          if (state.isNarrow) {
            state.narrowMode = state.sidebarCollapsed ? 'viewer' : 'sidebar';
            lastAppliedNarrowMode = state.narrowMode;
          }
        }
        renderAll();
      },
      toggleTerminal: () => bottomPanelCtrl.toggleTerminal(),
      toggleProblems: () => bottomPanelCtrl.toggle('problems'),
      toggleOutput: () => bottomPanelCtrl.toggle('output'),
      togglePrivacy: () => togglePrivacyMode(),
      quickOpen: () => openQuickOpen(),
      newUntitledFile: () => codeEditorCtrl.openUntitledTab(),
      saveActiveTab: () => codeEditorCtrl.saveActiveTab(),
      saveAllTabs: () => codeEditorCtrl.saveAllDirtyTabs(),
      openFolder: () => openNativeFolder('replace'),
      switchFolder: () => openFolderPicker(null, 'folderPicker'),
      addFolderToWorkspace: () => openFolderPicker(null, 'folderAdder'),
      revealActiveFile: () => {
        if (activeTab?.workspace && activeTab?.relPath) {
          revealInFinder(`${activeTab.workspace}/${activeTab.relPath}`);
        }
      },
      closeActiveTab: () => activeTab && closeTab(activeTab.key),
      closeOtherTabs: () => {
        if (!activeTab) return;
        closeTabsBatch(selectTabKeysToClose(tabsInGroup(state), 'others', activeTab.key, (t) => codeEditorCtrl.isTabDirty(t)));
      },
      closeAllTabs: () => {
        closeTabsBatch(selectTabKeysToClose(state.tabs, 'all', state.activeTabKey, (t) => codeEditorCtrl.isTabDirty(t)));
      },
      toggleWordWrap: () => codeEditorCtrl.toggleWordWrap(),
      findInFile: () => codeEditorCtrl.openFindInEditor({ withReplace: false }),
      replaceInFile: () => codeEditorCtrl.openFindInEditor({ withReplace: true }),
      goToLine: () => codeEditorCtrl.openGoToLineInEditor(),
      formatDocument: () => codeEditorCtrl.runEditorAction('editor.action.formatDocument'),
      togglePreview: () => {
        if (!activeTab || !pk || isMediaOnlyPreviewKind(pk)) return;
        activeTab.previewMode = !activeTab.previewMode;
        if (activeTab.previewMode) activeTab.splitPreview = false;
        renderViewer();
        renderStatusBar();
        scheduleUiSessionSave();
      },
      toggleSplitPreview: () => {
        if (!activeTab || !pk || isMediaOnlyPreviewKind(pk)) return;
        activeTab.splitPreview = !activeTab.splitPreview;
        if (activeTab.splitPreview) activeTab.previewMode = false;
        renderViewer();
        renderStatusBar();
        scheduleUiSessionSave();
        codeEditorCtrl.relayout({ forceRedraw: true });
      },
      attachToChat: () => attachActiveTabToChat(),
      searchInFiles: (replace) => searchCtrl.focusSearch({ replace: Boolean(replace) }),
      refreshWorkspace: () => {
        refreshWorkspace({ force: false, clearGitLog: true });
      },
      openBranchPicker: () => gitWs && openBranchPicker(gitWs),
      cloneRepo: () => openCloneRepoPalette(),
      newApiRequest: () => {
        activateSidebarView('api');
        apiCtrl.openNewRequestTab();
      },
      newApiWs: () => {
        activateSidebarView('api');
        apiCtrl.openNewWsTab();
      },
      refreshDb: () => {
        activateSidebarView('db');
        dbCtrl.refresh({ silent: false });
      },
      refreshServices: () => {
        activateSidebarView('services');
        servicesCtrl.refresh({ silent: false });
      },
      runTask: async () => {
        const items = await servicesCtrl.getTaskPickItems();
        if (!items.length) {
          showToast('No tasks found in this project.');
          return;
        }
        openPickList({ placeholder: 'Select the task to run', items }, (key) => servicesCtrl.runTaskByKey(key));
      },
      startPinnedTasks: () => servicesCtrl.startAllPinned(),
      flutterHotReload: () => servicesCtrl.flutterHotReload(),
      flutterHotRestart: () => servicesCtrl.flutterHotRestart(),
      stopRunningTasks: () => servicesCtrl.stopAllRunning(),
      splitRight: () => runGroupCommand('splitRight'),
      splitDown: () => runGroupCommand('splitDown'),
      joinGroups: () => runGroupCommand('join'),
      reopenClosedTab: () => reopenClosedTab(),
      goToSymbol: () => codeEditorCtrl.runEditorAction('editor.action.quickOutline'),
      newTerminal: () => terminalCtrl.openTerminal({ kind: 'local', forceNew: true }),
      monitorTerminals: () => termMonitorCtrl.openTerminalMonitorTab(),
      openUsage: () => systemMonitor.openTab(),
      openServicesWorkbench: () => openServicesWorkbenchTab(),
      openSettings: () => settingsCtrl.openSettingsTab(),
      setTheme: (theme) => settingsCtrl.updateSetting('theme', theme),
      setLayout: (layout) => {
        if (layout === 'focus' && settingsCtrl.getSettings().sidebarMode === 'docked') {
          settingsCtrl.updateSetting('sidebarMode', 'auto');
        }
        settingsCtrl.updateSetting('workbenchLayout', layout);
      },
      setSidebarMode: (mode) => {
        if (mode === 'docked' && settingsCtrl.getSettings().workbenchLayout === 'focus') {
          settingsCtrl.updateSetting('workbenchLayout', 'compact');
        }
        settingsCtrl.updateSetting('sidebarMode', mode);
        if (mode === 'docked' && state.sidebarCollapsed) {
          state.sidebarCollapsed = false;
          renderAll();
        }
      },
      setSidebarSide: (side) => settingsCtrl.updateSetting('sidebarSide', side),
      setTerminalPosition: (pos) => settingsCtrl.updateSetting('terminalPosition', pos),
      checkUpdates: () => checkForUpdates({ force: true, silent: false }),
      reloadPlugin: () => reloadPlugin({ rebuild: true, restartServer: true }),
    },
  });

  state.paletteMode = 'commands';
  state.paletteCommands = { items, shown: [] };
  state.paletteActiveIndex = 0;
  showPaletteBackdrop();
  const input = $('paletteInput');
  input.value = initialQuery;
  input.placeholder = 'Type a command…';
  renderCommandPaletteList();
  input.focus();
}

function renderCommandPaletteList() {
  const cmdState = state.paletteCommands;
  if (!cmdState) return;
  const shown = filterCommandItems(cmdState.items, $('paletteInput').value);
  cmdState.shown = shown;
  if (state.paletteActiveIndex >= shown.length) state.paletteActiveIndex = 0;
  const listEl = $('paletteList');
  listEl.innerHTML = shown.length
    ? shown
        .map(
          (it, i) =>
            `<button type="button" class="palette-row ${i === state.paletteActiveIndex ? 'active' : ''}" data-cmd-idx="${i}"><span><span class="status-muted">${esc(it.category)}:</span> ${esc(it.label)}</span>${it.shortcut ? `<span class="palette-sub">${esc(it.shortcut)}</span>` : ''}</button>`,
        )
        .join('')
    : '<div class="sidebar-empty">No matching commands.</div>';
  listEl.querySelector('.palette-row.active')?.scrollIntoView({ block: 'nearest' });
  listEl.onclick = (e) => {
    const row = e.target.closest('[data-cmd-idx]');
    if (row) chooseCommandPaletteItem(Number(row.dataset.cmdIdx));
  };
}

function chooseCommandPaletteItem(idx) {
  const cmd = state.paletteCommands?.shown?.[idx];
  if (!cmd) return;
  closePalette();
  state.paletteCommands = null;
  cmd.run?.();
}

function choosePick(idx) {
  const pick = state.palettePick;
  const it = pick?.shown?.[idx];
  if (!it) return;
  closePalette();
  state.palettePick = null;
  pick.onPick(it.value);
}

/** Generic input box (VS Code showInputBox): onSubmit(value). */
function openPromptText({ title = '', placeholder = '', value = '', allowEmpty = false }, onSubmit) {
  state.paletteMode = 'prompt';
  state.palettePrompt = { onSubmit, allowEmpty };
  showPaletteBackdrop();
  const input = $('paletteInput');
  input.value = value;
  input.placeholder = placeholder;
  $('paletteList').innerHTML = `<div class="sidebar-empty" style="text-align:left;padding:8px 12px">${esc(title)} — press Enter to confirm or Escape to cancel</div>`;
  input.focus();
  input.select();
}

async function openQuickOpen() {
  if (!state.workspaces.length) return;
  state.paletteMode = 'quickOpen';
  state.paletteActiveIndex = 0;
  showPaletteBackdrop();
  const input = $('paletteInput');
  input.value = '';
  input.placeholder = 'Search files by name (type > for commands)…';
  $('paletteList').innerHTML = '<div class="sidebar-empty">Indexing project files…</div>';
  input.focus();

  if (!state.quickFilesCache) {
    try {
      const res = await callTool('sidekick_quick_files', {
        workspace: state.workspace,
        workspaces: state.workspaces,
      });
      state.quickFilesCache = res.files || [];
      state.quickFilesTruncated = Boolean(res.truncated);
    } catch (err) {
      $('paletteList').innerHTML = `<div class="sidebar-empty">${esc(err.message)}</div>`;
      return;
    }
  }
  renderQuickOpenList();
}

function renderQuickOpenList() {
  const raw = $('paletteInput').value;
  if (raw.trimStart().startsWith('>')) {
    openCommandPalette(raw.replace(/^\s*>+/, ''));
    return;
  }
  const q = raw.trim().toLowerCase();
  const files = state.quickFilesCache || [];
  const filtered = q
    ? files.filter((f) => f.relPath.toLowerCase().includes(q) || (f.dir && f.dir.toLowerCase().includes(q))).slice(0, 60)
    : files.slice(0, 60);

  if (state.paletteActiveIndex >= filtered.length) state.paletteActiveIndex = 0;

  const listEl = $('paletteList');
  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="sidebar-empty">No matching files.</div>';
    return;
  }

  const truncNote = state.quickFilesTruncated
    ? '<div class="palette-section-label">Showing first 1,500 indexed files</div>'
    : '';

  listEl.innerHTML =
    truncNote +
    filtered
      .map(
        (f, idx) => `
      <button type="button" class="palette-row ${idx === state.paletteActiveIndex ? 'active' : ''}" data-qfile="${esc(f.relPath)}" data-qws="${esc(f.workspace || state.workspace)}">
        <span class="tree-icon">${fileIconSvg(f.name, f.ext)}</span>
        <span>${esc(f.name)}</span>
        <span class="palette-sub">${esc(f.dir)}</span>
      </button>`,
      )
      .join('');

  listEl.querySelector('.palette-row.active')?.scrollIntoView({ block: 'nearest' });

  listEl.onclick = (e) => {
    const row = e.target.closest('[data-qfile]');
    if (!row) return;
    closePalette();
    openFileTab(row.dataset.qfile, null, row.dataset.qws);
  };
}

async function openFolderPicker(browsePath = null, mode = 'folderPicker') {
  state.paletteMode = mode;
  state.paletteActiveIndex = 0;
  showPaletteBackdrop();
  const parentOfCurrent =
    state.workspace && state.workspace !== '/'
      ? state.workspace.replace(/\/[^/]+\/?$/, '') || '/'
      : state.workspace;
  const targetBrowse =
    browsePath || (mode === 'folderAdder' ? parentOfCurrent : state.workspace) || '';
  const input = $('paletteInput');
  input.value = '';
  input.placeholder =
    mode === 'folderAdder'
      ? `Filter folders in ${targetBrowse || 'disk'} or paste path to ADD…`
      : mode === 'cloneDest'
        ? `Choose destination folder to clone into…`
        : `Filter folders in ${targetBrowse || 'disk'} or paste path to OPEN…`;
  $('paletteList').innerHTML = '<div class="sidebar-empty">Loading folders…</div>';
  input.focus();

  try {
    state.paletteBrowse = await callTool('sidekick_browse_fs', {
      path: targetBrowse || undefined,
    });
    renderFolderPickerList();
  } catch (err) {
    $('paletteList').innerHTML = `<div class="sidebar-empty">${esc(err.message)}</div>`;
  }
}

function renderFolderPickerList() {
  const listEl = $('paletteList');
  const b = state.paletteBrowse;
  const isAdder = state.paletteMode === 'folderAdder';
  const isCloneDest = state.paletteMode === 'cloneDest';
  const actionVerb = isCloneDest
    ? 'Clone into folder'
    : isAdder
      ? 'Add folder to workspace'
      : 'Open folder';
  const chipLabel = isCloneDest ? 'Select' : isAdder ? '+ Add' : 'Open';
  const rawQ = ($('paletteInput')?.value || '').trim();
  const isPathInput = rawQ.startsWith('/') || rawQ.startsWith('~');
  const q = isPathInput ? '' : rawQ.toLowerCase();
  const parts = [];

  if (!q && !isPathInput && !isCloneDest) {
    parts.push(`
      <button type="button" class="palette-row" data-open-native-picker="1">
        <span class="tree-icon">${ICONS.folderSwitch}</span>
        <span>${IS_MAC ? 'Choose Folder in Finder…' : 'Choose Folder…'}</span>
        <span class="palette-sub">Native OS dialog</span>
      </button>
    `);
  }

  if (isPathInput) {
    parts.push(`
      <button type="button" class="palette-row active" data-select-ws="${esc(rawQ)}">
        <span class="tree-icon">${isAdder ? ICONS.folderAdd : ICONS.folderOpen}</span>
        <span>${esc(actionVerb)}</span>
        <span class="palette-sub">${esc(rawQ)}</span>
      </button>
    `);
  } else if (b?.current && (!isAdder || !state.workspaces.includes(b.current))) {
    parts.push(`
      <button type="button" class="palette-row ${!q ? 'active' : ''}" data-select-ws="${esc(b.current)}">
        <span class="tree-icon">${isAdder ? ICONS.folderAdd : ICONS.folderOpen}</span>
        <span>${esc(actionVerb)}: <strong>${esc(b.current.split('/').pop() || b.current)}</strong></span>
        <span class="palette-sub">${esc(b.current)}</span>
      </button>
    `);
  }

  if (b) {
    const filteredDirs = (b.dirs || []).filter(
      (d) => !q || d.name.toLowerCase().includes(q) || d.path.toLowerCase().includes(q),
    );
    parts.push(`<div class="palette-section-label">Browse: ${esc(b.current)}</div>`);
    if (b.parent && !q) {
      parts.push(`
        <button type="button" class="palette-row" data-browse-dir="${esc(b.parent)}" title="Go to parent directory (${esc(b.parent)})">
          <span class="tree-icon">${ICONS.folderClosed}</span>
          <span>.. (parent folder)</span>
          <span class="palette-sub">${esc(b.parent)}</span>
        </button>
      `);
    }
    for (const d of filteredDirs) {
      const alreadyAdded = state.workspaces.includes(d.path);
      parts.push(`
        <button type="button" class="palette-row" data-browse-dir="${esc(d.path)}" title="Click to browse inside ${esc(d.name)}, or click '${chipLabel}' to select">
          <span class="tree-icon">${ICONS.folderClosed}</span>
          <span>${esc(d.name)}</span>
          <span class="palette-sub">${d.isGit ? 'git repo' : ''}${alreadyAdded ? ' · active' : ''}</span>
          ${
            isAdder && alreadyAdded
              ? ''
              : `<span class="palette-row-action" data-pick-dir="${esc(d.path)}" title="${esc(actionVerb)}: ${esc(d.path)}">${esc(chipLabel)}</span>`
          }
        </button>
      `);
    }
  }

  const filteredRoots = state.clientRoots.filter(
    (r) => (!q || r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q)) && (!isAdder || !state.workspaces.includes(r.path)),
  );
  if (filteredRoots.length > 0) {
    parts.push('<div class="palette-section-label">Active Roots</div>');
    for (const r of filteredRoots) {
      parts.push(`
        <button type="button" class="palette-row" data-select-ws="${esc(r.path)}">
          <span class="tree-icon">${ICONS.folderClosed}</span>
          <span>${esc(r.name)}</span>
          <span class="palette-sub">${esc(r.path)}</span>
        </button>
      `);
    }
  }

  const filteredRecent = state.recentWorkspaces.filter(
    (r) => (!q || r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q)) && (!isAdder || !state.workspaces.includes(r.path)),
  );
  if (filteredRecent.length > 0) {
    parts.push('<div class="palette-section-label">Recent Projects</div>');
    for (const r of filteredRecent) {
      parts.push(`
        <button type="button" class="palette-row" data-select-ws="${esc(r.path)}">
          <span class="tree-icon">${ICONS.folderClosed}</span>
          <span>${esc(r.name)}</span>
          <span class="palette-sub">${esc(r.path)}</span>
        </button>
      `);
    }
  }

  if (parts.length === 0) {
    listEl.innerHTML = '<div class="sidebar-empty">No matching folders.</div>';
    return;
  }

  listEl.innerHTML = parts.join('');
  listEl.onclick = (e) => {
    if (e.target.closest('[data-open-native-picker]')) {
      closePalette();
      openNativeFolder(isAdder ? 'add' : 'replace');
      return;
    }
    const pickChip = e.target.closest('[data-pick-dir]');
    if (pickChip) {
      e.stopPropagation();
      if (isCloneDest) {
        closePalette();
        runCloneRepository(pendingCloneUrl, pickChip.dataset.pickDir);
      } else {
        modifyWorkspaceRoots(pickChip.dataset.pickDir, isAdder ? 'add' : 'replace');
      }
      return;
    }
    const pick = e.target.closest('[data-select-ws]');
    if (pick) {
      if (isCloneDest) {
        closePalette();
        runCloneRepository(pendingCloneUrl, pick.dataset.selectWs);
      } else {
        modifyWorkspaceRoots(pick.dataset.selectWs, isAdder ? 'add' : 'replace');
      }
      return;
    }
    const browse = e.target.closest('[data-browse-dir]');
    if (browse) {
      openFolderPicker(browse.dataset.browseDir, state.paletteMode);
    }
  };
}

async function openBranchPicker(ws = null) {
  const targetWs = ws || state.workspace;
  if (!targetWs) return;
  state.paletteMode = 'branchPicker';
  state.paletteBranchWs = targetWs;
  state.paletteBranches = null;
  state.paletteActiveIndex = 0;
  showPaletteBackdrop();
  const input = $('paletteInput');
  input.value = '';
  input.placeholder = 'Select a branch to checkout, or type a new branch name…';
  $('paletteList').innerHTML = '<div class="sidebar-empty">Loading branches…</div>';
  input.focus();

  try {
    state.paletteBranches = await callTool('sidekick_git_info', {
      workspace: targetWs,
      kind: 'branches',
    });
    renderBranchPickerList();
  } catch (err) {
    $('paletteList').innerHTML = `<div class="sidebar-empty">${esc(err.message)}</div>`;
  }
}

function renderBranchPickerList() {
  const listEl = $('paletteList');
  const b = state.paletteBranches;
  if (!b) return;
  const rawQ = $('paletteInput').value.trim();
  const q = rawQ.toLowerCase();

  const local = (b.local || []).filter((x) => !q || x.name.toLowerCase().includes(q));
  const remote = (b.remote || []).filter((x) => !q || x.name.toLowerCase().includes(q));
  const exactExists =
    rawQ && [...(b.local || []), ...(b.remote || [])].some((x) => x.name === rawQ);

  const parts = [];
  if (rawQ && !exactExists && !rawQ.includes(' ')) {
    parts.push(`
      <button type="button" class="palette-row active" data-create-branch="${esc(rawQ)}">
        <span class="tree-icon">${ICONS.plus}</span>
        <span>Create new branch: <strong>${esc(rawQ)}</strong></span>
        <span class="palette-sub">git checkout -b</span>
      </button>
    `);
  }

  if (local.length > 0) {
    parts.push('<div class="palette-section-label">Local Branches</div>');
    for (const br of local) {
      parts.push(`
        <button type="button" class="palette-row" data-checkout-branch="${esc(br.name)}">
          <span class="tree-icon">${br.current ? ICONS.check : ICONS.branch}</span>
          <span>${esc(br.name)}</span>
          <span class="palette-sub">${esc(br.hash)}${br.subject ? ` · ${esc(br.subject)}` : ''}</span>
        </button>
      `);
    }
  }

  if (remote.length > 0) {
    parts.push('<div class="palette-section-label">Remote Branches</div>');
    for (const br of remote.slice(0, 30)) {
      parts.push(`
        <button type="button" class="palette-row" data-checkout-branch="${esc(br.name)}">
          <span class="tree-icon">${ICONS.branch}</span>
          <span>${esc(br.name)}</span>
          <span class="palette-sub">${esc(br.hash)}</span>
        </button>
      `);
    }
  }

  if (parts.length === 0) {
    listEl.innerHTML = '<div class="sidebar-empty">No matching branches.</div>';
    return;
  }

  listEl.innerHTML = parts.join('');
  listEl.onclick = async (e) => {
    const createBtn = e.target.closest('[data-create-branch]');
    if (createBtn) {
      const name = createBtn.dataset.createBranch;
      closePalette();
      await runGitAction(
        state.paletteBranchWs,
        { action: 'create_branch', branch: name },
        { reloadLog: true },
      );
      return;
    }
    const checkoutBtn = e.target.closest('[data-checkout-branch]');
    if (checkoutBtn) {
      const name = checkoutBtn.dataset.checkoutBranch;
      closePalette();
      await runGitAction(
        state.paletteBranchWs,
        { action: 'checkout', branch: name },
        { reloadLog: true },
      );
    }
  };
}

// ---- Wire Events ----
function wireEvents() {
  document.addEventListener('click', () => closeContextMenu(), { signal: windowAbort.signal });
  window.addEventListener('blur', () => closeContextMenu(), { signal: windowAbort.signal });

  document.querySelectorAll('.activity-btn[data-view]').forEach((btn) => {
    btn.onclick = () => activateSidebarView(btn.dataset.view, { toggleIfActive: true, follow: true });
  });

  terminalCtrl.mount();
  bottomPanelCtrl.mount();
  dragContextCtrl.mount();

  $('statusTerminal').onclick = async () => {
    await bottomPanelCtrl.toggleTerminal();
  };

  $('statusVpn').onclick = () => {
    const v = vpnCtrl.getState();
    if (!v.primary || v.primary.engine === 'needs_conf') {
      state.activeView = 'vpn';
      state.sidebarCollapsed = false;
      if (state.isNarrow) state.narrowMode = 'sidebar';
      renderAll();
      return;
    }
    vpnCtrl.toggleTunnel(v.primary.id, 'toggle');
  };

  $('statusVpn').oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const v = vpnCtrl.getState();
    const items = v.tunnels.map((t) => ({
      label: `${t.state === 'connected' ? 'Deactivate' : 'Activate'} ${t.name}`,
      hint: t.status,
      onClick: () => vpnCtrl.toggleTunnel(t.id, 'toggle'),
    }));
    if (items.length > 0) items.push({ sep: true });
    items.push({
      label: 'Manage VPN Profiles...',
      onClick: () => {
        state.activeView = 'vpn';
        state.sidebarCollapsed = false;
        if (state.isNarrow) state.narrowMode = 'sidebar';
        renderAll();
      },
    });
    if (v.menuBar?.supported) {
      items.push({
        label: v.menuBar.visible ? 'Hide macOS Menu Bar VPN Icon' : 'Show macOS Menu Bar VPN Icon',
        onClick: () => vpnCtrl.toggleMenuBarIcon(),
      });
    }
    items.push({
      label: 'Refresh VPN Status',
      onClick: () => vpnCtrl.refresh({ silent: false, ensureMenuBar: true }),
    });
    openContextMenu($('statusVpn'), items);
  };

  if ($('btnReloadPlugin')) {
    $('btnReloadPlugin').onclick = () => reloadPlugin({ rebuild: true, restartServer: true });
    $('btnReloadPlugin').oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const items = [
        {
          label: 'Reload & Rebuild Plugin',
          hint: '⌥⇧⌘R',
          onClick: () => reloadPlugin({ rebuild: true, restartServer: true }),
        },
        {
          label: 'Refresh Workspace Only',
          hint: '⇧⌘R',
          onClick: () => {
            state.gitLogByWs.clear();
            refreshWorkspace();
          },
        },
      ];
      if (state.workspaces.length > 0) {
        items.push({
          label: 'Close Folder (Reset)',
          onClick: () => closeWorkspace(),
        });
      }
      if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
        items.push({ sep: true });
        items.push({
          label: 'Hard Reload View Frame',
          onClick: () => {
            saveReloadHint({
              workspaces: state.userPinned || state.isGlobalView ? state.workspaces : [],
              openSettings: state.activeTabKey === 'settings',
            });
            window.location.reload();
          },
        });
      }
      openContextMenu($('btnReloadPlugin'), items);
    };
  }

  $('btnSwitchFolder').onclick = () => openNativeFolder('replace');
  $('btnSwitchFolder').oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const items = [
      { label: IS_MAC ? 'Open Folder in Finder…' : 'Open Folder…', hint: IS_MAC ? '⌘O' : 'Ctrl+O', onClick: () => openNativeFolder('replace') },
      { label: 'Switch Recent / Browse…', onClick: () => openFolderPicker(null, 'folderPicker') },
      { label: 'Clone Repository…', onClick: () => openCloneRepoPalette() },
    ];
    if (state.workspaces.length > 0) {
      items.push({ sep: true });
      items.push({ label: 'Close Folder', onClick: () => closeWorkspace() });
    }
    openContextMenu($('btnSwitchFolder'), items);
  };
  if ($('btnSettings')) {
    $('btnSettings').onclick = () => settingsCtrl.openSettingsTab();
  }
  if ($('btnQuickOpenTop')) {
    $('btnQuickOpenTop').onclick = () => openQuickOpen();
  }
  if ($('focusBackdrop')) {
    $('focusBackdrop').onclick = () => {
      if (isSidebarOverlay() && !state.sidebarCollapsed) {
        state.sidebarCollapsed = true;
        autoCollapsedForNarrow = false;
        if (state.isNarrow) {
          state.narrowMode = 'viewer';
          lastAppliedNarrowMode = 'viewer';
        }
        renderAll();
      }
    };
  }
  if ($('btnLayoutSwitch')) {
    const order = WORKBENCH_LAYOUT_CHOICES.map((x) => x.value);
    $('btnLayoutSwitch').onclick = () => {
      const cur = settingsCtrl.getSettings().workbenchLayout || 'classic';
      const next = order[(order.indexOf(cur) + 1) % order.length];
      if (next === 'focus' && settingsCtrl.getSettings().sidebarMode === 'docked') {
        settingsCtrl.updateSetting('sidebarMode', 'auto');
      }
      settingsCtrl.updateSetting('workbenchLayout', next);
      const label = WORKBENCH_LAYOUT_CHOICES.find((x) => x.value === next)?.label || next;
      showToast(`Layout: ${label}`);
    };
    $('btnLayoutSwitch').oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const s = settingsCtrl.getSettings();
      const items = WORKBENCH_LAYOUT_CHOICES.map((opt) => ({
        label: `${s.workbenchLayout === opt.value ? '✓ ' : '   '}${opt.label}`,
        onClick: () => {
          if (opt.value === 'focus' && s.sidebarMode === 'docked') {
            settingsCtrl.updateSetting('sidebarMode', 'auto');
          }
          settingsCtrl.updateSetting('workbenchLayout', opt.value);
        },
      }));
      items.push({ sep: true });
      for (const m of SIDEBAR_MODE_CHOICES) {
        items.push({
          label: `${(s.sidebarMode || 'auto') === m.value ? '✓ ' : '   '}Sidebar: ${m.label}`,
          onClick: () => {
            if (m.value === 'docked' && s.workbenchLayout === 'focus') {
              settingsCtrl.updateSetting('workbenchLayout', 'compact');
            }
            settingsCtrl.updateSetting('sidebarMode', m.value);
            if (m.value === 'docked' && state.sidebarCollapsed) {
              state.sidebarCollapsed = false;
              renderAll();
            }
          },
        });
      }
      items.push({ sep: true });
      items.push({
        label: s.sidebarSide === 'left' ? 'Move Sidebar to Right' : 'Move Sidebar to Left',
        onClick: () => settingsCtrl.updateSetting('sidebarSide', s.sidebarSide === 'left' ? 'right' : 'left'),
      });
      items.push({
        label: s.terminalPosition === 'right' ? 'Dock Terminal at Bottom' : 'Dock Terminal on Right',
        onClick: () => settingsCtrl.updateSetting('terminalPosition', s.terminalPosition === 'right' ? 'bottom' : 'right'),
      });
      openContextMenu($('btnLayoutSwitch'), items);
    };
  }
  if ($('statusUpdate')) {
    $('statusUpdate').onclick = () => updatePlugin();
  }
  if ($('statusPrivacy')) {
    $('statusPrivacy').onclick = () => togglePrivacyMode();
  }
  if ($('statusSys')) {
    $('statusSys').onclick = () => systemMonitor.openTab();
  }
  $('statusRefresh').onclick = () => {
    refreshWorkspace({ force: false, clearGitLog: true });
  };
  $('statusGit').onclick = () => {
    const primaryRepo = getGitRepoRoots()[0] || null;
    if (state.git?.isRepo || primaryRepo?.git?.isRepo) {
      openBranchPicker(state.git?.isRepo ? state.workspace : primaryRepo.workspace);
    } else {
      state.activeView = 'git';
      state.sidebarCollapsed = false;
      if (state.isNarrow) state.narrowMode = 'sidebar';
      renderAll();
    }
  };
  $('statusChanges').onclick = () => {
    state.activeView = 'git';
    state.sidebarCollapsed = false;
    if (state.isNarrow) state.narrowMode = 'sidebar';
    renderAll();
  };

  wireSashDrag($('resizeSash'), {
    move: (e) => {
      const side = document.documentElement.dataset.sidebarSide || 'right';
      const isOverlay = document.documentElement.dataset.sidebarOverlay === '1';
      const wbRect = $('workbenchContent')?.getBoundingClientRect();
      const rawWidth = wbRect
        ? side === 'left'
          ? e.clientX - wbRect.left
          : wbRect.right - e.clientX
        : window.innerWidth - e.clientX;
      const minW = state.isNarrow && isOverlay ? 180 : 200;
      const maxW = isOverlay
        ? Math.max(minW, Math.min(560, Math.floor((wbRect?.width || window.innerWidth) - 24)))
        : 560;
      const nextWidth = Math.max(minW, Math.min(maxW, Math.round(rawWidth)));
      state.sidebarWidth = nextWidth;
      document.documentElement.style.setProperty('--sk-overlay-sidebar-w', `${nextWidth}px`);
      if (!isOverlay && !state.isNarrow) {
        $('sidebar').style.width = `${nextWidth}px`;
      }
      document.querySelectorAll('.scm-msg-input').forEach(autoGrowTextarea);
    },
    end: () => scheduleUiSessionSave(),
  });

  $('paletteClose').onclick = closePalette;
  $('paletteBackdrop').onclick = (e) => {
    if (e.target === $('paletteBackdrop')) closePalette();
  };
  $('paletteBackdrop').onkeydown = (e) => {
    if (e.key === 'Tab') {
      trapDialogTab($('paletteBackdrop').querySelector('.palette-box'), e);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
    }
  };
  $('paletteInput').oninput = () => {
    if (state.paletteMode === 'commands') {
      state.paletteActiveIndex = 0;
      renderCommandPaletteList();
    } else if (state.paletteMode === 'pick') {
      state.paletteActiveIndex = 0;
      renderPickList();
    } else if (state.paletteMode === 'quickOpen') {
      state.paletteActiveIndex = 0;
      renderQuickOpenList();
    } else if (state.paletteMode === 'branchPicker') {
      renderBranchPickerList();
    } else if (state.paletteMode === 'cloneRepo') {
      renderCloneRepoList();
    } else if (
      state.paletteMode === 'folderPicker' ||
      state.paletteMode === 'folderAdder' ||
      state.paletteMode === 'cloneDest'
    ) {
      renderFolderPickerList();
    }
  };
  $('paletteInput').onkeydown = async (e) => {
    if (e.key === 'Escape') {
      closePalette();
      return;
    }
    if (state.paletteMode === 'commands') {
      const n = state.paletteCommands?.shown?.length || 0;
      if (e.key === 'ArrowDown' && n) {
        e.preventDefault();
        state.paletteActiveIndex = (state.paletteActiveIndex + 1) % n;
        renderCommandPaletteList();
      } else if (e.key === 'ArrowUp' && n) {
        e.preventDefault();
        state.paletteActiveIndex = (state.paletteActiveIndex - 1 + n) % n;
        renderCommandPaletteList();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        chooseCommandPaletteItem(state.paletteActiveIndex);
      }
      return;
    }
    if (state.paletteMode === 'pick') {
      const n = state.palettePick?.shown?.length || 0;
      if (e.key === 'ArrowDown' && n) {
        e.preventDefault();
        state.paletteActiveIndex = (state.paletteActiveIndex + 1) % n;
        renderPickList();
      } else if (e.key === 'ArrowUp' && n) {
        e.preventDefault();
        state.paletteActiveIndex = (state.paletteActiveIndex - 1 + n) % n;
        renderPickList();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        choosePick(state.paletteActiveIndex);
      }
      return;
    }
    if (state.paletteMode === 'prompt' && e.key === 'Enter') {
      e.preventDefault();
      const p = state.palettePrompt;
      const val = $('paletteInput').value.trim();
      if (!val && !p?.allowEmpty) return;
      closePalette();
      state.palettePrompt = null;
      p?.onSubmit(val);
      return;
    }
    if (state.paletteMode === 'cloneRepo' && e.key === 'Enter') {
      e.preventDefault();
      const rawUrl = $('paletteInput').value.trim();
      if (rawUrl) startCloneFlow(rawUrl);
      return;
    }
    if (
      (state.paletteMode === 'folderPicker' ||
        state.paletteMode === 'folderAdder' ||
        state.paletteMode === 'cloneDest') &&
      e.key === 'Enter'
    ) {
      e.preventDefault();
      const rawVal = $('paletteInput').value.trim();
      const isCloneDest = state.paletteMode === 'cloneDest';
      const mode = state.paletteMode === 'folderAdder' ? 'add' : 'replace';
      const applyTarget = (target) => {
        if (isCloneDest) {
          closePalette();
          runCloneRepository(pendingCloneUrl, target);
        } else {
          modifyWorkspaceRoots(target, mode);
        }
      };
      if (rawVal.startsWith('/') || rawVal.startsWith('~')) {
        applyTarget(rawVal);
        return;
      }
      const firstPick = $('paletteList').querySelector('[data-pick-dir], [data-select-ws]');
      if (firstPick) {
        const target = firstPick.dataset.pickDir || firstPick.dataset.selectWs;
        if (target) applyTarget(target);
      } else if (state.paletteBrowse?.current) {
        applyTarget(state.paletteBrowse.current);
      }
      return;
    }
    if (state.paletteMode === 'branchPicker' && e.key === 'Enter') {
      e.preventDefault();
      const firstAction = $('paletteList').querySelector('[data-create-branch], [data-checkout-branch]');
      if (firstAction) firstAction.click();
      return;
    }
    if (state.paletteMode === 'quickOpen') {
      const rows = [...$('paletteList').querySelectorAll('.palette-row[data-qfile]')];
      if (e.key === 'ArrowDown' && rows.length) {
        e.preventDefault();
        state.paletteActiveIndex = (state.paletteActiveIndex + 1) % rows.length;
        renderQuickOpenList();
      } else if (e.key === 'ArrowUp' && rows.length) {
        e.preventDefault();
        state.paletteActiveIndex = (state.paletteActiveIndex - 1 + rows.length) % rows.length;
        renderQuickOpenList();
      } else if (e.key === 'Enter' && rows.length) {
        e.preventDefault();
        const target = rows[state.paletteActiveIndex];
        if (target?.dataset.qfile) {
          closePalette();
          openFileTab(target.dataset.qfile, null, target.dataset.qws);
        }
      }
    }
  };

  const emptyEl = $('emptyState');
  if (emptyEl) {
    emptyEl.ondblclick = (e) => {
      if (e.target.closest('button, a, input, .empty-no-folder')) return;
      codeEditorCtrl.openUntitledTab();
    };
    // The dots behind the card light up around the pointer (see .empty-state)
    emptyEl.onpointermove = (e) => {
      const box = emptyEl.getBoundingClientRect();
      emptyEl.style.setProperty('--sk-spot-x', `${Math.round(e.clientX - box.left)}px`);
      emptyEl.style.setProperty('--sk-spot-y', `${Math.round(e.clientY - box.top)}px`);
    };
  }

  window.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    const inTerminal = Boolean(
      e.target?.closest?.('#terminalDrawer, .ssh-term-host') ||
        document.activeElement?.closest?.('#terminalDrawer, .ssh-term-host'),
    );
    if (isCommandPaletteShortcut(e, { inTerminal })) {
      e.preventDefault();
      e.stopPropagation();
      if (state.paletteMode === 'commands') closePalette();
      else openCommandPalette();
      return;
    }
    // Terminal Find (Cmd+F on macOS, Ctrl+F on Windows/Linux)
    if (isTerminalFindShortcut(e, IS_MAC)) {
      const inDrawer = Boolean(
        terminalCtrl.isOpen() &&
          (e.target?.closest?.('#terminalDrawer') || document.activeElement?.closest?.('#terminalDrawer')),
      );
      if (inDrawer) {
        e.preventDefault();
        terminalCtrl.openFind();
        return;
      }
      const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
      if (activeTab?.kind === 'ssh' && !e.target?.closest?.('#sidebar')) {
        e.preventDefault();
        sshTabCtrl.openFind();
        return;
      }
    }
    // Toggle Word Wrap (Option+Z on macOS, Alt+Z on Windows/Linux)
    if (e.altKey && !mod && !e.shiftKey && (key === 'z' || e.code === 'KeyZ')) {
      const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
      if (activeTab?.kind === 'file' && !activeTab.data?.binary && !activeTab.previewMode) {
        e.preventDefault();
        codeEditorCtrl.toggleWordWrap();
        return;
      }
    }
    // Ctrl+Tab / Ctrl+Shift+Tab: recently used editors
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab' && !inTerminal) {
      e.preventDefault();
      cycleTabs(e.shiftKey ? -1 : 1);
      return;
    }
    // Split editor (⌘\ right, ⌥⌘\ down); the terminal keeps ⌘\ for its own split
    if (mod && !e.shiftKey && !inTerminal && (e.code === 'Backslash' || key === '\\')) {
      e.preventDefault();
      runGroupCommand(e.altKey ? 'splitDown' : 'splitRight');
      return;
    }
    if (mod && !e.shiftKey && !e.altKey && !inTerminal && (key === '1' || key === '2')) {
      e.preventDefault();
      runGroupCommand(key === '2' ? 'focusSecond' : 'focusFirst');
      return;
    }
    if (mod && e.shiftKey && !e.altKey && key === 't') {
      e.preventDefault();
      reopenClosedTab();
      return;
    }
    if (mod && e.shiftKey && !e.altKey && key === 'o') {
      e.preventDefault();
      codeEditorCtrl.runEditorAction('editor.action.quickOutline');
      return;
    }
    // New Untitled File (Option+Cmd+N on macOS, Alt+Ctrl+N on Windows/Linux)
    if (mod && e.altKey && !e.shiftKey && (key === 'n' || e.code === 'KeyN')) {
      e.preventDefault();
      codeEditorCtrl.openUntitledTab();
      return;
    }
    if (mod && !e.shiftKey && (key === 's' || (e.altKey && e.code === 'KeyS'))) {
      e.preventDefault();
      if (e.altKey) codeEditorCtrl.saveAllDirtyTabs();
      else codeEditorCtrl.saveActiveTab();
      return;
    }
    if (e.key === 'F2' && state.activeView === 'explorer' && state.selectedTreeKey && e.target?.closest?.('#sidebar')) {
      const [ws, relPath] = state.selectedTreeKey.split('::');
      if (ws && relPath) {
        e.preventDefault();
        explorerCtrl.startRename(ws, relPath);
        return;
      }
    }
    if (mod && !e.shiftKey && !e.altKey && key === ',') {
      e.preventDefault();
      settingsCtrl.openSettingsTab();
    } else if (mod && e.altKey && !e.shiftKey && (key === 'p' || e.code === 'KeyP')) {
      e.preventDefault();
      togglePrivacyMode();
    } else if (mod && !e.shiftKey && !e.altKey && key === 'p') {
      e.preventDefault();
      openQuickOpen();
    } else if (mod && !e.shiftKey && !e.altKey && key === 'o') {
      e.preventDefault();
      openNativeFolder('replace');
    } else if ((e.ctrlKey || e.altKey) && !e.shiftKey && key === 'w') {
      if (state.activeTabKey) {
        e.preventDefault();
        closeTab(state.activeTabKey);
      }
    } else if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && key === 'w') {
      if (state.tabs.length > 0) {
        e.preventDefault();
        closeTabsBatch(
          selectTabKeysToClose(state.tabs, 'all', state.activeTabKey, (t) =>
            codeEditorCtrl.isTabDirty(t),
          ),
        );
      }
    } else if (mod && e.altKey && !e.shiftKey && key === 't') {
      if (state.activeTabKey) {
        e.preventDefault();
        closeTabsBatch(
          selectTabKeysToClose(tabsInGroup(state), 'others', state.activeTabKey, (t) =>
            codeEditorCtrl.isTabDirty(t),
          ),
        );
      }
    } else if (mod && e.shiftKey && e.altKey && (key === 'r' || e.code === 'KeyR')) {
      e.preventDefault();
      reloadPlugin({ rebuild: true, restartServer: true });
    } else if (mod && e.shiftKey && !e.altKey && key === 'r') {
      e.preventDefault();
      refreshWorkspace({ force: false });
    } else if (mod && e.altKey && (key === 'c' || e.code === 'KeyC')) {
      const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
      const selParts = state.selectedTreeKey ? state.selectedTreeKey.split('::') : null;
      const ws = selParts?.[0] || activeTab?.workspace || state.workspace;
      const rel = selParts?.[1] ?? activeTab?.relPath ?? '';
      if (ws && rel) {
        e.preventDefault();
        copyTextToClipboard(
          e.shiftKey ? rel : `${ws}/${rel}`,
          e.shiftKey ? 'Copied relative path' : 'Copied path',
        );
      }
    } else if (mod && e.altKey && !e.shiftKey && (key === 'r' || e.code === 'KeyR')) {
      const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
      const selParts = state.selectedTreeKey ? state.selectedTreeKey.split('::') : null;
      const ws = selParts?.[0] || activeTab?.workspace || state.workspace;
      const rel = selParts?.[1] ?? activeTab?.relPath ?? '';
      if (ws) {
        e.preventDefault();
        revealInFinder(rel ? `${ws}/${rel}` : ws);
      }
    } else if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Enter' && state.selectedTreeKey) {
      const [ws, rel] = state.selectedTreeKey.split('::');
      if (ws && rel) {
        e.preventDefault();
        openFileTab(rel, null, ws).then(() => {
          if (state.canToggleAuxPane) openInNativeTab(toFileUri(`${ws}/${rel}`));
        });
      }
    } else if (mod && e.shiftKey && !e.altKey && key === 'a') {
      if (state.activeTabKey) {
        e.preventDefault();
        attachActiveTabToChat();
      }
    } else if (mod && e.shiftKey && key === 'f') {
      e.preventDefault();
      searchCtrl.focusSearch();
    } else if (mod && e.shiftKey && key === 'h') {
      e.preventDefault();
      searchCtrl.focusSearch({ replace: true });
    } else if (e.key === 'F5' && e.altKey && !mod) {
      // Go to next / previous change (VS Code ⌥F5 / ⇧⌥F5), in the diff editor or the code editor
      const t = state.tabs.find((x) => x.key === state.activeTabKey);
      if ((t?.kind === 'diff' || t?.kind === 'compare') && t.data?.model) {
        e.preventDefault();
        diffView.navigate(t, $('viewerBody'), e.shiftKey ? -1 : 1);
      } else if (editorGit.navigateChange(e.shiftKey ? -1 : 1)) e.preventDefault();
    } else if (e.key === 'F4' && !mod && !e.altKey && searchCtrl.hasResults()) {
      // Next / previous search result (VS Code F4 / ⇧F4)
      e.preventDefault();
      searchCtrl.navigateMatch(e.shiftKey ? -1 : 1);
    } else if (mod && e.shiftKey && key === 'e') {
      e.preventDefault();
      state.activeView = 'explorer';
      state.sidebarCollapsed = false;
      if (state.isNarrow) state.narrowMode = 'sidebar';
      renderAll();
    } else if (mod && e.shiftKey && key === 'g') {
      e.preventDefault();
      state.activeView = 'git';
      state.sidebarCollapsed = false;
      if (state.isNarrow) state.narrowMode = 'sidebar';
      renderAll();
    } else if (mod && e.shiftKey && key === 'k') {
      e.preventDefault();
      state.activeView = 'hosts';
      state.sidebarCollapsed = false;
      if (state.isNarrow) state.narrowMode = 'sidebar';
      renderAll();
    } else if (mod && e.shiftKey && key === 'u') {
      const v = vpnCtrl.getState();
      if (v.loaded && !v.supported) return;
      e.preventDefault();
      state.activeView = 'vpn';
      state.sidebarCollapsed = false;
      if (state.isNarrow) state.narrowMode = 'sidebar';
      renderAll();
    } else if (mod && e.shiftKey && key === 'i') {
      e.preventDefault();
      state.activeView = 'api';
      state.sidebarCollapsed = false;
      if (state.isNarrow) state.narrowMode = 'sidebar';
      renderAll();
    } else if (mod && e.shiftKey && key === 'd') {
      e.preventDefault();
      state.activeView = 'db';
      state.sidebarCollapsed = false;
      if (state.isNarrow) state.narrowMode = 'sidebar';
      renderAll();
    } else if (mod && e.shiftKey && key === 'j') {
      // VS Code: Toggle Search Details
      e.preventDefault();
      searchCtrl.toggleDetails();
    } else if (mod && e.shiftKey && key === 'y') {
      e.preventDefault();
      state.activeView = 'services';
      state.sidebarCollapsed = false;
      if (state.isNarrow) state.narrowMode = 'sidebar';
      renderAll();
    } else if (mod && e.shiftKey && key === 'v') {
      const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
      const pk = activeTab?.kind === 'file' ? getPreviewKind(activeTab.relPath, activeTab.data) : null;
      if (pk && !isMediaOnlyPreviewKind(pk)) {
        e.preventDefault();
        activeTab.previewMode = !activeTab.previewMode;
        if (activeTab.previewMode) activeTab.splitPreview = false;
        renderViewer();
        renderStatusBar();
        scheduleUiSessionSave();
      }
    } else if (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === '`' || e.code === 'Backquote')) {
      e.preventDefault();
      bottomPanelCtrl.toggleTerminal();
    } else if (e.key === 'Escape') {
      closeContextMenu();
      const hadPalette = Boolean(state.paletteMode);
      if (hadPalette) closePalette();
      if (hostsCtrl.hasInlinePanel()) hostsCtrl.closeInlinePanel();
      if (vpnCtrl.hasInlinePanel()) vpnCtrl.closeInlinePanel();
      if (apiCtrl.hasInlinePanel()) apiCtrl.closeInlinePanel();
      if (dbCtrl.hasInlinePanel()) dbCtrl.closeInlinePanel();
      if (
        !hadPalette &&
        isSidebarOverlay() &&
        !state.sidebarCollapsed
      ) {
        state.sidebarCollapsed = true;
        autoCollapsedForNarrow = false;
        if (state.isNarrow) {
          state.narrowMode = 'viewer';
          lastAppliedNarrowMode = 'viewer';
        }
        renderAll();
      }
    }
  }, { signal: windowAbort.signal });

  window.addEventListener('resize', () => {
    const wasNarrow = state.isNarrow;
    updateResponsiveClass();
    if (wasNarrow !== state.isNarrow) {
      renderActivityBar();
      if (!state.workspaces.length || (wasNarrow && !state.isNarrow)) renderSidebar();
    }
    terminalCtrl.syncLayout?.();
    document.querySelectorAll('.scm-msg-input').forEach(autoGrowTextarea);
    codeEditorCtrl.relayout({ forceRedraw: false });
    diffView.relayout();
  }, { signal: windowAbort.signal });

  wireTooltips();
  applySettingsToUi(settingsCtrl.getSettings());
}

function wireTooltips() {
  const tipEl = $('skTooltip');
  if (!tipEl) return;
  let timer = null;
  let activeTarget = null;

  function hideTip() {
    clearTimeout(timer);
    timer = null;
    activeTarget = null;
    tipEl.hidden = true;
  }

  function showTipFor(el) {
    const raw = (el.getAttribute('data-tooltip') || '').trim();
    if (!raw || !el.isConnected) {
      hideTip();
      return;
    }
    const m = raw.match(/^(.*?)\s+(\([^()]+\))$/);
    if (m) {
      tipEl.innerHTML = `${esc(m[1])}<span class="sk-tooltip-shortcut">${esc(m[2])}</span>`;
    } else {
      tipEl.textContent = raw;
    }
    tipEl.hidden = false;

    const rect = el.getBoundingClientRect();
    const tw = tipEl.offsetWidth;
    const th = tipEl.offsetHeight;
    const inActivityBar = Boolean(el.closest('.activity-bar'));

    let left;
    let top;
    if (inActivityBar) {
      left = rect.left - tw - 8;
      top = rect.top + (rect.height - th) / 2;
    } else {
      left = rect.left + (rect.width - tw) / 2;
      top = rect.bottom + 6;
      if (top + th > window.innerHeight - 6) {
        top = rect.top - th - 6;
      }
    }
    left = Math.max(6, Math.min(window.innerWidth - tw - 6, left));
    top = Math.max(6, Math.min(window.innerHeight - th - 6, top));
    tipEl.style.left = `${Math.round(left)}px`;
    tipEl.style.top = `${Math.round(top)}px`;
  }

  document.addEventListener('pointerover', (e) => {
    const el = e.target.closest?.('[data-tooltip], [title]');
    if (!el) {
      hideTip();
      return;
    }
    if (el.hasAttribute('title')) {
      const t = el.getAttribute('title');
      if (t) el.setAttribute('data-tooltip', t);
      el.removeAttribute('title');
    }
    if (el === activeTarget) return;
    const warm = activeTarget !== null;
    clearTimeout(timer);
    activeTarget = el;
    timer = setTimeout(() => showTipFor(el), warm ? 40 : 180);
  }, { signal: windowAbort.signal });

  document.addEventListener('pointerout', (e) => {
    if (!activeTarget) return;
    if (e.relatedTarget && activeTarget.contains(e.relatedTarget)) return;
    hideTip();
  }, { signal: windowAbort.signal });

  document.addEventListener('pointerdown', hideTip, { capture: true, signal: windowAbort.signal });
  document.addEventListener('wheel', hideTip, { capture: true, passive: true, signal: windowAbort.signal });
  window.addEventListener('keydown', hideTip, { capture: true, signal: windowAbort.signal });
  window.addEventListener('blur', hideTip, { signal: windowAbort.signal });
}

// ---- Boot MCP App (register handlers BEFORE connect!) ----
wireEvents();

let appConnected = false;
const initialReloadHint = consumeReloadHint();
let pendingReloadWorkspaces = initialReloadHint?.workspaces?.length ? initialReloadHint.workspaces : null;

async function restoreReloadedWorkspacesIfNeeded() {
  if (!pendingReloadWorkspaces?.length || state.workspaces.length > 0) return false;
  const paths = pendingReloadWorkspaces;
  pendingReloadWorkspaces = null;
  try {
    state.userPinned = true;
    const snap = await callTool('sidekick_set_workspace', { paths, pinned: true });
    if (snap?.workspace) {
      applyWorkspaceSnapshot(snap);
      return true;
    }
  } catch {
    // Fall back to empty state if previously open folder no longer exists
  }
  return false;
}

app.ontoolinput = ({ arguments: args }) => {
  if (args?.workspace_path) {
    const label = `Loading ${args.workspace_path}…`;
    $('emptyWorkspace').textContent = label;
    setBootLabel(label);
  }
};

app.ontoolresult = (result) => {
  if (result?.isError) {
    const msg = result?.structuredContent?.error || result?.content?.[0]?.text || 'Failed to load workspace';
    $('emptyWorkspace').textContent = msg;
    initialBootInFlight = false;
    revealWorkbench();
    showToast(msg);
    return;
  }
  const sc = result?.structuredContent;
  if (sc?.workspace) {
    pendingReloadWorkspaces = null;
    applyWorkspaceSnapshot(sc);
  } else if (sc?.empty) {
    if (state.workspaces.length > 0 && state.userPinned) {
      if (sc.recentWorkspaces) state.recentWorkspaces = sc.recentWorkspaces;
      if (sc.clientRoots) state.clientRoots = sc.clientRoots;
      if (!initialBootInFlight) revealWorkbench();
      return;
    }
    applyWorkspaceSnapshot(sc);
    if (!initialBootInFlight && appConnected) {
      if (pendingReloadWorkspaces?.length) {
        setBootLabel('Restoring workspace…');
        Promise.resolve(restoreReloadedWorkspacesIfNeeded()).finally(() => revealWorkbench());
      } else if (!state.isGlobalView && !state.userClearedWorkspace) {
        setBootLabel('Syncing project & session…');
        Promise.resolve(syncActiveConversation({ force: true, allowFallback: true }))
          .then(() => Promise.race([initialHydrationPromise, sleep(2500)]))
          .finally(() => revealWorkbench());
      } else {
        revealWorkbench();
      }
    }
  } else {
    if (!initialBootInFlight) revealWorkbench();
  }
};

app.ontoolcancelled = () => {
  initialBootInFlight = false;
  revealWorkbench();
  showToast('Cancelled');
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

async function boot() {
  installClipboardBridge({ copyViaServer: (text) => callTool('sidekick_clipboard', { text }) });
  const fallbackReveal = setTimeout(() => {
    initialBootInFlight = false;
    state.hydrated = true;
    renderAll();
    revealWorkbench();
  }, 8000);
  try {
    await app.connect();
    appConnected = true;
    state.hostCaps = app.getHostCapabilities() || {};
    state.isGlobalView = !state.hostCaps?.message && !state.hostCaps?.updateModelContext;
    applyTheme(app.getHostContext());
    setBootLabel('Syncing project & session…');
    const settingsPromise = callTool('sidekick_settings', { action: 'get' })
      .then((res) => {
        if (res?.settings) settingsCtrl.hydrateSettings(res.settings);
      })
      .catch(() => {});
    await Promise.race([settingsPromise, sleep(600)]);
    if (pendingReloadWorkspaces?.length) {
      await restoreReloadedWorkspacesIfNeeded();
    } else if (!state.isGlobalView && state.workspaces.length === 0 && !state.userClearedWorkspace) {
      await syncActiveConversation({ force: true, allowFallback: true });
    }
    if (state.workspaces.length > 0 && !initialTermSyncPromise) {
      initialTermSyncPromise = terminalCtrl.syncWithServer({
        workspaces: state.workspaces,
        restoreOpen: state.savedTerminalOpen,
        restoreHeight: state.savedTerminalHeight,
        restoreSidebarVisible: state.savedTerminalSidebarVisible,
        restoreMaximized: state.savedTerminalMaximized,
        restoreActiveSessionId: state.savedTerminalActiveSessionId,
        restoreLayout: state.savedTerminalLayout,
      });
    }
    await Promise.race([
      Promise.allSettled([
        initialHydrationPromise,
        initialTermSyncPromise || Promise.resolve(),
      ]),
      sleep(3500),
    ]);
    initialBootInFlight = false;
    state.hydrated = true;
    renderAll();
    clearTimeout(fallbackReveal);
    revealWorkbench();
    if (initialReloadHint?.openSettings && state.activeTabKey !== 'settings') {
      settingsCtrl.openSettingsTab();
    }
    if (initialReloadHint?.notice) {
      showToast(initialReloadHint.notice, initialReloadHint.noticeType || 'success');
    }
    vpnCtrl.refresh({
      silent: true,
      ensureMenuBar: state.activeView === 'vpn' && !state.sidebarCollapsed,
    });
    servicesCtrl.refresh({ silent: true });
    let syncIdleTicks = 0;
    let syncTimer = null;
    const scheduleSync = () => {
      clearTimeout(syncTimer);
      const delay = syncIdleTicks < 2 ? 2500 : syncIdleTicks < 5 ? 5000 : 10000;
      syncTimer = setTimeout(async () => {
        if (document.visibilityState === 'visible') {
          const changed = await syncActiveConversation();
          syncIdleTicks = changed ? 0 : Math.min(syncIdleTicks + 1, 6);
        }
        scheduleSync();
      }, delay);
    };

    let vpnTimer = null;
    const scheduleVpnRefresh = () => {
      clearTimeout(vpnTimer);
      const onVpnView = state.activeView === 'vpn' && !state.sidebarCollapsed;
      vpnTimer = setTimeout(async () => {
        // With no profiles there is no state to watch: only poll while the VPN view is open
        if (document.visibilityState === 'visible' && (onVpnView || vpnCtrl.needsStatusPolling())) {
          await vpnCtrl.refresh({ silent: true, ensureMenuBar: onVpnView });
        }
        scheduleVpnRefresh();
      }, onVpnView ? 10000 : 60000);
    };

    const onWake = async () => {
      syncIdleTicks = 0;
      codeEditorCtrl.relayout({ forceRedraw: true });
      diffView.relayout();
      try {
        await syncActiveConversation();
      } catch {}
      pullUiSession({ minIntervalMs: 300 });
      gitUi.checkPending();
      callTool('sidekick_settings', { action: 'get' })
        .then((res) => {
          if (res?.settings) settingsCtrl.hydrateSettings(res.settings);
        })
        .catch(() => {});
      if (state.workspaces.length > 0) {
        terminalCtrl.syncWithServer({ workspaces: state.workspaces });
      }
      vpnCtrl.refresh({
        silent: true,
        ensureMenuBar: state.activeView === 'vpn' && !state.sidebarCollapsed,
      });
      servicesCtrl.refresh({ silent: true });
      scheduleSync();
      scheduleVpnRefresh();
    };
    window.addEventListener('storage', (e) => {
      if (e.key !== SETTINGS_STORAGE_KEY || !e.newValue) return;
      try {
        const parsed = JSON.parse(e.newValue);
        if (parsed && typeof parsed === 'object') settingsCtrl.hydrateSettings(parsed);
      } catch {}
    }, { signal: windowAbort.signal });
    window.addEventListener('focus', onWake, { signal: windowAbort.signal });
    // Follow changes made in this project's other conversations
    let uiPullTimer = null;
    const scheduleUiPull = () => {
      clearTimeout(uiPullTimer);
      uiPullTimer = setTimeout(async () => {
        if (document.visibilityState === 'visible') {
          await pullUiSession();
          if (state.workspaces.length > 0 && !terminalCtrl.isControlWsConnected()) {
            await terminalCtrl.syncAgentEvents();
          }
        }
        scheduleUiPull();
      }, 2000);
    };
    scheduleUiPull();
    // Switching back to a conversation: the pointer entering this panel is the earliest signal
    document.documentElement.addEventListener(
      'pointerenter',
      () => {
        pullUiSession({ minIntervalMs: 500 });
        if (state.workspaces.length > 0 && !terminalCtrl.isControlWsConnected()) {
          terminalCtrl.syncAgentEvents();
        }
        gitUi.checkPending();
      },
      { signal: windowAbort.signal },
    );
    window.addEventListener('blur', flushUiSessionSave, { signal: windowAbort.signal });
    window.addEventListener('pagehide', flushUiSessionSave, { signal: windowAbort.signal });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        onWake();
      } else {
        flushUiSessionSave();
        evictInactiveTabs({ maxWarm: 1 });
      }
    }, { signal: windowAbort.signal });
    scheduleSync();
    scheduleVpnRefresh();
    const updateCheckTimer = setTimeout(() => {
      if (settingsCtrl.getSettings().autoCheckUpdates) {
        checkForUpdates({ force: false, silent: true });
      }
    }, 2500);
    windowAbort.signal.addEventListener('abort', () => clearTimeout(updateCheckTimer), { once: true });
  } catch (err) {
    initialBootInFlight = false;
    clearTimeout(fallbackReveal);
    $('emptyWorkspace').textContent = `Bridge error: ${err.message}`;
    revealWorkbench();
    errorCenter.report({ key: 'boot', title: 'Sidekick could not start', reason: `${err.message}. Close and reopen the Sidekick panel to try again.`, detail: describeError(err) });
  }
}

boot();
