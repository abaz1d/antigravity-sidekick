import { esc } from '../highlight.mjs';
import { MONACO_SCROLLBAR } from './scrollbar_size.mjs';
import { currentThemeKey, currentThemeKind, getEditorRuntime, loadEditorRuntime, VSCODE_EDITOR_FONT } from './monaco_host.mjs';
import { isSensitiveFilePath } from './settings_view.mjs';
import { outlineSymbols } from './explorer_model.mjs';

// ---- Search view match highlights in the editor (VS Code findMatchHighlight) ----

/**
 * Wraps character ranges of the *text* of highlighted HTML in <span class=cls>, splitting the wrapper
 * around tags so nesting stays valid. Entities count as one character.
 */
export function wrapRangesInHtml(html, ranges, cls) {
  if (!ranges.length) return html;
  const open = `<span class="${cls}">`;
  let out = '';
  let pos = 0; // text position
  let r = 0;
  let inRange = false;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const step = () => {
    while (r < sorted.length && pos >= sorted[r][1]) {
      if (inRange) {
        out += '</span>';
        inRange = false;
      }
      r++;
    }
    if (!inRange && r < sorted.length && pos >= sorted[r][0] && pos < sorted[r][1]) {
      out += open;
      inRange = true;
    }
  };
  for (let i = 0; i < html.length; ) {
    const ch = html[i];
    if (ch === '<') {
      const end = html.indexOf('>', i);
      const tag = html.slice(i, end + 1);
      if (inRange) out += `</span>${tag}${open}`;
      else out += tag;
      i = end + 1;
      continue;
    }
    step();
    if (ch === '&') {
      const end = html.indexOf(';', i);
      const ent = end > i && end - i < 10 ? html.slice(i, end + 1) : ch;
      out += ent;
      i += ent.length;
    } else {
      out += ch;
      i++;
    }
    pos++;
    if (inRange && r < sorted.length && pos >= sorted[r][1]) {
      out += '</span>';
      inRange = false;
      r++;
    }
  }
  if (inRange) out += '</span>';
  return out.replace(new RegExp(`${open.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</span>`, 'g'), '');
}


