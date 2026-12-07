import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { clampDocxZoom, DOCX_ZOOM_MAX, DOCX_ZOOM_MIN, mountDocxViewer } from '../src/ui/docx_host.mjs';
import { renderRichPreviewBody } from '../src/ui/rich_preview.mjs';

function setup() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="host"></div></body></html>');
  const prev = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch, lib: globalThis.__skDocx };
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  const calls = [];
  globalThis.__skDocx = {
    renderAsync: async (data, pages, styles, opts) => {
      calls.push({ bytes: data.byteLength, opts });
      styles.innerHTML = '<style>.docx{}</style>';
      pages.innerHTML = '<div class="docx-wrapper"><section class="docx">Halo Word</section></div>';
    },
  };
  const restore = () => {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.fetch = prev.fetch;
    globalThis.__skDocx = prev.lib;
    dom.window.close();
  };
  return { dom, calls, restore };
}

test('clampDocxZoom bounds and ignores junk', () => {
  assert.equal(clampDocxZoom(100), DOCX_ZOOM_MAX);
  assert.equal(clampDocxZoom(0.01), DOCX_ZOOM_MIN);
  assert.equal(clampDocxZoom('x'), 1);
  assert.equal(clampDocxZoom(1.5), 1.5);
});

test('mountDocxViewer renders the fetched bytes, zooms and cleans up', async () => {
  const { dom, calls, restore } = setup();
  try {
    globalThis.fetch = async (url) => ({
      ok: true,
      status: 200,
      headers: { get: () => '5' },
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4, 5]).buffer,
      url,
    });
    const host = dom.window.document.getElementById('host');
    const viewer = await mountDocxViewer(host, 'http://127.0.0.1:1/office-raw?x=1', { zoom: 1.25 });
    assert.equal(calls[0].bytes, 5);
    assert.equal(calls[0].opts.useBase64URL, true, 'images must be data: URLs (blob: may be blocked by the host CSP)');
    assert.match(host.textContent, /Halo Word/);
    const pages = host.querySelector('.rich-docx-pages');
    assert.equal(pages.style.zoom, '1.25');
    assert.equal(viewer.setZoom(10), DOCX_ZOOM_MAX);
    assert.equal(pages.style.zoom, String(DOCX_ZOOM_MAX));
    viewer.destroy();
    assert.equal(host.querySelector('.rich-docx-scroll'), null);
  } finally {
    restore();
  }
});

test('mountDocxViewer surfaces server errors and oversized files', async () => {
  const { dom, restore } = setup();
  try {
    const host = dom.window.document.getElementById('host');
    globalThis.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => 'nope' });
    await assert.rejects(() => mountDocxViewer(host, 'http://x'), /nope/);
    globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => '999' }, arrayBuffer: async () => new ArrayBuffer(1) });
    await assert.rejects(() => mountDocxViewer(host, 'http://x', { maxBytes: 10 }), /too large/);
  } finally {
    restore();
  }
});

test('a .docx with officeRawUrl is rendered in-process, never via LibreOffice or the cloud', async () => {
  const { dom, calls, restore } = setup();
  try {
    const fetched = [];
    globalThis.fetch = async (url) => {
      fetched.push(url);
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(8) };
    };
    const { document } = dom.window;
    const body = document.createElement('div');
    document.body.appendChild(body);
    const opened = [];
    const tab = {
      name: 'Laporan.docx',
      relPath: 'Laporan.docx',
      workspace: '/ws',
      data: {
        binary: true,
        size: 4096,
        mediaUrl: 'http://127.0.0.1:1/office-pdf?x=1',
        officeRawUrl: 'http://127.0.0.1:1/office-raw?x=1',
        officeShareUrl: 'http://127.0.0.1:1/office-share?x=1',
      },
    };
    renderRichPreviewBody(tab, body, { openWithSystemApp: (p) => opened.push(p) });
    assert.match(body.textContent, /Word document/);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(fetched, ['http://127.0.0.1:1/office-raw?x=1'], 'only the local raw file is fetched');
    assert.equal(calls.length, 1);
    assert.match(body.textContent, /Halo Word/);
    assert.equal(body.querySelector('iframe'), null);
    assert.ok(body.querySelector('#btnDocxZoomIn'));
    assert.equal(body.querySelector('#btnOfficeMs'), null, 'header keeps only zoom + Open');
    assert.ok(body.querySelectorAll('.rich-preview-controls button').length <= 4);
    body.querySelector('#btnPreviewOpenApp').click();
    assert.deepEqual(opened, ['/ws/Laporan.docx']);
    body.querySelector('#btnDocxZoomIn').click();
    assert.equal(body.querySelector('#richDocxZoom').textContent, '125%');

    // a render failure offers Microsoft/Open in Word instead of the LibreOffice error
    globalThis.__skDocx = { renderAsync: async () => { throw new Error('bad zip'); } };
    const bad = document.createElement('div');
    document.body.appendChild(bad);
    renderRichPreviewBody({ ...tab, previewState: undefined }, bad, { openWithSystemApp() {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.match(bad.textContent, /Could not render this document \(bad zip\)/);
    assert.ok(bad.querySelector('#btnMsFromError'));
    assert.doesNotMatch(bad.textContent, /LibreOffice/);
  } finally {
    restore();
  }
});

test('/office-raw serves .docx bytes with auth and refuses other types', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createSidekickServer } = await import('../src/server.mjs');
  const { TerminalManager } = await import('../src/terminal.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'sk-docx-raw-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-docx-data-'));
  const termManager = new TerminalManager();
  try {
    writeFileSync(join(dir, 'a.docx'), 'PK-docx-bytes');
    writeFileSync(join(dir, 'b.pptx'), 'pptx');
    createSidekickServer(dataDir, { terminalManager: termManager });
    const srv = await termManager.ensureWsServer();
    const httpOrigin = srv.origin.replace(/^ws:/, 'http:');
    const q = (rel, token = srv.token) =>
      `${httpOrigin}/office-raw?token=${encodeURIComponent(token)}&workspace=${encodeURIComponent(dir)}&relPath=${encodeURIComponent(rel)}`;
    assert.equal((await fetch(q('a.docx', 'bad'))).status, 401);
    assert.equal((await fetch(q('b.pptx'))).status, 415);
    assert.equal((await fetch(q('../a.docx'))).status, 404);
    const ok = await fetch(q('a.docx'));
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /wordprocessingml/);
    assert.equal(await ok.text(), 'PK-docx-bytes');
  } finally {
    termManager.disposeAll();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
