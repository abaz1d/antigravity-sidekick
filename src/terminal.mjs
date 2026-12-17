import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findOnPath, isKeychainAvailable, realPath as realpathSync } from './shared.mjs';
import { expandTilde, filterSshOptions, hostOptionArgs, KEYCHAIN_SERVICE, validateHostFields } from './ssh_hosts.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
export const ASKPASS_PATH = join(__dirname, 'askpass.mjs');
export const ASKPASS_WIN_PATH = join(__dirname, 'askpass.cmd');

function normalizeProjectKey(dirPath) {
  if (!dirPath) return '';
  try {
    return realpathSync(resolve(String(dirPath)));
  } catch {
    return resolve(String(dirPath)).replace(/[\\/]+$/, '') || String(dirPath);
  }
}

export function extractOsc7Cwd(data) {
  if (typeof data !== 'string' || !data.includes('\x1b]7;')) return null;
  const re = /\x1b\]7;file:\/\/[^/\x07\x1b]*([^\x07\x1b]+)(?:\x07|\x1b\\)/g;
  let last = null;
  let m;
  while ((m = re.exec(data)) !== null) last = m[1];
  if (!last) return null;
  try {
    let decoded = decodeURIComponent(last).replace(/^\/([A-Za-z]:)(?=$|[/\\])/, '$1');
    decoded = /^[A-Za-z]:/.test(decoded) ? resolve(decoded) : decoded.replace(/\/+$/, '') || '/';
    return existsSync(decoded) && statSync(decoded).isDirectory() ? decoded : null;
  } catch {
    return null;
  }
}

