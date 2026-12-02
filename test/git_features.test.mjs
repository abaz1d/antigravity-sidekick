import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { diffLines, splitLines, selectedChangesPatch, sideBySideRows, inlineRows, quickDiffMarkers, intraLineRange } from '../src/ui/line_diff.mjs';
import {
  gitFileSides,
  gitApplyPatch,
  gitCommitFiles,
  gitLogPage,
  gitStashList,
  gitOperation,
  remoteToWebBase,
  buildRemoteWebUrl,
  gitRemoteUrl,
} from '../src/git_extra.mjs';
import {
  isSecretFile,
  detectCommitLanguage,
  ticketFromBranch,
  generateCommitMessage,
  generateCommitPlan,
  gitCommitGroups,
  buildAgentCommitContext,
  hydrateAgentCommitPlan,
  getGitStatus,
} from '../src/workspace.mjs';
import { groupFilesByFeature, buildCommitSuggestions, assetFamilyKey, assetFamilies } from '../src/commit_message.mjs';
import { computeGraphLanes, commitLengthHint, pushCommitHistory, autolinkCommitMessage } from '../src/ui/git_ui.mjs';
import { findConflicts, resolveConflictText } from '../src/ui/editor_git.mjs';
import { blockActionsFor, diffModeForTab, prepareDiffModel } from '../src/ui/diff_view.mjs';

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'sk-git-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@e.st');
  g('config', 'user.name', 'Tester');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.autocrlf', 'false');
  return { dir, g };
}

test('diffLines reproduces b for random edits', () => {
  const rnd = (n) => Math.floor(Math.random() * n);
  for (let t = 0; t < 500; t++) {
    const a = Array.from({ length: rnd(25) }, () => `l${rnd(5)}`);
    const b = a.slice();
    for (let k = 0; k < rnd(5); k++) {
      const i = rnd(b.length + 1);
      const op = rnd(3);
      if (op === 0) b.splice(i, 0, `n${rnd(5)}`);
      else if (op === 1) b.splice(i, 1);
      else b[i] = `m${rnd(5)}`;
    }
    const out = [];
    let ai = 0;
    for (const c of diffLines(a, b)) {
      while (ai < c.aStart) out.push(a[ai++]);
      for (let i = c.bStart; i < c.bEnd; i++) out.push(b[i]);
      ai = c.aEnd;
    }
    while (ai < a.length) out.push(a[ai++]);
    assert.deepEqual(out, b);
  }
});

test('rows, quick diff markers and intra-line ranges', () => {
  const a = ['a', 'b', 'c'];
  const b = ['a', 'B', 'c', 'd'];
  const ch = diffLines(a, b);
  assert.equal(ch.length, 2);
  assert.deepEqual(sideBySideRows(a, b, ch).map((r) => `${r.left?.text ?? '-'}|${r.right?.text ?? '-'}`), ['a|a', 'b|B', 'c|c', '-|d']);
  assert.deepEqual(inlineRows(a, b, ch).map((r) => r.kind), ['same', 'del', 'add', 'same', 'add']);
  assert.deepEqual([...quickDiffMarkers(ch, 4)], [[1, 'mod'], [3, 'add']]);
  assert.deepEqual([...quickDiffMarkers(diffLines(['x', 'y', 'z'], ['x', 'z']), 2)], [[1, 'del-above']]);
  assert.deepEqual(intraLineRange('const a = 1;', 'const b = 1;'), { left: [6, 7], right: [6, 7] });
  assert.equal(splitLines('x\n').noEol, false);
  assert.equal(splitLines('x').noEol, true);
});

test('binary image sides carry an inline preview, large ones only their size', async () => {
  const { dir, g } = repo();
  const png = (extra = 0) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), Buffer.alloc(extra, 1)]);
  writeFileSync(join(dir, 'i.png'), png());
  writeFileSync(join(dir, 'blob.bin'), png());
  g('add', '.');
  g('commit', '-qm', 'init');
  writeFileSync(join(dir, 'i.png'), png(600 * 1024)); // over the 512 KB preview cap
  writeFileSync(join(dir, 'blob.bin'), png(4));

  const sides = await gitFileSides(dir, { relPath: 'i.png', mode: 'unstaged' });
  assert.equal(sides.left.binary, true);
  assert.match(sides.left.image.dataUrl, /^data:image\/png;base64,/);
  assert.equal(sides.left.image.bytes, 12);
  assert.equal(sides.right.image.tooLarge, true);
  assert.equal(sides.right.image.dataUrl, undefined);

  const other = await gitFileSides(dir, { relPath: 'blob.bin', mode: 'unstaged' });
  assert.equal(other.left.binary, true);
  assert.equal(other.left.image, undefined); // non-image binaries stay "no text diff"
});

