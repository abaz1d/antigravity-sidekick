import { SIDEBAR_MODE_CHOICES, SIDEBAR_SIDE_CHOICES, TERMINAL_POSITION_CHOICES, UI_THEME_CHOICES, WORKBENCH_LAYOUT_CHOICES } from './settings_view.mjs';

const THEME_CMD_IDS = {
  dark: 'prefs.themeDark',
  black: 'prefs.themeBlack',
  light: 'prefs.themeLight',
  auto: 'prefs.themeAuto',
};

export function isCommandPaletteShortcut(e, { inTerminal = false } = {}) {
  const mod = Boolean(e?.metaKey || e?.ctrlKey);
  const key = String(e?.key || '').toLowerCase();
  if (mod && e?.shiftKey && !e?.altKey && (key === 'p' || e?.code === 'KeyP')) {
    return true;
  }
  if (!inTerminal && !mod && !e?.altKey && !e?.shiftKey && e?.key === 'F1') {
    return true;
  }
  return false;
}

export function formatShortcut(macText, otherText, isMac = true) {
  return isMac ? macText : otherText;
}

export function filterCommandItems(items, rawQuery = '') {
  const q = String(rawQuery || '').trim().replace(/^>+/, '').trim().toLowerCase();
  const list = (items || []).filter((it) => it && it.when !== false);
  if (!q) return list;
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const full = `${it.category || ''} ${it.label || ''} ${it.keywords || ''}`.toLowerCase();
    if (!tokens.every((t) => full.includes(t))) continue;
    const labelLower = String(it.label || '').toLowerCase();
    const score = labelLower.startsWith(q) ? 0 : labelLower.includes(q) ? 1 : 2;
    scored.push({ it, score, idx: i });
  }
  scored.sort((a, b) => a.score - b.score || a.idx - b.idx);
  return scored.map((s) => s.it);
}

