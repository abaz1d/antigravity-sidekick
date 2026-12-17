import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listDirectory, getGitStatus } from '../../src/workspace.mjs';

const ROOT = resolve(process.cwd());
const APP_HTML = readFileSync(join(ROOT, 'dist/app.html'), 'utf-8');
const entries = listDirectory(ROOT, '.').entries || [];
const git = await getGitStatus(ROOT).catch(() => ({ isRepo: true, branch: 'main', files: [] }));

const erdPayload = {
  connId: 'db1',
  driver: 'postgres',
  database: 'acme_staging',
  schema: '',
  schemas: ['public', 'billing'],
  totalTables: 5,
  tableCount: 5,
  relationCount: 4,
  explicitRelationCount: 3,
  inferredRelationCount: 1,
  truncated: false,
  tables: [
    {
      schema: 'public',
      name: 'customers',
      approxRows: 3420,
      columns: [
        { name: 'id', type: 'bigint', pk: true },
        { name: 'external_id', type: 'varchar(32)', pk: false },
        { name: 'email', type: 'text', pk: false },
        { name: 'tier', type: 'customer_tier', pk: false },
        { name: 'created_at', type: 'timestamptz', pk: false },
      ],
    },
    {
      schema: 'public',
      name: 'orders',
      approxRows: 5120,
      columns: [
        { name: 'id', type: 'bigint', pk: true },
        { name: 'customer_id', type: 'bigint', pk: false },
        { name: 'coupon_id', type: 'uuid', pk: false },
        { name: 'status', type: 'order_status', pk: false },
        { name: 'total_cents', type: 'integer', pk: false },
        { name: 'metadata', type: 'jsonb', pk: false },
        { name: 'created_at', type: 'timestamptz', pk: false },
      ],
    },
    {
      schema: 'public',
      name: 'order_items',
      approxRows: 18640,
      columns: [
        { name: 'id', type: 'bigint', pk: true },
        { name: 'order_id', type: 'bigint', pk: false },
        { name: 'sku', type: 'varchar(64)', pk: false },
        { name: 'qty', type: 'integer', pk: false },
      ],
    },
    {
      schema: 'billing',
      name: 'invoices',
      approxRows: 5120,
      columns: [
        { name: 'id', type: 'uuid', pk: true },
        { name: 'order_id', type: 'bigint', pk: false },
        { name: 'paid_at', type: 'timestamptz', pk: false },
      ],
    },
    {
      schema: 'public',
      name: 'coupons',
      approxRows: 64,
      columns: [
        { name: 'id', type: 'uuid', pk: true },
        { name: 'code', type: 'varchar(32)', pk: false },
        { name: 'discount_pct', type: 'integer', pk: false },
      ],
    },
  ],
  relations: [
    { fromSchema: 'public', from: 'orders', toSchema: 'public', to: 'customers', fromColumns: ['customer_id'], toColumns: ['id'], toColumn: 'id', label: 'customer_id', inferred: false },
    { fromSchema: 'public', from: 'order_items', toSchema: 'public', to: 'orders', fromColumns: ['order_id'], toColumns: ['id'], toColumn: 'id', label: 'order_id', inferred: false },
    { fromSchema: 'billing', from: 'invoices', toSchema: 'public', to: 'orders', fromColumns: ['order_id'], toColumns: ['id'], toColumn: 'id', label: 'order_id', inferred: false },
    { fromSchema: 'public', from: 'orders', toSchema: 'public', to: 'coupons', fromColumns: ['coupon_id'], toColumns: ['id'], toColumn: 'id', label: 'coupon_id', inferred: true },
  ],
  mermaid: 'erDiagram',
  durationMs: 7,
};

const previewOrders = {
  driver: 'postgres',
  database: 'acme_staging',
  schema: 'public',
  table: 'orders',
  columns: ['id', 'customer_id', 'coupon_id', 'paid', 'total_cents', 'metadata'],
  schemaColumns: [
    { name: 'id', type: 'bigint', isPk: true, nullable: false, autoIncrement: true },
    { name: 'customer_id', type: 'bigint', isPk: false, nullable: false },
    { name: 'coupon_id', type: 'uuid', isPk: false, nullable: true },
    { name: 'paid', type: 'boolean', isPk: false, nullable: false },
    { name: 'total_cents', type: 'integer', isPk: false, nullable: false },
    { name: 'metadata', type: 'jsonb', isPk: false, nullable: true },
  ],
  foreignKeys: [
    { columns: ['customer_id'], refSchema: 'public', refTable: 'customers', refColumns: ['id'] },
    { columns: ['coupon_id'], refSchema: 'public', refTable: 'coupons', refColumns: ['id'] },
  ],
  rows: [
    [98241, 1041, 'SAVE20', true, 12400, '{"channel":"web","discount_cents":1200,"country":"ID"}'],
    [98242, 1042, null, true, 5850, '{"channel":"ios"}'],
    [98243, 1043, 'VIP10', false, 21000, null],
    [98244, 1044, null, true, 8900, '{"channel":"api","retry":false}'],
  ],
  rowCount: 4,
  totalCount: 5120,
  durationMs: 11,
};

