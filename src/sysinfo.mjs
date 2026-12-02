// Device resource usage for the System monitor (CPU, memory, swap, disk, battery, top apps).
// Stateless apart from the previous CPU sample: the UI polls only while it is visible, nothing runs here on a timer.
import { execFile } from 'node:child_process';
import { readFile, readdir, statfs } from 'node:fs/promises';
import os from 'node:os';
import { basename } from 'node:path';

const PLATFORM = process.platform;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function run(cmd, args, timeout = 3000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

// ---- CPU ------------------------------------------------------------------------------
let prevCpu = null;
let lastCpu = { pct: 0, cores: [] };

function cpuTimes() {
  const cores = os.cpus().map((c) => {
    const t = c.times;
    return { idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq };
  });
  return cores;
}

/** Busy % since the previous call (first call measures over ~200 ms). */
export async function cpuUsage() {
  let prev = prevCpu;
  if (!prev) {
    prev = cpuTimes();
    await sleep(200);
  }
  const now = cpuTimes();
  prevCpu = now;
  let idle = 0;
  let total = 0;
  const cores = now.map((c, i) => {
    const p = prev[i] || c;
    const dIdle = c.idle - p.idle;
    const dTotal = c.total - p.total;
    idle += dIdle;
    total += dTotal;
    return dTotal > 0 ? clamp(Math.round((1 - dIdle / dTotal) * 100), 0, 100) : 0;
  });
  if (total <= 0) return lastCpu;
  lastCpu = { pct: clamp(Math.round((1 - idle / total) * 100), 0, 100), cores };
  return lastCpu;
}

// ---- Memory ---------------------------------------------------------------------------
/** macOS "Memory Used" the way Activity Monitor counts it: app (anonymous) + wired + compressed pages. */
export function parseVmStat(text, total) {
  const pageSize = Number(/page size of (\d+) bytes/.exec(text)?.[1]) || 16384;
  const pages = (label) => {
    const m = new RegExp(`^${label}:\\s+(\\d+)`, 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  const anon = pages('Anonymous pages');
  const wired = pages('Pages wired down');
  const compressed = pages('Pages occupied by compressor') || 0;
  const purgeable = pages('Pages purgeable') || 0;
  let used;
  // App Memory = anonymous − purgeable (purgeable pages can be dropped on demand)
  if (anon !== null && wired !== null) used = (Math.max(0, anon - purgeable) + wired + compressed) * pageSize;
  else {
    const reclaimable = (pages('Pages free') || 0) + (pages('Pages inactive') || 0) + (pages('Pages speculative') || 0);
    used = total - reclaimable * pageSize;
  }
  return clamp(used, 0, total);
}

export function parseMeminfo(text) {
  const kb = (label) => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\s*kB`, 'mi').exec(text);
    return m ? Number(m[1]) * 1024 : null;
  };
  return { total: kb('MemTotal'), available: kb('MemAvailable'), swapTotal: kb('SwapTotal'), swapFree: kb('SwapFree') };
}

/** "total = 2048.00M  used = 1024.00M  free = 1024.00M" → bytes. */
export function parseSwapUsage(text) {
  const unit = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
  const get = (label) => {
    const m = new RegExp(`${label}\\s*=\\s*([\\d.]+)([KMG])`).exec(text);
    return m ? Math.round(Number(m[1]) * unit[m[2]]) : null;
  };
  const total = get('total');
  const used = get('used');
  return total === null || used === null ? null : { total, used };
}

async function memoryUsage(detail) {
  let total = os.totalmem();
  let used = total - os.freemem();
  let swap = null;
  if (PLATFORM === 'darwin') {
    const vm = await run('vm_stat', []);
    if (vm) used = parseVmStat(vm, total);
    if (detail) swap = parseSwapUsage(await run('sysctl', ['-n', 'vm.swapusage']));
  } else if (PLATFORM === 'linux') {
    try {
      const info = parseMeminfo(await readFile('/proc/meminfo', 'utf8'));
      if (info.total && info.available !== null) {
        total = info.total;
        used = info.total - info.available;
      }
      if (detail && info.swapTotal) swap = { total: info.swapTotal, used: info.swapTotal - (info.swapFree || 0) };
    } catch {
      // keep os.* values
    }
  }
  used = clamp(used, 0, total);
  return { total, used, pct: total ? clamp(Math.round((used / total) * 100), 0, 100) : 0, swap: swap && swap.total > 0 ? swap : null };
}

// ---- Disk -----------------------------------------------------------------------------
async function diskUsage(root) {
  const path = root && typeof root === 'string' ? root : os.homedir();
  try {
    const s = await statfs(path);
    const total = s.blocks * s.bsize;
    const used = (s.blocks - s.bfree) * s.bsize;
    const free = s.bavail * s.bsize;
    return { path, total, used, free, pct: used + free > 0 ? clamp(Math.round((used / (used + free)) * 100), 0, 100) : 0 };
  } catch {
    return null;
  }
}

// ---- Battery (cached: it changes slowly and pmset is a process spawn) -------------------
export function parsePmset(text) {
  const line = /InternalBattery[^\n]*/.exec(text)?.[0];
  if (!line) return null;
  const pct = /(\d+)%/.exec(line);
  if (!pct) return null;
  const state = /;\s*([a-z ]+?)\s*;/i.exec(line)?.[1]?.toLowerCase() || '';
  const remaining = /(\d+:\d+)\s+remaining/.exec(line)?.[1] || null;
  return {
    pct: clamp(Number(pct[1]), 0, 100),
    charging: /^(charging|charged|finishing charge)/.test(state),
    plugged: /AC Power/.test(text),
    remaining,
  };
}

let batteryCache = { at: 0, value: null };
async function batteryStatus() {
  if (Date.now() - batteryCache.at < 30_000) return batteryCache.value;
  let value = null;
  if (PLATFORM === 'darwin') value = parsePmset(await run('pmset', ['-g', 'batt']));
  else if (PLATFORM === 'linux') {
    try {
      const names = (await readdir('/sys/class/power_supply')).filter((n) => /^BAT/i.test(n));
      if (names[0]) {
        const dir = `/sys/class/power_supply/${names[0]}`;
        const pct = Number((await readFile(`${dir}/capacity`, 'utf8')).trim());
        const status = (await readFile(`${dir}/status`, 'utf8')).trim().toLowerCase();
        if (Number.isFinite(pct)) value = { pct, charging: status === 'charging', plugged: status !== 'discharging', remaining: null };
      }
    } catch {
      value = null;
    }
  }
  batteryCache = { at: Date.now(), value };
  return value;
}

// ---- Top apps (aggregated: a browser is one entry, not 40 helper processes) -------------
function appName(command) {
  const app = /\/([^/]+)\.app(?:\/|$)/.exec(command);
  return app ? app[1] : basename(command.trim());
}

/** `ps -Ao pid=,ppid=,pcpu=,rss=,comm=` → [{pid, ppid, cpu, rss(bytes), name}] */
export function parseProcessList(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.,]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const name = appName(m[5]);
    if (!name) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), cpu: Number(m[3].replace(',', '.')) || 0, rss: (Number(m[4]) || 0) * 1024, name });
  }
  return rows;
}

/** Top apps by CPU and by memory, helper processes aggregated per app. */
export function parsePs(input, { limit = 5, selfPid = process.pid } = {}) {
  const rows = Array.isArray(input) ? input : parseProcessList(input);
  const byName = new Map();
  for (const r of rows) {
    if (r.pid === 0 || r.pid === selfPid || r.name === 'ps') continue;
    const cur = byName.get(r.name) || { name: r.name, cpu: 0, rss: 0, count: 0 };
    cur.cpu += r.cpu;
    cur.rss += r.rss;
    cur.count += 1;
    byName.set(r.name, cur);
  }
  const all = [...byName.values()].map((p) => ({ ...p, cpu: Math.round(p.cpu * 10) / 10 }));
  const pick = (key) => [...all].sort((a, b) => b[key] - a[key]).slice(0, limit).filter((p) => p[key] > 0);
  return { byCpu: pick('cpu'), byMem: pick('rss') };
}

/** Everything spawned (directly or not) by `rootPid`: terminals' shells, tasks, docker log tails … */
export function descendantsOf(rows, rootPid = process.pid) {
  const kids = new Map();
  for (const r of rows) {
    if (!kids.has(r.ppid)) kids.set(r.ppid, []);
    kids.get(r.ppid).push(r);
  }
  const out = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    for (const c of kids.get(queue.shift()) || []) {
      if (seen.has(c.pid) || c.name === 'ps') continue;
      seen.add(c.pid);
      out.push(c);
      queue.push(c.pid);
    }
  }
  return out;
}

async function processList() {
  if (PLATFORM !== 'darwin' && PLATFORM !== 'linux') return null;
  const out = await run('ps', ['-Ao', 'pid=,ppid=,pcpu=,rss=,comm='], 4000);
  return out ? parseProcessList(out) : null;
}

// ---- Sidekick itself ----------------------------------------------------------------------
let prevSelf = null;

function selfUsage(children) {
  const now = { cpu: process.cpuUsage(), at: process.hrtime.bigint() };
  let cpu = 0;
  if (prevSelf) {
    const usedUs = now.cpu.user - prevSelf.cpu.user + (now.cpu.system - prevSelf.cpu.system);
    const wallUs = Number(now.at - prevSelf.at) / 1000;
    if (wallUs > 0) cpu = Math.max(0, Math.round((usedUs / wallUs) * 1000) / 10); // % of one core
  }
  prevSelf = now;
  const mem = process.memoryUsage();
  const kids = children || [];
  return {
    pid: process.pid,
    cpu,
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    heapTotal: mem.heapTotal,
    uptime: Math.round(process.uptime()),
    children: kids
      .map((c) => ({ pid: c.pid, name: c.name, cpu: c.cpu, rss: c.rss }))
      .sort((a, b) => b.cpu - a.cpu || b.rss - a.rss)
      .slice(0, 12),
    childrenTotal: { count: kids.length, cpu: Math.round(kids.reduce((n, c) => n + c.cpu, 0) * 10) / 10, rss: kids.reduce((n, c) => n + c.rss, 0) },
  };
}

// ---- Snapshot -------------------------------------------------------------------------
/**
 * detail=false → CPU + memory + Sidekick's own memory (status bar). detail=true → adds swap, disk, battery, top apps
 * and Sidekick's own CPU / child processes.
 * Note: `ps` CPU is a recent average on macOS but a since-start average on Linux.
 */
export async function systemSnapshot({ root = '', detail = false } = {}) {
  const [cpu, mem, disk, battery, procs] = await Promise.all([
    cpuUsage(),
    memoryUsage(detail),
    detail ? diskUsage(root) : null,
    detail ? batteryStatus() : null,
    detail ? processList() : null,
  ]);
  const self = detail ? selfUsage(procs ? descendantsOf(procs) : []) : { pid: process.pid, rss: process.memoryUsage().rss };
  return {
    at: Date.now(),
    platform: PLATFORM,
    cores: os.cpus().length,
    cpu: { pct: cpu.pct, ...(detail ? { cores: cpu.cores } : {}) },
    mem,
    load: os.loadavg().map((n) => Math.round(n * 100) / 100),
    uptime: Math.round(os.uptime()),
    sidekick: self,
    ...(detail ? { disk, battery, apps: procs ? parsePs(procs) : null } : {}),
  };
}
