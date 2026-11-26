import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { installSidekick, linkOrCopyPlugin, parseInstallArgs, resolvePluginTarget } from '../scripts/install.mjs';

test('parseInstallArgs and resolvePluginTarget handle custom paths and project scope', () => {
  const parsed = parseInstallArgs(['--source', '/tmp/sk', '--project', '/tmp/app', '--copy', '--force', '--no-build']);
  assert.deepEqual(parsed, {
    source: '/tmp/sk',
    project: '/tmp/app',
    pluginsRoot: '',
    copy: true,
    force: true,
    build: false,
    help: false,
  });

  assert.equal(
    resolvePluginTarget({ home: '/home/u' }),
    join('/home/u', '.gemini', 'config', 'plugins', 'sidekick'),
  );
  assert.equal(
    resolvePluginTarget({ project: '/tmp/my-app' }),
    join(resolve('/tmp/my-app'), '.agents', 'plugins', 'sidekick'),
  );
  assert.equal(
    resolvePluginTarget({ pluginsRoot: '/custom/plugins' }),
    join(resolve('/custom/plugins'), 'sidekick'),
  );
});

test('installSidekick dynamically links from any checkout directory and guards non-symlink targets', () => {
  const root = mkdtempSync(join(tmpdir(), 'sk-install-'));
  try {
    const customCheckout = join(root, 'custom', 'location', 'sidekick');
    const pluginsRoot = join(root, 'antigravity', 'plugins');
    mkdirSync(customCheckout, { recursive: true });
    writeFileSync(join(customCheckout, 'plugin.json'), '{"name":"sidekick"}\n');

    const first = installSidekick(
      { source: customCheckout, pluginsRoot, build: false },
      { defaultSourceDir: customCheckout },
    );
    assert.equal(first.action, 'linked');
    assert.equal(lstatSync(first.targetPath).isSymbolicLink(), true);
    assert.equal(readFileSync(join(first.targetPath, 'plugin.json'), 'utf-8'), '{"name":"sidekick"}\n');

    // Re-running is idempotent
    const second = installSidekick(
      { source: customCheckout, pluginsRoot, build: false },
      { defaultSourceDir: customCheckout },
    );
    assert.equal(second.action, 'unchanged');

    // Installing in-place succeeds as a no-op
    const inPlace = linkOrCopyPlugin(customCheckout, customCheckout);
    assert.equal(inPlace.action, 'in-place');

    // Refuses to clobber a non-empty regular directory unless --force is passed
    const projectDir = join(root, 'proj');
    const existingTarget = join(projectDir, '.agents', 'plugins', 'sidekick');
    mkdirSync(existingTarget, { recursive: true });
    writeFileSync(join(existingTarget, 'keep.txt'), 'user-file');
    assert.throws(
      () => installSidekick({ source: customCheckout, project: projectDir, build: false }),
      /not a Sidekick link/,
    );

    const copied = installSidekick({
      source: customCheckout,
      project: projectDir,
      copy: true,
      force: true,
      build: false,
    });
    assert.equal(copied.action, 'copied');
    assert.equal(existsSync(join(copied.targetPath, 'plugin.json')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
