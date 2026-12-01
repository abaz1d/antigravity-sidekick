import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { friendlyCliError } from './shared.mjs';

const execFileAsync = promisify(execFile);
const CMD_TIMEOUT_MS = 6000;
const SAFE_DOCKER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SAFE_TASK_ARG_RE = /^[a-zA-Z0-9_:.][a-zA-Z0-9_:./-]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function formatShellTaskArg(name, platform = process.platform) {
  if (SAFE_TASK_ARG_RE.test(name)) return name;
  if (platform === 'win32') {
    // PowerShell single-quoted string escapes ' as ''
    return `'${name.replace(/'/g, "''")}'`;
  }
  return `'${name.replace(/'/g, "'\\''")}'`;
}

function stripTomlComment(rawLine) {
  let quote = null;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return rawLine.slice(0, i).trim();
    }
  }
  return rawLine.trim();
}

// ---- Workspace Task / Script Parsers ----

export function detectPackageManager(workspaceRoot) {
  if (existsSync(join(workspaceRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(workspaceRoot, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(workspaceRoot, 'bun.lockb')) || existsSync(join(workspaceRoot, 'bun.lock'))) {
    return 'bun';
  }
  return 'npm';
}

export function parsePackageScripts(rawJson, pm = 'npm') {
  let pkg;
  try {
    pkg = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!pkg || typeof pkg.scripts !== 'object' || !pkg.scripts) return [];
  const tasks = [];
  for (const [rawName, script] of Object.entries(pkg.scripts)) {
    const name = rawName.trim();
    if (typeof script !== 'string' || !name || name.startsWith('-') || CONTROL_CHAR_RE.test(name)) continue;
    const safeArg = formatShellTaskArg(name);
    const cmd = pm === 'yarn' ? `yarn ${safeArg}` : `${pm} run ${safeArg}`;
    tasks.push({
      id: `pkg:${name}`,
      source: 'package.json',
      name,
      command: cmd,
      detail: script.trim(),
    });
  }
  return tasks;
}

export function parseMakefileTargets(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const seen = new Set();
  const tasks = [];
  for (const line of lines) {
    if (!line || line.startsWith('\t') || line.startsWith(' ') || line.startsWith('#')) continue;
    const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._-]*)\s*:(?!=)/);
    if (!m) continue;
    const target = m[1];
    if (target.startsWith('.') || seen.has(target)) continue;
    seen.add(target);
    tasks.push({
      id: `make:${target}`,
      source: 'Makefile',
      name: target,
      command: `make ${target}`,
      detail: line.slice(m[0].length).trim(),
    });
  }
  return tasks;
}

