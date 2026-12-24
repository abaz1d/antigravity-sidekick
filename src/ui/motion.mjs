/**
 * Syncs open/close visibility for docked panels (`#sidebar` and `#terminalDrawer`)
 * using a brief `is-closing` compositor glide so adjacent Monaco/xterm panes resize
 * only once instead of reflowing every frame.
 */
export function createPanelVisibilitySync({ hiddenClass = 'collapsed', hideMode = 'class', timeoutMs = 150 } = {}) {
  let seq = 0;
  let timer = null;
  let cleanupListener = null;

  function cancel(el) {
    seq += 1;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    cleanupListener?.();
    cleanupListener = null;
    el?.classList?.remove('is-closing');
  }

  function isHidden(el) {
    return hideMode === 'hidden' ? Boolean(el.hidden) : el.classList.contains(hiddenClass);
  }

  function setHidden(el, hidden) {
    if (hideMode === 'hidden') el.hidden = hidden;
    else el.classList.toggle(hiddenClass, hidden);
  }

  return {
    sync(el, shouldHide, { animateClose = true } = {}) {
      if (!el) return;
      if (!shouldHide) {
        cancel(el);
        setHidden(el, false);
        return;
      }
      if (!animateClose) {
        cancel(el);
        setHidden(el, true);
        return;
      }
      if (el.classList.contains('is-closing')) return;
      if (isHidden(el)) {
        setHidden(el, true);
        return;
      }

      const win = el.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
      const hasBox = (el.offsetWidth || 0) > 0 && (el.offsetHeight || 0) > 0;
      if (!hasBox) {
        setHidden(el, true);
        return;
      }

      const myToken = ++seq;
      el.classList.add('is-closing');
      // Flush style so getAnimations() sees the newly triggered exit transition immediately
      try {
        win?.getComputedStyle?.(el)?.opacity;
      } catch {}

      const finish = () => {
        if (seq !== myToken || !el.classList.contains('is-closing')) return;
        cancel(el);
        setHidden(el, true);
      };

      const anims =
        typeof el.getAnimations === 'function'
          ? el.getAnimations().filter((a) => !a.effect?.target || a.effect.target === el)
          : null;

      if (anims && anims.length > 0) {
        Promise.allSettled(anims.map((a) => a.finished)).then(finish);
        timer = setTimeout(finish, Math.max(timeoutMs, 1200));
        return;
      }

      if (anims && anims.length === 0) {
        cancel(el);
        setHidden(el, true);
        return;
      }

      const onEnd = (e) => {
        if (e.target === el) finish();
      };
      el.addEventListener?.('transitionend', onEnd);
      cleanupListener = () => el.removeEventListener?.('transitionend', onEnd);
      timer = setTimeout(finish, timeoutMs);
    },
    cancel,
  };
}

export const ROW_STAGGER_MS = 14;
export const ROW_STAGGER_CAP = 8;
const MAX_ANIMATED_ROWS = 40;
const SYNC_ARM_MS = 600;
const ASYNC_ARM_MS = 8000;

const SIDEBAR_ROW_SELECTOR = [
  '.tree-row',
  '.sk-row',
  '.search-row',
  '.vpn-tunnel-row',
  '.vpn-peek-line',
  '.pf-tunnel-row',
  '.scm-graph-row',
  '.db-col-peek-row',
  '.db-tree-msg',
  '.db-tree-error',
].join(', ');

const SIDEBAR_EXPAND_TRIGGER_SELECTOR = [
  '[data-git-sec]',
  '[data-scm-graph-toggle]',
  '[data-graph-idx]',
  '[data-vpn-peek-row]',
  '[data-host-group]',
  '[data-host-tunnels]',
  '[data-api-group]',
  '[data-db-toggle]',
  '[data-pg-db-toggle]',
  '[data-mongo-db-toggle]',
  '[data-db-redis-ns]',
  '[data-db-peek]',
  '[data-svc-toggle]',
  '[data-svc-other-ports]',
  '.search-folder-row',
  '.search-file-row',
].join(', ');

