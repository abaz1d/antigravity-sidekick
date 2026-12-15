// Services & Tasks: which task terminals are busy, which listening ports belong to the open project,
// and the tasks a project pinned. Kept light: one `ps` call for the process tree, one `lsof` call (macOS)
// or /proc reads (Linux) for working directories, no polling of its own.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PS_TIMEOUT_MS = 4000;

/** Slot keys of terminals started from the Services view all begin with this (see services_view.mjs). */
export const TASK_SLOT_PREFIX = 'task:';

const SHELL_NAMES = new Set([
  'zsh', 'bash', 'sh', 'fish', 'nu', 'dash', 'ksh', 'tcsh', 'csh', 'login',
  'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe', 'cmd', 'cmd.exe', 'conhost.exe', 'wsl.exe',
]);

/** True when the foreground program of a terminal is just its shell (nothing is running). */
export function isShellProcess(name) {
  const n = basename(String(name || '').trim()).replace(/^-/, '').toLowerCase();
  return !n || SHELL_NAMES.has(n);
}

// ---- Process tree ----

/** Parses `ps -eo pid=,ppid=,comm=` into Map<pid, { ppid, comm }>. */
export function parseProcessTable(stdout) {
  const table = new Map();
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const m = raw.trim().match(/^(\d+)\s+(\d+)\s*(.*)$/);
    if (!m) continue;
    table.set(Number(m[1]), { ppid: Number(m[2]), comm: basename(m[3] || '') });
  }
  return table;
}

/** The process table, or null where `ps` is not available (Windows). */
export async function readProcessTable() {
  if (process.platform === 'win32') return null;
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,comm='], {
      timeout: PS_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    return parseProcessTable(stdout);
  } catch {
    return null;
  }
}

/** Every process below rootPid (children, grandchildren …), never rootPid itself. */
export function descendantsOf(table, rootPid) {
  const out = new Set();
  if (!table || !Number.isInteger(rootPid) || rootPid <= 0) return out;
  const children = new Map();
  for (const [pid, info] of table) {
    if (!children.has(info.ppid)) children.set(info.ppid, []);
    children.get(info.ppid).push(pid);
  }
  const stack = [...(children.get(rootPid) || [])];
  while (stack.length) {
    const pid = stack.pop();
    if (out.has(pid) || pid === rootPid) continue;
    out.add(pid);
    for (const c of children.get(pid) || []) stack.push(c);
  }
  return out;
}

// ---- Task terminals ----

/** Status of every terminal started from a task: { slotKey, sessionId, alive, running, process, pids }. */
export function taskRunStatus(termManager, table = null) {
  const runs = [];
  if (!termManager?.slots) return runs;
  for (const [slotKey, sessionId] of termManager.slots) {
    if (!String(slotKey).startsWith(TASK_SLOT_PREFIX)) continue;
    const session = termManager.sessions?.get(sessionId);
    if (!session || session.kind !== 'local') continue;
    let fg = '';
    try {
      fg = session.alive ? termManager.foregroundProcess(session) : '';
    } catch {
      fg = session.processTitle || '';
    }
    const pids = session.alive && table ? [...descendantsOf(table, session.pty?.pid)] : [];
    const inferredFg =
      !fg && pids.length > 0 && table
        ? pids.map((p) => table.get(p)?.comm || '').find((c) => c && !isShellProcess(c)) ||
          table.get(pids[0])?.comm ||
          ''
        : '';
    const effectiveFg = fg || inferredFg;
    const running = Boolean(session.alive) && (!isShellProcess(effectiveFg) || (!fg && pids.length > 0));
    runs.push({
      slotKey,
      sessionId,
      alive: Boolean(session.alive),
      running,
      process: running ? effectiveFg : '',
      pids,
    });
  }
  return runs;
}

function isTaskSession(termManager, sessionId) {
  for (const [slotKey, sid] of termManager?.slots || []) {
    if (sid === sessionId && String(slotKey).startsWith(TASK_SLOT_PREFIX)) return true;
  }
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Stops what a task terminal is running: Ctrl+C first (lets dev servers clean up), then SIGTERM to the
 * terminal's child processes if they are still there after a few seconds. The terminal itself stays open.
 * Only terminals started from a task can be stopped here.
 */
export async function stopTaskRun(termManager, sessionId, { graceMs = 3000, readTable = readProcessTable } = {}) {
  const session = termManager?.sessions?.get(sessionId);
  if (!session || session.kind !== 'local') throw new Error('Task terminal not found.');
  if (!isTaskSession(termManager, sessionId)) throw new Error('Only terminals started from a task can be stopped here.');
  if (!session.alive) return { stopped: true, sessionId, forced: false };
  const busy = async () => {
    try {
      const fg = termManager.foregroundProcess(session);
      if (fg) return !isShellProcess(fg);
      if (!session.pty?.pid) return false;
      const table = await readTable();
      return descendantsOf(table, session.pty.pid).size > 0;
    } catch {
      return false;
    }
  };
  termManager.writeSession(sessionId, '\x03');
  const until = Date.now() + graceMs;
  while (Date.now() < until) {
    await sleep(200);
    if (!session.alive || !(await busy())) return { stopped: true, sessionId, forced: false };
  }
  const table = await readTable();
  const pids = [...descendantsOf(table, session.pty?.pid)].filter((p) => p !== process.pid);
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already gone
    }
  }
  await sleep(500);
  return { stopped: !(await busy()), sessionId, forced: true, signalled: pids.length };
}

const TASK_KEYS = new Set(['r', 'R']);

