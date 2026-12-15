// Editor groups, preview tabs, MRU order and reopen-closed (pure, DOM-free).
//
// All tabs stay in one `state.tabs` list, so everything that scans it (dirty check, session save,
// model cleanup) keeps working. A tab only carries `group`. `state.activeTabKey` is always the
// active tab of the focused group; `groups.otherKey` is the one shown in the other group.
// MAX_GROUPS is the only thing that limits the layout to two groups.

export const MAX_GROUPS = 2;
const MRU_LIMIT = 50;
const CLOSED_LIMIT = 20;

export function createGroups() {
  return { open: false, focus: 0, otherKey: null, lastKey: null, dir: 'row', ratio: 0.5, mru: [], closed: [] };
}

export const groupOf = (tab) => (tab?.group === 1 ? 1 : 0);

export function tabsInGroup(state, n = state.groups.focus) {
  return state.groups.open ? state.tabs.filter((t) => groupOf(t) === n) : n === 0 ? state.tabs.slice() : [];
}

function touchMru(g, key) {
  if (!key || g.mru[0] === key) return;
  g.mru = [key, ...g.mru.filter((k) => k !== key)].slice(0, MRU_LIMIT);
}

function collapse(state) {
  const g = state.groups;
  for (const t of state.tabs) delete t.group;
  g.open = false;
  g.focus = 0;
  g.otherKey = null;
}

/** Brings the group bookkeeping in line after anything changed `tabs` or `activeTabKey`. Idempotent. */
export function normalizeGroups(state) {
  const g = state.groups;
  if (g.open) {
    for (const t of state.tabs) if (t.group !== 0 && t.group !== 1) t.group = g.focus;
    let active = state.tabs.find((t) => t.key === state.activeTabKey) || null;
    if (active && active.group !== g.focus) {
      // A tab of the other group was activated: the focus moves there
      const leaving = g.focus;
      g.otherKey = state.tabs.some((t) => t.key === g.lastKey && t.group === leaving) ? g.lastKey : null;
      g.focus = active.group;
    }
    if (!active) {
      const mine = state.tabs.filter((t) => t.group === g.focus);
      state.activeTabKey = mine.length ? mine[mine.length - 1].key : null;
    }
    const other = state.tabs.filter((t) => t.group !== g.focus);
    if (!other.length) collapse(state);
    else if (!other.some((t) => t.key === g.otherKey)) g.otherKey = other[other.length - 1].key;
  }
  g.lastKey = state.activeTabKey;
  touchMru(g, state.activeTabKey);
}

/**
 * Splits the editor. With two or more tabs the active one moves to the new group; with a single tab
 * an empty focused group is opened so the next file lands there.
 */
export function splitGroups(state, dir = 'row') {
  const g = state.groups;
  g.dir = dir === 'column' ? 'column' : 'row';
  if (g.open) return true;
  const active = state.tabs.find((t) => t.key === state.activeTabKey);
  if (!active) return false;
  g.open = true;
  for (const t of state.tabs) t.group = 0;
  if (state.tabs.length > 1) {
    active.group = 1;
    const previous = g.mru.find((k) => k !== active.key && state.tabs.some((t) => t.key === k));
    g.otherKey = previous || state.tabs.find((t) => t !== active).key;
  } else {
    g.otherKey = active.key;
    state.activeTabKey = null;
  }
  g.focus = 1;
  g.lastKey = state.activeTabKey;
  return true;
}

/** A tab dragged to an edge of the single editor: it gets a new group on that side. */
export function splitWithTab(state, key, side) {
  const g = state.groups;
  const tab = state.tabs.find((t) => t.key === key);
  if (!tab || g.open || state.tabs.length < 2) return false;
  state.activeTabKey = key;
  if (!splitGroups(state, side === 'top' || side === 'bottom' ? 'column' : 'row')) return false;
  if (side === 'left' || side === 'top') {
    // The first group is the left / upper one
    for (const t of state.tabs) t.group = t === tab ? 0 : 1;
    g.focus = 0;
  }
  normalizeGroups(state);
  return true;
}

/**
 * A tab dragged to an edge of an editor that is already split: the two groups line up the other
 * way (side by side or stacked) and the tab's group takes the dragged-to side.
 */
export function relayoutWithTab(state, key, side) {
  const g = state.groups;
  const tab = state.tabs.find((t) => t.key === key);
  if (!g.open || !tab) return false;
  const dir = side === 'top' || side === 'bottom' ? 'column' : 'row';
  const wanted = side === 'left' || side === 'top' ? 0 : 1;
  const mine = groupOf(tab);
  if (g.dir === dir && mine === wanted) return false;
  if (mine !== wanted) {
    // Group 0 is always the left / upper one, so swapping places means swapping numbers
    for (const t of state.tabs) t.group = 1 - t.group;
    g.focus = 1 - g.focus;
  }
  g.dir = dir;
  state.activeTabKey = key;
  normalizeGroups(state);
  return true;
}

