import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rebuildPluginUi, refreshMcpServer } from '../src/plugin_reload.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const args = process.argv.slice(2);
const noBuild = args.includes('--no-build');
const srvIdx = args.indexOf('--server');
const serverName = srvIdx !== -1 && args[srvIdx + 1] ? args[srvIdx + 1] : 'sidekick_sidekick';

if (!noBuild) {
  const buildRes = await rebuildPluginUi(root);
  console.log(buildRes.output || (buildRes.rebuilt ? 'Rebuilt UI.' : buildRes.reason));
}

const rpcRes = await refreshMcpServer({ serverName });
if (rpcRes.refreshed) {
  console.log(`Restarted MCP server "${rpcRes.serverName}" via LanguageServerService.`);
} else {
  console.log(`Skipped MCP server restart: ${rpcRes.reason}. Restart "${serverName}" from MCP Servers settings if backend changed.`);
}