function sidebarRowKey(el) {
  const d = el.dataset || {};
  if (d.rowKey) return `rk:${d.rowKey}`;
  if (d.key) return `k:${d.key}`;
  if (d.gitRel) return `gr:${d.gitWs || ''}:${d.staged || ''}:${d.gitRel}`;
  if (d.gitSec) return `gs:${d.gitSec}`;
  if (d.graphFile) return `gf:${d.graphWs || ''}:${d.graphHash || ''}:${d.graphFile}`;
  if (d.graphIdx !== undefined) return `gi:${d.graphWs || ''}:${d.graphIdx}`;
  if (d.vpnSelect) return `vs:${d.vpnSelect}`;
  if (d.hostGroup) return `hg:${d.hostGroup}`;
  if (d.hostId) return `hi:${d.hostId}`;
  if (d.snipId) return `si:${d.snipId}`;
  if (d.apiGroup) return `ag:${d.apiGroup}`;
  if (d.apiOpen) return `ao:${d.apiOpen}`;
  if (d.apiHist !== undefined) return `ah:${d.apiHist}`;
  if (d.dbConnRow) return `dc:${d.dbConnRow}`;
  if (d.pgDb) return `pg:${d.pgConn || ''}:${d.pgDb}`;
  if (d.mongoDb) return `mg:${d.mongoConn || ''}:${d.mongoDb}`;
  if (d.dbRedisNs) return `rn:${d.dbRedisNs}`;
  if (d.dbOpenTable) return `dt:${d.dbOpenTable}:${d.dbDatabase || ''}:${d.dbSchema || ''}:${d.dbTable || ''}`;
  if (d.svcToggle) return `st:${d.svcToggle}`;
  if (d.svcInspect) return `sp:${d.svcInspect}:${d.svcInspectId || ''}`;
  const parentHost = el.closest?.('[data-host-id]')?.dataset?.hostId || '';
  const parentVpn = el.closest?.('.vpn-tunnel-wrap')?.querySelector?.('[data-vpn-select]')?.dataset?.vpnSelect || '';
  const parentTable = el.closest?.('.db-table-item')?.querySelector?.('[data-db-open-table]')?.dataset?.dbTable || '';
  const scope = parentHost || parentVpn || parentTable;
  return `tx:${scope}:${el.className || ''}:${(el.textContent || '').trim().slice(0, 80)}`;
}

function isLoadingPlaceholder(el) {
  if (el.classList?.contains('placeholder')) return true;
  if (!el.matches?.('.db-tree-msg, .db-col-peek, .scm-commit-meta')) return false;
  return /^(loading|connecting)/i.test((el.textContent || '').trim());
}

function isAlreadyExpanded(trigger) {
  if (trigger.getAttribute?.('aria-expanded') === 'true') return true;
  if (trigger.dataset?.repoOpen === '1') return true;
  if (trigger.hasAttribute?.('data-graph-idx') && trigger.classList?.contains('expanded')) return true;
  return false;
}

/**
 * Watches `#sidebarBody` so expanding any group/folder/section/connection/peek in
 * non-Explorer sidebar views plays the same staggered `sk-row-enter` animation as Explorer.
 * Skips typing, scrolling, background polling, collapses, view switches, and Explorer itself.
 */
