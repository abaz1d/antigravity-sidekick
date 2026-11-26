import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQueryRegex,
  previewReplacement,
  buildSearchRows,
  filesUnderFolder,
  formatSearchEditor,
  pushHistory,
  formatBadge,
} from '../src/ui/search_view.mjs';

const file = (ws, relPath, n) => ({
  workspace: ws,
  relPath,
  name: relPath.split('/').pop(),
  dir: relPath.split('/').slice(0, -1).join('/'),
  matches: Array.from({ length: n }, (_, i) => ({ line: i + 1, col: 0, rawCol: 0, matchLen: 3, text: `foo ${i}` })),
});

test('buildQueryRegex mirrors the search toggles', () => {
  assert.equal(buildQueryRegex(''), null);
  assert.ok(buildQueryRegex('a.b').test('xa.by'));
  assert.ok(!buildQueryRegex('a.b').test('axb'));
  assert.ok(buildQueryRegex('a.b', { isRegex: true }).test('axb'));
  assert.ok(!buildQueryRegex('Foo', { caseSensitive: true }).test('foo'));
  assert.ok(!buildQueryRegex('foo', { wholeWord: true }).test('foobar'));
  assert.ok(buildQueryRegex('foo', { wholeWord: true }).test('a foo b'));
  assert.equal(buildQueryRegex('(', { isRegex: true }), null);
});

test('previewReplacement expands groups and preserves case', () => {
  assert.equal(previewReplacement('foo123', 'n$1', { query: 'foo(\\d+)', isRegex: true }), 'n123');
  assert.equal(previewReplacement('foo', '$&!', { query: 'foo', isRegex: true }), 'foo!');
  assert.equal(previewReplacement('Foo', 'bar', { preserveCase: true }), 'Bar');
  assert.equal(previewReplacement('FOO', 'bar', { preserveCase: true }), 'BAR');
  assert.equal(previewReplacement('foo', '$1', {}), '$1');
});

test('buildSearchRows list mode: files then matches, collapsed hides matches', () => {
  const files = [file('/w', 'src/b.js', 2), file('/w', 'a.js', 1)];
  const rows = buildSearchRows(files);
  assert.deepEqual(rows.map((r) => r.kind), ['file', 'match', 'file', 'match', 'match']);
  assert.equal(rows[0].file.relPath, 'a.js');
  const collapsed = new Set([rows[2].key]);
  assert.deepEqual(buildSearchRows(files, { collapsed }).map((r) => r.kind), ['file', 'match', 'file']);
});

test('buildSearchRows tree mode compacts single-child folder chains', () => {
  const files = [file('/w', 'src/ui/x.js', 1), file('/w', 'src/ui/y.js', 2), file('/w', 'top.js', 1)];
  const rows = buildSearchRows(files, { mode: 'tree' });
  const folder = rows.find((r) => r.kind === 'folder');
  assert.equal(folder.label, 'src/ui');
  assert.equal(folder.count, 3);
  assert.equal(folder.relDir, 'src/ui');
  assert.equal(rows.filter((r) => r.kind === 'file').length, 3);
  const collapsed = new Set([folder.key]);
  const r2 = buildSearchRows(files, { mode: 'tree', collapsed });
  assert.deepEqual(r2.map((r) => r.kind), ['folder', 'file', 'match']);
  assert.equal(filesUnderFolder(files, '/w', 'src/ui').length, 2);
});

test('buildSearchRows tree mode adds a root per workspace when multi-root', () => {
  const files = [file('/a', 'x.js', 1), file('/b', 'y.js', 1)];
  const rows = buildSearchRows(files, { mode: 'tree', multiRoot: true });
  assert.deepEqual(rows.filter((r) => r.kind === 'folder').map((r) => r.label), ['a', 'b']);
});

test('formatSearchEditor writes VS Code search editor text', () => {
  const { text, entries } = formatSearchEditor({
    query: 'foo',
    flags: { caseSensitive: true, isRegex: true },
    include: 'src',
    files: [file('/w', 'src/a.js', 2)],
    totalMatches: 2,
  });
  assert.match(text, /^# Query: foo\n# Flags: CaseSensitive RegExp\n# Including: src\n\n2 results - 1 file\n\nsrc\/a\.js:\n {4}1: foo 0\n {4}2: foo 1$/);
  assert.equal(entries.length, 2);
  assert.equal(text.split('\n')[entries[1].lineIndex], '    2: foo 1');
});

test('history keeps unique entries, newest last', () => {
  let h = [];
  h = pushHistory(h, 'a');
  h = pushHistory(h, 'b');
  h = pushHistory(h, 'a');
  h = pushHistory(h, '  ');
  assert.deepEqual(h, ['b', 'a']);
});

test('formatBadge', () => {
  assert.equal(formatBadge(0), '');
  assert.equal(formatBadge(42), '42');
  assert.equal(formatBadge(1500), '1K');
  assert.equal(formatBadge(25000), '25K+');
});

test('wrapRangesInHtml keeps highlighted HTML valid', async () => {
  const { wrapRangesInHtml } = await import('../src/ui/code_editor.mjs');
  assert.equal(
    wrapRangesInHtml('<span class="k">const</span> x', [[2, 7]], 'h'),
    '<span class="k">co<span class="h">nst</span></span><span class="h"> x</span>',
  );
  assert.equal(wrapRangesInHtml('a&lt;b', [[1, 2]], 'h'), 'a<span class="h">&lt;</span>b');
  assert.equal(wrapRangesInHtml('abc', [], 'h'), 'abc');
});
