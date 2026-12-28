import { esc } from '../highlight.mjs';
import { API_FOLLOW_REDIRECTS_DEFAULT, API_LIMIT_SPECS, API_VERIFY_TLS_DEFAULT } from '../api_limits.mjs';
import { DB_LIMIT_SPECS } from '../db_limits.mjs';
import { FILE_LIMIT_SPECS } from '../file_limits.mjs';

export const SETTINGS_STORAGE_KEY = 'sidekick:settings';
export const WORD_WRAP_STORAGE_KEY = 'sidekick:wordWrap';

export const DEFAULT_SETTINGS = Object.freeze({
  theme: 'auto',
  workbenchLayout: 'classic',
  sidebarMode: 'auto',
  followView: true,
  sidebarSide: 'right',
  terminalPosition: 'bottom',
  privacyMode: true,
  // VS Code / Antigravity IDE default on macOS (Menlo 12px, 18px lines)
  editorFontSize: 12,
  tabSize: 4,
  wordWrap: false,
  autoSave: 'off',
  previewTabs: true,
  terminalTheme: 'auto',
  // terminal.integrated.fontSize default on macOS (Menlo, line height 1)
  terminalFontSize: 12,
  terminalCursorBlink: false,
  terminalShellIntegration: true,
  // How agent terminal commands are approved (see src/agent_policy.mjs)
  agentTerminalMode: 'smart',
  dbQueryLimit: 100,
  autoCheckUpdates: true,
  showReloadPlugin: false,
  showSystemStats: true,
  // Explorer (VS Code defaults)
  explorerCompactFolders: true,
  explorerFileNesting: false,
  explorerAutoReveal: true,
  explorerStickyScroll: true,
  explorerIndentGuides: 'onHover',
  explorerDensity: 'comfortable',
  explorerConfirmDelete: true,
  explorerConfirmDragAndDrop: true,
  explorerProblems: true,
  filesExclude: '**/.git, **/.svn, **/.hg, **/CVS, **/.DS_Store, **/Thumbs.db',
  // Source Control
  commitLanguage: 'auto',
  commitBatchTrailer: false,
  gitQuickDiff: true,
  gitBlameHover: true,
  // API Client (ranges live in api_limits.mjs, shared with the server)
  apiInlineUploadMb: API_LIMIT_SPECS.apiInlineUploadMb.def,
  apiPathUploadMb: API_LIMIT_SPECS.apiPathUploadMb.def,
  apiTimeoutSeconds: API_LIMIT_SPECS.apiTimeoutSeconds.def,
  apiResponsePreviewKb: API_LIMIT_SPECS.apiResponsePreviewKb.def,
  apiFollowRedirects: API_FOLLOW_REDIRECTS_DEFAULT,
  apiVerifyTls: API_VERIFY_TLS_DEFAULT,
  dbStatementTimeoutSeconds: DB_LIMIT_SPECS.dbStatementTimeoutSeconds.def,
  dbConnectTimeoutSeconds: DB_LIMIT_SPECS.dbConnectTimeoutSeconds.def,
  dbIdleDisconnectMinutes: DB_LIMIT_SPECS.dbIdleDisconnectMinutes.def,
  dbMaxCellChars: DB_LIMIT_SPECS.dbMaxCellChars.def,
  filePdfMaxMb: FILE_LIMIT_SPECS.filePdfMaxMb.def,
  fileDocxMaxMb: FILE_LIMIT_SPECS.fileDocxMaxMb.def,
  fileXlsxMaxMb: FILE_LIMIT_SPECS.fileXlsxMaxMb.def,
  fileSftpEditMb: FILE_LIMIT_SPECS.fileSftpEditMb.def,
  fileImagePreviewKb: FILE_LIMIT_SPECS.fileImagePreviewKb.def,
  // 2: editor matches Antigravity IDE (Monaco); the old 13.5px default moves to 12px once
  // 3: terminal matches the IDE's integrated terminal; the old 12.5px default moves to 12px once
  settingsVersion: 3,
});

