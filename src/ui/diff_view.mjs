// Diff editor: Monaco's own diff editor (what VS Code and Antigravity IDE use) for side-by-side or inline,
// syntax highlighted, character-level change highlights, prev/next change navigation, and Stage / Unstage /
// Revert per block straight from the diff (built with git apply on patches made from line_diff.mjs).
// The previous hand-built renderer stays as a fallback for when the editor runtime cannot load.
import { highlightLine } from '../highlight.mjs';
import { MONACO_SCROLLBAR } from './scrollbar_size.mjs';
import { currentThemeKey, currentThemeKind, getEditorRuntime, loadEditorRuntime, VSCODE_EDITOR_FONT } from './monaco_host.mjs';
import { diffLines, inlineRows, intraLineRange, selectedChangesPatch, sideBySideRows, splitLines } from './line_diff.mjs';
import { wrapRangesInHtml } from './code_editor.mjs';

const ROW_H = 20;
const OVERSCAN = 20;
const VIEW_KEY = 'sidekick:diffView';

function loadViewMode() {
  try {
    return globalThis.localStorage?.getItem(VIEW_KEY) === 'inline' ? 'inline' : 'side';
  } catch {
    return 'side';
  }
}

/** Mode for the file_sides tool from a diff tab. */
export function diffModeForTab(tab) {
  if (tab.commitHash) return 'commit';
  if (tab.revisionRef) return 'revision';
  if (tab.untracked) return 'untracked';
  return tab.staged ? 'staged' : 'unstaged';
}

/** Which block actions a diff offers (VS Code: Stage/Revert on working changes, Unstage on staged). */
export function blockActionsFor(mode) {
  if (mode === 'unstaged') return ['stage', 'revert'];
  if (mode === 'staged') return ['unstage'];
  return [];
}

export function prepareDiffModel(sides) {
  const l = splitLines(sides.left?.text || '');
  const r = splitLines(sides.right?.text || '');
  const changes = diffLines(l.lines, r.lines, { aNoEol: l.noEol, bNoEol: r.noEol });
  return { a: l.lines, b: r.lines, aNoEol: l.noEol, bNoEol: r.noEol, changes };
}

/**
 * Monaco line changes (1-based, end 0 = pure insertion/deletion) as line_diff regions (0-based, end exclusive),
 * clamped to the line arrays. Entries that cover nothing in the arrays (an end-of-file newline only) are null.
 */
export function monacoChangesToRegions(lineChanges, aLength, bLength) {
  const side = (start, end, len) => {
    const s0 = end === 0 ? start : start - 1;
    const e0 = end === 0 ? start : end;
    return [Math.max(0, Math.min(s0, len)), Math.max(0, Math.min(e0, len))];
  };
  return (lineChanges || []).map((c) => {
    const [aStart, aEnd] = side(c.originalStartLineNumber, c.originalEndLineNumber, aLength);
    const [bStart, bEnd] = side(c.modifiedStartLineNumber, c.modifiedEndLineNumber, bLength);
    return aStart >= aEnd && bStart >= bEnd ? null : { aStart, aEnd, bStart, bEnd };
  });
}

