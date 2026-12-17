// Explorer view controller: VS Code / Antigravity parity for the file tree.
// Panes (Open Editors, folder roots, Outline, Timeline), multi-select, keyboard navigation,
// find-in-tree, inline new/rename boxes, cut/copy/paste, drag & drop (move/copy, from Finder,
// out to Finder), Trash + Undo/Redo, compact folders, file nesting, gitignored dimming,
// sticky scroll, active indent guides, auto reveal, syntax "Problems" decorations and Compare.
import { wireSashDrag } from './sash_drag.mjs';
import { trapDialogTab } from './focus_trap.mjs';
import {
  ROW_HEIGHT,
  activeGuideKey,
  baseName,
  compileNestingPatterns,
  DEFAULT_NESTING_PATTERNS,
  filterRows,
  flattenRoot,
  fromNow,
  joinRel,
  matchLabel,
  navigate,
  OUTLINE_ICONS,
  outlineSymbols,
  parentRel,
  rangeKeys,
  renameSelection,
  splitKey,
  topLevelKeys,
  treeKey,
  validateEntryName,
} from './explorer_model.mjs';

const UPLOAD_CHUNK = 512 * 1024;
const MAX_STICKY = 7;
const PANE_STORAGE_KEY = 'sidekick:explorerPanes';
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const TREE_MIME = 'application/x-sidekick-tree';

function loadPaneState() {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(PANE_STORAGE_KEY) || 'null');
    if (raw && typeof raw === 'object') return raw;
  } catch {
    // storage unavailable
  }
  return { openEditors: false, outline: false, timeline: false };
}

const PANE_HEIGHT_KEY = 'sidekick:explorerPaneHeights';
const PANE_MIN_HEIGHT = 56;
const PANE_IDS = ['openEditors', 'outline', 'timeline'];

/** A sash moves the border between two neighbouring panes: one grows by what the other loses, neither goes under its minimum. */
export function adjacentHeights(above, below, delta, minAbove = PANE_MIN_HEIGHT, minBelow = PANE_MIN_HEIGHT) {
  const lo = Math.min(0, minAbove - above); // dragging up: `above` may shrink down to its minimum
  const hi = Math.max(0, below - minBelow); // dragging down: `below` may shrink down to its minimum
  const d = Math.round(Math.min(hi, Math.max(lo, Number(delta) || 0)));
  return { above: above + d, below: below - d };
}

function loadPaneHeights() {
  const out = {};
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(PANE_HEIGHT_KEY) || 'null');
    for (const id of PANE_IDS) if (Number(raw?.[id]) >= PANE_MIN_HEIGHT) out[id] = Math.round(Number(raw[id]));
  } catch {
    // storage unavailable
  }
  return out;
}

function savePaneHeights(heights) {
  try {
    globalThis.localStorage?.setItem(PANE_HEIGHT_KEY, JSON.stringify(heights));
  } catch {
    // storage unavailable
  }
}

function savePaneState(panes) {
  try {
    globalThis.localStorage?.setItem(PANE_STORAGE_KEY, JSON.stringify(panes));
  } catch {
    // storage unavailable
  }
}

