// Shared drag handling for resize sashes. A drag must end even when `pointerup` never arrives (button released
// outside the host iframe, context menu, lost capture); otherwise the sash keeps following the bare mouse.

export function wireSashDrag(el, { start, move, end } = {}) {
  let pointer = null;
  const win = typeof window !== 'undefined' ? window : null;
  const stop = () => {
    if (pointer === null) return;
    const id = pointer;
    pointer = null;
    el.classList.remove('dragging');
    win?.removeEventListener?.('pointerup', stop);
    win?.removeEventListener?.('pointercancel', stop);
    win?.removeEventListener?.('blur', stop);
    try {
      el.releasePointerCapture?.(id);
    } catch {}
    end?.();
  };
  el.onpointerdown = (e) => {
    if (e.button > 0) return; // primary button only: a right-click menu swallows the pointerup
    e.preventDefault?.();
    pointer = e.pointerId ?? 0;
    el.classList.add('dragging');
    win?.addEventListener?.('pointerup', stop);
    win?.addEventListener?.('pointercancel', stop);
    win?.addEventListener?.('blur', stop);
    try {
      el.setPointerCapture?.(pointer);
    } catch {}
    start?.(e);
  };
  el.onpointermove = (e) => {
    if (pointer === null) return;
    if (e.buttons !== undefined && !(e.buttons & 1)) return stop(); // released without us hearing about it
    move?.(e);
  };
  el.onpointerup = stop;
  el.onpointercancel = stop;
  el.onlostpointercapture = stop;
}
