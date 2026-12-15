import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGroups,
  findReplaceablePreview,
  joinGroups,
  moveTab,
  neighbourAfterClose,
  normalizeGroups,
  popClosed,
  rememberClosed,
  relayoutWithTab,
  restoreGroups,
  serializeGroups,
  splitGroups,
  splitWithTab,
  tabsInGroup,
} from '../src/ui/editor_groups.mjs';

const tab = (key, extra = {}) => ({ key, kind: 'file', ...extra });
const make = (keys, activeTabKey = keys.at(-1)) => {
  const state = { tabs: keys.map((k) => tab(k)), activeTabKey, groups: createGroups() };
  normalizeGroups(state);
  return state;
};
const keys = (tabs) => tabs.map((t) => t.key);

test('split moves the active tab to a second group and join brings everything back', () => {
  const state = make(['a', 'b'], 'b');
  splitGroups(state, 'column');
  assert.equal(state.groups.open, true);
  assert.equal(state.groups.dir, 'column');
  assert.equal(state.groups.focus, 1);
  assert.deepEqual(keys(tabsInGroup(state)), ['b']);
  assert.deepEqual(keys(tabsInGroup(state, 0)), ['a']);
  joinGroups(state);
  assert.equal(state.groups.open, false);
  assert.deepEqual(keys(tabsInGroup(state)).sort(), ['a', 'b']);
});

test('activating a tab of the other group moves the focus there', () => {
  const state = make(['a', 'b'], 'b');
  splitGroups(state, 'row');
  state.activeTabKey = 'a';
  normalizeGroups(state);
  assert.equal(state.groups.focus, 0);
  assert.equal(state.groups.otherKey, 'b');
});

test('the split collapses once a group has no tab left', () => {
  const state = make(['a', 'b'], 'b');
  splitGroups(state, 'row');
  moveTab(state, 'b', 0);
  normalizeGroups(state);
  assert.equal(state.groups.open, false);
});

test('closing picks a neighbour of the same group', () => {
  const state = make(['a', 'b', 'c'], 'c');
  splitGroups(state, 'row');
  assert.equal(neighbourAfterClose(state, 'c'), null);
  state.activeTabKey = 'b';
  normalizeGroups(state);
  assert.equal(neighbourAfterClose(state, 'b')?.key, 'a');
});

test('a saved layout restores tabs without `group` into the first group', () => {
  const state = make(['a', 'b'], 'b');
  splitGroups(state, 'row');
  const saved = serializeGroups(state);
  const restored = { tabs: [tab('a'), tab('b', { group: 1 })], activeTabKey: 'b', groups: createGroups() };
  restoreGroups(restored, saved);
  normalizeGroups(restored);
  assert.equal(restored.groups.open, true);
  assert.deepEqual(keys(tabsInGroup(restored, 0)), ['a']);
  assert.deepEqual(keys(tabsInGroup(restored, 1)), ['b']);
});

test('only a clean, unpinned preview tab is replaced', () => {
  const state = make(['a']);
  state.tabs.push(tab('p', { preview: true }));
  state.activeTabKey = 'p';
  normalizeGroups(state);
  assert.equal(findReplaceablePreview(state, () => false)?.key, 'p');
  assert.ok(!findReplaceablePreview(state, () => true));
  state.tabs[1].pinned = true;
  assert.ok(!findReplaceablePreview(state, () => false));
});

test('closed editors come back most recent first', () => {
  const state = make(['a']);
  rememberClosed(state, { kind: 'file', workspace: '/w', relPath: 'one' });
  rememberClosed(state, { kind: 'file', workspace: '/w', relPath: 'two' });
  assert.equal(popClosed(state).relPath, 'two');
  assert.equal(popClosed(state).relPath, 'one');
  assert.ok(!popClosed(state));
});

test('a tab dropped on an edge gets its own group on that side', () => {
  const right = make(['a', 'b', 'c'], 'c');
  assert.equal(splitWithTab(right, 'a', 'right'), true);
  assert.deepEqual([right.groups.dir, right.groups.focus, right.activeTabKey], ['row', 1, 'a']);
  assert.deepEqual(keys(tabsInGroup(right, 0)), ['b', 'c']);

  const top = make(['a', 'b', 'c'], 'c');
  assert.equal(splitWithTab(top, 'b', 'top'), true);
  assert.deepEqual([top.groups.dir, top.groups.focus], ['column', 0]);
  assert.deepEqual(keys(tabsInGroup(top, 0)), ['b']);
  assert.deepEqual(keys(tabsInGroup(top, 1)), ['a', 'c']);

  assert.equal(splitWithTab(top, 'a', 'left'), false, 'already split');
  assert.equal(splitWithTab(make(['a']), 'a', 'right'), false, 'a single tab has nothing to split from');
});

test('a tab dragged across an existing split re-arranges the two groups', () => {
  const state = make(['a', 'b', 'c'], 'c');
  splitGroups(state, 'row'); // c on the right, a and b on the left
  assert.equal(relayoutWithTab(state, 'c', 'bottom'), true);
  assert.deepEqual([state.groups.dir, keys(tabsInGroup(state, 0)), keys(tabsInGroup(state, 1))], ['column', ['a', 'b'], ['c']]);
  assert.equal(state.activeTabKey, 'c');

  // Dragging a tab of the upper group to the bottom swaps who is on top
  assert.equal(relayoutWithTab(state, 'a', 'bottom'), true);
  assert.deepEqual([keys(tabsInGroup(state, 0)), keys(tabsInGroup(state, 1))], [['c'], ['a', 'b']]);
  assert.equal(state.activeTabKey, 'a');

  assert.equal(relayoutWithTab(state, 'a', 'bottom'), false, 'nothing changes');
  assert.equal(relayoutWithTab(make(['a', 'b']), 'a', 'top'), false, 'not split');
});