function bytesToBase64(bytes) {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

function fileUrisFromText(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && /^file:\/\//i.test(l))
    .map((u) => {
      try {
        return decodeURIComponent(new URL(u).pathname).replace(/^\/([A-Za-z]:\/)/, '$1');
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function createExplorerController(deps) {
  const {
    state,
    callTool,
    showToast,
    esc,
    ICONS,
    ci,
    fileIconSvg,
    folderIconFor,
    renderSidebar,
    renderAll,
    refreshWorkspace,
    openFileTab,
    closeTabDirect,
    activateTab,
    closeTab,
    openContextMenu,
    buildPathContextMenuItems,
    buildTabContextMenuItems,
    copyTextToClipboard,
    writeClipboardText,
    getSettings,
    updateSetting,
    openVirtualDiffTab,
    isTabDirty,
    saveAllDirtyTabs,
    findInFolder,
    onSessionChange,
    onProblemsChanged,
  } = deps;

  const ex = {
    selection: new Set(),
    anchorKey: null,
    collapsedNests: new Set(),
    expandedNests: new Set(),
    clipboard: null, // { mode: 'copy' | 'cut', items: [{ ws, rel, isDir }] }
    undo: [],
    redo: [],
    find: { open: false, query: '', filter: false },
    edit: null, // { kind: 'new'|'rename', isDir, ws, parentRel, key?, value, error, warning }
    panes: loadPaneState(),
    paneHeights: loadPaneHeights(), // px per open pane the user resized; the folder tree takes the rest
    problems: new Map(), // fileKey -> [{ severity, message, line, col }]
    problemDirs: new Set(),
    compareSource: null, // { ws, rel }
    timeline: { key: null, loading: false, entries: [], error: null, isRepo: true },
    outlineCache: { key: null, src: null, symbols: [] },
    outlineCollapsed: new Set(),
    lastRevealTabKey: null,
    scrollTop: 0,
    rows: [],
    rowsByKey: new Map(),
    fileServer: null,
    dragAutoExpand: null,
    dialog: null,
    pendingPaste: null,
    problemsTimer: null,
    busy: false,
  };

  // ---------------------------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------------------------

  function opt(name, fallback) {
    const s = getSettings?.() || {};
    return s[name] === undefined ? fallback : s[name];
  }

  let compiledNesting = null;
  let compiledNestingSrc = null;
  function nestingPatterns() {
    if (!opt('explorerFileNesting', false)) return null;
    const src = DEFAULT_NESTING_PATTERNS;
    if (compiledNestingSrc !== src) {
      compiledNesting = compileNestingPatterns(src);
      compiledNestingSrc = src;
    }
    return compiledNesting;
  }

  // ---------------------------------------------------------------------------------------------
  // Rows
  // ---------------------------------------------------------------------------------------------

  function roots() {
    return state.roots.length
      ? state.roots
      : state.workspace
        ? [{ workspace: state.workspace, name: state.workspaceName || 'Workspace', entries: [] }]
        : [];
  }

  function computeRows() {
    const all = [];
    const perRoot = [];
    for (const r of roots()) {
      const rows = state.collapsedRoots.has(r.workspace)
        ? []
        : flattenRoot(r.workspace, {
            treeChildren: state.treeChildren,
            expandedDirs: state.expandedDirs,
            collapsedNests: ex.collapsedNests,
            loadingDirs: state.loadingDirs,
            compactFolders: opt('explorerCompactFolders', true),
            nesting: nestingPatterns(),
          });
      const visible = ex.find.open && ex.find.filter && ex.find.query ? filterRows(rows, ex.find.query) : rows;
      perRoot.push({ root: r, rows: visible });
      all.push(...visible);
    }
    ex.rows = all;
    ex.rowsByKey = new Map(all.map((r) => [r.key, r]));
    return perRoot;
  }

  function focusKey() {
    return state.selectedTreeKey;
  }

  function setFocus(key, { select = true, extend = false, toggle = false } = {}) {
    state.selectedTreeKey = key;
    if (!key) return;
    if (extend && ex.anchorKey) {
      ex.selection = new Set(rangeKeys(ex.rows, ex.anchorKey, key));
    } else if (toggle) {
      if (ex.selection.has(key)) ex.selection.delete(key);
      else ex.selection.add(key);
      ex.anchorKey = key;
    } else if (select) {
      ex.selection = new Set([key]);
      ex.anchorKey = key;
    }
  }

  function selectedKeys() {
    const f = focusKey();
    if (ex.selection.size && (!f || ex.selection.has(f))) return [...ex.selection];
    return f ? [f] : [];
  }

  function rowInfo(key) {
    const row = ex.rowsByKey.get(key);
    if (row) return { ws: row.ws, rel: row.rel, isDir: row.isDir, name: row.name };
    const [ws, rel] = splitKey(key);
    const entries = state.treeChildren.get(treeKey(ws, parentRel(rel))) || [];
    const e = entries.find((x) => x.relPath === rel);
    return { ws, rel, isDir: rel === '' || e?.type === 'dir', name: baseName(rel) || ws.split('/').pop() };
  }

  /** Folder that New/Paste/Drop targets for the given (or focused) item. */
  function targetDirFor(key) {
    if (!key) {
      const r = roots()[0];
      return r ? { ws: r.workspace, dirRel: '' } : null;
    }
    const info = rowInfo(key);
    if (info.isDir) return { ws: info.ws, dirRel: info.rel };
    const row = ex.rowsByKey.get(key);
    if (row?.nestParentKey) return { ws: info.ws, dirRel: parentRel(splitKey(row.nestParentKey)[1]) };
    return { ws: info.ws, dirRel: parentRel(info.rel) };
  }

  async function ensureDirLoaded(ws, rel) {
    const key = treeKey(ws, rel);
    if (state.treeChildren.has(key)) return;
    const res = await callTool('sidekick_list_dir', { workspace: ws, relPath: rel });
    state.treeChildren.set(key, res.entries || []);
  }

  async function expandDir(ws, rel) {
    state.collapsedRoots.delete(ws);
    if (!rel) return;
    const key = treeKey(ws, rel);
    state.expandedDirs.add(key);
    if (!state.treeChildren.has(key)) {
      state.loadingDirs.add(key);
      try {
        await ensureDirLoaded(ws, rel);
      } catch (err) {
        state.expandedDirs.delete(key);
        showToast(err.message, 'error');
      } finally {
        state.loadingDirs.delete(key);
      }
    }
  }

  async function expandPathTo(ws, rel) {
    state.collapsedRoots.delete(ws);
    const parts = String(rel || '').split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      state.expandedDirs.add(treeKey(ws, cur));
      try {
        await ensureDirLoaded(ws, cur);
      } catch {
        return;
      }
    }
  }

  async function toggleRow(row) {
    if (!row) return;
    if (row.isDir) {
      if (state.expandedDirs.has(row.key)) state.expandedDirs.delete(row.key);
      else {
        state.expandedDirs.add(row.key);
        ex.justExpandedKey = row.key;
        renderSidebar();
        await expandDir(row.ws, row.rel);
        ex.justExpandedKey = row.key;
      }
    } else if (row.nestCount) {
      if (ex.collapsedNests.has(row.key)) ex.collapsedNests.delete(row.key);
      else ex.collapsedNests.add(row.key);
    }
    renderSidebar();
  }

  // ---------------------------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------------------------

  function highlightLabel(label, ranges) {
    if (!ranges) return esc(label);
    let out = '';
    let last = 0;
    for (const [a, b] of ranges) {
      out += esc(label.slice(last, a)) + `<span class="tree-hl">${esc(label.slice(a, b))}</span>`;
      last = b;
    }
    return out + esc(label.slice(last));
  }

  function problemsFor(key) {
    return ex.problems.get(key) || null;
  }

  function rowHtml(row, idx, activeGuide, staggerIdx = -1) {
    if (row.placeholder) {
      const pad = 8 + row.depth * 8;
      return `<div class="tree-row muted placeholder" style="padding-left:${pad}px">${guidesHtml(row, activeGuide)}<span class="tree-chevron"></span><span class="tree-name">Loading…</span></div>`;
    }
    const pad = 8 + row.depth * 8;
    const e = row.entry || {};
    const isSel = ex.selection.has(row.key);
    const isFocus = focusKey() === row.key;
    const gitCode = e.gitStatus || null;
    const isCut = ex.clipboard?.mode === 'cut' && ex.clipboard.items.some((it) => treeKey(it.ws, it.rel) === row.key);
    const probs = row.isDir ? null : problemsFor(row.key);
    const dirHasProblems = row.isDir && ex.problemDirs.has(row.key);
    const entering = staggerIdx >= 0;
    const classes = [
      'tree-row',
      isSel ? 'selected' : '',
      isFocus ? 'focused' : '',
      gitCode ? `git-${gitCode}` : '',
      e.muted || e.ignored ? 'muted' : '',
      isCut ? 'cut' : '',
      probs || dirHasProblems ? 'problem-error' : '',
      row.nestParentKey ? 'nested' : '',
      entering ? 'is-row-entering' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const staggerStyle = entering ? `--sk-stagger:${Math.min(staggerIdx, 8) * 14}ms;` : '';
    const expandable = row.isDir || row.nestCount;
    const chevron = expandable ? (row.isOpen ? ICONS.chevronDown : ICONS.chevronRight) : '';
    const icon = row.isDir ? folderIconFor(row.name, row.isOpen) : fileIconSvg(row.name, e.ext || '');
    const query = ex.find.open ? ex.find.query : '';
    let nameHtml;
    if (ex.edit?.kind === 'rename' && ex.edit.key === row.key) {
      nameHtml = editBoxHtml();
    } else if (row.compact) {
      nameHtml = row.compact
        .map(
          (seg) =>
            `<span class="tree-seg" data-seg-rel="${esc(seg.rel)}">${highlightLabel(seg.name, query ? matchLabel(seg.name, query) : null)}</span>`,
        )
        .join('<span class="tree-seg-sep">/</span>');
    } else {
      nameHtml = highlightLabel(row.label, query ? matchLabel(row.label, query) : null);
    }
    const tip = probs
      ? `${row.rel} • ${probs.length} problem${probs.length > 1 ? 's' : ''}: ${probs[0].message} (Ln ${probs[0].line})`
      : e.ignored
        ? `${row.rel} • Ignored`
        : row.rel;
    const decoParts = [];
    if (probs) decoParts.push(`<span class="problem-count" title="${probs.length} problem(s)">${probs.length}</span>`);
    if (row.isDir) {
      if (dirHasProblems) decoParts.push('<span class="git-dot problem-dot" title="Contains problems"></span>');
      else if (e.gitDirty)
        decoParts.push(
          `<span class="git-dot git-${esc(e.gitStatus || 'M')}" title="Contains ${e.gitStatus === 'U' ? 'untracked' : 'modified'} files"></span>`,
        );
    } else if (gitCode) {
      decoParts.push(`<span class="git-code git-${esc(gitCode)}">${esc(gitCode)}</span>`);
    }
    return `<div class="${classes}" role="treeitem" id="tr-${idx}" data-key="${esc(row.key)}" data-ws="${esc(row.ws)}" data-rel="${esc(row.rel)}" data-type="${row.isDir ? 'dir' : 'file'}" data-depth="${row.depth}" aria-level="${row.depth + 1}" aria-selected="${isSel ? 'true' : 'false'}"${expandable ? ` aria-expanded="${row.isOpen ? 'true' : 'false'}"` : ''} style="${staggerStyle}padding-left:${pad}px" title="${esc(tip)}">${guidesHtml(row, activeGuide)}<span class="tree-chevron">${chevron}</span><span class="tree-icon">${icon}</span><span class="tree-name">${nameHtml}</span>${row.nestCount && !row.isOpen ? `<span class="tree-nest-count">${row.nestCount}</span>` : ''}${decoParts.join('')}</div>`;
  }

  function guidesHtml(row, activeGuide) {
    let html = '';
    for (let i = 0; i < row.depth; i++) {
      const active = activeGuide && row.ancestors?.[i] === activeGuide;
      html += `<span class="tree-guide${active ? ' active' : ''}" style="left:${15 + i * 8}px" aria-hidden="true"></span>`;
    }
    return html;
  }

  function editBoxHtml() {
    const e = ex.edit;
    const msg = e.error || e.warning;
    return `<span class="tree-edit-wrap"><input class="tree-edit-input${e.error ? ' invalid' : e.warning ? ' warn' : ''}" id="treeEditInput" type="text" value="${esc(e.value)}" spellcheck="false" autocomplete="off" aria-label="${e.kind === 'rename' ? 'Rename' : e.isDir ? 'New folder name' : 'New file name'}" />${
      msg
        ? `<span class="tree-edit-msg ${e.error ? 'error' : 'warning'}">${esc(msg).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</span>`
        : ''
    }</span>`;
  }

  function newEntryRowHtml(depth, ws) {
    const pad = 8 + depth * 8;
    const icon = ex.edit.isDir ? folderIconFor('folder', false) : fileIconSvg(ex.edit.value || 'file', '');
    return `<div class="tree-row editing" data-ws="${esc(ws)}" style="padding-left:${pad}px"><span class="tree-chevron">${ex.edit.isDir ? ICONS.chevronRight : ''}</span><span class="tree-icon">${icon}</span><span class="tree-name">${editBoxHtml()}</span></div>`;
  }

  /** The sash on the top edge of an open pane (drag up = taller), plus the saved height as a flex basis. */
  function paneSash(id) {
    return `<div class="pane-sash" data-pane-sash="${id}" role="separator" aria-orientation="horizontal" aria-label="Resize ${id}" title="Drag to resize, double-click to reset"></div>`;
  }

  function paneStyle(id) {
    const h = ex.paneHeights[id];
    return h ? ` style="flex:0 1 ${h}px"` : '';
  }

  function paneHeader(id, title, { actions = '', badge = '' } = {}) {
    const open = Boolean(ex.panes[id]);
    return `<div class="section-header pane-header" data-pane-toggle="${id}" role="button" tabindex="0" aria-expanded="${open}"><span class="tree-chevron">${open ? ICONS.chevronDown : ICONS.chevronRight}</span><span class="tree-name">${esc(title)}</span>${badge}<span class="pane-actions">${actions}</span></div>`;
  }

  function renderOpenEditorsPane() {
    const tabs = state.tabs;
    const dirtyCount = tabs.filter((t) => isTabDirty(t)).length;
    const badge = dirtyCount ? `<span class="pane-badge">${dirtyCount} unsaved</span>` : '';
    const actions = `
      <button type="button" class="icon-btn" data-oe-action="saveAll" title="Save All (⌥⌘S)" aria-label="Save All">${ci('save-all')}</button>
      <button type="button" class="icon-btn" data-oe-action="closeAll" title="Close All Editors" aria-label="Close All Editors">${ci('close-all')}</button>`;
    let body = '';
    if (ex.panes.openEditors) {
      body = tabs.length
        ? tabs
            .map((t) => {
              const dirty = isTabDirty(t);
              const active = t.key === state.activeTabKey;
              const desc = t.kind === 'file' && t.relPath?.includes('/') ? parentRel(t.relPath) : t.kind !== 'file' ? t.kind : '';
              return `<div class="tree-row oe-row${active ? ' selected focused' : ''}${dirty ? ' dirty' : ''}" data-oe-key="${esc(t.key)}" title="${esc(t.workspace ? `${t.workspace}/${t.relPath || t.name}` : t.name)}" style="padding-left:22px">
                <button type="button" class="oe-close" data-oe-close="${esc(t.key)}" aria-label="Close ${esc(t.name || '')}">${dirty ? ci('circle-filled', 'oe-dirty') : ''}${ci('close', 'oe-x')}</button>
                <span class="tree-icon">${fileIconSvg(t.relPath || t.name || '', '')}</span>
                <span class="tree-name">${esc(t.name || '')}</span>
                ${desc ? `<span class="tree-desc">${esc(desc)}</span>` : ''}
              </div>`;
            })
            .join('')
        : '<div class="sidebar-empty pane-empty">No editors open.</div>';
    }
    return `<section class="explorer-pane pane-open-editors${ex.panes.openEditors ? ' open' : ''}"${ex.panes.openEditors ? paneStyle('openEditors') : ''}>${ex.panes.openEditors ? paneSash('openEditors') : ''}${paneHeader('openEditors', 'Open Editors', { actions, badge })}${ex.panes.openEditors ? `<div class="pane-body scroller">${body}</div>` : ''}</section>`;
  }

  function activeFileTab() {
    const t = state.tabs.find((x) => x.key === state.activeTabKey);
    return t && t.kind === 'file' && !t.untitled && t.workspace ? t : null;
  }

  function renderOutlinePane() {
    let body = '';
    const actions = `<button type="button" class="icon-btn" data-outline-action="collapse" title="Collapse All" aria-label="Collapse All Outline">${ICONS.collapseAll}</button>`;
    if (ex.panes.outline) {
      const tab = activeFileTab();
      const src = tab ? (typeof tab.editContent === 'string' ? tab.editContent : tab.data?.content) : null;
      if (!tab || typeof src !== 'string') {
        body = '<div class="sidebar-empty pane-empty">The active editor cannot provide outline information.</div>';
      } else {
        if (ex.outlineCache.key !== tab.key || ex.outlineCache.src !== src) {
          ex.outlineCache = { key: tab.key, src, symbols: outlineSymbols(src, tab.name) };
        }
        const symbols = ex.outlineCache.symbols;
        if (!symbols.length) {
          body = '<div class="sidebar-empty pane-empty">No symbols found in document.</div>';
        } else {
          const out = [];
          const walk = (list, depth, path) => {
            for (const s of list) {
              const id = `${path}/${s.name}:${s.line}`;
              const hasKids = s.children.length > 0;
              const open = hasKids && !ex.outlineCollapsed.has(id);
              const curLine = tab.cursorLine || 0;
              out.push(
                `<div class="tree-row outline-row${curLine === s.line ? ' focused' : ''}" data-outline-line="${s.line}" data-outline-id="${esc(id)}" style="padding-left:${8 + depth * 8}px" title="${esc(s.name)} (Ln ${s.line})"><span class="tree-chevron" ${hasKids ? `data-outline-toggle="${esc(id)}"` : ''}>${hasKids ? (open ? ICONS.chevronDown : ICONS.chevronRight) : ''}</span><span class="tree-icon outline-icon kind-${esc(s.kind)}">${ci(OUTLINE_ICONS[s.kind] || 'symbol-misc')}</span><span class="tree-name">${esc(s.name)}</span></div>`,
              );
              if (open) walk(s.children, depth + 1, id);
            }
          };
          walk(symbols, 0, '');
          body = out.join('');
        }
      }
    }
    return `<section class="explorer-pane pane-outline${ex.panes.outline ? ' open' : ''}"${ex.panes.outline ? paneStyle('outline') : ''}>${ex.panes.outline ? paneSash('outline') : ''}${paneHeader('outline', 'Outline', { actions })}${ex.panes.outline ? `<div class="pane-body scroller">${body}</div>` : ''}</section>`;
  }

  function renderTimelinePane() {
    let body = '';
    const actions = `<button type="button" class="icon-btn" data-timeline-action="refresh" title="Refresh" aria-label="Refresh Timeline">${ICONS.refresh}</button>`;
    if (ex.panes.timeline) {
      const tab = activeFileTab();
      if (!tab) {
        body = '<div class="sidebar-empty pane-empty">The active editor cannot provide timeline information.</div>';
      } else {
        const key = treeKey(tab.workspace, tab.relPath);
        if (ex.timeline.key !== key && !ex.timeline.loading) loadTimeline(tab.workspace, tab.relPath);
        if (ex.timeline.loading && ex.timeline.key === key) {
          body = '<div class="sidebar-empty pane-empty">Loading timeline…</div>';
        } else if (ex.timeline.error) {
          body = `<div class="sidebar-empty pane-empty">${esc(ex.timeline.error)}</div>`;
        } else if (!ex.timeline.isRepo) {
          body = '<div class="sidebar-empty pane-empty">No timeline information was provided (file is not in a Git repository).</div>';
        } else if (!ex.timeline.entries.length) {
          body = '<div class="sidebar-empty pane-empty">No timeline information was provided.</div>';
        } else {
          body = ex.timeline.entries
            .map(
              (en, i) =>
                `<div class="tree-row timeline-row" data-timeline-idx="${i}" style="padding-left:22px" title="${esc(`${en.subject}\n${en.author} · ${new Date(en.timestamp).toLocaleString()} · ${en.shortHash}`)}"><span class="tree-icon">${ci('git-commit')}</span><span class="tree-name">${esc(en.subject)}</span><span class="tree-desc">${esc(en.author)}</span><span class="timeline-when">${esc(fromNow(en.timestamp))}</span></div>`,
            )
            .join('');
        }
      }
    }
    return `<section class="explorer-pane pane-timeline${ex.panes.timeline ? ' open' : ''}"${ex.panes.timeline ? paneStyle('timeline') : ''}>${ex.panes.timeline ? paneSash('timeline') : ''}${paneHeader('timeline', 'Timeline', { actions })}${ex.panes.timeline ? `<div class="pane-body scroller">${body}</div>` : ''}</section>`;
  }

  function findWidgetHtml() {
    if (!ex.find.open) return '';
    const count = ex.find.query ? ex.rows.filter((r) => !r.placeholder && matchLabel(r.label, ex.find.query)).length : 0;
    return `<div class="tree-find" role="search">
      <input id="treeFindInput" type="text" value="${esc(ex.find.query)}" placeholder="Type to search" spellcheck="false" autocomplete="off" aria-label="Find in Explorer" />
      <span class="tree-find-count${ex.find.query && !count ? ' none' : ''}">${ex.find.query ? (count ? `${count}` : 'No results') : ''}</span>
      <button type="button" class="icon-btn${ex.find.filter ? ' active' : ''}" id="treeFindFilter" title="${ex.find.filter ? 'Highlight' : 'Filter'}" aria-label="${ex.find.filter ? 'Highlight matches in tree' : 'Filter tree'}" aria-pressed="${ex.find.filter}">${ci('filter')}</button>
      <button type="button" class="icon-btn" id="treeFindClose" title="Close (Escape)" aria-label="Close Find in Explorer">${ci('close')}</button>
    </div>`;
  }

  function render(container) {
    const prevTree = document.getElementById('treeList');
    if (prevTree) ex.scrollTop = prevTree.scrollTop;
    const active = document.activeElement;
    const restore =
      active?.id === 'treeEditInput'
        ? { kind: 'edit', start: active.selectionStart, end: active.selectionEnd }
        : active?.id === 'treeFindInput'
          ? { kind: 'find', start: active.selectionStart, end: active.selectionEnd }
          : active?.id === 'treeList'
            ? { kind: 'tree' }
            : null;

    maybeAutoReveal();
    // Re-check problems when the set of open editors or changed files moves
    const probSig = `${state.tabs.map((t) => t.key).join('|')}#${state.roots.map((r) => `${r.workspace}:${r.git?.totalChanges ?? 0}:${(r.git?.unstaged || []).length}`).join('|')}`;
    if (probSig !== ex.problemsSig) {
      ex.problemsSig = probSig;
      scheduleProblems();
    }
    const perRoot = computeRows();
    const activeGuide = activeGuideKey(ex.rows, focusKey());
    let idx = 0;
    const sections = perRoot.map(({ root, rows }) => {
      const collapsed = state.collapsedRoots.has(root.workspace);
      const rootKey = treeKey(root.workspace, '');
      const rootSel = ex.selection.has(rootKey) ? ' selected' : '';
      const out = [];
      if (ex.edit?.kind === 'new' && ex.edit.ws === root.workspace && ex.edit.parentRel === '' && !collapsed) {
        out.push(newEntryRowHtml(0, root.workspace));
      }
      let stagger = 0;
      const expandedKey = ex.justExpandedKey || null;
      for (const row of rows) {
        const isChildOfExpanded =
          expandedKey &&
          ((expandedKey === rootKey) || (Array.isArray(row.ancestors) && row.ancestors.includes(expandedKey)));
        out.push(rowHtml(row, idx++, activeGuide, isChildOfExpanded ? stagger++ : -1));
        if (ex.edit?.kind === 'new' && ex.edit.ws === row.ws && row.isDir && row.isOpen && row.rel === ex.edit.parentRel) {
          out.push(newEntryRowHtml(row.depth + 1, row.ws));
        }
      }
      return `<div class="section-header root-header${rootSel}" data-toggle-root="${esc(root.workspace)}" data-key="${esc(rootKey)}" title="${esc(root.name)} • ${esc(root.workspace)}"><span class="tree-chevron">${collapsed ? ICONS.chevronRight : ICONS.chevronDown}</span><span class="tree-name">${esc(root.name)}</span></div>${
        collapsed ? '' : out.length ? out.join('') : '<div class="sidebar-empty">Folder is empty.</div>'
      }`;
    });
    ex.justExpandedKey = null;

    // The folder tree only takes the remaining height while a root is expanded; with everything
    // collapsed all pane headers stack at the top.
    const foldersOpen = perRoot.some(({ root }) => !state.collapsedRoots.has(root.workspace));
    container.innerHTML = `<div class="explorer-panes${foldersOpen ? '' : ' folders-collapsed'}">
      <section class="explorer-pane pane-folders">
        ${findWidgetHtml()}
        <div class="tree-sticky" id="treeSticky" aria-hidden="true"></div>
        <div id="treeList" class="tree-list scroller" role="tree" tabindex="0" aria-multiselectable="true" aria-label="Files Explorer">${sections.join('')}</div>
      </section>
      ${renderOpenEditorsPane()}
      ${renderOutlinePane()}
      ${renderTimelinePane()}
    </div>`;

    const tree = document.getElementById('treeList');
    tree.scrollTop = ex.scrollTop;
    const focusRow = focusKey() ? tree.querySelector(`.tree-row[data-key="${CSS.escape(focusKey())}"]`) : null;
    if (focusRow) tree.setAttribute('aria-activedescendant', focusRow.id);
    bindTree(tree);
    bindPanes(container);
    updateSticky(tree);

    if (restore?.kind === 'edit' || (ex.edit && ex.edit.needsFocus)) {
      const inp = document.getElementById('treeEditInput');
      if (inp) {
        inp.focus();
        if (ex.edit.needsFocus) {
          const [a, b] = ex.edit.kind === 'rename' ? renameSelection(ex.edit.value) : [ex.edit.value.length, ex.edit.value.length];
          inp.setSelectionRange(a, b);
          ex.edit.needsFocus = false;
        } else if (restore) inp.setSelectionRange(restore.start, restore.end);
        inp.closest('.tree-row')?.scrollIntoView({ block: 'nearest' });
      }
    } else if (restore?.kind === 'find' || ex.find.needsFocus) {
      const inp = document.getElementById('treeFindInput');
      if (inp) {
        inp.focus();
        const pos = restore ? [restore.start, restore.end] : [inp.value.length, inp.value.length];
        inp.setSelectionRange(pos[0], pos[1]);
        ex.find.needsFocus = false;
      }
    } else if (restore?.kind === 'tree' || ex.wantTreeFocus) {
      tree.focus({ preventScroll: true });
      ex.wantTreeFocus = false;
    }
    if (ex.scrollToFocus) {
      ex.scrollToFocus = false;
      focusRow?.scrollIntoView({ block: 'nearest' });
      updateSticky(tree);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Sticky scroll
  // ---------------------------------------------------------------------------------------------

  function updateSticky(tree) {
    const sticky = document.getElementById('treeSticky');
    if (!sticky) return;
    if (!opt('explorerStickyScroll', true) || tree.scrollTop <= 0) {
      sticky.innerHTML = '';
      sticky.hidden = true;
      return;
    }
    const top = tree.scrollTop;
    const rowsEls = tree.querySelectorAll('.tree-row[data-key]');
    let first = null;
    let lo = 0;
    let hi = rowsEls.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const el = rowsEls[mid];
      if (el.offsetTop + el.offsetHeight <= top) lo = mid + 1;
      else {
        first = el;
        hi = mid - 1;
      }
    }
    if (!first) {
      sticky.hidden = true;
      return;
    }
    let row = ex.rowsByKey.get(first.dataset.key);
    if (!row) {
      sticky.hidden = true;
      return;
    }
    // Ancestors whose rows are scrolled above the top edge
    let chain = row.ancestors.filter((k) => ex.rowsByKey.has(k));
    // As the next sibling block approaches, the deepest sticky row is pushed out (like VS Code)
    chain = chain.slice(-MAX_STICKY);
    if (!chain.length) {
      sticky.hidden = true;
      sticky.innerHTML = '';
      return;
    }
    const activeGuide = activeGuideKey(ex.rows, focusKey());
    sticky.innerHTML = chain
      .map((k) => rowHtml(ex.rowsByKey.get(k), `s-${k.length}`, activeGuide).replace('class="tree-row', 'class="tree-row sticky-row'))
      .join('');
    sticky.hidden = false;
  }

  // ---------------------------------------------------------------------------------------------
  // Auto reveal
  // ---------------------------------------------------------------------------------------------

  function maybeAutoReveal() {
    const tab = activeFileTab();
    const key = tab ? `${tab.key}` : null;
    if (key === ex.lastRevealTabKey) return;
    ex.lastRevealTabKey = key;
    if (!tab || !opt('explorerAutoReveal', true)) return;
    if (!state.workspaces.includes(tab.workspace)) return;
    const fileKey = treeKey(tab.workspace, tab.relPath);
    const needsLoad = String(tab.relPath)
      .split('/')
      .slice(0, -1)
      .some((_, i, arr) => !state.treeChildren.has(treeKey(tab.workspace, arr.slice(0, i + 1).join('/'))));
    const apply = () => {
      setFocus(fileKey);
      ex.scrollToFocus = true;
    };
    if (!needsLoad) {
      String(tab.relPath)
        .split('/')
        .slice(0, -1)
        .forEach((_, i, arr) => state.expandedDirs.add(treeKey(tab.workspace, arr.slice(0, i + 1).join('/'))));
      state.collapsedRoots.delete(tab.workspace);
      apply();
      return;
    }
    expandPathTo(tab.workspace, tab.relPath).then(() => {
      apply();
      if (state.activeView === 'explorer') renderSidebar();
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Event binding
  // ---------------------------------------------------------------------------------------------

  function rowFromEvent(e) {
    const el = e.target.closest?.('.tree-row[data-key]');
    return el ? { el, row: ex.rowsByKey.get(el.dataset.key) } : null;
  }

  function bindTree(tree) {
    tree.onscroll = () => {
      ex.scrollTop = tree.scrollTop;
      if (!ex.stickyFrame) {
        ex.stickyFrame = requestAnimationFrame(() => {
          ex.stickyFrame = null;
          updateSticky(tree);
        });
      }
    };

    const sticky = document.getElementById('treeSticky');
    if (sticky) {
      sticky.onclick = (e) => {
        const el = e.target.closest('.tree-row[data-key]');
        if (!el) return;
        const target = tree.querySelector(`.tree-row[data-key="${CSS.escape(el.dataset.key)}"]`);
        if (target) {
          tree.scrollTop = Math.max(0, target.offsetTop - (sticky.offsetHeight - ROW_HEIGHT));
          setFocus(el.dataset.key);
          ex.wantTreeFocus = true;
          renderSidebar();
        }
      };
    }

    tree.onmousedown = (e) => {
      if (e.target.closest('#treeEditInput')) return;
      // Keep keyboard focus on the tree (not the row) like VS Code's list widget
      if (e.button === 0 && !e.target.closest('input')) {
        requestAnimationFrame(() => {
          if (document.activeElement !== document.getElementById('treeEditInput')) {
            document.getElementById('treeList')?.focus({ preventScroll: true });
          }
        });
      }
    };

    tree.onclick = (e) => {
      if (e.target.closest('#treeEditInput, .tree-edit-wrap')) return;
      const rootHeader = e.target.closest('[data-toggle-root]');
      if (rootHeader) {
        const ws = rootHeader.dataset.toggleRoot;
        if (state.collapsedRoots.has(ws)) {
          state.collapsedRoots.delete(ws);
          ex.justExpandedKey = treeKey(ws, '');
        } else state.collapsedRoots.add(ws);
        setFocus(treeKey(ws, ''));
        ex.wantTreeFocus = true;
        renderSidebar();
        return;
      }
      const hit = rowFromEvent(e);
      if (!hit?.row) return;
      const { row } = hit;
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      ex.wantTreeFocus = true;
      if (e.shiftKey) {
        setFocus(row.key, { extend: true });
        renderSidebar();
        return;
      }
      if (mod) {
        setFocus(row.key, { toggle: true });
        renderSidebar();
        return;
      }
      setFocus(row.key);
      const onChevron = Boolean(e.target.closest('.tree-chevron'));
      if (row.isDir || (row.nestCount && onChevron)) {
        toggleRow(row);
        return;
      }
      openFileTab(row.rel, null, row.ws, { preview: true });
    };

    tree.ondblclick = (e) => {
      const hit = rowFromEvent(e);
      if (hit?.row && !hit.row.isDir) {
        // Double-click keeps the file open (no longer a preview tab)
        openFileTab(hit.row.rel, null, hit.row.ws);
      }
    };

    tree.oncontextmenu = (e) => {
      const rootHeader = e.target.closest('[data-toggle-root]');
      const hit = rowFromEvent(e);
      if (!hit?.row && !rootHeader) return;
      e.preventDefault();
      let key;
      let segRel = null;
      if (rootHeader) key = treeKey(rootHeader.dataset.toggleRoot, '');
      else {
        key = hit.row.key;
        const seg = e.target.closest('.tree-seg');
        if (seg && seg.dataset.segRel !== hit.row.rel) segRel = seg.dataset.segRel;
      }
      if (!ex.selection.has(key)) setFocus(key);
      else state.selectedTreeKey = key;
      renderSidebar();
      const items = buildContextMenu(segRel ? treeKey(splitKey(key)[0], segRel) : key);
      openContextMenu(e, items);
    };

    tree.onkeydown = (e) => onTreeKeyDown(e, tree);
    tree.addEventListener('paste', onPaste);

    // Drag & drop
    tree.addEventListener('dragstart', onDragStart);
    tree.addEventListener('dragover', onDragOver);
    tree.addEventListener('dragleave', onDragLeave);
    tree.addEventListener('drop', onDrop);
    tree.addEventListener('dragend', clearDropTarget);

    const inp = document.getElementById('treeEditInput');
    if (inp) bindEditInput(inp);
    const findInp = document.getElementById('treeFindInput');
    if (findInp) bindFindInput(findInp);
  }

  function bindPanes(container) {
    container.querySelectorAll('[data-pane-sash]').forEach((sash) => {
      const id = sash.dataset.paneSash;
      const pane = sash.closest('.explorer-pane');
      const paneId = (el) => el.querySelector(':scope > [data-pane-sash]')?.dataset.paneSash;
      let startY = 0;
      let startBelow = 0;
      let startAbove = 0;
      let above = null;
      let aboveIsTree = false;
      wireSashDrag(sash, {
        start: (e) => {
          startY = e.clientY;
          above = pane.previousElementSibling;
          aboveIsTree = Boolean(above?.classList.contains('pane-folders'));
          startBelow = pane.offsetHeight;
          startAbove = above ? above.offsetHeight : 0;
          // Freeze every open pane at its current height so only the two next to the sash change
          container.querySelectorAll('.explorer-panes > .explorer-pane.open:not(.pane-folders)').forEach((el) => {
            const pid = paneId(el);
            if (!pid) return;
            ex.paneHeights[pid] = el.offsetHeight;
            el.style.flex = `0 1 ${el.offsetHeight}px`;
          });
        },
        move: (e) => {
          // The folder tree is the elastic pane: it keeps at least a few rows, and simply takes what is left over
          const r = adjacentHeights(startAbove, startBelow, e.clientY - startY, aboveIsTree ? Math.min(60, startAbove) : PANE_MIN_HEIGHT);
          pane.style.flex = `0 1 ${r.below}px`;
          ex.paneHeights[id] = r.below;
          const aboveId = above && !aboveIsTree ? paneId(above) : null;
          if (aboveId) {
            above.style.flex = `0 1 ${r.above}px`;
            ex.paneHeights[aboveId] = r.above;
          }
        },
        end: () => savePaneHeights(ex.paneHeights),
      });
      sash.ondblclick = () => {
        delete ex.paneHeights[id];
        pane.style.flex = '';
        savePaneHeights(ex.paneHeights);
      };
      sash.onclick = (e) => e.stopPropagation();
    });
    container.querySelectorAll('[data-pane-toggle]').forEach((el) => {
      const togglePane = () => {
        const id = el.dataset.paneToggle;
        ex.panes[id] = !ex.panes[id];
        savePaneState(ex.panes);
        renderSidebar();
        onSessionChange?.();
      };
      el.onclick = (e) => {
        if (e.target.closest('.pane-actions')) return;
        togglePane();
      };
      el.onkeydown = (e) => {
        if (e.target !== el) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          togglePane();
        }
      };
    });
    container.querySelectorAll('[data-oe-action]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        if (btn.dataset.oeAction === 'saveAll') await saveAllDirtyTabs();
        else for (const t of [...state.tabs]) closeTab(t.key);
        renderAll();
      };
    });
    const oe = container.querySelector('.pane-open-editors .pane-body');
    if (oe) {
      oe.onclick = (e) => {
        const close = e.target.closest('[data-oe-close]');
        if (close) {
          e.stopPropagation();
          closeTab(close.dataset.oeClose);
          renderAll();
          return;
        }
        const row = e.target.closest('[data-oe-key]');
        if (row) activateTab(row.dataset.oeKey);
      };
      oe.onauxclick = (e) => {
        const row = e.target.closest('[data-oe-key]');
        if (row && e.button === 1) {
          closeTab(row.dataset.oeKey);
          renderAll();
        }
      };
      oe.oncontextmenu = (e) => {
        const row = e.target.closest('[data-oe-key]');
        const tab = row && state.tabs.find((t) => t.key === row.dataset.oeKey);
        if (!tab) return;
        e.preventDefault();
        openContextMenu(e, buildTabContextMenuItems(tab));
      };
    }
    const outlineBody = container.querySelector('.pane-outline .pane-body');
    if (outlineBody) {
      outlineBody.onclick = (e) => {
        const tog = e.target.closest('[data-outline-toggle]');
        if (tog) {
          const id = tog.dataset.outlineToggle;
          if (ex.outlineCollapsed.has(id)) ex.outlineCollapsed.delete(id);
          else ex.outlineCollapsed.add(id);
          renderSidebar();
          return;
        }
        const row = e.target.closest('[data-outline-line]');
        const tab = activeFileTab();
        if (row && tab) openFileTab(tab.relPath, Number(row.dataset.outlineLine), tab.workspace);
      };
    }
    container.querySelectorAll('[data-outline-action]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const add = (list, path) => {
          for (const s of list) {
            const id = `${path}/${s.name}:${s.line}`;
            if (s.children.length) {
              ex.outlineCollapsed.add(id);
              add(s.children, id);
            }
          }
        };
        add(ex.outlineCache.symbols || [], '');
        renderSidebar();
      };
    });
    container.querySelectorAll('[data-timeline-action]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const tab = activeFileTab();
        if (tab) loadTimeline(tab.workspace, tab.relPath, { force: true });
      };
    });
    const tl = container.querySelector('.pane-timeline .pane-body');
    if (tl) {
      tl.onclick = (e) => {
        const row = e.target.closest('[data-timeline-idx]');
        const tab = activeFileTab();
        const en = row && ex.timeline.entries[Number(row.dataset.timelineIdx)];
        if (en && tab) openTimelineDiff(tab, en);
      };
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Keyboard
  // ---------------------------------------------------------------------------------------------

  function onTreeKeyDown(e, tree) {
    if (e.target !== tree) return;
    const mod = IS_MAC ? e.metaKey : e.ctrlKey;
    const key = e.key;
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const row = ex.rowsByKey.get(focusKey());

    if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp', 'ArrowLeft', 'ArrowRight'].includes(key) && !mod) {
      handled();
      const pageSize = Math.max(1, Math.floor(tree.clientHeight / ROW_HEIGHT) - 1);
      const nav = navigate(ex.rows, focusKey(), key, { pageSize });
      if (nav.expand) {
        const r = ex.rowsByKey.get(nav.expand);
        if (r) toggleRow(r);
      } else if (nav.collapse) {
        const r = ex.rowsByKey.get(nav.collapse);
        if (r) toggleRow(r);
      }
      if (nav.focus) {
        const extend = e.shiftKey && ['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp'].includes(key);
        setFocus(nav.focus, { extend, select: !extend });
        ex.scrollToFocus = true;
        ex.wantTreeFocus = true;
        renderSidebar();
      }
      return;
    }
    if (mod && key === 'ArrowDown' && row) {
      handled();
      if (row.isDir) toggleRow(row);
      else openFileTab(row.rel, null, row.ws);
      return;
    }
    if (key === 'Enter' && !mod && !e.altKey) {
      handled();
      if (!row) return;
      if (IS_MAC) startRename(row.key);
      else if (row.isDir) toggleRow(row);
      else openFileTab(row.rel, null, row.ws);
      return;
    }
    if (key === ' ' && !mod) {
      handled();
      if (!row) return;
      if (row.isDir || row.nestCount) toggleRow(row);
      else {
        openFileTab(row.rel, null, row.ws).then(() => {
          ex.wantTreeFocus = true;
          renderSidebar();
        });
      }
      return;
    }
    if (key === 'F2') {
      handled();
      if (row) startRename(row.key);
      return;
    }
    const isDeleteKey = IS_MAC ? key === 'Backspace' && e.metaKey : key === 'Delete';
    if (isDeleteKey) {
      handled();
      if (e.shiftKey) deletePermanently(selectedKeys());
      else moveToTrash(selectedKeys());
      return;
    }
    if (mod && !e.shiftKey && !e.altKey && key.toLowerCase() === 'a') {
      handled();
      ex.selection = new Set(ex.rows.filter((r) => !r.placeholder).map((r) => r.key));
      renderSidebar();
      return;
    }
    if (mod && !e.altKey && key.toLowerCase() === 'c' && !e.shiftKey) {
      handled();
      setClipboard('copy');
      return;
    }
    if (mod && !e.altKey && key.toLowerCase() === 'x') {
      handled();
      setClipboard('cut');
      return;
    }
    if (mod && !e.altKey && key.toLowerCase() === 'v') {
      // Let the browser fire `paste` (it carries files copied in Finder); fall back to our clipboard
      e.stopPropagation();
      clearTimeout(ex.pendingPaste);
      ex.pendingPaste = setTimeout(() => pasteInternal(), 80);
      return;
    }
    if (mod && !e.altKey && key.toLowerCase() === 'z') {
      handled();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (!IS_MAC && e.ctrlKey && key.toLowerCase() === 'y') {
      handled();
      redo();
      return;
    }
    if (mod && e.altKey && (key.toLowerCase() === 'f' || e.code === 'KeyF')) {
      handled();
      openFind('');
      return;
    }
    // Find in Folder (⌥⇧F)
    if (!mod && e.altKey && e.shiftKey && e.code === 'KeyF') {
      handled();
      const t = targetDirFor(focusKey());
      if (t) findInFolder(t.ws, t.dirRel);
      return;
    }
    if (mod && e.altKey && (key.toLowerCase() === 'c' || e.code === 'KeyC') && row) {
      handled();
      copyPaths(selectedKeys(), e.shiftKey);
      return;
    }
    if (key === 'Escape') {
      if (ex.clipboard?.mode === 'cut') {
        handled();
        ex.clipboard = null;
        renderSidebar();
        return;
      }
      if (ex.selection.size > 1) {
        handled();
        setFocus(focusKey());
        renderSidebar();
      }
      return;
    }
    // Type to find
    if (key.length === 1 && !mod && !e.altKey && key !== ' ') {
      handled();
      openFind(key);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Find in tree
  // ---------------------------------------------------------------------------------------------

  function openFind(initial) {
    ex.find.open = true;
    ex.find.query = initial ?? ex.find.query;
    ex.find.needsFocus = true;
    jumpToMatch(0);
    renderSidebar();
  }

  function closeFind() {
    ex.find = { open: false, query: '', filter: false };
    ex.wantTreeFocus = true;
    renderSidebar();
  }

  function jumpToMatch(direction) {
    const q = ex.find.query;
    if (!q) return;
    computeRows();
    const matches = ex.rows.filter((r) => !r.placeholder && matchLabel(r.label, q));
    if (!matches.length) return;
    const cur = matches.findIndex((r) => r.key === focusKey());
    let next;
    if (direction === 0) next = cur >= 0 ? cur : 0;
    else next = ((cur < 0 ? (direction > 0 ? -1 : 0) : cur) + direction + matches.length) % matches.length;
    setFocus(matches[next].key);
    ex.scrollToFocus = true;
  }

  function bindFindInput(inp) {
    inp.oninput = () => {
      ex.find.query = inp.value;
      jumpToMatch(0);
      renderSidebar();
    };
    inp.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        closeFind();
      } else if (e.key === 'ArrowDown' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        jumpToMatch(1);
        renderSidebar();
      } else if (e.key === 'ArrowUp' || (e.key === 'Enter' && e.shiftKey)) {
        e.preventDefault();
        jumpToMatch(-1);
        renderSidebar();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        ex.wantTreeFocus = true;
        renderSidebar();
      }
    };
    const filterBtn = document.getElementById('treeFindFilter');
    if (filterBtn) {
      filterBtn.onclick = () => {
        ex.find.filter = !ex.find.filter;
        ex.find.needsFocus = true;
        renderSidebar();
      };
    }
    const closeBtn = document.getElementById('treeFindClose');
    if (closeBtn) closeBtn.onclick = () => closeFind();
  }

  // ---------------------------------------------------------------------------------------------
  // Inline new / rename
  // ---------------------------------------------------------------------------------------------

  function siblingNames(ws, dirRel) {
    return (state.treeChildren.get(treeKey(ws, dirRel)) || []).map((e) => e.name);
  }

  async function startNewEntry(isDir, { ws = null, parentRel: pRel = null } = {}) {
    let target;
    if (ws !== null && pRel !== null) target = { ws, dirRel: pRel };
    else if (ws) target = { ws, dirRel: '' };
    else target = targetDirFor(focusKey());
    if (!target) return;
    state.activeView = 'explorer';
    state.sidebarCollapsed = false;
    if (state.isNarrow) state.narrowMode = 'sidebar';
    if (ex.find.filter) ex.find = { open: false, query: '', filter: false };
    await expandDir(target.ws, target.dirRel);
    try {
      await ensureDirLoaded(target.ws, target.dirRel);
    } catch {
      // empty listing is fine
    }
    ex.edit = { kind: 'new', isDir, ws: target.ws, parentRel: target.dirRel, value: '', error: null, warning: null, needsFocus: true };
    renderAll();
  }

  function startRename(key) {
    const info = rowInfo(key);
    if (!info.rel) return;
    const row = ex.rowsByKey.get(key);
    if (!row) return;
    ex.edit = {
      kind: 'rename',
      key,
      ws: info.ws,
      rel: info.rel,
      isDir: info.isDir,
      parentRel: parentRel(info.rel),
      original: info.name,
      value: info.name,
      error: null,
      warning: null,
      needsFocus: true,
    };
    renderSidebar();
  }

  function validateEdit() {
    const e = ex.edit;
    if (!e) return null;
    const res = validateEntryName(e.value, {
      siblings: siblingNames(e.ws, e.parentRel),
      original: e.kind === 'rename' ? e.original : null,
      platform: IS_MAC ? 'darwin' : /Win/.test(navigator.platform || '') ? 'win32' : 'linux',
    });
    e.error = res?.error || null;
    e.warning = res?.warning || null;
    return res;
  }

  function bindEditInput(inp) {
    let committed = false;
    inp.oninput = () => {
      ex.edit.value = inp.value;
      const before = `${ex.edit.error}|${ex.edit.warning}`;
      validateEdit();
      if (`${ex.edit.error}|${ex.edit.warning}` !== before) renderSidebar();
    };
    inp.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        committed = true;
        commitEdit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        committed = true;
        cancelEdit();
      }
    };
    inp.onblur = () => {
      // Re-renders replace the input; only a real blur (focus moved elsewhere) commits
      setTimeout(() => {
        if (committed || !ex.edit || document.activeElement?.id === 'treeEditInput') return;
        if (!document.body.contains(inp)) return;
        if (ex.edit.value.trim() && !validateEdit()?.error) commitEdit();
        else cancelEdit();
      }, 0);
    };
  }

  function cancelEdit() {
    ex.edit = null;
    ex.wantTreeFocus = true;
    renderSidebar();
  }

  async function commitEdit() {
    const e = ex.edit;
    if (!e) return;
    const res = validateEdit();
    if (res?.error) {
      renderSidebar();
      return;
    }
    const value = e.value.trim().replace(/^\/+|\/+$/g, '');
    ex.edit = null;
    if (e.kind === 'rename') {
      if (value === e.original) {
        ex.wantTreeFocus = true;
        renderSidebar();
        return;
      }
      const newRel = joinRel(e.parentRel, value);
      await runOp({
        label: `Rename ${e.original}`,
        forward: () => doMove([{ ws: e.ws, rel: e.rel, newRel, newWs: e.ws }]),
        inverse: () => doMove([{ ws: e.ws, rel: newRel, newRel: e.rel, newWs: e.ws }]),
        focus: treeKey(e.ws, newRel),
      });
      return;
    }
    const rel = joinRel(e.parentRel, value);
    await runOp({
      label: `New ${e.isDir ? 'Folder' : 'File'} ${value}`,
      forward: async () => {
        const created = await callTool('sidekick_fs_mutation', {
          workspace: e.ws,
          action: e.isDir ? 'create_dir' : 'create_file',
          relPath: rel,
        });
        return { created: [{ ws: e.ws, rel: created.relPath || rel }] };
      },
      inverse: () => doTrash([treeKey(e.ws, rel)], { quiet: true }),
      focus: treeKey(e.ws, rel),
      after: async () => {
        await expandPathTo(e.ws, rel);
        if (!e.isDir) await openFileTab(rel, null, e.ws);
      },
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Operations + undo/redo
  // ---------------------------------------------------------------------------------------------

  async function runOp({ label, forward, inverse, focus = null, after = null, undoable = true }) {
    if (ex.busy) return;
    ex.busy = true;
    try {
      const result = await forward();
      if (undoable && inverse) {
        ex.undo.push({ label, forward, inverse: () => inverse(result), inverseFactory: inverse, focus });
        if (ex.undo.length > 50) ex.undo.shift();
        ex.redo = [];
      }
      await refreshWorkspace();
      if (after) await after(result);
      const newFocus = typeof focus === 'function' ? focus(result) : focus;
      if (newFocus) {
        const [ws, rel] = splitKey(newFocus);
        await expandPathTo(ws, rel);
        setFocus(newFocus);
        if (Array.isArray(result?.selectKeys) && result.selectKeys.length > 1) ex.selection = new Set(result.selectKeys);
        ex.scrollToFocus = true;
      }
      ex.wantTreeFocus = true;
      renderAll();
      return result;
    } catch (err) {
      showToast(err.message, 'error');
      renderSidebar();
      return null;
    } finally {
      ex.busy = false;
    }
  }

  async function undo() {
    const op = ex.undo.pop();
    if (!op) {
      showToast('Nothing to undo');
      return;
    }
    ex.busy = true;
    try {
      await op.inverse();
      ex.redo.push(op);
      await refreshWorkspace();
      showToast(`Undo: ${op.label}`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      ex.busy = false;
      ex.wantTreeFocus = true;
      renderAll();
    }
  }

  async function redo() {
    const op = ex.redo.pop();
    if (!op) {
      showToast('Nothing to redo');
      return;
    }
    ex.busy = true;
    try {
      const result = await op.forward();
      ex.undo.push({ ...op, inverse: () => op.inverseFactory(result) });
      await refreshWorkspace();
      showToast(`Redo: ${op.label}`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      ex.busy = false;
      ex.wantTreeFocus = true;
      renderAll();
    }
  }

  function remapTabs(ws, oldRel, newWs, newRel) {
    const prefix = `${oldRel}/`;
    for (const t of state.tabs) {
      if ((t.kind !== 'file' && t.kind !== 'diff') || t.workspace !== ws) continue;
      let next = null;
      if (t.relPath === oldRel) next = newRel;
      else if (t.relPath.startsWith(prefix)) next = `${newRel}/${t.relPath.slice(prefix.length)}`;
      if (next === null) continue;
      const wasActive = state.activeTabKey === t.key;
      t.workspace = newWs;
      t.relPath = next;
      if (t.kind === 'file') {
        t.name = baseName(next);
        t.key = `file:${newWs}::${next}`;
      } else {
        t.name = `${baseName(next)} (${t.staged ? 'Staged' : 'Diff'})`;
        t.key = `diff:${newWs}::${t.staged ? 'staged:' : ''}${next}`;
      }
      if (wasActive) state.activeTabKey = t.key;
    }
  }

  function closeTabsUnder(ws, rel) {
    const prefix = `${rel}/`;
    for (const t of [...state.tabs]) {
      if ((t.kind === 'file' || t.kind === 'diff') && t.workspace === ws && (t.relPath === rel || t.relPath.startsWith(prefix))) {
        closeTabDirect(t.key);
      }
    }
  }

  /** moves: [{ ws, rel, newWs, newRel }] — grouped by (ws, newWs) per server call. */
  async function doMove(moves, { overwrite = false } = {}) {
    const groups = new Map();
    for (const m of moves) {
      const k = `${m.ws}\u0000${m.newWs}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(m);
    }
    const done = [];
    for (const list of groups.values()) {
      const { ws, newWs } = list[0];
      const res = await callTool('sidekick_explorer', {
        action: 'move',
        workspace: ws,
        targetWorkspace: newWs !== ws ? newWs : undefined,
        items: list.map((m) => ({ relPath: m.rel, newRelPath: m.newRel })),
        overwrite,
      });
      for (const mv of res.moved || []) {
        remapTabs(ws, mv.oldRelPath, newWs, mv.newRelPath);
        if (state.expandedDirs.has(treeKey(ws, mv.oldRelPath))) {
          state.expandedDirs.delete(treeKey(ws, mv.oldRelPath));
          state.expandedDirs.add(treeKey(newWs, mv.newRelPath));
        }
        done.push({ ws, rel: mv.oldRelPath, newWs, newRel: mv.newRelPath });
      }
    }
    return { moves: done, selectKeys: done.map((d) => treeKey(d.newWs, d.newRel)) };
  }

  async function doTrash(keys, { quiet = false } = {}) {
    const byWs = new Map();
    for (const k of topLevelKeys(keys)) {
      const [ws, rel] = splitKey(k);
      if (!rel) continue;
      if (!byWs.has(ws)) byWs.set(ws, []);
      byWs.get(ws).push(rel);
    }
    const trashed = [];
    for (const [ws, rels] of byWs) {
      const res = await callTool('sidekick_explorer', { action: 'trash', workspace: ws, relPaths: rels });
      for (const t of res.trashed || []) {
        closeTabsUnder(ws, t.relPath);
        trashed.push({ ws, ...t });
      }
    }
    if (!quiet && trashed.length) {
      showToast(trashed.length === 1 ? `Moved ${trashed[0].name} to Trash` : `Moved ${trashed.length} items to Trash`);
    }
    return { trashed };
  }

  async function doRestore(trashed) {
    const byWs = new Map();
    for (const t of trashed) {
      if (!byWs.has(t.ws)) byWs.set(t.ws, []);
      byWs.get(t.ws).push({ relPath: t.relPath, trashPath: t.trashPath, backupId: t.backupId });
    }
    for (const [ws, items] of byWs) {
      await callTool('sidekick_explorer', { action: 'restore', workspace: ws, items });
    }
  }

  async function confirmDialog({ title, detail = '', items = [], primary, danger = false, askAgainSetting = null }) {
    return new Promise((resolve) => {
      const host = document.createElement('div');
      host.className = 'sk-dialog-backdrop';
      host.innerHTML = `<div class="sk-dialog" role="dialog" aria-modal="true" aria-labelledby="skDialogTitle">
        <div class="sk-dialog-icon">${ci(danger ? 'warning' : 'info')}</div>
        <div class="sk-dialog-main">
          <div class="sk-dialog-title" id="skDialogTitle">${esc(title)}</div>
          ${items.length ? `<ul class="sk-dialog-list">${items.slice(0, 10).map((i) => `<li>${esc(i)}</li>`).join('')}${items.length > 10 ? `<li>…and ${items.length - 10} more</li>` : ''}</ul>` : ''}
          ${detail ? `<div class="sk-dialog-detail">${esc(detail)}</div>` : ''}
          ${askAgainSetting ? '<label class="sk-dialog-check"><input type="checkbox" id="skDialogAsk" /> Do not ask me again</label>' : ''}
        </div>
        <div class="sk-dialog-actions">
          <button type="button" class="btn-sm secondary" data-dlg="cancel">Cancel</button>
          <button type="button" class="btn-sm ${danger ? 'danger' : 'primary'}" data-dlg="ok">${esc(primary)}</button>
        </div>
      </div>`;
      const previousFocus = document.activeElement;
      const dialog = host.querySelector('.sk-dialog');
      const finish = (ok) => {
        const ask = host.querySelector('#skDialogAsk');
        if (ok && ask?.checked && askAgainSetting) updateSetting?.(askAgainSetting, false);
        host.remove();
        document.removeEventListener('keydown', onKey, true);
        if (previousFocus?.isConnected) previousFocus.focus?.();
        else ex.wantTreeFocus = true;
        resolve(ok);
      };
      const onKey = (e) => {
        if (e.key === 'Tab') {
          trapDialogTab(dialog, e);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        } else if (e.key === 'Enter') {
          const active = document.activeElement;
          // Let Cancel, checkbox, or other dialog buttons activate natively via Enter
          if (active && dialog?.contains(active) && active.dataset?.dlg !== 'ok') return;
          e.preventDefault();
          e.stopPropagation();
          finish(true);
        }
      };
      host.onclick = (e) => {
        const b = e.target.closest('[data-dlg]');
        if (b) finish(b.dataset.dlg === 'ok');
        else if (e.target === host) finish(false);
      };
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(host);
      host.querySelector(danger ? '[data-dlg="cancel"]' : '[data-dlg="ok"]').focus();
    });
  }

  function describe(keys) {
    return keys.map((k) => {
      const info = rowInfo(k);
      return info.rel || info.name;
    });
  }

  async function moveToTrash(keys) {
    const list = topLevelKeys(keys).filter((k) => splitKey(k)[1]);
    if (!list.length) return;
    if (opt('explorerConfirmDelete', true)) {
      const names = describe(list);
      const one = list.length === 1;
      const info = one ? rowInfo(list[0]) : null;
      const ok = await confirmDialog({
        title: one
          ? `Are you sure you want to delete '${info.name}'${info.isDir ? ' and its contents' : ''}?`
          : `Are you sure you want to delete the following ${list.length} files/directories and their contents?`,
        items: one ? [] : names,
        detail: `You can restore ${one ? 'this file' : 'these files'} from the Trash.`,
        primary: 'Move to Trash',
        askAgainSetting: 'explorerConfirmDelete',
      });
      if (!ok) {
        renderSidebar();
        return;
      }
    }
    const label = list.length === 1 ? `Delete ${rowInfo(list[0]).name}` : `Delete ${list.length} items`;
    const nextFocus = neighbourAfterRemoval(list);
    await runOp({
      label,
      forward: () => doTrash(list),
      inverse: (res) => doRestore(res?.trashed || []),
      focus: nextFocus,
    });
  }

  function neighbourAfterRemoval(keys) {
    const set = new Set(keys);
    const live = ex.rows.filter((r) => !r.placeholder);
    const idx = live.findIndex((r) => set.has(r.key));
    for (let i = idx + 1; i < live.length; i++) {
      if (!set.has(live[i].key) && !live[i].ancestors.some((a) => set.has(a))) return live[i].key;
    }
    for (let i = idx - 1; i >= 0; i--) if (!set.has(live[i].key)) return live[i].key;
    return null;
  }

  async function deletePermanently(keys) {
    const list = topLevelKeys(keys).filter((k) => splitKey(k)[1]);
    if (!list.length) return;
    const one = list.length === 1;
    const ok = await confirmDialog({
      title: one
        ? `Are you sure you want to permanently delete '${rowInfo(list[0]).name}'?`
        : `Are you sure you want to permanently delete the following ${list.length} files/directories and their contents?`,
      items: one ? [] : describe(list),
      detail: 'This action is irreversible!',
      primary: 'Delete',
      danger: true,
    });
    if (!ok) {
      renderSidebar();
      return;
    }
    const nextFocus = neighbourAfterRemoval(list);
    await runOp({
      label: 'Delete permanently',
      undoable: false,
      forward: async () => {
        const byWs = new Map();
        for (const k of list) {
          const [ws, rel] = splitKey(k);
          if (!byWs.has(ws)) byWs.set(ws, []);
          byWs.get(ws).push(rel);
        }
        for (const [ws, rels] of byWs) {
          await callTool('sidekick_explorer', { action: 'delete_permanently', workspace: ws, relPaths: rels });
          for (const r of rels) closeTabsUnder(ws, r);
        }
        return {};
      },
      focus: nextFocus,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Clipboard
  // ---------------------------------------------------------------------------------------------

  function setClipboard(mode) {
    const keys = topLevelKeys(selectedKeys()).filter((k) => splitKey(k)[1]);
    if (!keys.length) return;
    ex.clipboard = { mode, items: keys.map((k) => rowInfo(k)).map((i) => ({ ws: i.ws, rel: i.rel, isDir: i.isDir })) };
    // Replace any Finder files on the system clipboard so the next paste uses this selection
    const text = ex.clipboard.items.map((i) => `${i.ws}/${i.rel}`).join('\n');
    Promise.resolve(writeClipboardText ? writeClipboardText(text) : null).catch(() => {});
    renderSidebar();
  }

  async function pasteInternal(targetKey = focusKey()) {
    const clip = ex.clipboard;
    if (!clip?.items?.length) return;
    const target = targetDirFor(targetKey);
    if (!target) return;
    if (clip.mode === 'cut') {
      const moves = clip.items
        .filter((it) => !(it.ws === target.ws && parentRel(it.rel) === target.dirRel))
        .map((it) => ({ ws: it.ws, rel: it.rel, newWs: target.ws, newRel: joinRel(target.dirRel, baseName(it.rel)) }));
      ex.clipboard = null;
      if (!moves.length) {
        renderSidebar();
        return;
      }
      await runOp({
        label: moves.length === 1 ? `Move ${baseName(moves[0].rel)}` : `Move ${moves.length} items`,
        forward: () => doMove(moves),
        inverse: (res) => doMove((res?.moves || []).map((m) => ({ ws: m.newWs, rel: m.newRel, newWs: m.ws, newRel: m.rel }))),
        focus: (res) => res?.selectKeys?.[0] || null,
      });
      return;
    }
    await runOp({
      label: clip.items.length === 1 ? `Paste ${baseName(clip.items[0].rel)}` : `Paste ${clip.items.length} items`,
      forward: () => doCopy(clip.items, target),
      inverse: (res) => doTrash(res?.selectKeys || [], { quiet: true }),
      focus: (res) => res?.selectKeys?.[0] || null,
    });
  }

  async function doCopy(items, target) {
    const byWs = new Map();
    for (const it of items) {
      if (!byWs.has(it.ws)) byWs.set(it.ws, []);
      byWs.get(it.ws).push(it.rel);
    }
    const keys = [];
    for (const [ws, rels] of byWs) {
      const res = await callTool('sidekick_explorer', {
        action: 'copy',
        workspace: ws,
        targetWorkspace: target.ws !== ws ? target.ws : undefined,
        relPaths: rels,
        targetDirRel: target.dirRel,
      });
      for (const c of res.created || []) keys.push(treeKey(target.ws, c.relPath));
    }
    if (target.dirRel) state.expandedDirs.add(treeKey(target.ws, target.dirRel));
    return { selectKeys: keys };
  }

  async function onPaste(e) {
    clearTimeout(ex.pendingPaste);
    const dt = e.clipboardData;
    const target = targetDirFor(focusKey());
    if (!target) return;
    const uris = fileUrisFromText(dt?.getData('text/uri-list'));
    if (uris.length) {
      e.preventDefault();
      await importPaths(uris, target);
      return;
    }
    const files = dt?.files ? [...dt.files] : [];
    if (files.length) {
      e.preventDefault();
      await uploadFiles(files.map((f) => ({ file: f, rel: f.name })), target);
      return;
    }
    e.preventDefault();
    await pasteInternal();
  }

  async function copyPaths(keys, relative) {
    const text = keys
      .map((k) => rowInfo(k))
      .map((i) => (relative ? i.rel || baseName(i.ws) : i.rel ? `${i.ws}/${i.rel}` : i.ws))
      .join('\n');
    await copyTextToClipboard(text, relative ? 'Copied relative path' : 'Copied path');
  }

  // ---------------------------------------------------------------------------------------------
  // Import / upload (Finder drop & paste)
  // ---------------------------------------------------------------------------------------------

  async function importPaths(absPaths, target) {
    await runOp({
      label: absPaths.length === 1 ? `Copy ${baseName(absPaths[0])}` : `Copy ${absPaths.length} items`,
      forward: async () => {
        const res = await callTool('sidekick_explorer', {
          action: 'import_paths',
          workspace: target.ws,
          absPaths,
          targetDirRel: target.dirRel,
        });
        if (target.dirRel) state.expandedDirs.add(treeKey(target.ws, target.dirRel));
        return { selectKeys: (res.created || []).map((c) => treeKey(target.ws, c.relPath)) };
      },
      inverse: (res) => doTrash(res?.selectKeys || [], { quiet: true }),
      focus: (res) => res?.selectKeys?.[0] || null,
    });
  }

  async function readEntryTree(entry, prefix = '') {
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      return [{ file, rel: `${prefix}${entry.name}` }];
    }
    if (!entry.isDirectory) return [];
    const out = [{ dir: true, rel: `${prefix}${entry.name}` }];
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const child of batch) out.push(...(await readEntryTree(child, `${prefix}${entry.name}/`)));
    }
    return out;
  }

  async function uploadFiles(list, target) {
    const total = list.reduce((n, it) => n + (it.file?.size || 0), 0);
    if (total > 1024 * 1024 * 1024) {
      showToast('Drop is larger than 1 GB; copy it from your file manager instead.');
      return;
    }
    await runOp({
      label: `Copy ${list.length === 1 ? baseName(list[0].rel) : `${list.length} items`}`,
      forward: async () => {
        const renamedDirs = new Map(); // dropped rel -> created rel (after conflict renaming)
        const topKeys = [];
        let sent = 0;
        let lastToast = 0;
        for (const it of list) {
          // Folders come before their contents; a renamed folder ("x copy") redirects its children
          const parent = parentRel(it.rel);
          const baseDir = parent ? (renamedDirs.get(parent) ?? joinRel(target.dirRel, parent)) : target.dirRel;
          const fullRel = joinRel(baseDir, baseName(it.rel));
          if (it.dir) {
            const res = await callTool('sidekick_explorer', { action: 'upload', workspace: target.ws, relPath: fullRel, isDir: true });
            renamedDirs.set(it.rel, res.relPath);
            if (!parent) topKeys.push(treeKey(target.ws, res.relPath));
            continue;
          }
          const buf = new Uint8Array(await it.file.arrayBuffer());
          let finalRel = null;
          for (let off = 0; off === 0 || off < buf.length; off += UPLOAD_CHUNK) {
            const chunk = buf.subarray(off, Math.min(buf.length, off + UPLOAD_CHUNK));
            const res = await callTool('sidekick_explorer', {
              action: 'upload',
              workspace: target.ws,
              relPath: finalRel || fullRel,
              base64: bytesToBase64(chunk),
              append: Boolean(finalRel),
            });
            finalRel = res.relPath;
            sent += chunk.length;
            if (total > 4 * 1024 * 1024 && Date.now() - lastToast > 1500) {
              lastToast = Date.now();
              showToast(`Copying… ${Math.round((sent / total) * 100)}%`);
            }
            if (!buf.length) break;
          }
          if (!parent) topKeys.push(treeKey(target.ws, finalRel));
        }
        if (target.dirRel) state.expandedDirs.add(treeKey(target.ws, target.dirRel));
        return { selectKeys: topKeys };
      },
      inverse: (res) => doTrash(res?.selectKeys || [], { quiet: true }),
      focus: (res) => res?.selectKeys?.[0] || null,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Drag & drop
  // ---------------------------------------------------------------------------------------------

  async function ensureFileServer() {
    if (ex.fileServer) return ex.fileServer;
    try {
      ex.fileServer = await callTool('sidekick_explorer', { action: 'file_server' });
    } catch {
      ex.fileServer = { origin: null };
    }
    return ex.fileServer;
  }

  function downloadUrlFor(ws, rel) {
    const fs = ex.fileServer;
    if (!fs?.origin) return null;
    // dragstart is synchronous: the ticket is made here and registered while the drag is still in the air
    const ticket = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    callTool('sidekick_explorer', { action: 'download_ticket', workspace: ws, relPaths: [rel], ticket }).catch(() => {});
    return `${fs.origin}/download?ticket=${ticket}`;
  }

  let dragKeys = null;

  function onDragStart(e) {
    const hit = rowFromEvent(e);
    if (!hit?.row || !e.dataTransfer) return;
    if (!ex.selection.has(hit.row.key)) {
      setFocus(hit.row.key);
      hit.el.classList.add('selected');
    }
    dragKeys = topLevelKeys(selectedKeys()).filter((k) => splitKey(k)[1]);
    try {
      e.dataTransfer.setData(TREE_MIME, JSON.stringify(dragKeys));
    } catch {
      // ignore
    }
  }

  function dropTargetFromEvent(e) {
    const header = e.target.closest?.('[data-toggle-root]');
    if (header) return { ws: header.dataset.toggleRoot, dirRel: '', key: treeKey(header.dataset.toggleRoot, '') };
    const hit = rowFromEvent(e);
    if (!hit?.row) {
      const r = roots();
      return r.length === 1 ? { ws: r[0].workspace, dirRel: '', key: treeKey(r[0].workspace, '') } : null;
    }
    const t = targetDirFor(hit.row.key);
    return t ? { ...t, key: treeKey(t.ws, t.dirRel) } : null;
  }

  function isInternalDrag(e) {
    return Boolean(dragKeys) || [...(e.dataTransfer?.types || [])].includes(TREE_MIME);
  }

  function validInternalTarget(target) {
    if (!dragKeys?.length || !target) return false;
    return dragKeys.every((k) => {
      const [ws, rel] = splitKey(k);
      if (ws !== target.ws) return true;
      if (target.dirRel === rel || target.dirRel.startsWith(`${rel}/`)) return false; // into itself
      return true;
    });
  }

  function clearDropTarget() {
    document.querySelectorAll('#treeList .drop-target').forEach((el) => el.classList.remove('drop-target'));
    clearTimeout(ex.dragAutoExpand?.timer);
    ex.dragAutoExpand = null;
    if (!ex.dropping) dragKeys = null;
  }

  function markDropTarget(target) {
    const tree = document.getElementById('treeList');
    if (!tree) return;
    tree.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
    if (!target) return;
    if (!target.dirRel) {
      tree.classList.add('drop-target-root');
      tree.querySelector(`[data-toggle-root="${CSS.escape(target.ws)}"]`)?.classList.add('drop-target');
      return;
    }
    tree.classList.remove('drop-target-root');
    tree.querySelectorAll('.tree-row[data-key]').forEach((el) => {
      const r = ex.rowsByKey.get(el.dataset.key);
      if (r && (r.key === target.key || r.ancestors.includes(target.key))) el.classList.add('drop-target');
    });
  }

  function onDragOver(e) {
    const types = [...(e.dataTransfer?.types || [])];
    const external = !isInternalDrag(e) && (types.includes('Files') || types.includes('text/uri-list'));
    if (!isInternalDrag(e) && !external) return;
    const target = dropTargetFromEvent(e);
    if (!target || (!external && !validInternalTarget(target))) {
      e.dataTransfer.dropEffect = 'none';
      markDropTarget(null);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = external || e.altKey || (!IS_MAC && e.ctrlKey) ? 'copy' : 'move';
    markDropTarget(target);
    // Hovering a collapsed folder expands it after a moment
    const hit = rowFromEvent(e);
    const row = hit?.row;
    if (row?.isDir && !row.isOpen) {
      if (ex.dragAutoExpand?.key !== row.key) {
        clearTimeout(ex.dragAutoExpand?.timer);
        ex.dragAutoExpand = {
          key: row.key,
          timer: setTimeout(async () => {
            await expandDir(row.ws, row.rel);
            renderSidebar();
          }, 600),
        };
      }
    } else if (ex.dragAutoExpand) {
      clearTimeout(ex.dragAutoExpand.timer);
      ex.dragAutoExpand = null;
    }
  }

  function onDragLeave(e) {
    if (!e.relatedTarget || !document.getElementById('treeList')?.contains(e.relatedTarget)) markDropTarget(null);
  }

  async function onDrop(e) {
    const target = dropTargetFromEvent(e);
    const internal = isInternalDrag(e);
    let keys = dragKeys;
    if (!keys && internal) {
      try {
        keys = JSON.parse(e.dataTransfer.getData(TREE_MIME) || '[]');
      } catch {
        keys = [];
      }
    }
    const copy = e.altKey || (!IS_MAC && e.ctrlKey);
    e.preventDefault();
    e.stopPropagation();
    clearDropTarget();
    dragKeys = null;
    if (!target) return;

    if (internal && keys?.length) {
      dragKeys = keys;
      const valid = validInternalTarget(target);
      dragKeys = null;
      if (!valid) return;
      const items = keys.map((k) => rowInfo(k));
      if (copy) {
        await runOp({
          label: `Copy ${items.length === 1 ? items[0].name : `${items.length} items`}`,
          forward: () => doCopy(items, target),
          inverse: (res) => doTrash(res?.selectKeys || [], { quiet: true }),
          focus: (res) => res?.selectKeys?.[0] || null,
        });
        return;
      }
      const moves = items
        .filter((it) => !(it.ws === target.ws && parentRel(it.rel) === target.dirRel))
        .map((it) => ({ ws: it.ws, rel: it.rel, newWs: target.ws, newRel: joinRel(target.dirRel, baseName(it.rel)) }));
      if (!moves.length) return;
      if (opt('explorerConfirmDragAndDrop', true)) {
        const dest = target.dirRel ? baseName(target.dirRel) : roots().find((r) => r.workspace === target.ws)?.name || target.ws;
        const ok = await confirmDialog({
          title:
            moves.length === 1
              ? `Are you sure you want to move '${baseName(moves[0].rel)}' into '${dest}'?`
              : `Are you sure you want to move the following ${moves.length} files/folders into '${dest}'?`,
          items: moves.length === 1 ? [] : moves.map((m) => m.rel),
          primary: 'Move',
          askAgainSetting: 'explorerConfirmDragAndDrop',
        });
        if (!ok) {
          renderSidebar();
          return;
        }
      }
      await runOp({
        label: moves.length === 1 ? `Move ${baseName(moves[0].rel)}` : `Move ${moves.length} items`,
        forward: () => doMove(moves),
        inverse: (res) => doMove((res?.moves || []).map((m) => ({ ws: m.newWs, rel: m.newRel, newWs: m.ws, newRel: m.rel }))),
        focus: (res) => res?.selectKeys?.[0] || null,
      });
      return;
    }

    // From Finder / desktop
    const dt = e.dataTransfer;
    const uris = fileUrisFromText(dt?.getData('text/uri-list'));
    if (uris.length) {
      await importPaths(uris, target);
      return;
    }
    const entries = [...(dt?.items || [])].map((it) => it.webkitGetAsEntry?.()).filter(Boolean);
    let list = [];
    if (entries.length) {
      for (const en of entries) list.push(...(await readEntryTree(en)));
    } else {
      list = [...(dt?.files || [])].map((f) => ({ file: f, rel: f.name }));
    }
    if (list.length) await uploadFiles(list, target);
  }

  // ---------------------------------------------------------------------------------------------
  // Context menu
  // ---------------------------------------------------------------------------------------------

  function buildContextMenu(key) {
    const sel = selectedKeys();
    const multi = sel.length > 1 && sel.includes(key);
    const info = rowInfo(key);
    const isRoot = !info.rel;
    const clipItems = [
      { label: 'Cut', hint: '⌘X', onClick: () => setClipboard('cut'), disabled: isRoot },
      { label: 'Copy', hint: '⌘C', onClick: () => setClipboard('copy'), disabled: isRoot },
      ...(ex.clipboard?.items?.length ? [{ label: 'Paste', hint: '⌘V', onClick: () => pasteInternal(key) }] : []),
    ].filter((i) => !i.disabled);

    if (multi) {
      const files = sel.map(rowInfo).filter((i) => !i.isDir && i.rel);
      return [
        ...clipItems,
        { sep: true },
        { label: 'Copy Paths', hint: '⌥⌘C', onClick: () => copyPaths(sel, false) },
        { label: 'Copy Relative Paths', hint: '⌥⇧⌘C', onClick: () => copyPaths(sel, true) },
        ...(files.length === 2 && sel.length === 2
          ? [{ sep: true }, { label: 'Compare Selected', onClick: () => compareFiles(files[0], files[1]) }]
          : []),
        { sep: true },
        { label: `Delete ${sel.length} Items`, hint: '⌘⌫', danger: true, onClick: () => moveToTrash(sel) },
      ];
    }

    const items = buildPathContextMenuItems({
      ws: info.ws,
      relPath: info.rel,
      isDir: info.isDir,
      isRoot,
      multiRoot: roots().length > 1,
    }).map((it) => {
      if (it.label === 'Rename…') return { ...it, onClick: () => startRename(key) };
      if (it.label === 'Delete…') return { ...it, label: 'Delete', onClick: () => moveToTrash([key]) };
      if (it.label === 'New File…') return { ...it, onClick: () => startNewEntry(false, targetForNew(key)) };
      if (it.label === 'New Folder…') return { ...it, onClick: () => startNewEntry(true, targetForNew(key)) };
      return it;
    });
    const copyPathIdx = items.findIndex((i) => i.label === 'Copy Path');
    const insert = [...clipItems, { sep: true }];
    if (info.isDir) {
      insert.unshift({ label: 'Find in Folder…', hint: '⌥⇧F', onClick: () => findInFolder(info.ws, info.rel) }, { sep: true });
    }
    if (copyPathIdx >= 0) items.splice(copyPathIdx, 0, ...insert);
    else items.push({ sep: true }, ...insert);

    if (!info.isDir && info.rel) {
      const compare = [{ sep: true }, { label: 'Select for Compare', onClick: () => (ex.compareSource = { ws: info.ws, rel: info.rel }) }];
      const src = ex.compareSource;
      if (src && !(src.ws === info.ws && src.rel === info.rel)) {
        compare.push({ label: `Compare with '${baseName(src.rel)}'`, onClick: () => compareFiles(src, info) });
      }
      const tab = state.tabs.find((t) => t.kind === 'file' && t.workspace === info.ws && t.relPath === info.rel);
      if (tab && isTabDirty(tab)) compare.push({ label: 'Compare with Saved', onClick: () => compareWithSaved(tab) });
      compare.push({
        label: 'Open Timeline',
        onClick: async () => {
          ex.panes.timeline = true;
          savePaneState(ex.panes);
          await openFileTab(info.rel, null, info.ws);
          renderSidebar();
          onSessionChange?.();
        },
      });
      const renameIdx = items.findIndex((i) => i.label === 'Rename…');
      const sepBefore = renameIdx > 0 && items[renameIdx - 1].sep ? renameIdx - 1 : renameIdx;
      if (sepBefore >= 0) items.splice(sepBefore, 0, ...compare);
      else items.push(...compare);
    }
    return items;
  }

  function targetForNew(key) {
    const t = targetDirFor(key);
    return t ? { ws: t.ws, parentRel: t.dirRel } : {};
  }

  // ---------------------------------------------------------------------------------------------
  // Compare / Timeline
  // ---------------------------------------------------------------------------------------------

  function compareFiles(a, b) {
    openVirtualDiffTab({
      key: `compare:${a.ws}::${a.rel}<>${b.ws}::${b.rel}`,
      name: `${baseName(a.rel)} ↔ ${baseName(b.rel)}`,
      workspace: b.ws,
      relPath: b.rel,
      badge: 'COMPARE',
      tooltip: `${a.rel} ↔ ${b.rel}`,
      compareSpec: {
        kind: 'files',
        left: { workspace: a.ws, relPath: a.rel },
        right: { workspace: b.ws, relPath: b.rel },
      },
    });
  }

  function compareWithSaved(tab) {
    openVirtualDiffTab({
      key: `compare-saved:${tab.workspace}::${tab.relPath}`,
      name: `${tab.name} (Working Tree ↔ Unsaved)`,
      workspace: tab.workspace,
      relPath: tab.relPath,
      badge: 'COMPARE',
      tooltip: `${tab.relPath}: saved ↔ unsaved`,
      compareSpec: {
        kind: 'saved',
        workspace: tab.workspace,
        relPath: tab.relPath,
        rightContent: String(tab.editContent ?? ''),
        label: `${tab.name} (unsaved)`,
      },
    });
  }

  async function loadTimeline(ws, rel, { force = false } = {}) {
    const key = treeKey(ws, rel);
    if (!force && ex.timeline.key === key && !ex.timeline.error) return;
    ex.timeline = { key, loading: true, entries: [], error: null, isRepo: true };
    try {
      const res = await callTool('sidekick_explorer', { action: 'timeline', workspace: ws, relPath: rel, limit: 50 });
      if (ex.timeline.key !== key) return;
      ex.timeline = { key, loading: false, entries: res.entries || [], error: null, isRepo: res.isRepo !== false, repoRoot: res.repoRoot };
    } catch (err) {
      if (ex.timeline.key === key) ex.timeline = { key, loading: false, entries: [], error: err.message, isRepo: true };
    }
    if (state.activeView === 'explorer') renderSidebar();
  }

  function openTimelineDiff(tab, en) {
    const repoRoot = ex.timeline.repoRoot || tab.workspace;
    openVirtualDiffTab({
      key: `timeline:${en.hash}:${tab.workspace}::${tab.relPath}`,
      name: `${tab.name} (${en.shortHash})`,
      workspace: tab.workspace,
      relPath: tab.relPath,
      badge: 'COMMIT',
      tooltip: `${en.subject} · ${en.author} · ${en.shortHash}`,
      compareSpec: {
        kind: 'timeline',
        repoRoot,
        hash: en.hash,
        relPath: en.path,
      },
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Problems (syntax only)
  // ---------------------------------------------------------------------------------------------

  function problemCandidates() {
    const byWs = new Map();
    const add = (ws, rel) => {
      if (!ws || !rel) return;
      if (!byWs.has(ws)) byWs.set(ws, new Set());
      byWs.get(ws).add(rel);
    };
    for (const t of state.tabs) if (t.kind === 'file' && !t.untitled) add(t.workspace, t.relPath);
    for (const r of state.roots) {
      const g = r.git || {};
      for (const it of [...(g.unstaged || []), ...(g.staged || [])]) {
        if (it?.relPath && it.code !== 'D') add(r.workspace, it.relPath);
      }
    }
    return byWs;
  }

  function scheduleProblems(delay = 700) {
    if (!opt('explorerProblems', true)) {
      if (ex.problems.size) {
        ex.problems.clear();
        ex.problemDirs.clear();
        renderSidebar();
        onProblemsChanged?.();
      }
      return;
    }
    clearTimeout(ex.problemsTimer);
    ex.problemsTimer = setTimeout(runProblems, delay);
  }

  async function runProblems() {
    const next = new Map();
    for (const [ws, rels] of problemCandidates()) {
      try {
        const res = await callTool('sidekick_explorer', { action: 'problems', workspace: ws, relPaths: [...rels] });
        for (const [rel, list] of Object.entries(res.files || {})) next.set(treeKey(ws, rel), list);
      } catch {
        // ignore unreadable workspace
      }
    }
    const dirs = new Set();
    for (const k of next.keys()) {
      const [ws, rel] = splitKey(k);
      let p = parentRel(rel);
      while (p) {
        dirs.add(treeKey(ws, p));
        p = parentRel(p);
      }
    }
    const changed =
      next.size !== ex.problems.size || [...next].some(([k, v]) => JSON.stringify(v) !== JSON.stringify(ex.problems.get(k)));
    ex.problems = next;
    ex.problemDirs = dirs;
    if (changed && state.activeView === 'explorer') renderSidebar();
    if (changed) onProblemsChanged?.();
  }

  /** Problems of the open / changed files, for the bottom panel's Problems view. */
  function getProblems() {
    const files = [];
    for (const [key, items] of ex.problems) {
      const [ws, rel] = splitKey(key);
      files.push({ ws, rel, items });
    }
    return { enabled: opt('explorerProblems', true), files };
  }

  // ---------------------------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------------------------

  function onWorkspaceRefreshed() {
    ex.timeline.key = null;
    // Drop selection entries that no longer exist
    scheduleProblems();
  }

  ensureFileServer();

  return {
    render,
    startNewEntry: (kind, opts) => startNewEntry(kind === 'newDir', opts || {}),
    startRename: (ws, rel) => {
      const key = treeKey(ws, rel);
      expandPathTo(ws, rel).then(() => {
        setFocus(key);
        computeRows();
        startRename(key);
      });
    },
    moveToTrash: (ws, rel) => moveToTrash([treeKey(ws, rel)]),
    getTargetDir: () => targetDirFor(focusKey()) || { ws: '', dirRel: '' },
    undo,
    redo,
    onWorkspaceRefreshed,
    getProblems,
    onFileSaved: () => scheduleProblems(300),
    onTabsChanged: () => scheduleProblems(),
    downloadUrlFor,
    problemsForTab: (tab) => (tab?.kind === 'file' ? problemsFor(treeKey(tab.workspace, tab.relPath)) : null),
    hasEdit: () => Boolean(ex.edit),
    getPanes: () => ({ openEditors: Boolean(ex.panes.openEditors), outline: Boolean(ex.panes.outline), timeline: Boolean(ex.panes.timeline) }),
    setPanes: (p) => {
      ex.panes = { openEditors: Boolean(p?.openEditors), outline: Boolean(p?.outline), timeline: Boolean(p?.timeline) };
      savePaneState(ex.panes);
    },
  };
}
