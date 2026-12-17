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
