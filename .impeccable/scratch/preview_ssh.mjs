import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listDirectory, getGitStatus } from '../../src/workspace.mjs';

const ROOT = resolve(process.cwd());
const APP_HTML = readFileSync(join(ROOT, 'dist/app.html'), 'utf-8');
const entries = listDirectory(ROOT, '.').entries || [];
const git = await getGitStatus(ROOT).catch(() => ({ isRepo: true, branch: 'main', files: [] }));

const hostsData = [
  {
    id: 'h_prod_api',
    label: 'prod-api',
    group: 'Production',
    hostname: '10.20.1.14',
    port: 22,
    username: 'ubuntu',
    protocol: 'ssh',
    proxyJump: 'bastion-jkt',
    identityFile: '~/.ssh/id_ed25519_prod',
    source: 'local',
    hasPassword: true,
    agentForwarding: true,
    autoReconnect: true,
    sessionLog: false,
    lastUsedAt: Date.now() - 120000,
    portForwards: [
      { type: 'local', bindAddress: '127.0.0.1', bindPort: 5432, destHost: '10.20.1.50', destPort: 5432, label: 'Postgres' },
      { type: 'dynamic', bindAddress: '127.0.0.1', bindPort: 1080, label: 'SOCKS5' },
    ],
  },
  {
    id: 'h_bastion',
    label: 'bastion-jkt',
    group: 'Production',
    hostname: '203.0.113.10',
    port: 22,
    username: 'ops',
    protocol: 'ssh',
    identityFile: '~/.ssh/id_ed25519',
    source: 'local',
    lastUsedAt: Date.now() - 600000,
    portForwards: [],
  },
  {
    id: 'h_staging',
    label: 'staging-worker',
    group: 'Staging',
    hostname: '10.20.2.88',
    port: 22,
    username: 'deploy',
    protocol: 'ssh',
    source: 'ssh_config',
    lastUsedAt: Date.now() - 7200000,
    portForwards: [],
  },
];

const snippetsData = [
  { id: 'sn1', title: 'Tail API Errors', group: 'Docker', command: 'docker compose logs -f --tail=100 api' },
  { id: 'sn2', title: 'Nginx Reload', group: 'General', command: 'sudo nginx -t && sudo systemctl reload nginx' },
  { id: 'sn3', title: 'Disk & Inodes', group: 'General', command: 'df -hT /srv && df -i /srv' },
];

const tunnelsData = [
  { hostId: 'h_prod_api', index: 0, status: 'active', description: 'L 127.0.0.1:5432 -> 10.20.1.50:5432' },
];

