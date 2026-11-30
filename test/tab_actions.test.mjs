import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeSessionTabsOnConflict,
  selectTabKeysToClose,
  sessionTabKey,
  toggleTabPinned,
} from '../src/ui/tab_actions.mjs';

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

test('mergeSessionTabsOnConflict keeps remote and local tab closures closed without dropping concurrent opens', () => {
  const ws = '/proj';
  const tabA = { kind: 'file', workspace: ws, relPath: 'a.js' };
  const tabB = { kind: 'file', workspace: ws, relPath: 'b.js' };
  const tabC = { kind: 'file', workspace: ws, relPath: 'c.js' };
  const tabD = { kind: 'diff', workspace: ws, relPath: 'd.js', staged: true };

  // Remote closed tabB while stale local panel still had [A, B]
  assert.deepEqual(
    mergeSessionTabsOnConflict([tabA, tabB], [tabA, tabB], [tabA]).map(sessionTabKey),
    [`file:${ws}::a.js`],
  );

  // Remote closed tabB while local panel concurrently opened tabC and kept a draft on tabA
  const tabADraft = { ...tabA, draft: 'edited' };
  const merged = mergeSessionTabsOnConflict([tabA, tabB], [tabADraft, tabB, tabC], [tabA, tabD]);
  assert.deepEqual(
    merged.map(sessionTabKey),
    [`file:${ws}::a.js`, `diff:${ws}::staged:d.js`, `file:${ws}::c.js`],
  );
  assert.equal(merged[0].draft, 'edited');

  // Local closed tabA while remote opened tabC
  assert.deepEqual(
    mergeSessionTabsOnConflict([tabA, tabB], [tabB], [tabA, tabB, tabC]).map(sessionTabKey),
    [`file:${ws}::b.js`, `file:${ws}::c.js`],
  );
});