function normalizeProjectRoots(roots, fallbackRoot = '') {
  const list = Array.isArray(roots) ? roots : roots ? [roots] : [];
  const out = [];
  const seen = new Set();
  for (const r of [...list, fallbackRoot]) {
    const norm = normalizeProjectKey(r);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function computeContainerKey(normRoots) {
  if (!Array.isArray(normRoots) || normRoots.length < 2) return null;
  const home = normalizeProjectKey(homedir());
  const firstParent = dirname(normRoots[0]);
  if (!firstParent || firstParent === '/' || firstParent === home || /^[A-Za-z]:[/\\]?$/.test(firstParent)) return null;
  return normRoots.every((r) => dirname(r) === firstParent) ? firstParent : null;
}

function isTopLevelUserDir(dirPath) {
  const norm = normalizeProjectKey(dirPath);
  const home = normalizeProjectKey(homedir());
  if (!norm || norm === '/' || norm === home || /^[A-Za-z]:[/\\]?$/.test(norm)) return true;
  const blocked = new Set([
    normalizeProjectKey(join(home, 'Documents')),
    normalizeProjectKey(join(home, 'Desktop')),
    normalizeProjectKey(join(home, 'Downloads')),
  ]);
  return blocked.has(norm);
}

/**
 * Resolves the default cwd for Integrated Terminal:
 * - If Antigravity project settings has 1 folder (configuredRoots.length === 1) containing all active workspaces,
 *   always use that single outer parent folder.
 * - If project settings explicitly has >1 folders (configuredRoots.length > 1), keep workspaces[0].
 * - If workspaces are nested (one is ancestor of all others), use the outermost ancestor.
 * - If workspaces were auto-inferred as sibling subfolders under one container (no explicit multi-folder setting),
 *   use their common parent folder (unless it is a generic top-level user dir).
 */
export function resolveTerminalDefaultCwd({
  workspaces = [],
  configuredRoots = [],
  workspaceSource = '',
} = {}) {
  const normWs = normalizeProjectRoots(workspaces);
  if (normWs.length === 0) return '';

  const normConfigured = normalizeProjectRoots(configuredRoots);
  if (normConfigured.length > 1) {
    return normWs[0];
  }

  if (normConfigured.length === 1) {
    const singleRoot = normConfigured[0];
    if (
      !isTopLevelUserDir(singleRoot) &&
      normWs.every((w) => w === singleRoot || w.startsWith(`${singleRoot}${sep}`))
    ) {
      return singleRoot;
    }
  }

  const outermost = normWs.find((cand) =>
    normWs.every((w) => w === cand || w.startsWith(`${cand}${sep}`)),
  );
  if (outermost) return outermost;

  if (normConfigured.length === 0 && workspaceSource === 'inferred' && normWs.length >= 2) {
    const container = computeContainerKey(normWs);
    if (container && !isTopLevelUserDir(container)) {
      return container;
    }
  }

  return normWs[0];
}

function sessionMatchesRoots(session, targetRoots, targetContainer) {
  if (!session || session.kind !== 'local' || !session.alive) return false;
  const sessRoots = normalizeProjectRoots(session.projectRoots, session.projectKey || session.cwd);
  for (const sr of sessRoots) {
    for (const tr of targetRoots) {
      if (sr === tr) {
        return true;
      }
    }
  }
  return Boolean(targetContainer && session.containerKey && session.containerKey === targetContainer);
}

/** Single-quotes a value for the shell-like word splitting mosh applies to --ssh. */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function safeLogName(label) {
  return String(label || 'session').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'session';
}

export function resolveSshBinary(platform = process.platform, env = process.env, existsFn = existsSync) {
  if (platform === 'win32') {
    const winSsh = `${env.SystemRoot || 'C:\\Windows'}\\System32\\OpenSSH\\ssh.exe`;
    return existsFn(winSsh) ? winSsh : 'ssh.exe';
  }
  return existsFn('/usr/bin/ssh') ? '/usr/bin/ssh' : 'ssh';
}

export function resolveDefaultShell(platform = process.platform, env = process.env, existsFn = existsSync) {
  if (platform === 'win32') {
    const pwsh = `${env.ProgramFiles || 'C:\\Program Files'}\\PowerShell\\7\\pwsh.exe`;
    if (existsFn(pwsh)) return { command: pwsh, args: [] };
    const winPs = `${env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    if (existsFn(winPs)) return { command: winPs, args: [] };
    return { command: env.COMSPEC || 'cmd.exe', args: [] };
  }
  for (const candidate of [env.SHELL, '/bin/zsh', '/bin/bash', '/bin/sh']) {
    if (candidate && existsFn(candidate)) return { command: candidate, args: ['-l'] };
  }
  return { command: '/bin/sh', args: ['-l'] };
}

// ---- VS Code shell integration -------------------------------------------------------------------
// The same scripts VS Code / Antigravity IDE inject into their terminals (vendor/vscode/shell-integration):
// they mark prompt / command / output / exit code with OSC 633 so the UI can draw command decorations
// and sticky scroll. The user's own rc files still load first, exactly as in VS Code.
const SHELL_INTEGRATION_DIR = join(PROJECT_ROOT, 'vendor', 'vscode', 'shell-integration');
const ZSH_INTEGRATION_FILES = {
  '.zshrc': 'shellIntegration-rc.zsh',
  '.zprofile': 'shellIntegration-profile.zsh',
  '.zshenv': 'shellIntegration-env.zsh',
  '.zlogin': 'shellIntegration-login.zsh',
};
// Inherited from an IDE terminal these would make the scripts skip themselves
const STALE_INTEGRATION_ENV = [
  'VSCODE_SHELL_INTEGRATION',
  'VSCODE_INJECTION',
  'VSCODE_PROFILE_INITIALIZED',
  'VSCODE_LOGIN_INITIALIZED',
  'VSCODE_ZDOTDIR',
  'USER_ZDOTDIR',
  'VSCODE_NONCE',
  'ANTIGRAVITY_AGENT',
];

/**
 * How VS Code injects shell integration (terminalEnvironment.getShellIntegrationInjection), for the
 * shells Sidekick launches: zsh gets a private ZDOTDIR whose dotfiles source the user's own ones,
 * bash gets --init-file. Returns null when the shell or its arguments are not supported.
 */
export function shellIntegrationInjection(command, args = [], {
  env = process.env,
  platform = process.platform,
  scriptsDir = SHELL_INTEGRATION_DIR,
  tmpRoot = tmpdir(),
  user = safeUserName(),
  existsFn = existsSync,
} = {}) {
  if (platform === 'win32') return null;
  const shell = basename(String(command || '')).replace(/^-/, '');
  const flags = (Array.isArray(args) ? args : []).map(String);
  const known = flags.every((a) => ['-l', '--login', '-i', '-il', '-li'].includes(a));
  if (!known) return null;
  const login = flags.some((a) => a === '-l' || a === '--login' || a === '-il' || a === '-li');
  const nonce = randomUUID();
  if (shell === 'zsh') {
    const files = {};
    for (const [dot, script] of Object.entries(ZSH_INTEGRATION_FILES)) {
      const src = join(scriptsDir, script);
      if (!existsFn(src)) return null;
      files[dot] = src;
    }
    const zdotdir = join(tmpRoot, `${user}-sidekick-zsh`);
    return {
      args: [login ? '-il' : '-i'],
      env: {
        ZDOTDIR: zdotdir,
        USER_ZDOTDIR: env.ZDOTDIR || env.HOME || homedir(),
        VSCODE_INJECTION: '1',
        VSCODE_NONCE: nonce,
      },
      zdotdir,
      files,
    };
  }
  if (shell === 'bash') {
    const src = join(scriptsDir, 'shellIntegration-bash.sh');
    if (!existsFn(src)) return null;
    return {
      args: ['--init-file', src],
      env: { VSCODE_INJECTION: '1', VSCODE_NONCE: nonce, ...(login ? { VSCODE_SHELL_LOGIN: '1' } : {}) },
      zdotdir: null,
      files: {},
    };
  }
  return null;
}

function safeUserName() {
  try {
    return (userInfo().username || 'user').replace(/[^\w.-]/g, '_');
  } catch {
    return 'user';
  }
}

/** Writes the zsh dotfiles of an injection into its private ZDOTDIR (only when they changed). */
function materializeInjection(injection) {
  if (!injection?.zdotdir) return true;
  try {
    mkdirSync(injection.zdotdir, { recursive: true, mode: 0o700 });
    for (const [dot, src] of Object.entries(injection.files)) {
      const want = readFileSync(src, 'utf-8');
      const dest = join(injection.zdotdir, dot);
      let have = null;
      try {
        have = readFileSync(dest, 'utf-8');
      } catch {
        // not written yet
      }
      if (have !== want) writeFileSync(dest, want, { mode: 0o600 });
    }
    return true;
  } catch {
    return false;
  }
}

/** Foreground process name as VS Code shows it in the terminal tab ("zsh", "node", "vim" …). */
export function normalizeProcessTitle(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  return basename(raw).replace(/^-/, '').slice(0, 64);
}

/** Login shells and other shells Sidekick can launch as terminal profiles (like VS Code's profile list). */
export function detectShellProfiles(platform = process.platform, existsFn = existsSync, readFn = (p) => readFileSync(p, 'utf-8')) {
  if (platform === 'win32') return [];
  const seen = new Map();
  const add = (path) => {
    if (!path || !existsFn(path)) return;
    const name = basename(path);
    if (!['zsh', 'bash', 'sh', 'fish', 'nu', 'pwsh'].includes(name) || seen.has(name)) return;
    seen.set(name, path);
  };
  let listed = [];
  try {
    listed = readFn('/etc/shells')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('/'));
  } catch {
    // no /etc/shells
  }
  for (const p of ['/bin/zsh', '/bin/bash', '/bin/sh', ...listed, '/opt/homebrew/bin/fish', '/usr/local/bin/fish']) add(p);
  return [...seen.entries()].map(([name, path]) => ({ name, path }));
}

const MAX_SESSIONS = 12;
const MAX_BUFFER_BYTES = 128 * 1024;
const MAX_POLL_BYTES = 64 * 1024;

let ptyModulePromise = null;
let wsModulePromise = null;

function ensureSpawnHelperExecutable() {
  if (process.platform !== 'darwin') return;
  for (const arch of ['darwin-arm64', 'darwin-x64']) {
    const helper = join(PROJECT_ROOT, 'node_modules', 'node-pty', 'prebuilds', arch, 'spawn-helper');
    try {
      if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) {
        chmodSync(helper, 0o755);
      }
    } catch {
      // Non-fatal; node-pty will report if spawn fails
    }
  }
}

export function createScriptPtyAdapter() {
  return {
    spawn(command, args = [], options = {}) {
      const child = spawn(command, args, {
        cwd: options.cwd || homedir(),
        env: {
          ...options.env,
          COLUMNS: String(options.cols || 100),
          LINES: String(options.rows || 24),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const dataListeners = [];
      const exitListeners = [];
      const emitData = (chunk) => {
        const text = chunk.toString('utf-8');
        for (const fn of dataListeners) fn(text);
      };
      child.stdout?.on('data', emitData);
      child.stderr?.on('data', emitData);
      child.on('exit', (code) => {
        for (const fn of exitListeners) fn({ exitCode: code ?? 0 });
      });
      child.on('error', (err) => {
        emitData(`\r\n[Terminal error: ${err.message}]\r\n`);
        for (const fn of exitListeners) fn({ exitCode: 1 });
      });
      return {
        pid: child.pid,
        onData(fn) {
          dataListeners.push(fn);
        },
        onExit(fn) {
          exitListeners.push(fn);
        },
        write(data) {
          try {
            child.stdin?.write(data);
          } catch {
            // Ignore write after exit
          }
        },
        resize() {},
        kill() {
          try {
            child.kill('SIGTERM');
          } catch {
            // Already exited
          }
        },
      };
    },
  };
}

async function loadPty() {
  if (!ptyModulePromise) {
    ensureSpawnHelperExecutable();
    ptyModulePromise = import('node-pty')
      .then((m) => m.default || m)
      .catch(() => createScriptPtyAdapter());
  }
  return ptyModulePromise;
}

async function loadWs() {
  if (!wsModulePromise) {
    wsModulePromise = import('ws');
  }
  return wsModulePromise;
}

export function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function sanitizeColsRows(cols, rows) {
  const c = Math.max(20, Math.min(400, Math.floor(Number(cols) || 100)));
  const r = Math.max(5, Math.min(120, Math.floor(Number(rows) || 24)));
  return { cols: c, rows: r };
}

const ANSI_STRIP_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

const DESTRUCTIVE_COMMAND_PATTERNS = [
  { re: /(?:^|[;&|\s(])sudo\s+rm\b/i, reason: 'privileged file deletion (sudo rm)' },
  {
    re: /(?:^|[;&|\s(])rm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(?:-[a-zA-Z]*r[a-zA-Z]*\s+-[a-zA-Z]*f[a-zA-Z]*\s+|-[a-zA-Z]*f[a-zA-Z]*\s+-[a-zA-Z]*r[a-zA-Z]*\s+|-[a-zA-Z]*[rf][a-zA-Z]*\s+)*(?:\/(?:\s|$|[;&|])|~\/?(?:\s|$|[;&|])|\*(?:\s|$|[;&|])|\.\.?(?:\/|\s|$|[;&|])|\/(?:etc|usr|bin|sbin|var|System|Library|home|Users)\b)/i,
    reason: 'recursive/forced deletion of critical or broad paths (rm)',
  },
  { re: /(?:^|[;&|\s(])rm\s+-[a-zA-Z]*rf[a-zA-Z]*\b|(?:^|[;&|\s(])rm\s+-[a-zA-Z]*fr[a-zA-Z]*\b/i, reason: 'recursive forced deletion (rm -rf)' },
  { re: /(?:^|[;&|\s(])(?:mkfs(?:\.[a-z0-9]+)?|wipefs|fdisk|parted|diskutil\s+erase(?:Disk|Volume))\b/i, reason: 'disk formatting/partitioning' },
  { re: /(?:^|[;&|\s(])dd\s+[^;&|]*\bof=\/dev\//i, reason: 'raw block device write (dd)' },
  { re: />\s*\/dev\/(?:sd[a-z]|nvme\d|disk\d)/i, reason: 'redirection to block device' },
  { re: /(?:^|[;&|\s(])git\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f[a-zA-Z]*d|clean\s+-[a-zA-Z]*d[a-zA-Z]*f|push\s+(?:[^;&|]*\s)?(?:--force|-f)(?:\s|$|[;&|]))/i, reason: 'destructive git operation' },
  { re: /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE|FLUSHALL|FLUSHDB)\b/i, reason: 'destructive database statement' },
  { re: /(?:^|[;&|\s(])docker\s+(?:system\s+prune|volume\s+(?:prune|rm))\b/i, reason: 'destructive Docker cleanup' },
  { re: /(?:^|[;&|\s(])kubectl\s+delete\b/i, reason: 'Kubernetes resource deletion' },
  { re: /(?:^|[;&|\s(])(?:chmod\s+-R\s+777|chown\s+-R\s+root|kill\s+-9\s+-1|shutdown|reboot|halt|poweroff)\b/i, reason: 'destructive system command' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: 'fork bomb' },
];

export function detectDestructiveCommand(rawCommand) {
  const cmd = String(rawCommand || '').trim();
  if (!cmd) return null;
  for (const { re, reason } of DESTRUCTIVE_COMMAND_PATTERNS) {
    if (re.test(cmd)) return { risky: true, reason };
  }
  return null;
}

const SSH_ERROR_PATTERNS = [
  /operation timed out/i,
  /connection timed out/i,
  /connection refused/i,
  /no route to host/i,
  /host is down/i,
  /network is unreachable/i,
  /could not resolve hostname/i,
  /nodename nor servname provided/i,
  /permission denied/i,
  /too many authentication failures/i,
  /host key verification failed/i,
  /remote host identification has changed/i,
  /connection closed by/i,
  /connection reset by peer/i,
  /banner exchange/i,
  /kex_exchange_identification/i,
  /broken pipe/i,
];

const SSH_AUTH_PROMPT_PATTERNS = [
  /are you sure you want to continue connecting/i,
  /password:\s*$/im,
  /passphrase.*:\s*$/im,
  /verification code:\s*$/im,
  /one-time password.*:\s*$/im,
];

const SSH_INTERACTIVE_PATTERNS = [
  /welcome to /i,
  /last login:/i,
  ...SSH_AUTH_PROMPT_PATTERNS,
  /[\w.-]+@[\w.-]+[:~\/].*[$#%>]\s*$/m,
  /^\s*root@.*#\s*$/m,
];

// Tracks whether a line is half-typed. Terminal replies (focus, cursor position, device attributes) are not typing.
function noteInput(session, data) {
  const text = String(data);
  if (!text || /^\x1b\[(?:[IO]|[?>]?[\d;]*[Rc])$/.test(text)) return;
  session.lineDirty = !/[\r\n\x03\x15]$/.test(text);
}

export function stripAnsi(str) {
  return String(str || '').replace(ANSI_STRIP_RE, '');
}

export function classifySshChunk(rawData) {
  const clean = stripAnsi(rawData).replace(/\r/g, '');
  const lines = clean
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const errorLines = [];
  for (const line of lines) {
    if (SSH_ERROR_PATTERNS.some((re) => re.test(line))) {
      errorLines.push(line);
    }
  }
  const authPrompt = errorLines.length === 0 && SSH_AUTH_PROMPT_PATTERNS.some((re) => re.test(clean));
  const interactive =
    errorLines.length === 0 &&
    (SSH_INTERACTIVE_PATTERNS.some((re) => re.test(clean)) ||
      (lines.length > 0 &&
        !lines.every(
          (l) =>
            /^ssh:/i.test(l) ||
            /^warning:/i.test(l) ||
            /^trying \S+\.\.\.$/i.test(l) ||
            /^pseudo-terminal will not be allocated/i.test(l),
        )));
  const shellReady = interactive && !authPrompt;
  return { lines, errorLines, interactive, authPrompt, shellReady };
}

export class TerminalManager {
  constructor() {
    this.sessions = new Map();
    // slotKey -> sessionId: lets several Sidekick views of one project ask for "the terminal for this slot"
    // (layout restore, recovery after a restart) and get the same session instead of one each.
    this.slots = new Map();
    this.slotChain = new Map();
    this.cliChain = Promise.resolve();
    // ids closed on purpose, so other views drop their panes instead of recovering them as "lost"
    this.closedIds = new Map();
    this.upgradeHandlers = new Map();
    this.httpHandlers = new Map();
    this.ownAuthPaths = new Set();
    this.controlClients = new Set();
    this.agentEvents = [];
    this.nextAgentEventSeq = 0;
    this.httpServer = null;
    this.wss = null;
    this.wsPort = null;
    this.wsOrigin = null;
    this.wsToken = randomBytes(32).toString('hex');
    this.wsStartPromise = null;
    this.sessionLogDir = join(homedir(), '.sidekick', 'session-logs');
  }

  get maxSessions() {
    return MAX_SESSIONS;
  }

  /** Serializes CLI terminal mutations so concurrent --replace / batch / maxSessions checks never race. */
  runCliSerialized(fn) {
    const run = this.cliChain.catch(() => {}).then(fn);
    this.cliChain = run.catch(() => {});
    return run;
  }

  registerUpgradeHandler(pathname, handler) {
    this.upgradeHandlers.set(pathname, handler);
  }

  /** `ownAuth`: the handler checks its own short-lived credential instead of the session token. */
  registerHttpHandler(pathname, handler, { ownAuth = false } = {}) {
    this.httpHandlers.set(pathname, handler);
    if (ownAuth) this.ownAuthPaths.add(pathname);
    else this.ownAuthPaths.delete(pathname);
  }

  async ensureWsServer() {
    if (this.wsPort) {
      return { port: this.wsPort, origin: this.wsOrigin, token: this.wsToken };
    }
    if (this.wsStartPromise) return this.wsStartPromise;

    this.wsStartPromise = (async () => {
      const { WebSocketServer } = await loadWs();
      const httpServer = createServer((req, res) => {
        try {
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const token = url.searchParams.get('token') || '';
          if (!this.ownAuthPaths.has(url.pathname) && !safeTokenEqual(token, this.wsToken)) {
            res.writeHead(401, { 'Content-Type': 'text/plain' });
            res.end('Unauthorized');
            return;
          }
          const handler = this.httpHandlers.get(url.pathname);
          if (!handler) {
            res.writeHead(404);
            res.end();
            return;
          }
          handler(url, req, res);
        } catch {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        }
      });
      const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

      httpServer.on('upgrade', (req, socket, head) => {
        try {
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const token = url.searchParams.get('token') || '';
          const sessionId = url.searchParams.get('sessionId') || '';
          const since = Number(url.searchParams.get('since') || 0);

          if (!safeTokenEqual(token, this.wsToken)) {
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }
          const customHandler = this.upgradeHandlers.get(url.pathname);
          if (customHandler) {
            customHandler(url, wss, req, socket, head);
            return;
          }
          if (url.pathname === '/events') {
            wss.handleUpgrade(req, socket, head, (ws) => {
              this._attachControlClient(ws);
            });
            return;
          }
          const session = this.sessions.get(sessionId);
          if (!session) {
            socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }

          wss.handleUpgrade(req, socket, head, (ws) => {
            this._attachClient(session, ws, Number.isFinite(since) ? since : 0);
          });
        } catch {
          socket.destroy();
        }
      });

      await new Promise((resolveListen, rejectListen) => {
        httpServer.once('error', rejectListen);
        httpServer.listen(0, '127.0.0.1', () => {
          httpServer.off('error', rejectListen);
          resolveListen();
        });
      });

      httpServer.unref();
      const addr = httpServer.address();
      this.httpServer = httpServer;
      this.wss = wss;
      this.wsPort = typeof addr === 'object' && addr ? addr.port : null;
      this.wsOrigin = this.wsPort ? `ws://127.0.0.1:${this.wsPort}` : null;
      return { port: this.wsPort, origin: this.wsOrigin, token: this.wsToken };
    })().catch((err) => {
      this.wsStartPromise = null;
      throw err;
    });

    return this.wsStartPromise;
  }

  getWsOrigin() {
    return this.wsOrigin;
  }

  getControlWsUrl() {
    return this.wsOrigin ? `${this.wsOrigin}/events?token=${encodeURIComponent(this.wsToken)}` : null;
  }

  _attachControlClient(ws) {
    this.controlClients.add(ws);
    try {
      ws.send(
        JSON.stringify({
          type: 'agent_terminal_sync',
          events: this.listAgentEvents(),
          closedSessionIds: this.recentlyClosed(),
          approvals: this.approvalSource?.() || [],
        }),
      );
    } catch {
      // Socket closed before initial sync
    }
    ws.on('close', () => this.controlClients.delete(ws));
    ws.on('error', () => this.controlClients.delete(ws));
  }

  emitAgentEvent(event) {
    const seq = ++this.nextAgentEventSeq;
    const record = { seq, ...event, at: Date.now() };
    this.agentEvents.push(record);
    if (this.agentEvents.length > 100) this.agentEvents.shift();
    if (this.controlClients.size > 0) {
      const payload = JSON.stringify({ type: 'agent_terminal', event: record });
      for (const client of this.controlClients) {
        if (client.readyState === 1) {
          try {
            client.send(payload);
          } catch {
            // Socket closed mid-write
          }
        }
      }
    }
    return record;
  }

  broadcastControl(message) {
    const payload = JSON.stringify(message);
    for (const client of this.controlClients) {
      if (client.readyState !== 1) continue;
      try {
        client.send(payload);
      } catch {
        // Socket closed mid-write
      }
    }
  }

  /** Lets the agent read and type into one SSH tab until that tab closes. Only the UI calls this. */
  setAgentAccess(sessionId, allow) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(this.closedIds.has(sessionId) ? 'Terminal session was closed.' : 'Terminal session not found.');
    if (session.kind !== 'ssh') throw new Error('Agent access is a setting of SSH sessions only.');
    session.agentAccess = Boolean(allow);
    this.broadcastControl({ type: 'agent_access', sessionId, allow: session.agentAccess });
    return { sessionId, agentAccess: session.agentAccess };
  }

  /** Name of the program in the foreground of a local tab, read fresh from the PTY. */
  foregroundProcess(session) {
    this._checkTitle(session);
    return session.processTitle || '';
  }

  listAgentEvents(sinceSeq = 0) {
    const min = Number(sinceSeq) || 0;
    return this.agentEvents.filter((ev) => ev.seq > min);
  }

  _broadcast(session, obj) {
    if (session.clients.size === 0) return;
    const payload = JSON.stringify(obj);
    for (const client of session.clients) {
      if (client.readyState === 1) {
        try {
          client.send(payload);
        } catch {
          // Client socket closed mid-write
        }
      }
    }
  }

  _pushConnLog(session, status, text) {
    if (!text) return;
    const prev = session.connLogs[session.connLogs.length - 1];
    if (prev && prev.text === text && prev.status === status) return;
    session.connLogs.push({ status, text });
    if (session.connLogs.length > 40) session.connLogs.shift();
  }

  _broadcastSshState(session) {
    if (session.kind !== 'ssh') return;
    this._broadcast(session, {
      type: 'ssh_state',
      sshState: session.sshState,
      connLogs: session.connLogs,
      sshError: session.sshError,
    });
  }

  _attachClient(session, ws, sinceSeq) {
    session.clients.add(ws);

    // Replay unread output buffer so switching tabs or reconnecting never loses prompt/banner
    let replay = '';
    for (const chunk of session.chunks) {
      if (chunk.seq > sinceSeq) replay += chunk.data;
    }
    if (replay) {
      ws.send(JSON.stringify({ type: 'replay', data: replay, seq: session.nextSeq }));
    }
    if (session.kind === 'ssh') {
      ws.send(
        JSON.stringify({
          type: 'ssh_state',
          sshState: session.sshState,
          connLogs: session.connLogs,
          sshError: session.sshError,
        }),
      );
    }
    if (session.processTitle) {
      ws.send(JSON.stringify({ type: 'title', title: session.processTitle }));
    }
    if (!session.alive) {
      ws.send(JSON.stringify({ type: 'exit', exitCode: session.exitCode ?? 0 }));
    }
    this._startTitleWatch(session);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf-8'));
        if (msg.type === 'input' && typeof msg.data === 'string' && session.alive) {
          session.lastActivityAt = Date.now();
          noteInput(session, msg.data);
          session.pty.write(msg.data);
          this._scheduleTitleCheck(session);
        } else if (msg.type === 'resize' && session.alive) {
          const { cols, rows } = sanitizeColsRows(msg.cols, msg.rows);
          session.pty.resize(cols, rows);
        }
      } catch {
        // Ignore malformed client frame
      }
    });

    ws.on('close', () => {
      session.clients.delete(ws);
    });
    ws.on('error', () => {
      session.clients.delete(ws);
    });
  }

  _appendOutput(session, data) {
    session.lastActivityAt = Date.now();
    if (session.kind === 'local') {
      const nextCwd = extractOsc7Cwd(data);
      if (nextCwd) session.cwd = nextCwd;
    }
    const seq = ++session.nextSeq;
    const byteLen = Buffer.byteLength(data, 'utf-8');
    session.chunks.push({ seq, data, byteLen });
    session.bufferedBytes += byteLen;

    while (session.bufferedBytes > MAX_BUFFER_BYTES && session.chunks.length > 1) {
      const dropped = session.chunks.shift();
      session.bufferedBytes -= dropped.byteLen;
    }

    if (session.kind === 'ssh' && (session.sshState === 'connecting' || !session.shellReady)) {
      const { errorLines, interactive, shellReady } = classifySshChunk(data);
      let stateChanged = false;
      for (const errLine of errorLines) {
        session.sshError = errLine;
        this._pushConnLog(session, 'error', errLine);
        stateChanged = true;
      }
      if (shellReady) session.shellReady = true;
      if (session.sshState === 'connecting' && interactive) {
        session.sshState = 'connected';
        this._pushConnLog(session, 'ok', 'Connected and shell is ready.');
        stateChanged = true;
      }
      if (stateChanged) this._broadcastSshState(session);
    }

    if (session.logStream) {
      try {
        session.logStream.write(stripAnsi(data).replace(/\r(?!\n)/g, ''));
      } catch {
        // Logging must never break the terminal
      }
    }
    if (session.kind === 'local' && session.startupCommand && !session.startupSent && data.includes('\x1b]633;B')) {
      session.shellReady = true;
      if (session.startupFallbackTimer) {
        clearTimeout(session.startupFallbackTimer);
        session.startupFallbackTimer = null;
      }
      this._maybeSendStartupCommand(session, 50);
    } else {
      this._maybeSendStartupCommand(session);
    }

    this._broadcast(session, { type: 'data', data, seq });
    this._scheduleTitleCheck(session);
  }

  _maybeSendStartupCommand(session, delayMs = 400) {
    if (!session.startupCommand || session.startupSent || !session.shellReady || !session.alive) return;
    session.startupSent = true;
    if (session.startupFallbackTimer) {
      clearTimeout(session.startupFallbackTimer);
      session.startupFallbackTimer = null;
    }
    // Small delay so the prompt is drawn before the command arrives
    session.startupTimer = setTimeout(() => {
      session.startupTimer = null;
      if (!session.alive) return;
      try {
        session.pty.write(`${session.startupCommand}\r`);
      } catch {
        // Session went away
      }
    }, delayMs);
    session.startupTimer.unref?.();
  }

  // ---- Tab title = foreground process (VS Code's "${process}") ----
  _checkTitle(session) {
    if (!session.alive || session.kind !== 'local') return;
    let name = '';
    try {
      name = normalizeProcessTitle(session.pty?.process);
    } catch {
      return;
    }
    if (!name || name === session.processTitle) return;
    session.processTitle = name;
    this._broadcast(session, { type: 'title', title: name });
  }

  _scheduleTitleCheck(session) {
    if (session.kind !== 'local' || session.titleTimer || !session.alive) return;
    session.titleTimer = setTimeout(() => {
      session.titleTimer = null;
      this._checkTitle(session);
    }, 150);
    session.titleTimer.unref?.();
  }

  /** A command that prints nothing (sleep, a quiet server) still renames the tab: poll while someone watches. */
  _startTitleWatch(session) {
    if (session.kind !== 'local' || session.titlePoll || !session.alive) return;
    session.titlePoll = setInterval(() => {
      if (!session.alive || session.clients.size === 0) {
        this._stopTitleWatch(session);
        return;
      }
      this._checkTitle(session);
    }, 1000);
    session.titlePoll.unref?.();
  }

  _stopTitleWatch(session) {
    if (session.titlePoll) clearInterval(session.titlePoll);
    if (session.titleTimer) clearTimeout(session.titleTimer);
    session.titlePoll = null;
    session.titleTimer = null;
  }

  _closeLog(session) {
    if (!session.logStream) return;
    try {
      session.logStream.end();
    } catch {
      // ignore
    }
    session.logStream = null;
  }

  findLiveLocalSession(projectRoot, projectRoots = []) {
    const targetRoots = normalizeProjectRoots(projectRoots, projectRoot);
    if (!targetRoots.length) return null;
    const targetContainer = computeContainerKey(targetRoots);
    for (const session of this.sessions.values()) {
      if (sessionMatchesRoots(session, targetRoots, targetContainer)) {
        return session;
      }
    }
    return null;
  }

  /**
   * Opens (or attaches to) a terminal session. With `slotKey`, concurrent and repeated requests for the same
   * slot are serialized and resolve to one live session, even with forceNew; only an explicit user action
   * (no slotKey) creates an additional session.
   */
  async openSession(opts = {}) {
    const slotKey = opts.kind !== 'ssh' && typeof opts.slotKey === 'string' ? opts.slotKey.slice(0, 160) : '';
    if (!slotKey) return this._openSessionImpl(opts);
    const prev = this.slotChain.get(slotKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => this._openSessionImpl({ ...opts, slotKey }));
    this.slotChain.set(slotKey, run);
    try {
      return await run;
    } finally {
      if (this.slotChain.get(slotKey) === run) this.slotChain.delete(slotKey);
    }
  }

  async _openSessionImpl({
    kind = 'local',
    sessionId = '',
    slotKey = '',
    cwd,
    projectRoot = '',
    projectRoots = [],
    forceNew = false,
    attachOnly = false,
    cols = 100,
    rows = 24,
    host = null,
    title = '',
    customTitle = false,
    startupCommand = '',
    shell = '',
    shellIntegration = true,
  } = {}) {
    const slottedId = kind === 'local' && slotKey ? this.slots.get(slotKey) : null;
    const slotted = slottedId ? this.sessions.get(slottedId) : null;
    const slottedLive = slotted && slotted.kind === 'local' && slotted.alive ? slotted : null;
    // Asking for a live session by id is an attach, never a spawn, even with forceNew: a view that shows another
    // view's split pane sends both, and spawning there made every view add a PTY for the other's split.
    const idTarget = sessionId ? this.sessions.get(sessionId) : null;
    const idAttachable = Boolean(idTarget && idTarget.kind === kind);
    if (attachOnly && sessionId && !idAttachable) {
      throw new Error(this.closedIds.has(sessionId) ? 'Terminal session was closed.' : 'Terminal session not found.');
    }
    if ((kind === 'local' && (slottedLive || idAttachable || !forceNew)) || idAttachable) {
      let lookupRoot = projectRoot || '';
      if (!lookupRoot && cwd && existsSync(cwd)) {
        try {
          if (statSync(cwd).isDirectory()) lookupRoot = cwd;
        } catch {
          // Ignore stat error
        }
      }
      if (!lookupRoot && !projectRoots?.length) lookupRoot = homedir();
      const byId = sessionId ? this.sessions.get(sessionId) : null;
      const matchedById = Boolean(byId && byId.kind === kind);
      const existing = slottedLive
        ? slottedLive
        : matchedById
          ? byId
          : kind === 'local'
            ? this.findLiveLocalSession(lookupRoot, projectRoots)
            : null;
      if (existing) {
        if (!matchedById && !slottedLive) {
          // Merge any new workspace roots from this conversation into the shared project session
          const mergedRoots = normalizeProjectRoots([...(existing.projectRoots || []), ...projectRoots], lookupRoot);
          if (mergedRoots.length > (existing.projectRoots?.length || 0)) {
            existing.projectRoots = mergedRoots;
            if (!existing.containerKey) existing.containerKey = computeContainerKey(mergedRoots);
          }
        }
        const wsInfo = await this.ensureWsServer();
        const size = sanitizeColsRows(cols, rows);
        if (existing.alive) {
          try {
            existing.pty.resize(size.cols, size.rows);
          } catch {
            // Ignore resize failures on shutting down PTY
          }
        }
        return {
          sessionId: existing.id,
          title: existing.title,
          customTitle: Boolean(existing.customTitle),
          processTitle: existing.processTitle || '',
          shellIntegration: Boolean(existing.shellIntegration),
          profiles: detectShellProfiles(),
          kind: existing.kind,
          cwd: existing.cwd,
          projectRoot: existing.projectKey,
          projectRoots: existing.projectRoots || [],
          containerKey: existing.containerKey || null,
          alive: existing.alive,
          exitCode: existing.exitCode,
          reused: true,
          cursor: existing.nextSeq,
          hostId: existing.hostId || null,
          sshTarget: existing.sshTarget || '',
          protocol: existing.protocol || 'ssh',
          sshState: existing.sshState,
          connLogs: existing.connLogs,
          sshError: existing.sshError,
          wsOrigin: wsInfo.origin,
          wsUrl: `${wsInfo.origin}/?sessionId=${encodeURIComponent(existing.id)}&token=${encodeURIComponent(wsInfo.token)}`,
        };
      }
    }

    if (this.sessions.size >= MAX_SESSIONS) {
      // Auto-prune exited sessions first
      for (const [id, s] of this.sessions) {
        if (!s.alive) this.sessions.delete(id);
      }
      if (this.sessions.size >= MAX_SESSIONS) {
        throw new Error(`Maximum of ${MAX_SESSIONS} terminal sessions reached. Close an existing tab first.`);
      }
    }

    const [pty, wsInfo] = await Promise.all([loadPty(), this.ensureWsServer()]);
    const size = sanitizeColsRows(cols, rows);
    const baseEnv = {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: process.env.LANG || 'en_US.UTF-8',
    };

    let command;
    let args;
    let spawnCwd = homedir();
    let sessionTitle = title;
    const connLogs = [];
    let sshTargetHost = '';
    let sshTargetPort = 22;
    let sshTargetDisplay = '';
    let protocol = 'ssh';
    let hostSessionOpts = null;
    let integrated = false;

    if (kind === 'ssh') {
      if (!host) throw new Error('Host details are required for SSH terminal.');
      command = resolveSshBinary();
      sshTargetHost = host.hostname || host.sshAlias || '';
      sshTargetPort = Number(host.port) || 22;
      connLogs.push({
        status: 'ok',
        text: `Starting a new connection to "${sshTargetHost}" port "${sshTargetPort}"`,
      });
      connLogs.push({
        status: 'ok',
        text: `Starting address resolution of "${sshTargetHost}"`,
      });
      if (sshTargetHost && !isIP(sshTargetHost) && host.source !== 'ssh_config') {
        let dnsTimer;
        try {
          await Promise.race([
            dnsLookup(sshTargetHost),
            new Promise((_, rej) => {
              dnsTimer = setTimeout(() => rej(new Error('DNS lookup timed out')), 4000);
            }),
          ]);
          connLogs.push({ status: 'ok', text: 'Address resolution finished' });
        } catch (dnsErr) {
          connLogs.push({
            status: 'info',
            text: `Address resolution note: ${dnsErr?.message || 'deferred to ssh'}`,
          });
        } finally {
          clearTimeout(dnsTimer);
        }
      } else {
        connLogs.push({ status: 'ok', text: 'Address resolution finished' });
      }
      connLogs.push({
        status: 'info',
        text: `Connecting to "${sshTargetHost}" port "${sshTargetPort}"`,
      });

      if (host.source === 'ssh_config' && host.sshAlias && !host.sshAlias.startsWith('-')) {
        args = ['-o', 'ConnectTimeout=15', host.sshAlias];
        sessionTitle = sessionTitle || host.label || host.sshAlias;
        sshTargetDisplay = host.hostname ? `${host.hostname}:${sshTargetPort}` : host.sshAlias;
      } else {
        const clean = validateHostFields(host);
        sshTargetHost = clean.hostname;
        sshTargetPort = clean.port;
        protocol = clean.protocol;
        args = ['-o', 'ConnectTimeout=15', '-p', String(clean.port)];
        if (clean.identityFile) {
          args.push('-i', expandTilde(clean.identityFile));
        }
        if (clean.proxyJump) args.push('-J', clean.proxyJump);
        args.push(...hostOptionArgs(clean));
        for (const opt of filterSshOptions(host.sshOptions)) args.push('-o', opt);
        if (host.hasPassword && host.id && isKeychainAvailable() && (protocol === 'ssh' || protocol === 'mosh')) {
          const askpassScript = process.platform === 'win32' ? ASKPASS_WIN_PATH : ASKPASS_PATH;
          if (process.platform !== 'win32') {
            try {
              chmodSync(ASKPASS_PATH, 0o755);
            } catch {
              // Ignore chmod failures
            }
          } else {
            args.push('-o', 'KbdInteractiveAuthentication=no');
          }
          args.push('-o', 'StrictHostKeyChecking=accept-new');
          baseEnv.SSH_ASKPASS = askpassScript;
          baseEnv.SSH_ASKPASS_REQUIRE = 'force';
          baseEnv.DISPLAY = baseEnv.DISPLAY || ':0';
          baseEnv.SIDEKICK_KEYCHAIN_SERVICE = KEYCHAIN_SERVICE;
          baseEnv.SIDEKICK_KEYCHAIN_ACCOUNT = host.id;
          baseEnv.SIDEKICK_ASKPASS_HOST = clean.hostname;
          if (clean.proxyJump) baseEnv.SIDEKICK_ASKPASS_REQUIRE_HOST_MATCH = '1';
        }
        const target = clean.username ? `${clean.username}@${clean.hostname}` : clean.hostname;
        sshTargetDisplay = protocol === 'serial' ? clean.hostname : `${target}:${clean.port}`;
        args.push(target);
        sessionTitle = sessionTitle || clean.label;

        if (protocol === 'mosh') {
          const mosh = findOnPath('mosh');
          if (!mosh) throw new Error('Mosh is not installed. Install it with "brew install mosh", or switch the host to SSH.');
          // mosh runs ssh itself; hand it the same options (minus the target)
          const sshCmd = [command, ...args.slice(0, -1)].map(shellQuote).join(' ');
          command = mosh;
          args = [`--ssh=${sshCmd}`, target];
        } else if (protocol === 'telnet') {
          const telnet = findOnPath('telnet');
          if (!telnet) throw new Error('telnet is not installed. Install it with "brew install telnet".');
          command = telnet;
          args = clean.username ? ['-l', clean.username, clean.hostname, String(clean.port)] : [clean.hostname, String(clean.port)];
        } else if (protocol === 'serial') {
          const screen = findOnPath('screen');
          if (!screen) throw new Error('GNU screen is needed for serial sessions.');
          if (!existsSync(clean.hostname)) throw new Error(`Serial device ${clean.hostname} was not found. Is it plugged in?`);
          command = screen;
          args = [clean.hostname, String(clean.baudRate)];
          connLogs.push({ status: 'info', text: 'Serial session: press Ctrl-A then K to close it.' });
        }
        hostSessionOpts = clean;
      }
    } else {
      const shellCfg = resolveDefaultShell();
      command = shellCfg.command;
      args = shellCfg.args;
      if (shell) {
        const profile = detectShellProfiles().find((p) => p.name === shell || p.path === shell);
        if (!profile) throw new Error(`Shell "${shell}" was not found on this machine.`);
        command = profile.path;
        args = ['-l'];
      }
      if (shellIntegration) {
        const injection = shellIntegrationInjection(command, args, { env: baseEnv });
        if (injection && materializeInjection(injection)) {
          for (const k of STALE_INTEGRATION_ENV) delete baseEnv[k];
          args = injection.args;
          Object.assign(baseEnv, injection.env);
          integrated = true;
        }
      }
      if (cwd && existsSync(cwd)) {
        try {
          if (statSync(cwd).isDirectory()) spawnCwd = cwd;
        } catch {
          // Keep homedir fallback
        }
      }
      sessionTitle = sessionTitle || basename(command) || 'shell';
    }

    const spawnOpts = {
      name: 'xterm-256color',
      cols: size.cols,
      rows: size.rows,
      cwd: spawnCwd,
      env: baseEnv,
    };
    let ptyProc;
    try {
      ptyProc = pty.spawn(command, args, spawnOpts);
    } catch {
      ptyProc = createScriptPtyAdapter().spawn(command, args, spawnOpts);
    }

    const id = `term_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const sessionProjectKey = kind === 'local' ? normalizeProjectKey(projectRoot || spawnCwd) : null;
    const sessionProjectRoots =
      kind === 'local' ? normalizeProjectRoots(projectRoots, sessionProjectKey || spawnCwd) : [];
    const sessionContainerKey = kind === 'local' ? computeContainerKey(sessionProjectRoots) : null;
    let resolveExited;
    let exitedSettled = false;
    const markExited = () => {
      if (exitedSettled) return;
      exitedSettled = true;
      resolveExited?.();
    };
    const exitedPromise = new Promise((res) => {
      resolveExited = res;
    });
    const localStartupCmd = kind === 'local' ? String(startupCommand || '').replace(/[\r\n]+$/, '') : '';
    const session = {
      id,
      kind,
      title: sessionTitle,
      customTitle: Boolean(kind === 'local' && customTitle && title),
      cwd: spawnCwd,
      projectKey: sessionProjectKey,
      projectRoots: sessionProjectRoots,
      containerKey: sessionContainerKey,
      pty: ptyProc,
      alive: true,
      exitCode: null,
      exitedPromise,
      chunks: [],
      bufferedBytes: 0,
      nextSeq: 0,
      clients: new Set(),
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      hostId: host?.id || null,
      sshTarget: sshTargetDisplay,
      sshState: kind === 'ssh' && protocol !== 'serial' ? 'connecting' : 'connected',
      sshError: null,
      connLogs,
      protocol,
      startupCommand: (() => {
        if (kind === 'local') return localStartupCmd;
        const cdCmd = kind === 'ssh' && cwd && !/[\r\n\0]/.test(cwd) ? `cd -- ${shellQuote(cwd)}` : '';
        const base = hostSessionOpts?.startupCommand || '';
        return cdCmd && base ? `${cdCmd} && ${base}` : cdCmd || base;
      })(),
      shellReady: false,
      startupSent: false,
      startupTimer: null,
      startupFallbackTimer: null,
      logStream: null,
      logPath: null,
      shellIntegration: integrated,
      processTitle: kind === 'local' ? basename(command) : '',
      titleTimer: null,
      titlePoll: null,
      createdByAgent: false,
      agentAccess: false,
      lineDirty: false,
    };
    if (hostSessionOpts?.sessionLog) {
      try {
        mkdirSync(this.sessionLogDir, { recursive: true, mode: 0o700 });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        session.logPath = join(this.sessionLogDir, `${safeLogName(sessionTitle)}-${stamp}.log`);
        session.logStream = createWriteStream(session.logPath, { flags: 'a', mode: 0o600 });
        session.logStream.on('error', () => {
          session.logStream = null;
        });
        connLogs.push({ status: 'info', text: `Recording session to ${session.logPath}` });
      } catch {
        session.logPath = null;
      }
    }

    ptyProc.onData((data) => this._appendOutput(session, data));
    ptyProc.onExit(({ exitCode }) => {
      session.alive = false;
      this._stopTitleWatch(session);
      if (session.startupFallbackTimer) {
        clearTimeout(session.startupFallbackTimer);
        session.startupFallbackTimer = null;
      }
      if (session.startupTimer) {
        clearTimeout(session.startupTimer);
        session.startupTimer = null;
      }
      session.exitCode = exitCode ?? 0;
      markExited();
      this._closeLog(session);
      if (session.kind === 'ssh') {
        if (session.sshState === 'connecting') {
          session.sshState = 'failed';
          const reason =
            session.sshError ||
            (session.exitCode === 255
              ? 'Connection failed: unable to connect or connection timed out.'
              : `Connection failed (exit code ${session.exitCode}).`);
          session.sshError = reason;
          this._pushConnLog(session, 'error', reason);
        } else {
          session.sshState = 'disconnected';
        }
        this._broadcastSshState(session);
      }
      this._broadcast(session, { type: 'exit', exitCode: session.exitCode });
    });

    this.sessions.set(id, session);
    if (kind === 'local' && session.startupCommand) {
      session.startupFallbackTimer = setTimeout(() => {
        session.startupFallbackTimer = null;
        if (!session.alive || session.startupSent) return;
        session.shellReady = true;
        this._maybeSendStartupCommand(session, 0);
      }, 350);
      session.startupFallbackTimer.unref?.();
    }
    if (kind === 'local' && slotKey) {
      this.slots.set(slotKey, id);
      // slots only matter while their session lives: drop stale ones so the map cannot grow without bound
      if (this.slots.size > 400) {
        for (const [k, sid] of this.slots) {
          if (!this.sessions.get(sid)?.alive) this.slots.delete(k);
        }
      }
    }
    return {
      sessionId: id,
      title: session.title,
      customTitle: Boolean(session.customTitle),
      processTitle: session.processTitle,
      shellIntegration: session.shellIntegration,
      profiles: detectShellProfiles(),
      kind: session.kind,
      cwd: session.cwd,
      projectRoot: session.projectKey,
      projectRoots: session.projectRoots,
      containerKey: session.containerKey,
      alive: true,
      reused: false,
      cursor: 0,
      sshState: session.sshState,
      connLogs: session.connLogs,
      sshError: session.sshError,
      protocol: session.protocol,
      logPath: session.logPath,
      wsOrigin: wsInfo.origin,
      wsUrl: `${wsInfo.origin}/?sessionId=${encodeURIComponent(id)}&token=${encodeURIComponent(wsInfo.token)}`,
    };
  }

  writeSession(sessionId, data) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(this.closedIds.has(sessionId) ? 'Terminal session was closed.' : 'Terminal session not found.');
    if (!session.alive) throw new Error('Terminal session has exited.');
    session.lastActivityAt = Date.now();
    noteInput(session, String(data));
    session.pty.write(String(data));
    this._scheduleTitleCheck(session);
    return { ok: true };
  }

  injectPassword(sessionId, password) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(this.closedIds.has(sessionId) ? 'Terminal session was closed.' : 'Terminal session not found.');
    if (!session.alive) throw new Error('Terminal session has exited.');
    if (!password) throw new Error('No saved password found for this host.');
    session.pty.write(`${String(password)}\r`);
    return { ok: true };
  }

  resizeSession(sessionId, cols, rows) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(this.closedIds.has(sessionId) ? 'Terminal session was closed.' : 'Terminal session not found.');
    if (session.alive) {
      const size = sanitizeColsRows(cols, rows);
      session.pty.resize(size.cols, size.rows);
    }
    return { ok: true };
  }

  pollSession(sessionId, cursor = 0) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(this.closedIds.has(sessionId) ? 'Terminal session was closed.' : 'Terminal session not found.');
    let out = '';
    let bytes = 0;
    let nextCursor = cursor;
    for (const chunk of session.chunks) {
      if (chunk.seq <= cursor) continue;
      if (bytes + chunk.byteLen > MAX_POLL_BYTES && out.length > 0) break;
      out += chunk.data;
      bytes += chunk.byteLen;
      nextCursor = chunk.seq;
    }
    return {
      sessionId,
      data: out,
      cursor: nextCursor,
      alive: session.alive,
      exitCode: session.exitCode,
      processTitle: session.processTitle || '',
      sshState: session.sshState,
      connLogs: session.connLogs,
      sshError: session.sshError,
    };
  }

  readSessionLogs(sessionId, tail = 120) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(this.closedIds.has(sessionId) ? 'Terminal session was closed.' : 'Terminal session not found.');
    const raw = session.chunks.map((c) => c.data).join('');
    const clean = stripAnsi(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const allLines = clean.split('\n');
    if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop();
    const limit = Math.max(1, Math.min(2000, Math.floor(Number(tail) || 120)));
    const lines = allLines.slice(-limit);
    return {
      sessionId,
      id: sessionId,
      title: session.title,
      customTitle: Boolean(session.customTitle),
      processTitle: session.processTitle || '',
      cwd: session.cwd,
      pid: session.pty?.pid || null,
      alive: session.alive,
      status: session.alive ? 'running' : 'exited',
      exitCode: session.exitCode,
      totalLines: allLines.length,
      truncated: allLines.length > lines.length,
      output: lines.join('\n'),
      cursor: session.nextSeq,
    };
  }

  renameSession(sessionId, title) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Terminal session not found.');
    const clean = String(title || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 60);
    if (!clean) throw new Error('Terminal name is required.');
    session.title = clean;
    session.customTitle = true;
    return { sessionId, title: clean, customTitle: true };
  }

  closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return { closed: false };
    session.alive = false;
    this._stopTitleWatch(session);
    if (session.startupFallbackTimer) {
      clearTimeout(session.startupFallbackTimer);
      session.startupFallbackTimer = null;
    }
    if (session.startupTimer) {
      clearTimeout(session.startupTimer);
      session.startupTimer = null;
    }
    try {
      session.pty.kill();
    } catch {
      // Already exited
    }
    if (process.platform === 'win32' && session.pty?.pid) {
      // If killed mid-ConPTY startup on Windows, terminate the child pid if onExit has not fired promptly
      const fallback = setTimeout(() => {
        try {
          process.kill(session.pty.pid);
        } catch {
          // Already exited
        }
      }, 300);
      fallback.unref?.();
      session.exitedPromise?.then(() => clearTimeout(fallback));
    }
    for (const client of session.clients) {
      try {
        client.close();
      } catch {
        // Ignore
      }
    }
    session.clients.clear();
    this._closeLog(session);
    this.sessions.delete(sessionId);
    this.closedIds.set(sessionId, Date.now());
    if (this.closedIds.size > 300) this.closedIds.delete(this.closedIds.keys().next().value);
    return { closed: true, sessionId };
  }

  /** Ids closed on purpose since this server started (a restart forgets them, so lost sessions still recover). */
  recentlyClosed() {
    return [...this.closedIds.keys()];
  }

  listSessions() {
    return [...this.sessions.values()].map((s) => ({
      sessionId: s.id,
      title: s.title,
      customTitle: Boolean(s.customTitle),
      processTitle: s.processTitle || '',
      kind: s.kind,
      cwd: s.cwd,
      projectRoot: s.projectKey || null,
      projectRoots: s.projectRoots || [],
      containerKey: s.containerKey || null,
      alive: s.alive,
      exitCode: s.exitCode,
      cursor: s.nextSeq,
      pid: s.pty?.pid || null,
      createdAt: s.createdAt || null,
      lastActivityAt: s.lastActivityAt || s.createdAt || null,
      attachedClients: s.clients.size,
      ...(s.kind === 'ssh'
        ? {
            sshState: s.sshState,
            agentAccess: Boolean(s.agentAccess),
            hostId: s.hostId || null,
            sshTarget: s.sshTarget || '',
          }
        : {}),
    }));
  }

  disposeAll() {
    const exited = [...this.sessions.values()].map((s) => s.exitedPromise).filter(Boolean);
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id);
    }
    for (const client of this.controlClients) {
      try {
        client.close();
      } catch {
        // Ignore
      }
    }
    this.controlClients.clear();
    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        // Ignore
      }
      this.wss = null;
    }
    if (this.httpServer) {
      try {
        this.httpServer.close();
      } catch {
        // Ignore
      }
      this.httpServer = null;
    }
    this.wsPort = null;
    this.wsOrigin = null;
    this.wsStartPromise = null;
    if (!exited.length) return Promise.resolve();
    let timer;
    return Promise.race([
      Promise.allSettled(exited),
      new Promise((res) => {
        timer = setTimeout(res, 3000);
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  }
}
