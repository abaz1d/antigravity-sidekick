import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildContextItemKey,
  buildContextPillLabel,
  buildDragDataPayloads,
  formatContextBlock,
  toFileUri,
} from '../src/ui/drag_context.mjs';

test('toFileUri encodes path segments while preserving slashes', () => {
  assert.equal(
    toFileUri('/Users/dev/my project/src/app.mjs'),
    'file:///Users/dev/my%20project/src/app.mjs',
  );
  assert.equal(
    toFileUri('/Users/dev/café/index.ts'),
    'file:///Users/dev/caf%C3%A9/index.ts',
  );
});

test('buildDragDataPayloads populates VS Code, Antigravity, and HTML5 URI/file payloads for files, folders, and selections', () => {
  const fileDesc = {
    kind: 'file',
    workspace: '/Users/dev/sidekick',
    relPath: 'src/server.mjs',
    absPath: '/Users/dev/sidekick/src/server.mjs',
    name: 'server.mjs',
  };
  const filePayloads = buildDragDataPayloads(fileDesc);
  assert.equal(filePayloads['text/uri-list'], 'file:///Users/dev/sidekick/src/server.mjs');
  assert.equal(
    filePayloads['application/vnd.code.uri-list'],
    'file:///Users/dev/sidekick/src/server.mjs',
  );
  assert.deepEqual(JSON.parse(filePayloads.ResourceURLs), [
    'file:///Users/dev/sidekick/src/server.mjs',
  ]);
  assert.deepEqual(JSON.parse(filePayloads.codefiles), ['/Users/dev/sidekick/src/server.mjs']);
  assert.equal(filePayloads['text/markdown'], '[server.mjs](file:///Users/dev/sidekick/src/server.mjs)');
  assert.ok(filePayloads.DownloadURL.startsWith('text/plain:server.mjs:file:///'));

  const dirDesc = {
    kind: 'dir',
    workspace: '/Users/dev/sidekick',
    relPath: 'src/ui',
    absPath: '/Users/dev/sidekick/src/ui',
    name: 'ui',
  };
  const dirPayloads = buildDragDataPayloads(dirDesc);
  assert.equal(dirPayloads['text/uri-list'], 'file:///Users/dev/sidekick/src/ui');
  assert.equal(dirPayloads.DownloadURL, undefined);
  assert.equal(buildContextPillLabel(dirDesc), 'ui/');

  const selDesc = {
    kind: 'file',
    workspace: '/Users/dev/sidekick',
    relPath: 'src/ui/app.mjs',
    absPath: '/Users/dev/sidekick/src/ui/app.mjs',
    name: 'app.mjs',
    startLine: 10,
    endLine: 25,
    snippet: 'const x = 1;',
    language: 'javascript',
  };
  const selPayloads = buildDragDataPayloads(selDesc);
  assert.equal(buildContextPillLabel(selDesc), 'app.mjs:L10-25');
  assert.ok(selPayloads['text/markdown'].includes('#L10-L25'));
  assert.ok(selPayloads['text/plain'].includes('const x = 1;'));
});

test('formatContextBlock formats file, line-range excerpt, directory listing, diff, and binary blocks', () => {
  const dirBlock = formatContextBlock(
    {
      kind: 'dir',
      workspace: '/Users/dev/sidekick',
      relPath: 'src/ui',
      absPath: '/Users/dev/sidekick/src/ui',
      name: 'ui',
    },
    {
      entries: [
        { name: 'app.mjs', relPath: 'src/ui/app.mjs', type: 'file' },
        { name: 'components', relPath: 'src/ui/components', type: 'dir' },
      ],
    },
  );
  assert.ok(dirBlock.text.includes('Directory `src/ui`'));
  assert.ok(dirBlock.text.includes('- [file] src/ui/app.mjs'));
  assert.ok(dirBlock.text.includes('- [dir] src/ui/components'));

  const excerptBlock = formatContextBlock(
    {
      kind: 'file',
      workspace: '/Users/dev/sidekick',
      relPath: 'src/index.ts',
      absPath: '/Users/dev/sidekick/src/index.ts',
      name: 'index.ts',
      startLine: 2,
      endLine: 3,
    },
    {
      content: 'line1\nline2\nline3\nline4',
      language: 'typescript',
    },
  );
  assert.ok(excerptBlock.text.includes('lines 2-3'));
  assert.ok(excerptBlock.text.includes('line2\nline3'));
  assert.ok(!excerptBlock.text.includes('line1'));

  const diffBlock = formatContextBlock(
    {
      kind: 'diff',
      workspace: '/Users/dev/sidekick',
      relPath: 'src/server.mjs',
      absPath: '/Users/dev/sidekick/src/server.mjs',
      name: 'server.mjs',
      staged: true,
    },
    { diff: '+added line' },
  );
  assert.ok(diffBlock.text.includes('Git staged diff for `src/server.mjs`'));
  assert.ok(diffBlock.text.includes('+added line'));

  assert.notEqual(
    buildContextItemKey({ kind: 'file', workspace: '/w', relPath: 'a.ts', startLine: 1, endLine: 5 }),
    buildContextItemKey({ kind: 'file', workspace: '/w', relPath: 'a.ts' }),
  );
});
