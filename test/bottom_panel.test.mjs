import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  PANELS,
  createBottomPanel,
  formatClock,
  renderOutputHtml,
  renderProblemsHtml,
  summarizeProblems,
} from '../src/ui/bottom_panel.mjs';
import { createOutputLog } from '../src/ui/output_log.mjs';
import { createToastManager } from '../src/ui/toast.mjs';

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}
const skipDom = !JSDOM && 'jsdom not installed';

// ---- Output log ----------------------------------------------------------------------------------

test('output log folds consecutive repeats, keeps severity and trims to its cap', () => {
  let t = 1000;
  const log = createOutputLog({ max: 3, now: () => t++ });
  log.add({ type: 'error', text: 'Boom' });
  log.add({ type: 'error', text: 'Boom' });
  assert.equal(log.entries().length, 1);
  assert.equal(log.entries()[0].count, 2);
  // Same text with another severity is a different message
  log.add({ type: 'info', text: 'Boom' });
  assert.equal(log.entries().length, 2);
  log.add({ type: 'warning', text: 'w' });
  log.add({ type: 'success', text: 's' });
  assert.deepEqual(
    log.entries().map((e) => e.text),
    ['Boom', 'w', 's'],
  );
  assert.deepEqual(log.counts(), { error: 0, warning: 1, total: 3 });
});

test('output log ignores empty text, normalizes unknown types and clips very long text', () => {
  const log = createOutputLog({ maxTextLength: 10 });
  assert.equal(log.add({ text: '   ' }), null);
  assert.equal(log.add({}), null);
  const e = log.add({ type: 'bogus', text: 'x'.repeat(50) });
  assert.equal(e.type, 'info');
  assert.equal(e.text, `${'x'.repeat(10)}…`);
});

test('output log filters, clears and notifies subscribers (a broken one cannot stop logging)', () => {
  const log = createOutputLog();
  let calls = 0;
  log.subscribe(() => {
    throw new Error('listener bug');
  });
  const off = log.subscribe(() => {
    calls++;
  });
  log.add({ type: 'error', text: 'e1' });
  log.add({ type: 'warning', text: 'w1' });
  log.add({ type: 'info', text: 'i1' });
  assert.equal(calls, 3);
  assert.deepEqual(log.entries('error').map((e) => e.text), ['e1']);
  assert.deepEqual(log.entries('warning').map((e) => e.text), ['w1']);
  assert.equal(log.entries('all').length, 3);
  log.clear();
  assert.equal(log.entries().length, 0);
  assert.equal(calls, 4);
  log.clear(); // already empty: no event
  assert.equal(calls, 4);
  off();
  log.add({ text: 'later' });
  assert.equal(calls, 4);
});

// ---- Rendering -----------------------------------------------------------------------------------

test('summarizeProblems groups per file, sorts, and counts errors and warnings', () => {
  const s = summarizeProblems(
    [
      { ws: '/w', rel: 'src/b.js', items: [{ severity: 'error', message: 'two', line: 9, col: 2 }, { severity: 'warning', message: 'one', line: 3, col: 1 }] },
      { ws: '/w', rel: 'a.css', items: [{ severity: 'error', message: 'css', line: 1, col: 1 }] },
      { ws: '/w', rel: 'empty.js', items: [] },
    ],
    () => 'w',
  );
  assert.deepEqual(s.groups.map((g) => g.rel), ['a.css', 'src/b.js']);
  assert.deepEqual(s.groups[1].items.map((p) => p.message), ['one', 'two']);
  assert.equal(s.groups[1].name, 'b.js');
  assert.equal(s.groups[1].dir, 'src');
  assert.deepEqual([s.errors, s.warnings, s.total], [2, 1, 3]);
});

test('renderProblemsHtml escapes content, supports collapsing and explains empty / disabled states', () => {
  const files = [{ ws: '/w', rel: 'x/<b>.js', items: [{ severity: 'error', message: '<img src=x onerror=alert(1)>', line: 4, col: 7 }] }];
  const summary = summarizeProblems(files);
  const html = renderProblemsHtml({ summary });
  assert.ok(!html.includes('<img'), 'message must be escaped');
  assert.ok(html.includes('[Ln 4, Col 7]'));
  assert.ok(html.includes('data-problem-line="4"'));
  const collapsed = renderProblemsHtml({ summary, collapsed: new Set([summary.groups[0].key]) });
  assert.ok(!collapsed.includes('problem-row'));
  assert.ok(collapsed.includes('aria-expanded="false"'));
  assert.match(renderProblemsHtml({ summary: summarizeProblems([]) }), /No problems/);
  assert.match(renderProblemsHtml({ summary: summarizeProblems([]), enabled: false }), /turned off/);
});

