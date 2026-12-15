import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addGroup,
  buildCommitPayload,
  createPlanState,
  groupPatch,
  mergeGroup,
  moveFile,
  moveGroup,
  moveHunk,
  removeGroup,
  renderPlanHtml,
  splitFileByHunks,
} from '../src/ui/split_plan.mjs';

const hunks = [
  { id: '0:a', header: '@@ -1,3 +1,3 @@', add: 1, del: 1, preview: ['-x', '+y'] },
  { id: '1:b', header: '@@ -30,3 +30,3 @@', add: 1, del: 1, preview: ['-p', '+q'] },
];
const serverPlan = () => ({
  batchId: 'B1',
  target: 'working-tree',
  groups: [
    {
      scope: 'api',
      message: 'feat(api): a\n\nBatch: B1 (1/2)',
      files: [
        { relPath: 'src/api.mjs', code: 'M', add: 2, del: 2, hunks },
        { relPath: 'src/api_util.mjs', code: 'A', add: 5, del: 0 },
      ],
    },
    { scope: 'docs', message: 'docs: b\n\nBatch: B1 (2/2)', files: [{ relPath: 'README.md', code: 'M', add: 1, del: 0 }] },
  ],
});

test('moving files between commits and leaving them out', () => {
  const plan = createPlanState('/ws', serverPlan());
  const [g1, g2] = plan.groups.map((g) => g.key);
  moveFile(plan, 'src/api_util.mjs', g2);
  assert.ok(plan.groups.every((g) => g.stale));
  moveFile(plan, 'README.md', '__out__');
  const payload = buildCommitPayload(plan);
  assert.deepEqual(payload.map((p) => p.relPaths), [['src/api.mjs'], ['src/api_util.mjs']]);
  assert.equal(plan.files.find((f) => f.relPath === 'README.md').group, null);
  assert.equal(g1, 'g1');
});

test('hunks can be split across commits and collapse back when reunited', () => {
  const plan = createPlanState('/ws', serverPlan());
  const g2 = plan.groups[1].key;
  splitFileByHunks(plan, 'src/api.mjs');
  moveHunk(plan, 'src/api.mjs', '1:b', g2);
  let payload = buildCommitPayload(plan);
  assert.deepEqual(payload[0].hunks, [{ relPath: 'src/api.mjs', ids: ['0:a'] }]);
  assert.deepEqual(payload[1].hunks, [{ relPath: 'src/api.mjs', ids: ['1:b'] }]);
  assert.ok(!payload[0].relPaths.includes('src/api.mjs'));

  moveHunk(plan, 'src/api.mjs', '1:b', plan.groups[0].key);
  const file = plan.files.find((f) => f.relPath === 'src/api.mjs');
  assert.equal(file.hunkGroups, null, 'all hunks in one commit becomes a whole-file move again');
  payload = buildCommitPayload(plan);
  assert.ok(payload[0].relPaths.includes('src/api.mjs'));
  assert.equal(payload[0].hunks, undefined);
});

test('new, merged, reordered and removed commits; Batch trailers are renumbered', () => {
  const plan = createPlanState('/ws', serverPlan());
  const [g1, g2] = plan.groups.map((g) => g.key);
  const g3 = addGroup(plan);
  moveFile(plan, 'src/api_util.mjs', g3);
  plan.groups.find((g) => g.key === g3).message = 'feat: util';
  moveGroup(plan, g3, -2);
  assert.deepEqual(plan.groups.map((g) => g.key), [g3, g1, g2]);
  let payload = buildCommitPayload(plan);
  assert.equal(payload[0].message, 'feat: util');
  assert.match(payload[1].message, /Batch: B1 \(2\/3\)$/);
  assert.match(payload[2].message, /Batch: B1 \(3\/3\)$/);

  mergeGroup(plan, g2, g1);
  assert.deepEqual(buildCommitPayload(plan)[1].relPaths.sort(), ['README.md', 'src/api.mjs']);

  removeGroup(plan, g3);
  payload = buildCommitPayload(plan);
  assert.equal(payload.length, 1);
  assert.match(payload[0].message, /Batch: B1 \(1\/1\)$/);
  assert.equal(plan.files.find((f) => f.relPath === 'src/api_util.mjs').group, null);
});

test('empty or unchecked commits are skipped and a missing message is reported', () => {
  const plan = createPlanState('/ws', serverPlan());
  addGroup(plan);
  plan.groups[1].included = false;
  assert.equal(buildCommitPayload(plan).length, 1);
  plan.groups[0].message = '  ';
  assert.throws(() => buildCommitPayload(plan), /Enter a commit message for commit 1/);
});

