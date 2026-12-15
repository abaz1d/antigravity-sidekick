import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generateCommitPlan, gitCommitGroups } from '../src/workspace.mjs';
import { featureStem, groupByRelations } from '../src/split_relations.mjs';

function repo(initial) {
  const dir = mkdtempSync(join(tmpdir(), 'sk-rel-'));
  const g = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8' });
  const write = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  for (const [rel, text] of Object.entries(initial)) write(rel, text);
  g('add', '-A');
  g('commit', '-q', '-m', 'init');
  return { dir, g, write };
}

const payload = (plan) =>
  plan.groups.map((group) => ({
    message: group.message,
    relPaths: group.files.filter((f) => !f.hunkIds).map((f) => f.relPath),
    hunks: group.files.filter((f) => f.hunkIds).map((f) => ({ relPath: f.relPath, ids: f.hunkIds })),
  }));

const filler = 'abcdefghij'.split('').map((c) => `\t// ${c}`);
const mainGo = (first, last) => `package main\n\nfunc routes() {\n${[first, ...filler, last].filter(Boolean).join('\n')}\n}\n`;

test('two features spread over layer folders become two commits, shared file split by hunk', async () => {
  const { dir, g, write } = repo({
    'main.go': mainGo('', ''),
    'handler/pendaftar.go': 'package handler\n',
    'handler/auth.go': 'package handler\n',
    'service/pendaftar.go': 'package service\n',
    'repository/pendaftar.go': 'package repository\n',
  });
  try {
    write('main.go', mainGo('\tr.Get("/pendaftar/export", handler.ExportExcel)', '\tr.Use(middleware.RateLimit)'));
    write('handler/pendaftar.go', 'package handler\n\nfunc ExportExcel() {\n\tservice.Export()\n}\n');
    write('service/pendaftar.go', 'package service\n\nfunc Export() {\n\trepository.All()\n}\n');
    write('repository/pendaftar.go', 'package repository\n\nfunc All() {}\n');
    write('handler/auth.go', 'package handler\n\nfunc Login() {\n\tmiddleware.RateLimit()\n}\n');
    write('middleware/ratelimit.go', 'package middleware\n\nfunc RateLimit() {}\n');

    const plan = await generateCommitPlan(dir);
    const files = Object.fromEntries(plan.groups.map((gr) => [gr.scope, gr.files.map((f) => f.relPath).sort()]));
    assert.deepEqual(files, {
      pendaftar: ['handler/pendaftar.go', 'main.go', 'repository/pendaftar.go', 'service/pendaftar.go'],
      ratelimit: ['handler/auth.go', 'main.go', 'middleware/ratelimit.go'],
    });

    // Every file carries the change that belongs to its own commit, for the review in the panel
    const mainIn = (scope) => {
      const file = plan.groups.find((gr) => gr.scope === scope).files.find((f) => f.relPath === 'main.go');
      return file.hunks.filter((h) => file.hunkIds.includes(h.id)).map((h) => h.text).join('\n');
    };
    assert.match(mainIn('pendaftar'), /ExportExcel/);
    assert.doesNotMatch(mainIn('pendaftar'), /RateLimit/);
    assert.match(mainIn('ratelimit'), /RateLimit/);
    const added = plan.groups.flatMap((gr) => gr.files).find((f) => f.relPath === 'middleware/ratelimit.go');
    assert.match(added.diff, /\+func RateLimit/);

    await gitCommitGroups(dir, { groups: payload(plan) });
    assert.equal(g('rev-list', '--count', 'HEAD').trim(), '3');
    assert.equal(g('status', '--porcelain').trim(), '');
    assert.equal(readFileSync(join(dir, 'main.go'), 'utf-8').includes('middleware.RateLimit'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan previews never show secrets and stay bounded for huge files', async () => {
  const { dir, write } = repo({ 'README.md': '# x\n' });
  try {
    write('.env', 'API_TOKEN=super-secret-value\n');
    write('big.txt', `${Array.from({ length: 2000 }, (_, i) => `row ${i}`).join('\n')}\n`);
    const plan = await generateCommitPlan(dir);
    assert.doesNotMatch(JSON.stringify(plan), /super-secret-value/);
    const big = plan.groups.flatMap((gr) => gr.files).find((f) => f.relPath === 'big.txt');
    assert.ok(big.diff.split('\n').length <= 401);
    assert.match(big.diff, /truncated/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no relation between the changes keeps the path grouping', () => {
  const unit = (relPath, scope, line) => ({ relPath, scope, added: [line], removed: [], churn: 1 });
  assert.equal(groupByRelations([unit('a/x.mjs', 'a', 'const one = 1;'), unit('b/y.mjs', 'b', 'const two = 2;')]), null);
  // Same generic method name in two places is not a link
  assert.equal(
    groupByRelations([
      unit('a/x.go', 'a', 'func (s *S) Name() string {'),
      unit('b/y.go', 'b', '\treturn user.Name'),
    ]),
    null,
  );
  assert.equal(featureStem('api/service/pendaftar_service_test.go'), 'pendaftar');
  assert.equal(featureStem('api/main.go'), '');
});