const makeBridge = (opts) => `<script>
(function(){
  const snap = ${JSON.stringify({
    workspace: ROOT,
    name: 'sidekick',
    roots: [{ workspace: ROOT, name: 'sidekick', entries, git }],
    git,
    entries,
    settings: { theme: opts.theme, workbenchLayout: 'classic', sidebarSide: 'right', terminalPosition: 'bottom' },
    serverBootId: 'preview-db',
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
          document.querySelector('.activity-btn[data-view="db"]')?.click();
          setTimeout(() => {
            document.querySelector('[data-db-toggle="db1"]')?.click();
            setTimeout(() => {
              document.querySelector('[data-db-peek][data-db-table="orders"]')?.click();
              if (${JSON.stringify(opts.mode)} === 'form') {
                document.getElementById('actDbAdd')?.click();
                setTimeout(() => {
                  const h = document.getElementById('dbFieldHost');
                  if (h) { h.value = '127.0.0.1'; h.oninput?.(); }
                  document.getElementById('btnDbTestForm')?.click();
                }, 80);
              } else if (${JSON.stringify(opts.mode)} === 'erd') {
                document.querySelector('[data-db-erd="db1"]')?.click();
                setTimeout(() => {
                  const stage = document.getElementById('dbErdStage');
                  const orders = stage?.querySelector('[data-erd-table="public.orders"]');
                  if (stage && orders) stage.onclick({ target: orders });
                }, 120);
              } else {
                document.querySelector('[data-db-open-table="db1"][data-db-table="orders"]')?.click();
                setTimeout(() => {
                  document.querySelector('td[data-cell-r="0"][data-cell-c="5"]')?.click();
                  setTimeout(() => document.getElementById('btnDbInspectRow')?.click(), 60);
                }, 120);
              }
            }, 100);
          }, 100);
        }, 100);
      }, 20);
      return;
    }
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      let sc = {};
      if (name === 'sidekick_sync') sc = snap;
      else if (name === 'sidekick_services') {
        sc = { cpu: { pct: 18 }, mem: { pct: 44, used: 7516192768, total: 17179869184 }, disk: { pct: 51 }, sidekick: { rss: 94371840 }, cores: 8 };
      }
      else if (name === 'sidekick_db') {
        if (args.action === 'list_connections') {
          sc = {
            connections: [
              { id: 'db1', label: 'ACME STAGING', driver: 'postgres', source: 'saved', connected: true, host: '10.8.0.4', port: 5432, database: 'acme_staging' },
              { id: 'db2', label: 'PROD ANALYTICS', driver: 'postgres', source: 'env', envTag: 'production', connected: false, host: '10.20.4.9', port: 5432, database: 'analytics', readOnly: true },
            ],
            sqliteSupported: true,
          };
        } else if (args.action === 'list_tables') {
          sc = {
            tables: [
              { schema: 'public', name: 'customers', type: 'table', approxRows: 3420 },
              { schema: 'public', name: 'orders', type: 'table', approxRows: 5120 },
              { schema: 'public', name: 'order_items', type: 'table', approxRows: 18640 },
              { schema: 'billing', name: 'invoices', type: 'table', approxRows: 5120 },
              { schema: 'public', name: 'coupons', type: 'table', approxRows: 64 },
            ],
          };
        } else if (args.action === 'table_schema') {
          sc = { columns: ${JSON.stringify(previewOrders.schemaColumns)} };
        } else if (args.action === 'test_connection') {
          sc = { ok: true, driver: args.driver || 'postgres', database: args.database || 'postgres', serverVersion: 'PostgreSQL 16.4', durationMs: 14 };
        } else if (args.action === 'schema_diagram') {
          sc = ${JSON.stringify(erdPayload)};
        } else if (args.action === 'preview_table') {
          sc = ${JSON.stringify(previewOrders)};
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
    mode: u.searchParams.get('mode') || 'erd',
  };
  const html = APP_HTML.replace('</head>', `${makeBridge(opts)}</head>`);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

await new Promise((r) => srv.listen(4179, '127.0.0.1', r));
console.log('Preview ready on http://127.0.0.1:4179/');
