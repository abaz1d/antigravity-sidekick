// Remaining AI quota (read-only).
//
// Primary source: the Antigravity CLI the user already has installed. `agy -p /usage --output-format json`
// prints the remaining share per model group (weekly and 5-hour limits) with reset times, using the user's
// own login. It starts no conversation and spends no tokens.
// Fallback for older IDE builds: the local language server's `GetUserStatus` (needs the CSRF token from the
// process list; newer builds pass it over stdin and cannot be queried).
// Nothing leaves the machine and no token is ever returned to the UI or logged. Both sources are
// undocumented, so every step degrades to a readable reason instead of throwing.
import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const PLATFORM = process.platform;
const ENDPOINT = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
const CACHE_MS = 60_000; // agy is a process spawn: quota moves slowly, so reuse the answer for a minute
const REQUEST_TIMEOUT_MS = 2500;

let cache = { at: 0, value: null };
let working = null; // { pid, port, scheme, token } of the last successful probe

function run(cmd, args, timeout = 3000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

// ---- discovery ------------------------------------------------------------------------------
/** Antigravity's language servers from `ps -ax -o pid=,command=` text. */
export function parseLanguageServers(psText) {
  const out = [];
  for (const line of String(psText).split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const cmd = m[2];
    if (!/language[_-]server/i.test(cmd) || !/antigravity/i.test(cmd)) continue;
    const token = /--csrf_token[ =](\S+)/.exec(cmd)?.[1];
    if (!token) continue;
    const extPort = Number(/--extension_server_port[ =](\d+)/.exec(cmd)?.[1]) || 0;
    out.push({ pid: Number(m[1]), token, extPort });
  }
  return out;
}

/**
 * True when an Antigravity language server is running but offers no CSRF token on its command line
 * (newer versions read it from stdin), so local quota cannot be queried. Scheduler helpers
 * (`language_server multicall schedule …`) are not servers and are ignored.
 */
export function hasTokenlessLanguageServer(psText) {
  return String(psText)
    .split('\n')
    .some((line) => {
      const cmd = /^\s*\d+\s+(.*)$/.exec(line)?.[1] || '';
      return /language[_-]server/i.test(cmd) && /antigravity/i.test(cmd) && !/\bmulticall\b/.test(cmd) && /--app_data_dir|--standalone/.test(cmd) && !/--csrf_token/.test(cmd);
    });
}

export function parseListeningPorts(text) {
  const ports = new Set();
  for (const m of String(text).matchAll(/(?:127\.0\.0\.1|\[::1\]|\*|0\.0\.0\.0|localhost|\[::\]):(\d+)/g)) ports.add(Number(m[1]));
  return [...ports];
}

async function listPorts(pid) {
  let out = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(pid)]);
  if (!out && PLATFORM === 'linux') out = (await run('ss', ['-ltnpH'])).split('\n').filter((l) => l.includes(`pid=${pid},`)).join('\n');
  return parseListeningPorts(out);
}

// ---- request --------------------------------------------------------------------------------
function post(scheme, port, token) {
  const body = JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } });
  const lib = scheme === 'https' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        host: '127.0.0.1',
        port,
        path: ENDPOINT,
        method: 'POST',
        timeout: REQUEST_TIMEOUT_MS,
        // The local language server uses a self-signed certificate; this request only ever targets 127.0.0.1.
        ...(scheme === 'https' ? { rejectUnauthorized: false } : {}),
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Connect-Protocol-Version': '1',
          'X-Codeium-Csrf-Token': token,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

// ---- parsing --------------------------------------------------------------------------------
// Exact identity keys only: planName / displayName / label stay visible, they are what we need to see.
const SECRET_KEY = /^(name|email|id|api_?key|user_?id|team_?id|account_?id|project_?id)$|token|secret|password|cookie/i;