export function createDiffView(deps) {
  const { state, callTool, showToast, esc, ICONS, ci, openFileTab, refreshAfterGit, getSettings, onViewModeChange } = deps;
  let viewMode = loadViewMode();
  let charW = 0;

  function measureCharWidth(el) {
    if (charW) return charW;
    const probe = document.createElement('span');
    probe.className = 'dv-text';
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
    probe.textContent = 'x'.repeat(100);
    el.appendChild(probe);
    charW = probe.getBoundingClientRect().width / 100 || 7.8;
    probe.remove();
    return charW;
  }

  function buildData(sides, extra = {}) {
    const unsupported = Boolean(sides.left?.binary || sides.right?.binary || sides.left?.tooLarge || sides.right?.tooLarge);
    return {
      ...extra,
      sides,
      mode: sides.mode || extra.mode || 'compare',
      unsupported,
      model: unsupported ? null : prepareDiffModel(sides),
    };
  }

  async function load(tab) {
    const mode = diffModeForTab(tab);
    const sides = await callTool('sidekick_git_info', {
      workspace: tab.workspace,
      kind: 'file_sides',
      relPath: tab.relPath,
      mode,
      ...(tab.commitHash ? { hash: tab.commitHash } : {}),
      ...(tab.oldRelPath ? { oldRelPath: tab.oldRelPath } : {}),
      ...(tab.revisionRef ? { ref: tab.revisionRef } : {}),
    });
    tab.data = buildData(sides, { mode });
    tab.diffFocusChange = tab.diffFocusChange ?? -1;
    tab._dvRows = null;
  }

  function rowsFor(tab) {
    const m = tab.data.model;
    if (!tab._dvRows || tab._dvRowsMode !== viewMode) {
      tab._dvRows = viewMode === 'inline' ? inlineRows(m.a, m.b, m.changes) : sideBySideRows(m.a, m.b, m.changes);
      tab._dvRowsMode = viewMode;
      tab._dvFirstRowOfChange = new Map();
      tab._dvRows.forEach((r, i) => {
        if (r.change >= 0 && !tab._dvFirstRowOfChange.has(r.change)) tab._dvFirstRowOfChange.set(r.change, i);
      });
      tab._dvMaxLen = Math.max(1, ...m.a.map((l) => l.length).slice(0, 50000), ...m.b.map((l) => l.length).slice(0, 50000));
    }
    return tab._dvRows;
  }

  function lineHtml(text, lang, range, cls) {
    let html = highlightLine(text ?? '', lang) || ' ';
    if (range && range[1] > range[0]) html = wrapRangesInHtml(html, [range], cls);
    return html;
  }

  function cellHtml(side, row, lang, tab) {
    const cell = side === 'left' ? row.left : row.right;
    const other = side === 'left' ? row.right : row.left;
    if (!cell) return `<div class="dv-cell dv-empty"><span class="dv-num"></span><span class="dv-text"></span></div>`;
    let range = null;
    if (row.kind === 'change' && other && cell.text !== other.text) {
      const r = intraLineRange(side === 'left' ? cell.text : other.text, side === 'left' ? other.text : cell.text);
      range = side === 'left' ? r.left : r.right;
    }
    const changeCls = row.kind === 'change' ? (side === 'left' ? ' dv-del' : ' dv-add') : '';
    const numAttr = side === 'right' ? ` data-dv-open="${cell.n}"` : '';
    return `<div class="dv-cell${changeCls}"><span class="dv-num"${numAttr}>${cell.n}</span><span class="dv-text" style="transform:translateX(${-(tab._dvSx?.[side] || 0)}px)">${lineHtml(cell.text, tab.data.sides.language, range, side === 'left' ? 'dv-char-del' : 'dv-char-add')}</span></div>`;
  }

  function actionsHtml(tab, change) {
    const acts = blockActionsFor(tab.data.mode);
    if (!acts.length) return '';
    const btn = (act, icon, title) => `<button type="button" class="dv-act" data-dv-act="${act}" data-dv-change="${change}" title="${title}">${icon}</button>`;
    return `<span class="dv-acts">${acts
      .map((a) => (a === 'stage' ? btn('stage', ICONS.plus, 'Stage Block') : a === 'revert' ? btn('revert', ICONS.discard, 'Revert Block') : btn('unstage', ICONS.minus, 'Unstage Block')))
      .join('')}</span>`;
  }

  function renderRows(tab, scroller) {
    const win = scroller.querySelector('.dv-window');
    const rows = rowsFor(tab);
    const first = Math.max(0, Math.floor(scroller.scrollTop / ROW_H) - OVERSCAN);
    const last = Math.min(rows.length, Math.ceil((scroller.scrollTop + scroller.clientHeight) / ROW_H) + OVERSCAN);
    const lang = tab.data.sides.language;
    const out = [];
    for (let i = first; i < last; i++) {
      const r = rows[i];
      const focus = r.change >= 0 && r.change === tab.diffFocusChange ? ' dv-focus' : '';
      const acts = r.change >= 0 && tab._dvFirstRowOfChange.get(r.change) === i ? actionsHtml(tab, r.change) : '';
      if (viewMode === 'inline') {
        const cell = r.kind === 'del' ? r.left : r.right;
        const cls = r.kind === 'del' ? ' dv-del' : r.kind === 'add' ? ' dv-add' : '';
        out.push(
          `<div class="dv-row dv-inline${focus}" data-change="${r.change}" style="top:${i * ROW_H}px"><div class="dv-cell${cls}"><span class="dv-num">${r.left?.n ?? ''}</span><span class="dv-num"${r.right ? ` data-dv-open="${r.right.n}"` : ''}>${r.right?.n ?? ''}</span><span class="dv-sign">${r.kind === 'del' ? '-' : r.kind === 'add' ? '+' : ''}</span><span class="dv-text" style="transform:translateX(${-(tab._dvSx?.right || 0)}px)">${lineHtml(cell.text, lang, null)}</span></div>${acts}</div>`,
        );
      } else {
        out.push(`<div class="dv-row${focus}" data-change="${r.change}" style="top:${i * ROW_H}px">${cellHtml('left', r, lang, tab)}${cellHtml('right', r, lang, tab)}${acts}</div>`);
      }
    }
    win.innerHTML = out.join('');
  }

  function fmtBytes(n) {
    return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  // Before/after preview for binary images: no diff engine, just the two images with size info
  function renderImageDiff(sides, body) {
    const pane = (side, label) => {
      const img = side?.image;
      let inner;
      if (!side?.exists) inner = '<div class="dv-img-empty">Not present</div>';
      else if (img?.dataUrl) inner = `<img class="dv-img" src="${img.dataUrl}" alt="${esc(label)}" draggable="false">`;
      else inner = `<div class="dv-img-empty">${img?.tooLarge ? 'Too large to preview' : 'No preview'}</div>`;
      const meta = img?.bytes != null ? fmtBytes(img.bytes) : '';
      return `<div class="dv-img-pane"><div class="dv-label">${esc(label || '∅')}</div><div class="dv-img-stage">${inner}</div><div class="dv-img-meta" data-meta="${esc(meta)}">${esc(meta)}</div></div>`;
    };
    body.innerHTML = `<div class="dv dv-imgdiff">${pane(sides.left, sides.leftLabel)}${pane(sides.right, sides.rightLabel)}</div>`;
    // Append natural dimensions once each image has decoded
    body.querySelectorAll('.dv-img').forEach((img) => {
      const show = () => {
        const meta = img.closest('.dv-img-pane')?.querySelector('.dv-img-meta');
        if (meta && img.naturalWidth) meta.textContent = [`${img.naturalWidth} × ${img.naturalHeight}`, meta.dataset.meta].filter(Boolean).join(' · ');
      };
      if (img.complete) show();
      else img.addEventListener('load', show, { once: true });
    });
  }

  function renderLegacy(tab, body, notice) {
    tab._dvLegacy = true;
    const d = tab.data;
    if (!d) return;
    const mode = d.mode;
    const sides = d.sides;
    if (d.unsupported && (sides.left?.image || sides.right?.image)) {
      renderImageDiff(sides, body);
      if (notice) notice.hidden = true;
      return;
    }
    if (d.unsupported) {
      body.innerHTML = `<div class="sidebar-empty" style="padding:24px">${sides.left?.binary || sides.right?.binary ? 'Binary file — no text diff.' : 'File is too large for the diff editor (over 2 MB).'}</div>`;
      return;
    }
    const m = d.model;
    const count = m.changes.length;
    const labelL = sides.leftLabel || '';
    const labelR = sides.rightLabel || '';
    body.innerHTML = `<div class="dv">
      <div class="dv-toolbar">
        <span class="dv-labels">${viewMode === 'side' ? `<span class="dv-label">${esc(labelL || '∅')}</span><span class="dv-label">${esc(labelR)}</span>` : `<span class="dv-label">${esc(labelL || '∅')} ↔ ${esc(labelR)}</span>`}</span>
        <span class="dv-count">${count ? `${count} change${count === 1 ? '' : 's'}` : 'No changes'}</span>
        <button type="button" class="icon-btn" data-dv-nav="-1" title="Previous Change (⇧⌥F5)" aria-label="Previous Change" ${count ? '' : 'disabled'}>${ci('arrow-up')}</button>
        <button type="button" class="icon-btn" data-dv-nav="1" title="Next Change (⌥F5)" aria-label="Next Change" ${count ? '' : 'disabled'}>${ci('arrow-down')}</button>
        <button type="button" class="icon-btn" data-dv-toggle="1" title="${viewMode === 'side' ? 'Inline View' : 'Side by Side View'}" aria-label="${viewMode === 'side' ? 'Switch to Inline View' : 'Switch to Side by Side View'}">${ci(viewMode === 'side' ? 'diff-single' : 'diff')}</button>
      </div>
      <div class="dv-scroller scroller ${viewMode === 'inline' ? 'is-inline' : 'is-side'}" tabindex="0"><div class="dv-spacer"><div class="dv-window"></div></div></div>
    </div>`;
    if (notice) notice.hidden = true;
    const scroller = body.querySelector('.dv-scroller');
    const rows = rowsFor(tab);
    scroller.querySelector('.dv-spacer').style.height = `${rows.length * ROW_H}px`;
    tab._dvSx ||= { left: 0, right: 0 };
    let frame = null;
    const paint = () => {
      frame = null;
      renderRows(tab, scroller);
    };
    scroller.onscroll = () => {
      tab.diffScrollTop = scroller.scrollTop;
      if (!frame) frame = requestAnimationFrame(paint);
    };
    scroller.onwheel = (e) => {
      // Horizontal scrolling is per pane (like VS Code); vertical stays native
      const dx = e.shiftKey ? e.deltaY : e.deltaX;
      if (!dx) return;
      e.preventDefault();
      const side = viewMode === 'inline' ? 'right' : e.clientX - scroller.getBoundingClientRect().left < scroller.clientWidth / 2 ? 'left' : 'right';
      const paneW = viewMode === 'inline' ? scroller.clientWidth - 100 : scroller.clientWidth / 2 - 50;
      const maxSx = Math.max(0, tab._dvMaxLen * measureCharWidth(scroller) - paneW + 24);
      tab._dvSx[side] = Math.max(0, Math.min(maxSx, (tab._dvSx[side] || 0) + dx));
      if (!frame) frame = requestAnimationFrame(paint);
    };
    scroller.onmouseover = (e) => {
      const row = e.target.closest('.dv-row');
      const ch = row ? Number(row.dataset.change) : -1;
      if (ch === tab._dvHoverChange) return;
      tab._dvHoverChange = ch;
      scroller.querySelectorAll('.dv-row.dv-hover').forEach((r) => r.classList.remove('dv-hover'));
      if (ch >= 0) scroller.querySelectorAll(`.dv-row[data-change="${ch}"]`).forEach((r) => r.classList.add('dv-hover'));
    };
    scroller.onkeydown = (e) => onKey(e, tab, body);
    body.querySelector('.dv').onclick = (e) => onClick(e, tab, body);
    requestAnimationFrame(() => {
      if (tab.diffScrollTop) scroller.scrollTop = tab.diffScrollTop;
      else if (count && tab.diffFocusChange < 0) {
        // Like VS Code: open at the first change
        const target = tab.revealLine ? changeNearLine(tab, tab.revealLine) : 0;
        tab.revealLine = null;
        navigateTo(tab, body, target);
        return;
      }
      renderRows(tab, scroller);
    });
  }

  function changeNearLine(tab, line) {
    const ch = tab.data.model.changes;
    let best = 0;
    for (let i = 0; i < ch.length; i++) if (ch[i].bStart + 1 <= line) best = i;
    return best;
  }

  function navigateTo(tab, body, idx) {
    const scroller = body.querySelector('.dv-scroller');
    const count = tab.data.model.changes.length;
    if (!scroller || !count) return;
    tab.diffFocusChange = ((idx % count) + count) % count;
    rowsFor(tab);
    const rowIdx = tab._dvFirstRowOfChange.get(tab.diffFocusChange) || 0;
    scroller.scrollTop = Math.max(0, rowIdx * ROW_H - scroller.clientHeight / 3);
    tab.diffScrollTop = scroller.scrollTop;
    renderRows(tab, scroller);
  }

  function navigateLegacy(tab, body, dir) {
    if (!tab?.data?.model) return false;
    const count = tab.data.model.changes.length;
    if (!count) return false;
    const cur = tab.diffFocusChange ?? -1;
    navigateTo(tab, body, cur < 0 ? (dir > 0 ? 0 : count - 1) : cur + dir);
    return true;
  }

  function onKey(e, tab, body) {
    if (e.key === 'F7' || (e.key === 'F5' && e.altKey)) {
      e.preventDefault();
      navigate(tab, body, e.shiftKey ? -1 : 1);
    }
  }

  async function onClick(e, tab, body) {
    const nav = e.target.closest('[data-dv-nav]');
    if (nav) return navigateLegacy(tab, body, Number(nav.dataset.dvNav));
    if (e.target.closest('[data-dv-toggle]')) {
      viewMode = viewMode === 'side' ? 'inline' : 'side';
      try {
        globalThis.localStorage?.setItem(VIEW_KEY, viewMode);
      } catch {
        // storage unavailable
      }
      tab.diffScrollTop = 0;
      tab._dvRows = null;
      renderLegacy(tab, body);
      if (tab.diffFocusChange >= 0) navigateTo(tab, body, tab.diffFocusChange);
      return;
    }
    const open = e.target.closest('[data-dv-open]');
    if (open) return openAtLine(tab, Number(open.dataset.dvOpen));
    const act = e.target.closest('[data-dv-act]');
    if (act) return blockAction(tab, act.dataset.dvAct, Number(act.dataset.dvChange));
  }

  function openAtLine(tab, line) {
    if (tab.data?.mode === 'commit' || tab.data?.sides?.right?.exists === false) return;
    openFileTab(tab.relPath, line, tab.workspace);
  }

  async function blockAction(tab, act, changeIdx) {
    const m = tab.data.model;
    const sides = tab.data.sides;
    const path = sides.relPath;
    const direction = act === 'stage' ? 'forward' : 'reverse';
    const target = act === 'stage' ? 'index' : act === 'unstage' ? 'index-reverse' : 'worktree-reverse';
    const patch = selectedChangesPatch({
      a: m.a,
      b: m.b,
      aNoEol: m.aNoEol,
      bNoEol: m.bNoEol,
      changes: m.changes,
      selected: [changeIdx],
      oldPath: sides.oldRelPath || path,
      newPath: path,
      direction,
    });
    try {
      const res = await callTool('sidekick_git_action', { workspace: tab.workspace, action: 'apply_patch', patch, patchTarget: target });
      showToast(res?.output || 'Done', 'success');
      tab.diffScrollTop = document.querySelector('.dv-scroller')?.scrollTop || 0;
      tab.diffFocusChange = Math.max(-1, Math.min(changeIdx, m.changes.length - 2));
      await refreshAfterGit(tab, res?.git);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ---- Monaco diff editor ---------------------------------------------------------------------------

  let rt = null;
  let dv = null; // the shared diff editor
  let hostEl = null;
  let actsEl = null;
  let slotEl = null;
  let themeKind = null;
  let current = null; // tab shown in the editor
  let renderToken = 0;
  let modelSeq = 0;
  let hoverIdx = -1;
  let hideTimer = null;
  const recs = new Map(); // tab -> { original, modified, data, viewState, changes, revealed }

  function syncTheme() {
    if (!rt) return;
    const key = currentThemeKey();
    if (key === themeKind) return;
    themeKind = key;
    rt.setThemeKind(currentThemeKind());
  }

  function diffOptions() {
    const fontSize = Number(getSettings?.().editorFontSize) || 12;
    return {
      fontFamily: VSCODE_EDITOR_FONT,
      fontSize,
      lineHeight: 0,
      letterSpacing: 0,
      fontLigatures: false,
      automaticLayout: true,
      fixedOverflowWidgets: true,
      scrollbar: { ...MONACO_SCROLLBAR },
      readOnly: true,
      originalEditable: false,
      renderSideBySide: viewMode === 'side',
      useInlineViewWhenSpaceIsLimited: false, // honour the toggle at any width
      enableSplitViewResizing: true,
      ignoreTrimWhitespace: false,
      renderIndicators: true,
      renderOverviewRuler: true,
      renderGutterMenu: false,
      diffAlgorithm: 'advanced',
      hideUnchangedRegions: { enabled: false },
      experimental: { showMoves: false },
      minimap: { enabled: false },
      stickyScroll: { enabled: false },
      folding: true,
      showFoldingControls: 'mouseover',
      scrollBeyondLastLine: true,
      smoothScrolling: false,
      bracketPairColorization: { enabled: true },
      guides: { indentation: true, highlightActiveIndentation: true, bracketPairs: false },
      renderWhitespace: 'selection',
      'semanticHighlighting.enabled': false,
      contextmenu: true,
    };
  }

  function ensureEditor(slot = null) {
    if (dv) return;
    const { monaco } = rt;
    hostEl = document.createElement('div');
    hostEl.className = 'sk-monaco-host dv-monaco';
    if (slot) slot.appendChild(hostEl);
    dv = monaco.editor.createDiffEditor(hostEl, diffOptions());
    dv.onDidUpdateDiff(() => onDiffUpdated());
    const original = dv.getOriginalEditor();
    const modified = dv.getModifiedEditor();
    for (const [ed, side] of [[original, 'original'], [modified, 'modified']]) {
      ed.onMouseMove((e) => hoverFromMouse(e, side));
      ed.onMouseLeave(() => scheduleHide());
      ed.onDidScrollChange(() => positionActs());
    }
    // ⌘/Ctrl-click on a line number opens the file there (plain click keeps selecting the line)
    modified.onMouseDown((e) => {
      const t = e.target;
      const be = e.event?.browserEvent;
      if (t?.type !== monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS || !t.position || !(be?.metaKey || be?.ctrlKey) || !current) return;
      openAtLine(current, t.position.lineNumber);
    });
    actsEl = document.createElement('div');
    actsEl.className = 'dv-floating-acts';
    actsEl.hidden = true;
    actsEl.onmouseenter = () => clearTimeout(hideTimer);
    actsEl.onmouseleave = () => scheduleHide();
    actsEl.onclick = (e) => {
      const b = e.target.closest('[data-dv-act]');
      if (b && current) monacoBlockAction(current, b.dataset.dvAct, Number(b.dataset.dvChange));
    };
    new MutationObserver(() => syncTheme()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  function collectRecs() {
    const open = new Set(state.tabs);
    for (const [tab, rec] of recs) {
      if (open.has(tab)) continue;
      if (current === tab) {
        dv?.setModel(null);
        current = null;
      }
      if (!rec.original.isDisposed()) rec.original.dispose();
      if (!rec.modified.isDisposed()) rec.modified.dispose();
      recs.delete(tab);
    }
  }

  function recFor(tab) {
    const { monaco } = rt;
    const sides = tab.data.sides;
    const path = (sides.relPath || tab.relPath || 'file').replace(/^\/+/, '');
    const leftPath = (sides.leftRelPath || path).replace(/^\/+/, '');
    const leftText = sides.left?.text ?? '';
    const rightText = sides.right?.text ?? '';
    let rec = recs.get(tab);
    if (rec && (rec.original.isDisposed() || rec.modified.isDisposed() || rec.path !== path)) {
      dv?.setModel(null);
      if (!rec.original.isDisposed()) rec.original.dispose();
      if (!rec.modified.isDisposed()) rec.modified.dispose();
      rec = null;
    }
    if (!rec) {
      const seq = ++modelSeq;
      const mk = (which, text, p) => monaco.editor.createModel(text, undefined, monaco.Uri.from({ scheme: 'sidekick-diff', authority: which, path: `/${seq}/${p}` }));
      rec = { original: mk('original', leftText, leftPath), modified: mk('modified', rightText, path), data: tab.data, path, viewState: null, changes: [], revealed: false };
      recs.set(tab, rec);
    } else if (rec.data !== tab.data) {
      // The diff was reloaded (stage / revert / file changed on disk): keep scroll and folds
      if (rec.original.getValue() !== leftText) rec.original.setValue(leftText);
      if (rec.modified.getValue() !== rightText) rec.modified.setValue(rightText);
      rec.data = tab.data;
      rec.changes = [];
    }
    return rec;
  }

  function saveViewState() {
    if (!dv || !current || !hostEl?.isConnected || hostEl.clientWidth <= 20 || hostEl.clientHeight <= 20) return;
    const rec = recs.get(current);
    if (rec && dv.getModel()?.modified === rec.modified) rec.viewState = dv.saveViewState();
  }

  function relayout() {
    if (!dv || !hostEl?.isConnected || hostEl.clientWidth <= 20 || hostEl.clientHeight <= 20) return;
    dv.layout();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (dv && hostEl?.isConnected && hostEl.clientWidth > 20 && hostEl.clientHeight > 20) dv.layout();
      });
    }
  }

  function mount(tab, body, slot) {
    rt = getEditorRuntime();
    ensureEditor(slot);
    syncTheme();
    saveViewState();
    collectRecs();
    const rec = recFor(tab);
    slotEl = slot;
    if (hostEl.parentElement !== slot) slot.appendChild(hostEl);
    if (actsEl.parentElement !== slot) slot.appendChild(actsEl);
    actsEl.hidden = true;
    hoverIdx = -1;
    dv.updateOptions(diffOptions());
    const same = dv.getModel()?.modified === rec.modified;
    current = tab;
    if (!same) {
      rt.ensureLanguage(rec.modified.getLanguageId());
      dv.setModel({ original: rec.original, modified: rec.modified });
      if (rec.viewState) dv.restoreViewState(rec.viewState);
    }
    relayout();
    onDiffUpdated();
  }

  /** Called whenever Monaco finishes (re)computing the diff for the shown tab. */
  function onDiffUpdated() {
    const tab = current;
    if (!tab || !dv) return;
    const rec = recs.get(tab);
    if (!rec || dv.getModel()?.modified !== rec.modified) return;
    const lineChanges = dv.getLineChanges();
    if (!lineChanges) return; // still computing
    const m = tab.data.model;
    rec.lineChanges = lineChanges;
    rec.changes = monacoChangesToRegions(lineChanges, m.a.length, m.b.length);
    const bar = tab._dvBody?.querySelector('.dv-toolbar');
    if (bar) {
      const n = lineChanges.length;
      bar.querySelector('.dv-count').textContent = n ? `${n} change${n === 1 ? '' : 's'}` : 'No changes';
      bar.querySelectorAll('[data-dv-nav]').forEach((b) => {
        b.disabled = !n;
      });
    }
    if (!rec.revealed) {
      rec.revealed = true;
      if (tab.revealLine && lineChanges.length) {
        const line = tab.revealLine;
        tab.revealLine = null;
        dv.getModifiedEditor().revealLineInCenter(line);
      } else if (!rec.viewState && lineChanges.length) {
        // Like VS Code: open at the first change
        dv.revealFirstDiff?.();
      }
    }
  }

  function changeIndexAt(rec, side, line) {
    const lc = rec.lineChanges || [];
    for (let i = 0; i < lc.length; i++) {
      const c = lc[i];
      const start = side === 'original' ? c.originalStartLineNumber : c.modifiedStartLineNumber;
      const end = side === 'original' ? c.originalEndLineNumber : c.modifiedEndLineNumber;
      if (end === 0) {
        if (line === start || line === start + 1) return i; // a pure deletion / insertion sits between lines
      } else if (line >= start && line <= end) return i;
    }
    return -1;
  }

  function hoverFromMouse(e, side) {
    const tab = current;
    if (!tab || blockActionsFor(tab.data.mode).length === 0) return;
    const rec = recs.get(tab);
    const line = e.target?.position?.lineNumber;
    if (!rec || !line) return;
    const idx = changeIndexAt(rec, side, line);
    if (idx < 0) return scheduleHide();
    clearTimeout(hideTimer);
    if (idx !== hoverIdx) {
      hoverIdx = idx;
      showActs(tab, idx);
    }
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hoverIdx = -1;
      if (actsEl) actsEl.hidden = true;
    }, 220);
  }

  function showActs(tab, idx) {
    const rec = recs.get(tab);
    if (!rec || !rec.changes[idx]) {
      actsEl.hidden = true;
      return;
    }
    const acts = blockActionsFor(tab.data.mode);
    const btn = (act, icon, title) => `<button type="button" class="dv-act" data-dv-act="${act}" data-dv-change="${idx}" title="${title}">${icon}</button>`;
    actsEl.innerHTML = acts
      .map((a) => (a === 'stage' ? btn('stage', ICONS.plus, 'Stage Block') : a === 'revert' ? btn('revert', ICONS.discard, 'Revert Block') : btn('unstage', ICONS.minus, 'Unstage Block')))
      .join('');
    actsEl.hidden = false;
    positionActs();
  }

  function positionActs() {
    if (!actsEl || actsEl.hidden || hoverIdx < 0 || !current || !slotEl) return;
    const rec = recs.get(current);
    const c = rec?.lineChanges?.[hoverIdx];
    if (!c) return;
    const mod = dv.getModifiedEditor();
    const line = Math.max(1, c.modifiedEndLineNumber === 0 ? c.modifiedStartLineNumber + 1 : c.modifiedStartLineNumber);
    const top = mod.getTopForLineNumber(Math.min(line, rec.modified.getLineCount())) - mod.getScrollTop();
    const slot = slotEl.getBoundingClientRect();
    const modRect = mod.getDomNode().getBoundingClientRect();
    if (top < -2 || top > slot.height - 18) {
      actsEl.style.visibility = 'hidden';
      return;
    }
    actsEl.style.visibility = 'visible';
    actsEl.style.top = `${Math.max(0, top + 1)}px`;
    if (viewMode === 'side') {
      actsEl.style.left = `${modRect.left - slot.left + 2}px`;
      actsEl.style.right = 'auto';
    } else {
      actsEl.style.left = 'auto';
      actsEl.style.right = '24px';
    }
  }

  function render(tab, body, notice) {
    const d = tab.data;
    if (!d) return;
    tab._dvLegacy = false;
    if (d.unsupported) {
      renderLegacy(tab, body, notice);
      return;
    }
    const sides = d.sides;
    const labelL = sides.leftLabel || '';
    const labelR = sides.rightLabel || '';
    const canOpen = d.mode !== 'commit' && sides.right?.exists !== false;
    body.innerHTML = `<div class="dv">
      <div class="dv-toolbar">
        <span class="dv-labels">${viewMode === 'side' ? `<span class="dv-label">${esc(labelL || '∅')}</span><span class="dv-label">${esc(labelR)}</span>` : `<span class="dv-label">${esc(labelL || '∅')} ↔ ${esc(labelR)}</span>`}</span>
        <span class="dv-count"></span>
        <button type="button" class="icon-btn" data-dv-nav="-1" title="Previous Change (⇧⌥F5)" aria-label="Previous Change" disabled>${ci('arrow-up')}</button>
        <button type="button" class="icon-btn" data-dv-nav="1" title="Next Change (⌥F5)" aria-label="Next Change" disabled>${ci('arrow-down')}</button>
        ${canOpen ? `<button type="button" class="icon-btn" data-dv-openfile="1" title="Open File" aria-label="Open File">${ci('go-to-file')}</button>` : ''}
        <button type="button" class="icon-btn" data-dv-toggle="1" title="${viewMode === 'side' ? 'Inline View' : 'Side by Side View'}" aria-label="${viewMode === 'side' ? 'Switch to Inline View' : 'Switch to Side by Side View'}">${ci(viewMode === 'side' ? 'diff-single' : 'diff')}</button>
      </div>
      <div class="dv-editor"></div>
    </div>`;
    if (notice) notice.hidden = true;
    tab._dvBody = body;
    const slot = body.querySelector('.dv-editor');
    body.querySelector('.dv').onclick = (e) => onMonacoClick(e, tab, body);
    const token = ++renderToken;
    const go = () => {
      if (token !== renderToken || !slot.isConnected) return;
      mount(tab, body, slot);
    };
    if (getEditorRuntime()) go();
    else {
      loadEditorRuntime()
        .then(go)
        .catch(() => {
          if (token === renderToken && slot.isConnected) renderLegacy(tab, body, notice);
        });
    }
  }

  function onMonacoClick(e, tab, body) {
    const nav = e.target.closest('[data-dv-nav]');
    if (nav) return navigate(tab, body, Number(nav.dataset.dvNav));
    if (e.target.closest('[data-dv-openfile]')) {
      const line = dv?.getModifiedEditor().getPosition()?.lineNumber || 1;
      return openAtLine(tab, line);
    }
    if (e.target.closest('[data-dv-toggle]')) {
      viewMode = viewMode === 'side' ? 'inline' : 'side';
      try {
        globalThis.localStorage?.setItem(VIEW_KEY, viewMode);
      } catch {
        // storage unavailable
      }
      saveViewState();
      render(tab, body);
      onViewModeChange?.(viewMode);
    }
  }

  function evictTab(tab) {
    const rec = recs.get(tab);
    if (!rec) return;
    if (current === tab) {
      dv?.setModel(null);
      current = null;
    }
    if (!rec.original.isDisposed()) rec.original.dispose();
    if (!rec.modified.isDisposed()) rec.modified.dispose();
    recs.delete(tab);
  }

  function getViewMode() {
    return viewMode;
  }

  function setViewMode(mode) {
    const next = mode === 'inline' ? 'inline' : 'side';
    if (next === viewMode) return false;
    viewMode = next;
    try {
      globalThis.localStorage?.setItem(VIEW_KEY, viewMode);
    } catch {
      // storage unavailable
    }
    return true;
  }

  function navigate(tab, body, dir) {
    if (tab._dvLegacy) return navigateLegacy(tab, body, dir);
    const rec = recs.get(tab);
    if (!dv || current !== tab || !rec?.lineChanges?.length) return false;
    if (typeof dv.goToDiff === 'function') dv.goToDiff(dir > 0 ? 'next' : 'previous');
    else {
      const lc = rec.lineChanges;
      const cur = dv.getModifiedEditor().getPosition()?.lineNumber || 1;
      const next = dir > 0 ? lc.find((c) => c.modifiedStartLineNumber > cur) || lc[0] : [...lc].reverse().find((c) => c.modifiedStartLineNumber < cur) || lc[lc.length - 1];
      dv.getModifiedEditor().revealLineInCenter(Math.max(1, next.modifiedStartLineNumber));
    }
    return true;
  }

  async function monacoBlockAction(tab, act, idx) {
    const rec = recs.get(tab);
    const m = tab.data.model;
    const sides = tab.data.sides;
    const region = rec?.changes?.[idx];
    if (!region) return;
    const path = sides.relPath;
    const valid = rec.changes.filter(Boolean);
    const selected = [valid.indexOf(region)];
    const patch = selectedChangesPatch({
      a: m.a,
      b: m.b,
      aNoEol: m.aNoEol,
      bNoEol: m.bNoEol,
      changes: valid,
      selected,
      oldPath: sides.oldRelPath || path,
      newPath: path,
      direction: act === 'stage' ? 'forward' : 'reverse',
    });
    const target = act === 'stage' ? 'index' : act === 'unstage' ? 'index-reverse' : 'worktree-reverse';
    try {
      const res = await callTool('sidekick_git_action', { workspace: tab.workspace, action: 'apply_patch', patch, patchTarget: target });
      showToast(res?.output || 'Done', 'success');
      saveViewState();
      actsEl.hidden = true;
      hoverIdx = -1;
      await refreshAfterGit(tab, res?.git);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  return { buildData, load, render, navigate, evictTab, getViewMode, setViewMode, saveViewState, relayout };
}
