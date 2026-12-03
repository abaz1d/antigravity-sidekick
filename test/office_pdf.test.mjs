import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OfficeConvertError,
  convertOfficeToPdf,
  findSoffice,
  isOfficeConvertible,
} from '../src/office_pdf.mjs';
import { createSidekickServer } from '../src/server.mjs';
import { TerminalManager } from '../src/terminal.mjs';

const posixOnly = { skip: process.platform === 'win32' ? 'uses a /bin/sh fake soffice' : false };

/** A stand-in for LibreOffice: writes <basename>.pdf into --outdir and counts invocations. */
function makeFakeSoffice(dir, { fail = false } = {}) {
  const counter = join(dir, 'calls.txt');
  const bin = join(dir, 'fake-soffice.sh');
  writeFileSync(
    bin,
    `#!/bin/sh
echo x >> "${counter}"
${fail ? 'echo "boom" >&2; exit 3' : ''}
out=""; prev=""; last=""
for a in "$@"; do
  if [ "$prev" = "--outdir" ]; then out="$a"; fi
  prev="$a"; last="$a"
done
name=$(basename "$last"); base="\${name%.*}"
printf '%%PDF-1.4 fake' > "$out/$base.pdf"
`,
  );
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0) };
}

test('isOfficeConvertible / findSoffice', () => {
  assert.equal(isOfficeConvertible('/a/Report.DOCX'), true);
  assert.equal(isOfficeConvertible('deck.pptx'), true);
  assert.equal(isOfficeConvertible('data.xlsx'), true);
  assert.equal(isOfficeConvertible('notes.txt'), false);
  assert.equal(findSoffice({ env: { SIDEKICK_SOFFICE: '/nope' }, exists: () => false }), null);
  assert.equal(findSoffice({ env: { SIDEKICK_SOFFICE: '/x/soffice' }, exists: (p) => p === '/x/soffice' }), '/x/soffice');
  assert.equal(
    findSoffice({ env: {}, plat: 'darwin', home: '/h', exists: (p) => p === '/Applications/LibreOffice.app/Contents/MacOS/soffice' }),
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
  );
  assert.equal(findSoffice({ env: {}, plat: 'linux', exists: () => false }), null);
});

test('convertOfficeToPdf converts, caches by mtime/size, and reports failures', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-office-'));
  try {
    const src = join(dir, 'Laporan Akhir.docx');
    writeFileSync(src, 'PK-not-really-a-docx');
    const cacheDir = join(dir, 'cache');
    const fake = makeFakeSoffice(dir);

    const [a, b] = await Promise.all([
      convertOfficeToPdf(src, { cacheDir, soffice: fake.bin }),
      convertOfficeToPdf(src, { cacheDir, soffice: fake.bin }),
    ]);
    assert.equal(a, b);
    assert.equal(readFileSync(a, 'utf8'), '%PDF-1.4 fake');
    assert.equal(fake.calls(), 1, 'concurrent requests share one conversion');

    await convertOfficeToPdf(src, { cacheDir, soffice: fake.bin });
    assert.equal(fake.calls(), 1, 'second open is served from cache');
    assert.deepEqual(readdirSync(cacheDir).filter((n) => n.startsWith('job-')), [], 'temp job dirs are cleaned up');

    writeFileSync(src, 'changed content, new size');
    await convertOfficeToPdf(src, { cacheDir, soffice: fake.bin });
    assert.equal(fake.calls(), 2, 'a changed file is converted again');

    await assert.rejects(
      convertOfficeToPdf(src, { cacheDir: join(dir, 'c2'), soffice: null }),
      (e) => e instanceof OfficeConvertError && e.code === 'NO_SOFFICE' && /LibreOffice/.test(e.message),
    );
    const bad = makeFakeSoffice(mkdtempSync(join(dir, 'bad-')), { fail: true });
    await assert.rejects(
      convertOfficeToPdf(src, { cacheDir: join(dir, 'c3'), soffice: bad.bin }),
      (e) => e.code === 'CONVERT_FAILED' && /boom/.test(e.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/office-pdf serves converted PDFs with auth, rejects other types, and reports a missing LibreOffice as 501', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-office-http-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-office-data-'));
  const termManager = new TerminalManager();
  const prevEnv = process.env.SIDEKICK_SOFFICE;
  try {
    const fake = makeFakeSoffice(dir);
    process.env.SIDEKICK_SOFFICE = fake.bin;
    writeFileSync(join(dir, 'brief.docx'), 'docx bytes');
    writeFileSync(join(dir, 'plain.txt'), 'hello');
    createSidekickServer(dataDir, { terminalManager: termManager });
    const srv = await termManager.ensureWsServer();
    const httpOrigin = srv.origin.replace(/^ws:/, 'http:');
    const q = (rel, token = srv.token) =>
      `${httpOrigin}/office-pdf?token=${encodeURIComponent(token)}&workspace=${encodeURIComponent(dir)}&relPath=${encodeURIComponent(rel)}`;

    assert.equal((await fetch(q('brief.docx', 'bad'))).status, 401);
    assert.equal((await fetch(q('plain.txt'))).status, 415);
    assert.equal((await fetch(q('../brief.docx'))).status, 404);

    const ok = await fetch(q('brief.docx'));
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'application/pdf');
    assert.equal(await ok.text(), '%PDF-1.4 fake');

    process.env.SIDEKICK_SOFFICE = join(dir, 'missing-soffice');
    writeFileSync(join(dir, 'other.docx'), 'a different docx');
    const missing = await fetch(q('other.docx'));
    assert.equal(missing.status, 501);
    assert.match(await missing.text(), /LibreOffice/);
  } finally {
    if (prevEnv === undefined) delete process.env.SIDEKICK_SOFFICE;
    else process.env.SIDEKICK_SOFFICE = prevEnv;
    termManager.disposeAll();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
