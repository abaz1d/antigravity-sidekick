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
import { createDbController } from '../src/ui/db_view.mjs';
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

  const mongoUri = parseConnectionUri('mongodb://root@localhost/test');
  assert.equal(mongoUri.driver, 'mongodb');
  assert.equal(mongoUri.database, 'test');
  assert.throws(() => parseConnectionUri('cassandra://root@localhost/test'), /Unsupported URI scheme/);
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

    const draftPing = await manager.testConnection('', [ws], { driver: 'sqlite', filePath: dbPath });
    assert.equal(draftPing.ok, true);
    assert.match(draftPing.serverVersion, /^SQLite /);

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

    const structRes = await rpc('tools/call', {
      name: 'sidekick_db_inspect',
      arguments: { action: 'table_structure', connId: conns[0].id, table: 'items', workspace_path: ws },
    });
    assert.equal(structRes.result.isError, undefined);
    assert.equal(structRes.result.structuredContent.table, 'items');
    assert.ok(structRes.result.structuredContent.ddl.includes('CREATE TABLE'));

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
  let mgr = null;
  try {
    writeFileSync(
      join(tmp, '.env'),
      `REDIS_URL=redis://127.0.0.1:${port}/0\nMYSQL_URL=mysql://root@localhost:3306/app\n`,
    );
    const found = discoverWorkspaceConnections([tmp]);
    assert.ok(found.some((c) => c.driver === 'redis'));
    assert.ok(found.some((c) => c.driver === 'mysql'));

    const store = new DbConnectionStore(join(tmp, 'data'));
    mgr = new DbManager(store);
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

  } finally {
    await mgr?.closeAll().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('createDbController preserves sidebar table list scrollTop when selecting a table', async () => {
  const conn = { id: 'pg_1', label: 'local', driver: 'postgres', host: 'localhost', port: 5432, database: 'app', source: 'env' };
  const tables = Array.from({ length: 40 }, (_, i) => ({ schema: 'public', name: `table_${i}`, type: 'table', approxRows: i }));
  let currentWrap = null;
  let scrollHandler = null;
  const makeWrap = () => {
    scrollHandler = null;
    currentWrap = {
      scrollTop: 0,
      clientHeight: 320,
      addEventListener(ev, fn) {
        if (ev === 'scroll') scrollHandler = fn;
      },
    };
    return currentWrap;
  };
  const container = {
    innerHTML: '',
    onclick: null,
    querySelector(sel) {
      if (sel === '.db-sidebar-wrap') return currentWrap;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  const origSetHtml = Object.getOwnPropertyDescriptor(container, 'innerHTML');
  let htmlVal = '';
  Object.defineProperty(container, 'innerHTML', {
    get: () => htmlVal,
    set: (v) => {
      htmlVal = v;
      makeWrap();
    },
  });

  let ctrl;
  const rerenderSidebar = () => ctrl.renderDbSidebarBody(container);
  ctrl = createDbController({
    callTool: async (_name, args) => {
      if (args.action === 'list_connections') return { connections: [conn], sqliteSupported: true };
      if (args.action === 'list_tables') return { tables };
      if (args.action === 'preview_table') return { columns: ['id'], schemaColumns: [], rows: [], rowCount: 0, totalCount: 0 };
      return {};
    },
    ICONS: { chevronDown: 'v', chevronRight: '>', refresh: 'r' },
    getWorkspaces: () => [],
    showToast: () => {},
    openDbTableTabInWorkbench: () => {
      rerenderSidebar();
      return { key: 't1', db: {} };
    },
    openDbQueryTabInWorkbench: () => {},
    closeDbTabsForConnection: () => {},
    rerenderSidebar,
    rerenderViewer: () => {},
  });

  await ctrl.refresh({ silent: false });
  ctrl.renderDbSidebarBody(container);
  await container.onclick({ target: { closest: (s) => (s === '[data-db-toggle]' ? { dataset: { dbToggle: 'pg_1' } } : null) } });

  // Simulate user scrolling down the table list, then clicking a table
  currentWrap.scrollTop = 260;
  scrollHandler?.();
  await container.onclick({
    target: {
      closest: (s) =>
        s === '[data-db-open-table]'
          ? { dataset: { dbOpenTable: 'pg_1', dbSchema: 'public', dbTable: 'table_30' } }
          : null,
    },
  });
  assert.equal(ctrl.getState().selectedTableKey, 'pg_1:public:table_30');
  assert.equal(currentWrap.scrollTop, 260);

  // Simulate narrow-viewer hiding .sidebar (browser resets hidden scrollTop to 0 and clientHeight to 0)
  currentWrap.scrollTop = 0;
  currentWrap.clientHeight = 0;
  ctrl.renderDbSidebarBody(container);
  assert.equal(currentWrap.scrollTop, 260);
  if (origSetHtml) Object.defineProperty(container, 'innerHTML', origSetHtml);
});

test('Redis extended DbManager operations (set, list, stream, redisAction, rawResult) and Redis Insight UI views', async () => {
  const { DbConnectionStore, DbManager } = await import('../src/db.mjs');
  const { parseRespValue } = await import('../src/redis_client.mjs');
  const { JSDOM } = await import('jsdom');
  const net = await import('node:net');

  const recorded = [];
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
        recorded.push([upper, ...args.map(String)]);
        if (upper === 'PING') socket.write('+PONG\r\n');
        else if (upper === 'DBSIZE') socket.write(':4\r\n');
        else if (upper === 'SCAN') {
          const cur = String(args[0] ?? '0');
          const matchIdx = args.findIndex((a) => String(a).toUpperCase() === 'MATCH');
          const pat = matchIdx !== -1 ? String(args[matchIdx + 1] ?? '*') : '*';
          if (pat === '*mfa*' || pat === 'mfa:*') {
            socket.write('*2\r\n$1\r\n0\r\n*1\r\n$17\r\nmfa:otp:mfa_token\r\n');
          } else if (cur === '0') {
            socket.write('*2\r\n$2\r\n10\r\n*2\r\n$11\r\nsession:abc\r\n$8\r\ntags:all\r\n');
          } else {
            socket.write('*2\r\n$1\r\n0\r\n*2\r\n$17\r\nmfa:otp:mfa_token\r\n$10\r\nqueue:jobs\r\n');
          }
        } else if (upper === 'TYPE') {
          const k = String(args[0]);
          if (k === 'session:abc' || k === 'mfa:otp:mfa_token') socket.write('+string\r\n');
          else if (k === 'tags:all') socket.write('+set\r\n');
          else if (k === 'queue:jobs') socket.write('+list\r\n');
          else if (k === 'events:log') socket.write('+stream\r\n');
          else socket.write('+none\r\n');
        } else if (upper === 'TTL') socket.write(':3665\r\n');
        else if (upper === 'OBJECT') socket.write('+embstr\r\n');
        else if (upper === 'GET') {
          const payload = JSON.stringify({ user: 'alice', roles: ['admin'] });
          socket.write(`$${Buffer.byteLength(payload)}\r\n${payload}\r\n`);
        } else if (upper === 'SMEMBERS') socket.write('*2\r\n$3\r\ndev\r\n$3\r\nops\r\n');
        else if (upper === 'LLEN') socket.write(':2\r\n');
        else if (upper === 'LRANGE') socket.write('*2\r\n$4\r\njob1\r\n$4\r\njob2\r\n');
        else if (upper === 'XLEN') socket.write(':1\r\n');
        else if (upper === 'XRANGE') {
          socket.write('*1\r\n*2\r\n$15\r\n1700000000000-0\r\n*2\r\n$5\r\nevent\r\n$5\r\nlogin\r\n');
        } else if (upper === 'INFO') {
          const info = '# Server\r\nredis_version:7.2.4\r\n# Keyspace\r\ndb0:keys=4,expires=1\r\n';
          socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
        } else if (['SADD', 'SREM', 'RPUSH', 'LSET', 'LREM', 'EXPIRE', 'PERSIST', 'RENAMENX', 'DEL'].includes(upper)) {
          socket.write(':1\r\n');
        } else if (upper === 'EXISTS') {
          socket.write(':0\r\n');
        } else if (upper === 'SET') {
          socket.write('+OK\r\n');
        } else if (upper === 'MONITOR') {
          socket.write('+OK\r\n');
          socket.write('+1700000000.123456 [5 127.0.0.1:50000] "SET" "mfa:otp:mfa_token" "991122"\r\n');
        } else {
          socket.write('-ERR unknown\r\n');
        }
      }
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const tmp = mkdtempSync(join(tmpdir(), 'sidekick-redis-ui-'));
  let mgr = null;
  try {
    writeFileSync(join(tmp, '.env'), `REDIS_URL=redis://127.0.0.1:${port}/0\n`);
    const store = new DbConnectionStore(join(tmp, 'data'));
    mgr = new DbManager(store);
    const conn = mgr.listConnections([tmp]).connections.find((c) => c.driver === 'redis');
    assert.ok(conn);

    const listRes = await mgr.listTables(conn.id, [tmp]);
    assert.equal(listRes.totalKeys, 4);
    assert.equal(listRes.tables.length, 4);
    assert.equal(listRes.hasMore, false);
    assert.ok(listRes.tables.some((t) => t.name === 'mfa:otp:mfa_token'));
    assert.equal(listRes.tables[0].ttl, 3665);

    const searchRes = await mgr.listTables(conn.id, [tmp], { pattern: 'mfa:*' });
    assert.equal(searchRes.tables.length, 1);
    assert.equal(searchRes.tables[0].name, 'mfa:otp:mfa_token');

    const strPrev = await mgr.previewTable(conn.id, { table: 'session:abc' }, [tmp]);
    assert.equal(strPrev.keyType, 'string');
    assert.equal(strPrev.ttl, 3665);
    assert.equal(strPrev.encoding, 'embstr');
    assert.ok(strPrev.fullValue.includes('"alice"'));

    const setPrev = await mgr.previewTable(conn.id, { table: 'tags:all' }, [tmp]);
    assert.deepEqual(setPrev.columns, ['member']);
    assert.deepEqual(setPrev.rows, [['dev'], ['ops']]);

    const streamPrev = await mgr.previewTable(conn.id, { table: 'events:log' }, [tmp]);
    assert.deepEqual(streamPrev.columns, ['id', 'fields']);
    assert.equal(streamPrev.rows[0][0], '1700000000000-0');
    assert.equal(JSON.parse(streamPrev.rows[0][1]).event, 'login');

    await mgr.insertRow(conn.id, { table: 'tags:all', values: { member: 'qa' } }, [tmp]);
    await mgr.deleteRows(conn.id, { table: 'queue:jobs', pkFilters: [{ index: 0 }] }, [tmp]);
    assert.ok(recorded.some((r) => r[0] === 'SADD' && r[1] === 'tags:all' && r[2] === 'qa'));
    assert.ok(recorded.some((r) => r[0] === 'LSET' && r[1] === 'queue:jobs' && r[2] === '0'));
    assert.ok(recorded.some((r) => r[0] === 'LREM' && r[1] === 'queue:jobs'));

    const ttlRes = await mgr.redisAction(conn.id, { op: 'set_ttl', table: 'session:abc', ttl: 120 }, [tmp]);
    assert.equal(ttlRes.ttl, 120);
    const renRes = await mgr.redisAction(conn.id, { op: 'rename_key', table: 'session:abc', newKey: 'session:xyz' }, [tmp]);
    assert.equal(renRes.renamed, true);
    const createRes = await mgr.redisAction(conn.id, { op: 'create_key', table: 'cfg:flag', keyType: 'string', value: 'on', ttl: 60 }, [tmp]);
    assert.equal(createRes.table, 'cfg:flag');

    const infoQuery = await mgr.runQuery(conn.id, { sql: 'INFO', readOnly: true }, [tmp]);
    assert.ok(typeof infoQuery.rawResult === 'string' && infoQuery.rawResult.includes('redis_version:7.2.4'));

    // Live MONITOR streaming over dedicated RedisClient
    const monStart = await mgr.startRedisMonitor(conn.id, [tmp]);
    assert.equal(monStart.status, 'running');
    await new Promise((r) => setTimeout(r, 25));
    const monPoll = mgr.pollRedisMonitor(monStart.sessionId, 0);
    assert.equal(monPoll.events.length, 1);
    assert.equal(monPoll.events[0].db, '5');
    assert.equal(monPoll.events[0].cmd, 'SET');
    assert.deepEqual(monPoll.events[0].args, ['mfa:otp:mfa_token', '991122']);
    const monStop = mgr.stopRedisMonitor(monStart.sessionId);
    assert.equal(monStop.status, 'stopped');

    // UI Rendering tests via JSDOM
    const dom = new JSDOM('<!doctype html><html><body><div id="side"></div><div id="viewer"></div></body></html>');
    const prevDoc = globalThis.document;
    const prevCss = globalThis.CSS;
    globalThis.document = dom.window.document;
    globalThis.CSS = { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
    try {
      const sideEl = dom.window.document.getElementById('side');
      const viewerEl = dom.window.document.getElementById('viewer');
      let ctrl;
      let serverSearchCalls = 0;
      ctrl = createDbController({
        callTool: async (_name, args) => {
          if (args.action === 'list_connections') return { connections: [conn], sqliteSupported: true };
          if (args.action === 'list_tables') {
            if (args.pattern) {
              serverSearchCalls += 1;
              return searchRes;
            }
            return listRes;
          }
          if (args.action === 'preview_table') return strPrev;
          if (args.action === 'run_query') return infoQuery;
          return {};
        },
        ICONS: { chevronDown: 'v', chevronRight: '>', refresh: 'r' },
        getWorkspaces: () => [tmp],
        showToast: () => {},
        openDbTableTabInWorkbench: () => ({ key: 'r1', db: {} }),
        openDbQueryTabInWorkbench: () => {},
        closeDbTabsForConnection: () => {},
        rerenderSidebar: () => ctrl.renderDbSidebarBody(sideEl),
        rerenderViewer: () => {},
      });

      await ctrl.refresh({ silent: false });
      ctrl.renderDbSidebarBody(sideEl);
      await ctrl.getState();
      await sideEl.querySelector('[data-db-toggle]').click();
      // Wait for async loadTablesForConnection
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(sideEl.innerHTML.includes('db0 · 4 keys'));
      assert.ok(sideEl.innerHTML.includes('db-redis-ns-row')); // Namespace folder for mfa / session / tags
      sideEl.querySelector('[data-db-redis-ns$=":mfa"]').click();
      sideEl.querySelector('[data-db-redis-ns$=":mfa:otp"]').click();
      assert.ok(sideEl.innerHTML.includes('mfa_token'));

      // Glob search + Enter triggers server-side SCAN MATCH
      const filterInp = sideEl.querySelector('[data-db-filter]');
      filterInp.value = 'mfa:*';
      filterInp.oninput();
      assert.ok(sideEl.innerHTML.includes('1 match'));
      await sideEl.querySelector('[data-db-filter]').onkeydown({ key: 'Enter', preventDefault() {} });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(serverSearchCalls, 1);
      assert.ok(sideEl.innerHTML.includes('mfa_token'));

      // Render String JSON key inspector
      const tab = {
        key: 'db-table:r:db0:session:abc',
        name: 'session:abc',
        db: { connId: conn.id, driver: 'redis', schema: 'db0', table: 'session:abc', limit: 100, offset: 0, data: strPrev },
      };
      ctrl.renderDbTableTabBody(tab, viewerEl);
      assert.ok(viewerEl.innerHTML.includes('STRING'));
      assert.ok(viewerEl.innerHTML.includes('1h 1m')); // 3665s formatted human-readably
      assert.ok(viewerEl.innerHTML.includes('db-json-key')); // Pretty JSON syntax highlighting
      assert.ok(!viewerEl.innerHTML.includes('Schema')); // No SQL Schema tab

      // Render Set collection inspector and select a row
      const setTab = {
        key: 'db-table:r:db0:tags:all',
        name: 'tags:all',
        db: { connId: conn.id, driver: 'redis', schema: 'db0', table: 'tags:all', limit: 100, offset: 0, data: setPrev },
      };
      ctrl.renderDbTableTabBody(setTab, viewerEl);
      assert.ok(viewerEl.innerHTML.includes('SET'));
      assert.ok(viewerEl.innerHTML.includes('2 members'));
      assert.ok(viewerEl.innerHTML.includes('Add Member'));

      // Render Redis CLI INFO sections
      const qTab = {
        key: 'db-query:r:1',
        dbQuery: { connId: conn.id, driver: 'redis', sql: 'INFO', limit: 100, running: false, result: infoQuery },
      };
      ctrl.renderDbQueryTabBody(qTab, viewerEl);
      assert.ok(viewerEl.innerHTML.includes('redis&gt;'));
      assert.ok(viewerEl.innerHTML.includes('db-redis-info-sec'));
      assert.ok(viewerEl.innerHTML.includes('7.2.4'));

      // Render Redis MONITOR tab
      const monTab = {
        key: 'db-query:r:mon',
        dbQuery: {
          connId: conn.id,
          driver: 'redis',
          mode: 'monitor',
          monitor: {
            sessionId: null,
            status: 'running',
            cursor: 1,
            events: monPoll.events,
            error: null,
            dbFilter: 'all',
            textFilter: '',
            paused: false,
          },
        },
      };
      ctrl.renderDbQueryTabBody(monTab, viewerEl);
      assert.ok(viewerEl.innerHTML.includes('Streaming'));
      assert.ok(viewerEl.innerHTML.includes('db5'));
      assert.ok(viewerEl.innerHTML.includes('mfa:otp:mfa_token'));
    } finally {
      globalThis.document = prevDoc;
      globalThis.CSS = prevCss;
    }

  } finally {
    await mgr?.closeAll().catch(() => {});
    server.closeAllConnections?.();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('SQL CSV/JSON import, ER diagram generation, and SSH tunnel config/guard work on SQLite/DbConnectionStore', async () => {
  const { DbConnectionStore, DbManager, loadSqliteModule, parseSqlImportData } = await import('../src/db.mjs');
  const tmp = mkdtempSync(join(tmpdir(), 'sidekick-db-extra-'));
  try {
    const csvParsed = parseSqlImportData('csv', 'name,qty\n"Widget, A",3\nBolt,10\n');
    assert.deepEqual(csvParsed.columns, ['name', 'qty']);
    assert.equal(csvParsed.rows.length, 2);
    assert.equal(csvParsed.rows[0].name, 'Widget, A');

    const jsonParsed = parseSqlImportData('json', '[{"name":"Nut","qty":5},{"name":"Washer","qty":12}]');
    assert.equal(jsonParsed.rows.length, 2);

    const dbFile = join(tmp, 'shop.sqlite');
    const { DatabaseSync } = await loadSqliteModule();
    const sdb = new DatabaseSync(dbFile);
    sdb.exec(`
      CREATE TABLE categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
      CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, category_id INTEGER REFERENCES categories(id), title TEXT NOT NULL, qty INTEGER);
      INSERT INTO categories (name) VALUES ('Hardware');
    `);
    sdb.close?.();

    const store = new DbConnectionStore(join(tmp, 'data'));
    const savedPg = store.saveConnection({
      driver: 'postgres',
      host: '10.0.0.5',
      port: 5432,
      database: 'app',
      username: 'pg',
      sshHostId: 'host_bastion',
    });
    assert.equal(savedPg.sshHostId, 'host_bastion');

    const mgr = new DbManager(store);
    await assert.rejects(() => mgr._openSshTunnel(savedPg), /was not found/);

    const sqliteConn = store.saveConnection({ driver: 'sqlite', filePath: dbFile });
    const impCsv = await mgr.importTableRows(sqliteConn.id, {
      table: 'products',
      format: 'csv',
      rawText: 'category_id,title,qty\n1,Hammer,4\n1,Nail,50',
    });
    assert.equal(impCsv.inserted, 2);

    const impJson = await mgr.importTableRows(sqliteConn.id, {
      table: 'products',
      format: 'json',
      rawText: '[{"category_id":1,"title":"Saw","qty":2}]',
    });
    assert.equal(impJson.inserted, 1);

    const preview = await mgr.previewTable(sqliteConn.id, { table: 'products' });
    assert.equal(preview.rows.length, 3);

    const erd = await mgr.getSchemaDiagram(sqliteConn.id);
    assert.equal(erd.tableCount, 2);
    assert.equal(erd.relationCount, 1);
    assert.deepEqual(erd.schemas, ['main']);
    assert.equal(erd.truncated, false);
    assert.ok(erd.mermaid.startsWith('erDiagram'));
    assert.ok(erd.mermaid.includes('categories ||--o{ products'));
    assert.ok(erd.mermaid.includes('INTEGER id PK'), 'SQLite PK columns must be tagged PK');
    assert.ok(erd.mermaid.includes('INTEGER category_id FK'), 'SQLite FK columns must be tagged FK');

    // Postgres & MySQL bulk metadata queries (3 queries total instead of N+1 per table)
    const pgConn = store.saveConnection({ driver: 'postgres', host: '127.0.0.1', port: 5432, database: 'app', username: 'u' });
    let pgQueries = 0;
    mgr._getPgClient = async () => ({
      async query(sql) {
        pgQueries += 1;
        if (sql.includes('information_schema.tables')) {
          return {
            rows: [
              { schema: 'public', name: 'users', type: 'BASE TABLE', approx_rows: 10 },
              { schema: 'billing', name: 'invoices', type: 'BASE TABLE', approx_rows: 5 },
              { schema: 'public', name: 'v_users', type: 'VIEW', approx_rows: 0 },
            ],
          };
        }
        if (sql.includes('pg_catalog.pg_database')) return { rows: [{ name: 'app', can_connect: true }] };
        if (sql.includes('format_type(')) {
          return {
            rows: [
              { schema: 'public', table_name: 'users', name: 'id', type: 'integer', is_pk: true },
              { schema: 'billing', table_name: 'invoices', name: 'id', type: 'integer', is_pk: true },
              { schema: 'billing', table_name: 'invoices', name: 'user_id', type: 'integer', is_pk: false },
            ],
          };
        }
        if (sql.includes("con.contype = 'f'")) {
          return {
            rows: [
              { from_schema: 'billing', from_table: 'invoices', to_schema: 'public', to_table: 'users', columns: ['user_id'] },
            ],
          };
        }
        return { rows: [] };
      },
    });
    const pgErd = await mgr.getSchemaDiagram(pgConn.id);
    assert.equal(pgQueries, 4, 'listTables (2) + bulk cols + bulk fks — no per-table N+1');
    assert.equal(pgErd.tableCount, 2);
    assert.equal(pgErd.relationCount, 1);
    assert.deepEqual(pgErd.schemas, ['public', 'billing']);
    assert.ok(pgErd.mermaid.includes('public.users ||--o{ billing.invoices : "user_id"'));
    assert.ok(pgErd.mermaid.includes('integer id PK'));
    assert.ok(pgErd.mermaid.includes('integer user_id FK'));

    const myConn = store.saveConnection({ driver: 'mysql', host: '127.0.0.1', port: 3306, database: 'shop', username: 'u' });
    let myQueries = 0;
    mgr._getMysqlClient = async () => ({
      async query(sql) {
        myQueries += 1;
        if (sql.includes('information_schema.tables')) {
          return [[
            { schema: 'shop', name: 'users', type: 'BASE TABLE', approx_rows: 10 },
            { schema: 'shop', name: 'orders', type: 'BASE TABLE', approx_rows: 20 },
          ]];
        }
        if (sql.includes('information_schema.columns')) {
          return [[
            { schema: 'shop', table_name: 'users', name: 'id', type: 'int', col_key: 'PRI' },
            { schema: 'shop', table_name: 'orders', name: 'id', type: 'int', col_key: 'PRI' },
            { schema: 'shop', table_name: 'orders', name: 'user_id', type: 'int', col_key: 'MUL' },
          ]];
        }
        if (sql.includes('information_schema.KEY_COLUMN_USAGE')) {
          return [[
            { from_schema: 'shop', from_table: 'orders', cname: 'fk_user', col: 'user_id', to_schema: 'shop', to_table: 'users' },
          ]];
        }
        return [[]];
      },
    });
    const myErd = await mgr.getSchemaDiagram(myConn.id);
    assert.equal(myQueries, 3, 'listTables + bulk cols + bulk fks — no per-table N+1');
    assert.equal(myErd.tableCount, 2);
    assert.equal(myErd.relationCount, 1);
    assert.ok(myErd.mermaid.includes('users ||--o{ orders : "user_id"'));
    assert.ok(myErd.mermaid.includes('int id PK'));
    assert.ok(myErd.mermaid.includes('int user_id FK'));

    // Inferred FK relationships when DB has 0 explicit foreign key constraints (e.g. Laravel/legacy DBs)
    const noFkFile = join(tmp, 'nofk.sqlite');
    const nfDb = new DatabaseSync(noFkFile);
    nfDb.exec(`
      CREATE TABLE gis_data_source (data_source_id INTEGER PRIMARY KEY, judul TEXT);
      CREATE TABLE gis_analisa (analisa_id INTEGER PRIMARY KEY, data_source_id TEXT, nama TEXT);
      CREATE TABLE gis_analisa_kategori (analisa_kategori_id INTEGER PRIMARY KEY, analisa_id INTEGER);
      CREATE TABLE gis_atribut (atribut_id INTEGER PRIMARY KEY, grafik_data_source_id TEXT);
      CREATE TABLE ds_1 (system_app_id INTEGER PRIMARY KEY, nama TEXT);
      CREATE TABLE ds_2 (system_app_id INTEGER PRIMARY KEY, nama TEXT);
    `);
    nfDb.close?.();
    const noFkConn = store.saveConnection({ driver: 'sqlite', filePath: noFkFile });
    const infErd = await mgr.getSchemaDiagram(noFkConn.id);
    assert.equal(infErd.explicitRelationCount, 0);
    assert.equal(infErd.inferredRelationCount, 3, 'Infers unique PK, module-prefixed, and *_data_source_id links without false ds_* links');
    assert.ok(infErd.mermaid.includes('gis_data_source ||..o{ gis_analisa : "data_source_id"'));
    assert.ok(infErd.mermaid.includes('gis_analisa ||..o{ gis_analisa_kategori : "analisa_id"'));
    assert.ok(infErd.mermaid.includes('gis_data_source ||..o{ gis_atribut : "grafik_data_source_id"'));
    assert.ok(!infErd.mermaid.includes('ds_1 ||..o{ ds_2'), 'Shared non-unique PK system_app_id must not produce bogus links');
    const infOff = await mgr.getSchemaDiagram(noFkConn.id, { inferRelations: 'off' });
    assert.equal(infOff.relationCount, 0);

    // UI controller renders ERD tab, zoom controls, schema filter, and empty state cleanly
    const { JSDOM } = await import('jsdom');
    const { createDbController } = await import('../src/ui/db_view.mjs');
    const dom = new JSDOM('<div id="side"></div><div id="viewer"></div>');
    const prevDoc = globalThis.document;
    const prevCss = globalThis.CSS;
    globalThis.document = dom.window.document;
    globalThis.CSS = { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
    try {
      const sideEl = dom.window.document.getElementById('side');
      const viewerEl = dom.window.document.getElementById('viewer');
      const erdCalls = [];
      let activeErdTab = null;
      const ctrl = createDbController({
        callTool: async (_name, args) => {
          if (args.action === 'list_connections') return { connections: [pgConn], sqliteSupported: true };
          if (args.action === 'schema_diagram') {
            erdCalls.push(args);
            return args.schema === 'billing'
              ? { connId: pgConn.id, driver: 'postgres', database: 'app', schema: 'billing', schemas: ['public', 'billing'], totalTables: 0, tableCount: 0, relationCount: 0, truncated: false, tables: [], relations: [], mermaid: 'erDiagram', durationMs: 2 }
              : pgErd;
          }
          return {};
        },
        ICONS: { chevronDown: 'v', chevronRight: '>', refresh: 'r' },
        getWorkspaces: () => [tmp],
        showToast: () => {},
        openDbTableTabInWorkbench: () => ({}),
        openDbQueryTabInWorkbench: (_conn, _sql, opts) => {
          activeErdTab = { key: 'db-query:pg:1', dbQuery: { connId: pgConn.id, connLabel: pgConn.label, driver: 'postgres', mode: opts.mode, database: opts.database || 'app' } };
          return activeErdTab;
        },
        closeDbTabsForConnection: () => {},
        rerenderSidebar: () => ctrl.renderDbSidebarBody(sideEl),
        rerenderViewer: () => activeErdTab && ctrl.renderDbQueryTabBody(activeErdTab, viewerEl),
      });
      await ctrl.refresh({ silent: false });
      ctrl.renderDbSidebarBody(sideEl);
      const erdBtn = sideEl.querySelector('[data-db-erd]');
      assert.ok(erdBtn, 'SQL connection row exposes direct ER Diagram button');
      erdBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(erdCalls.length, 1);
      assert.ok(viewerEl.querySelector('.db-erd-stage svg.mmd-svg'), 'ERD stage renders SVG');
      assert.ok(viewerEl.innerHTML.includes('selDbErdSchema'), 'Multi-schema selector renders');
      viewerEl.querySelector('#btnDbErdZoomIn').click();
      assert.equal(viewerEl.querySelector('#btnDbErdZoomReset').textContent, '115%');
      // Click table box highlights it and connected edges
      const stage = viewerEl.querySelector('#dbErdStage');
      assert.ok(stage.dataset.erdTheme === 'light' || stage.dataset.erdTheme === 'dark');
      const themeBtn = viewerEl.querySelector('#btnDbErdTheme');
      assert.ok(themeBtn, 'ERD toolbar renders single theme toggle icon button');
      const initialTheme = stage.dataset.erdTheme;
      themeBtn.click();
      assert.equal(stage.dataset.erdTheme, initialTheme === 'dark' ? 'light' : 'dark');
      themeBtn.click();
      assert.equal(stage.dataset.erdTheme, initialTheme);
      if (stage.dataset.erdTheme !== 'light') themeBtn.click();
      assert.equal(stage.dataset.erdTheme, 'light');
      const box = stage.querySelector('[data-erd-table="public.users"]');
      assert.ok(box);
      stage.onclick({ target: box });
      assert.ok(stage.querySelector('svg').classList.contains('has-focus'));
      assert.ok(box.classList.contains('is-focus'));
      // Toggle Infer FKs triggers reload with inferRelations='on' while keeping erdTheme
      viewerEl.querySelector('#btnDbErdInfer').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(erdCalls[1].inferRelations, 'on');
      assert.equal(viewerEl.querySelector('#dbErdStage').dataset.erdTheme, 'light');
      const sel = viewerEl.querySelector('#selDbErdSchema');
      sel.value = 'billing';
      sel.onchange();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(viewerEl.innerHTML.includes('No tables found in schema'), 'Empty schema shows friendly empty state instead of unsupported fallback');
    } finally {
      globalThis.document = prevDoc;
      globalThis.CSS = prevCss;
    }

    await mgr.closeAll();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
