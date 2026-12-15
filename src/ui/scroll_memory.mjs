/**
 * Keeps scroll positions across re-renders. Views here are rebuilt with innerHTML, which silently
 * sends a new scroller back to 0,0; instead of every renderer saving and restoring by hand, it only
 * declares what it is showing:
 *
 *   data-scroll-scope  identity of the view (tab + sub-view). Positions are never shared between scopes.
 *   data-scroll-page   optional: page / filter / statement. When it changes, the vertical position
 *                      starts at the top again but the horizontal one (the columns in view) is kept.
 */

// First match wins, so the specific classes come before the generic `.scroller`.
const SCROLLERS = [
  '.db-sidebar-wrap', '.db-grid-wrap', '.db-row-form-body', '.db-redis-code', '.db-redis-detail-pre',
  '.db-redis-str-pane', '.db-redis-info-wrap', '.db-redis-scan-wrap', '.db-redis-str-textarea', '.db-history-list', '.db-info-scroll',
  '.db-ddl', '.db-subtabs', '.db-result-tabs', '.db-err-stmt', '.mg-docs', '.mg-agg-stages', '.mg-shell-out',
  '.svc-list', '.rich-media-stage', '.rich-pdf-stage', '.rich-docx-scroll', '.rich-xlsx-sheets', '.rich-doc-shell',
  '.rich-csv-wrap', '.md-table-wrap', '.md-pre', '.mmd-stage', '.sk-split-pane-right', '.sk-group-preview',
  '.ssh-log-box', '.sftp-crumbs', '.api-env-strip', '.api-env-preview', '.api-subtabs', '.api-req-pane',
  '.api-res-body', '.hosts-list', '.pane-body', '.search-results', '.search-editor-body', '.scm-graph-list',
  '.scm-plan-list', '.viewer-body', '.scroller',
];
const ANY_SCROLLER = SCROLLERS.join(',');
// Trees with their own scroll state, which also move on purpose (reveal file, fold a sticky header)
const SELF_MANAGED = '.db-sidebar-wrap, .pane-folders > .tree-list';
const MAX_SCOPES = 200;
// How long after a hidden panel reappears its layout may still be moving
const SETTLE_MS = 400;