/** Structure + numbers of a response with identifying strings removed, for diagnosing unknown formats. */
export function redactShape(v, key = '', depth = 0) {
  if (SECRET_KEY.test(key)) return '<redacted>';
  if (depth > 8) return '…';
  if (Array.isArray(v)) return v.slice(0, 6).map((x) => redactShape(x, key, depth + 1));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).slice(0, 60).map(([k, x]) => [k, redactShape(x, k, depth + 1)]));
  if (typeof v === 'string') return v.length <= 48 && !v.includes('@') ? v : `str(${v.length})`;
  return v;
}

function modelLabel(obj) {
  const alias = obj.modelOrAlias;
  const fromAlias = typeof alias === 'string' ? alias : alias?.model || alias?.alias;
  const label = obj.label || obj.displayName || obj.modelDisplayName || fromAlias || obj.model;
  return typeof label === 'string' && label.trim() ? label.trim() : '';
}

function collectQuotaModels(node, out, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 10) return;
  if (Array.isArray(node)) {
    for (const x of node) collectQuotaModels(x, out, depth + 1);
    return;
  }
  const q = node.quotaInfo;
  if (q && typeof q === 'object') {
    const resetAt = Date.parse(q.resetTime);
    let remaining = Number(q.remainingFraction);
    // The server omits the fraction when it is exactly 0 (protobuf default) but still sends a reset time.
    if (!Number.isFinite(remaining) && Number.isFinite(resetAt)) remaining = 0;
    if (Number.isFinite(remaining)) {
      out.push({ label: modelLabel(node) || 'Model', remaining: Math.max(0, Math.min(1, remaining)), resetAt: Number.isFinite(resetAt) ? resetAt : null });
    }
  }
  for (const [k, v] of Object.entries(node)) if (k !== 'quotaInfo') collectQuotaModels(v, out, depth + 1);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** GetUserStatus JSON → { plan, credits, models[] } or null when nothing quota-like is in it. */
