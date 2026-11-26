// Search engine: ripgrep jobs, built-in fallback, replace preview / undo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  MAX_SEARCH_RESULTS,
  ReplaceUndoStore,
  SearchJobs,
  buildRgArgs,
  findRipgrep,
  isMultilineQuery,
  parseRgMatch,
  splitGlobList,
} from '../src/search_engine.mjs';
import { replaceInWorkspace } from '../src/workspace.mjs';

const RG = findRipgrep({ refresh: true });

function fixture() {
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-search-'));
  mkdirSync(join(ws, 'src', 'lib'), { recursive: true });
  mkdirSync(join(ws, 'dist'));
  mkdirSync(join(ws, '.github'));
  writeFileSync(join(ws, 'src', 'lib', 'a.ts'), 'const needle = 1;\nexport function findNeedle() {\n  return needle;\n}\n');
  writeFileSync(join(ws, 'src', 'b.md'), 'héllo needle wörld\nNeedle again\n');
  writeFileSync(join(ws, 'dist', 'bundle.js'), 'needle needle needle\n');
  writeFileSync(join(ws, '.github', 'ci.yml'), 'name: needle\n');
  writeFileSync(join(ws, '.gitignore'), 'dist/\n');
  execFileSync('git', ['init', '-q'], { cwd: ws });
  return { ws, cleanup: () => rmSync(ws, { recursive: true, force: true }) };
}

