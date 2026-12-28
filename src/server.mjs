import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import {
  WorkspaceStateStore,
  browseDirectories,
  discoverGitRepos,
  expandHome,
  extractWorkspacesFromMeta,
  buildAgentCommitContext,
  detectLanguage,
  generateCommitMessage,
  generateCommitPlan,
  generateGroupMessage,
  getGitDiff,
  getGitStatus,
  getWorkspaceGitMap,
  gitCheckoutBranch,
  gitCloneRepository,
  gitCommit,
  gitCommitGroups,
  gitDiscard,
  gitListBranches,
  gitLog,
  gitShowCommit,
  gitStage,
  gitSyncAction,
  gitUnstage,
  hydrateAgentCommitPlan,
  inferWorkspacesFromArtifactsDir,
  listAllFiles,
  listDirectory,
  replaceInWorkspace,
  resolveConfiguredProjectWorkspaces,
  resolveConversationProjectWorkspaces,
  resolveInsideWorkspace,
  resolveWorkspaceRoot,
  searchWorkspace,
} from './workspace.mjs';
import { formatContent } from './format.mjs';

const SIDEKICK_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
const execFileAsync = promisify(execFile);

function runWithInput(cmd, args, input, timeout = 5000) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(cmd, args, { timeout }, (err) => (err ? reject(err) : resolvePromise()));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** Writes text to the OS clipboard (pbcopy / PowerShell Set-Clipboard / wl-copy, xclip, xsel). */
export async function writeSystemClipboard(text, { platform = process.platform, run = runWithInput } = {}) {
  const value = String(text ?? '');
  if (platform === 'darwin') {
    await run('/usr/bin/pbcopy', [], value);
    return 'pbcopy';
  }
  if (platform === 'win32') {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$t=[Console]::In.ReadToEnd(); Set-Clipboard -Value $t'], value);
    return 'Set-Clipboard';
  }
  const candidates = [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ];
  for (const [cmd, args] of candidates) {
    try {
      await run(cmd, args, value);
      return cmd;
    } catch {
      // try the next tool
    }
  }
  throw new Error('No clipboard tool found (install wl-clipboard, xclip or xsel).');
}
import { HostStore, SnippetStore, exportHosts, getHostPassword, listLocalSshKeys, parseQuickConnect } from './ssh_hosts.mjs';
import { PortForwardManager } from './port_forward.mjs';
import { convertOfficeToPdf, isOfficeConvertible } from './office_pdf.mjs';
import { PublicFileShare } from './public_share.mjs';
import { AllowRules, ApprovalBroker, evaluateAgentInput, isIdleShell, visibleCommand } from './agent_policy.mjs';
import { defaultKnownHostsFile, listKnownHosts, removeKnownHostLine } from './known_hosts.mjs';
import { generateSshKey, importSshKey } from './ssh_keys.mjs';
import { TerminalManager, detectDestructiveCommand, resolveTerminalDefaultCwd, safeTokenEqual } from './terminal.mjs';
import { removeIpcEndpoint, writeIpcEndpoint } from './terminal_ipc.mjs';
import { SftpManager } from './sftp.mjs';
import { ReplaceUndoStore, SearchJobs } from './search_engine.mjs';
import {
  gitApplyPatch,
  gitCommitDetails,
  gitCommitFiles,
  gitFileSides,
  gitLogPage,
  gitOperation,
  gitRemoteUrl,
  gitStashList,
} from './git_extra.mjs';
import {
  DEFAULT_FILES_EXCLUDE,
  annotateListing,
  checkProblems,
  commitFileDiff,
  compareSides,
  copyEntries,
  deleteEntriesPermanently,
  fileTimeline,
  importExternalPaths,
  moveEntries,
  restoreEntries,
  trashEntries,
  writeUploadChunk,
} from './file_ops.mjs';
import { sanitizeSettings } from './ui/settings_view.mjs';
import {
  TunnelStore,
  listSystemScutilServices,
  openMacOsControlCenterSettings,
  removeWgRootHelper,
  setMenuBarVpnVisible,
  stopMenuBarHelperSync,
} from './vpn.mjs';
import { readNetworkDns } from './network_dns.mjs';
import {
  ApiCollectionStore,
  ApiHistoryStore,
  WsClientManager,
  clearRuntimeVars,
  createWorkspaceFolder,
  runWorkspaceRequests,
  deleteRequestFromWorkspace,
  deleteWorkspaceEnvironment,
  duplicateWorkspaceRequest,
  executeApiRequest,
  getWorkspaceEnvironment,
  getWorkspaceRequest,
  importCollectionFolderToWorkspace,
  importIntoWorkspace,
  listRuntimeVars,
  listWorkspaceCollections,
  moveWorkspaceRequest,
  parseCurl,
  renameWorkspaceRequest,
  saveRequestToWorkspace,
  saveWorkspaceEnvironment,
  toCurl,
} from './api_client.mjs';
import { resolveApiLimits } from './api_limits.mjs';
import { dbLimits } from './db_limits.mjs';
import { fileLimits } from './file_limits.mjs';
import { GlobalEnvStore } from './env_store.mjs';
import {
  IMAGE_MIME_BY_EXT,
  MEDIA_MIME_BY_EXT,
  createWorkspaceEntry,
  deleteWorkspaceEntry,
  duplicateWorkspaceFile,
  getGitFileBlame,
  readWorkspaceFile,
  renameWorkspaceEntry,
  writeWorkspaceFile,
} from './file_editor.mjs';
import { DbConnectionStore, DbHistoryStore, DbManager } from './db.mjs';
import {
  dockerContainerAction,
  getDockerLogs,
  killPortProcess,
  listComposeFiles,
  listDockerContainers,
  listListeningPorts,
  listWorkspaceTasks,
} from './services.mjs';
import { TaskPinStore, classifyPorts, readProcessTable, sendTaskKey, stopTaskRun, taskRunStatus } from './task_runs.mjs';
import { quotaSnapshot } from './ai_quota.mjs';
import { aiUsageSnapshot } from './ai_usage.mjs';
import { systemSnapshot } from './sysinfo.mjs';
import {
  applyPluginUpdate,
  canRefreshMcpServer,
  checkPluginUpdate,
  rebuildPluginUi,
  refreshMcpServer,
} from './plugin_reload.mjs';
import { canReloadInProcess, loadFreshServerModule } from './reload_runtime.mjs';
import { DEFAULT_DATA_DIR, checkPlatformDependencies, friendlyCliError, realPath as realpathSync } from './shared.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://sidekick/app.html';
const APP_ONLY_META = { ui: { visibility: ['app'] } };

// Host fields accepted from the UI. Every field the terminal/SFTP/tunnels read must be listed here,
// because zod drops unknown keys (that once silently removed ProxyJump from Quick Connect).
const portForwardRuleSchema = z.object({
  type: z.enum(['local', 'remote', 'dynamic']),
  bindAddress: z.string().optional(),
  bindPort: z.number().int(),
  destHost: z.string().optional(),
  destPort: z.number().int().optional(),
  label: z.string().optional(),
});
const hostOptionFields = {
  tags: z.array(z.string()).optional(),
  proxyJump: z.string().optional(),
  protocol: z.enum(['ssh', 'mosh', 'telnet', 'serial']).optional(),
  baudRate: z.number().int().optional(),
  portForwards: z.array(portForwardRuleSchema).optional(),
  keepAliveInterval: z.number().int().optional(),
  agentForwarding: z.boolean().optional(),
  startupCommand: z.string().optional(),
  sessionLog: z.boolean().optional(),
  autoReconnect: z.boolean().optional(),
};
const sshHostInputSchema = z.object({
  id: z.string().nullable().optional(),
  label: z.string().optional(),
  sshAlias: z.string().optional(),
  hostname: z.string(),
  port: z.number().int().optional(),
  username: z.string().optional(),
  identityFile: z.string().optional(),
  hasPassword: z.boolean().optional(),
  source: z.string().optional(),
  group: z.string().optional(),
  sshOptions: z.array(z.string()).optional(),
  ...hostOptionFields,
});
// Commit messages and split plans written by the agent, picked up by the UI
const pendingAgentCommitMessages = new Map();
const pendingAgentCommitPlans = new Map();
// Changes on every process start; the UI polls it to know a restarted server is ready.
const SERVER_INSTANCE_ID = randomUUID();

function parseDataDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) return argv[i + 1];
    if (arg.startsWith('--data-dir=')) return arg.slice('--data-dir='.length);
  }
  return DEFAULT_DATA_DIR;
}

function resolveAppHtmlPath() {
  if (process.env.SIDEKICK_APP_HTML && existsSync(process.env.SIDEKICK_APP_HTML)) {
    return process.env.SIDEKICK_APP_HTML;
  }
  const sibling = join(__dirname, 'app.html');
  if (existsSync(sibling)) return sibling;
  return resolve(__dirname, '..', 'dist', 'app.html');
}

const UI_RUNTIME_NAMES = ['monaco', 'pdf', 'docx', 'xlsx'];
/** One tool result carries at most this much of a viewer payload (about 1 MB once base64 encoded). */
const UI_RUNTIME_CHUNK_BYTES = 768 * 1024;

/** A slice of dist/runtime/<name>.gz (the viewers scripts/build.mjs keeps out of app.html). */
export function readUiRuntimeChunk(name, offset = 0, runtimeDir = join(dirname(resolveAppHtmlPath()), 'runtime')) {
  if (!UI_RUNTIME_NAMES.includes(name)) throw new Error('Unknown UI runtime payload');
  const file = readFileSync(join(runtimeDir, `${name}.gz`));
  const start = Math.max(0, Math.min(file.length, offset));
  return {
    name,
    offset: start,
    total: file.length,
    data: file.subarray(start, start + UI_RUNTIME_CHUNK_BYTES).toString('base64'),
  };
}

function loadAppHtml() {
  const htmlPath = resolveAppHtmlPath();
  if (!existsSync(htmlPath)) {
    throw new Error(`Sidekick UI bundle not found at ${htmlPath}. Run "npm run build" first.`);
  }
  return readFileSync(htmlPath, 'utf-8');
}

