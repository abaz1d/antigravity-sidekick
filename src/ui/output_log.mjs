/**
 * Output log: the notifications (toasts) shown in this session, newest last.
 * Lightweight on purpose: a capped in-memory buffer, no timers, no polling. Identical
 * consecutive messages are folded into one entry with a repeat count.
 */

const VALID_TYPES = new Set(['error', 'warning', 'success', 'info']);

export function createOutputLog({ max = 500, maxTextLength = 4000, now = () => Date.now() } = {}) {
  let items = [];
  let seq = 0;
  const listeners = new Set();

  function emit() {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // A broken listener must never break logging
      }
    }
  }

  return {
    add({ type = 'info', text } = {}) {
      const msg = String(text ?? '').trim();
      if (!msg) return null;
      const kind = VALID_TYPES.has(type) ? type : 'info';
      const clipped = msg.length > maxTextLength ? `${msg.slice(0, maxTextLength)}…` : msg;
      const last = items[items.length - 1];
      if (last && last.type === kind && last.text === clipped) {
        last.count += 1;
        last.at = now();
        emit();
        return last;
      }
      const entry = { id: ++seq, type: kind, text: clipped, at: now(), count: 1 };
      items.push(entry);
      if (items.length > max) items = items.slice(items.length - max);
      emit();
      return entry;
    },

    /** filter: 'all' | 'error' | 'warning' */
    entries(filter = 'all') {
      if (filter === 'error' || filter === 'warning') return items.filter((e) => e.type === filter);
      return items.slice();
    },

    counts() {
      let error = 0;
      let warning = 0;
      for (const e of items) {
        if (e.type === 'error') error += 1;
        else if (e.type === 'warning') warning += 1;
      }
      return { error, warning, total: items.length };
    },

    clear() {
      if (items.length === 0) return;
      items = [];
      emit();
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