const makeBridge = (opts) => `<script>
(function(){
  const snap = ${JSON.stringify({
    workspace: ROOT,
    name: 'sidekick',
    roots: [{ workspace: ROOT, name: 'sidekick', entries, git }],
    git,
    entries,
    settings: { theme: opts.theme, workbenchLayout: 'classic', sidebarSide: 'right', terminalPosition: 'bottom', privacyMode: false },
    serverBootId: 'preview-ssh',
  })};
  window.postMessage = function(msg) {
    if (!msg || msg.jsonrpc !== '2.0') return;
    const send = (payload) => setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data: payload, origin: window.location.origin, source: window })), 0);
    if (msg.method === 'ui/initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2025-11-21',
          hostInfo: { name: 'antigravity-preview', version: '1.0' },
          hostCapabilities: { message: {}, updateModelContext: {} },
          hostContext: { theme: ${JSON.stringify(opts.theme === 'light' ? 'light' : 'dark')}, displayMode: 'inline' },
        },
      });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: snap } });
        setTimeout(() => {
          document.querySelector('.activity-btn[data-view="hosts"]')?.click();
          setTimeout(() => {
            if (${JSON.stringify(opts.mode)} === 'form') {
              document.querySelector('[data-host-id="h_prod_api"] [data-host-ssh="h_prod_api"]')?.click();
              setTimeout(() => {
                document.querySelector('[data-ssh-wb-mode="tunnels"]')?.click();
                document.getElementById('actHostAdd')?.click();
                setTimeout(() => {
                  const hf = document.getElementById('hfHost');
                  if (hf) hf.value = '10.20.1.14';
                  document.getElementById('btnHostTestForm')?.click();
                }, 120);
              }, 160);
            } else {
              document.querySelector('[data-host-id="h_prod_api"] [data-host-ssh="h_prod_api"]')?.click();
              setTimeout(() => {
                if (${JSON.stringify(opts.mode)} === 'split') {
                  document.querySelector('[data-ssh-wb-sftp-below]')?.click();
                } else if (${JSON.stringify(opts.mode)} === 'splith') {
                  document.getElementById('btnSshSplitH')?.click();
                } else if (${JSON.stringify(opts.mode)} === 'tunnels') {
                  document.querySelector('[data-ssh-wb-mode="tunnels"]')?.click();
                }
              }, 40);
            }
          }, 20);
        }, 20);
      }, 10);
      return;
    }
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      let sc = {};
      if (name === 'sidekick_sync') sc = snap;
      else if (name === 'sidekick_services') {
        sc = { cpu: { pct: 18 }, mem: { pct: 44, used: 7516192768, total: 17179869184 }, disk: { pct: 51 }, sidekick: { rss: 94371840 }, cores: 8 };
      } else if (name === 'sidekick_ssh_hosts') {
        if (args.action === 'list') sc = { hosts: ${JSON.stringify(hostsData)}, snippets: ${JSON.stringify(snippetsData)}, sshKeys: ['~/.ssh/id_ed25519', '~/.ssh/id_ed25519_prod'], keychainAvailable: true };
        else if (args.action === 'test_connection') sc = { ok: true, protocol: 'ssh', target: (args.username || 'ubuntu') + '@' + args.hostname + ':' + (args.port || 22), via: args.proxyJump || 'bastion-jkt', durationMs: 18 };
      } else if (name === 'sidekick_port_forward') {
        sc = { tunnels: ${JSON.stringify(tunnelsData)} };
      } else if (name === 'sidekick_term_open') {
        sc = { sessionId: 'ssh_preview_1', title: 'prod-api', sshState: 'connected', connLogs: [{ status: 'ok', text: 'Connected via bastion-jkt' }], wsUrl: '' };
      } else if (name === 'sidekick_term_poll') {
        sc = {
          alive: true,
          sshState: 'connected',
          connLogs: [{ status: 'ok', text: 'Authenticated with ~/.ssh/id_ed25519_prod' }],
          cursor: 1,
          chunks: ['\\r\\nubuntu@prod-api:/srv/app$ docker compose ps\\r\\napi-gateway   Up 4 days   0.0.0.0:8080->8080/tcp\\r\\nubuntu@prod-api:/srv/app$ '],
        };
      } else if (name === 'sidekick_sftp') {
        if (args.action === 'connect') sc = { connId: 'sftp_p1', cwd: '/srv/app/releases', hostLabel: 'prod-api', via: '203.0.113.10:22' };
        else if (args.action === 'list_local') {
          sc = {
            path: ROOT,
            parent: resolve(ROOT, '..'),
            entries: [
              { name: 'src', path: ROOT + '/src', type: 'dir', size: 0, mtime: Date.now() - 300000 },
              { name: 'package.json', path: ROOT + '/package.json', type: 'file', size: 1859, mtime: Date.now() - 120000, mode: 0o644 },
              { name: 'README.md', path: ROOT + '/README.md', type: 'file', size: 21316, mtime: Date.now() - 600000, mode: 0o644 },
            ],
          };
        } else if (args.action === 'list_remote') {
          sc = {
            path: '/srv/app/releases',
            parent: '/srv/app',
            entries: [
              { name: 'current', path: '/srv/app/releases/current', type: 'dir', size: 0, mtime: Date.now() - 3600000 },
              { name: '.env.production', path: '/srv/app/releases/.env.production', type: 'file', size: 1240, mtime: Date.now() - 86400000, mode: 0o600 },
              { name: 'app.bundle.js', path: '/srv/app/releases/app.bundle.js', type: 'file', size: 482910, mtime: Date.now() - 60000, mode: 0o644 },
            ],
          };
        }
      }
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc } });
    }
  };
})();
</script>`;

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const opts = {
    theme: u.searchParams.get('theme') || 'dark',
    mode: u.searchParams.get('mode') || 'split',
  };
  const html = APP_HTML.replace('</head>', `${makeBridge(opts)}</head>`);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

await new Promise((r) => srv.listen(4182, '127.0.0.1', r));
console.log('SSH preview ready on http://127.0.0.1:4182/');