export const TERMINAL_THEMES = Object.freeze({
  // VS Code Dark Modern: terminal.background unset → panel.background; ANSI from terminalColorRegistry
  dark: {
    label: 'Dark Modern (VS Code)',
    theme: {
      background: '#181818',
      foreground: '#cccccc',
      cursor: '#cccccc',
      cursorAccent: '#181818',
      selectionBackground: '#264f78',
      selectionInactiveBackground: '#264f7880',
      black: '#000000',
      red: '#cd3131',
      green: '#0dbc79',
      yellow: '#e5e510',
      blue: '#2472c8',
      magenta: '#bc3fbc',
      cyan: '#11a8cd',
      white: '#e5e5e5',
      brightBlack: '#666666',
      brightRed: '#f14c4c',
      brightGreen: '#23d18b',
      brightYellow: '#f5f543',
      brightBlue: '#3b8eea',
      brightMagenta: '#d670d6',
      brightCyan: '#29b8db',
      brightWhite: '#e5e5e5',
    },
  },
  // VS Code Light Modern
  light: {
    label: 'Light Modern (VS Code)',
    theme: {
      background: '#f8f8f8',
      foreground: '#3b3b3b',
      cursor: '#3b3b3b',
      cursorAccent: '#f8f8f8',
      selectionBackground: '#add6ff',
      selectionInactiveBackground: '#add6ff80',
      black: '#000000',
      red: '#cd3131',
      green: '#107c10',
      yellow: '#949800',
      blue: '#0451a5',
      magenta: '#bc05bc',
      cyan: '#0598bc',
      white: '#555555',
      brightBlack: '#666666',
      brightRed: '#cd3131',
      brightGreen: '#14ce14',
      brightYellow: '#b5ba00',
      brightBlue: '#0451a5',
      brightMagenta: '#bc05bc',
      brightCyan: '#0598bc',
      brightWhite: '#a5a5a5',
    },
  },
  black: {
    label: 'Black (OLED)',
    theme: {
      background: '#000000',
      foreground: '#e5e5e5',
      cursor: '#ffffff',
      cursorAccent: '#000000',
      selectionBackground: 'rgba(255, 255, 255, 0.22)',
      black: '#000000',
      red: '#ff5f56',
      green: '#5af78e',
      yellow: '#f3f99d',
      blue: '#57c7ff',
      magenta: '#ff6ac1',
      cyan: '#9aedfe',
      white: '#e5e5e5',
      brightBlack: '#686868',
      brightRed: '#ff6e67',
      brightGreen: '#69ff94',
      brightYellow: '#ffffa5',
      brightBlue: '#70d6ff',
      brightMagenta: '#ff92d0',
      brightCyan: '#b8f4ff',
      brightWhite: '#ffffff',
    },
  },
  'tokyo-night': {
    label: 'Tokyo Night',
    theme: {
      background: '#1a1b26',
      foreground: '#c0caf5',
      cursor: '#c0caf5',
      cursorAccent: '#1a1b26',
      selectionBackground: 'rgba(51, 70, 124, 0.6)',
      black: '#15161e',
      red: '#f7768e',
      green: '#9ece6a',
      yellow: '#e0af68',
      blue: '#7aa2f7',
      magenta: '#bb9af7',
      cyan: '#7dcfff',
      white: '#a9b1d6',
      brightBlack: '#414868',
      brightRed: '#f7768e',
      brightGreen: '#9ece6a',
      brightYellow: '#e0af68',
      brightBlue: '#7aa2f7',
      brightMagenta: '#bb9af7',
      brightCyan: '#7dcfff',
      brightWhite: '#c0caf5',
    },
  },
  dracula: {
    label: 'Dracula',
    theme: {
      background: '#282a36',
      foreground: '#f8f8f2',
      cursor: '#f8f8f2',
      cursorAccent: '#282a36',
      selectionBackground: 'rgba(68, 71, 90, 0.7)',
      black: '#21222c',
      red: '#ff5555',
      green: '#50fa7b',
      yellow: '#f1fa8c',
      blue: '#bd93f9',
      magenta: '#ff79c6',
      cyan: '#8be9fd',
      white: '#f8f8f2',
      brightBlack: '#6272a4',
      brightRed: '#ff6e6e',
      brightGreen: '#69ff94',
      brightYellow: '#ffffa5',
      brightBlue: '#d6acff',
      brightMagenta: '#ff92df',
      brightCyan: '#a4ffff',
      brightWhite: '#ffffff',
    },
  },
  'one-dark': {
    label: 'One Dark',
    theme: {
      background: '#282c34',
      foreground: '#abb2bf',
      cursor: '#528bff',
      cursorAccent: '#282c34',
      selectionBackground: 'rgba(62, 68, 81, 0.7)',
      black: '#282c34',
      red: '#e06c75',
      green: '#98c379',
      yellow: '#e5c07b',
      blue: '#61afef',
      magenta: '#c678dd',
      cyan: '#56b6c2',
      white: '#abb2bf',
      brightBlack: '#5c6370',
      brightRed: '#e06c75',
      brightGreen: '#98c379',
      brightYellow: '#e5c07b',
      brightBlue: '#61afef',
      brightMagenta: '#c678dd',
      brightCyan: '#56b6c2',
      brightWhite: '#ffffff',
    },
  },
  nord: {
    label: 'Nord',
    theme: {
      background: '#2e3440',
      foreground: '#d8dee9',
      cursor: '#d8dee9',
      cursorAccent: '#2e3440',
      selectionBackground: 'rgba(67, 76, 94, 0.75)',
      black: '#3b4252',
      red: '#bf616a',
      green: '#a3be8c',
      yellow: '#ebcb8b',
      blue: '#81a1c1',
      magenta: '#b48ead',
      cyan: '#88c0d0',
      white: '#e5e9f0',
      brightBlack: '#4c566a',
      brightRed: '#bf616a',
      brightGreen: '#a3be8c',
      brightYellow: '#ebcb8b',
      brightBlue: '#81a1c1',
      brightMagenta: '#b48ead',
      brightCyan: '#8fbcbb',
      brightWhite: '#eceff4',
    },
  },
  'catppuccin-mocha': {
    label: 'Catppuccin Mocha',
    theme: {
      background: '#1e1e2e',
      foreground: '#cdd6f4',
      cursor: '#f5e0dc',
      cursorAccent: '#1e1e2e',
      selectionBackground: 'rgba(88, 91, 112, 0.55)',
      black: '#45475a',
      red: '#f38ba8',
      green: '#a6e3a1',
      yellow: '#f9e2af',
      blue: '#89b4fa',
      magenta: '#f5c2e7',
      cyan: '#94e2d5',
      white: '#bac2de',
      brightBlack: '#585b70',
      brightRed: '#f38ba8',
      brightGreen: '#a6e3a1',
      brightYellow: '#f9e2af',
      brightBlue: '#89b4fa',
      brightMagenta: '#f5c2e7',
      brightCyan: '#94e2d5',
      brightWhite: '#a6adc8',
    },
  },
  'gruvbox-dark': {
    label: 'Gruvbox Dark',
    theme: {
      background: '#282828',
      foreground: '#ebdbb2',
      cursor: '#ebdbb2',
      cursorAccent: '#282828',
      selectionBackground: 'rgba(102, 92, 84, 0.6)',
      black: '#282828',
      red: '#cc241d',
      green: '#98971a',
      yellow: '#d79921',
      blue: '#458588',
      magenta: '#b16286',
      cyan: '#689d6a',
      white: '#a89984',
      brightBlack: '#928374',
      brightRed: '#fb4934',
      brightGreen: '#b8bb26',
      brightYellow: '#fabd2f',
      brightBlue: '#83a598',
      brightMagenta: '#d3869b',
      brightCyan: '#8ec07c',
      brightWhite: '#ebdbb2',
    },
  },
  'solarized-dark': {
    label: 'Solarized Dark',
    theme: {
      background: '#002b36',
      foreground: '#839496',
      cursor: '#93a1a1',
      cursorAccent: '#002b36',
      selectionBackground: 'rgba(7, 54, 66, 0.85)',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#586e75',
      brightRed: '#cb4b16',
      brightGreen: '#586e75',
      brightYellow: '#657b83',
      brightBlue: '#839496',
      brightMagenta: '#6c71c4',
      brightCyan: '#93a1a1',
      brightWhite: '#fdf6e3',
    },
  },
  'solarized-light': {
    label: 'Solarized Light',
    theme: {
      background: '#fdf6e3',
      foreground: '#657b83',
      cursor: '#586e75',
      cursorAccent: '#fdf6e3',
      selectionBackground: 'rgba(238, 232, 213, 0.9)',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#002b36',
      brightRed: '#cb4b16',
      brightGreen: '#586e75',
      brightYellow: '#657b83',
      brightBlue: '#839496',
      brightMagenta: '#6c71c4',
      brightCyan: '#93a1a1',
      brightWhite: '#fdf6e3',
    },
  },
  'warm-ivory': {
    label: 'Warm Ivory',
    theme: {
      background: '#eeebe3',
      foreground: '#292524',
      cursor: '#0f766e',
      cursorAccent: '#eeebe3',
      selectionBackground: 'rgba(15, 118, 110, 0.18)',
      black: '#1c1917',
      red: '#dc2626',
      green: '#15803d',
      yellow: '#b45309',
      blue: '#0f766e',
      magenta: '#9333ea',
      cyan: '#0e7490',
      white: '#d6d3cd',
      brightBlack: '#57534e',
      brightRed: '#dc2626',
      brightGreen: '#15803d',
      brightYellow: '#b45309',
      brightBlue: '#0f766e',
      brightMagenta: '#9333ea',
      brightCyan: '#0e7490',
      brightWhite: '#faf8f5',
    },
  },
});