export function joinGroups(state) {
  collapse(state);
  normalizeGroups(state);
}

/** Gives the other group the focus. Returns false when there is nothing to switch to. */
export function focusGroup(state, n) {
  const g = state.groups;
  if (!g.open || n === g.focus || !g.otherKey) return false;
  const next = g.otherKey;
  g.otherKey = state.activeTabKey;
  state.activeTabKey = next;
  g.focus = n;
  g.lastKey = next;
  normalizeGroups(state);
  return true;
}

/** Moves a tab before `beforeKey` (or to the end) of group `toGroup` and activates it. */
export function moveTab(state, key, toGroup, beforeKey = null) {
  const g = state.groups;
  const tab = state.tabs.find((t) => t.key === key);
  if (!tab || toGroup < 0 || toGroup >= MAX_GROUPS || beforeKey === key) return false;
  if (!g.open && toGroup !== 0) {
    if (state.tabs.length < 2) return false;
    g.open = true;
    for (const t of state.tabs) t.group = 0;
    g.focus = 0;
  }
  const from = g.open ? groupOf(tab) : 0;
  state.tabs.splice(state.tabs.indexOf(tab), 1);
  const before = beforeKey ? state.tabs.findIndex((t) => t.key === beforeKey) : -1;
  if (before >= 0) state.tabs.splice(before, 0, tab);
  else state.tabs.push(tab);
  // Pinned tabs stay at the front of the list, as in VS Code
  const pinned = state.tabs.filter((t) => t.pinned);
  if (pinned.length) state.tabs.splice(0, state.tabs.length, ...pinned, ...state.tabs.filter((t) => !t.pinned));
  if (g.open) {
    if (from !== toGroup) {
      tab.group = toGroup;
      const left = state.tabs.filter((t) => t.group === from);
      const recent = g.mru.find((k) => left.some((t) => t.key === k));
      g.otherKey = recent || left[left.length - 1]?.key || null;
      g.focus = toGroup;
    } else if (toGroup !== g.focus) {
      g.otherKey = state.activeTabKey;
      g.focus = toGroup;
    }
  }
  state.activeTabKey = key;
  g.lastKey = key;
  normalizeGroups(state);
  return true;
}

/** The tab that takes over when `key` closes: its right neighbour in the same group, else the left one. */
export function neighbourAfterClose(state, key) {
  const tab = state.tabs.find((t) => t.key === key);
  if (!tab) return null;
  const list = tabsInGroup(state, state.groups.open ? groupOf(tab) : 0);
  const i = list.indexOf(tab);
  return list[i + 1] || list[i - 1] || null;
}

/** The preview (italic) tab of the focused group that a newly previewed file may replace. */
export function findReplaceablePreview(state, isDirty = () => false) {
  return tabsInGroup(state).find((t) => t.preview && !t.pinned && !isDirty(t)) || null;
}

export function rememberClosed(state, entry) {
  if (!entry) return;
  state.groups.closed.push(entry);
  if (state.groups.closed.length > CLOSED_LIMIT) state.groups.closed.shift();
}

export function popClosed(state) {
  return state.groups.closed.pop() || null;
}

/** Keys of the focused group, most recently used first (Ctrl+Tab order). */
export function mruKeys(state) {
  const keys = tabsInGroup(state).map((t) => t.key);
  const seen = state.groups.mru.filter((k) => keys.includes(k));
  return [...seen, ...keys.filter((k) => !seen.includes(k))];
}

export function serializeGroups(state) {
  const g = state.groups;
  return g.open ? { open: true, focus: g.focus, otherKey: g.otherKey, dir: g.dir, ratio: g.ratio } : undefined;
}

export function restoreGroups(state, saved) {
  const g = state.groups;
  g.open = Boolean(saved?.open);
  g.focus = g.open && saved.focus === 1 ? 1 : 0;
  g.otherKey = g.open ? saved.otherKey || null : null;
  if (saved?.dir === 'column' || saved?.dir === 'row') g.dir = saved.dir;
  if (saved?.ratio >= 0.2 && saved?.ratio <= 0.8) g.ratio = saved.ratio;
  // A saved tab without `group` belongs to the first one (only group 1 is written)
  if (g.open) for (const t of state.tabs) t.group = t.group === 1 ? 1 : 0;
  g.lastKey = state.activeTabKey;
}
