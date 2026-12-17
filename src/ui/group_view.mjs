// The second editor group: its own tab bar plus a light view of its active tab, a sash, and tab
// drag & drop. The focused group is always the full #editorMain (all editor features); the other
// group is this pane. CSS `order` swaps their places, so the main editor DOM never moves.
import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';
import { getPreviewKind, renderRichPreviewBody, shouldDefaultToPreview } from './rich_preview.mjs';
import { focusGroup, groupOf, moveTab, relayoutWithTab, splitWithTab, tabsInGroup } from './editor_groups.mjs';

const DRAG_TYPE = 'application/x-sidekick-tab';
const CROSS_EDGE = 0.2; // same for a tab dragged across an existing split
const SPLIT_EDGE = 0.3; // this close to a side of the editor, a dropped tab opens a group there

export function createGroupView({
  state,
  codeEditorCtrl,
  renderAll,
  reloadTab,
  closeTab,
  previewOpts,
  tabIcon,
  tabBadge = null,
  openTabMenu,
  onLayoutChange,
}) {
  let wrap = null;
  let pane = null;
  let sash = null;
  let bar = null;
  let body = null;
  let dragKey = null;
  let hint = null;

  const main = () => document.getElementById('editorMain');

  function ensureDom() {
    if (wrap) return true;
    const editorMain = main();
    if (!editorMain) return false;
    wrap = document.createElement('div');
    wrap.className = 'sk-groups';
    editorMain.parentElement.insertBefore(wrap, editorMain);
    wrap.appendChild(editorMain);
    sash = document.createElement('div');
    sash.className = 'sk-group-sash';
    sash.setAttribute('role', 'separator');
    pane = document.createElement('div');
    pane.className = 'sk-group-alt';
    pane.innerHTML = '<div class="tabs-bar sk-group-tabs" role="tablist"></div><div class="sk-group-body"></div>';
    wrap.append(sash, pane);
    bar = pane.firstElementChild;
    body = pane.lastElementChild;
    bindSash();
    bindBar();
    bindDrop();
    return true;
  }

  function applyLayout() {
    const g = state.groups;
    wrap.classList.toggle('is-split', g.open);
    wrap.classList.toggle('is-column', g.open && g.dir === 'column');
    const editorMain = main();
    if (!g.open) {
      editorMain.style.order = '';
      editorMain.style.flex = '';
      return;
    }
    const share = (group) => (group === 0 ? g.ratio : 1 - g.ratio);
    editorMain.style.order = String(g.focus * 2);
    editorMain.style.flex = `${share(g.focus)} 1 0`;
    pane.style.order = String((1 - g.focus) * 2);
    pane.style.flex = `${share(1 - g.focus)} 1 0`;
    sash.style.order = '1';
    sash.setAttribute('aria-orientation', g.dir === 'column' ? 'horizontal' : 'vertical');
  }

  function activate(position = null, key = null) {
    const g = state.groups;
    const otherGroup = 1 - g.focus;
    const target = state.tabs.find((t) => t.key === (key || g.otherKey));
    codeEditorCtrl.saveViewState();
    codeEditorCtrl.releaseMirror();
    if (key) g.otherKey = key;
    if (!focusGroup(state, otherGroup)) return;
    renderAll();
    onLayoutChange();
    codeEditorCtrl.focusAt(target, position);
    if (target?.stale) reloadTab(target).then(renderAll);
  }

  function renderBar(tabs) {
    bar.innerHTML = tabs
      .map((t) => {
        const dirty = codeEditorCtrl.isTabDirty(t);
        const isActive = t.key === state.groups.otherKey;
        return `
        <div class="tab-item ${isActive ? 'active' : ''} ${dirty ? 'is-dirty' : ''} ${t.preview ? 'is-preview' : ''} ${t.pinned ? 'is-pinned' : ''}" data-tab-key="${esc(t.key)}" role="tab" aria-selected="${isActive}" tabindex="${isActive ? '0' : '-1'}" draggable="true" title="${esc(t.relPath || t.name)}">
          <span class="tree-icon">${tabIcon(t)}</span>
          <span class="tab-label">${esc(t.name)}</span>
          ${tabBadge ? tabBadge(t) : ''}
          <button type="button" class="tab-close" data-close-tab="${esc(t.key)}" aria-label="Close ${esc(t.name)}">${ci('close')}</button>
        </div>`;
      })
      .join('');
  }

  function placeholder(tab) {
    codeEditorCtrl.releaseMirror();
    body.innerHTML = `<button type="button" class="sk-group-placeholder" data-group-activate>${tabIcon(tab)}<span>${esc(tab.name)}</span><small>Click to show in this group</small></button>`;
    body.firstElementChild.onclick = () => activate();
  }

  function renderBody(tab) {
    body.onpointerup = null;
    if (tab.kind !== 'file' || tab.error || tab.data?.binary) return placeholder(tab);
    if (!tab.data && !tab.untitled) {
      codeEditorCtrl.releaseMirror();
      body.innerHTML = '<div class="sidebar-empty">Loading…</div>';
      if (!tab.loading) reloadTab(tab).then(() => render());
      return;
    }
    const kind = getPreviewKind(tab.relPath, tab.data);
    if (kind && tab.previewMode === undefined) tab.previewMode = shouldDefaultToPreview(kind);
    if (kind && tab.previewMode) {
      codeEditorCtrl.releaseMirror();
      body.dataset.scrollScope = `group:${tab.key}`;
      body.innerHTML = '<div class="sk-group-preview scroller"></div>';
      renderRichPreviewBody(tab, body.firstElementChild, previewOpts(tab));
      body.onpointerup = (e) => {
        if (!e.target.closest('a, button, input') && !String(window.getSelection?.() || '')) activate();
      };
      return;
    }
    codeEditorCtrl.renderMirror(tab, body, (position) => activate(position));
  }

  function render() {
    if (!ensureDom()) return;
    applyLayout();
    if (!state.groups.open) {
      codeEditorCtrl.releaseMirror();
      bar.innerHTML = '';
      body.innerHTML = '';
      return;
    }
    const tabs = tabsInGroup(state, 1 - state.groups.focus);
    renderBar(tabs);
    const tab = tabs.find((t) => t.key === state.groups.otherKey);
    if (tab) renderBody(tab);
  }

  function bindBar() {
    bar.onclick = (e) => {
      const close = e.target.closest('[data-close-tab]');
      const item = e.target.closest('[data-tab-key]');
      if (!item) return;
      activate(null, item.dataset.tabKey);
      // Closing goes through the focused group, so unsaved files get the usual Save prompt
      if (close) closeTab(close.dataset.closeTab);
    };
    bar.oncontextmenu = (e) => {
      const item = e.target.closest('[data-tab-key]');
      if (!item) return;
      e.preventDefault();
      e.stopPropagation();
      activate(null, item.dataset.tabKey);
      openTabMenu(e, item.dataset.tabKey);
    };
    bar.onauxclick = (e) => {
      const item = e.button === 1 && e.target.closest('[data-tab-key]');
      if (!item) return;
      activate(null, item.dataset.tabKey);
      closeTab(item.dataset.tabKey);
    };
  }

  function bindSash() {
    sash.onpointerdown = (e) => {
      e.preventDefault();
      sash.setPointerCapture?.(e.pointerId);
      const move = (ev) => {
        const r = wrap.getBoundingClientRect();
        const column = state.groups.dir === 'column';
        const size = column ? r.height : r.width;
        if (!size) return;
        const at = (column ? ev.clientY - r.top : ev.clientX - r.left) / size;
        state.groups.ratio = Math.max(0.2, Math.min(0.8, at));
        applyLayout();
      };
      const up = () => {
        sash.removeEventListener('pointermove', move);
        sash.removeEventListener('pointerup', up);
        sash.removeEventListener('pointercancel', up);
        onLayoutChange();
      };
      sash.addEventListener('pointermove', move);
      sash.addEventListener('pointerup', up);
      sash.addEventListener('pointercancel', up);
    };
    sash.ondblclick = () => {
      state.groups.ratio = 0.5;
      applyLayout();
      onLayoutChange();
    };
  }

  /** Reorder within a tab bar, move to the other group, or drop on an edge to split. */
  function bindDrop() {
    wrap.addEventListener('dragstart', (e) => {
      const item = e.target.closest?.('.tab-item[data-tab-key]');
      dragKey = item?.dataset.tabKey || null;
      if (dragKey) e.dataTransfer?.setData(DRAG_TYPE, dragKey);
    });
    wrap.addEventListener('dragend', () => {
      dragKey = null;
      mark(null);
    });
    // Capture phase: the code editor must not take a dragged tab as text to insert
    wrap.addEventListener(
      'dragover',
      (e) => {
        const zone = dropZone(e);
        mark(zone);
        if (!zone) return;
        e.preventDefault();
        e.stopPropagation();
        if (zone.none && e.dataTransfer) e.dataTransfer.dropEffect = 'none';
      },
      true,
    );
    wrap.addEventListener(
      'drop',
      (e) => {
        const zone = dropZone(e);
        mark(null);
        if (!zone) return;
        e.preventDefault();
        e.stopPropagation();
        const key = dragKey;
        dragKey = null;
        if (zone.none) return;
        codeEditorCtrl.saveViewState();
        codeEditorCtrl.releaseMirror();
        const changed = zone.side
          ? (state.groups.open ? relayoutWithTab : splitWithTab)(state, key, zone.side)
          : moveTab(state, key, zone.group, zone.before);
        if (changed) {
          renderAll();
          onLayoutChange();
        }
      },
      true,
    );
    wrap.addEventListener('dragleave', (e) => {
      if (!wrap.contains(e.relatedTarget)) mark(null);
    });
  }

  /** The edge of the whole editor area that lies across the current split, when the pointer is near it. */
  function crossEdge(e) {
    const r = wrap.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const column = state.groups.dir === 'column';
    const at = column ? (e.clientX - r.left) / r.width : (e.clientY - r.top) / r.height;
    if (at < CROSS_EDGE) return column ? 'left' : 'top';
    if (at > 1 - CROSS_EDGE) return column ? 'right' : 'bottom';
    return null;
  }

  function edgeSide(e) {
    const r = main().getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const x = (e.clientX - r.left) / r.width;
    const y = (e.clientY - r.top) / r.height;
    const [side, distance] = Object.entries({ left: x, right: 1 - x, top: y, bottom: 1 - y }).sort((a, b) => a[1] - b[1])[0];
    return distance < SPLIT_EDGE ? side : null;
  }

  function dropZone(e) {
    if (!dragKey) return null;
    const tab = state.tabs.find((t) => t.key === dragKey);
    if (!tab) return null;
    const inPane = pane.contains(e.target);
    const group = state.groups.open ? (inPane ? 1 - state.groups.focus : state.groups.focus) : 0;
    const tabsBar = e.target.closest?.('.tabs-bar');
    if (tabsBar) {
      const over = e.target.closest('.tab-item[data-tab-key]');
      return { group, before: over?.dataset.tabKey || null, el: over || tabsBar };
    }
    // Editor area of a split: an outer edge across the split re-arranges it, the other group takes the tab
    if (state.groups.open) {
      const across = crossEdge(e);
      if (across) return { side: across };
      return group !== groupOf(tab) ? { group, before: null, el: inPane ? pane : main() } : { none: true };
    }
    const side = state.tabs.length > 1 ? edgeSide(e) : null;
    return side ? { side } : { none: true };
  }

  function mark(zone) {
    wrap.querySelectorAll('.sk-drop-target').forEach((el) => el.classList.remove('sk-drop-target'));
    zone?.el?.classList.add('sk-drop-target');
    // Shows the half the new group will take
    if (!zone?.side) {
      hint?.remove();
      return;
    }
    hint ||= document.createElement('div');
    hint.className = `sk-split-hint side-${zone.side}`;
    if (hint.parentElement !== wrap) wrap.appendChild(hint);
  }

  return { render, activate };
}