test('renderOutputHtml escapes text, shows repeat counts and distinct empty messages', () => {
  const html = renderOutputHtml({
    entries: [
      { id: 1, type: 'error', text: '<script>x</script>', at: 0, count: 3 },
      { id: 2, type: 'success', text: 'Saved a.js', at: 0, count: 1 },
    ],
  });
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('output-error'));
  assert.ok(html.includes('output-success'));
  assert.ok(html.includes('codicon-check'));
  assert.ok(html.includes('Repeated 3 times'));
  assert.match(renderOutputHtml({ entries: [], filter: 'error' }), /No errors/);
  assert.match(renderOutputHtml({ entries: [], filter: 'warning' }), /No warnings/);
  assert.match(renderOutputHtml({ entries: [] }), /No output yet/);
  assert.match(formatClock(new Date(2026, 0, 2, 3, 4, 5).getTime()), /^03:04:05$/);
});

// ---- Toasts feed the log -------------------------------------------------------------------------

test('toast manager reports shown toasts, repeats, and ignores keyed progress updates', { skip: skipDom }, () => {
  const dom = new JSDOM('<!doctype html><div id="region"></div>');
  const seen = [];
  const mgr = createToastManager({ region: dom.window.document.getElementById('region'), doc: dom.window.document, onShow: (e) => seen.push(e) });
  mgr.showToast('Saved app.mjs');
  mgr.showToast(new Error('ENOENT: missing file'));
  mgr.showToast('Saved app.mjs'); // same in-flight message again: a repeat event
  mgr.showToast('Copying… 10%', { key: 'upload-progress' });
  mgr.showToast('Copying… 55%', { key: 'upload-progress' });
  assert.deepEqual(
    seen.map((e) => `${e.type}:${e.text}`),
    ['success:Saved app.mjs', 'error:ENOENT: missing file', 'success:Saved app.mjs', 'info:Copying… 10%'],
  );
});

test('a throwing onShow hook never breaks a notification', { skip: skipDom }, () => {
  const dom = new JSDOM('<!doctype html><div id="region"></div>');
  const mgr = createToastManager({
    region: dom.window.document.getElementById('region'),
    doc: dom.window.document,
    onShow: () => {
      throw new Error('hook bug');
    },
  });
  assert.ok(mgr.showToast('Saved ok'));
});

// ---- Panel controller ----------------------------------------------------------------------------

function setupPanelDom() {
  const html = readFileSync(new URL('../src/ui/template.html', import.meta.url), 'utf-8');
  // Only the drawer section is needed; take it straight from the real template so ids and classes cannot drift
  const start = html.indexOf('<section id="terminalDrawer"');
  const end = html.indexOf('</section>', start) + '</section>'.length;
  const dom = new JSDOM(`<!doctype html><body>${html.slice(start, end)}</body>`);
  const doc = dom.window.document;
  doc.getElementById('terminalDrawer').hidden = false;
  return { dom, doc };
}

function makeTerminalStub() {
  const calls = [];
  let open = false;
  return {
    calls,
    isOpen: () => open,
    openDrawer: async () => {
      calls.push('openDrawer');
      open = true;
    },
    showDrawer: () => {
      calls.push('showDrawer');
      open = true;
    },
    toggleDrawer: async () => {
      calls.push('toggleDrawer');
      open = !open;
    },
    syncLayout: () => calls.push('syncLayout'),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 5));