/** Sends a single-key command to a running task (Flutter: r = hot reload, R = hot restart). */
export function sendTaskKey(termManager, sessionId, key) {
  if (!TASK_KEYS.has(key)) throw new Error('Unsupported key.');
  const session = termManager?.sessions?.get(sessionId);
  if (!session || session.kind !== 'local' || !session.alive) throw new Error('Task terminal not found.');
  if (!isTaskSession(termManager, sessionId)) throw new Error('Only terminals started from a task accept this.');
  termManager.writeSession(sessionId, key);
  return { sent: true, sessionId, key };
}

// ---- Ports that belong to the project ----

function insideAny(path, roots) {
  if (!path) return false;
  const p = resolve(path);
  return roots.some((r) => p === r || p.startsWith(r.endsWith(sep) ? r : r + sep));
}

/** Working directory of each pid (Linux: /proc, macOS: one lsof call). Missing pids are simply absent. */
export async function readProcessCwds(pids) {
  const list = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0).slice(0, 200);
  const out = new Map();
  if (!list.length || process.platform === 'win32') return out;
  if (process.platform === 'linux') {
    for (const pid of list) {
      try {
        out.set(pid, readlinkSync(`/proc/${pid}/cwd`));
      } catch {
        // Not ours or gone
      }
    }
    return out;
  }
  try {
    const { stdout } = await execFileAsync('lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', list.join(',')], {
      timeout: PS_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    parseLsofCwd(stdout, out);
  } catch (err) {
    // lsof exits 1 when some pids are not readable but still prints the rest
    if (err?.stdout) parseLsofCwd(err.stdout, out);
  }
  return out;
}

export function parseLsofCwd(stdout, out = new Map()) {
  let pid = 0;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (line.startsWith('p')) pid = Number(line.slice(1)) || 0;
    else if (line.startsWith('n') && pid) out.set(pid, line.slice(1));
  }
  return out;
}

/** Host ports a Docker container publishes ("0.0.0.0:5432->5432/tcp, :::8080->80/tcp" → [5432, 8080]). */
export function publishedHostPorts(portsText) {
  const out = new Set();
  for (const m of String(portsText || '').matchAll(/:(\d+)->/g)) out.add(Number(m[1]));
  return [...out];
}

/**
 * Marks each port with scope 'project' or 'other' (and taskSlot when a task terminal owns it).
 * A port belongs to the project when its process runs under a Sidekick terminal of this project, its
 * working directory is inside a workspace, or a Compose container of this project publishes it.
 */
export async function classifyPorts(ports, { workspaces = [], termManager = null, table = null, containers = [], readCwds = readProcessCwds } = {}) {
  const roots = (Array.isArray(workspaces) ? workspaces : [workspaces]).filter(Boolean).map((w) => resolve(w));
  const list = Array.isArray(ports) ? ports : [];
  if (!roots.length) return list.map((p) => ({ ...p, scope: 'other' }));

  const owner = new Map(); // pid -> slotKey ('' for a non-task terminal of the project)
  if (table && termManager?.sessions) {
    const slotOf = new Map();
    for (const [slotKey, sid] of termManager.slots || []) {
      if (String(slotKey).startsWith(TASK_SLOT_PREFIX)) slotOf.set(sid, slotKey);
    }
    for (const s of termManager.sessions.values()) {
      if (s.kind !== 'local' || !s.alive) continue;
      const slotKey = slotOf.get(s.id) || '';
      const ofProject = Boolean(slotKey) || insideAny(s.cwd, roots) || (s.projectRoots || []).some((r) => insideAny(r, roots));
      if (!ofProject) continue;
      for (const pid of descendantsOf(table, s.pty?.pid)) owner.set(pid, slotKey);
    }
  }

  const dockerPorts = new Set();
  for (const c of containers || []) {
    if (c.composeDir && insideAny(c.composeDir, roots)) for (const hp of publishedHostPorts(c.ports)) dockerPorts.add(hp);
  }

  const unknown = list.filter((p) => p.pid > 0 && !p.isSelf && !owner.has(p.pid)).map((p) => p.pid);
  const cwds = unknown.length ? await readCwds(unknown) : new Map();

  return list.map((p) => {
    if (owner.has(p.pid)) return { ...p, scope: 'project', taskSlot: owner.get(p.pid) || undefined };
    if (dockerPorts.has(p.port)) return { ...p, scope: 'project', docker: true };
    if (insideAny(cwds.get(p.pid), roots)) return { ...p, scope: 'project' };
    return { ...p, scope: 'other' };
  });
}

// ---- Pinned tasks (per project) ----

const MAX_PINS = 40;

export class TaskPinStore {
  constructor(dataDir) {
    this.file = dataDir ? join(dataDir, 'task-pins.json') : '';
    this.cache = null;
  }

  _load() {
    if (this.cache) return this.cache;
    let data = {};
    try {
      if (this.file && existsSync(this.file)) data = JSON.parse(readFileSync(this.file, 'utf-8')) || {};
    } catch {
      data = {};
    }
    this.cache = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    return this.cache;
  }

  get(workspace) {
    if (!workspace) return [];
    const list = this._load()[resolve(workspace)];
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  }

  getMany(workspaces = []) {
    const out = {};
    for (const ws of workspaces || []) if (ws) out[resolve(ws)] = this.get(ws);
    return out;
  }

  set(workspace, ids) {
    if (!workspace) throw new Error('Workspace is required.');
    const clean = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || '').slice(0, 300)).filter(Boolean))].slice(0, MAX_PINS);
    // Re-read before writing so another conversation's pins for a different project are kept
    this.cache = null;
    const data = this._load();
    const key = resolve(workspace);
    if (clean.length) data[key] = clean;
    else delete data[key];
    if (this.file) {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(data, null, 2));
      renameSync(tmp, this.file);
    }
    return clean;
  }
}
