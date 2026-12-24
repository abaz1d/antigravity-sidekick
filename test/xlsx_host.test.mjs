import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { JSDOM } from 'jsdom';
import {
  colIndexToLetters,
  formatExcelDate,
  mountXlsxViewer,
  parseCellRef,
  parseXlsxBuffer,
} from '../src/ui/xlsx_host.mjs';
import { renderRichPreviewBody } from '../src/ui/rich_preview.mjs';

function setupDom() {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="host"></div></body></html>');
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    DOMParser: globalThis.DOMParser,
    fetch: globalThis.fetch,
    lib: globalThis.__skJszip,
  };
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.DOMParser = dom.window.DOMParser;
  globalThis.__skJszip = JSZip;
  const restore = () => {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.DOMParser = prev.DOMParser;
    globalThis.fetch = prev.fetch;
    globalThis.__skJszip = prev.lib;
    dom.window.close();
  };
  return { dom, restore };
}

async function buildSampleWorkbookBuffer() {
  const zip = new JSZip();
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
              xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <sheets>
        <sheet name="Bugs" sheetId="1" r:id="rId1"/>
        <sheet name="Summary" sheetId="2" r:id="rId2"/>
      </sheets>
    </workbook>`,
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
    </Relationships>`,
  );
  zip.file(
    'xl/sharedStrings.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">
      <si><t>Ticket</t></si>
      <si><r><t>Login </t></r><r><t>crash</t></r></si>
    </sst>`,
  );
  zip.file(
    'xl/styles.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <numFmts count="1">
        <numFmt numFmtId="164" formatCode="dd/mm/yyyy hh:mm"/>
      </numFmts>
      <cellXfs count="3">
        <xf numFmtId="0"/>
        <xf numFmtId="14"/>
        <xf numFmtId="164"/>
      </cellXfs>
    </styleSheet>`,
  );
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1">
          <c r="A1" t="s"><v>0</v></c>
          <c r="B1" t="inlineStr"><is><t>Tanggal</t></is></c>
          <c r="C1" t="inlineStr"><is><t>Valid</t></is></c>
        </row>
        <row r="2">
          <c r="A2" t="s"><v>1</v></c>
          <c r="B2" s="2"><v>46358.5</v></c>
          <c r="C2" t="b"><v>1</v></c>
        </row>
        <row r="4">
          <c r="A4"><v>42</v></c>
          <c r="C4" t="str"><f>A1</f><v>OK</v></c>
        </row>
      </sheetData>
    </worksheet>`,
  );
  zip.file(
    'xl/worksheets/sheet2.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>Total Bugs</t></is></c><c r="B1"><v>7</v></c></row>
      </sheetData>
    </worksheet>`,
  );
  return zip.generateAsync({ type: 'uint8array' });
}

test('colIndexToLetters, parseCellRef, and formatExcelDate handle Excel conventions', () => {
  assert.equal(colIndexToLetters(0), 'A');
  assert.equal(colIndexToLetters(25), 'Z');
  assert.equal(colIndexToLetters(26), 'AA');
  assert.deepEqual(parseCellRef('AA12'), { col: 26, row: 11 });
  assert.equal(parseCellRef('bad'), null);
  assert.equal(formatExcelDate(1), '1900-01-01');
  assert.equal(formatExcelDate(46358.5), '2026-12-02 12:00');
  assert.equal(formatExcelDate(0.5, { timeOnly: true }), '12:00');
  assert.equal(formatExcelDate(0, { date1904: true }), '1904-01-01');
});

test('parseXlsxBuffer parses sheets, shared/inline strings, booleans, formulas, dates, and row caps', async () => {
  const { restore } = setupDom();
  try {
    const buf = await buildSampleWorkbookBuffer();
    const wb = await parseXlsxBuffer(buf);
    assert.equal(wb.sheets.length, 2);
    assert.equal(wb.sheets[0].name, 'Bugs');
    assert.equal(wb.sheets[1].name, 'Summary');

    const s1 = await wb.sheets[0].load();
    assert.equal(s1.colCount, 3);
    assert.equal(s1.rowCount, 4);
    assert.deepEqual(s1.rows[0], ['Ticket', 'Tanggal', 'Valid']);
    assert.deepEqual(s1.rows[1], ['Login crash', '2026-12-02 12:00', 'TRUE']);
    assert.deepEqual(s1.rows[2], []);
    assert.equal(s1.rows[3][0], '42');
    assert.equal(s1.rows[3][2], 'OK');

    const capped = await parseXlsxBuffer(buf, { maxRows: 2, maxCols: 2 });
    const s1Cap = await capped.sheets[0].load();
    assert.equal(s1Cap.truncatedRows, true);
    assert.equal(s1Cap.truncatedCols, true);
    assert.equal(s1Cap.rowCount, 2);
    assert.equal(s1Cap.colCount, 2);
  } finally {
    restore();
  }
});

