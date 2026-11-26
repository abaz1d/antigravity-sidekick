/**
 * Pure VS Code / Antigravity IDE editor-tab batch close & pin helpers.
 */

export function selectTabKeysToClose(tabs, mode, targetKey, isDirtyFn = () => false) {
  if (!Array.isArray(tabs) || tabs.length === 0) return [];
  const idx = tabs.findIndex((t) => t.key === targetKey);

  if (mode === 'close') {
    return idx >= 0 ? [tabs[idx].key] : [];
  }
  if (mode === 'others') {
    if (idx === -1) return [];
    return tabs.filter((t) => t.key !== targetKey && !t.pinned).map((t) => t.key);
  }
  if (mode === 'right') {
    if (idx === -1) return [];
    return tabs
      .slice(idx + 1)
      .filter((t) => !t.pinned)
      .map((t) => t.key);
  }
  if (mode === 'saved') {
    return tabs.filter((t) => !t.pinned && !isDirtyFn(t)).map((t) => t.key);
  }
  if (mode === 'all') {
    const unpinned = tabs.filter((t) => !t.pinned).map((t) => t.key);
    return unpinned.length > 0 ? unpinned : tabs.map((t) => t.key);
  }
  return [];
}

/**
 * Toggles `pinned` on `targetKey` and keeps pinned tabs grouped at the left
 * while preserving relative order inside both groups (VS Code parity).
 */
export function toggleTabPinned(tabs, targetKey) {
  if (!Array.isArray(tabs)) return false;
  const tab = tabs.find((t) => t.key === targetKey);
  if (!tab) return false;
  tab.pinned = !tab.pinned;
  const pinned = tabs.filter((t) => t.pinned);
  const regular = tabs.filter((t) => !t.pinned);
  tabs.splice(0, tabs.length, ...pinned, ...regular);
  return tab.pinned;
}
