import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listDirectory, getGitStatus } from '../../src/workspace.mjs';

const ROOT = resolve(process.cwd());
const APP_HTML = readFileSync(join(ROOT, 'dist/app.html'), 'utf-8');
const entries = listDirectory(ROOT, '.').entries || [];
const git = await getGitStatus(ROOT).catch(() => ({ isRepo: true, branch: 'main', files: [] }));

const vpnTunnels = [
  {
    id: 'wg_office',
    name: 'office-wg',
    protocol: 'wireguard',
    protocolLabel: 'WireGuard',
    engine: 'wg-quick',
    hasConf: true,
    state: 'connected',
    status: 'Active',
    lastStatusChange: 'up 2h 14m',
    interface: {
      publicKey: 'xK9mP4vQ8zR2wL7nF3tJ6yH1bC5dG0sA9eU4iO2pW8k=',
      addresses: ['10.8.0.2/24', 'fd00:8::2/64'],
      dns: ['10.8.0.1', 'corp.internal'],
      listenPort: 51820,
      mtu: 1420,
    },
    peers: [
      {
        publicKey: '9QpL2vX8mR4wZ7nB3kJ6tF1yH5cD0sA9eU4iO2pW3m=',
        hasPresharedKey: true,
        allowedIPs: ['10.8.0.0/24', '172.16.20.0/22'],
        endpoint: 'vpn-jkt.acme.internal:51820',
        persistentKeepalive: 25,
      },
      {
        publicKey: '2AbC9dEf3GhI4jKl5MnO6pQr7StU8vWx9YzA0bCd1E=',
        hasPresharedKey: false,
        allowedIPs: ['10.9.0.0/24'],
        endpoint: '10.8.2.1:51820',
        persistentKeepalive: null,
      },
    ],
  },
  {
    id: 'ovpn_prod',
    name: 'prod-bastion',
    protocol: 'openvpn',
    protocolLabel: 'OpenVPN',
    engine: 'openvpn',
    hasConf: true,
    state: 'disconnected',
    status: 'Inactive',
    openvpn: {
      remotes: ['198.51.100.14:1194'],
      proto: 'udp',
      dev: 'tun',
      cipher: 'AES-256-GCM',
      auth: 'SHA256',
      inlineBlocks: ['ca', 'tls-crypt'],
      needsUserPass: true,
      hasAuth: true,
      username: 'abaz',
    },
    peers: [],
  },
  {
    id: 'sys_corp',
    name: 'corp-ikev2',
    protocol: 'ikev2',
    protocolLabel: 'IKEv2',
    engine: 'scutil',
    hasConf: false,
    scutilService: 'corp-ikev2',
    scutilSubtype: 'IKEv2',
    state: 'disconnected',
    status: 'Inactive',
    peers: [],
  },
  {
    id: 'wg_staging',
    name: 'staging-wg',
    protocol: 'wireguard',
    protocolLabel: 'WireGuard',
    engine: 'wg-quick',
    hasConf: true,
    state: 'disconnected',
    status: 'Failed',
    lastError: 'utun4 handshake timed out after 10s',
    interface: {
      publicKey: 'mN7bV6cX5zL4kJ3hG2fD1sA0pO9iU8yT7rE6wQ5eR4t=',
      addresses: ['10.12.0.9/24'],
      dns: ['10.12.0.1'],
      listenPort: null,
      mtu: 1420,
    },
    peers: [
      {
        publicKey: 'zX1cV2bN3mK4jH5gF6dS7aP8oI9uY0tR1eW2qA3sD4f=',
        hasPresharedKey: false,
        allowedIPs: ['0.0.0.0/0'],
        endpoint: 'stg.acme.internal:51820',
        persistentKeepalive: 25,
      },
    ],
  },
];

