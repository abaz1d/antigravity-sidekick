import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listDirectory, getGitStatus } from '../../src/workspace.mjs';
import { taskSlotKey } from '../../src/ui/services_view.mjs';

const ROOT = resolve(process.cwd());
const APP_HTML = readFileSync(join(ROOT, 'dist/app.html'), 'utf-8');
const entries = listDirectory(ROOT, '.').entries || [];
const git = await getGitStatus(ROOT).catch(() => ({ isRepo: true, branch: 'main', files: [] }));

const devKey = taskSlotKey(ROOT, 'web/pkg:dev');
const apiKey = taskSlotKey(ROOT, 'api/go:run');
const flutterKey = taskSlotKey(ROOT, 'mobile/pub:run:staging');

const servicesSnapshot = {
  tasks: {
    groups: [
      {
        workspace: ROOT,
        workspaceName: 'acme-commerce',
        tasks: [
          { id: 'web/pkg:dev', source: 'package.json', name: 'dev', command: 'pnpm run dev', detail: 'vite --port 5173', dir: 'web', cwd: join(ROOT, 'web') },
          { id: 'web/pkg:build', source: 'package.json', name: 'build', command: 'pnpm run build', detail: 'vite build', dir: 'web', cwd: join(ROOT, 'web') },
          { id: 'web/pkg:test', source: 'package.json', name: 'test', command: 'pnpm run test', detail: 'vitest run', dir: 'web', cwd: join(ROOT, 'web') },
          { id: 'api/go:run', source: 'go.mod', name: 'run', command: 'go run ./cmd/api', detail: 'HTTP API :8080', dir: 'api', cwd: join(ROOT, 'api') },
          { id: 'mobile/pub:run:staging', source: 'pubspec.yaml', name: 'run:staging', command: 'flutter run --flavor staging -t lib/main_staging.dart', detail: 'Staging Mobile', dir: 'mobile', cwd: join(ROOT, 'mobile') },
          { id: 'komcad-mobile-pimpinan-2026/pub:run', source: 'pubspec.yaml', name: 'run', command: 'flutter run', detail: 'Flutter run', dir: 'komcad-mobile-pimpinan-2026', cwd: join(ROOT, 'komcad-mobile-pimpinan-2026') },
          { id: 'komcad-mobile-pimpinan-2026/pub:run:dev', source: 'pubspec.yaml', name: 'run dev', command: 'flutter run -t lib/main_dev.dart', detail: 'Flutter dev', dir: 'komcad-mobile-pimpinan-2026', cwd: join(ROOT, 'komcad-mobile-pimpinan-2026') },
          { id: 'komcad-mobile-publik-2026/pub:run:dev', source: 'pubspec.yaml', name: 'run dev', command: 'flutter run -t lib/main_dev.dart', detail: 'Flutter dev', dir: 'komcad-mobile-publik-2026', cwd: join(ROOT, 'komcad-mobile-publik-2026') },
          { id: 'web-komcad-2026/pkg:dev', source: 'package.json', name: 'dev', command: 'npm run dev', detail: 'vite', dir: 'web-komcad-2026', cwd: join(ROOT, 'web-komcad-2026') },
        ],
      },
    ],
  },
  ports: {
    available: true,
    ports: [
      { pid: 41890, port: 5173, address: '127.0.0.1', command: 'vite', url: 'http://localhost:5173', scope: 'project', taskSlot: devKey },
      { pid: 42105, port: 8080, address: '*', command: 'acme-api-go', url: 'http://localhost:8080', scope: 'project', taskSlot: apiKey },
      { pid: 51204, port: 9100, address: '127.0.0.1', command: 'dart', url: 'http://localhost:9100', scope: 'project', taskSlot: flutterKey },
      { pid: 1124, port: 5432, address: '0.0.0.0', command: 'docker-proxy', url: 'http://localhost:5432', scope: 'project', docker: true },
      { pid: 1188, port: 6379, address: '0.0.0.0', command: 'docker-proxy', url: 'http://localhost:6379', scope: 'project', docker: true },
      { pid: 1304, port: 9000, address: '127.0.0.1', command: 'minio', url: 'http://localhost:9000', scope: 'project' },
      { pid: 702, port: 7000, address: '*', command: 'ControlCe', url: 'http://localhost:7000', scope: 'other' },
    ],
  },
  docker: {
    available: true,
    containers: [
      { id: 'a91f4c021122', name: 'acme-postgres-1', image: 'postgres:16-alpine', status: 'Up 3 hours', state: 'running', running: true, ports: '0.0.0.0:5432->5432/tcp', composeDir: ROOT, composeProject: 'acme-commerce' },
      { id: 'b33e9a103344', name: 'acme-redis-1', image: 'redis:7-alpine', status: 'Up 3 hours', state: 'running', running: true, ports: '0.0.0.0:6379->6379/tcp', composeDir: ROOT, composeProject: 'acme-commerce' },
      { id: 'c82d11045566', name: 'acme-mailpit', image: 'axllent/mailpit:latest', status: 'Exited (0) 2 days ago', state: 'exited', running: false, ports: '', composeDir: ROOT, composeProject: 'acme-commerce' },
    ],
  },
  compose: {
    files: [
      { id: 'cf1', relPath: 'compose.yaml', file: join(ROOT, 'compose.yaml'), workspace: ROOT, workspaceName: 'acme-commerce' },
    ],
  },
  runs: [
    { slotKey: devKey, sessionId: 'sess-dev', alive: true, running: true, process: 'vite', pids: [41890] },
    { slotKey: apiKey, sessionId: 'sess-api', alive: true, running: true, process: 'acme-api-go', pids: [42105] },
    { slotKey: flutterKey, sessionId: 'sess-flutter', alive: true, running: true, process: 'dart', pids: [51204] },
  ],
  pins: {
    [ROOT]: ['compose:compose.yaml', 'web/pkg:dev', 'api/go:run', 'mobile/pub:run:staging'],
  },
};

