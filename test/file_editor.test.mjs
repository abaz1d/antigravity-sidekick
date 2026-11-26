import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { realPath as realpathSync } from '../src/shared.mjs';
import {
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  duplicateWorkspaceFile,
  formatGitLensInlineText,
  formatRelativeBlameTime,
  getGitFileBlame,
  parseGitBlamePorcelain,
  readWorkspaceFile,
  renameWorkspaceEntry,
  writeWorkspaceFile,
} from '../src/file_editor.mjs';

test('file_editor CRUD, mtime conflict detection, and traversal protection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-editor-test-'));
  try {
    // 1. Create folder & file
    const createdDir = createWorkspaceEntry(dir, { relPath: 'src/utils', kind: 'dir' });
    assert.equal(createdDir.ok, true);
    assert.equal(createdDir.relPath, 'src/utils');

    const createdFile = createWorkspaceEntry(dir, {
      relPath: 'src/utils/math.ts',
      kind: 'file',
      content: 'export const add = (a: number, b: number) => a + b;\n',
    });
    assert.equal(createdFile.ok, true);
    assert.ok(createdFile.mtimeMs > 0);

    // 2. Read file with mtimeMs
    const read1 = readWorkspaceFile(dir, 'src/utils/math.ts');
    assert.equal(read1.readOnly, false);
    assert.equal(read1.language, 'typescript');
    assert.ok(read1.content.includes('add'));

    // 3. Write with matching expectedMtimeMs succeeds
    const write1 = writeWorkspaceFile(dir, {
      relPath: 'src/utils/math.ts',
      content: 'export const add = (a: number, b: number) => a + b;\nexport const sub = (a: number, b: number) => a - b;\n',
      expectedMtimeMs: read1.mtimeMs,
    });
    assert.equal(write1.ok, true);
    assert.equal(write1.conflict, false);
    assert.equal(write1.lineCount, 3);

    // 4. Simulate external edit on disk (e.g. AI agent) -> write with stale expectedMtimeMs detects conflict!
    const staleMtime = write1.mtimeMs - 5000;
    const conflictRes = writeWorkspaceFile(dir, {
      relPath: 'src/utils/math.ts',
      content: 'export const add = () => 0;\n',
      expectedMtimeMs: staleMtime,
    });
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.conflict, true);

    // Force overwrite resolves conflict
    const forced = writeWorkspaceFile(dir, {
      relPath: 'src/utils/math.ts',
      content: 'export const add = () => 0;\n',
      expectedMtimeMs: staleMtime,
      force: true,
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.conflict, false);

    // 5. Duplicate file
    const dup = duplicateWorkspaceFile(dir, { relPath: 'src/utils/math.ts' });
    assert.equal(dup.ok, true);
    assert.equal(dup.relPath, 'src/utils/math copy.ts');

    // 6. Rename file
    const renamed = renameWorkspaceEntry(dir, {
      oldRelPath: 'src/utils/math copy.ts',
      newRelPath: 'src/utils/helper.ts',
    });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.newRelPath, 'src/utils/helper.ts');

    // 7. Delete file and block deleting workspace root
    const del = deleteWorkspaceEntry(dir, { relPath: 'src/utils/helper.ts' });
    assert.equal(del.ok, true);
    assert.throws(() => deleteWorkspaceEntry(dir, { relPath: '' }), /Cannot delete workspace root/);
    assert.throws(() => writeWorkspaceFile(dir, { relPath: '../escape.ts', content: 'x' }), /escapes workspace/);

    // 8. Symlink-ancestor and dangling-symlink writes must be blocked BEFORE creating dirs/files outside
    const outside = mkdtempSync(join(tmpdir(), 'sidekick-outside-'));
    try {
      symlinkSync(outside, join(dir, 'escape-dir'));
      symlinkSync(join(outside, 'dangling-target.txt'), join(dir, 'dangling.txt'));

      assert.throws(
        () => createWorkspaceEntry(dir, { relPath: 'escape-dir/sub/pwn.txt', kind: 'file', content: 'x' }),
        /Symlink escapes workspace/,
      );
      assert.equal(existsSync(join(outside, 'sub')), false);

      assert.throws(
        () => duplicateWorkspaceFile(dir, { relPath: 'src/utils/math.ts', targetRelPath: 'escape-dir/copy.ts' }),
        /Symlink escapes workspace/,
      );
      assert.equal(existsSync(join(outside, 'copy.ts')), false);

      assert.throws(
        () => createWorkspaceEntry(dir, { relPath: 'dangling.txt', kind: 'file', content: 'pwn' }),
        /Symlink escapes workspace/,
      );
      assert.equal(existsSync(join(outside, 'dangling-target.txt')), false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GitLens blame porcelain parser and real git blame format "You, <when> • <summary>"', async () => {
  const nowMs = 1700000000000;
  const twoWeeksAgoSec = Math.floor(nowMs / 1000) - 14 * 86400;
  assert.equal(formatRelativeBlameTime(twoWeeksAgoSec, nowMs), '2 weeks ago');

  const inline = formatGitLensInlineText(
    {
      isYou: true,
      authorTime: twoWeeksAgoSec,
      summary: 'refactor: improve SelectField component positioning and menu layout',
    },
    { maxSummaryLen: 50, nowMs },
  );
  assert.equal(inline, 'You, 2 weeks ago • refactor: improve SelectField component positio...');
  assert.equal(formatGitLensInlineText({ uncommitted: true }), 'You, Uncommitted changes');

  const dir = mkdtempSync(join(tmpdir(), 'sidekick-blame-test-'));
  try {
    execFileSync('git', ['-C', dir, 'init', '-b', 'main']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'dev@example.com']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Example Dev']);
    writeFileSync(join(dir, 'app.ts'), 'const a = 1;\nconst b = 2;\n');
    execFileSync('git', ['-C', dir, 'add', 'app.ts']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'feat: add initial constants']);

    // Modify line 2 without committing
    writeFileSync(join(dir, 'app.ts'), 'const a = 1;\nconst b = 99;\n');

    const blame = await getGitFileBlame(dir, 'app.ts');
    assert.equal(blame.tracked, true);
    assert.equal(blame.isRepo, true);
    assert.equal(blame.lines[1].isYou, true);
    assert.ok(blame.lines[1].inlineText.startsWith('You, '));
    assert.ok(blame.lines[1].inlineText.includes('• feat: add initial constants'));
    assert.equal(blame.lines[2].uncommitted, true);
    assert.equal(blame.lines[2].inlineText, 'You, Uncommitted changes');

    // Nested git repository inside a non-git parent folder
    const parent = mkdtempSync(join(tmpdir(), 'sidekick-parent-blame-test-'));
    try {
      const sub = join(parent, 'apps', 'web');
      mkdirSync(join(sub, 'src'), { recursive: true });
      execFileSync('git', ['-C', sub, 'init', '-b', 'main']);
      execFileSync('git', ['-C', sub, 'config', 'user.email', 'dev@example.com']);
      execFileSync('git', ['-C', sub, 'config', 'user.name', 'Example Dev']);
      writeFileSync(join(sub, 'src', '+page.svelte'), '<svelte:head>\n  <title>Example App</title>\n</svelte:head>\n');
      execFileSync('git', ['-C', sub, 'add', '.']);
      execFileSync('git', ['-C', sub, 'commit', '-m', 'feat: add public route']);
      const nestedBlame = await getGitFileBlame(parent, 'apps/web/src/+page.svelte');
      assert.equal(nestedBlame.isRepo, true);
      assert.equal(nestedBlame.tracked, true);
      assert.equal(nestedBlame.repoRoot, realpathSync(sub));
      assert.equal(nestedBlame.repoRelPath, 'src/+page.svelte');
      assert.ok(nestedBlame.lines[2].inlineText.includes('• feat: add public route'));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deleteWorkspaceEntry and renameWorkspaceEntry act on internal symlinks without deleting targets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-symlink-test-'));
  try {
    createWorkspaceEntry(dir, { relPath: 'real/keep.txt', kind: 'file', content: 'keep' });
    symlinkSync(join(dir, 'real'), join(dir, 'link'));
    renameWorkspaceEntry(dir, { oldRelPath: 'link', newRelPath: 'link2' });
    assert.equal(existsSync(join(dir, 'real', 'keep.txt')), true);
    deleteWorkspaceEntry(dir, { relPath: 'link2' });
    assert.equal(existsSync(join(dir, 'real', 'keep.txt')), true, 'symlink target must survive delete');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