async function collect(jobs, roots, opts) {
  const { jobId, engine } = jobs.start(roots, opts);
  let cursor = 0;
  const files = [];
  for (let i = 0; i < 400; i++) {
    const r = jobs.poll(jobId, cursor);
    files.push(...r.files);
    cursor = r.cursor;
    if (r.done) return { ...r, files, engine };
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error('search did not finish');
}

test('rg arguments follow VS Code: hidden files, ignore files, include/exclude globs, flags', () => {
  const a = buildRgArgs({ query: 'x', includeGlob: './src/lib, *.ts', excludeGlob: 'dist', filesExclude: '**/.DS_Store' });
  assert.ok(a.includes('--hidden') && a.includes('--fixed-strings') && a.includes('--ignore-case'));
  const globs = a.flatMap((v, i) => (a[i - 1] === '--glob' ? [v] : []));
  assert.deepEqual(globs, ['!.git', 'src/lib', 'src/lib/**', '*.ts', '*.ts/**', '!dist', '!dist/**', '!**/.DS_Store', '!**/.DS_Store/**']);
  assert.deepEqual(a.slice(-3), ['x', '--', '.']);

  const r = buildRgArgs({ query: 'a\\nb', isRegex: true, caseSensitive: true, wholeWord: true, useIgnoreFiles: false, filesExclude: '**/x', files: ['a.ts'] });
  assert.ok(r.includes('--engine') && r.includes('--multiline') && r.includes('--word-regexp') && r.includes('--no-ignore') && r.includes('--case-sensitive'));
  assert.ok(!r.includes('!**/x'), 'files.exclude is off with "Use Exclude Settings and Ignore Files" off');
  assert.deepEqual(r.slice(-2), ['--', 'a.ts']);
  assert.ok(!buildRgArgs({ query: 'x', isRegex: true, engineFlag: false }).includes('--engine'));

  assert.deepEqual(splitGlobList('a, {b,c}/**, ./d\n e'), ['a', '{b,c}/**', 'd', 'e']);
  assert.equal(isMultilineQuery('a\nb', false), true);
  assert.equal(isMultilineQuery('a\\nb', false), false);
});

test('rg match parsing converts byte offsets to characters and handles multi-line matches', () => {
  const [m] = parseRgMatch({ lines: { text: 'héllo needle\n' }, line_number: 3, submatches: [{ match: { text: 'needle' }, start: 7, end: 13 }] });
  assert.deepEqual({ line: m.line, rawCol: m.rawCol, matchText: m.matchText, text: m.text }, { line: 3, rawCol: 6, matchText: 'needle', text: 'héllo needle' });
  const ml = parseRgMatch({ lines: { text: 'aaa foo\nbar zzz\n' }, line_number: 10, submatches: [{ match: { text: 'foo\nbar' }, start: 4, end: 11 }] });
  assert.equal(ml[0].line, 10);
  assert.equal(ml[0].matchText, 'foo\nbar');
  assert.equal(ml[0].text, 'aaa foo');
  const long = parseRgMatch({ lines: { text: `${'x'.repeat(500)}needle${'y'.repeat(500)}` }, line_number: 1, submatches: [{ match: { text: 'needle' }, start: 500, end: 506 }] })[0];
  assert.ok(long.text.length < 320 && long.text.startsWith('…'));
  assert.equal(long.text.slice(long.col, long.col + 6), 'needle');
});

for (const engine of ['ripgrep', 'builtin']) {
  test(`search jobs (${engine}): gitignore, hidden files, include/exclude, open editors, multi-root`, { skip: engine === 'ripgrep' && !RG && 'ripgrep not installed' }, async () => {
    const { ws, cleanup } = fixture();
    try {
      const jobs = new SearchJobs({ rgPath: engine === 'ripgrep' ? RG : null });
      const base = { query: 'needle', useIgnoreFiles: true };
      const all = await collect(jobs, [{ root: ws, name: 'proj' }], base);
      assert.equal(all.engine, engine);
      const paths = all.files.map((f) => f.relPath).sort();
      assert.ok(!paths.includes('dist/bundle.js'), 'gitignored output is skipped');
      assert.ok(paths.includes('src/lib/a.ts') && paths.includes('src/b.md'));
      if (engine === 'ripgrep') assert.ok(paths.includes('.github/ci.yml'), 'dotfiles are searched like VS Code');
      const md = all.files.find((f) => f.relPath === 'src/b.md');
      assert.equal(md.matches.length, 2, 'case-insensitive by default');
      assert.equal(md.matches[0].text.slice(md.matches[0].col, md.matches[0].col + 6), 'needle');
      assert.equal(md.dir, 'src');

      const noIgnore = await collect(jobs, [{ root: ws, name: 'proj' }], { ...base, useIgnoreFiles: false });
      assert.ok(noIgnore.files.some((f) => f.relPath === 'dist/bundle.js'));

      const inc = await collect(jobs, [{ root: ws, name: 'proj' }], { ...base, includeGlob: './src/lib' });
      assert.deepEqual(inc.files.map((f) => f.relPath), ['src/lib/a.ts']);

      const exc = await collect(jobs, [{ root: ws, name: 'proj' }], { ...base, excludeGlob: '*.md' });
      assert.ok(!exc.files.some((f) => f.relPath.endsWith('.md')));

      const open = await collect(jobs, [{ root: ws, name: 'proj', files: ['src/b.md'] }], base);
      assert.deepEqual(open.files.map((f) => f.relPath), ['src/b.md']);

      const cs = await collect(jobs, [{ root: ws, name: 'proj' }], { ...base, query: 'Needle', caseSensitive: true });
      assert.equal(cs.totalMatches, 2, '"Needle again" and "findNeedle"');

      const multi = await collect(jobs, [{ root: ws, name: 'proj' }], { ...base, query: '= 1;\nexport' });
      assert.equal(multi.totalMatches, 1);
      assert.equal(multi.files[0].matches[0].line, 1);

      const ws2 = mkdtempSync(join(tmpdir(), 'sidekick-search2-'));
      writeFileSync(join(ws2, 'c.txt'), 'needle\n');
      const two = await collect(jobs, [{ root: ws, name: 'proj' }, { root: ws2, name: 'other' }], { ...base, includeGlob: '*.txt' });
      assert.deepEqual(two.files.map((f) => [f.workspaceName, f.dir, f.relPath]), [['other', 'other', 'c.txt']]);
      rmSync(ws2, { recursive: true, force: true });

      if (engine === 'ripgrep') {
        const bad = await collect(jobs, [{ root: ws, name: 'proj' }], { ...base, query: '(unclosed', isRegex: true });
        assert.match(bad.error || '', /regex|parse|unclosed/i, 'regex errors are reported');
        const look = await collect(jobs, [{ root: ws, name: 'proj' }], { ...base, query: 'find(?=Needle)', isRegex: true, caseSensitive: true });
        assert.equal(look.totalMatches, 1, 'look-ahead works (PCRE2 via --engine auto)');
      }
    } finally {
      cleanup();
    }
  });
}

test('search jobs: result limit, polling in chunks, cancel and expiry', { skip: !RG && 'ripgrep not installed' }, async () => {
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-limit-'));
  try {
    const per = 'x\n'.repeat(1000);
    for (let i = 0; i < 25; i++) writeFileSync(join(ws, `f${i}.txt`), per);
    const jobs = new SearchJobs({ rgPath: RG });
    const res = await collect(jobs, [{ root: ws, name: 'w' }], { query: 'x' });
    assert.equal(res.totalMatches, MAX_SEARCH_RESULTS);
    assert.equal(res.limitHit, true);
    assert.equal(res.files.reduce((n, f) => n + f.matches.length, 0), MAX_SEARCH_RESULTS, 'every match arrives across polls');

    const { jobId } = jobs.start([{ root: ws, name: 'w' }], { query: 'x' });
    assert.equal(jobs.cancel(jobId), true);
    assert.match(jobs.poll(jobId, 0).error, /expired/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('replace: dry-run preview, multi-line replace, undo only when untouched', () => {
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-replace-'));
  try {
    writeFileSync(join(ws, 'a.txt'), 'foo bar\nfoo\n');
    writeFileSync(join(ws, 'b.txt'), 'start\nfoo\nend\n');
    const dry = replaceInWorkspace(ws, { query: 'foo', replaceText: 'baz', relPath: 'a.txt', dryRun: true });
    assert.equal(dry.previews[0].after, 'baz bar\nbaz\n');
    assert.equal(readFileSync(join(ws, 'a.txt'), 'utf-8'), 'foo bar\nfoo\n', 'dry run leaves the file alone');

    const ml = replaceInWorkspace(ws, { query: 'start\nfoo', replaceText: 'START', relPath: 'b.txt' });
    assert.equal(ml.replacedCount, 1);
    assert.equal(readFileSync(join(ws, 'b.txt'), 'utf-8'), 'START\nend\n');

    const store = new ReplaceUndoStore();
    const writes = [];
    replaceInWorkspace(ws, { query: 'foo', replaceText: 'qux', onlyFiles: ['a.txt'], onWrite: (abs, before, after) => writes.push({ abs, before, after }) });
    const id = store.record(writes);
    const io = { readFile: (p) => readFileSync(p, 'utf-8'), writeFile: (p, t) => writeFileSync(p, t) };
    assert.deepEqual(store.undo(id, io).restored.length, 1);
    assert.equal(readFileSync(join(ws, 'a.txt'), 'utf-8'), 'foo bar\nfoo\n');
    assert.throws(() => store.undo(id, io), /Nothing to undo/);

    const writes2 = [];
    replaceInWorkspace(ws, { query: 'foo', replaceText: 'qux', onlyFiles: ['a.txt'], onWrite: (abs, before, after) => writes2.push({ abs, before, after }) });
    const id2 = store.record(writes2);
    writeFileSync(join(ws, 'a.txt'), 'edited by hand\n');
    const r = store.undo(id2, io);
    assert.equal(r.skipped.length, 1, 'files edited after the replace are left alone');
    assert.equal(readFileSync(join(ws, 'a.txt'), 'utf-8'), 'edited by hand\n');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
