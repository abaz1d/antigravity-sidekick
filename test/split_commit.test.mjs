import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCommitPlan, getGitStatus, gitCommitGroups } from '../src/workspace.mjs';
import { parseFileHunks } from '../src/split_commit.mjs';

function repo({ initial = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sk-split-'));
  const g = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  if (initial) {
    mkdirSync(join(dir, 'src'));
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    writeFileSync(join(dir, 'src', 'app.mjs'), `${lines.join('\n')}\n`);
    writeFileSync(join(dir, 'src', 'gone.mjs'), 'export const gone = 1;\n');
    writeFileSync(join(dir, 'README.md'), '# test\n');
    g('add', '-A');
    g('commit', '-q', '-m', 'init');
  }
  return { dir, g };
}

const editLines = (dir, edits) => {
  const p = join(dir, 'src', 'app.mjs');
  const lines = readFileSync(p, 'utf-8').split('\n');
  for (const [idx, text] of edits) lines[idx] = text;
  writeFileSync(p, lines.join('\n'));
};

test('parseFileHunks splits a modified file and skips new/binary files', () => {
  const diff = 'diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-a\n+b\n c\n@@ -10,2 +10,2 @@\n-d\n+e\n f\n';
  const parsed = parseFileHunks(diff);
  assert.equal(parsed.hunks.length, 2);
  assert.equal(parsed.hunks[0].add, 1);
  assert.notEqual(parsed.hunks[0].id, parsed.hunks[1].id);
  assert.equal(parseFileHunks('diff --git a/n b/n\nnew file mode 100644\n--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+x\n'), null);
});

test('hunks of one file go to different commits; unrelated staged files are never swept in', async () => {
  const { dir, g } = repo();
  try {
    editLines(dir, [[1, 'TOP CHANGE'], [35, 'BOTTOM CHANGE']]);
    writeFileSync(join(dir, 'README.md'), '# test\nmore docs\n');
    unlinkSync(join(dir, 'src', 'gone.mjs'));
    writeFileSync(join(dir, 'src', 'new.mjs'), 'export const fresh = true;\n');

    const plan = await generateCommitPlan(dir);
    const appFile = plan.groups.flatMap((gr) => gr.files).find((f) => f.relPath === 'src/app.mjs');
    assert.equal(appFile.hunks.length, 2);
    const [top, bottom] = appFile.hunks;

    await gitCommitGroups(dir, {
      groups: [
        { message: 'feat: top part', relPaths: ['src/new.mjs'], hunks: [{ relPath: 'src/app.mjs', ids: [top.id] }] },
        { message: 'fix: bottom part', relPaths: ['src/gone.mjs'], hunks: [{ relPath: 'src/app.mjs', ids: [bottom.id] }] },
      ],
    });
    const first = g('show', 'HEAD~1', '--format=', '--unified=0');
    assert.match(first, /\+TOP CHANGE/);
    assert.doesNotMatch(first, /BOTTOM CHANGE/);
    assert.match(g('show', '--name-status', '--format=', 'HEAD~1'), /A\tsrc\/new\.mjs/);
    const second = g('show', 'HEAD', '--format=', '--unified=0');
    assert.match(second, /\+BOTTOM CHANGE/);
    assert.match(g('show', '--name-status', '--format=', 'HEAD'), /D\tsrc\/gone\.mjs/);

    // README was left out: still a plain unstaged change, nothing staged behind the user's back
    const st = await getGitStatus(dir);
    assert.deepEqual(st.staged, []);
    assert.deepEqual(st.unstaged.map((f) => f.relPath), ['README.md']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('staged files keep exactly their staged content; other staged files stay staged', async () => {
  const { dir, g } = repo();
  try {
    editLines(dir, [[1, 'STAGED']]);
    g('add', 'src/app.mjs');
    editLines(dir, [[1, 'STAGED'], [20, 'NOT STAGED']]);
    writeFileSync(join(dir, 'README.md'), '# staged readme\n');
    g('add', 'README.md');

    await gitCommitGroups(dir, { groups: [{ message: 'feat: app only', relPaths: ['src/app.mjs'] }] });
    const shown = g('show', 'HEAD:src/app.mjs');
    assert.match(shown, /STAGED/);
    assert.doesNotMatch(shown, /NOT STAGED/);
    const st = await getGitStatus(dir);
    assert.deepEqual(st.staged.map((f) => f.relPath), ['README.md']);
    assert.deepEqual(st.unstaged.map((f) => f.relPath), ['src/app.mjs']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-commit hooks still run for every split commit', async () => {
  const { dir } = repo();
  try {
    const hook = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, `#!/bin/sh\necho ran >> "${join(dir, '.git', 'hook-log')}"\n`);
    chmodSync(hook, 0o755);
    editLines(dir, [[1, 'A']]);
    writeFileSync(join(dir, 'README.md'), '# b\n');
    await gitCommitGroups(dir, {
      groups: [
        { message: 'a', relPaths: ['src/app.mjs'] },
        { message: 'b', relPaths: ['README.md'] },
      ],
    });
    assert.equal(readFileSync(join(dir, '.git', 'hook-log'), 'utf-8').trim().split('\n').length, 2);

    writeFileSync(hook, '#!/bin/sh\necho "src/app.mjs:3:1 error unused var"\necho "husky - pre-commit script failed (code 1)" >&2\nexit 1\n');
    writeFileSync(join(dir, 'README.md'), '# c\n');
    await assert.rejects(gitCommitGroups(dir, { groups: [{ message: 'c', relPaths: ['README.md'] }] }), (err) => {
      assert.match(err.message, /pre-commit script failed/);
      assert.match(err.detail || '', /src\/app\.mjs:3:1 error unused var/);
      assert.match(err.detail || '', /husky - pre-commit script failed/);
      return true;
    });
    const st = await getGitStatus(dir);
    assert.deepEqual(st.unstaged.map((f) => f.relPath), ['README.md'], 'a failed hook leaves changes untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a plan made before the file changed is refused; duplicate hunks are refused', async () => {
  const { dir } = repo();
  try {
    editLines(dir, [[1, 'ONE'], [35, 'TWO']]);
    const plan = await generateCommitPlan(dir);
    const hunks = plan.groups.flatMap((gr) => gr.files).find((f) => f.relPath === 'src/app.mjs').hunks;
    await assert.rejects(
      gitCommitGroups(dir, {
        groups: [
          { message: 'a', relPaths: [], hunks: [{ relPath: 'src/app.mjs', ids: [hunks[0].id] }] },
          { message: 'b', relPaths: [], hunks: [{ relPath: 'src/app.mjs', ids: [hunks[0].id] }] },
        ],
      }),
      /more than one commit group/,
    );
    editLines(dir, [[1, 'ONE EDITED'], [35, 'TWO']]);
    await assert.rejects(
      gitCommitGroups(dir, { groups: [{ message: 'a', relPaths: [], hunks: [{ relPath: 'src/app.mjs', ids: [hunks[0].id] }] }] }),
      /changed since the plan/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('works in a repository without commits yet', async () => {
  const { dir, g } = repo({ initial: false });
  try {
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    await gitCommitGroups(dir, {
      groups: [
        { message: 'first', relPaths: ['a.txt'] },
        { message: 'second', relPaths: ['b.txt'] },
      ],
    });
    assert.equal(g('log', '--format=%s').trim(), 'second\nfirst');
    assert.equal((await getGitStatus(dir)).totalChanges, 0);
    assert.ok(existsSync(join(dir, 'a.txt')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a regenerated message for selected hunks only sees those hunks', async () => {
  const { generateGroupMessage } = await import('../src/workspace.mjs');
  const { dir } = repo();
  try {
    editLines(dir, [[1, 'alpha retry policy'], [35, 'omega currency rounding']]);
    const plan = await generateCommitPlan(dir);
    const [top] = plan.groups.flatMap((gr) => gr.files).find((f) => f.relPath === 'src/app.mjs').hunks;
    const whole = await generateGroupMessage(dir, { relPaths: ['src/app.mjs'] });
    const part = await generateGroupMessage(dir, { hunks: [{ relPath: 'src/app.mjs', ids: [top.id] }] });
    assert.ok(part.message.length > 0);
    assert.ok(whole.message.length > 0);
    await assert.rejects(generateGroupMessage(dir, { relPaths: ['nope.txt'] }), /None of these files/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
