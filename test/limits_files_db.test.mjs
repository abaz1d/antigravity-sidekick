// Database and file limits (Settings → Database, Files & Preview) and the TLS verification toggle.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { API_VERIFY_TLS_DEFAULT, resolveApiLimits } from '../src/api_limits.mjs';
import { executeApiRequest } from '../src/api_client.mjs';
import { DB_LIMIT_SPECS, dbLimits, resolveDbLimits } from '../src/db_limits.mjs';
import { readWorkspaceFile } from '../src/file_editor.mjs';
import { FILE_LIMIT_SPECS, fileLimits, formatMb, resolveFileLimits } from '../src/file_limits.mjs';
import { clampToSpec, createLimitsStore } from '../src/limit_spec.mjs';
import { SETTINGS_SCHEMA, filterSettingsSections, sanitizeSettings } from '../src/ui/settings_view.mjs';

const MB = 1024 * 1024;

test('clampToSpec: rounds, clamps, and falls back to the default for unusable input', () => {
  const spec = { min: 2, max: 10, def: 5 };
  assert.equal(clampToSpec(7.4, spec), 7);
  assert.equal(clampToSpec(1, spec), 2);
  assert.equal(clampToSpec(99, spec), 10);
  for (const bad of [undefined, null, '', 'abc', NaN, Infinity]) assert.equal(clampToSpec(bad, spec), 5);
});

test('createLimitsStore: defaults without a source, follows the source, caches briefly, survives a throwing source', () => {
  const store = createLimitsStore((s) => ({ n: clampToSpec(s?.n, { min: 1, max: 9, def: 3 }) }), { ttlMs: 30 });
  assert.equal(store.get().n, 3);
  let current = { n: 7 };
  store.setSource(() => current);
  assert.equal(store.get().n, 7);
  current = { n: 2 };
  assert.equal(store.get().n, 7, 'cached within the ttl');
  return new Promise((resolve) => {
    setTimeout(() => {
      assert.equal(store.get().n, 2, 'refreshed after the ttl');
      store.setSource(() => {
        throw new Error('settings unreadable');
      });
      setTimeout(() => {
        assert.equal(store.get().n, 3, 'falls back to defaults');
        resolve();
      }, 40);
    }, 40);
  });
});

test('database limits keep the former hardcoded values as defaults and clamp to their range', () => {
  const d = resolveDbLimits({});
  assert.deepEqual(d, { statementTimeoutMs: 15000, connectTimeoutMs: 8000, idleDisconnectMs: 5 * 60 * 1000, maxCellChars: 2000 });
  const high = resolveDbLimits({
    dbStatementTimeoutSeconds: 9999,
    dbConnectTimeoutSeconds: 9999,
    dbIdleDisconnectMinutes: 9999,
    dbMaxCellChars: 999999,
  });
  assert.equal(high.statementTimeoutMs, DB_LIMIT_SPECS.dbStatementTimeoutSeconds.max * 1000);
  assert.equal(high.maxCellChars, DB_LIMIT_SPECS.dbMaxCellChars.max);
  assert.equal(resolveDbLimits({ dbMaxCellChars: 1 }).maxCellChars, DB_LIMIT_SPECS.dbMaxCellChars.min);
  assert.equal(dbLimits.get().statementTimeoutMs, 15000, 'defaults until a source is set');
});

test('file limits keep the former hardcoded values as defaults and clamp to their range', () => {
  const d = resolveFileLimits({});
  assert.deepEqual(d, {
    pdfMaxBytes: 200 * MB,
    docxMaxBytes: 150 * MB,
    xlsxMaxBytes: 50 * MB,
    sftpEditBytes: 5 * MB,
    imagePreviewBytes: 512 * 1024,
  });
  assert.equal(resolveFileLimits({ fileSftpEditMb: 500 }).sftpEditBytes, FILE_LIMIT_SPECS.fileSftpEditMb.max * MB);
  assert.equal(resolveFileLimits({ fileImagePreviewKb: 1 }).imagePreviewBytes, FILE_LIMIT_SPECS.fileImagePreviewKb.min * 1024);
  assert.equal(formatMb(5 * MB), 5);
  assert.equal(formatMb(1.5 * MB), 1.5);
});

