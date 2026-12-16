// DOM smoke tests for the Explorer controller (src/ui/explorer.mjs) using jsdom.
// Skipped when jsdom is not installed (it is a devDependency).
import assert from 'node:assert/strict';
import test from 'node:test';

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}

const skip = !JSDOM && 'jsdom not installed (npm install)';

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="sidebarBody"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const { window } = dom;
  window.Element.prototype.scrollIntoView = function scrollIntoView() {};
  const g = globalThis;
  const saved = {};
  const set = (k, v) => {
    saved[k] = Object.getOwnPropertyDescriptor(g, k);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  };
  set('window', window);
  set('document', window.document);
  set('navigator', { platform: 'MacIntel', userAgent: 'Mac', clipboard: { writeText: async () => {} } });
  set('CSS', { escape: (s) => String(s).replace(/["\\]/g, '\\$&') });
  set('requestAnimationFrame', (fn) => setTimeout(fn, 0));
  set('cancelAnimationFrame', (id) => clearTimeout(id));
  set('localStorage', window.localStorage);
  set('btoa', (s) => Buffer.from(s, 'binary').toString('base64'));
  return {
    window,
    restore() {
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(g, k, d);
        else delete g[k];
      }
      window.close();
    },
  };
}

let buildPathMenuItems;

function makeHarness(createExplorerController) {
  const WS = '/proj';
  const calls = [];
  const toasts = [];
  const settings = {
    explorerCompactFolders: true,
    explorerFileNesting: true,
    explorerConfirmDelete: false,
    explorerConfirmDragAndDrop: false,
  };
  const state = {
    workspace: WS,
    workspaces: [WS],
    roots: [{ workspace: WS, name: 'proj', entries: [], git: {} }],
    collapsedRoots: new Set(),
    treeChildren: new Map([
      [
        `${WS}::`,
        [
          { name: 'src', relPath: 'src', type: 'dir', compact: ['ui'] },
          { name: 'docs', relPath: 'docs', type: 'dir' },
          { name: 'a.ts', relPath: 'a.ts', type: 'file', ext: '.ts' },
          { name: 'a.js', relPath: 'a.js', type: 'file', ext: '.js' },
          { name: 'notes.md', relPath: 'notes.md', type: 'file', ext: '.md', ignored: true },
        ],
      ],
      [`${WS}::src/ui`, [{ name: 'app.mjs', relPath: 'src/ui/app.mjs', type: 'file', ext: '.mjs' }]],
      [`${WS}::docs`, []],
    ]),
    expandedDirs: new Set([`${WS}::src/ui`]),
    loadingDirs: new Set(),
    selectedTreeKey: null,
    tabs: [],
    activeTabKey: null,
    activeView: 'explorer',
    isNarrow: false,
  };
  const container = () => document.getElementById('sidebarBody');
  let ctrl;
  const renderSidebar = () => ctrl.render(container());
  const responses = {
    move: (a) => ({ moved: a.items.map((i) => ({ oldRelPath: i.relPath, newRelPath: i.newRelPath, isDir: false })) }),
    trash: (a) => ({ trashed: a.relPaths.map((r) => ({ relPath: r, name: r.split('/').pop(), isDir: false, trashPath: `/t/${r}`, backupId: null })) }),
    restore: () => ({ restored: [] }),
    copy: (a) => ({ created: a.relPaths.map((r) => ({ relPath: `${a.targetDirRel ? `${a.targetDirRel}/` : ''}${r.split('/').pop()}` })) }),
    file_server: () => ({ origin: 'http://127.0.0.1:9', token: 't' }),
    problems: () => ({ files: {} }),
  };
  const callTool = async (name, args) => {
    calls.push({ name, args });
    if (name === 'sidekick_explorer') return responses[args.action]?.(args) ?? {};
    if (name === 'sidekick_fs_mutation') return { relPath: args.relPath };
    if (name === 'sidekick_list_dir') return { entries: state.treeChildren.get(`${args.workspace}::${args.relPath}`) || [] };
    return {};
  };
  ctrl = createExplorerController({
    state,
    callTool,
    showToast: (m) => toasts.push(m),
    esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`),
    ICONS: { chevronDown: 'v', chevronRight: '>', collapseAll: 'c', refresh: 'r' },
    ci: (n) => `<i class="codicon codicon-${n}"></i>`,
    fileIconSvg: () => '<i class="fi"></i>',
    folderIconFor: () => '<i class="fo"></i>',
    renderSidebar,
    renderAll: renderSidebar,
    refreshWorkspace: async () => {},
    openFileTab: async (rel, line, ws) => {
      calls.push({ name: 'openFileTab', args: { rel, line, ws } });
    },
    closeTabDirect: () => {},
    closeTab: () => {},
    activateTab: () => {},
    openContextMenu: (_e, items) => calls.push({ name: 'contextMenu', items }),
    buildPathContextMenuItems: (target) =>
      buildPathMenuItems({ ...target, platform: 'mac' }, new Proxy({}, {
        get: (_t, name) => (...args) => {
          calls.push({ name: `menu:${String(name)}`, args });
          if (name === 'newEntry') return ctrl.startNewEntry(args[0], args[1]);
          if (name === 'rename') return ctrl.startRename(args[0], args[1]);
          if (name === 'trash') return ctrl.moveToTrash(args[0], args[1]);
          return undefined;
        },
      })),
    buildTabContextMenuItems: () => [],
    copyTextToClipboard: async (text, label) => calls.push({ name: 'copyText', args: [text, label] }),
    writeClipboardText: async (text) => calls.push({ name: 'writeClipboard', args: [text] }),
    getSettings: () => settings,
    updateSetting: (k, v) => (settings[k] = v),
    openVirtualDiffTab: (o) => calls.push({ name: 'openVirtualDiffTab', args: o }),
    isTabDirty: () => false,
    saveAllDirtyTabs: async () => {},
    findInFolder: (ws, rel) => calls.push({ name: 'findInFolder', args: [ws, rel] }),
  });
  return { ctrl, state, calls, toasts, settings, render: renderSidebar, WS };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

function key(el, k, extra = {}) {
  el.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
}

test('explorer renders panes, compact folders, nests, ignored rows and handles keyboard + inline rename', { skip }, async () => {
  const dom = setupDom();
  try {
    const { createExplorerController } = await import('../src/ui/explorer.mjs');
    ({ buildPathMenuItems } = await import('../src/ui/path_menu.mjs'));
    const h = makeHarness(createExplorerController);
    h.render();
    const tree = document.getElementById('treeList');
    assert.ok(tree, 'tree list rendered');
    assert.ok(document.querySelector('.pane-open-editors .pane-header'));
    assert.ok(document.querySelector('.pane-outline .pane-header'));
    assert.ok(document.querySelector('.pane-timeline .pane-header'));
    assert.deepEqual(
      [...document.querySelectorAll('.explorer-panes > .explorer-pane')].map((p) => p.classList[1]),
      ['pane-folders', 'pane-open-editors', 'pane-outline', 'pane-timeline'],
      'folder tree first, then Open Editors, Outline, Timeline',
    );
    assert.ok(!document.querySelector('.explorer-panes').classList.contains('folders-collapsed'));
    h.state.collapsedRoots.add(h.WS);
    h.render();
    assert.ok(document.querySelector('.explorer-panes').classList.contains('folders-collapsed'), 'collapsed roots let headers stack at the top');
    h.state.collapsedRoots.delete(h.WS);
    h.render();
    const labels = [...tree.querySelectorAll('.tree-row[data-key]')].map((r) => r.querySelector('.tree-name').textContent);
    assert.deepEqual(labels, ['src/ui', 'app.mjs', 'docs', 'a.ts', 'a.js', 'notes.md']);
    assert.ok(tree.querySelector('[data-rel="notes.md"]').classList.contains('muted'), 'gitignored rows are dimmed');
    assert.ok(tree.querySelector('[data-rel="a.js"]').classList.contains('nested'));

    // Keyboard: focus the tree, ArrowDown twice, then F2 opens the inline rename box
    tree.focus();
    key(tree, 'ArrowDown');
    key(tree, 'ArrowDown');
    assert.equal(h.state.selectedTreeKey, `${h.WS}::src/ui/app.mjs`);
    key(document.getElementById('treeList'), 'F2');
    await tick();
    const inp = document.getElementById('treeEditInput');
    assert.ok(inp, 'rename input shown');
    assert.equal(inp.value, 'app.mjs');
    assert.equal(inp.selectionStart, 0);
    assert.equal(inp.selectionEnd, 3, 'name without extension is selected');
    inp.value = 'main.mjs';
    inp.dispatchEvent(new window.Event('input', { bubbles: true }));
    key(document.getElementById('treeEditInput'), 'Enter');
    await tick();
    const move = h.calls.find((c) => c.name === 'sidekick_explorer' && c.args.action === 'move');
    assert.deepEqual(move.args.items, [{ relPath: 'src/ui/app.mjs', newRelPath: 'src/ui/main.mjs' }]);

    // Undo runs the inverse move
    key(document.getElementById('treeList'), 'z', { metaKey: true });
    await tick();
    const moves = h.calls.filter((c) => c.name === 'sidekick_explorer' && c.args.action === 'move');
    assert.deepEqual(moves[1].args.items, [{ relPath: 'src/ui/main.mjs', newRelPath: 'src/ui/app.mjs' }]);
  } finally {
    dom.restore();
  }
});

test('explorer multi-select, trash with undo, cut/paste, validation and find', { skip }, async () => {
  const dom = setupDom();
  try {
    const { createExplorerController } = await import('../src/ui/explorer.mjs?multi');
    ({ buildPathMenuItems } = await import('../src/ui/path_menu.mjs'));
    const h = makeHarness(createExplorerController);
    h.render();
    const row = (rel) => document.querySelector(`#treeList .tree-row[data-rel="${rel}"]`);
    row('docs').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick();
    row('notes.md').dispatchEvent(new window.MouseEvent('click', { bubbles: true, shiftKey: true }));
    await tick();
    assert.equal(document.querySelectorAll('#treeList .tree-row.selected').length, 4, 'shift-click selects a range');
    row('a.ts').dispatchEvent(new window.MouseEvent('click', { bubbles: true, metaKey: true }));
    await tick();
    assert.equal(document.querySelectorAll('#treeList .tree-row.selected').length, 3, 'cmd-click toggles off');
    row('notes.md').dispatchEvent(new window.MouseEvent('click', { bubbles: true, metaKey: true }));
    row('notes.md').dispatchEvent(new window.MouseEvent('click', { bubbles: true, metaKey: true }));
    await tick();
    assert.equal(document.querySelectorAll('#treeList .tree-row.selected').length, 3, 'cmd-click toggles back on');

    // Delete (Cmd+Backspace) -> trash; Undo -> restore
    document.getElementById('treeList').focus();
    key(document.getElementById('treeList'), 'Backspace', { metaKey: true });
    await tick();
    const trash = h.calls.find((c) => c.args?.action === 'trash');
    assert.deepEqual(trash.args.relPaths.sort(), ['a.js', 'docs', 'notes.md']);
    key(document.getElementById('treeList'), 'z', { metaKey: true });
    await tick();
    assert.ok(h.calls.some((c) => c.args?.action === 'restore'));

    // Cut a.ts, paste into docs
    h.state.selectedTreeKey = null;
    row('a.ts').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick();
    key(document.getElementById('treeList'), 'x', { metaKey: true });
    assert.ok(row('a.ts').classList.contains('cut'));
    row('docs').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick();
    key(document.getElementById('treeList'), 'v', { metaKey: true });
    await new Promise((r) => setTimeout(r, 120));
    const moves = h.calls.filter((c) => c.args?.action === 'move');
    assert.deepEqual(moves[moves.length - 1].args.items, [{ relPath: 'a.ts', newRelPath: 'docs/a.ts' }]);

    // New file in root: duplicate name shows the VS Code error box
    await h.ctrl.startNewEntry('newFile', { ws: h.WS, parentRel: '' });
    await tick();
    const inp = document.getElementById('treeEditInput');
    inp.value = 'A.TS';
    inp.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    assert.match(document.querySelector('.tree-edit-msg.error').textContent, /already exists/);
    key(document.getElementById('treeEditInput'), 'Escape');
    await tick();
    assert.equal(document.getElementById('treeEditInput'), null);

    // Type-to-find opens the find widget and highlights matches
    document.getElementById('treeList').focus();
    key(document.getElementById('treeList'), 'n');
    await tick();
    const find = document.getElementById('treeFindInput');
    assert.equal(find.value, 'n');
    find.value = 'notes';
    find.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    assert.ok(document.querySelector('#treeList .tree-hl'));
    assert.equal(h.state.selectedTreeKey, `${h.WS}::notes.md`);
    document.getElementById('treeFindFilter').click();
    await tick();
    assert.deepEqual(
      [...document.querySelectorAll('#treeList .tree-row[data-key]')].map((r) => r.dataset.rel),
      ['notes.md'],
      'filter mode hides non-matching rows',
    );
    key(document.getElementById('treeFindInput'), 'Escape');
    await tick();
    assert.equal(document.getElementById('treeFindInput'), null);

    // Context menu offers Cut/Copy and Compare for files
    row('a.ts').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    const menu = h.calls.filter((c) => c.name === 'contextMenu').pop().items.map((i) => i.label).filter(Boolean);
    for (const label of ['Cut', 'Copy', 'Select for Compare', 'Open Timeline', 'Rename…', 'Delete']) {
      assert.ok(menu.includes(label), `context menu has ${label}`);
    }
  } finally {
    dom.restore();
  }
});

test('open panes get a sash; dragging it resizes that pane, saves the height and double-click resets it', { skip }, async () => {
  const dom = setupDom();
  try {
    const { createExplorerController, adjacentHeights } = await import('../src/ui/explorer.mjs?sash');
    ({ buildPathMenuItems } = await import('../src/ui/path_menu.mjs'));
    assert.deepEqual(adjacentHeights(200, 200, -50), { above: 150, below: 250 }, 'drag up: the pane below grows');
    assert.deepEqual(adjacentHeights(200, 200, 70), { above: 270, below: 130 }, 'drag down: the pane above grows');
    assert.deepEqual(adjacentHeights(200, 100, 500), { above: 244, below: 56 }, 'never under the minimum below');
    assert.deepEqual(adjacentHeights(100, 300, -500), { above: 56, below: 344 }, 'never under the minimum above');
    assert.deepEqual(adjacentHeights(30, 200, -40, 30), { above: 30, below: 200 }, 'a squeezed tree stays as it is, no jump');
    assert.deepEqual(adjacentHeights(30, 200, 40, 30), { above: 70, below: 160 }, 'and can still be grown');

    window.localStorage.setItem('sidekick:explorerPanes', JSON.stringify({ openEditors: false, outline: true, timeline: false }));
    window.localStorage.setItem('sidekick:explorerPaneHeights', JSON.stringify({ outline: 180, timeline: 5 }));
    const h = makeHarness(createExplorerController);
    h.render();
    const outline = document.querySelector('.pane-outline');
    assert.equal(outline.style.flex, '0 1 180px', 'saved height applies to the open pane');
    assert.ok(outline.querySelector(':scope > .pane-sash[data-pane-sash="outline"]'));
    assert.equal(document.querySelectorAll('.pane-sash').length, 1, 'closed panes have no sash');
    assert.ok(!document.querySelector('.pane-timeline').getAttribute('style'), 'a nonsense saved height is ignored');

    outline.querySelector('.pane-sash').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    assert.equal(outline.style.flex, '');
    assert.deepEqual(JSON.parse(window.localStorage.getItem('sidekick:explorerPaneHeights')), {});
    h.render();
    assert.ok(!document.querySelector('.pane-outline').getAttribute('style'), 'reset height stays reset after a re-render');
  } finally {
    dom.restore();
  }
});

test('folder context menu: every item works from the Explorer (the screenshot menu)', { skip }, async () => {
  const dom = setupDom();
  try {
    const { createExplorerController } = await import('../src/ui/explorer.mjs?menu');
    ({ buildPathMenuItems } = await import('../src/ui/path_menu.mjs'));
    const h = makeHarness(createExplorerController);
    h.render();
    const row = (rel) => document.querySelector(`#treeList .tree-row[data-rel="${rel}"]`);
    const openMenu = (rel) => {
      row(rel).dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      return h.calls.filter((c) => c.name === 'contextMenu').pop().items;
    };
    const click = async (rel, label) => {
      const item = openMenu(rel).find((i) => i.label === label);
      assert.ok(item, `"${label}" present`);
      await item.onClick();
      await tick();
    };
    const labels = openMenu('docs').map((i) => (i.sep ? '---' : i.label));
    assert.deepEqual(labels, [
      'New File…', 'New Folder…', '---',
      'Reveal in Finder', 'Open in Integrated Terminal', 'Attach to Chat Context', '---',
      'Find in Folder…', '---',
      'Cut', 'Copy', '---',
      'Copy Path', 'Copy Relative Path', '---',
      'Rename…', 'Delete',
    ]);

    await click('docs', 'New File…');
    assert.ok(document.getElementById('treeEditInput'), 'inline new-file box');
    assert.equal(document.querySelector('.tree-row.editing').previousElementSibling.dataset.rel, 'docs', 'box sits inside docs');
    document.getElementById('treeEditInput').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick();

    await click('docs', 'Reveal in Finder');
    await click('docs', 'Open in Integrated Terminal');
    await click('docs', 'Attach to Chat Context');
    await click('docs', 'Find in Folder…');
    await click('docs', 'Copy Path');
    await click('docs', 'Copy Relative Path');
    const byName = (n) => h.calls.filter((c) => c.name === n).map((c) => c.args);
    assert.deepEqual(byName('menu:reveal'), [['/proj/docs']]);
    assert.deepEqual(byName('menu:openTerminal'), [['/proj/docs']]);
    assert.equal(byName('menu:attach')[0][0].absPath, '/proj/docs');
    assert.deepEqual(byName('findInFolder'), [['/proj', 'docs']]);
    assert.deepEqual(byName('menu:copyText'), [['/proj/docs', 'Copied path'], ['docs', 'Copied relative path']]);

    await click('docs', 'Copy');
    assert.deepEqual(byName('writeClipboard').pop(), ['/proj/docs'], 'Copy also puts the path on the system clipboard');
    assert.ok(openMenu('a.ts').some((i) => i.label === 'Paste'), 'Paste appears after Copy');
    await click('a.ts', 'Cut');
    assert.ok(row('a.ts').classList.contains('cut'));
    await click('docs', 'Paste');
    const moves = h.calls.filter((c) => c.args?.action === 'move');
    assert.deepEqual(moves.pop().args.items, [{ relPath: 'a.ts', newRelPath: 'docs/a.ts' }]);

    await click('docs', 'Rename…');
    await tick();
    assert.equal(document.getElementById('treeEditInput').value, 'docs');
    document.getElementById('treeEditInput').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick();

    await click('docs', 'Delete');
    const trash = h.calls.filter((c) => c.args?.action === 'trash').pop();
    assert.deepEqual(trash.args.relPaths, ['docs']);

    // Keyboard: Alt+Shift+F = Find in Folder, Alt+Cmd+C = Copy Path
    row('notes.md').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await tick();
    const tree = document.getElementById('treeList');
    tree.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Ï', code: 'KeyF', altKey: true, shiftKey: true, bubbles: true }));
    assert.deepEqual(byName('findInFolder').pop(), ['/proj', ''], 'file -> its folder (root)');
    document.getElementById('treeList').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ç', code: 'KeyC', altKey: true, metaKey: true, bubbles: true }));
    await tick();
    assert.deepEqual(byName('copyText').pop(), ['/proj/notes.md', 'Copied path']);
  } finally {
    dom.restore();
  }
});
