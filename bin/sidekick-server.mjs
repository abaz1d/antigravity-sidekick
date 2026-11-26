#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIN_NODE_MAJOR = 22;
const __filename = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = resolve(dirname(__filename), '..');

export function isElectronHostBinary(binPath) {
  return /(?:^|[\\/])Antigravity(?:\s+IDE)?(?:\.exe)?$/i.test(String(binPath || ''));
}

export function nodeExecEnv(nodeBin = process.execPath) {
  const usingElectron = isElectronHostBinary(nodeBin);
  return {
    ...process.env,
    PATH: [!usingElectron ? dirname(nodeBin) : '', process.env.PATH || ''].filter(Boolean).join(delimiter),
    ...(usingElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  };
}

export function parseNodeMajor(versionStr) {
  const m = String(versionStr || '').trim().match(/^v?(\d+)/);
  return m ? Number.parseInt(m[1], 10) : 0;
}

function probeNodeMajor(bin) {
  try {
    const res = spawnSync(bin, ['-p', 'process.versions.node'], {
      env: nodeExecEnv(bin),
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return res.status === 0 ? parseNodeMajor(res.stdout) : 0;
  } catch {
    return 0;
  }
}

function collectVersionDirs(baseDir, subPath) {
  if (!existsSync(baseDir)) return [];
  try {
    return readdirSync(baseDir)
      .map((entry) => join(baseDir, entry, ...subPath))
      .filter((p) => existsSync(p));
  } catch {
    return [];
  }
}

export function findSupportedNode(
  pluginRoot = PLUGIN_ROOT,
  {
    currentMajor = parseNodeMajor(process.versions.node),
    currentExecPath = process.execPath,
    platform = process.platform,
    probeFn = probeNodeMajor,
  } = {},
) {
  if (currentMajor >= MIN_NODE_MAJOR) return currentExecPath;

  const home = homedir();
  const isWin = platform === 'win32';
  const nodeName = isWin ? 'node.exe' : 'node';
  const candidates = [
    join(pluginRoot, '.runtime', 'node', ...(isWin ? [nodeName] : ['bin', nodeName])),
    join(pluginRoot, '.runtime', nodeName),
  ];

  // Prefer project-pinned Node from mise (reads mise.toml) if installed
  const miseBins = isWin
    ? ['mise.exe', join(home, '.local', 'bin', 'mise.exe')]
    : ['/opt/homebrew/bin/mise', '/usr/local/bin/mise', join(home, '.local', 'bin', 'mise'), 'mise'];
  for (const miseBin of miseBins) {
    if (miseBin.includes('/') || miseBin.includes('\\')) {
      if (!existsSync(miseBin)) continue;
    }
    const res = spawnSync(miseBin, ['exec', '--cd', pluginRoot, '--', isWin ? 'where' : 'which', 'node'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    if (res.status === 0) {
      const found = String(res.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (found && existsSync(found) && probeFn(found) >= MIN_NODE_MAJOR) return found;
    }
  }

  const electronCandidates = [];
  if (isWin) {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const localApp = process.env.LOCALAPPDATA || '';
    candidates.push(join(pf, 'nodejs', nodeName));
    if (localApp) {
      candidates.push(...collectVersionDirs(join(localApp, 'mise', 'installs', 'node'), [nodeName]));
      candidates.push(join(localApp, 'Volta', 'bin', nodeName));
      electronCandidates.push(join(localApp, 'Programs', 'Antigravity', 'Antigravity.exe'));
    }
    if (process.env.NVM_HOME) {
      candidates.push(...collectVersionDirs(process.env.NVM_HOME, [nodeName]));
    }
    candidates.push(join(home, 'scoop', 'apps', 'nodejs', 'current', nodeName));
    electronCandidates.push(join(pf, 'Antigravity', 'Antigravity.exe'));
  } else {
    candidates.push(
      '/opt/homebrew/bin/node',
      '/opt/homebrew/opt/node@24/bin/node',
      '/opt/homebrew/opt/node@22/bin/node',
      '/home/linuxbrew/.linuxbrew/bin/node',
      '/usr/local/bin/node',
      '/usr/bin/node',
      join(home, '.volta', 'bin', nodeName),
      ...collectVersionDirs(join(home, '.local', 'share', 'mise', 'installs', 'node'), ['bin', nodeName]),
      ...collectVersionDirs(join(home, '.nvm', 'versions', 'node'), ['bin', nodeName]),
      ...collectVersionDirs(join(home, '.local', 'share', 'fnm', 'node-versions'), ['installation', 'bin', nodeName]),
      ...collectVersionDirs(join(home, '.asdf', 'installs', 'nodejs'), ['bin', nodeName]),
    );
    electronCandidates.push(
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      '/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE',
      '/usr/share/antigravity/antigravity',
      '/opt/antigravity/antigravity',
    );
  }

  let bestBin = null;
  let bestMajor = MIN_NODE_MAJOR - 1;
  for (const c of new Set(candidates)) {
    if (!existsSync(c)) continue;
    const major = probeFn(c);
    if (major > bestMajor) {
      bestMajor = major;
      bestBin = c;
    }
  }
  if (bestBin) return bestBin;

  for (const c of new Set(electronCandidates)) {
    if (!existsSync(c)) continue;
    const major = probeFn(c);
    if (major >= MIN_NODE_MAJOR) return c;
  }
  return null;
}

function runBootstrapStep(cmd, args, { cwd, env, shell = false, fatal = true }) {
  // Never touch stdin (fd 0) or stdout (fd 1), which carry MCP JSON-RPC traffic
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    shell,
    stdio: ['ignore', 2, 2],
  });
  if (!fatal && (res.error || res.status !== 0)) return false;
  if (res.error) throw res.error;
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
  return true;
}

// Everything scripts/build.mjs inlines into dist/app.html
const UI_BUNDLE_INPUTS = ['src/ui', 'src/highlight.mjs', 'scripts/build.mjs', 'vendor/vscode', 'node_modules/@xterm/xterm/css/xterm.css', 'node_modules/monaco-editor/package.json'];

function newestMtimeMs(path) {
  let st;
  try {
    st = statSync(path);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const ent of readdirSync(path, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue;
    newest = Math.max(newest, newestMtimeMs(join(path, ent.name)));
  }
  return newest;
}

/** True when dist/app.html is missing or older than any UI source (e.g. after a git pull). */
export function isUiBundleStale(pluginRoot = PLUGIN_ROOT) {
  const bundle = join(pluginRoot, 'dist', 'app.html');
  let bundleMtime;
  try {
    bundleMtime = statSync(bundle).mtimeMs;
  } catch {
    return true;
  }
  return UI_BUNDLE_INPUTS.some((rel) => newestMtimeMs(join(pluginRoot, rel)) > bundleMtime);
}

export function shouldRunInProcess(
  nodeBin,
  {
    currentMajor = parseNodeMajor(process.versions.node),
    currentExecPath = process.execPath,
  } = {},
) {
  return currentMajor >= MIN_NODE_MAJOR && nodeBin === currentExecPath;
}

export function findNpmBin(nodeDir, isWin, extraPath = process.env.PATH || '') {
  const npmName = isWin ? 'npm.cmd' : 'npm';
  const nextToNode = join(nodeDir, npmName);
  if (existsSync(nextToNode)) return nextToNode;
  const searchDirs = [
    ...String(extraPath).split(delimiter).filter(Boolean),
    ...(isWin ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']),
  ];
  for (const dir of searchDirs) {
    const candidate = join(dir, npmName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function main() {
  const nodeBin = findSupportedNode(PLUGIN_ROOT);
  if (!nodeBin) {
    process.stderr.write(
      `Sidekick Error: Node.js >= ${MIN_NODE_MAJOR} is required (current: ${process.version}). Install Node.js ${MIN_NODE_MAJOR}+ from https://nodejs.org.\n`,
    );
    process.exit(1);
  }

  const isWin = process.platform === 'win32';
  const env = nodeExecEnv(nodeBin);

  // Auto-bootstrap dependencies on fresh install
  if (!existsSync(join(PLUGIN_ROOT, 'node_modules', '@modelcontextprotocol', 'sdk'))) {
    const npmBin = findNpmBin(dirname(nodeBin), isWin, env.PATH);
    if (!npmBin) {
      process.stderr.write(
        `Sidekick Error: npm is required once to install runtime dependencies. Install Node.js ${MIN_NODE_MAJOR}+ from https://nodejs.org.\n`,
      );
      process.exit(1);
    }
    runBootstrapStep(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
      cwd: PLUGIN_ROOT,
      env,
      shell: isWin,
    });
  }

  // Auto-build UI bundle if missing or older than its sources
  if (isUiBundleStale(PLUGIN_ROOT)) {
    const hadBundle = existsSync(join(PLUGIN_ROOT, 'dist', 'app.html'));
    const built = runBootstrapStep(nodeBin, [join(PLUGIN_ROOT, 'scripts', 'build.mjs')], {
      cwd: PLUGIN_ROOT,
      env,
      // A failed rebuild keeps the previous bundle usable; only a missing bundle is fatal
      fatal: !hadBundle,
    });
    if (!built) {
      process.stderr.write('Sidekick Warning: UI rebuild failed; serving the previous dist/app.html.\n');
    }
  }

  // Run server in-process when already on Node >= 22 to avoid keeping a second Node wrapper process in RAM
  if (shouldRunInProcess(nodeBin)) {
    process.env.PATH = env.PATH;
    const { startSidekickServer } = await import(pathToFileURL(join(PLUGIN_ROOT, 'src', 'server.mjs')).href);
    await startSidekickServer(process.argv.slice(2));
    return;
  }

  // shortcut: when invoked from Node < 22, Node has no execve so a wrapper process stays alive to forward signals; upgrade host PATH to Node 22+ to eliminate it
  const child = spawn(
    nodeBin,
    ['--no-warnings=ExperimentalWarning', join(PLUGIN_ROOT, 'src', 'server.mjs'), ...process.argv.slice(2)],
    { env, stdio: 'inherit' },
  );

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      try {
        child.kill(sig);
      } catch {
        // Ignore if already exited
      }
    });
  }

  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
  child.on('error', (err) => {
    process.stderr.write(`Sidekick Error: Failed to start server: ${err.message}\n`);
    process.exit(1);
  });
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return resolve(process.argv[1]) === __filename;
  }
}

if (isEntrypoint()) {
  main().catch((err) => {
    process.stderr.write(`Sidekick Error: ${err?.message || err}\n`);
    process.exit(1);
  });
}
