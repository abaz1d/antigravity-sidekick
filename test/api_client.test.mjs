import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import {
  ApiCollectionStore,
  ApiHistoryStore,
  WsClientManager,
  clearRuntimeVars,
  deleteRequestFromWorkspace,
  deleteWorkspaceEnvironment,
  duplicateWorkspaceRequest,
  executeApiRequest,
  getWorkspaceEnvironment,
  getWorkspaceRequest,
  importCollectionFolderToWorkspace,
  importIntoWorkspace,
  interpolateVars,
  listRuntimeVars,
  listWorkspaceCollections,
  moveWorkspaceRequest,
  parseBru,
  parseBruEnv,
  parseCurl,
  parseDotEnv,
  parseOpenCollectionEnv,
  parseOpenCollectionRequest,
  parsePostmanCollection,
  renameWorkspaceRequest,
  saveRequestToWorkspace,
  saveWorkspaceEnvironment,
  serializeBru,
  serializeOpenCollectionRequest,
  toCurl,
  createWorkspaceFolder,
  runWorkspaceRequests,
} from '../src/api_client.mjs';
import { interpretScript } from '../src/bru_script.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

function startEchoServer() {
  return new Promise((resolveSrv) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (req.url === '/large') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('A'.repeat(300 * 1024));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-Echo-Server': 'sidekick',
        });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            auth: req.headers.authorization || null,
            custom: req.headers['x-custom'] || null,
            body,
          }),
        );
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveSrv({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('parseBru and serializeBru roundtrip nested JSON body, params, headers, and auth', () => {
  const original = {
    name: 'Create Order',
    method: 'POST',
    url: '{{BASE_URL}}/orders',
    seq: 2,
    params: [
      { key: 'dryRun', value: 'true', enabled: true },
      { key: 'debug', value: '1', enabled: false },
    ],
    headers: [
      { key: 'Content-Type', value: 'application/json', enabled: true },
      { key: 'X-Skip', value: 'nope', enabled: false },
    ],
    auth: { type: 'bearer', token: '{{API_TOKEN}}' },
    body: {
      mode: 'json',
      raw: JSON.stringify({ order: { id: 42, items: [{ sku: 'A-1' }] } }, null, 2),
      form: [],
    },
  };

  const bru = serializeBru(original);
  assert.ok(bru.includes('meta {'));
  assert.ok(bru.includes('post {'));
  assert.ok(bru.includes('~debug: 1'));
  assert.ok(bru.includes('auth:bearer {'));
  assert.ok(bru.includes('body:json {'));

  const parsed = parseBru(bru, 'orders/create-order.bru');
  assert.equal(parsed.name, 'Create Order');
  assert.equal(parsed.method, 'POST');
  assert.equal(parsed.url, '{{BASE_URL}}/orders');
  assert.equal(parsed.seq, 2);
  assert.equal(parsed.params.length, 2);
  assert.equal(parsed.params[1].enabled, false);
  assert.equal(parsed.headers.length, 2);
  assert.equal(parsed.headers[1].enabled, false);
  assert.equal(parsed.auth.type, 'bearer');
  assert.equal(parsed.auth.token, '{{API_TOKEN}}');
  assert.equal(parsed.body.mode, 'json');
  assert.deepEqual(JSON.parse(parsed.body.raw), { order: { id: 42, items: [{ sku: 'A-1' }] } });
});

test('parseBruEnv, parseDotEnv, and interpolateVars work cleanly', () => {
  const bruEnv = `vars {
  BASE_URL: https://api.example.com
}

vars:secret [
  API_KEY,
  JWT_TOKEN
]
`;
  const env = parseBruEnv(bruEnv);
  assert.equal(env.vars.BASE_URL, 'https://api.example.com');
  assert.deepEqual(env.secretKeys, ['API_KEY', 'JWT_TOKEN']);

  const dotEnv = parseDotEnv(`# Comment
export BASE_URL="http://localhost:8080"
TOKEN='abc=123'
EMPTY=
`);
  assert.equal(dotEnv.BASE_URL, 'http://localhost:8080');
  assert.equal(dotEnv.TOKEN, 'abc=123');
  assert.equal(dotEnv.EMPTY, '');

  assert.equal(
    interpolateVars('{{BASE_URL}}/v1?key={{TOKEN}}&miss={{UNKNOWN}}', dotEnv),
    'http://localhost:8080/v1?key=abc=123&miss={{UNKNOWN}}',
  );
});

test('parseCurl and toCurl handle multiline flags, bearer auth, basic auth, and JSON payload', () => {
  const cmd = `curl -X POST \\
    'https://api.example.com/v1/users?active=true' \\
    -H 'Authorization: Bearer tok_123' \\
    -H "Content-Type: application/json" \\
    -d '{"name":"Ada","role":"admin"}'`;

  const req = parseCurl(cmd);
  assert.equal(req.method, 'POST');
  assert.equal(req.url, 'https://api.example.com/v1/users');
  assert.deepEqual(req.params, [{ key: 'active', value: 'true', enabled: true }]);
  assert.equal(req.auth.type, 'bearer');
  assert.equal(req.auth.token, 'tok_123');
  assert.equal(req.body.mode, 'json');
  assert.deepEqual(JSON.parse(req.body.raw), { name: 'Ada', role: 'admin' });

  const exported = toCurl(req);
  assert.ok(exported.includes('curl -X POST'));
  assert.ok(exported.includes("'https://api.example.com/v1/users?active=true'"));
  assert.ok(exported.includes('Authorization: Bearer tok_123'));
  assert.ok(exported.includes('--data-raw'));

  const basicReq = parseCurl(`curl -u admin:s3cr3t https://example.com/status`);
  assert.equal(basicReq.auth.type, 'basic');
  assert.equal(basicReq.auth.username, 'admin');
  assert.equal(basicReq.auth.password, 's3cr3t');
});

test('parsePostmanCollection parses nested v2.1 folders and Postman environments', () => {
  const collection = {
    info: {
      name: 'Billing API',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    item: [
      {
        name: 'Invoices',
        item: [
          {
            name: 'List Invoices',
            request: {
              method: 'GET',
              url: {
                raw: '{{HOST}}/invoices?limit=10',
                query: [{ key: 'limit', value: '10' }],
              },
              auth: {
                type: 'bearer',
                bearer: [{ key: 'token', value: '{{TOKEN}}' }],
              },
              header: [{ key: 'Accept', value: 'application/json' }],
            },
          },
        ],
      },
    ],
  };

  const parsedCol = parsePostmanCollection(JSON.stringify(collection));
  assert.equal(parsedCol.kind, 'collection');
  assert.equal(parsedCol.requests.length, 1);
  assert.deepEqual(parsedCol.requests[0].folderParts, ['Billing API', 'Invoices']);
  assert.equal(parsedCol.requests[0].request.auth.type, 'bearer');
  assert.equal(parsedCol.requests[0].request.auth.token, '{{TOKEN}}');
  assert.equal(parsedCol.requests[0].request.url, '{{HOST}}/invoices');

  const postmanEnv = {
    name: 'Staging',
    _postman_variable_scope: 'environment',
    values: [
      { key: 'HOST', value: 'https://staging.example.com', enabled: true },
      { key: 'API_SECRET', value: 'topsecret', type: 'secret', enabled: true },
    ],
  };
  const parsedEnv = parsePostmanCollection(JSON.stringify(postmanEnv));
  assert.equal(parsedEnv.kind, 'environment');
  assert.equal(parsedEnv.vars.HOST, 'https://staging.example.com');
  assert.ok(parsedEnv.secretKeys.includes('API_SECRET'));
});

test('workspace collection CRUD masks secrets and blocks path traversal', () => {
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-ws-'));
  try {
    writeFileSync(join(ws, '.env'), 'API_BASE=http://127.0.0.1:9999\nSECRET_TOKEN=super-secret-value\n');

    const saved = saveRequestToWorkspace(
      ws,
      {
        name: 'Get Health',
        method: 'GET',
        url: '{{API_BASE}}/health',
      },
      { folder: 'Core' },
    );
    assert.equal(saved.relPath, '.sidekick/api/Core/Get Health.bru');
    const rawOnDisk = readFileSync(join(ws, saved.relPath), 'utf8');
    assert.ok(rawOnDisk.includes('Get Health'));

    const listed = listWorkspaceCollections(ws);
    assert.equal(listed.requests.length, 1);
    assert.equal(listed.environments.length, 1);
    const preview = listed.environments[0].preview;
    const secretItem = preview.find((p) => p.key === 'SECRET_TOKEN');
    assert.ok(secretItem);
    assert.equal(secretItem.secret, true);
    assert.equal(secretItem.value, '••••');
    assert.ok(!JSON.stringify(listed).includes('super-secret-value'));

    // Path traversal must throw
    assert.throws(
      () => deleteRequestFromWorkspace(ws, '../../etc/passwd'),
      /escapes workspace|\.bru/,
    );
    assert.throws(
      () => saveRequestToWorkspace(ws, { name: 'Bad', method: 'GET', url: 'http://x' }, { targetRelPath: '../escape.bru' }),
      /escapes workspace/,
    );

    // Symlink escape on .bru save/delete must throw and leave outside dir untouched
    const outside = mkdtempSync(join(tmpdir(), 'sidekick-api-out-'));
    try {
      symlinkSync(outside, join(ws, 'sym-out'));
      assert.throws(
        () => saveRequestToWorkspace(ws, { name: 'Bad', method: 'GET', url: 'http://x' }, { targetRelPath: 'sym-out/evil.bru' }),
        /Symlink escapes workspace/,
      );
      assert.equal(existsSync(join(outside, 'evil.bru')), false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }

    // parseDotEnv must strip inline comments and expand ${VAR} consistently with db.mjs
    const dot = parseDotEnv('HOST=api.local # comment\nBASE=https://${HOST}/v1\n');
    assert.equal(dot.HOST, 'api.local');
    assert.equal(dot.BASE, 'https://api.local/v1');

    const imp = importIntoWorkspace(ws, {
      format: 'curl',
      rawText: `curl -X POST https://example.com/items -d '{"x":1}'`,
    });
    assert.equal(imp.imported, 1);

    deleteRequestFromWorkspace(ws, saved.relPath);
    const afterDel = listWorkspaceCollections(ws);
    assert.equal(afterDel.requests.length, 1);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('executeApiRequest runs HTTP requests with .env interpolation, auth, scheme check, and 256 KB cap', async () => {
  const srv = await startEchoServer();
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-run-'));
  try {
    writeFileSync(join(ws, '.env'), `BASE_URL=${srv.url}\nAUTH_TOK=my-live-token\n`);

    const res = await executeApiRequest(
      {
        name: 'Echo Post',
        method: 'POST',
        url: '{{BASE_URL}}/echo',
        params: [{ key: 'tag', value: 'v1', enabled: true }],
        headers: [{ key: 'X-Custom', value: 'sidekick-ok', enabled: true }],
        auth: { type: 'bearer', token: '{{AUTH_TOK}}' },
        body: { mode: 'json', raw: '{"hello":"world"}' },
      },
      { workspace: ws, envId: 'dotenv' },
    );
    assert.equal(res.status, 200);
    assert.equal(res.isJson, true);
    assert.equal(res.truncated, false);
    assert.equal(res.headers.find((h) => h.key === 'x-echo-server')?.value, 'sidekick');
    const echoed = JSON.parse(res.bodyText);
    assert.equal(echoed.method, 'POST');
    assert.equal(echoed.url, '/echo?tag=v1');
    assert.equal(echoed.auth, 'Bearer my-live-token');
    assert.equal(echoed.custom, 'sidekick-ok');
    assert.equal(echoed.body, '{"hello":"world"}');

    // Large payload must be capped at 256 KB
    const largeRes = await executeApiRequest({ method: 'GET', url: `${srv.url}/large` });
    assert.equal(largeRes.status, 200);
    assert.equal(largeRes.truncated, true);
    assert.ok(largeRes.sizeBytes >= 300 * 1024);
    assert.ok(Buffer.byteLength(largeRes.bodyText, 'utf8') <= 256 * 1024);

    // Non-HTTP(S) scheme rejected
    await assert.rejects(
      () => executeApiRequest({ method: 'GET', url: 'file:///etc/passwd' }),
      /Only http and https are allowed/,
    );
  } finally {
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('MCP stdio sidekick_api supports import, list, parse_curl, to_curl, send, and delete', async () => {
  const srv = await startEchoServer();
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-mcp-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-api-data-'));
  mkdirSync(join(ws, 'src'), { recursive: true });

  const child = spawn(process.execPath, [join(PROJECT_ROOT, 'src', 'server.mjs'), '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolveMsg, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveMsg(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'api-test', version: '0.1.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const parsed = await rpc('tools/call', {
      name: 'sidekick_api',
      arguments: {
        action: 'parse_curl',
        rawText: `curl -X GET '${srv.url}/ping?ok=1' -H 'X-Custom: mcp'`,
      },
    });
    assert.ok(!parsed.result.isError);
    assert.equal(parsed.result.structuredContent.request.method, 'GET');

    const sent = await rpc('tools/call', {
      name: 'sidekick_api',
      arguments: {
        action: 'send',
        workspace: ws,
        request: parsed.result.structuredContent.request,
      },
    });
    assert.ok(!sent.result.isError);
    assert.equal(sent.result.structuredContent.status, 200);
    assert.equal(JSON.parse(sent.result.structuredContent.bodyText).custom, 'mcp');

    const saved = await rpc('tools/call', {
      name: 'sidekick_api',
      arguments: {
        action: 'save',
        workspace: ws,
        request: { ...parsed.result.structuredContent.request, name: 'Ping MCP' },
      },
    });
    assert.ok(!saved.result.isError);
    const relPath = saved.result.structuredContent.relPath;
    assert.equal(saved.result.structuredContent.requests.length, 1);

    const exported = await rpc('tools/call', {
      name: 'sidekick_api',
      arguments: {
        action: 'to_curl',
        request: parsed.result.structuredContent.request,
      },
    });
    assert.ok(!exported.result.isError);
    assert.ok(exported.result.structuredContent.curl.includes('/ping?ok=1'));

    const deleted = await rpc('tools/call', {
      name: 'sidekick_api',
      arguments: {
        action: 'delete',
        workspace: ws,
        relPath,
      },
    });
    assert.ok(!deleted.result.isError);
    assert.equal(deleted.result.structuredContent.requests.length, 0);

    // Link external OpenCollection folder, fetch via get, and unlink
    const ext = mkdtempSync(join(tmpdir(), 'sidekick-api-mcp-ext-'));
    try {
      writeFileSync(join(ext, 'opencollection.yml'), 'opencollection: 1.0.0\ninfo:\n  name: ExtCol\n');
      writeFileSync(
        join(ext, 'Ping.yml'),
        `info:\n  name: Ping Ext\n  type: http\nhttp:\n  method: GET\n  url: "${srv.url}/ping"\n`,
      );
      const linked = await rpc('tools/call', {
        name: 'sidekick_api',
        arguments: {
          action: 'import',
          workspace: ws,
          format: 'folder',
          folderPath: ext,
          importMode: 'link',
        },
      });
      assert.ok(!linked.result.isError);
      assert.equal(linked.result.structuredContent.requests.length, 1);
      const extRel = linked.result.structuredContent.requests[0].relPath;
      assert.ok(extRel.startsWith('@ext/'));

      const got = await rpc('tools/call', {
        name: 'sidekick_api',
        arguments: { action: 'get', workspace: ws, relPath: extRel },
      });
      assert.ok(!got.result.isError);
      assert.equal(got.result.structuredContent.request.name, 'Ping Ext');

      const unlinked = await rpc('tools/call', {
        name: 'sidekick_api',
        arguments: {
          action: 'unlink_collection',
          workspace: ws,
          collectionId: linked.result.structuredContent.linked.id,
        },
      });
      assert.ok(!unlinked.result.isError);
      assert.equal(unlinked.result.structuredContent.requests.length, 0);
      assert.ok(existsSync(join(ext, 'Ping.yml')));
    } finally {
      rmSync(ext, { recursive: true, force: true });
    }
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    await srv.close();
    rmSync(ws, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

function startWsEchoServer() {
  return new Promise((resolveSrv) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    wss.on('connection', (sock, req) => {
      sock.send(
        JSON.stringify({
          hello: true,
          url: req.url,
          auth: req.headers.authorization || null,
          custom: req.headers['x-ws-client'] || null,
        }),
      );
      sock.on('message', (data, isBinary) => {
        if (isBinary) {
          sock.send(data, { binary: true });
        } else {
          const text = data.toString('utf-8');
          if (text === 'BINARY') {
            sock.send(Buffer.from([0xde, 0xad, 0xbe, 0xef]), { binary: true });
          } else {
            sock.send(JSON.stringify({ echo: text }));
          }
        }
      });
    });
    wss.once('listening', () => {
      const addr = wss.address();
      resolveSrv({
        url: `ws://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            for (const c of wss.clients) c.terminate();
            wss.close(r);
          }),
      });
    });
  });
}

test('parseBru/serializeBru and WsClientManager support WS requests with .env, headers, auth, JSON, binary, and protocol guards', async () => {
  const bru = serializeBru({
    name: 'Live Feed',
    method: 'WS',
    url: '{{WS_HOST}}/stream',
    params: [{ key: 'room', value: 'alpha', enabled: true }],
    headers: [{ key: 'X-Ws-Client', value: 'sidekick', enabled: true }],
    auth: { type: 'bearer', token: '{{WS_TOKEN}}' },
    body: { mode: 'json', raw: '{"op":"sub","token":"{{WS_TOKEN}}"}', form: [] },
  });
  assert.ok(bru.includes('type: ws'));
  assert.ok(bru.includes('ws {'));

  const parsed = parseBru(bru, 'live-feed.bru');
  assert.equal(parsed.method, 'WS');
  assert.equal(parsed.url, '{{WS_HOST}}/stream');
  assert.equal(parsed.auth.type, 'bearer');
  assert.equal(parsed.body.mode, 'json');

  const wsSrv = await startWsEchoServer();
  const tmpWs = mkdtempSync(join(tmpdir(), 'sidekick-ws-test-'));
  const mgr = new WsClientManager();
  try {
    writeFileSync(join(tmpWs, '.env'), `WS_HOST=${wsSrv.url}\nWS_TOKEN=sec-ws-99\n`, 'utf-8');

    // Rejects non-ws schemes and HTTP executeApiRequest on WS method
    await assert.rejects(() => mgr.connect({ method: 'WS', url: 'http://127.0.0.1:1' }), /Only ws and wss/);
    await assert.rejects(() => mgr.connect({ method: 'WS', url: 'file:///etc/passwd' }), /Only ws and wss/);
    await assert.rejects(() => executeApiRequest({ method: 'WS', url: wsSrv.url }), /Connect/);

    const conn = await mgr.connect(parsed, { workspace: tmpWs, envId: 'dotenv' });
    assert.ok(conn.sessionId);
    assert.equal(conn.url, '{{WS_HOST}}/stream');

    // Wait for open + initial server greeting
    const waitFor = async (pred) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const p = mgr.poll(conn.sessionId, 0);
        if (pred(p)) return p;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('Timed out waiting for WS condition');
    };

    const afterOpen = await waitFor((p) => p.status === 'open' && p.events.some((e) => e.dir === 'in'));
    const greeting = JSON.parse(afterOpen.events.find((e) => e.dir === 'in').data);
    assert.equal(greeting.url, '/stream?room=alpha');
    assert.equal(greeting.auth, 'Bearer sec-ws-99');
    assert.equal(greeting.custom, 'sidekick');

    // Outgoing send interpolates {{WS_TOKEN}} and receives JSON echo
    const sent = mgr.send(conn.sessionId, parsed.body.raw);
    assert.equal(sent.ok, true);
    assert.equal(sent.event.isJson, true);
    assert.ok(sent.event.data.includes('sec-ws-99'));

    const afterEcho = await waitFor((p) => p.events.filter((e) => e.dir === 'in').length >= 2);
    const echoEv = afterEcho.events.filter((e) => e.dir === 'in')[1];
    assert.equal(echoEv.isJson, true);
    assert.ok(JSON.parse(echoEv.data).echo.includes('sec-ws-99'));

    // Binary incoming frame preview
    mgr.send(conn.sessionId, 'BINARY');
    const afterBin = await waitFor((p) => p.events.some((e) => e.kind === 'binary'));
    const binEv = afterBin.events.find((e) => e.kind === 'binary');
    assert.equal(binEv.bytes, 4);
    assert.ok(binEv.data.includes('deadbeef'));

    const disc = mgr.disconnect(conn.sessionId);
    assert.equal(disc.closed, true);
    assert.equal(mgr.sessions.size, 0);
  } finally {
    mgr.disposeAll();
    await wsSrv.close();
    rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('MCP stdio sidekick_api supports ws_connect, authenticated /ws-api bridge stream, ws_send, and ws_disconnect', async () => {
  const wsSrv = await startWsEchoServer();
  const tmpWs = mkdtempSync(join(tmpdir(), 'sidekick-ws-mcp-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-ws-data-'));

  const child = spawn(process.execPath, [join(PROJECT_ROOT, 'src', 'server.mjs'), '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolveMsg, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveMsg(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  let bridge = null;
  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'ws-test', version: '0.1.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const conn = await rpc('tools/call', {
      name: 'sidekick_api',
      arguments: {
        action: 'ws_connect',
        workspace: tmpWs,
        request: { method: 'WS', url: `${wsSrv.url}/mcp` },
      },
    });
    assert.ok(!conn.result.isError);
    const { sessionId, wsUrl } = conn.result.structuredContent;
    assert.ok(sessionId);
    assert.ok(wsUrl && wsUrl.includes('/ws-api?'));

    // Bad token on /ws-api bridge is rejected with 401
    const badUrl = wsUrl.replace(/token=[^&]+/, 'token=badtoken');
    await assert.rejects(
      () =>
        new Promise((res, rej) => {
          const bad = new WebSocket(badUrl);
          bad.once('open', () => {
            bad.close();
            res();
          });
          bad.once('error', rej);
        }),
    );

    // Valid token receives live events over /ws-api bridge
    const received = [];
    bridge = new WebSocket(wsUrl);
    const waitBridge = (pred) =>
      new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Bridge timeout')), 3000);
        const check = () => {
          if (pred(received)) {
            clearTimeout(timer);
            res();
          }
        };
        bridge.on('message', (raw) => {
          const m = JSON.parse(raw.toString('utf-8'));
          if (m.type === 'snapshot' && Array.isArray(m.events)) received.push(...m.events);
          else if (m.type === 'event' && m.event) received.push(m.event);
          check();
        });
        check();
      });

    await waitBridge((evs) => evs.some((e) => e.dir === 'in'));

    const sent = await rpc('tools/call', {
      name: 'sidekick_api',
      arguments: { action: 'ws_send', sessionId, payload: 'hello-ws' },
    });
    assert.ok(!sent.result.isError);

    await waitBridge((evs) => evs.some((e) => e.dir === 'in' && String(e.data).includes('hello-ws')));

    const disc = await rpc('tools/call', {
      name: 'sidekick_api',
      arguments: { action: 'ws_disconnect', sessionId },
    });
    assert.ok(!disc.result.isError);
    assert.equal(disc.result.structuredContent.closed, true);
  } finally {
    if (bridge) try { bridge.close(); } catch {}
    const exited = new Promise((r) => child.once('exit', r));
    child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    await wsSrv.close();
    rmSync(tmpWs, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('API Key auth, multipart form-data upload, .bru environment CRUD, and ApiHistoryStore work cleanly', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'sk-api-extra-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-api-hist-'));
  const srv = await startEchoServer();
  try {
    // API Key & Multipart .bru roundtrip
    const reqObj = {
      name: 'Upload Doc',
      method: 'POST',
      url: `${srv.url}/upload`,
      auth: { type: 'apikey', key: 'X-Custom', value: '{{MY_KEY}}', in: 'header' },
      body: {
        mode: 'multipart',
        raw: '',
        form: [
          { key: 'title', value: 'Report', enabled: true, type: 'text' },
          { key: 'file', value: 'notes.txt', enabled: true, type: 'file' },
        ],
      },
    };
    const bruText = serializeBru(reqObj);
    assert.ok(bruText.includes('auth:apikey {'));
    assert.ok(bruText.includes('body:multipart-form {'));
    assert.ok(bruText.includes('@file(notes.txt)'));
    const parsed = parseBru(bruText);
    assert.equal(parsed.auth.type, 'apikey');
    assert.equal(parsed.auth.key, 'X-Custom');
    assert.equal(parsed.body.mode, 'multipart');
    assert.equal(parsed.body.form[1].type, 'file');
    assert.equal(parsed.body.form[1].value, 'notes.txt');

    // Environment CRUD
    const savedEnv = saveWorkspaceEnvironment(ws, {
      name: 'staging',
      vars: { MY_KEY: 'secret-123', BASE_URL: srv.url },
      secretKeys: ['MY_KEY'],
    });
    const loadedEnv = getWorkspaceEnvironment(ws, savedEnv.id);
    assert.equal(loadedEnv.vars.MY_KEY, 'secret-123');
    assert.deepEqual(loadedEnv.secretKeys, ['MY_KEY']);

    // Multipart upload + API Key execution against echo server
    writeFileSync(join(ws, 'notes.txt'), 'hello multipart');
    writeFileSync(join(ws, '.env'), 'SECRET_KEY=no\n');
    const res = await executeApiRequest(reqObj, { workspace: ws, envId: savedEnv.id });
    assert.equal(res.status, 200);
    const echo = JSON.parse(res.bodyText);
    assert.equal(echo.custom, 'secret-123');
    assert.ok(echo.body.includes('Report'));
    assert.ok(echo.body.includes('hello multipart'));

    // Agent multipart guard blocks sensitive files like .env
    await assert.rejects(
      () =>
        executeApiRequest(
          {
            method: 'POST',
            url: `${srv.url}/upload`,
            body: { mode: 'multipart', form: [{ key: 'f', value: '.env', type: 'file', enabled: true }] },
          },
          { workspace: ws, restrictSecretsToKnownHosts: true },
        ),
      /sensitive file/,
    );

    // Delete env
    deleteWorkspaceEnvironment(ws, savedEnv.id);
    assert.equal(listWorkspaceCollections(ws).environments.some((e) => e.id === savedEnv.id), false);

    // Persistent history
    const hist = new ApiHistoryStore(dataDir);
    hist.add(ws, { request: reqObj, status: 200, durationMs: 12 });
    const hist2 = new ApiHistoryStore(dataDir);
    assert.equal(hist2.list(ws).history.length, 1);
    assert.equal(hist2.list(ws).history[0].status, 200);
    hist2.clear(ws);
    assert.equal(hist2.list(ws).history.length, 0);
  } finally {
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('OpenCollection YAML, path params, auth inheritance, and linked collections work end-to-end', async () => {
  const srv = await startEchoServer();
  const ws = mkdtempSync(join(tmpdir(), 'sk-oc-ws-'));
  const extRepo = mkdtempSync(join(tmpdir(), 'sk-oc-ext-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-oc-data-'));
  try {
    // 1. OpenCollection YAML roundtrip with BOM, path/query params, multipart, docs, apikey
    const yml = `\uFEFFinfo:
  name: Upload Item
  type: http
  seq: 3

http:
  method: POST
  url: "{{BASE}}/items/:item_id/upload"
  headers:
    - name: X-Trace
      value: "1"
  params:
    - name: item_id
      value: "42"
      type: path
    - name: dry
      value: "true"
      type: query
  body:
    type: multipart-form
    data:
      - name: label
        type: text
        value: demo
      - name: file
        type: file
        value: []
  auth: inherit

docs: |-
  # Upload Item
  Multipart upload endpoint.
`;
    const parsedOc = parseOpenCollectionRequest(yml, 'fallback');
    assert.equal(parsedOc.name, 'Upload Item');
    assert.equal(parsedOc.method, 'POST');
    assert.equal(parsedOc.seq, 3);
    assert.equal(parsedOc.auth.type, 'inherit');
    assert.equal(parsedOc.params.length, 2);
    assert.equal(parsedOc.params[0].in, 'path');
    assert.equal(parsedOc.params[1].in, undefined);
    assert.equal(parsedOc.body.mode, 'multipart');
    assert.ok(parsedOc.docs.includes('# Upload Item'));

    const roundtrip = parseOpenCollectionRequest(serializeOpenCollectionRequest(parsedOc));
    assert.equal(roundtrip.name, 'Upload Item');
    assert.equal(roundtrip.params.find((p) => p.key === 'item_id')?.in, 'path');
    assert.ok(roundtrip.docs.includes('Multipart upload endpoint.'));

    // 2. .bru params:path + auth: inherit + docs roundtrip
    const bruWithPath = serializeBru({
      name: 'Get Item',
      method: 'GET',
      url: '{{BASE}}/items/:item_id',
      params: [{ key: 'item_id', value: '99', enabled: true, in: 'path' }],
      auth: { type: 'inherit' },
      docs: 'Item details',
    });
    assert.ok(bruWithPath.includes('params:path {'));
    assert.ok(bruWithPath.includes('auth: inherit'));
    const parsedBruPath = parseBru(bruWithPath);
    assert.equal(parsedBruPath.auth.type, 'inherit');
    assert.equal(parsedBruPath.params[0].in, 'path');
    assert.equal(parsedBruPath.docs, 'Item details');
    assert.ok(toCurl(parsedBruPath).includes('/items/99'));

    // 3. External linked repo with OpenCollection + environments/*.yml + folder auth inheritance
    mkdirSync(join(extRepo, 'svc', 'environments'), { recursive: true });
    mkdirSync(join(extRepo, 'svc', 'orders'), { recursive: true });
    writeFileSync(
      join(extRepo, 'svc', 'opencollection.yml'),
      `opencollection: 1.0.0\ninfo:\n  name: svc\n`,
    );
    writeFileSync(
      join(extRepo, 'svc', 'environments', 'local.yml'),
      `name: local\nvariables:\n  - name: BASE\n    value: ${srv.url}\n  - name: API_KEY\n    value: oc-secret-key\n    secret: true\n`,
    );
    writeFileSync(
      join(extRepo, 'svc', 'orders', 'folder.yml'),
      `info:\n  name: orders\n  type: folder\nrequest:\n  auth:\n    type: apikey\n    key: X-Custom\n    value: "{{API_KEY}}"\n    placement: header\n`,
    );
    writeFileSync(
      join(extRepo, 'svc', 'orders', 'Get Order.yml'),
      `info:\n  name: Get Order\n  type: http\n  seq: 1\nhttp:\n  method: GET\n  url: "{{BASE}}/orders/:order_id"\n  params:\n    - name: order_id\n      value: "77"\n      type: path\n    - name: expand\n      value: "1"\n      type: query\n  auth: inherit\n`,
    );

    const colStore = new ApiCollectionStore(dataDir);
    const linkedEntry = colStore.add(ws, extRepo);
    const linked = colStore.list(ws);
    assert.equal(linked.length, 1);

    const listed = listWorkspaceCollections(ws, { linkedCollections: linked, summaryOnly: true });
    assert.equal(listed.requests.length, 1);
    assert.equal(listed.requests[0].request, undefined);
    assert.equal(listed.environments.length, 1);
    assert.equal(listed.environments[0].preview.find((p) => p.key === 'API_KEY')?.value, '••••');

    const loaded = getWorkspaceRequest(ws, listed.requests[0].relPath, { linkedCollections: linked });
    assert.equal(loaded.effectiveAuth?.type, 'apikey');
    assert.equal(loaded.inheritedFrom, 'orders');

    // Execute with path param substitution + inherited auth + OpenCollection env
    const res = await executeApiRequest(loaded, {
      workspace: ws,
      envId: listed.environments[0].id,
      linkedCollections: linked,
    });
    assert.equal(res.status, 200);
    const echo = JSON.parse(res.bodyText);
    assert.equal(echo.url, '/orders/77?expand=1');
    assert.equal(echo.custom, 'oc-secret-key');

    // Path traversal out of @ext must be blocked
    assert.throws(
      () => getWorkspaceRequest(ws, `@ext/${linkedEntry.id}/../../etc/passwd`, { linkedCollections: linked }),
      /escapes workspace/,
    );

    // Copy import folder into .sidekick/api
    const copied = importCollectionFolderToWorkspace(ws, extRepo);
    assert.equal(copied.imported, 1);
    assert.equal(copied.environments, 1);
    assert.ok(existsSync(join(ws, copied.savedRelPath)));
  } finally {
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(extRepo, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('WsClientManager enforces restrictSecretsToKnownHosts on connect and send', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'sk-ws-sec-'));
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const addr = wss.address();
  const wsManager = new WsClientManager();
  try {
    writeFileSync(join(ws, '.env'), 'WS_SECRET=top-secret-val\n');
    await assert.rejects(
      () =>
        wsManager.connect(
          { url: 'wss://untrusted.example.com/socket?token={{WS_SECRET}}' },
          { workspace: ws, restrictSecretsToKnownHosts: true },
        ),
      /Refusing to send secret/,
    );

    const conn = await wsManager.connect(
      { url: `ws://127.0.0.1:${addr.port}` },
      { workspace: ws, restrictSecretsToKnownHosts: true },
    );
    await new Promise((r) => setTimeout(r, 60));
    const sent = wsManager.send(conn.sessionId, 'hello {{WS_SECRET}}');
    assert.equal(sent.event.data, 'hello {{WS_SECRET}}');
    wsManager.disconnect(conn.sessionId);
  } finally {
    wsManager.disposeAll();
    await new Promise((r) => wss.close(r));
    rmSync(ws, { recursive: true, force: true });
  }
});

const BRUNO_FULL = `meta {
  name: Login
  type: graphql
  seq: 2
  tags: [
    smoke
    auth
  ]
}

post {
  url: {{base}}/login
  body: json
  auth: oauth2
}

headers {
  Accept: application/json
}

auth:oauth2 {
  grant_type: client_credentials
  access_token_url: {{base}}/token
}

body:json {
  {"user": "a"}
}

body:text {
  stale text body
}

vars:pre-request {
  tenant: acme
}

vars:post-response {
  token: res.body.token
}

assert {
  res.status: eq 200
}

script:pre-request {
  if (bru.getEnvVar('x')) {
    bru.setVar('y', 1);
  }
}

tests {
  test("ok", function () {
    expect(res.status).to.equal(200);
  });
}

docs {
  # Login
}

settings {
  encodeUrl: true
}
`;

const BRUNO_KEPT_FRAGMENTS = [
  'type: graphql',
  'tags: [',
  '    smoke',
  'auth: oauth2',
  'auth:oauth2 {',
  'access_token_url: {{base}}/token',
  'body:text {',
  'stale text body',
  'vars:pre-request {',
  'tenant: acme',
  'vars:post-response {',
  'token: res.body.token',
  'assert {',
  'res.status: eq 200',
  'script:pre-request {',
  "  if (bru.getEnvVar('x')) {",
  "    bru.setVar('y', 1);",
  'tests {',
  '    expect(res.status).to.equal(200);',
  'settings {',
  'encodeUrl: true',
];

test('saving a .bru request from the editor keeps scripts, vars, asserts, tests, settings and other auth blocks', () => {
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-keep-'));
  try {
    mkdirSync(join(ws, '.sidekick', 'api'), { recursive: true });
    writeFileSync(join(ws, '.sidekick', 'api', 'Login.bru'), BRUNO_FULL);

    // Script braces on their own line must not cut the block short
    const parsed = parseBru(BRUNO_FULL, 'Login');
    assert.equal(parsed.body.mode, 'json');
    assert.equal(parsed.body.raw, '{"user": "a"}');
    assert.equal(parsed.docs, '# Login');

    // The editor only ever sees plain JSON (no hidden blocks), edits the url and saves back
    const fromEditor = JSON.parse(JSON.stringify(getWorkspaceRequest(ws, '.sidekick/api/Login.bru')));
    assert.equal(fromEditor.preserve, undefined);
    fromEditor.url = '{{base}}/v2/login';
    const saved = saveRequestToWorkspace(ws, fromEditor, { targetRelPath: '.sidekick/api/Login.bru' });
    const onDisk = readFileSync(join(ws, saved.relPath), 'utf8');

    assert.ok(onDisk.includes('url: {{base}}/v2/login'));
    for (const fragment of BRUNO_KEPT_FRAGMENTS) {
      assert.ok(onDisk.includes(fragment), `missing after save: ${fragment}`);
    }
    assert.ok(onDisk.includes('body:json {'));
    assert.ok(onDisk.includes('# Login'));

    // Saving again changes nothing further
    const again = saveRequestToWorkspace(ws, JSON.parse(JSON.stringify(getWorkspaceRequest(ws, saved.relPath))), {
      targetRelPath: saved.relPath,
    });
    assert.equal(readFileSync(join(ws, again.relPath), 'utf8'), onDisk);

    // Choosing a modeled auth type retires the old oauth2 block
    const toBearer = JSON.parse(JSON.stringify(getWorkspaceRequest(ws, saved.relPath)));
    toBearer.auth = { type: 'bearer', token: 'abc' };
    saveRequestToWorkspace(ws, toBearer, { targetRelPath: saved.relPath });
    const afterBearer = readFileSync(join(ws, saved.relPath), 'utf8');
    assert.ok(afterBearer.includes('auth: bearer'));
    assert.ok(afterBearer.includes('auth:bearer {'));
    assert.ok(!afterBearer.includes('oauth2'));
    assert.ok(afterBearer.includes('script:pre-request {'));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('unmodeled .bru blocks are never accepted from request JSON and never leak across files', () => {
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-keep-'));
  try {
    mkdirSync(join(ws, '.sidekick', 'api'), { recursive: true });
    writeFileSync(join(ws, '.sidekick', 'api', 'Login.bru'), BRUNO_FULL);

    // Forged payload from the UI or an agent: raw blocks are ignored
    const forged = saveRequestToWorkspace(ws, {
      name: 'Forged',
      method: 'GET',
      url: 'http://127.0.0.1/x',
      preserve: { blocks: [{ name: 'script:pre-request', raw: 'script:pre-request {\n  evil()\n}' }] },
    });
    assert.ok(!readFileSync(join(ws, forged.relPath), 'utf8').includes('evil()'));

    // Saving a new request under the same name without a target is a clean overwrite
    const fresh = saveRequestToWorkspace(ws, { name: 'Login', method: 'GET', url: 'http://127.0.0.1/y' });
    const freshText = readFileSync(join(ws, fresh.relPath), 'utf8');
    assert.ok(!freshText.includes('script:pre-request'));
    assert.ok(!freshText.includes('oauth2'));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('importing a .bru request keeps its extra blocks, inactive bodies and xml/graphql body kind', () => {
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-keep-'));
  try {
    const imported = importIntoWorkspace(ws, { format: 'bru', rawText: BRUNO_FULL, fileName: 'Login.bru' });
    const onDisk = readFileSync(join(ws, imported.savedRelPath), 'utf8');
    for (const fragment of BRUNO_KEPT_FRAGMENTS) {
      assert.ok(onDisk.includes(fragment), `missing after import: ${fragment}`);
    }

    const xml = `meta {\n  name: Soap\n  type: http\n  seq: 1\n}\n\npost {\n  url: http://127.0.0.1/soap\n  body: xml\n  auth: none\n}\n\nbody:xml {\n  <a>{{x}}</a>\n}\n`;
    const parsedXml = parseBru(xml, 'Soap');
    assert.equal(parsedXml.body.mode, 'text');
    assert.equal(parsedXml.body.raw, '<a>{{x}}</a>');
    const outXml = serializeBru(parsedXml);
    assert.ok(outXml.includes('body: xml'));
    assert.ok(outXml.includes('body:xml {'));
    assert.ok(!outXml.includes('body:text {'));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('vars:pre-request, vars:post-response and assert round-trip through .bru', () => {
  const text = `meta {
  name: Login
  type: http
  seq: 1
}

post {
  url: {{base}}/login
  body: none
  auth: none
}

vars:pre-request {
  tenant: acme
  ~off: 1
}

vars:post-response {
  token: res.body.token
}

assert {
  res.status: eq 200
  ~res.body.id: isDefined
}
`;
  const parsed = parseBru(text, 'Login');
  assert.deepEqual(parsed.vars.pre.map((v) => [v.key, v.value, v.enabled]), [
    ['tenant', 'acme', true],
    ['off', '1', false],
  ]);
  assert.deepEqual(parsed.vars.post.map((v) => [v.key, v.value]), [['token', 'res.body.token']]);
  assert.deepEqual(parsed.assertions.map((v) => [v.key, v.value, v.enabled]), [
    ['res.status', 'eq 200', true],
    ['res.body.id', 'isDefined', false],
  ]);
  const out = serializeBru(parsed);
  assert.ok(out.includes('vars:pre-request {\n  tenant: acme\n  ~off: 1\n}'));
  assert.ok(out.includes('vars:post-response {\n  token: res.body.token\n}'));
  assert.ok(out.includes('assert {\n  res.status: eq 200\n  ~res.body.id: isDefined\n}'));
  assert.equal(out.match(/vars:post-response/g).length, 1);
  assert.deepEqual(parseBru(out, 'Login').assertions, parsed.assertions);
});

test('post-response vars feed later requests, assertions report pass/fail, secrets stay off untrusted hosts', async () => {
  const srv = await startEchoServer();
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-checks-'));
  try {
    writeFileSync(join(ws, '.env'), `host=${srv.url}\n`);
    clearRuntimeVars(ws);
    const first = await executeApiRequest(
      {
        name: 'Token',
        method: 'GET',
        url: '{{host}}/tok',
        vars: {
          post: [
            { key: 'api_token', value: 'res.body.method', enabled: true },
            { key: 'last_url', value: 'res.body.url', enabled: true },
            { key: 'missing', value: 'res.body.nope', enabled: true },
            { key: 'literal', value: 'v-{{host}}', enabled: true },
          ],
        },
        assertions: [
          { key: 'res.status', value: 'eq 200', enabled: true },
          { key: 'res.status', value: 'eq 201', enabled: true },
          { key: 'res.status', value: 'in [200, 204]', enabled: true },
          { key: 'res.status', value: 'gte 300', enabled: false },
          { key: 'res.body.method', value: 'matches ^G', enabled: true },
          { key: 'res.body.url', value: 'contains /tok', enabled: true },
          { key: "res.headers['X-Echo-Server']", value: 'eq sidekick', enabled: true },
          { key: 'res.body.nope', value: 'isUndefined', enabled: true },
          { key: 'res.responseTime', value: 'lt 5000', enabled: true },
          { key: 'res.body.method', value: 'eq {{last_url}}', enabled: true },
          { key: 'res.status', value: 'bogus 1', enabled: true },
          { key: 'process.exit()', value: 'eq 1', enabled: true },
        ],
      },
      { workspace: ws },
    );
    const byIdx = first.assertions.map((a) => a.passed);
    assert.deepEqual(byIdx, [true, false, true, true, true, true, true, true, false, false, false]);
    assert.match(first.assertions[11 - 1].error, /Only res/);
    assert.match(first.assertions[10 - 1].error, /Unknown operator/);
    assert.deepEqual(first.varsSet.map((v) => v.key), ['api_token', 'last_url', 'literal']);
    assert.equal(first.varsSet[0].value, '••••', 'token-like names are masked in results');
    assert.equal(first.varErrors[0].key, 'missing');
    assert.equal(listRuntimeVars(ws).find((v) => v.key === 'api_token').value, '••••');

    // The captured value is used by the next request
    const second = await executeApiRequest(
      { method: 'GET', url: '{{host}}/next', headers: [{ key: 'X-Custom', value: '{{api_token}}', enabled: true }] },
      { workspace: ws },
    );
    assert.equal(JSON.parse(second.bodyText).custom, 'GET');
    assert.equal(second.assertions, undefined, 'no checks configured means no extra fields');

    // Agent requests treat captured values as secrets: not allowed on a host the workspace never used
    await assert.rejects(
      () =>
        executeApiRequest(
          { method: 'GET', url: 'http://untrusted.example.invalid/x', headers: [{ key: 'X-Custom', value: '{{api_token}}', enabled: true }] },
          { workspace: ws, restrictSecretsToKnownHosts: true },
        ),
      /Refusing to send secret/,
    );

    clearRuntimeVars(ws);
    const third = await executeApiRequest(
      { method: 'GET', url: '{{host}}/next', headers: [{ key: 'X-Custom', value: '{{api_token}}', enabled: true }] },
      { workspace: ws },
    );
    assert.equal(JSON.parse(third.bodyText).custom, '{{api_token}}');
  } finally {
    clearRuntimeVars(ws);
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('requests inherit headers and vars from collection.bru and folder.bru; inner levels and the request win', async () => {
  const srv = await startEchoServer();
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-inherit-'));
  try {
    writeFileSync(join(ws, '.env'), `host=${srv.url}\n`);
    const api = join(ws, '.sidekick', 'api');
    mkdirSync(join(api, 'Core'), { recursive: true });
    writeFileSync(
      join(api, 'collection.bru'),
      'meta {\n  name: Root\n}\n\nheaders {\n  X-Custom: from-collection\n  Authorization: Bearer root-secret\n}\n\nvars:pre-request {\n  who: collection\n}\n',
    );
    writeFileSync(join(api, 'Core', 'folder.bru'), 'meta {\n  name: Core\n}\n\nvars:pre-request {\n  who: folder\n}\n');
    writeFileSync(
      join(api, 'Core', 'Ping.bru'),
      'meta {\n  name: Ping\n  type: http\n  seq: 1\n}\n\nget {\n  url: {{host}}/ping?who={{who}}\n  body: none\n  auth: none\n}\n',
    );

    const loaded = getWorkspaceRequest(ws, '.sidekick/api/Core/Ping.bru');
    assert.deepEqual(loaded.inherited.headers.map((h) => [h.key, h.from]), [
      ['X-Custom', 'Root'],
      ['Authorization', 'Root'],
    ]);
    assert.ok(!JSON.stringify(loaded.inherited).includes('root-secret'), 'inherited header values never reach the UI');

    const res = await executeApiRequest(loaded, { workspace: ws });
    const echoed = JSON.parse(res.bodyText);
    assert.equal(echoed.custom, 'from-collection');
    assert.equal(echoed.auth, 'Bearer root-secret');
    assert.equal(echoed.url, '/ping?who=folder');

    const own = await executeApiRequest(
      {
        ...loaded,
        headers: [{ key: 'x-custom', value: 'from-request', enabled: true }],
        vars: { pre: [{ key: 'who', value: 'request', enabled: true }], post: [] },
      },
      { workspace: ws },
    );
    const echoedOwn = JSON.parse(own.bodyText);
    assert.equal(echoedOwn.custom, 'from-request');
    assert.equal(echoedOwn.url, '/ping?who=request');
  } finally {
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('rename, duplicate and move only touch name / seq and keep the rest of the .bru file', () => {
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-organize-'));
  try {
    const dir = join(ws, '.sidekick', 'api', 'Core');
    mkdirSync(dir, { recursive: true });
    const make = (name, seq, extra = '') =>
      `meta {\n  name: ${name}\n  type: http\n  seq: ${seq}\n}\n\nget {\n  url: http://127.0.0.1/${name}\n  body: none\n  auth: none\n}\n${extra}`;
    const script = "\nscript:pre-request {\n  if (x) {\n    bru.setVar('a', 1);\n  }\n}\n";
    writeFileSync(join(dir, 'Alpha.bru'), make('Alpha', 1));
    writeFileSync(join(dir, 'Beta.bru'), make('Beta', 2, script));
    writeFileSync(join(dir, 'Gamma.bru'), make('Gamma', 3));
    const rel = (n) => `.sidekick/api/Core/${n}.bru`;

    const renamed = renameWorkspaceRequest(ws, rel('Beta'), 'Beta Two');
    assert.equal(renamed.relPath, rel('Beta Two'));
    assert.equal(existsSync(join(dir, 'Beta.bru')), false);
    assert.equal(
      readFileSync(join(dir, 'Beta Two.bru'), 'utf8'),
      make('Beta Two', 2, script).replace('url: http://127.0.0.1/Beta Two', 'url: http://127.0.0.1/Beta'),
    );
    assert.throws(() => renameWorkspaceRequest(ws, rel('Gamma'), 'Alpha'), /already exists/);
    assert.throws(() => renameWorkspaceRequest(ws, rel('Gamma'), '   '), /name is required/);
    assert.throws(() => renameWorkspaceRequest(ws, '../outside.bru', 'x'), /escapes workspace|\.bru|not found|ENOENT/i);

    const copy = duplicateWorkspaceRequest(ws, rel('Beta Two'));
    assert.equal(copy.relPath, rel('Beta Two Copy'));
    const copyText = readFileSync(join(dir, 'Beta Two Copy.bru'), 'utf8');
    assert.ok(copyText.includes('name: Beta Two Copy') && copyText.includes('seq: 4'));
    assert.ok(copyText.includes("bru.setVar('a', 1);"));
    assert.equal(duplicateWorkspaceRequest(ws, rel('Beta Two')).relPath, rel('Beta Two Copy 2'));

    const order = () =>
      listWorkspaceCollections(ws, { summaryOnly: true }).requests.map((r) => r.name);
    assert.deepEqual(order(), ['Alpha', 'Beta Two', 'Gamma', 'Beta Two Copy', 'Beta Two Copy 2']);
    assert.equal(moveWorkspaceRequest(ws, rel('Gamma'), 'up').moved, true);
    assert.deepEqual(order(), ['Alpha', 'Gamma', 'Beta Two', 'Beta Two Copy', 'Beta Two Copy 2']);
    assert.equal(moveWorkspaceRequest(ws, rel('Alpha'), 'up').moved, false);
    assert.equal(moveWorkspaceRequest(ws, rel('Beta Two Copy 2'), 'down').moved, false);
    assert.throws(() => moveWorkspaceRequest(ws, rel('Alpha'), 'left'), /direction/);
    // Files without a meta block or with equal seq values still get a stable, distinct order
    writeFileSync(join(dir, 'Delta.bru'), 'get {\n  url: http://127.0.0.1/d\n  body: none\n  auth: none\n}\n');
    moveWorkspaceRequest(ws, rel('Delta'), 'up');
    const seqs = listWorkspaceCollections(ws, { summaryOnly: true }).requests.map((r) => r.seq);
    assert.equal(new Set(seqs).size, seqs.length);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('interpretScript maps common Bruno script lines to rows and never evaluates anything else', () => {
  const post = interpretScript(
    [
      'bru.setVar("token", res.body.data.token);',
      "bru.setVar('who', res.getHeader('X-Who'));",
      'bru.setVar("fixed", "abc");',
      'bru.setVar("dyn", someFunction(res));',
      'test("status", function() {',
      '  expect(res.status).to.equal(200);',
      '  expect(res.getBody().items).to.have.lengthOf(3);',
      '  expect(res.body.name).to.be.a("string");',
      '  expect(res.body.n).to.be.above(5);',
      '  expect(res.body.x).to.not.equal("a");',
      "  expect(res.body.id).to.match(/^ab/);",
      '  expect(res.body.ok).to.be.true;',
      '  expect(res.body.gone).to.not.exist;',
      '  expect(require("fs").readFileSync("/etc/passwd")).to.exist;',
      '});',
      'process.exit(1);',
    ].join('\n'),
    'post',
  );
  assert.deepEqual(post.post.map((r) => [r.key, r.value]), [
    ['token', 'res.body.data.token'],
    ['who', "res.headers['X-Who']"],
    ['fixed', 'abc'],
  ]);
  assert.deepEqual(post.assertions.map((r) => [r.key, r.value]), [
    ['res.status', 'eq 200'],
    ['res.body.items', 'length 3'],
    ['res.body.name', 'isString'],
    ['res.body.n', 'gt 5'],
    ['res.body.x', 'neq "a"'],
    ['res.body.id', 'matches ^ab'],
    ['res.body.ok', 'eq true'],
    ['res.body.gone', 'isUndefined'],
  ]);
  assert.equal(post.skipped.length, 3, post.skipped.join(' | '));
  assert.ok(post.skipped.some((l) => l.includes('process.exit')));
  assert.ok(post.skipped.some((l) => l.includes('readFileSync')));

  const pre = interpretScript('bru.setVar("a", "1");\nbru.setVar("b", res.body.x);\nawait sleep(5);', 'pre');
  assert.deepEqual(pre.pre.map((r) => [r.key, r.value]), [['a', '1']]);
  assert.equal(pre.skipped.length, 2);
});

test('saved .bru scripts and tests run as safe rows; unsupported lines are reported, not executed', async () => {
  const srv = await startEchoServer();
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-script-'));
  try {
    writeFileSync(join(ws, '.env'), `host=${srv.url}\n`);
    clearRuntimeVars(ws);
    mkdirSync(join(ws, '.sidekick', 'api'), { recursive: true });
    const marker = join(ws, 'pwned');
    writeFileSync(
      join(ws, '.sidekick', 'api', 'Scripted.bru'),
      [
        'meta {',
        '  name: Scripted',
        '  type: http',
        '  seq: 1',
        '}',
        '',
        'get {',
        '  url: {{host}}/s',
        '  body: none',
        '  auth: none',
        '}',
        '',
        'script:post-response {',
        '  bru.setVar("m", res.body.method);',
        `  require("fs").writeFileSync(${JSON.stringify(marker)}, "x");`,
        '}',
        '',
        'tests {',
        '  test("ok", function() {',
        '    expect(res.status).to.equal(200);',
        '    expect(res.body.method).to.equal("POST");',
        '  });',
        '}',
        '',
      ].join('\n'),
    );
    const { getWorkspaceRequest } = await import('../src/api_client.mjs');
    const req = getWorkspaceRequest(ws, '.sidekick/api/Scripted.bru');
    const res = await executeApiRequest(req, { workspace: ws });
    assert.deepEqual(res.assertions.map((a) => a.passed), [true, false]);
    assert.deepEqual(res.varsSet.map((v) => v.key), ['m']);
    assert.equal(res.scriptSkipped.length, 1);
    assert.match(res.scriptSkipped[0], /writeFileSync/);
    assert.equal(existsSync(marker), false, 'script code is never executed');
    // Sending again does not duplicate rows
    const again = await executeApiRequest(req, { workspace: ws });
    assert.equal(again.assertions.length, 2);
  } finally {
    clearRuntimeVars(ws);
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test('runWorkspaceRequests runs in order, summarises failures, honours stopOnFail; new folders show up in the listing', async () => {
  const srv = await startEchoServer();
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-run-'));
  try {
    writeFileSync(join(ws, '.env'), `host=${srv.url}\n`);
    clearRuntimeVars(ws);
    const mk = (name, seq, url, asserts) =>
      saveRequestToWorkspace(
        ws,
        {
          name,
          method: 'GET',
          url,
          seq,
          assertions: asserts,
          vars: name === 'First' ? { post: [{ key: 'carried', value: 'res.body.method', enabled: true }] } : undefined,
        },
        { folder: 'Flow' },
      ).relPath;
    const a = mk('First', 1, '{{host}}/one', [{ key: 'res.status', value: 'eq 200', enabled: true }]);
    const b = mk('Second', 2, '{{host}}/two', [{ key: 'res.status', value: 'eq 404', enabled: true }]);
    const c = mk('Third', 3, '{{host}}/three?c={{carried}}', []);

    const run = await runWorkspaceRequests(ws, [a, b, c]);
    assert.equal(run.summary.ran, 3);
    assert.equal(run.summary.passed, 2);
    assert.equal(run.summary.failed, 1);
    assert.deepEqual(run.results.map((r) => r.name), ['First', 'Second', 'Third']);
    assert.equal(run.results[1].failures[0].key, 'res.status');
    assert.deepEqual(run.results[0].varsSet, ['carried']);
    assert.equal(run.results[2].passed, true);
    assert.equal(run.results[2].bodyText, undefined, 'bodies are not returned');

    const stopped = await runWorkspaceRequests(ws, [a, b, c], { stopOnFail: true });
    assert.equal(stopped.results.length, 2);
    assert.equal(stopped.summary.notRun, 1);
    assert.equal(stopped.summary.stopped, true);

    const missing = await runWorkspaceRequests(ws, ['.sidekick/api/Flow/Nope.bru']);
    assert.equal(missing.summary.failed, 1);
    assert.ok(missing.results[0].error);
    await assert.rejects(() => runWorkspaceRequests(ws, []), /No requests/);

    const created = createWorkspaceFolder(ws, 'Empty/Inner');
    assert.equal(created.folder, 'Empty/Inner');
    assert.throws(() => createWorkspaceFolder(ws, 'Empty/Inner'), /already exists/);
    assert.throws(() => createWorkspaceFolder(ws, '../..'), /Enter a folder name|outside/i);
    const list = listWorkspaceCollections(ws);
    assert.ok(list.folders.includes('Flow') && list.folders.includes('Empty') && list.folders.includes('Empty/Inner'), list.folders.join(','));
  } finally {
    clearRuntimeVars(ws);
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