function isUsableDir(p) {
  if (!p) return false;
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

async function getClientRoots(mcpServer) {
  try {
    const caps = mcpServer.server.getClientCapabilities?.();
    if (!caps?.roots) return [];
    let rootsTimer;
    const res = await Promise.race([
      mcpServer.server.listRoots(),
      new Promise((_, reject) => {
        rootsTimer = setTimeout(() => reject(new Error('roots timeout')), 1500);
      }),
    ]).finally(() => clearTimeout(rootsTimer));
    const roots = [];
    for (const r of res?.roots || []) {
      if (typeof r?.uri !== 'string' || !r.uri.startsWith('file://')) continue;
      try {
        const fsPath = fileURLToPath(r.uri);
        if (isUsableDir(fsPath)) {
          roots.push({
            path: resolveWorkspaceRoot(fsPath),
            name: r.name || basename(fsPath),
          });
        }
      } catch {
        // Skip invalid root URI
      }
    }
    return roots;
  } catch {
    return [];
  }
}

function getConversationMeta(extra) {
  const meta = extra?._meta;
  if (!meta || typeof meta !== 'object') return { conversationId: null, artifactsDir: null, meta: null };
  const conversationId =
    (typeof meta['antigravity.google/conversation_id'] === 'string' && meta['antigravity.google/conversation_id']) ||
    (typeof meta['antigravity.google/root_conversation_id'] === 'string' &&
      meta['antigravity.google/root_conversation_id']) ||
    null;
  const artifactsDir =
    (typeof meta['antigravity.google/artifacts_dir'] === 'string' && meta['antigravity.google/artifacts_dir']) ||
    (conversationId && /^[0-9a-f-]{8,}$/i.test(conversationId)
      ? join(homedir(), '.gemini', 'antigravity', 'brain', conversationId)
      : null);
  return { conversationId, artifactsDir, meta };
}

function normalizeRootList(paths) {
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    if (!isUsableDir(p)) continue;
    const real = resolveWorkspaceRoot(p);
    if (!seen.has(real)) {
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

async function resolveDefaultWorkspaces(
  mcpServer,
  stateStore,
  explicitPath,
  extra,
  { persist = true, allowEmptyGlobal = false, liftExplicit = false } = {},
) {
  const { conversationId, artifactsDir, meta } = getConversationMeta(extra);
  const clientRoots = await getClientRoots(mcpServer);
  const home = realpathSync(homedir());
  const metaWorkspaces = normalizeRootList(extractWorkspacesFromMeta(meta));
  const nonHomeRoots = clientRoots.filter((r) => r.path !== home).map((r) => r.path);
  let convProjectRoots = [];
  if (conversationId && metaWorkspaces.length === 0) {
    convProjectRoots = normalizeRootList(await resolveConversationProjectWorkspaces(conversationId));
  }
  const configuredRoots =
    metaWorkspaces.length > 0
      ? metaWorkspaces
      : convProjectRoots.length > 0
        ? convProjectRoots
        : nonHomeRoots;

  const pack = (workspaces, workspaceSource, extraFields = {}) => ({
    workspaces,
    workspace: workspaces[0] || '',
    clientRoots,
    configuredRoots,
    workspaceSource,
    terminalDefaultCwd: resolveTerminalDefaultCwd({
      workspaces,
      configuredRoots,
      workspaceSource,
    }),
    conversationId,
    ...extraFields,
  });

  if (explicitPath) {
    const rawList = Array.isArray(explicitPath) ? explicitPath : [explicitPath];
    const resolved = rawList.map((p) => resolveWorkspaceRoot(p));
    let roots = resolved;
    if (liftExplicit) {
      if (
        convProjectRoots.length > 0 &&
        resolved.every((r) => convProjectRoots.some((pf) => r === pf || r.startsWith(pf + sep)))
      ) {
        roots = convProjectRoots;
      } else {
        roots = normalizeRootList(resolveConfiguredProjectWorkspaces(resolved, { configuredRoots }));
      }
    }
    const finalRoots = roots.length > 0 ? roots : resolved;
    const sameAsConvProject =
      convProjectRoots.length > 0 &&
      finalRoots.length === convProjectRoots.length &&
      finalRoots.every((r, i) => r === convProjectRoots[i]);
    if (persist) {
      stateStore.recordWorkspace(finalRoots, conversationId, { pinned: !sameAsConvProject });
    }
    return pack(finalRoots, 'explicit');
  }

  // Check user-pinned conversation workspace(s) BEFORE host metadata so 2s sync never reverts manual selection
  const saved = stateStore.load();
  if (conversationId && saved.conversationRoots[conversationId]?.length) {
    const pinnedRoots = normalizeRootList(saved.conversationRoots[conversationId]);
    if (pinnedRoots.length > 0) {
      return pack(pinnedRoots, 'pinned');
    }
  }

  if (metaWorkspaces.length > 0) {
    if (persist) stateStore.recordWorkspace(metaWorkspaces, conversationId, { pinned: false });
    return pack(metaWorkspaces, 'meta');
  }

  // Global left-sidebar launch has no conversation context: start empty like a code editor
  if (allowEmptyGlobal && !conversationId) {
    return pack([], 'empty', { conversationId: null, empty: true });
  }

  // Honor the conversation's Antigravity Project Folders (`Manage project folders and settings -> Folders`)
  if (convProjectRoots.length > 0) {
    if (persist) stateStore.recordWorkspace(convProjectRoots, conversationId, { pinned: false });
    return pack(convProjectRoots, 'project');
  }

  // Honor host Project Settings Folders (nonHomeRoots) before transcript inference
  if (nonHomeRoots.length > 0) {
    if (persist) stateStore.recordWorkspace(nonHomeRoots, conversationId, { pinned: false });
    return pack(nonHomeRoots, 'clientRoots');
  }

  const rawInferred = normalizeRootList(inferWorkspacesFromArtifactsDir(artifactsDir));
  const inferred = normalizeRootList(resolveConfiguredProjectWorkspaces(rawInferred, { configuredRoots }));
  if (inferred.length > 0) {
    if (persist) stateStore.recordWorkspace(inferred, conversationId, { pinned: false });
    return pack(inferred, 'inferred');
  }

  if (clientRoots.length > 0) {
    return pack([clientRoots[0].path], 'clientRoots');
  }

  if (saved.activeWorkspace && isUsableDir(saved.activeWorkspace)) {
    const active = resolveWorkspaceRoot(saved.activeWorkspace);
    const multi = normalizeRootList(saved.activeWorkspaces || []);
    return pack(multi.length > 0 ? multi : [active], 'saved');
  }

  const cwd = process.cwd();
  const pluginRoot = realpathSync(resolve(__dirname, '..'));
  if (cwd && cwd !== '/' && isUsableDir(cwd)) {
    const realCwd = realpathSync(cwd);
    if (realCwd !== pluginRoot && realCwd !== home) {
      if (persist) stateStore.recordWorkspace([realCwd], conversationId, { pinned: false });
      return pack([realCwd], 'cwd');
    }
  }

  return pack([home], 'home');
}

function isBlockedSystemDir(dirPath, platform = process.platform) {
  const clean = resolve(dirPath);
  if (platform === 'win32') {
    const root = resolve(clean.slice(0, 3));
    const winDir = resolve(process.env.SystemRoot || 'C:\\Windows');
    return clean === root || clean.toLowerCase() === winDir.toLowerCase() || clean.toLowerCase().startsWith(`${winDir.toLowerCase()}\\`);
  }
  const blocked = new Set(['/', '/bin', '/sbin', '/etc', '/usr', '/var', '/System', '/Library', '/private/etc', '/private/var']);
  return blocked.has(clean);
}

async function resolveValidatedTerminalTarget({ cwd, explicitWs, server, stateStore, extra }) {
  if (typeof cwd === 'string' && /[\x00-\x1f\x7f]/.test(cwd)) {
    throw new Error('Invalid control characters in cwd.');
  }
  const resolved = await resolveDefaultWorkspaces(server, stateStore, explicitWs, extra, {
    persist: false,
    allowEmptyGlobal: true,
    liftExplicit: false,
  });
  const hasRealWorkspace =
    Boolean(explicitWs) ||
    ['pinned', 'meta', 'project', 'clientRoots', 'inferred', 'saved', 'cwd'].includes(resolved.workspaceSource);
  const allowedRoots = hasRealWorkspace ? resolved.workspaces : [];
  const rawCwd = typeof cwd === 'string' ? cwd.trim() : '';

  let targetCwd = '';
  if (rawCwd) {
    const expanded = expandHome(rawCwd);
    const isRel = !expanded.startsWith('/') && !/^[A-Za-z]:[/\\]/.test(expanded);
    if (isRel) {
      if (!allowedRoots.length) {
        throw new Error('workspace_path is required when passing a relative cwd.');
      }
      targetCwd = resolveInsideWorkspace(allowedRoots[0], expanded);
      if (!existsSync(targetCwd) || !statSync(targetCwd).isDirectory()) {
        throw new Error(`Path is not an existing directory: ${targetCwd}`);
      }
    } else {
      targetCwd = resolveWorkspaceRoot(expanded);
    }
    if (allowedRoots.length > 0) {
      const inside = allowedRoots.some((r) => targetCwd === r || targetCwd.startsWith(`${r}${sep}`));
      if (!inside) {
        throw new Error(`cwd (${targetCwd}) must be inside the active workspace.`);
      }
    } else if (isBlockedSystemDir(targetCwd)) {
      throw new Error(`Refusing to open terminal in system directory: ${targetCwd}`);
    }
  } else {
    targetCwd = resolved.terminalDefaultCwd || resolved.workspaces[0] || '';
    if (!targetCwd) {
      throw new Error('workspace_path or cwd is required.');
    }
  }

  return {
    cwd: targetCwd,
    explicitCwd: Boolean(rawCwd),
    projectRoot: resolved.workspaces[0] || targetCwd,
    projectRoots: resolved.workspaces.length ? resolved.workspaces : [targetCwd],
  };
}

function findMatchingTask(taskQuery, searchDirs = []) {
  const q = String(taskQuery || '').trim();
  if (!q) return null;
  const uniqueDirs = [...new Set(searchDirs.filter(Boolean))];
  const { groups } = listWorkspaceTasks(uniqueDirs);
  for (const grp of groups) {
    const match = grp.tasks.find((t) => t.id === q || t.name === q);
    if (match) return { ...match, workspace: grp.workspace };
  }
  return null;
}

function toPublicGit(git) {
  return {
    isRepo: git.isRepo,
    branch: git.branch,
    upstream: git.upstream,
    ahead: git.ahead,
    behind: git.behind,
    hasCommits: Boolean(git.hasCommits),
    totalChanges: git.totalChanges,
    staged: git.staged,
    unstaged: git.unstaged,
    merged: git.merged || [],
  };
}

// Explorer listing options (files.exclude) come from the persisted UI settings
let explorerListingOptions = () => ({ filesExclude: DEFAULT_FILES_EXCLUDE });

async function listDirectoryAnnotated(root, relPath, gitMap) {
  const data = listDirectory(root, relPath, gitMap);
  data.entries = await annotateListing(root, data.entries, explorerListingOptions());
  return data;
}

async function buildRootEntry(workspacePath) {
  const { git, gitMap } = await getWorkspaceGitMap(workspacePath);
  const listing = await listDirectoryAnnotated(workspacePath, '', gitMap);
  return {
    workspace: workspacePath,
    name: basename(workspacePath) || workspacePath,
    entries: listing.entries,
    git: toPublicGit(git),
  };
}

const EMPTY_GIT = {
  isRepo: false,
  branch: '',
  upstream: '',
  ahead: 0,
  behind: 0,
  hasCommits: false,
  totalChanges: 0,
  staged: [],
  unstaged: [],
  merged: [],
};

function formatParentDisplay(p, home) {
  const parent = dirname(p);
  if (parent === home) return '~';
  if (parent.startsWith(`${home}/`)) return `~/${parent.slice(home.length + 1)}`;
  return parent;
}

async function buildWorkspaceSnapshot(workspaceOrList, stateStore, clientRoots, extras = {}) {
  const list = Array.isArray(workspaceOrList)
    ? workspaceOrList.filter(Boolean)
    : workspaceOrList
      ? [workspaceOrList]
      : [];
  const state = stateStore.load();
  const home = realpathSync(homedir());
  const recentWorkspaces = state.recentWorkspaces.map((p) => ({
    path: p,
    name: basename(p) || p,
    parentDisplay: formatParentDisplay(p, home),
  }));
  const enrichedClientRoots = (clientRoots || []).map((r) => ({
    ...r,
    parentDisplay: r.parentDisplay || formatParentDisplay(r.path, home),
  }));

  if (list.length === 0) {
    return {
      workspace: '',
      name: '',
      entries: [],
      git: { ...EMPTY_GIT },
      roots: [],
      gitRepos: [],
      recentWorkspaces,
      clientRoots: enrichedClientRoots,
      uiSession: null,
      settings: stateStore.getSettings(),
      empty: true,
      ...extras,
    };
  }

  const roots = await Promise.all(list.map((w) => buildRootEntry(w)));
  const rootGitMap = new Map(roots.map((r) => [r.workspace, r.git]));
  const discoveredPaths = [];
  const seenRepo = new Set();
  for (const w of list) {
    for (const repoPath of discoverGitRepos(w, { maxDepth: 2, maxRepos: 24 })) {
      if (!seenRepo.has(repoPath)) {
        seenRepo.add(repoPath);
        discoveredPaths.push(repoPath);
      }
    }
  }
  const gitRepos = await Promise.all(
    discoveredPaths.map(async (repoPath) => {
      const existingGit = rootGitMap.get(repoPath);
      const git = existingGit?.isRepo ? existingGit : toPublicGit(await getGitStatus(repoPath));
      return {
        workspace: repoPath,
        name: basename(repoPath) || repoPath,
        git,
      };
    }),
  );

  const primary = roots[0];
  return {
    workspace: primary.workspace,
    name: primary.name,
    entries: primary.entries,
    git: primary.git,
    roots,
    gitRepos,
    recentWorkspaces,
    clientRoots: enrichedClientRoots,
    uiSession: stateStore.getUiSession?.(primary.workspace) || null,
    uiSessionRev: stateStore.getUiSessionState?.(primary.workspace)?.rev || 0,
    settings: stateStore.getSettings(),
    empty: false,
    ...extras,
  };
}

function okResult(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function modelResult(summary, data) {
  let json = JSON.stringify(data, null, 2);
  if (json.length > 48000) {
    json = `${json.slice(0, 48000)}\n... (truncated)`;
  }
  return {
    content: [{ type: 'text', text: `${summary}\n\n${json}` }],
    structuredContent: data,
  };
}

function errorResult(err) {
  const msg = err instanceof Error ? err.message : String(err);
  const detail = err instanceof Error && typeof err.detail === 'string' && err.detail.trim() ? err.detail.trim() : '';
  return {
    isError: true,
    content: [{ type: 'text', text: msg }],
    structuredContent: { error: msg, ...(detail ? { detail } : {}) },
  };
}

export function computeRootsSignature(roots, gitRepos = []) {
  if (!Array.isArray(roots) || !roots.length) return '';
  const rootSet = new Set(roots.map((r) => r.workspace));
  const rootSig = roots
    .map((r) => {
      const g = r.git || {};
      const entrySig = (r.entries || [])
        .map((e) => `${e.name}:${e.type}:${e.gitStatus || ''}:${e.gitDirty ? 1 : 0}`)
        .join(',');
      return `${r.workspace}#${g.isRepo ? 1 : 0}:${g.branch || ''}:${g.ahead || 0}:${g.behind || 0}:${g.staged?.length || 0}:${g.unstaged?.length || 0}:${g.merged?.length || 0}#${entrySig}`;
    })
    .join('|');
  const extraRepos = Array.isArray(gitRepos)
    ? gitRepos.filter((r) => r?.workspace && !rootSet.has(r.workspace))
    : [];
  if (!extraRepos.length) return rootSig;
  const repoSig = extraRepos
    .map((r) => {
      const g = r.git || {};
      return `${r.workspace}#${g.branch || ''}:${g.ahead || 0}:${g.behind || 0}:${g.staged?.length || 0}:${g.unstaged?.length || 0}:${g.merged?.length || 0}`;
    })
    .join('|');
  return `${rootSig}||${repoSig}`;
}

export class WorkspaceWatchPool {
  constructor({ fallbackMs = 30000 } = {}) {
    this.fallbackMs = fallbackMs;
    this.entries = new Map();
    this.lastRootsKey = '';
    this.lastSignature = '';
  }

  _ignoreEvent(filename) {
    if (!filename) return false;
    const norm = String(filename).replace(/\\/g, '/');
    return (
      norm === '.DS_Store' ||
      norm.endsWith('/.DS_Store') ||
      norm === 'node_modules' ||
      norm.startsWith('node_modules/') ||
      norm.includes('/node_modules/') ||
      norm.startsWith('.git/objects/') ||
      norm.includes('/.git/objects/') ||
      norm.startsWith('.git/logs/') ||
      norm.includes('/.git/logs/')
    );
  }

  _ensure(root) {
    let entry = this.entries.get(root);
    if (entry) return entry;
    entry = { watchers: [], dirty: true, lastSnapshotAt: 0, watched: false, scanning: false, selfWriteUntil: 0 };
    const markDirty = (_event, filename) => {
      if (this._ignoreEvent(filename)) return;
      // Our own `git status` may refresh .git/index (and emit `.git` dir mtime events on Windows);
      // that is not a user edit, while external `git add` outside the scan window still counts.
      const norm = String(filename || '').replace(/\\/g, '/');
      if ((entry.scanning || Date.now() < entry.selfWriteUntil) && (norm === '.git' || /^(\.git\/)?index(\.lock)?$/.test(norm))) return;
      entry.dirty = true;
    };
    const onError = () => {
      entry.watched = false;
      entry.dirty = true;
    };
    try {
      // shortcut: Linux fs.watch is non-recursive here, so deep subdir edits fall back to fallbackMs (30s) or focus sync; upgrade with recursive inotify if Linux deep live-sync is needed
      const recursive = process.platform === 'darwin' || process.platform === 'win32';
      const w = watch(root, { recursive, persistent: false }, markDirty);
      w.on('error', onError);
      entry.watchers.push(w);
      if (!recursive && existsSync(join(root, '.git'))) {
        try {
          const gw = watch(join(root, '.git'), { persistent: false }, markDirty);
          gw.on('error', () => {});
          entry.watchers.push(gw);
        } catch {
          // Ignore optional .git watcher failure
        }
      }
      entry.watched = true;
    } catch {
      entry.watched = false;
    }
    this.entries.set(root, entry);
    return entry;
  }

  syncWatchedRoots(roots) {
    const keep = new Set(roots);
    for (const [root, entry] of this.entries) {
      if (!keep.has(root)) {
        for (const w of entry.watchers) {
          try {
            w.close();
          } catch {}
        }
        this.entries.delete(root);
      }
    }
    for (const root of roots) this._ensure(root);
  }

  isClean(roots, currentSignature, now = Date.now()) {
    if (!roots.length || !currentSignature) return false;
    for (const root of roots) {
      const entry = this.entries.get(root);
      if (!entry || !entry.watched || entry.dirty) return false;
      if (now - entry.lastSnapshotAt >= this.fallbackMs) return false;
    }
    return this.lastRootsKey === roots.join('\0') && this.lastSignature === currentSignature;
  }

  beginSnapshot(roots) {
    this.syncWatchedRoots(roots);
    // Clear dirty before scanning so edits arriving mid-scan re-arm dirty
    for (const root of roots) {
      const entry = this.entries.get(root);
      if (entry) {
        entry.dirty = false;
        entry.scanning = true;
      }
    }
  }

  finishSnapshot(roots, signature, now = Date.now()) {
    this.lastRootsKey = roots.join('\0');
    this.lastSignature = signature;
    for (const root of roots) {
      const entry = this.entries.get(root);
      if (entry) {
        entry.lastSnapshotAt = now;
        entry.scanning = false;
        // fs events are delivered asynchronously: keep ignoring our own index refresh briefly
        entry.selfWriteUntil = Date.now() + 800;
      }
    }
  }

  dispose() {
    for (const entry of this.entries.values()) {
      for (const w of entry.watchers) {
        try {
          w.close();
        } catch {}
      }
    }
    this.entries.clear();
  }
}

function serveStreamWithRanges(req, res, { size, mime, createStream }) {
  const baseHeaders = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  };
  const pipeStream = (opts) => {
    const rs = createStream(opts);
    const cleanup = () => {
      try {
        rs.destroy?.();
      } catch {
        // already destroyed
      }
    };
    res.on('close', cleanup);
    rs.on('error', () => {
      res.off('close', cleanup);
      if (!res.headersSent) res.writeHead(404);
      res.destroy();
    });
    rs.pipe(res);
  };
  const rangeHeader = req.headers.range;
  if (rangeHeader && size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    if (!m) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    let start = m[1] ? Number.parseInt(m[1], 10) : 0;
    let end = m[2] ? Number.parseInt(m[2], 10) : size - 1;
    if (!m[1] && m[2]) {
      start = Math.max(0, size - Number.parseInt(m[2], 10));
      end = size - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= size || end < start) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    end = Math.min(end, size - 1);
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeStream({ start, end });
    return;
  }
  res.writeHead(200, { ...baseHeaders, 'Content-Length': size });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  pipeStream();
}

export function createSidekickServer(
  dataDir,
  { terminalManager: extTermManager = null, sftpManager: extSftpManager = null, onReloadBackend = null } = {},
) {
  const stateStore = new WorkspaceStateStore(dataDir);
  // Database / file limits follow the persisted settings (Settings → Database, Files & Preview)
  dbLimits.setSource(() => stateStore.getSettings());
  fileLimits.setSource(() => stateStore.getSettings());
  const searchJobs = new SearchJobs();
  const replaceUndo = new ReplaceUndoStore();
  explorerListingOptions = () => {
    const raw = stateStore.getSettings()?.filesExclude;
    return { filesExclude: typeof raw === 'string' ? raw : DEFAULT_FILES_EXCLUDE };
  };
  const hostStore = new HostStore(dataDir);
  const snippetStore = new SnippetStore(dataDir);
  const tunnelStore = new TunnelStore(dataDir);
  const dbStore = new DbConnectionStore(dataDir);
  const dbManager = new DbManager(dbStore, { hostStore });
  const dbHistory = new DbHistoryStore(dataDir);
  const termManager = extTermManager || new TerminalManager();
  const taskPins = new TaskPinStore(dataDir);
  // Containers from the last full snapshot: lets the quick task_status poll keep Compose ports in "project"
  let lastContainers = [];
  async function servicesSnapshot(workspaces = []) {
    const ws = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
    const tasks = listWorkspaceTasks(ws);
    const compose = listComposeFiles(ws);
    const [ports, docker, table] = await Promise.all([listListeningPorts(), listDockerContainers(), readProcessTable()]);
    lastContainers = docker.containers || [];
    ports.ports = await classifyPorts(ports.ports, { workspaces: ws, termManager, table, containers: lastContainers });
    return { tasks, ports, docker, compose, runs: taskRunStatus(termManager, table), pins: taskPins.getMany(ws) };
  }
  async function servicesTaskStatus(workspaces = []) {
    const ws = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
    const [ports, table] = await Promise.all([listListeningPorts(), readProcessTable()]);
    ports.ports = await classifyPorts(ports.ports, { workspaces: ws, termManager, table, containers: lastContainers });
    return { runs: taskRunStatus(termManager, table), ports };
  }
  const wsApiManager = new WsClientManager();
  const apiHistory = new ApiHistoryStore(dataDir);
  const apiCollections = new ApiCollectionStore(dataDir);
  const globalEnv = new GlobalEnvStore(dataDir);
  termManager.registerUpgradeHandler('/ws-api', (url, wss, req, socket, head) => {
    const sessionId = url.searchParams.get('sessionId') || '';
    const since = Number(url.searchParams.get('since') || 0);
    if (!wsApiManager.sessions.has(sessionId)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsApiManager.attachBridgeClient(sessionId, ws, Number.isFinite(since) ? since : 0);
    });
  });
  // Plain file download for dragging Explorer files out to Finder / the desktop (DownloadURL). The URL travels in
  // the drag data, where any drop target can read it, so it carries a one-file ticket and never the session token.
  const DOWNLOAD_TICKET_MS = 5 * 60 * 1000;
  const downloadTickets = new Map(); // ticket -> { path, expires }
  function addDownloadTicket(ticket, workspace, relPath) {
    if (!/^[0-9a-f]{32}$/.test(ticket)) throw new Error('Invalid download ticket.');
    const path = resolveInsideWorkspace(resolveWorkspaceRoot(workspace), relPath);
    const now = Date.now();
    for (const [key, entry] of downloadTickets) {
      if (entry.expires < now || downloadTickets.size >= 200) downloadTickets.delete(key);
    }
    downloadTickets.set(ticket, { path, expires: now + DOWNLOAD_TICKET_MS });
  }
  termManager.registerHttpHandler('/download', (url, req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    try {
      const entry = downloadTickets.get(url.searchParams.get('ticket') || '');
      if (!entry || entry.expires < Date.now()) {
        res.writeHead(401);
        res.end();
        return;
      }
      const target = entry.path;
      const st = statSync(target);
      if (!st.isFile()) {
        res.writeHead(404);
        res.end();
        return;
      }
      const name = basename(target);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const rs = createReadStream(target);
      rs.on('error', () => {
        if (!res.headersSent) res.writeHead(404);
        res.destroy();
      });
      rs.pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  }, { ownAuth: true });
  termManager.registerHttpHandler('/media', (url, req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    try {
      const ws = resolveWorkspaceRoot(url.searchParams.get('workspace') || '');
      const relPath = url.searchParams.get('relPath') || '';
      const target = resolveInsideWorkspace(ws, relPath);
      const extMatch = /\.[^.]+$/.exec(target.toLowerCase())?.[0] || '';
      const mediaInfo = MEDIA_MIME_BY_EXT[extMatch];
      if (!mediaInfo) {
        res.writeHead(415);
        res.end();
        return;
      }
      const st = statSync(target);
      if (!st.isFile()) {
        res.writeHead(404);
        res.end();
        return;
      }
      serveStreamWithRanges(req, res, {
        size: st.size,
        mime: mediaInfo.mime,
        createStream: (opts) => createReadStream(target, opts),
      });
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  // Office files (docx/xlsx/pptx/…) → PDF through a local LibreOffice, cached; the UI shows the PDF with pdf.js
  termManager.registerHttpHandler('/office-pdf', async (url, req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    try {
      const ws = resolveWorkspaceRoot(url.searchParams.get('workspace') || '');
      const relPath = url.searchParams.get('relPath') || '';
      const target = resolveInsideWorkspace(ws, relPath);
      if (!isOfficeConvertible(target)) {
        res.writeHead(415);
        res.end();
        return;
      }
      if (!statSync(target).isFile()) {
        res.writeHead(404);
        res.end();
        return;
      }
      let pdfPath;
      try {
        pdfPath = await convertOfficeToPdf(target);
      } catch (err) {
        res.writeHead(err?.code === 'NO_SOFFICE' ? 501 : 500, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        res.end(String(err?.message || 'Conversion failed').slice(0, 400));
        return;
      }
      serveStreamWithRanges(req, res, {
        size: statSync(pdfPath).size,
        mime: 'application/pdf',
        createStream: (opts) => createReadStream(pdfPath, opts),
      });
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  const OFFICE_RAW_MIME_BY_EXT = {
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.docm': 'application/vnd.ms-word.document.macroEnabled.12',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
    '.xltx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.template',
  };
  // Raw bytes of OOXML documents (.docx/.docm/.xlsx/.xlsm/.xltx) so the UI can render them in-process (no LibreOffice, no network)
  termManager.registerHttpHandler('/office-raw', (url, req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    try {
      const ws = resolveWorkspaceRoot(url.searchParams.get('workspace') || '');
      const target = resolveInsideWorkspace(ws, url.searchParams.get('relPath') || '');
      const mime = OFFICE_RAW_MIME_BY_EXT[extname(target).toLowerCase()];
      if (!mime) {
        res.writeHead(415);
        res.end();
        return;
      }
      const st = statSync(target);
      if (!st.isFile()) {
        res.writeHead(404);
        res.end();
        return;
      }
      serveStreamWithRanges(req, res, {
        size: st.size,
        mime,
        createStream: (opts) => createReadStream(target, opts),
      });
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  // Opt-in: temporary public link (Cloudflare tunnel) so Microsoft's online viewer can fetch one Office file
  // Agent terminal input waits here for the user's answer (see agent_policy.mjs)
  let lastTerminalPollAt = 0;
  const allowRules = new AllowRules(join(dataDir, 'agent-terminal-rules.json'));
  const approvals = new ApprovalBroker({
    timeoutMs: Number(process.env.SIDEKICK_APPROVAL_TIMEOUT_MS) || 50_000,
    hasViewer: () => (termManager.controlClients?.size || 0) > 0 || Date.now() - lastTerminalPollAt < 15_000,
    onChange: (pending) => termManager.broadcastControl?.({ type: 'agent_approvals', approvals: pending }),
  });
  termManager.approvalSource = () => approvals.list();

  function assertAgentAccess(session) {
    if (session.kind === 'ssh') {
      if (session.agentAccess) return;
      throw new Error('The agent has no access to this SSH session. The user can turn on "Allow Agent Access" for that tab in Sidekick.');
    }
    if (!session.createdByAgent && /^(?:ssh|mosh|mosh-client|telnet)(?:\.exe)?$/i.test(termManager.foregroundProcess(session))) {
      throw new Error('This terminal has a remote shell that the user started by hand; the agent has no access to it.');
    }
  }

  /** Resolves when the input may be typed. `session` is null for a command that starts a new terminal. */
  async function authorizeAgentInput({ session = null, cwd, project, title, command, complete = true, signal }) {
    const kind = session?.kind || 'local';
    const dir = session?.cwd || cwd || '';
    const root = session?.projectKey || project || dir;
    let clean = true;
    if (session) {
      clean =
        !session.lineDirty &&
        (kind === 'ssh'
          ? session.sshState === 'connected'
          : session.createdByAgent && isIdleShell(termManager.foregroundProcess(session)));
    }
    const destructive = detectDestructiveCommand(command)?.reason || '';
    const verdict = evaluateAgentInput({
      mode: stateStore.getSettings()?.agentTerminalMode,
      kind,
      command,
      complete,
      clean,
      // A running shell may have changed directory, so remembered commands only start new terminals
      remembered: !session && allowRules.has(root, dir, command),
    });
    if (verdict.allow) return;
    const decision = await approvals.request(
      {
        command: visibleCommand(command),
        cwd: dir,
        project: root,
        kind,
        title: session?.title || title || '',
        submit: complete || /[\r\n]$/.test(command),
        destructive,
        canRemember: verdict.canRemember && !session && !destructive,
      },
      { signal },
    );
    if (decision === 'always') allowRules.add(root, dir, command);
  }

  /** Docker and process actions from the agent follow the same Agent Commands setting as terminal input. */
  async function authorizeAgentServiceAction({ action, containerId, pid, signal }, abortSignal) {
    const isKill = action === 'kill_port';
    if (isKill && !(Number.isInteger(pid) && pid > 1 && pid !== process.pid)) throw new Error('Invalid PID.');
    if (!isKill && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(containerId || '')) throw new Error('Invalid Docker container ID.');
    if (stateStore.getSettings()?.agentTerminalMode === 'free') return;
    // What the PID or container id stands for, so the user can decide; best effort only
    let detail = '';
    try {
      if (isKill) {
        const mine = (await listListeningPorts()).ports.filter((p) => p.pid === pid);
        detail = mine.length ? `${mine[0].command}, listening on port ${mine.map((p) => p.port).join(', ')}` : 'Not a process that is listening on a port';
      } else {
        const found = (await listDockerContainers()).containers.find((c) => c.name === containerId || c.id.startsWith(containerId));
        if (found) detail = `${found.name} (${found.image}) · ${found.status}`;
      }
    } catch {
      // the dialog still shows the exact action
    }
    const force = isKill && signal === 'SIGKILL';
    await approvals.request(
      {
        kind: 'service',
        heading: isKill ? 'Agent wants to terminate a process' : 'Agent wants to change a Docker container',
        command: isKill ? `kill -${force ? 'KILL' : 'TERM'} ${pid}` : `docker ${action.slice('docker_'.length)} ${containerId}`,
        cwd: visibleCommand(detail),
        submit: true,
        destructive: force ? 'the process is stopped at once, without cleanup' : '',
        canRemember: false,
      },
      { signal: abortSignal },
    );
  }

  const publicShare = new PublicFileShare();
  const stopPublicShare = () => publicShare.stop();
  process.once('exit', stopPublicShare);
  termManager.registerHttpHandler('/office-share', async (url, req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    const json = (status, body) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(body));
    };
    try {
      const ws = resolveWorkspaceRoot(url.searchParams.get('workspace') || '');
      const target = resolveInsideWorkspace(ws, url.searchParams.get('relPath') || '');
      if (!isOfficeConvertible(target) || !statSync(target).isFile()) {
        json(415, { error: 'Not an Office file.' });
        return;
      }
      json(200, await publicShare.share(target));
    } catch (err) {
      json(err?.code === 'NO_CLOUDFLARED' ? 501 : err?.code ? 502 : 404, { error: String(err?.message || 'Share failed').slice(0, 400) });
    }
  });
  const sftpManager = extSftpManager || new SftpManager();
  const MAX_SFTP_IMAGE_STREAM_BYTES = 25 * 1024 * 1024;
  termManager.registerHttpHandler('/sftp-media', async (url, req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    try {
      const connId = url.searchParams.get('connId') || '';
      const remotePath = url.searchParams.get('remotePath') || '';
      const clean = posix.normalize(remotePath);
      if (!connId || !remotePath) {
        res.writeHead(400);
        res.end();
        return;
      }
      const extMatch = posix.extname(clean).toLowerCase();
      const imageMime = IMAGE_MIME_BY_EXT[extMatch] || null;
      const mediaInfo = MEDIA_MIME_BY_EXT[extMatch] || null;
      const mime = imageMime || mediaInfo?.mime;
      if (!mime) {
        res.writeHead(415);
        res.end();
        return;
      }
      const { client } = sftpManager._getConn(connId);
      const st = await client.stat(clean);
      if (!st.isFile) {
        res.writeHead(404);
        res.end();
        return;
      }
      const size = Number(st.size) || 0;
      if (imageMime && size > MAX_SFTP_IMAGE_STREAM_BYTES) {
        res.writeHead(413);
        res.end();
        return;
      }
      serveStreamWithRanges(req, res, {
        size,
        mime,
        createStream: (opts) => client.createReadStream(clean, opts),
      });
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  const portForwards = new PortForwardManager();
  termManager.sessionLogDir = join(dataDir, 'session-logs');
  const watchPool = new WorkspaceWatchPool();
  const buildTrackedSnapshot = async (workspaceOrList, clientRoots, extras = {}) => {
    const list = Array.isArray(workspaceOrList)
      ? workspaceOrList.filter(Boolean)
      : workspaceOrList
        ? [workspaceOrList]
        : [];
    watchPool.beginSnapshot(list);
    let snapshot;
    try {
      snapshot = await buildWorkspaceSnapshot(list, stateStore, clientRoots, extras);
    } catch (err) {
      for (const root of list) {
        const entry = watchPool.entries.get(root);
        if (entry) {
          entry.scanning = false;
          entry.dirty = true;
        }
      }
      throw err;
    }
    watchPool.finishSnapshot(
      snapshot.roots.map((r) => r.workspace),
      computeRootsSignature(snapshot.roots, snapshot.gitRepos),
    );
    return snapshot;
  };
  const server = new McpServer(
    { name: 'sidekick', version: SIDEKICK_VERSION },
    { capabilities: { tools: {}, resources: {} } },
  );

  const staticWsOrigin = termManager.getWsOrigin();
  const buildUiMeta = (origin) => {
    const httpOrigin = origin ? origin.replace(/^ws:/, 'http:') : null;
    return {
      ui: {
        prefersBorder: false,
        ...(origin ? { csp: {
          connectDomains: [origin, httpOrigin],
          resourceDomains: [httpOrigin],
          // local PDF viewer + (opt-in) Microsoft's online Office viewer, which redirects between regional hosts
          frameDomains: [httpOrigin, 'https://*.officeapps.live.com'],
        } } : {}),
      },
    };
  };

  registerAppResource(
    server,
    'Sidekick UI',
    APP_URI,
    {
      description: 'Lightweight right-sidebar Project Explorer, Code Search, Source Control, SSH/SFTP, and Terminal UI.',
      _meta: buildUiMeta(staticWsOrigin),
    },
    async () => {
      let origin = termManager.getWsOrigin();
      if (!origin) {
        try {
          const info = await termManager.ensureWsServer();
          origin = info?.origin || null;
        } catch {
          // Terminal falls back to MCP IPC polling if local WS cannot bind
        }
      }
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: loadAppHtml(),
            _meta: buildUiMeta(origin),
          },
        ],
      };
    },
  );

  registerAppTool(
    server,
    'open_sidekick',
    {
      title: 'Sidekick',
      description:
        'Open the Sidekick project workbench in the side panel (File Explorer & Rich Preview, Code Search, Source Control, SSH Hosts & SFTP, WireGuard VPN, API Client, Database Monitor, Services/Ports/Docker/Tasks, and Terminal). Pass workspace_path to point Sidekick at the current project directory.',
      inputSchema: {
        workspace_path: z
          .string()
          .optional()
          .describe('Absolute path to the project workspace directory to inspect.'),
        workspace_paths: z
          .array(z.string())
          .optional()
          .describe('Optional list of absolute folder paths for multi-folder projects.'),
        view: z
          .enum(['explorer', 'search', 'git', 'hosts', 'vpn', 'api', 'db', 'services', 'terminal'])
          .optional()
          .describe('Sidebar view to focus (explorer, search, git, hosts, vpn, api, db, services, or terminal). Omit to restore the last view used in this project.'),
        terminal: z
          .boolean()
          .optional()
          .describe('Open and focus the integrated Terminal Drawer.'),
        file: z
          .string()
          .optional()
          .describe('Relative file path to open immediately. Only pass it when the user explicitly asked to open that specific file (never auto-pass AGENTS.md / agent.md); omit it to keep the user\'s open tabs.'),
        query: z
          .string()
          .optional()
          .describe('Optional initial code search query when opening the search view.'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Sidekick' },
            { type: 'global', title: 'Sidekick' },
          ],
        },
      },
    },
    async (args = {}, extra) => {
      try {
        const explicit = args?.workspace_paths?.length
          ? args.workspace_paths
          : args?.workspace_path;
        const { workspaces, clientRoots, conversationId, terminalDefaultCwd } =
          await resolveDefaultWorkspaces(
            server,
            stateStore,
            explicit,
            extra,
            { persist: true, allowEmptyGlobal: true, liftExplicit: true },
          );
        const rawInitialFile = typeof args?.file === 'string' ? args.file.trim() : '';
        const initialFile =
          rawInitialFile && !/^(?:.*[/\\])?agents?\.md$/i.test(rawInitialFile)
            ? rawInitialFile
            : null;
        const initialView = args?.view && args.view !== 'terminal' ? args.view : args?.query ? 'search' : null;
        const initialTerminal = Boolean(args?.terminal || args?.view === 'terminal');
        const snapshot = await buildTrackedSnapshot(workspaces, clientRoots, {
          conversationId,
          terminalDefaultCwd,
          // No view/file/query = restore the project's shared layout instead of forcing Explorer
          initialView,
          initialTerminal,
          initialFile,
          initialQuery: args?.query || '',
        });
        const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
        const missingDeps = checkPlatformDependencies({
          hasBuiltinSqlite: nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5),
        })
          .filter((d) => !d.available)
          .map(({ id, feature, required, message }) => ({ id, feature, required, message }));
        if (missingDeps.length > 0) snapshot.missingDeps = missingDeps;
        if (snapshot.empty) {
          return okResult('Sidekick opened (no folder opened).', snapshot);
        }
        const branchNote = snapshot.git.isRepo
          ? ` (git: ${snapshot.git.branch}, ${snapshot.git.totalChanges} changes)`
          : snapshot.gitRepos?.length
            ? ` (${snapshot.gitRepos.length} git repo${snapshot.gitRepos.length > 1 ? 's' : ''} detected)`
            : '';
        return okResult(
          `Sidekick opened for ${snapshot.roots.map((r) => r.name).join(', ')} (${snapshot.workspace})${branchNote} — ${snapshot.entries.length} top-level items.`,
          snapshot,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_list_dir',
    {
      title: 'List Directory',
      description: 'List entries in a workspace directory (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        relPath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ workspace, relPath = '' }) => {
      try {
        const root = resolveWorkspaceRoot(workspace);
        const { gitMap } = await getWorkspaceGitMap(root, relPath);
        const data = await listDirectoryAnnotated(root, relPath, gitMap);
        return okResult(`Listed ${data.entries.length} items in ${data.relPath || '.'}`, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_ui_runtime',
    {
      title: 'Load UI Viewer Runtime',
      description: 'Return a chunk of the editor / PDF / Word / Excel viewer code for the Sidekick UI (UI internal helper).',
      inputSchema: {
        name: z.enum(UI_RUNTIME_NAMES),
        offset: z.number().int().min(0).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ name, offset }) => {
      try {
        const chunk = readUiRuntimeChunk(name, offset);
        return okResult(`Runtime ${name} ${chunk.offset}/${chunk.total}`, chunk);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_read_file',
    {
      title: 'Read File Preview',
      description: 'Read a text file inside the workspace (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        relPath: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ workspace, relPath }) => {
      try {
        const root = resolveWorkspaceRoot(workspace);
        const data = readWorkspaceFile(root, relPath);
        const officeConvertible = isOfficeConvertible(data.name || relPath);
        if (data.language === 'audio' || data.language === 'video' || data.language === 'pdf' || officeConvertible) {
          try {
            const srv = await termManager.ensureWsServer();
            if (srv?.origin) {
              const httpOrigin = srv.origin.replace(/^ws:/, 'http:');
              const route = officeConvertible ? 'office-pdf' : 'media';
              data.mediaUrl = `${httpOrigin}/${route}?token=${encodeURIComponent(srv.token)}&workspace=${encodeURIComponent(data.workspace)}&relPath=${encodeURIComponent(data.relPath)}`;
              if (officeConvertible && OFFICE_RAW_MIME_BY_EXT[extname(data.name || relPath).toLowerCase()]) {
                data.officeRawUrl = `${httpOrigin}/office-raw?token=${encodeURIComponent(srv.token)}&workspace=${encodeURIComponent(data.workspace)}&relPath=${encodeURIComponent(data.relPath)}`;
              }
              if (officeConvertible) {
                data.officeShareUrl = `${httpOrigin}/office-share?token=${encodeURIComponent(srv.token)}&workspace=${encodeURIComponent(data.workspace)}&relPath=${encodeURIComponent(data.relPath)}`;
              }
            }
          } catch {
            // Leave mediaUrl unset if local server cannot bind
          }
        }
        return okResult(`Read ${data.relPath} (${data.lineCount} lines)`, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_fs_mutation',
    {
      title: 'Workspace File Editor & GitLens Blame',
      description:
        'Write/save file with mtime conflict check, create file/folder, rename, duplicate, delete, or read GitLens line blame inside workspace (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        action: z.enum([
          'write',
          'create_file',
          'create_dir',
          'rename',
          'delete',
          'duplicate',
          'blame',
        ]),
        relPath: z.string(),
        newRelPath: z.string().optional(),
        content: z.string().optional(),
        expectedMtimeMs: z.number().optional(),
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      workspace,
      action,
      relPath,
      newRelPath,
      content = '',
      expectedMtimeMs,
      force = false,
    }) => {
      try {
        const root = resolveWorkspaceRoot(workspace);
        if (action === 'blame') {
          const blame = await getGitFileBlame(root, relPath);
          return okResult(`Blame for ${blame.relPath}`, blame);
        }

        let res;
        if (action === 'write') {
          res = writeWorkspaceFile(root, {
            relPath,
            content,
            expectedMtimeMs: expectedMtimeMs ?? null,
            force,
          });
          if (res.conflict) {
            return okResult(res.message, res);
          }
        } else if (action === 'create_file') {
          res = createWorkspaceEntry(root, { relPath, kind: 'file', content });
        } else if (action === 'create_dir') {
          res = createWorkspaceEntry(root, { relPath, kind: 'dir' });
        } else if (action === 'rename') {
          res = renameWorkspaceEntry(root, { oldRelPath: relPath, newRelPath: newRelPath || '' });
        } else if (action === 'delete') {
          res = deleteWorkspaceEntry(root, { relPath });
        } else if (action === 'duplicate') {
          res = duplicateWorkspaceFile(root, { relPath, targetRelPath: newRelPath || null });
        } else {
          throw new Error(`Unknown fs action: ${action}`);
        }

        const git = await getGitStatus(root);
        return okResult(`Completed ${action} on ${res.relPath || res.newRelPath || relPath}`, {
          ...res,
          git: toPublicGit(git),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // The app iframe is usually not allowed to write the clipboard; copy through the OS instead
  server.registerTool(
    'sidekick_format',
    {
      title: 'Format Document',
      description: 'Format editor content with the project or system formatter (UI internal helper).',
      inputSchema: { workspace: z.string(), relPath: z.string(), content: z.string() },
      _meta: APP_ONLY_META,
    },
    async ({ workspace, relPath, content }) => {
      try {
        const root = resolveWorkspaceRoot(workspace);
        const file = resolveInsideWorkspace(root, relPath, { allowMissing: true });
        const res = await formatContent({ root, file, content });
        return okResult(res.formatter ? `Formatted with ${res.formatter}` : res.reason, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_clipboard',
    {
      title: 'Copy Text to Clipboard',
      description: 'Write plain text to the system clipboard (UI internal helper).',
      inputSchema: { text: z.string().max(1024 * 1024) },
      _meta: APP_ONLY_META,
    },
    async ({ text }) => {
      try {
        await writeSystemClipboard(text);
        return okResult('Copied', { ok: true });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_explorer',
    {
      title: 'Explorer File Operations',
      description:
        'Explorer operations: trash/restore/delete, move, copy, import local paths, chunked upload, syntax problems, file timeline, compare (UI internal helper).',
      inputSchema: {
        action: z.enum([
          'trash',
          'restore',
          'delete_permanently',
          'move',
          'copy',
          'import_paths',
          'upload',
          'problems',
          'timeline',
          'timeline_diff',
          'compare',
          'file_server',
          'download_ticket',
        ]),
        ticket: z.string().optional(),
        workspace: z.string().optional(),
        targetWorkspace: z.string().optional(),
        relPaths: z.array(z.string()).optional(),
        items: z
          .array(
            z.object({
              relPath: z.string(),
              newRelPath: z.string().optional(),
              trashPath: z.string().nullable().optional(),
              backupId: z.string().nullable().optional(),
            }),
          )
          .optional(),
        targetDirRel: z.string().optional(),
        absPaths: z.array(z.string()).optional(),
        relPath: z.string().optional(),
        base64: z.string().optional(),
        append: z.boolean().optional(),
        isDir: z.boolean().optional(),
        overwrite: z.boolean().optional(),
        limit: z.number().int().optional(),
        hash: z.string().optional(),
        repoRoot: z.string().optional(),
        left: z.record(z.string(), z.any()).optional(),
        right: z.record(z.string(), z.any()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const ws = args.workspace || '';
        switch (args.action) {
          case 'trash':
            return okResult('Moved to Trash', await trashEntries(ws, args.relPaths || [], { dataDir }));
          case 'restore':
            return okResult('Restored', restoreEntries(ws, args.items || [], { dataDir }));
          case 'delete_permanently':
            return okResult('Deleted', deleteEntriesPermanently(ws, args.relPaths || []));
          case 'move':
            return okResult(
              'Moved',
              moveEntries(ws, args.items || [], {
                targetWorkspace: args.targetWorkspace || null,
                overwrite: Boolean(args.overwrite),
              }),
            );
          case 'copy':
            return okResult(
              'Copied',
              copyEntries(ws, args.relPaths || [], {
                targetWorkspace: args.targetWorkspace || null,
                targetDirRel: args.targetDirRel || '',
              }),
            );
          case 'import_paths':
            return okResult(
              'Imported',
              importExternalPaths(ws, args.absPaths || [], { targetDirRel: args.targetDirRel || '' }),
            );
          case 'upload':
            return okResult(
              'Uploaded chunk',
              writeUploadChunk(ws, {
                relPath: args.relPath || '',
                base64: args.base64 || '',
                append: Boolean(args.append),
                isDir: Boolean(args.isDir),
              }),
            );
          case 'problems': {
            const data = await checkProblems(ws, args.relPaths || []);
            return okResult(`Checked ${data.checked} file(s)`, data);
          }
          case 'timeline': {
            const data = await fileTimeline(ws, args.relPath || '', { limit: args.limit });
            return okResult(`${data.entries.length} timeline item(s)`, data);
          }
          case 'timeline_diff': {
            const repo = resolveWorkspaceRoot(args.repoRoot || ws);
            const rel = args.relPath || '';
            const hash = args.hash || '';
            const [rawDiff, sides] = await Promise.all([
              commitFileDiff(repo, hash, rel),
              gitFileSides(repo, { relPath: rel, mode: 'commit', hash }).catch(() => null),
            ]);
            if (sides) sides.language = detectLanguage(basename(sides.relPath));
            return okResult('Commit diff', { ...rawDiff, ...(sides ? { sides } : {}) });
          }
          case 'compare': {
            const data = await compareSides(args.left || {}, args.right || {});
            if (data.sides) data.sides.language = detectLanguage(basename(data.sides.relPath));
            return okResult('Compared', data);
          }
          case 'file_server': {
            const info = await termManager.ensureWsServer();
            return okResult('File server', {
              origin: info?.origin ? info.origin.replace(/^ws:/, 'http:') : null,
            });
          }
          case 'download_ticket': {
            addDownloadTicket(args.ticket || '', ws, args.relPaths?.[0] || '');
            return okResult('Download ticket ready', {});
          }
          default:
            throw new Error(`Unsupported explorer action: ${args.action}`);
        }
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_search',
    {
      title: 'Search Code',
      description: 'Search text or regex across files in the workspace (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        workspaces: z.array(z.string()).optional(),
        query: z.string(),
        caseSensitive: z.boolean().optional(),
        wholeWord: z.boolean().optional(),
        isRegex: z.boolean().optional(),
        includeGlob: z.string().optional(),
        excludeGlob: z.string().optional(),
        useIgnoreFiles: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      workspace,
      workspaces,
      query,
      caseSensitive = false,
      wholeWord = false,
      isRegex = false,
      includeGlob = '',
      excludeGlob = '',
      useIgnoreFiles = true,
    }) => {
      try {
        const rootList = (workspaces?.length ? workspaces : [workspace]).map((w) =>
          resolveWorkspaceRoot(w),
        );
        const searchOpts = {
          query,
          caseSensitive,
          wholeWord,
          isRegex,
          includeGlob,
          excludeGlob,
          useIgnoreFiles,
        };
        if (rootList.length === 1) {
          const data = searchWorkspace(rootList[0], searchOpts);
          return okResult(
            `Found ${data.totalMatches} matches in ${data.fileCount} files for "${query}"`,
            data,
          );
        }
        const combinedFiles = [];
        let totalMatches = 0;
        let truncated = false;
        for (const root of rootList) {
          const rName = basename(root) || root;
          const sub = searchWorkspace(root, searchOpts);
          totalMatches += sub.totalMatches;
          if (sub.truncated) truncated = true;
          for (const f of sub.files) {
            combinedFiles.push({
              ...f,
              workspace: root,
              workspaceName: rName,
              dir: f.dir ? `${rName}/${f.dir}` : rName,
            });
          }
        }
        return okResult(
          `Found ${totalMatches} matches in ${combinedFiles.length} files across ${rootList.length} folders`,
          {
            workspace: rootList[0],
            query,
            totalMatches,
            fileCount: combinedFiles.length,
            truncated,
            files: combinedFiles,
          },
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // Streaming search (ripgrep when available): start a job, then poll for files as they arrive
  server.registerTool(
    'sidekick_search_job',
    {
      title: 'Search Job',
      description: 'Start, poll or cancel a workspace search; preview or undo replacements (UI internal helper).',
      inputSchema: {
        action: z.enum(['start', 'poll', 'cancel', 'replace_preview', 'undo_replace', 'engine']),
        jobId: z.string().optional(),
        cursor: z.number().int().optional(),
        workspaces: z.array(z.string()).optional(),
        query: z.string().optional(),
        caseSensitive: z.boolean().optional(),
        wholeWord: z.boolean().optional(),
        isRegex: z.boolean().optional(),
        includeGlob: z.string().optional(),
        excludeGlob: z.string().optional(),
        useIgnoreFiles: z.boolean().optional(),
        onlyFilesByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
        workspace: z.string().optional(),
        relPath: z.string().optional(),
        replaceText: z.string().optional(),
        preserveCase: z.boolean().optional(),
        undoId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.action === 'start') {
          if (args.jobId) searchJobs.cancel(args.jobId);
          const roots = (args.workspaces || []).map((w) => {
            const root = resolveWorkspaceRoot(w);
            const only = args.onlyFilesByWorkspace ? args.onlyFilesByWorkspace[w] || args.onlyFilesByWorkspace[root] || [] : null;
            return { root, name: basename(root) || root, ...(only ? { files: only } : {}) };
          });
          const raw = stateStore.getSettings()?.filesExclude;
          const res = searchJobs.start(roots, {
            query: args.query || '',
            caseSensitive: Boolean(args.caseSensitive),
            wholeWord: Boolean(args.wholeWord),
            isRegex: Boolean(args.isRegex),
            includeGlob: args.includeGlob || '',
            excludeGlob: args.excludeGlob || '',
            useIgnoreFiles: args.useIgnoreFiles !== false,
            filesExclude: typeof raw === 'string' ? raw : DEFAULT_FILES_EXCLUDE,
          });
          return okResult(`Search started (${res.engine})`, res);
        }
        if (args.action === 'poll') {
          return okResult('Search progress', searchJobs.poll(args.jobId || '', args.cursor || 0));
        }
        if (args.action === 'cancel') {
          return okResult('Search cancelled', { cancelled: searchJobs.cancel(args.jobId || '') });
        }
        if (args.action === 'engine') {
          const { findRipgrep } = await import('./search_engine.mjs');
          const rg = findRipgrep();
          return okResult(rg ? 'ripgrep' : 'builtin', { engine: rg ? 'ripgrep' : 'builtin', path: rg });
        }
        if (args.action === 'replace_preview') {
          const root = resolveWorkspaceRoot(args.workspace || '');
          const res = replaceInWorkspace(root, {
            query: args.query || '',
            replaceText: args.replaceText || '',
            caseSensitive: Boolean(args.caseSensitive),
            wholeWord: Boolean(args.wholeWord),
            isRegex: Boolean(args.isRegex),
            preserveCase: Boolean(args.preserveCase),
            relPath: args.relPath || '',
            dryRun: true,
          });
          const p = res.previews?.[0];
          if (!p) return okResult('No matches', { relPath: args.relPath, diff: 'No matches left in this file.' });
          const diff = await compareSides(
            { workspace: root, relPath: p.relPath },
            { content: p.after, relPath: p.relPath, label: `${basename(p.relPath)} (Replace Preview)` },
          );
          if (diff.sides) diff.sides.language = detectLanguage(basename(p.relPath));
          return okResult('Replace preview', { relPath: p.relPath, replacedCount: res.replacedCount, ...diff });
        }
        if (args.action === 'undo_replace') {
          const res = replaceUndo.undo(args.undoId || '', {
            readFile: (abs) => readFileSync(abs, 'utf-8'),
            writeFile: (abs, text) => writeFileSync(abs, text, 'utf-8'),
          });
          return okResult(`Restored ${res.restored.length} file(s)`, res);
        }
        throw new Error(`Unsupported search action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_replace',
    {
      title: 'Replace in Workspace',
      description: 'Replace a single match, a file, or all matches across workspace(s) (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        workspaces: z.array(z.string()).optional(),
        query: z.string(),
        replaceText: z.string().optional(),
        caseSensitive: z.boolean().optional(),
        wholeWord: z.boolean().optional(),
        isRegex: z.boolean().optional(),
        preserveCase: z.boolean().optional(),
        includeGlob: z.string().optional(),
        excludeGlob: z.string().optional(),
        useIgnoreFiles: z.boolean().optional(),
        relPath: z.string().optional(),
        onlyFilesByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
        line: z.number().int().optional(),
        rawCol: z.number().int().optional(),
        matchLen: z.number().int().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      workspace,
      workspaces,
      query,
      replaceText = '',
      caseSensitive = false,
      wholeWord = false,
      isRegex = false,
      preserveCase = false,
      includeGlob = '',
      excludeGlob = '',
      useIgnoreFiles = true,
      relPath,
      onlyFilesByWorkspace,
      line,
      rawCol,
      matchLen,
    }) => {
      try {
        const commonOpts = {
          query,
          replaceText,
          caseSensitive,
          wholeWord,
          isRegex,
          preserveCase,
          includeGlob,
          excludeGlob,
          useIgnoreFiles,
        };
        const writes = [];
        commonOpts.onWrite = (abs, before, after) => writes.push({ abs, before, after });
        if (relPath) {
          const root = resolveWorkspaceRoot(workspace);
          const data = replaceInWorkspace(root, {
            ...commonOpts,
            relPath,
            line: line ?? null,
            rawCol: rawCol ?? null,
            matchLen: matchLen ?? null,
          });
          return okResult(
            `Replaced ${data.replacedCount} occurrence(s) in ${data.filesModified} file(s)`,
            { ...data, undoId: replaceUndo.record(writes) },
          );
        }
        const rootList = (workspaces?.length ? workspaces : [workspace]).map((w) =>
          resolveWorkspaceRoot(w),
        );
        let replacedCount = 0;
        let filesModified = 0;
        const modifiedPaths = [];
        for (const root of rootList) {
          const onlyFiles = onlyFilesByWorkspace?.[root] || null;
          if (onlyFilesByWorkspace && (!onlyFiles || onlyFiles.length === 0)) continue;
          const res = replaceInWorkspace(root, { ...commonOpts, onlyFiles });
          replacedCount += res.replacedCount;
          filesModified += res.filesModified;
          for (const p of res.modifiedPaths) modifiedPaths.push({ workspace: root, relPath: p });
        }
        return okResult(
          `Replaced ${replacedCount} occurrence(s) across ${filesModified} file(s)`,
          { replacedCount, filesModified, modifiedPaths, undoId: replaceUndo.record(writes) },
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_git_status',
    {
      title: 'Git Status',
      description: 'Get Git branch and changed files for the workspace (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ workspace }) => {
      try {
        const root = resolveWorkspaceRoot(workspace);
        const git = await getGitStatus(root);
        const { map: _omitMap, ...publicGit } = git;
        return okResult(
          git.isRepo
            ? `Branch ${git.branch}: ${git.totalChanges} changes`
            : 'Not a git repository',
          publicGit,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_git_diff',
    {
      title: 'Git Diff',
      description: 'Get unified diff for a changed or untracked file (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        relPath: z.string(),
        staged: z.boolean().optional(),
        untracked: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ workspace, relPath, staged = false, untracked = false }) => {
      try {
        const root = resolveWorkspaceRoot(workspace);
        const data = await getGitDiff(root, relPath, { staged, untracked });
        return okResult(`Diff for ${data.relPath}`, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_git_action',
    {
      title: 'Git Action',
      description:
        'Execute a Source Control action (stage, unstage, discard, commit, pull, push, sync, fetch, publish, stash, checkout, create_branch) and return updated git status (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        action: z.enum([
          'stage',
          'unstage',
          'discard',
          'commit',
          'commit_push',
          'commit_sync',
          'commit_groups',
          'pull',
          'push',
          'sync',
          'fetch',
          'publish',
          'stash',
          'stash_pop',
          'undo_last_commit',
          'checkout',
          'create_branch',
          'apply_patch',
          'op',
        ]),
        patch: z.string().optional(),
        patchTarget: z.enum(['index', 'index-reverse', 'worktree-reverse']).optional(),
        op: z.string().optional(),
        opArgs: z.record(z.string(), z.any()).optional(),
        relPaths: z.array(z.string()).optional(),
        items: z
          .array(z.object({ relPath: z.string(), untracked: z.boolean().optional() }))
          .optional(),
        all: z.boolean().optional(),
        message: z.string().optional(),
        amend: z.boolean().optional(),
        stageAll: z.boolean().optional(),
        branch: z.string().optional(),
        groups: z
          .array(
            z.object({
              message: z.string(),
              relPaths: z.array(z.string()),
              hunks: z.array(z.object({ relPath: z.string(), ids: z.array(z.string()) })).optional(),
            }),
          )
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      workspace,
      action,
      relPaths,
      items,
      all = false,
      message = '',
      amend = false,
      stageAll = false,
      branch = '',
      groups = [],
      patch = '',
      patchTarget,
      op = '',
      opArgs = {},
    }) => {
      try {
        const root = resolveWorkspaceRoot(workspace);
        let res;
        if (action === 'apply_patch') {
          res = await gitApplyPatch(root, { patch, target: patchTarget });
        } else if (action === 'op') {
          res = await gitOperation(root, op, opArgs || {});
        } else if (action === 'stage') {
          res = await gitStage(root, { relPaths, all });
        } else if (action === 'unstage') {
          res = await gitUnstage(root, { relPaths, all });
        } else if (action === 'discard') {
          res = await gitDiscard(root, { items, all });
        } else if (action === 'commit') {
          res = await gitCommit(root, { message, amend, stageAll });
        } else if (action === 'commit_push') {
          const c = await gitCommit(root, { message, amend, stageAll });
          const p = await gitSyncAction(root, 'push');
          res = { ok: true, output: `${c.output} · ${p.output}` };
        } else if (action === 'commit_sync') {
          const c = await gitCommit(root, { message, amend, stageAll });
          const s = await gitSyncAction(root, 'sync');
          res = { ok: true, output: `${c.output} · ${s.output}` };
        } else if (action === 'commit_groups') {
          res = await gitCommitGroups(root, { groups });
        } else if (action === 'checkout') {
          res = await gitCheckoutBranch(root, { branch, create: false });
        } else if (action === 'create_branch') {
          res = await gitCheckoutBranch(root, { branch, create: true });
        } else {
          res = await gitSyncAction(root, action);
        }

        const git = await getGitStatus(root);
        return okResult(res.output, {
          workspace: root,
          action,
          ok: true,
          output: res.output,
          ...(res.committed ? { committed: res.committed } : {}),
          git: toPublicGit(git),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_git_info',
    {
      title: 'Git Info',
      description: 'Read Git branches, recent commit graph log, or commit diff (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        kind: z.enum(['branches', 'log', 'show', 'log_page', 'commit_files', 'commit_details', 'file_sides', 'stashes', 'remote_url']),
        limit: z.number().int().optional(),
        skip: z.number().int().optional(),
        search: z.string().optional(),
        hash: z.string().optional(),
        relPath: z.string().optional(),
        oldRelPath: z.string().optional(),
        mode: z.enum(['unstaged', 'staged', 'untracked', 'commit', 'base', 'revision']).optional(),
        ref: z.string().optional(),
        target: z.enum(['file', 'commit', 'branch', 'repo']).optional(),
        line: z.number().int().optional(),
        endLine: z.number().int().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ workspace, kind, limit = 20, hash, skip = 0, search = '', relPath = '', oldRelPath = '', mode, ref = '', target, line = 0, endLine = 0 }) => {
      try {
        const root = resolveWorkspaceRoot(workspace);
        if (kind === 'log_page') {
          const data = await gitLogPage(root, { skip, limit, search });
          return okResult(`Loaded ${data.commits.length} commits`, data);
        }
        if (kind === 'commit_files') {
          const data = await gitCommitFiles(root, hash || '');
          return okResult(`${data.files.length} file(s) changed in ${data.shortHash}`, data);
        }
        if (kind === 'commit_details') {
          const data = await gitCommitDetails(root, hash || '');
          return okResult(data.message.split('\n')[0] || data.shortHash, data);
        }
        if (kind === 'file_sides') {
          resolveInsideWorkspace(root, relPath, { allowMissing: true });
          const data = await gitFileSides(root, { relPath, mode: mode || 'unstaged', hash, oldRelPath, ref });
          data.language = detectLanguage(basename(data.relPath));
          return okResult(`Sides for ${data.relPath}`, data);
        }
        if (kind === 'stashes') {
          const data = await gitStashList(root);
          return okResult(`${data.stashes.length} stash(es)`, data);
        }
        if (kind === 'remote_url') {
          const data = await gitRemoteUrl(root, { kind: target || 'file', relPath, line, endLine, hash });
          return okResult(data.url, data);
        }
        if (kind === 'branches') {
          const data = await gitListBranches(root);
          return okResult(`Listed ${data.local.length} local branches`, data);
        }
        if (kind === 'log') {
          const data = await gitLog(root, { limit });
          return okResult(`Loaded ${data.commits.length} recent commits`, data);
        }
        if (kind === 'show') {
          const data = await gitShowCommit(root, hash || '');
          return okResult(`Commit ${data.relPath}`, data);
        }
        throw new Error(`Unsupported git info kind: ${kind}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_git_generate_commit_msg',
    {
      title: 'Generate Commit Message',
      description: 'Generate a single commit message or a feature-grouped split commit plan from staged or working tree git changes (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        mode: z.enum(['single', 'split', 'pending', 'group']).optional(),
        batchId: z.string().optional(),
        prefix: z.string().max(80).optional(),
        relPaths: z.array(z.string()).optional(),
        hunks: z.array(z.object({ relPath: z.string(), ids: z.array(z.string()) })).optional(),
        trailer: z.string().max(200).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ workspace, mode = 'single', batchId, prefix = '', relPaths = [], hunks = [], trailer = '' }) => {
      try {
        const root = resolveWorkspaceRoot(workspace);
        const settings = stateStore.getSettings() || {};
        const language = settings.commitLanguage || 'auto';
        if (mode === 'pending') {
          const pending = pendingAgentCommitMessages.get(root) || null;
          if (pending) pendingAgentCommitMessages.delete(root);
          const pendingPlan = pendingAgentCommitPlans.get(root) || null;
          if (pendingPlan) pendingAgentCommitPlans.delete(root);
          return okResult(
            pending || pendingPlan ? 'Agent commit draft ready' : 'No agent message yet',
            { workspace: root, pending, pendingPlan },
          );
        }
        if (mode === 'group') {
          const data = await generateGroupMessage(root, { relPaths, hunks, mcpServer: server, language, trailer });
          return okResult(data.message, data);
        }
        if (mode === 'split') {
          const data = await generateCommitPlan(root, {
            mcpServer: server,
            batchId,
            batchTrailer: Boolean(settings.commitBatchTrailer),
            language,
          });
          return okResult(`Planned ${data.groups.length} commit group(s)`, data);
        }
        const data = await generateCommitMessage(root, { mcpServer: server, language, prefix });
        return okResult(data.message, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_set_workspace',
    {
      title: 'Switch Workspace',
      description: 'Switch, add, or remove workspace folder(s) and return snapshot (UI internal helper).',
      inputSchema: {
        path: z.string().optional(),
        paths: z.array(z.string()).optional(),
        mode: z.enum(['replace', 'add', 'remove', 'clear']).optional(),
        currentWorkspaces: z.array(z.string()).optional(),
        conversationId: z.string().optional(),
        pinned: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (
      {
        path: nextPath,
        paths: nextPaths,
        mode = 'replace',
        currentWorkspaces = [],
        conversationId,
        pinned = true,
      },
      extra,
    ) => {
      try {
        const convId = conversationId || getConversationMeta(extra).conversationId;
        let targetList = [];

        if (mode === 'clear') {
          targetList = [];
        } else if (nextPaths?.length) {
          targetList = nextPaths.map((p) => resolveWorkspaceRoot(p));
        } else if (nextPath) {
          const resolved = resolveWorkspaceRoot(nextPath);
          const currentResolved = normalizeRootList(currentWorkspaces);
          if (mode === 'add') {
            targetList = currentResolved.includes(resolved)
              ? currentResolved
              : [...currentResolved, resolved];
          } else if (mode === 'remove') {
            targetList = currentResolved.filter((p) => p !== resolved);
          } else {
            targetList = [resolved];
          }
        } else {
          throw new Error('Workspace path is required.');
        }

        if (targetList.length > 0) {
          stateStore.recordWorkspace(targetList, convId, { pinned });
        }
        const clientRoots = await getClientRoots(server);
        const home = realpathSync(homedir());
        const metaConfigured = normalizeRootList(extractWorkspacesFromMeta(extra?._meta));
        const configuredRoots =
          metaConfigured.length > 0
            ? metaConfigured
            : clientRoots.filter((r) => r.path !== home).map((r) => r.path);
        const snapshot = await buildTrackedSnapshot(targetList, clientRoots, {
          conversationId: convId,
          terminalDefaultCwd: resolveTerminalDefaultCwd({
            workspaces: targetList,
            configuredRoots,
            workspaceSource: pinned ? 'pinned' : 'explicit',
          }),
        });
        return okResult(
          snapshot.empty
            ? 'Closed Sidekick workspace'
            : `Switched Sidekick workspace to ${snapshot.roots.map((r) => r.name).join(', ')}`,
          snapshot,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // One live UI session per project folder: every Sidekick panel (one per conversation) saves its
  // changes here and pulls the others', so switching conversations shows the same workbench.
  server.registerTool(
    'sidekick_ui_session',
    {
      title: 'Shared UI Session',
      description: 'Save or pull the per-project Sidekick UI session shared by all conversations (UI internal helper).',
      inputSchema: {
        action: z.enum(['save', 'pull']),
        workspace: z.string(),
        instanceId: z.string().optional(),
        knownRev: z.number().int().optional(),
        session: z.any().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ action, workspace, instanceId = null, knownRev, session } = {}) => {
      try {
        if (action === 'save') {
          const expectedRev = typeof knownRev === 'number' && Number.isFinite(knownRev) ? knownRev : null;
          const res = stateStore.saveUiSession(workspace, session, { writer: instanceId, expectedRev });
          return okResult(
            res.conflict ? 'Session conflict' : res.changed ? 'Session saved' : 'Session unchanged',
            res,
          );
        }
        const cur = stateStore.getUiSessionState(workspace);
        const newer = cur.rev > (Number(knownRev) || 0) && cur.writer !== instanceId;
        return okResult(newer ? 'Session updated elsewhere' : 'Session current', {
          rev: cur.rev,
          writer: cur.writer,
          session: newer ? cur.session : null,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_sync',
    {
      title: 'Sync Active Conversation Workspace',
      description: 'Resolve and sync the workspace for the currently active conversation (UI internal helper).',
      inputSchema: {
        currentConversationId: z.string().optional(),
        currentWorkspace: z.string().optional(),
        currentWorkspaces: z.array(z.string()).optional(),
        currentSignature: z.string().optional(),
        uiSession: z.any().optional(),
        instanceId: z.string().optional(),
        knownRev: z.number().int().optional(),
        saveOnly: z.boolean().optional(),
        force: z.boolean().optional(),
        allowFallback: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (
      {
        currentConversationId,
        currentWorkspace,
        currentWorkspaces,
        currentSignature,
        uiSession,
        instanceId = null,
        knownRev,
        saveOnly = false,
        force = false,
        allowFallback = false,
      } = {},
      extra,
    ) => {
      try {
        if (uiSession && currentWorkspace) {
          const expectedRev = typeof knownRev === 'number' && Number.isFinite(knownRev) ? knownRev : null;
          stateStore.saveUiSession(currentWorkspace, uiSession, { writer: instanceId, expectedRev });
        }
        if (saveOnly) {
          return okResult('Session saved', { saved: true });
        }
        const prevList = currentWorkspaces?.length
          ? currentWorkspaces
          : currentWorkspace
            ? [currentWorkspace]
            : [];
        const { conversationId: metaConvId } = getConversationMeta(extra);
        // Global view (no conversation): stay empty until user picks a folder, and keep user's open folder(s)
        if (!metaConvId && prevList.length === 0 && !allowFallback) {
          return okResult('Workspace empty', {
            unchanged: true,
            empty: true,
            workspace: '',
            workspaces: [],
            conversationId: null,
            settings: stateStore.getSettings(),
          });
        }
        const explicitForGlobal = !metaConvId && prevList.length > 0 ? prevList : undefined;
        const { workspaces, workspace, clientRoots, conversationId, terminalDefaultCwd } =
          await resolveDefaultWorkspaces(server, stateStore, explicitForGlobal, extra, {
            persist: false,
            allowEmptyGlobal: !allowFallback,
          });
        const sameRoots =
          prevList.length === workspaces.length &&
          prevList.every((p, idx) => p === workspaces[idx]);

        if (
          !force &&
          sameRoots &&
          (!conversationId || conversationId === currentConversationId)
        ) {
          if (!currentSignature || workspaces.length === 0) {
            return okResult('Workspace unchanged', {
              unchanged: true,
              empty: workspaces.length === 0,
              workspace,
              workspaces,
              terminalDefaultCwd,
              conversationId,
              settings: stateStore.getSettings(),
            });
          }
          if (watchPool.isClean(workspaces, currentSignature)) {
            return okResult('Workspace unchanged', {
              unchanged: true,
              workspace,
              workspaces,
              terminalDefaultCwd,
              conversationId,
              settings: stateStore.getSettings(),
            });
          }
          const snapshot = await buildTrackedSnapshot(workspaces, clientRoots, {
            conversationId,
            terminalDefaultCwd,
            gitOrFsChanged: true,
          });
          if (computeRootsSignature(snapshot.roots, snapshot.gitRepos) === currentSignature) {
            return okResult('Workspace unchanged', {
              unchanged: true,
              workspace,
              workspaces,
              terminalDefaultCwd,
              conversationId,
              settings: stateStore.getSettings(),
            });
          }
          return okResult(`Synced git/files for ${snapshot.roots.map((r) => r.name).join(', ')}`, snapshot);
        }
        if (workspaces.length > 0) {
          stateStore.recordWorkspace(workspaces, conversationId, { pinned: false });
        }
        const snapshot = await buildTrackedSnapshot(workspaces, clientRoots, {
          conversationId,
          terminalDefaultCwd,
        });
        return okResult(
          snapshot.empty
            ? 'Synced empty Sidekick workspace'
            : `Synced Sidekick to ${snapshot.roots.map((r) => r.name).join(', ')}`,
          snapshot,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_settings',
    {
      title: 'Sidekick Settings',
      description: 'Read or persist Sidekick UI preferences in dataDir (UI internal helper).',
      inputSchema: {
        action: z.enum(['get', 'save']),
        settings: z.record(z.string(), z.unknown()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ action, settings } = {}) => {
      try {
        if (action === 'save') {
          const clean = sanitizeSettings({ ...stateStore.getSettings(), ...(settings || {}) });
          stateStore.saveSettings(clean);
          return okResult('Saved Sidekick settings', { settings: clean });
        }
        return okResult('Loaded Sidekick settings', {
          settings: stateStore.getSettings(),
          instanceId: SERVER_INSTANCE_ID,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  async function executePluginReload({
    currentWorkspace,
    currentWorkspaces,
    uiSession,
    instanceId = null,
    knownRev,
    rebuild = true,
    restartServer = false,
    preferProcessRestart = false,
  } = {}, extra) {
    if (uiSession && currentWorkspace) {
      const expectedRev = typeof knownRev === 'number' && Number.isFinite(knownRev) ? knownRev : null;
      stateStore.saveUiSession(currentWorkspace, uiSession, { writer: instanceId, expectedRev });
    }
    const pluginRoot = resolve(__dirname, '..');
    const buildRes = rebuild
      ? await rebuildPluginUi(pluginRoot)
      : { rebuilt: false, reason: 'Rebuild skipped' };
    const processRestartSupported = canRefreshMcpServer();
    const inProcessSupported = Boolean(onReloadBackend?.canReload);
    const useProcessRestart = Boolean(
      restartServer && preferProcessRestart && processRestartSupported,
    );
    const useInProcessReload = Boolean(
      restartServer && !useProcessRestart && inProcessSupported,
    );
    const restartSupported = inProcessSupported || processRestartSupported;
    const restartScheduled = Boolean(
      restartServer && (useInProcessReload || processRestartSupported),
    );
    const restartMode = useInProcessReload
      ? 'in-process'
      : restartScheduled
        ? 'process'
        : null;

    let preparedReload = null;
    if (useInProcessReload) {
      preparedReload = await onReloadBackend.prepare();
    }

    // When the server is about to reload, skip the (slow) snapshot: the UI reloads
    // itself from the new server anyway. Answer first, swap/restart a moment later.
    let snapshot = null;
    if (!restartScheduled) {
      const explicit = currentWorkspaces?.length ? currentWorkspaces : currentWorkspace;
      const { workspaces, clientRoots, conversationId, terminalDefaultCwd } =
        await resolveDefaultWorkspaces(
          server,
          stateStore,
          explicit,
          extra,
          { persist: false, allowEmptyGlobal: true },
        );
      snapshot = await buildTrackedSnapshot(workspaces, clientRoots, {
        conversationId,
        terminalDefaultCwd,
      });
    }
    if (useInProcessReload && preparedReload) {
      const timer = setTimeout(() => {
        preparedReload.commit().catch((err) => {
          console.error('[sidekick] In-process reload failed:', err?.message || err);
        });
      }, 30);
      timer.unref?.();
    } else if (restartScheduled) {
      const timer = setTimeout(() => {
        refreshMcpServer({ serverName: 'sidekick_sidekick' }).catch((err) => {
          console.error('[sidekick] RefreshMcpServers failed:', err?.message || err);
        });
      }, 400);
      timer.unref?.();
    }
    return {
      ...buildRes,
      restartSupported,
      restartScheduled,
      restartMode,
      instanceId: SERVER_INSTANCE_ID,
      snapshot,
    };
  }

  server.registerTool(
    'sidekick_reload_plugin',
    {
      title: 'Reload Sidekick Plugin',
      description:
        'Rebuild Sidekick UI bundle (if in source checkout), refresh workspace state, and optionally schedule an MCP server restart (UI internal helper).',
      inputSchema: {
        currentWorkspace: z.string().optional(),
        currentWorkspaces: z.array(z.string()).optional(),
        uiSession: z.any().optional(),
        instanceId: z.string().optional(),
        knownRev: z.number().int().optional(),
        rebuild: z.boolean().optional(),
        restartServer: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args = {}, extra) => {
      try {
        const res = await executePluginReload(args, extra);
        return okResult(
          res.rebuilt ? 'Sidekick UI rebuilt and plugin reloaded' : 'Sidekick plugin reloaded',
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_check_update',
    {
      title: 'Check Sidekick Updates',
      description: 'Check whether a newer Sidekick update is available on the configured remote (UI internal helper).',
      inputSchema: {
        force: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ force = false } = {}) => {
      try {
        const status = await checkPluginUpdate(resolve(__dirname, '..'), { force });
        return okResult(
          status.updateAvailable ? 'Sidekick update available' : 'Sidekick is up to date',
          status,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_update_plugin',
    {
      title: 'Update Sidekick Plugin',
      description:
        'Pull the latest Sidekick update from git remote, rebuild the UI bundle, and restart the MCP server (UI internal helper).',
      inputSchema: {
        currentWorkspace: z.string().optional(),
        currentWorkspaces: z.array(z.string()).optional(),
        uiSession: z.any().optional(),
        instanceId: z.string().optional(),
        knownRev: z.number().int().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ currentWorkspace, currentWorkspaces, uiSession, instanceId = null, knownRev } = {}, extra) => {
      try {
        const pluginRoot = resolve(__dirname, '..');
        const updateRes = await applyPluginUpdate(pluginRoot);
        const reloadRes = await executePluginReload(
          {
            currentWorkspace,
            currentWorkspaces,
            uiSession,
            instanceId,
            knownRev,
            rebuild: true,
            restartServer: true,
            preferProcessRestart: Boolean(updateRes.depsInstalled),
          },
          extra,
        );
        return okResult(
          updateRes.updated ? 'Sidekick updated and reloaded' : 'Sidekick is already up to date',
          {
            ...reloadRes,
            ...updateRes,
          },
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_ui_bundle',
    {
      title: 'Sidekick UI Bundle',
      description: 'Return the current Sidekick UI HTML bundle for in-place view reload (UI internal helper).',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const html = loadAppHtml();
        return {
          content: [{ type: 'text', text: `Sidekick UI bundle (${html.length} chars)` }],
          structuredContent: { html, instanceId: SERVER_INSTANCE_ID },
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_git_clone',
    {
      title: 'Clone Git Repository',
      description: 'Clone a Git repository URL into a chosen local parent directory (UI internal helper).',
      inputSchema: {
        url: z.string(),
        parentDir: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ url, parentDir }) => {
      try {
        const res = await gitCloneRepository(url, parentDir);
        return okResult(`Cloned ${res.repoName} into ${res.targetDir}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_browse_fs',
    {
      title: 'Browse Directories',
      description:
        'Browse local directories, open native OS folder picker, reveal a path in the OS file manager, or open with default app (UI internal helper).',
      inputSchema: {
        path: z.string().optional(),
        action: z.enum(['list', 'reveal', 'open', 'pick_folder']).optional(),
        prompt: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ path: startPath, action = 'list', prompt = 'Open Folder' }) => {
      try {
        if (action === 'pick_folder') {
          const expanded = expandHome(startPath || '');
          const defaultDir =
            expanded && isUsableDir(resolve(expanded)) ? realpathSync(resolve(expanded)) : homedir();
          const promptText = String(prompt || 'Open Folder').slice(0, 120);

          if (process.platform === 'darwin') {
            try {
              const { stdout } = await execFileAsync(
                '/usr/bin/osascript',
                [
                  '-e',
                  'on run argv',
                  '-e',
                  'set defLoc to POSIX file (item 1 of argv)',
                  '-e',
                  'set promptText to item 2 of argv',
                  '-e',
                  'activate',
                  '-e',
                  'set chosen to choose folder with prompt promptText default location defLoc',
                  '-e',
                  'return POSIX path of chosen',
                  '-e',
                  'end run',
                  defaultDir,
                  promptText,
                ],
                { timeout: 120000 },
              );
              const picked = stdout.trim().replace(/\/+$/, '') || '/';
              return okResult(`Selected ${picked}`, {
                ok: true,
                supported: true,
                cancelled: false,
                path: picked,
              });
            } catch (err) {
              const msg = `${err?.stderr || ''} ${err?.message || ''}`;
              if (msg.includes('-128') || /user canceled/i.test(msg)) {
                return okResult('Folder selection cancelled', {
                  ok: true,
                  supported: true,
                  cancelled: true,
                  path: null,
                });
              }
              throw err;
            }
          }

          if (process.platform === 'win32') {
            const ps = [
              'Add-Type -AssemblyName System.Windows.Forms;',
              '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
              '$d.Description = $env:SK_PICK_PROMPT;',
              '$d.SelectedPath = $env:SK_PICK_DEFAULT;',
              'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
            ].join(' ');
            const { stdout } = await execFileAsync(
              'powershell.exe',
              ['-NoProfile', '-STA', '-Command', ps],
              {
                timeout: 120000,
                env: { ...process.env, SK_PICK_PROMPT: promptText, SK_PICK_DEFAULT: defaultDir },
              },
            );
            const picked = stdout.trim();
            return okResult(picked ? `Selected ${picked}` : 'Folder selection cancelled', {
              ok: true,
              supported: true,
              cancelled: !picked,
              path: picked || null,
            });
          }

          if (process.platform === 'linux') {
            try {
              const { stdout } = await execFileAsync(
                'zenity',
                ['--file-selection', '--directory', `--title=${promptText}`, `--filename=${defaultDir}/`],
                { timeout: 120000 },
              );
              const picked = stdout.trim().replace(/\/+$/, '') || '/';
              return okResult(`Selected ${picked}`, {
                ok: true,
                supported: true,
                cancelled: false,
                path: picked,
              });
            } catch (err) {
              if (err?.code === 1) {
                return okResult('Folder selection cancelled', {
                  ok: true,
                  supported: true,
                  cancelled: true,
                  path: null,
                });
              }
              return okResult('Native folder picker unavailable', {
                ok: false,
                supported: false,
                cancelled: false,
                path: null,
                ...(err?.code === 'ENOENT'
                  ? { reason: 'Install zenity for native Linux folder dialogs (using built-in picker).' }
                  : {}),
              });
            }
          }

          return okResult('Native folder picker unavailable', {
            ok: false,
            supported: false,
            cancelled: false,
            path: null,
          });
        }

        if (action === 'reveal' || action === 'open') {
          const expanded = expandHome(startPath || '');
          if (!expanded) throw new Error('Target path is required.');
          const target = resolve(expanded);
          if (!existsSync(target)) throw new Error(`Path does not exist: ${target}`);
          if (process.platform === 'darwin') {
            const openArgs = action === 'reveal' ? ['-R', target] : [target];
            await execFileAsync('/usr/bin/open', openArgs, { timeout: 5000 });
          } else if (process.platform === 'linux') {
            const linuxTarget =
              action === 'reveal' && !statSync(target).isDirectory() ? dirname(target) : target;
            try {
              await execFileAsync('xdg-open', [linuxTarget], { timeout: 5000 });
            } catch (err) {
              throw friendlyCliError(err, 'xdg-open', 'Install xdg-utils to open or reveal files on Linux.');
            }
          } else if (process.platform === 'win32') {
            if (action === 'reveal') {
              // explorer.exe often exits with code 1 even when opening succeeds
              await execFileAsync('explorer.exe', [`/select,${target}`], { timeout: 5000 }).catch(
                (e) => {
                  if (e?.code !== 1) throw e;
                },
              );
            } else {
              await execFileAsync('cmd.exe', ['/c', 'start', '', target], { timeout: 5000 });
            }
          } else {
            throw new Error(`System ${action} is not supported on ${process.platform}.`);
          }
          return okResult(
            action === 'reveal' ? `Revealed ${target}` : `Opened ${target}`,
            { ok: true, action, path: target },
          );
        }
        const data = browseDirectories(startPath);
        return okResult(`Browsing ${data.current} (${data.dirs.length} folders)`, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_quick_files',
    {
      title: 'Quick Open File List',
      description: 'List project files for Cmd+P quick open (UI internal helper).',
      inputSchema: {
        workspace: z.string(),
        workspaces: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ workspace, workspaces }) => {
      try {
        const rootList = (workspaces?.length ? workspaces : [workspace]).map((w) =>
          resolveWorkspaceRoot(w),
        );
        if (rootList.length === 1) {
          const { files, truncated } = listAllFiles(rootList[0]);
          return okResult(`Indexed ${files.length} files`, {
            workspace: rootList[0],
            files,
            truncated,
          });
        }
        const allFiles = [];
        let truncated = false;
        const perRootMax = Math.max(300, Math.floor(1500 / rootList.length));
        for (const root of rootList) {
          const rName = basename(root) || root;
          const res = listAllFiles(root, { maxFiles: perRootMax });
          if (res.truncated) truncated = true;
          for (const f of res.files) {
            allFiles.push({
              ...f,
              workspace: root,
              workspaceName: rName,
              dir: f.dir ? `${rName}/${f.dir}` : rName,
            });
          }
        }
        return okResult(`Indexed ${allFiles.length} files across ${rootList.length} folders`, {
          workspace: rootList[0],
          files: allFiles,
          truncated,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_ssh_hosts',
    {
      title: 'SSH Hosts & Snippets Manager',
      description: 'List, save, delete, import SSH hosts and manage terminal command snippets (UI internal helper).',
      inputSchema: {
        action: z.enum([
          'list',
          'save',
          'delete',
          'import',
          'parse_quick',
          'snippet_list',
          'snippet_save',
          'snippet_delete',
          'known_list',
          'known_remove',
          'key_list',
          'key_generate',
          'key_import',
          'export',
          'test_connection',
        ]),
        id: z.string().optional(),
        label: z.string().optional(),
        ...hostOptionFields,
        lineNo: z.number().int().optional(),
        line: z.string().optional(),
        keyName: z.string().optional(),
        keyType: z.enum(['ed25519', 'rsa']).optional(),
        comment: z.string().optional(),
        passphrase: z.string().optional(),
        privateKeyText: z.string().optional(),
        hostname: z.string().optional(),
        port: z.number().int().optional(),
        username: z.string().optional(),
        identityFile: z.string().optional(),
        group: z.string().optional(),
        password: z.string().optional(),
        clearPassword: z.boolean().optional(),
        format: z.enum(['ssh_config', 'json', 'csv', 'putty', 'mobaxterm']).optional(),
        saveToDownloads: z.boolean().optional(),
        rawText: z.string().optional(),
        quickInput: z.string().optional(),
        title: z.string().optional(),
        command: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.action === 'list') {
          const data = hostStore.listAll();
          const snippets = snippetStore.list();
          return okResult(`Loaded ${data.hosts.length} SSH host(s) and ${snippets.length} snippet(s)`, {
            ...data,
            snippets,
          });
        }
        if (args.action === 'save') {
          const before = args.id ? hostStore.findById(args.id) : null;
          const saved = hostStore.saveHost(args);
          // Restart nothing silently: stop tunnels whose rule was edited or removed
          const oldRules = before?.portForwards || [];
          oldRules.forEach((rule, idx) => {
            if (JSON.stringify(rule) !== JSON.stringify(saved.portForwards?.[idx])) portForwards.stop(saved.id, idx);
          });
          const data = hostStore.listAll();
          return okResult(`Saved host ${saved.label}`, { saved, ...data });
        }
        if (args.action === 'delete') {
          if (!args.id) throw new Error('Host id is required.');
          portForwards.pruneForHost(args.id, 0);
          const res = hostStore.deleteHost(args.id);
          const data = hostStore.listAll();
          return okResult(`Deleted host ${args.id}`, { ...res, ...data });
        }
        if (args.action === 'import') {
          if (!args.format) throw new Error('Import format is required.');
          const res = hostStore.importMany(args.format, args.rawText || '');
          const data = hostStore.listAll();
          return okResult(`Imported ${res.imported} host(s)`, { ...res, ...data });
        }
        if (args.action === 'parse_quick') {
          const parsed = parseQuickConnect(args.quickInput || '', hostStore.listAll().hosts);
          return okResult(`Parsed ${parsed.label}`, { host: parsed });
        }
        if (args.action === 'export') {
          const format = ['ssh_config', 'json', 'csv'].includes(args.format) ? args.format : 'json';
          const saved = hostStore.loadSaved();
          const text = exportHosts(saved, format);
          let savedPath = null;
          if (args.saveToDownloads) {
            const dir = join(homedir(), 'Downloads');
            const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
            const ext = format === 'ssh_config' ? 'conf' : format;
            savedPath = join(dir, `sidekick-hosts-${stamp}.${ext}`);
            // wx: never overwrite; 0600: the file lists hostnames and usernames
            writeFileSync(savedPath, text, { flag: 'wx', mode: 0o600 });
          }
          return okResult(savedPath ? `Saved ${savedPath}` : `Exported ${saved.length} host(s)`, {
            format,
            text,
            count: saved.length,
            savedPath,
          });
        }
        if (args.action === 'known_list') {
          const entries = listKnownHosts();
          return okResult(`Loaded ${entries.length} known host key(s)`, { file: defaultKnownHostsFile(), entries });
        }
        if (args.action === 'known_remove') {
          const res = removeKnownHostLine({ lineNo: args.lineNo, line: args.line });
          return okResult('Removed known host key', res);
        }
        if (args.action === 'key_list') {
          const keys = listLocalSshKeys();
          return okResult(`Found ${keys.length} key(s) in ~/.ssh`, { keys });
        }
        if (args.action === 'key_generate') {
          const res = await generateSshKey({
            name: args.keyName,
            type: args.keyType || 'ed25519',
            comment: args.comment || '',
          });
          return okResult(`Generated ${res.path}`, res);
        }
        if (args.action === 'key_import') {
          const res = await importSshKey({ name: args.keyName, privateKeyText: args.privateKeyText || '' });
          return okResult(`Imported ${res.path}`, res);
        }
        if (args.action === 'snippet_list') {
          const snippets = snippetStore.list();
          return okResult(`Loaded ${snippets.length} snippet(s)`, { snippets });
        }
        if (args.action === 'snippet_save') {
          const saved = snippetStore.save(args);
          const snippets = snippetStore.list();
          return okResult(`Saved snippet ${saved.title}`, { saved, snippets });
        }
        if (args.action === 'snippet_delete') {
          if (!args.id) throw new Error('Snippet id is required.');
          const res = snippetStore.delete(args.id);
          const snippets = snippetStore.list();
          return okResult(`Deleted snippet ${args.id}`, { ...res, snippets });
        }
        if (args.action === 'test_connection') {
          const saved = args.id ? hostStore.findById(args.id) : null;
          const candidate = {
            ...(saved || {}),
            ...(args.label !== undefined ? { label: args.label } : {}),
            ...(args.hostname !== undefined ? { hostname: args.hostname } : {}),
            ...(args.port !== undefined ? { port: args.port } : {}),
            ...(args.username !== undefined ? { username: args.username } : {}),
            ...(args.identityFile !== undefined ? { identityFile: args.identityFile } : {}),
            ...(args.proxyJump !== undefined ? { proxyJump: args.proxyJump } : {}),
            ...(args.protocol !== undefined ? { protocol: args.protocol } : {}),
            ...(args.baudRate !== undefined ? { baudRate: args.baudRate } : {}),
          };
          const proto = candidate.protocol || 'ssh';
          const targetHost = String(candidate.hostname || '').trim();
          if (!targetHost) throw new Error('Hostname / IP is required.');
          const t0 = Date.now();
          if (proto === 'serial') {
            if (!existsSync(targetHost)) throw new Error(`Serial device not found: ${targetHost}`);
            return okResult(`Serial device ready: ${targetHost}`, {
              ok: true,
              protocol: 'serial',
              target: targetHost,
              durationMs: Date.now() - t0,
            });
          }
          if (proto === 'telnet' || proto === 'mosh') {
            const portNum = Number(candidate.port) || (proto === 'telnet' ? 23 : 22);
            await new Promise((resolveProbe, rejectProbe) => {
              const sock = createConnection({ host: targetHost, port: portNum });
              const timer = setTimeout(() => {
                sock.destroy();
                rejectProbe(new Error(`TCP probe timed out (${targetHost}:${portNum})`));
              }, 5000);
              sock.once('connect', () => {
                clearTimeout(timer);
                sock.destroy();
                resolveProbe();
              });
              sock.once('error', (err) => {
                clearTimeout(timer);
                rejectProbe(err);
              });
            });
            const durationMs = Date.now() - t0;
            return okResult(`TCP reachable (${targetHost}:${portNum} · ${durationMs} ms)`, {
              ok: true,
              protocol: proto,
              target: `${targetHost}:${portNum}`,
              durationMs,
            });
          }
          const res = await sftpManager.connect(candidate, {
            password: args.password || '',
            passphrase: args.passphrase || '',
            timeoutMs: 8000,
            resolveJumpHost: (spec) => {
              const name = String(spec || '').replace(/^[^@]*@/, '');
              const all = hostStore.listAll().hosts;
              return (
                all.find((h) => h.sshAlias === name) ||
                all.find((h) => h.label === name) ||
                all.find((h) => h.hostname === name) ||
                null
              );
            },
          });
          await sftpManager.disconnect(res.connId).catch(() => {});
          const durationMs = Date.now() - t0;
          return okResult(
            `SSH handshake OK (${res.target}${res.via ? ` via ${res.via}` : ''} · ${durationMs} ms)`,
            {
              ok: true,
              protocol: 'ssh',
              target: res.target,
              via: res.via,
              durationMs,
            },
          );
        }
        throw new Error(`Unsupported ssh_hosts action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_term_open',
    {
      title: 'Open Terminal Session',
      description: 'Open a local shell or SSH terminal session backed by node-pty and local WebSocket (UI internal helper).',
      inputSchema: {
        kind: z.enum(['local', 'ssh']).optional(),
        sessionId: z.string().optional(),
        cwd: z.string().optional(),
        projectRoot: z.string().optional(),
        projectRoots: z.array(z.string()).optional(),
        forceNew: z.boolean().optional(),
        attachOnly: z.boolean().optional(),
        cols: z.number().int().optional(),
        rows: z.number().int().optional(),
        hostId: z.string().optional(),
        quickInput: z.string().optional(),
        host: sshHostInputSchema.optional(),
        title: z.string().optional(),
        customTitle: z.boolean().optional(),
        shell: z.string().max(200).optional(),
        shellIntegration: z.boolean().optional(),
        slotKey: z.string().max(160).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({
      kind = 'local',
      sessionId,
      cwd,
      projectRoot,
      projectRoots,
      forceNew = false,
      attachOnly = false,
      cols = 100,
      rows = 24,
      hostId,
      quickInput,
      host,
      title,
      customTitle = false,
      shell,
      shellIntegration = true,
      slotKey,
    }) => {
      try {
        let resolvedHost = host || null;
        if (kind === 'ssh' && !resolvedHost) {
          if (hostId) {
            resolvedHost = hostStore.findById(hostId);
            if (!resolvedHost) throw new Error('SSH host not found.');
          } else if (quickInput) {
            resolvedHost = parseQuickConnect(quickInput, hostStore.listAll().hosts);
          }
        }
        const data = await termManager.openSession({
          kind,
          sessionId,
          cwd,
          projectRoot,
          projectRoots,
          forceNew,
          attachOnly,
          cols,
          rows,
          host: resolvedHost,
          title,
          customTitle,
          shell,
          shellIntegration,
          slotKey,
        });
        if (resolvedHost && resolvedHost.id) hostStore.markUsed(resolvedHost.id);
        return okResult(`Opened terminal ${data.title}`, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_term_io',
    {
      title: 'Terminal Session IO',
      description: 'List, poll, write, resize, or close terminal sessions (UI internal helper + IPC fallback).',
      inputSchema: {
        action: z.enum(['list', 'poll', 'peek', 'write', 'resize', 'close', 'inject_host_password', 'agent_access', 'rename']),
        allow: z.boolean().optional(),
        sessionId: z.string().optional(),
        hostId: z.string().optional(),
        cursor: z.number().int().optional(),
        tail: z.number().int().min(1).max(20).optional(),
        data: z.string().optional(),
        cols: z.number().int().optional(),
        rows: z.number().int().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ action, sessionId, hostId, cursor = 0, tail = 5, data = '', cols, rows, allow }) => {
      try {
        if (action === 'list') {
          const sessions = termManager.listSessions();
          lastTerminalPollAt = Date.now();
          return okResult(`Active terminals: ${sessions.length}`, {
            sessions,
            approvals: approvals.list(),
            closedSessionIds: termManager.recentlyClosed?.() || [],
            agentEvents: termManager.listAgentEvents?.() || [],
            controlWsUrl: termManager.getControlWsUrl?.() || null,
            maxSessions: termManager.maxSessions ?? 12,
          });
        }
        if (!sessionId) throw new Error('sessionId is required.');
        if (action === 'rename') {
          const res = termManager.renameSession(sessionId, data);
          return okResult(`Renamed terminal to ${res.title}`, res);
        }
        if (action === 'agent_access') {
          const res = termManager.setAgentAccess(sessionId, allow);
          return okResult(res.agentAccess ? 'Agent access allowed' : 'Agent access revoked', res);
        }
        if (action === 'poll') {
          const res = termManager.pollSession(sessionId, cursor);
          return okResult('Polled terminal', res);
        }
        if (action === 'peek') {
          const res = termManager.readSessionLogs(sessionId, tail);
          const lines = res.output
            ? res.output
                .split('\n')
                .map((l) => l.trimEnd())
                .filter((l) => l.trim().length > 0)
                .slice(-tail)
            : [];
          return okResult('Peeked terminal output', {
            sessionId,
            lines,
            alive: res.alive,
            exitCode: res.exitCode,
          });
        }
        if (action === 'write') {
          const res = termManager.writeSession(sessionId, data);
          return okResult('Wrote terminal input', res);
        }
        if (action === 'inject_host_password') {
          const session = termManager.sessions.get(sessionId);
          const resolvedHostId = hostId || session?.hostId || '';
          if (!resolvedHostId) throw new Error('No saved host ID associated with this SSH session.');
          const pw = getHostPassword(resolvedHostId);
          if (!pw) throw new Error('No saved password found for this host.');
          const res = termManager.injectPassword(sessionId, pw);
          return okResult('Injected saved password into SSH session', res);
        }
        if (action === 'resize') {
          const res = termManager.resizeSession(sessionId, cols, rows);
          return okResult('Resized terminal', res);
        }
        if (action === 'close') {
          const res = termManager.closeSession(sessionId);
          return okResult('Closed terminal', res);
        }
        throw new Error(`Unsupported terminal action: ${action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_term_approval',
    {
      title: 'Answer Agent Terminal Approval',
      description: 'Approve or reject agent terminal input, or clear always-allowed commands (UI internal helper).',
      inputSchema: {
        action: z.enum(['list', 'decide', 'clear_rules']),
        id: z.string().optional(),
        decision: z.enum(['once', 'always', 'reject']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ action, id, decision }) => {
      try {
        if (action === 'decide') {
          if (!id || !decision) throw new Error('id and decision are required.');
          const applied = approvals.decide(id, decision);
          return okResult(applied ? 'Answered' : 'That request is no longer waiting', { applied, approvals: approvals.list() });
        }
        if (action === 'clear_rules') {
          const cleared = allowRules.count();
          allowRules.clear();
          return okResult(`Cleared ${cleared} always-allowed command(s)`, { cleared });
        }
        return okResult('Waiting approvals', { approvals: approvals.list(), rules: allowRules.count() });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_port_forward',
    {
      title: 'SSH Port Forwarding',
      description: 'Start, stop and list SSH port forwarding tunnels saved on hosts (UI internal helper).',
      inputSchema: {
        action: z.enum(['list', 'start', 'stop', 'log_dir']),
        hostId: z.string().optional(),
        index: z.number().int().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.action === 'list') {
          const tunnels = portForwards.list();
          return okResult(`${tunnels.length} tunnel(s)`, { tunnels });
        }
        if (args.action === 'log_dir') {
          return okResult('Session log folder', { dir: termManager.sessionLogDir });
        }
        if (!args.hostId || !Number.isInteger(args.index)) throw new Error('Host and rule are required.');
        if (args.action === 'start') {
          const host = hostStore.findById(args.hostId);
          if (!host) throw new Error('SSH host not found.');
          const tunnel = await portForwards.start(host, args.index);
          if (tunnel.status === 'active') hostStore.markUsed(host.id);
          return okResult(tunnel.status === 'failed' ? `Tunnel failed: ${tunnel.error}` : `Tunnel ${tunnel.description}`, {
            tunnel,
            tunnels: portForwards.list(),
          });
        }
        if (args.action === 'stop') {
          const res = portForwards.stop(args.hostId, args.index);
          return okResult('Tunnel stopped', { ...res, tunnels: portForwards.list() });
        }
        throw new Error(`Unsupported port_forward action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_sftp',
    {
      title: 'SFTP Dual-Pane Operations',
      description: 'Connect, browse local/remote folders, transfer files, and manage remote/local items via SFTP (UI internal helper).',
      inputSchema: {
        action: z.enum([
          'connect',
          'disconnect',
          'list_local',
          'list_remote',
          'check_conflicts',
          'transfer',
          'upload_chunk',
          'mkdir',
          'rename',
          'copy',
          'delete',
          'progress',
          'pause',
          'resume',
          'retry',
          'cancel',
          'clear_transfers',
          'chmod',
          'compress',
          'extract',
          'read_file',
          'write_file',
        ]),
        connId: z.string().optional(),
        srcConnId: z.string().optional(),
        dstConnId: z.string().optional(),
        hostId: z.string().optional(),
        host: sshHostInputSchema.optional(),
        mode: z.string().optional(),
        recursive: z.boolean().optional(),
        content: z.string().optional(),
        expectedMtime: z.number().optional(),
        force: z.boolean().optional(),
        useSudo: z.boolean().optional(),
        sudoPassword: z.string().optional(),
        password: z.string().optional(),
        passphrase: z.string().optional(),
        path: z.string().optional(),
        side: z.enum(['local', 'remote']).optional(),
        direction: z.enum(['upload', 'download', 'remote_to_remote', 'local_copy']).optional(),
        conflictPolicy: z.enum(['overwrite', 'skip', 'rename']).optional(),
        localPath: z.string().optional(),
        remotePath: z.string().optional(),
        srcPath: z.string().optional(),
        dstPath: z.string().optional(),
        oldPath: z.string().optional(),
        newPath: z.string().optional(),
        names: z.array(z.string()).optional(),
        archiveName: z.string().optional(),
        destDir: z.string().optional(),
        isDir: z.boolean().optional(),
        transferId: z.string().optional(),
        base64: z.string().optional(),
        append: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.action === 'connect') {
          const hostObj = args.host || (args.hostId ? hostStore.findById(args.hostId) : null);
          if (!hostObj) throw new Error('Host is required to connect SFTP.');
          const res = await sftpManager.connect(hostObj, {
            password: args.password || '',
            passphrase: args.passphrase || '',
            resolveJumpHost: (spec) => {
              const name = String(spec || '').replace(/^[^@]*@/, '');
              const all = hostStore.listAll().hosts;
              return (
                all.find((h) => h.sshAlias === name) ||
                all.find((h) => h.label === name) ||
                all.find((h) => h.hostname === name) ||
                null
              );
            },
          });
          if (hostObj.id) hostStore.markUsed(hostObj.id);
          return okResult(`Connected SFTP ${res.hostLabel}`, res);
        }
        if (args.action === 'disconnect') {
          const res = await sftpManager.disconnect(args.connId || '');
          return okResult('Disconnected SFTP', res);
        }
        if (args.action === 'list_local') {
          const res = sftpManager.listLocal(args.path);
          return okResult(`Listed local ${res.path}`, res);
        }
        if (args.action === 'list_remote') {
          const res = await sftpManager.listRemote(args.connId || '', args.path || '/');
          return okResult(`Listed remote ${res.path}`, res);
        }
        if (args.action === 'check_conflicts') {
          const res = await sftpManager.checkConflicts({
            side: args.side || 'remote',
            connId: args.connId || '',
            dirPath: args.path || '/',
            names: args.names || [],
          });
          return okResult('Conflict check complete', res);
        }
        if (args.action === 'transfer') {
          const res = sftpManager.startTransfer({
            connId: args.connId || '',
            srcConnId: args.srcConnId || '',
            dstConnId: args.dstConnId || '',
            direction: args.direction,
            localPath: args.localPath || '',
            remotePath: args.remotePath || '',
            srcPath: args.srcPath || '',
            dstPath: args.dstPath || '',
            isDir: Boolean(args.isDir),
            conflictPolicy: args.conflictPolicy || 'overwrite',
          });
          return okResult(`Started ${res.direction} for ${res.name}`, res);
        }
        if (args.action === 'progress') {
          const res = sftpManager.getTransferProgress(args.transferId);
          return okResult('Transfer status', res);
        }
        if (args.action === 'pause') {
          const res = sftpManager.pauseTransfer(args.transferId || '');
          return okResult('Transfer paused', res);
        }
        if (args.action === 'resume') {
          const res = sftpManager.resumeTransfer(args.transferId || '');
          return okResult('Transfer resumed', res);
        }
        if (args.action === 'retry') {
          const res = sftpManager.retryTransfer(args.transferId || '');
          return okResult('Transfer retried', res);
        }
        if (args.action === 'cancel') {
          const res = sftpManager.cancelTransfer(args.transferId || '');
          return okResult('Transfer cancelled', res);
        }
        if (args.action === 'clear_transfers') {
          const res = sftpManager.clearTransfers();
          return okResult('Cleared finished transfers', res);
        }
        if (args.action === 'chmod') {
          const res = await sftpManager.chmod({
            side: args.side || 'remote',
            connId: args.connId || '',
            targetPath: args.path || '',
            mode: args.mode,
            recursive: Boolean(args.recursive),
          });
          return okResult(`Changed permissions of ${res.path}`, res);
        }
        if (args.action === 'copy') {
          const res = await sftpManager.copy({
            side: args.side || 'remote',
            connId: args.connId || '',
            srcPath: args.srcPath || args.oldPath || '',
            dstPath: args.dstPath || args.newPath || '',
          });
          return okResult(`Copied to ${res.path}`, res);
        }
        if (args.action === 'compress') {
          const res = await sftpManager.compress({
            side: args.side || 'remote',
            connId: args.connId || '',
            cwd: args.path || '/',
            names: args.names || [],
            archiveName: args.archiveName || '',
          });
          return okResult(`Created archive ${res.path}`, res);
        }
        if (args.action === 'extract') {
          const res = await sftpManager.extract({
            side: args.side || 'remote',
            connId: args.connId || '',
            archivePath: args.path || '',
            destDir: args.destDir || '',
          });
          return okResult(`Extracted to ${res.path}`, res);
        }
        if (args.action === 'read_file') {
          const connId = args.connId || '';
          const res = await sftpManager.readRemoteFile({ connId, remotePath: args.remotePath || args.path });
          const name = basename(res.path);
          let mediaUrl = null;
          let imageTooLarge = Boolean(res.imageTooLarge);
          if (
            res.language === 'audio' ||
            res.language === 'video' ||
            res.language === 'pdf' ||
            (res.language === 'image' && !res.imageDataUrl && res.size <= MAX_SFTP_IMAGE_STREAM_BYTES)
          ) {
            try {
              const srv = await termManager.ensureWsServer();
              if (srv?.origin) {
                const httpOrigin = srv.origin.replace(/^ws:/, 'http:');
                mediaUrl = `${httpOrigin}/sftp-media?token=${encodeURIComponent(srv.token)}&connId=${encodeURIComponent(connId)}&remotePath=${encodeURIComponent(res.path)}`;
                if (res.language === 'image') imageTooLarge = false;
              }
            } catch {
              // Leave mediaUrl unset if local server cannot bind
            }
          }
          return okResult(`Opened ${res.path}`, {
            ...res,
            name,
            mtimeMs: res.mtime,
            truncated: false,
            readOnly: Boolean(res.binary),
            lineCount: res.binary ? 0 : res.content.split(/\r?\n/).length,
            language: res.binary ? res.language : detectLanguage(name),
            ...(mediaUrl ? { mediaUrl } : {}),
            imageTooLarge,
          });
        }
        if (args.action === 'write_file') {
          try {
            const res = await sftpManager.writeRemoteFile({
              connId: args.connId || '',
              remotePath: args.remotePath || args.path,
              content: args.content ?? '',
              expectedMtime: args.expectedMtime,
              force: Boolean(args.force),
              useSudo: Boolean(args.useSudo),
              sudoPassword: args.sudoPassword || '',
            });
            return okResult(`Saved ${res.path}`, res);
          } catch (err) {
            if (err.code === 'REMOTE_CHANGED') return okResult(err.message, { ok: false, conflict: true, message: err.message });
            if (err.code === 'PERMISSION_DENIED') {
              return okResult(err.message, { ok: false, permissionDenied: true, message: err.message });
            }
            if (err.code === 'SUDO_AUTH_REQUIRED') {
              return okResult(err.message, { ok: false, permissionDenied: true, needsSudoPassword: true, message: err.message });
            }
            throw err;
          }
        }
        if (args.action === 'upload_chunk') {
          const res = await sftpManager.uploadChunk({
            connId: args.connId || '',
            remotePath: args.remotePath || '',
            base64: args.base64 || '',
            append: Boolean(args.append),
          });
          return okResult(`Uploaded chunk (${res.bytes} bytes)`, res);
        }
        if (args.action === 'mkdir') {
          const res = await sftpManager.mkdir({
            side: args.side || 'remote',
            connId: args.connId || '',
            targetPath: args.path || '',
          });
          return okResult(`Created directory ${res.path}`, res);
        }
        if (args.action === 'rename') {
          const res = await sftpManager.rename({
            side: args.side || 'remote',
            connId: args.connId || '',
            oldPath: args.oldPath || '',
            newPath: args.newPath || '',
          });
          return okResult(`Renamed to ${res.path}`, res);
        }
        if (args.action === 'delete') {
          const res = await sftpManager.remove({
            side: args.side || 'remote',
            connId: args.connId || '',
            targetPath: args.path || '',
            isDir: Boolean(args.isDir),
          });
          return okResult(`Deleted ${res.removed}`, res);
        }
        throw new Error(`Unsupported SFTP action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_vpn',
    {
      title: 'VPN Manager',
      description:
        'Manage VPN profiles (WireGuard .conf, OpenVPN .ovpn, and macOS System VPNs like IKEv2/L2TP/IPSec), import/edit config files, toggle macOS Menu Bar VPN icon, and activate/deactivate tunnels (UI internal helper).',
      inputSchema: {
        action: z.enum([
          'status',
          'list_system',
          'import_system',
          'new_draft',
          'save',
          'get_conf',
          'delete',
          'import_files',
          'toggle',
          'start',
          'stop',
          'menubar_toggle',
          'open_settings',
          'remove_root_helper',
          'repair_network',
        ]),
        id: z.string().optional(),
        name: z.string().optional(),
        protocol: z.enum(['wireguard', 'openvpn']).optional(),
        confText: z.string().optional(),
        username: z.string().optional(),
        password: z.string().optional(),
        clearAuth: z.boolean().optional(),
        overwrite: z.boolean().optional(),
        visible: z.boolean().optional(),
        ensureMenuBar: z.boolean().optional(),
        files: z
          .array(
            z.object({
              name: z.string(),
              content: z.string().optional(),
              base64: z.string().optional(),
              isZip: z.boolean().optional(),
              protocol: z.enum(['wireguard', 'openvpn']).optional(),
            }),
          )
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.action === 'status') {
          const data = await tunnelStore.getSnapshot({
            ensureMenuBar: Boolean(args.ensureMenuBar),
          });
          const summary = data.primary
            ? `${data.primary.name}: ${data.primary.status}`
            : `VPN: ${data.tunnels.length} profile(s)`;
          return okResult(summary, data);
        }
        if (args.action === 'list_system') {
          const services = await listSystemScutilServices();
          return okResult(`Found ${services.length} macOS VPN profile(s)`, { services });
        }
        if (args.action === 'import_system') {
          if (!args.name) throw new Error('System VPN service name is required.');
          const imported = await tunnelStore.importFromSystem(args.name);
          const snap = await tunnelStore.getSnapshot({ ensureMenuBar: true });
          return okResult(`Imported ${imported.name} from macOS`, { saved: imported, ...snap });
        }
        if (args.action === 'new_draft') {
          const draft = tunnelStore.newEmptyDraft(args.protocol || 'wireguard');
          return okResult(`Generated empty ${draft.protocol} VPN draft`, draft);
        }
        if (args.action === 'save') {
          const saved = tunnelStore.saveTunnel({
            id: args.id || null,
            name: args.name || '',
            protocol: args.protocol || null,
            confText: args.confText || '',
            username: args.username,
            password: args.password || '',
            clearAuth: Boolean(args.clearAuth),
          });
          const snap = await tunnelStore.getSnapshot({ ensureMenuBar: true });
          return okResult(`Saved VPN profile ${saved.name}`, { saved, ...snap });
        }
        if (args.action === 'get_conf') {
          if (!args.id) throw new Error('Tunnel id is required.');
          const data = tunnelStore.getTunnelConf(args.id);
          return okResult(`Loaded configuration for ${data.name}`, data);
        }
        if (args.action === 'delete') {
          if (!args.id) throw new Error('Tunnel id is required.');
          const before = await tunnelStore.getSnapshot();
          const active = before.tunnels.find(
            (t) => t.id === args.id && (t.state === 'connected' || t.state === 'connecting'),
          );
          if (active) {
            try {
              await tunnelStore.controlTunnel({ id: args.id, mode: 'stop', synchronous: true });
            } catch {
              // Fall through to best-effort stop in deleteTunnel
            }
          }
          const res = tunnelStore.deleteTunnel(args.id);
          const snap = await tunnelStore.getSnapshot({ ensureMenuBar: true });
          return okResult(`Deleted tunnel ${args.id}`, { ...res, ...snap });
        }
        if (args.action === 'import_files') {
          const res = tunnelStore.importFiles(args.files || [], {
            overwrite: Boolean(args.overwrite),
          });
          const snap = await tunnelStore.getSnapshot({ ensureMenuBar: true });
          return okResult(`Imported ${res.imported} tunnel(s)`, { ...res, ...snap });
        }
        if (args.action === 'menubar_toggle') {
          const menuBar = await setMenuBarVpnVisible(Boolean(args.visible), tunnelStore.dataDir);
          const snap = await tunnelStore.getSnapshot();
          return okResult(
            menuBar.visible ? 'macOS Menu Bar VPN icon shown' : 'macOS Menu Bar VPN icon hidden',
            { ...snap, menuBar },
          );
        }
        if (args.action === 'remove_root_helper') {
          const res = await removeWgRootHelper();
          const data = await tunnelStore.getSnapshot();
          return okResult(
            res.removed ? 'Removed the Sidekick WireGuard root helper and sudoers rule' : 'Root helper was not installed',
            { ...data, removedRootHelper: res.removed },
          );
        }
        if (args.action === 'repair_network') {
          const repairedNetwork = await tunnelStore.repairNetwork();
          const data = await tunnelStore.getSnapshot();
          const n = repairedNetwork.repaired.length;
          return okResult(
            n ? `Reset DNS on ${n} network service${n === 1 ? '' : 's'}` : 'No leftover VPN DNS found',
            { ...data, repairedNetwork },
          );
        }
        if (args.action === 'open_settings') {
          const res = await openMacOsControlCenterSettings();
          return okResult('Opened macOS Control Center settings', res);
        }
        if (args.action === 'toggle' || args.action === 'start' || args.action === 'stop') {
          const data = await tunnelStore.controlTunnel({
            id: args.id || '',
            mode: args.action,
          });
          return okResult(
            `${data.action === 'start' ? 'Activating' : 'Deactivating'} ${data.targetName}`,
            data,
          );
        }
        throw new Error(`Unsupported VPN action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  const kvPairSchema = z.object({
    key: z.string(),
    value: z.string(),
    enabled: z.boolean().optional(),
    in: z.enum(['query', 'path']).optional(),
  });
  const formPairSchema = kvPairSchema.extend({
    type: z.enum(['text', 'file']).optional(),
    fileName: z.string().optional(),
    mimeType: z.string().optional(),
    fileBase64: z.string().optional(),
  });
  const apiRequestSchema = z.object({
    name: z.string().optional(),
    method: z.string().optional(),
    url: z.string().optional(),
    params: z.array(kvPairSchema).optional(),
    headers: z.array(kvPairSchema).optional(),
    auth: z
      .object({
        type: z.enum(['none', 'inherit', 'bearer', 'basic', 'apikey']).optional(),
        token: z.string().optional(),
        username: z.string().optional(),
        password: z.string().optional(),
        key: z.string().optional(),
        value: z.string().optional(),
        in: z.enum(['header', 'query']).optional(),
      })
      .optional(),
    body: z
      .object({
        mode: z.enum(['none', 'json', 'form', 'multipart', 'text']).optional(),
        raw: z.string().optional(),
        form: z.array(formPairSchema).optional(),
      })
      .optional(),
    vars: z
      .object({
        pre: z.array(kvPairSchema).optional(),
        post: z.array(kvPairSchema).optional(),
      })
      .optional(),
    assertions: z.array(kvPairSchema).optional(),
    relPath: z.string().nullable().optional(),
    seq: z.number().int().optional(),
    docs: z.string().optional(),
  });

  server.registerTool(
    'sidekick_api',
    {
      title: 'API Client (Bruno / OpenCollection + Postman UI)',
      description: 'List/get/save/delete Bruno (.bru) and OpenCollection (.yml) API requests, link local collection repos, manage environments, persist request history, import Postman v2.1 / Bruno / OpenCollection / cURL, parse/export cURL, and execute HTTP requests via Node fetch (UI internal helper).',
      inputSchema: {
        action: z.enum([
          'list',
          'get',
          'save',
          'delete',
          'import',
          'link_collection',
          'unlink_collection',
          'send',
          'parse_curl',
          'to_curl',
          'ws_connect',
          'ws_send',
          'ws_disconnect',
          'ws_poll',
          'env_get',
          'env_save',
          'env_delete',
          'global_env_get',
          'global_env_save',
          'history_list',
          'history_add',
          'history_clear',
          'rename',
          'duplicate',
          'move',
          'runtime_vars_clear',
          'run',
          'new_folder',
        ]),
        relPaths: z.array(z.string()).max(100).optional(),
        stopOnFail: z.boolean().optional(),
        newName: z.string().optional(),
        direction: z.enum(['up', 'down']).optional(),
        workspace: z.string().optional(),
        envId: z.string().optional(),
        envName: z.string().optional(),
        vars: z.record(z.string(), z.string()).optional(),
        secretKeys: z.array(z.string()).optional(),
        status: z.union([z.number().int(), z.string()]).optional(),
        durationMs: z.number().optional(),
        request: apiRequestSchema.optional(),
        folder: z.string().optional(),
        folderPath: z.string().optional(),
        importMode: z.enum(['link', 'copy']).optional(),
        collectionId: z.string().optional(),
        targetRelPath: z.string().optional(),
        relPath: z.string().optional(),
        format: z.enum(['postman', 'bru', 'opencollection', 'curl', 'folder']).optional(),
        rawText: z.string().optional(),
        fileName: z.string().optional(),
        timeoutMs: z.number().int().optional(),
        sessionId: z.string().optional(),
        payload: z.string().optional(),
        since: z.number().int().optional(),
        rejectUnauthorized: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const linked = args.workspace ? apiCollections.list(args.workspace) : [];
        if (args.action === 'list') {
          if (!args.workspace) throw new Error('Workspace path is required.');
          const data = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          const { history } = apiHistory.list(args.workspace);
          return okResult(`Loaded ${data.requests.length} API request(s)`, {
            ...data,
            history,
            globalEnv: globalEnv.preview(),
            runtimeVars: listRuntimeVars(args.workspace),
          });
        }
        if (args.action === 'get') {
          if (!args.workspace || !args.relPath) throw new Error('workspace and relPath are required.');
          const request = getWorkspaceRequest(args.workspace, args.relPath, { linkedCollections: linked });
          return okResult(`Loaded ${request.name}`, { request });
        }
        if (args.action === 'save') {
          if (!args.workspace) throw new Error('Workspace path is required.');
          const saved = saveRequestToWorkspace(args.workspace, args.request || {}, {
            folder: args.folder || '',
            targetRelPath: args.targetRelPath || '',
            linkedCollections: linked,
          });
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          return okResult(`Saved ${saved.relPath}`, { ...saved, ...col });
        }
        if (args.action === 'delete') {
          if (!args.workspace || !args.relPath) throw new Error('workspace and relPath are required.');
          const res = deleteRequestFromWorkspace(args.workspace, args.relPath, { linkedCollections: linked });
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          return okResult(`Deleted ${args.relPath}`, { ...res, ...col });
        }
        if (args.action === 'link_collection') {
          if (!args.workspace) throw new Error('workspace is required.');
          const target = args.folderPath || args.rawText || '';
          const entry = apiCollections.add(args.workspace, target);
          const nextLinked = apiCollections.list(args.workspace);
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: nextLinked, summaryOnly: true });
          return okResult(`Opened collection ${entry.name}`, {
            linked: entry,
            imported: col.requests.length,
            ...col,
          });
        }
        if (args.action === 'unlink_collection') {
          if (!args.workspace) throw new Error('workspace is required.');
          const res = apiCollections.remove(args.workspace, args.collectionId || args.folderPath || '');
          const nextLinked = apiCollections.list(args.workspace);
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: nextLinked, summaryOnly: true });
          return okResult('Removed linked collection', { ...res, ...col });
        }
        if (args.action === 'import') {
          if (!args.workspace || !args.format) throw new Error('workspace and format are required.');
          if (args.format === 'folder') {
            const target = args.folderPath || args.rawText || '';
            if (args.importMode === 'copy') {
              const res = importCollectionFolderToWorkspace(args.workspace, target);
              const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
              return okResult(`Imported ${res.imported} item(s)`, { ...res, ...col });
            }
            const entry = apiCollections.add(args.workspace, target);
            const nextLinked = apiCollections.list(args.workspace);
            const col = listWorkspaceCollections(args.workspace, { linkedCollections: nextLinked, summaryOnly: true });
            const matched = col.collections?.find((c) => c.id === entry.id || c.id.startsWith(`${entry.id}/`));
            return okResult(`Opened collection ${entry.name}`, {
              linked: entry,
              imported: matched?.count ?? col.requests.length,
              ...col,
            });
          }
          const res = importIntoWorkspace(args.workspace, {
            format: args.format,
            rawText: args.rawText || '',
            fileName: args.fileName || '',
          });
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          return okResult(`Imported ${res.imported} item(s)`, { ...res, ...col });
        }
        if (args.action === 'parse_curl') {
          const request = parseCurl(args.rawText || '');
          return okResult(`Parsed ${request.method} ${request.url}`, { request });
        }
        if (args.action === 'to_curl') {
          const curl = toCurl(args.request || {});
          return okResult('Generated cURL command', { curl });
        }
        if (args.action === 'send') {
          const res = await executeApiRequest(args.request || {}, {
            workspace: args.workspace || '',
            envId: args.envId || '',
            timeoutMs: args.timeoutMs,
            limits: resolveApiLimits(stateStore.getSettings()),
            linkedCollections: linked,
            globalEnv: globalEnv.get(),
          });
          return okResult(`${res.status} ${res.statusText} (${res.durationMs} ms)`, res);
        }
        if (args.action === 'ws_connect') {
          const res = await wsApiManager.connect(args.request || {}, {
            workspace: args.workspace || '',
            envId: args.envId || '',
            rejectUnauthorized: args.rejectUnauthorized,
            linkedCollections: linked,
            globalEnv: globalEnv.get(),
          });
          let wsUrl = null;
          try {
            const info = await termManager.ensureWsServer();
            if (info?.origin && info?.token) {
              wsUrl = `${info.origin}/ws-api?sessionId=${encodeURIComponent(res.sessionId)}&token=${encodeURIComponent(info.token)}&since=${res.cursor}`;
            }
          } catch {
            // Fall back to ws_poll if local WS bridge cannot bind
          }
          return okResult(`Connecting to ${res.url}`, { ...res, wsUrl });
        }
        if (args.action === 'ws_send') {
          if (!args.sessionId) throw new Error('sessionId is required.');
          const res = wsApiManager.send(args.sessionId, args.payload ?? '');
          return okResult('Sent WebSocket message', res);
        }
        if (args.action === 'ws_disconnect') {
          if (!args.sessionId) throw new Error('sessionId is required.');
          const res = wsApiManager.disconnect(args.sessionId);
          return okResult('Disconnected WebSocket', res);
        }
        if (args.action === 'ws_poll') {
          if (!args.sessionId) throw new Error('sessionId is required.');
          const res = wsApiManager.poll(args.sessionId, args.since || 0);
          return okResult(`Polled ${res.events.length} event(s)`, res);
        }
        if (args.action === 'global_env_get') {
          return okResult('Loaded global environment', globalEnv.get());
        }
        if (args.action === 'global_env_save') {
          const preview = globalEnv.save({ vars: args.vars || {}, secretKeys: args.secretKeys || [] });
          return okResult('Saved global environment', { globalEnv: preview });
        }
        if (args.action === 'env_get') {
          if (!args.workspace || !args.envId) throw new Error('workspace and envId are required.');
          const env = getWorkspaceEnvironment(args.workspace, args.envId, { linkedCollections: linked });
          return okResult(`Loaded environment ${env.name}`, env);
        }
        if (args.action === 'env_save') {
          if (!args.workspace) throw new Error('workspace is required.');
          const saved = saveWorkspaceEnvironment(
            args.workspace,
            {
              id: args.envId || '',
              name: args.envName || '',
              vars: args.vars || {},
              secretKeys: args.secretKeys || [],
            },
            { linkedCollections: linked },
          );
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          return okResult(`Saved environment ${saved.name}`, { saved, ...col });
        }
        if (args.action === 'env_delete') {
          if (!args.workspace || !args.envId) throw new Error('workspace and envId are required.');
          const res = deleteWorkspaceEnvironment(args.workspace, args.envId, { linkedCollections: linked });
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          return okResult(`Deleted environment ${args.envId}`, { ...res, ...col });
        }
        if (args.action === 'rename') {
          if (!args.workspace || !args.relPath) throw new Error('workspace and relPath are required.');
          const res = renameWorkspaceRequest(args.workspace, args.relPath, args.newName || '', { linkedCollections: linked });
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          return okResult(`Renamed to ${res.name}`, { ...res, ...col });
        }
        if (args.action === 'duplicate') {
          if (!args.workspace || !args.relPath) throw new Error('workspace and relPath are required.');
          const res = duplicateWorkspaceRequest(args.workspace, args.relPath, { linkedCollections: linked });
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          return okResult(`Duplicated as ${res.name}`, { ...res, ...col });
        }
        if (args.action === 'move') {
          if (!args.workspace || !args.relPath) throw new Error('workspace and relPath are required.');
          const res = moveWorkspaceRequest(args.workspace, args.relPath, args.direction, { linkedCollections: linked });
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          return okResult(res.moved ? `Moved ${args.direction}` : 'Already at the edge', { ...res, ...col });
        }
        if (args.action === 'run') {
          if (!args.workspace) throw new Error('workspace is required.');
          const res = await runWorkspaceRequests(args.workspace, args.relPaths || [], {
            envId: args.envId || '',
            timeoutMs: args.timeoutMs,
            limits: resolveApiLimits(stateStore.getSettings()),
            stopOnFail: Boolean(args.stopOnFail),
            linkedCollections: linked,
            globalEnv: globalEnv.get(),
          });
          const sum = res.summary;
          return okResult(`Ran ${sum.ran} request(s): ${sum.passed} passed, ${sum.failed} failed`, {
            ...res,
            runtimeVars: listRuntimeVars(args.workspace),
          });
        }
        if (args.action === 'new_folder') {
          if (!args.workspace) throw new Error('workspace is required.');
          const res = createWorkspaceFolder(args.workspace, args.folderPath || '');
          const col = listWorkspaceCollections(args.workspace, { linkedCollections: linked, summaryOnly: true });
          return okResult(`Created folder ${res.folder}`, { ...res, ...col });
        }
        if (args.action === 'runtime_vars_clear') {
          clearRuntimeVars(args.workspace || '');
          return okResult('Cleared runtime variables', { runtimeVars: [] });
        }
        if (args.action === 'history_list') {
          return okResult('Loaded API history', apiHistory.list(args.workspace || ''));
        }
        if (args.action === 'history_add') {
          return okResult(
            'Recorded API history',
            apiHistory.add(args.workspace || '', {
              request: args.request || {},
              status: args.status,
              durationMs: args.durationMs,
            }),
          );
        }
        if (args.action === 'history_clear') {
          return okResult('Cleared API history', apiHistory.clear(args.workspace || ''));
        }
        throw new Error(`Unsupported API client action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_db',
    {
      title: 'Database Monitor',
      description:
        'Auto-detect .env / SQLite databases, manage saved connections, list tables/collections & schemas, preview/filter rows or documents, edit data (SQL rows by primary key, MongoDB documents by _id, Redis keys), and run SQL / mongosh / Redis commands (UI internal helper).',
      inputSchema: {
        action: z.enum([
          'list_connections',
          'save_connection',
          'delete_connection',
          'import_connections',
          'test_connection',
          'list_tables',
          'table_schema',
          'preview_table',
          'run_query',
          'update_cell',
          'update_row',
          'insert_row',
          'delete_rows',
          'redis_action',
          'redis_monitor_start',
          'redis_monitor_poll',
          'redis_monitor_stop',
          'redis_select_db',
          'redis_info',
          'table_structure',
          'table_action',
          'apply_changes',
          'run_script',
          'mongo_action',
          'set_conn_prefs',
          'history_list',
          'history_clear',
          'saved_query_save',
          'saved_query_delete',
          'import_rows',
          'schema_diagram',
          'disconnect',
        ]),
        workspaces: z.array(z.string()).optional(),
        connId: z.string().optional(),
        id: z.string().optional(),
        label: z.string().optional(),
        driver: z.enum(['postgres', 'sqlite', 'mysql', 'redis', 'mongodb']).optional(),
        srv: z.boolean().optional(),
        options: z.union([z.string(), z.record(z.string(), z.any())]).optional(),
        readOnly: z.boolean().optional(),
        envTag: z.enum(['', 'local', 'dev', 'staging', 'production']).optional(),
        sshHostId: z.string().optional(),
        name: z.string().optional(),
        kind: z.string().optional(),
        cascade: z.boolean().optional(),
        changes: z
          .array(z.object({ pkFilter: z.record(z.string(), z.any()), values: z.record(z.string(), z.any()) }))
          .max(500)
          .optional(),
        mongoDb: z.string().optional(),
        query: z.string().optional(),
        projection: z.string().optional(),
        sort: z.string().optional(),
        doc: z.string().optional(),
        docId: z.any().optional(),
        ids: z.array(z.any()).max(500).optional(),
        keys: z.string().optional(),
        pipeline: z.string().optional(),
        text: z.string().optional(),
        confirm: z.string().optional(),
        db: z.union([z.string(), z.number()]).optional(),
        mongoOp: z.string().optional(),
        uri: z.string().optional(),
        host: z.string().optional(),
        port: z.number().int().optional(),
        database: z.string().optional(),
        username: z.string().optional(),
        password: z.string().optional(),
        clearPassword: z.boolean().optional(),
        ssl: z.boolean().optional(),
        sslRejectUnauthorized: z.boolean().optional(),
        filePath: z.string().optional(),
        format: z.enum(['uri', 'pgadmin', 'dbeaver', 'json', 'ndjson', 'canonical', 'csv']).optional(),
        rawText: z.string().optional(),
        schema: z.string().optional(),
        table: z.string().optional(),
        op: z.string().optional(),
        newKey: z.string().optional(),
        ttl: z.number().int().nullable().optional(),
        keyType: z.enum(['string', 'hash', 'list', 'set', 'zset']).optional(),
        field: z.string().optional(),
        member: z.string().optional(),
        score: z.number().optional(),
        position: z.enum(['head', 'tail']).optional(),
        pattern: z.string().optional(),
        maxKeys: z.number().int().optional(),
        maxTables: z.number().int().optional(),
        inferRelations: z.enum(['auto', 'on', 'off']).optional(),
        sessionId: z.string().optional(),
        since: z.number().int().optional(),
        limit: z.number().int().optional(),
        offset: z.number().int().optional(),
        orderBy: z.string().optional(),
        orderDir: z.enum(['ASC', 'DESC']).optional(),
        sql: z.string().optional(),
        column: z.string().optional(),
        value: z.any().optional(),
        isNull: z.boolean().optional(),
        pkFilter: z.record(z.string(), z.any()).optional(),
        pkFilters: z.array(z.record(z.string(), z.any())).max(500).optional(),
        values: z.record(z.string(), z.any()).optional(),
        filters: z
          .array(
            z.object({
              column: z.string(),
              op: z.string(),
              value: z.any().optional(),
            }),
          )
          .max(20)
          .optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const ws = args.workspaces || [];
        if (args.action === 'list_connections') {
          const data = dbManager.listConnections(ws);
          return okResult(`Found ${data.connections.length} database connection(s)`, data);
        }
        if (args.action === 'save_connection') {
          const saved = dbStore.saveConnection({ ...args, options: typeof args.options === 'string' ? args.options : '' });
          await dbManager.disconnect(saved.id);
          const data = dbManager.listConnections(ws);
          return okResult(`Saved connection ${saved.label}`, { saved, ...data });
        }
        if (args.action === 'delete_connection') {
          const id = args.connId || args.id;
          if (!id) throw new Error('Connection id is required.');
          await dbManager.disconnect(id);
          const res = dbStore.deleteConnection(id);
          const data = dbManager.listConnections(ws);
          return okResult(`Deleted connection ${id}`, { ...res, ...data });
        }
        if (args.action === 'import_connections') {
          if (!args.format) throw new Error('Import format is required.');
          const res = dbStore.importMany(args.format, args.rawText || '');
          const data = dbManager.listConnections(ws);
          return okResult(`Imported ${res.imported} database connection(s)`, { ...res, ...data });
        }
        if (args.action === 'test_connection') {
          const res = await dbManager.testConnection(args.connId || '', ws, args.driver || args.uri ? args : null);
          return okResult(`Connected to ${res.database} (${res.durationMs} ms)`, res);
        }
        if (args.action === 'list_tables') {
          const res = await dbManager.listTables(args.connId || '', ws, {
            pattern: args.pattern,
            maxKeys: args.maxKeys,
            database: args.database || args.mongoDb || '',
          });
          return okResult(`Loaded ${res.tables.length} table(s)`, res);
        }
        if (args.action === 'table_schema') {
          const res = await dbManager.getTableSchema(
            args.connId || '',
            { database: args.database || '', schema: args.schema || 'public', table: args.table || '' },
            ws,
          );
          return okResult(`Loaded ${res.columns.length} column(s) for ${res.table}`, res);
        }
        if (args.action === 'preview_table') {
          const res = await dbManager.previewTable(
            args.connId || '',
            {
              database: args.database || '',
              schema: args.schema || 'public',
              table: args.table || '',
              limit: args.limit,
              offset: args.offset,
              orderBy: args.orderBy || '',
              orderDir: args.orderDir || 'ASC',
              filters: args.filters || [],
              query: args.query || '',
              projection: args.projection || '',
              sort: args.sort || '',
            },
            ws,
          );
          return okResult(`Previewed ${res.rowCount} row(s) from ${res.table}`, res);
        }
        if (args.action === 'run_query' || args.action === 'run_script') {
          const t0 = Date.now();
          const params = {
            sql: args.sql || '',
            limit: args.limit,
            readOnly: Boolean(args.readOnly),
            mongoDb: args.mongoDb || '',
            database: args.database || '',
          };
          try {
            const res =
              args.action === 'run_script'
                ? await dbManager.runScript(args.connId || '', params, ws)
                : await dbManager.runQuery(args.connId || '', params, ws);
            const failed = res.results?.find((r) => r.error);
            dbHistory.add(args.connId || '', {
              sql: args.sql,
              ok: !failed,
              durationMs: res.durationMs,
              rows: res.results ? res.results.length : (res.rowCount ?? null),
              error: failed?.error,
              db: args.database || args.mongoDb || res.database || res.db || null,
            });
            return okResult(
              args.action === 'run_script' ? `Ran ${res.results.length} of ${res.statements} statement(s) (${res.durationMs} ms)` : `Query ${res.command} (${res.durationMs} ms)`,
              res,
            );
          } catch (err) {
            dbHistory.add(args.connId || '', { sql: args.sql, ok: false, durationMs: Date.now() - t0, error: err.message, db: args.database || args.mongoDb || null });
            throw err;
          }
        }
        if (args.action === 'table_structure') {
          const res = await dbManager.getTableStructure(args.connId || '', { database: args.database || '', schema: args.schema || 'public', table: args.table || '' }, ws);
          return okResult(`Loaded structure of ${res.table}`, res);
        }
        if (args.action === 'table_action') {
          const res = await dbManager.tableAction(
            args.connId || '',
            { op: args.op || '', database: args.database || '', schema: args.schema || 'public', table: args.table || '', kind: args.kind || 'table', cascade: Boolean(args.cascade) },
            ws,
          );
          return okResult(`${res.op} ${res.table} completed`, res);
        }
        if (args.action === 'apply_changes') {
          const res = await dbManager.applyChanges(
            args.connId || '',
            { database: args.database || '', schema: args.schema || 'public', table: args.table || '', changes: args.changes || [] },
            ws,
          );
          return okResult(`Saved ${res.affected} row(s) in ${res.table}`, res);
        }
        if (args.action === 'mongo_action') {
          const res = await dbManager.mongoAction(
            args.connId || '',
            {
              op: args.mongoOp || args.op || '',
              schema: args.schema || args.mongoDb || '',
              table: args.table || '',
              doc: args.doc,
              docId: args.docId,
              ids: args.ids,
              field: args.field,
              value: args.value,
              query: args.query,
              sort: args.sort,
              keys: args.keys,
              options: typeof args.options === 'object' ? args.options : {},
              name: args.name,
              newName: args.newKey || args.name,
              pipeline: args.pipeline,
              limit: args.limit,
              format: args.format,
              text: args.text,
              confirm: args.confirm,
            },
            ws,
          );
          return okResult(`MongoDB ${res.op} completed`, res);
        }
        if (args.action === 'set_conn_prefs') {
          const res = dbManager.setConnectionPrefs(args.connId || '', { readOnly: args.readOnly, envTag: args.envTag }, ws);
          const data = dbManager.listConnections(ws);
          return okResult('Updated connection settings', { ...res, ...data });
        }
        if (args.action === 'redis_select_db') {
          const res = await dbManager.redisSelectDb(args.connId || '', { db: args.db }, ws);
          return okResult(`Switched to db${res.database}`, res);
        }
        if (args.action === 'redis_info') {
          const res = await dbManager.redisInfo(args.connId || '', ws);
          return okResult('Loaded Redis server info', res);
        }
        if (args.action === 'history_list') {
          return okResult('Loaded query history', dbHistory.list(args.connId || ''));
        }
        if (args.action === 'history_clear') {
          return okResult('Cleared query history', dbHistory.clear(args.connId || ''));
        }
        if (args.action === 'saved_query_save') {
          return okResult(
            'Saved query',
            dbHistory.saveQuery({ id: args.id, name: args.name, sql: args.sql, connId: args.connId || null, driver: args.driver || '' }),
          );
        }
        if (args.action === 'saved_query_delete') {
          return okResult('Deleted saved query', dbHistory.deleteQuery(args.id || '', args.connId || ''));
        }
        if (args.action === 'update_cell') {
          const res = await dbManager.updateCell(
            args.connId || '',
            {
              database: args.database || '',
              schema: args.schema || 'public',
              table: args.table || '',
              column: args.column || '',
              value: args.value,
              isNull: Boolean(args.isNull),
              pkFilter: args.pkFilter || {},
            },
            ws,
          );
          return okResult(`Updated ${res.table}.${res.column}`, res);
        }
        if (args.action === 'update_row') {
          const res = await dbManager.updateRow(
            args.connId || '',
            {
              database: args.database || '',
              schema: args.schema || 'public',
              table: args.table || '',
              values: args.values || {},
              pkFilter: args.pkFilter || {},
            },
            ws,
          );
          return okResult(`Updated 1 row in ${res.table}`, res);
        }
        if (args.action === 'insert_row') {
          const res = await dbManager.insertRow(
            args.connId || '',
            { database: args.database || '', schema: args.schema || 'public', table: args.table || '', values: args.values || {} },
            ws,
          );
          return okResult(`Inserted ${res.affected} row(s) into ${res.table}`, res);
        }
        if (args.action === 'delete_rows') {
          const res = await dbManager.deleteRows(
            args.connId || '',
            { database: args.database || '', table: args.table || '', schema: args.schema || 'public', pkFilters: args.pkFilters || [] },
            ws,
          );
          return okResult(`Deleted ${res.affected} row(s) from ${res.table}`, res);
        }
        if (args.action === 'redis_action') {
          const res = await dbManager.redisAction(
            args.connId || '',
            {
              op: args.op || '',
              table: args.table || '',
              newKey: args.newKey || '',
              ttl: args.ttl,
              keyType: args.keyType || 'string',
              value: args.value,
              field: args.field,
              member: args.member,
              score: args.score,
              position: args.position,
            },
            ws,
          );
          return okResult(`Redis ${args.op} completed`, res);
        }
        if (args.action === 'redis_monitor_start') {
          const res = await dbManager.startRedisMonitor(args.connId || '', ws);
          return okResult('Started Redis MONITOR', res);
        }
        if (args.action === 'redis_monitor_poll') {
          const res = dbManager.pollRedisMonitor(args.sessionId || '', args.since || 0);
          return okResult(`Polled ${res.events.length} monitor event(s)`, res);
        }
        if (args.action === 'redis_monitor_stop') {
          const res = dbManager.stopRedisMonitor(args.sessionId || '');
          return okResult('Stopped Redis MONITOR', res);
        }
        if (args.action === 'import_rows') {
          const fmt = args.format === 'json' ? 'json' : 'csv';
          const res = await dbManager.importTableRows(
            args.connId || '',
            { database: args.database || '', schema: args.schema || 'public', table: args.table || '', format: fmt, rawText: args.rawText || '' },
            ws,
          );
          return okResult(`Imported ${res.inserted} row(s) into ${res.table}`, res);
        }
        if (args.action === 'schema_diagram') {
          const res = await dbManager.getSchemaDiagram(
            args.connId || '',
            { database: args.database || '', schema: args.schema || '', maxTables: args.maxTables, inferRelations: args.inferRelations },
            ws,
          );
          return okResult(`Generated ER diagram (${res.tableCount} tables)`, res);
        }
        if (args.action === 'disconnect') {
          const res = await dbManager.disconnect(args.connId || '');
          return okResult('Disconnected database', res);
        }
        throw new Error(`Unsupported database action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_services',
    {
      title: 'Services, Listening Ports, Docker & Tasks',
      description:
        'Inspect workspace scripts/tasks (package.json, Makefile, mise.toml), listening TCP ports, Docker containers and device resource usage (CPU, memory, disk, battery), or trigger port termination and container actions (UI internal helper).',
      inputSchema: {
        action: z.enum([
          'snapshot',
          'kill_port',
          'docker_start',
          'docker_stop',
          'docker_restart',
          'docker_logs',
          'system',
          'ai_usage',
          'ai_quota',
          'task_status',
          'task_stop',
          'task_key',
          'pins_set',
        ]),
        key: z.enum(['r', 'R']).optional(),
        detail: z.boolean().optional(),
        root: z.string().optional(),
        workspaces: z.array(z.string()).optional(),
        workspace: z.string().optional(),
        sessionId: z.string().optional(),
        pins: z.array(z.string()).optional(),
        pid: z.number().int().optional(),
        signal: z.enum(['SIGTERM', 'SIGKILL']).optional(),
        containerId: z.string().optional(),
        tail: z.number().int().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        if (args.action === 'snapshot') {
          const snap = await servicesSnapshot(args.workspaces || []);
          return okResult(
            `Tasks: ${snap.tasks.groups.reduce((s, g) => s + g.tasks.length, 0)}, Ports: ${snap.ports.ports.length}, Docker: ${snap.docker.containers.length}`,
            snap,
          );
        }
        if (args.action === 'task_status') {
          const res = await servicesTaskStatus(args.workspaces || []);
          return okResult(`${res.runs.filter((r) => r.running).length} task(s) running`, res);
        }
        if (args.action === 'task_stop') {
          const res = await stopTaskRun(termManager, args.sessionId || '');
          return okResult(res.stopped ? 'Task stopped' : 'Task did not stop', res);
        }
        if (args.action === 'task_key') {
          const res = sendTaskKey(termManager, args.sessionId || '', args.key || '');
          return okResult(args.key === 'R' ? 'Hot restart sent' : 'Hot reload sent', res);
        }
        if (args.action === 'pins_set') {
          const pins = taskPins.set(args.workspace || '', args.pins || []);
          return okResult(`${pins.length} pinned task(s)`, { workspace: args.workspace, pins });
        }
        if (args.action === 'ai_quota') {
          const snap = await quotaSnapshot({ force: Boolean(args.detail) });
          return okResult(snap.ok ? `AI quota (${snap.groups.length} groups)` : `AI quota unavailable (${snap.reason})`, snap);
        }
        if (args.action === 'ai_usage') {
          const snap = await aiUsageSnapshot({ dataDir, root: args.root || '' });
          return okResult(`AI usage (${snap.scope.name})`, snap);
        }
        if (args.action === 'system') {
          const snap = await systemSnapshot({ root: args.root || '', detail: Boolean(args.detail) });
          return okResult(`CPU ${snap.cpu.pct}%, memory ${snap.mem.pct}%`, snap);
        }
        if (args.action === 'kill_port') {
          const res = killPortProcess(args.pid, args.signal || 'SIGTERM');
          return okResult(`Sent ${res.signal} to PID ${res.pid}`, res);
        }
        if (
          args.action === 'docker_start' ||
          args.action === 'docker_stop' ||
          args.action === 'docker_restart'
        ) {
          const act = args.action.slice('docker_'.length);
          const res = await dockerContainerAction(args.containerId || '', act);
          return okResult(`Docker ${act} succeeded for ${res.id}`, res);
        }
        if (args.action === 'docker_logs') {
          const res = await getDockerLogs(args.containerId || '', args.tail);
          return okResult(`Loaded logs for ${res.id}`, res);
        }
        throw new Error(`Unsupported services action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // ---- Model-Accessible MCP Tools (non-duplicate capabilities backed by Sidekick) ----

  server.registerTool(
    'sidekick_commit_context',
    {
      title: 'Read Changes for a Commit Message',
      description:
        'Returns what a git commit message should describe for a repository: branch, whether staged or working-tree changes will be committed, changed files with line counts, a diff excerpt (secrets files are hidden), and the repo commit conventions/language. Pass mode="plan" when preparing a feature-grouped split commit plan (also returns suggested groups and hunk IDs). Call sidekick_set_commit_message or sidekick_set_commit_plan afterward. Read-only: it never commits.',
      inputSchema: {
        workspace_path: z.string().describe('Absolute path of the git repository (from the Sidekick request).'),
        mode: z.enum(['single', 'plan']).optional().describe('Use "plan" when preparing a multi-commit split plan; defaults to "single".'),
      },
    },
    async ({ workspace_path, mode = 'single' }) => {
      try {
        const root = resolveWorkspaceRoot(workspace_path);
        const settings = stateStore.getSettings() || {};
        const data = await buildAgentCommitContext(root, { language: settings.commitLanguage || 'auto', mode });
        return okResult(data.text, { workspace: data.workspace, language: data.language, target: data.target, mode });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_set_commit_message',
    {
      title: 'Fill Sidekick Commit Message',
      description:
        "Puts a commit message into Sidekick's Source Control commit box for the user to review. It does NOT commit. Call after sidekick_commit_context.",
      inputSchema: {
        workspace_path: z.string().describe('Absolute path of the git repository.'),
        message: z.string().min(1).max(8000).describe('The full commit message (subject, optional blank line + body).'),
      },
    },
    async ({ workspace_path, message }) => {
      try {
        const root = resolveWorkspaceRoot(workspace_path);
        const clean = String(message)
          .trim()
          .replace(/^```[a-z]*\n?/i, '')
          .replace(/\n?```$/i, '')
          .trim();
        pendingAgentCommitMessages.set(root, { message: clean, at: Date.now() });
        return okResult('Commit message placed in the Sidekick commit box. The user reviews and commits it.', { ok: true });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_set_commit_plan',
    {
      title: 'Fill Sidekick Split Commit Plan',
      description:
        "Puts a feature-grouped split commit plan into Sidekick's Source Control Split Plan panel for the user to review and execute. It does NOT commit. Call after sidekick_commit_context(mode='plan').",
      inputSchema: {
        workspace_path: z.string().describe('Absolute path of the git repository.'),
        groups: z
          .array(
            z.object({
              scope: z.string().max(40).optional().describe('Short feature scope label (e.g. "db", "terminal", "ui").'),
              message: z.string().min(1).max(8000).describe('Commit message for this group (subject + optional blank line and bullets).'),
              relPaths: z.array(z.string()).optional().describe('Whole files belonging to this commit group.'),
              hunks: z
                .array(
                  z.object({
                    relPath: z.string(),
                    ids: z.array(z.string()).min(1),
                  }),
                )
                .optional()
                .describe('Optional subset of hunks for a file split across multiple groups.'),
            }),
          )
          .min(1)
          .max(20),
      },
    },
    async ({ workspace_path, groups }) => {
      try {
        const root = resolveWorkspaceRoot(workspace_path);
        const settings = stateStore.getSettings() || {};
        const plan = await hydrateAgentCommitPlan(root, {
          groups,
          batchTrailer: Boolean(settings.commitBatchTrailer),
        });
        pendingAgentCommitPlans.set(root, { plan, at: Date.now() });
        return okResult(
          `Split commit plan (${plan.groups.length} group${plan.groups.length === 1 ? '' : 's'}) placed in Sidekick. The user reviews and commits it.`,
          { ok: true, groupCount: plan.groups.length, batchId: plan.batchId },
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_db_inspect',
    {
      title: 'Inspect Databases (Read-Only)',
      description:
        'Read-only inspection of PostgreSQL, MySQL/MariaDB, MongoDB, Redis, and SQLite databases auto-detected from workspace .env/files or saved in Sidekick. Supports listing connections (without secrets), listing tables/collections/keys, reading schemas & table structure (columns, indexes, foreign keys, referenced-by, DDL; MongoDB: sampled fields + indexes), previewing rows/documents, reading query history, and running read-only SQL, mongosh (find/aggregate/count/distinct) or Redis queries.',
      inputSchema: {
        action: z.enum([
          'list_connections',
          'list_tables',
          'table_schema',
          'table_structure',
          'preview_table',
          'run_query',
          'history',
        ]),
        workspace_path: z.string().optional().describe('Active workspace absolute path for .env/SQLite discovery.'),
        workspaces: z.array(z.string()).optional().describe('Optional list of workspace paths.'),
        connId: z.string().optional().describe('Connection ID returned by list_connections.'),
        schema: z.string().optional(),
        table: z.string().optional().describe('Table name (SQL), collection name (MongoDB, with schema = database) or key name (Redis).'),
        limit: z.number().int().optional(),
        offset: z.number().int().optional(),
        orderBy: z.string().optional(),
        orderDir: z.enum(['ASC', 'DESC']).optional(),
        sql: z.string().optional().describe('Read-only SQL query (SELECT/WITH/SHOW/EXPLAIN/DESCRIBE), read-only mongosh command (e.g. db.users.find({ active: true }).limit(20)) or read-only Redis command.'),
        database: z.string().optional().describe('Target PostgreSQL database (defaults to the connection database).'),
        mongoDb: z.string().optional().describe('MongoDB database for run_query (defaults to the connection database).'),
      },
    },
    async (args) => {
      try {
        const ws = args.workspaces?.length
          ? args.workspaces
          : args.workspace_path
            ? [args.workspace_path]
            : [];
        if (args.action === 'list_connections') {
          const data = dbManager.listConnections(ws);
          return modelResult(`Found ${data.connections.length} database connection(s)`, data);
        }
        if (args.action === 'list_tables') {
          const res = await dbManager.listTables(args.connId || '', ws, { database: args.database || '' });
          return modelResult(`Loaded ${res.tables.length} table(s)/key(s)`, res);
        }
        if (args.action === 'table_schema') {
          const res = await dbManager.getTableSchema(
            args.connId || '',
            { database: args.database || '', schema: args.schema || 'public', table: args.table || '' },
            ws,
          );
          return modelResult(`Schema for ${res.table} (${res.columns.length} columns)`, res);
        }
        if (args.action === 'table_structure') {
          const res = await dbManager.getTableStructure(
            args.connId || '',
            { database: args.database || '', schema: args.schema || 'public', table: args.table || '' },
            ws,
          );
          return modelResult(`Structure for ${res.table}`, res);
        }
        if (args.action === 'preview_table') {
          const res = await dbManager.previewTable(
            args.connId || '',
            {
              database: args.database || '',
              schema: args.schema || 'public',
              table: args.table || '',
              limit: args.limit ?? 50,
              offset: args.offset ?? 0,
              orderBy: args.orderBy || '',
              orderDir: args.orderDir || 'ASC',
            },
            ws,
          );
          return modelResult(`Previewed ${res.rowCount} row(s) from ${res.table}`, res);
        }
        if (args.action === 'run_query') {
          const res = await dbManager.runQuery(
            args.connId || '',
            { sql: args.sql || '', limit: args.limit ?? 100, readOnly: true, database: args.database || '', mongoDb: args.mongoDb || '' },
            ws,
          );
          return modelResult(`Read-only ${res.command} returned ${res.rowCount} row(s) (${res.durationMs} ms)`, res);
        }
        if (args.action === 'history') {
          const res = dbHistory.list(args.connId || '');
          return modelResult(`Loaded ${res.history.length} query history item(s)`, res);
        }
        throw new Error(`Unsupported db inspect action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_api_client',
    {
      title: 'Workspace API Client (.bru / OpenCollection + WebSocket)',
      description:
        'List, get, save, import (Postman/Bruno/OpenCollection/cURL/Folder), convert (parse_curl/to_curl), read request history, and execute HTTP or WebSocket API requests stored as Bruno .bru or OpenCollection .yml files in the workspace or linked collections. Secrets from .env/environments are masked automatically, and can only be sent to hosts already used by the workspace .bru requests or environment URLs (redirects are not followed).',
      inputSchema: {
        action: z.enum([
          'list',
          'get',
          'save',
          'import',
          'link_collection',
          'unlink_collection',
          'send',
          'parse_curl',
          'to_curl',
          'history',
          'ws_connect',
          'ws_send',
          'ws_poll',
          'ws_disconnect',
        ]),
        workspace_path: z.string().optional().describe('Workspace absolute root path.'),
        envId: z.string().optional(),
        request: apiRequestSchema.optional(),
        folder: z.string().optional(),
        folderPath: z.string().optional(),
        importMode: z.enum(['link', 'copy']).optional(),
        collectionId: z.string().optional(),
        targetRelPath: z.string().optional(),
        relPath: z.string().optional(),
        format: z.enum(['postman', 'bru', 'opencollection', 'curl', 'folder']).optional(),
        rawText: z.string().optional(),
        fileName: z.string().optional(),
        timeoutMs: z.number().int().optional(),
        sessionId: z.string().optional().describe('WebSocket session ID (for ws_send, ws_poll, ws_disconnect).'),
        payload: z.string().optional().describe('WebSocket text payload (for ws_send).'),
        since: z.number().int().optional().describe('Event sequence cursor (for ws_poll).'),
        rejectUnauthorized: z.boolean().optional().describe('Verify TLS certificates on wss:// (defaults to true).'),
      },
    },
    async (args) => {
      try {
        const ws = args.workspace_path || '';
        const linked = ws ? apiCollections.list(ws) : [];
        if (args.action === 'list') {
          if (!ws) throw new Error('workspace_path is required.');
          const col = listWorkspaceCollections(ws, { linkedCollections: linked, summaryOnly: true });
          return modelResult(`Found ${col.requests.length} API request(s)`, col);
        }
        if (args.action === 'get') {
          if (!ws || !args.relPath) throw new Error('workspace_path and relPath are required.');
          const request = getWorkspaceRequest(ws, args.relPath, { linkedCollections: linked });
          return modelResult(`Loaded ${request.name}`, { request });
        }
        if (args.action === 'save') {
          if (!ws) throw new Error('workspace_path is required.');
          const saved = saveRequestToWorkspace(ws, args.request || {}, {
            folder: args.folder || '',
            targetRelPath: args.targetRelPath || '',
            markAgentCreated: true,
            linkedCollections: linked,
          });
          return modelResult(`Saved API request to ${saved.relPath}`, saved);
        }
        if (args.action === 'link_collection') {
          if (!ws) throw new Error('workspace_path is required.');
          const entry = apiCollections.add(ws, args.folderPath || args.rawText || '', { agentCreated: true });
          const nextLinked = apiCollections.list(ws);
          const col = listWorkspaceCollections(ws, { linkedCollections: nextLinked, summaryOnly: true });
          return modelResult(`Linked collection ${entry.name} (${col.requests.length} requests total)`, {
            linked: entry,
            collections: col.collections,
            environments: col.environments,
          });
        }
        if (args.action === 'unlink_collection') {
          if (!ws) throw new Error('workspace_path is required.');
          const res = apiCollections.remove(ws, args.collectionId || args.folderPath || '');
          return modelResult('Unlinked collection', res);
        }
        if (args.action === 'import') {
          if (!ws) throw new Error('workspace_path is required.');
          if (args.format === 'folder') {
            const target = args.folderPath || args.rawText || '';
            if (args.importMode === 'copy') {
              const res = importCollectionFolderToWorkspace(ws, target, { markAgentCreated: true });
              return modelResult(`Imported ${res.imported} request(s)`, res);
            }
            const entry = apiCollections.add(ws, target, { agentCreated: true });
            const nextLinked = apiCollections.list(ws);
            const col = listWorkspaceCollections(ws, { linkedCollections: nextLinked, summaryOnly: true });
            return modelResult(`Linked collection ${entry.name}`, {
              linked: entry,
              imported: col.requests.length,
              collections: col.collections,
            });
          }
          const res = importIntoWorkspace(ws, {
            format: args.format || 'curl',
            rawText: args.rawText || '',
            fileName: args.fileName || '',
            markAgentCreated: true,
          });
          return modelResult(`Imported ${res.imported} request(s)`, res);
        }
        if (args.action === 'parse_curl') {
          const request = parseCurl(args.rawText || '');
          return modelResult(`Parsed ${request.method} ${request.url}`, { request });
        }
        if (args.action === 'to_curl') {
          const curl = toCurl(args.request || {});
          return modelResult('Generated cURL command', { curl });
        }
        if (args.action === 'send') {
          const res = await executeApiRequest(args.request || {}, {
            workspace: ws,
            envId: args.envId || '',
            timeoutMs: args.timeoutMs,
            limits: resolveApiLimits(stateStore.getSettings()),
            restrictSecretsToKnownHosts: true,
            linkedCollections: linked,
            globalEnv: globalEnv.get(),
          });
          return modelResult(`${res.status} ${res.statusText} (${res.durationMs} ms)`, res);
        }
        if (args.action === 'history') {
          const res = apiHistory.list(ws);
          return modelResult(`Loaded ${res.history.length} API history item(s)`, res);
        }
        if (args.action === 'ws_connect') {
          const res = await wsApiManager.connect(args.request || {}, {
            workspace: ws,
            envId: args.envId || '',
            rejectUnauthorized: args.rejectUnauthorized,
            restrictSecretsToKnownHosts: true,
            linkedCollections: linked,
            globalEnv: globalEnv.get(),
          });
          return modelResult(`Connecting WebSocket to ${res.url}`, res);
        }
        if (args.action === 'ws_send') {
          if (!args.sessionId) throw new Error('sessionId is required.');
          const res = wsApiManager.send(args.sessionId, args.payload ?? '');
          return modelResult('Sent WebSocket message', res);
        }
        if (args.action === 'ws_poll') {
          if (!args.sessionId) throw new Error('sessionId is required.');
          const res = wsApiManager.poll(args.sessionId, args.since || 0);
          return modelResult(`Polled ${res.events.length} WebSocket event(s)`, res);
        }
        if (args.action === 'ws_disconnect') {
          if (!args.sessionId) throw new Error('sessionId is required.');
          const res = wsApiManager.disconnect(args.sessionId);
          return modelResult('Disconnected WebSocket', res);
        }
        throw new Error(`Unsupported API client action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_vpn_status',
    {
      title: 'VPN & DNS Status (Read-Only)',
      description:
        'Check VPN profile states (WireGuard, OpenVPN, macOS System VPN) configured in Sidekick and diagnose stale VPN DNS on macOS without exposing private keys or raw config files.',
      inputSchema: {},
    },
    async () => {
      try {
        const [snap, dns] = await Promise.all([tunnelStore.getSnapshot(), readNetworkDns().catch(() => [])]);
        const safe = {
          supported: Boolean(snap.supported),
          primary: snap.primary
            ? {
                id: snap.primary.id,
                name: snap.primary.name,
                protocol: snap.primary.protocol || 'wireguard',
                protocolLabel: snap.primary.protocolLabel || 'WireGuard',
                state: snap.primary.state,
                status: snap.primary.status,
              }
            : null,
          tunnels: (snap.tunnels || []).map((t) => ({
            id: t.id,
            name: t.name,
            protocol: t.protocol || 'wireguard',
            protocolLabel: t.protocolLabel || 'WireGuard',
            state: t.state,
            status: t.status,
            endpoint: t.endpoint || t.peers?.[0]?.endpoint || t.openvpn?.remotes?.[0] || '',
          })),
          staleDns: snap.staleDns || [],
          dns,
        };
        const staleNote = safe.staleDns.length ? ` (stale DNS on ${safe.staleDns.length} service(s))` : '';
        const summary = safe.primary
          ? `VPN ${safe.primary.name} (${safe.primary.protocolLabel}): ${safe.primary.status}${staleNote}`
          : `VPN: ${safe.tunnels.length} profile(s) configured${staleNote}`;
        return modelResult(summary, safe);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_ssh_list',
    {
      title: 'List SSH Hosts & Snippets (Read-Only)',
      description:
        'List SSH hosts (from ~/.ssh/config and Sidekick saved hosts), their port-forwarding rules, and saved terminal command snippets without exposing passwords or private keys.',
      inputSchema: {},
    },
    async () => {
      try {
        const data = hostStore.listAll();
        const snippets = snippetStore.list();
        const safeHosts = (data.hosts || []).map((h) => ({
          id: h.id,
          label: h.label,
          sshAlias: h.sshAlias || '',
          hostname: h.hostname,
          port: h.port,
          username: h.username || '',
          group: h.group || '',
          source: h.source,
          portForwards: (h.portForwards || []).map((r, index) => ({
            index,
            type: r.type,
            bindAddress: r.bindAddress || '127.0.0.1',
            bindPort: r.bindPort,
            destHost: r.destHost || '',
            destPort: r.destPort || null,
            label: r.label || '',
          })),
        }));
        return modelResult(
          `Found ${safeHosts.length} SSH host(s) and ${snippets.length} snippet(s)`,
          { hosts: safeHosts, snippets },
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_ssh_tunnel',
    {
      title: 'SSH Port Forwarding Tunnels',
      description: 'List, start, or stop SSH port-forwarding tunnels configured on saved hosts in Sidekick (never returns credentials).',
      inputSchema: {
        action: z.enum(['list', 'start', 'stop']),
        hostId: z.string().optional().describe('Host ID from sidekick_ssh_list (required for start/stop).'),
        index: z.number().int().min(0).optional().describe('Zero-based portForwards rule index on the host (required for start/stop).'),
      },
    },
    async (args) => {
      try {
        if (args.action === 'list') {
          const tunnels = portForwards.list();
          return modelResult(`${tunnels.length} SSH tunnel(s)`, { tunnels });
        }
        if (!args.hostId || !Number.isInteger(args.index)) {
          throw new Error('hostId and rule index are required for start/stop.');
        }
        if (args.action === 'start') {
          const host = hostStore.findById(args.hostId);
          if (!host) throw new Error('SSH host not found.');
          const tunnel = await portForwards.start(host, args.index);
          if (tunnel.status === 'active') hostStore.markUsed(host.id);
          return modelResult(tunnel.status === 'failed' ? `Tunnel failed: ${tunnel.error}` : `Tunnel ${tunnel.description}`, {
            tunnel,
            tunnels: portForwards.list(),
          });
        }
        if (args.action === 'stop') {
          const res = portForwards.stop(args.hostId, args.index);
          return modelResult('Tunnel stopped', { ...res, tunnels: portForwards.list() });
        }
        throw new Error(`Unsupported ssh tunnel action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_sftp_inspect',
    {
      title: 'Inspect Remote Files via SFTP (Read-Only)',
      description:
        'Read-only SFTP inspection using saved SSH hosts from sidekick_ssh_list (connect, disconnect, list_remote, read_file). Never accepts raw credentials or mutates remote files.',
      inputSchema: {
        action: z.enum(['connect', 'disconnect', 'list_remote', 'read_file']),
        hostId: z.string().optional().describe('Saved SSH host ID from sidekick_ssh_list (required for connect).'),
        connId: z.string().optional().describe('Active SFTP connection ID returned by connect (required for disconnect/list_remote/read_file).'),
        path: z.string().optional().describe('Remote directory or file path (defaults to "/" for list_remote).'),
      },
    },
    async (args) => {
      try {
        if (args.action === 'connect') {
          if (!args.hostId) throw new Error('hostId is required for connect.');
          const hostObj = hostStore.findById(args.hostId);
          if (!hostObj) throw new Error('SSH host not found.');
          const res = await sftpManager.connect(hostObj, {
            resolveJumpHost: (spec) => {
              const name = String(spec || '').replace(/^[^@]*@/, '');
              const all = hostStore.listAll().hosts;
              return (
                all.find((h) => h.sshAlias === name) ||
                all.find((h) => h.label === name) ||
                all.find((h) => h.hostname === name) ||
                null
              );
            },
          });
          if (hostObj.id) hostStore.markUsed(hostObj.id);
          return modelResult(`Connected SFTP ${res.hostLabel}`, res);
        }
        if (args.action === 'disconnect') {
          if (!args.connId) throw new Error('connId is required for disconnect.');
          const res = await sftpManager.disconnect(args.connId);
          return modelResult('Disconnected SFTP', res);
        }
        if (args.action === 'list_remote') {
          if (!args.connId) throw new Error('connId is required for list_remote.');
          const res = await sftpManager.listRemote(args.connId, args.path || '/');
          return modelResult(`Listed ${res.entries.length} item(s) in ${res.path}`, res);
        }
        if (args.action === 'read_file') {
          if (!args.connId || !args.path) throw new Error('connId and path are required for read_file.');
          const res = await sftpManager.readRemoteFile({ connId: args.connId, remotePath: args.path });
          const MAX_SFTP_TEXT_CHARS = 131072;
          const truncated = !res.binary && res.content.length > MAX_SFTP_TEXT_CHARS;
          const content = truncated ? res.content.slice(0, MAX_SFTP_TEXT_CHARS) : res.content;
          return modelResult(`Read remote file ${res.path}`, {
            path: res.path,
            size: res.size,
            mtime: res.mtime,
            binary: Boolean(res.binary),
            language: res.binary ? res.language : detectLanguage(basename(res.path)),
            mimeType: res.mimeType || null,
            truncated,
            content,
          });
        }
        throw new Error(`Unsupported sftp inspect action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_services_inspect',
    {
      title: 'Inspect Services, Ports, Docker, System & AI Usage (Read-Only)',
      description:
        'Read-only inspection of workspace tasks/scripts (package.json, Makefile, mise.toml, go.mod, pubspec.yaml …, including sub-folders two levels deep), listening TCP ports (each marked scope "project" or "other"), Docker containers & logs, system CPU/RAM/disk/battery, and Antigravity AI quota/usage. Never kills processes or mutates containers.',
      inputSchema: {
        action: z
          .enum(['snapshot', 'list_tasks', 'list_ports', 'list_docker', 'docker_logs', 'system', 'ai_quota', 'ai_usage'])
          .optional()
          .describe('Inspection action (defaults to snapshot).'),
        workspace_path: z.string().optional().describe('Active workspace absolute path for tasks/system/AI usage scope.'),
        workspaces: z.array(z.string()).optional().describe('Optional list of workspace paths.'),
        containerId: z.string().optional().describe('Docker container ID or name (for docker_logs).'),
        tail: z.number().int().optional().describe('Number of log lines to fetch (10-500, default 100).'),
        detail: z.boolean().optional().describe('Include detailed breakdown for system or force refresh for ai_quota.'),
      },
    },
    async (args) => {
      try {
        const action = args.action || 'snapshot';
        const ws = args.workspaces?.length
          ? args.workspaces
          : args.workspace_path
            ? [args.workspace_path]
            : [];
        if (action === 'snapshot') {
          const { tasks, ports, docker, compose, runs, pins } = await servicesSnapshot(ws);
          const taskCount = tasks.groups.reduce((s, g) => s + g.tasks.length, 0);
          return modelResult(
            `Tasks: ${taskCount}, Ports: ${ports.ports.length} (${ports.ports.filter((p) => p.scope === 'project').length} from this project), Docker: ${docker.containers.length}`,
            { tasks, ports, docker, compose, runningTasks: runs.filter((r) => r.running).map((r) => ({ sessionId: r.sessionId, process: r.process })), pinnedTaskIds: pins },
          );
        }
        if (action === 'list_tasks') {
          const tasks = listWorkspaceTasks(ws);
          const taskCount = tasks.groups.reduce((s, g) => s + g.tasks.length, 0);
          return modelResult(`Found ${taskCount} workspace task(s)`, tasks);
        }
        if (action === 'list_ports') {
          const ports = await listListeningPorts();
          return modelResult(`Found ${ports.ports.length} listening TCP port(s)`, ports);
        }
        if (action === 'list_docker') {
          const docker = await listDockerContainers();
          return modelResult(`Found ${docker.containers.length} Docker container(s)`, docker);
        }
        if (action === 'docker_logs') {
          const res = await getDockerLogs(args.containerId || '', args.tail);
          return modelResult(`Loaded logs for ${res.id}`, res);
        }
        if (action === 'system') {
          const snap = await systemSnapshot({ root: ws[0] || '', detail: Boolean(args.detail) });
          return modelResult(`CPU ${snap.cpu.pct}%, memory ${snap.mem.pct}%`, snap);
        }
        if (action === 'ai_quota') {
          const snap = await quotaSnapshot({ force: Boolean(args.detail) });
          return modelResult(snap.ok ? `AI quota (${snap.groups.length} groups)` : `AI quota unavailable (${snap.reason})`, snap);
        }
        if (action === 'ai_usage') {
          const snap = await aiUsageSnapshot({ dataDir, root: ws[0] || '' });
          return modelResult(`AI usage (${snap.scope.name})`, snap);
        }
        throw new Error(`Unsupported services inspect action: ${action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_services_action',
    {
      title: 'Docker Container & Port Process Actions',
      description:
        'Start, stop, or restart a Docker container or terminate a listening port PID. The call may wait for the user to approve it in the Sidekick panel; if it is rejected, do not work around it.',
      inputSchema: {
        action: z.enum(['docker_start', 'docker_stop', 'docker_restart', 'kill_port']),
        containerId: z.string().optional().describe('Docker container ID or name (for docker_* actions).'),
        pid: z.number().int().optional().describe('Target PID (for kill_port).'),
        signal: z.enum(['SIGTERM', 'SIGKILL']).optional().describe('Signal for kill_port (defaults to SIGTERM).'),
      },
    },
    async (args, extra) => {
      try {
        await authorizeAgentServiceAction(args, extra?.signal);
        if (args.action === 'kill_port') {
          const res = killPortProcess(args.pid, args.signal || 'SIGTERM');
          return modelResult(`Sent ${res.signal} to PID ${res.pid}`, res);
        }
        if (args.action === 'docker_start' || args.action === 'docker_stop' || args.action === 'docker_restart') {
          const act = args.action.slice('docker_'.length);
          const res = await dockerContainerAction(args.containerId || '', act);
          return modelResult(`Docker ${act} succeeded for ${res.id}`, res);
        }
        throw new Error(`Unsupported services action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_git_inspect',
    {
      title: 'Inspect Git History, Stashes, Blame & Remote URLs (Read-Only)',
      description:
        'Read-only Git context from Sidekick: branches, paginated commit log, commit details/files, stashes, line-by-line file blame, and GitHub/GitLab/Bitbucket remote URLs.',
      inputSchema: {
        action: z.enum(['branches', 'log', 'commit_details', 'commit_files', 'stashes', 'blame', 'remote_url']),
        workspace_path: z.string().describe('Absolute path of the git repository.'),
        hash: z.string().optional().describe('Commit hash (for commit_details, commit_files, or remote_url).'),
        relPath: z.string().optional().describe('Workspace-relative file path (for blame or remote_url).'),
        limit: z.number().int().min(1).max(200).optional().describe('Max commits to return for log (default 30).'),
        skip: z.number().int().min(0).optional().describe('Commits to skip for log pagination.'),
        search: z.string().optional().describe('Filter commit log by message/author.'),
        target: z.enum(['file', 'commit', 'branch', 'repo']).optional().describe('Remote URL target kind (for remote_url).'),
        line: z.number().int().min(0).optional().describe('Start line number (for remote_url).'),
        endLine: z.number().int().min(0).optional().describe('End line number (for remote_url).'),
      },
    },
    async (args) => {
      try {
        const root = resolveWorkspaceRoot(args.workspace_path);
        if (args.action === 'branches') {
          const data = await gitListBranches(root);
          return modelResult(`Listed ${data.local.length} local branch(es)`, data);
        }
        if (args.action === 'log') {
          const data = await gitLogPage(root, { skip: args.skip || 0, limit: args.limit || 30, search: args.search || '' });
          return modelResult(`Loaded ${data.commits.length} commit(s)`, data);
        }
        if (args.action === 'commit_details') {
          const data = await gitCommitDetails(root, args.hash || '');
          return modelResult(data.message.split('\n')[0] || data.shortHash, data);
        }
        if (args.action === 'commit_files') {
          const data = await gitCommitFiles(root, args.hash || '');
          return modelResult(`${data.files.length} file(s) changed in ${data.shortHash}`, data);
        }
        if (args.action === 'stashes') {
          const data = await gitStashList(root);
          return modelResult(`${data.stashes.length} stash(es)`, data);
        }
        if (args.action === 'blame') {
          if (!args.relPath) throw new Error('relPath is required for blame.');
          resolveInsideWorkspace(root, args.relPath);
          const data = await getGitFileBlame(root, args.relPath);
          return modelResult(`Blame for ${data.relPath}`, data);
        }
        if (args.action === 'remote_url') {
          if (args.relPath) resolveInsideWorkspace(root, args.relPath, { allowMissing: true });
          const data = await gitRemoteUrl(root, {
            kind: args.target || 'file',
            relPath: args.relPath || '',
            line: args.line || 0,
            endLine: args.endLine || 0,
            hash: args.hash || '',
          });
          return modelResult(data.url, data);
        }
        throw new Error(`Unsupported git inspect action: ${args.action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'sidekick_terminal',
    {
      title: 'Sidekick Integrated Terminal',
      description:
        'Open or focus a tab in Sidekick Terminal Drawer, run commands or workspace tasks (package.json, Makefile, mise.toml), list sessions, send input, read logs, or close a specific session. Commands may wait for the user to approve them in the Sidekick panel; if one is rejected, do not work around it.',
      inputSchema: {
        action: z
          .enum(['open', 'run', 'list', 'send_input', 'logs', 'close'])
          .describe('Terminal action: open, run, list, send_input, logs, or close.'),
        workspace_path: z
          .string()
          .optional()
          .describe('Active workspace root absolute path (for cwd validation, task discovery, and drawer routing).'),
        workspace_paths: z
          .array(z.string())
          .optional()
          .describe('Optional list of workspace root paths for multi-folder projects.'),
        cwd: z
          .string()
          .optional()
          .describe('Working directory for the terminal (must stay inside the active workspace).'),
        title: z
          .string()
          .max(80)
          .optional()
          .describe('Custom tab label in the Terminal Drawer (e.g. "auth-service", "dev").'),
        command: z
          .string()
          .max(4000)
          .optional()
          .describe('Shell command to execute in the session (for open/run; mutually exclusive with task).'),
        task: z
          .string()
          .max(200)
          .optional()
          .describe('Workspace task name or id from package.json, Makefile, mise.toml, etc. (for open/run).'),
        sessionId: z
          .string()
          .max(64)
          .optional()
          .describe('Target terminal session ID (to focus/run in open/run, or required for send_input, logs, close).'),
        input: z
          .string()
          .max(4000)
          .optional()
          .describe('Text to send to the terminal session (for send_input).'),
        submit: z
          .boolean()
          .optional()
          .describe('Press Enter ("\\r") after input in send_input (default false).'),
        focusDrawer: z
          .boolean()
          .optional()
          .describe('Open and focus the Terminal Drawer in Sidekick UI (default true for open/run).'),
        forceNew: z
          .boolean()
          .optional()
          .describe('Force creating a new terminal tab instead of reusing an existing one (defaults to true for run or when title/command/task is set).'),
        tail: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .optional()
          .describe('Maximum number of recent output lines to return for logs (default 120).'),
      },
    },
    async (args = {}, extra) => {
      try {
        const action = args.action;
        if (action === 'list') {
          const sessions = termManager.listSessions().map((s) => ({
            ...s,
            id: s.sessionId,
            status: s.alive ? 'running' : 'exited',
          }));
          return modelResult(`Terminal sessions: ${sessions.length} / ${termManager.maxSessions ?? 12}`, {
            sessions,
            maxSessions: termManager.maxSessions ?? 12,
          });
        }

        if (action === 'logs') {
          const sid = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
          if (!sid) throw new Error('sessionId is required for action "logs".');
          const logSession = termManager.sessions.get(sid);
          if (logSession) assertAgentAccess(logSession);
          const res = termManager.readSessionLogs(sid, args.tail);
          return modelResult(`Logs for ${res.title} (${sid}, ${res.status})`, res);
        }

        if (action === 'send_input') {
          const sid = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
          if (!sid) throw new Error('sessionId is required for action "send_input".');
          if (typeof args.input !== 'string') throw new Error('input string is required for action "send_input".');
          if (args.input.includes('\0')) throw new Error('NUL byte is not allowed in terminal input.');
          const target = termManager.sessions.get(sid);
          if (!target) throw new Error(termManager.closedIds?.has(sid) ? 'Terminal session was closed.' : 'Terminal session not found.');
          if (!target.alive) throw new Error('Terminal session has exited.');
          assertAgentAccess(target);
          const payload = args.submit && !/[\r\n]$/.test(args.input) ? `${args.input}\r` : args.input;
          const willExecute = /[\r\n]/.test(payload);
          const line = payload.replace(/[\r\n]+$/, '');
          const complete = /[\r\n]$/.test(payload) && line.length > 0 && !/[\r\n]/.test(line);
          if (payload) {
            await authorizeAgentInput({ session: target, command: complete ? line : payload, complete, signal: extra?.signal });
            assertAgentAccess(target);
          }
          termManager.writeSession(sid, payload);
          const session = termManager.sessions.get(sid);
          return modelResult(`Sent input to terminal ${session?.title || sid}`, {
            ok: true,
            sessionId: sid,
            id: sid,
            submitted: willExecute,
          });
        }

        if (action === 'close') {
          const sid = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
          if (!sid) throw new Error('sessionId is required for action "close".');
          if (!termManager.sessions.has(sid)) {
            throw new Error(termManager.closedIds?.has(sid) ? 'Terminal session was already closed.' : 'Terminal session not found.');
          }
          assertAgentAccess(termManager.sessions.get(sid));
          const res = termManager.closeSession(sid);
          termManager.emitAgentEvent?.({ action: 'close', sessionId: sid });
          return modelResult(`Closed terminal session ${sid}`, { ...res, id: sid });
        }

        if (action === 'open' || action === 'run') {
          const rawTitle = typeof args.title === 'string' ? args.title.trim() : '';
          if (/[\r\n\0]/.test(rawTitle)) throw new Error('Invalid characters in title.');
          const rawCommand = typeof args.command === 'string' ? args.command.trim() : '';
          const rawTask = typeof args.task === 'string' ? args.task.trim() : '';
          if (rawCommand && rawTask) {
            throw new Error('Provide either command or task, not both.');
          }
          if (rawCommand.includes('\0')) {
            throw new Error('NUL byte is not allowed in command.');
          }
          if (action === 'run' && !rawCommand && !rawTask) {
            throw new Error('command or task is required for action "run".');
          }

          const explicitWs = args.workspace_paths?.length
            ? args.workspace_paths
            : args.workspace_path;
          const sid = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
          const shouldFocusDrawer = args.focusDrawer !== false;

          let resolvedCommand = rawCommand;
          let matchedTask = null;

          if (sid) {
            const target = termManager.sessions.get(sid);
            if (!target || target.kind !== 'local') {
              throw new Error(termManager.closedIds?.has(sid) ? 'Terminal session was closed.' : 'Terminal session not found.');
            }
            if (!target.alive) {
              throw new Error('Terminal session has exited.');
            }
            assertAgentAccess(target);
            if (rawTask) {
              const taskDirs = [target.cwd, target.projectKey, ...(target.projectRoots || [])];
              matchedTask = findMatchingTask(rawTask, taskDirs);
              if (!matchedTask) throw new Error(`Workspace task "${rawTask}" not found in ${target.cwd}.`);
              resolvedCommand = matchedTask.command;
            }
            if (resolvedCommand) {
              await authorizeAgentInput({
                session: target,
                command: resolvedCommand,
                complete: !/[\r\n]/.test(resolvedCommand),
                signal: extra?.signal,
              });
            }
            const nextTitle = rawTitle || (!target.customTitle && matchedTask ? matchedTask.name : '');
            if (nextTitle) {
              target.title = nextTitle;
              target.customTitle = true;
            }
            if (resolvedCommand) {
              termManager.writeSession(sid, `${resolvedCommand}\r`);
            }
            const data = await termManager.openSession({ kind: 'local', sessionId: sid });
            termManager.emitAgentEvent?.({
              action: 'open',
              sessionId: data.sessionId,
              title: data.title,
              customTitle: Boolean(data.customTitle),
              cwd: data.cwd,
              projectRoot: data.projectRoot,
              projectRoots: data.projectRoots,
              containerKey: data.containerKey,
              focusDrawer: shouldFocusDrawer,
              alive: data.alive,
            });
            return modelResult(
              resolvedCommand
                ? `Executed command in terminal ${data.title} (${data.sessionId})`
                : `Focused terminal ${data.title} (${data.sessionId})`,
              {
                sessionId: data.sessionId,
                id: data.sessionId,
                title: data.title,
                customTitle: Boolean(data.customTitle),
                cwd: data.cwd,
                projectRoot: data.projectRoot,
                alive: data.alive,
                status: data.alive ? 'running' : 'exited',
                reused: true,
                focusDrawer: shouldFocusDrawer,
                commandExecuted: resolvedCommand || null,
                task: matchedTask?.name || null,
              },
            );
          }

          const target = await resolveValidatedTerminalTarget({
            cwd: args.cwd,
            explicitWs,
            server,
            stateStore,
            extra,
          });
          if (rawTask) {
            matchedTask = findMatchingTask(rawTask, [target.cwd, ...target.projectRoots]);
            if (!matchedTask) {
              throw new Error(`Workspace task "${rawTask}" not found in ${target.cwd}.`);
            }
            resolvedCommand = matchedTask.command;
          }
          const finalTitle = rawTitle || matchedTask?.name || '';
          let forceNew = typeof args.forceNew === 'boolean'
            ? args.forceNew
            : Boolean(action === 'run' || resolvedCommand || finalTitle);

          let matchedExistingId = '';
          if (!forceNew) {
            const liveMatching = termManager.listSessions().find((s) => {
              if (s.kind !== 'local' || !s.alive) return false;
              if (target.explicitCwd && s.cwd !== target.cwd) return false;
              if (finalTitle && s.title !== finalTitle) return false;
              if (!(s.cwd === target.cwd || s.projectRoot === target.projectRoot)) return false;
              const full = termManager.sessions.get(s.sessionId);
              if (!full) return false;
              try {
                assertAgentAccess(full);
                return true;
              } catch {
                return false;
              }
            });
            if (liveMatching) matchedExistingId = liveMatching.sessionId;
            else forceNew = true;
          }

          if (resolvedCommand) {
            await authorizeAgentInput({
              session: matchedExistingId ? termManager.sessions.get(matchedExistingId) : null,
              cwd: target.cwd,
              project: target.projectRoot,
              title: finalTitle,
              command: resolvedCommand,
              complete: !/[\r\n]/.test(resolvedCommand),
              signal: extra?.signal,
            });
          }

          const data = await termManager.openSession({
            kind: 'local',
            sessionId: matchedExistingId || undefined,
            cwd: target.cwd,
            projectRoot: target.projectRoot,
            projectRoots: target.projectRoots,
            forceNew: matchedExistingId ? false : forceNew,
            title: finalTitle || undefined,
            customTitle: Boolean(finalTitle),
            startupCommand: matchedExistingId ? '' : resolvedCommand,
          });
          if (!data.reused) {
            const created = termManager.sessions.get(data.sessionId);
            if (created) created.createdByAgent = true;
          }
          if (matchedExistingId && resolvedCommand) {
            termManager.writeSession(matchedExistingId, `${resolvedCommand}\r`);
          }
          termManager.emitAgentEvent?.({
            action: 'open',
            sessionId: data.sessionId,
            title: data.title,
            customTitle: Boolean(data.customTitle),
            cwd: data.cwd,
            projectRoot: data.projectRoot,
            projectRoots: data.projectRoots,
            containerKey: data.containerKey,
            focusDrawer: shouldFocusDrawer,
            alive: data.alive,
          });
          return modelResult(
            resolvedCommand
              ? `Opened terminal ${data.title} (${data.sessionId}) and running: ${resolvedCommand}`
              : `Opened terminal ${data.title} (${data.sessionId})`,
            {
              sessionId: data.sessionId,
              id: data.sessionId,
              title: data.title,
              customTitle: Boolean(data.customTitle),
              cwd: data.cwd,
              projectRoot: data.projectRoot,
              alive: data.alive,
              status: data.alive ? 'running' : 'exited',
              reused: Boolean(data.reused),
              focusDrawer: shouldFocusDrawer,
              commandExecuted: resolvedCommand || null,
              task: matchedTask?.name || null,
            },
          );
        }

        throw new Error(`Unsupported terminal action: ${action}`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // Local CLI IPC endpoint for `sidekick terminal ...` (authenticated via 0600 per-user token file)
  const MAX_CLI_BODY_BYTES = 1024 * 1024;
  function readCliJsonBody(req) {
    return new Promise((resolvePromise, reject) => {
      const chunks = [];
      let total = 0;
      let settled = false;
      req.on('data', (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total > MAX_CLI_BODY_BYTES) {
          settled = true;
          reject(Object.assign(new Error('CLI request body too large.'), { statusCode: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        settled = true;
        const raw = Buffer.concat(chunks).toString('utf-8').trim();
        if (!raw) {
          resolvePromise({});
          return;
        }
        try {
          resolvePromise(JSON.parse(raw));
        } catch {
          reject(Object.assign(new Error('Invalid JSON in CLI request body.'), { statusCode: 400 }));
        }
      });
      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
  }

  function sessionMatchesWorkspace(session, normWorkspace) {
    if (!session || !normWorkspace) return false;
    if (session.projectRoot === normWorkspace || session.projectKey === normWorkspace) return true;
    if (Array.isArray(session.projectRoots) && session.projectRoots.includes(normWorkspace)) return true;
    const cwd = typeof session.cwd === 'string' ? session.cwd : '';
    return cwd === normWorkspace || cwd.startsWith(`${normWorkspace}${sep}`);
  }

  async function prepareCliTabSpec(item, fallbackWorkspace = '', { defaultReplace = false, defaultFocus = true } = {}) {
    const rawWs = typeof item?.workspace === 'string' && item.workspace.trim() ? item.workspace.trim() : fallbackWorkspace;
    if (!rawWs) throw Object.assign(new Error('--workspace is required.'), { statusCode: 400 });
    const workspaceRoot = resolveWorkspaceRoot(rawWs);

    const rawTitle = typeof item?.title === 'string' ? item.title.trim() : '';
    if (rawTitle.length > 80) throw Object.assign(new Error('Title must be at most 80 characters.'), { statusCode: 400 });
    if (/[\r\n\0]/.test(rawTitle)) throw Object.assign(new Error('Invalid characters in title.'), { statusCode: 400 });

    const rawCmd =
      typeof item?.command === 'string'
        ? item.command.trim()
        : typeof item?.cmd === 'string'
          ? item.cmd.trim()
          : '';
    const rawTask = typeof item?.task === 'string' ? item.task.trim() : '';
    if (rawCmd.length > 4000) throw Object.assign(new Error('Command must be at most 4000 characters.'), { statusCode: 400 });
    if (rawCmd.includes('\0')) throw Object.assign(new Error('NUL byte is not allowed in command.'), { statusCode: 400 });
    if (rawTask.length > 200 || /[\r\n\0]/.test(rawTask)) {
      throw Object.assign(new Error('Invalid task name.'), { statusCode: 400 });
    }
    if (rawCmd && rawTask) throw Object.assign(new Error('Provide either --cmd or --task, not both.'), { statusCode: 400 });
    if (!rawCmd && !rawTask) throw Object.assign(new Error('Either --cmd or --task is required.'), { statusCode: 400 });

    const target = await resolveValidatedTerminalTarget({
      cwd: item?.cwd,
      explicitWs: workspaceRoot,
      server,
      stateStore,
    });

    let resolvedCommand = rawCmd;
    let matchedTask = null;
    if (rawTask) {
      matchedTask = findMatchingTask(rawTask, [target.cwd, ...target.projectRoots]);
      if (!matchedTask) {
        throw Object.assign(new Error(`Workspace task "${rawTask}" not found in ${target.cwd}.`), { statusCode: 404 });
      }
      resolvedCommand = matchedTask.command;
    }

    const finalTitle = rawTitle || matchedTask?.name || '';
    const replace = typeof item?.replace === 'boolean' ? item.replace : defaultReplace;
    if (replace && !finalTitle) {
      throw Object.assign(new Error('--replace requires --title or --task.'), { statusCode: 400 });
    }
    const focusDrawer =
      typeof item?.focusDrawer === 'boolean'
        ? item.focusDrawer
        : typeof item?.focus === 'boolean'
          ? item.focus
          : defaultFocus;

    return {
      workspaceRoot,
      target,
      finalTitle,
      resolvedCommand,
      matchedTask,
      replace,
      focusDrawer,
    };
  }

  function closeMatchingCliSessions(predicate) {
    const closedSessionIds = [];
    for (const s of [...termManager.sessions.values()]) {
      if (!predicate(s)) continue;
      const res = termManager.closeSession(s.id);
      if (res.closed) {
        termManager.emitAgentEvent?.({ action: 'close', sessionId: s.id });
        closedSessionIds.push(s.id);
      }
    }
    return closedSessionIds;
  }

  async function executeCliTabSpec(spec) {
    const replacedSessionIds = spec.replace
      ? closeMatchingCliSessions(
          (s) => s.kind === 'local' && s.title === spec.finalTitle && sessionMatchesWorkspace(s, spec.workspaceRoot),
        )
      : [];

    const data = await termManager.openSession({
      kind: 'local',
      cwd: spec.target.cwd,
      projectRoot: spec.target.projectRoot,
      projectRoots: spec.target.projectRoots,
      forceNew: true,
      title: spec.finalTitle || undefined,
      customTitle: Boolean(spec.finalTitle),
      startupCommand: spec.resolvedCommand,
    });

    termManager.emitAgentEvent?.({
      action: 'open',
      sessionId: data.sessionId,
      title: data.title,
      customTitle: Boolean(data.customTitle),
      cwd: data.cwd,
      projectRoot: data.projectRoot,
      projectRoots: data.projectRoots,
      containerKey: data.containerKey,
      focusDrawer: spec.focusDrawer,
      alive: data.alive,
    });

    return {
      sessionId: data.sessionId,
      id: data.sessionId,
      title: data.title,
      customTitle: Boolean(data.customTitle),
      cwd: data.cwd,
      projectRoot: data.projectRoot,
      alive: data.alive,
      status: data.alive ? 'running' : 'exited',
      replacedSessionIds,
      focusDrawer: spec.focusDrawer,
      commandExecuted: spec.resolvedCommand || null,
      task: spec.matchedTask?.name || null,
    };
  }

  termManager.registerHttpHandler(
    '/cli/terminal',
    async (_url, req, res) => {
      const sendJson = (status, obj) => {
        if (res.headersSent) return;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(obj));
      };

      const authHeader = String(req.headers.authorization || '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!safeTokenEqual(token, termManager.wsToken)) {
        sendJson(401, { ok: false, error: 'Unauthorized' });
        return;
      }
      if (req.method !== 'POST') {
        sendJson(405, { ok: false, error: 'Method Not Allowed' });
        return;
      }

      try {
        const body = await readCliJsonBody(req);
        const action = typeof body?.action === 'string' ? body.action.trim() : '';

        if (action === 'list') {
          const normWs =
            typeof body.workspace === 'string' && body.workspace.trim()
              ? resolveWorkspaceRoot(body.workspace.trim())
              : '';
          const sessions = termManager
            .listSessions()
            .filter((s) => !normWs || sessionMatchesWorkspace(s, normWs))
            .map((s) => ({
              sessionId: s.sessionId,
              id: s.sessionId,
              title: s.title,
              customTitle: Boolean(s.customTitle),
              processTitle: s.processTitle || '',
              kind: s.kind,
              cwd: s.cwd,
              projectRoot: s.projectRoot,
              alive: s.alive,
              status: s.alive ? 'running' : 'exited',
              pid: s.pid,
              createdAt: s.createdAt,
            }));
          sendJson(200, {
            ok: true,
            sessions,
            count: sessions.length,
            maxSessions: termManager.maxSessions ?? 12,
            ...(normWs ? { workspace: normWs } : {}),
          });
          return;
        }

        if (action === 'run') {
          const spec = await prepareCliTabSpec(body);
          const result = await termManager.runCliSerialized(() => executeCliTabSpec(spec));
          sendJson(200, { ok: true, ...result });
          return;
        }

        if (action === 'batch') {
          const rawWs = typeof body?.workspace === 'string' ? body.workspace.trim() : '';
          if (!rawWs) throw Object.assign(new Error('--workspace is required.'), { statusCode: 400 });
          const rawTabs = Array.isArray(body?.tabs) ? body.tabs : null;
          if (!rawTabs || rawTabs.length === 0) {
            throw Object.assign(new Error('tabs array must contain at least one entry.'), { statusCode: 400 });
          }
          const maxSessions = termManager.maxSessions ?? 12;
          if (rawTabs.length > maxSessions) {
            throw Object.assign(
              new Error(`Batch requests at most ${maxSessions} tabs (got ${rawTabs.length}).`),
              { statusCode: 400 },
            );
          }
          const defaultReplace = Boolean(body.replace);
          const defaultFocus = body.focusDrawer !== false && body.focus !== false;
          const specs = [];
          for (let i = 0; i < rawTabs.length; i++) {
            try {
              specs.push(await prepareCliTabSpec(rawTabs[i], rawWs, { defaultReplace, defaultFocus }));
            } catch (err) {
              throw Object.assign(new Error(`tabs[${i}]: ${err?.message || err}`), { statusCode: err?.statusCode || 400 });
            }
          }
          const tabs = await termManager.runCliSerialized(async () => {
            const toReplaceIds = new Set();
            for (const spec of specs) {
              if (!spec.replace) continue;
              for (const s of termManager.sessions.values()) {
                if (s.kind === 'local' && s.title === spec.finalTitle && sessionMatchesWorkspace(s, spec.workspaceRoot)) {
                  toReplaceIds.add(s.id);
                }
              }
            }
            const remainingLive = [...termManager.sessions.values()].filter(
              (s) => s.alive && !toReplaceIds.has(s.id),
            ).length;
            if (remainingLive + specs.length > maxSessions) {
              throw Object.assign(
                new Error(
                  `Maximum of ${maxSessions} terminal sessions would be exceeded (${remainingLive} active + ${specs.length} new). Close an existing tab or pass --replace.`,
                ),
                { statusCode: 400 },
              );
            }
            const created = [];
            for (const spec of specs) {
              created.push(await executeCliTabSpec(spec));
            }
            return created;
          });
          sendJson(200, {
            ok: true,
            workspace: specs[0].workspaceRoot,
            count: tabs.length,
            tabs,
          });
          return;
        }

        if (action === 'close') {
          const sid = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
          const title = typeof body?.title === 'string' ? body.title.trim() : '';
          const all = Boolean(body?.all);
          const selectorCount = [Boolean(sid), Boolean(title), all].filter(Boolean).length;
          if (selectorCount !== 1) {
            throw Object.assign(
              new Error('Specify exactly one of sessionId (--session), title (--title), or all (--all).'),
              { statusCode: 400 },
            );
          }
          if (/[\r\n\0]/.test(title)) {
            throw Object.assign(new Error('Invalid characters in title.'), { statusCode: 400 });
          }
          const normWs =
            typeof body?.workspace === 'string' && body.workspace.trim()
              ? resolveWorkspaceRoot(body.workspace.trim())
              : '';

          const closedSessionIds = await termManager.runCliSerialized(() => {
            if (sid) {
              const target = termManager.sessions.get(sid);
              if (!target) {
                throw Object.assign(
                  new Error(termManager.closedIds?.has(sid) ? 'Terminal session was already closed.' : 'Terminal session not found.'),
                  { statusCode: 404 },
                );
              }
              if (normWs && !sessionMatchesWorkspace(target, normWs)) {
                throw Object.assign(
                  new Error(`Terminal session ${sid} does not belong to workspace ${normWs}.`),
                  { statusCode: 403 },
                );
              }
              return closeMatchingCliSessions((s) => s.id === sid);
            }
            if (title) {
              const ids = closeMatchingCliSessions(
                (s) => s.title === title && (!normWs || sessionMatchesWorkspace(s, normWs)),
              );
              if (ids.length === 0) {
                throw Object.assign(
                  new Error(`No terminal session found with title "${title}"${normWs ? ` in ${normWs}` : ''}.`),
                  { statusCode: 404 },
                );
              }
              return ids;
            }
            return closeMatchingCliSessions((s) => !normWs || sessionMatchesWorkspace(s, normWs));
          });

          sendJson(200, {
            ok: true,
            closed: closedSessionIds.length > 0,
            closedCount: closedSessionIds.length,
            closedSessionIds,
            ...(normWs ? { workspace: normWs } : {}),
          });
          return;
        }

        throw Object.assign(new Error(`Unsupported CLI terminal action: ${action || '(missing)'}`), { statusCode: 400 });
      } catch (err) {
        sendJson(err?.statusCode || 400, { ok: false, error: err?.message || String(err) });
      }
    },
    { ownAuth: true },
  );

  server.disposeSidekick = ({ keepTerminalManager = false } = {}) => {
    watchPool.dispose();
    if (!keepTerminalManager) {
      stopMenuBarHelperSync(dataDir);
      if (termManager.ipcPublished) {
        removeIpcEndpoint({ pid: process.pid, ipcDir: termManager.ipcPublished.ipcDir });
        termManager.ipcPublished = null;
      }
      termManager.disposeAll();
    }
    approvals.disposeAll();
    wsApiManager.disposeAll();
    portForwards.disposeAll();
    process.removeListener('exit', stopPublicShare);
    publicShare.stop();
    sftpManager.disposeAll().catch(() => {});
    dbManager.closeAll().catch(() => {});
  };

  return server;
}

export async function startSidekickServer(argv = process.argv.slice(2), { ipcDir = '' } = {}) {
  const dataDir = parseDataDir(argv);
  let hasBuiltinSqlite = false;
  try {
    await import('node:sqlite');
    hasBuiltinSqlite = true;
  } catch {
    // Fallback check uses sqlite3 CLI
  }
  for (const dep of checkPlatformDependencies({ hasBuiltinSqlite })) {
    if (dep.required && !dep.available) {
      console.error(`[sidekick] Missing dependency (${dep.id}): ${dep.message}`);
    }
  }
  const terminalManager = new TerminalManager();
  try {
    await terminalManager.ensureWsServer();
    if (terminalManager.wsPort) {
      const saved = new WorkspaceStateStore(dataDir).load();
      writeIpcEndpoint(
        {
          pid: process.pid,
          port: terminalManager.wsPort,
          token: terminalManager.wsToken,
          dataDir,
          workspaces: saved.activeWorkspaces?.length
            ? saved.activeWorkspaces
            : saved.activeWorkspace
              ? [saved.activeWorkspace]
              : [],
        },
        { ipcDir },
      );
      terminalManager.ipcPublished = { ipcDir };
    }
  } catch {
    // Non-fatal; fallback polling still works
  }

  const stdioTransport = new StdioServerTransport();
  let stdioStarted = false;
  let activeTransport = null;
  let currentServer = null;
  let reloadQueue = Promise.resolve();

  const createSessionTransport = () => ({
    start: async () => {
      if (!stdioStarted) {
        stdioStarted = true;
        await stdioTransport.start();
      }
    },
    send: (message, options) => stdioTransport.send(message, options),
    close: async () => {},
  });

  stdioTransport.onmessage = (message, extra) => {
    activeTransport?.onmessage?.(message, extra);
  };
  stdioTransport.onerror = (err) => {
    activeTransport?.onerror?.(err);
  };
  stdioTransport.onclose = () => {
    activeTransport?.onclose?.();
  };

  const onReloadBackend = {
    canReload: canReloadInProcess(),
    async prepare() {
      const { mod } = await loadFreshServerModule();
      return {
        commit: () => {
          const run = async () => {
            const oldServer = currentServer;
            const clientCaps = oldServer?.server?.getClientCapabilities?.();
            const clientVer = oldServer?.server?.getClientVersion?.();
            const nextServer = mod.createSidekickServer(dataDir, {
              terminalManager,
              onReloadBackend,
            });
            if (clientCaps) nextServer.server._clientCapabilities = clientCaps;
            if (clientVer) nextServer.server._clientVersion = clientVer;
            const nextTransport = createSessionTransport();
            activeTransport = nextTransport;
            await nextServer.connect(nextTransport);
            currentServer = nextServer;
            oldServer?.disposeSidekick?.({ keepTerminalManager: true });
            await oldServer?.close?.().catch(() => {});
            try {
              nextServer.sendToolListChanged?.();
              nextServer.sendResourceListChanged?.();
            } catch {
              // Client may not subscribe to listChanged notifications
            }
          };
          reloadQueue = reloadQueue.then(run, run);
          return reloadQueue;
        },
      };
    },
  };

  currentServer = createSidekickServer(dataDir, { terminalManager, onReloadBackend });
  const cleanup = () => currentServer?.disposeSidekick?.();
  process.on('exit', cleanup);
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.stdin.on('close', cleanup);
  const initialTransport = createSessionTransport();
  activeTransport = initialTransport;
  await currentServer.connect(initialTransport);
  return currentServer;
}

const isReloadedModule = new URL(import.meta.url).searchParams.has('skgen');
const isMain =
  !isReloadedModule &&
  Boolean(process.argv[1]) &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  await startSidekickServer(process.argv.slice(2));
}