export function parseMiseTasks(rawToml) {
  const lines = String(rawToml || '').split(/\r?\n/);
  const tasks = [];
  const seen = new Set();
  let inTasksTable = false;
  let currentSubTask = null;

  for (const raw of lines) {
    const line = stripTomlComment(raw);
    if (!line) continue;

    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) {
      const name = section[1].trim();
      if (name === 'tasks') {
        inTasksTable = true;
        currentSubTask = null;
      } else if (name.startsWith('tasks.')) {
        inTasksTable = false;
        const taskName = name.slice('tasks.'.length).replace(/^["']|["']$/g, '').trim();
        currentSubTask = taskName && !taskName.startsWith('-') && !CONTROL_CHAR_RE.test(taskName) ? taskName : null;
        if (currentSubTask && !seen.has(currentSubTask)) {
          seen.add(currentSubTask);
          tasks.push({
            id: `mise:${currentSubTask}`,
            source: 'mise.toml',
            name: currentSubTask,
            command: `mise run ${formatShellTaskArg(currentSubTask)}`,
            detail: '',
          });
        }
      } else {
        inTasksTable = false;
        currentSubTask = null;
      }
      continue;
    }

    if (currentSubTask) {
      const kv = line.match(/^(run|description)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/);
      if (kv) {
        const val = (kv[2] ?? kv[3] ?? '').replace(/\\"/g, '"').trim();
        const entry = tasks.find((t) => t.id === `mise:${currentSubTask}`);
        if (entry && (!entry.detail || kv[1] === 'run')) {
          entry.detail = val;
        }
      }
    } else if (inTasksTable) {
      const kv = line.match(/^([a-zA-Z0-9_.-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']+)')/);
      const val = (kv?.[2] ?? kv?.[3] ?? '').replace(/\\"/g, '"').trim();
      if (kv && val && !kv[1].startsWith('-') && !seen.has(kv[1])) {
        seen.add(kv[1]);
        tasks.push({
          id: `mise:${kv[1]}`,
          source: 'mise.toml',
          name: kv[1],
          command: `mise run ${formatShellTaskArg(kv[1])}`,
          detail: val,
        });
      }
    }
  }
  return tasks;
}

export function parsePyprojectTasks(rawToml, runner = '') {
  const lines = String(rawToml || '').split(/\r?\n/);
  const tasks = [];
  const seen = new Set();
  let sectionName = '';

  for (const raw of lines) {
    const line = stripTomlComment(raw);
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      sectionName = sec[1].trim();
      continue;
    }
    const isScriptSec = sectionName === 'project.scripts' || sectionName === 'tool.poetry.scripts';
    const isPoeSec = sectionName === 'tool.poe.tasks';
    if (!isScriptSec && !isPoeSec) continue;

    const kv = line.match(/^([a-zA-Z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const name = kv[1].trim();
    const val = kv[2].trim().replace(/^["']|["']$/g, '');
    if (!name || name.startsWith('-') || CONTROL_CHAR_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    const arg = formatShellTaskArg(name);
    const command = isPoeSec
      ? runner
        ? `${runner} poe ${arg}`
        : `poe ${arg}`
      : runner
        ? `${runner} ${arg}`
        : arg;
    tasks.push({
      id: `py:${name}`,
      source: 'pyproject.toml',
      name,
      command,
      detail: val,
    });
  }
  return tasks;
}

export function parseCargoTasks(rawToml) {
  const text = String(rawToml || '');
  const hasPkg = /^\s*\[package\]/m.test(text);
  const hasWs = /^\s*\[workspace\]/m.test(text);
  if (!hasPkg && !hasWs) return [];
  const list = [
    { name: 'build', command: 'cargo build', detail: 'Compile crate(s)' },
    { name: 'test', command: 'cargo test', detail: 'Run Cargo tests' },
    { name: 'check', command: 'cargo check', detail: 'Type-check without codegen' },
    { name: 'clippy', command: 'cargo clippy', detail: 'Run Clippy lints' },
  ];
  if (hasPkg || /^\s*\[\[bin\]\]/m.test(text)) {
    list.unshift({ name: 'run', command: 'cargo run', detail: 'Build and run binary' });
  }
  return list.map((t) => ({ id: `cargo:${t.name}`, source: 'Cargo.toml', ...t }));
}

export function parseJustfileTargets(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const seen = new Set();
  const tasks = [];
  for (const line of lines) {
    if (!line || /^\s/.test(line) || line.startsWith('#') || line.startsWith('@')) continue;
    if (/^[a-zA-Z0-9_-]+\s*:=/.test(line)) continue;
    const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9_-]*)(?:\s+[^:]*)?:(?!=)/);
    if (!m) continue;
    const target = m[1];
    if (seen.has(target)) continue;
    seen.add(target);
    tasks.push({
      id: `just:${target}`,
      source: 'Justfile',
      name: target,
      command: `just ${formatShellTaskArg(target)}`,
      detail: line.slice(m[0].length).trim(),
    });
  }
  return tasks;
}

export function parseTaskfileTargets(rawYaml) {
  const lines = String(rawYaml || '').split(/\r?\n/);
  const seen = new Set();
  const tasks = [];
  let inTasks = false;
  let indent = -1;
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    if (!inTasks) {
      if (/^tasks:\s*(?:#.*)?$/.test(raw.trim())) inTasks = true;
      continue;
    }
    const leading = raw.match(/^(\s*)/)[1].length;
    if (leading === 0) {
      inTasks = false;
      continue;
    }
    if (indent === -1) indent = leading;
    if (leading !== indent) continue;
    const m = raw.trim().match(/^([a-zA-Z0-9][a-zA-Z0-9_:-]*)\s*:\s*(?:#.*)?$/);
    if (!m) continue;
    const name = m[1];
    if (seen.has(name)) continue;
    seen.add(name);
    tasks.push({
      id: `task:${name}`,
      source: 'Taskfile.yml',
      name,
      command: `task ${formatShellTaskArg(name)}`,
      detail: '',
    });
  }
  return tasks;
}

export function parseComposerScripts(rawJson) {
  let pkg;
  try {
    pkg = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!pkg || typeof pkg.scripts !== 'object' || !pkg.scripts) return [];
  const tasks = [];
  for (const [rawName, script] of Object.entries(pkg.scripts)) {
    const name = rawName.trim();
    if (!name || name.startsWith('-') || CONTROL_CHAR_RE.test(name)) continue;
    const detail = Array.isArray(script) ? script.join(' && ') : typeof script === 'string' ? script.trim() : '';
    if (!detail) continue;
    tasks.push({
      id: `composer:${name}`,
      source: 'composer.json',
      name,
      command: `composer run-script ${formatShellTaskArg(name)}`,
      detail,
    });
  }
  return tasks;
}

export function listComposeFiles(workspaces = []) {
  const list = Array.isArray(workspaces) ? workspaces : [workspaces];
  const files = [];
  for (const wsRaw of list) {
    if (!wsRaw || !existsSync(wsRaw)) continue;
    let ws;
    try {
      if (!statSync(wsRaw).isDirectory()) continue;
      ws = resolve(wsRaw);
    } catch {
      continue;
    }
    const workspaceName = basename(ws) || ws;
    for (const relPath of ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']) {
      const full = join(ws, relPath);
      if (!existsSync(full)) continue;
      try {
        if (!statSync(full).isFile()) continue;
      } catch {
        continue;
      }
      files.push({
        id: `${ws}::${relPath}`,
        workspace: ws,
        workspaceName,
        relPath,
        file: full,
      });
    }
  }
  return { files };
}

export function listWorkspaceTasks(workspaces = []) {
  const list = Array.isArray(workspaces) ? workspaces : [workspaces];
  const groups = [];
  for (const wsRaw of list) {
    if (!wsRaw || !existsSync(wsRaw)) continue;
    let ws;
    try {
      if (!statSync(wsRaw).isDirectory()) continue;
      ws = resolve(wsRaw);
    } catch {
      continue;
    }

    const tasks = [];
    const pkgPath = join(ws, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pm = detectPackageManager(ws);
        tasks.push(...parsePackageScripts(readFileSync(pkgPath, 'utf-8'), pm));
      } catch {
        // Ignore unreadable package.json
      }
    }

    for (const mf of ['Makefile', 'makefile']) {
      const mfPath = join(ws, mf);
      if (existsSync(mfPath)) {
        try {
          tasks.push(...parseMakefileTargets(readFileSync(mfPath, 'utf-8')));
        } catch {
          // Ignore unreadable Makefile
        }
        break;
      }
    }

    for (const mt of ['mise.toml', '.mise.toml']) {
      const mtPath = join(ws, mt);
      if (existsSync(mtPath)) {
        try {
          tasks.push(...parseMiseTasks(readFileSync(mtPath, 'utf-8')));
        } catch {
          // Ignore unreadable mise.toml
        }
        break;
      }
    }

    const pyPath = join(ws, 'pyproject.toml');
    if (existsSync(pyPath)) {
      try {
        const runner = existsSync(join(ws, 'uv.lock'))
          ? 'uv run'
          : existsSync(join(ws, 'poetry.lock'))
            ? 'poetry run'
            : '';
        tasks.push(...parsePyprojectTasks(readFileSync(pyPath, 'utf-8'), runner));
      } catch {
        // Ignore unreadable pyproject.toml
      }
    }

    const cargoPath = join(ws, 'Cargo.toml');
    if (existsSync(cargoPath)) {
      try {
        tasks.push(...parseCargoTasks(readFileSync(cargoPath, 'utf-8')));
      } catch {
        // Ignore unreadable Cargo.toml
      }
    }

    for (const jf of ['Justfile', 'justfile']) {
      const jfPath = join(ws, jf);
      if (existsSync(jfPath)) {
        try {
          tasks.push(...parseJustfileTargets(readFileSync(jfPath, 'utf-8')));
        } catch {
          // Ignore unreadable Justfile
        }
        break;
      }
    }

    for (const tf of ['Taskfile.yml', 'Taskfile.yaml']) {
      const tfPath = join(ws, tf);
      if (existsSync(tfPath)) {
        try {
          tasks.push(...parseTaskfileTargets(readFileSync(tfPath, 'utf-8')));
        } catch {
          // Ignore unreadable Taskfile
        }
        break;
      }
    }

    const composerPath = join(ws, 'composer.json');
    if (existsSync(composerPath)) {
      try {
        tasks.push(...parseComposerScripts(readFileSync(composerPath, 'utf-8')));
      } catch {
        // Ignore unreadable composer.json
      }
    }

    groups.push({
      workspace: ws,
      workspaceName: basename(ws) || ws,
      tasks,
    });
  }
  return { groups };
}

// ---- Listening TCP Ports (lsof) ----

export function parseLsofOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).filter(Boolean);
  const seen = new Set();
  const ports = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('COMMAND ')) continue;
    // lsof columns: COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
    const parts = line.split(/\s+/);
    if (parts.length < 9) continue;
    const command = parts[0].replace(/\\x20/g, ' ');
    const pid = Number.parseInt(parts[1], 10);
    const user = parts[2];
    const nameField = parts.slice(8).join(' ');
    const match = nameField.match(/^(.+):(\d+)\s+\(LISTEN\)$/);
    if (!match || !Number.isInteger(pid) || pid <= 0) continue;
    const address = match[1];
    const port = Number.parseInt(match[2], 10);
    const key = `${pid}:${port}:${address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ports.push({
      pid,
      port,
      address,
      command,
      user,
      isSelf: pid === process.pid,
      url: `http://localhost:${port}`,
    });
  }
  ports.sort((a, b) => a.port - b.port || a.pid - b.pid);
  return ports;
}

export function parseSsOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).filter(Boolean);
  const seen = new Set();
  const ports = [];
  for (const rawLine of lines) {
    // ss -H -ltnp: LISTEN 0 128 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=1234,fd=20))
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 4 || parts[0] !== 'LISTEN') continue;
    const local = parts[3];
    const lastColon = local.lastIndexOf(':');
    if (lastColon <= 0) continue;
    const address = local.slice(0, lastColon);
    const port = Number.parseInt(local.slice(lastColon + 1), 10);
    if (!Number.isInteger(port) || port <= 0) continue;
    const procMatch = rawLine.match(/users:\(\("([^"]+)",pid=(\d+)/);
    const command = procMatch ? procMatch[1] : 'unknown';
    const pid = procMatch ? Number.parseInt(procMatch[2], 10) : 0;
    const key = `${pid}:${port}:${address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ports.push({
      pid,
      port,
      address,
      command,
      user: '',
      isSelf: pid > 0 && pid === process.pid,
      url: `http://localhost:${port}`,
    });
  }
  ports.sort((a, b) => a.port - b.port || a.pid - b.pid);
  return ports;
}