test('template exposes the panel tabs, views and terminal-only header controls', () => {
  const html = readFileSync(new URL('../src/ui/template.html', import.meta.url), 'utf-8');
  for (const id of ['panelTabs', 'panelTabTerminal', 'panelTabProblems', 'panelTabOutput', 'panelViewsBtn', 'panelProblemsBadge', 'panelProblems', 'panelProblemsList', 'panelOutput', 'panelOutputList', 'btnOutputClear']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  for (const id of ['termCompactTabs', 'btnTermNew', 'btnTermProfiles', 'btnTermMore']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*term-only|term-only[^>]*id="${id}"|class="[^"]*term-only[^"]*"[^>]*>`), id);
  }
  assert.deepEqual(PANELS, ['terminal', 'problems', 'output']);
});

test('Problems and Output show without starting a terminal; Terminal re-opens it and re-fits', { skip: skipDom }, async () => {
  const { doc } = setupPanelDom();
  const term = makeTerminalStub();
  const outputLog = createOutputLog();
  const panel = createBottomPanel({ terminalCtrl: term, outputLog, getProblems: () => ({ enabled: true, files: [] }), doc, raf: (fn) => setTimeout(fn, 0) });
  panel.mount();
  const drawer = doc.getElementById('terminalDrawer');
  assert.equal(drawer.dataset.panel, 'terminal');

  await panel.select('problems');
  assert.equal(drawer.dataset.panel, 'problems');
  assert.equal(doc.getElementById('panelProblems').hidden, false);
  assert.equal(doc.getElementById('panelOutput').hidden, true);
  assert.equal(doc.getElementById('panelTabProblems').getAttribute('aria-selected'), 'true');
  assert.equal(doc.getElementById('panelTabTerminal').getAttribute('aria-selected'), 'false');
  assert.deepEqual(term.calls, ['showDrawer']);

  await panel.select('output');
  assert.equal(doc.getElementById('panelOutput').hidden, false);
  assert.equal(doc.getElementById('panelProblems').hidden, true);
  assert.ok(!term.calls.includes('openDrawer'), 'no terminal may be spawned for Output');

  await panel.select('terminal');
  assert.equal(drawer.dataset.panel, 'terminal');
  assert.deepEqual(term.calls.slice(-2), ['openDrawer', 'syncLayout']);
  assert.equal(doc.getElementById('panelProblems').hidden, true);
  assert.equal(doc.getElementById('panelOutput').hidden, true);
  assert.equal(await panel.select('nope'), false);
});

test('narrow panels fold the three views into one dropdown that follows the active view', { skip: skipDom }, async () => {
  const { doc } = setupPanelDom();
  const term = makeTerminalStub();
  let menu = null;
  const panel = createBottomPanel({
    terminalCtrl: term,
    outputLog: createOutputLog(),
    getProblems: () => ({ enabled: true, files: [] }),
    openContextMenu: (anchor, items) => {
      menu = { anchor, items };
    },
    doc,
    raf: (fn) => setTimeout(fn, 0),
  });
  panel.mount();
  const btn = doc.getElementById('panelViewsBtn');
  assert.equal(doc.getElementById('panelViewsLabel').textContent, 'Terminal');
  btn.click();
  assert.equal(menu.anchor, btn);
  assert.deepEqual(menu.items.map((i) => [i.label, i.checked]), [['Terminal', true], ['Problems', false], ['Output', false]]);

  menu.items[2].onClick();
  await flush();
  assert.equal(doc.getElementById('panelViewsLabel').textContent, 'Output');
  assert.equal(doc.getElementById('terminalDrawer').dataset.panel, 'output');
  btn.click();
  assert.deepEqual(menu.items.map((i) => i.checked), [false, false, true]);
});

test('toggleTerminal always means the terminal; toggle(name) closes only when that tab is already shown', { skip: skipDom }, async () => {
  const { doc } = setupPanelDom();
  const term = makeTerminalStub();
  const panel = createBottomPanel({ terminalCtrl: term, outputLog: createOutputLog(), getProblems: () => ({ enabled: true, files: [] }), doc, raf: (fn) => setTimeout(fn, 0) });
  panel.mount();

  await panel.toggle('problems'); // closed -> shows Problems
  assert.equal(panel.getActive(), 'problems');
  assert.equal(term.isOpen(), true);
  await panel.toggleTerminal(); // open but on Problems -> switch to the terminal, do not close
  assert.equal(panel.getActive(), 'terminal');
  assert.equal(term.isOpen(), true);
  await panel.toggleTerminal(); // already on the terminal -> normal toggle (closes)
  assert.equal(term.isOpen(), false);
  await panel.toggleTerminal(); // closed again -> terminal tab, even if Output was shown last
  assert.equal(panel.getActive(), 'terminal');
  await panel.toggle('output');
  await panel.toggle('output'); // same tab again -> closes
  assert.equal(term.isOpen(), false);
});

test('a terminal opened or driven by the user or the agent brings the Terminal tab forward', { skip: skipDom }, async () => {
  const { doc } = setupPanelDom();
  const term = makeTerminalStub();
  const panel = createBottomPanel({ terminalCtrl: term, outputLog: createOutputLog(), getProblems: () => ({ enabled: true, files: [] }), doc, raf: (fn) => setTimeout(fn, 0) });
  panel.mount();
  await panel.select('problems');
  const callsBefore = term.calls.length;
  panel.revealTerminal(); // e.g. `sidekick run` / an agent command opened a terminal while Problems was shown
  assert.equal(panel.getActive(), 'terminal');
  assert.equal(doc.getElementById('terminalDrawer').dataset.panel, 'terminal');
  assert.equal(doc.getElementById('panelProblems').hidden, true);
  assert.equal(term.calls.length, callsBefore, 'the drawer itself is left alone');
  panel.revealTerminal(); // already there: no-op
  assert.equal(panel.getActive(), 'terminal');
});

test('Problems view lists, badges, collapses and opens a file at the problem line', { skip: skipDom }, async () => {
  const { doc } = setupPanelDom();
  let files = [];
  const opened = [];
  const panel = createBottomPanel({
    terminalCtrl: makeTerminalStub(),
    outputLog: createOutputLog(),
    getProblems: () => ({ enabled: true, files }),
    openFileAt: (ws, rel, line) => opened.push([ws, rel, line]),
    getWsLabel: () => 'proj',
    doc,
    raf: (fn) => setTimeout(fn, 0),
  });
  panel.mount();
  const badge = doc.getElementById('panelProblemsBadge');
  assert.equal(badge.hidden, true);

  await panel.select('problems');
  assert.match(doc.getElementById('panelProblemsList').textContent, /No problems/);

  files = [{ ws: '/w', rel: 'src/a.js', items: [{ severity: 'error', message: 'Unexpected "}"', line: 12, col: 3 }, { severity: 'warning', message: 'meh', line: 20, col: 1 }] }];
  panel.refreshProblems();
  await flush();
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '2');
  assert.ok(badge.classList.contains('has-errors'));
  const list = doc.getElementById('panelProblemsList');
  assert.equal(list.querySelectorAll('.problem-row').length, 2);

  list.querySelector('.problem-row').click();
  assert.deepEqual(opened, [['/w', 'src/a.js', 12]]);

  list.querySelector('[data-problem-group]').click(); // collapse the file
  assert.equal(list.querySelectorAll('.problem-row').length, 0);
  list.querySelector('[data-problem-group]').click(); // expand again
  assert.equal(list.querySelectorAll('.problem-row').length, 2);

  files = [];
  panel.refreshProblems();
  await flush();
  assert.equal(badge.hidden, true);
});

test('badge keeps counting while another tab is shown, and the list renders only when visible', { skip: skipDom }, async () => {
  const { doc } = setupPanelDom();
  let renders = 0;
  let files = [];
  const panel = createBottomPanel({
    terminalCtrl: makeTerminalStub(),
    outputLog: createOutputLog(),
    getProblems: () => {
      renders++;
      return { enabled: true, files };
    },
    doc,
    raf: (fn) => setTimeout(fn, 0),
  });
  panel.mount();
  const before = renders;
  files = [{ ws: '/w', rel: 'a.js', items: [{ severity: 'error', message: 'x', line: 1, col: 1 }] }];
  panel.refreshProblems(); // Terminal tab is active: only the badge is refreshed
  await flush();
  assert.equal(doc.getElementById('panelProblemsBadge').textContent, '1');
  assert.equal(renders - before, 1, 'one cheap summary for the badge, no list render');
  assert.equal(doc.getElementById('panelProblemsList').innerHTML, '');
});

test('Output view shows toasts, filters by severity, clears, and does not jump when scrolled up', { skip: skipDom }, async () => {
  const { doc } = setupPanelDom();
  const outputLog = createOutputLog();
  const panel = createBottomPanel({ terminalCtrl: makeTerminalStub(), outputLog, getProblems: () => ({ enabled: true, files: [] }), doc, raf: (fn) => setTimeout(fn, 0) });
  panel.mount();
  outputLog.add({ type: 'info', text: 'Privacy Mode: On' });
  outputLog.add({ type: 'error', text: 'Save failed: permission denied' });
  outputLog.add({ type: 'warning', text: 'SSH terminal session disconnected.' });
  await panel.select('output');
  const list = doc.getElementById('panelOutputList');
  assert.equal(list.querySelectorAll('.output-row').length, 3);
  assert.equal(doc.getElementById('outputCountError').textContent, '1');
  assert.equal(doc.getElementById('outputCountWarning').textContent, '1');

  doc.querySelector('[data-output-filter="error"]').click();
  assert.equal(list.querySelectorAll('.output-row').length, 1);
  assert.ok(list.querySelector('.output-error'));
  assert.equal(doc.querySelector('[data-output-filter="error"]').getAttribute('aria-pressed'), 'true');
  doc.querySelector('[data-output-filter="all"]').click();

  // New message while visible is appended on the next frame
  outputLog.add({ type: 'success', text: 'Saved a.js' });
  await flush();
  assert.equal(list.querySelectorAll('.output-row').length, 4);

  // Scrolled up in a real layout: keep the position instead of snapping to the bottom
  Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 1000 });
  Object.defineProperty(list, 'clientHeight', { configurable: true, value: 100 });
  list.scrollTop = 300;
  outputLog.add({ type: 'info', text: 'another' });
  await flush();
  assert.equal(list.scrollTop, 300);

  doc.getElementById('btnOutputClear').click();
  await flush();
  assert.equal(list.querySelectorAll('.output-row').length, 0);
  assert.match(list.textContent, /No output yet/);
});
