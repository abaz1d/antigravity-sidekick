#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findNpmBin, findSupportedNode, isUiBundleStale, nodeExecEnv, parseNodeMajor } from '../bin/sidekick-server.mjs';

const MIN_NODE_MAJOR = 22;
const __filename = fileURLToPath(import.meta.url);
const DEFAULT_SOURCE_DIR = resolve(dirname(__filename), '..');

export function parseInstallArgs(argv = []) {
  const opts = {
    source: '',
    project: '',
    pluginsRoot: '',
    copy: false,
    force: false,
    build: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--copy') opts.copy = true;
    else if (arg === '--force' || arg === '-f') opts.force = true;
    else if (arg === '--no-build') opts.build = false;
    else if ((arg === '--source' || arg === '--dir') && argv[i + 1]) opts.source = argv[++i];
    else if (arg === '--project' && argv[i + 1]) opts.project = argv[++i];
    else if (arg === '--plugins-root' && argv[i + 1]) opts.pluginsRoot = argv[++i];
  }
  return opts;
}

export function resolvePluginTarget({
  project = '',
  pluginsRoot = '',
  home = homedir(),
  pluginName = 'sidekick',
} = {}) {
  const root = pluginsRoot
    ? resolve(pluginsRoot)
    : project
      ? join(resolve(project), '.agents', 'plugins')
      : join(home, '.gemini', 'config', 'plugins');
  return join(root, pluginName);
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function linkOrCopyPlugin(
  sourceDir,
  targetPath,
  { copy = false, force = false, platform = process.platform } = {},
) {
  const src = resolve(sourceDir);
  const dst = resolve(targetPath);

  if (!existsSync(join(src, 'plugin.json'))) {
    throw new Error(`Invalid Sidekick directory (missing plugin.json): ${src}`);
  }

  let st = null;
  try {
    st = lstatSync(dst);
  } catch {
    st = null;
  }

  if (st && !st.isSymbolicLink() && safeRealpath(src) === safeRealpath(dst)) {
    return { action: 'in-place', sourceDir: src, targetPath: dst };
  }

  mkdirSync(dirname(dst), { recursive: true });

  if (st) {
    if (st.isSymbolicLink()) {
      const currentTarget = safeRealpath(resolve(dirname(dst), readlinkSync(dst)));
      if (!copy && currentTarget === safeRealpath(src)) {
        return { action: 'unchanged', sourceDir: src, targetPath: dst };
      }
      rmSync(dst, { recursive: true, force: true });
    } else if (st.isDirectory() && readdirSync(dst).length === 0) {
      rmSync(dst, { recursive: true, force: true });
    } else if (force) {
      rmSync(dst, { recursive: true, force: true });
    } else {
      throw new Error(
        `Target already exists and is not a Sidekick link: ${dst}. Re-run with --force to replace it.`,
      );
    }
  }

  if (copy) {
    cpSync(src, dst, {
      recursive: true,
      filter: (p) => !/[\\/]\.git(?:[\\/]|$)/.test(p),
    });
    return { action: 'copied', sourceDir: src, targetPath: dst };
  }

  // Windows directory junctions do not require administrator privileges
  symlinkSync(src, dst, platform === 'win32' ? 'junction' : 'dir');
  return { action: 'linked', sourceDir: src, targetPath: dst };
}

function runStep(cmd, args, cwd, env) {
  const isWin = process.platform === 'win32';
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    shell: isWin && /\.cmd$/i.test(cmd),
    stdio: 'inherit',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

export function findPortableNode(dir, platform = process.platform) {
  const isWin = platform === 'win32';
  const exe = isWin ? 'node.exe' : 'node';
  for (const candidate of [
    join(dir, '.runtime', 'node', ...(isWin ? [exe] : ['bin', exe])),
    join(dir, '.runtime', exe),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

function patchInstalledMcpCommand(targetPath, nodeCommand) {
  const mcpPath = join(targetPath, 'mcp_config.json');
  if (!existsSync(mcpPath)) return;
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(mcpPath, 'utf-8'));
  } catch {
    return;
  }
  const srv = cfg?.mcpServers?.sidekick;
  if (!srv || srv.command === nodeCommand) return;
  if (srv.command === 'node' || /[\\/]\.runtime[\\/]/.test(String(srv.command || ''))) {
    srv.command = nodeCommand;
    writeFileSync(mcpPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf-8');
  }
}

function isWritableDir(dir) {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function hasUsableNodeOnPath(pathEnv = '') {
  const dirs = String(pathEnv || '').split(delimiter).filter(Boolean);
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of dirs) {
    const candidate = join(dir, exe);
    if (existsSync(candidate)) return true;
  }
  return false;
}

function resolveCliBinDir({ binDir = '', home = homedir(), env = process.env, platform = process.platform } = {}) {
  if (binDir) return resolve(binDir);
  const pathDirs = new Set(String(env.PATH || '').split(delimiter).filter(Boolean).map((p) => resolve(p)));
  const npmBin = findNpmBin(dirname(process.execPath), platform === 'win32', env.PATH || '');
  if (npmBin) {
    try {
      const res = spawnSync(npmBin, ['prefix', '-g'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: platform === 'win32' && /\.cmd$/i.test(npmBin),
        timeout: 4000,
      });
      if (res.status === 0) {
        const prefix = String(res.stdout || '').trim();
        if (prefix) {
          const npmBinDir = platform === 'win32' ? resolve(prefix) : resolve(prefix, 'bin');
          if (existsSync(npmBinDir) && isWritableDir(npmBinDir) && pathDirs.has(npmBinDir)) {
            return npmBinDir;
          }
        }
      }
    } catch {
      // Fall back to user local bin
    }
  }
  if (platform === 'win32') {
    const localApp = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return join(localApp, 'Programs', 'sidekick', 'bin');
  }
  return join(home, '.local', 'bin');
}

export function linkCliBinary(
  targetPath,
  { binDir = '', home = homedir(), env = process.env, platform = process.platform, force = false } = {},
) {
  const resolvedTarget = resolve(targetPath);
  const cliEntry = join(resolvedTarget, 'bin', 'sidekick-cli.mjs');
  if (!existsSync(cliEntry)) return null;

  if (platform !== 'win32') {
    try {
      chmodSync(cliEntry, 0o755);
    } catch {
      // Ignore chmod failures on read-only fs
    }
  }

  const destDir = resolveCliBinDir({ binDir, home, env, platform });
  mkdirSync(destDir, { recursive: true });
  const linkName = platform === 'win32' ? 'sidekick.cmd' : 'sidekick';
  const linkPath = join(destDir, linkName);
  const portableNode = findPortableNode(resolvedTarget, platform);
  const needsWrapper = platform === 'win32' || (Boolean(portableNode) && !hasUsableNodeOnPath(env.PATH));

  let st = null;
  try {
    st = lstatSync(linkPath);
  } catch {
    st = null;
  }

  if (st) {
    if (st.isSymbolicLink()) {
      const existingTarget = safeRealpath(resolve(destDir, readlinkSync(linkPath)));
      if (!needsWrapper && existingTarget === safeRealpath(cliEntry)) {
        return { action: 'unchanged', linkPath, target: cliEntry, binDir: destDir };
      }
      if (!force && !/sidekick-cli\.mjs$/i.test(existingTarget)) {
        return { action: 'skipped', linkPath, binDir: destDir, reason: 'existing symlink is not Sidekick' };
      }
      rmSync(linkPath, { force: true });
    } else if (st.isFile()) {
      let ownWrapper = false;
      try {
        ownWrapper = readFileSync(linkPath, 'utf-8').includes('sidekick-cli.mjs');
      } catch {
        ownWrapper = false;
      }
      if (!force && !ownWrapper) {
        return { action: 'skipped', linkPath, binDir: destDir, reason: 'existing file is not Sidekick' };
      }
      rmSync(linkPath, { force: true });
    } else if (!force) {
      return { action: 'skipped', linkPath, binDir: destDir, reason: 'existing entry is not a file or symlink' };
    } else {
      rmSync(linkPath, { recursive: true, force: true });
    }
  }

  if (platform === 'win32') {
    const nodeCmd = portableNode || 'node';
    writeFileSync(linkPath, `@echo off\r\n"${nodeCmd}" "${cliEntry}" %*\r\n`, 'utf-8');
    return { action: 'wrapped', linkPath, target: cliEntry, binDir: destDir };
  }

  if (needsWrapper && portableNode) {
    writeFileSync(linkPath, `#!/usr/bin/env bash\nexec "${portableNode}" "${cliEntry}" "$@"\n`, {
      encoding: 'utf-8',
      mode: 0o755,
    });
    chmodSync(linkPath, 0o755);
    return { action: 'wrapped', linkPath, target: cliEntry, binDir: destDir };
  }

  symlinkSync(cliEntry, linkPath);
  return { action: 'linked', linkPath, target: cliEntry, binDir: destDir };
}

export function installSidekick(opts = {}, { defaultSourceDir = DEFAULT_SOURCE_DIR } = {}) {
  const sourceDir = resolve(opts.source || defaultSourceDir);
  if (!existsSync(join(sourceDir, 'plugin.json'))) {
    throw new Error(`plugin.json not found in ${sourceDir}`);
  }

  if (opts.build !== false) {
    const env = nodeExecEnv(process.execPath);
    const isWin = process.platform === 'win32';
    if (!existsSync(join(sourceDir, 'node_modules', '@modelcontextprotocol', 'sdk'))) {
      const npmBin = findNpmBin(dirname(process.execPath), isWin, env.PATH);
      if (!npmBin) {
        throw new Error(`npm is required once to install runtime dependencies. Install Node.js ${MIN_NODE_MAJOR}+ from https://nodejs.org.`);
      }
      runStep(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], sourceDir, env);
    }
    if (isUiBundleStale(sourceDir)) {
      runStep(process.execPath, [join(sourceDir, 'scripts', 'build.mjs')], sourceDir, env);
    }
  }

  const hasPortable = Boolean(findPortableNode(sourceDir));
  const useCopy = Boolean(opts.copy || (hasPortable && existsSync(join(sourceDir, '.git'))));
  const targetPath = resolvePluginTarget({
    project: opts.project,
    pluginsRoot: opts.pluginsRoot,
  });
  // Allow idempotent updates over a previous Sidekick portable copy without weakening unrelated folder guards
  const replaceOwnCopy = useCopy && existsSync(join(targetPath, 'plugin.json')) && Boolean(findPortableNode(targetPath));
  const result = linkOrCopyPlugin(sourceDir, targetPath, {
    copy: useCopy,
    force: opts.force || replaceOwnCopy,
  });

  // Never dirty a .git checkout when symlinked; patch mcp_config.json only in non-.git targets (copied installs or release archives)
  const targetPortableNode = findPortableNode(result.targetPath) || findPortableNode(sourceDir);
  if (targetPortableNode && !existsSync(join(result.targetPath, '.git'))) {
    patchInstalledMcpCommand(result.targetPath, targetPortableNode);
  }
  let cli = null;
  if (opts.cliBinDir || opts.linkCli) {
    cli = linkCliBinary(result.targetPath, { binDir: opts.cliBinDir || '', force: opts.force });
  }
  return {
    ...result,
    ...(targetPortableNode ? { nodeCommand: targetPortableNode } : {}),
    ...(cli ? { cli } : {}),
  };
}

function printHelp() {
  process.stdout.write(`Usage: node scripts/install.mjs [options]

Install and register Sidekick into Antigravity from any directory.

Options:
  --source, --dir <path>  Sidekick directory to install from (default: current checkout)
  --project <workspace>   Install into <workspace>/.agents/plugins/sidekick (project-scoped)
  --plugins-root <dir>    Override target plugins directory
  --copy                  Copy files instead of creating a symlink/junction
  --no-build              Skip npm install and UI build
  --force, -f             Replace an existing non-symlink directory at target
  -h, --help              Show this help
`);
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
  const opts = parseInstallArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const sourceDir = resolve(opts.source || DEFAULT_SOURCE_DIR);
  const currentMajor = parseNodeMajor(process.versions.node);
  if (currentMajor < MIN_NODE_MAJOR) {
    const node22 = findSupportedNode(sourceDir);
    if (!node22) {
      process.stderr.write(
        `Sidekick requires Node.js >= ${MIN_NODE_MAJOR} (current: ${process.version}). Install Node.js ${MIN_NODE_MAJOR}+ from https://nodejs.org or via mise.\n`,
      );
      process.exit(1);
    }
    const res = spawnSync(node22, [__filename, ...process.argv.slice(2)], {
      env: nodeExecEnv(node22),
      stdio: 'inherit',
    });
    process.exit(res.status ?? 1);
  }

  try {
    const linkCli = !opts.project && !process.argv.includes('--no-cli');
    const result = installSidekick({ ...opts, linkCli });
    spawnSync('agy', ['plugin', 'validate', result.targetPath], { stdio: 'ignore' });
    let cliNote = '';
    if (result.cli?.linkPath && result.cli.action !== 'skipped') {
      cliNote = `CLI (${result.cli.action}): ${result.cli.linkPath}\n`;
      const onPath = String(process.env.PATH || '')
        .split(delimiter)
        .filter(Boolean)
        .some((d) => resolve(d) === resolve(result.cli.binDir));
      if (!onPath) {
        cliNote += `Add ${result.cli.binDir} to your PATH to run "sidekick" from any shell.\n`;
      }
    }
    process.stdout.write(
      `Sidekick installed (${result.action}): ${result.sourceDir} -> ${result.targetPath}\n` +
        cliNote +
        'Open Antigravity Desktop and run /sk to open Sidekick.\n',
    );
  } catch (err) {
    process.stderr.write(`Sidekick install failed: ${err?.message || err}\n`);
    process.exit(1);
  }
}