export function parseNetstatOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).filter(Boolean);
  const seen = new Set();
  const ports = [];
  for (const rawLine of lines) {
    // Windows netstat -ano -p TCP: TCP 0.0.0.0:3000 0.0.0.0:0 LISTENING 1234
    const parts = rawLine.trim().split(/\s+/);
    if (parts.length < 5 || parts[0].toUpperCase() !== 'TCP' || parts[3].toUpperCase() !== 'LISTENING') continue;
    const local = parts[1];
    const lastColon = local.lastIndexOf(':');
    if (lastColon <= 0) continue;
    const address = local.slice(0, lastColon);
    const port = Number.parseInt(local.slice(lastColon + 1), 10);
    const pid = Number.parseInt(parts[4], 10);
    if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(pid) || pid <= 0) continue;
    const key = `${pid}:${port}:${address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ports.push({
      pid,
      port,
      address,
      command: `pid:${pid}`,
      user: '',
      isSelf: pid === process.pid,
      url: `http://localhost:${port}`,
    });
  }
  ports.sort((a, b) => a.port - b.port || a.pid - b.pid);
  return ports;
}

export async function listListeningPorts() {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('netstat.exe', ['-ano', '-p', 'TCP'], {
        timeout: CMD_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      });
      return { available: true, ports: parseNetstatOutput(stdout), error: null };
    } catch (err) {
      return {
        available: false,
        ports: [],
        error:
          err?.code === 'ENOENT'
            ? 'netstat.exe is not available on PATH.'
            : err?.stderr?.trim() || err?.message || 'Failed to inspect listening ports with netstat.',
      };
    }
  }

  if (process.platform === 'linux') {
    try {
      const { stdout } = await execFileAsync('ss', ['-H', '-ltnp'], {
        timeout: CMD_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      });
      return { available: true, ports: parseSsOutput(stdout), error: null };
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return {
          available: false,
          ports: [],
          error: err?.stderr?.trim() || err?.message || 'Failed to inspect listening ports.',
        };
      }
      // Fall through to lsof if ss is not installed
    }
  }

  try {
    const { stdout } = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], {
      timeout: CMD_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { available: true, ports: parseLsofOutput(stdout), error: null };
  } catch (err) {
    // lsof exits with code 1 when there are zero listening sockets
    if (err?.code === 1 && !err?.stderr) {
      return { available: true, ports: [], error: null };
    }
    if (err?.code === 'ENOENT') {
      const hint =
        process.platform === 'linux'
          ? 'Install iproute2 (ss) or lsof to inspect listening ports.'
          : 'lsof command not found on this system.';
      return { available: false, ports: [], error: hint };
    }
    return { available: false, ports: [], error: err?.stderr?.trim() || err?.message || 'Failed to inspect listening ports.' };
  }
}

