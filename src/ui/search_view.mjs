// Search view (VS Code / Antigravity parity): streaming ripgrep results, list/tree views with a
// virtualized result list, history, multi-line queries, Search Only in Open Editors, keyboard
// navigation, context menu, replace preview + undo, Search Editor, F4 navigation, activity badge.
import { applyPreserveCase } from '../highlight.mjs';

export const SEARCH_ROW_HEIGHT = 26; // matches the roomier Explorer rows
const OVERSCAN = 12;
const HISTORY_KEY = 'sidekick:searchHistory';
const REPLACE_HISTORY_KEY = 'sidekick:replaceHistory';
const MAX_HISTORY = 50;
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

// ---------------------------------------------------------------------------------------------
// Pure helpers (unit tested)
// ---------------------------------------------------------------------------------------------

/** JS RegExp equivalent of the search (for editor highlights and replace previews), or null. */
export function buildQueryRegex(query, { caseSensitive = false, wholeWord = false, isRegex = false, global = true } = {}) {
  if (!query) return null;
  let source = isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (wholeWord) {
    source = isRegex
      ? `\\b(?:${source})\\b`
      : `${/^\w/.test(query) ? '\\b' : ''}${source}${/\w$/.test(query) ? '\\b' : ''}`;
  }
  try {
    return new RegExp(source, `${global ? 'g' : ''}${caseSensitive ? '' : 'i'}${isRegex ? 'm' : ''}`);
  } catch {
    return null;
  }
}

/** What a match becomes after replacing ($1 groups, Preserve Case), like VS Code's preview. */
export function previewReplacement(matchText, replaceText, { query = '', isRegex = false, caseSensitive = false, wholeWord = false, preserveCase = false } = {}) {
  let out = String(replaceText ?? '');
  if (isRegex && query) {
    const rx = buildQueryRegex(query, { caseSensitive, wholeWord, isRegex, global: false });
    const m = rx?.exec(matchText);
    if (m) {
      out = out.replace(/\$(\$|&|\d+)/g, (_, token) => {
        if (token === '$') return '$';
        if (token === '&') return m[0];
        const idx = Number(token);
        return idx > 0 && idx < m.length ? m[idx] ?? '' : `$${token}`;
      });
    }
  }
  return preserveCase ? applyPreserveCase(matchText, out) : out;
}

const byPath = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

export function fileKeyOf(f) {
  return `f:${f.workspace}::${f.relPath}`;
}

/**
 * Flat, renderable rows for the virtualized result list.
 * Row: { kind: 'folder'|'file'|'match', key, depth, file?, match?, matchIndex?, label, count?, collapsed? }
 */
export function buildSearchRows(files, { mode = 'list', collapsed = new Set(), multiRoot = false } = {}) {
  const rows = [];
  const sorted = [...files].sort((a, b) => byPath(`${a.workspace}/${a.relPath}`, `${b.workspace}/${b.relPath}`));
  const pushFile = (f, depth, parentKeys) => {
    const key = fileKeyOf(f);
    const isCollapsed = collapsed.has(key);
    rows.push({ kind: 'file', key, depth, file: f, label: f.name, count: f.matches.length, collapsed: isCollapsed, parents: parentKeys });
    if (isCollapsed) return;
    f.matches.forEach((m, i) => {
      rows.push({ kind: 'match', key: `m:${f.workspace}::${f.relPath}::${i}`, depth: depth + 1, file: f, match: m, matchIndex: i, parents: [...parentKeys, key] });
    });
  };
  if (mode !== 'tree') {
    for (const f of sorted) pushFile(f, 0, []);
    return rows;
  }
  // Tree: workspace (multi-root) -> folders (single-child chains compacted) -> files -> matches
  const root = { children: new Map(), files: [], count: 0 };
  for (const f of sorted) {
    const parts = [...(multiRoot ? [`\u0000${f.workspace}`] : []), ...f.relPath.split('/').slice(0, -1)];
    let node = root;
    node.count += f.matches.length;
    let path = '';
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      if (!node.children.has(part)) node.children.set(part, { name: part, path, ws: f.workspace, children: new Map(), files: [], count: 0 });
      node = node.children.get(part);
      node.count += f.matches.length;
    }
    node.files.push(f);
  }
  const walk = (node, depth, parentKeys) => {
    for (const child of [...node.children.values()].sort((a, b) => byPath(a.name, b.name))) {
      let c = child;
      const names = [c.name.startsWith('\u0000') ? c.name.slice(1).split('/').pop() : c.name];
      while (c.children.size === 1 && c.files.length === 0 && !c.name.startsWith('\u0000')) {
        c = [...c.children.values()][0];
        names.push(c.name);
      }
      const key = `d:${c.ws}::${c.path}`;
      const isCollapsed = collapsed.has(key);
      const relDir = c.path.split('/').filter((p) => !p.startsWith('\u0000')).join('/');
      rows.push({ kind: 'folder', key, depth, label: names.join('/'), count: c.count, collapsed: isCollapsed, ws: c.ws, relDir, parents: parentKeys, isRoot: c.name.startsWith('\u0000') && names.length === 1 });
      if (!isCollapsed) walk(c, depth + 1, [...parentKeys, key]);
    }
    for (const f of node.files) pushFile(f, depth, parentKeys);
  };
  walk(root, 0, []);
  return rows;
}

/** Files under a folder row (tree mode). */
export function filesUnderFolder(files, ws, relDir) {
  return files.filter((f) => f.workspace === ws && (!relDir || f.relPath === relDir || f.relPath.startsWith(`${relDir}/`)));
}

/** VS Code-style Search Editor text. */
export function formatSearchEditor({ query, flags = {}, include = '', exclude = '', files = [], totalMatches = 0 }) {
  const flagWords = [flags.caseSensitive && 'CaseSensitive', flags.wholeWord && 'WordMatch', flags.isRegex && 'RegExp', flags.onlyOpenEditors && 'OpenEditors', flags.useIgnoreFiles === false && 'IgnoreExcludeSettings'].filter(Boolean);
  const lines = [`# Query: ${String(query).replace(/\n/g, '\\n')}`];
  if (flagWords.length) lines.push(`# Flags: ${flagWords.join(' ')}`);
  if (include) lines.push(`# Including: ${include}`);
  if (exclude) lines.push(`# Excluding: ${exclude}`);
  lines.push('');
  lines.push(`${totalMatches} result${totalMatches === 1 ? '' : 's'} - ${files.length} file${files.length === 1 ? '' : 's'}`);
  const sorted = [...files].sort((a, b) => byPath(`${a.dir}/${a.name}`, `${b.dir}/${b.name}`));
  const entries = [];
  for (const f of sorted) {
    lines.push('');
    lines.push(`${f.dir ? `${f.dir}/` : ''}${f.name}:`);
    let last = -1;
    for (const m of f.matches) {
      if (m.line === last) continue;
      last = m.line;
      entries.push({ lineIndex: lines.length, file: f, match: m });
      lines.push(`  ${String(m.line).padStart(3)}: ${m.text}`);
    }
  }
  return { text: lines.join('\n'), entries };
}

