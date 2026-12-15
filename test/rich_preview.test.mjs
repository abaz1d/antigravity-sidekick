import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectPreviewLineMarkers,
  computeEditorScrollTarget,
  computePreviewScrollTop,
  getOfficeApp,
  getPreviewKind,
  isMediaOnlyPreviewKind,
  parseDelimitedTable,
  renderRichPreviewBody,
  renderMarkdownHtml,
  renderMermaidSvg,
  sanitizeSvg,
  shouldDefaultToPreview,
} from '../src/ui/rich_preview.mjs';
import { Readable } from 'node:stream';
import { JSDOM } from 'jsdom';
import { readWorkspaceFile } from '../src/file_editor.mjs';
import { microsoftEmbedUrl, mountMicrosoftViewer } from '../src/ui/office_viewer.mjs';
import { clampPdfZoom, mountNativePdf, PDF_ZOOM_MAX, PDF_ZOOM_MIN } from '../src/ui/pdf_host.mjs';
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

  const er = renderMermaidSvg(
    'erDiagram\nUSERS ||--o{ ORDERS : places\nUSERS ||--o{ ORDERS : ships\nUSERS ||--o{ USERS : manager_id\nUSERS {\n  int id PK\n  string email\n  string c3\n  string c4\n  string c5\n  string c6\n  string c7\n  string c8\n  string c9\n  string c10\n  string c11\n  string c12\n  string c13\n  string c14\n  string c15\n}',
  );
  assert.equal(er.supported, true);
  assert.ok(er.html.includes('<svg') && er.html.includes('USERS') && er.html.includes('ORDERS') && er.html.includes('places'));
  assert.ok(er.html.includes('ships') && er.html.includes('manager_id'));
  assert.ok(er.html.includes('+1 more columns'));
  assert.ok(er.html.includes('sk-er-many'));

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

test('renderMarkdownHtml emits source line attributes only when sourceLines is enabled', () => {
  const sample = [
    '# Title',
    '',
    'First paragraph',
    '',
    '> Quote line',
    '',
    '- Item one',
    '- [x] Task two',
    '',
    '1. Ordered',
    '',
    '---',
    '',
    '| A | B |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '```mermaid',
    'graph TD',
    'A --> B',
    '```',
  ].join('\n');

  const plain = renderMarkdownHtml(sample);
  assert.ok(!plain.includes('data-md-line='));

  const mapped = renderMarkdownHtml(sample, { sourceLines: true });
  assert.ok(mapped.includes('<h1 data-md-line="1">Title</h1>'));
  assert.ok(mapped.includes('<p data-md-line="3">First paragraph</p>'));
  assert.ok(mapped.includes('<blockquote data-md-line="5">Quote line</blockquote>'));
  assert.ok(mapped.includes('<ul data-md-line="7">'));
  assert.ok(mapped.includes('<li data-md-line="7">Item one</li>'));
  assert.ok(mapped.includes('<li class="md-task" data-md-line="8">'));
  assert.ok(mapped.includes('<ol data-md-line="10"><li data-md-line="10">Ordered</li></ol>'));
  assert.ok(mapped.includes('<hr data-md-line="12" />'));
  assert.ok(mapped.includes('<div class="md-table-wrap" data-md-line="14">'));
  assert.ok(mapped.includes('<tr data-md-line="16">'));
  assert.ok(mapped.includes('<pre class="md-pre" data-md-line="18"'));
  assert.ok(mapped.includes('<div data-md-line="22" class="mmd-stage">'));
});