// ---- Frontend Code Editor & Explorer CRUD Controller ----
// The editor itself is Monaco — the editor inside VS Code and Antigravity IDE — loaded lazily from the
// bundle (monaco_host.mjs) and colored by the IDE's own TextMate grammars and Dark/Light Modern themes.
// One Monaco instance is shared by all file tabs; each tab keeps its own model (text + undo history)
// and view state (scroll, cursor, folding), like editor groups in VS Code.
export function createCodeEditorController({
  state,
  callTool,
  showToast,
  ICONS,
  openFileTab,
  closeTabDirect,
  refreshWorkspace,
  renderTabs,
  renderBreadcrumbs,
  renderStatusBar,
  renderSidebar,
  renderViewer,
  updateLineSelectionDom,
  getSettings,
  onWordWrapChange,
  openWithSystemApp,
  getSelectedExplorerTargetDir,
  onDraftChange,
  onOpenCommandPalette,
  onEditorScroll,
}) {
  let wordWrap = (() => {
    try {
      return localStorage.getItem('sidekick:wordWrap') === '1';
    } catch {
      return false;
    }
  })();
  let untitledCounter = 0;
  // Called after every model switch / edit (quick diff bars, merge conflicts)
  let editorDecorator = null;

  // ---- Monaco state ----
  let rt = null; // runtime from monaco_host (monaco + TextMate)
  let ed = null; // the shared editor
  let hostEl = null; // persistent element Monaco renders into; moved into each render's slot
  let edTab = null; // tab whose model is in the editor
  let modelSeq = 0;
  let themeKind = null;
  let suppressContentEvents = false;
  let suppressScrollNotify = false;
  let suppressScrollRaf = 0;
  let statusRaf = 0;
  let layoutRaf = 0;
  let needsLayoutOnVisible = false;
  let hostResizeObserver = null;
  let searchSpec = null;
  let searchTimer = 0;
  const models = new Map(); // tab -> { model, viewState, synced, name }
  const ownerDecorations = new Map(); // owner -> decorations collection
  let blameDecorations = null;
  let searchDecorations = null;
  let highlightDecorations = null;
  const blameHoverHandlers = new Set();
  const gutterHandlers = new Set();
  let codeLenses = [];
  let codeLensEmitter = null;

  function isWordWrap() {
    return wordWrap;
  }

  // Format Document (⇧⌥F, context menu, palette) runs the project's own formatter on the server
  async function provideFormatting(model) {
    const tab = edTab;
    if (!tab || tab.untitled || tab.remote || ed.getModel() !== model) {
      showToast('Format Document works on saved local files');
      return [];
    }
    const version = model.getVersionId();
    try {
      const res = await callTool('sidekick_format', {
        workspace: tab.workspace || state.workspace,
        relPath: tab.relPath,
        content: model.getValue(),
      });
      if (typeof res?.formatted !== 'string') {
        showToast(res?.reason || 'No formatter for this file');
        return [];
      }
      if (model.isDisposed() || model.getVersionId() !== version) return []; // typed meanwhile
      return res.formatted === model.getValue() ? [] : [{ range: model.getFullModelRange(), text: res.formatted }];
    } catch (err) {
      showToast(`Format failed: ${err.message}`, 'error');
      return [];
    }
  }

  // Go to Symbol (⇧⌘O) reuses the Outline view's parser; JSON has its own provider in the runtime
  function provideSymbols(model) {
    if (model.getLanguageId().startsWith('json') || model.getValueLength() > 2_000_000) return [];
    const { monaco } = rt;
    const K = monaco.languages.SymbolKind;
    const kinds = {
      class: K.Class, interface: K.Interface, enum: K.Enum, type: K.TypeParameter, function: K.Function,
      method: K.Method, constant: K.Constant, variable: K.Variable, namespace: K.Namespace, struct: K.Struct,
      key: K.Key, string: K.String,
    };
    const convert = (list) =>
      list.map((s, i) => {
        const start = Math.min(s.line, model.getLineCount());
        const next = list[i + 1]?.line;
        const childEnd = s.children?.length ? s.children[s.children.length - 1].line : start;
        const end = Math.max(childEnd, Math.min(model.getLineCount(), next ? next - 1 : childEnd), start);
        return {
          name: s.name,
          detail: '',
          kind: kinds[s.kind] ?? K.Variable,
          tags: [],
          range: new monaco.Range(start, 1, end, model.getLineMaxColumn(end)),
          selectionRange: new monaco.Range(start, 1, start, model.getLineMaxColumn(start)),
          children: convert(s.children || []),
        };
      });
    return convert(outlineSymbols(model.getValue(), model.uri.path));
  }

  // ---- Second editor group: a light read-only view that shares the tab's model ----
  let mirror = null; // { el, editor, tab }
  let runtimeLoading = false;

  /** Shows `tab` in `slot`. Clicking it calls `onFocus(position)`, which moves the main editor there. */
  function renderMirror(tab, slot, onFocus) {
    if (!rt) {
      slot.textContent = 'Loading…';
      if (!runtimeLoading) {
        runtimeLoading = true;
        loadEditorRuntime()
          .then((runtime) => {
            rt = runtime;
            renderViewer?.();
          })
          .catch((err) => {
            slot.textContent = err.message;
          })
          .finally(() => {
            runtimeLoading = false;
          });
      }
      return;
    }
    ensureTabEditorInitialized(tab);
    if (!mirror) {
      const el = document.createElement('div');
      el.className = 'sk-monaco-host';
      slot.textContent = '';
      slot.appendChild(el);
      const editor = rt.monaco.editor.create(el, {
        ...baseEditorOptions(),
        readOnly: true,
        domReadOnly: true,
        minimap: { enabled: false },
        codeLens: false,
        renderLineHighlight: 'none',
      });
      mirror = { el, editor, tab: null };
      editor.onMouseDown((e) => {
        const position = e.target?.position || null;
        // After Monaco finished handling the mouse event: focusing moves editors around
        setTimeout(() => mirror?.onFocus?.(position), 0);
      });
    }
    mirror.onFocus = onFocus;
    if (mirror.el.parentElement !== slot) {
      slot.textContent = '';
      slot.appendChild(mirror.el);
    }
    syncTheme();
    const rec = getOrCreateModel(tab);
    if (mirror.editor.getModel() !== rec.model) {
      mirror.editor.setModel(rec.model);
      if (rec.viewState) mirror.editor.restoreViewState(rec.viewState);
    }
    mirror.tab = tab;
    rt.ensureLanguage(rec.model.getLanguageId());
    mirror.editor.updateOptions({ ...editorFontOptions(), wordWrap: wordWrap ? 'on' : 'off', ariaLabel: `${tab.name} (other group)` });
    mirror.editor.layout();
  }

  /** Detaches the mirror, keeping its scroll position for when that group gets the focus. */
  function releaseMirror() {
    if (!mirror?.tab) return;
    const rec = models.get(mirror.tab);
    if (rec && !rec.model.isDisposed() && mirror.editor.getModel() === rec.model && mirror.el.isConnected) {
      rec.viewState = mirror.editor.saveViewState();
    }
    mirror.editor.setModel(null);
    mirror.tab = null;
  }

  /** Puts the cursor where the other group was clicked, once its tab is in the main editor. */
  function focusAt(tab, position) {
    if (!tab) return;
    if (ed && edTab === tab) {
      if (position) ed.setPosition(position);
      ed.focus();
    } else {
      tab._focusOnMount = true;
    }
  }

  function setWordWrap(next, { silent = true } = {}) {
    wordWrap = Boolean(next);
    try {
      localStorage.setItem('sidekick:wordWrap', wordWrap ? '1' : '0');
    } catch {
      // Ignore storage errors in sandboxed iframes
    }
    ed?.updateOptions({ wordWrap: wordWrap ? 'on' : 'off' });
    const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (activeTab) renderBreadcrumbs(activeTab);
    renderStatusBar();
    if (edTab && isHostVisible() && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (edTab && isHostVisible()) onEditorScroll?.(edTab);
      });
    }
    if (!silent) showToast(`Word Wrap: ${wordWrap ? 'On' : 'Off'}`);
  }

  function toggleWordWrap() {
    setWordWrap(!wordWrap, { silent: false });
    onWordWrapChange?.(wordWrap);
  }

  function focusEditor() {
    if (ed && edTab && state.activeTabKey === edTab.key) ed.focus();
  }

  function openUntitledTab({ ws = null, parentRel = null } = {}) {
    const fallback = getSelectedExplorerTargetDir();
    const targetWs = ws || fallback.ws || '';
    const targetDir = parentRel !== null ? parentRel : fallback.dirRel;
    for (const t of state.tabs) {
      const m = /^untitled:(\d+)$/.exec(t?.key || '');
      if (m) untitledCounter = Math.max(untitledCounter, Number(m[1]));
    }
    let n = ++untitledCounter;
    while (state.tabs.some((t) => t.untitled && t.name === `Untitled-${n}`)) {
      n = ++untitledCounter;
    }
    const name = `Untitled-${n}`;
    const key = `untitled:${n}`;
    const rootObj = state.roots.find((r) => r.workspace === targetWs);
    const tab = {
      key,
      kind: 'file',
      untitled: true,
      suggestedDir: targetDir || '',
      workspace: targetWs,
      workspaceName: rootObj?.name || state.workspaceName || '',
      relPath: '',
      name,
      loading: false,
      error: null,
      stale: false,
      data: {
        content: '',
        binary: false,
        truncated: false,
        language: 'plaintext',
        lineCount: 1,
        size: 0,
      },
      savedContent: '',
      savedLines: [''],
      editContent: '',
      dirty: false,
      cursorLine: 1,
      cursorCol: 1,
      _focusOnMount: true,
    };
    state.tabs.push(tab);
    state.activeTabKey = key;
    if (state.isNarrow) state.narrowMode = 'viewer';
    renderViewer?.();
    renderStatusBar();
    onDraftChange?.(tab);
    requestAnimationFrame(() => focusEditor());
    return tab;
  }

  function isTabDirty(tab) {
    return Boolean(
      tab &&
        tab.kind === 'file' &&
        !tab.data?.binary &&
        !tab.data?.truncated &&
        typeof tab.editContent === 'string' &&
        tab.editContent !== tab.savedContent,
    );
  }

  function hasAnyDirtyTab() {
    return state.tabs.some(isTabDirty);
  }

  function ensureTabEditorInitialized(tab) {
    if (!tab || !tab.data || tab.data.binary) return;
    if (tab.kind !== 'file' && tab.kind !== 'commit') return;
    const diskContent = String(tab.kind === 'commit' ? (tab.data.diff ?? '') : (tab.data.content ?? ''));
    if (tab.savedContent === undefined || (!tab.dirty && !tab.conflict)) {
      tab.savedContent = diskContent;
      tab.savedLines = diskContent.split(/\r?\n/);
      const hasPending = typeof tab._pendingDraft === 'string';
      tab.editContent = hasPending ? tab._pendingDraft : diskContent;
      delete tab._pendingDraft;
      tab.baseMtimeMs = tab.data.mtimeMs || null;
      tab.dirty = tab.editContent !== diskContent;
      tab.conflict = null;
      tab.confirmClose = false;
      tab.cursorLine = tab.cursorLine || 1;
      tab.cursorCol = tab.cursorCol || 1;
    }
    if (!tab.blameLoaded && !tab.blameLoading) {
      loadTabBlame(tab);
    }
  }

  function findTabGitRepo(tab) {
    if (!tab) return null;
    const ws = tab.workspace || state.workspace;
    const rootObj = state.roots?.find((r) => r.workspace === ws);
    if (rootObj?.git?.isRepo) return { repoRoot: ws, relPath: tab.relPath, git: rootObj.git };
    if (ws && state.gitRepos?.length) {
      const abs = tab.relPath ? `${ws}/${tab.relPath}` : ws;
      let best = null;
      for (const r of state.gitRepos) {
        if (!r?.git?.isRepo || !r.workspace) continue;
        if (abs === r.workspace || abs.startsWith(`${r.workspace}/`)) {
          if (!best || r.workspace.length > best.workspace.length) best = r;
        }
      }
      if (best) {
        const rel = abs === best.workspace ? '' : abs.slice(best.workspace.length + 1);
        return { repoRoot: best.workspace, relPath: rel, git: best.git };
      }
    }
    if (!rootObj && state.git?.isRepo) return { repoRoot: ws, relPath: tab.relPath, git: state.git };
    return null;
  }

  async function loadTabBlame(tab, { force = false } = {}) {
    if (!tab || tab.kind !== 'file' || tab.untitled || tab.remote || tab.data?.binary) return;
    if (tab.blameLoading || (tab.blameLoaded && !force)) return;
    if (!force && tab._blameRetryAt && Date.now() < tab._blameRetryAt) return;
    const ws = tab.workspace || state.workspace;
    if (!ws || !tab.relPath) return;
    const repoInfo = findTabGitRepo(tab);
    if (!repoInfo && !state.hydrated) return;
    tab.blameLoading = true;
    try {
      const res = await callTool('sidekick_fs_mutation', {
        workspace: ws,
        action: 'blame',
        relPath: tab.relPath,
      });
      const inRepo = res?.isRepo !== undefined ? Boolean(res.isRepo) : Boolean(repoInfo);
      tab.blameIsRepo = inRepo;
      tab.blameRepoRoot = res?.repoRoot || repoInfo?.repoRoot || ws;
      tab.blameRepoRelPath = res?.repoRelPath || repoInfo?.relPath || tab.relPath;
      tab.blameLoaded = true;
      tab.blameTracked = Boolean(res?.tracked);
      tab.blameLines = res?.lines || {};
      delete tab._blameRetryAt;
      if (state.activeTabKey === tab.key) {
        refreshActiveLineBlameDom(tab);
        renderStatusBar();
      }
    } catch {
      tab._blameRetryAt = Date.now() + 4000;
    } finally {
      tab.blameLoading = false;
    }
  }

  function getInlineBlameForLine(tab, lineNum, currentLineText) {
    if (!tab || tab.kind !== 'file' || !tab.blameLoaded) return '';
    if (tab.dirty && Array.isArray(tab.savedLines) && tab.savedLines[lineNum - 1] !== currentLineText) {
      return 'You, Uncommitted changes';
    }
    const entry = tab.blameLines?.[lineNum];
    if (entry?.inlineText) return entry.inlineText;
    const isRepo = tab.blameIsRepo ?? Boolean(findTabGitRepo(tab));
    if (isRepo && !tab.blameTracked) return 'You, Uncommitted changes';
    return '';
  }

  async function saveTab(tab, { force = false, closeAfter = false, quiet = false } = {}) {
    if (!tab || tab.kind !== 'file' || !tab.data || tab.data.binary) return false;
    if (tab.data.truncated) {
      showToast('Large truncated file is read-only to prevent data loss');
      return false;
    }
    ensureTabEditorInitialized(tab);

    if (tab.untitled) {
      const targetWs = tab.workspace || state.workspace;
      if (!targetWs) {
        showToast('Open a project folder first to save this file');
        return false;
      }
      tab.saveAsOpen = true;
      tab.confirmClose = false;
      tab._closeAfterSave = Boolean(closeAfter);
      renderEditorChrome(tab);
      return false;
    }

    if (tab.remote) return saveRemoteTab(tab, { force });

    try {
      const saved = tab.editContent;
      const res = await callTool('sidekick_fs_mutation', {
        workspace: tab.workspace || state.workspace,
        action: 'write',
        relPath: tab.relPath,
        content: saved,
        expectedMtimeMs: !force && tab.baseMtimeMs ? tab.baseMtimeMs : undefined,
        force,
      });

      if (res?.conflict) {
        tab.conflict = {
          diskMtimeMs: res.diskMtimeMs,
          message: res.message || 'File was modified on disk since it was opened.',
        };
        if (tab.key === state.activeTabKey) renderEditorChrome(tab);
        showToast('Disk conflict detected — choose Overwrite or Reload');
        return false;
      }

      tab.savedContent = saved;
      tab.savedLines = saved.split(/\r?\n/);
      tab.data.content = saved;
      tab.data.lineCount = res.lineCount ?? saved.split(/\r?\n/).length;
      tab.data.size = res.size ?? saved.length;
      tab.data.mtimeMs = res.mtimeMs || Date.now();
      tab.baseMtimeMs = tab.data.mtimeMs;
      tab.dirty = tab.editContent !== saved;
      tab._remoteDraft = false;
      delete tab._pendingDraft;
      tab.conflict = null;
      tab.confirmClose = false;
      loadTabBlame(tab, { force: true });

      if (res?.git) {
        const rootObj = state.roots.find((r) => r.workspace === tab.workspace);
        if (rootObj) rootObj.git = res.git;
        if (tab.workspace === state.workspace) state.git = res.git;
      }

      renderTabs();
      if (tab.key === state.activeTabKey) {
        renderBreadcrumbs(tab);
        renderStatusBar();
        renderEditorChrome(tab);
      }
      onDraftChange?.(tab);
      if (!quiet) showToast(`Saved ${tab.name}`);
      return true;
    } catch (err) {
      showToast(`Save failed: ${err.message}`);
      return false;
    }
  }

  async function saveRemoteTab(tab, { force = false, useSudo = false, sudoPassword = '' } = {}) {
    try {
      const saved = tab.editContent;
      const res = await callTool('sidekick_sftp', {
        action: 'write_file',
        connId: tab.remote.connId,
        remotePath: tab.remote.remotePath,
        content: saved,
        expectedMtime: !force && tab.baseMtimeMs ? tab.baseMtimeMs : undefined,
        force,
        useSudo: useSudo || undefined,
        sudoPassword: sudoPassword || undefined,
      });
      if (res?.conflict) {
        tab.conflict = { message: res.message || 'The file changed on the server since you opened it.' };
        tab.permissionDenied = null;
        renderEditorChrome(tab);
        showToast('Server conflict detected — choose Overwrite or Reload');
        return false;
      }
      if (res?.permissionDenied) {
        tab.permissionDenied = {
          message: res.message || `Permission denied saving ${tab.name}`,
          needsPassword: Boolean(res.needsSudoPassword),
        };
        renderEditorChrome(tab);
        showToast(
          res.needsSudoPassword
            ? res.message || 'Sudo password required to save'
            : `Permission denied — click "Save with Sudo" to save ${tab.name}`,
          'warning',
        );
        return false;
      }
      tab.savedContent = saved;
      tab.savedLines = saved.split(/\r?\n/);
      tab.data.content = saved;
      tab.data.lineCount = saved.split(/\r?\n/).length;
      tab.data.size = res.size ?? saved.length;
      tab.data.mtimeMs = res.mtime || tab.data.mtimeMs;
      tab.baseMtimeMs = tab.data.mtimeMs;
      tab.dirty = tab.editContent !== saved;
      tab.conflict = null;
      tab.permissionDenied = null;
      tab.confirmClose = false;
      renderTabs();
      renderBreadcrumbs(tab);
      renderStatusBar();
      renderEditorChrome(tab);
      showToast(
        res.viaSudo
          ? `Saved ${tab.name} to ${tab.remote.hostLabel || 'server'} (sudo)`
          : `Saved ${tab.name} to ${tab.remote.hostLabel || 'server'}`,
      );
      return true;
    } catch (err) {
      showToast(`Save failed: ${err.message}`);
      return false;
    }
  }

  async function saveActiveTab(opts) {
    const tab = state.tabs.find((t) => t.key === state.activeTabKey);
    return saveTab(tab, opts);
  }

  async function saveAllDirtyTabs() {
    const dirtyTabs = state.tabs.filter(isTabDirty);
    if (dirtyTabs.length === 0) {
      showToast('No unsaved files');
      return;
    }
    let savedCount = 0;
    for (const t of dirtyTabs) {
      const ok = await saveTab(t);
      if (ok) savedCount++;
    }
    if (savedCount > 1) showToast(`Saved ${savedCount} files`);
  }


  function revertTab(tab) {
    if (!tab || tab.kind !== 'file') return;
    tab.editContent = tab.savedContent ?? tab.data?.content ?? '';
    tab.dirty = false;
    tab._remoteDraft = false;
    delete tab._pendingDraft;
    tab.conflict = null;
    tab.confirmClose = false;
    syncModelFromTab(tab);
    renderTabs();
    renderBreadcrumbs(tab);
    renderStatusBar();
    renderEditorChrome(tab);
    onDraftChange?.(tab);
    showToast(`Reverted changes in ${tab.name}`);
  }

  // ---- Monaco editor -------------------------------------------------------------------------------

  function syncTheme() {
    if (!rt) return;
    const key = currentThemeKey();
    if (key === themeKind) return;
    themeKind = key;
    rt.setThemeKind(currentThemeKind());
  }

  function editorFontOptions() {
    const fontSize = Number(getSettings?.().editorFontSize) || 12;
    return { fontFamily: VSCODE_EDITOR_FONT, fontSize, lineHeight: 0, letterSpacing: 0, fontLigatures: false };
  }

  /** Editor options as VS Code ships them (what Antigravity IDE shows out of the box). */
  function baseEditorOptions() {
    return {
      ...editorFontOptions(),
      automaticLayout: true,
      fixedOverflowWidgets: true,
      scrollbar: { ...MONACO_SCROLLBAR },
      // Gutter as VS Code ships it: an 18px glyph margin gives the line numbers room from the left
      // edge, then 3-digit numbers + 12px decorations (folding + git quick-diff)
      glyphMargin: true,
      lineNumbers: 'on',
      lineNumbersMinChars: 3,
      lineDecorationsWidth: 12,
      folding: true,
      showFoldingControls: 'mouseover',
      minimap: { enabled: true },
      stickyScroll: { enabled: true },
      bracketPairColorization: { enabled: true },
      guides: { indentation: true, highlightActiveIndentation: true, bracketPairs: false },
      renderLineHighlight: 'line',
      renderWhitespace: 'selection',
      scrollBeyondLastLine: true,
      smoothScrolling: false,
      overviewRulerLanes: 3,
      wordBasedSuggestions: 'matchingDocuments',
      'semanticHighlighting.enabled': false,
      wordWrap: wordWrap ? 'on' : 'off',
      tabSize: getSettings?.().tabSize === 2 ? 2 : 4,
      insertSpaces: true,
      detectIndentation: true,
      contextmenu: true,
      model: null,
    };
  }

  function isHostVisible() {
    return Boolean(hostEl?.isConnected && hostEl.clientWidth > 20 && hostEl.clientHeight > 20);
  }

  function saveViewState() {
    if (!ed || !edTab || !isHostVisible()) return;
    const prev = models.get(edTab);
    if (prev && ed.getModel() === prev.model) prev.viewState = ed.saveViewState();
  }

  function scheduleLayoutPass(forceRedraw = false) {
    if (layoutRaf || typeof requestAnimationFrame !== 'function') return;
    layoutRaf = requestAnimationFrame(() => {
      layoutRaf = 0;
      if (!ed || !hostEl?.isConnected) return;
      if (!isHostVisible()) {
        needsLayoutOnVisible = true;
        return;
      }
      const wasPending = needsLayoutOnVisible;
      needsLayoutOnVisible = false;
      ed.layout();
      if (wasPending && edTab) {
        const rec = models.get(edTab);
        if (rec && ed.getModel() === rec.model) applyPendingReveal(edTab, rec);
      }
      if (forceRedraw || wasPending) ed.render(true);
    });
  }

  function relayout({ forceRedraw = true } = {}) {
    if (!ed || !hostEl?.isConnected) return;
    if (!isHostVisible()) {
      needsLayoutOnVisible = true;
      return;
    }
    needsLayoutOnVisible = false;
    ed.layout();
    if (edTab) {
      const rec = models.get(edTab);
      if (rec && ed.getModel() === rec.model) applyPendingReveal(edTab, rec);
    }
    if (forceRedraw) ed.render(true);
    scheduleLayoutPass(forceRedraw);
  }

  function applyPendingReveal(tab, rec) {
    if (!ed || !rec || tab !== edTab) return;
    if (tab._pendingReveal) {
      const { pos, opts } = tab._pendingReveal;
      tab._pendingReveal = null;
      revealRange(tab, pos, opts);
    } else if (tab.highlightLine) {
      showHighlightLine(tab, tab.highlightLine);
    } else if ((tab._pendingCursorRestore || !rec.viewState) && (tab.cursorLine > 1 || tab.cursorCol > 1)) {
      tab._pendingCursorRestore = false;
      const model = rec.model;
      const ln = Math.max(1, Math.min(tab.cursorLine || 1, model.getLineCount()));
      const col = Math.max(1, Math.min(tab.cursorCol || 1, model.getLineMaxColumn(ln)));
      ed.setPosition({ lineNumber: ln, column: col });
      ed.revealLineInCenterIfOutsideViewport(ln);
    }
  }

  function createEditor(slot = null) {
    const { monaco } = rt;
    hostEl = document.createElement('div');
    hostEl.className = 'sk-monaco-host';
    // Attach before creating Monaco so ElementSizeObserver & font measurements see live DOM geometry
    if (slot) slot.appendChild(hostEl);
    ed = monaco.editor.create(hostEl, baseEditorOptions());
    if (typeof ResizeObserver !== 'undefined') {
      hostResizeObserver = new ResizeObserver(() => {
        if (needsLayoutOnVisible && isHostVisible()) {
          relayout({ forceRedraw: true });
        }
      });
      hostResizeObserver.observe(hostEl);
    }
    blameDecorations = ed.createDecorationsCollection();
    searchDecorations = ed.createDecorationsCollection();
    highlightDecorations = ed.createDecorationsCollection();

    ed.onDidChangeModelContent(onContentChanged);
    ed.onDidChangeCursorSelection(onSelectionChanged);
    ed.onDidScrollChange((e) => {
      if (e.scrollTopChanged && !suppressScrollNotify && edTab && isHostVisible()) {
        onEditorScroll?.(edTab);
      }
    });
    ed.onDidFocusEditorText(() => {
      if (!edTab) return;
      if (!edTab.blameLoaded && !edTab.blameLoading) loadTabBlame(edTab);
      else refreshBlame(edTab);
    });
    ed.onKeyDown(() => {
      for (const fn of blameHoverHandlers) fn(null);
    });
    ed.onMouseMove((e) => {
      if (!blameHoverHandlers.size) return;
      const el = e.target?.element;
      const span = el?.closest?.('.sk-gitlens-blame');
      for (const fn of blameHoverHandlers) fn(span && edTab ? { tab: edTab, rect: span.getBoundingClientRect(), event: e.event?.browserEvent } : null);
    });
    ed.onMouseLeave((e) => {
      for (const fn of blameHoverHandlers) fn(null, e.event?.browserEvent);
    });
    ed.onMouseDown((e) => {
      const t = e.target;
      if (t?.type !== monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS || !t.position || !edTab) return;
      const d = t.detail || {};
      const x = (d.offsetX ?? 0) - ((d.glyphMarginWidth ?? 0) + (d.lineNumbersWidth ?? 0));
      for (const fn of gutterHandlers) fn({ tab: edTab, line: t.position.lineNumber, offsetX: x, event: e.event?.browserEvent });
    });

    // ⌥Z: View: Toggle Word Wrap (bound in the VS Code workbench, not in plain Monaco)
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => toggleWordWrap());
    if (onOpenCommandPalette) {
      ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyP, () => onOpenCommandPalette());
      ed.addCommand(monaco.KeyCode.F1, () => onOpenCommandPalette());
    }

    // Merge conflict actions as CodeLens above each conflict, like VS Code's merge-conflict extension
    codeLensEmitter = new monaco.Emitter();
    const lensCommand = 'sidekick.codeLensAction';
    monaco.editor.registerCommand(lensCommand, (_accessor, idx) => codeLenses[idx]?.run?.());
    monaco.languages.registerCodeLensProvider('*', {
      onDidChange: codeLensEmitter.event,
      provideCodeLenses(model) {
        const lenses = model === ed.getModel() ? codeLenses : [];
        return {
          lenses: lenses.map((l, i) => ({
            range: new monaco.Range(l.line, 1, l.line, 1),
            id: `sk-lens-${i}`,
            command: { id: lensCommand, title: l.title, arguments: [i] },
          })),
          dispose() {},
        };
      },
      resolveCodeLens: (_model, lens) => lens,
    });

    monaco.languages.registerDocumentFormattingEditProvider('*', {
      displayName: 'Sidekick',
      provideDocumentFormattingEdits: provideFormatting,
    });
    monaco.languages.registerDocumentSymbolProvider('*', { displayName: 'Sidekick', provideDocumentSymbols: provideSymbols });

    // Follow Sidekick's light/dark switch
    new MutationObserver(() => syncTheme()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  function modelNameFor(tab) {
    return tab.untitled ? tab.name : tab.relPath || tab.name || 'untitled';
  }

  function getOrCreateModel(tab) {
    const { monaco } = rt;
    const name = modelNameFor(tab);
    let rec = models.get(tab);
    if (rec && (rec.model.isDisposed() || rec.name !== name)) {
      if (!rec.model.isDisposed()) rec.model.dispose();
      rec = null;
    }
    if (!rec) {
      const uri = monaco.Uri.from({ scheme: 'sidekick', path: `/${++modelSeq}/${name.replace(/^\/+/, '')}` });
      const langId = tab.kind === 'commit' ? 'diff' : tab.untitled || tab.virtual ? 'plaintext' : undefined;
      const model = monaco.editor.createModel(tab.editContent ?? '', langId, uri);
      model.detectIndentation(true, getSettings?.().tabSize === 2 ? 2 : 4);
      rec = { model, viewState: null, synced: tab.editContent, name };
      models.set(tab, rec);
    } else {
      syncModelFromTab(tab);
    }
    return rec;
  }

  /** Pushes tab.editContent into its model when it changed outside the editor (revert, reload, discard). */
  function syncModelFromTab(tab) {
    const rec = models.get(tab);
    if (!rec || rec.model.isDisposed() || rec.synced === tab.editContent) return;
    const text = tab.editContent ?? '';
    const cur = rec.model.getValue();
    if (cur !== text) {
      // Replace only the changed middle so the cursor, folds and scroll stay put (file changed on disk)
      let start = 0;
      const max = Math.min(cur.length, text.length);
      while (start < max && cur.charCodeAt(start) === text.charCodeAt(start)) start++;
      let endCur = cur.length;
      let endNew = text.length;
      while (endCur > start && endNew > start && cur.charCodeAt(endCur - 1) === text.charCodeAt(endNew - 1)) {
        endCur--;
        endNew--;
      }
      const a = rec.model.getPositionAt(start);
      const b = rec.model.getPositionAt(endCur);
      suppressContentEvents = true;
      try {
        rec.model.pushStackElement();
        rec.model.pushEditOperations(
          [],
          [{ range: { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column }, text: text.slice(start, endNew) }],
          () => null,
        );
        rec.model.pushStackElement();
      } finally {
        suppressContentEvents = false;
      }
    }
    rec.synced = tab.editContent;
    if (tab === edTab) refreshAfterModelSwap(tab);
  }

  /** Disposes models of closed tabs. */
  function collectModels() {
    const open = new Set(state.tabs);
    for (const [tab, rec] of models) {
      if (open.has(tab)) continue;
      if (!rec.model.isDisposed()) rec.model.dispose();
      models.delete(tab);
      if (edTab === tab) edTab = null;
    }
  }

  /** Releases Monaco model for an inactive clean tab to keep memory low. */
  function evictTab(tab) {
    if (!tab || isTabDirty(tab) || tab.untitled || tab.remote) return;
    const rec = models.get(tab);
    if (!rec) return;
    if (ed && edTab === tab) {
      if (ed.getModel() === rec.model) ed.setModel(null);
      edTab = null;
    }
    if (!rec.model.isDisposed()) rec.model.dispose();
    models.delete(tab);
  }

  /** Applies a draft or cleared-draft state received from another panel of the same project. */
  function syncTabFromRemoteDraft(tab, draft, { cursorLine, cursorCol } = {}) {
    if (!tab || tab.kind !== 'file') return;
    if (typeof draft === 'string') {
      tab._remoteDraft = true;
      if (!tab.data && !tab.untitled) {
        tab._pendingDraft = draft;
      } else {
        ensureTabEditorInitialized(tab);
        if (tab.editContent !== draft) {
          tab.editContent = draft;
          tab.dirty = draft !== tab.savedContent;
          syncModelFromTab(tab);
        }
      }
    } else if (tab._remoteDraft) {
      tab._remoteDraft = false;
      delete tab._pendingDraft;
      if (tab.data || tab.untitled) {
        const base = tab.savedContent ?? tab.data?.content ?? '';
        tab.editContent = base;
        tab.dirty = false;
        syncModelFromTab(tab);
      }
    }
    if (typeof cursorLine === 'number' && cursorLine >= 1 && (tab !== edTab || !ed?.hasTextFocus?.())) {
      tab.cursorLine = cursorLine;
      tab.cursorCol = typeof cursorCol === 'number' && cursorCol >= 1 ? cursorCol : 1;
      const rec = models.get(tab);
      if (rec && !rec.model.isDisposed()) {
        const ln = Math.max(1, Math.min(tab.cursorLine, rec.model.getLineCount()));
        const col = Math.max(1, Math.min(tab.cursorCol, rec.model.getLineMaxColumn(ln)));
        if (tab === edTab && ed) {
          ed.setPosition({ lineNumber: ln, column: col });
          ed.revealPositionInCenterIfOutsideViewport({ lineNumber: ln, column: col });
        } else if (rec.viewState?.cursorState?.[0]) {
          rec.viewState.cursorState[0].position = { lineNumber: ln, column: col };
        }
      }
    }
  }

  function mountEditor(tab, slot) {
    const wasCreated = Boolean(ed);
    if (!ed) createEditor(slot);
    syncTheme();
    const hadFocus = ed.hasTextFocus();
    if (edTab && edTab !== tab) saveViewState();
    collectModels();
    const rec = getOrCreateModel(tab);
    const wasAttachedToSlot = wasCreated && hostEl.parentElement === slot;
    if (hostEl.parentElement !== slot) slot.appendChild(hostEl);
    if (ed.getModel() !== rec.model) {
      // Collections only track ids; clear them while the old model is still attached
      blameDecorations.clear();
      searchDecorations.clear();
      highlightDecorations.clear();
      for (const col of ownerDecorations.values()) col.clear();
      // Detach edTab during model/viewState swap so selection events don't clobber prev or tab.cursorLine
      edTab = null;
      ed.setModel(rec.model);
      if (rec.viewState) ed.restoreViewState(rec.viewState);
    }
    edTab = tab;
    rt.ensureLanguage(rec.model.getLanguageId());
    ed.updateOptions({
      ...editorFontOptions(),
      readOnly: Boolean(tab.kind === 'commit' || tab.data?.truncated || tab.data?.readOnly),
      wordWrap: wordWrap ? 'on' : 'off',
      ariaLabel: `Code Editor for ${tab.name}`,
    });
    if (isHostVisible()) {
      needsLayoutOnVisible = false;
      ed.layout();
      applyPendingReveal(tab, rec);
      if (!wasAttachedToSlot) {
        ed.render(true);
        scheduleLayoutPass(true);
      }
    } else {
      // Panel is hidden (e.g. inactive IDE tab / collapsed pane): avoid laying out or scrolling into a 5x5 box
      needsLayoutOnVisible = true;
      if (!rec.viewState && (tab.cursorLine > 1 || tab.cursorCol > 1)) {
        tab._pendingCursorRestore = true;
      }
    }
    refreshAfterModelSwap(tab);
    if (isHostVisible()) onEditorScroll?.(tab);
    if (hadFocus || tab._focusOnMount) {
      tab._focusOnMount = false;
      if (isHostVisible()) ed.focus();
    }
  }

  function refreshAfterModelSwap(tab) {
    if (!ed || tab !== edTab) return;
    readCursorIntoTab(tab);
    refreshBlame(tab);
    applySearchDecorations();
    if (!tab.highlightLine) highlightDecorations.clear();
    codeLenses = [];
    codeLensEmitter?.fire();
    editorDecorator?.(tab, editorSurface, { full: true });
    scheduleStatus();
  }

  function scheduleStatus() {
    if (statusRaf) return;
    statusRaf = requestAnimationFrame(() => {
      statusRaf = 0;
      renderStatusBar();
    });
  }

  function readCursorIntoTab(tab) {
    const model = ed.getModel();
    if (!model) return;
    const sel = ed.getSelection();
    const pos = ed.getPosition();
    if (pos) {
      tab.cursorLine = pos.lineNumber;
      tab.cursorCol = pos.column;
    }
    const sels = ed.getSelections() || [];
    tab._selections = sels.length;
    tab._selectedChars = sels.reduce((n, s) => n + model.getValueLengthInRange(s), 0);
    if (!sel || sel.isEmpty()) {
      tab.selStart = null;
      tab.selEnd = null;
    } else {
      let end = sel.endLineNumber;
      if (sel.endColumn === 1 && end > sel.startLineNumber) end--;
      tab.selStart = sel.startLineNumber;
      tab.selEnd = end === sel.startLineNumber ? null : end;
    }
  }

  function onContentChanged() {
    if (suppressContentEvents) return;
    const tab = edTab;
    const rec = tab && models.get(tab);
    if (!rec || ed.getModel() !== rec.model) return;
    const value = rec.model.getValue();
    tab.editContent = value;
    rec.synced = value;
    const wasDirty = Boolean(tab.dirty);
    tab.dirty = value !== tab.savedContent;
    tab._remoteDraft = false;
    delete tab._pendingDraft;
    if (tab.highlightLine) {
      tab.highlightLine = null;
      highlightDecorations.clear();
    }
    if (wasDirty !== tab.dirty) {
      renderTabs();
      renderBreadcrumbs(tab);
    }
    refreshBlame(tab);
    clearTimeout(searchTimer);
    if (searchSpec) searchTimer = setTimeout(applySearchDecorations, 120);
    editorDecorator?.(tab, editorSurface, { full: false });
    scheduleStatus();
    onDraftChange?.(tab);
  }

  function onSelectionChanged() {
    const tab = edTab;
    if (!tab) return;
    const prevLine = tab.cursorLine;
    const hadSel = Boolean(tab.selStart);
    const prevSel = `${tab.selStart}-${tab.selEnd}`;
    readCursorIntoTab(tab);
    if (prevLine !== tab.cursorLine) refreshBlame(tab);
    if (hadSel !== Boolean(tab.selStart) || prevSel !== `${tab.selStart}-${tab.selEnd}`) {
      const body = document.getElementById('viewerBody');
      if (body) updateLineSelectionDom(tab, body);
    }
    scheduleStatus();
  }

  // ---- Inline blame (GitLens current-line annotation) ----
  // Rendered like VS Code renders decoration `after` text: a ::after pseudo-element on an empty span,
  // so the annotation never becomes part of the line's text layout or cursor positions.
  let blameStyleEl = null;
  function cssString(text) {
    return `"${String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`;
  }

  function refreshBlame(tab) {
    if (!ed || tab !== edTab || !blameDecorations) return;
    const model = ed.getModel();
    const line = Math.min(tab.cursorLine || 1, model?.getLineCount() || 1);
    const text = model ? getInlineBlameForLine(tab, line, model.getLineContent(line)) : '';
    if (!text) {
      blameDecorations.clear();
      return;
    }
    if (!blameStyleEl) {
      blameStyleEl = document.createElement('style');
      blameStyleEl.id = 'skBlameAnnotation';
      document.head.appendChild(blameStyleEl);
    }
    const css = `.monaco-editor .sk-gitlens-blame::after{content:${cssString(text)};}`;
    if (blameStyleEl.textContent !== css) blameStyleEl.textContent = css;
    const col = model.getLineMaxColumn(line);
    blameDecorations.set([
      {
        range: new rt.monaco.Range(line, col, line, col),
        options: { description: 'sidekick-inline-blame', showIfCollapsed: true, afterContentClassName: 'sk-gitlens-blame' },
      },
    ]);
  }

  function refreshActiveLineBlameDom(tab) {
    refreshBlame(tab);
  }

  // ---- Search view matches (findMatchHighlight) ----
  function applySearchDecorations() {
    if (!ed || !searchDecorations) return;
    const model = ed.getModel();
    if (!model || !searchSpec?.query || searchSpec.query.includes('\n')) {
      searchDecorations.clear();
      return;
    }
    let matches = [];
    try {
      const wordSeparators = searchSpec.wholeWord ? ed.getOption(rt.monaco.editor.EditorOption.wordSeparators) : null;
      matches = model.findMatches(searchSpec.query, false, Boolean(searchSpec.isRegex), Boolean(searchSpec.caseSensitive), wordSeparators, false, 2000);
    } catch {
      matches = [];
    }
    searchDecorations.set(
      matches.map((m) => ({
        range: m.range,
        options: {
          description: 'sidekick-search-match',
          className: 'findMatch',
          stickiness: 1,
          overviewRuler: { color: { id: 'editorOverviewRuler.findMatchForeground' }, position: 4 },
          minimap: { color: { id: 'minimap.findMatchHighlight' }, position: 1 },
        },
      })),
    );
  }

  /** Highlights search matches in the editor; pass null to clear. spec: { query, caseSensitive, wholeWord, isRegex } */
  function setSearchDecorations(spec) {
    const next = spec?.query ? { query: spec.query, caseSensitive: spec.caseSensitive, wholeWord: spec.wholeWord, isRegex: spec.isRegex } : null;
    if (JSON.stringify(next) === JSON.stringify(searchSpec)) return;
    searchSpec = next;
    applySearchDecorations();
  }

  function showHighlightLine(tab, line) {
    if (!ed || tab !== edTab) return;
    const model = ed.getModel();
    const n = Math.max(1, Math.min(line, model.getLineCount()));
    highlightDecorations.set([
      { range: new rt.monaco.Range(n, 1, n, 1), options: { description: 'sidekick-goto-line', isWholeLine: true, className: 'rangeHighlight' } },
    ]);
    ed.revealLineInCenterIfOutsideViewport(n);
  }

  /** Scrolls the active editor to a line (search results, Go to Symbol). Returns false if no editor. */
  function revealLine(line) {
    const tab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (!tab || tab.kind !== 'file') return false;
    if (!ed || tab !== edTab) {
      tab.highlightLine = line;
      return Boolean(tab.data && !tab.data.binary);
    }
    showHighlightLine(tab, line);
    return true;
  }

  /** Selects line/col..col+len in the open editor and scrolls it into view (search result reveal). */
  function revealRange(tab, { line, col = 0, len = 0 } = {}, { focus = true } = {}) {
    if (!tab || state.activeTabKey !== tab.key || tab.kind !== 'file') return false;
    if (!ed || tab !== edTab || !hostEl?.isConnected) {
      if (!tab.data || tab.data.binary) return false;
      tab._pendingReveal = { pos: { line, col, len }, opts: { focus } };
      return true;
    }
    const model = ed.getModel();
    if (line < 1 || line > model.getLineCount()) return false;
    const startCol = Math.min(col, model.getLineLength(line)) + 1;
    const startOffset = model.getOffsetAt({ lineNumber: line, column: startCol });
    const endPos = model.getPositionAt(startOffset + len);
    const range = new rt.monaco.Range(line, startCol, endPos.lineNumber, endPos.column);
    ed.setSelection(range);
    ed.revealRangeInCenterIfOutsideViewport(range);
    if (focus) ed.focus();
    return true;
  }

  function getSelectedText() {
    if (!ed || !edTab || state.activeTabKey !== edTab.key) return '';
    const model = ed.getModel();
    const sel = ed.getSelection();
    return model && sel && !sel.isEmpty() ? model.getValueInRange(sel) : '';
  }

  /** Replaces [start, end) of the active editor text as one undoable edit. */
  function replaceActiveRange(tab, start, end, text, { caret = null } = {}) {
    if (!ed || !tab || tab !== edTab || state.activeTabKey !== tab.key) return false;
    const model = ed.getModel();
    const a = model.getPositionAt(start);
    const b = model.getPositionAt(end);
    ed.pushUndoStop();
    ed.executeEdits('sidekick', [{ range: new rt.monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), text, forceMoveMarkers: true }]);
    ed.pushUndoStop();
    const p = model.getPositionAt(caret ?? start + text.length);
    ed.setPosition(p);
    ed.revealPositionInCenterIfOutsideViewport(p);
    ed.focus();
    return true;
  }

  function runEditorAction(id) {
    const tab = state.tabs.find((t) => t.key === state.activeTabKey);
    if (!ed || !tab || tab !== edTab) return;
    ed.focus();
    ed.getAction(id)?.run();
  }

  function openFindInEditor({ withReplace = false } = {}) {
    runEditorAction(withReplace ? 'editor.action.startFindReplaceAction' : 'actions.find');
  }

  function openGoToLineInEditor() {
    runEditorAction('editor.action.gotoLine');
  }

  /** What VS Code's status bar shows for the active editor. */
  function getStatusInfo(tab) {
    if (!tab || tab.kind !== 'file') return null;
    const info = {
      line: tab.cursorLine || 1,
      col: tab.cursorCol || 1,
      selections: tab._selections || 1,
      selectedChars: tab._selectedChars || 0,
      indent: null,
      eol: 'LF',
      encoding: 'UTF-8',
      language: tab.data?.language || 'plaintext',
    };
    const rec = models.get(tab);
    if (rt && rec && !rec.model.isDisposed()) {
      const o = rec.model.getOptions();
      // VS Code shows the visible column (a tab counts up to the next tab stop)
      const lineText = rec.model.getLineContent(Math.min(info.line, rec.model.getLineCount()));
      let vis = 0;
      for (let i = 0; i < Math.min(info.col - 1, lineText.length); i++) {
        vis = lineText.charCodeAt(i) === 9 ? vis + o.tabSize - (vis % o.tabSize) : vis + 1;
      }
      info.col = vis + 1;
      info.indent = o.insertSpaces ? `Spaces: ${o.indentSize ?? o.tabSize}` : `Tab Size: ${o.tabSize}`;
      info.eol = rec.model.getEOL() === '\r\n' ? 'CRLF' : 'LF';
      info.language = rt.languageName(rec.model.getLanguageId());
    }
    return info;
  }

  /** Re-applies font size / tab size / theme after Settings change. */
  function applySettings() {
    if (!ed) return;
    syncTheme();
    ed.updateOptions(editorFontOptions());
  }

  /** The editor as editor_git sees it: text, decorations, gutter/blame events, CodeLens. */
  const editorSurface = {
    get value() {
      return ed?.getModel()?.getValue() ?? '';
    },
    getText: () => ed?.getModel()?.getValue() ?? '',
    lineCount: () => ed?.getModel()?.getLineCount() ?? 0,
    setDecorations(owner, decorations) {
      if (!ed) return;
      let col = ownerDecorations.get(owner);
      if (!col) {
        col = ed.createDecorationsCollection();
        ownerDecorations.set(owner, col);
      }
      col.set(decorations);
    },
    setCodeLenses(lenses) {
      codeLenses = lenses || [];
      codeLensEmitter?.fire();
    },
    onBlameHover(fn) {
      blameHoverHandlers.add(fn);
    },
    onGutterMouseDown(fn) {
      gutterHandlers.add(fn);
    },
  };

  function renderEditableCodeBody(activeTab, body, notice) {
    const d = activeTab.data;
    if (!d) return;
    if (d.binary) {
      const absPath =
        activeTab.workspace && activeTab.relPath ? `${activeTab.workspace}/${activeTab.relPath}` : '';
      body.innerHTML = `
        <div class="sidebar-empty">
          <div>Binary file (${d.size.toLocaleString()} bytes) — inline preview unavailable.</div>
          ${absPath && openWithSystemApp ? '<div style="margin-top:10px"><button type="button" class="btn-sm secondary" id="btnOpenBinaryApp">Open in Default App</button></div>' : ''}
        </div>`;
      const btn = body.querySelector('#btnOpenBinaryApp');
      if (btn && absPath) btn.onclick = () => openWithSystemApp(absPath);
      return;
    }

    ensureTabEditorInitialized(activeTab);

    if (d.truncated) {
      notice.hidden = false;
      notice.textContent =
        activeTab.kind === 'commit'
          ? 'Diff truncated to 256 KB for fast preview.'
          : `Large file (${(d.size / 1024).toFixed(1)} KB) — opened read-only to prevent truncation on save.`;
    }

    body.classList.remove('scroller');
    body.classList.add('editor-mode');
    const isSensitiveFile = !activeTab.untitled && isSensitiveFilePath(activeTab.relPath);
    // Keep the existing Monaco slot intact across file/tab re-renders so hostEl isn't detached & rebuilt needlessly
    let slot =
      body.firstElementChild?.classList?.contains('sk-editor-wrap')
        ? body.querySelector('#skEditorSlot')
        : null;
    if (slot) {
      slot.classList.toggle('sk-sensitive', isSensitiveFile);
    } else {
      body.innerHTML = `
        <div class="sk-editor-wrap">
          <div id="skEditorBannerSlot"></div>
          <div id="skEditorSlot" class="sk-ed-slot ${isSensitiveFile ? 'sk-sensitive' : ''}"></div>
        </div>
      `;
      slot = document.getElementById('skEditorSlot');
    }
    renderEditorChrome(activeTab);
    if (!rt) rt = getEditorRuntime();
    if (rt) {
      if (slot.firstElementChild !== hostEl) slot.innerHTML = '';
      mountEditor(activeTab, slot);
      return;
    }
    // First file of the session: show the text right away while the editor unpacks (~a few hundred ms)
    const preview = (activeTab.editContent || '').split('\n', 400).join('\n');
    slot.innerHTML = `<pre class="sk-ed-placeholder">${esc(preview)}</pre>`;
    loadEditorRuntime()
      .then((runtime) => {
        rt = runtime;
        const cur = state.tabs.find((t) => t.key === state.activeTabKey);
        if (cur === activeTab && slot.isConnected) {
          slot.innerHTML = '';
          mountEditor(activeTab, slot);
        }
      })
      .catch((err) => {
        if (slot.isConnected) slot.innerHTML = `<div class="sidebar-empty">Editor failed to load: ${esc(err.message)}</div>`;
      });
  }

  function requestCloseTab(key) {
    const tab = state.tabs.find((t) => t.key === key);
    if (!tab) return;
    if (!isTabDirty(tab)) {
      closeTabDirect(key);
      return;
    }
    state.activeTabKey = key;
    tab.confirmClose = true;
    renderTabs();
    renderEditorChrome(tab);
  }

  function renderEditorChrome(tab) {
    const slot = document.getElementById('skEditorBannerSlot');
    if (!slot || !tab) return;

    if (tab.saveAsOpen && tab.untitled) {
      const targetWs = tab.workspace || state.workspace;
      const initialPath = tab.suggestedDir ? `${tab.suggestedDir}/` : '';
      slot.innerHTML = `
        <div class="sk-ed-banner">
          <span>Save <strong>${esc(tab.name)}</strong> as:</span>
          <div class="input-wrap" style="flex:1;min-width:140px">
            <input id="skEdSaveAsInput" type="text" value="${esc(initialPath)}" placeholder="e.g. src/notes.ts" aria-label="File path to save as" autocomplete="off" spellcheck="false" />
          </div>
          <div class="sk-ed-banner-actions">
            <button type="button" class="btn-sm primary" id="skEdSaveAsSubmit">Save</button>
            <button type="button" class="btn-sm secondary" id="skEdSaveAsCancel">Cancel</button>
          </div>
        </div>
      `;
      const inp = document.getElementById('skEdSaveAsInput');
      const closeBanner = () => {
        tab.saveAsOpen = false;
        tab._closeAfterSave = false;
        renderEditorChrome(tab);
        focusEditor();
      };
      const doSaveAs = async () => {
        const val = inp.value.trim().replace(/^[/\\]+|[/\\]+$/g, '');
        if (!val) return;
        try {
          const saved = tab.editContent ?? '';
          const res = await callTool('sidekick_fs_mutation', {
            workspace: targetWs,
            action: 'create_file',
            relPath: val,
            content: saved,
          });
          const nextRel = res?.relPath || val;
          const nextName = res?.name || nextRel.split('/').pop();
          const shouldClose = Boolean(tab._closeAfterSave);
          const nextKey = `file:${targetWs}::${nextRel}`;
          tab.untitled = false;
          tab.saveAsOpen = false;
          tab._closeAfterSave = false;
          tab.workspace = targetWs;
          tab.relPath = nextRel;
          tab.name = nextName;
          tab.key = nextKey;
          tab.savedContent = saved;
          tab.savedLines = saved.split('\n');
          tab.dirty = (tab.editContent ?? '') !== saved;
          tab.data = {
            ...tab.data,
            relPath: nextRel,
            name: nextName,
            content: saved,
            lineCount: tab.savedLines.length,
            size: res?.size ?? saved.length,
            mtimeMs: res?.mtimeMs || Date.now(),
            fileUri: res?.fileUri || tab.data?.fileUri,
          };
          tab.baseMtimeMs = tab.data.mtimeMs;
          state.activeTabKey = nextKey;

          const parts = nextRel.split('/');
          let acc = '';
          for (let i = 0; i < parts.length - 1; i++) {
            acc = acc ? `${acc}/${parts[i]}` : parts[i];
            state.expandedDirs.add(`${targetWs}::${acc}`);
          }
          await refreshWorkspace();
          if (shouldClose && !tab.dirty) {
            closeTabDirect(nextKey);
          } else if (!tab.dirty) {
            await openFileTab(nextRel, tab.cursorLine || null, targetWs, { forceReload: true });
          } else {
            renderTabs();
            renderBreadcrumbs(tab);
            renderStatusBar();
            renderEditorChrome(tab);
          }
          showToast(`Saved ${nextRel}`);
        } catch (err) {
          showToast(`Save failed: ${err.message}`);
        }
      };
      document.getElementById('skEdSaveAsSubmit').onclick = doSaveAs;
      document.getElementById('skEdSaveAsCancel').onclick = closeBanner;
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          doSaveAs();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeBanner();
        }
      };
      requestAnimationFrame(() => {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      });
      return;
    }

    if (tab.confirmClose) {
      slot.innerHTML = `
        <div class="sk-ed-banner">
          <span>Save changes to <strong>${esc(tab.name)}</strong> before closing?</span>
          <div class="sk-ed-banner-actions">
            <button type="button" class="btn-sm primary" id="skEdCloseSave">Save</button>
            <button type="button" class="btn-sm danger" id="skEdCloseDiscard">Don't Save</button>
            <button type="button" class="btn-sm secondary" id="skEdCloseCancel">Cancel</button>
          </div>
        </div>
      `;
      document.getElementById('skEdCloseSave').onclick = async () => {
        const ok = await saveTab(tab, { closeAfter: true });
        if (ok) closeTabDirect(tab.key);
      };
      document.getElementById('skEdCloseDiscard').onclick = () => {
        tab.dirty = false;
        tab.editContent = tab.savedContent;
        tab.confirmClose = false;
        closeTabDirect(tab.key);
      };
      document.getElementById('skEdCloseCancel').onclick = () => {
        tab.confirmClose = false;
        renderEditorChrome(tab);
      };
      return;
    }

    if (tab.permissionDenied && tab.remote) {
      const needsPw = Boolean(tab.permissionDenied.needsPassword);
      slot.innerHTML = `
        <div class="sk-ed-banner warning">
          <span>${needsPw ? esc(tab.permissionDenied.message || 'Sudo password required.') : `Permission denied saving <strong>${esc(tab.name)}</strong> as SSH user.`}</span>
          <div class="sk-ed-banner-actions">
            ${
              needsPw
                ? `<form id="skEdSudoForm" style="display:flex;gap:6px;align-items:center">
                    <div class="input-wrap" style="width:150px"><input type="password" id="skEdSudoPw" placeholder="Sudo password" aria-label="Sudo password" autocomplete="current-password" required /></div>
                    <button type="submit" class="btn-sm primary">Retry with Sudo</button>
                  </form>`
                : `<button type="button" class="btn-sm primary" id="skEdSaveSudo">Save with Sudo</button>`
            }
            <button type="button" class="btn-sm secondary" id="skEdSudoDismiss">Dismiss</button>
          </div>
        </div>
      `;
      document.getElementById('skEdSudoDismiss').onclick = () => {
        tab.permissionDenied = null;
        renderEditorChrome(tab);
      };
      if (needsPw) {
        const inp = document.getElementById('skEdSudoPw');
        inp?.focus();
        document.getElementById('skEdSudoForm').onsubmit = (e) => {
          e.preventDefault();
          const pw = inp?.value || '';
          if (inp) inp.value = '';
          if (!pw) return;
          saveRemoteTab(tab, { useSudo: true, sudoPassword: pw });
        };
      } else {
        document.getElementById('skEdSaveSudo').onclick = () => saveRemoteTab(tab, { useSudo: true });
      }
      return;
    }

    if (tab.conflict && tab.remote) {
      slot.innerHTML = `
        <div class="sk-ed-banner warning">
          <span><strong>${esc(tab.name)}</strong> changed on ${esc(tab.remote.hostLabel || 'the server')} since you opened it.</span>
          <div class="sk-ed-banner-actions">
            <button type="button" class="btn-sm danger" id="skEdConflictOverwrite">Overwrite on Server</button>
            <button type="button" class="btn-sm secondary" id="skEdConflictReload">Reload from Server</button>
          </div>
        </div>
      `;
      document.getElementById('skEdConflictOverwrite').onclick = () => saveTab(tab, { force: true });
      document.getElementById('skEdConflictReload').onclick = async () => {
        try {
          tab.data = await callTool('sidekick_sftp', {
            action: 'read_file',
            connId: tab.remote.connId,
            remotePath: tab.remote.remotePath,
          });
          tab.dirty = false;
          tab.conflict = null;
          tab.permissionDenied = null;
          tab.savedContent = undefined;
          renderViewer();
          showToast(`Reloaded ${tab.name} from the server`, 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
      return;
    }

    if (tab.conflict) {
      slot.innerHTML = `
        <div class="sk-ed-banner warning">
          <span><strong>${esc(tab.name)}</strong> was modified on disk (e.g. by Antigravity AI).</span>
          <div class="sk-ed-banner-actions">
            <button type="button" class="btn-sm danger" id="skEdConflictOverwrite">Overwrite Disk</button>
            <button type="button" class="btn-sm secondary" id="skEdConflictReload">Reload from Disk</button>
          </div>
        </div>
      `;
      document.getElementById('skEdConflictOverwrite').onclick = () => saveTab(tab, { force: true });
      document.getElementById('skEdConflictReload').onclick = async () => {
        tab.dirty = false;
        tab.conflict = null;
        tab.savedContent = undefined;
        await openFileTab(tab.relPath, tab.cursorLine || null, tab.workspace, { forceReload: true });
        showToast(`Reloaded ${tab.name} from disk`);
      };
      return;
    }

    slot.innerHTML = '';
  }

  // ---- Explorer File & Folder CRUD Prompt & Actions ----
  async function duplicateEntry({ ws, relPath }) {
    if (!ws || !relPath) return;
    try {
      const res = await callTool('sidekick_fs_mutation', {
        workspace: ws,
        action: 'duplicate',
        relPath,
      });
      await refreshWorkspace();
      if (res?.relPath) {
        await openFileTab(res.relPath, null, ws);
      }
      showToast(`Duplicated to ${res?.name || 'copy'}`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function getScrollLineInfo() {
    if (!ed || !edTab || !isHostVisible()) return null;
    const model = ed.getModel();
    if (!model) return null;
    const scrollTop = ed.getScrollTop();
    const layout = ed.getLayoutInfo();
    const maxScrollTop = Math.max(0, ed.getScrollHeight() - layout.height);
    const lineCount = model.getLineCount();
    const ranges = ed.getVisibleRanges();
    let topLine = ranges?.[0]?.startLineNumber || 1;
    while (topLine > 1 && ed.getTopForLineNumber(topLine) > scrollTop) topLine--;
    while (topLine < lineCount && ed.getTopForLineNumber(topLine + 1) <= scrollTop) topLine++;
    const lineTop = ed.getTopForLineNumber(topLine);
    const nextTop = topLine < lineCount ? ed.getTopForLineNumber(topLine + 1) : ed.getBottomForLineNumber(topLine);
    const span = Math.max(1, nextTop - lineTop);
    const frac = Math.max(0, Math.min(1, (scrollTop - lineTop) / span));
    return { scrollTop, maxScrollTop, exactLine: topLine + frac, lineCount };
  }

  function scrollToLinePosition(exactLine, { ratio = null } = {}) {
    if (!ed || !edTab || !isHostVisible()) return;
    const model = ed.getModel();
    if (!model) return;
    const layout = ed.getLayoutInfo();
    const maxScrollTop = Math.max(0, ed.getScrollHeight() - layout.height);
    let targetTop;
    if (typeof exactLine === 'number' && Number.isFinite(exactLine)) {
      const lineCount = model.getLineCount();
      const clamped = Math.max(1, Math.min(lineCount + 1, exactLine));
      const line = Math.min(lineCount, Math.floor(clamped));
      const frac = clamped - line;
      const lineTop = ed.getTopForLineNumber(line);
      const nextTop = line < lineCount ? ed.getTopForLineNumber(line + 1) : ed.getBottomForLineNumber(line);
      targetTop = lineTop + frac * Math.max(0, nextTop - lineTop);
    } else if (typeof ratio === 'number' && Number.isFinite(ratio)) {
      targetTop = ratio * maxScrollTop;
    } else {
      return;
    }
    targetTop = Math.max(0, Math.min(maxScrollTop, targetTop));
    if (Math.abs(ed.getScrollTop() - targetTop) < 0.5) return;
    suppressScrollNotify = true;
    if (suppressScrollRaf) cancelAnimationFrame(suppressScrollRaf);
    ed.setScrollTop(targetTop);
    suppressScrollRaf = requestAnimationFrame(() => {
      suppressScrollRaf = 0;
      suppressScrollNotify = false;
    });
  }

  return {
    renderMirror,
    releaseMirror,
    focusAt,
    setEditorDecorator: (fn) => {
      editorDecorator = fn;
    },
    editorSurface,
    replaceActiveRange,
    setSearchDecorations,
    revealRange,
    revealLine,
    getSelectedText,
    getStatusInfo,
    applySettings,
    saveViewState,
    relayout,
    getScrollLineInfo,
    scrollToLinePosition,
    isTabDirty,
    hasAnyDirtyTab,
    evictTab,
    syncTabFromRemoteDraft,
    isWordWrap,
    setWordWrap,
    toggleWordWrap,
    openUntitledTab,
    ensureTabEditorInitialized,
    renderEditableCodeBody,
    saveTab,
    saveActiveTab,
    saveAllDirtyTabs,
    revertTab,
    requestCloseTab,
    openFindInEditor,
    openGoToLineInEditor,
    runEditorAction,
    duplicateEntry,
  };
}