export function killPortProcess(pid, signal = 'SIGTERM') {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 1) {
    throw new Error('Invalid PID.');
  }
  if (num === process.pid) {
    throw new Error('Refusing to terminate Sidekick server process.');
  }
  const safeSignal = signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(num, safeSignal);
  } catch (err) {
    if (err?.code === 'ESRCH') {
      throw new Error(`Process ${num} is no longer running.`);
    }
    if (err?.code === 'EPERM') {
      throw new Error(`Permission denied terminating PID ${num}.`);
    }
    throw new Error(err?.message || `Failed to terminate PID ${num}.`);
  }
  return { killed: true, pid: num, signal: safeSignal };
}

// ---- Docker Containers ----

export function parseDockerPsOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const containers = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      const state = String(obj.State || '').toLowerCase();
      containers.push({
        id: String(obj.ID || ''),
        name: String(obj.Names || '').replace(/^\//, ''),
        image: String(obj.Image || ''),
        status: String(obj.Status || ''),
        state: state || (String(obj.Status || '').startsWith('Up') ? 'running' : 'exited'),
        running: state === 'running' || String(obj.Status || '').startsWith('Up'),
        ports: String(obj.Ports || ''),
      });
    } catch {
      // Skip malformed line
    }
  }
  containers.sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name));
  return containers;
}

