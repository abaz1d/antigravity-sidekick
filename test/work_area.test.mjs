import assert from 'node:assert/strict';
import test from 'node:test';
import { envForHost, envFromText, ipInCidr, pickTabForView, pickupItems, targetsBehindRoutes } from '../src/ui/work_area.mjs';

test('pickTabForView keeps a fitting tab, else returns the last used one of that page', () => {
  const tabs = [
    { key: 'f', kind: 'file', _lastUsed: 9 },
    { key: 'd1', kind: 'db-table', _lastUsed: 2 },
    { key: 'd2', kind: 'db-query', _lastUsed: 5 },
  ];
  assert.equal(pickTabForView(tabs, 'f', 'db'), 'd2');
  assert.equal(pickTabForView(tabs, 'd1', 'db'), 'd1');
  assert.equal(pickTabForView(tabs, 'd1', 'git'), 'f');
  assert.equal(pickTabForView(tabs, 'f', 'vpn'), null);
  assert.equal(pickTabForView(tabs, 'f', 'unknown'), null);
});

test('environment comes from whole words only', () => {
  assert.equal(envFromText('prod-api'), 'production');
  assert.equal(envFromText('products db'), '');
  assert.equal(envFromText('non-prod'), '');
  assert.equal(envForHost({ tags: ['web', 'stg'], group: 'Production' }), 'staging', 'tags win over the group');
  assert.equal(envForHost({ tags: [], group: 'Production' }), 'production');
  assert.equal(envForHost(null), '');
});

test('routes match IPv4 targets and ignore full tunnels and names', () => {
  assert.ok(ipInCidr('10.24.1.15', '10.24.0.0/16'));
  assert.ok(!ipInCidr('10.25.1.15', '10.24.0.0/16'));
  assert.ok(ipInCidr('10.0.0.1', '10.0.0.1/32'));
  assert.ok(!ipInCidr('db.internal', '10.0.0.0/8'));
  const t = [{ address: '10.24.1.15' }, { address: '1.1.1.1' }, { address: 'db.internal' }];
  assert.equal(targetsBehindRoutes(t, ['10.24.0.0/16']).length, 1);
  assert.equal(targetsBehindRoutes(t, ['0.0.0.0/0']).length, 0);
});

test('pickupItems lists dirty repos first and skips clean ones', () => {
  const items = pickupItems({
    repos: [
      { name: 'api', git: { branch: 'main', totalChanges: 0, ahead: 2 } },
      { name: 'web', git: { branch: 'feat/x', totalChanges: 1, ahead: 0 } },
      { name: 'docs', git: { branch: 'main', totalChanges: 0, ahead: 0 } },
    ],
    runningTasks: ['dev'],
  });
  assert.deepEqual(items.map((i) => i.title), ['1 uncommitted change on feat/x', '2 commits to push on main', '1 task running']);
  assert.deepEqual(pickupItems(), []);
});
