import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { realPath as realpathSync } from './shared.mjs';

export const CLI_EXIT = Object.freeze({
  OK: 0,
  ERROR: 1,
  UNAVAILABLE: 2,
});

export function resolveIpcDir({ ipcDir = '', env = process.env, home = homedir() } = {}) {
  const custom = ipcDir || env.SIDEKICK_IPC_DIR || '';
  return custom ? resolve(custom) : join(home, '.sidekick', 'ipc');
}

function normalizeWsPath(dirPath) {
  if (!dirPath) return '';
  try {
    return realpathSync(resolve(String(dirPath)));
  } catch {
    return resolve(String(dirPath)).replace(/[\\/]+$/, '') || String(dirPath);
  }
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isSecureUserPath(targetPath, { platform = process.platform, getuid = process.getuid } = {}) {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) return false;
    if (platform !== 'win32') {
      if (typeof getuid === 'function' && st.uid !== getuid()) return false;
      if ((st.mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function writeIpcEndpoint(
  { pid = process.pid, port, token, dataDir = '', workspaces = [], startedAt = Date.now() },
  { ipcDir = '', env = process.env, home = homedir(), platform = process.platform } = {},
) {
  if (!port || !token) throw new Error('IPC port and token are required.');
  const dir = resolveIpcDir({ ipcDir, env, home });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort permission hardening
    }
  }
  const filePath = join(dir, `${pid}.json`);
  const tmpPath = join(dir, `.${pid}.${process.hrtime.bigint()}.tmp`);
  const payload = JSON.stringify({
    pid,
    port,
    token,
    dataDir: dataDir ? String(dataDir) : '',
    workspaces: [...new Set((Array.isArray(workspaces) ? workspaces : []).map(normalizeWsPath).filter(Boolean))],
    startedAt,
  });
  writeFileSync(tmpPath, `${payload}\n`, { encoding: 'utf-8', mode: 0o600 });
  if (platform !== 'win32') {
    chmodSync(tmpPath, 0o600);
  }
  renameSync(tmpPath, filePath);
  if (platform !== 'win32') {
    chmodSync(filePath, 0o600);
  }
  return filePath;
}

export function removeIpcEndpoint({ pid = process.pid, ipcDir = '', env = process.env, home = homedir() } = {}) {
  const dir = resolveIpcDir({ ipcDir, env, home });
  const filePath = join(dir, `${pid}.json`);
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Ignore cleanup errors on exit
  }
}

export function readIpcEndpoints({
  ipcDir = '',
  env = process.env,
  home = homedir(),
  platform = process.platform,
  getuid = process.getuid,
  checkPid = isPidAlive,
} = {}) {
  const dir = resolveIpcDir({ ipcDir, env, home });
  if (!existsSync(dir)) return [];
  if (!isSecureUserPath(dir, { platform, getuid })) return [];

  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const out = [];
  for (const name of entries) {
    if (!/^\d+\.json$/.test(name)) continue;
    const filePath = join(dir, name);
    if (!isSecureUserPath(filePath, { platform, getuid })) continue;
    let parsed;
    try {
      const st = statSync(filePath);
      if (!st.isFile()) continue;
      parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    } catch {
      continue;
    }
    const pid = Number(parsed?.pid);
    const port = Number(parsed?.port);
    const token = typeof parsed?.token === 'string' ? parsed.token : '';
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || port > 65535 || !token) {
      continue;
    }
    if (!checkPid(pid)) {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // Ignore stale cleanup failure
      }
      continue;
    }
    out.push({
      filePath,
      pid,
      port,
      token,
      dataDir: typeof parsed.dataDir === 'string' ? parsed.dataDir : '',
      workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces.map(normalizeWsPath).filter(Boolean) : [],
      startedAt: Number(parsed.startedAt) || 0,
    });
  }

  return out.sort((a, b) => b.startedAt - a.startedAt);
}

function workspaceMatchScore(endpoint, workspacePath) {
  if (!workspacePath) return 0;
  const target = normalizeWsPath(workspacePath);
  if (!target) return 0;
  for (const ws of endpoint.workspaces || []) {
    if (ws === target) return 2;
    if (target.startsWith(`${ws}${sep}`) || ws.startsWith(`${target}${sep}`)) return 1;
  }
  return 0;
}

export function postIpcJson(endpoint, payload, { timeoutMs = 10000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf-8');
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: endpoint.port,
        path: '/cli/terminal',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          Authorization: `Bearer ${endpoint.token}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch {
            json = null;
          }
          resolvePromise({ status: res.statusCode || 500, body: json, raw });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('IPC request timed out'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export class SidekickUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SidekickUnavailableError';
    this.exitCode = CLI_EXIT.UNAVAILABLE;
  }
}

export async function sendCliIpcRequest(
  payload,
  { ipcDir = '', env = process.env, home = homedir(), workspace = '', timeoutMs = 10000 } = {},
) {
  const endpoints = readIpcEndpoints({ ipcDir, env, home });
  if (endpoints.length === 0) {
    throw new SidekickUnavailableError(
      'Sidekick is not running (no active IPC endpoint found). Open Sidekick in Antigravity Desktop (/sk) first.',
    );
  }

  const ordered = [...endpoints].sort((a, b) => {
    const scoreDiff = workspaceMatchScore(b, workspace) - workspaceMatchScore(a, workspace);
    return scoreDiff !== 0 ? scoreDiff : b.startedAt - a.startedAt;
  });

  let lastConnErr = null;
  for (const ep of ordered) {
    let res;
    try {
      res = await postIpcJson(ep, payload, { timeoutMs });
    } catch (err) {
      lastConnErr = err;
      if (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET' || err?.code === 'ENOTFOUND') {
        if (!isPidAlive(ep.pid)) {
          try {
            rmSync(ep.filePath, { force: true });
          } catch {
            // Ignore cleanup failure
          }
        }
        continue;
      }
      throw new SidekickUnavailableError(`Failed to communicate with Sidekick IPC: ${err?.message || err}`);
    }

    if (res.status === 401) {
      lastConnErr = new Error('Sidekick IPC rejected authentication token.');
      continue;
    }
    if (!res.body || typeof res.body !== 'object') {
      throw new Error(`Invalid response from Sidekick IPC (HTTP ${res.status}): ${res.raw?.slice(0, 200) || ''}`);
    }
    if (res.status >= 400 || res.body.ok === false) {
      const err = new Error(res.body.error || `Sidekick CLI request failed (HTTP ${res.status}).`);
      err.exitCode = CLI_EXIT.ERROR;
      err.status = res.status;
      throw err;
    }
    return res.body;
  }

  throw new SidekickUnavailableError(
    `Sidekick is not reachable (${lastConnErr?.message || 'no active server responded'}). Open Sidekick in Antigravity Desktop (/sk) and try again.`,
  );
}