export function resolveXtermTheme(themeId, docTheme = 'dark') {
  if (!themeId || themeId === 'auto') {
    if (docTheme && TERMINAL_THEMES[docTheme]) return TERMINAL_THEMES[docTheme].theme;
    return TERMINAL_THEMES.dark.theme;
  }
  return TERMINAL_THEMES[themeId]?.theme || TERMINAL_THEMES.dark.theme;
}

const SENSITIVE_FILE_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*(?:secret|credential|private[_-]?key).*)$|\.(?:pem|key|p12|pfx|jks|keystore|ovpn)$/i;
const SENSITIVE_HEADER_RE = /auth|token|key|secret|cookie|pass|session|signature/i;

export function isSensitiveFilePath(relPath) {
  return SENSITIVE_FILE_RE.test(String(relPath || '').trim());
}

export function isSensitiveHeaderKey(headerName) {
  return SENSITIVE_HEADER_RE.test(String(headerName || '').trim());
}

export const UI_THEME_CHOICES = Object.freeze([
  { value: 'auto', label: 'Auto (Follow Host)' },
  { value: 'dark', label: 'Dark (Matte Carbon)' },
  { value: 'black', label: 'Black (OLED)' },
  { value: 'light', label: 'Light (Cool Alabaster)' },
  { value: 'tokyo-night', label: 'Tokyo Night' },
  { value: 'catppuccin-mocha', label: 'Catppuccin Mocha' },
  { value: 'nord', label: 'Nord' },
  { value: 'gruvbox-dark', label: 'Gruvbox Dark' },
  { value: 'dracula', label: 'Dracula' },
  { value: 'solarized-dark', label: 'Solarized Dark' },
  { value: 'solarized-light', label: 'Solarized Light' },
  { value: 'warm-ivory', label: 'Warm Ivory (Paper Studio)' },
]);

export const WORKBENCH_LAYOUT_CHOICES = Object.freeze([
  { value: 'classic', label: 'Classic IDE (Side Activity Rail)' },
  { value: 'compact', label: 'Compact Top-Rail (Space Saving)' },
  { value: 'focus', label: 'Focus Drawer (100% Canvas + Overlay)' },
]);

export const SIDEBAR_MODE_CHOICES = Object.freeze([
  { value: 'auto', label: 'Auto (Overlay When Narrow)' },
  { value: 'docked', label: 'Docked (Non-Overlay)' },
  { value: 'overlay', label: 'Overlay (Slide-Over Drawer)' },
]);

export const SIDEBAR_SIDE_CHOICES = Object.freeze([
  { value: 'right', label: 'Right' },
  { value: 'left', label: 'Left' },
]);

export const TERMINAL_POSITION_CHOICES = Object.freeze([
  { value: 'bottom', label: 'Bottom' },
  { value: 'right', label: 'Right (Beside Editor)' },
]);

let SETTING_INDEX = null;

/** Every setting in the schema with its allowed select values, built once (the schema is static). */
function settingIndex() {
  if (!SETTING_INDEX) {
    SETTING_INDEX = SETTINGS_SCHEMA.flatMap((sec) => sec.items)
      .filter((it) => it.key)
      .map((item) => ({
        item,
        allowed: item.type === 'select' ? new Set(item.options.map((o) => String(o.value))) : null,
      }));
  }
  return SETTING_INDEX;
}

function sanitizeSettingValue({ item, allowed }, raw) {
  const fallback = DEFAULT_SETTINGS[item.key];
  switch (item.type) {
    case 'toggle':
      return typeof raw === 'boolean' ? raw : fallback;
    case 'text':
      return typeof raw === 'string' ? raw.slice(0, item.maxLength ?? 2000) : fallback;
    case 'number': {
      if (raw === null || raw === undefined || raw === '') return fallback;
      const n = Math.round(Number(raw));
      if (!Number.isFinite(n)) return fallback;
      return Math.min(item.max, Math.max(item.min, n));
    }
    case 'select': {
      if (item.numeric) {
        const n = Number(raw);
        return allowed.has(String(n)) ? n : fallback;
      }
      return typeof raw === 'string' && allowed.has(raw) ? raw : fallback;
    }
    default:
      return fallback;
  }
}

/**
 * Clamp and validate persisted settings. The rules come from SETTINGS_SCHEMA (toggle, select options, text length,
 * number range), so a new setting only needs a default and a schema item.
 */
export function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const clean = {};
  for (const entry of settingIndex()) clean[entry.item.key] = sanitizeSettingValue(entry, src[entry.item.key]);
  clean.settingsVersion = DEFAULT_SETTINGS.settingsVersion;
  return clean;
}

const IS_MAC_PLATFORM = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || '');

/** VS Code's line height for a font size: round(1.5 × size) on macOS, 1.35 × elsewhere. */
export function computeCodeLineHeight(fontSize, { mac = IS_MAC_PLATFORM } = {}) {
  return Math.round(Number(fontSize || DEFAULT_SETTINGS.editorFontSize) * (mac ? 1.5 : 1.35));
}

function safeLocalStorage() {
  try {
    return globalThis?.localStorage ?? null;
  } catch {
    return null; // sandboxed frame without allow-same-origin
  }
}

export function loadSettings(storage = safeLocalStorage()) {
  let parsed = null;
  let legacyWordWrap;
  try {
    const raw = storage?.getItem?.(SETTINGS_STORAGE_KEY);
    if (raw) parsed = JSON.parse(raw);
    const wrapRaw = storage?.getItem?.(WORD_WRAP_STORAGE_KEY);
    if (wrapRaw === '1' || wrapRaw === '0') legacyWordWrap = wrapRaw === '1';
  } catch {
    // Ignore storage access or JSON errors in sandboxed frames
  }
  const next = sanitizeSettings(parsed);
  // Settings saved before the Monaco editor kept the old 13.5px default: move them to VS Code's 12px
  // (and the old 2-space Tab Size default to VS Code's 4; indentation is still detected per file)
  if (parsed && !(Number(parsed.settingsVersion) >= 2)) {
    if (Number(parsed.editorFontSize) === 13.5) next.editorFontSize = DEFAULT_SETTINGS.editorFontSize;
    if (Number(parsed.tabSize) === 2) next.tabSize = DEFAULT_SETTINGS.tabSize;
  }
  if (parsed && !(Number(parsed.settingsVersion) >= 3)) {
    if (Number(parsed.terminalFontSize) === 12.5) next.terminalFontSize = DEFAULT_SETTINGS.terminalFontSize;
  }
  // Keep legacy sidekick:wordWrap in sync when settings JSON has not saved it yet
  if (parsed?.wordWrap === undefined && legacyWordWrap !== undefined) {
    next.wordWrap = legacyWordWrap;
  }
  return next;
}