test('a .xlsx with officeRawUrl is rendered offline in-process, switches sheets, and never shows LibreOffice', async () => {
  const { dom, restore } = setupDom();
  try {
    const buf = await buildSampleWorkbookBuffer();
    const fetched = [];
    globalThis.fetch = async (url) => {
      fetched.push(url);
      return {
        ok: true,
        status: 200,
        headers: { get: () => String(buf.byteLength) },
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      };
    };
    const { document } = dom.window;
    const body = document.createElement('div');
    document.body.appendChild(body);
    const opened = [];
    const tab = {
      name: 'laporan_bug.xlsx',
      relPath: 'laporan_bug.xlsx',
      workspace: '/ws',
      data: {
        binary: true,
        size: 606500,
        mediaUrl: 'http://127.0.0.1:1/office-pdf?x=1',
        officeRawUrl: 'http://127.0.0.1:1/office-raw?x=1',
        officeShareUrl: 'http://127.0.0.1:1/office-share?x=1',
      },
    };

    const waitForText = async (pattern, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !pattern.test(body.textContent)) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    renderRichPreviewBody(tab, body, { openWithSystemApp: (p) => opened.push(p) });
    await waitForText(/Sheet 1\/2/);

    assert.deepEqual(fetched, ['http://127.0.0.1:1/office-raw?x=1']);
    assert.match(body.textContent, /Excel workbook/);
    assert.match(body.textContent, /Sheet 1\/2/);
    assert.match(body.textContent, /Login crash/);
    assert.match(body.textContent, /2026-12-02 12:00/);
    assert.doesNotMatch(body.textContent, /LibreOffice/);
    assert.equal(body.querySelector('iframe'), null);

    // Switch to Summary sheet
    const sheetBtns = body.querySelectorAll('.rich-xlsx-sheets button');
    assert.equal(sheetBtns.length, 2);
    sheetBtns[1].click();
    await waitForText(/Sheet 2\/2/);
    assert.match(body.textContent, /Sheet 2\/2/);
    assert.match(body.textContent, /Total Bugs/);

    body.querySelector('#btnPreviewOpenApp').click();
    assert.deepEqual(opened, ['/ws/laporan_bug.xlsx']);

    // Render failure falls back to Open in Excel / Microsoft Online without LibreOffice error
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '4' },
      arrayBuffer: async () => new Uint8Array([0, 1, 2, 3]).buffer,
    });
    const bad = document.createElement('div');
    document.body.appendChild(bad);
    renderRichPreviewBody({ ...tab, previewState: undefined }, bad, { openWithSystemApp() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(bad.textContent, /Could not render this spreadsheet/);
    assert.ok(bad.querySelector('#btnMsFromError'));
    assert.doesNotMatch(bad.textContent, /LibreOffice/);
  } finally {
    restore();
  }
});

test('mountXlsxViewer surfaces oversized files cleanly', async () => {
  const { dom, restore } = setupDom();
  try {
    const host = dom.window.document.getElementById('host');
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '999' },
      arrayBuffer: async () => new ArrayBuffer(1),
    });
    await assert.rejects(() => mountXlsxViewer(host, 'http://x', { maxBytes: 10 }), /too large/);
  } finally {
    restore();
  }
});

test('/office-raw serves .xlsx bytes with auth and refuses legacy .xls', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createSidekickServer } = await import('../src/server.mjs');
  const { TerminalManager } = await import('../src/terminal.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'sk-xlsx-raw-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-xlsx-data-'));
  const termManager = new TerminalManager();
  try {
    writeFileSync(join(dir, 'a.xlsx'), 'PK-xlsx-bytes');
    writeFileSync(join(dir, 'legacy.xls'), 'biff8');
    createSidekickServer(dataDir, { terminalManager: termManager });
    const srv = await termManager.ensureWsServer();
    const httpOrigin = srv.origin.replace(/^ws:/, 'http:');
    const q = (rel, token = srv.token) =>
      `${httpOrigin}/office-raw?token=${encodeURIComponent(token)}&workspace=${encodeURIComponent(dir)}&relPath=${encodeURIComponent(rel)}`;
    assert.equal((await fetch(q('a.xlsx', 'bad'))).status, 401);
    assert.equal((await fetch(q('legacy.xls'))).status, 415);
    const ok = await fetch(q('a.xlsx'));
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /spreadsheetml\.sheet/);
    assert.equal(await ok.text(), 'PK-xlsx-bytes');
  } finally {
    termManager.disposeAll();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
