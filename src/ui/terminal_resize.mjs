/**
 * Terminal panel resizing, like VS Code: the width of the terminals list (right side) and the border
 * between split terminals. Pure helpers plus tiny localStorage persistence (best effort: a viewer whose
 * storage is unavailable simply starts from the defaults).
 */

export const SIDEBAR_DEFAULT_WIDTH = 176;
export const SIDEBAR_MIN_WIDTH = 120;
export const SIDEBAR_MAX_WIDTH = 480;
export const SPLIT_MIN_WIDTH = 80;

const SIDEBAR_KEY = 'sidekick:terminalSidebarWidth';
const SPLIT_KEY = 'sidekick:terminalSplitWeights';

function store() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

/** The list keeps at least SIDEBAR_MIN_WIDTH and never takes more than 60% of the panel (or SIDEBAR_MAX_WIDTH). */
export function clampSidebarWidth(width, bodyWidth = 0) {
  const w = Number(width);
  if (!Number.isFinite(w)) return SIDEBAR_DEFAULT_WIDTH;
  const cap = bodyWidth > 0 ? Math.floor(bodyWidth * 0.6) : SIDEBAR_MAX_WIDTH;
  const max = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, cap));
  return Math.round(Math.max(SIDEBAR_MIN_WIDTH, Math.min(max, w)));
}

/** A sash moves the border between two neighbouring panes: one grows by what the other loses, neither goes under `min`. */
export function resizeAdjacent(widths, index, delta, min = SPLIT_MIN_WIDTH) {
  const out = widths.slice();
  const left = out[index];
  const right = out[index + 1];
  if (!(left >= 0) || !(right >= 0)) return out;
  const lo = Math.min(0, min - left); // dragging left: `left` may shrink down to its minimum
  const hi = Math.max(0, right - min); // dragging right: `right` may shrink down to its minimum
  const d = Math.max(lo, Math.min(hi, Number(delta) || 0));
  out[index] = left + d;
  out[index + 1] = right - d;
  return out;
}

/** Widths in px -> fractions that add up to 1 (null when the widths are unusable, e.g. nothing is laid out yet). */
export function toWeights(widths) {
  const total = widths.reduce((a, b) => a + b, 0);
  if (!(total > 0) || widths.some((w) => !(w > 0))) return null;
  return widths.map((w) => w / total);
}

export function equalWeights(count) {
  return Array.from({ length: count }, () => 1 / count);
}

/** The weights when they fit `count` panes, else null. */
export function normalizeWeights(weights, count) {
  if (!Array.isArray(weights) || weights.length !== count) return null;
  if (!weights.every((w) => Number.isFinite(w) && w > 0.01)) return null;
  return weights.slice();
}

export function loadSidebarWidth() {
  try {
    const n = Number(JSON.parse(store()?.getItem(SIDEBAR_KEY) || 'null'));
    if (Number.isFinite(n) && n > 0) return clampSidebarWidth(n);
  } catch {
    // storage unavailable or corrupt
  }
  return SIDEBAR_DEFAULT_WIDTH;
}

export function saveSidebarWidth(width) {
  try {
    store()?.setItem(SIDEBAR_KEY, JSON.stringify(clampSidebarWidth(width)));
  } catch {
    // storage unavailable
  }
}

/** Last split proportions used for a group of `count` terminals (a new split starts from them). */
export function loadSplitWeights(count) {
  try {
    const all = JSON.parse(store()?.getItem(SPLIT_KEY) || 'null');
    return normalizeWeights(all?.[count], count);
  } catch {
    return null;
  }
}

export function saveSplitWeights(count, weights) {
  const ok = normalizeWeights(weights, count);
  if (!ok) return;
  try {
    const s = store();
    if (!s) return;
    let all = {};
    try {
      all = JSON.parse(s.getItem(SPLIT_KEY) || '{}') || {};
    } catch {
      all = {};
    }
    all[count] = ok.map((w) => Math.round(w * 1000) / 1000);
    s.setItem(SPLIT_KEY, JSON.stringify(all));
  } catch {
    // storage unavailable
  }
}
