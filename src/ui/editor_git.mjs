// Git in the code editor, kept light: quick-diff gutter bars against the index (VS Code dirty diff
// decorations), ⌥F5 / ⇧⌥F5 to jump between changes, merge-conflict highlights with VS Code's
// Accept Current / Incoming / Both CodeLens, and the GitLens hover card on the current line's blame.
import { changeAtLine, diffLines, quickDiffMarkers, splitLines } from './line_diff.mjs';

/** Merge conflict blocks: [{ start, base, mid, end, currentLabel, incomingLabel }] as 0-based line indexes. */
export function findConflicts(lines) {
  const blocks = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^<{7}(?: |$)/.test(l)) cur = { start: i, base: -1, mid: -1, end: -1, currentLabel: l.slice(8).trim() };
    else if (cur && cur.mid < 0 && /^\|{7}(?: |$)/.test(l)) cur.base = i;
    else if (cur && cur.mid < 0 && /^={7}$/.test(l.trimEnd())) cur.mid = i;
    else if (cur && cur.mid >= 0 && /^>{7}(?: |$)/.test(l)) {
      cur.end = i;
      cur.incomingLabel = l.slice(8).trim();
      blocks.push(cur);
      cur = null;
    }
  }
  return blocks;
}

/** Text that replaces a conflict block. which: 'current' | 'incoming' | 'both' */
export function resolveConflictText(lines, block, which) {
  const current = lines.slice(block.start + 1, block.base >= 0 ? block.base : block.mid);
  const incoming = lines.slice(block.mid + 1, block.end);
  const keep = which === 'current' ? current : which === 'incoming' ? incoming : [...current, ...incoming];
  return keep.length ? `${keep.join('\n')}\n` : '';
}

function lineStartOffsets(text) {
  const offs = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) offs.push(i + 1);
  return offs;
}