export function createSidebarRowEnterObserver(root, { now = () => Date.now() } = {}) {
  const win = root?.ownerDocument?.defaultView || (typeof window !== 'undefined' ? window : null);
  const MO = win?.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
  if (!root || !MO) return { disarm() {}, destroy() {} };

  let armed = false;
  let expiresAt = 0;
  let prevKeys = null;
  let awaitingAsync = false;

  function disarm() {
    armed = false;
    expiresAt = 0;
    prevKeys = null;
    awaitingAsync = false;
  }

  function snapshot() {
    const keys = new Set();
    root.querySelectorAll(SIDEBAR_ROW_SELECTOR).forEach((el) => keys.add(sidebarRowKey(el)));
    return keys;
  }

  function arm() {
    if (root.dataset?.scrollScope === 'side:explorer') return;
    prevKeys = snapshot();
    armed = true;
    awaitingAsync = false;
    expiresAt = now() + SYNC_ARM_MS;
  }

  function onClick(e) {
    const hit = e.target?.closest?.(SIDEBAR_EXPAND_TRIGGER_SELECTOR);
    if (!hit || !root.contains(hit)) return;
    const inner = e.target?.closest?.('button, [data-act], .row-action-btn, .scm-repo-chip');
    if (inner && inner !== hit && hit.contains(inner)) return;
    if (isAlreadyExpanded(hit)) return;
    arm();
  }

  function onKeydown(e) {
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'ArrowRight') return;
    const doc = root.ownerDocument;
    let target = e.target;
    if (e.key === 'ArrowRight') {
      const activeId = target?.getAttribute?.('aria-activedescendant');
      if (activeId && doc) target = doc.getElementById(activeId) || target;
      if (!target?.matches?.(SIDEBAR_EXPAND_TRIGGER_SELECTOR)) return;
      if (target.getAttribute?.('aria-expanded') !== 'false') return;
    } else {
      const hit = target?.closest?.(SIDEBAR_EXPAND_TRIGGER_SELECTOR);
      if (!hit || !root.contains(hit)) return;
      const inner = target?.closest?.('button, [data-act], .row-action-btn, .scm-repo-chip');
      if (inner && inner !== hit && hit.contains(inner)) return;
      if (isAlreadyExpanded(hit)) return;
    }
    arm();
  }

  const observer = new MO((mutations) => {
    if (!armed) return;
    if (now() > expiresAt || root.dataset?.scrollScope === 'side:explorer') {
      disarm();
      return;
    }
    if (!mutations.some((m) => m.addedNodes.length > 0)) return;

    const current = Array.from(root.querySelectorAll(SIDEBAR_ROW_SELECTOR));
    const added = current.filter((el) => !el.classList.contains('is-row-entering') && !prevKeys.has(sidebarRowKey(el)));

    let sawLoading = false;
    if (!awaitingAsync) {
      for (const m of mutations) {
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (isLoadingPlaceholder(n) || Array.from(n.querySelectorAll?.('.db-tree-msg, .db-col-peek, .scm-commit-meta, .placeholder') || []).some(isLoadingPlaceholder)) {
            sawLoading = true;
            break;
          }
        }
        if (sawLoading) break;
      }
    }

    if (!added.length) {
      if (sawLoading && !awaitingAsync) {
        awaitingAsync = true;
        expiresAt = now() + ASYNC_ARM_MS;
      }
      return;
    }

    const onlyLoading = added.every(isLoadingPlaceholder);
    const limit = Math.min(added.length, MAX_ANIMATED_ROWS);
    for (let i = 0; i < limit; i++) {
      const el = added[i];
      el.classList.add('is-row-entering');
      el.style.setProperty('--sk-stagger', `${Math.min(i, ROW_STAGGER_CAP) * ROW_STAGGER_MS}ms`);
    }

    if ((onlyLoading || sawLoading) && !awaitingAsync) {
      awaitingAsync = true;
      expiresAt = now() + ASYNC_ARM_MS;
      return;
    }
    disarm();
  });

  root.addEventListener('click', onClick, true);
  root.addEventListener('keydown', onKeydown, true);
  observer.observe(root, { childList: true, subtree: true });

  return {
    arm,
    disarm,
    destroy() {
      disarm();
      observer.disconnect();
      root.removeEventListener('click', onClick, true);
      root.removeEventListener('keydown', onKeydown, true);
    },
  };
}
