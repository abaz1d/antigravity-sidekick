// Self-update for installs made from a release bundle (no .git): download, verify against the release's
// SHA256SUMS, then swap the files in. Windows keeps the installer, since loaded native modules are locked there.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
// Local to this install: the patched node command and the portable Node that may be running right now
const KEEP = new Set(['.runtime', 'mcp_config.json', '.git']);
const MAX_BYTES = 300 * 1024 * 1024;

export function releaseAssetName({ platform = process.platform, arch = process.arch } = {}) {
  if (platform !== 'darwin' && platform !== 'linux') return null;
  return `sidekick-${platform}-${arch}.tar.gz`;
}

export function expectedChecksum(sums, asset) {
  for (const line of String(sums).split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (m && m[2] === asset) return m[1].toLowerCase();
  }
  return null;
}

async function download(fetchFn, url) {
  const res = await fetchFn(url, { redirect: 'follow', signal: AbortSignal.timeout(90_000) });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}): ${url}`);
  const cl = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(cl) && cl > MAX_BYTES) {
    res.body?.cancel?.().catch(() => {});
    throw new Error('Release download is unexpectedly large.');
  }
  if (!res.body?.getReader) {
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > MAX_BYTES) throw new Error('Release download is unexpectedly large.');
    return data;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('Release download is unexpectedly large.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

/** Replaces each top-level entry, putting every old one back if any step fails. */
export function swapEntries(fromDir, toDir, { rename = renameSync } = {}) {
  const backup = join(toDir, '.update-backup');
  rmSync(backup, { recursive: true, force: true });
  mkdirSync(backup, { recursive: true });
  const done = [];
  try {
    for (const name of readdirSync(fromDir)) {
      if (KEEP.has(name)) continue;
      const target = join(toDir, name);
      const had = existsSync(target);
      if (had) rename(target, join(backup, name));
      done.push({ name, had });
      rename(join(fromDir, name), target);
    }
  } catch (err) {
    for (const { name, had } of done.reverse()) {
      rmSync(join(toDir, name), { recursive: true, force: true });
      if (had) renameSync(join(backup, name), join(toDir, name));
    }
    rmSync(backup, { recursive: true, force: true });
    throw err;
  }
  rmSync(backup, { recursive: true, force: true });
}

export async function applyReleaseUpdate(
  pluginRoot,
  { repoSlug, currentVersion, isNewer, fetchFn = fetch, execFileFn = execFileAsync, platform, arch } = {},
) {
  const asset = releaseAssetName({ platform, arch });
  if (!asset) throw new Error('Self-update is not available on this platform. Re-run the installer to update.');
  if (!repoSlug) throw new Error('No GitHub repository configured for Sidekick.');
  const base = `https://github.com/${repoSlug}/releases/latest/download`;
  const sums = await download(fetchFn, `${base}/SHA256SUMS`).catch((err) => {
    throw new Error(`This release has no checksum file, so it cannot be verified. Re-run the installer to update. (${err.message})`);
  });
  const expected = expectedChecksum(sums.toString('utf-8'), asset);
  if (!expected) throw new Error(`The release has no checksum for ${asset}. Re-run the installer to update.`);
  const archive = await download(fetchFn, `${base}/${asset}`);
  if (createHash('sha256').update(archive).digest('hex') !== expected) {
    throw new Error('Checksum mismatch: the downloaded release was not installed.');
  }

  // Staged next to the install so the final renames stay on one filesystem
  const stage = mkdtempSync(join(pluginRoot, '.update-stage-'));
  const tmp = mkdtempSync(join(tmpdir(), 'sk-update-'));
  try {
    const file = join(tmp, asset);
    writeFileSync(file, archive);
    await execFileFn('tar', ['-xzf', file, '-C', stage], { timeout: 90_000 });
    const pkg = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf-8'));
    if (pkg.name !== 'sidekick' || !existsSync(join(stage, 'dist', 'app.html'))) {
      throw new Error('The release archive does not look like a Sidekick bundle.');
    }
    if (!isNewer(pkg.version, currentVersion)) {
      return { updated: false, prevSha: `v${currentVersion}`, nextSha: `v${currentVersion}`, depsInstalled: false };
    }
    swapEntries(stage, pluginRoot);
    return { updated: true, prevSha: `v${currentVersion}`, nextSha: `v${pkg.version}`, depsInstalled: true };
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}