export function parseUserStatus(json) {
  const models = [];
  collectQuotaModels(json, models);
  const seen = new Set();
  const unique = models.filter((m) => {
    const k = `${m.label}|${m.resetAt}|${m.remaining}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const status = json?.userStatus || json || {};
  const plan = status.planStatus?.planInfo?.planName || status.planStatus?.planInfo?.teamsTier || status.userTier?.name || '';
  const credit = (avail, monthly) => (num(avail) === null ? null : { available: num(avail), monthly: num(monthly) });
  const credits = {
    prompt: credit(status.planStatus?.availablePromptCredits, status.planStatus?.planInfo?.monthlyPromptCredits),
    flow: credit(status.planStatus?.availableFlowCredits, status.planStatus?.planInfo?.monthlyFlowCredits),
  };
  if (!unique.length && !credits.prompt && !credits.flow) return null;
  return { plan: typeof plan === 'string' ? plan : '', credits, models: unique };
}

// ---- agy CLI --------------------------------------------------------------------------------
const WINDOW_LABEL = { weekly: 'Weekly', '5h': '5 hours', daily: 'Daily', monthly: 'Monthly' };
const AGY_TIMEOUT_MS = 30_000;
let agyPathCache = { at: 0, path: null };

const clamp01 = (n) => Math.max(0, Math.min(1, n));
const firstWord = (name) => String(name || '').trim().split(/\s+/)[0] || '';

async function findAgy() {
  if (Date.now() - agyPathCache.at < 60_000) return agyPathCache.path;
  const isWin = PLATFORM === 'win32';
  const names = isWin ? ['agy.cmd', 'agy.exe', 'agy'] : ['agy'];
  const pathDirs = String(process.env.PATH || '').split(delimiter).filter(Boolean);
  const candidates = [
    process.env.SIDEKICK_AGY,
    ...pathDirs.flatMap((d) => names.map((n) => join(d, n))),
    ...names.map((n) => join(homedir(), '.local', 'bin', n)),
    ...(isWin ? [] : ['/opt/homebrew/bin/agy', '/usr/local/bin/agy']),
  ].filter(Boolean);
  let found = null;
  for (const c of candidates) {
    try {
      await access(c, isWin ? fsConstants.F_OK : fsConstants.X_OK);
      found = c;
      break;
    } catch {
      // next candidate
    }
  }
  agyPathCache = { at: Date.now(), path: found };
  return found;
}

function runAgy(agyPath) {
  return new Promise((resolve, reject) => {
    const useCmd = PLATFORM === 'win32' && /\.(?:cmd|bat)$/i.test(agyPath);
    const cmd = useCmd ? process.env.ComSpec || 'cmd.exe' : agyPath;
    const args = useCmd
      ? ['/d', '/c', agyPath, '-p', '/usage', '--output-format', 'json']
      : ['-p', '/usage', '--output-format', 'json'];
    // stdin is closed up front so the CLI can never wait for input
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('timeout'));
    }, AGY_TIMEOUT_MS);
    child.stdout.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) child.kill('SIGKILL');
      else chunks.push(c);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
  });
}

function agyBucket(b) {
  const resetAt = Date.parse(b?.reset_time);
  const disabled = Boolean(b?.disabled);
  return {
    id: String(b?.id || ''),
    label: WINDOW_LABEL[b?.window] || String(b?.name || b?.id || 'Limit'),
    title: String(b?.name || '').trim() || WINDOW_LABEL[b?.window] || String(b?.id || 'Limit'),
    description: String(b?.description || '').trim(),
    window: String(b?.window || ''),
    disabled,
    remaining: !disabled && typeof b?.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction) ? clamp01(b.remaining_fraction) : null,
    resetAt: Number.isFinite(resetAt) ? resetAt : null,
  };
}

/** Fallback: the human-readable table in `response` (group \t limit \t NN%|disabled \t reset). */
function parseUsageTable(text) {
  const groups = new Map();
  for (const line of String(text).split('\n')) {
    const [group, name, value, reset] = line.split('\t');
    if (!group || !name || value === undefined) continue;
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(value.trim());
    const resetAt = Date.parse(reset);
    const g = groups.get(group) || { name: group, description: '', models: '', buckets: [] };
    g.buckets.push({
      id: '',
      label: /five hour|5.?h/i.test(name) ? '5 hours' : /week/i.test(name) ? 'Weekly' : name,
      title: name.trim(),
      description: '',
      window: /five hour|5.?h/i.test(name) ? '5h' : /week/i.test(name) ? 'weekly' : '',
      disabled: !pct,
      remaining: pct ? clamp01(Number(pct[1]) / 100) : null,
      resetAt: Number.isFinite(resetAt) ? resetAt : null,
    });
    groups.set(group, g);
  }
  return [...groups.values()];
}

/** `agy -p /usage --output-format json` → groups[] or null. */
export function parseAgyUsage(json) {
  const raw = json?.command?.data?.groups;
  let groups = [];
  if (Array.isArray(raw)) {
    groups = raw
      .map((g) => ({
        name: String(g?.name || '').trim(),
        description: String(g?.description || '').trim(),
        models: /Models within this group:\s*(.+)$/.exec(String(g?.description || ''))?.[1]?.trim() || '',
        buckets: Array.isArray(g?.buckets) ? g.buckets.map(agyBucket) : [],
      }))
      .filter((g) => g.name && g.buckets.length);
  }
  if (!groups.length && typeof json?.response === 'string') groups = parseUsageTable(json.response);
  return groups.length ? groups : null;
}

/** Adds each group's lowest remaining share and a short name; picks the group closest to its limit. */
export function finalizeGroups(groups) {
  let lowest = null;
  const out = groups.map((g) => {
    const known = g.buckets.filter((b) => b.remaining !== null);
    const remaining = known.length ? Math.min(...known.map((b) => b.remaining)) : null;
    const withShort = { ...g, short: firstWord(g.name), remaining };
    if (remaining !== null && (!lowest || remaining < lowest.remaining)) lowest = { name: g.name, short: withShort.short, remaining };
    return withShort;
  });
  return { groups: out, lowest };
}

/** Language-server models → one flat group, so the UI has a single shape to render. */
function groupsFromModels(models) {
  return [{ name: 'Models', description: '', models: '', buckets: models.map((m) => ({ id: '', label: m.label, title: m.label, description: '', window: '', disabled: false, remaining: m.remaining, resetAt: m.resetAt })) }];
}

// ---- snapshot -------------------------------------------------------------------------------
async function fetchStatus(servers, deps) {
  const candidates = [];
  if (working && servers.some((s) => s.pid === working.pid)) candidates.push(working);
  for (const s of servers) {
    const ports = await deps.listPorts(s.pid);
    for (const port of [...ports, ...(s.extPort ? [s.extPort, s.extPort + 1] : [])]) {
      for (const scheme of ['https', 'http']) candidates.push({ pid: s.pid, port, scheme, token: s.token });
    }
  }
  const tried = new Set();
  for (const c of candidates) {
    const key = `${c.pid}:${c.scheme}:${c.port}`;
    if (tried.has(key)) continue;
    tried.add(key);
    try {
      const json = await deps.post(c.scheme, c.port, c.token);
      working = c;
      return { json, source: { pid: c.pid, port: c.port, scheme: c.scheme } };
    } catch {
      // try the next port / scheme
    }
  }
  working = null;
  return { json: null };
}

async function fromLanguageServer(d) {
  if (PLATFORM === 'win32' && !d.ps) return { ok: false, reason: 'unsupported' };
  const psText = await d.ps();
  const servers = parseLanguageServers(psText);
  if (!servers.length) return { ok: false, reason: hasTokenlessLanguageServer(psText) ? 'token_unavailable' : 'not_running' };
  const res = await fetchStatus(servers, d);
  if (!res.json) return { ok: false, reason: 'unreachable' };
  const parsed = parseUserStatus(res.json);
  if (!parsed) return { ok: false, reason: 'unrecognized', shape: redactShape(res.json) };
  const { groups, lowest } = finalizeGroups(groupsFromModels(parsed.models));
  return { ok: true, source: 'language_server', plan: parsed.plan, credits: parsed.credits, groups, lowest: parsed.models.length ? { ...lowest, short: firstWord(parsed.models.reduce((a, b) => (b.remaining < a.remaining ? b : a)).label) } : null, fetchedAt: Date.now() };
}

/**
 * → { ok:true, source:'agy'|'language_server', plan, credits, groups:[{name, short, models, remaining, buckets:[{label, window, remaining|null, resetAt|null}]}], lowest:{name, short, remaining}|null, fetchedAt }
 *   | { ok:false, reason: 'unsupported' | 'not_running' | 'token_unavailable' | 'unreachable' | 'unrecognized' | 'cli_failed', shape? }
 */
export async function quotaSnapshot({ force = false, deps = {} } = {}) {
  if (!force && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;
  const d = { ps: () => run('ps', ['-ax', '-o', 'pid=,command=']), listPorts, post, findAgy, runAgy, ...deps };
  let value = null;

  const agyPath = await d.findAgy();
  let agyFailure = null;
  if (agyPath) {
    try {
      const json = await d.runAgy(agyPath);
      const groups = parseAgyUsage(json);
      if (groups) {
        const fin = finalizeGroups(groups);
        const description = typeof json?.command?.data?.description === 'string' ? json.command.data.description.trim() : '';
        value = { ok: true, source: 'agy', plan: '', description, credits: { prompt: null, flow: null }, groups: fin.groups, lowest: fin.lowest, fetchedAt: Date.now() };
      } else {
        agyFailure = { ok: false, reason: 'unrecognized', shape: redactShape(json) };
      }
    } catch {
      agyFailure = { ok: false, reason: 'cli_failed' };
    }
  }
  if (!value) {
    const ls = await fromLanguageServer(d);
    // Prefer the CLI's explanation when it exists: that is the source we expected to work.
    value = ls.ok ? ls : agyFailure || ls;
  }
  cache = { at: Date.now(), value };
  return value;
}

export function resetQuotaForTests() {
  cache = { at: 0, value: null };
  working = null;
  agyPathCache = { at: 0, path: null };
}
