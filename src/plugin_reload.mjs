import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { applyReleaseUpdate, releaseAssetName } from './release_update.mjs';

const execFileAsync = promisify(execFile);
const VALID_SERVER_NAME_RE = /^[a-zA-Z0-9_.-]+$/;
const DEFAULT_REPO_URL = 'https://github.com/abaz1d/antigravity-sidekick.git';
const DEFAULT_UPDATE_CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
const updateCheckCache = new Map();

export function clearUpdateCheckCache(pluginRoot) {
  if (pluginRoot) updateCheckCache.delete(pluginRoot);
  else updateCheckCache.clear();
}

export function parseGitHubRepoSlug(repoUrl) {
  const s = String(repoUrl || '').trim();
  const m = s.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  return m ? m[1] : null;
}

export function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(3, pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function readPackageMeta(pluginRoot) {
  try {
    const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf-8'));
    const rawRepo = typeof pkg?.repository === 'string' ? pkg.repository : pkg?.repository?.url;
    return {
      version: String(pkg?.version || '0.0.0'),
      repoUrl: String(rawRepo || DEFAULT_REPO_URL),
    };
  } catch {
    return { version: '0.0.0', repoUrl: DEFAULT_REPO_URL };
  }
}

async function runGit(pluginRoot, args, { execFileFn = execFileAsync, timeout = 10000 } = {}) {
  const { stdout } = await execFileFn('git', ['-C', pluginRoot, ...args], {
    env: GIT_ENV,
    timeout,
    maxBuffer: 2 * 1024 * 1024,
  });
  return String(stdout || '').trim();
}

async function resolveGitTarget(pluginRoot, { execFileFn = execFileAsync } = {}) {
  const branchRaw = await runGit(pluginRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { execFileFn }).catch(() => '');
  const branch = branchRaw && branchRaw !== 'HEAD' ? branchRaw : 'main';
  const upstream = await runGit(
    pluginRoot,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    { execFileFn },
  ).catch(() => '');
  if (upstream && upstream.includes('/')) {
    const slash = upstream.indexOf('/');
    return {
      branch,
      remoteName: upstream.slice(0, slash),
      remoteBranch: upstream.slice(slash + 1),
      remoteRef: upstream,
    };
  }
  const hasOrigin = await runGit(pluginRoot, ['remote', 'get-url', 'origin'], { execFileFn })
    .then(() => true)
    .catch(() => false);
  if (!hasOrigin) return null;
  return {
    branch,
    remoteName: 'origin',
    remoteBranch: branch,
    remoteRef: `origin/${branch}`,
  };
}

/**
 * Check whether a newer Sidekick revision/version is available on the configured remote.
 */
export async function checkPluginUpdate(
  pluginRoot,
  {
    force = false,
    cacheTtlMs = DEFAULT_UPDATE_CACHE_TTL_MS,
    now = Date.now(),
    execFileFn = execFileAsync,
    fetchFn = fetch,
  } = {},
) {
  const cached = updateCheckCache.get(pluginRoot);
  if (!force && cached && now - cached.checkedAt < cacheTtlMs) {
    return cached.result;
  }

  const { version: currentVersion, repoUrl } = readPackageMeta(pluginRoot);
  const base = {
    checkedAt: now,
    currentVersion,
    remoteVersion: currentVersion,
    localSha: null,
    remoteSha: null,
    behindCount: 0,
    latestSummary: '',
    mode: 'unknown',
    branch: 'main',
    remoteRef: null,
    updateAvailable: false,
    canSelfUpdate: false,
    dirty: false,
    repoUrl,
    error: null,
  };

  const isGit = await runGit(pluginRoot, ['rev-parse', '--is-inside-work-tree'], { execFileFn })
    .then((out) => out === 'true')
    .catch(() => false);

  let result = base;
  if (isGit) {
    const localSha = await runGit(pluginRoot, ['rev-parse', '--short', 'HEAD'], { execFileFn }).catch(() => null);
    const dirty = await runGit(pluginRoot, ['status', '--porcelain'], { execFileFn })
      .then((out) => Boolean(out))
      .catch(() => false);
    const target = await resolveGitTarget(pluginRoot, { execFileFn });
    if (!target) {
      result = {
        ...base,
        mode: 'git',
        localSha,
        dirty,
        error: 'No git remote configured.',
      };
    } else {
      try {
        await runGit(pluginRoot, ['fetch', '--quiet', target.remoteName, target.remoteBranch], {
          execFileFn,
          timeout: 8000,
        });
        const behindRaw = await runGit(
          pluginRoot,
          ['rev-list', '--count', `HEAD..${target.remoteRef}`],
          { execFileFn },
        );
        const behindCount = Number.parseInt(behindRaw, 10) || 0;
        const remoteSha = await runGit(pluginRoot, ['rev-parse', '--short', target.remoteRef], {
          execFileFn,
        }).catch(() => null);
        let remoteVersion = currentVersion;
        let latestSummary = '';
        if (behindCount > 0) {
          latestSummary = await runGit(pluginRoot, ['log', '-1', '--format=%s', target.remoteRef], {
            execFileFn,
          }).catch(() => '');
          const remotePkg = await runGit(pluginRoot, ['show', `${target.remoteRef}:package.json`], {
            execFileFn,
          }).catch(() => '');
          try {
            if (remotePkg) remoteVersion = String(JSON.parse(remotePkg)?.version || currentVersion);
          } catch {
            // keep currentVersion if remote package.json cannot be parsed
          }
        }
        result = {
          ...base,
          mode: 'git',
          branch: target.branch,
          remoteRef: target.remoteRef,
          localSha,
          remoteSha,
          remoteVersion,
          behindCount,
          latestSummary,
          dirty,
          updateAvailable: behindCount > 0,
          canSelfUpdate: behindCount > 0 && !dirty,
        };
      } catch (err) {
        result = {
          ...base,
          mode: 'git',
          branch: target.branch,
          remoteRef: target.remoteRef,
          localSha,
          dirty,
          error: err?.message || 'Failed to check git remote for updates.',
        };
      }
    }
  } else {
    const slug = parseGitHubRepoSlug(repoUrl);
    if (slug) {
      try {
        const res = await fetchFn(`https://raw.githubusercontent.com/${slug}/main/package.json`, {
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const remotePkg = await res.json();
        const remoteVersion = String(remotePkg?.version || currentVersion);
        const newer = compareSemver(remoteVersion, currentVersion) > 0;
        result = {
          ...base,
          mode: 'copy',
          remoteVersion,
          behindCount: newer ? 1 : 0,
          latestSummary: newer ? `v${remoteVersion}` : '',
          updateAvailable: newer,
          canSelfUpdate: newer && Boolean(releaseAssetName()),
        };
      } catch (err) {
        result = {
          ...base,
          mode: 'copy',
          error: err?.message || 'Failed to check GitHub for updates.',
        };
      }
    }
  }

  // Only cache successful checks so transient offline states recover on the next attempt
  if (!result.error) {
    updateCheckCache.set(pluginRoot, { checkedAt: now, result });
  }
  return result;
}

/**
 * Update a git checkout with a fast-forward pull (refreshing production dependencies if needed), or a
 * release-bundle install with the latest verified release.
 */
export async function applyPluginUpdate(
  pluginRoot,
  { execFileFn = execFileAsync, npmBin, fetchFn = fetch, platform, arch } = {},
) {
  const isGit = await runGit(pluginRoot, ['rev-parse', '--is-inside-work-tree'], { execFileFn })
    .then((out) => out === 'true')
    .catch(() => false);
  if (!isGit) {
    const { version, repoUrl } = readPackageMeta(pluginRoot);
    const res = await applyReleaseUpdate(pluginRoot, {
      repoSlug: parseGitHubRepoSlug(repoUrl),
      currentVersion: version,
      isNewer: (next, prev) => compareSemver(next, prev) > 0,
      fetchFn,
      platform,
      arch,
    });
    clearUpdateCheckCache(pluginRoot);
    return res;
  }

  const statusOut = await runGit(pluginRoot, ['status', '--porcelain'], { execFileFn });
  if (statusOut) {
    throw new Error('Local uncommitted changes detected in Sidekick directory; commit or stash them before updating.');
  }

  const target = await resolveGitTarget(pluginRoot, { execFileFn });
  if (!target) {
    throw new Error('No git remote configured for Sidekick.');
  }

  const prevSha = await runGit(pluginRoot, ['rev-parse', 'HEAD'], { execFileFn });
  await runGit(pluginRoot, ['pull', '--ff-only', target.remoteName, target.remoteBranch], {
    execFileFn,
    timeout: 30000,
  });
  const nextSha = await runGit(pluginRoot, ['rev-parse', 'HEAD'], { execFileFn });

  let depsInstalled = false;
  if (prevSha !== nextSha) {
    const changed = await runGit(pluginRoot, ['diff', '--name-only', prevSha, nextSha], {
      execFileFn,
    }).catch(() => '');
    const files = changed.split(/\r?\n/).filter(Boolean);
    const needsDeps =
      files.includes('package-lock.json') ||
      (files.includes('package.json') && !existsSync(join(pluginRoot, 'package-lock.json')));
    if (needsDeps) {
      const isWin = process.platform === 'win32';
      const nodeDir = dirname(process.execPath);
      const npmCandidate = join(nodeDir, isWin ? 'npm.cmd' : 'npm');
      const resolvedNpm = npmBin || (existsSync(npmCandidate) ? npmCandidate : isWin ? 'npm.cmd' : 'npm');
      await execFileFn(resolvedNpm, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
        cwd: pluginRoot,
        timeout: 120000,
        shell: isWin && /\.cmd$/i.test(resolvedNpm),
        maxBuffer: 4 * 1024 * 1024,
      });
      depsInstalled = true;
    }
  }

  clearUpdateCheckCache(pluginRoot);
  return {
    updated: prevSha !== nextSha,
    prevSha: prevSha.slice(0, 7),
    nextSha: nextSha.slice(0, 7),
    depsInstalled,
  };
}

/**
 * Rebuild Sidekick's bundled HTML UI when running from a source checkout.
 */
export async function rebuildPluginUi(pluginRoot, { execFileFn = execFileAsync } = {}) {
  const buildScript = join(pluginRoot, 'scripts', 'build.mjs');
  if (!existsSync(buildScript)) {
    return { rebuilt: false, reason: 'No build script found (prebuilt plugin)' };
  }
  try {
    const { stdout } = await execFileFn(process.execPath, [buildScript], {
      cwd: pluginRoot,
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { rebuilt: true, output: String(stdout || '').trim() };
  } catch (err) {
    const lines = String(err?.stderr || err?.stdout || err?.message || err).trim().split('\n');
    const firstError = lines.findIndex((l) => /\[ERROR\]|error/i.test(l));
    const detail = (firstError >= 0 ? lines.slice(firstError, firstError + 8) : lines.slice(-20)).join('\n');
    const e = new Error(`UI build failed:\n${detail}`);
    e.buildFailed = true;
    throw e;
  }
}

/**
 * Whether Antigravity's documented LanguageServerService RefreshMcpServers endpoint can be called.
 */
export function canRefreshMcpServer(env = process.env) {
  return Boolean(env?.ANTIGRAVITY_CSRF_TOKEN);
}

/**
 * Build the RefreshMcpServers URL from ANTIGRAVITY_LS_ADDRESS.
 */
export function buildRefreshMcpUrl(env = process.env) {
  const raw = String(env?.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387').trim().replace(/\/+$/, '');
  const base = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  return `${base}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`;
}

/**
 * Ask Antigravity Language Server to restart the specified MCP server via documented RPC.
 */
export async function refreshMcpServer({
  serverName = 'sidekick_sidekick',
  env = process.env,
  fetchFn = fetch,
} = {}) {
  if (!VALID_SERVER_NAME_RE.test(serverName)) {
    throw new Error('Invalid MCP server name.');
  }
  if (!canRefreshMcpServer(env)) {
    return {
      refreshed: false,
      supported: false,
      reason: 'ANTIGRAVITY_CSRF_TOKEN is unavailable in this process',
    };
  }
  const res = await fetchFn(buildRefreshMcpUrl(env), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-codeium-csrf-token': env.ANTIGRAVITY_CSRF_TOKEN,
    },
    body: JSON.stringify({ serverName }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`RefreshMcpServers failed (HTTP ${res.status})`);
  }
  return { refreshed: true, supported: true, serverName };
}
