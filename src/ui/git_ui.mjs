// Source Control extras for the sidebar (kept out of app.mjs): local commit message generation
// (plus pick-up of a message the user asked the agent for in chat), commit warnings, commit message history, graph paging +
// commit file lists, graph / change context menus, stash & branch pickers, Open on Remote, and the
// GitLens-style blame hover.

import { esc } from '../highlight.mjs';

const COMMIT_HISTORY_KEY = 'sidekick:commitHistory';
const MAX_COMMIT_HISTORY = 30;

export function loadCommitHistory(storage) {
  try {
    // Reading globalThis.localStorage throws in a sandboxed srcdoc iframe, so it must happen inside try
    const store = storage === undefined ? globalThis.localStorage : storage;
    const v = JSON.parse(store?.getItem(COMMIT_HISTORY_KEY) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(-MAX_COMMIT_HISTORY) : [];
  } catch {
    return [];
  }
}

export function pushCommitHistory(list, message) {
  const m = String(message || '').trim();
  if (!m) return list;
  return [...list.filter((x) => x !== m), m].slice(-MAX_COMMIT_HISTORY);
}

/** VS Code-style input validation: warn when the subject line is longer than 72 characters. */
export function commitLengthHint(message) {
  const first = String(message || '').split('\n')[0];
  if (first.length > 72) return `${first.length - 72} characters over 72 in the subject line`;
  return '';
}

/**
 * Lanes for the commit graph (like VS Code's SCM graph): each commit gets a column; parents continue
 * in the same column when possible. Returns per-row { col, lanesBefore, lanesAfter, mergeCols } for SVG.
 */
export function computeGraphLanes(commits) {
  let lanes = []; // hash expected in each column
  const rows = [];
  for (const c of commits) {
    let col = lanes.indexOf(c.hash);
    if (col === -1) {
      col = lanes.indexOf(null);
      if (col === -1) col = lanes.length;
      lanes[col] = c.hash;
    }
    const before = lanes.slice();
    // Other columns that were also waiting for this commit merge into it
    const joinCols = [];
    for (let i = 0; i < lanes.length; i++) if (i !== col && lanes[i] === c.hash) joinCols.push(i);
    for (const i of joinCols) lanes[i] = null;
    const [first, ...rest] = c.parents;
    lanes[col] = first || null;
    const forkCols = [];
    for (const p of rest) {
      let pc = lanes.indexOf(p);
      if (pc === -1) {
        pc = lanes.indexOf(null);
        if (pc === -1) pc = lanes.length;
        lanes[pc] = p;
      }
      forkCols.push(pc);
    }
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    rows.push({ col, before, after: lanes.slice(), joinCols, forkCols });
  }
  return rows;
}

const LANE_COLORS = ['#0085d9', '#d9008f', '#00d90a', '#d98500', '#a300d9', '#ff0000', '#00d9cc', '#e138e8'];

export function graphRowSvg(row, { rowH = 22, laneW = 11, isHead = false, outgoing = false } = {}) {
  const width = Math.max(row.before.length, row.after.length, row.col + 1) * laneW + 4;
  const x = (i) => i * laneW + laneW / 2 + 2;
  const mid = rowH / 2;
  const parts = [];
  // Lines entering from above
  row.before.forEach((h, i) => {
    if (!h) return;
    const color = LANE_COLORS[i % LANE_COLORS.length];
    if (i === row.col || row.joinCols.includes(i)) parts.push(`<path d="M${x(i)} 0 C ${x(i)} ${mid / 2}, ${x(row.col)} ${mid / 2}, ${x(row.col)} ${mid}" stroke="${color}"/>`);
    else if (row.after[i]) parts.push(`<path d="M${x(i)} 0 V ${rowH}" stroke="${color}"/>`);
  });
  // Lines leaving downwards
  row.after.forEach((h, i) => {
    if (!h) return;
    const color = LANE_COLORS[i % LANE_COLORS.length];
    if (i === row.col) parts.push(`<path d="M${x(i)} ${mid} V ${rowH}" stroke="${color}"/>`);
    else if (row.forkCols.includes(i)) parts.push(`<path d="M${x(row.col)} ${mid} C ${x(row.col)} ${mid + mid / 2}, ${x(i)} ${mid + mid / 2}, ${x(i)} ${rowH}" stroke="${color}"/>`);
    else if (!row.before[i]) parts.push(`<path d="M${x(i)} ${mid} V ${rowH}" stroke="${color}"/>`);
  });
  const color = LANE_COLORS[row.col % LANE_COLORS.length];
  const dot = isHead
    ? `<circle cx="${x(row.col)}" cy="${mid}" r="4" fill="var(--sk-bg)" stroke="${color}" stroke-width="2"/>`
    : outgoing
      ? `<circle cx="${x(row.col)}" cy="${mid}" r="3.5" fill="var(--sk-bg)" stroke="${color}" stroke-width="1.6"/>`
      : `<circle cx="${x(row.col)}" cy="${mid}" r="3.5" fill="${color}"/>`;
  return `<svg class="scm-graph-svg" width="${width}" height="${rowH}" viewBox="0 0 ${width} ${rowH}" fill="none" stroke-width="1.6" aria-hidden="true">${parts.join('')}${dot}</svg>`;
}

/** Autolinks in commit messages: GitLab/GitHub issue (#12) and merge request (!34) references. */
export function autolinkCommitMessage(escapedText, webBase) {
  if (!webBase || !/^https?:\/\//i.test(String(webBase))) return escapedText;
  const safeBase = esc(String(webBase).replace(/\/+$/, ''));
  return escapedText
    .replace(/(^|[\s(])#(\d{1,7})\b/g, (m, pre, n) => `${pre}<a href="#" data-open-url="${safeBase}/-/issues/${n}">#${n}</a>`)
    .replace(/(^|[\s(])!(\d{1,7})\b/g, (m, pre, n) => `${pre}<a href="#" data-open-url="${safeBase}/-/merge_requests/${n}">!${n}</a>`);
}

export function createGitUi(deps) {
  const { state, app, callTool, showToast, esc, renderGitBody, getSettings, openContextMenu, copyText, openExternalUrl } = deps;

  state.commitHints ||= new Map(); // ws -> { warnings, suggestSplit, agentReady?: string }
  const history = { list: loadCommitHistory(), pos: new Map() };

  function rerender() {
    if (state.activeView === 'git') renderGitBody(document.getElementById('sidebarBody'));
  }

  function focusCommitBox(ws) {
    const ta = document.querySelector(`.scm-msg-input[data-scm-ws="${CSS.escape(ws)}"]`);
    if (ta) {
      deps.autoGrowTextarea?.(ta);
      ta.focus();
      ta.selectionStart = ta.selectionEnd = ta.value.length;
    }
  }

  // ✨ again on an unchanged suggestion shows the next one (no new git work)
  state.commitSuggestions ||= new Map(); // ws -> { list, idx }

  async function generateCommitMessage(ws) {
    if (state.generatingCommitWs.has(ws)) return;
    const current = (state.commitMessages.get(ws) || '').trim();
    const prev = state.commitSuggestions.get(ws);
    if (prev && prev.list.length > 1 && current === prev.list[prev.idx].trim()) {
      prev.idx = (prev.idx + 1) % prev.list.length;
      state.commitMessages.set(ws, prev.list[prev.idx]);
      rerender();
      focusCommitBox(ws);
      return;
    }
    // A typed "fix(api): " keeps that type and scope
    const typed = current.split('\n')[0].match(/^[a-z]+(\([^)]*\))?!?:\s*$/i)?.[0] || '';
    state.generatingCommitWs.add(ws);
    rerender();
    try {
      const res = await callTool('sidekick_git_generate_commit_msg', { workspace: ws, ...(typed ? { prefix: typed } : {}) });
      if (res?.message) {
        state.commitMessages.set(ws, res.message);
        state.commitSuggestions.set(ws, { list: [res.message, ...(res.alternatives || [])], idx: 0 });
        state.commitHints.set(ws, { warnings: res.warnings || [], suggestSplit: Boolean(res.suggestSplit) });
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      state.generatingCommitWs.delete(ws);
      rerender();
      focusCommitBox(ws);
    }
  }

  /**
   * A message the user asked the agent for in chat (sidekick_set_commit_message). Checked only when
   * the pointer comes back to Sidekick, so nothing polls in the background.
   */
  let lastPendingCheck = 0;
  async function checkPending() {
    if (state.activeView !== 'git' || Date.now() - lastPendingCheck < 1500) return;
    lastPendingCheck = Date.now();
    const repos = (deps.getRepoRoots?.() || []).filter((r) => r.git?.totalChanges > 0);
    for (const r of repos) {
      let res = null;
      try {
        res = await callTool('sidekick_git_generate_commit_msg', { workspace: r.workspace, mode: 'pending' });
      } catch {
        continue;
      }
      const msg = res?.pending?.message;
      const plan = res?.pendingPlan?.plan;
      if (!msg && !plan) continue;
      if (msg) {
        const current = (state.commitMessages.get(r.workspace) || '').trim();
        const hints = state.commitHints.get(r.workspace) || { warnings: [], suggestSplit: false };
        if (!current) {
          state.commitMessages.set(r.workspace, msg);
          showToast('Commit message from the agent filled in');
        } else if (current !== msg.trim()) {
          state.commitHints.set(r.workspace, { ...hints, agentReady: msg });
        }
      }
      if (plan?.groups?.length) {
        if (!state.commitPlan) {
          deps.applyCommitPlan?.(r.workspace, plan);
        } else {
          const hints = state.commitHints.get(r.workspace) || { warnings: [], suggestSplit: false };
          state.commitHints.set(r.workspace, { ...hints, agentPlanReady: plan });
        }
      }
      rerender();
    }
  }

  function renderCommitHints(ws) {
    const hints = state.commitHints.get(ws);
    const lines = [];
    if (hints?.agentReady) {
      lines.push(`<div class="scm-hint"><span>The agent wrote a message.</span><a href="#" data-scm-hint="use-agent" data-ws="${esc(ws)}">Use it</a><a href="#" data-scm-hint="dismiss-agent" data-ws="${esc(ws)}">Dismiss</a></div>`);
    }
    if (hints?.agentPlanReady) {
      lines.push(`<div class="scm-hint"><span>The agent prepared a split commit plan (${hints.agentPlanReady.groups.length} groups).</span><a href="#" data-scm-hint="use-agent-plan" data-ws="${esc(ws)}">Load it</a><a href="#" data-scm-hint="dismiss-agent-plan" data-ws="${esc(ws)}">Dismiss</a></div>`);
    }
    for (const w of hints?.warnings || []) {
      lines.push(`<div class="scm-hint scm-hint-warn" title="${esc(w.files.join('\n'))}"><span class="codicon codicon-warning" aria-hidden="true"></span><span>${esc(w.text)}</span>${w.kind !== 'large' ? `<a href="#" data-scm-hint="unstage-warn" data-ws="${esc(ws)}" data-files="${esc(JSON.stringify(w.files))}">Exclude</a>` : ''}</div>`);
    }
    if (hints?.suggestSplit) {
      lines.push(`<div class="scm-hint"><span class="codicon codicon-lightbulb" aria-hidden="true"></span><span>Changes span many areas.</span><a href="#" data-scm-hint="split" data-ws="${esc(ws)}">Split &amp; Commit by Feature…</a></div>`);
    }
    const sug = state.commitSuggestions.get(ws);
    if (sug && sug.list.length > 1 && (state.commitMessages.get(ws) || '').trim() === sug.list[sug.idx].trim()) {
      lines.push(`<div class="scm-hint"><span class="codicon codicon-sparkle" aria-hidden="true"></span><span>Suggestion ${sug.idx + 1} of ${sug.list.length}</span><a href="#" data-scm-hint="next-suggestion" data-ws="${esc(ws)}">Next</a></div>`);
    }
    const len = commitLengthHint(state.commitMessages.get(ws));
    lines.push(`<div class="scm-hint scm-hint-len" data-len-hint="${esc(ws)}" ${len ? '' : 'hidden'}>${esc(len)}</div>`);
    return lines.length ? `<div class="scm-hints">${lines.join('')}</div>` : '';
  }

  async function onHintClick(a) {
    const ws = a.dataset.ws;
    const kind = a.dataset.scmHint;
    const hints = state.commitHints.get(ws) || { warnings: [], suggestSplit: false };
    if (kind === 'next-suggestion') return generateCommitMessage(ws);
    if (kind === 'use-agent') {
      state.commitMessages.set(ws, hints.agentReady);
      state.commitHints.set(ws, { ...hints, agentReady: null });
      rerender();
      return focusCommitBox(ws);
    }
    if (kind === 'dismiss-agent') {
      state.commitHints.set(ws, { ...hints, agentReady: null });
      return rerender();
    }
    if (kind === 'use-agent-plan') {
      const plan = hints.agentPlanReady;
      state.commitHints.set(ws, { ...hints, agentPlanReady: null });
      if (plan) deps.applyCommitPlan?.(ws, plan);
      return rerender();
    }
    if (kind === 'dismiss-agent-plan') {
      state.commitHints.set(ws, { ...hints, agentPlanReady: null });
      return rerender();
    }
    if (kind === 'split') {
      state.commitHints.set(ws, { ...hints, suggestSplit: false });
      return deps.openCommitSplitPlan(ws);
    }
    if (kind === 'unstage-warn') {
      let files = [];
      try {
        files = JSON.parse(a.dataset.files || '[]');
      } catch {
        files = [];
      }
      const g = deps.findGitRoot(ws)?.git;
      const staged = new Set((g?.staged || []).map((f) => f.relPath));
      const toUnstage = files.filter((f) => staged.has(f));
      state.commitHints.set(ws, { ...hints, warnings: hints.warnings.filter((w) => w.files !== files && JSON.stringify(w.files) !== a.dataset.files) });
      if (toUnstage.length) await deps.runGitAction(ws, { action: 'unstage', relPaths: toUnstage });
      else {
        showToast('Not staged — offering to ignore instead');
        openContextMenu(a, files.slice(0, 6).map((f) => ({ label: `Add ${f} to .gitignore`, onClick: () => gitOp(ws, 'add_to_gitignore', { relPath: f }) })));
      }
      return rerender();
    }
  }

  // ---- Commit input: history (↑/↓ like VS Code's SCM input) and subject length -----------------

  function commitInputKeydown(e, ta) {
    const ws = ta.dataset.scmWs;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
      history.pos.delete(ws);
      return false;
    }
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return false;
    const atTop = !ta.value.slice(0, ta.selectionStart).includes('\n');
    const atBottom = !ta.value.slice(ta.selectionEnd).includes('\n');
    const browsing = history.pos.has(ws);
    if (e.key === 'ArrowUp' && atTop && (browsing || !ta.value.trim())) {
      const pos = Math.max(0, (history.pos.get(ws) ?? history.list.length) - 1);
      if (!history.list.length) return false;
      history.pos.set(ws, pos);
      setCommitText(ta, history.list[pos]);
      e.preventDefault();
      return true;
    }
    if (e.key === 'ArrowDown' && atBottom && browsing) {
      const pos = (history.pos.get(ws) ?? history.list.length) + 1;
      if (pos >= history.list.length) {
        history.pos.delete(ws);
        setCommitText(ta, '');
      } else {
        history.pos.set(ws, pos);
        setCommitText(ta, history.list[pos]);
      }
      e.preventDefault();
      return true;
    }
    return false;
  }

  function setCommitText(ta, text) {
    ta.value = text;
    state.commitMessages.set(ta.dataset.scmWs, text);
    deps.autoGrowTextarea?.(ta);
    updateLengthHint(ta);
    ta.selectionStart = ta.selectionEnd = text.length;
    deps.onSessionChange?.();
  }

  function updateLengthHint(ta) {
    const el = document.querySelector(`[data-len-hint="${CSS.escape(ta.dataset.scmWs)}"]`);
    if (!el) return;
    const t = commitLengthHint(ta.value);
    el.hidden = !t;
    el.textContent = t;
  }

  function rememberCommit(ws, message) {
    history.list = pushCommitHistory(history.list, message);
    history.pos.delete(ws);
    state.commitHints.delete(ws);
    state.commitSuggestions.delete(ws);
    try {
      globalThis.localStorage?.setItem(COMMIT_HISTORY_KEY, JSON.stringify(history.list));
    } catch {
      // storage unavailable
    }
  }

  // ---- Git operations shared by the menus --------------------------------------------------------

  async function gitOp(ws, op, args = {}, { reloadLog = true } = {}) {
    return deps.runGitAction(ws, { action: 'op', op, opArgs: args }, { reloadLog });
  }

  async function openRemote(ws, args, { copy = false } = {}) {
    try {
      const res = await callTool('sidekick_git_info', { workspace: ws, kind: 'remote_url', ...args });
      if (!res?.url) throw new Error('No remote URL');
      if (copy) copyText(res.url, 'Copied remote URL');
      else openExternalUrl(res.url);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // ---- Changes list: multi-select (⌘/⇧-click) and context menu ---------------------------------

  state.scmSelection ||= new Set(); // `${ws}\u0000${group}\u0000${relPath}`
  let anchorKey = null;
  const selKey = (ws, group, rel) => `${ws}\u0000${group}\u0000${rel}`;
  const groupOf = (row) => (row.dataset.staged === '1' ? 'staged' : row.dataset.group || 'unstaged');

  function itemsInGroup(ws, group) {
    const g = deps.findGitRoot(ws)?.git;
    if (!g) return [];
    return group === 'staged' ? g.staged : group === 'merged' ? g.merged : g.unstaged;
  }

  /** Returns true when the click only changed the selection (no diff should open). */
  function handleRowClick(e, row) {
    const ws = row.dataset.gitWs;
    const group = groupOf(row);
    const key = selKey(ws, group, row.dataset.gitRel);
    const mod = e.metaKey || e.ctrlKey;
    if (mod) {
      if (state.scmSelection.has(key)) state.scmSelection.delete(key);
      else state.scmSelection.add(key);
      anchorKey = key;
      paintSelection();
      return true;
    }
    if (e.shiftKey && anchorKey) {
      const [aws, agroup, arel] = anchorKey.split('\u0000');
      if (aws === ws && agroup === group) {
        const list = itemsInGroup(ws, group).map((f) => f.relPath);
        const i1 = list.indexOf(arel);
        const i2 = list.indexOf(row.dataset.gitRel);
        if (i1 >= 0 && i2 >= 0) {
          state.scmSelection.clear();
          for (let i = Math.min(i1, i2); i <= Math.max(i1, i2); i++) state.scmSelection.add(selKey(ws, group, list[i]));
          paintSelection();
          return true;
        }
      }
    }
    state.scmSelection.clear();
    state.scmSelection.add(key);
    anchorKey = key;
    paintSelection();
    return false;
  }

  function paintSelection() {
    for (const el of document.querySelectorAll('#gitList .tree-row[data-git-rel]')) {
      el.classList.toggle('scm-selected', state.scmSelection.size > 1 && state.scmSelection.has(selKey(el.dataset.gitWs, groupOf(el), el.dataset.gitRel)));
    }
  }

  /** Items an action applies to: the multi-selection when the row is part of it, else just the row. */
  function targetsFor(ws, group, relPath) {
    const key = selKey(ws, group, relPath);
    const list = itemsInGroup(ws, group);
    if (state.scmSelection.size > 1 && state.scmSelection.has(key)) {
      return list.filter((f) => state.scmSelection.has(selKey(ws, group, f.relPath)));
    }
    const one = list.find((f) => f.relPath === relPath);
    return one ? [one] : [];
  }

  function changesContextMenu(e, row) {
    e.preventDefault();
    const ws = row.dataset.gitWs;
    const group = groupOf(row);
    const rel = row.dataset.gitRel;
    if (!state.scmSelection.has(selKey(ws, group, rel))) {
      state.scmSelection.clear();
      state.scmSelection.add(selKey(ws, group, rel));
      anchorKey = selKey(ws, group, rel);
      paintSelection();
    }
    const items = targetsFor(ws, group, rel);
    if (!items.length) return;
    const n = items.length;
    const many = n > 1 ? ` (${n})` : '';
    const paths = items.map((f) => f.relPath);
    const first = items[0];
    const menu = [
      { label: 'Open Changes', onClick: () => deps.openDiffTab(first, group === 'staged', ws) },
      { label: 'Open File', onClick: () => deps.openFileTab(first.relPath, null, ws) },
      { sep: true },
    ];
    if (group === 'staged') menu.push({ label: `Unstage Changes${many}`, onClick: () => deps.runGitAction(ws, { action: 'unstage', relPaths: paths }) });
    else {
      menu.push({ label: `Stage Changes${many}`, onClick: () => deps.runGitAction(ws, { action: 'stage', relPaths: paths }) });
      if (group === 'unstaged') {
        menu.push({
          label: `Discard Changes${many}…`,
          danger: true,
          onClick: () => deps.confirmDiscard(ws, items),
        });
      }
    }
    menu.push(
      { sep: true },
      { label: 'Copy Path', onClick: () => copyText(paths.map((p) => `${ws}/${p}`).join('\n'), 'Copied path') },
      { label: 'Copy Relative Path', onClick: () => copyText(paths.join('\n'), 'Copied relative path') },
      { label: 'Reveal in Explorer View', onClick: () => deps.revealInExplorer(ws, first.relPath) },
    );
    if (first.untracked) menu.push({ sep: true }, { label: `Add to .gitignore${many}`, onClick: async () => {
      for (const p of paths) await gitOp(ws, 'add_to_gitignore', { relPath: p }, { reloadLog: false });
    } });
    else menu.push({ sep: true }, { label: 'Open on Remote', onClick: () => openRemote(ws, { target: 'file', relPath: first.relPath }) });
    openContextMenu(e, menu);
  }

  // ---- Graph: lanes, paging, search, inline commit files, context menu -------------------------

  state.gitGraphExpanded ||= null; // { ws, hash, data, loading }

  async function loadLog(ws, { force = false, more = false, search = null } = {}) {
    const cur = state.gitLogByWs.get(ws);
    if (cur?.loading) return;
    if (cur?.loaded && !force && !more && search === null) return;
    const q = search !== null ? search : cur?.search || '';
    const skip = more ? cur?.commits?.length || 0 : 0;
    state.gitLogByWs.set(ws, { ...(cur || {}), loading: true, loaded: Boolean(cur?.loaded), commits: more ? cur?.commits || [] : cur?.commits || [], search: q });
    if (!more) rerender();
    try {
      const res = await callTool('sidekick_git_info', { workspace: ws, kind: 'log_page', skip, limit: 60, search: q });
      const commits = more ? [...(cur?.commits || []), ...res.commits] : res.commits;
      state.gitLogByWs.set(ws, { loading: false, loaded: true, commits, hasMore: res.hasMore, outgoing: new Set(res.outgoing || []), search: q });
    } catch (err) {
      state.gitLogByWs.set(ws, { loading: false, loaded: true, commits: cur?.commits || [], hasMore: false, outgoing: new Set(), search: q, error: err.message });
    }
    rerender();
  }

  function refBadges(refs) {
    return refs
      .slice(0, 3)
      .map((r) => {
        const label = r.replace(/^HEAD -> /, '').replace(/^tag: /, '');
        const kind = r.startsWith('tag: ') ? 'tag' : r.includes('/') && !r.startsWith('HEAD') ? 'remote' : 'local';
        const icon = kind === 'tag' ? 'tag' : kind === 'remote' ? 'cloud' : 'git-branch';
        return `<span class="scm-ref-badge ref-${kind}" title="${esc(r)}"><span class="codicon codicon-${icon}" aria-hidden="true"></span><span class="scm-ref-label">${esc(label)}</span></span>`;
      })
      .join('');
  }

  function renderGraph(ws, { fileIconSvg }) {
    const log = state.gitLogByWs.get(ws);
    const search = `<div class="scm-graph-search"><input type="search" id="gitGraphSearch" placeholder="Search commits (message, @author or SHA)" aria-label="Search commits" value="${esc(log?.search || '')}" spellcheck="false" autocomplete="off"></div>`;
    if (!log || (log.loading && !log.commits?.length)) {
      if (!log) queueMicrotask(() => loadLog(ws));
      return `${search}<div class="sidebar-empty">Loading commit history…</div>`;
    }
    if (!log.commits.length) return `${search}<div class="sidebar-empty">${log.search ? 'No matching commits.' : log.error ? esc(log.error) : 'No commits yet.'}</div>`;
    const lanes = log.search ? null : computeGraphLanes(log.commits);
    const exp = state.gitGraphExpanded;
    const rows = log.commits.map((c, idx) => {
      const isHead = c.refs?.some((r) => r.startsWith('HEAD'));
      const outgoing = log.outgoing?.has(c.hash);
      const svg = lanes ? graphRowSvg(lanes[idx], { rowH: 26, isHead, outgoing }) : '<span class="scm-graph-rail"><span class="scm-graph-dot"></span></span>';
      const expanded = exp && exp.ws === ws && exp.hash === c.hash;
      let filesHtml = '';
      if (expanded) {
        if (exp.loading || !exp.data) filesHtml = '<div class="scm-commit-meta">Loading…</div>';
        else {
          const d = exp.data;
          const stat = d.stat ? ` · +${d.stat.add} −${d.stat.del}` : '';
          const body = d.message.split('\n').slice(1).join('\n').trim();
          filesHtml = `<div class="scm-commit-files">
            <div class="scm-commit-meta">${esc(d.author)} · ${esc(d.relativeDate)} · ${d.files.length} file${d.files.length === 1 ? '' : 's'}${stat}${body ? `\n${autolinkCommitMessage(esc(body), state.gitWebBase?.get(ws))}` : ''}</div>
            ${d.files
              .map((f) => {
                const ext = f.name.includes('.') ? `.${f.name.split('.').pop().toLowerCase()}` : '';
                return `<div class="tree-row git-${esc(f.code)}" role="button" tabindex="0" data-graph-file="${esc(f.relPath)}" data-graph-old="${esc(f.oldRelPath || '')}" data-graph-hash="${esc(d.hash)}" data-graph-ws="${esc(ws)}" style="padding-left:32px" title="${esc(f.oldRelPath ? `${f.oldRelPath} → ${f.relPath}` : f.relPath)}"><span class="tree-icon">${fileIconSvg(f.name, ext)}</span><span class="tree-name">${esc(f.name)}</span>${f.dir ? `<span class="tree-dir-hint">${esc(f.dir)}</span>` : ''}<span class="git-code git-${esc(f.code)}">${esc(f.code)}</span></div>`;
              })
              .join('')}
          </div>`;
        }
      }
      const title = `${c.shortHash} · ${c.subject}\n${c.author} · ${c.relativeDate}${outgoing ? '\nOutgoing (not pushed yet)' : ''}`;
      return `<div class="scm-graph-row${expanded ? ' expanded' : ''}${outgoing ? ' outgoing' : ''}" role="button" tabindex="0" data-graph-idx="${idx}" data-graph-ws="${esc(ws)}" title="${esc(title)}">${svg}<span class="scm-graph-subject">${esc(c.subject)}</span>${refBadges(c.refs || [])}<span class="scm-graph-meta">${esc(c.author.split(' ')[0])}</span></div>${filesHtml}`;
    });
    const more = log.hasMore ? `<button type="button" class="scm-graph-more" data-graph-more="${esc(ws)}">${log.loading ? 'Loading…' : 'Load More Commits'}</button>` : '';
    return `${search}<div class="scm-graph-list scroller">${rows.join('')}${more}</div>`;
  }

  function bindGraph(container) {
    const input = container.querySelector('#gitGraphSearch');
    if (!input) return;
    input.onclick = (e) => e.stopPropagation();
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' || (e.key === 'Escape' && input.value)) {
        if (e.key === 'Escape') input.value = '';
        e.preventDefault();
        loadLog(state.gitGraphWs, { search: input.value.trim() });
      }
    };
    input.onsearch = () => {
      if (!input.value) loadLog(state.gitGraphWs, { search: '' });
    };
  }

  async function toggleCommit(ws, commit) {
    const exp = state.gitGraphExpanded;
    if (exp && exp.ws === ws && exp.hash === commit.hash) {
      state.gitGraphExpanded = null;
      return rerender();
    }
    state.gitGraphExpanded = { ws, hash: commit.hash, data: null, loading: true };
    rerender();
    if (!state.gitWebBase?.has(ws)) loadWebBase(ws);
    try {
      const data = await callTool('sidekick_git_info', { workspace: ws, kind: 'commit_files', hash: commit.hash });
      if (state.gitGraphExpanded?.hash === commit.hash) state.gitGraphExpanded = { ws, hash: commit.hash, data, loading: false };
    } catch (err) {
      showToast(err.message, 'error');
      state.gitGraphExpanded = null;
    }
    rerender();
  }

  async function loadWebBase(ws) {
    state.gitWebBase ||= new Map();
    state.gitWebBase.set(ws, null);
    try {
      const res = await callTool('sidekick_git_info', { workspace: ws, kind: 'remote_url', target: 'repo' });
      state.gitWebBase.set(ws, res?.provider === 'gitlab' || res?.provider === 'github' ? res.url : null);
    } catch {
      state.gitWebBase.set(ws, null);
    }
  }

  /** Returns true when the click was a graph click. */
  function onGraphClick(e) {
    const link = e.target.closest('[data-open-url]');
    if (link) {
      e.preventDefault();
      e.stopPropagation();
      openExternalUrl(link.dataset.openUrl);
      return true;
    }
    const more = e.target.closest('[data-graph-more]');
    if (more) {
      loadLog(more.dataset.graphMore, { more: true });
      return true;
    }
    const file = e.target.closest('[data-graph-file]');
    if (file) {
      deps.openCommitFileDiffTab(file.dataset.graphWs, file.dataset.graphHash, file.dataset.graphFile, { oldRelPath: file.dataset.graphOld });
      return true;
    }
    const row = e.target.closest('[data-graph-idx]');
    if (row) {
      const ws = row.dataset.graphWs;
      const commit = state.gitLogByWs.get(ws)?.commits?.[Number(row.dataset.graphIdx)];
      if (commit) toggleCommit(ws, commit);
      return true;
    }
    return false;
  }

  function onGraphContextMenu(e) {
    const row = e.target.closest('[data-graph-idx]');
    if (!row) return false;
    e.preventDefault();
    const ws = row.dataset.graphWs;
    const c = state.gitLogByWs.get(ws)?.commits?.[Number(row.dataset.graphIdx)];
    if (!c) return true;
    const short = c.shortHash;
    openContextMenu(e, [
      { label: 'Open Commit', onClick: () => deps.openCommitDiffTab(c, ws) },
      { label: 'Open on Remote', onClick: () => openRemote(ws, { target: 'commit', hash: c.hash }) },
      { sep: true },
      { label: 'Checkout (Detached)', onClick: () => gitOp(ws, 'checkout_commit', { hash: c.hash }) },
      {
        label: 'Create Branch from Here…',
        onClick: () => deps.promptText({ title: `New branch at ${short}`, placeholder: 'Branch name' }, (name) => gitOp(ws, 'create_branch_at', { branch: name, hash: c.hash })),
      },
      {
        label: 'Create Tag…',
        onClick: () => deps.promptText({ title: `New tag at ${short}`, placeholder: 'Tag name' }, (name) => gitOp(ws, 'create_tag', { tag: name, hash: c.hash })),
      },
      { sep: true },
      { label: 'Cherry Pick', onClick: () => gitOp(ws, 'cherry_pick', { hash: c.hash }) },
      { label: 'Revert Commit', onClick: () => gitOp(ws, 'revert_commit', { hash: c.hash }) },
      { sep: true },
      { label: 'Copy Commit ID', onClick: () => copyText(c.hash, 'Copied commit ID') },
      { label: 'Copy Commit Message', onClick: () => copyText(c.subject, 'Copied commit message') },
    ]);
    return true;
  }

  // ---- Stashes & branches (from the "…" menu, shown in the palette) ------------------------------

  async function pickStash(ws) {
    let list;
    try {
      list = (await callTool('sidekick_git_info', { workspace: ws, kind: 'stashes' })).stashes;
    } catch (err) {
      return showToast(err.message, 'error');
    }
    if (!list.length) return showToast('There are no stashes in the repository');
    deps.pickFromList({ placeholder: 'Pick a stash', items: list.map((st) => ({ label: st.subject, description: `${st.ref} · ${st.when}`, value: st })) }, (st) =>
      deps.pickFromList(
        {
          placeholder: `${st.ref}: ${st.subject}`,
          items: [
            { label: 'Apply Stash', description: 'keep it in the list', value: 'stash_apply' },
            { label: 'Pop Stash', description: 'apply and remove', value: 'stash_pop' },
            { label: 'Drop Stash', description: 'delete without applying', value: 'stash_drop' },
          ],
        },
        (op) => gitOp(ws, op, { index: st.index }, { reloadLog: false }),
      ),
    );
  }

  async function pickBranch(ws, purpose) {
    let b;
    try {
      b = await callTool('sidekick_git_info', { workspace: ws, kind: 'branches' });
    } catch (err) {
      return showToast(err.message, 'error');
    }
    const current = (b.local || []).find((x) => x.current)?.name;
    const pool = purpose === 'delete' ? (b.local || []).filter((x) => !x.current) : [...(b.local || []).filter((x) => !x.current), ...(b.remote || [])];
    if (!pool.length) return showToast('No other branches');
    const titles = { merge: `Merge into ${current}`, rebase: `Rebase ${current} onto`, delete: 'Delete branch' };
    deps.pickFromList({ placeholder: `${titles[purpose]}…`, items: pool.map((x) => ({ label: x.name, description: x.isRemote ? 'remote' : '', value: x.name })) }, (name) => {
      if (purpose === 'merge') gitOp(ws, 'merge_branch', { branch: name });
      else if (purpose === 'rebase') gitOp(ws, 'rebase_branch', { branch: name });
      else gitOp(ws, 'delete_branch', { branch: name });
    });
  }

  function renameBranch(ws) {
    const g = deps.findGitRoot(ws)?.git;
    deps.promptText({ title: `Rename branch ${g?.branch || ''}`, placeholder: 'New branch name', value: g?.branch || '' }, (name) => gitOp(ws, 'rename_branch', { newName: name }));
  }

  function stashWithMessage(ws, { includeUntracked = true } = {}) {
    deps.promptText({ title: 'Stash message (optional)', placeholder: 'Message', allowEmpty: true }, (msg) => gitOp(ws, 'stash_save', { message: msg, includeUntracked }, { reloadLog: false }));
  }

  return {
    handleRowClick,
    targetsFor,
    changesContextMenu,
    loadLog,
    renderGraph,
    bindGraph,
    onGraphClick,
    onGraphContextMenu,
    pickStash,
    pickBranch,
    renameBranch,
    stashWithMessage,
    generateCommitMessage,
    checkPending,
    renderCommitHints,
    onHintClick,
    commitInputKeydown,
    updateLengthHint,
    rememberCommit,
    gitOp,
    openRemote,
  };
}
