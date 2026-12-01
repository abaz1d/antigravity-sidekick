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
import { Readable } from 'node:stream';
import { readWorkspaceFile } from '../src/file_editor.mjs';
import { createSidekickServer } from '../src/server.mjs';
import { SftpManager } from '../src/sftp.mjs';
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
  assert.equal(getPreviewKind('spec.pdf'), 'pdf');
  assert.equal(getPreviewKind('index.js'), null);
  assert.equal(shouldDefaultToPreview('svg'), true);
  assert.equal(shouldDefaultToPreview('csv'), true);
  assert.equal(shouldDefaultToPreview('video'), true);
  assert.equal(shouldDefaultToPreview('audio'), true);
  assert.equal(shouldDefaultToPreview('pdf'), true);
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

  const er = renderMermaidSvg('erDiagram\nUSERS ||--o{ ORDERS : places\nUSERS {\n  int id PK\n  string email\n}');
  assert.equal(er.supported, true);
  assert.ok(er.html.includes('<svg') && er.html.includes('USERS') && er.html.includes('ORDERS') && er.html.includes('places'));

  const unsupported = renderMermaidSvg('pie title Pets\n"Dogs" : 50');
  assert.equal(unsupported.supported, false);

  const md = renderMarkdownHtml(
    '# Hello <script>x</script>\n\n![Logo](https://example.com/logo.png) See [Guide](docs/guide.md) and [Bad](javascript:alert(1))\n\n- [x] Done\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```mermaid\ngraph TD\nX --> Y\n```',
  );
  assert.ok(md.includes('<h1>Hello &lt;script&gt;x&lt;/script&gt;</h1>'));
  assert.ok(md.includes('<img class="md-img" src="https://example.com/logo.png"'));
  assert.ok(md.includes('data-md-rel="docs/guide.md"'));
  assert.ok(!md.includes('data-md-rel="javascript:'));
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

test('SftpManager.readRemoteFile and /sftp-media support remote images, audio/video, and binary metadata', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-sftp-media-'));
  const termManager = new TerminalManager();
  const sftpManager = new SftpManager();
  const pngBuf = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  const jpgPayload = Buffer.from('0123456789ABCDEF');
  let getCalls = [];
  const files = {
    '/uploads/small.png': { size: pngBuf.length, buf: pngBuf },
    '/uploads/large.jpg': { size: 900 * 1024, buf: jpgPayload },
    '/uploads/clip.mp4': { size: 12345, buf: jpgPayload },
    '/uploads/archive.bin': { size: 4, buf: Buffer.from([0x00, 0x01, 0x02, 0x03]) },
    '/uploads/notes.txt': { size: 5, buf: Buffer.from('hello', 'utf-8') },
    '/uploads/stream.jpg': { size: jpgPayload.length, buf: jpgPayload },
  };
  sftpManager.connections.set('conn1', {
    lastUsed: Date.now(),
    client: {
      async stat(p) {
        const f = files[p];
        if (!f) throw new Error('ENOENT');
        return { isFile: true, size: f.size, modifyTime: 1000 };
      },
      async get(p) {
        getCalls.push(p);
        return files[p].buf;
      },
      createReadStream(p, opts = {}) {
        const b = files[p].buf;
        const start = opts.start ?? 0;
        const end = opts.end ?? b.length - 1;
        return Readable.from(b.subarray(start, end + 1));
      },
    },
  });

  try {
    const small = await sftpManager.readRemoteFile({ connId: 'conn1', remotePath: '/uploads/small.png' });
    assert.equal(small.binary, true);
    assert.equal(small.language, 'image');
    assert.equal(small.mimeType, 'image/png');
    assert.equal(small.imageTooLarge, false);
    assert.ok(small.imageDataUrl.startsWith('data:image/png;base64,'));

    getCalls = [];
    const large = await sftpManager.readRemoteFile({ connId: 'conn1', remotePath: '/uploads/large.jpg' });
    assert.equal(large.binary, true);
    assert.equal(large.language, 'image');
    assert.equal(large.mimeType, 'image/jpeg');
    assert.equal(large.imageDataUrl, null);
    assert.equal(large.imageTooLarge, true);
    assert.deepEqual(getCalls, []);

    const video = await sftpManager.readRemoteFile({ connId: 'conn1', remotePath: '/uploads/clip.mp4' });
    assert.equal(video.binary, true);
    assert.equal(video.language, 'video');
    assert.equal(video.mimeType, 'video/mp4');
    assert.deepEqual(getCalls, []);

    const bin = await sftpManager.readRemoteFile({ connId: 'conn1', remotePath: '/uploads/archive.bin' });
    assert.equal(bin.binary, true);
    assert.equal(bin.language, 'binary');

    const txt = await sftpManager.readRemoteFile({ connId: 'conn1', remotePath: '/uploads/notes.txt' });
    assert.equal(txt.binary, false);
    assert.equal(txt.content, 'hello');

    createSidekickServer(dataDir, { terminalManager: termManager, sftpManager });
    const srv = await termManager.ensureWsServer();
    const httpOrigin = srv.origin.replace(/^ws:/, 'http:');

    const unauth = await fetch(`${httpOrigin}/sftp-media?token=bad&connId=conn1&remotePath=/uploads/stream.jpg`);
    assert.equal(unauth.status, 401);

    const nonMedia = await fetch(
      `${httpOrigin}/sftp-media?token=${encodeURIComponent(srv.token)}&connId=conn1&remotePath=/uploads/notes.txt`,
    );
    assert.equal(nonMedia.status, 415);

    const full = await fetch(
      `${httpOrigin}/sftp-media?token=${encodeURIComponent(srv.token)}&connId=conn1&remotePath=/uploads/stream.jpg`,
    );
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'image/jpeg');
    assert.equal(await full.text(), '0123456789ABCDEF');

    const partial = await fetch(
      `${httpOrigin}/sftp-media?token=${encodeURIComponent(srv.token)}&connId=conn1&remotePath=/uploads/stream.jpg`,
      { headers: { Range: 'bytes=2-5' } },
    );
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 2-5/16');
    assert.equal(await partial.text(), '2345');
  } finally {
    clearInterval(sftpManager.pruneTimer);
    termManager.disposeAll();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
