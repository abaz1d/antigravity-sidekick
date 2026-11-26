import test from 'node:test';
import assert from 'node:assert/strict';
import { selectTabKeysToClose, toggleTabPinned } from '../src/ui/tab_actions.mjs';

test('selectTabKeysToClose matches VS Code semantics for close, others, right, saved, and all', () => {
  const tabs = [
    { key: 'a', pinned: true, dirty: false },
    { key: 'b', pinned: false, dirty: false },
    { key: 'c', pinned: false, dirty: true },
    { key: 'd', pinned: false, dirty: false },
  ];
  const isDirty = (t) => Boolean(t.dirty);

  assert.deepEqual(selectTabKeysToClose(tabs, 'close', 'a', isDirty), ['a']);
  assert.deepEqual(selectTabKeysToClose(tabs, 'others', 'b', isDirty), ['c', 'd']);
  assert.deepEqual(selectTabKeysToClose(tabs, 'right', 'b', isDirty), ['c', 'd']);
  assert.deepEqual(selectTabKeysToClose(tabs, 'right', 'd', isDirty), []);
  assert.deepEqual(selectTabKeysToClose(tabs, 'saved', 'b', isDirty), ['b', 'd']);
  assert.deepEqual(selectTabKeysToClose(tabs, 'all', 'b', isDirty), ['b', 'c', 'd']);

  // When every tab is pinned, Close All still closes all tabs
  const allPinned = [
    { key: 'x', pinned: true },
    { key: 'y', pinned: true },
  ];
  assert.deepEqual(selectTabKeysToClose(allPinned, 'all', 'x', isDirty), ['x', 'y']);
});

test('toggleTabPinned groups pinned tabs on the left while preserving relative order', () => {
  const tabs = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  assert.equal(toggleTabPinned(tabs, 'c'), true);
  assert.deepEqual(
    tabs.map((t) => `${t.key}:${Boolean(t.pinned)}`),
    ['c:true', 'a:false', 'b:false'],
  );
  assert.equal(toggleTabPinned(tabs, 'b'), true);
  assert.deepEqual(
    tabs.map((t) => `${t.key}:${Boolean(t.pinned)}`),
    ['c:true', 'b:true', 'a:false'],
  );
  assert.equal(toggleTabPinned(tabs, 'c'), false);
  assert.deepEqual(
    tabs.map((t) => `${t.key}:${Boolean(t.pinned)}`),
    ['b:true', 'c:false', 'a:false'],
  );
});
