import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const VALID_SERVER_NAME_RE = /^[a-zA-Z0-9_.-]+$/;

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
