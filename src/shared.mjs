import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

/** Canonical real path that expands Windows 8.3 short names with realpathSync fallback. */
export function realPath(targetPath) {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(targetPath) : realpathSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'EACCES') throw err;
    return realpathSync(targetPath);
  }
}

export const DEFAULT_DATA_DIR = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'sidekick');
export const MACOS_STANDARD_PATH =
  '/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin';

export function ensureStandardPath(env = process.env, { platform = process.platform } = {}) {
  const home = homedir();
  const nodeDir = process.execPath ? dirname(process.execPath) : '';
  const pathSep = platform === 'win32' ? ';' : delimiter;
  let extra;
  if (platform === 'win32') {
    const sysRoot = env.SystemRoot || 'C:\\Windows';
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const localApp = env.LOCALAPPDATA || '';
    extra = [
      nodeDir,
      `${sysRoot}\\System32\\OpenSSH`,
      `${pf}\\Docker\\Docker\\resources\\bin`,
      localApp ? `${localApp}\\mise\\shims` : '',
    ].filter(Boolean);
  } else if (platform === 'darwin') {
    extra = [
      nodeDir,
      ...MACOS_STANDARD_PATH.split(':'),
      '/Applications/Docker.app/Contents/Resources/bin',
      home ? join(home, '.local', 'share', 'mise', 'shims') : '',
      home ? join(home, '.local', 'bin') : '',
    ].filter(Boolean);
  } else {
    extra = [
      nodeDir,
      '/usr/local/bin',
      '/usr/local/sbin',
      home ? join(home, '.local', 'share', 'mise', 'shims') : '',
      home ? join(home, '.local', 'bin') : '',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].filter(Boolean);
  }
  const current = String(env.PATH || '')
    .split(pathSep)
    .filter(Boolean);
  const seen = new Set();
  const merged = [];
  for (const dir of [nodeDir, ...current, ...extra]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    merged.push(dir);
  }
  env.PATH = merged.join(pathSep);
  return env.PATH;
}

ensureStandardPath();