test('stage, unstage and revert single blocks with git apply', async () => {
  const { dir, g } = repo();
  const base = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  writeFileSync(join(dir, 'f.txt'), base);
  g('add', '.');
  g('commit', '-qm', 'init');
  writeFileSync(join(dir, 'f.txt'), base.replace('line 1\n', 'LINE 1\n') + 'line 13');

  let sides = await gitFileSides(dir, { relPath: 'f.txt', mode: 'unstaged' });
  let m = prepareDiffModel(sides);
  assert.equal(m.changes.length, 2);
  const stagePatch = selectedChangesPatch({ ...m, selected: [1], oldPath: 'f.txt', newPath: 'f.txt', direction: 'forward' });
  await gitApplyPatch(dir, { patch: stagePatch, target: 'index' });
  const idx = g('show', ':f.txt');
  assert.ok(idx.startsWith('line 1\n') && idx.endsWith('line 13'));

  sides = await gitFileSides(dir, { relPath: 'f.txt', mode: 'staged' });
  m = prepareDiffModel(sides);
  assert.equal(m.changes.length, 1);
  await gitApplyPatch(dir, { patch: selectedChangesPatch({ ...m, selected: [0], oldPath: 'f.txt', newPath: 'f.txt', direction: 'reverse' }), target: 'index-reverse' });
  assert.equal(g('show', ':f.txt'), base);

  sides = await gitFileSides(dir, { relPath: 'f.txt', mode: 'unstaged' });
  m = prepareDiffModel(sides);
  await gitApplyPatch(dir, { patch: selectedChangesPatch({ ...m, selected: [0], oldPath: 'f.txt', newPath: 'f.txt', direction: 'reverse' }), target: 'worktree-reverse' });
  assert.ok(readFileSync(join(dir, 'f.txt'), 'utf8').startsWith('line 1\n'));
  await assert.rejects(() => gitApplyPatch(dir, { patch: 'nope', target: 'index' }), /Invalid patch/);
});

