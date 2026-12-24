import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { readUiRuntimeChunk } from '../src/server.mjs';
import { loadRuntimeText, setRuntimeFetcher } from '../src/ui/runtime_payload.mjs';

test('a viewer payload larger than one chunk is fetched in slices and unpacked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-runtime-'));
  try {
    // random bytes stay large after gzip, so this needs more than one chunk
    const code = `globalThis.x = "${randomBytes(1_200_000).toString('base64')}";`;
    writeFileSync(join(dir, 'monaco.gz'), gzipSync(code));
    const offsets = [];
    setRuntimeFetcher(async ({ name, offset }) => {
      offsets.push(offset);
      return readUiRuntimeChunk(name, offset, dir);
    });
    assert.equal(await loadRuntimeText('skMonacoPayload', 'monaco', 'Editor'), code);
    assert.ok(offsets.length > 1, 'more than one chunk');
    assert.throws(() => readUiRuntimeChunk('../package', 0, dir), /Unknown UI runtime payload/);
    setRuntimeFetcher(async () => ({}));
    await assert.rejects(loadRuntimeText('skMonacoPayload', 'monaco', 'Editor'), /restart the "sidekick" MCP server/);
  } finally {
    setRuntimeFetcher(null);
    rmSync(dir, { recursive: true, force: true });
  }
});