export function createEditorGit(deps) {
  const { state, callTool, esc, getSettings, findGitRoot, codeEditor, openWorkingDiff, openCommitFileDiff, openCommit, copyText, openRemote } = deps;
  const surface = codeEditor.editorSurface;
  let recomputeTimer = null;
  let hoverTimer = null;
  let card = null;
  let bound = false;
  const commitCache = new Map();

  const activeFileTab = () => {
    const t = state.tabs.find((x) => x.key === state.activeTabKey);
    return t?.kind === 'file' && !t.untitled && t.data && !t.data.binary ? t : null;
  };

  function gitStatusKey(tab) {
    const g = findGitRoot(tab.workspace || state.workspace)?.git;
    if (!g?.isRepo) return null;
    const rel = tab.relPath;
    const st = g.staged.find((f) => f.relPath === rel)?.code || '';
    const un = g.unstaged.find((f) => f.relPath === rel)?.code || '';
    return `${g.branch}|${st}|${un}|${g.hasCommits}`;
  }

  async function ensureBase(tab) {
    const key = gitStatusKey(tab);
    if (!key) {
      tab._qd = { key: null, base: null, marks: new Map(), changes: [] };
      return false;
    }
    const untracked = findGitRoot(tab.workspace || state.workspace)?.git?.unstaged.some((f) => f.relPath === tab.relPath && f.untracked);
    if (tab._qd && tab._qd.key === key && !tab._qd.loading) return true;
    if (tab._qd?.loading) return false;
    tab._qd = { key, base: null, marks: tab._qd?.marks || new Map(), changes: [], loading: true };
    if (untracked) {
      tab._qd.loading = false;
      return false;
    }
    try {
      const res = await callTool('sidekick_git_info', { workspace: tab.workspace || state.workspace, kind: 'file_sides', relPath: tab.relPath, mode: 'base' });
      const left = res?.left;
      tab._qd.base = left && !left.binary && !left.tooLarge ? splitLines(left.text) : null;
    } catch {
      tab._qd.base = null;
    }
    tab._qd.loading = false;
    return true;
  }

  // ---- Quick diff (VS Code dirty diff decorations) ---------------------------------------------

  const QD_OPTIONS = {
    add: { cls: 'dirty-diff-glyph dirty-diff-added primary', ruler: 'editorOverviewRuler.addedForeground', mini: 'minimapGutter.addedBackground' },
    mod: { cls: 'dirty-diff-glyph dirty-diff-modified primary', ruler: 'editorOverviewRuler.modifiedForeground', mini: 'minimapGutter.modifiedBackground' },
    del: { cls: 'dirty-diff-glyph dirty-diff-deleted primary', ruler: 'editorOverviewRuler.deletedForeground', mini: 'minimapGutter.deletedBackground' },
  };

  /** marks: Map<0-based line, 'add'|'mod'|'del-above'|'del-below'> → Monaco decorations. */
  function quickDiffDecorations(marks, lineCount) {
    const out = [];
    for (const [line0, kind] of marks) {
      let line = line0 + 1;
      let opt = QD_OPTIONS[kind];
      let extra = '';
      if (kind === 'del-above' || kind === 'del-below') {
        opt = QD_OPTIONS.del;
        if (kind === 'del-above') {
          if (line0 === 0) extra = ' sk-dd-top';
          else line = line0;
        }
      }
      if (!opt || line < 1 || line > lineCount) continue;
      out.push({
        range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
        options: {
          description: 'dirty-diff-decoration',
          isWholeLine: kind !== 'del-above' && kind !== 'del-below',
          linesDecorationsClassName: opt.cls + extra,
          overviewRuler: { color: { id: opt.ruler }, position: 1 },
          minimap: { color: { id: opt.mini }, position: 2 },
        },
      });
    }
    return out;
  }

  function applyMarks(tab) {
    if (state.activeTabKey !== tab.key) return;
    surface.setDecorations('quick-diff', getSettings().gitQuickDiff ? quickDiffDecorations(tab._qd?.marks || new Map(), surface.lineCount()) : []);
  }

  async function recompute(tab) {
    if (state.activeTabKey !== tab.key) return;
    if (!getSettings().gitQuickDiff) {
      surface.setDecorations('quick-diff', []);
      return;
    }
    const ok = await ensureBase(tab);
    if (state.activeTabKey !== tab.key) return;
    if (!ok || !tab._qd?.base) {
      if (tab._qd) tab._qd.marks = new Map();
      applyMarks(tab);
      return;
    }
    const cur = splitLines(surface.getText());
    const changes = diffLines(tab._qd.base.lines, cur.lines, { aNoEol: tab._qd.base.noEol, bNoEol: cur.noEol });
    tab._qd.changes = changes;
    tab._qd.marks = quickDiffMarkers(changes, cur.lines.length);
    applyMarks(tab);
  }

  // ---- Merge conflicts (VS Code merge-conflict decorations + CodeLens) ------------------------

  function renderConflicts(tab) {
    const text = surface.getText();
    if (!text.includes('<<<<<<<')) {
      if (tab._conflicts?.length) {
        surface.setDecorations('merge-conflict', []);
        surface.setCodeLenses([]);
      }
      tab._conflicts = [];
      return;
    }
    const lines = text.split('\n');
    const blocks = findConflicts(lines);
    tab._conflicts = blocks;
    const decos = [];
    const lineDeco = (start, end, cls, ruler, after) => {
      if (start < 0 || end < start) return;
      decos.push({
        range: { startLineNumber: start + 1, startColumn: 1, endLineNumber: end + 1, endColumn: 1 },
        options: {
          description: 'merge-conflict',
          isWholeLine: true,
          className: cls,
          ...(ruler ? { overviewRuler: { color: ruler, position: 7 } } : {}),
          ...(after ? { afterContentClassName: after } : {}),
        },
      });
    };
    for (const b of blocks) {
      const curEnd = (b.base >= 0 ? b.base : b.mid) - 1;
      lineDeco(b.start, b.start, 'merge-current-header', null, 'merge-label-current');
      lineDeco(b.start + 1, curEnd, 'merge-current-content', 'rgba(64, 200, 174, 0.5)');
      if (b.base >= 0) {
        lineDeco(b.base, b.base, 'merge-common-header', null);
        lineDeco(b.base + 1, b.mid - 1, 'merge-common-content', null);
      }
      lineDeco(b.mid + 1, b.end - 1, 'merge-incoming-content', 'rgba(64, 166, 255, 0.5)');
      lineDeco(b.end, b.end, 'merge-incoming-header', null, 'merge-label-incoming');
    }
    surface.setDecorations('merge-conflict', decos);
    const lenses = [];
    blocks.forEach((b, i) => {
      const line = b.start + 1;
      const act = (which) => () => acceptConflict(activeFileTab(), i, which);
      lenses.push(
        { line, title: 'Accept Current Change', run: act('current') },
        { line, title: 'Accept Incoming Change', run: act('incoming') },
        { line, title: 'Accept Both Changes', run: act('both') },
        { line, title: 'Compare Changes', run: () => tab.relPath && openWorkingDiff(tab.workspace || state.workspace, tab.relPath, line) },
      );
    });
    surface.setCodeLenses(lenses);
  }

  function acceptConflict(tab, idx, which) {
    if (!tab) return;
    const text = surface.getText();
    const lines = text.split('\n');
    const b = findConflicts(lines)[idx];
    if (!b) return;
    const offs = lineStartOffsets(text);
    const start = offs[b.start];
    const end = b.end + 1 < offs.length ? offs[b.end + 1] : text.length;
    codeEditor.replaceActiveRange(tab, start, end, resolveConflictText(lines, b, which), { caret: start });
  }

  // ---- Blame hover card (GitLens) --------------------------------------------------------------

  function hideCard() {
    clearTimeout(hoverTimer);
    hoverTimer = null;
    card?.remove();
    card = null;
  }

  function fmtDate(sec) {
    if (!sec) return '';
    try {
      return new Date(sec * 1000).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  async function showCard(tab, anchorRect) {
    const entry = tab.blameLines?.[tab.cursorLine || 1];
    if (!entry?.hash) return;
    hideCard();
    const ws = tab.blameRepoRoot || tab.workspace || state.workspace;
    const relPath = tab.blameRepoRelPath || tab.relPath;
    const cacheKey = `${ws}:${entry.hash}`;
    card = document.createElement('div');
    card.className = 'sk-blame-card';
    card.setAttribute('role', 'tooltip');
    const render = (details) => {
      const msg = details?.message || entry.summary || '';
      card.innerHTML = `<div class="bc-head"><span class="bc-author">${esc(details?.author || entry.rawAuthor || entry.author)}</span><span class="bc-date" title="${esc(fmtDate(entry.authorTime))}">${esc(entry.relativeTime || '')}${entry.authorTime ? ` (${esc(fmtDate(entry.authorTime))})` : ''}</span></div>
        <div class="bc-msg">${esc(msg)}</div>
        <div class="bc-actions">
          <a data-bc="changes">Open Changes</a>
          <a data-bc="commit">Show Commit</a>
          <a data-bc="copy"><code>${esc(entry.hash)}</code> Copy SHA</a>
          <a data-bc="remote">Open on Remote</a>
        </div>`;
    };
    render(commitCache.get(cacheKey));
    document.body.appendChild(card);
    const w = card.offsetWidth;
    const left = Math.max(8, Math.min(anchorRect.left, window.innerWidth - w - 8));
    let top = anchorRect.bottom + 4;
    if (top + card.offsetHeight > window.innerHeight - 8) top = Math.max(8, anchorRect.top - card.offsetHeight - 4);
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
    card.onmouseleave = () => hideCard();
    card.onclick = (e) => {
      const a = e.target.closest('[data-bc]');
      if (!a) return;
      const kind = a.dataset.bc;
      const full = commitCache.get(cacheKey)?.hash || entry.hash;
      hideCard();
      if (kind === 'changes') openCommitFileDiff(ws, full, relPath);
      else if (kind === 'commit') openCommit(ws, full, entry.summary);
      else if (kind === 'copy') copyText(full, 'Copied commit SHA');
      else if (kind === 'remote') openRemote(ws, { target: 'commit', hash: full });
    };
    if (!commitCache.has(cacheKey)) {
      try {
        const details = await callTool('sidekick_git_info', { workspace: ws, kind: 'commit_details', hash: entry.hash });
        commitCache.set(cacheKey, details);
        if (card) render(details);
      } catch {
        // keep the summary
      }
    }
  }

  function bindSurface() {
    if (bound) return;
    bound = true;
    surface.onBlameHover((hit, ev) => {
      if (!getSettings().gitBlameHover) return;
      if (hit) {
        if (!card && !hoverTimer) {
          hoverTimer = setTimeout(() => {
            hoverTimer = null;
            const t = activeFileTab();
            if (t) showCard(t, hit.rect);
          }, 350);
        }
        return;
      }
      clearTimeout(hoverTimer);
      hoverTimer = null;
      if (card && !(ev?.relatedTarget && card.contains(ev.relatedTarget))) {
        const r = card.getBoundingClientRect();
        const inCard = ev && ev.clientX >= r.left - 4 && ev.clientX <= r.right + 4 && ev.clientY >= r.top - 8 && ev.clientY <= r.bottom + 4;
        if (!inCard) hideCard();
      }
    });
    // Click on a dirty-diff bar opens the change (VS Code opens its peek view there)
    surface.onGutterMouseDown(({ tab, line, offsetX, event }) => {
      if (!tab?._qd?.marks?.size || offsetX < 0 || offsetX > 16) return;
      if (event?.target?.closest?.('.codicon-folding-expanded, .codicon-folding-collapsed')) return;
      const marks = tab._qd.marks;
      const has = marks.has(line - 1) || marks.get(line) === 'del-above';
      if (!has) return;
      event?.preventDefault?.();
      openWorkingDiff(tab.workspace || state.workspace, tab.relPath, line);
    });
  }

  // ---- Hooks ------------------------------------------------------------------------------------

  function decorate(tab, _surface, { full }) {
    if (tab.kind !== 'file') return;
    bindSurface();
    if (full) applyMarks(tab);
    renderConflicts(tab);
    clearTimeout(recomputeTimer);
    recomputeTimer = setTimeout(() => recompute(tab), full ? 30 : 250);
  }

  /** ⌥F5 / ⇧⌥F5: next / previous change in the editor (wraps around). */
  function navigateChange(dir) {
    const tab = activeFileTab();
    const changes = tab?._qd?.changes;
    if (!tab || !changes?.length) return false;
    const line = (tab.cursorLine || 1) - 1;
    const cur = changeAtLine(changes, line);
    let idx;
    if (dir > 0) {
      idx = changes.findIndex((c, i) => i !== cur && c.bStart > line);
      if (idx < 0) idx = 0;
    } else {
      idx = -1;
      for (let i = changes.length - 1; i >= 0; i--) {
        if (i !== cur && changes[i].bStart < line) {
          idx = i;
          break;
        }
      }
      if (idx < 0) idx = changes.length - 1;
    }
    const target = changes[idx];
    codeEditor.revealRange(tab, { line: Math.max(1, target.bStart + 1), col: 0, len: 0 });
    return true;
  }

  /** Forget the cached base so the bars follow stage / commit / discard. */
  function invalidate(ws) {
    for (const t of state.tabs) if (t._qd && (!ws || t.workspace === ws)) t._qd.key = '__stale__';
    const tab = activeFileTab();
    if (tab) recompute(tab);
  }

  return { decorate, navigateChange, invalidate, hideCard };
}