export function saveSettings(settings, storage = safeLocalStorage()) {
  const clean = sanitizeSettings(settings);
  try {
    storage?.setItem?.(SETTINGS_STORAGE_KEY, JSON.stringify(clean));
    storage?.setItem?.(WORD_WRAP_STORAGE_KEY, clean.wordWrap ? '1' : '0');
  } catch {
    // Ignore storage errors in sandboxed frames
  }
  return clean;
}

export const SETTINGS_SCHEMA = [
  {
    id: 'appearance',
    title: 'Appearance & Privacy',
    items: [
      {
        key: 'theme',
        label: 'Color Theme',
        description: 'Follow Antigravity host theme automatically or choose a dark or light workbench palette.',
        type: 'select',
        options: UI_THEME_CHOICES,
      },
      {
        key: 'workbenchLayout',
        label: 'Workbench Layout',
        description: 'Compact moves the navigation rail to a 34px top bar; Focus gives full-width canvas with slide-over sidebar.',
        type: 'select',
        options: WORKBENCH_LAYOUT_CHOICES,
      },
      {
        key: 'sidebarMode',
        label: 'Sidebar Behavior',
        description: 'Keep sidebar docked side-by-side, float as an overlay drawer, or auto-switch to overlay when the panel is narrow.',
        type: 'select',
        options: SIDEBAR_MODE_CHOICES,
      },
      {
        key: 'followView',
        label: 'Editor Follows the Page',
        description: 'Picking a page in the activity bar also shows its last open tab (Services opens its table). Off keeps the current tab.',
        type: 'toggle',
      },
      {
        key: 'sidebarSide',
        label: 'Sidebar Position',
        description: 'Dock the primary sidebar and activity rail on the right or left edge of the workbench.',
        type: 'select',
        options: SIDEBAR_SIDE_CHOICES,
      },
      {
        key: 'terminalPosition',
        label: 'Terminal Position',
        description: 'Dock the integrated terminal drawer below the editor or beside it on wide viewports.',
        type: 'select',
        options: TERMINAL_POSITION_CHOICES,
      },
      {
        key: 'privacyMode',
        label: 'Privacy Mode (Share Screen)',
        description: 'Mask tokens, hosts, VPN keys, and .env files by default; hover or focus to peek (⌥⌘P).',
        type: 'toggle',
      },
    ],
  },
  {
    id: 'explorer',
    title: 'Explorer',
    items: [
      {
        key: 'explorerCompactFolders',
        label: 'Compact Folders',
        description: 'Render single-child folder chains (src/ui/views) in one row.',
        type: 'toggle',
      },
      {
        key: 'explorerFileNesting',
        label: 'File Nesting',
        description: 'Nest related files under their parent (a.ts → a.js, package.json → lockfiles), like VS Code explorer.fileNesting.',
        type: 'toggle',
      },
      {
        key: 'explorerAutoReveal',
        label: 'Auto Reveal',
        description: 'Reveal and select the active editor file in the Explorer.',
        type: 'toggle',
      },
      {
        key: 'explorerStickyScroll',
        label: 'Sticky Scroll',
        description: 'Pin the parent folders of the first visible row to the top of the tree while scrolling.',
        type: 'toggle',
      },
      {
        key: 'explorerIndentGuides',
        label: 'Indent Guides',
        description: 'When to render tree indent guides.',
        type: 'select',
        options: [
          { value: 'onHover', label: 'On Hover' },
          { value: 'always', label: 'Always' },
          { value: 'none', label: 'None' },
        ],
      },
      {
        key: 'explorerDensity',
        label: 'Row Density',
        description:
          'Applies to the lists on every page. Comfortable is slightly roomier than VS Code; Compact matches its 22px rows.',
        type: 'select',
        options: [
          { value: 'comfortable', label: 'Comfortable' },
          { value: 'compact', label: 'Compact (VS Code)' },
        ],
      },
      {
        key: 'explorerConfirmDelete',
        label: 'Confirm Delete',
        description: 'Ask before moving files to the Trash.',
        type: 'toggle',
      },
      {
        key: 'explorerConfirmDragAndDrop',
        label: 'Confirm Drag and Drop',
        description: 'Ask before moving files and folders by drag and drop.',
        type: 'toggle',
      },
      {
        key: 'explorerProblems',
        label: 'Problem Decorations',
        description: 'Mark files with syntax errors (JS/TS/JSX/CSS/JSON/Svelte/Vue script) in red. Lightweight: no language server.',
        type: 'toggle',
      },
      {
        key: 'filesExclude',
        label: 'Files: Exclude',
        description: 'Comma-separated glob patterns hidden from the Explorer (VS Code files.exclude).',
        type: 'text',
      },
    ],
  },
  {
    id: 'scm',
    title: 'Source Control',
    items: [
      {
        key: 'commitLanguage',
        label: 'Commit Message Language',
        description: 'Auto follows the language of recent commits in the repository.',
        type: 'select',
        options: [
          { value: 'auto', label: 'Auto (from history)' },
          { value: 'en', label: 'English' },
          { value: 'id', label: 'Bahasa Indonesia' },
        ],
      },
      {
        key: 'commitBatchTrailer',
        label: 'Batch Trailer on Split Commits',
        description: 'Add a "Batch: …" line to every commit made by Split & Commit by Feature.',
        type: 'toggle',
      },
      {
        key: 'gitQuickDiff',
        label: 'Gutter Change Indicators',
        description: 'Show added / modified / deleted bars next to line numbers (VS Code quick diff).',
        type: 'toggle',
      },
      {
        key: 'gitBlameHover',
        label: 'Blame Hover',
        description: 'Show commit details when hovering the inline blame of the current line (GitLens).',
        type: 'toggle',
      },
    ],
  },
  {
    id: 'editor',
    title: 'Code Editor',
    items: [
      {
        key: 'editorFontSize',
        label: 'Editor Font Size',
        description: 'Font size in pixels for code viewer and editor.',
        type: 'select',
        numeric: true,
        options: [12, 13, 13.5, 14, 15, 16].map((n) => ({ value: String(n), label: `${n} px` })),
      },
      {
        key: 'tabSize',
        label: 'Tab Size',
        description: 'Tab width and spaces per indent when a file has no indentation to detect (VS Code default: 4).',
        type: 'select',
        numeric: true,
        options: [
          { value: '2', label: '2 spaces' },
          { value: '4', label: '4 spaces' },
        ],
      },
      {
        key: 'wordWrap',
        label: 'Word Wrap',
        description: 'Wrap long lines inside the code editor (⌥Z).',
        type: 'toggle',
      },
      {
        key: 'autoSave',
        label: 'Auto Save',
        description: 'Save local files automatically. Untitled and server (SFTP) files are never auto saved.',
        type: 'select',
        options: [
          { value: 'off', label: 'Off' },
          { value: 'afterDelay', label: 'After Delay (1s)' },
          { value: 'onFocusChange', label: 'On Focus Change' },
        ],
      },
      {
        key: 'previewTabs',
        label: 'Preview Tabs',
        description: 'A single click opens a file in a reusable italic tab; editing or double-click keeps it.',
        type: 'toggle',
      },
    ],
  },
  {
    id: 'terminal',
    title: 'Terminal & SSH',
    items: [
      {
        key: 'terminalTheme',
        label: 'Terminal Theme',
        description: 'Color scheme applied to both the built-in terminal and SSH sessions.',
        type: 'select',
        options: [
          { value: 'auto', label: 'Auto (Follow App Theme)' },
          ...Object.entries(TERMINAL_THEMES).map(([value, entry]) => ({
            value,
            label: entry.label,
          })),
        ],
      },
      {
        key: 'terminalFontSize',
        label: 'Terminal Font Size',
        description: 'Font size in pixels for integrated terminal and SSH tabs.',
        type: 'select',
        numeric: true,
        options: [11, 12, 12.5, 13, 14, 15].map((n) => ({ value: String(n), label: `${n} px` })),
      },
      {
        key: 'terminalCursorBlink',
        label: 'Cursor Blink',
        description: 'Enable blinking cursor in local terminal and SSH sessions.',
        type: 'toggle',
      },
      {
        key: 'agentTerminalMode',
        label: 'Agent Commands',
        description:
          'When the agent may act without asking. Smart: read-only commands such as ls, git status and git diff run directly; other commands, Docker actions and killing processes wait for you. Strict: every command waits. Free: no protection for local terminals, Docker or processes (SSH tabs still follow Smart).',
        type: 'select',
        options: [
          { value: 'smart', label: 'Smart (ask for changes)' },
          { value: 'strict', label: 'Strict (always ask)' },
          { value: 'free', label: 'Free (never ask)' },
        ],
      },
      {
        key: 'terminalShellIntegration',
        label: 'Shell Integration',
        description:
          "Load VS Code's shell integration in new zsh and bash terminals: command decorations, sticky scroll and ⌘↑ / ⌘↓ command navigation. Your own ~/.zshrc and ~/.bashrc still run first.",
        type: 'toggle',
      },
    ],
  },
  {
    id: 'api',
    title: 'API Client',
    items: [
      {
        key: 'apiInlineUploadMb',
        label: 'Inline Upload Limit',
        description:
          'Largest file the file chooser can attach to a multipart body. It travels inline with the request, so keep it modest; bigger files can be attached by workspace-relative path instead.',
        type: 'number',
        unit: 'MB',
        ...API_LIMIT_SPECS.apiInlineUploadMb,
      },
      {
        key: 'apiPathUploadMb',
        label: 'Workspace File Upload Limit',
        description: 'Largest file attached to a multipart body by workspace-relative path.',
        type: 'number',
        unit: 'MB',
        ...API_LIMIT_SPECS.apiPathUploadMb,
      },
      {
        key: 'apiTimeoutSeconds',
        label: 'Request Timeout',
        description: 'How long a request may run before it is cancelled. Applies to Send, collection runs and agent requests.',
        type: 'number',
        unit: 's',
        ...API_LIMIT_SPECS.apiTimeoutSeconds,
      },
      {
        key: 'apiResponsePreviewKb',
        label: 'Response Preview Size',
        description:
          'How much of a response body is kept for the preview; the rest is cut off and marked as truncated. Responses return through a 1 MiB channel, which sets the maximum.',
        type: 'number',
        unit: 'KB',
        ...API_LIMIT_SPECS.apiResponsePreviewKb,
      },
      {
        key: 'apiFollowRedirects',
        label: 'Follow Redirects',
        description: 'Follow 3xx redirects automatically when you send a request. Agent requests never follow redirects.',
        type: 'toggle',
      },
      {
        key: 'apiVerifyTls',
        label: 'Verify TLS Certificates',
        description:
          'Turn off only for local or staging servers with a self-signed certificate. Applies to requests you send yourself; agent requests always verify.',
        type: 'toggle',
      },
    ],
  },
  {
    id: 'database',
    title: 'Database',
    items: [
      {
        key: 'dbQueryLimit',
        label: 'Default Row Limit',
        description: 'Default LIMIT used when opening new table or SQL runner tabs.',
        type: 'select',
        numeric: true,
        options: [50, 100, 200, 500].map((n) => ({ value: String(n), label: `${n} rows` })),
      },
      {
        key: 'dbStatementTimeoutSeconds',
        label: 'Query Timeout',
        description: 'How long a query may run before it is cancelled (PostgreSQL and MongoDB). Raise it for slow reports.',
        type: 'number',
        unit: 's',
        ...DB_LIMIT_SPECS.dbStatementTimeoutSeconds,
      },
      {
        key: 'dbConnectTimeoutSeconds',
        label: 'Connect Timeout',
        description: 'How long to wait for a connection, SSH tunnel included, before giving up. Raise it for slow VPN or remote hosts.',
        type: 'number',
        unit: 's',
        ...DB_LIMIT_SPECS.dbConnectTimeoutSeconds,
      },
      {
        key: 'dbIdleDisconnectMinutes',
        label: 'Idle Disconnect',
        description: 'Close an unused connection after this many minutes. It reconnects on the next query.',
        type: 'number',
        unit: 'min',
        ...DB_LIMIT_SPECS.dbIdleDisconnectMinutes,
      },
      {
        key: 'dbMaxCellChars',
        label: 'Max Cell Length',
        description: 'Longer text and JSON values are cut off in result grids and marked as clipped.',
        type: 'number',
        unit: 'chars',
        ...DB_LIMIT_SPECS.dbMaxCellChars,
      },
    ],
  },
  {
    id: 'files',
    title: 'Files & Preview',
    items: [
      {
        key: 'filePdfMaxMb',
        label: 'PDF Preview Limit',
        description: 'Largest PDF opened in the built-in viewer.',
        type: 'number',
        unit: 'MB',
        ...FILE_LIMIT_SPECS.filePdfMaxMb,
      },
      {
        key: 'fileDocxMaxMb',
        label: 'Word Preview Limit',
        description: 'Largest .docx opened in the built-in viewer.',
        type: 'number',
        unit: 'MB',
        ...FILE_LIMIT_SPECS.fileDocxMaxMb,
      },
      {
        key: 'fileXlsxMaxMb',
        label: 'Spreadsheet Preview Limit',
        description: 'Largest .xlsx opened in the built-in viewer.',
        type: 'number',
        unit: 'MB',
        ...FILE_LIMIT_SPECS.fileXlsxMaxMb,
      },
      {
        key: 'fileSftpEditMb',
        label: 'Remote Edit Limit',
        description: 'Largest remote (SFTP) file that can be opened and saved in the editor. Larger files can still be downloaded.',
        type: 'number',
        unit: 'MB',
        ...FILE_LIMIT_SPECS.fileSftpEditMb,
      },
      {
        key: 'fileImagePreviewKb',
        label: 'Image Preview Limit',
        description: 'Largest image shown inline. It travels through a 1 MiB channel, which sets the maximum.',
        type: 'number',
        unit: 'KB',
        ...FILE_LIMIT_SPECS.fileImagePreviewKb,
      },
    ],
  },
  {
    id: 'developer',
    title: 'Developer',
    items: [
      {
        key: 'autoCheckUpdates',
        label: 'Automatically Check for Updates',
        description: 'Check the Sidekick remote repository in the background and show an Update button when a newer revision is available.',
        type: 'toggle',
      },
      {
        key: 'showReloadPlugin',
        label: 'Show Reload Plugin Button',
        description: 'Pin the Reload & Rebuild Plugin icon to the Activity Bar (shortcut ⌥⇧⌘R always works).',
        type: 'toggle',
      },
      {
        key: 'showSystemStats',
        label: 'Usage in Status Bar',
        description: 'Show CPU, memory and the remaining AI quota in the status bar (click for the detailed Usage tab). Polls only while the panel is visible.',
        type: 'toggle',
      },
    ],
  },
];

