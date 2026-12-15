import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { installSidekick, linkCliBinary, linkOrCopyPlugin, parseInstallArgs, resolvePluginTarget } from '../scripts/install.mjs';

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

    // Portable runtime copy patches target mcp_config.json without dirtying a .git checkout
    const gitCheckout = join(root, 'git-checkout');
    const gitPluginsRoot = join(root, 'git-plugins');
    const isWin = process.platform === 'win32';
    const runtimeBin = join(gitCheckout, '.runtime', 'node', ...(isWin ? ['node.exe'] : ['bin', 'node']));
    mkdirSync(join(gitCheckout, '.git'), { recursive: true });
    mkdirSync(join(runtimeBin, '..'), { recursive: true });
    writeFileSync(runtimeBin, 'stub');
    writeFileSync(join(gitCheckout, 'plugin.json'), '{"name":"sidekick"}\n');
    writeFileSync(
      join(gitCheckout, 'mcp_config.json'),
      '{"mcpServers":{"sidekick":{"command":"node","args":["${PLUGIN_ROOT}/bin/sidekick-server.mjs"]}}}\n',
    );
    const portableRes = installSidekick(
      { source: gitCheckout, pluginsRoot: gitPluginsRoot, build: false },
      { defaultSourceDir: gitCheckout },
    );
    assert.equal(portableRes.action, 'copied');
    const sourceCfg = JSON.parse(readFileSync(join(gitCheckout, 'mcp_config.json'), 'utf-8'));
    const targetCfg = JSON.parse(readFileSync(join(portableRes.targetPath, 'mcp_config.json'), 'utf-8'));
    assert.equal(sourceCfg.mcpServers.sidekick.command, 'node');
    assert.equal(
      targetCfg.mcpServers.sidekick.command,
      join(portableRes.targetPath, '.runtime', 'node', ...(isWin ? ['node.exe'] : ['bin', 'node'])),
    );
    // Re-running over an existing portable copy updates cleanly without --force
    const portableAgain = installSidekick(
      { source: gitCheckout, pluginsRoot: gitPluginsRoot, build: false },
      { defaultSourceDir: gitCheckout },
    );
    assert.equal(portableAgain.action, 'copied');

    // linkCliBinary creates executable symlink (or wrapper on Windows/portable) in target binDir
    const cliSrc = join(root, 'cli-src');
    const cliBinDir = join(root, 'user-bin');
    mkdirSync(join(cliSrc, 'bin'), { recursive: true });
    writeFileSync(join(cliSrc, 'plugin.json'), '{"name":"sidekick"}\n');
    writeFileSync(join(cliSrc, 'bin', 'sidekick-cli.mjs'), '#!/usr/bin/env node\n');
    const linkedCli = linkCliBinary(cliSrc, { binDir: cliBinDir });
    assert.ok(linkedCli);
    assert.equal(existsSync(linkedCli.linkPath), true);
    const linkedAgain = linkCliBinary(cliSrc, { binDir: cliBinDir });
    assert.equal(linkedAgain.action, process.platform === 'win32' ? 'wrapped' : 'unchanged');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
