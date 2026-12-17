import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listDirectory, getGitStatus } from '../../src/workspace.mjs';

const ROOT = resolve(process.cwd());
const APP_HTML = readFileSync(join(ROOT, 'dist/app.html'), 'utf-8');
const entries = listDirectory(ROOT, '.').entries || [];
const git = await getGitStatus(ROOT).catch(() => ({ isRepo: true, branch: 'main', files: [] }));

const requests = [
  { relPath: '.sidekick/api/Payments/Create Order.bru', group: 'Payments', name: 'Create Order', method: 'POST', url: '{{BASE_URL}}/v1/orders', seq: 1, format: 'bru' },
  { relPath: '.sidekick/api/Payments/Get Order.bru', group: 'Payments', name: 'Get Order', method: 'GET', url: '{{BASE_URL}}/v1/orders/:id', seq: 2, format: 'bru' },
  { relPath: '.sidekick/api/Payments/Refund.bru', group: 'Payments', name: 'Refund Order', method: 'DELETE', url: '{{BASE_URL}}/v1/orders/:id', seq: 3, format: 'bru' },
  { relPath: '.sidekick/api/Core/Health.bru', group: 'Core', name: 'Health Check', method: 'GET', url: '{{BASE_URL}}/health', seq: 1, format: 'bru' },
  { relPath: '.sidekick/api/Core/Stream.bru', group: 'Core', name: 'Live Events', method: 'WS', url: 'wss://echo.websocket.org', seq: 2, format: 'bru' },
];

const createOrderReq = {
  ...requests[0],
  params: [{ key: 'expand', value: 'customer', enabled: true, in: 'query' }],
  headers: [
    { key: 'Content-Type', value: 'application/json', enabled: true },
    { key: 'X-Idempotency-Key', value: 'ord_99182_retry', enabled: true },
  ],
  auth: { type: 'bearer', token: '{{API_TOKEN}}', username: '', password: '', key: '', value: '', in: 'header' },
  body: {
    mode: 'json',
    raw: '{\n  "customer_id": 1041,\n  "currency": "IDR",\n  "amount": 124000,\n  "coupon": "SAVE20"\n}',
    form: [],
  },
  vars: { pre: [], post: [{ key: 'last_order_id', value: 'res.body.data.id', enabled: true }] },
  assertions: [
    { key: 'res.status', value: 'eq 201', enabled: true },
    { key: 'res.body.ok', value: 'eq true', enabled: true },
  ],
  inherited: { headers: [{ key: 'X-Tenant', from: 'Payments' }], vars: [] },
  docs: '## Create Order\nCreates a pending order and returns the payment URL.\n- Requires `orders:write` scope\n- Returns `201 Created`',
};

const sendResp = {
  ok: true,
  status: 201,
  statusText: 'Created',
  finalUrl: 'https://staging.api.acme.dev/v1/orders?expand=customer',
  durationMs: 118,
  sizeBytes: 342,
  truncated: false,
  isBinary: false,
  isJson: true,
  contentType: 'application/json; charset=utf-8',
  headers: [
    { key: 'content-type', value: 'application/json; charset=utf-8' },
    { key: 'x-request-id', value: 'req_01JFM2A8W7' },
    { key: 'cache-control', value: 'no-store' },
  ],
  bodyText: JSON.stringify(
    {
      ok: true,
      data: {
        id: 'ord_98245',
        status: 'pending_payment',
        amount: 124000,
        currency: 'IDR',
        customer: { id: 1041, tier: 'pro' },
      },
    },
    null,
    2,
  ),
  assertions: [
    { key: 'res.status', op: 'eq', expected: '201', actual: '201', passed: true },
    { key: 'res.body.ok', op: 'eq', expected: 'true', actual: 'true', passed: true },
  ],
  varsSet: [{ key: 'last_order_id', value: 'ord_98245' }],
  varErrors: [],
  scriptSkipped: [],
};