export function shQuote(val) {
  const s = String(val ?? '');
  if (s.includes('\0')) throw new Error('Invalid null byte in shell argument.');
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function isBinaryBuffer(buf, length = buf.length) {
  const len = Math.min(length, buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** Formats a git failure with a short toast summary and full command/stdout/stderr in err.detail. */
export function buildGitError({ stdout = '', stderr = '', args = [], message = '', fallback = 'Git command failed', takeLast = false } = {}) {
  const errText = typeof stderr === 'string' ? stderr.trim() : '';
  const outText = typeof stdout === 'string' ? stdout.trim() : '';
  const primary = errText || outText || String(message || '').trim();
  const lines = primary
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const summary = (takeLast ? lines.slice(-3) : lines.slice(0, 4)).join(' ') || fallback;
  const err = new Error(summary);
  const cmd =
    Array.isArray(args) && args.length
      ? `$ git ${args
          .map((a) => {
            const s = String(a);
            if (s.length > 80 || s.includes('\n')) return JSON.stringify(`${s.split('\n')[0].slice(0, 77)}…`);
            return /[\s"'\\]/.test(s) ? JSON.stringify(s) : s;
          })
          .join(' ')}`
      : '';
  const body = [outText, errText].filter(Boolean).join('\n\n');
  const detail = [cmd, body].filter(Boolean).join('\n\n').trim();
  if (detail && detail !== summary) {
    err.detail = detail.length > 64000 ? `${detail.slice(0, 64000)}\n… (truncated)` : detail;
  }
  return err;
}

const SECURITY = '/usr/bin/security';
export const SAFE_KEYCHAIN_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;
let linuxSecretToolAvailable = null;

// SIDEKICK_SECRET_STORE=memory keeps secrets in this process only (used by the test suite so
// `npm test` never touches the real Keychain / libsecret / DPAPI and runs the same on every OS).
const memorySecrets = new Map();
function useMemorySecretStore() {
  return process.env.SIDEKICK_SECRET_STORE === 'memory';
}

function isValidKeychainId(s) {
  return SAFE_KEYCHAIN_ID_RE.test(s) && !String(s).includes('..');
}

function hasLinuxSecretTool() {
  if (linuxSecretToolAvailable === null) {
    const res = spawnSync('secret-tool', ['--version'], { stdio: 'ignore', timeout: 2000 });
    linuxSecretToolAvailable = !res.error;
  }
  return linuxSecretToolAvailable;
}

function winSecretFile(service, account) {
  const base = process.env.LOCALAPPDATA || join(homedir(), '.gemini', 'antigravity');
  return join(base, 'Sidekick', 'secrets', `${service}__${account}.dpapi`);
}

// shortcut: Linux uses libsecret (secret-tool) and Windows uses PowerShell DPAPI files; upgrade to native credential bindings if zero-subprocess latency is needed.
export function isKeychainAvailable(platform = process.platform) {
  if (useMemorySecretStore()) return true;
  if (platform === 'darwin' || platform === 'win32') return true;
  if (platform === 'linux') return hasLinuxSecretTool();
  return false;
}

export function setKeychainSecret(service, account, secret, { throwOnUnsupported = false } = {}) {
  if (!isValidKeychainId(service) || !isValidKeychainId(account)) {
    throw new Error('Invalid identifier for Keychain.');
  }
  const value = String(secret);
  if (!value) return;

  if (useMemorySecretStore()) {
    memorySecrets.set(`${service}\u0000${account}`, value);
    return;
  }

  if (process.platform === 'darwin') {
    const hex = Buffer.from(value, 'utf-8').toString('hex');
    if (!hex) return;
    const cmd = `add-generic-password -U -s ${service} -a ${account} -X ${hex}\n`;
    execFileSync(SECURITY, ['-i'], {
      input: cmd,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 5000,
    });
    return;
  }

  if (process.platform === 'linux') {
    if (!hasLinuxSecretTool()) {
      if (throwOnUnsupported) {
        throw new Error('Secret storage on Linux requires secret-tool (install libsecret-tools).');
      }
      return;
    }
    execFileSync(
      'secret-tool',
      ['store', `--label=Sidekick ${service}`, 'service', service, 'account', account],
      { input: value, stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000 },
    );
    return;
  }

  if (process.platform === 'win32') {
    const file = winSecretFile(service, account);
    mkdirSync(dirname(file), { recursive: true });
    // Read plaintext from stdin so secrets never appear in process arguments
    const ps =
      '$s=[Console]::In.ReadToEnd(); ConvertTo-SecureString $s -AsPlainText -Force | ConvertFrom-SecureString';
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      input: value,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 8000,
    });
    if (res.status !== 0 || !res.stdout?.trim()) {
      throw new Error(`Windows DPAPI secret encryption failed: ${res.stderr?.trim() || 'unknown error'}`);
    }
    writeFileSync(file, res.stdout.trim(), { encoding: 'utf-8', mode: 0o600 });
    return;
  }

  if (throwOnUnsupported) {
    throw new Error(`Keychain password storage is not supported on ${process.platform}.`);
  }
}

export function getKeychainSecret(service, account) {
  if (!isValidKeychainId(service) || !isValidKeychainId(account)) return null;
  if (useMemorySecretStore()) return memorySecrets.get(`${service}\u0000${account}`) ?? null;

  if (process.platform === 'darwin') {
    // Use -g so macOS security unambiguously tags hex-encoded non-ASCII/multiline secrets with 0x
    const res = spawnSync(SECURITY, ['find-generic-password', '-s', service, '-a', account, '-g'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 5000,
    });
    if (res.status !== 0 || typeof res.stderr !== 'string') return null;
    const hexMatch = res.stderr.match(/^password:\s+0x([0-9A-Fa-f]+)/m);
    if (hexMatch) {
      return Buffer.from(hexMatch[1], 'hex').toString('utf-8');
    }
    const strMatch = res.stderr.match(/^password:\s+"(.*)"/m);
    if (strMatch) {
      return strMatch[1].replace(/\\([\\"])/g, '$1');
    }
    return null;
  }

  if (process.platform === 'linux') {
    if (!hasLinuxSecretTool()) return null;
    const res = spawnSync('secret-tool', ['lookup', 'service', service, 'account', account], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return res.status === 0 && typeof res.stdout === 'string' && res.stdout.length > 0
      ? res.stdout
      : null;
  }

  if (process.platform === 'win32') {
    const file = winSecretFile(service, account);
    if (!existsSync(file)) return null;
    try {
      const cipher = readFileSync(file, 'utf-8').trim();
      if (!cipher) return null;
      const ps =
        '$c=[Console]::In.ReadToEnd().Trim(); $sec=ConvertTo-SecureString $c; [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))';
      const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        input: cipher,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 8000,
      });
      return res.status === 0 && typeof res.stdout === 'string'
        ? res.stdout.replace(/\r?\n$/, '')
        : null;
    } catch {
      return null;
    }
  }

  return null;
}

export function deleteKeychainSecret(service, account) {
  if (!isValidKeychainId(service) || !isValidKeychainId(account)) return;
  if (useMemorySecretStore()) {
    memorySecrets.delete(`${service}\u0000${account}`);
    return;
  }

  if (process.platform === 'darwin') {
    try {
      execFileSync(SECURITY, ['delete-generic-password', '-s', service, '-a', account], {
        stdio: 'ignore',
        timeout: 5000,
      });
    } catch {
      // Entry may not exist
    }
    return;
  }

  if (process.platform === 'linux') {
    if (!hasLinuxSecretTool()) return;
    try {
      execFileSync('secret-tool', ['clear', 'service', service, 'account', account], {
        stdio: 'ignore',
        timeout: 5000,
      });
    } catch {
      // Entry may not exist
    }
    return;
  }

  if (process.platform === 'win32') {
    try {
      unlinkSync(winSecretFile(service, account));
    } catch {
      // Entry may not exist
    }
  }
}

export function writeJsonAtomic(filePath, data, { mode = 0o600, dirMode } = {}) {
  mkdirSync(dirname(filePath), dirMode ? { recursive: true, mode: dirMode } : { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode });
  renameSync(tmp, filePath);
  if (mode) {
    try {
      chmodSync(filePath, mode);
    } catch {
      // Ignore chmod error on non-POSIX fs
    }
  }
}

export function parseDotEnv(text) {
  const out = {};
  const lines = String(text || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = withoutExport.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      const hashIdx = val.search(/\s+#/);
      if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
    }
    out[key] = val;
  }

  for (const k of Object.keys(out)) {
    if (out[k].includes('${')) {
      out[k] = out[k].replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, ref) =>
        Object.prototype.hasOwnProperty.call(out, ref) ? out[ref] : '',
      );
    }
  }
  return out;
}

export function findOnPath(
  bin,
  { env = process.env, platform = process.platform, existsFn = existsSync } = {},
) {
  const pathSep = platform === 'win32' ? ';' : delimiter;
  const joinPath = platform === 'win32' ? (a, b) => `${a.replace(/[\\/]+$/, '')}\\${b}` : join;
  const exts =
    platform === 'win32'
      ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
      : [''];
  for (const dir of String(env.PATH || '').split(pathSep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate =
        platform === 'win32' && ext && !bin.toLowerCase().endsWith(ext.toLowerCase())
          ? joinPath(dir, `${bin}${ext}`)
          : joinPath(dir, bin);
      if (existsFn(candidate)) return candidate;
    }
  }
  return null;
}

export function friendlyCliError(err, bin, installHint) {
  if (err?.code === 'ENOENT') {
    return new Error(`${bin} is not installed or not on PATH. ${installHint}`.trim());
  }
  return err instanceof Error ? err : new Error(String(err));
}

export function checkPlatformDependencies({
  platform = process.platform,
  env = process.env,
  hasBuiltinSqlite = false,
  existsFn = existsSync,
} = {}) {
  const has = (bin) => Boolean(findOnPath(bin, { env, platform, existsFn }));
  const deps = [
    {
      id: 'git',
      feature: 'Source Control',
      required: true,
      available: has('git'),
      message: 'Install Git and ensure git is on PATH.',
    },
    {
      id: 'sqlite',
      feature: 'SQLite Database Monitor',
      required: false,
      available:
        Boolean(hasBuiltinSqlite) ||
        (platform !== 'win32' && existsFn('/usr/bin/sqlite3')) ||
        has('sqlite3'),
      message: 'SQLite requires Node.js 22.5+ (node:sqlite) or sqlite3 CLI on PATH.',
    },
    {
      id: 'docker',
      feature: 'Docker Monitor',
      required: false,
      available: has('docker'),
      message: 'Install Docker and ensure docker is on PATH.',
    },
  ];
  if (platform === 'linux') {
    deps.push(
      {
        id: 'secret-tool',
        feature: 'Saved SSH Passwords',
        required: false,
        available: has('secret-tool'),
        message: 'Install libsecret-tools (secret-tool) to save SSH passwords.',
      },
      {
        id: 'zenity',
        feature: 'Native Folder Picker',
        required: false,
        available: has('zenity'),
        message: 'Install zenity for native Linux folder picker dialogs.',
      },
      {
        id: 'xdg-open',
        feature: 'Open / Reveal Files',
        required: false,
        available: has('xdg-open'),
        message: 'Install xdg-utils (xdg-open) to open or reveal files.',
      },
      {
        id: 'ports',
        feature: 'Listening Ports',
        required: false,
        available: has('ss') || has('lsof'),
        message: 'Install iproute2 (ss) or lsof to inspect listening ports.',
      },
    );
  }
  return deps;
}

