import test from 'node:test';
import assert from 'node:assert/strict';
import { shortDirNames } from '../src/ui/services_view.mjs';

const names = (dirs, ws) => [...shortDirNames(dirs, ws).values()];

test('terminal titles keep only what tells the folders apart', () => {
  assert.deepEqual(names(['shop-mobile-admin-2026', 'shop-mobile-public-2026', 'web-shop-2026'], 'shop-2026'), ['admin', 'public', 'web']);
  assert.deepEqual(names(['frontend', 'backend'], 'app'), ['frontend', 'backend']);
});

test('a folder keeps its whole path when no distinct word is left', () => {
  assert.deepEqual(names(['web', 'web-admin'], 'app'), ['web', 'admin']);
  assert.deepEqual(names(['apps/api', 'tools/api'], 'mono'), ['apps/api', 'tools/api']);
  assert.deepEqual(names(['', 'app-2026'], 'app-2026'), ['app-2026']);
});