const sampleConf = `[Interface]
PrivateKey = ••••••••••••••••••••••••••••••••••••••••••••
Address = 10.8.0.2/24, fd00:8::2/64
DNS = 10.8.0.1, corp.internal
MTU = 1420

[Peer]
PublicKey = 9QpL2vX8mR4wZ7nB3kJ6tF1yH5cD0sA9eU4iO2pW3m=
PresharedKey = ••••••••••••••••••••••••••••••••••••••••••••
AllowedIPs = 10.8.0.0/24, 172.16.20.0/22
Endpoint = vpn-jkt.acme.internal:51820
PersistentKeepalive = 25`;

const makeBridge = (opts) => `<script>
(function(){
  const snap = ${JSON.stringify({
    workspace: ROOT,
    name: 'sidekick',
    roots: [{ workspace: ROOT, name: 'sidekick', entries, git }],
    git,
    entries,
    settings: { theme: opts.theme, workbenchLayout: 'classic', sidebarSide: 'right', terminalPosition: 'bottom' },
    serverBootId: 'preview-vpn',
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
          document.querySelector('.activity-btn[data-view="vpn"]')?.click();
          const step = () => {
            const peek = document.querySelector('[data-vpn-peek-row="wg_office"]');
            const row = document.querySelector('[data-vpn-select="wg_office"]');
            if (!row) return setTimeout(step, 20);
            peek?.click();
            document.querySelector('[data-vpn-select="wg_office"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
            const applyMode = () => {
              const mode = ${JSON.stringify(opts.mode)};
              if (mode === 'routes') {
                const b = document.querySelector('[data-vpn-tab-mode="routes"]');
                if (!b) return setTimeout(applyMode, 20);
                b.click();
              } else if (mode === 'config') {
                const b = document.querySelector('[data-vpn-tab-mode="config"]');
                if (!b) return setTimeout(applyMode, 20);
                b.click();
              } else if (mode === 'edit') {
                const b = document.getElementById('wgBtnEdit');
                if (!b) return setTimeout(applyMode, 20);
                b.click();
              }
            };
            setTimeout(applyMode, 20);
          };
          setTimeout(step, 20);
        }, 20);
      }, 20);
      return;
    }
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      let sc = {};
      if (name === 'sidekick_sync') sc = snap;
      else if (name === 'sidekick_term_io') {
        sc = { sessions: [], closedSessionIds: [] };
      } else if (name === 'sidekick_services') {
        sc = { cpu: { pct: 18 }, mem: { pct: 44, used: 7516192768, total: 17179869184 }, disk: { pct: 51 }, sidekick: { rss: 94371840 }, cores: 8 };
      } else if (name === 'sidekick_vpn') {
        if (args.action === 'get_conf') {
          sc = {
            id: args.id || 'wg_office',
            name: 'office-wg',
            protocol: 'wireguard',
            hasConf: true,
            publicKey: 'xK9mP4vQ8zR2wL7nF3tJ6yH1bC5dG0sA9eU4iO2pW8k=',
            confText: ${JSON.stringify(sampleConf)},
          };
        } else {
          const isStale = ${JSON.stringify(opts.mode)} === 'stale';
          const list = isStale
            ? ${JSON.stringify(vpnTunnels)}.map((t) => ({ ...t, state: 'disconnected', status: 'Inactive' }))
            : ${JSON.stringify(vpnTunnels)};
          sc = {
            supported: true,
            tunnels: list,
            primary: list[0],
            menuBar: { supported: true, visible: true },
            wgQuickAvailable: true,
            rootHelperInstalled: true,
            rootHelperPaths: { helper: '/Library/PrivilegedHelperTools/sidekick-wg-root', sudoers: '/etc/sudoers.d/sidekick-wireguard' },
            staleDns: isStale ? [{ service: 'Wi-Fi', servers: ['10.8.0.1'] }] : [],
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
    mode: u.searchParams.get('mode') || 'overview',
  };
  const html = APP_HTML.replace('</head>', `${makeBridge(opts)}</head>`);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

await new Promise((r) => srv.listen(4181, '127.0.0.1', r));
console.log('VPN preview ready on http://127.0.0.1:4181/');