test('renders file rows, hunk toggles, the left-out bucket and escapes names', () => {
  const res = serverPlan();
  res.groups[1].files.push({ relPath: 'docs/<b>.md', code: 'A', add: 1, del: 0 });
  const plan = createPlanState('/ws', res);
  moveFile(plan, 'README.md', '__out__');
  const html = renderPlanHtml(plan);
  assert.match(html, /data-plan-hunks="src\/api\.mjs"/);
  assert.match(html, /Left out · stays uncommitted \(1\)/);
  assert.ok(html.includes('&lt;b&gt;.md'));
  assert.ok(!html.includes('<b>.md'));
  assert.match(html, /Commit 2 Groups/);
});

test('createPlanState merges server-split hunks across groups and renders Regenerate Stale action', () => {
  const plan = createPlanState('/ws', {
    batchId: 'B2',
    target: 'working-tree',
    groups: [
      {
        scope: 'db',
        message: 'feat(db): update db',
        files: [
          { relPath: 'src/db.mjs', code: 'M', add: 4, del: 1 },
          { relPath: 'src/ui/styles.css', code: 'M', add: 3, del: 0, hunkIds: ['0:a'], hunks },
        ],
      },
      {
        scope: 'terminal',
        message: 'feat(terminal): update term',
        files: [
          { relPath: 'src/ui/styles.css', code: 'M', add: 2, del: 1, hunkIds: ['1:b'], hunks },
        ],
      },
    ],
  });
  const cssEntries = plan.files.filter((f) => f.relPath === 'src/ui/styles.css');
  assert.equal(cssEntries.length, 1);
  assert.deepEqual(cssEntries[0].hunkGroups, { '0:a': 'g1', '1:b': 'g2' });
  const payload = buildCommitPayload(plan);
  assert.deepEqual(payload[0].hunks, [{ relPath: 'src/ui/styles.css', ids: ['0:a'] }]);
  assert.deepEqual(payload[1].hunks, [{ relPath: 'src/ui/styles.css', ids: ['1:b'] }]);

  moveFile(plan, 'src/db.mjs', 'g2');
  const html = renderPlanHtml(plan);
  assert.match(html, /id="commitPlanRegenStale"/);
  assert.match(html, /Regenerate Stale \(2\)/);
});

test('each file shows its change and a commit can be read as one patch', () => {
  const withText = [
    { ...hunks[0], text: '@@ -1,3 +1,3 @@\n-x\n+y <top>\n' },
    { ...hunks[1], text: '@@ -30,3 +30,3 @@\n-p\n+q\n' },
  ];
  const plan = createPlanState('/ws', {
    batchId: 'B3',
    groups: [
      {
        scope: 'a',
        message: 'a',
        files: [
          { relPath: 'src/shared.mjs', code: 'M', add: 1, del: 1, hunkIds: ['0:a'], hunks: [withText[0], hunks[1]] },
          { relPath: 'src/new.mjs', code: 'A', add: 1, del: 0, diff: 'diff --git a/src/new.mjs b/src/new.mjs\n--- /dev/null\n+++ b/src/new.mjs\n@@ -0,0 +1 @@\n+fresh' },
        ],
      },
      {
        scope: 'b',
        message: 'b',
        files: [{ relPath: 'src/shared.mjs', code: 'M', add: 1, del: 1, hunkIds: ['1:b'], hunks: [hunks[0], withText[1]] }],
      },
    ],
  });
  const [g1, g2] = plan.groups.map((g) => g.key);
  assert.equal(groupPatch(plan, g1), [
    'diff --git a/src/shared.mjs b/src/shared.mjs',
    '@@ -1,3 +1,3 @@', '-x', '+y <top>',
    'diff --git a/src/new.mjs b/src/new.mjs',
    '@@ -0,0 +1 @@', '+fresh',
  ].join('\n'));
  assert.match(groupPatch(plan, g2), /\+q$/);
  assert.doesNotMatch(groupPatch(plan, g2), /\+y/);

  plan.expanded.add(`${g1}\u0000src/shared.mjs`);
  plan.expanded.add(`${g1}\u0000src/new.mjs`);
  const html = renderPlanHtml(plan);
  assert.match(html, /data-plan-view="g1"/);
  assert.match(html, /\+y &lt;top&gt;/);
  assert.match(html, /<span class="add">\+fresh<\/span>/);
  assert.ok(!html.includes('<top>'));
});
