import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DbConnectionStore,
  DbManager,
  deleteDbPassword,
  discoverWorkspaceConnections,
  getDbPassword,
  loadSqliteModule,
  parseConnectionUri,
  parseDotEnv,
  parseImportPayload,
  quoteIdent,
  sanitizeConnection,
} from '../src/db.mjs';
import { isKeychainAvailable } from '../src/shared.mjs';

const HAS_SECRET_STORE = isKeychainAvailable();

const { DatabaseSync } = await loadSqliteModule();

test('parseDotEnv, parseConnectionUri, and discoverWorkspaceConnections parse .env and workspace SQLite cleanly', () => {
  const env = parseDotEnv(`
    # comment
    export DB_CONNECTION=pgsql
    DB_HOST="127.0.0.1"
    DB_PORT=5433 # inline comment
    DB_DATABASE='orders_db'
    DB_USERNAME=app_user
    DB_PASSWORD=super_secret_pw
    CUSTOM=\${DB_HOST}:5433
  `);
  assert.equal(env.DB_CONNECTION, 'pgsql');
  assert.equal(env.DB_HOST, '127.0.0.1');
  assert.equal(env.DB_PORT, '5433');
  assert.equal(env.DB_DATABASE, 'orders_db');
  assert.equal(env.CUSTOM, '127.0.0.1:5433');

  const pgUri = parseConnectionUri('postgresql://admin:p%40ss@db.local:5432/prod?sslmode=require');
  assert.equal(pgUri.driver, 'postgres');
  assert.equal(pgUri.host, 'db.local');
  assert.equal(pgUri.port, 5432);
  assert.equal(pgUri.database, 'prod');
  assert.equal(pgUri.username, 'admin');
  assert.equal(pgUri.password, 'p@ss');
  assert.equal(pgUri.ssl, true);
  assert.equal(pgUri.sslRejectUnauthorized, false);

  const strictPgUri = parseConnectionUri('postgresql://admin:pw@db.local:5432/prod?sslmode=verify-full');
  assert.equal(strictPgUri.ssl, true);
  assert.equal(strictPgUri.sslRejectUnauthorized, true);

  assert.throws(() => parseConnectionUri('mongodb://root@localhost/test'), /Unsupported URI scheme/);
  assert.equal(quoteIdent('weird"col'), '"weird""col"');

  const ws = mkdtempSync(join(tmpdir(), 'sidekick-db-env-'));
  try {
    mkdirSync(join(ws, 'api'), { recursive: true });
    mkdirSync(join(ws, 'data'), { recursive: true });
    writeFileSync(
      join(ws, '.env'),
      'DATABASE_URL=postgres://dev:secret1@localhost:5432/main_app\n',
      'utf-8',
    );
    writeFileSync(
      join(ws, 'api', '.env'),
      'DB_CONNECTION=pgsql\nDB_HOST=10.0.0.5\nDB_PORT=5432\nDB_DATABASE=svc_db\nDB_USERNAME=svc\nDB_PASSWORD=pw2\n',
      'utf-8',
    );
    const dbFile = join(ws, 'data', 'local.sqlite');
    const sqlite = new DatabaseSync(dbFile);
    sqlite.close();

    const conns = discoverWorkspaceConnections([ws]);
    assert.equal(conns.length, 3);
    assert.ok(conns.some((c) => c.driver === 'postgres' && c.database === 'main_app' && c.source === 'env'));
    assert.ok(conns.some((c) => c.driver === 'postgres' && c.database === 'svc_db' && c.host === '10.0.0.5'));
    assert.ok(conns.some((c) => c.driver === 'sqlite' && c.filePath === dbFile && c.source === 'file'));

    for (const c of conns) {
      const safe = sanitizeConnection(c);
      assert.equal('password' in safe, false);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('parseImportPayload supports URI list, pgAdmin servers.json, and DBeaver data-sources.json', () => {
  const uris = parseImportPayload('uri', 'postgresql://u:p@127.0.0.1:5432/a\n# skip\nsqlite:///tmp/x.db');
  assert.equal(uris.length, 2);
  assert.equal(uris[0].driver, 'postgres');
  assert.equal(uris[1].driver, 'sqlite');

  const pgAdmin = parseImportPayload(
    'pgadmin',
    JSON.stringify({
      Servers: {
        '1': { Name: 'Staging PG', Host: '10.1.2.3', Port: 5432, MaintenanceDB: 'staging', Username: 'ops', SSLMode: 'require' },
      },
    }),
  );
  assert.equal(pgAdmin.length, 1);
  assert.equal(pgAdmin[0].label, 'Staging PG');
  assert.equal(pgAdmin[0].ssl, true);

  const dbeaver = parseImportPayload(
    'dbeaver',
    JSON.stringify({
      connections: {
        c1: { name: 'Local DB', provider: 'postgresql', configuration: { host: 'localhost', port: '5432', database: 'dev', user: 'me' } },
      },
    }),
  );
  assert.equal(dbeaver.length, 1);
  assert.equal(dbeaver[0].database, 'dev');
});

test('DbConnectionStore stores saved metadata without plaintext passwords and integrates with macOS Keychain', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-db-store-'));
  let savedId = null;
  try {
    const store = new DbConnectionStore(dataDir);
    const saved = store.saveConnection({
      label: 'Test PG',
      driver: 'postgres',
      host: '127.0.0.1',
      port: 5432,
      database: 'demo',
      username: 'tester',
      password: 'top-secret-db-password',
      ssl: false,
    });
    savedId = saved.id;
    assert.equal(saved.hasPassword, true);
    assert.equal('password' in saved, false);

    const diskJson = readFileSync(join(dataDir, 'db_connections.json'), 'utf-8');
    assert.equal(diskJson.includes('top-secret-db-password'), false);

    if (HAS_SECRET_STORE) {
      assert.equal(getDbPassword(savedId), 'top-secret-db-password');
    }

    store.deleteConnection(savedId);
    assert.equal(store.listSaved().length, 0);
    if (HAS_SECRET_STORE) {
      assert.equal(getDbPassword(savedId), null);
    }
    savedId = null;
  } finally {
    if (savedId) deleteDbPassword(savedId);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('DbManager exercises node:sqlite end-to-end (tables, schema, pagination, sorting, SQL runner) and lazy pg error isolation', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sidekick-db-run-'));
  const dataDir = join(tmp, 'data');
  const ws = join(tmp, 'proj');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const dbPath = join(ws, 'sample.sqlite');
  const seed = new DatabaseSync(dbPath);
  seed.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      score INTEGER DEFAULT 0,
      bio TEXT,
      raw BLOB
    );
    INSERT INTO users (id, name, score, bio, raw) VALUES
      (1, 'Alice', 90, 'Lead', X'deadbeef'),
      (2, 'Bob', 75, NULL, NULL),
      (3, 'Charlie', 99, '${'x'.repeat(2500)}', NULL);
    CREATE VIEW top_users AS SELECT id, name, score FROM users WHERE score >= 80;
  `);
  seed.close();

  const store = new DbConnectionStore(dataDir);
  const manager = new DbManager(store);

  try {
    const listed = manager.listConnections([ws]);
    assert.equal(listed.sqliteSupported, true);
    assert.equal(listed.connections.length, 1);
    const connId = listed.connections[0].id;

    const ping = await manager.testConnection(connId, [ws]);
    assert.equal(ping.ok, true);
    assert.match(ping.serverVersion, /^SQLite /);

    const tablesRes = await manager.listTables(connId, [ws]);
    assert.equal(tablesRes.tables.length, 2);
    assert.ok(tablesRes.tables.some((t) => t.name === 'users' && t.type === 'table'));
    assert.ok(tablesRes.tables.some((t) => t.name === 'top_users' && t.type === 'view'));

    const schemaRes = await manager.getTableSchema(connId, { table: 'users' }, [ws]);
    assert.equal(schemaRes.columns.length, 5);
    assert.equal(schemaRes.columns[0].name, 'id');
    assert.equal(schemaRes.columns[0].isPk, true);
    assert.equal(schemaRes.columns[1].nullable, false);

    // Pagination + DESC sort + long cell truncation + BLOB formatting
    const page1 = await manager.previewTable(
      connId,
      { table: 'users', limit: 2, offset: 0, orderBy: 'score', orderDir: 'DESC' },
      [ws],
    );
    assert.equal(page1.totalCount, 3);
    assert.equal(page1.rows.length, 2);
    assert.equal(page1.rows[0][1], 'Charlie');
    assert.ok(String(page1.rows[0][3]).endsWith('...'));
    assert.equal(page1.rows[1][1], 'Alice');
    assert.equal(page1.rows[1][4], '<BLOB 4 bytes>');

    // Invalid orderBy is safely ignored (SQL injection defense)
    const safeSort = await manager.previewTable(
      connId,
      { table: 'users', limit: 10, offset: 0, orderBy: 'id; DROP TABLE users;--', orderDir: 'ASC' },
      [ws],
    );
    assert.equal(safeSort.orderBy, '');
    assert.equal(safeSort.rows.length, 3);

    // SQL runner: SELECT & UPDATE
    const qSel = await manager.runQuery(connId, { sql: 'SELECT name, score FROM users WHERE score > 80 ORDER BY id;' }, [ws]);
    assert.deepEqual(qSel.columns, ['name', 'score']);
    assert.equal(qSel.rows.length, 2);

    const qUpd = await manager.runQuery(connId, { sql: "UPDATE users SET score = 88 WHERE name = 'Bob'" }, [ws]);
    assert.equal(qUpd.command, 'UPDATE');
    assert.equal(qUpd.rowCount, 1);

    // SQLite multi-statement script must execute every statement, not silently drop after first ';'
    const qMulti = await manager.runQuery(
      connId,
      {
        sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('hello; world'); SELECT body FROM notes;",
      },
      [ws],
    );
    assert.equal(qMulti.command, 'SELECT');
    assert.deepEqual(qMulti.rows, [['hello; world']]);

    // updateCell in-place table cell updating
    const updCell = await manager.updateCell(
      connId,
      { table: 'users', column: 'score', value: 95, pkFilter: { id: 1 } },
      [ws],
    );
    assert.equal(updCell.column, 'score');
    assert.equal(updCell.value, 95);

    // Set nullable column to NULL
    const updNull = await manager.updateCell(
      connId,
      { table: 'users', column: 'bio', value: 'Ignored', isNull: true, pkFilter: { id: 1 } },
      [ws],
    );
    assert.equal(updNull.value, null);

    // Verify persisted changes
    const verifyUpd = await manager.previewTable(connId, { table: 'users', limit: 5 }, [ws]);
    const aliceRow = verifyUpd.rows.find((r) => r[1] === 'Alice');
    assert.ok(aliceRow);
    assert.equal(aliceRow[2], 95); // score
    assert.equal(aliceRow[3], null); // bio

    // Rejects setting NOT NULL column to NULL
    await assert.rejects(
      async () => {
        await manager.updateCell(connId, { table: 'users', column: 'name', isNull: true, pkFilter: { id: 1 } }, [ws]);
      },
      { message: /is NOT NULL/ },
    );

    // Rejects updating table without primary key (view)
    await assert.rejects(
      async () => {
        await manager.updateCell(connId, { table: 'top_users', column: 'score', value: 100, pkFilter: { id: 1 } }, [ws]);
      },
      { message: /has no primary key/ },
    );

    // Clipped cells (long text / BLOB) are flagged so the editor never writes truncated values back
    const clipRes = await manager.previewTable(connId, { table: 'users', limit: 10, orderBy: 'id' }, [ws]);
    assert.ok(clipRes.clippedCells.some(([r, c]) => clipRes.rows[r][0] === 3 && c === 3)); // Charlie.bio (2500 chars)
    assert.ok(clipRes.clippedCells.some(([r, c]) => clipRes.rows[r][0] === 1 && c === 4)); // Alice.raw (BLOB)
    assert.ok(!clipRes.clippedCells.some(([r, c]) => clipRes.rows[r][0] === 2)); // Bob has nothing clipped
    // Schema exposes autoIncrement for INTEGER PRIMARY KEY
    const usersSchema = await manager.getTableSchema(connId, { table: 'users' }, [ws]);
    assert.equal(usersSchema.columns[0].autoIncrement, true);
    assert.equal(usersSchema.columns[1].autoIncrement, false);

    // insertRow: omitted columns fall back to DEFAULT, RETURNING gives the new row
    const ins = await manager.insertRow(connId, { table: 'users', values: { name: 'Dina', bio: 'New hire' } }, [ws]);
    assert.equal(ins.affected, 1);
    assert.equal(ins.row.name, 'Dina');
    assert.equal(ins.row.score, 0); // DEFAULT 0
    assert.equal(typeof ins.row.id, 'number');
    const dinaId = ins.row.id;

    // insertRow: NOT NULL column without default rejects NULL
    await assert.rejects(
      () => manager.insertRow(connId, { table: 'users', values: { name: null } }, [ws]),
      { message: /is NOT NULL/ },
    );
    // insertRow: unknown column is rejected (no identifier injection)
    await assert.rejects(
      () => manager.insertRow(connId, { table: 'users', values: { 'name"; DROP TABLE users;--': 'x' } }, [ws]),
      { message: /does not exist/ },
    );

    // updateRow: several columns at once, string numbers coerced for INTEGER affinity
    const updRow = await manager.updateRow(
      connId,
      { table: 'users', values: { score: '77', bio: null }, pkFilter: { id: dinaId } },
      [ws],
    );
    assert.equal(updRow.affected, 1);
    assert.equal(updRow.row.score, 77);
    assert.equal(updRow.row.bio, null);
    await assert.rejects(
      () => manager.updateRow(connId, { table: 'users', values: { score: 1 }, pkFilter: {} }, [ws]),
      { message: /Missing primary key value/ },
    );

    // Filters: parameterized WHERE, applied to both rows and totalCount
    const filtered = await manager.previewTable(
      connId,
      { table: 'users', filters: [{ column: 'name', op: 'contains', value: 'in' }], orderBy: 'id' },
      [ws],
    );
    assert.deepEqual(filtered.rows.map((r) => r[1]), ['Dina']);
    assert.equal(filtered.totalCount, 1);
    const filtered2 = await manager.previewTable(
      connId,
      {
        table: 'users',
        filters: [
          { column: 'score', op: '>=', value: '80' },
          { column: 'bio', op: 'not_null' },
          { column: 'nope', op: '=', value: 'x' }, // unknown columns are ignored
          { column: 'name', op: '; DROP', value: 'x' }, // unknown operators are ignored
        ],
        orderBy: 'id',
      },
      [ws],
    );
    assert.deepEqual(filtered2.rows.map((r) => r[1]), ['Charlie']);
    const filteredNull = await manager.previewTable(
      connId,
      { table: 'users', filters: [{ column: 'bio', op: 'is_null' }], orderBy: 'id' },
      [ws],
    );
    assert.deepEqual(filteredNull.rows.map((r) => r[1]), ['Alice', 'Bob', 'Dina']);

    // deleteRows: multiple primary keys in one atomic statement
    const ins2 = await manager.insertRow(connId, { table: 'users', values: { name: 'Eko' } }, [ws]);
    const del = await manager.deleteRows(
      connId,
      { table: 'users', pkFilters: [{ id: dinaId }, { id: ins2.row.id }] },
      [ws],
    );
    assert.equal(del.affected, 2);
    assert.equal(del.requested, 2);
    const afterDel = await manager.previewTable(connId, { table: 'users', limit: 10 }, [ws]);
    assert.equal(afterDel.totalCount, 3);
    await assert.rejects(
      () => manager.deleteRows(connId, { table: 'top_users', pkFilters: [{ id: 1 }] }, [ws]),
      { message: /has no primary key/ },
    );
    await assert.rejects(() => manager.deleteRows(connId, { table: 'users', pkFilters: [] }, [ws]), {
      message: /No rows selected/,
    });

    // Lazy pg driver error isolation (connecting to unused port fails cleanly without crashing)
    const pgConn = store.saveConnection({
      label: 'Closed PG',
      driver: 'postgres',
      host: '127.0.0.1',
      port: 1,
      database: 'none',
      username: 'none',
    });
    await assert.rejects(() => manager.testConnection(pgConn.id, [ws]));
  } finally {
    await manager.closeAll();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCP stdio server serves sidekick_db tool end-to-end over JSON-RPC', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sidekick-db-mcp-'));
  const dataDir = join(tmp, 'data');
  const ws = join(tmp, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const dbPath = join(ws, 'app.db');
  const seed = new DatabaseSync(dbPath);
  seed.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT); INSERT INTO items VALUES (1, 'Widget');");
  seed.close();

  const child = spawn(process.execPath, ['src/server.mjs', '--data-dir', dataDir], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf-8');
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
      const timer = setTimeout(() => reject(new Error(`Timeout ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveMsg(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'db-test', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const listRes = await rpc('tools/call', {
      name: 'sidekick_db',
      arguments: { action: 'list_connections', workspaces: [ws] },
    });
    assert.equal(listRes.result.isError, undefined);
    const conns = listRes.result.structuredContent.connections;
    assert.equal(conns.length, 1);

    const prevRes = await rpc('tools/call', {
      name: 'sidekick_db',
      arguments: { action: 'preview_table', connId: conns[0].id, table: 'items', workspaces: [ws] },
    });
    assert.equal(prevRes.result.structuredContent.rows.length, 1);
    assert.equal(prevRes.result.structuredContent.rows[0][1], 'Widget');

    // Test update_cell via sidekick_db tool
    const updRes = await rpc('tools/call', {
      name: 'sidekick_db',
      arguments: {
        action: 'update_cell',
        connId: conns[0].id,
        table: 'items',
        column: 'title',
        value: 'Updated Widget',
        pkFilter: { id: 1 },
        workspaces: [ws],
      },
    });
    assert.equal(updRes.result.isError, undefined);
    assert.equal(updRes.result.structuredContent.value, 'Updated Widget');

    // insert_row / delete_rows / filtered preview_table via sidekick_db tool
    const insRes = await rpc('tools/call', {
      name: 'sidekick_db',
      arguments: {
        action: 'insert_row',
        connId: conns[0].id,
        table: 'items',
        values: { title: 'Gadget' },
        workspaces: [ws],
      },
    });
    assert.equal(insRes.result.isError, undefined);
    assert.equal(insRes.result.structuredContent.row.title, 'Gadget');
    const newId = insRes.result.structuredContent.row.id;

    const filtRes = await rpc('tools/call', {
      name: 'sidekick_db',
      arguments: {
        action: 'preview_table',
        connId: conns[0].id,
        table: 'items',
        filters: [{ column: 'title', op: '=', value: 'Gadget' }],
        workspaces: [ws],
      },
    });
    assert.equal(filtRes.result.structuredContent.totalCount, 1);

    const delRowsRes = await rpc('tools/call', {
      name: 'sidekick_db',
      arguments: {
        action: 'delete_rows',
        connId: conns[0].id,
        table: 'items',
        pkFilters: [{ id: newId }],
        workspaces: [ws],
      },
    });
    assert.equal(delRowsRes.result.isError, undefined);
    assert.equal(delRowsRes.result.structuredContent.affected, 1);

    // Verify read-only guard on sidekick_db_inspect blocks DELETE while allowing SELECT
    const selRes = await rpc('tools/call', {
      name: 'sidekick_db_inspect',
      arguments: { action: 'run_query', connId: conns[0].id, sql: 'SELECT title FROM items', workspace_path: ws },
    });
    assert.equal(selRes.result.isError, undefined);
    assert.equal(selRes.result.structuredContent.rows[0][0], 'Updated Widget');

    const delRes = await rpc('tools/call', {
      name: 'sidekick_db_inspect',
      arguments: { action: 'run_query', connId: conns[0].id, sql: 'DELETE FROM items', workspace_path: ws },
    });
    assert.equal(delRes.result.isError, true);
  } finally {
    await new Promise((r) => {
      if (child.exitCode !== null || child.signalCode !== null) return r();
      child.once('exit', r);
      child.kill();
      setTimeout(r, 1000);
    });
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('MySQL/Redis URI parsing, read-only SQL guard, and live RESP2 RedisClient over TCP', async () => {
  const { isReadOnlySql, parseConnectionUri, discoverWorkspaceConnections, DbConnectionStore, DbManager } = await import('../src/db.mjs');
  const { encodeResp, parseRespValue, tokenizeRedisCommand } = await import('../src/redis_client.mjs');
  const net = await import('node:net');

  const my = parseConnectionUri('mysql://root:secret@db.local:3307/shop');
  assert.equal(my.driver, 'mysql');
  assert.equal(my.port, 3307);
  assert.equal(my.database, 'shop');

  const rd = parseConnectionUri('rediss://:pass@cache.local:6380/2');
  assert.equal(rd.driver, 'redis');
  assert.equal(rd.ssl, true);
  assert.equal(rd.database, '2');

  assert.equal(isReadOnlySql('SELECT * FROM users'), true);
  assert.equal(isReadOnlySql('WITH x AS (SELECT 1) SELECT * FROM x'), true);
  assert.equal(isReadOnlySql('DELETE FROM users'), false);
  assert.equal(isReadOnlySql('SELECT 1; DROP TABLE users'), false);
  assert.equal(isReadOnlySql('PRAGMA table_info(users)'), true);
  assert.equal(isReadOnlySql('PRAGMA journal_mode = WAL'), false);

  assert.deepEqual(tokenizeRedisCommand('SET "my key" \'hello world\''), ['SET', 'my key', 'hello world']);
  const encoded = encodeResp(['PING']);
  assert.deepEqual(parseRespValue(encoded).value, ['PING']);

  // Live mock Redis RESP2 server
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const parsed = parseRespValue(buf, 0);
        if (!parsed) break;
        buf = buf.subarray(parsed.nextOffset);
        const [cmd, ...args] = parsed.value;
        const upper = String(cmd).toUpperCase();
        if (upper === 'PING') socket.write('+PONG\r\n');
        else if (upper === 'INFO') socket.write('$22\r\nredis_version:7.2.0\r\n\n\r\n');
        else if (upper === 'SCAN') socket.write('*2\r\n$1\r\n0\r\n*1\r\n$8\r\nuser:100\r\n');
        else if (upper === 'TYPE') socket.write('+hash\r\n');
        else if (upper === 'TTL') socket.write(':120\r\n');
        else if (upper === 'HGETALL') socket.write('*4\r\n$4\r\nname\r\n$5\r\nAlice\r\n$4\r\nrole\r\n$5\r\nadmin\r\n');
        else if (upper === 'GET') socket.write(`$2\r\nok\r\n`);
        else socket.write('-ERR unknown\r\n');
      }
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const tmp = mkdtempSync(join(tmpdir(), 'sidekick-redis-'));
  try {
    writeFileSync(
      join(tmp, '.env'),
      `REDIS_URL=redis://127.0.0.1:${port}/0\nMYSQL_URL=mysql://root@localhost:3306/app\n`,
    );
    const found = discoverWorkspaceConnections([tmp]);
    assert.ok(found.some((c) => c.driver === 'redis'));
    assert.ok(found.some((c) => c.driver === 'mysql'));

    const store = new DbConnectionStore(join(tmp, 'data'));
    const mgr = new DbManager(store);
    const list = mgr.listConnections([tmp]);
    const redisConn = list.connections.find((c) => c.driver === 'redis');
    assert.ok(redisConn);

    const ping = await mgr.testConnection(redisConn.id, [tmp]);
    assert.equal(ping.ok, true);
    assert.ok(ping.serverVersion.includes('7.2.0'));

    const keys = await mgr.listTables(redisConn.id, [tmp]);
    assert.equal(keys.tables[0].name, 'user:100');
    assert.equal(keys.tables[0].type, 'hash');

    const prev = await mgr.previewTable(redisConn.id, { table: 'user:100' }, [tmp]);
    assert.deepEqual(prev.rows, [
      ['name', 'Alice'],
      ['role', 'admin'],
    ]);

    await assert.rejects(
      () => mgr.runQuery(redisConn.id, { sql: 'SET a b', readOnly: true }, [tmp]),
      /Read-only mode blocks Redis command/,
    );
    const okGet = await mgr.runQuery(redisConn.id, { sql: 'GET foo', readOnly: true }, [tmp]);
    assert.equal(okGet.rows[0][0], 'ok');

    await mgr.closeAll();
  } finally {
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