test('commit files with renames, paged log with outgoing, stash and branch operations', async () => {
  const { dir, g } = repo();
  writeFileSync(join(dir, 'a.txt'), 'hello world\nsecond line\nthird line\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  renameSync(join(dir, 'a.txt'), join(dir, 'b.txt'));
  writeFileSync(join(dir, 'c.txt'), 'new\n');
  g('add', '-A');
  g('commit', '-qm', 'feat: rename a to b (#12)');
  const head = g('rev-parse', 'HEAD').trim();
  const files = await gitCommitFiles(dir, head);
  assert.deepEqual(
    files.files.map((f) => [f.code, f.relPath, f.oldRelPath || '']).sort(),
    [['A', 'c.txt', ''], ['R', 'b.txt', 'a.txt']],
  );
  assert.equal(files.message, 'feat: rename a to b (#12)');
  const sides = await gitFileSides(dir, { relPath: 'b.txt', oldRelPath: 'a.txt', mode: 'commit', hash: head });
  assert.equal(sides.left.text, sides.right.text);

  const page = await gitLogPage(dir, { limit: 1 });
  assert.equal(page.commits.length, 1);
  assert.equal(page.hasMore, true);
  const page2 = await gitLogPage(dir, { limit: 1, skip: 1 });
  assert.equal(page2.commits[0].subject, 'init');
  assert.equal((await gitLogPage(dir, { search: 'rename' })).commits.length, 1);
  assert.equal((await gitLogPage(dir, { search: '@Tester' })).commits.length, 2);

  writeFileSync(join(dir, 'c.txt'), 'changed\n');
  await gitOperation(dir, 'stash_save', { message: 'wip one' });
  const { stashes } = await gitStashList(dir);
  assert.equal(stashes.length, 1);
  assert.match(stashes[0].subject, /wip one/);
  await gitOperation(dir, 'stash_apply', { index: 0 });
  assert.equal(readFileSync(join(dir, 'c.txt'), 'utf8'), 'changed\n');
  await gitOperation(dir, 'stash_drop', { index: 0 });
  assert.equal((await gitStashList(dir)).stashes.length, 0);
  await assert.rejects(() => gitOperation(dir, 'stash_pop', { index: -1 }), /Invalid stash/);

  g('checkout', '-q', '--', 'c.txt');
  await gitOperation(dir, 'create_branch_at', { branch: 'topic', hash: page2.commits[0].hash });
  assert.equal(g('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'topic');
  await gitOperation(dir, 'rename_branch', { newName: 'topic2' });
  g('checkout', '-q', 'main');
  await gitOperation(dir, 'delete_branch', { branch: 'topic2' });
  await assert.rejects(() => gitOperation(dir, 'merge_branch', { branch: '--evil' }), /Invalid branch/);
  await assert.rejects(() => gitOperation(dir, 'cherry_pick', { hash: 'zzz' }), /Invalid commit hash/);
});

test('remote web URLs for GitLab (self-hosted), GitHub and Bitbucket', async () => {
  assert.equal(remoteToWebBase('git@gitlab.internal.example:team/app.git'), 'https://gitlab.internal.example/team/app');
  assert.equal(remoteToWebBase('ssh://git@gitlab.example.com:2222/group/sub/app.git'), 'https://gitlab.example.com/group/sub/app');
  assert.equal(remoteToWebBase('https://user:tok@github.com/o/r.git'), 'https://github.com/o/r');
  const gl = 'https://gitlab.internal.example/team/app';
  assert.equal(buildRemoteWebUrl(gl, { kind: 'file', ref: 'main', relPath: 'src/a b.js', line: 3, endLine: 5 }), `${gl}/-/blob/main/src/a%20b.js#L3-5`);
  assert.equal(buildRemoteWebUrl(gl, { kind: 'commit', hash: 'abc1234' }), `${gl}/-/commit/abc1234`);
  assert.equal(buildRemoteWebUrl('https://github.com/o/r', { kind: 'file', ref: 'dev', relPath: 'x.js', line: 7 }), 'https://github.com/o/r/blob/dev/x.js#L7');
  assert.equal(buildRemoteWebUrl('https://bitbucket.org/o/r', { kind: 'branch', ref: 'feat/x' }), 'https://bitbucket.org/o/r/branch/feat/x');

  const { dir, g } = repo();
  writeFileSync(join(dir, 'a.txt'), 'x\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  await assert.rejects(() => gitRemoteUrl(dir, { kind: 'file', relPath: 'a.txt' }), /no remote/);
  g('remote', 'add', 'origin', 'git@gitlab.internal.example:team/app.git');
  const res = await gitRemoteUrl(dir, { kind: 'file', relPath: 'a.txt', line: 1 });
  assert.match(res.url, /^https:\/\/gitlab\.internal\.example\/team\/app\/-\/blob\/[0-9a-f]{40}\/a\.txt#L1$/);
});

test('commit generator: secrets, warnings, language, ticket and rename-safe split', async () => {
  assert.ok(isSecretFile('.env') && isSecretFile('config/.env.production') && isSecretFile('keys/server.pem'));
  assert.ok(!isSecretFile('.env.example') && !isSecretFile('src/env.js'));
  assert.equal(detectCommitLanguage(['feat: tambah halaman login', 'fix: perbaiki validasi form', 'chore: update deps']), 'id');
  assert.equal(detectCommitLanguage(['feat: add login page', 'fix: handle empty form']), 'en');
  assert.equal(detectCommitLanguage([], 'id'), 'id');
  assert.deepEqual(ticketFromBranch('feature/PLY-123-login'), { ref: 'PLY-123', trailer: 'Refs: PLY-123' });
  assert.deepEqual(ticketFromBranch('42-fix-login'), { ref: '#42', trailer: 'Refs #42' });
  assert.equal(ticketFromBranch('main'), null);

  const { dir, g } = repo();
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'old_name.mjs'), 'export function keep() {\n  return 1;\n}\n');
  writeFileSync(join(dir, 'src', 'other.mjs'), 'export const x = 1;\n');
  g('add', '.');
  g('commit', '-qm', 'feat: tambah modul awal');
  g('commit', '-q', '--allow-empty', '-m', 'fix: perbaiki validasi');
  g('checkout', '-q', '-b', '42-login-page');

  writeFileSync(join(dir, '.env'), 'DB_PASSWORD=super-secret\n');
  writeFileSync(join(dir, 'fix.patch'), 'diff\n');
  writeFileSync(join(dir, 'src', 'login_view.mjs'), 'export function renderLogin() {\n  return "login";\n}\n');
  g('add', '-A');
  const gen = await generateCommitMessage(dir);
  assert.equal(gen.language, 'id');
  assert.ok(gen.message.includes('Refs #42'));
  assert.ok(/tambah/.test(gen.message.split('\n')[0]));
  assert.ok(gen.warnings.some((w) => w.kind === 'secret' && w.files.includes('.env')));
  assert.ok(gen.warnings.some((w) => w.kind === 'unusual' && w.files.includes('fix.patch')));
  const agentCtx = await buildAgentCommitContext(dir);
  assert.ok(!agentCtx.text.includes('super-secret'));
  assert.ok(agentCtx.text.includes('Indonesian'));
  g('reset', '-q');

  // Rename + another change, split into two commits: the rename stays whole
  g('mv', 'src/old_name.mjs', 'src/new_name.mjs');
  writeFileSync(join(dir, 'src', 'other.mjs'), 'export const x = 2;\n');
  const st = await getGitStatus(dir);
  const renamed = st.staged.find((f) => f.relPath === 'src/new_name.mjs');
  assert.equal(renamed?.origPath, 'src/old_name.mjs');
  await gitCommitGroups(dir, {
    groups: [
      { message: 'refactor: rename module', relPaths: ['src/new_name.mjs'] },
      { message: 'fix: bump x', relPaths: ['src/other.mjs'] },
    ],
  });
  const first = g('show', '--name-status', '--format=', 'HEAD~1').trim();
  assert.match(first, /^R100\tsrc\/old_name\.mjs\tsrc\/new_name\.mjs$/);
  assert.equal(g('show', '--name-only', '--format=', 'HEAD').trim(), 'src/other.mjs');

  const plan = await generateCommitPlan(dir).catch(() => null);
  assert.ok(plan === null || plan.groups.every((gr) => !gr.message.includes('Batch:')));
});

test('graph lanes, commit box helpers, autolinks and merge conflicts', () => {
  const commits = [
    { hash: 'm', parents: ['a', 'b'] },
    { hash: 'b', parents: ['c'] },
    { hash: 'a', parents: ['c'] },
    { hash: 'c', parents: [] },
  ];
  const lanes = computeGraphLanes(commits);
  assert.equal(lanes[0].col, 0);
  assert.deepEqual(lanes[0].forkCols, [1]);
  assert.equal(lanes[1].col, 1);
  assert.equal(lanes[3].col, 0);
  assert.deepEqual(lanes[3].after, []);

  assert.equal(commitLengthHint('short'), '');
  assert.match(commitLengthHint('x'.repeat(80)), /8 characters over 72/);
  assert.deepEqual(pushCommitHistory(['a', 'b'], 'a'), ['b', 'a']);
  assert.equal(autolinkCommitMessage('fix #12 and !3', 'https://gl/x'), 'fix <a href="#" data-open-url="https://gl/x/-/issues/12">#12</a> and <a href="#" data-open-url="https://gl/x/-/merge_requests/3">!3</a>');

  const lines = ['top', '<<<<<<< HEAD', 'mine', '=======', 'theirs', '>>>>>>> feature', 'end'];
  const blocks = findConflicts(lines);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].incomingLabel, 'feature');
  assert.equal(resolveConflictText(lines, blocks[0], 'current'), 'mine\n');
  assert.equal(resolveConflictText(lines, blocks[0], 'incoming'), 'theirs\n');
  assert.equal(resolveConflictText(lines, blocks[0], 'both'), 'mine\ntheirs\n');
  const diff3 = ['<<<<<<< ours', 'a', '||||||| base', 'o', '=======', 'b', '>>>>>>> theirs'];
  assert.equal(resolveConflictText(diff3, findConflicts(diff3)[0], 'current'), 'a\n');

  assert.deepEqual(blockActionsFor('unstaged'), ['stage', 'revert']);
  assert.deepEqual(blockActionsFor('commit'), []);
  assert.equal(diffModeForTab({ commitHash: 'abc' }), 'commit');
  assert.equal(diffModeForTab({ staged: true }), 'staged');
  assert.equal(diffModeForTab({ untracked: true }), 'untracked');
});

test('smart grouping pairs tests & CSS hunks by feature, detects code-level fix guards, and supports AI split plans', async () => {
  // 1. Test file with different stem pairs to the imported feature group
  const paired = groupFilesByFeature(
    [
      { relPath: 'src/ui/db_view.mjs', name: 'db_view.mjs', code: 'M' },
      { relPath: 'test/db_manager_plus.test.mjs', name: 'db_manager_plus.test.mjs', code: 'A' },
      { relPath: 'src/ui/terminal_monitor.mjs', name: 'terminal_monitor.mjs', code: 'M' },
    ],
    {
      'src/ui/db_view.mjs': { add: 10, del: 2 },
      'test/db_manager_plus.test.mjs': { add: 12, del: 0 },
      'src/ui/terminal_monitor.mjs': { add: 10, del: 2 },
    },
    {
      diffByFile: new Map([
        ['test/db_manager_plus.test.mjs', '+import { renderDb } from "../src/ui/db_view.mjs";\n+test("db", () => {});\n'],
      ]),
    },
  );
  const dbGrp = paired.find((g) => g.scope === 'db');
  assert.ok(dbGrp && dbGrp.files.some((f) => f.relPath === 'test/db_manager_plus.test.mjs'));

  // 2. Code-level fix guards without comments score as fix, and CSS diffs describe selector areas
  const guardSug = buildCommitSuggestions({
    files: [{ relPath: 'src/db.mjs', name: 'db.mjs', code: 'M' }],
    numstat: { 'src/db.mjs': { add: 4, del: 1 } },
    diffByFile: new Map([
      ['src/db.mjs', '@@ -10,2 +10,5 @@ function queryRows(rows) {\n+  if (!rows) return [];\n+  try {\n   return rows.slice(0);\n+  } catch { return []; }\n'],
    ]),
    recentSubjects: ['feat(db): add query view', 'fix(db): handle timeout'],
  });
  assert.equal(guardSug.type, 'fix');

  const cssSug = buildCommitSuggestions({
    files: [{ relPath: 'src/ui/styles.css', name: 'styles.css', code: 'M' }],
    numstat: { 'src/ui/styles.css': { add: 14, del: 2 } },
    diffByFile: new Map([
      ['src/ui/styles.css', '@@ -1,2 +1,8 @@\n+.db-table { display: flex; padding: 8px; }\n+.terminal-row { color: #fff; }\n'],
    ]),
    recentSubjects: ['feat(ui): add panel'],
  });
  assert.equal(cssSug.type, 'style');
  assert.match(cssSug.message, /db table/i);
  assert.match(cssSug.message, /terminal/i);
  assert.doesNotMatch(cssSug.message, /fff/i);

  // 3. Multi-hunk styles.css splits across db & terminal feature commits cleanly, and agent plan hydrates
  const { dir, g } = repo();
  mkdirSync(join(dir, 'src', 'ui'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(join(dir, 'src', 'ui', 'db_view.mjs'), 'export function renderDb() {\n  return 1;\n}\n');
  writeFileSync(join(dir, 'src', 'ui', 'terminal_view.mjs'), 'export function renderTerminal() {\n  return 1;\n}\n');
  const cssLines = [
    '/* db styles */',
    '.db-panel { padding: 4px; }',
    ...Array.from({ length: 24 }, (_, i) => `.spacer-${i} { margin: 0; }`),
    '/* terminal styles */',
    '.terminal-panel { padding: 4px; }',
  ];
  writeFileSync(join(dir, 'src', 'ui', 'styles.css'), `${cssLines.join('\n')}\n`);
  g('add', '-A');
  g('commit', '-qm', 'feat: initial modules');

  writeFileSync(
    join(dir, 'src', 'ui', 'db_view.mjs'),
    'export function renderDb(rows) {\n  if (!rows) return [];\n  return rows.length;\n}\nexport function formatDbCell(v) { return String(v ?? ""); }\n',
  );
  writeFileSync(
    join(dir, 'src', 'ui', 'terminal_view.mjs'),
    'export function renderTerminal(pty) {\n  if (!pty) return "";\n  return pty.id;\n}\nexport function resizeTerminalPane(w) { return Math.max(10, w); }\n',
  );
  writeFileSync(
    join(dir, 'test', 'db_plus.test.mjs'),
    'import { renderDb } from "../src/ui/db_view.mjs";\ntest("db handles null rows", () => renderDb(null));\n',
  );
  cssLines[1] = '.db-panel { display: flex; padding: 8px; }';
  cssLines[cssLines.length - 1] = '.terminal-panel { display: grid; color: #eee; }';
  writeFileSync(join(dir, 'src', 'ui', 'styles.css'), `${cssLines.join('\n')}\n`);

  const plan = await generateCommitPlan(dir, { batchTrailer: true });
  assert.equal(plan.groups.length, 2);
  const dbPlan = plan.groups.find((x) => x.scope === 'db');
  const termPlan = plan.groups.find((x) => x.scope === 'terminal');
  assert.ok(dbPlan && termPlan);
  assert.ok(dbPlan.relPaths.includes('src/ui/db_view.mjs'));
  assert.ok(dbPlan.relPaths.includes('test/db_plus.test.mjs'));
  assert.ok(dbPlan.hunks?.some((h) => h.relPath === 'src/ui/styles.css' && h.ids.length === 1));
  assert.ok(termPlan.hunks?.some((h) => h.relPath === 'src/ui/styles.css' && h.ids.length === 1));
  assert.match(dbPlan.message, /refine db styling/i);
  assert.match(termPlan.message, /refine terminal styling/i);

  const ctxPlan = await buildAgentCommitContext(dir, { mode: 'plan' });
  assert.match(ctxPlan.text, /Suggested split groups/);
  assert.match(ctxPlan.text, /Available hunks for multi-hunk files/);

  const hydrated = await hydrateAgentCommitPlan(dir, {
    groups: [
      {
        scope: 'db',
        message: 'feat(db): format cells safely\n\n- Guard null rows and format cells',
        relPaths: ['src/ui/db_view.mjs', 'test/db_plus.test.mjs'],
        hunks: dbPlan.hunks,
      },
      {
        scope: 'terminal',
        message: 'feat(terminal): add pane resizing\n\n- Clamp width and update grid styles',
        relPaths: ['src/ui/terminal_view.mjs'],
        hunks: termPlan.hunks,
      },
    ],
    batchTrailer: true,
  });
  assert.equal(hydrated.source, 'ai');
  assert.equal(hydrated.groups.length, 2);
  assert.match(hydrated.groups[0].message, /Batch: /);

  await gitCommitGroups(dir, {
    groups: hydrated.groups.map((gr) => ({ message: gr.message, relPaths: gr.relPaths, hunks: gr.hunks })),
  });
  assert.equal((await getGitStatus(dir)).totalChanges, 0);
});

test('assets: density copies form one family, attach to the code that references them, and read naturally', () => {
  const res = (d, n, code = 'M') => ({ relPath: `android/app/src/main/res/${d}/${n}`, name: n, code });
  const icons = ['drawable-mdpi', 'drawable-hdpi', 'drawable-xhdpi', 'drawable-xxhdpi', 'drawable-xxxhdpi'].map((d) => res(d, 'ic_stat_notifikasi.png'));
  assert.equal(new Set(icons.map((f) => assetFamilyKey(f.relPath))).size, 1);
  assert.equal(assetFamilyKey('assets/images/logo@2x.png'), assetFamilyKey('assets/images/logo@3x.png'));
  assert.notEqual(assetFamilyKey('assets/a/logo.png'), assetFamilyKey('assets/b/logo.png'));
  assert.equal(assetFamilyKey('ios/Runner/Assets.xcassets/AppIcon.appiconset/Icon-20@2x.png'), assetFamilyKey('ios/Runner/Assets.xcassets/AppIcon.appiconset/Icon-40.png'));
  assert.equal(assetFamilies(icons, 'id')[0].label, 'ikon stat notifikasi (5 ukuran)');

  const dart = { relPath: 'lib/shared/services/local_notification_service.dart', name: 'local_notification_service.dart', code: 'M' };
  const logo = res('drawable-xhdpi', 'ic_notification_logo.png', 'U');
  const files = [...icons, dart, logo];
  const diffByFile = new Map([[dart.relPath, "@@ -20,3 +20,4 @@ class LocalNotificationService {\n-    icon: '@mipmap/ic_launcher',\n+    icon: 'ic_stat_notifikasi',\n"]]);

  // the icons move into the code group that references them; the unreferenced logo stays behind
  const groups = groupFilesByFeature(files, {}, { diffByFile });
  const codeGroup = groups.find((g) => g.files.includes(dart));
  assert.equal(codeGroup.files.filter((f) => f.name === 'ic_stat_notifikasi.png').length, 5);
  assert.ok(!codeGroup.files.includes(logo));
  assert.ok(groups.some((g) => g.files.includes(logo)));

  const mixed = buildCommitSuggestions({ files, numstat: {}, diffByFile, recentSubjects: ['fix: perbaiki ikon', 'feat: tambah halaman'] }, {});
  assert.match(mixed.message.split('\n')[0], /ikon stat notifikasi \(5 ukuran\)/);
  assert.equal((mixed.message.match(/ic_stat_notifikasi\.png/g) || []).length, 0); // never five identical file lines

  // assets only: one subject, and the body does not just repeat it
  const only = buildCommitSuggestions({ files: icons, numstat: {}, diffByFile: new Map(), recentSubjects: ['fix: update icons'] }, { language: 'en' });
  assert.match(only.message, /update icon stat notifikasi \(5 sizes\)/);
  assert.equal(only.message.trim().split('\n').length, 1);

  // mixed add + update: the bigger change is the subject, the body lists both
  const both = buildCommitSuggestions({ files: [...icons, logo], numstat: {}, diffByFile: new Map(), recentSubjects: ['fix: update icons'] }, { language: 'en' });
  assert.match(both.message.split('\n')[0], /^fix\(android\): update icon stat notifikasi \(5 sizes\)$/);
  assert.match(both.message, /add icon notification logo/);
});

test('real repo: icon copies stay with the code that references them, in both the message and the agent context', async () => {
  const { dir, g } = repo();
  const png = (extra = 0) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), Buffer.alloc(extra, 1)]);
  mkdirSync(join(dir, 'lib'), { recursive: true });
  for (const d of ['drawable-mdpi', 'drawable-xhdpi']) {
    mkdirSync(join(dir, 'android/app/src/main/res', d), { recursive: true });
    writeFileSync(join(dir, 'android/app/src/main/res', d, 'ic_stat_notifikasi.png'), png());
  }
  writeFileSync(join(dir, 'lib/notif_service.dart'), "class NotifService {\n  icon: '@mipmap/ic_launcher',\n}\n");
  g('add', '.');
  g('commit', '-qm', 'fix: perbaiki ikon notifikasi');
  writeFileSync(join(dir, 'lib/notif_service.dart'), "class NotifService {\n  icon: 'ic_stat_notifikasi',\n}\n");
  for (const d of ['drawable-mdpi', 'drawable-xhdpi']) writeFileSync(join(dir, 'android/app/src/main/res', d, 'ic_stat_notifikasi.png'), png(8));

  const ctx = await buildAgentCommitContext(dir, {});
  assert.match(ctx.text, /Assets \(binary[^)]*\): icon stat notifikasi \(2 sizes\) \[modified\] in "notif"/);
  const msg = await generateCommitMessage(dir);
  assert.match(msg.message.split('\n')[0], /ikon stat notifikasi \(2 ukuran\)/);
  assert.doesNotMatch(msg.message, /ic_stat_notifikasi\.png/);
});