const makeBridge = (opts) => `<script>
(function(){
  const snap = ${JSON.stringify({
    workspace: ROOT,
    name: 'acme-commerce',
    roots: [{ workspace: ROOT, name: 'acme-commerce', entries, git }],
    git,
    entries,
    settings: { theme: opts.theme, workbenchLayout: 'classic', sidebarSide: 'right', terminalPosition: 'bottom' },
    serverBootId: 'preview-svc',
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
          document.querySelector('.activity-btn[data-view="services"]')?.click();
          setTimeout(() => {
            if (${JSON.stringify(opts.mode)} !== 'sidebar') {
              document.getElementById('btnSvcWorkbench')?.click();
              setTimeout(() => {
                document.querySelector('[data-svc-wb-mode="' + ${JSON.stringify(opts.mode)} + '"]')?.click();
              }, 80);
            }
          }, 120);
        }, 120);
      }, 20);
      return;
    }
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      let sc = {};
      if (name === 'sidekick_sync') sc = snap;
      else if (name === 'sidekick_services') {
        if (args.action === 'snapshot') sc = ${JSON.stringify(servicesSnapshot)};
        else if (args.action === 'task_status') sc = { runs: ${JSON.stringify(servicesSnapshot.runs)}, ports: ${JSON.stringify(servicesSnapshot.ports)} };
        else sc = { cpu: { pct: 18 }, mem: { pct: 44, used: 7516192768, total: 17179869184 }, disk: { pct: 51 }, sidekick: { rss: 94371840 }, cores: 8 };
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
    mode: u.searchParams.get('mode') || 'stack',
  };
  const html = APP_HTML.replace('</head>', `${makeBridge(opts)}</head>`).replace(
    'settings: { theme: opts.theme',
    'settings: { theme: ' + JSON.stringify(opts.theme),
  );
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

await new Promise((r) => srv.listen(4181, '127.0.0.1', r));
console.log('Preview ready on http://127.0.0.1:4181/');
