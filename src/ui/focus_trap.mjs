const FOCUSABLE_SEL =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

/** Trap Tab / Shift+Tab focus inside an open modal dialog or palette container. */
export function trapDialogTab(container, e) {
  if (!container || e?.key !== 'Tab') return;
  const items = [...container.querySelectorAll(FOCUSABLE_SEL)].filter((el) => !el.hidden && el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  const active = container.ownerDocument?.activeElement;
  if (e.shiftKey) {
    if (active === first || !container.contains(active)) {
      e.preventDefault();
      last.focus();
    }
  } else if (active === last || !container.contains(active)) {
    e.preventDefault();
    first.focus();
  }
}

/** Add roving ArrowLeft/ArrowRight/Home/End/Enter/Space keyboard navigation to a role="tablist" bar. */
export function wireTabBarKeys(bar, { onActivate, onClose } = {}) {
  if (!bar) return;
  bar.onkeydown = (e) => {
    const tab = e.target.closest?.('[role="tab"][data-tab-key]');
    if (!tab || e.target !== tab) return;
    const tabs = [...bar.querySelectorAll('[role="tab"][data-tab-key]')];
    const idx = tabs.indexOf(tab);
    if (idx < 0) return;
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onActivate?.(tab.dataset.tabKey);
      return;
    } else if (e.key === 'Delete' && onClose) {
      e.preventDefault();
      onClose(tab.dataset.tabKey);
      return;
    }
    if (next >= 0 && tabs[next]) {
      e.preventDefault();
      tabs[next].focus();
    }
  };
}
