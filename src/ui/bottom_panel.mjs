/**
 * Bottom panel views: Terminal | Problems | Output, like VS Code / Antigravity IDE's panel.
 *
 * The Terminal drawer keeps owning the terminal. This module only adds two light, read-only views
 * next to it and switches which one the drawer shows (`data-panel` on #terminalDrawer):
 *  - Problems: the syntax problems the Explorer already computes for open / changed files.
 *  - Output:   the notifications (toasts) of this session, with their full text.
 * No timers or polling: both views re-render only when their data changes and only while visible.
 */
import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';

export const PANELS = ['terminal', 'problems', 'output'];
const PANEL_LABELS = { terminal: 'Terminal', problems: 'Problems', output: 'Output' };

const pad2 = (n) => String(n).padStart(2, '0');

export function formatClock(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function splitRel(rel) {
  const i = rel.lastIndexOf('/');
  return i === -1 ? { name: rel, dir: '' } : { name: rel.slice(i + 1), dir: rel.slice(0, i) };
}

/** Groups the Explorer's problems per file: [{ key, ws, rel, name, dir, items, errors, warnings }] sorted by path. */
export function summarizeProblems(files, getWsLabel = () => '') {
  const groups = [];
  let errors = 0;
  let warnings = 0;
  for (const f of files || []) {
    const items = (Array.isArray(f.items) ? f.items : [])
      .map((p) => ({
        severity: p.severity === 'warning' || p.severity === 'info' ? p.severity : 'error',
        message: String(p.message ?? ''),
        line: Number(p.line) > 0 ? Number(p.line) : 1,
        col: Number(p.col) > 0 ? Number(p.col) : 1,
      }))
      .sort((a, b) => a.line - b.line || a.col - b.col);
    if (items.length === 0) continue;
    const e = items.filter((p) => p.severity === 'error').length;
    const w = items.filter((p) => p.severity === 'warning').length;
    errors += e;
    warnings += w;
    const { name, dir } = splitRel(String(f.rel || ''));
    groups.push({ key: `${f.ws}::${f.rel}`, ws: f.ws, rel: f.rel, name, dir, wsLabel: getWsLabel(f.ws) || '', items, errors: e, warnings: w });
  }
  groups.sort((a, b) => a.wsLabel.localeCompare(b.wsLabel) || a.rel.localeCompare(b.rel));
  return { groups, errors, warnings, total: errors + warnings };
}

function emptyHtml(text) {
  return `<div class="panel-empty">${esc(text)}</div>`;
}

export function renderProblemsHtml({ summary, enabled = true, collapsed = new Set(), fileIcon = null }) {
  if (!enabled) {
    return emptyHtml('Problem checking is turned off. Turn on "Problem Decorations" in Settings to see problems here.');
  }
  if (summary.groups.length === 0) {
    return emptyHtml('No problems have been detected in the open or changed files.');
  }
  const multiWs = new Set(summary.groups.map((g) => g.ws)).size > 1;
  return summary.groups
    .map((g) => {
      const isCollapsed = collapsed.has(g.key);
      const hint = [multiWs ? g.wsLabel : '', g.dir].filter(Boolean).join(' · ');
      const head = `<div class="panel-row problem-file" role="button" tabindex="0" aria-expanded="${isCollapsed ? 'false' : 'true'}" data-problem-group="${esc(g.key)}">${ci(isCollapsed ? 'chevron-right' : 'chevron-down', 'panel-chevron')}<span class="problem-file-icon">${fileIcon ? fileIcon(g.name) : ''}</span><span class="problem-file-name">${esc(g.name)}</span>${hint ? `<span class="problem-file-dir">${esc(hint)}</span>` : ''}<span class="panel-count">${g.items.length}</span></div>`;
      if (isCollapsed) return head;
      const rows = g.items
        .map(
          (p) =>
            `<div class="panel-row problem-row problem-${esc(p.severity)}" role="button" tabindex="0" data-problem-ws="${esc(g.ws)}" data-problem-rel="${esc(g.rel)}" data-problem-line="${p.line}" title="${esc(p.message)}">${ci(p.severity === 'warning' ? 'warning' : p.severity === 'info' ? 'info' : 'error', 'problem-icon')}<span class="problem-msg">${esc(p.message)}</span><span class="problem-loc">[Ln ${p.line}, Col ${p.col}]</span></div>`,
        )
        .join('');
      return head + rows;
    })
    .join('');
}

export function renderOutputHtml({ entries, filter = 'all' }) {
  if (entries.length === 0) {
    if (filter === 'error') return emptyHtml('No errors.');
    if (filter === 'warning') return emptyHtml('No warnings.');
    return emptyHtml('No output yet. Notifications and errors from Sidekick appear here with their full text.');
  }
  return entries
    .map((e) => {
      const icon = e.type === 'success' ? 'check' : e.type;
      return `<div class="panel-row output-row output-${esc(e.type)}" role="listitem"><span class="output-time">${formatClock(e.at)}</span>${ci(icon, 'output-icon')}<span class="output-text">${esc(e.text)}</span>${e.count > 1 ? `<span class="panel-count" title="Repeated ${e.count} times">${e.count}</span>` : ''}</div>`;
    })
    .join('');
}

/** Re-renders a scrollable list without moving it: stays pinned to the bottom only if it was already there. */
function setListHtml(list, html, { stickBottom = false, forceBottom = false } = {}) {
  if (!list) return;
  const prevTop = list.scrollTop;
  const wasAtBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  list.innerHTML = html;
  if (forceBottom || (stickBottom && wasAtBottom)) list.scrollTop = list.scrollHeight;
  else list.scrollTop = prevTop;
}

export function createBottomPanel({
  terminalCtrl,
  outputLog,
  getProblems,
  openFileAt,
  getWsLabel = () => '',
  fileIcon = null,
  openContextMenu = null,
  doc = typeof document !== 'undefined' ? document : null,
  raf = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 0)),
} = {}) {
  const $ = (id) => doc?.getElementById(id) || null;
  const view = {
    active: 'terminal',
    collapsed: new Set(),
    outputFilter: 'all',
    outputDirty: true,
    problemsDirty: true,
    outputFrame: null,
    problemsFrame: null,
  };
  let unsubscribe = null;

  function problemsSummary() {
    const data = getProblems?.() || { enabled: true, files: [] };
    return { enabled: data.enabled !== false, summary: summarizeProblems(data.files, getWsLabel) };
  }

  function updateBadge(summary = problemsSummary().summary) {
    const badge = $('panelProblemsBadge');
    if (!badge) return;
    badge.textContent = summary.total > 99 ? '99+' : String(summary.total);
    badge.hidden = summary.total === 0;
    badge.classList.toggle('has-errors', summary.errors > 0);
    // Narrow panels show the three views as one dropdown; its badge mirrors the Problems count
    const mirror = $('panelViewsBadge');
    if (mirror) {
      mirror.textContent = badge.textContent;
      mirror.hidden = summary.total === 0 || view.active === 'problems';
      mirror.classList.toggle('has-errors', summary.errors > 0);
    }
  }

  function renderProblems() {
    view.problemsDirty = false;
    const { enabled, summary } = problemsSummary();
    updateBadge(summary);
    setListHtml($('panelProblemsList'), renderProblemsHtml({ summary, enabled, collapsed: view.collapsed, fileIcon }));
  }

  function renderOutput({ forceBottom = false } = {}) {
    view.outputDirty = false;
    const counts = outputLog.counts();
    const setCount = (id, n) => {
      const el = $(id);
      if (el) el.textContent = n > 0 ? String(n) : '';
    };
    setCount('outputCountError', counts.error);
    setCount('outputCountWarning', counts.warning);
    doc?.querySelectorAll?.('[data-output-filter]').forEach((b) => {
      const on = b.dataset.outputFilter === view.outputFilter;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    setListHtml($('panelOutputList'), renderOutputHtml({ entries: outputLog.entries(view.outputFilter), filter: view.outputFilter }), {
      stickBottom: true,
      forceBottom,
    });
  }

  function scheduleProblems() {
    view.problemsDirty = true;
    updateBadge(); // the badge is visible on every tab; the list only matters while shown
    if (view.active !== 'problems' || view.problemsFrame) return;
    view.problemsFrame = raf(() => {
      view.problemsFrame = null;
      if (view.active === 'problems') renderProblems();
    });
  }

  function scheduleOutput() {
    view.outputDirty = true;
    if (view.active !== 'output' || view.outputFrame) return;
    view.outputFrame = raf(() => {
      view.outputFrame = null;
      if (view.active === 'output') renderOutput();
    });
  }

  function applyActive() {
    const drawer = $('terminalDrawer');
    if (drawer) drawer.dataset.panel = view.active;
    doc?.querySelectorAll?.('[data-panel-tab]').forEach((tab) => {
      const on = tab.dataset.panelTab === view.active;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
    });
    const label = $('panelViewsLabel');
    if (label) label.textContent = PANEL_LABELS[view.active] || 'Terminal';
    updateBadge();
    const problems = $('panelProblems');
    const output = $('panelOutput');
    if (problems) problems.hidden = view.active !== 'problems';
    if (output) output.hidden = view.active !== 'output';
  }

  async function select(name) {
    if (!PANELS.includes(name)) return false;
    const switched = view.active !== name;
    view.active = name;
    applyActive();
    if (switched) {
      const target = name === 'problems' ? $('panelProblems') : name === 'output' ? $('panelOutput') : $('termViewport');
      if (target) {
        target.classList.remove('is-entering');
        void target.offsetWidth;
        target.classList.add('is-entering');
      }
    }
    if (name === 'terminal') {
      // Opens the drawer (and a first terminal if there is none yet), then re-fits xterm after being hidden
      await terminalCtrl.openDrawer();
      terminalCtrl.syncLayout?.();
      return true;
    }
    terminalCtrl.showDrawer?.();
    if (name === 'problems') renderProblems();
    else renderOutput({ forceBottom: true });
    return true;
  }

  /** Palette / menu toggle for Problems and Output: a second use closes the panel. */
  async function toggle(name) {
    if (terminalCtrl.isOpen() && view.active === name) {
      await terminalCtrl.toggleDrawer();
      return false;
    }
    return select(name);
  }

  /** ⌃` and the status bar button always mean "the terminal", whichever tab was shown before. */
  async function toggleTerminal() {
    if (!terminalCtrl.isOpen() || view.active !== 'terminal') return select('terminal');
    return terminalCtrl.toggleDrawer();
  }

  /** A terminal was opened or driven (user, agent, CLI): bring the Terminal tab forward without touching the drawer. */
  function revealTerminal() {
    if (view.active === 'terminal') return;
    view.active = 'terminal';
    applyActive();
  }

  function openProblem(row) {
    const { problemWs: ws, problemRel: rel, problemLine: line } = row.dataset;
    if (ws && rel) openFileAt?.(ws, rel, Number(line) || null);
  }

  function mount() {
    const viewsBtn = $('panelViewsBtn');
    if (viewsBtn && openContextMenu) {
      viewsBtn.onclick = (e) => {
        e.stopPropagation();
        openContextMenu(
          viewsBtn,
          PANELS.map((name) => ({ label: PANEL_LABELS[name], checked: view.active === name, onClick: () => select(name) })),
        );
      };
    }

    const tabs = $('panelTabs');
    if (tabs) {
      tabs.onclick = (e) => {
        const btn = e.target.closest('[data-panel-tab]');
        if (btn) select(btn.dataset.panelTab);
      };
      tabs.onkeydown = (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        const i = PANELS.indexOf(view.active);
        const next = PANELS[(i + (e.key === 'ArrowRight' ? 1 : PANELS.length - 1)) % PANELS.length];
        e.preventDefault();
        select(next).then(() => $(`panelTab${next[0].toUpperCase()}${next.slice(1)}`)?.focus());
      };
    }

    const problemsList = $('panelProblemsList');
    if (problemsList) {
      problemsList.onclick = (e) => {
        const group = e.target.closest('[data-problem-group]');
        if (group) {
          const key = group.dataset.problemGroup;
          if (view.collapsed.has(key)) view.collapsed.delete(key);
          else view.collapsed.add(key);
          renderProblems();
          return;
        }
        const row = e.target.closest('[data-problem-rel]');
        if (row) openProblem(row);
      };
      problemsList.onkeydown = (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const target = e.target.closest('[data-problem-group], [data-problem-rel]');
        if (!target) return;
        e.preventDefault();
        target.click();
      };
    }

    const output = $('panelOutput');
    if (output) {
      output.onclick = (e) => {
        const filter = e.target.closest('[data-output-filter]');
        if (filter) {
          view.outputFilter = filter.dataset.outputFilter;
          renderOutput();
          return;
        }
        if (e.target.closest('#btnOutputClear')) outputLog.clear();
      };
    }

    unsubscribe = outputLog.subscribe(scheduleOutput);
    applyActive();
    updateBadge();
  }

  function dispose() {
    unsubscribe?.();
    unsubscribe = null;
  }

  return {
    mount,
    dispose,
    select,
    toggle,
    toggleTerminal,
    revealTerminal,
    getActive: () => view.active,
    /** Called by the Explorer whenever its problems change. */
    refreshProblems: scheduleProblems,
  };
}