export async function listDockerContainers() {
  try {
    const { stdout } = await execFileAsync('docker', ['ps', '-a', '--format', '{{json .}}'], {
      timeout: CMD_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { available: true, containers: parseDockerPsOutput(stdout), error: null };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { available: false, containers: [], error: 'Docker CLI is not installed.' };
    }
    const msg = String(err?.stderr || err?.message || '').trim();
    const daemonDown = /cannot connect to the docker daemon|is the docker daemon running|connection refused/i.test(msg);
    return {
      available: false,
      containers: [],
      error: daemonDown ? 'Docker daemon is not running. Start Docker Desktop or Colima to monitor containers.' : msg || 'Unable to query Docker.',
    };
  }
}

export async function dockerContainerAction(containerId, action) {
  const id = String(containerId || '').trim();
  if (!SAFE_DOCKER_ID_RE.test(id)) {
    throw new Error('Invalid Docker container ID.');
  }
  if (!['start', 'stop', 'restart'].includes(action)) {
    throw new Error('Action must be start, stop, or restart.');
  }
  try {
    await execFileAsync('docker', [action, id], { timeout: 20000 });
  } catch (err) {
    throw friendlyCliError(err, 'docker', 'Install Docker and ensure docker is on PATH.');
  }
  return { ok: true, id, action };
}

export async function getDockerLogs(containerId, tail = 100) {
  const id = String(containerId || '').trim();
  if (!SAFE_DOCKER_ID_RE.test(id)) {
    throw new Error('Invalid Docker container ID.');
  }
  const safeTail = Math.max(10, Math.min(Number(tail) || 100, 500));
  try {
    const { stdout, stderr } = await execFileAsync('docker', ['logs', '--tail', String(safeTail), id], {
      timeout: CMD_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
    });
    return { id, logs: `${stdout || ''}${stderr || ''}` };
  } catch (err) {
    throw friendlyCliError(err, 'docker', 'Install Docker and ensure docker is on PATH.');
  }
}