export function filterSettingsSections(query, sections = SETTINGS_SCHEMA) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return sections;
  return sections
    .map((sec) => ({
      ...sec,
      items: sec.items.filter(
        (it) =>
          sec.title.toLowerCase().includes(q) ||
          it.label.toLowerCase().includes(q) ||
          it.description.toLowerCase().includes(q),
      ),
    }))
    .filter((sec) => sec.items.length > 0);
}

function renderTerminalPreviewHtml(settings) {
  const docTheme = typeof document !== 'undefined' ? document.documentElement.dataset.theme : 'dark';
  const t = resolveXtermTheme(settings.terminalTheme, docTheme);
  const blinkCls = settings.terminalCursorBlink ? 'blink' : '';
  return `
    <div id="settingsTermPreview" class="settings-term-preview" style="background:${esc(t.background)};color:${esc(t.foreground)};font-size:${Number(settings.terminalFontSize) || 12}px">
      <div class="settings-term-line"><span style="color:${esc(t.green)}">➜</span> <span style="color:${esc(t.cyan)}">sidekick</span> <span style="color:${esc(t.blue)}">git:(</span><span style="color:${esc(t.red)}">main</span><span style="color:${esc(t.blue)}">)</span> npm test</div>
      <div class="settings-term-line"><span style="color:${esc(t.green)}">✔</span> <span style="color:${esc(t.foreground)}">68 passed</span> <span style="color:${esc(t.brightBlack)}">(1.6s)</span> · <span style="color:${esc(t.yellow)}">ssh prod</span> · <span style="color:${esc(t.magenta)}">zsh</span></div>
      <div class="settings-term-line"><span style="color:${esc(t.green)}">➜</span> <span style="color:${esc(t.cyan)}">sidekick</span> <span class="settings-term-cursor ${blinkCls}" style="background:${esc(t.cursor)}"></span></div>
    </div>
  `;
}

