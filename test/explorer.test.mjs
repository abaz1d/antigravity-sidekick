// Explorer parity: server-side file operations (file_ops.mjs) and the pure tree model (explorer_model.mjs).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  annotateListing,
  checkJson,
  checkProblems,
  compactChainFor,
  compareSides,
  compileExcludeGlobs,
  copyEntries,
  deleteEntriesPermanently,
  fileTimeline,
  commitFileDiff,
  importExternalPaths,
  incrementalName,
  moveEntries,
  restoreEntries,
  trashEntries,
  writeUploadChunk,
} from '../src/file_ops.mjs';
import {
  activeGuideKey,
  compileNestingPatterns,
  filterRows,
  flattenRoot,
  matchLabel,
  navigate,
  nestEntries,
  outlineSymbols,
  rangeKeys,
  renameSelection,
  topLevelKeys,
  validateEntryName,
} from '../src/ui/explorer_model.mjs';
import { listDirectory } from '../src/workspace.mjs';

function makeWs() {
  const root = mkdtempSync(join(tmpdir(), 'sidekick-explorer-'));
  const ws = join(root, 'ws');
  mkdirSync(ws);
  return { root, ws, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('files.exclude globs follow VS Code semantics', () => {
  const ex = compileExcludeGlobs('**/.git, **/node_modules, dist/**, *.log, {a,b}.tmp');
  assert.equal(ex('.git'), true);
  assert.equal(ex('pkg/.git'), true);
  assert.equal(ex('node_modules'), true);
  assert.equal(ex('a/b/node_modules'), true);
  assert.equal(ex('dist/x.js'), true);
  assert.equal(ex('dist'), false, 'dist/** hides the contents, VS Code keeps the folder');
  assert.equal(ex('err.log'), true);
  assert.equal(ex('sub/err.log'), false, '*.log only matches at the root');
  assert.equal(ex('a.tmp'), true);
  assert.equal(ex('src/index.ts'), false);
  assert.equal(compileExcludeGlobs('')('anything'), false);
});

test('incrementalName produces VS Code "copy" names', () => {
  const taken = new Set(['a.ts', 'a copy.ts', 'a copy 2.ts', 'dir', '.env']);
  const exists = (n) => taken.has(n);
  assert.equal(incrementalName('b.ts', exists), 'b.ts');
  assert.equal(incrementalName('a.ts', exists), 'a copy 3.ts');
  assert.equal(incrementalName('a copy.ts', exists), 'a copy 3.ts');
  assert.equal(incrementalName('dir', exists, { isDir: true }), 'dir copy');
  assert.equal(incrementalName('.env', exists), '.env copy');
});

test('trash moves to the XDG trash, and restore brings it back (from the trash or the undo backup)', async () => {
  const { root, ws, cleanup } = makeWs();
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  mkdirSync(home);
  const prevXdg = process.env.XDG_DATA_HOME;
  delete process.env.XDG_DATA_HOME;
  try {
    mkdirSync(join(ws, 'src', 'deep'), { recursive: true });
    writeFileSync(join(ws, 'src', 'deep', 'a.txt'), 'A');
    writeFileSync(join(ws, 'b.txt'), 'B');

    const res = await trashEntries(ws, ['src', 'src/deep/a.txt', 'b.txt'], { platform: 'linux', home, dataDir });
    assert.equal(res.trashed.length, 2, 'child of a trashed folder is not trashed twice');
    assert.equal(existsSync(join(ws, 'src')), false);
    const trashFiles = join(home, '.local', 'share', 'Trash', 'files');
    assert.deepEqual(readdirSync(trashFiles).sort(), ['b.txt', 'src']);
    const info = readFileSync(join(home, '.local', 'share', 'Trash', 'info', 'b.txt.trashinfo'), 'utf-8');
    assert.match(info, /^\[Trash Info\]\nPath=.*b\.txt\nDeletionDate=\d{4}-/);
    assert.ok(res.trashed.every((t) => t.backupId), 'small items get an undo backup');

    // Restore b.txt from the trash itself
    restoreEntries(ws, [res.trashed.find((t) => t.name === 'b.txt')], { dataDir, home });
    assert.equal(readFileSync(join(ws, 'b.txt'), 'utf-8'), 'B');
    assert.equal(existsSync(join(trashFiles, 'b.txt')), false);

    // Simulate an unreadable trash (macOS): restore from the backup copy
    const srcItem = res.trashed.find((t) => t.name === 'src');
    rmSync(join(trashFiles, 'src'), { recursive: true });
    restoreEntries(ws, [srcItem], { dataDir, home });
    assert.equal(readFileSync(join(ws, 'src', 'deep', 'a.txt'), 'utf-8'), 'A');

    // Restoring over an existing file is refused
    const again = await trashEntries(ws, ['b.txt'], { platform: 'linux', home, dataDir });
    writeFileSync(join(ws, 'b.txt'), 'new');
    assert.throws(() => restoreEntries(ws, again.trashed, { dataDir, home }), /already exists/);

    // Arbitrary paths are never "restored" into the workspace
    writeFileSync(join(root, 'outside.txt'), 'x');
    assert.throws(
      () => restoreEntries(ws, [{ relPath: 'stolen.txt', trashPath: join(root, 'outside.txt') }], { dataDir, home }),
      /Put Back/,
    );
    assert.equal(existsSync(join(ws, 'stolen.txt')), false);

    await assert.rejects(trashEntries(ws, [''], { platform: 'linux', home, dataDir }), /workspace root/);
    await assert.rejects(trashEntries(ws, ['../outside.txt'], { platform: 'linux', home, dataDir }), /escapes/);
  } finally {
    if (prevXdg !== undefined) process.env.XDG_DATA_HOME = prevXdg;
    cleanup();
  }
});

test('macOS trash goes through NSFileManager (osascript JXA) with the resulting path', async () => {
  const { root, ws, cleanup } = makeWs();
  try {
    writeFileSync(join(ws, 'x.md'), 'x');
    const calls = [];
    const execFn = async (cmd, args) => {
      calls.push({ cmd, args });
      return { stdout: JSON.stringify(['/Users/me/.Trash/x.md']) };
    };
    const res = await trashEntries(ws, ['x.md'], { platform: 'darwin', execFn, dataDir: join(root, 'data') });
    assert.equal(calls[0].cmd, '/usr/bin/osascript');
    assert.deepEqual(calls[0].args.slice(0, 2), ['-l', 'JavaScript']);
    assert.match(calls[0].args[3], /trashItemAtURLResultingItemURLError/);
    assert.doesNotMatch(calls[0].args[3], /\bRef\s*\(/, 'JXA Ref() out-params segfault on macOS');
    assert.ok(calls[0].args[calls[0].args.length - 1].replaceAll('\\', '/').endsWith('/ws/x.md'));
    assert.equal(res.trashed[0].trashPath, '/Users/me/.Trash/x.md');
    assert.ok(res.trashed[0].backupId);

    // Signal/empty-stderr failures report the signal instead of the last line of the JXA script
    await assert.rejects(
      trashEntries(ws, ['x.md'], {
        platform: 'darwin',
        dataDir: join(root, 'data'),
        execFn: async () => {
          const e = new Error('Command failed: /usr/bin/osascript ...\n}\n/ws/x.md');
          e.stderr = '';
          e.signal = 'SIGSEGV';
          throw e;
        },
      }),
      /Move to Trash failed \(SIGSEGV\)\./,
    );
  } finally {
    cleanup();
  }
});

test('move, copy, import, permanent delete and chunked upload', () => {
  const { root, ws, cleanup } = makeWs();
  try {
    mkdirSync(join(ws, 'src'));
    mkdirSync(join(ws, 'lib'));
    writeFileSync(join(ws, 'src', 'a.ts'), 'a');
    writeFileSync(join(ws, 'lib', 'a.ts'), 'other');

    // Move into another folder; conflicts are refused unless overwrite
    assert.throws(() => moveEntries(ws, [{ relPath: 'src/a.ts', newRelPath: 'lib/a.ts' }]), /already exists/);
    const mv = moveEntries(ws, [{ relPath: 'src/a.ts', newRelPath: 'a.ts' }]);
    assert.deepEqual(mv.moved, [{ oldRelPath: 'src/a.ts', newRelPath: 'a.ts', isDir: false }]);
    assert.throws(() => moveEntries(ws, [{ relPath: 'src', newRelPath: 'src/inner/src' }]), /into itself/);

    // Copy with "copy" naming
    const cp = copyEntries(ws, ['a.ts', 'lib'], { targetDirRel: '' });
    assert.deepEqual(
      cp.created.map((c) => c.relPath),
      ['a copy.ts', 'lib copy'],
    );
    assert.equal(readFileSync(join(ws, 'lib copy', 'a.ts'), 'utf-8'), 'other');
    assert.throws(() => copyEntries(ws, ['lib'], { targetDirRel: 'lib' }), /into itself/);

    // Cross-workspace move
    const ws2 = join(root, 'ws2');
    mkdirSync(ws2);
    const cross = moveEntries(ws, [{ relPath: 'a copy.ts', newRelPath: 'moved.ts' }], { targetWorkspace: ws2 });
    assert.equal(cross.moved[0].newRelPath, 'moved.ts');
    assert.equal(existsSync(join(ws2, 'moved.ts')), true);

    // Import from an absolute path (Finder drop/paste)
    mkdirSync(join(root, 'Downloads', 'pics'), { recursive: true });
    writeFileSync(join(root, 'Downloads', 'pics', 'p.png'), 'png');
    const imp = importExternalPaths(ws, [join(root, 'Downloads', 'pics')], { targetDirRel: 'src' });
    assert.equal(imp.created[0].relPath, 'src/pics');
    assert.equal(readFileSync(join(ws, 'src', 'pics', 'p.png'), 'utf-8'), 'png');

    // Upload: first chunk picks a free name, later chunks append
    writeFileSync(join(ws, 'up.bin'), 'existing');
    const first = writeUploadChunk(ws, { relPath: 'up.bin', base64: Buffer.from('hello ').toString('base64') });
    assert.equal(first.relPath, 'up copy.bin');
    writeUploadChunk(ws, { relPath: first.relPath, base64: Buffer.from('world').toString('base64'), append: true });
    assert.equal(readFileSync(join(ws, 'up copy.bin'), 'utf-8'), 'hello world');
    const dir = writeUploadChunk(ws, { relPath: 'src', isDir: true });
    assert.equal(dir.relPath, 'src copy');
    assert.throws(() => writeUploadChunk(ws, { relPath: '../x', base64: '' }), /escapes/);

    deleteEntriesPermanently(ws, ['lib copy']);
    assert.equal(existsSync(join(ws, 'lib copy')), false);
  } finally {
    cleanup();
  }
});

test('listing annotations: compact chains, gitignored entries, files.exclude', { skip: !hasGit }, async () => {
  const { ws, cleanup } = makeWs();
  try {
    mkdirSync(join(ws, 'src', 'ui', 'views'), { recursive: true });
    writeFileSync(join(ws, 'src', 'ui', 'views', 'a.ts'), '');
    mkdirSync(join(ws, 'pkg', 'only'), { recursive: true });
    mkdirSync(join(ws, 'pkg', 'only', '.DS_Store'), { recursive: true });
    mkdirSync(join(ws, 'build'));
    writeFileSync(join(ws, 'debug.log'), '');
    writeFileSync(join(ws, 'Thumbs.db'), '');
    writeFileSync(join(ws, '.gitignore'), 'build/\n*.log\n');
    execFileSync('git', ['init', '-q'], { cwd: ws });

    assert.deepEqual(compactChainFor(ws, 'src'), ['ui', 'views']);
    assert.deepEqual(compactChainFor(ws, 'src/ui/views'), []);

    const listing = listDirectory(ws, '', null);
    const ann = await annotateListing(ws, listing.entries, { filesExclude: '**/Thumbs.db' });
    const by = Object.fromEntries(ann.map((e) => [e.name, e]));
    assert.equal(by['Thumbs.db'], undefined, 'files.exclude hides entries');
    assert.equal(by.build.ignored, true);
    assert.equal(by['debug.log'].ignored, true);
    assert.equal(by.src.ignored, false);
    assert.deepEqual(by.src.compact, ['ui', 'views']);
    assert.equal(by.build.compact, undefined, 'ignored folders are not compacted');

    // Outside a git repository nothing is marked ignored
    const plain = mkdtempSync(join(tmpdir(), 'sidekick-plain-'));
    writeFileSync(join(plain, 'x.log'), '');
    const ann2 = await annotateListing(plain, listDirectory(plain, '', null).entries);
    assert.equal(ann2[0].ignored, false);
    rmSync(plain, { recursive: true, force: true });
  } finally {
    cleanup();
  }
});

test('problems: syntax errors from esbuild and JSON (JSONC aware), cached by mtime', async () => {
  const { ws, cleanup } = makeWs();
  try {
    writeFileSync(join(ws, 'bad.ts'), 'const x: number = ;\n');
    writeFileSync(join(ws, 'good.tsx'), 'export const A = () => <div>{1}</div>;\n');
    writeFileSync(join(ws, 'bad.json'), '{\n  "a": 1,\n}\n');
    writeFileSync(join(ws, 'tsconfig.json'), '{\n  // comment\n  "compilerOptions": {},\n}\n');
    writeFileSync(join(ws, 'App.svelte'), '<script lang="ts">\n  let x = ;\n</script>\n<h1>hi</h1>\n');
    writeFileSync(join(ws, 'style.css'), 'a { color: red; }\n');
    writeFileSync(join(ws, 'notes.md'), '# hi');
    const res = await checkProblems(ws, ['bad.ts', 'good.tsx', 'bad.json', 'tsconfig.json', 'App.svelte', 'style.css', 'notes.md', 'missing.ts']);
    assert.deepEqual(Object.keys(res.files).sort(), ['App.svelte', 'bad.json', 'bad.ts']);
    assert.equal(res.files['bad.ts'][0].line, 1);
    assert.equal(res.files['App.svelte'][0].line, 2, 'line numbers map back into the .svelte file');
    assert.ok(res.files['bad.json'][0].line >= 2);
    assert.deepEqual(checkJson('', 'x.json'), []);
  } finally {
    cleanup();
  }
});

test('timeline lists commits for one file (following renames) and shows a per-commit diff', { skip: !hasGit }, async () => {
  const { ws, cleanup } = makeWs();
  try {
    const g = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: ws, stdio: 'ignore' });
    g('init', '-q');
    writeFileSync(join(ws, 'old.txt'), 'one\n');
    g('add', '.');
    g('commit', '-qm', 'first');
    g('mv', 'old.txt', 'new.txt');
    g('commit', '-qm', 'rename');
    writeFileSync(join(ws, 'new.txt'), 'one\ntwo\n');
    g('commit', '-qam', 'second line');

    const tl = await fileTimeline(ws, 'new.txt');
    assert.equal(tl.isRepo, true);
    assert.deepEqual(
      tl.entries.map((e) => e.subject),
      ['second line', 'rename', 'first'],
    );
    assert.equal(tl.entries[2].path, 'old.txt');
    const d = await commitFileDiff(tl.repoRoot, tl.entries[0].hash, tl.entries[0].path);
    assert.match(d.diff, /\+two/);

    const nonRepo = mkdtempSync(join(tmpdir(), 'sidekick-norepo-'));
    writeFileSync(join(nonRepo, 'a.txt'), '');
    assert.equal((await fileTimeline(nonRepo, 'a.txt')).isRepo, false);
    rmSync(nonRepo, { recursive: true, force: true });
  } finally {
    cleanup();
  }
});

test('compare: two files, or a file against unsaved content', { skip: !hasGit }, async () => {
  const { ws, cleanup } = makeWs();
  try {
    writeFileSync(join(ws, 'a.txt'), 'one\ntwo\n');
    writeFileSync(join(ws, 'b.txt'), 'one\nthree\n');
    const r = await compareSides({ workspace: ws, relPath: 'a.txt' }, { workspace: ws, relPath: 'b.txt' });
    assert.equal(r.identical, false);
    assert.match(r.diff, /^diff --git a\/a\.txt b\/b\.txt/m);
    assert.match(r.diff, /-two\n\+three/);
    const same = await compareSides({ workspace: ws, relPath: 'a.txt' }, { content: 'one\ntwo\n', label: 'a.txt (unsaved)' });
    assert.equal(same.identical, true);
    const dirty = await compareSides({ workspace: ws, relPath: 'a.txt' }, { content: 'one\nTWO\n', relPath: 'a.txt', label: 'a.txt (unsaved)' });
    assert.match(dirty.diff, /\+\+\+ b\/a\.txt \(unsaved\)/);
    assert.equal(r.sides.mode, 'compare');
    assert.equal(r.sides.left.text, 'one\ntwo\n');
    assert.equal(r.sides.right.text, 'one\nthree\n');
    assert.equal(dirty.sides.relPath, 'a.txt');
    assert.equal(dirty.sides.right.text, 'one\nTWO\n');
  } finally {
    cleanup();
  }
});

// ---- Pure tree model ----------------------------------------------------------------------

const f = (relPath, type = 'file', extra = {}) => ({ name: relPath.split('/').pop(), relPath, type, ...extra });

test('file nesting groups children under parents (VS Code default patterns, one level deep)', () => {
  const entries = ['src', 'a.ts', 'a.js', 'a.js.map', 'a.d.ts', 'b.js', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsconfig.node.json', 'README.md'].map((n) =>
    f(n, n === 'src' ? 'dir' : 'file'),
  );
  const { visible, nests } = nestEntries(entries, compileNestingPatterns());
  assert.deepEqual(
    visible.map((e) => e.name),
    ['src', 'a.ts', 'b.js', 'package.json', 'tsconfig.json', 'README.md'],
  );
  assert.deepEqual(
    nests.get('a.ts').map((e) => e.name),
    ['a.d.ts', 'a.js', 'a.js.map'],
  );
  assert.deepEqual(
    nests.get('package.json').map((e) => e.name),
    ['package-lock.json', 'pnpm-lock.yaml'],
  );
  assert.deepEqual(
    nests.get('tsconfig.json').map((e) => e.name),
    ['tsconfig.node.json'],
  );
});

test('flattenRoot: compact folders, nests, loading placeholders, navigation and selection helpers', () => {
  const treeChildren = new Map([
    ['W::', [f('src', 'dir', { compact: ['ui'] }), f('lib', 'dir'), f('a.ts'), f('a.js')]],
    ['W::src/ui', [f('src/ui/app.mjs')]],
  ]);
  const rows = flattenRoot('W', {
    treeChildren,
    expandedDirs: new Set(['W::src/ui', 'W::lib']),
    loadingDirs: new Set(['W::lib']),
    compactFolders: true,
    nesting: compileNestingPatterns(),
  });
  assert.deepEqual(
    rows.map((r) => `${r.depth}:${r.label}${r.placeholder ? '(loading)' : ''}`),
    ['0:src/ui', '1:app.mjs', '0:lib', '1:undefined(loading)', '0:a.ts', '1:a.js'],
  );
  assert.equal(rows[0].key, 'W::src/ui', 'a compact row is keyed by its deepest folder');
  assert.deepEqual(rows[0].compact.map((c) => c.rel), ['src', 'src/ui']);
  assert.equal(rows[4].nestCount, 1);
  assert.equal(rows[5].nestParentKey, 'W::a.ts');

  const flat = flattenRoot('W', { treeChildren, expandedDirs: new Set(), compactFolders: false });
  assert.deepEqual(flat.map((r) => r.label), ['src', 'lib', 'a.ts', 'a.js']);

  // Keyboard
  assert.deepEqual(navigate(rows, 'W::src/ui', 'ArrowDown'), { focus: 'W::src/ui/app.mjs' });
  assert.deepEqual(navigate(rows, 'W::src/ui', 'ArrowRight'), { focus: 'W::src/ui/app.mjs' });
  assert.deepEqual(navigate(rows, 'W::src/ui', 'ArrowLeft'), { focus: 'W::src/ui', collapse: 'W::src/ui' });
  assert.deepEqual(navigate(rows, 'W::src/ui/app.mjs', 'ArrowLeft'), { focus: 'W::src/ui' });
  assert.deepEqual(navigate(rows, 'W::a.js', 'End'), { focus: 'W::a.js' });
  assert.deepEqual(navigate(rows, 'W::a.js', 'Home'), { focus: 'W::src/ui' });
  assert.equal(navigate(rows, 'W::lib', 'ArrowDown').focus, 'W::a.ts', 'placeholders are skipped');
  assert.equal(activeGuideKey(rows, 'W::src/ui/app.mjs'), 'W::src/ui');
  assert.equal(activeGuideKey(rows, 'W::src/ui'), 'W::src/ui');

  assert.deepEqual(rangeKeys(rows, 'W::a.js', 'W::lib'), ['W::lib', 'W::a.ts', 'W::a.js']);
  assert.deepEqual(topLevelKeys(['W::src', 'W::src/ui/app.mjs', 'W::a.ts', 'X::src/x']), ['W::src', 'W::a.ts', 'X::src/x']);

  assert.deepEqual(filterRows(rows, 'app').map((r) => r.label), ['src/ui', 'app.mjs']);
  assert.deepEqual(matchLabel('explorer.mjs', 'plor'), [[2, 6]]);
  assert.deepEqual(matchLabel('explorer.mjs', 'exm'), [[0, 2], [9, 10]]);
  assert.equal(matchLabel('abc', 'z'), null);
});

test('inline name validation and rename selection', () => {
  assert.match(validateEntryName('', {}).error, /must be provided/);
  assert.match(validateEntryName('A.ts', { siblings: ['a.ts'] }).error, /already exists/);
  assert.equal(validateEntryName('a.ts', { siblings: ['a.ts'], original: 'a.ts' }), null, 'renaming to itself is fine');
  assert.equal(validateEntryName('src/new/file.ts', { siblings: ['other'] }), null, 'nested paths are allowed');
  assert.match(validateEntryName('..', {}).error, /not valid/);
  assert.match(validateEntryName('a:b', { platform: 'win32' }).error, /not valid/);
  assert.match(validateEntryName(' x.ts', {}).warning, /whitespace/);
  assert.deepEqual(renameSelection('component.test.ts'), [0, 14]);
  assert.deepEqual(renameSelection('.env'), [0, 4]);
  assert.deepEqual(renameSelection('Makefile'), [0, 8]);
});

test('outline symbols for JS/TS, Python, Go, Markdown, JSON', () => {
  const ts = outlineSymbols(
    [
      'import x from "y";',
      '/* class Fake { } */',
      'export interface Props { a: string }',
      'export type Id = string;',
      'export enum Color { Red }',
      'export class Store {',
      '  private items = [];',
      '  constructor() {}',
      '  async load(id: string): Promise<void> {',
      '    if (id) {',
      '    }',
      '  }',
      '}',
      'export const useThing = (a) => a;',
      'export default function main() {}',
      'const LIMIT = 10;',
    ].join('\n'),
    'store.ts',
  );
  assert.deepEqual(
    ts.map((s) => `${s.kind}:${s.name}`),
    ['interface:Props', 'type:Id', 'enum:Color', 'class:Store', 'function:useThing', 'function:main', 'constant:LIMIT'],
  );
  assert.deepEqual(ts[3].children.map((c) => c.name), ['constructor', 'load']);
  assert.equal(ts[3].line, 6);

  const py = outlineSymbols('class A:\n    def f(self):\n        pass\n\ndef g():\n    pass\n', 'a.py');
  assert.deepEqual(py.map((s) => `${s.kind}:${s.name}:${s.children.map((c) => `${c.kind}:${c.name}`)}`), ['class:A:method:f', 'function:g:']);

  const go = outlineSymbols('package x\ntype S struct {}\nfunc (s *S) Do() {}\nfunc Main() {}\n', 'x.go');
  assert.deepEqual(go.map((s) => `${s.kind}:${s.name}`), ['struct:S', 'method:Do', 'function:Main']);

  const md = outlineSymbols('# Title\n## A\n```\n# not a heading\n```\n## B\n### B1\n', 'README.md');
  assert.equal(md[0].name, 'Title');
  assert.deepEqual(md[0].children.map((c) => c.name), ['A', 'B']);
  assert.deepEqual(md[0].children[1].children.map((c) => c.name), ['B1']);

  assert.deepEqual(outlineSymbols('{\n  "name": "x",\n  "scripts": {\n    "a": 1\n  }\n}', 'package.json').map((s) => s.name), ['name', 'scripts']);
  assert.deepEqual(outlineSymbols('anything', 'image.png'), []);
});
