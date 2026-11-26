import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  buildRefreshMcpUrl,
  canRefreshMcpServer,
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
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 10000);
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
        restartServer: true,
        uiSession: { activeView: 'explorer', openFiles: [{ workspace: proj, relPath: 'hello.txt' }] },
      },
    });
    assert.ok(!res.result.isError);
    assert.equal(res.result.structuredContent.rebuilt, false);
    assert.equal(res.result.structuredContent.restartSupported, false);
    assert.equal(res.result.structuredContent.restartScheduled, false);
    assert.equal(res.result.structuredContent.snapshot.workspace, proj);
    assert.equal(res.result.structuredContent.snapshot.uiSession.activeView, 'explorer');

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
  } finally {
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});