function numberHint(it) {
  const unit = it.unit ? ` ${it.unit}` : '';
  return `Default ${DEFAULT_SETTINGS[it.key]}${unit} · ${it.min}–${it.max}${unit}`;
}

function renderNumberControlHtml(it, val) {
  const id = `setting-${it.key}`;
  return `<div class="settings-number">
      <input type="number" id="${esc(id)}" class="settings-number-input" data-setting-key="${esc(it.key)}" data-setting-type="number" min="${it.min}" max="${it.max}" step="1" inputmode="numeric" value="${esc(val ?? '')}" aria-label="${esc(it.label)}" aria-describedby="${esc(id)}-err" />
      ${it.unit ? `<span class="settings-number-unit" aria-hidden="true">${esc(it.unit)}</span>` : ''}
    </div>
    <div class="settings-row-error" id="${esc(id)}-err" role="alert" hidden></div>`;
}

export function createSettingsController({
  state,
  onSettingsChange,
  persistSettings,
  onReloadPlugin,
  isReloading,
  getUpdateState,
  onCheckUpdate,
  onUpdatePlugin,
  renderAll,
  showToast,
}) {
  let settings = loadSettings();
  let draft = { ...settings };
  let filterQuery = '';
  let activeSection = SETTINGS_SCHEMA[0].id;
  let confirmReload = false;

  function getSettings() {
    return settings;
  }

  function getDraft() {
    return draft;
  }

  function isDirty() {
    return JSON.stringify(sanitizeSettings(draft)) !== JSON.stringify(sanitizeSettings(settings));
  }

  function hydrateSettings(remoteSettings, { force = false } = {}) {
    if (!remoteSettings || typeof remoteSettings !== 'object') return false;
    if (Object.keys(remoteSettings).length === 0) return false;
    if (isDirty() && !force) return false;
    const next = sanitizeSettings({ ...settings, ...remoteSettings });
    if (JSON.stringify(next) === JSON.stringify(settings)) return false;
    settings = saveSettings(next);
    draft = { ...settings };
    onSettingsChange?.(settings, 'hydrate');
    if (state.activeTabKey === 'settings') renderAll?.();
    return true;
  }

  function updateSetting(key, value) {
    settings = saveSettings({ ...settings, [key]: value });
    draft = { ...draft, [key]: settings[key] };
    onSettingsChange?.(settings, key);
    persistSettings?.(settings);
  }

  function setDraftSetting(key, value) {
    draft = sanitizeSettings({ ...draft, [key]: value });
  }

  function saveDraft() {
    settings = saveSettings(draft);
    draft = { ...settings };
    onSettingsChange?.(settings, 'save');
    persistSettings?.(settings);
    showToast?.('Settings saved');
  }

  function discardDraft() {
    draft = { ...settings };
  }

  function resetDraftToDefaults() {
    draft = { ...DEFAULT_SETTINGS };
  }

  function resetDefaults() {
    settings = saveSettings({ ...DEFAULT_SETTINGS });
    draft = { ...settings };
    onSettingsChange?.(settings, 'reset');
    persistSettings?.(settings);
    showToast?.('Settings reset to defaults');
  }

  function openSettingsTab() {
    const key = 'settings';
    let tab = state.tabs.find((t) => t.key === key);
    if (!tab) {
      tab = {
        key,
        kind: 'settings',
        workspace: null,
        workspaceName: 'Sidekick',
        relPath: 'Settings',
        name: 'Settings',
        loading: false,
        error: null,
      };
      state.tabs.push(tab);
    }
    state.activeTabKey = key;
    if (state.isNarrow) state.narrowMode = 'viewer';
    renderAll();
    return tab;
  }

  function syncFooterControls() {
    const dirty = isDirty();
    const cancelBtn = document.getElementById('btnSettingsCancel');
    const saveBtn = document.getElementById('btnSettingsSave');
    const hint = document.getElementById('settingsDirtyHint');
    if (cancelBtn) cancelBtn.disabled = !dirty;
    if (saveBtn) saveBtn.disabled = !dirty;
    if (hint) {
      hint.className = `settings-dirty-hint ${dirty ? 'dirty' : ''}`;
      hint.textContent = dirty ? 'Unsaved changes — click Save to apply' : 'All changes saved';
    }
  }

  /** A number field only reaches the draft while its value is a whole number inside the allowed range. */
  function bindNumberInput(el) {
    const key = el.dataset.settingKey;
    const min = Number(el.min);
    const max = Number(el.max);
    const box = el.closest('.settings-number');
    const err = el.closest('.settings-row-control')?.querySelector('.settings-row-error');
    const validate = () => {
      const raw = el.value.trim();
      const n = Number(raw);
      const ok = raw !== '' && Number.isInteger(n) && n >= min && n <= max;
      box?.classList.toggle('invalid', !ok);
      el.setAttribute('aria-invalid', ok ? 'false' : 'true');
      if (err) {
        err.hidden = ok;
        err.textContent = ok ? '' : `Enter a whole number from ${min} to ${max}.`;
      }
      return ok ? n : null;
    };
    el.oninput = () => {
      const n = validate();
      if (n === null) return;
      setDraftSetting(key, n);
      syncFooterControls();
    };
    el.onchange = () => {
      if (validate() !== null) return;
      el.value = String(draft[key]); // keep the last valid value instead of an unusable one
      validate();
    };
  }

  function renderSettingsTabBody(_tab, body, { resetScroll = false } = {}) {
    body.classList.add('settings-mode');
    const prevScroll = body.scrollTop;
    const searching = filterQuery.trim().length > 0;
    const matched = filterSettingsSections(filterQuery);
    if (!SETTINGS_SCHEMA.some((sec) => sec.id === activeSection)) activeSection = SETTINGS_SCHEMA[0].id;
    // One category at a time, like the VS Code settings tree; a search shows every matching category instead
    const sections = searching ? matched : matched.filter((sec) => sec.id === activeSection);
    const dirty = isDirty();

    const sectionsHtml = sections.length
      ? sections
          .map(
            (sec) => `
        <section class="settings-section" data-section="${esc(sec.id)}">
          <h3 class="settings-section-title">${esc(sec.title)}</h3>
          <div class="settings-rows">
            ${sec.items
              .map((it) => {
                const val = draft[it.key];
                const controlHtml =
                  it.type === 'number'
                    ? renderNumberControlHtml(it, val)
                    : it.type === 'text'
                    ? `<input type="text" class="settings-text" data-setting-key="${esc(it.key)}" value="${esc(val ?? '')}" spellcheck="false" autocomplete="off" aria-label="${esc(it.label)}" />`
                    : it.type === 'toggle'
                    ? `<label class="settings-toggle">
                        <input type="checkbox" data-setting-key="${esc(it.key)}" ${val ? 'checked' : ''} aria-label="${esc(it.label)}" />
                        <span class="settings-toggle-track"></span>
                      </label>`
                    : `<div class="settings-select-wrap">
                        <select class="settings-select" data-setting-key="${esc(it.key)}" data-numeric="${it.numeric ? '1' : '0'}" aria-label="${esc(it.label)}">
                          ${it.options
                            .map(
                              (opt) =>
                                `<option value="${esc(opt.value)}" ${String(val) === String(opt.value) ? 'selected' : ''}>${esc(opt.label)}</option>`,
                            )
                            .join('')}
                        </select>
                        <svg class="sk-select-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                          <path d="M4.5 6.25L8 9.75L11.5 6.25" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                        </svg>
                      </div>`;
                return `
                  <div class="settings-row">
                    <div class="settings-row-info">
                      <div class="settings-row-label">${esc(it.label)}</div>
                      <div class="settings-row-desc">${esc(it.description)}</div>
                      ${it.type === 'number' ? `<div class="settings-row-hint">${esc(numberHint(it))}</div>` : ''}
                    </div>
                    <div class="settings-row-control">${controlHtml}</div>
                  </div>`;
              })
              .join('')}
            ${
              sec.id === 'terminal'
                ? `<div class="settings-row settings-row-preview">${renderTerminalPreviewHtml(draft)}</div>`
                : ''
            }
            ${
              sec.id === 'developer'
                ? (() => {
                    const u = getUpdateState?.() || {};
                    const verLabel = u.currentVersion ? `v${u.currentVersion}` : 'current';
                    const shaLabel = u.localSha ? ` (${u.localSha})` : '';
                    let statusDesc = `Installed ${verLabel}${shaLabel}.`;
                    if (u.updating) {
                      statusDesc = 'Updating Sidekick and rebuilding UI…';
                    } else if (u.checking) {
                      statusDesc = `Checking for updates (${verLabel}${shaLabel})…`;
                    } else if (u.updateAvailable) {
                      const target = u.remoteSha || (u.remoteVersion ? `v${u.remoteVersion}` : 'latest');
                      const summary = u.latestSummary ? ` — ${u.latestSummary}` : '';
                      statusDesc = `Update available: ${target}${summary}${u.dirty ? ' (commit or stash local edits first)' : ''}`;
                    } else if (u.error) {
                      statusDesc = `Last check failed: ${u.error}`;
                    } else if (u.checkedAt) {
                      statusDesc = `Up to date (${verLabel}${shaLabel}).`;
                    }
                    return `
                  <div class="settings-row">
                    <div class="settings-row-info">
                      <div class="settings-row-label">Sidekick Updates</div>
                      <div class="settings-row-desc">${esc(statusDesc)}</div>
                    </div>
                    <div class="settings-row-control settings-row-actions">
                      <button type="button" id="btnSettingsCheckUpdate" class="btn-sm secondary" ${u.checking || u.updating ? 'disabled' : ''}>${u.checking ? 'Checking…' : 'Check for Updates'}</button>
                      ${
                        u.updateAvailable
                          ? `<button type="button" id="btnSettingsUpdatePlugin" class="btn-sm primary" ${u.updating ? 'disabled' : ''}>${u.updating ? 'Updating…' : 'Update'}</button>`
                          : ''
                      }
                    </div>
                  </div>
                  <div class="settings-row">
                    <div class="settings-row-info">
                      <div class="settings-row-label">Reload & Rebuild Plugin</div>
                      <div class="settings-row-desc">${
                        confirmReload && !isReloading?.() && !u.updating
                          ? 'Rebuild UI bundle and reload the Sidekick MCP server? Active DB, SFTP, and port-forward connections will reset.'
                          : 'Rebuild UI bundle and reload the Sidekick MCP server (⌥⇧⌘R).'
                      }</div>
                    </div>
                    <div class="settings-row-control settings-row-actions">
                      ${
                        confirmReload && !isReloading?.() && !u.updating
                          ? `<button type="button" id="btnSettingsReloadCancel" class="btn-sm secondary">Cancel</button>
                      <button type="button" id="btnSettingsReloadConfirm" class="btn-sm primary">Confirm Reload</button>`
                          : `<button type="button" id="btnSettingsReloadPlugin" class="btn-sm secondary" ${isReloading?.() || u.updating ? 'disabled' : ''}>${isReloading?.() ? 'Reloading…' : 'Reload Plugin'}</button>`
                      }
                    </div>
                  </div>`;
                  })()
                : ''
            }
          </div>
        </section>`,
          )
          .join('')
      : '<div class="sidebar-empty">No settings match your filter.</div>';

    const navHtml = (searching ? matched : SETTINGS_SCHEMA)
      .map((sec) => {
        const active = sec.id === activeSection;
        return `<button type="button" class="settings-nav-item${active ? ' active' : ''}" data-settings-nav="${esc(sec.id)}"${active ? ' aria-current="true"' : ''}>
            <span class="settings-nav-label">${esc(sec.title)}</span>
            ${searching ? `<span class="settings-nav-count">${sec.items.length}</span>` : ''}
          </button>`;
      })
      .join('');

    body.innerHTML = `
      <div class="settings-page">
        <div class="settings-header">
          <div class="settings-header-top">
            <div>
              <h2 class="settings-title">Settings</h2>
              <p class="settings-subtitle">Global preferences across all Sidekick panels & workspaces.</p>
            </div>
            <button type="button" id="btnSettingsReset" class="btn-sm secondary">Reset Defaults</button>
          </div>
          <div class="input-wrap settings-search-wrap">
            <input id="settingsSearchInput" type="search" placeholder="Search settings…" value="${esc(filterQuery)}" autocomplete="off" spellcheck="false" aria-label="Search settings" />
          </div>
        </div>
        <div class="settings-layout">
          <nav class="settings-nav" aria-label="Settings categories">${navHtml}</nav>
          <div class="settings-content">${sectionsHtml}</div>
        </div>
        <div class="settings-footer">
          <span id="settingsDirtyHint" class="settings-dirty-hint ${dirty ? 'dirty' : ''}">
            ${dirty ? 'Unsaved changes — click Save to apply' : 'All changes saved'}
          </span>
          <div class="settings-footer-actions">
            <button type="button" id="btnSettingsCancel" class="btn-sm secondary" ${dirty ? '' : 'disabled'}>Cancel</button>
            <button type="button" id="btnSettingsSave" class="btn-sm primary" ${dirty ? '' : 'disabled'}>Save</button>
          </div>
        </div>
      </div>
    `;

    body.scrollTop = resetScroll ? 0 : prevScroll; // a re-render never jumps the page back

    const navItems = [...body.querySelectorAll('[data-settings-nav]')];
    navItems.forEach((btn, i) => {
      btn.onclick = () => {
        activeSection = btn.dataset.settingsNav;
        if (!searching) {
          renderSettingsTabBody(_tab, body, { resetScroll: true });
          body.querySelector(`[data-settings-nav="${activeSection}"]`)?.focus();
          return;
        }
        // While searching every matching category is listed: jump to it instead of switching
        navItems.forEach((other) => other.classList.toggle('active', other === btn));
        body.querySelector(`[data-section="${activeSection}"]`)?.scrollIntoView?.({ block: 'start' });
      };
      btn.onkeydown = (e) => {
        const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        navItems[i + step]?.click();
      };
    });

    const searchInput = document.getElementById('settingsSearchInput');
    if (searchInput) {
      searchInput.oninput = () => {
        const pos = searchInput.selectionStart;
        filterQuery = searchInput.value;
        renderSettingsTabBody(_tab, body, { resetScroll: true });
        const nextInput = document.getElementById('settingsSearchInput');
        if (nextInput) {
          nextInput.focus();
          if (pos != null) nextInput.setSelectionRange(pos, pos);
        }
      };
    }

    const resetBtn = document.getElementById('btnSettingsReset');
    if (resetBtn) {
      resetBtn.onclick = () => {
        resetDraftToDefaults();
        renderSettingsTabBody(_tab, body);
      };
    }

    const cancelBtn = document.getElementById('btnSettingsCancel');
    if (cancelBtn) {
      cancelBtn.onclick = () => {
        discardDraft();
        renderSettingsTabBody(_tab, body);
        showToast?.('Changes cancelled');
      };
    }

    const saveBtn = document.getElementById('btnSettingsSave');
    if (saveBtn) {
      saveBtn.onclick = () => {
        saveDraft();
        renderSettingsTabBody(_tab, body);
      };
    }

    const checkUpdateBtn = document.getElementById('btnSettingsCheckUpdate');
    if (checkUpdateBtn) {
      checkUpdateBtn.onclick = () => onCheckUpdate?.();
    }

    const updateBtn = document.getElementById('btnSettingsUpdatePlugin');
    if (updateBtn) {
      updateBtn.onclick = () => onUpdatePlugin?.();
    }

    const reloadBtn = document.getElementById('btnSettingsReloadPlugin');
    if (reloadBtn) {
      reloadBtn.onclick = () => {
        confirmReload = true;
        renderSettingsTabBody(_tab, body);
      };
    }

    const reloadCancelBtn = document.getElementById('btnSettingsReloadCancel');
    if (reloadCancelBtn) {
      reloadCancelBtn.onclick = () => {
        confirmReload = false;
        renderSettingsTabBody(_tab, body);
      };
    }

    const reloadConfirmBtn = document.getElementById('btnSettingsReloadConfirm');
    if (reloadConfirmBtn) {
      reloadConfirmBtn.onclick = () => {
        confirmReload = false;
        onReloadPlugin?.();
        renderSettingsTabBody(_tab, body);
      };
    }

    body.querySelectorAll('[data-setting-key]').forEach((el) => {
      if (el.dataset.settingType === 'number') {
        bindNumberInput(el);
        return;
      }
      el.onchange = () => {
        const key = el.dataset.settingKey;
        if (el.type === 'checkbox') {
          setDraftSetting(key, el.checked);
        } else {
          const val = el.dataset.numeric === '1' ? Number(el.value) : el.value;
          setDraftSetting(key, val);
        }
        syncFooterControls();
        if (
          key === 'terminalTheme' ||
          key === 'terminalFontSize' ||
          key === 'terminalCursorBlink' ||
          key === 'theme'
        ) {
          const prevEl = document.getElementById('settingsTermPreview');
          if (prevEl) prevEl.outerHTML = renderTerminalPreviewHtml(draft);
        }
      };
    });
  }

  return {
    getSettings,
    getDraft,
    isDirty,
    hydrateSettings,
    updateSetting,
    setDraftSetting,
    saveDraft,
    discardDraft,
    resetDefaults,
    openSettingsTab,
    renderSettingsTabBody,
  };
}