test('Settings has Database timeouts and a Files & Preview category, and they sanitize like the others', () => {
  const ids = SETTINGS_SCHEMA.map((s) => s.id);
  assert.ok(ids.includes('files'));
  assert.ok(ids.indexOf('files') > ids.indexOf('database'));
  const db = SETTINGS_SCHEMA.find((s) => s.id === 'database');
  for (const k of ['dbStatementTimeoutSeconds', 'dbConnectTimeoutSeconds', 'dbIdleDisconnectMinutes', 'dbMaxCellChars']) {
    assert.ok(db.items.some((it) => it.key === k && it.type === 'number'), k);
  }
  const files = SETTINGS_SCHEMA.find((s) => s.id === 'files');
  assert.deepEqual(
    files.items.map((it) => it.key),
    ['filePdfMaxMb', 'fileDocxMaxMb', 'fileXlsxMaxMb', 'fileSftpEditMb', 'fileImagePreviewKb'],
  );
  const clean = sanitizeSettings({ filePdfMaxMb: 5000, dbIdleDisconnectMinutes: 0, apiVerifyTls: 'no' });
  assert.equal(clean.filePdfMaxMb, FILE_LIMIT_SPECS.filePdfMaxMb.max);
  assert.equal(clean.dbIdleDisconnectMinutes, DB_LIMIT_SPECS.dbIdleDisconnectMinutes.min);
  assert.equal(clean.apiVerifyTls, true, 'non-boolean falls back to verifying');
  const hits = filterSettingsSections('pdf').map((s) => s.id);
  assert.deepEqual(hits, ['files']);
});

