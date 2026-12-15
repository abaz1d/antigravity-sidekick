import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { realPath as realpathSync } from '../src/shared.mjs';
import {
  applyPluginUpdate,
  buildRefreshMcpUrl,
  canRefreshMcpServer,
  checkPluginUpdate,
  clearUpdateCheckCache,
  compareSemver,
  parseGitHubRepoSlug,
  rebuildPluginUi,
  refreshMcpServer,
} from '../src/plugin_reload.mjs';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('plugin reload helpers validate server names, URLs, token presence, and RefreshMcpServers RPC', async () => {
  assert.equal(canRefreshMcpServer({}), false);
  assert.equal(canRefreshMcpServer({ ANTIGRAVITY_CSRF_TOKEN: 'secret' }), true);

  assert.equal(
    buildRefreshMcpUrl({}),
    'http://localhost:5387/exa.language_server_pb.LanguageServerService/RefreshMcpServers',
  );
  assert.equal(
    buildRefreshMcpUrl({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999/' }),
    'http://127.0.0.1:9999/exa.language_server_pb.LanguageServerService/RefreshMcpServers',
  );
  assert.equal(
    buildRefreshMcpUrl({ ANTIGRAVITY_LS_ADDRESS: 'https://127.0.0.1:8443' }),
    'https://127.0.0.1:8443/exa.language_server_pb.LanguageServerService/RefreshMcpServers',
  );

  await assert.rejects(
    () => refreshMcpServer({ serverName: 'bad server!' }),
    /Invalid MCP server name/,
  );

  const missingToken = await refreshMcpServer({ serverName: 'sidekick_sidekick', env: {} });
  assert.equal(missingToken.refreshed, false);
  assert.equal(missingToken.supported, false);

  let captured = null;
  const okRes = await refreshMcpServer({
    serverName: 'sidekick_sidekick',
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5432', ANTIGRAVITY_CSRF_TOKEN: 'tok-xyz' },
    fetchFn: async (url, opts) => {
      captured = { url, opts };
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(okRes.refreshed, true);
  assert.equal(
    captured.url,
    'http://127.0.0.1:5432/exa.language_server_pb.LanguageServerService/RefreshMcpServers',
  );
  assert.equal(captured.opts.headers['x-codeium-csrf-token'], 'tok-xyz');
  assert.equal(captured.opts.body, JSON.stringify({ serverName: 'sidekick_sidekick' }));

  await assert.rejects(
    () =>
      refreshMcpServer({
        serverName: 'sidekick_sidekick',
        env: { ANTIGRAVITY_CSRF_TOKEN: 'super-secret-token' },
        fetchFn: async () => new Response('denied', { status: 403 }),
      }),
    (err) => {
      assert.match(err.message, /HTTP 403/);
      assert.ok(!err.message.includes('super-secret-token'));
      return true;
    },
  );
});

test('rebuildPluginUi handles prebuilt directories and source build scripts cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-rebuild-'));
  try {
    const noBuild = await rebuildPluginUi(dir);
    assert.equal(noBuild.rebuilt, false);

    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'scripts', 'build.mjs'), 'console.log("Built ok");\n', 'utf-8');
    const built = await rebuildPluginUi(dir);
    assert.equal(built.rebuilt, true);
    assert.equal(built.output, 'Built ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP stdio server serves sidekick_reload_plugin and refreshes snapshot cleanly', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-reload-data-'));
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'sk-reload-proj-')));
  writeFileSync(join(proj, 'hello.txt'), 'world\n', 'utf-8');

  const child = spawn(process.execPath, [join(PROJECT_ROOT, 'src/server.mjs'), '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ANTIGRAVITY_CSRF_TOKEN: '' },
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf-8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolveMsg, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}${stderrBuf ? `\nstderr:\n${stderrBuf}` : ''}`)), 10000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveMsg(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.1.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const res = await rpc('tools/call', {
      name: 'sidekick_reload_plugin',
      arguments: {
        currentWorkspace: proj,
        currentWorkspaces: [proj],
        rebuild: false,
        restartServer: false,
        uiSession: { activeView: 'explorer', openFiles: [{ workspace: proj, relPath: 'hello.txt' }] },
      },
    });
    assert.ok(!res.result.isError);
    assert.equal(res.result.structuredContent.rebuilt, false);
    assert.equal(res.result.structuredContent.restartSupported, true);
    assert.equal(res.result.structuredContent.restartScheduled, false);
    assert.equal(res.result.structuredContent.snapshot.workspace, proj);
    assert.equal(res.result.structuredContent.snapshot.uiSession.activeView, 'explorer');

    // Triggering restartServer: true performs an in-process reload even without ANTIGRAVITY_CSRF_TOKEN
    const restartRes = await rpc('tools/call', {
      name: 'sidekick_reload_plugin',
      arguments: {
        currentWorkspace: proj,
        currentWorkspaces: [proj],
        rebuild: false,
        restartServer: true,
      },
    });
    assert.ok(!restartRes.result.isError);
    assert.equal(restartRes.result.structuredContent.restartSupported, true);
    assert.equal(restartRes.result.structuredContent.restartScheduled, true);
    assert.equal(restartRes.result.structuredContent.restartMode, 'in-process');
    const prevInstanceId = restartRes.result.structuredContent.instanceId;
    assert.ok(prevInstanceId);

    let nextInstanceId = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const settingsRes = await rpc('tools/call', {
        name: 'sidekick_settings',
        arguments: { action: 'get' },
      });
      const id = settingsRes?.result?.structuredContent?.instanceId;
      if (id && id !== prevInstanceId) {
        nextInstanceId = id;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(nextInstanceId && nextInstanceId !== prevInstanceId, 'in-process reload must swap to a new server instanceId');

    // Record proj in recentWorkspaces, then verify global left-bar open_sidekick({}) starts empty
    await rpc('tools/call', {
      name: 'sidekick_set_workspace',
      arguments: { path: proj, mode: 'replace', pinned: true },
    });

    const globalOpen = await rpc('tools/call', {
      name: 'open_sidekick',
      arguments: {},
    });
    assert.ok(!globalOpen.result.isError);
    assert.equal(globalOpen.result.structuredContent.empty, true);
    assert.equal(globalOpen.result.structuredContent.workspace, '');
    assert.deepEqual(globalOpen.result.structuredContent.roots, []);
    assert.ok(
      globalOpen.result.structuredContent.recentWorkspaces.some(
        (w) => w.path === proj && typeof w.parentDisplay === 'string',
      ),
    );

    // Global sync stays empty when no folder is open, and keeps open folder once selected
    const syncEmpty = await rpc('tools/call', {
      name: 'sidekick_sync',
      arguments: { force: false },
    });
    assert.equal(syncEmpty.result.structuredContent.unchanged, true);
    assert.equal(syncEmpty.result.structuredContent.empty, true);

    const syncGlobalOpen = await rpc('tools/call', {
      name: 'sidekick_sync',
      arguments: { currentWorkspace: proj, currentWorkspaces: [proj], force: false },
    });
    assert.equal(syncGlobalOpen.result.structuredContent.unchanged, true);
    assert.deepEqual(syncGlobalOpen.result.structuredContent.workspaces, [proj]);

    // Reloading an empty global view stays empty
    const reloadEmpty = await rpc('tools/call', {
      name: 'sidekick_reload_plugin',
      arguments: { rebuild: false, restartServer: false },
    });
    assert.equal(reloadEmpty.result.structuredContent.snapshot.empty, true);
    assert.deepEqual(reloadEmpty.result.structuredContent.snapshot.roots, []);

    // Closing/resetting workspace returns empty snapshot without losing recentWorkspaces
    const clearRes = await rpc('tools/call', {
      name: 'sidekick_set_workspace',
      arguments: { mode: 'clear' },
    });
    assert.equal(clearRes.result.structuredContent.empty, true);
    assert.deepEqual(clearRes.result.structuredContent.roots, []);
    assert.ok(clearRes.result.structuredContent.recentWorkspaces.some((w) => w.path === proj));

    // Update check tool is registered and returns structured status
    const updateTools = await rpc('tools/list');
    const names = updateTools.result.tools.map((t) => t.name);
    assert.ok(names.includes('sidekick_check_update'));
    assert.ok(names.includes('sidekick_update_plugin'));
  } finally {
    await new Promise((r) => {
      if (child.exitCode !== null || child.signalCode !== null) return r();
      child.once('exit', r);
      child.kill();
      setTimeout(r, 1000);
    });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(proj, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('checkPluginUpdate and applyPluginUpdate detect remote commits, guard dirty trees, and fast-forward pull', async () => {
  assert.equal(parseGitHubRepoSlug('git+https://github.com/abaz1d/antigravity-sidekick.git'), 'abaz1d/antigravity-sidekick');
  assert.equal(parseGitHubRepoSlug('git@github.com:abaz1d/antigravity-sidekick.git'), 'abaz1d/antigravity-sidekick');
  assert.equal(compareSemver('0.2.1', '0.2.0'), 1);
  assert.equal(compareSemver('v0.2.0', '0.2.0'), 0);
  assert.equal(compareSemver('0.1.9', '0.2.0'), -1);

  const root = mkdtempSync(join(tmpdir(), 'sk-update-'));
  const bare = join(root, 'remote.git');
  const devClone = join(root, 'dev');
  const userClone = join(root, 'user');
  const copyDir = join(root, 'copy-install');
  const git = (cwd, ...args) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).trim();

  try {
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['clone', bare, devClone]);
    git(devClone, 'config', 'user.email', 'dev@example.com');
    git(devClone, 'config', 'user.name', 'Example Dev');
    writeFileSync(join(devClone, 'package.json'), JSON.stringify({ name: 'sidekick', version: '0.2.0' }) + '\n');
    writeFileSync(join(devClone, 'package-lock.json'), JSON.stringify({ name: 'sidekick', version: '0.2.0', lockfileVersion: 3 }) + '\n');
    writeFileSync(join(devClone, 'README.md'), '# v0.2.0\n');
    git(devClone, 'add', '.');
    git(devClone, 'commit', '-m', 'chore: init');
    git(devClone, 'push', '-u', 'origin', 'main');

    execFileSync('git', ['clone', bare, userClone]);
    clearUpdateCheckCache(userClone);

    const upToDate = await checkPluginUpdate(userClone, { force: true });
    assert.equal(upToDate.mode, 'git');
    assert.equal(upToDate.updateAvailable, false);
    assert.equal(upToDate.behindCount, 0);

    // Push a new commit from devClone
    writeFileSync(
      join(devClone, 'package.json'),
      JSON.stringify({ name: 'sidekick', version: '0.2.1' }) + '\n',
    );
    git(devClone, 'add', 'package.json');
    git(devClone, 'commit', '-m', 'feat: bump to 0.2.1');
    git(devClone, 'push', 'origin', 'main');

    // Cached result still reflects previous check until cache expires or force=true
    const cached = await checkPluginUpdate(userClone, { force: false });
    assert.equal(cached.updateAvailable, false);

    const detected = await checkPluginUpdate(userClone, { force: true });
    assert.equal(detected.updateAvailable, true);
    assert.equal(detected.canSelfUpdate, true);
    assert.equal(detected.behindCount, 1);
    assert.equal(detected.remoteVersion, '0.2.1');
    assert.equal(detected.latestSummary, 'feat: bump to 0.2.1');

    // Dirty local worktree blocks self-update cleanly
    writeFileSync(join(userClone, 'README.md'), '# local edit\n');
    const dirtyCheck = await checkPluginUpdate(userClone, { force: true });
    assert.equal(dirtyCheck.dirty, true);
    assert.equal(dirtyCheck.canSelfUpdate, false);
    await assert.rejects(() => applyPluginUpdate(userClone), /uncommitted changes/i);

    // Clean worktree applies fast-forward pull and clears cache
    git(userClone, 'checkout', '--', 'README.md');
    const applied = await applyPluginUpdate(userClone);
    assert.equal(applied.updated, true);
    assert.notEqual(applied.prevSha, applied.nextSha);
    assert.equal(applied.depsInstalled, false);

    const afterUpdate = await checkPluginUpdate(userClone, { force: false });
    assert.equal(afterUpdate.updateAvailable, false);
    assert.equal(afterUpdate.currentVersion, '0.2.1');

    // Non-git (--copy) install falls back to GitHub package.json version check
    mkdirSync(copyDir, { recursive: true });
    writeFileSync(
      join(copyDir, 'package.json'),
      JSON.stringify({
        name: 'sidekick',
        version: '0.2.0',
        repository: { type: 'git', url: 'git+https://github.com/abaz1d/antigravity-sidekick.git' },
      }),
    );
    const copyCheck = await checkPluginUpdate(copyDir, {
      force: true,
      fetchFn: async () => new Response(JSON.stringify({ version: '0.3.0' }), { status: 200 }),
    });
    assert.equal(copyCheck.mode, 'copy');
    assert.equal(copyCheck.updateAvailable, true);
    assert.equal(copyCheck.canSelfUpdate, process.platform !== 'win32');
    assert.equal(copyCheck.remoteVersion, '0.3.0');
  } finally {
    clearUpdateCheckCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test('in-process reload picks up edited backend code on disk and survives syntax errors safely', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'sk-hotreload-'));
  const dataDir = join(sandbox, 'data');
  mkdirSync(dataDir, { recursive: true });
  cpSync(join(PROJECT_ROOT, 'src'), join(sandbox, 'src'), { recursive: true });
  mkdirSync(join(sandbox, 'dist'), { recursive: true });
  writeFileSync(join(sandbox, 'dist', 'app.html'), '<html><body>v1</body></html>\n', 'utf-8');
  writeFileSync(join(sandbox, 'package.json'), readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf-8'));
  symlinkSync(join(PROJECT_ROOT, 'node_modules'), join(sandbox, 'node_modules'));

  const child = spawn(process.execPath, [join(sandbox, 'src/server.mjs'), '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ANTIGRAVITY_CSRF_TOKEN: '' },
  });
  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString('utf-8');
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf-8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolveMsg, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}${stderrBuf ? `\nstderr:\n${stderrBuf}` : ''}`)), 10000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveMsg(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'hotreload-test', version: '0.1.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const beforeUi = await rpc('tools/call', { name: 'sidekick_ui_bundle', arguments: {} });
    assert.match(beforeUi.result.structuredContent.html, /v1/);
    const id1 = beforeUi.result.structuredContent.instanceId;

    // Modify backend code (server.mjs) AND UI bundle on disk while server stays running
    const serverPath = join(sandbox, 'src', 'server.mjs');
    const origServer = readFileSync(serverPath, 'utf-8');
    writeFileSync(
      serverPath,
      origServer.replace('Sidekick UI bundle (${html.length} chars)', 'Reloaded UI v2 (${html.length} chars)'),
      'utf-8',
    );
    writeFileSync(join(sandbox, 'dist', 'app.html'), '<html><body>v2</body></html>\n', 'utf-8');

    const reloadRes = await rpc('tools/call', {
      name: 'sidekick_reload_plugin',
      arguments: { rebuild: false, restartServer: true },
    });
    assert.equal(reloadRes.result.structuredContent.restartMode, 'in-process');

    let reloadedUi = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const candidate = await rpc('tools/call', { name: 'sidekick_ui_bundle', arguments: {} });
      if (candidate?.result?.structuredContent?.instanceId !== id1) {
        reloadedUi = candidate;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(reloadedUi, 'server must swap to newly loaded module');
    assert.match(reloadedUi.result.content[0].text, /^Reloaded UI v2/);
    assert.match(reloadedUi.result.structuredContent.html, /v2/);

    // Syntax error in edited file must fail reload cleanly without crashing running server
    writeFileSync(serverPath, 'export function broken( { }\n', 'utf-8');
    const badReload = await rpc('tools/call', {
      name: 'sidekick_reload_plugin',
      arguments: { rebuild: false, restartServer: true },
    });
    assert.equal(badReload.result.isError, true);

    const stillAlive = await rpc('tools/call', {
      name: 'sidekick_settings',
      arguments: { action: 'get' },
    });
    assert.ok(!stillAlive.result.isError);
    assert.equal(stillAlive.result.structuredContent.instanceId, reloadedUi.result.structuredContent.instanceId);
  } finally {
    await new Promise((r) => {
      if (child.exitCode !== null || child.signalCode !== null) return r();
      child.once('exit', r);
      child.kill();
      setTimeout(r, 1000);
    });
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
