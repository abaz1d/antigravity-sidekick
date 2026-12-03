import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PublicFileShare, ShareError, findCloudflared } from '../src/public_share.mjs';
import { createSidekickServer } from '../src/server.mjs';
import { TerminalManager } from '../src/terminal.mjs';

const posixOnly = { skip: process.platform === 'win32' ? 'uses a /bin/sh fake cloudflared' : false };

/** A stand-in for cloudflared: prints a quick-tunnel URL on stderr, then idles. */
function makeFakeCloudflared(dir) {
  const bin = join(dir, 'fake-cloudflared.sh');
  writeFileSync(
    bin,
    `#!/bin/sh
echo "2026 INF |  https://fake-tunnel-abc.trycloudflare.com  |" >&2
exec sleep 20
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test('findCloudflared honors env and platform locations', () => {
  assert.equal(findCloudflared({ env: { SIDEKICK_CLOUDFLARED: '/x/cf' }, exists: (p) => p === '/x/cf' }), '/x/cf');
  assert.equal(findCloudflared({ env: { SIDEKICK_CLOUDFLARED: '/nope' }, exists: () => false }), null);
  assert.equal(
    findCloudflared({ env: {}, plat: 'darwin', exists: (p) => p === '/opt/homebrew/bin/cloudflared' }),
    '/opt/homebrew/bin/cloudflared',
  );
  assert.equal(findCloudflared({ env: {}, plat: 'linux', exists: () => false }), null);
});

test('PublicFileShare serves one registered file under a secret token, then expires', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-share-'));
  const share = new PublicFileShare({ ttlMs: 400, tunnelTimeoutMs: 5000 });
  try {
    const docx = join(dir, 'Laporan Akhir.docx');
    writeFileSync(docx, 'docx-bytes');
    writeFileSync(join(dir, 'secret.txt'), 'nope');
    const cf = makeFakeCloudflared(dir);

    await assert.rejects(share.share(docx, { cloudflared: null }), (e) => e instanceof ShareError && e.code === 'NO_CLOUDFLARED');
    await assert.rejects(share.share(join(dir, 'secret.txt'), { cloudflared: cf }), (e) => e.code === 'UNSUPPORTED');

    const { url, expiresAt } = await share.share(docx, { cloudflared: cf });
    assert.match(url, /^https:\/\/fake-tunnel-abc\.trycloudflare\.com\/[0-9a-f]{32}\/Laporan%20Akhir\.docx$/);
    assert.ok(expiresAt > Date.now());

    const port = share.server.address().port;
    const local = `http://127.0.0.1:${port}${new URL(url).pathname}`;
    const ok = await fetch(local);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /wordprocessingml/);
    assert.equal(await ok.text(), 'docx-bytes');
    assert.equal((await fetch(local, { method: 'HEAD' })).status, 200);

    assert.equal((await fetch(`http://127.0.0.1:${port}/${'0'.repeat(32)}/x.docx`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/../secret.txt`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
    assert.equal((await fetch(local, { method: 'POST' })).status, 405);

    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await fetch(local)).status, 404, 'link expires after the ttl');
  } finally {
    share.stop();
    assert.equal(share.server, null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/office-share requires auth, only shares Office files, and reports missing cloudflared as 501', posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-share-http-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-share-data-'));
  const termManager = new TerminalManager();
  const prevEnv = process.env.SIDEKICK_CLOUDFLARED;
  try {
    writeFileSync(join(dir, 'brief.docx'), 'docx bytes');
    writeFileSync(join(dir, 'plain.txt'), 'hello');
    createSidekickServer(dataDir, { terminalManager: termManager });
    const srv = await termManager.ensureWsServer();
    const httpOrigin = srv.origin.replace(/^ws:/, 'http:');
    const q = (rel, token = srv.token) =>
      `${httpOrigin}/office-share?token=${encodeURIComponent(token)}&workspace=${encodeURIComponent(dir)}&relPath=${encodeURIComponent(rel)}`;

    assert.equal((await fetch(q('brief.docx', 'bad'))).status, 401);
    assert.equal((await fetch(q('plain.txt'))).status, 415);

    process.env.SIDEKICK_CLOUDFLARED = join(dir, 'missing-cloudflared');
    const missing = await fetch(q('brief.docx'));
    assert.equal(missing.status, 501);
    assert.match((await missing.json()).error, /cloudflared/);

    process.env.SIDEKICK_CLOUDFLARED = makeFakeCloudflared(dir);
    const ok = await fetch(q('brief.docx'));
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.match(body.url, /^https:\/\/fake-tunnel-abc\.trycloudflare\.com\/[0-9a-f]{32}\/brief\.docx$/);
  } finally {
    if (prevEnv === undefined) delete process.env.SIDEKICK_CLOUDFLARED;
    else process.env.SIDEKICK_CLOUDFLARED = prevEnv;
    termManager.disposeAll();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