test('image preview limit follows the setting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-imglimit-'));
  try {
    writeFileSync(join(dir, 'big.png'), Buffer.alloc(100 * 1024, 1));
    fileLimits.setSource(() => ({}));
    fileLimits.get();
    assert.equal(readWorkspaceFile(dir, 'big.png').imageTooLarge, false, 'default 512 KB shows it');
    fileLimits.setSource(() => ({ fileImagePreviewKb: 64 }));
    assert.equal(readWorkspaceFile(dir, 'big.png').imageTooLarge, true, '64 KB hides it');
  } finally {
    fileLimits.setSource(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- TLS verification toggle (self-signed server, generated for tests only) ----

const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDJzCCAg+gAwIBAgIUYvtiFnc2FMkpGmuch3LIIrhZ61UwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIxNjA3MzMwNFoYDzIxMjYx
MTIyMDczMzA0WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQDtjMieaC+xEHpvTAIKA+Q2JCbuc3UxSqPUckTvW3Ty
U0m6KP6lhidJR6lI9y2ePrE98ah2tH8N35uhZUOqu9BUiLRCDTpvTO7x+NcfnF3z
lspalfPmAocbJsC7oFphv4g06+5kA0lbPSk5LIceUfv6CtP76kyWJgZHT4DJSYHH
GLSpz2PKh8gWJ8qaK63jP2TJFgwGLm4Gw7lTQbxCewELrV96ZYdmNNCupg41LrbH
RUCez85TYXBXQpbuiAm/1AnOmDMglHAFPiT39o4blVyAx2Zu9JcRbrW6pUzfIMjp
JUMi9UzbZU8VZ82LAWVaskrNDdg2774QUX3JJne5h4jzAgMBAAGjbzBtMB0GA1Ud
DgQWBBTyZWI6s+Wd8CZwLFfgBsNi5f4P4TAfBgNVHSMEGDAWgBTyZWI6s+Wd8CZw
LFfgBsNi5f4P4TAPBgNVHRMBAf8EBTADAQH/MBoGA1UdEQQTMBGHBH8AAAGCCWxv
Y2FsaG9zdDANBgkqhkiG9w0BAQsFAAOCAQEA3LZO1geT1D9ufC3/B7XmO3ME110a
iDK91Oxu9JnfsSuEYcQ9ReJ1hgiDc67qmp8dCBigw1KMO6YBBY/ZG3ILj2NGq3Vy
BGeoerRTE8Rsirr02OKUXtf1xXtIQeMmQMe0rkjCYJRg0TFABYOFQ1KYrPZuXlaY
u9s2Ec3v4YxtFsKXsSwZi9k7Qu3irnH/njV3mBQ7jQmd57PtmEU5BdzxiIGzGngT
R/Pbe2316O2l8DE5KjTOUFm6O4X8g+QY+zSoWHbOP9h8pqd6/7zBkcPOL4vYRrm+
fiV6Y6wZHTb7Nq4uVQnbuvsj+Wg0cnOpsqei85wlQM3dZHmcd2/TGb88eA==
-----END CERTIFICATE-----`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDtjMieaC+xEHpv
TAIKA+Q2JCbuc3UxSqPUckTvW3TyU0m6KP6lhidJR6lI9y2ePrE98ah2tH8N35uh
ZUOqu9BUiLRCDTpvTO7x+NcfnF3zlspalfPmAocbJsC7oFphv4g06+5kA0lbPSk5
LIceUfv6CtP76kyWJgZHT4DJSYHHGLSpz2PKh8gWJ8qaK63jP2TJFgwGLm4Gw7lT
QbxCewELrV96ZYdmNNCupg41LrbHRUCez85TYXBXQpbuiAm/1AnOmDMglHAFPiT3
9o4blVyAx2Zu9JcRbrW6pUzfIMjpJUMi9UzbZU8VZ82LAWVaskrNDdg2774QUX3J
Jne5h4jzAgMBAAECggEAVndrQvWrfmkAF+jzyQ93jxmDrkIKg2Gm1pqtau7AV8Bn
UsK/RiLZw/u4q92FFle9jk2bQ3IZ2UPuU0YX5lqsz0hfTLeh8IdxZlRsgY4aSKM3
jteMSsnawdBOUT1iCLh97L2ALZlgpzxQ+AW0PR4cePxeAxFaxUCcAnL27s251mz9
IxsuOHTmJEw2lcoEryqXjbvPYeyvr92A/AKI6cHe+85lmeXy20pfYvFt6CT0hNbw
cfY2ZjooOrKPV3cP/N89a9BlPEkhdQzkDWdaeNegDe2ZPNIK0ypt/4BXxowSYKM8
LoUc6QNw68OLLocemMVQ9870yJwobWB2SF2gVGlQyQKBgQD+A53n9zXhxIoDzNqj
EzRKSSdDdamjGk+6QdXXPtf0ZGaGeolIyPQ8BP7UDlA+Ttswd75prEpsE7LGIt/k
M74o2C/EQ383E/Xd6bO78D/eoZydIepbxn6kvD3B9hgO2amlrH/dRZHMS5NLylPF
d7G9gTh+fX3kroWtCRyoMYC6xwKBgQDvaDcoOx/c7Tgjx5yWQX5tYCnhbqj7xHyo
hhE8VVPST0j6lfz3sqt9zRyyH7ZsmoDdTsy1Kpv231/uZItRJmbrgBLZSpVOQNpK
Dq+YySv+e51dZCRS3htbAnqRDMWJpJ9q1YlkUNngGLveLqxCpFIEgBt8OFhqQyXu
d7AAgnB0dQKBgGZvlPVfxzXlqXbA3QbYjsTKXXAh+igRS0eklxT3feVLu+DNd6GH
kJ7HsPBZWVjXOiOAlqRM27Jb+0NV+w4vI6ebDyBJy/qtLQCx506KI2enqt3fOICM
OrQ6SXl3wdnzQyvRtbrI/HPzolH1JPVEQMRYYSz5dJSNINFYFFtroysvAoGBAIbV
HOttkR5uA8Yy77+4FyomlK/AES/qk4KeLyrZq6GwwZtPye7/E5KAaH7xWV6FDbqW
XLhTzQ8W8wJiYgxMIn7T3MnANaKi5835w2+7LSngGNq2QbbiHGn/VWRH2yEQNDCJ
Hx3+YxbRF02k36OQxBiAxfoKCdGfC8foZJmE3SzZAoGAON1CvbVHSBP+jCDyQcHa
czr59oAR6uVphkQuRS0keZ+cC41PV7aQV5CLHpUIU3mERgwgpgM1ysivSKLGPgem
j/DPblWw1Xt/x1LOQsPfrnZyFkg/LyBEafNfYa6MpPHA1YsaGHVDbaUuPyeY8e+d
vafAATmT8mlAn/gAR8i0ZXI=
-----END PRIVATE KEY-----`;

async function startTlsServer() {
  const server = https.createServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('secure');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `https://127.0.0.1:${server.address().port}/`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test('TLS: verification is on by default; the setting turns it off for user requests only', async () => {
  assert.equal(API_VERIFY_TLS_DEFAULT, true);
  assert.equal(resolveApiLimits({}).verifyTls, true);
  assert.equal(resolveApiLimits({ apiVerifyTls: false }).verifyTls, false);
  const srv = await startTlsServer();
  try {
    // default: the self-signed certificate is rejected
    await assert.rejects(() => executeApiRequest({ method: 'GET', url: srv.url }));
    // verification off: the request goes through
    const off = { limits: resolveApiLimits({ apiVerifyTls: false }) };
    const res = await executeApiRequest({ method: 'GET', url: srv.url }, off);
    assert.equal(res.status, 200);
    assert.equal(res.bodyText, 'secure');
    // agent requests always verify, whatever the setting says
    await assert.rejects(() => executeApiRequest({ method: 'GET', url: srv.url }, { ...off, restrictSecretsToKnownHosts: true }));
  } finally {
    await srv.close();
  }
});
