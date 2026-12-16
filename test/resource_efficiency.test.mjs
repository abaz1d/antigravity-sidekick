import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { shouldRunInProcess } from '../bin/sidekick-server.mjs';
import { WorkspaceWatchPool, computeRootsSignature } from '../src/server.mjs';
import { realPath } from '../src/shared.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');

function initTempGitRepo(prefix = 'sk-res-repo-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'bench@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Bench'], { cwd: dir });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# hello\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function startMcpClient(entryScript, dataDir) {
  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', entryScript, '--data-dir', dataDir], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf-8');
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch {
        // Ignore non-JSON lines
      }
    }
  });
  const rpc = (method, params) =>
    new Promise((res, rej) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`RPC timeout for ${method}`));
      }, 10000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        res(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return { child, rpc };
}

test('WorkspaceWatchPool short-circuits clean roots, wakes on file edits, ignores noise, and respects TTL', async () => {
  const dir = realPath(mkdtempSync(join(tmpdir(), 'sk-watch-')));
  const pool = new WorkspaceWatchPool({ fallbackMs: 5000 });
  try {
    const t0 = 1000;
    pool.beginSnapshot([dir]);
    // Let OS recursive watcher registration & initial mkdir FSEvents settle before baseline snapshot
    await new Promise((r) => setTimeout(r, 200));
    pool.beginSnapshot([dir]);
    pool.finishSnapshot([dir], 'sig-1', t0);

    assert.equal(pool.isClean([dir], 'sig-1', t0 + 100), true);
    assert.equal(pool.isClean([dir], 'sig-mismatch', t0 + 100), false);
    assert.equal(pool.isClean([dir], 'sig-1', t0 + 5000), false, 'must expire at fallbackMs');

    // Noise filter ignores .DS_Store and node_modules
    assert.equal(pool._ignoreEvent('.DS_Store'), true);
    assert.equal(pool._ignoreEvent('node_modules/pkg/index.js'), true);
    assert.equal(pool._ignoreEvent('.git/objects/ab/cd'), true);
    assert.equal(pool._ignoreEvent('.git/index'), false);
    assert.equal(pool._ignoreEvent('src/app.mjs'), false);

    // Real file creation flips dirty flag via fs.watch
    writeFileSync(join(dir, 'changed.txt'), 'hi\n');
    const deadline = Date.now() + 4000;
    while (pool.isClean([dir], 'sig-1', t0 + 200) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(pool.isClean([dir], 'sig-1', t0 + 200), false, 'real file change must invalidate clean state');

    pool.dispose();
    assert.equal(pool.entries.size, 0);
  } finally {
    pool.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sidekick_sync skips redundant git scans while idle and immediately detects real file mutations', async () => {
  const repo = initTempGitRepo();
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-sync-data-'));
  const { child, rpc } = startMcpClient(join(ROOT, 'src', 'server.mjs'), dataDir);
  try {
    await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    });
    const opened = await rpc('tools/call', {
      name: 'open_sidekick',
      arguments: { workspace_path: repo },
    });
    const roots = opened.result.structuredContent.roots;
    const realRepo = roots[0].workspace;
    const sig = computeRootsSignature(roots);

    // Warm both paths first so the timing compares steady state, not JIT / first-call setup
    for (const force of [false, true]) {
      await rpc('tools/call', {
        name: 'sidekick_sync',
        arguments: { currentWorkspace: realRepo, currentWorkspaces: [realRepo], currentSignature: sig, force },
      });
    }

    // 10 idle polls should return unchanged: true cleanly and quickly via watchPool
    const tIdle = performance.now();
    for (let i = 0; i < 10; i++) {
      const res = await rpc('tools/call', {
        name: 'sidekick_sync',
        arguments: {
          currentWorkspace: realRepo,
          currentWorkspaces: [realRepo],
          currentSignature: sig,
          force: false,
        },
      });
      assert.equal(res.result.structuredContent.unchanged, true);
    }
    const idleMs = performance.now() - tIdle;

    // 10 forced scans (the old behavior) run git status every time
    const tForced = performance.now();
    for (let i = 0; i < 10; i++) {
      await rpc('tools/call', {
        name: 'sidekick_sync',
        arguments: {
          currentWorkspace: realRepo,
          currentWorkspaces: [realRepo],
          currentSignature: sig,
          force: true,
        },
      });
    }
    const forcedMs = performance.now() - tForced;
    assert.ok(
      idleMs < forcedMs,
      `Idle cached sync (${idleMs.toFixed(1)}ms) should be faster than forced git scans (${forcedMs.toFixed(1)}ms)`,
    );

    // Real file edit in workspace must be detected by non-forced sidekick_sync
    writeFileSync(join(realRepo, 'added.txt'), 'hello\n');
    let detected = null;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const res = await rpc('tools/call', {
        name: 'sidekick_sync',
        arguments: {
          currentWorkspace: realRepo,
          currentWorkspaces: [realRepo],
          currentSignature: sig,
          force: false,
        },
      });
      if (!res.result.structuredContent.unchanged) {
        detected = res.result.structuredContent;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(detected, 'sidekick_sync must detect new file without force=true');
    assert.ok(
      detected.roots[0].git.unstaged.some((f) => f.relPath === 'added.txt'),
      'detected snapshot must include added.txt in git unstaged list',
    );
  } finally {
    await new Promise((r) => {
      if (child.exitCode !== null || child.signalCode !== null) return r();
      child.once('exit', r);
      child.kill();
      setTimeout(r, 1000);
    });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test(
  'bin/sidekick-server.mjs runs in-process on Node >= 22 with zero wrapper child process',
  // On older Node the launcher must spawn a Node 22+ wrapper, so zero children is impossible by design
  { skip: Number(process.versions.node.split('.')[0]) < 22 && 'requires the test runner on Node >= 22' },
  async () => {
  assert.equal(
    shouldRunInProcess('/node22', { currentMajor: 22, currentExecPath: '/node22' }),
    true,
  );
  assert.equal(
    shouldRunInProcess('/node22', { currentMajor: 20, currentExecPath: '/node20' }),
    false,
  );

  const dataDir = mkdtempSync(join(tmpdir(), 'sk-inproc-'));
  const { child, rpc } = startMcpClient(join(ROOT, 'bin', 'sidekick-server.mjs'), dataDir);
  try {
    const init = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'inproc-test', version: '1.0' },
    });
    assert.equal(init.result.serverInfo.name, 'sidekick');

    if (process.platform === 'darwin' || process.platform === 'linux') {
      let childPids = [];
      try {
        const out = execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf-8' }).trim();
        childPids = out ? out.split(/\s+/).filter(Boolean) : [];
      } catch {
        childPids = [];
      }
      assert.equal(
        childPids.length,
        0,
        `Expected 0 child wrapper processes on Node >= 22, found PIDs: ${childPids.join(', ')}`,
      );
    }
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    try { child.stdin.end(); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