export function installScrollMemory(doc = document, { signal } = {}) {
  /** scope -> Map(slot -> { top, left, page, height, width }) */
  const scopes = new Map();

  // Elements already put in place: from then on only the user and the view itself move them
  const settled = new WeakMap();
  const viewOf = (el, scopeEl) => `${scopeEl.dataset.scrollScope}\n${pageOf(el)}`;
  const scopeOf = (el) => el.closest('[data-scroll-scope]');
  const pageOf = (el) => el.closest('[data-scroll-page]')?.dataset.scrollPage || '';
  const roleOf = (el) => SCROLLERS.find((s) => el.matches(s));
  const scrollersIn = (root) =>
    [...(root.matches(ANY_SCROLLER) ? [root] : []), ...root.querySelectorAll(ANY_SCROLLER)].filter((el) => !el.matches(SELF_MANAGED));
  const slotOf = (el, scopeEl) => {
    const role = roleOf(el);
    return `${role}#${scrollersIn(scopeEl).filter((other) => roleOf(other) === role).indexOf(el)}`;
  };

  function remember(el) {
    if (!el?.matches?.(ANY_SCROLLER) || el.matches(SELF_MANAGED) || !el.isConnected) return;
    const scopeEl = scopeOf(el);
    if (!scopeEl) return;
    const { scrollTop: top, scrollLeft: left } = el;
    // 0,0 on something that cannot scroll right now is the browser clamping (hidden, loading
    // placeholder), not the user scrolling back to the start.
    if (!top && !left && el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth) return;
    const { clientHeight: height, clientWidth: width } = el;
    const scope = scopeEl.dataset.scrollScope;
    let slots = scopes.get(scope);
    if (!slots) {
      scopes.set(scope, (slots = new Map()));
      if (scopes.size > MAX_SCOPES) scopes.delete(scopes.keys().next().value);
    }
    const slot = slotOf(el, scopeEl);
    const page = pageOf(el);
    const saved = slots.get(slot);
    // A position that drops to 0 while the box changes size, or just after a hidden panel is shown
    // again, is layout settling, not the user: keep what was there and put it back.
    const settleUntil = saved?.settleUntil || 0;
    const layout = saved && saved.page === page && (saved.height !== height || saved.width !== width || Date.now() < settleUntil);
    const next = { top: layout && !top ? saved.top : top, left: layout && !left ? saved.left : left, page, height, width, settleUntil };
    slots.set(slot, next);
    if (layout) {
      if (next.top && !top) el.scrollTop = next.top;
      if (next.left && !left) el.scrollLeft = next.left;
    }
    settled.set(el, viewOf(el, scopeEl));
    sizes?.observe(el);
  }

  function restore(scopeEl) {
    const slots = scopes.get(scopeEl.dataset.scrollScope);
    if (!slots) return;
    const seen = new Map();
    for (const el of scrollersIn(scopeEl)) {
      const role = roleOf(el);
      const n = seen.get(role) || 0;
      seen.set(role, n + 1);
      const saved = slots.get(`${role}#${n}`);
      if (!saved) continue;
      const page = pageOf(el);
      if (saved.page !== page) {
        saved.page = page;
        saved.top = 0;
      }
      const view = viewOf(el, scopeEl);
      if (settled.get(el) === view) continue;
      // Only fill in an axis still at the start: code that positioned the view on purpose wins.
      if (saved.top && !el.scrollTop) el.scrollTop = saved.top;
      if (saved.left && !el.scrollLeft) el.scrollLeft = saved.left;
      if (el.clientHeight || el.clientWidth) {
        saved.height = el.clientHeight;
        saved.width = el.clientWidth;
      }
      // Not scrollable yet (content still coming): try again on the next change
      if ((!saved.top || el.scrollTop) && (!saved.left || el.scrollLeft)) settled.set(el, view);
      sizes?.observe(el);
    }
  }

  function onMutations(records) {
    if (!scopes.size) return;
    const touched = new Set();
    for (const rec of records) {
      const target = rec.target.nodeType === 1 ? rec.target : rec.target.parentElement;
      if (!target) continue;
      // The same element now shows another view: put it in place again
      if (rec.attributeName?.startsWith('data-scroll') && rec.oldValue !== target.getAttribute(rec.attributeName)) {
        settled.delete(target);
      }
      const outer = scopeOf(target);
      if (outer) touched.add(outer);
      for (const node of rec.addedNodes || []) {
        if (node.nodeType !== 1) continue;
        if (node.matches('[data-scroll-scope]')) touched.add(node);
        for (const nested of node.querySelectorAll('[data-scroll-scope]')) touched.add(nested);
      }
      // Something was shown again: a hidden scroller comes back at 0,0.
      if (rec.type === 'attributes') for (const nested of target.querySelectorAll('[data-scroll-scope]')) touched.add(nested);
    }
    for (const scopeEl of touched) restore(scopeEl);
  }

  // A panel that was hidden (narrow layout, collapsed sidebar) is shown again without any re-render.
  const Resize = doc.defaultView.ResizeObserver;
  const sizes = Resize
    ? new Resize((entries) => {
        const touched = new Set();
        for (const { target } of entries) {
          const scopeEl = target.isConnected ? scopeOf(target) : null;
          if (!scopeEl) continue;
          const saved = scopes.get(scopeEl.dataset.scrollScope)?.get(slotOf(target, scopeEl));
          if (target.clientHeight || target.clientWidth) {
            // Shown again or resized: the scroll event of that layout change can arrive a frame later.
            if (saved && (saved.height !== target.clientHeight || saved.width !== target.clientWidth)) {
              saved.settleUntil = Date.now() + SETTLE_MS;
            }
            if (saved && Date.now() < saved.settleUntil) settled.delete(target);
            touched.add(scopeEl);
            continue;
          }
          // Now hidden: note it, so the reset that comes with being shown again is not taken as a scroll.
          if (saved) {
            saved.height = saved.width = 0;
            saved.settleUntil = 0;
          }
        }
        for (const scopeEl of touched) restore(scopeEl);
      })
    : null;

  const observer = new doc.defaultView.MutationObserver(onMutations);
  observer.observe(doc.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ['hidden', 'data-scroll-scope', 'data-scroll-page'],
  });
  const onScroll = (e) => remember(e.target);
  doc.addEventListener('scroll', onScroll, { capture: true, passive: true });

  const dispose = () => {
    observer.disconnect();
    sizes?.disconnect();
    doc.removeEventListener('scroll', onScroll, { capture: true });
    scopes.clear();
  };
  signal?.addEventListener('abort', dispose, { once: true });
  return { remember, restore, dispose };
}
