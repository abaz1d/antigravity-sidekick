import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getPreviewKind,
  parseDelimitedTable,
  renderMarkdownHtml,
  renderMermaidSvg,
  sanitizeSvg,
  shouldDefaultToPreview,
} from '../src/ui/rich_preview.mjs';
import { readWorkspaceFile } from '../src/file_editor.mjs';
import { createSidekickServer } from '../src/server.mjs';
import { TerminalManager } from '../src/terminal.mjs';

test('rich_preview detects kinds, sanitizes SVG, renders Markdown and offline Mermaid', () => {
  assert.equal(getPreviewKind('README.md'), 'markdown');
  assert.equal(getPreviewKind('flow.mmd'), 'mermaid');
  assert.equal(getPreviewKind('assets/logo.svg'), 'svg');
  assert.equal(getPreviewKind('photo.png'), 'image');
  assert.equal(getPreviewKind('data.csv'), 'csv');
  assert.equal(getPreviewKind('data.tsv'), 'csv');
  assert.equal(getPreviewKind('clip.mp4'), 'video');
  assert.equal(getPreviewKind('song.mp3'), 'audio');
  assert.equal(getPreviewKind('index.js'), null);
  assert.equal(shouldDefaultToPreview('svg'), true);
  assert.equal(shouldDefaultToPreview('csv'), true);
  assert.equal(shouldDefaultToPreview('video'), true);
  assert.equal(shouldDefaultToPreview('audio'), true);
  assert.equal(shouldDefaultToPreview('markdown'), false);

  const csvParsed = parseDelimitedTable('name,note\n"Ali, B.","he said ""hi"""\nSiti,ok', 'users.csv');
  assert.deepEqual(csvParsed.headers, ['name', 'note']);
  assert.deepEqual(csvParsed.rows, [
    ['Ali, B.', 'he said "hi"'],
    ['Siti', 'ok'],
  ]);
  const tsvParsed = parseDelimitedTable('col1\tcol2\n1\t2', 'rows.tsv');
  assert.equal(tsvParsed.delim, '\t');
  assert.deepEqual(tsvParsed.rows, [['1', '2']]);

  const dirtySvg =
    '<svg onclick="alert(1)"><script>evil()</script><a href="javascript:alert(2)"><rect width="10" height="10"/></a><foreignObject><div/></foreignObject></svg>';
  const cleanSvg = sanitizeSvg(dirtySvg);
  assert.ok(!cleanSvg.includes('<script'));
  assert.ok(!cleanSvg.includes('onclick'));
  assert.ok(!cleanSvg.includes('javascript:'));
  assert.ok(!cleanSvg.includes('foreignObject'));
  assert.ok(cleanSvg.includes('<rect'));

  const flow = renderMermaidSvg('flowchart LR\nA[Client] -->|HTTP| B(Server)\nB --> C{OK?}');
  assert.equal(flow.supported, true);
  assert.ok(flow.html.includes('<svg'));
  assert.ok(flow.html.includes('Client') && flow.html.includes('HTTP'));

  const seq = renderMermaidSvg('sequenceDiagram\nClient->>API: GET /users\nAPI-->>Client: 200 OK');
  assert.equal(seq.supported, true);
  assert.ok(seq.html.includes('GET /users'));

  const unsupported = renderMermaidSvg('pie title Pets\n"Dogs" : 50');
  assert.equal(unsupported.supported, false);

  const md = renderMarkdownHtml(
    '# Hello <script>x</script>\n\n- [x] Done\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```mermaid\ngraph TD\nX --> Y\n```',
  );
  assert.ok(md.includes('<h1>Hello &lt;script&gt;x&lt;/script&gt;</h1>'));
  assert.ok(md.includes('class="md-task"'));
  assert.ok(md.includes('<table class="md-table">'));
  assert.ok(md.includes('class="mmd-svg"'));
});

test('readWorkspaceFile returns data URL for PNG images within 512 KB cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-img-'));
  try {
    // Minimal 1x1 transparent PNG
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    writeFileSync(join(dir, 'pixel.png'), Buffer.from(pngBase64, 'base64'));
    const res = readWorkspaceFile(dir, 'pixel.png');
    assert.equal(res.binary, true);
    assert.equal(res.language, 'image');
    assert.equal(res.mimeType, 'image/png');
    assert.ok(res.imageDataUrl.startsWith('data:image/png;base64,'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorkspaceFile classifies audio/video and /media HTTP handler streams Range requests with auth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-media-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-media-data-'));
  const termManager = new TerminalManager();
  try {
    const payload = Buffer.from('0123456789ABCDEF');
    writeFileSync(join(dir, 'demo.mp4'), payload);
    const meta = readWorkspaceFile(dir, 'demo.mp4');
    assert.equal(meta.binary, true);
    assert.equal(meta.language, 'video');
    assert.equal(meta.mimeType, 'video/mp4');
    assert.equal(meta.size, 16);

    createSidekickServer(dataDir, { terminalManager: termManager });
    const srv = await termManager.ensureWsServer();
    const httpOrigin = srv.origin.replace(/^ws:/, 'http:');
    const mediaUrl = `${httpOrigin}/media?token=${encodeURIComponent(srv.token)}&workspace=${encodeURIComponent(dir)}&relPath=demo.mp4`;

    const unauth = await fetch(`${httpOrigin}/media?token=bad&workspace=${encodeURIComponent(dir)}&relPath=demo.mp4`);
    assert.equal(unauth.status, 401);

    const partial = await fetch(mediaUrl, { headers: { Range: 'bytes=4-9' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-type'), 'video/mp4');
    assert.equal(partial.headers.get('content-range'), 'bytes 4-9/16');
    assert.equal(await partial.text(), '456789');

    const traversal = await fetch(
      `${httpOrigin}/media?token=${encodeURIComponent(srv.token)}&workspace=${encodeURIComponent(dir)}&relPath=../secret.mp4`,
    );
    assert.equal(traversal.status, 404);
  } finally {
    termManager.disposeAll();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
