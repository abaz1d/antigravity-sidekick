import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { jsonSymbols } from '../src/ui/monaco/json_outline.mjs';
import { toLanguageConfiguration } from '../src/ui/monaco/language_config.mjs';
import { DEFAULT_SETTINGS, loadSettings } from '../src/ui/settings_view.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');

test('jsonSymbols outlines properties like the JSON language server (no root symbol, JSONC tolerant)', () => {
  const text = '// c\n{\n  "name": "app",\n  "deps": { "a": "^1", },\n  /* x */ "list": [1, { "b": null }]\n}\n';
  const syms = jsonSymbols(text);
  assert.deepEqual(
    syms.map((s) => [s.name, s.kind]),
    [
      ['name', 14],
      ['deps', 1],
      ['list', 17],
    ],
  );
  const deps = syms[1];
  assert.equal(text.slice(deps.selStart, deps.selEnd), '"deps"');
  assert.equal(text.slice(deps.start, deps.end), '"deps": { "a": "^1", }');
  assert.deepEqual(deps.children.map((c) => c.name), ['a']);
  assert.deepEqual(syms[2].children.map((c) => [c.name, c.kind]), [
    ['0', 15],
    ['1', 1],
  ]);
  assert.deepEqual(jsonSymbols(''), []);
  assert.doesNotThrow(() => jsonSymbols('{"a": [1, 2'));
});

test('toLanguageConfiguration converts VS Code language-configuration.json to Monaco', () => {
  const conf = toLanguageConfiguration({
    comments: { lineComment: { comment: '//', noIndent: false }, blockComment: ['/*', '*/'] },
    brackets: [['{', '}'], ['['], ['(', ')']],
    autoClosingPairs: [['{', '}'], { open: '"', close: '"', notIn: 'string' }],
    surroundingPairs: [['(', ')'], { open: "'", close: "'" }],
    wordPattern: { pattern: '\\w+', flags: 'g' },
    indentationRules: { increaseIndentPattern: '^.*\\{[^}"\']*$', decreaseIndentPattern: { pattern: '^\\s*\\}' } },
    folding: { offSide: true, markers: { start: '^\\s*//\\s*#region', end: '^\\s*//\\s*#endregion' } },
    onEnterRules: [{ beforeText: '^\\s*/\\*\\*(?!/)([^*]|\\*(?!/))*$', afterText: '^\\s*\\*/$', action: { indent: 'indentOutdent', appendText: ' * ' } }],
  });
  assert.equal(conf.comments.lineComment, '//');
  assert.deepEqual(conf.comments.blockComment, ['/*', '*/']);
  assert.equal(conf.brackets.length, 2, 'malformed bracket pair dropped');
  assert.deepEqual(conf.autoClosingPairs[1], { open: '"', close: '"', notIn: ['string'] });
  assert.deepEqual(conf.surroundingPairs[1], { open: "'", close: "'" });
  assert.ok(conf.wordPattern instanceof RegExp && conf.wordPattern.flags === 'g');
  assert.ok(conf.indentationRules.increaseIndentPattern.test('if (a) {'));
  assert.ok(conf.folding.offSide && conf.folding.markers.start.test('// #region x'));
  assert.equal(conf.onEnterRules[0].action.indentAction, 2);
  assert.equal(conf.onEnterRules[0].action.appendText, ' * ');
  // Oniguruma-only syntax is skipped instead of throwing
  assert.equal(toLanguageConfiguration({ wordPattern: '(?<!' }).wordPattern, undefined);
});

test('settings saved before the Monaco editor move to VS Code defaults once', () => {
  const store = (obj) => ({ getItem: (k) => (k === 'sidekick:settings' ? JSON.stringify(obj) : null) });
  const old = loadSettings(store({ editorFontSize: 13.5, tabSize: 2 }));
  assert.equal(old.editorFontSize, 12);
  assert.equal(old.tabSize, 4);
  assert.equal(old.settingsVersion, DEFAULT_SETTINGS.settingsVersion);
  const chosen = loadSettings(store({ editorFontSize: 13.5, tabSize: 2, settingsVersion: 2 }));
  assert.equal(chosen.editorFontSize, 13.5, 'an explicit choice after the move is kept');
  assert.equal(chosen.tabSize, 2);
  assert.equal(loadSettings(store({ editorFontSize: 15 })).editorFontSize, 15);
});

test('vendored VS Code assets carry the IDE themes, grammars and language configurations', () => {
  const file = join(ROOT, 'vendor/vscode/assets.json.gz');
  if (!existsSync(file)) return;
  const assets = JSON.parse(gunzipSync(readFileSync(file)).toString('utf-8'));
  assert.equal(assets.themes.dark.colors['editor.background'].toUpperCase(), '#1F1F1F');
  assert.ok(assets.themes.dark.tokenColors.length > 20);
  for (const scope of ['source.js', 'source.ts', 'source.json', 'text.html.basic', 'source.css', 'source.go']) {
    assert.equal(typeof assets.grammars[scope], 'string', scope);
  }
  const ts = assets.languages.find((l) => l.id === 'typescript');
  assert.ok(ts.extensions.includes('.ts'));
  assert.ok(ts.configuration?.comments?.lineComment);
  for (const id of ['ini', 'go.mod', 'dockercompose', 'prompt', 'instructions']) {
    const scope = assets.scopes.find((s) => s.language === id);
    assert.ok(scope && typeof assets.grammars[scope.scopeName] === 'string', `${id} keeps its TextMate scope`);
  }
});