export function buildCommandPaletteItems(ctx) {
  const {
    isMac = true,
    hasWorkspaces = false,
    hasTabs = false,
    isSplit = false,
    tabCount = 0,
    activeTab = null,
    canToggleSidebar = true,
    hasDirtyTabs = false,
    hasGitRepo = false,
    vpnSupported = false,
    canSaveActiveTab = false,
    canRevealActiveTab = false,
    canTogglePreview = false,
    isTextEditorTab = false,
    actions = {},
  } = ctx || {};

  const k = (mac, other) => formatShortcut(mac, other, isMac);

  return [
    // Views
    { id: 'view.explorer', category: 'View', label: 'Show Explorer', shortcut: k('⇧⌘E', 'Ctrl+Shift+E'), run: () => actions.showView?.('explorer') },
    { id: 'view.search', category: 'View', label: 'Show Search', shortcut: k('⇧⌘F', 'Ctrl+Shift+F'), run: () => actions.showView?.('search') },
    { id: 'view.git', category: 'View', label: 'Show Source Control', keywords: 'git scm', shortcut: k('⇧⌘G', 'Ctrl+Shift+G'), run: () => actions.showView?.('git') },
    { id: 'view.hosts', category: 'View', label: 'Show SSH Hosts & SFTP', shortcut: k('⇧⌘K', 'Ctrl+Shift+K'), run: () => actions.showView?.('hosts') },
    { id: 'view.vpn', category: 'View', label: 'Show VPN', shortcut: k('⇧⌘U', 'Ctrl+Shift+U'), when: vpnSupported, run: () => actions.showView?.('vpn') },
    { id: 'view.api', category: 'View', label: 'Show API Client', shortcut: k('⇧⌘I', 'Ctrl+Shift+I'), run: () => actions.showView?.('api') },
    { id: 'view.db', category: 'View', label: 'Show Database Monitor', keywords: 'db sql mongo redis', shortcut: k('⇧⌘D', 'Ctrl+Shift+D'), run: () => actions.showView?.('db') },
    { id: 'view.services', category: 'View', label: 'Show Services, Ports & Docker', keywords: 'tasks containers', shortcut: k('⇧⌘Y', 'Ctrl+Shift+Y'), run: () => actions.showView?.('services') },
    { id: 'view.toggleSidebar', category: 'View', label: 'Toggle Side Bar Visibility', when: canToggleSidebar, run: () => actions.toggleSidebar?.() },
    { id: 'view.toggleTerminal', category: 'View', label: 'Toggle Terminal Drawer', shortcut: k('⌃`', 'Ctrl+`'), run: () => actions.toggleTerminal?.() },
    { id: 'view.toggleProblems', category: 'View', label: 'Toggle Problems', keywords: 'errors warnings syntax panel', run: () => actions.toggleProblems?.() },
    { id: 'view.toggleOutput', category: 'View', label: 'Toggle Output', keywords: 'log notifications errors panel', run: () => actions.toggleOutput?.() },
    { id: 'view.togglePrivacy', category: 'View', label: 'Toggle Privacy Mode (Mask Secrets)', shortcut: k('⌥⌘P', 'Alt+Ctrl+P'), run: () => actions.togglePrivacy?.() },

    // Files & Tabs
    { id: 'file.quickOpen', category: 'File', label: 'Quick Open File…', shortcut: k('⌘P', 'Ctrl+P'), when: hasWorkspaces, run: () => actions.quickOpen?.() },
    { id: 'file.newUntitled', category: 'File', label: 'New Untitled File', shortcut: k('⌥⌘N', 'Alt+Ctrl+N'), run: () => actions.newUntitledFile?.() },
    { id: 'file.save', category: 'File', label: 'Save', shortcut: k('⌘S', 'Ctrl+S'), when: canSaveActiveTab, run: () => actions.saveActiveTab?.() },
    { id: 'file.saveAll', category: 'File', label: 'Save All', shortcut: k('⌥⌘S', 'Alt+Ctrl+S'), when: hasDirtyTabs, run: () => actions.saveAllTabs?.() },
    { id: 'file.openFolder', category: 'File', label: 'Open Folder…', shortcut: k('⌘O', 'Ctrl+O'), run: () => actions.openFolder?.() },
    { id: 'file.switchFolder', category: 'Workspaces', label: 'Switch Project Folder / Recent…', run: () => actions.switchFolder?.() },
    { id: 'file.addFolder', category: 'Workspaces', label: 'Add Folder to Workspace…', when: hasWorkspaces, run: () => actions.addFolderToWorkspace?.() },
    { id: 'file.reveal', category: 'File', label: isMac ? 'Reveal Active File in Finder' : 'Reveal Active File in Explorer', shortcut: k('⌥⌘R', 'Alt+Ctrl+R'), when: canRevealActiveTab, run: () => actions.revealActiveFile?.() },
    { id: 'tab.close', category: 'View', label: 'Close Editor Tab', shortcut: k('⌃W', 'Ctrl+W'), when: Boolean(activeTab), run: () => actions.closeActiveTab?.() },
    { id: 'tab.closeOthers', category: 'View', label: 'Close Other Tabs', shortcut: k('⌥⌘T', 'Alt+Ctrl+T'), when: tabCount > 1, run: () => actions.closeOtherTabs?.() },
    { id: 'tab.closeAll', category: 'View', label: 'Close All Tabs', shortcut: k('⌃⇧W', 'Ctrl+Shift+W'), when: hasTabs, run: () => actions.closeAllTabs?.() },

    // Editor & Preview
    { id: 'view.splitRight', category: 'View', label: 'Split Editor Right', shortcut: k('⌘\\', 'Ctrl+\\'), when: hasTabs, run: () => actions.splitRight?.() },
    { id: 'view.splitDown', category: 'View', label: 'Split Editor Down', shortcut: k('⌥⌘\\', 'Ctrl+Alt+\\'), when: hasTabs, run: () => actions.splitDown?.() },
    { id: 'view.joinGroups', category: 'View', label: 'Join Editor Groups', when: isSplit, run: () => actions.joinGroups?.() },
    { id: 'tab.reopen', category: 'View', label: 'Reopen Closed Editor', shortcut: k('⇧⌘T', 'Ctrl+Shift+T'), run: () => actions.reopenClosedTab?.() },
    { id: 'editor.gotoSymbol', category: 'Go', label: 'Go to Symbol in Editor…', shortcut: k('⇧⌘O', 'Ctrl+Shift+O'), when: isTextEditorTab, run: () => actions.goToSymbol?.() },
    { id: 'editor.wordWrap', category: 'View', label: 'Toggle Word Wrap', shortcut: k('⌥Z', 'Alt+Z'), when: isTextEditorTab, run: () => actions.toggleWordWrap?.() },
    { id: 'editor.find', category: 'Find', label: 'Find in Active File', shortcut: k('⌘F', 'Ctrl+F'), when: isTextEditorTab, run: () => actions.findInFile?.() },
    { id: 'editor.replace', category: 'Find', label: 'Find and Replace in Active File', shortcut: k('⌥⌘F', 'Alt+Ctrl+F'), when: isTextEditorTab, run: () => actions.replaceInFile?.() },
    { id: 'editor.gotoLine', category: 'Go', label: 'Go to Line/Column…', shortcut: k('⌃G', 'Ctrl+G'), when: isTextEditorTab, run: () => actions.goToLine?.() },
    { id: 'editor.format', category: 'Editor', label: 'Format Document', shortcut: k('⇧⌥F', 'Shift+Alt+F'), when: isTextEditorTab, run: () => actions.formatDocument?.() },
    { id: 'editor.preview', category: 'Preview', label: 'Toggle Rich Preview', shortcut: k('⇧⌘V', 'Ctrl+Shift+V'), when: canTogglePreview, run: () => actions.togglePreview?.() },
    { id: 'editor.splitPreview', category: 'Preview', label: 'Open Preview to the Side (Split)', when: canTogglePreview, run: () => actions.toggleSplitPreview?.() },
    { id: 'chat.attach', category: 'Chat', label: 'Attach Active Tab to Chat', shortcut: k('⇧⌘A', 'Ctrl+Shift+A'), when: Boolean(activeTab), run: () => actions.attachToChat?.() },

    // Search, Git & Workbench Tools
    { id: 'search.files', category: 'Search', label: 'Find in Files', shortcut: k('⇧⌘F', 'Ctrl+Shift+F'), run: () => actions.searchInFiles?.(false) },
    { id: 'search.replaceFiles', category: 'Search', label: 'Replace in Files', shortcut: k('⇧⌘H', 'Ctrl+Shift+H'), run: () => actions.searchInFiles?.(true) },
    { id: 'git.refresh', category: 'Git', label: 'Refresh Workspace & Git Status', shortcut: k('⇧⌘R', 'Ctrl+Shift+R'), when: hasWorkspaces, run: () => actions.refreshWorkspace?.() },
    { id: 'git.branch', category: 'Git', label: 'Checkout / Create Branch…', when: hasGitRepo, run: () => actions.openBranchPicker?.() },
    { id: 'git.clone', category: 'Git', label: 'Clone Repository…', run: () => actions.cloneRepo?.() },
    { id: 'api.newHttp', category: 'API Client', label: 'New HTTP Request', when: hasWorkspaces, run: () => actions.newApiRequest?.() },
    { id: 'api.newWs', category: 'API Client', label: 'New WebSocket Request', when: hasWorkspaces, run: () => actions.newApiWs?.() },
    { id: 'db.refresh', category: 'Database', label: 'Refresh Database Connections', keywords: 'db', run: () => actions.refreshDb?.() },
    { id: 'tasks.run', category: 'Tasks', label: 'Run Task…', keywords: 'script npm make go flutter', when: hasWorkspaces, run: () => actions.runTask?.() },
    { id: 'tasks.startPinned', category: 'Tasks', label: 'Start All Pinned Tasks', keywords: 'run all', when: hasWorkspaces, run: () => actions.startPinnedTasks?.() },
    { id: 'tasks.flutterReload', category: 'Flutter', label: 'Hot Reload', keywords: 'task r', when: hasWorkspaces, run: () => actions.flutterHotReload?.() },
    { id: 'tasks.flutterRestart', category: 'Flutter', label: 'Hot Restart', keywords: 'task R', when: hasWorkspaces, run: () => actions.flutterHotRestart?.() },
    { id: 'tasks.stopAll', category: 'Tasks', label: 'Stop All Running Tasks', keywords: 'terminate kill', when: hasWorkspaces, run: () => actions.stopRunningTasks?.() },
    { id: 'services.refresh', category: 'Services', label: 'Refresh Tasks, Ports & Docker', run: () => actions.refreshServices?.() },
    { id: 'services.workbench', category: 'Services', label: 'Open Services Workbench (Stack, Map & Ports)', keywords: 'services ports docker topology map', run: () => actions.openServicesWorkbench?.() },
    { id: 'services.usage', category: 'Services', label: 'Open Usage (AI Quota, Tokens & System)', keywords: 'quota cpu ram memory ai usage', run: () => actions.openUsage?.() },
    { id: 'terminal.new', category: 'Terminal', label: 'Create New Terminal', run: () => actions.newTerminal?.() },
    { id: 'terminal.monitor', category: 'Terminal', label: 'Monitor Terminal Sessions', keywords: 'sessions limit kill', run: () => actions.monitorTerminals?.() },

    // Preferences & Developer
    { id: 'prefs.settings', category: 'Preferences', label: 'Open Settings', shortcut: k('⌘,', 'Ctrl+,'), run: () => actions.openSettings?.() },
    ...WORKBENCH_LAYOUT_CHOICES.map((l) => ({
      id: `prefs.layout.${l.value}`,
      category: 'View',
      label: `Workbench Layout: ${l.label}`,
      keywords: 'layout top rail focus drawer classic compact',
      run: () => actions.setLayout?.(l.value),
    })),
    ...SIDEBAR_MODE_CHOICES.map((m) => ({
      id: `prefs.sidebarMode.${m.value}`,
      category: 'View',
      label: `Sidebar Behavior: ${m.label}`,
      keywords: 'sidebar mode overlay docked auto drawer',
      run: () => actions.setSidebarMode?.(m.value),
    })),
    ...SIDEBAR_SIDE_CHOICES.map((s) => ({
      id: `prefs.sidebarSide.${s.value}`,
      category: 'View',
      label: `Move Sidebar to ${s.label}`,
      keywords: 'sidebar position dock left right',
      run: () => actions.setSidebarSide?.(s.value),
    })),
    ...TERMINAL_POSITION_CHOICES.map((p) => ({
      id: `prefs.termDock.${p.value}`,
      category: 'Terminal',
      label: `Dock Terminal: ${p.label}`,
      keywords: 'terminal position bottom right split',
      run: () => actions.setTerminalPosition?.(p.value),
    })),
    ...UI_THEME_CHOICES.map((t) => ({
      id: THEME_CMD_IDS[t.value] || `prefs.theme.${t.value}`,
      category: 'Preferences',
      label: `Color Theme: ${t.label}`,
      run: () => actions.setTheme?.(t.value),
    })),
    { id: 'dev.checkUpdate', category: 'Sidekick', label: 'Check for Updates', run: () => actions.checkUpdates?.() },
    { id: 'dev.reload', category: 'Developer', label: 'Reload & Rebuild Sidekick Plugin', shortcut: k('⌥⇧⌘R', 'Alt+Shift+Ctrl+R'), run: () => actions.reloadPlugin?.() },
  ];
}