test('split preview scroll mapping interpolates by source line and falls back proportionally', () => {
  const markers = [
    { line: 1, top: 20 },
    { line: 10, top: 200 },
    { line: 20, top: 600 },
  ];

  // Top & bottom boundaries
  assert.equal(computePreviewScrollTop({ scrollTop: 0, maxScrollTop: 500, exactLine: 1, lineCount: 30, markers, maxPreviewScroll: 800 }), 0);
  assert.equal(computePreviewScrollTop({ scrollTop: 500, maxScrollTop: 500, exactLine: 30, lineCount: 30, markers, maxPreviewScroll: 800 }), 800);

  // Exact marker & mid-segment interpolation
  assert.equal(computePreviewScrollTop({ scrollTop: 100, maxScrollTop: 500, exactLine: 10, lineCount: 30, markers, maxPreviewScroll: 800 }), 200);
  assert.equal(computePreviewScrollTop({ scrollTop: 200, maxScrollTop: 500, exactLine: 15, lineCount: 30, markers, maxPreviewScroll: 800 }), 400);

  // Inverse mapping (preview -> editor)
  assert.deepEqual(computeEditorScrollTarget({ previewScrollTop: 0, maxPreviewScroll: 800, lineCount: 30, markers }), { exactLine: 1, ratio: 0 });
  assert.equal(computeEditorScrollTarget({ previewScrollTop: 400, maxPreviewScroll: 800, lineCount: 30, markers }).exactLine, 15);

  // Fallback when no source markers exist (e.g. CSV / Mermaid / SVG)
  assert.equal(computePreviewScrollTop({ scrollTop: 250, maxScrollTop: 500, exactLine: 5, lineCount: 10, markers: [], maxPreviewScroll: 1000 }), 500);
  assert.deepEqual(computeEditorScrollTarget({ previewScrollTop: 250, maxPreviewScroll: 1000, lineCount: 10, markers: [] }), { exactLine: null, ratio: 0.25 });

  // collectPreviewLineMarkers deduplicates nested same-line elements and enforces monotonic tops
  const scroller = {
    scrollTop: 50,
    getBoundingClientRect: () => ({ top: 100 }),
    querySelectorAll: () => [
      { dataset: { mdLine: '5' }, getBoundingClientRect: () => ({ top: 120 }) },
      { dataset: { mdLine: '5' }, getBoundingClientRect: () => ({ top: 124 }) },
      { dataset: { mdLine: '8' }, getBoundingClientRect: () => ({ top: 110 }) },
      { dataset: { mdLine: '12' }, getBoundingClientRect: () => ({ top: 300 }) },
    ],
  };
  assert.deepEqual(collectPreviewLineMarkers(scroller), [
    { line: 5, top: 70 },
    { line: 8, top: 70 },
    { line: 12, top: 250 },
  ]);
});


function withDom(fn) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
  const prev = { document: globalThis.document, window: globalThis.window };
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  try {
    return fn(dom.window.document);
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    dom.window.close();
  }
}

test('rich_preview treats Microsoft Office files as a standalone preview that opens in their own app', () => {
  assert.equal(getPreviewKind('report.docx'), 'office');
  assert.equal(getPreviewKind('Budget.XLSX'), 'office');
  assert.equal(getPreviewKind('deck.pptx'), 'office');
  assert.equal(getPreviewKind('legacy.doc'), 'office');
  assert.equal(getOfficeApp('report.docx'), 'Word');
  assert.equal(getOfficeApp('sheet.xls'), 'Excel');
  assert.equal(getOfficeApp('deck.ppt'), 'PowerPoint');
  assert.equal(getOfficeApp('notes.txt'), null);
  assert.equal(shouldDefaultToPreview('office'), true);
  for (const k of ['image', 'audio', 'video', 'pdf', 'office']) assert.equal(isMediaOnlyPreviewKind(k), true);
  for (const k of ['markdown', 'svg', 'csv', 'mermaid', null]) assert.equal(isMediaOnlyPreviewKind(k), false);

  withDom((document) => {
  const opened = [];
  const body = document.createElement('div');
  const tab = {
    name: 'report.docx',
    relPath: 'docs/report.docx',
    workspace: '/ws',
    data: { binary: true, language: 'binary', size: 2048 },
  };
  renderRichPreviewBody(tab, body, { openWithSystemApp: (p) => opened.push(p) });
  assert.match(body.textContent, /Word document/);
  assert.match(body.querySelector('#btnPreviewOpenApp').textContent, /Open in Word/);
  body.querySelector('#btnOfficeOpen').click();
  assert.deepEqual(opened, ['/ws/docs/report.docx']);

  // With a converted-PDF URL from the server, the Office file is shown with the built-in viewer
  const convBody = document.createElement('div');
  document.body.appendChild(convBody);
  renderRichPreviewBody(
    { ...tab, data: { ...tab.data, mediaUrl: 'http://127.0.0.1:1/office-pdf?x=1' } },
    convBody,
    { openWithSystemApp: (p) => opened.push(p) },
  );
  assert.ok(convBody.querySelector('#richPdfStage'));
  assert.match(convBody.textContent, /converted to PDF/);
  assert.match(convBody.textContent, /Converting to PDF/);
  assert.equal(convBody.querySelector('#btnPdfEngine'), null);
  assert.equal(convBody.querySelector('iframe'), null);
  assert.ok(convBody.querySelector('#btnPdfZoomIn'));
  assert.match(convBody.querySelector('#btnPreviewOpenApp').textContent, /Open in Word/);

  const remoteBody = document.createElement('div');
  renderRichPreviewBody({ name: 'a.xlsx', relPath: 'a.xlsx', remote: true, data: { size: 10 } }, remoteBody, {});
  assert.equal(remoteBody.querySelector('#btnOfficeOpen'), null);
  assert.match(remoteBody.textContent, /SFTP/);
  });
});