// ---- Monaco diff editor: line changes → git patch regions ----

test('monacoChangesToRegions maps Monaco line changes onto line_diff regions', async () => {
  const { monacoChangesToRegions } = await import('../src/ui/diff_view.mjs');
  const regions = monacoChangesToRegions(
    [
      { originalStartLineNumber: 2, originalEndLineNumber: 3, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 }, // 2 lines → 1 line
      { originalStartLineNumber: 5, originalEndLineNumber: 0, modifiedStartLineNumber: 6, modifiedEndLineNumber: 7 }, // insert after original line 5
      { originalStartLineNumber: 8, originalEndLineNumber: 8, modifiedStartLineNumber: 8, modifiedEndLineNumber: 0 }, // delete original line 8
    ],
    10,
    10,
  );
  assert.deepEqual(regions, [
    { aStart: 1, aEnd: 3, bStart: 1, bEnd: 2 },
    { aStart: 5, aEnd: 5, bStart: 5, bEnd: 7 },
    { aStart: 7, aEnd: 8, bStart: 8, bEnd: 8 },
  ]);
});

test('monacoChangesToRegions drops a change that only covers the end-of-file newline', async () => {
  const { monacoChangesToRegions } = await import('../src/ui/diff_view.mjs');
  const regions = monacoChangesToRegions(
    [{ originalStartLineNumber: 3, originalEndLineNumber: 3, modifiedStartLineNumber: 2, modifiedEndLineNumber: 0 }],
    2,
    2,
  );
  assert.deepEqual(regions, [null]);
});

test('block patches built from Monaco regions apply cleanly', async () => {
  const { monacoChangesToRegions } = await import('../src/ui/diff_view.mjs');
  const { selectedChangesPatch, splitLines } = await import('../src/ui/line_diff.mjs');
  const a = splitLines('one\ntwo\nthree\nfour\n');
  const b = splitLines('one\nTWO\nthree\nfour\nfive\n');
  const regions = monacoChangesToRegions(
    [
      { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
      { originalStartLineNumber: 4, originalEndLineNumber: 0, modifiedStartLineNumber: 5, modifiedEndLineNumber: 5 },
    ],
    a.lines.length,
    b.lines.length,
  );
  const patch = selectedChangesPatch({ a: a.lines, b: b.lines, aNoEol: a.noEol, bNoEol: b.noEol, changes: regions, selected: [1], oldPath: 'f.txt', newPath: 'f.txt', direction: 'forward' });
  assert.match(patch, /\+five/);
  assert.doesNotMatch(patch, /\+TWO/);
});

test('code_editor reuses Monaco slot, skips 0x0 layout/saveViewState while hidden, and relayouts on reveal', async () => {
  const src = readFileSync(join(ROOT, 'src/ui/code_editor.mjs'), 'utf-8');
  assert.match(src, /function isHostVisible\(\)/);
  assert.match(src, /function saveViewState\(\)/);
  assert.match(src, /function relayout\(/);
  assert.match(src, /needsLayoutOnVisible = true/);
  const appSrc = readFileSync(join(ROOT, 'src/ui/app.mjs'), 'utf-8');
  assert.match(appSrc, /if \(tab\._reloadPromise\) return tab\._reloadPromise;/);
  assert.match(appSrc, /codeEditorCtrl\.saveViewState\(\)/);
  assert.match(appSrc, /codeEditorCtrl\.relayout\(\{ forceRedraw: true \}\)/);
});

test('db query Monaco host stays bounded inside .db-sql-editor-slot and attaches before create', () => {
  const styles = readFileSync(join(ROOT, 'src/ui/styles.css'), 'utf-8');
  const slotMatch = styles.match(/\.db-sql-editor-slot\s*\{([^}]*)\}/);
  assert.ok(slotMatch && /position:\s*relative;/.test(slotMatch[1]));
  assert.doesNotMatch(slotMatch[1], /overflow:\s*hidden/, '.db-sql-editor-slot must not clip Monaco .context-view hovers');
  assert.match(styles, /\.monaco-editor\s*>\s*\.context-view\s*\{[^}]*width:\s*max-content;/);
  assert.match(styles, /\.workbench-hover-container:not\(\.locked\)[^}]*\{[^}]*pointer-events:\s*none;/);
  const dbSrc = readFileSync(join(ROOT, 'src/ui/db_view.mjs'), 'utf-8');
  const attachIdx = dbSrc.indexOf('slot.appendChild(host)');
  const createIdx = dbSrc.indexOf('monaco.editor.create(host');
  assert.ok(attachIdx > 0 && createIdx > attachIdx, 'host is attached to slot before monaco.editor.create');
});

test('currentThemeKind resolves light, black, and dark fallback from document dataset.theme', async () => {
  const { currentThemeKind } = await import('../src/ui/monaco_host.mjs');
  const prevDoc = globalThis.document;
  try {
    globalThis.document = { documentElement: { dataset: { theme: 'black' } } };
    assert.equal(currentThemeKind(), 'black');
    globalThis.document.documentElement.dataset.theme = 'light';
    assert.equal(currentThemeKind(), 'light');
    globalThis.document.documentElement.dataset.theme = 'other';
    assert.equal(currentThemeKind(), 'dark');
  } finally {
    globalThis.document = prevDoc;
  }
});
