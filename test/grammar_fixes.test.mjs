import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createJavaScriptRegexEngine } from '@shikijs/engine-javascript';
import { INITIAL, Registry } from '@shikijs/vscode-textmate';
import { fixGrammar } from '../src/ui/monaco/grammar_fixes.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const assets = JSON.parse(gunzipSync(readFileSync(join(ROOT, 'vendor/vscode/assets.json.gz'))));

test('Go struct fields with interface{} and a long tag tokenize without catastrophic backtracking', async () => {
  const engine = createJavaScriptRegexEngine({ forgiving: true });
  const registry = new Registry({
    onigLib: { createOnigScanner: (p) => engine.createScanner(p), createOnigString: (s) => engine.createString(s) },
    loadGrammar: (scope) => (scope === 'source.go' ? fixGrammar(scope, assets.grammars[scope]) : null),
  });
  const grammar = await registry.loadGrammar('source.go');
  const lines = ['type T struct {', '\tExcludePersonelIDs interface{} `json:"exclude_personel_ids"`', '}', 'var x struct{ a int; b string }'];
  let stack = INITIAL;
  const started = performance.now();
  for (const line of lines) stack = grammar.tokenizeLine(line, stack).ruleStack;
  assert.ok(performance.now() - started < 2000, 'tokenizing took too long');
});

test('fixGrammar still finds the pattern it rewrites in the vendored Go grammar', () => {
  assert.notEqual(JSON.stringify(fixGrammar('source.go', assets.grammars['source.go'])), JSON.stringify(JSON.parse(assets.grammars['source.go'])));
});