test('rich_preview PDF defaults to the built-in canvas viewer; the browser viewer is a hidden opt-in and the header stays minimal', () => {
  withDom((document) => {
    const tab = {
      name: 'spec.pdf',
      relPath: 'spec.pdf',
      workspace: '/ws',
      data: { language: 'pdf', binary: true, size: 4096, mediaUrl: 'http://127.0.0.1:1/media?x=1' },
    };
    const body = document.createElement('div');
    document.body.appendChild(body);
    renderRichPreviewBody(tab, body, { openWithSystemApp() {} });
    assert.equal(body.querySelector('embed'), null);
    assert.equal(body.querySelector('iframe'), null);
    assert.ok(body.querySelector('#btnPdfZoomIn'));
    assert.equal(body.querySelector('#btnPdfEngine'), null, 'no engine toggle in the header');
    assert.equal(body.querySelector('#btnPdfZoomReset'), null, 'zoom label resets, no extra Fit button');
    assert.ok(body.querySelector('#btnPreviewOpenApp'));
    // −  %  +  Open  → at most 3 buttons in the header
    assert.ok(body.querySelectorAll('.rich-preview-controls button').length <= 4);

    // browser (native) mode: iframe, no zoom controls
    const nativeBody = document.createElement('div');
    document.body.appendChild(nativeBody);
    renderRichPreviewBody({ ...tab, previewState: { zoom: 1, bg: 'checker', pdfMode: 'native' } }, nativeBody, {});
    assert.ok(nativeBody.querySelector('#richPdfStage iframe.rich-pdf-frame'));
    assert.equal(nativeBody.querySelector('#btnPdfZoomIn'), null);

    const noUrl = document.createElement('div');
    renderRichPreviewBody({ ...tab, data: { ...tab.data, mediaUrl: '' } }, noUrl, {});
    assert.match(noUrl.textContent, /Inline PDF stream unavailable/);
    assert.equal(noUrl.querySelector('#btnPdfEngine'), null);
  });
});

test('mountNativePdf resolves on load and rejects when the host CSP blocks the frame', async () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="a"></div><div id="b"></div></body></html>');
  const { document, Event } = dom.window;
  const url = 'http://127.0.0.1:9/media?token=t';

  const hostA = document.getElementById('a');
  const okP = mountNativePdf(hostA, url, { timeoutMs: 2000 });
  hostA.querySelector('iframe').dispatchEvent(new Event('load'));
  const viewer = await okP;
  assert.ok(hostA.querySelector('iframe'));
  viewer.destroy();
  assert.equal(hostA.querySelector('iframe'), null);

  const hostB = document.getElementById('b');
  const badP = mountNativePdf(hostB, url, { timeoutMs: 2000 });
  const ev = new Event('securitypolicyviolation');
  Object.assign(ev, { effectiveDirective: 'frame-src', blockedURI: url });
  document.dispatchEvent(ev);
  await assert.rejects(badP, /content security policy/);
  assert.equal(hostB.querySelector('iframe'), null);

  // an unrelated violation (other origin) must not fail the PDF frame; it times out instead
  const hostC = document.createElement('div');
  document.body.appendChild(hostC);
  const slowP = mountNativePdf(hostC, url, { timeoutMs: 50 });
  const other = new Event('securitypolicyviolation');
  Object.assign(other, { effectiveDirective: 'frame-src', blockedURI: 'https://example.com/x' });
  document.dispatchEvent(other);
  await assert.rejects(slowP, /did not load/);
  dom.window.close();
});

