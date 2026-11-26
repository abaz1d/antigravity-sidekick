#!/usr/bin/env node
/**
 * Sidekick Resource Efficiency Benchmark
 * Measures:
 * 1. Idle sidekick_sync (fs.watch dirty-gated) vs forced full git-status scans
 * 2. bin/sidekick-server.mjs process count & RSS footprint (in-process on Node 26+)
 * 3. macOS sidekick-vpn-menubar idle CPU & RSS over 4s (skipped on non-macOS)
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRootsSignature } from '../src/server.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const POLL_COUNT = Number(process.env.BENCH_POLLS || 20);
const TARGET_REPO = process.argv[2] ? resolve(process.argv[2]) : ROOT;

function createMcpClient(entryScript, dataDir) {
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
      } catch {}
    }
  });
  const rpc = (method, params) =>
    new Promise((res) => {
      const id = nextId++;
      pending.set(id, res);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return { child, rpc };
}

function getProcessMetrics(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'pid=,pcpu=,rss=,time=', '-p', String(pid)], {
      encoding: 'utf-8',
    }).trim();
    const [p, pcpu, rssKb, time] = out.split(/\s+/);
    return { pid: Number(p), cpuPct: Number(pcpu), rssMb: +(Number(rssKb) / 1024).toFixed(1), cpuTime: time };
  } catch {
    return null;
  }
}

function getChildPids(pid) {
  try {
    const out = execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf-8' }).trim();
    return out ? out.split(/\s+/).filter(Boolean).map(Number) : [];
  } catch {
    return [];
  }
}

async function benchSync() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-bench-sync-'));
  const { child, rpc } = createMcpClient(join(ROOT, 'src', 'server.mjs'), dataDir);
  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
    const opened = await rpc('tools/call', { name: 'open_sidekick', arguments: { workspace_path: TARGET_REPO } });
    const roots = opened.result.structuredContent.roots;
    const ws = roots[0].workspace;
    const sig = computeRootsSignature(roots);

    const tIdle = performance.now();
    for (let i = 0; i < POLL_COUNT; i++) {
      await rpc('tools/call', {
        name: 'sidekick_sync',
        arguments: { currentWorkspace: ws, currentWorkspaces: [ws], currentSignature: sig, force: false },
      });
    }
    const idleMs = performance.now() - tIdle;

    const tForced = performance.now();
    for (let i = 0; i < POLL_COUNT; i++) {
      await rpc('tools/call', {
        name: 'sidekick_sync',
        arguments: { currentWorkspace: ws, currentWorkspaces: [ws], currentSignature: sig, force: true },
      });
    }
    const forcedMs = performance.now() - tForced;

    return {
      repo: ws,
      polls: POLL_COUNT,
      idleTotalMs: +idleMs.toFixed(1),
      idleAvgMs: +(idleMs / POLL_COUNT).toFixed(2),
      forcedTotalMs: +forcedMs.toFixed(1),
      forcedAvgMs: +(forcedMs / POLL_COUNT).toFixed(2),
      speedup: `${(forcedMs / Math.max(idleMs, 0.1)).toFixed(1)}x`,
    };
  } finally {
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function benchLauncher() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-bench-launch-'));
  const { child, rpc } = createMcpClient(join(ROOT, 'bin', 'sidekick-server.mjs'), dataDir);
  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
    await new Promise((r) => setTimeout(r, 300));
    const childPids = getChildPids(child.pid);
    const selfMetrics = getProcessMetrics(child.pid);
    const childMetrics = childPids.map(getProcessMetrics).filter(Boolean);
    const totalRssMb = +((selfMetrics?.rssMb || 0) + childMetrics.reduce((s, m) => s + m.rssMb, 0)).toFixed(1);
    return {
      nodeVersion: process.version,
      processCount: 1 + childPids.length,
      totalRssMb,
      processes: [selfMetrics, ...childMetrics].filter(Boolean),
    };
  } finally {
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function benchMenuBar() {
  const binPath = join(ROOT, 'bin', 'sidekick-vpn-menubar');
  if (process.platform !== 'darwin' || !existsSync(binPath)) {
    return { skipped: true, reason: 'macOS menubar binary unavailable' };
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-bench-mb-'));
  mkdirSync(join(dataDir, 'wireguard'), { recursive: true });
  writeFileSync(
    join(dataDir, 'wireguard', 'tunnels.json'),
    JSON.stringify({ tunnels: [{ id: 't1', name: 'bench-vpn', scutilService: 'bench-vpn-nonexistent' }] }),
  );
  const mb = spawn(
    binPath,
    ['--data-dir', dataDir, '--plugin-root', ROOT, '--node-bin', process.execPath, '--parent-pid', String(process.pid)],
    { stdio: 'ignore' },
  );
  try {
    await new Promise((r) => setTimeout(r, 4200));
    return { windowSec: 4.2, ...(getProcessMetrics(mb.pid) || {}) };
  } finally {
    mb.kill('SIGTERM');
    rmSync(dataDir, { recursive: true, force: true });
  }
}

console.log('Running Sidekick resource efficiency benchmark...\n');
const sync = await benchSync();
const launcher = await benchLauncher();
const menubar = await benchMenuBar();

console.log('1) Workspace Sync (sidekick_sync)');
console.table([
  { mode: 'Idle (fs.watch clean)', polls: sync.polls, totalMs: sync.idleTotalMs, avgMs: sync.idleAvgMs },
  { mode: 'Forced (git status -uall)', polls: sync.polls, totalMs: sync.forcedTotalMs, avgMs: sync.forcedAvgMs },
]);
console.log(`   Speedup on idle polling: ${sync.speedup} (repo: ${sync.repo})\n`);

console.log('2) MCP Server Launcher (bin/sidekick-server.mjs)');
console.table([{ node: launcher.nodeVersion, processCount: launcher.processCount, totalRssMb: launcher.totalRssMb }]);

console.log('\n3) macOS VPN Menu Bar Helper (4.2s idle)');
console.table([menubar]);