export function pushHistory(list, value) {
  const v = String(value ?? '');
  if (!v.trim()) return list;
  return [...list.filter((x) => x !== v), v].slice(-MAX_HISTORY);
}

function loadHistory(key) {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(key) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(-MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

function saveHistory(key, list) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(list));
  } catch {
    // storage unavailable
  }
}

export function formatBadge(n) {
  if (!n) return '';
  if (n < 1000) return String(n);
  return `${Math.floor(n / 1000)}K${n >= 10000 ? '+' : ''}`;
}

// ---------------------------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------------------------

export function createSearchController(deps) {
  const {
    state,
    callTool,
    showToast,
    esc,
    ICONS,
    ci,
    fileIconSvg,
    folderIconFor,
    openFileTab,
    openVirtualDiffTab,
    openContextMenu,
    copyText,
    revealInExplorer,
    findInFolder,
    refreshAfterEdit,
    renderSidebar,
    renderActivityBar,
    getEditorSelection,
    setEditorDecorations,
    openSearchEditorTab,
    onSearchStateChange,
  } = deps;

  const sx = {
    jobId: null,
    runId: 0,
    rows: [],
    focusIndex: -1,
    currentMatch: -1,
    history: loadHistory(HISTORY_KEY),
    replaceHistory: loadHistory(REPLACE_HISTORY_KEY),
    historyPos: null,
    replaceHistoryPos: null,
    lastUndo: null, // { id, label }
    renderFrame: null,
    debounce: null,
    pollTimer: null,
    message: null,
    editorSeq: 0,
  };

  if (typeof state.searchDetailsOpen !== 'boolean') state.searchDetailsOpen = false;
  // Defaults for fields the old view did not have
  if (state.searchViewMode !== 'tree') state.searchViewMode = 'list';
  if (typeof state.searchOnlyOpenEditors !== 'boolean') state.searchOnlyOpenEditors = false;

  const flags = () => ({
    caseSensitive: state.searchCase,
    wholeWord: state.searchWholeWord,
    isRegex: state.searchRegex,
    preserveCase: state.searchPreserveCase,
    query: state.searchQuery,
  });

  function hasFilters() {
    return Boolean(state.searchInclude || state.searchExclude || state.searchOnlyOpenEditors || !state.searchUseIgnoreFiles);
  }

  function openEditorFilesByWorkspace() {
    const out = {};
    for (const ws of state.workspaces) out[ws] = [];
    for (const t of state.tabs) {
      if (t.kind === 'file' && !t.untitled && t.workspace && out[t.workspace]) out[t.workspace].push(t.relPath);
    }
    return out;
  }

  // ---- Running --------------------------------------------------------------------------------

  function stopJob() {
    clearTimeout(sx.pollTimer);
    if (sx.jobId) callTool('sidekick_search_job', { action: 'cancel', jobId: sx.jobId }).catch(() => {});
    sx.jobId = null;
  }

  function scheduleRun(delay = 300) {
    clearTimeout(sx.debounce);
    sx.debounce = setTimeout(() => run(), delay);
  }

  async function run({ addHistory = true } = {}) {
    clearTimeout(sx.debounce);
    if (!state.workspaces.length) return;
    const q = state.searchQuery;
    state.searchConfirmReplaceAll = false;
    sx.message = null;
    stopJob();
    const runId = ++sx.runId;
    if (!q || !q.trim()) {
      state.searchResult = null;
      state.searchError = null;
      state.searchLoading = false;
      setEditorDecorations?.(null);
      renderResults();
      renderActivityBar();
      return;
    }
    if (addHistory) {
      sx.history = pushHistory(sx.history, q);
      saveHistory(HISTORY_KEY, sx.history);
      sx.historyPos = null;
    }
    state.searchLoading = true;
    state.searchError = null;
    state.searchResult = { files: [], totalMatches: 0, fileCount: 0, truncated: false, limitHit: false, done: false, engine: null };
    sx.focusIndex = -1;
    sx.currentMatch = -1;
    renderResults();
    let start;
    try {
      start = await callTool('sidekick_search_job', {
        action: 'start',
        workspaces: state.workspaces,
        query: q,
        caseSensitive: state.searchCase,
        wholeWord: state.searchWholeWord,
        isRegex: state.searchRegex,
        includeGlob: state.searchInclude,
        excludeGlob: state.searchExclude,
        useIgnoreFiles: state.searchUseIgnoreFiles,
        ...(state.searchOnlyOpenEditors ? { onlyFilesByWorkspace: openEditorFilesByWorkspace() } : {}),
      });
    } catch (err) {
      if (runId !== sx.runId) return;
      state.searchLoading = false;
      state.searchError = err.message;
      state.searchResult = null;
      renderResults();
      return;
    }
    if (runId !== sx.runId) return;
    sx.jobId = start.jobId;
    state.searchResult.engine = start.engine;
    let cursor = 0;
    let delay = 40;
    const poll = async () => {
      if (runId !== sx.runId) return;
      let res;
      try {
        res = await callTool('sidekick_search_job', { action: 'poll', jobId: start.jobId, cursor });
      } catch (err) {
        if (runId !== sx.runId) return;
        state.searchLoading = false;
        state.searchError = err.message;
        renderResults();
        return;
      }
      if (runId !== sx.runId) return;
      cursor = res.cursor;
      const r = state.searchResult;
      if (res.files?.length) r.files.push(...res.files);
      r.totalMatches = res.totalMatches;
      r.fileCount = r.files.length;
      r.truncated = res.truncated;
      r.limitHit = res.limitHit;
      if (res.error && !r.files.length) state.searchError = res.error;
      if (res.done) {
        r.done = true;
        state.searchLoading = false;
        sx.jobId = null;
        r.totalMatches = r.files.reduce((n, f) => n + f.matches.length, 0);
        setEditorDecorations?.(buildQueryRegex(q, flags()) && !q.includes('\n') ? { query: q, ...flags() } : null);
        renderActivityBar();
      }
      scheduleRender();
      if (!res.done) {
        sx.pollTimer = setTimeout(poll, res.files?.length ? 16 : delay);
        delay = Math.min(250, delay * 1.5);
      }
    };
    sx.pollTimer = setTimeout(poll, 30);
  }

  function clear() {
    stopJob();
    sx.runId++;
    state.searchQuery = '';
    state.searchReplace = '';
    state.searchResult = null;
    state.searchError = null;
    state.searchLoading = false;
    state.searchConfirmReplaceAll = false;
    sx.message = null;
    setEditorDecorations?.(null);
    renderActivityBar();
    renderSidebar();
    onSearchStateChange?.();
  }

  // ---- Header actions (title bar of the view) -------------------------------------------------

  function renderHeaderActions(actionsEl) {
    const hasFiles = Boolean(state.searchResult?.files?.length);
    const allCollapsed = hasFiles && state.searchResult.files.every((f) => state.collapsedSearchFiles.has(fileKeyOf(f)));
    actionsEl.innerHTML = `
      <button type="button" class="icon-btn" id="actRefreshSearch" title="Refresh" aria-label="Refresh search">${ICONS.refresh}</button>
      <button type="button" class="icon-btn" id="actClearSearch" title="Clear Search Results" aria-label="Clear search results">${ICONS.clear}</button>
      <button type="button" class="icon-btn" id="actSearchEditor" title="Open New Search Editor" aria-label="Open new search editor">${ci('new-file')}</button>
      <button type="button" class="icon-btn" id="actSearchViewMode" title="${state.searchViewMode === 'tree' ? 'View as List' : 'View as Tree'}" aria-label="${state.searchViewMode === 'tree' ? 'View as list' : 'View as tree'}">${ci(state.searchViewMode === 'tree' ? 'list-flat' : 'list-tree')}</button>
      <button type="button" class="icon-btn" id="actToggleCollapseSearch" title="${allCollapsed ? 'Expand All' : 'Collapse All'}" aria-label="${allCollapsed ? 'Expand all search results' : 'Collapse all search results'}">${allCollapsed ? ICONS.expandAll : ICONS.collapseAll}</button>
    `;
    actionsEl.querySelector('#actRefreshSearch').onclick = () => run({ addHistory: false });
    actionsEl.querySelector('#actClearSearch').onclick = () => clear();
    actionsEl.querySelector('#actSearchEditor').onclick = () => openSearchEditor();
    actionsEl.querySelector('#actSearchViewMode').onclick = () => {
      state.searchViewMode = state.searchViewMode === 'tree' ? 'list' : 'tree';
      renderSidebar();
      onSearchStateChange?.();
    };
    actionsEl.querySelector('#actToggleCollapseSearch').onclick = () => {
      if (!hasFiles) return;
      if (allCollapsed) state.collapsedSearchFiles.clear();
      else {
        for (const f of state.searchResult.files) state.collapsedSearchFiles.add(fileKeyOf(f));
        for (const r of sx.rows) if (r.kind === 'folder') state.collapsedSearchFiles.add(r.key);
      }
      renderSidebar();
    };
  }

  // ---- Widget -------------------------------------------------------------------------------

  function pill(id, on, title, icon, extraCls = '') {
    return `<button type="button" id="${id}" class="toggle-pill ${extraCls} ${on ? 'active' : ''}" title="${esc(title)}" aria-pressed="${on}">${icon}</button>`;
  }

  function renderBody(container) {
    if (!state.workspaces.length && state.hydrated) {
      deps.renderNoFolder(container);
      return;
    }
    const showDetails = Boolean(state.searchDetailsOpen);
    const cmdKey = IS_MAC ? '⌘' : 'Ctrl+';
    container.innerHTML = `
    <div class="search-view">
      <div class="search-progress${state.searchLoading ? ' active' : ''}" id="searchProgress"></div>
      <div class="search-controls">
        <div class="search-widget-row">
          <button type="button" id="toggleReplaceOpen" class="search-replace-toggle" title="Toggle Replace (⇧${cmdKey}H)" aria-label="Toggle Replace" aria-expanded="${state.searchReplaceOpen}">
            ${state.searchReplaceOpen ? ICONS.chevronDown : ICONS.chevronRight}
          </button>
          <div class="search-inputs-col">
            <div class="input-wrap search-input-wrap">
              <textarea id="searchQueryInput" rows="1" placeholder="Search" autocomplete="off" spellcheck="false" aria-label="Search: Type Search Term and press Enter to search">${esc(state.searchQuery)}</textarea>
              ${pill('toggleCase', state.searchCase, `Match Case (⌥${cmdKey}C)`, ci('case-sensitive'))}
              ${pill('toggleWholeWord', state.searchWholeWord, `Match Whole Word (⌥${cmdKey}W)`, ci('whole-word'), 'toggle-whole-word')}
              ${pill('toggleRegex', state.searchRegex, `Use Regular Expression (⌥${cmdKey}R)`, ci('regex'))}
            </div>
            ${
              state.searchReplaceOpen
                ? `<div class="search-replace-row">
              <div class="input-wrap search-input-wrap">
                <textarea id="searchReplaceInput" rows="1" placeholder="Replace" autocomplete="off" spellcheck="false" aria-label="Replace: Type replace term and press Enter to preview">${esc(state.searchReplace)}</textarea>
                ${pill('togglePreserveCase', state.searchPreserveCase, `Preserve Case (⌥${cmdKey}P)`, ci('preserve-case'))}
              </div>
              <button type="button" id="btnReplaceAll" class="icon-btn" title="Replace All (⌥${cmdKey}Enter)" aria-label="Replace All" ${state.searchResult?.files?.length ? '' : 'disabled'}>${ICONS.replaceAll}</button>
            </div>`
                : ''
            }
          </div>
        </div>
        <div class="search-details-bar">
          <button type="button" id="toggleSearchDetails" class="search-details-btn ${hasFilters() ? 'has-filters' : ''}" title="Toggle Search Details (⇧${cmdKey}J)" aria-label="Toggle Search Details" aria-expanded="${showDetails}">${ci('ellipsis')}</button>
        </div>
        ${
          showDetails
            ? `<div class="search-details-fields">
          <div>
            <label class="search-field-label" for="searchIncludeInput">files to include</label>
            <div class="input-wrap">
              <input id="searchIncludeInput" type="text" placeholder="e.g. *.ts, src/**/include" value="${esc(state.searchInclude)}" autocomplete="off" spellcheck="false" />
              ${pill('toggleOpenEditors', state.searchOnlyOpenEditors, 'Search only in Open Editors', ci('book'))}
            </div>
          </div>
          <div>
            <label class="search-field-label" for="searchExcludeInput">files to exclude</label>
            <div class="input-wrap">
              <input id="searchExcludeInput" type="text" placeholder="e.g. *.ts, src/**/exclude" value="${esc(state.searchExclude)}" autocomplete="off" spellcheck="false" />
              ${pill('toggleIgnoreFiles', state.searchUseIgnoreFiles, 'Use Exclude Settings and Ignore Files', ICONS.ignoreFiles)}
            </div>
          </div>
        </div>`
            : ''
        }
      </div>
      <div id="searchConfirmSlot"></div>
      <div id="searchMessage" class="search-message"></div>
      <div id="searchResults" class="search-results scroller" tabindex="0" role="tree" aria-label="Search Results"><div class="search-spacer" id="searchSpacer"><div class="search-window" id="searchWindow"></div></div></div>
    </div>`;
    bindWidget(container);
    renderResults();
  }

  function autoGrow(ta) {
    ta.style.height = 'auto';
    const max = 10 * 18 + 6;
    ta.style.height = `${Math.min(max, Math.max(22, ta.scrollHeight))}px`;
  }

  function insertNewline(ta) {
    const s = ta.selectionStart;
    const e = ta.selectionEnd;
    ta.value = `${ta.value.slice(0, s)}\n${ta.value.slice(e)}`;
    ta.selectionStart = ta.selectionEnd = s + 1;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function historyNav(ta, dir, which) {
    const list = which === 'replace' ? sx.replaceHistory : sx.history;
    if (!list.length) return false;
    const posKey = which === 'replace' ? 'replaceHistoryPos' : 'historyPos';
    let pos = sx[posKey] ?? list.length;
    pos = Math.max(0, Math.min(list.length, pos + dir));
    sx[posKey] = pos;
    const val = pos >= list.length ? '' : list[pos];
    ta.value = val;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.selectionStart = ta.selectionEnd = val.length;
    return true;
  }

  function bindWidget(container) {
    const q = container.querySelector('#searchQueryInput');
    autoGrow(q);
    q.oninput = () => {
      state.searchQuery = q.value;
      autoGrow(q);
      scheduleRun();
      onSearchStateChange?.();
    };
    q.onkeydown = (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || (e.altKey && !e.metaKey)) && !e.shiftKey) {
        // ⌃↩ inserts a newline: multi-line search
        e.preventDefault();
        insertNewline(q);
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.altKey) {
        e.preventDefault();
        promptReplaceAll();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        run();
      } else if (e.key === 'ArrowUp' && !q.value.slice(0, q.selectionStart).includes('\n')) {
        if (historyNav(q, -1, 'query')) e.preventDefault();
      } else if (e.key === 'ArrowDown' && !q.value.slice(q.selectionEnd).includes('\n')) {
        if (sx.historyPos !== null && historyNav(q, 1, 'query')) e.preventDefault();
        else if (state.searchResult?.files?.length) {
          e.preventDefault();
          focusResults(0);
        }
      } else if (e.key === 'Escape' && state.searchQuery) {
        e.preventDefault();
        clear();
      }
    };
    const rep = container.querySelector('#searchReplaceInput');
    if (rep) {
      autoGrow(rep);
      rep.oninput = () => {
        state.searchReplace = rep.value;
        autoGrow(rep);
        scheduleRender();
        onSearchStateChange?.();
      };
      rep.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.altKey && e.key === 'Enter') {
          e.preventDefault();
          promptReplaceAll();
        } else if (e.key === 'Enter' && (e.ctrlKey || e.altKey)) {
          e.preventDefault();
          insertNewline(rep);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          sx.replaceHistory = pushHistory(sx.replaceHistory, rep.value);
          saveHistory(REPLACE_HISTORY_KEY, sx.replaceHistory);
          const first = state.searchResult?.files?.[0];
          if (first) openReplacePreview(first);
        } else if (e.key === 'ArrowUp' && !rep.value.slice(0, rep.selectionStart).includes('\n')) {
          if (historyNav(rep, -1, 'replace')) e.preventDefault();
        } else if (e.key === 'ArrowDown' && !rep.value.slice(rep.selectionEnd).includes('\n')) {
          if (sx.replaceHistoryPos !== null && historyNav(rep, 1, 'replace')) e.preventDefault();
        }
      };
    }
    const toggle = (id, key, rerun = true) => {
      const el = container.querySelector(`#${id}`);
      if (!el) return;
      el.onclick = () => {
        state[key] = !state[key];
        el.classList.toggle('active', state[key]);
        el.setAttribute('aria-pressed', String(state[key]));
        onSearchStateChange?.();
        if (rerun && state.searchQuery.trim()) run({ addHistory: false });
        else scheduleRender();
      };
    };
    toggle('toggleCase', 'searchCase');
    toggle('toggleWholeWord', 'searchWholeWord');
    toggle('toggleRegex', 'searchRegex');
    toggle('togglePreserveCase', 'searchPreserveCase', false);
    toggle('toggleIgnoreFiles', 'searchUseIgnoreFiles');
    toggle('toggleOpenEditors', 'searchOnlyOpenEditors');
    container.querySelector('#toggleReplaceOpen').onclick = () => {
      state.searchReplaceOpen = !state.searchReplaceOpen;
      renderSidebar();
      onSearchStateChange?.();
      requestAnimationFrame(() => container.querySelector(state.searchReplaceOpen ? '#searchReplaceInput' : '#searchQueryInput')?.focus());
    };
    container.querySelector('#toggleSearchDetails').onclick = () => toggleDetails();
    const btnReplaceAll = container.querySelector('#btnReplaceAll');
    if (btnReplaceAll) btnReplaceAll.onclick = () => promptReplaceAll();
    for (const [id, key] of [
      ['searchIncludeInput', 'searchInclude'],
      ['searchExcludeInput', 'searchExclude'],
    ]) {
      const inp = container.querySelector(`#${id}`);
      if (!inp) continue;
      inp.oninput = () => {
        state[key] = inp.value;
        onSearchStateChange?.();
        if (state.searchQuery.trim()) scheduleRun(500);
      };
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          run({ addHistory: false });
        }
      };
    }
    const results = container.querySelector('#searchResults');
    results.onscroll = () => scheduleRender();
    results.onclick = (e) => onResultsClick(e);
    results.oncontextmenu = (e) => onResultsContextMenu(e);
    results.onkeydown = (e) => onResultsKeyDown(e);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body || !container.contains(document.activeElement)) q.focus();
    });
  }

  function toggleDetails() {
    // Hiding the details keeps the filters active (the "…" button shows a dot), like VS Code
    state.searchDetailsOpen = !state.searchDetailsOpen;
    renderSidebar();
    onSearchStateChange?.();
    requestAnimationFrame(() => document.getElementById(state.searchDetailsOpen ? 'searchIncludeInput' : 'searchQueryInput')?.focus());
  }

  // ---- Results --------------------------------------------------------------------------------

  function scheduleRender() {
    if (sx.renderFrame) return;
    sx.renderFrame = requestAnimationFrame(() => {
      sx.renderFrame = null;
      renderResults();
    });
  }

  function renderMessage() {
    const msgEl = document.getElementById('searchMessage');
    const confirmEl = document.getElementById('searchConfirmSlot');
    const prog = document.getElementById('searchProgress');
    if (prog) prog.classList.toggle('active', Boolean(state.searchLoading));
    if (confirmEl) {
      const r = state.searchResult;
      if (state.searchConfirmReplaceAll && r?.files?.length) {
        const repLabel = state.searchReplace ? `'${state.searchReplace}'` : 'an empty string';
        confirmEl.innerHTML = `<div class="inline-confirm"><div>Replace ${r.totalMatches} occurrence${r.totalMatches === 1 ? '' : 's'} across ${r.fileCount} file${r.fileCount === 1 ? '' : 's'} with ${esc(repLabel)}?</div><div class="inline-confirm-actions"><button type="button" class="btn-sm primary" id="confirmReplaceAllYes">Replace</button><button type="button" class="btn-sm secondary" id="confirmReplaceAllNo">Cancel</button></div></div>`;
        confirmEl.querySelector('#confirmReplaceAllYes').onclick = () => replaceAll();
        confirmEl.querySelector('#confirmReplaceAllNo').onclick = () => {
          state.searchConfirmReplaceAll = false;
          renderMessage();
        };
      } else confirmEl.innerHTML = '';
    }
    if (!msgEl) return;
    const r = state.searchResult;
    const parts = [];
    if (sx.message) {
      parts.push(`<span>${esc(sx.message.text)}</span>`);
      if (sx.message.undo) parts.push(' - <a href="#" data-search-msg="undo">Undo</a>');
    } else if (state.searchError) {
      parts.push(`<span class="search-error">${esc(state.searchError)}</span>`);
    } else if (r && state.searchQuery.trim()) {
      if (!r.files.length && r.done) {
        parts.push('<span>No results found. Review your settings for configured exclusions and check your gitignore files - </span><a href="#" data-search-msg="settings">Open Settings</a>');
      } else if (r.files.length) {
        parts.push(
          `<span>${r.totalMatches} result${r.totalMatches === 1 ? '' : 's'} in ${r.fileCount} file${r.fileCount === 1 ? '' : 's'}${state.searchLoading ? '…' : ''}</span>`,
        );
        if (r.done) parts.push(' - <a href="#" data-search-msg="editor">Open in editor</a>');
      } else if (state.searchLoading) parts.push('<span>Searching…</span>');
      if (r.limitHit || r.truncated) {
        parts.push('<div class="search-truncated">The result set only contains a subset of all matches. Be more specific in your search to narrow down the results.</div>');
      }
    }
    msgEl.innerHTML = parts.join('');
    msgEl.onclick = (e) => {
      const a = e.target.closest('[data-search-msg]');
      if (!a) return;
      e.preventDefault();
      if (a.dataset.searchMsg === 'undo') undoReplace();
      else if (a.dataset.searchMsg === 'editor') openSearchEditor();
      else if (a.dataset.searchMsg === 'settings') deps.openSettings?.();
    };
  }

  function rowHtml(row, idx, showReplace) {
    const pad = 8 + row.depth * 16;
    const focused = idx === sx.focusIndex ? ' focused' : '';
    if (row.kind === 'match') {
      const m = row.match;
      const before = m.text.slice(0, m.col);
      const hitText = m.text.slice(m.col, m.col + Math.min(m.matchLen, m.text.length - m.col));
      const after = m.text.slice(m.col + hitText.length);
      const lead = before.length > 40 ? `…${before.slice(-36).trimStart()}` : before.trimStart();
      let body;
      if (showReplace) {
        const rep = previewReplacement(m.matchText || hitText, state.searchReplace, flags());
        body = `${esc(lead)}<span class="search-hl-del">${esc(hitText)}</span>${rep ? `<span class="search-hl-add">${esc(rep)}</span>` : ''}${esc(after)}`;
      } else {
        body = `${esc(lead)}<span class="search-hl">${esc(hitText)}</span>${esc(after)}`;
      }
      return `<div class="search-row search-match-row${focused}" id="sr-${idx}" data-idx="${idx}" data-row-key="${esc(row.key)}" role="treeitem" aria-level="${row.depth + 1}" style="top:${idx * SEARCH_ROW_HEIGHT}px;padding-left:${pad + 16}px" title="${esc(`Ln ${m.line}, Col ${m.rawCol + 1}: ${m.text.trim()}`)}"><span class="search-match-text">${body}</span><span class="row-actions">${showReplace ? `<button type="button" class="row-action-btn" data-act="replace" title="Replace (${IS_MAC ? '⇧⌘1' : 'Ctrl+Shift+1'})" aria-label="Replace match">${ICONS.replace}</button>` : ''}<button type="button" class="row-action-btn" data-act="dismiss" title="Dismiss (Delete)" aria-label="Dismiss match">${ICONS.dismiss}</button></span></div>`;
    }
    const chevron = row.collapsed ? ICONS.chevronRight : ICONS.chevronDown;
    if (row.kind === 'folder') {
      return `<div class="search-row search-folder-row${focused}" id="sr-${idx}" data-idx="${idx}" data-row-key="${esc(row.key)}" role="treeitem" aria-level="${row.depth + 1}" aria-expanded="${!row.collapsed}" style="top:${idx * SEARCH_ROW_HEIGHT}px;padding-left:${pad}px" title="${esc(row.relDir || row.label)}"><span class="tree-chevron">${chevron}</span><span class="tree-icon">${folderIconFor(row.label)}</span><span class="tree-name">${esc(row.label)}</span><span class="row-actions">${showReplace ? `<button type="button" class="row-action-btn" data-act="replace" title="Replace All" aria-label="Replace all in folder">${ICONS.replaceAll}</button>` : ''}<button type="button" class="row-action-btn" data-act="dismiss" title="Dismiss" aria-label="Dismiss folder">${ICONS.dismiss}</button></span><span class="section-count">${row.count}</span></div>`;
    }
    const f = row.file;
    const ext = f.name.includes('.') ? `.${f.name.split('.').pop().toLowerCase()}` : '';
    const showDir = state.searchViewMode !== 'tree' && f.dir;
    return `<div class="search-row search-file-row${focused}" id="sr-${idx}" data-idx="${idx}" data-row-key="${esc(row.key)}" role="treeitem" aria-level="${row.depth + 1}" aria-expanded="${!row.collapsed}" style="top:${idx * SEARCH_ROW_HEIGHT}px;padding-left:${pad}px" title="${esc(f.workspace ? `${f.workspace}/${f.relPath}` : f.relPath)}"><span class="tree-chevron">${chevron}</span><span class="tree-icon">${fileIconSvg(f.name, ext)}</span><span class="tree-name">${esc(f.name)}</span>${showDir ? `<span class="tree-dir-hint">${esc(f.dir)}</span>` : ''}<span class="row-actions">${showReplace ? `<button type="button" class="row-action-btn" data-act="replace" title="Replace All" aria-label="Replace all in file">${ICONS.replaceAll}</button>` : ''}<button type="button" class="row-action-btn" data-act="dismiss" title="Dismiss" aria-label="Dismiss file">${ICONS.dismiss}</button></span><span class="section-count">${row.count}</span></div>`;
  }

  function renderResults() {
    renderMessage();
    const resEl = document.getElementById('searchResults');
    const spacer = document.getElementById('searchSpacer');
    const win = document.getElementById('searchWindow');
    if (!resEl || !spacer || !win) return;
    const r = state.searchResult;
    if (!state.searchQuery.trim() || !r || !r.files.length) {
      sx.rows = [];
      spacer.style.height = '0px';
      win.innerHTML = '';
      return;
    }
    sx.rows = buildSearchRows(r.files, {
      mode: state.searchViewMode,
      collapsed: state.collapsedSearchFiles,
      multiRoot: state.workspaces.length > 1,
    });
    spacer.style.height = `${sx.rows.length * SEARCH_ROW_HEIGHT}px`;
    const first = Math.max(0, Math.floor(resEl.scrollTop / SEARCH_ROW_HEIGHT) - OVERSCAN);
    const last = Math.min(sx.rows.length, Math.ceil((resEl.scrollTop + resEl.clientHeight) / SEARCH_ROW_HEIGHT) + OVERSCAN);
    const showReplace = state.searchReplaceOpen;
    const html = [];
    for (let i = first; i < last; i++) html.push(rowHtml(sx.rows[i], i, showReplace));
    win.innerHTML = html.join('');
    resEl.setAttribute('aria-activedescendant', sx.focusIndex >= 0 ? `sr-${sx.focusIndex}` : '');
  }

  function rowFromEvent(e) {
    const el = e.target.closest?.('.search-row[data-idx]');
    if (!el) return null;
    const idx = Number(el.dataset.idx);
    return { el, idx, row: sx.rows[idx] };
  }

  function toggleRow(row) {
    if (row.kind === 'match') return;
    if (state.collapsedSearchFiles.has(row.key)) state.collapsedSearchFiles.delete(row.key);
    else state.collapsedSearchFiles.add(row.key);
    renderResults();
  }

  function onResultsClick(e) {
    const hit = rowFromEvent(e);
    if (!hit?.row) return;
    sx.focusIndex = hit.idx;
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'dismiss') return dismissRow(hit.row);
    if (act === 'replace') return replaceRow(hit.row);
    if (hit.row.kind === 'match') {
      openMatch(hit.row, { preserveFocus: false });
      renderResults();
    } else toggleRow(hit.row);
  }

  function focusResults(index) {
    const resEl = document.getElementById('searchResults');
    if (!resEl || !sx.rows.length) return;
    sx.focusIndex = Math.max(0, Math.min(sx.rows.length - 1, index));
    resEl.focus({ preventScroll: true });
    ensureVisible(sx.focusIndex);
    renderResults();
  }

  function ensureVisible(idx) {
    const resEl = document.getElementById('searchResults');
    if (!resEl) return;
    const top = idx * SEARCH_ROW_HEIGHT;
    if (top < resEl.scrollTop) resEl.scrollTop = top;
    else if (top + SEARCH_ROW_HEIGHT > resEl.scrollTop + resEl.clientHeight) resEl.scrollTop = top + SEARCH_ROW_HEIGHT - resEl.clientHeight;
  }

  function onResultsKeyDown(e) {
    if (e.target.id !== 'searchResults') return;
    const row = sx.rows[sx.focusIndex];
    const mod = IS_MAC ? e.metaKey : e.ctrlKey;
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const pageSize = Math.max(1, Math.floor(e.currentTarget.clientHeight / SEARCH_ROW_HEIGHT) - 1);
    switch (e.key) {
      case 'ArrowDown':
        handled();
        return focusResults(sx.focusIndex + 1);
      case 'ArrowUp':
        handled();
        if (sx.focusIndex <= 0) {
          document.getElementById('searchQueryInput')?.focus();
          return;
        }
        return focusResults(sx.focusIndex - 1);
      case 'PageDown':
        handled();
        return focusResults(sx.focusIndex + pageSize);
      case 'PageUp':
        handled();
        return focusResults(sx.focusIndex - pageSize);
      case 'Home':
        handled();
        return focusResults(0);
      case 'End':
        handled();
        return focusResults(sx.rows.length - 1);
      case 'ArrowRight':
        handled();
        if (row && row.kind !== 'match' && row.collapsed) toggleRow(row);
        else focusResults(sx.focusIndex + 1);
        return;
      case 'ArrowLeft': {
        handled();
        if (!row) return;
        if (row.kind !== 'match' && !row.collapsed) return toggleRow(row);
        const parentKey = row.parents?.[row.parents.length - 1];
        const pIdx = parentKey ? sx.rows.findIndex((r) => r.key === parentKey) : -1;
        if (pIdx >= 0) focusResults(pIdx);
        return;
      }
      case 'Enter':
      case ' ':
        handled();
        if (!row) return;
        if (row.kind === 'match') openMatch(row, { preserveFocus: e.key === ' ' });
        else toggleRow(row);
        return;
      case 'Delete':
      case 'Backspace':
        handled();
        if (row) dismissRow(row);
        return;
      case 'Escape':
        handled();
        document.getElementById('searchQueryInput')?.focus();
        return;
      default:
    }
    if (mod && e.key.toLowerCase() === 'c' && !e.shiftKey && row) {
      handled();
      copyRow(row);
    } else if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey && sx.lastUndo) {
      handled();
      undoReplace();
    } else if (mod && e.shiftKey && (e.key === '1' || e.code === 'Digit1') && row && state.searchReplaceOpen) {
      handled();
      replaceRow(row);
    }
  }

  // ---- Opening matches ------------------------------------------------------------------------

  function openMatch(row, { preserveFocus = false } = {}) {
    const f = row.file;
    const m = row.match;
    sx.currentMatch = allMatchRows().findIndex((r) => r.key === row.key);
    if (state.searchReplaceOpen) {
      // Like VS Code: with the replace box open a result shows the Replace Preview diff
      openReplacePreview(f);
      return;
    }
    openFileTab(f.relPath, m.line, f.workspace, { select: { line: m.line, col: m.rawCol, len: m.matchLen }, preserveFocus, preview: true }).then(() => {
      if (preserveFocus) document.getElementById('searchResults')?.focus({ preventScroll: true });
    });
  }

  function allMatchRows() {
    // Every match in display order, ignoring collapsed state (F4 walks through collapsed files too)
    const r = state.searchResult;
    if (!r?.files?.length) return [];
    return buildSearchRows(r.files, { mode: state.searchViewMode, collapsed: new Set(), multiRoot: state.workspaces.length > 1 }).filter((x) => x.kind === 'match');
  }

  /** F4 / ⇧F4: open the next / previous result. */
  function navigateMatch(dir) {
    const matches = allMatchRows();
    if (!matches.length) return false;
    sx.currentMatch = (sx.currentMatch + dir + matches.length) % matches.length;
    if (sx.currentMatch < 0) sx.currentMatch = 0;
    const target = matches[sx.currentMatch];
    for (const k of target.parents || []) state.collapsedSearchFiles.delete(k);
    renderResults();
    sx.focusIndex = sx.rows.findIndex((r) => r.key === target.key);
    if (sx.focusIndex >= 0) ensureVisible(sx.focusIndex);
    renderResults();
    const f = target.file;
    const m = target.match;
    openFileTab(f.relPath, m.line, f.workspace, { select: { line: m.line, col: m.rawCol, len: m.matchLen }, preview: true });
    return true;
  }

  // ---- Dismiss / copy / context menu ------------------------------------------------------------

  function recount() {
    const r = state.searchResult;
    r.files = r.files.filter((f) => f.matches.length > 0);
    r.fileCount = r.files.length;
    r.totalMatches = r.files.reduce((n, f) => n + f.matches.length, 0);
    renderActivityBar();
    renderResults();
  }

  function dismissRow(row) {
    const r = state.searchResult;
    if (!r) return;
    if (row.kind === 'match') row.file.matches.splice(row.matchIndex, 1);
    else if (row.kind === 'file') r.files = r.files.filter((f) => f !== row.file);
    else {
      const gone = new Set(filesUnderFolder(r.files, row.ws, row.relDir));
      r.files = r.files.filter((f) => !gone.has(f));
    }
    recount();
    sx.focusIndex = Math.min(sx.focusIndex, sx.rows.length - 1);
    renderResults();
  }

  function rowText(row) {
    if (row.kind === 'match') return `  ${row.match.line},${row.match.rawCol + 1}: ${row.match.text.trim()}`;
    if (row.kind === 'file') return `${row.file.workspace}/${row.file.relPath}`;
    return `${row.ws}/${row.relDir}`;
  }

  function copyRow(row) {
    if (row.kind === 'match') return copyText(row.match.text.trim(), 'Copied');
    if (row.kind === 'file') {
      const f = row.file;
      return copyText([`${f.workspace}/${f.relPath}`, ...f.matches.map((m) => `  ${m.line},${m.rawCol + 1}: ${m.text.trim()}`)].join('\n'), 'Copied');
    }
    return copyText(rowText(row), 'Copied');
  }

  function copyAll() {
    const r = state.searchResult;
    if (!r?.files?.length) return;
    const text = r.files
      .map((f) => [`${f.workspace}/${f.relPath}`, ...f.matches.map((m) => `  ${m.line},${m.rawCol + 1}: ${m.text.trim()}`)].join('\n'))
      .join('\n\n');
    copyText(text, 'Copied all results');
  }

  function onResultsContextMenu(e) {
    const hit = rowFromEvent(e);
    if (!hit?.row) return;
    e.preventDefault();
    sx.focusIndex = hit.idx;
    renderResults();
    const row = hit.row;
    const items = [];
    if (state.searchReplaceOpen) items.push({ label: row.kind === 'match' ? 'Replace' : 'Replace All', hint: row.kind === 'match' ? '⇧⌘1' : '', onClick: () => replaceRow(row) }, { sep: true });
    items.push({ label: 'Dismiss', hint: IS_MAC ? '⌫' : 'Del', onClick: () => dismissRow(row) });
    items.push({ sep: true }, { label: 'Copy', hint: '⌘C', onClick: () => copyRow(row) });
    if (row.kind !== 'match') {
      const path = row.kind === 'file' ? `${row.file.workspace}/${row.file.relPath}` : `${row.ws}/${row.relDir}`;
      items.push({ label: 'Copy Path', hint: '⌥⌘C', onClick: () => copyText(path, 'Copied path') });
    }
    items.push({ label: 'Copy All', onClick: () => copyAll() });
    if (row.kind === 'file') {
      items.push({ sep: true }, { label: 'Reveal in Explorer View', onClick: () => revealInExplorer(row.file.workspace, row.file.relPath) });
    } else if (row.kind === 'folder' && row.relDir) {
      items.push({ sep: true }, { label: 'Find in Folder…', onClick: () => findInFolder(row.ws, row.relDir) });
    }
    openContextMenu(e, items);
  }

  // ---- Replace ----------------------------------------------------------------------------------

  function replaceArgs() {
    return {
      query: state.searchQuery,
      replaceText: state.searchReplace,
      caseSensitive: state.searchCase,
      wholeWord: state.searchWholeWord,
      isRegex: state.searchRegex,
      preserveCase: state.searchPreserveCase,
    };
  }

  function rememberUndo(res, label) {
    if (res?.undoId) sx.lastUndo = { id: res.undoId, label };
    sx.message = { text: label, undo: Boolean(res?.undoId) };
  }

  async function afterReplace(workspaces) {
    const keepMsg = sx.message;
    await run({ addHistory: false });
    sx.message = keepMsg;
    renderMessage();
    await refreshAfterEdit(workspaces);
  }

  async function replaceRow(row) {
    if (!state.searchReplaceOpen) return;
    try {
      if (row.kind === 'match') {
        const f = row.file;
        const m = row.match;
        const res = await callTool('sidekick_replace', {
          workspace: f.workspace,
          ...replaceArgs(),
          relPath: f.relPath,
          line: m.line,
          rawCol: m.rawCol ?? m.col,
          matchLen: m.matchLen,
        });
        rememberUndo(res, `Replaced 1 occurrence in ${f.name}`);
        await afterReplace([f.workspace]);
      } else if (row.kind === 'file') {
        const f = row.file;
        const res = await callTool('sidekick_replace', { workspace: f.workspace, ...replaceArgs(), relPath: f.relPath });
        rememberUndo(res, `Replaced ${res.replacedCount} occurrence${res.replacedCount === 1 ? '' : 's'} in ${f.name}`);
        await afterReplace([f.workspace]);
      } else {
        const files = filesUnderFolder(state.searchResult.files, row.ws, row.relDir);
        await replaceFiles(files);
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function replaceFiles(files) {
    const byWs = {};
    for (const f of files) (byWs[f.workspace] ||= []).push(f.relPath);
    const res = await callTool('sidekick_replace', {
      workspace: state.workspace,
      workspaces: Object.keys(byWs),
      ...replaceArgs(),
      onlyFilesByWorkspace: byWs,
    });
    rememberUndo(res, `Replaced ${res.replacedCount} occurrence${res.replacedCount === 1 ? '' : 's'} across ${res.filesModified} file${res.filesModified === 1 ? '' : 's'}`);
    await afterReplace(Object.keys(byWs));
  }

  function promptReplaceAll() {
    if (!state.searchQuery.trim() || !state.searchResult?.files?.length) {
      showToast('No search results to replace');
      return;
    }
    if (!state.searchReplaceOpen) {
      state.searchReplaceOpen = true;
      renderSidebar();
    }
    state.searchConfirmReplaceAll = true;
    renderMessage();
  }

  async function replaceAll() {
    state.searchConfirmReplaceAll = false;
    try {
      await replaceFiles(state.searchResult.files);
    } catch (err) {
      showToast(err.message, 'error');
      renderMessage();
    }
  }

  async function undoReplace() {
    const u = sx.lastUndo;
    if (!u) return;
    sx.lastUndo = null;
    try {
      const res = await callTool('sidekick_search_job', { action: 'undo_replace', undoId: u.id });
      sx.message = {
        text: res.skipped?.length
          ? `Restored ${res.restored.length} file(s); ${res.skipped.length} changed since and were left alone`
          : `Undid: ${u.label}`,
      };
      const keep = sx.message;
      await run({ addHistory: false });
      sx.message = keep;
      renderMessage();
      await refreshAfterEdit(state.workspaces);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function openReplacePreview(f) {
    openVirtualDiffTab({
      key: `replace-preview:${f.workspace}::${f.relPath}`,
      name: `${f.name} ↔ ${f.name} (Replace Preview)`,
      workspace: f.workspace,
      relPath: f.relPath,
      badge: 'REPLACE',
      tooltip: `${f.relPath} — Replace Preview`,
      compareSpec: {
        kind: 'replace_preview',
        workspace: f.workspace,
        relPath: f.relPath,
        ...replaceArgs(),
      },
    });
  }

  // ---- Search Editor (light: read-only results tab you can re-run) --------------------------------

  function snapshotForEditor() {
    const r = state.searchResult;
    return {
      query: state.searchQuery,
      flags: {
        caseSensitive: state.searchCase,
        wholeWord: state.searchWholeWord,
        isRegex: state.searchRegex,
        onlyOpenEditors: state.searchOnlyOpenEditors,
        useIgnoreFiles: state.searchUseIgnoreFiles,
      },
      include: state.searchInclude,
      exclude: state.searchExclude,
      files: r?.files ? r.files.map((f) => ({ ...f, matches: [...f.matches] })) : [],
      totalMatches: r?.totalMatches || 0,
    };
  }

  function openSearchEditor() {
    sx.editorSeq += 1;
    const snap = snapshotForEditor();
    openSearchEditorTab({
      key: `search-editor:${sx.editorSeq}`,
      kind: 'search-editor',
      workspace: null,
      relPath: 'Search',
      name: snap.query ? `Search: ${snap.query.split('\n')[0].slice(0, 30)}` : 'Search',
      searchSnapshot: snap,
      loading: false,
      error: null,
      stale: false,
    });
  }

  function renderSearchEditorTab(tab, body) {
    const snap = tab.searchSnapshot;
    const { text, entries } = formatSearchEditor(snap);
    const byLine = new Map(entries.map((en) => [en.lineIndex, en]));
    const lines = text.split('\n');
    body.innerHTML = `<div class="search-editor">
      <div class="search-editor-toolbar">
        <button type="button" class="btn-sm secondary" data-se="rerun">Search Again</button>
        <button type="button" class="btn-sm secondary" data-se="view">Open in Search View</button>
        <span class="search-editor-hint">Click a result to open it</span>
      </div>
      <div class="search-editor-body scroller">${lines
        .map((l, i) => {
          const en = byLine.get(i);
          const cls = i < 5 && l.startsWith('#') ? 'se-meta' : en ? 'se-result' : l.endsWith(':') && l ? 'se-file' : '';
          return `<div class="se-line ${cls}" ${en ? `data-se-line="${i}"` : ''}>${esc(l) || '&nbsp;'}</div>`;
        })
        .join('')}</div>
    </div>`;
    body.onclick = async (e) => {
      const btn = e.target.closest('[data-se]');
      if (btn?.dataset.se === 'rerun' || btn?.dataset.se === 'view') {
        state.searchQuery = snap.query;
        state.searchCase = snap.flags.caseSensitive;
        state.searchWholeWord = snap.flags.wholeWord;
        state.searchRegex = snap.flags.isRegex;
        state.searchOnlyOpenEditors = snap.flags.onlyOpenEditors;
        state.searchUseIgnoreFiles = snap.flags.useIgnoreFiles !== false;
        state.searchInclude = snap.include;
        state.searchExclude = snap.exclude;
        if (btn.dataset.se === 'view') {
          state.activeView = 'search';
          state.sidebarCollapsed = false;
          deps.renderAll();
          run({ addHistory: false });
          return;
        }
        await new Promise((resolve) => {
          run({ addHistory: false });
          const wait = () => (state.searchLoading ? setTimeout(wait, 50) : resolve());
          wait();
        });
        tab.searchSnapshot = snapshotForEditor();
        renderSearchEditorTab(tab, body);
        return;
      }
      const lineEl = e.target.closest('[data-se-line]');
      const en = lineEl && byLine.get(Number(lineEl.dataset.seLine));
      if (en) openFileTab(en.file.relPath, en.match.line, en.file.workspace, { select: { line: en.match.line, col: en.match.rawCol, len: en.match.matchLen } });
    };
  }

  // ---- Entry points ------------------------------------------------------------------------------

  /** ⇧⌘F: open the view, seed the query from the editor selection, focus + select the input. */
  function focusSearch({ replace = false } = {}) {
    const sel = getEditorSelection?.();
    if (sel && !sel.includes('\n') && sel.length <= 200) {
      state.searchQuery = sel;
      scheduleRun(0);
    }
    state.activeView = 'search';
    state.sidebarCollapsed = false;
    if (replace) state.searchReplaceOpen = true;
    if (state.isNarrow) state.narrowMode = 'sidebar';
    deps.renderAll();
    requestAnimationFrame(() => {
      const el = document.getElementById(replace ? 'searchReplaceInput' : 'searchQueryInput');
      el?.focus();
      el?.select?.();
    });
  }

  function badgeCount() {
    const r = state.searchResult;
    return state.searchQuery.trim() && r?.done ? r.totalMatches : 0;
  }

  return {
    renderBody,
    renderHeaderActions,
    run,
    focusSearch,
    toggleDetails: () => {
      if (state.activeView !== 'search') {
        state.activeView = 'search';
        state.sidebarCollapsed = false;
        state.searchDetailsOpen = true;
        deps.renderAll();
        return;
      }
      toggleDetails();
    },
    navigateMatch,
    badgeCount,
    badgeText: () => formatBadge(badgeCount()),
    renderSearchEditorTab,
    openSearchEditor,
    hasResults: () => Boolean(state.searchResult?.files?.length),
  };
}