test('pdf_host clamps zoom into a sane range', () => {
  assert.equal(clampPdfZoom(1), 1);
  assert.equal(clampPdfZoom(0.1), PDF_ZOOM_MIN);
  assert.equal(clampPdfZoom(99), PDF_ZOOM_MAX);
  assert.equal(clampPdfZoom('abc'), 1);
});


test('Office files offer an opt-in Microsoft Online viewer behind an explicit consent step', async () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
  const prev = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch };
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  const fetched = [];
  globalThis.fetch = async (u) => {
    fetched.push(String(u));
    return {
      ok: true,
      status: 200,
      json: async () => ({ url: 'https://fake-tunnel.trycloudflare.com/abc/Doc.docx', expiresAt: Date.now() + 1000 }),
    };
  };
  try {
    const { document } = dom.window;
    const tab = {
      name: 'Doc.docx',
      relPath: 'Doc.docx',
      workspace: '/ws',
      data: {
        binary: true,
        size: 1024,
        mediaUrl: 'http://127.0.0.1:1/office-pdf?x=1',
        officeShareUrl: 'http://127.0.0.1:1/office-share?x=1',
      },
    };
    const body = document.createElement('div');
    document.body.appendChild(body);
    renderRichPreviewBody(tab, body, { openWithSystemApp() {} });
    // nothing is shared until the user opts in; the option lives in the error fallback, not in the header
    assert.equal(body.querySelector('#btnOfficeMs'), null);
    assert.equal(body.querySelector('iframe'), null);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(fetched.filter((u) => u.includes('office-share')), []);

    body.querySelector('#btnMsFromError').click();
    assert.match(body.textContent, /Preview with Microsoft Online\?/);
    assert.match(body.textContent, /temporary public link/);
    assert.equal(body.querySelector('iframe'), null);
    assert.deepEqual(fetched.filter((u) => u.includes('office-share')), [], 'consent screen must not create a public link');

    body.querySelector('#btnMsCancel').click();
    assert.ok(body.querySelector('#richPdfStage'), 'cancel returns to the local preview');
    await new Promise((r) => setTimeout(r, 20));

    body.querySelector('#btnMsFromError').click();
    body.querySelector('#btnMsGo').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(fetched.filter((u) => u.includes('office-share')), ['http://127.0.0.1:1/office-share?x=1']);
    const frame = body.querySelector('#richPdfStage iframe');
    assert.ok(frame);
    assert.equal(
      frame.getAttribute('src'),
      'https://view.officeapps.live.com/op/embed.aspx?src=' + encodeURIComponent('https://fake-tunnel.trycloudflare.com/abc/Doc.docx'),
    );

    // remote (SFTP) files have no share endpoint, so no Microsoft option is offered
    const remote = document.createElement('div');
    renderRichPreviewBody(
      { name: 'a.docx', relPath: 'a.docx', workspace: '/ws', data: { size: 1, mediaUrl: 'http://127.0.0.1:1/office-pdf?x=1' } },
      remote,
      {},
    );
    assert.equal(remote.querySelector('#btnOfficeMs'), null);

    assert.equal(microsoftEmbedUrl('https://x/y z.docx'), 'https://view.officeapps.live.com/op/embed.aspx?src=https%3A%2F%2Fx%2Fy%20z.docx');
    globalThis.fetch = async () => ({ ok: false, status: 501, json: async () => ({ error: 'cloudflared not found.' }) });
    await assert.rejects(mountMicrosoftViewer(document.createElement('div'), 'http://x'), /cloudflared not found/);
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.fetch = prev.fetch;
    dom.window.close();
  }
});
