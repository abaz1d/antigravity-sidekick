import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listDirectory, getGitStatus } from '../../src/workspace.mjs';

const ROOT = resolve(process.cwd());
const APP_HTML = readFileSync(join(ROOT, 'dist/app.html'), 'utf-8');

const entries = listDirectory(ROOT, '.').entries || [];
const git = await getGitStatus(ROOT).catch(() => ({ isRepo: true, branch: 'main', files: [] }));
const pkgJson = readFileSync(join(ROOT, 'package.json'), 'utf-8');

const makeBridgeScript = (theme, view, openTab) => `<script>
(function(){
  const snap = ${JSON.stringify({
    workspace: ROOT,
    name: 'sidekick',
    roots: [{ workspace: ROOT, name: 'sidekick', entries, git }],
    git,
    entries,
    settings: { theme, showSystemStats: true },
    serverBootId: 'preview-boot',
    uiProtocolVersion: 99,
  })};
  const origPost = window.postMessage.bind(window);
  window.postMessage = function(msg, targetOrigin) {
    if (msg && typeof msg === 'object' && msg.jsonrpc === '2.0' && (msg.method || msg.id)) {
      const send = (payload) => setTimeout(() => {
        window.dispatchEvent(new MessageEvent('message', { data: payload, origin: window.location.origin, source: window }));
      }, 0);
      if (msg.method === 'ui/initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-11-21',
            hostInfo: { name: 'antigravity-preview', version: '1.0' },
            hostCapabilities: { message: {}, updateModelContext: {} },
            hostContext: { theme: ${JSON.stringify(['light', 'solarized-light', 'warm-ivory'].includes(theme) ? 'light' : 'dark')}, displayMode: 'inline' },
          },
        });
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: snap } });
          if (${JSON.stringify(openTab)}) {
            setTimeout(() => {
              const row = document.querySelector('.tree-row[data-rel="package.json"]');
              if (row) row.click();
              const termBtn = document.getElementById('statusTerminal');
              if (termBtn) termBtn.click();
            }, 140);
          }
          if (${JSON.stringify(view)} && ${JSON.stringify(view)} !== 'explorer') {
            setTimeout(() => {
              const btn = ${JSON.stringify(view)} === 'settings'
                ? document.getElementById('btnSettings')
                : document.querySelector('.activity-btn[data-view="' + ${JSON.stringify(view)} + '"]');
              if (btn) btn.click();
            }, 140);
          }
        }, 20);
        return;
      }
      if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        let sc = {};
        if (name === 'sidekick_sync') sc = snap;
        else if (name === 'sidekick_term_io') sc = { sessions: [], closedSessionIds: [] };
        else if (name === 'sidekick_read_file') sc = { content: ${JSON.stringify(pkgJson)}, relPath: args.relPath || 'package.json', size: ${pkgJson.length}, lines: ${pkgJson.split('\n').length} };
        else if (name === 'sidekick_vpn_list') sc = { supported: true, tunnels: [{ name: 'wg-office', state: 'connected', interface: 'utun4', address: '10.8.0.4/24' }, { name: 'wg-prod', state: 'disconnected', interface: 'utun5' }], systemTunnels: [] };
        else if (name === 'sidekick_hosts') sc = { hosts: [{ id: 'h1', label: 'prod-api-01', hostname: '10.20.1.14', port: 22, username: 'deploy', source: 'saved' }], snippets: [{ id: 's1', name: 'Tail nginx', command: 'sudo tail -f /var/log/nginx/error.log' }], recent: [] };
        else if (name === 'sidekick_api') sc = { requests: [{ id: 'r1', name: 'Health Check', group: 'Core', method: 'GET', url: 'http://localhost:3000/health', relPath: '.sidekick/api/health.bru' }], environments: [{ id: 'local', name: 'local' }], history: [] };
        else if (name === 'sidekick_db') sc = { connections: [{ id: 'db1', name: 'local_postgres', kind: 'postgres', env: 'local', host: '127.0.0.1', port: 5432, database: 'sidekick', readOnly: false }] };
        else if (name === 'sidekick_services') {
          const act = args.action;
          if (act === 'system') sc = { cpu: { pct: 18 }, mem: { pct: 44, used: 7516192768, total: 17179869184 }, disk: { pct: 51 }, sidekick: { rss: 94371840 }, cores: 8 };
          else if (act === 'ai_quota') sc = { groups: [] };
          else if (act === 'ai_usage') sc = { totals: { input: 0, output: 0 } };
          else sc = {
            tasks: [],
            taskGroups: [],
            ports: [{ port: 3000, pid: 4120, process: 'node', workspaceMatch: true, command: 'node src/server.mjs' }],
            docker: [],
          };
        }
        else if (name === 'sidekick_git_graph') sc = { commits: [{ hash: 'a1b2c3d', shortHash: 'a1b2c3d', subject: 'feat(ui): Liner-Note Studio Workbench overhaul', author: 'abaz1d', relativeDate: 'now', refs: ['HEAD -> main'] }] };
        else if (name === 'sidekick_git_branches') sc = { current: 'main', branches: ['main'] };
        send({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: sc } });
        return;
      }
      if (msg.id) {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return;
      }
      return;
    }
    return origPost(msg, targetOrigin);
  };
})();
</script>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const theme = (url.searchParams.get('theme') || 'dark').trim() || 'dark';
  const view = url.searchParams.get('view') || 'explorer';
  const openTab = url.searchParams.get('open') === '1';
  const injected = APP_HTML.replace('<script type="module">', `${makeBridgeScript(theme, view, openTab)}<script type="module">`);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
  res.end(injected);
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  console.log(`PREVIEW_URL=http://127.0.0.1:${port}/`);
});
