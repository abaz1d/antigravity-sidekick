/**
 * VS Code / Antigravity-style stacked notification toast manager.
 * Supports explicit severities (`error`, `warning`, `success`, `info`) and
 * infers severity from message text when callers only pass a string.
 */

const VALID_TYPES = new Set(['error', 'warning', 'success', 'info']);

const TOAST_META = {
  error: { icon: 'error', duration: 6000 },
  warning: { icon: 'warning', duration: 4500 },
  success: { icon: 'check', duration: 2800 },
  info: { icon: 'info', duration: 3000 },
};

const ERROR_PATTERN =
  /\b(fail(?:ed)?|error|invalid|cannot|can't|could not|unable|denied|refused|rejected|missing|not found|enoent|eacces|eperm|etimedout|econnrefused|corrupt|unsupported|too large|must be|only works)\b/i;

const WARNING_PATTERN =
  /\b(warning|conflict detected|disconnected|read-only|larger than|maximum of|no local config|no tunnel configured|please enter|connect .+ first|open a project folder first|not staged)\b/i;

const SUCCESS_PATTERN =
  /^(saved|copied|exported|imported|deleted|removed|connected|generated|cloned|refreshed|reloaded|reverted|done|created|renamed|uploaded|downloaded|parsed|attached|prepared|cleared|opened|revealed|ran |pasted|sent |inserted|moved |duplicated|permissions of|undo:|redo:|commit message from|plugin reloaded|settings saved|settings reset|single feature|split into|macos menu bar vpn icon enabled)\b/i;

export function inferToastType(input) {
  if (input instanceof Error) return 'error';
  const text = String(input ?? '').trim();
  if (!text) return 'info';
  if (ERROR_PATTERN.test(text)) return 'error';
  if (WARNING_PATTERN.test(text)) return 'warning';
  if (SUCCESS_PATTERN.test(text)) return 'success';
  return 'info';
}

function normalizeType(type) {
  return VALID_TYPES.has(type) ? type : null;
}

function prefersReducedMotion(win) {
  try {
    return Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  } catch {
    return false;
  }
}

function safeShowPopover(region) {
  if (!region || typeof region.showPopover !== 'function') return;
  try {
    if (!region.matches?.(':popover-open')) region.showPopover();
  } catch {
    // Ignore when not attached or unsupported in test DOMs
  }
}

function safeHidePopover(region) {
  if (!region || typeof region.hidePopover !== 'function') return;
  try {
    if (region.matches?.(':popover-open')) region.hidePopover();
  } catch {
    // Ignore when already closed or unsupported
  }
}

export function createToastManager({
  region,
  politeLive = null,
  assertiveLive = null,
  doc = typeof document !== 'undefined' ? document : null,
  maxVisible = 4,
  onShow = null,
} = {}) {
  const logShown = (type, text) => {
    try {
      onShow?.({ type, text });
    } catch {
      // Logging must never break a notification
    }
  };
  const entries = new Map();
  let seq = 0;
  let lastOutsideFocus = null;

  const scheduleFrame = (fn) => {
    const raf = doc?.defaultView?.requestAnimationFrame ?? globalThis.requestAnimationFrame;
    if (typeof raf === 'function') return raf(fn);
    return setTimeout(fn, 0);
  };

  function announce(text, type) {
    if (!doc) return;
    if (typeof doc.ariaNotify === 'function') {
      try {
        doc.ariaNotify(text, { priority: type === 'error' ? 'high' : 'normal' });
        return;
      } catch {
        // Fall back to live region
      }
    }
    const target = type === 'error' ? (assertiveLive || politeLive) : politeLive;
    if (!target) return;
    target.textContent = '';
    setTimeout(() => {
      target.textContent = text;
    }, 10);
  }

  function syncRegionVisibility() {
    if (!region) return;
    if (entries.size > 0) {
      region.hidden = false;
      safeShowPopover(region);
    } else {
      safeHidePopover(region);
      region.hidden = true;
    }
  }

  function clearTimer(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function armTimer(entry) {
    clearTimer(entry);
    if (!Number.isFinite(entry.duration) || entry.duration <= 0) return;
    if (entry.hovered || entry.focused) return;
    entry.timer = setTimeout(() => dismiss(entry.id), entry.duration);
  }

  function restoreOrShiftFocus(removedEl) {
    if (!doc || !removedEl) return;
    const active = doc.activeElement;
    if (!active || !removedEl.contains(active)) return;
    const remaining = [...entries.values()].filter((e) => !e.leaving);
    const nextClose = remaining[0]?.closeBtn;
    if (nextClose && typeof nextClose.focus === 'function') {
      nextClose.focus();
      return;
    }
    if (lastOutsideFocus && lastOutsideFocus.isConnected && typeof lastOutsideFocus.focus === 'function') {
      lastOutsideFocus.focus();
    }
    lastOutsideFocus = null;
  }

  function finalizeRemove(entry) {
    clearTimer(entry);
    if (!entries.has(entry.id)) return;
    entries.delete(entry.id);
    restoreOrShiftFocus(entry.el);
    entry.el.remove();
    syncRegionVisibility();
  }

  function dismiss(id, { immediate = false } = {}) {
    const entry = entries.get(id);
    if (!entry || entry.leaving) return;
    entry.leaving = true;
    clearTimer(entry);

    if (immediate || prefersReducedMotion(doc?.defaultView)) {
      finalizeRemove(entry);
      return;
    }

    entry.el.classList.remove('visible');
    entry.el.classList.add('is-leaving');
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      finalizeRemove(entry);
    };
    entry.el.addEventListener('transitionend', finish, { once: true });
    setTimeout(finish, 180);
  }

  function dismissAll() {
    for (const id of [...entries.keys()]) {
      dismiss(id, { immediate: true });
    }
  }

  function evictIfFull() {
    const active = [...entries.values()].filter((e) => !e.leaving);
    while (active.length >= maxVisible) {
      const victimIdx = active.findIndex((e) => e.type !== 'error');
      const victim = active.splice(victimIdx === -1 ? 0 : victimIdx, 1)[0];
      if (victim) dismiss(victim.id, { immediate: true });
    }
  }

  function applyVisualType(entry, type, text) {
    const meta = TOAST_META[type] || TOAST_META.info;
    entry.type = type;
    entry.text = text;
    entry.el.className = `toast toast-${type}${entry.el.classList.contains('visible') ? ' visible' : ''}`;
    entry.el.dataset.toastType = type;
    entry.iconEl.className = `codicon codicon-${meta.icon}`;
    entry.msgEl.textContent = text;
  }

  if (region && doc) {
    region.addEventListener('focusin', (e) => {
      const from = e.relatedTarget;
      if (from && !region.contains(from)) {
        lastOutsideFocus = from;
      }
    });
  }

  function showToast(msg, opts) {
    if (!region || !doc) return null;
    const isErr = msg instanceof Error;
    const text = (isErr ? msg.message || 'Unknown error' : String(msg ?? '')).trim();
    if (!text) return null;

    const optObj = typeof opts === 'string' ? { type: opts } : (opts || {});
    const type = normalizeType(optObj.type) || (isErr ? 'error' : inferToastType(text));
    const meta = TOAST_META[type] || TOAST_META.info;
    const duration = optObj.duration !== undefined ? Number(optObj.duration) : meta.duration;
    const key = optObj.key || (/^Copying… \d+%$/.test(text) ? 'upload-progress' : null);

    // Update matching in-flight toast in place instead of spamming the stack.
    for (const entry of entries.values()) {
      if (entry.leaving) continue;
      if ((key && entry.key === key) || (entry.text === text && entry.type === type)) {
        const changed = entry.text !== text || entry.type !== type;
        if (!key) logShown(type, text); // a repeat of the same message; keyed toasts are progress updates
        entry.duration = duration;
        applyVisualType(entry, type, text);
        armTimer(entry);
        if (changed) announce(text, type);
        return entry.id;
      }
    }

    evictIfFull();

    const id = `toast-${++seq}`;
    logShown(type, text);
    const el = doc.createElement('div');
    el.className = `toast toast-${type}`;
    el.dataset.toastId = id;
    el.dataset.toastType = type;

    const iconWrap = doc.createElement('span');
    iconWrap.className = 'toast-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    const iconEl = doc.createElement('span');
    iconEl.className = `codicon codicon-${meta.icon}`;
    iconWrap.appendChild(iconEl);

    const body = doc.createElement('div');
    body.className = 'toast-body';
    const msgEl = doc.createElement('span');
    msgEl.className = 'toast-message';
    msgEl.textContent = text;
    body.appendChild(msgEl);
    if (optObj.action?.label && typeof optObj.action.onClick === 'function') {
      const actionBtn = doc.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'btn-sm secondary toast-action';
      actionBtn.textContent = String(optObj.action.label);
      actionBtn.addEventListener('click', () => {
        dismiss(id);
        optObj.action.onClick();
      });
      body.appendChild(actionBtn);
    }

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', 'Dismiss notification');
    closeBtn.title = 'Dismiss';
    const closeIcon = doc.createElement('span');
    closeIcon.className = 'codicon codicon-close';
    closeIcon.setAttribute('aria-hidden', 'true');
    closeBtn.appendChild(closeIcon);

    el.append(iconWrap, body, closeBtn);

    const entry = {
      id,
      key,
      type,
      text,
      duration,
      el,
      iconEl,
      msgEl,
      closeBtn,
      timer: null,
      hovered: false,
      focused: false,
      leaving: false,
    };

    closeBtn.addEventListener('click', () => dismiss(id));
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismiss(id);
      }
    });
    el.addEventListener('pointerenter', () => {
      entry.hovered = true;
      clearTimer(entry);
    });
    el.addEventListener('pointerleave', () => {
      entry.hovered = false;
      if (!entry.leaving) armTimer(entry);
    });
    el.addEventListener('focusin', () => {
      entry.focused = true;
      clearTimer(entry);
    });
    el.addEventListener('focusout', (e) => {
      if (!el.contains(e.relatedTarget)) {
        entry.focused = false;
        if (!entry.leaving) armTimer(entry);
      }
    });

    entries.set(id, entry);
    region.appendChild(el);
    syncRegionVisibility();

    if (prefersReducedMotion(doc.defaultView)) {
      el.classList.add('visible');
    } else {
      scheduleFrame(() => {
        if (!entry.leaving) el.classList.add('visible');
      });
    }

    armTimer(entry);
    announce(text, type);
    return id;
  }

  return { showToast, dismiss, dismissAll };
}