const makeBridge = (opts) => `<script>
(function(){
  try {
    localStorage.setItem('sidekick.apiPins:' + ${JSON.stringify(ROOT)}, JSON.stringify(['.sidekick/api/Core/Health.bru', '.sidekick/api/Payments/Create Order.bru']));
    localStorage.setItem('sidekick.apiInspectorOpen', ${JSON.stringify(opts.mode === 'wb' || opts.mode === 'tree' ? '1' : '0')});
    localStorage.setItem('sidekick.apiSplitLayout', ${JSON.stringify(opts.mode === 'tree' ? 'horizontal' : 'vertical')});
  } catch {}
  const snap = ${JSON.stringify({
    workspace: ROOT,
    name: 'sidekick',
    roots: [{ workspace: ROOT, name: 'sidekick', entries, git }],
    git,
    entries,
    settings: { theme: opts.theme, workbenchLayout: 'classic', sidebarSide: 'right', terminalPosition: 'bottom' },
    serverBootId: 'preview-api',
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
          document.querySelector('.activity-btn[data-view="api"]')?.click();
          setTimeout(() => {
            if (${JSON.stringify(opts.mode)} === 'empty') {
              // stay on empty API sidebar
            } else if (${JSON.stringify(opts.mode)} === 'env') {
              document.querySelector('[data-api-run="Payments"]')?.click();
              setTimeout(() => {
                document.getElementById('btnApiRunOpenTab')?.click();
              }, 30);
            } else if (${JSON.stringify(opts.mode)} === 'envedit') {
              document.getElementById('btnApiEnvMore')?.click();
              setTimeout(() => {
                document.querySelector('.context-menu-item')?.click();
              }, 30);
            } else {
              document.querySelector('[data-api-open=".sidekick/api/Payments/Create Order.bru"]')?.click();
              setTimeout(() => {
                document.querySelector('[data-req-tab="body"]')?.click();
                setTimeout(() => {
                  document.getElementById('btnApiSend')?.click();
                  setTimeout(() => {
                    if (${JSON.stringify(opts.mode)} === 'tree') {
                      document.getElementById('btnApiTreeToggle')?.click();
                      document.querySelector('[data-insp-tab="code"]')?.click();
                    }
                  }, 40);
                }, 30);
              }, 30);
            }
          }, 30);
        }, 30);
      }, 10);
      return;
    }
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      let sc = {};
      if (name === 'sidekick_sync') sc = snap;
      else if (name === 'sidekick_services') {
        sc = { cpu: { pct: 14 }, mem: { pct: 41, used: 7000000000, total: 17179869184 }, disk: { pct: 50 }, sidekick: { rss: 90000000 }, cores: 8 };
      } else if (name === 'sidekick_api') {
        if (args.action === 'list') {
          sc = ${JSON.stringify(opts.mode)} === 'empty'
            ? { requests: [], folders: [], collections: [], environments: [], globalEnv: { varCount: 0, preview: [] }, runtimeVars: [], history: [] }
            : {
            requests: ${JSON.stringify(requests)},
            folders: ['Payments', 'Core'],
            collections: [],
            environments: [
              { id: 'bru:staging', name: 'staging', source: 'bru', varCount: 3, preview: [{ key: 'BASE_URL', value: 'https://staging.api.acme.dev' }, { key: 'API_TOKEN', value: '••••', secret: true }] },
            ],
            globalEnv: { varCount: 1, preview: [{ key: 'ORG_ID', value: 'org_acme' }] },
            runtimeVars: [{ key: 'last_order_id', value: 'ord_98245' }],
            history: [
              { name: 'Create Order', method: 'POST', url: '{{BASE_URL}}/v1/orders', status: 201, durationMs: 118, request: ${JSON.stringify(createOrderReq)} },
              { name: 'Refund Order', method: 'DELETE', url: '{{BASE_URL}}/v1/orders/:id', status: 500, durationMs: 42, request: ${JSON.stringify(requests[2])} },
            ],
          };
        } else if (args.action === 'get') {
          sc = { request: ${JSON.stringify(createOrderReq)} };
        } else if (args.action === 'send') {
          sc = ${JSON.stringify(sendResp)};
        } else if (args.action === 'run') {
          sc = {
            results: [
              { relPath: '.sidekick/api/Payments/Create Order.bru', name: 'Create Order', status: 201, durationMs: 118, passed: true, assertTotal: 2, assertPassed: 2 },
              { relPath: '.sidekick/api/Payments/Get Order.bru', name: 'Get Order', status: 200, durationMs: 48, passed: true, assertTotal: 1, assertPassed: 1 },
              { relPath: '.sidekick/api/Payments/Refund.bru', name: 'Refund Order', status: 500, durationMs: 42, passed: false, assertTotal: 1, assertPassed: 0, failures: [{ key: 'res.status', op: 'eq', expected: '200', actual: '500' }] },
            ],
            summary: { total: 3, ran: 3, passed: 2, failed: 1, skipped: 0, notRun: 0, stopped: false, durationMs: 208 },
            runtimeVars: [{ key: 'last_order_id', value: 'ord_98245' }],
          };
        } else if (args.action === 'env_get') {
          sc = { id: 'bru:staging', name: 'staging', vars: { BASE_URL: 'https://staging.api.acme.dev', API_TOKEN: 'sk_live_demo_99182' }, secretKeys: ['API_TOKEN'] };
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
    mode: u.searchParams.get('mode') || 'wb',
  };
  const html = APP_HTML.replace('</head>', `${makeBridge(opts)}</head>`);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

await new Promise((r) => srv.listen(4181, '127.0.0.1', r));
console.log('API Preview ready on http://127.0.0.1:4181/');
