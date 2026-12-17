import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import {
  DbConnectionStore,
  DbHistoryStore,
  DbManager,
  discoverWorkspaceConnections,
  loadSqliteModule,
  parseConnectionUri,
  splitMongoScript,
} from '../src/db.mjs';
import {
  buildMongoUri,
  inferSchema,
  isDestructiveMongoPlan,
  isReadOnlyMongoPlan,
  parseImportDocuments,
  parseMongoCommand,
  parseShellValue,
} from '../src/mongo.mjs';
import {
  analyzeSqlStatements,
  buildInsertStatements,
  buildSqlTemplate,
  formatSql,
  referencedTables,
  splitSqlWithRanges,
  statementAtOffset,
} from '../src/ui/db_sql_tools.mjs';
import { inlineShell, toShell } from '../src/ui/mongo_view.mjs';
import { createDbController } from '../src/ui/db_view.mjs';

const { DatabaseSync } = await loadSqliteModule();

test('mongosh parser: literals, BSON helpers, command chains, read-only and destructive detection', () => {
  const v = parseShellValue(
    `{ _id: ObjectId("64b7f0c2a1b2c3d4e5f60718"), name: /^ab/i, age: { $gte: -18, $lt: 6.5e1 }, 'a.b': "x\\"y", tags: ['a', "b",], at: ISODate("2024-01-02T03:04:05Z"), n: NumberLong("9007199254740993"), ok: true, nil: null }`,
  );
  assert.deepEqual(v._id, { $oid: '64b7f0c2a1b2c3d4e5f60718' });
  assert.deepEqual(v.name, { $regularExpression: { pattern: '^ab', options: 'i' } });
  assert.deepEqual(v.age, { $gte: -18, $lt: 65 });
  assert.equal(v['a.b'], 'x"y');
  assert.deepEqual(v.tags, ['a', 'b']);
  assert.deepEqual(v.at, { $date: '2024-01-02T03:04:05.000Z' });
  assert.deepEqual(v.n, { $numberLong: '9007199254740993' });
  assert.throws(() => parseShellValue('{ a: foo }'), /Unknown identifier/);
  assert.throws(() => parseShellValue('{ a: process.exit(1) }'), /not allowed/);
  assert.deepEqual(parseShellValue('', {}), {});

  const find = parseMongoCommand('db.users.find({ active: true }, { name: 1 }).sort({ age: -1 }).limit(5);');
  assert.equal(find.collection, 'users');
  assert.equal(find.method, 'find');
  assert.deepEqual(find.cursor.map((c) => c.name), ['sort', 'limit']);
  assert.equal(parseMongoCommand('db.getCollection("my.coll").aggregate([{ $match: {} }])').collection, 'my.coll');
  assert.equal(parseMongoCommand("db.getSiblingDB('shop').orders.countDocuments({})").db, 'shop');
  assert.equal(parseMongoCommand('db.system.profile.find()').collection, 'system.profile');
  assert.deepEqual(parseMongoCommand('show dbs'), { kind: 'show', what: 'dbs' });
  assert.deepEqual(parseMongoCommand('use shop;'), { kind: 'use', db: 'shop' });
  assert.throws(() => parseMongoCommand('users.find()'), /must start with "db\./);

  const delAll = parseMongoCommand('db.users.deleteMany({})');
  assert.equal(isReadOnlyMongoPlan(delAll), false);
  assert.equal(isDestructiveMongoPlan(delAll), true);
  assert.equal(isDestructiveMongoPlan(parseMongoCommand('db.users.deleteMany({ a: 1 })')), false);
  assert.equal(isReadOnlyMongoPlan(parseMongoCommand('db.a.aggregate([{ $out: "x" }])')), false);
  assert.equal(isReadOnlyMongoPlan(parseMongoCommand('db.a.find({}).limit(2)')), true);
  assert.equal(isReadOnlyMongoPlan(parseMongoCommand('db.runCommand({ ping: 1 })')), true);
  assert.equal(isReadOnlyMongoPlan(parseMongoCommand('db.runCommand({ drop: "x" })')), false);

  assert.deepEqual(splitMongoScript('use shop\ndb.orders.find({\n  a: 1\n})\n  .limit(2)\n// note\ndb.orders.countDocuments({}); db.x.drop()'), [
    'use shop',
    'db.orders.find({\n  a: 1\n})\n  .limit(2)',
    'db.orders.countDocuments({})',
    'db.x.drop()',
  ]);
  assert.deepEqual(parseImportDocuments('{"a":1}\n{"a":2}'), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(parseImportDocuments('[{ a: 1 }, { b: ObjectId("64b7f0c2a1b2c3d4e5f60718") }]')[1], { b: { $oid: '64b7f0c2a1b2c3d4e5f60718' } });

  const fields = inferSchema([{ a: 1, b: { c: 'x' } }, { a: 's', d: null }]);
  assert.deepEqual(fields.find((f) => f.path === 'a').types.sort(), ['int', 'string']);
  assert.equal(fields.find((f) => f.path === 'b.c').presence, 50);

  // Round trip: relaxed EJSON -> mongosh text -> EJSON
  const doc = { _id: { $oid: '64b7f0c2a1b2c3d4e5f60718' }, at: { $date: '2024-01-02T03:04:05.000Z' }, n: { $numberLong: '12' }, tags: ['a'], nested: { 'odd key': 1 } };
  assert.equal(inlineShell(doc._id), 'ObjectId("64b7f0c2a1b2c3d4e5f60718")');
  assert.deepEqual(parseShellValue(toShell(doc)), doc);
});

test('MongoDB URIs, .env discovery and saved connections', () => {
  const srv = parseConnectionUri('mongodb+srv://u:p%40ss@cluster0.abc.mongodb.net/app?retryWrites=true&w=majority');
  assert.equal(srv.driver, 'mongodb');
  assert.equal(srv.srv, true);
  assert.equal(srv.ssl, true);
  assert.equal(srv.password, 'p@ss');
  assert.equal(buildMongoUri(srv), 'mongodb+srv://u:p%40ss@cluster0.abc.mongodb.net/app?retryWrites=true&w=majority');
  const rs = parseConnectionUri('mongodb://h1:27017,h2:27018/x?replicaSet=rs0');
  assert.equal(rs.host, 'h1:27017,h2:27018');
  assert.equal(buildMongoUri(rs), 'mongodb://h1:27017,h2:27018/x?replicaSet=rs0');

  const ws = mkdtempSync(join(tmpdir(), 'sidekick-mongo-env-'));
  try {
    writeFileSync(join(ws, '.env'), 'MONGODB_URI=mongodb://app:secret@localhost:27017/shop?authSource=admin\nMONGO_HOST=10.0.0.5\nMONGO_DB=analytics\nMONGO_USER=ro\nMONGO_PASSWORD=pw\n');
    const found = discoverWorkspaceConnections([ws]).filter((c) => c.driver === 'mongodb');
    assert.equal(found.length, 2);
    assert.equal(found[0].database, 'shop');
    assert.equal(found[0].options, 'authSource=admin');
    assert.equal(found[1].host, '10.0.0.5');
    assert.equal(found[1].options, 'authSource=admin');

    const store = new DbConnectionStore(ws);
    const saved = store.saveConnection({ driver: 'mongodb', host: 'h1:27017,h2:27017', database: 'app', options: '?replicaSet=rs0', readOnly: true, envTag: 'production' });
    assert.equal(saved.port, 0);
    assert.equal(saved.options, 'replicaSet=rs0');
    assert.equal(saved.readOnly, true);
    assert.equal(saved.envTag, 'production');
    assert.equal(store.listSaved()[0].envTag, 'production');
    assert.throws(() => store.saveConnection({ driver: 'couch', host: 'x' }), /Driver must be/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('SQL helpers: statement at cursor, formatter, danger analysis, INSERT generation, templates', () => {
  const sql = "select a from t where x = 'a;b'; -- c\nupdate t set a=1;\n delete from z where id = 3";
  const parts = splitSqlWithRanges(sql);
  assert.equal(parts.length, 3);
  assert.equal(statementAtOffset(sql, sql.indexOf('update') + 2).text.endsWith('update t set a=1'), true);
  assert.match(formatSql('select a, b from users u left join p on p.u = u.id where a = 1 and b = 2'), /^SELECT a,\n {2}b\nFROM users u\nLEFT JOIN p ON p.u = u.id\nWHERE a = 1\n {2}AND b = 2;$/);
  assert.equal(formatSql('select a -- note\nfrom b'), 'SELECT a -- note\nFROM b;');
  const a = analyzeSqlStatements(parts.map((p) => p.text));
  assert.equal(a.writes, 2);
  assert.equal(a.dangers.length, 1);
  assert.match(a.dangers[0], /UPDATE without WHERE/);
  assert.equal(analyzeSqlStatements(['with x as (select 1) select * from x']).writes, 0);
  assert.equal(analyzeSqlStatements(['DROP TABLE a']).dangers.length, 1);
  assert.deepEqual(referencedTables('select * from public.users u join "Posts" as p on 1=1'), [
    { schema: 'public', table: 'users', alias: 'u' },
    { schema: null, table: 'Posts', alias: 'p' },
  ]);
  assert.equal(buildInsertStatements('mysql', '`t`', ['a', 'b'], [[1, "it's \\ x"]]), "INSERT INTO `t` (`a`, `b`) VALUES (1, 'it''s \\\\ x');");
  assert.equal(buildInsertStatements('postgres', '"t"', ['a'], [[null]]), 'INSERT INTO "t" ("a") VALUES (NULL);');
  const cols = [
    { name: 'id', isPk: true, autoIncrement: true },
    { name: 'email' },
  ];
  assert.equal(buildSqlTemplate('update', 'postgres', 'public', 'users', cols), 'UPDATE "public"."users"\nSET\n  "email" = $1\nWHERE "id" = $2;');
  assert.equal(buildSqlTemplate('insert', 'mysql', 'shop', 'users', cols), 'INSERT INTO `shop`.`users` (`email`)\nVALUES (?);');
  assert.equal(buildSqlTemplate('delete', 'sqlite', 'main', 'users', cols), 'DELETE FROM "users"\nWHERE "id" = ?;');
});

test('DbManager SQL extras on SQLite: structure, table actions, staged edits, scripts, read-only lock, history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-db-plus-'));
  const file = join(dir, 'app.sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, title TEXT);
    CREATE INDEX idx_posts_user ON posts(user_id);
    CREATE VIEW v_users AS SELECT id, email FROM users;
    INSERT INTO users (email, name) VALUES ('a@x', 'A'), ('b@x', 'B');
    INSERT INTO posts (user_id, title) VALUES (1, 'hello');`);
  raw.close();
  const store = new DbConnectionStore(dir);
  const mgr = new DbManager(store);
  try {
    const { id } = store.saveConnection({ driver: 'sqlite', filePath: file, label: 'app' });
    const usersSt = await mgr.getTableStructure(id, { table: 'users' });
    assert.ok(usersSt.indexes.some((i) => i.primary && i.columns.includes('id')));
    assert.ok(usersSt.indexes.some((i) => i.unique && i.columns.includes('email')));
    assert.equal(usersSt.referencedBy[0].table, 'posts');
    assert.match(usersSt.ddl, /CREATE TABLE users/);
    const postsSt = await mgr.getTableStructure(id, { table: 'posts' });
    assert.equal(postsSt.foreignKeys[0].refTable, 'users');
    assert.equal(postsSt.foreignKeys[0].onDelete, 'CASCADE');
    assert.match(postsSt.ddl, /CREATE INDEX idx_posts_user/);

    assert.equal((await mgr.tableAction(id, { op: 'count', table: 'users' })).count, 2);

    const applied = await mgr.applyChanges(id, {
      table: 'users',
      changes: [
        { pkFilter: { id: 1 }, values: { name: 'AA' } },
        { pkFilter: { id: 2 }, values: { name: 'BB' } },
      ],
    });
    assert.equal(applied.affected, 2);
    // Second change violates UNIQUE: the whole batch must roll back
    await assert.rejects(
      mgr.applyChanges(id, { table: 'users', changes: [{ pkFilter: { id: 1 }, values: { name: 'ZZ' } }, { pkFilter: { id: 2 }, values: { email: 'a@x' } }] }),
      /UNIQUE/,
    );
    assert.deepEqual((await mgr.runQuery(id, { sql: 'SELECT name FROM users ORDER BY id' })).rows, [['AA'], ['BB']]);

    const script = await mgr.runScript(id, { sql: "SELECT 1 AS a; UPDATE users SET name = 'q' WHERE id = 99; SELECT * FROM nope; SELECT 2" });
    assert.equal(script.statements, 4);
    assert.equal(script.results.length, 3);
    assert.equal(script.results[1].rowCount, 0);
    assert.match(script.results[2].error, /no such table/);

    store.setPrefs(id, { readOnly: true, envTag: 'production' });
    const listed = mgr.listConnections([]).connections.find((c) => c.id === id);
    assert.equal(listed.readOnly, true);
    assert.equal(listed.envTag, 'production');
    await assert.rejects(mgr.runQuery(id, { sql: 'DELETE FROM users' }), /read-only/);
    await assert.rejects(mgr.tableAction(id, { op: 'drop', table: 'posts' }), /read-only/);
    await assert.rejects(mgr.updateRow(id, { table: 'users', values: { name: 'x' }, pkFilter: { id: 1 } }), /read-only/);
    assert.equal((await mgr.runQuery(id, { sql: 'SELECT COUNT(*) FROM users' })).rows[0][0], 2);
    store.setPrefs(id, { readOnly: false, envTag: '' });

    assert.equal((await mgr.tableAction(id, { op: 'truncate', table: 'posts' })).sql, 'DELETE FROM "posts"');
    await mgr.tableAction(id, { op: 'drop', table: 'v_users', kind: 'view' });
    assert.ok(!(await mgr.listTables(id)).tables.some((t) => t.name === 'v_users'));

    const h = new DbHistoryStore(dir);
    h.add(id, { sql: 'SELECT 1', ok: true, durationMs: 3 });
    h.add(id, { sql: 'SELECT 2', ok: false, error: 'boom' });
    h.add(id, { sql: 'SELECT 1', ok: true });
    assert.deepEqual(h.list(id).history.map((x) => x.sql), ['SELECT 1', 'SELECT 2']);
    const saved = h.saveQuery({ name: 'all users', sql: 'SELECT * FROM users', connId: id });
    assert.equal(saved.saved[0].name, 'all users');
    assert.equal(new DbHistoryStore(dir).list(id).saved.length, 1);
    assert.equal(h.deleteQuery(saved.saved[0].id, id).saved.length, 0);
  } finally {
    await mgr.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

function withDom(fn) {
  const dom = new JSDOM('<!doctype html><html><body><div id="side"></div><div id="viewer"></div></body></html>');
  const prev = { document: globalThis.document, CSS: globalThis.CSS };
  globalThis.document = dom.window.document;
  globalThis.CSS = { escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
  return Promise.resolve(fn(dom.window.document)).finally(() => {
    globalThis.document = prev.document;
    globalThis.CSS = prev.CSS;
  });
}

function makeCtrl(callTool, extra = {}) {
  const views = { viewer: null, side: null };
  let ctrl;
  const toasts = [];
  ctrl = createDbController({
    callTool,
    ICONS: { chevronDown: 'v', chevronRight: '>', refresh: 'r' },
    getWorkspaces: () => [],
    showToast: (m, kind) => toasts.push([m, kind]),
    openDbTableTabInWorkbench: extra.openTable || (() => null),
    openDbQueryTabInWorkbench: extra.openQuery || (() => null),
    closeDbTabsForConnection: () => {},
    rerenderSidebar: () => views.side && ctrl.renderDbSidebarBody(views.side),
    rerenderViewer: () => views.viewer && views.viewer(),
  });
  return { ctrl, views, toasts };
}

test('UI: SQL table staged edits, structure view and destructive-query confirmation', async () => {
  await withDom(async (doc) => {
    const viewerEl = doc.getElementById('viewer');
    const calls = [];
    const conn = { id: 'c1', label: 'app', driver: 'postgres', source: 'saved', host: 'localhost', port: 5432, database: 'app', envTag: 'production' };
    const preview = {
      driver: 'postgres',
      columns: ['id', 'name'],
      schemaColumns: [
        { name: 'id', type: 'integer', isPk: true, nullable: false },
        { name: 'name', type: 'text', nullable: true },
      ],
      rows: [
        [1, 'Ada'],
        [2, 'Linus'],
      ],
      rowCount: 2,
      totalCount: 2,
    };
    const { ctrl, views } = makeCtrl(async (_n, args) => {
      calls.push(args);
      if (args.action === 'list_connections') return { connections: [conn] };
      if (args.action === 'preview_table') return preview;
      if (args.action === 'apply_changes') return { affected: 1, rows: [] };
      if (args.action === 'table_structure') {
        return { indexes: [{ name: 'users_pkey', columns: ['id'], unique: true, primary: true, method: 'btree' }], foreignKeys: [], referencedBy: [], constraints: [], ddl: 'CREATE TABLE "public"."users" (...);', kind: 'table' };
      }
      if (args.action === 'run_query') return { columns: [], rows: [], rowCount: 3, command: 'DELETE', durationMs: 1 };
      return {};
    });
    await ctrl.refresh({ silent: true });
    const tab = { key: 'db-table:c1:public:users', db: { connId: 'c1', driver: 'postgres', schema: 'public', table: 'users', limit: 100, offset: 0, viewMode: 'data', data: preview } };
    views.viewer = () => ctrl.renderDbTableTabBody(tab, viewerEl);
    views.viewer();

    // Edit a cell -> staged, not saved
    tab.db.selectedCell = { row: 0, col: 1 };
    views.viewer();
    viewerEl.querySelector('#btnDbEditCell').click();
    const inp = viewerEl.querySelector('#dbInlineCellInput');
    inp.value = 'Grace';
    inp.oninput();
    inp.onkeydown({ key: 'Enter', preventDefault() {} });
    assert.ok(!calls.some((c) => c.action === 'update_cell'));
    assert.equal(tab.db.pending.size, 1);
    assert.ok(viewerEl.innerHTML.includes('1 pending change'));
    assert.ok(viewerEl.querySelector('td.is-dirty').textContent.includes('Grace'));
    assert.equal(preview.rows[0][1], 'Ada'); // original kept for the WHERE clause

    // Paging is blocked while changes are pending
    await ctrl.loadTableTabData(tab);
    assert.ok(!calls.some((c) => c.action === 'preview_table'));

    viewerEl.querySelector('#btnDbCommit').click();
    await new Promise((r) => setTimeout(r, 10));
    const applied = calls.find((c) => c.action === 'apply_changes');
    assert.deepEqual(applied.changes, [{ pkFilter: { id: 1 }, values: { name: 'Grace' } }]);

    // Structure view loads indexes + DDL
    tab.db.viewMode = 'schema';
    views.viewer();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(viewerEl.innerHTML.includes('Indexes'));
    viewerEl.querySelector('[data-db-struct-tab="ddl"]').click();
    assert.ok(viewerEl.innerHTML.includes('CREATE TABLE'));

    // Query tab: DELETE without WHERE asks first (production connection too)
    const qTab = { key: 'db-query:c1:1', dbQuery: { connId: 'c1', driver: 'postgres', sql: 'DELETE FROM users', limit: 100 } };
    views.viewer = () => ctrl.renderDbQueryTabBody(qTab, viewerEl);
    views.viewer();
    assert.ok(viewerEl.querySelector('#dbSqlInput')); // textarea fallback without the Monaco payload
    viewerEl.querySelector('#btnDbRunSql').click();
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(!calls.some((c) => c.action === 'run_query'));
    assert.ok(viewerEl.innerHTML.includes('without WHERE'));
    viewerEl.querySelector('#btnDbConfirmRun').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.filter((c) => c.action === 'run_query').length, 1);
    assert.equal(calls.find((c) => c.action === 'run_query').sql, 'DELETE FROM users');
  });
});

test('UI: SQL Query tool supports selecting and deleting rows on editable single-table SELECT', async () => {
  await withDom(async (doc) => {
    const viewerEl = doc.getElementById('viewer');
    const calls = [];
    const conn = { id: 'c1', label: 'app', driver: 'postgres', source: 'saved', host: 'localhost', port: 5432, database: 'app' };
    const { ctrl, views } = makeCtrl(async (_n, args) => {
      calls.push(args);
      if (args.action === 'list_connections') return { connections: [conn] };
      if (args.action === 'run_query') {
        return {
          command: 'SELECT',
          columns: ['user_id', 'nama'],
          rows: [
            [1300245, 'IIS'],
            [1300246, 'IIS 2'],
          ],
          rowCount: 2,
          durationMs: 5,
        };
      }
      if (args.action === 'table_schema') {
        return {
          columns: [
            { name: 'user_id', type: 'integer', isPk: true, nullable: false },
            { name: 'nama', type: 'text', nullable: true },
          ],
        };
      }
      if (args.action === 'delete_rows') {
        return { affected: args.pkFilters.length, table: args.table };
      }
      return {};
    });
    await ctrl.refresh({ silent: true });
    const qTab = {
      key: 'db-query:c1:2',
      dbQuery: { connId: 'c1', driver: 'postgres', sql: 'SELECT user_id, nama FROM public."user"', limit: 100 },
    };
    views.viewer = () => ctrl.renderDbQueryTabBody(qTab, viewerEl);
    views.viewer();
    viewerEl.querySelector('#btnDbRunSql').click();
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(viewerEl.querySelector('[data-row-select="0"]'));
    assert.equal(viewerEl.querySelector('#btnDbQueryDeleteRows').disabled, true);

    // Select row #2 via row number header and click Delete toolbar button
    viewerEl.querySelector('[data-row-select="1"]').click();
    assert.equal(viewerEl.querySelector('#btnDbQueryDeleteRows').disabled, false);
    viewerEl.querySelector('#btnDbQueryDeleteRows').click();
    assert.ok(viewerEl.innerHTML.includes('Delete 1 row from'));

    viewerEl.querySelector('#btnDbConfirmDelete').click();
    await new Promise((r) => setTimeout(r, 20));

    const del = calls.find((c) => c.action === 'delete_rows');
    assert.equal(del.schema, 'public');
    assert.equal(del.table, 'user');
    assert.deepEqual(del.pkFilters, [{ user_id: 1300246 }]);
    assert.equal(qTab.dbQuery.result.rows.length, 1);
    assert.equal(qTab.dbQuery.result.rows[0][0], 1300245);
  });
});

test('UI: MongoDB sidebar tree, collection documents (list/table/JSON), editor and shell', async () => {
  await withDom(async (doc) => {
    const sideEl = doc.getElementById('side');
    const viewerEl = doc.getElementById('viewer');
    const calls = [];
    const conn = { id: 'm1', label: 'mongo', driver: 'mongodb', source: 'saved', host: 'localhost', port: 27017, database: 'shop' };
    const docs = [
      { _id: { $oid: '64b7f0c2a1b2c3d4e5f60718' }, item: 'pen', qty: 5, at: { $date: '2024-01-01T00:00:00.000Z' }, tags: ['a', 'b'], meta: { color: 'red' } },
      { _id: { $oid: '64b7f0c2a1b2c3d4e5f60719' }, item: 'ink', qty: 2 },
    ];
    let tab;
    const { ctrl, views } = makeCtrl(
      async (_n, args) => {
        calls.push(args);
        if (args.action === 'list_connections') return { connections: [conn] };
        if (args.action === 'list_tables') {
          return {
            driver: 'mongodb',
            databases: [{ name: 'shop', sizeOnDisk: 8192, loaded: true, collections: 2 }],
            tables: [
              { schema: 'shop', name: 'orders', type: 'collection', approxRows: 2 },
              { schema: 'shop', name: 'v_orders', type: 'view', approxRows: null },
            ],
          };
        }
        if (args.action === 'preview_table') return { driver: 'mongodb', docs, columns: ['_id', 'item', 'qty', 'at', 'tags', 'meta'], totalCount: 2, countExact: false, rowCount: 2 };
        if (args.action === 'mongo_action') return { affected: 1, op: args.mongoOp };
        if (args.action === 'run_query') return { driver: 'mongodb', command: 'orders.find', docs, columns: ['_id', 'item'], durationMs: 2 };
        return {};
      },
      {
        openTable: (c, t) => {
          tab = { key: `db-table:${c.id}:${t.schema}:${t.name}`, db: { connId: c.id, driver: c.driver, schema: t.schema, table: t.name, limit: 100, offset: 0, viewMode: 'data', data: null } };
          return tab;
        },
      },
    );
    views.side = sideEl;
    await ctrl.refresh({ silent: true });
    ctrl.renderDbSidebarBody(sideEl);
    sideEl.querySelector('[data-db-toggle]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(sideEl.querySelector('[data-mongo-db="shop"]'));
    assert.ok(sideEl.innerHTML.includes('orders'));
    assert.ok(sideEl.innerHTML.includes('VIEW'));

    sideEl.querySelector('[data-db-open-table][data-db-table="orders"]').click();
    await new Promise((r) => setTimeout(r, 10));
    const pv = calls.find((c) => c.action === 'preview_table');
    assert.equal(pv.schema, 'shop');
    assert.equal(pv.table, 'orders');
    views.viewer = () => ctrl.renderDbTableTabBody(tab, viewerEl);
    views.viewer();
    assert.ok(viewerEl.textContent.includes('ObjectId("64b7f0c2a1b2c3d4e5f60718")'));
    assert.ok(viewerEl.innerHTML.includes('Array'));
    assert.ok(viewerEl.innerHTML.includes('Aggregations'));

    // Filter + Find
    const f = viewerEl.querySelector('#mgQFilter');
    f.value = '{ qty: { $gt: 1 } }';
    viewerEl.querySelector('#mgQueryForm').onsubmit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.filter((c) => c.action === 'preview_table').pop().query, '{ qty: { $gt: 1 } }');

    // Table and JSON views
    viewerEl.querySelector('[data-mg-view="table"]').click();
    assert.ok(viewerEl.querySelector('table.db-grid'));
    viewerEl.querySelector('[data-mg-view="json"]').click();
    assert.ok(viewerEl.querySelector('pre.mg-json').textContent.includes('ISODate("2024-01-01T00:00:00.000Z")'));

    // Edit document -> replace by _id
    viewerEl.querySelector('[data-mg-edit="0"]').click();
    const ta = viewerEl.querySelector('#mgDocEditor');
    assert.ok(ta.value.includes('item: "pen"'));
    ta.value = ta.value.replace('"pen"', '"pencil"');
    ta.oninput();
    viewerEl.querySelector('#btnMgEdSave').click();
    await new Promise((r) => setTimeout(r, 10));
    const rep = calls.find((c) => c.mongoOp === 'replace');
    assert.deepEqual(rep.docId, { $oid: '64b7f0c2a1b2c3d4e5f60718' });
    assert.ok(rep.doc.includes('"pencil"'));

    // Delete asks first
    viewerEl.querySelector('[data-mg-view="list"]').click();
    viewerEl.querySelector('[data-mg-del="1"]').click();
    assert.ok(viewerEl.innerHTML.includes('Delete 1 document'));
    viewerEl.querySelector('#btnMgConfirmDel').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls.find((c) => c.mongoOp === 'delete').ids, [{ $oid: '64b7f0c2a1b2c3d4e5f60719' }]);

    // Shell tab: deleteMany({}) asks before running
    const qTab = { key: 'db-query:m1:1', dbQuery: { connId: 'm1', driver: 'mongodb', sql: 'db.orders.deleteMany({})', limit: 50 } };
    views.viewer = () => ctrl.renderDbQueryTabBody(qTab, viewerEl);
    views.viewer();
    assert.ok(viewerEl.querySelector('#selMgShellDb'));
    viewerEl.querySelector('#btnDbRunSql').click();
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(!calls.some((c) => c.action === 'run_query'));
    assert.ok(viewerEl.innerHTML.includes('every document'));
    viewerEl.querySelector('#btnDbCancelRun').click();
    qTab.dbQuery.sql = 'db.orders.find({})';
    views.viewer();
    viewerEl.querySelector('#btnDbRunSql').click();
    await new Promise((r) => setTimeout(r, 10));
    const rq = calls.find((c) => c.action === 'run_query');
    assert.equal(rq.mongoDb, 'shop');
    assert.ok(viewerEl.innerHTML.includes('2 document(s)'));
  });
});

test('UI: Redis server info tab and DB switcher', async () => {
  await withDom(async (doc) => {
    const viewerEl = doc.getElementById('viewer');
    const conn = { id: 'r1', label: 'cache', driver: 'redis', source: 'saved', host: 'localhost', port: 6379, database: '0' };
    const info = {
      currentDb: '0',
      info: '# Server\r\nredis_version:7.2.4\r\nuptime_in_seconds:3700\r\n# Memory\r\nused_memory_human:1.2M\r\n# Stats\r\nkeyspace_hits:90\r\nkeyspace_misses:10\r\ninstantaneous_ops_per_sec:5\r\n',
      keyspace: [
        { db: '0', keys: 4, expires: 1, avgTtl: 0 },
        { db: '3', keys: 10, expires: 0, avgTtl: 0 },
      ],
      databases: 16,
      slowlog: [],
      clients: 2,
    };
    const calls = [];
    const { ctrl, views } = makeCtrl(async (_n, args) => {
      calls.push(args);
      if (args.action === 'list_connections') return { connections: [conn] };
      if (args.action === 'redis_info') return info;
      if (args.action === 'redis_select_db') return { database: args.db };
      if (args.action === 'list_tables') return { tables: [], totalKeys: 10, dbIndex: '3' };
      return {};
    });
    await ctrl.refresh({ silent: true });
    const tab = { key: 'db-query:r1:9', dbQuery: { connId: 'r1', connLabel: 'cache', driver: 'redis', mode: 'info', limit: 100 } };
    views.viewer = () => ctrl.renderDbQueryTabBody(tab, viewerEl);
    views.viewer();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(viewerEl.innerHTML.includes('90.0%'));
    assert.ok(viewerEl.innerHTML.includes('1.2M'));
    assert.ok(viewerEl.innerHTML.includes('db3'));
    viewerEl.querySelector('[data-redis-use-db="3"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.find((c) => c.action === 'redis_select_db').db, '3');
  });
});

test('UI: Redis monitor pins the clicked command, pauses the list, and keeps detail after the buffer drops it', async () => {
  await withDom(async (doc) => {
    const viewerEl = doc.getElementById('viewer');
    const conn = { id: 'r1', label: 'cache', driver: 'redis', source: 'saved', host: 'localhost', port: 6379, database: '0' };
    let handler = (args) => (args.action === 'list_connections' ? { connections: [conn] } : {});
    const { ctrl, views } = makeCtrl(async (_n, args) => handler(args));
    ctrl.__setCall = (fn) => { handler = fn; };
    await ctrl.refresh({ silent: true });
    const tab = { key: 'db-query:r1:7', dbQuery: { connId: 'r1', connLabel: 'cache', driver: 'redis', mode: 'monitor', limit: 100 } };
    views.viewer = () => ctrl.renderDbQueryTabBody(tab, viewerEl);
    views.viewer();
    const m = tab.dbQuery.monitor;
    const raw = '"RPOPLPUSH" "asyncq:{app:queue:low}:pending" "asyncq:{app:queue:low}:active"';
    const mk = (seq) => ({ seq, db: '5', timeStr: '08:39:38.234', client: 'lua', cmd: 'RPOPLPUSH', args: ['a', 'b'], raw: seq === 1 ? raw : `raw ${seq}` });
    m.events = [mk(1), mk(2)];
    views.viewer();

    viewerEl.querySelector('tr[data-mon-seq="1"]').dispatchEvent(new doc.defaultView.MouseEvent('click', { bubbles: true }));
    assert.equal(m.paused, true, 'selecting a row freezes the list');
    assert.ok(viewerEl.querySelector('.db-cell-inspector'));

    // The live buffer evicts the event: the pinned detail must stay
    m.events = [mk(3)];
    views.viewer();
    assert.ok(viewerEl.querySelector('.db-cell-inspector').textContent.includes('RPOPLPUSH'));

    viewerEl.querySelector('#btnDbMonToggleFull').click();
    assert.ok(viewerEl.querySelector('.db-mon-full').textContent.includes('asyncq:{app:queue:low}:active'));

    // Paused + live poll: the new event is counted but the rows stay put until Resume
    m.frozenSeq = 3;
    let polls = 0;
    ctrl.__setCall((args) => {
      if (args.action === 'redis_monitor_start') return { sessionId: 's1', status: 'running', cursor: 3 };
      if (args.action === 'redis_monitor_poll') return polls++ ? { events: [], cursor: 4, status: 'running' } : { events: [mk(4)], cursor: 4, status: 'running' };
      return {};
    });
    viewerEl.querySelector('#btnDbMonStart').click();
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(!viewerEl.querySelector('#dbMonitorRows').innerHTML.includes('data-mon-seq="4"'), 'rows must not move while paused');
    assert.ok(viewerEl.querySelector('#dbMonitorMeta').textContent.includes('1 new while paused'));
    viewerEl.querySelector('#btnDbMonStop').click();
    await new Promise((r) => setTimeout(r, 20));

    viewerEl.querySelector('#btnDbMonPause').click();
    assert.equal(m.paused, false);
    assert.ok(viewerEl.querySelector('.db-cell-inspector'), 'Resume keeps the pinned detail');

    viewerEl.querySelector('#btnDbMonCloseSel').click();
    assert.equal(viewerEl.querySelector('.db-cell-inspector'), null);
  });
});

test('DbManager PostgreSQL multi-database discovery, routing, and disconnect cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-pg-multidb-'));
  const store = new DbConnectionStore(dir);
  const mgr = new DbManager(store);
  const opened = [];
  const ended = [];
  const queries = [];

  mgr._openPgClient = async (conn) => {
    const db = conn.database || 'postgres';
    opened.push(db);
    return {
      on() {},
      async end() {
        ended.push(db);
      },
      async query(sqlOrObj, params) {
        const sql = typeof sqlOrObj === 'string' ? sqlOrObj : sqlOrObj.text;
        queries.push({ db, sql, params });
        if (/FROM pg_catalog\.pg_database/i.test(sql)) {
          return {
            rows: [
              { name: 'postgres', can_connect: true },
              { name: 'app_db', can_connect: true },
              { name: 'locked_db', can_connect: false },
            ],
          };
        }
        if (/FROM information_schema\.tables/i.test(sql)) {
          return {
            rows:
              db === 'app_db'
                ? [{ schema: 'public', name: 'orders', type: 'BASE TABLE', approx_rows: 12 }]
                : [{ schema: 'public', name: 'pg_settings_mirror', type: 'BASE TABLE', approx_rows: 1 }],
          };
        }
        if (/FROM information_schema\.columns/i.test(sql)) {
          return {
            rows: [{ name: 'id', type: 'integer', udt: 'int4', max_len: null, nullable: false, default_val: null, is_identity: true, is_generated: false, is_pk: true }],
          };
        }
        if (/SELECT COUNT\(\*\)/i.test(sql)) {
          return { rows: [{ cnt: 1 }] };
        }
        if (/SELECT \* FROM "public"\."orders"/i.test(sql)) {
          return { fields: [{ name: 'id' }], rows: [{ id: db === 'app_db' ? 42 : 1 }] };
        }
        if (/^UPDATE/i.test(sql)) {
          return { rowCount: 1, rows: [{ id: 42 }] };
        }
        if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) return { rows: [] };
        return { command: 'SELECT', fields: [{ name: 'db' }], rows: [[db]], rowCount: 1 };
      },
    };
  };

  try {
    const { id } = store.saveConnection({ driver: 'postgres', host: '127.0.0.1', port: 5432, database: 'postgres', username: 'postgres', label: 'pg-main' });

    const initial = await mgr.listTables(id);
    assert.deepEqual(opened, ['postgres']);
    assert.equal(initial.defaultDatabase, 'postgres');
    assert.deepEqual(
      initial.databases.map((d) => [d.name, d.loaded, d.canConnect]),
      [
        ['postgres', true, true],
        ['app_db', false, true],
        ['locked_db', false, false],
      ],
    );
    assert.equal(initial.tables[0].database, 'postgres');

    // Expanding another DB opens a dedicated client for that DB without dropping default
    const appTables = await mgr.listTables(id, [], { database: 'app_db' });
    assert.deepEqual(opened, ['postgres', 'app_db']);
    assert.equal(appTables.database, 'app_db');
    assert.equal(appTables.tables[0].name, 'orders');
    assert.equal(appTables.tables[0].database, 'app_db');

    // Preview, read-only query, normal query, and update route to target database
    const pv = await mgr.previewTable(id, { database: 'app_db', schema: 'public', table: 'orders' });
    assert.equal(pv.database, 'app_db');
    assert.equal(pv.rows[0][0], 42);

    const qr = await mgr.runQuery(id, { database: 'app_db', sql: 'SELECT current_database()' });
    assert.equal(qr.database, 'app_db');
    assert.equal(qr.rows[0][0], 'app_db');

    const ro = await mgr.runQuery(id, { database: 'app_db', sql: 'SELECT current_database()', readOnly: true });
    assert.equal(ro.database, 'app_db');
    assert.equal(ro.rows[0][0], 'app_db');

    await mgr.updateCell(id, { database: 'app_db', schema: 'public', table: 'orders', column: 'id', value: 42, pkFilter: { id: 42 } });
    assert.ok(queries.some((q) => q.db === 'app_db' && /^UPDATE/.test(q.sql)));

    // Only disconnect closes all cached DB clients for this connection
    assert.equal(mgr.listConnections().connections.find((c) => c.id === id).connected, true);
    await mgr.disconnect(id);
    assert.deepEqual(ended.sort(), ['app_db', 'app_db', 'postgres']); // 1 from readOnly + 2 cached
    assert.equal(mgr.listConnections().connections.find((c) => c.id === id).connected, false);
  } finally {
    await mgr.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UI: PostgreSQL multi-database sidebar lazy-loads DBs and Query Runner switches target DB', async () => {
  await withDom(async (doc) => {
    const sideEl = doc.getElementById('side');
    const viewerEl = doc.getElementById('viewer');
    const calls = [];
    const conn = { id: 'pg1', label: 'local-pg', driver: 'postgres', source: 'saved', host: 'localhost', port: 5432, database: 'postgres' };
    let tab;
    let qTab;
    const { ctrl, views } = makeCtrl(
      async (_n, args) => {
        calls.push(args);
        if (args.action === 'list_connections') return { connections: [conn] };
        if (args.action === 'list_tables') {
          if (args.database === 'analytics') {
            return {
              driver: 'postgres',
              database: 'analytics',
              tables: [{ database: 'analytics', schema: 'public', name: 'events', type: 'table', approxRows: 100 }],
            };
          }
          return {
            driver: 'postgres',
            defaultDatabase: 'postgres',
            databases: [
              { name: 'postgres', canConnect: true, loaded: true },
              { name: 'analytics', canConnect: true, loaded: false },
            ],
            tables: [{ database: 'postgres', schema: 'public', name: 'pg_meta', type: 'table', approxRows: 3 }],
          };
        }
        if (args.action === 'preview_table') {
          return {
            driver: 'postgres',
            database: args.database,
            schema: args.schema,
            table: args.table,
            columns: ['id'],
            schemaColumns: [{ name: 'id', type: 'integer', isPk: true }],
            rows: [[1]],
            rowCount: 1,
            totalCount: 1,
          };
        }
        if (args.action === 'run_query') {
          return { driver: 'postgres', database: args.database, command: 'SELECT', columns: ['db'], rows: [[args.database]], rowCount: 1, durationMs: 2 };
        }
        if (args.action === 'table_schema') {
          return { columns: [{ name: 'id', type: 'integer', isPk: true }] };
        }
        return {};
      },
      {
        openTable: (c, t) => {
          tab = {
            key: `db-table:${c.id}:${t.database || ''}:${t.schema}:${t.name}`,
            db: { connId: c.id, driver: c.driver, database: t.database || '', schema: t.schema, table: t.name, limit: 100, offset: 0, viewMode: 'data', data: null },
          };
          return tab;
        },
        openQuery: (c, sql, opts) => {
          qTab = { key: 'db-query:pg1:1', dbQuery: { connId: c.id, driver: c.driver, database: opts?.database || c.database || 'postgres', sql, limit: 100 } };
          return qTab;
        },
      },
    );
    views.side = sideEl;
    await ctrl.refresh({ silent: true });
    ctrl.renderDbSidebarBody(sideEl);
    sideEl.querySelector('[data-db-toggle="pg1"]').click();
    await new Promise((r) => setTimeout(r, 15));

    // Default DB expanded; analytics not yet loaded
    assert.ok(sideEl.querySelector('[data-pg-db="postgres"]'));
    assert.ok(sideEl.querySelector('[data-pg-db="analytics"]'));
    assert.ok(sideEl.innerHTML.includes('pg_meta'));
    assert.ok(!sideEl.innerHTML.includes('events'));

    // Click analytics to lazy-load its tables
    sideEl.querySelector('[data-pg-db-toggle="pg1"][data-pg-dbname="analytics"]').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(calls.some((c) => c.action === 'list_tables' && c.database === 'analytics'));
    assert.ok(sideEl.innerHTML.includes('events'));

    // Open table in analytics -> preview_table receives database: 'analytics'
    sideEl.querySelector('[data-db-open-table="pg1"][data-db-database="analytics"][data-db-table="events"]').click();
    await new Promise((r) => setTimeout(r, 15));
    const pv = calls.find((c) => c.action === 'preview_table');
    assert.equal(pv.database, 'analytics');
    assert.equal(pv.table, 'events');

    // Open SQL Query for analytics and switch DB via dropdown
    sideEl.querySelector('[data-pg-sql="pg1"][data-pg-dbname="analytics"]').click();
    views.viewer = () => ctrl.renderDbQueryTabBody(qTab, viewerEl);
    views.viewer();
    const sel = viewerEl.querySelector('#selDbQueryDb');
    assert.ok(sel);
    assert.equal(sel.value, 'analytics');
    sel.value = 'postgres';
    sel.onchange({ target: sel });
    qTab.dbQuery.sql = 'SELECT current_database()';
    views.viewer();
    viewerEl.querySelector('#btnDbRunSql').click();
    await new Promise((r) => setTimeout(r, 15));
    const rq = calls.find((c) => c.action === 'run_query');
    assert.equal(rq.database, 'postgres');
  });
});

test('UI: Interactive ERD supports column anchors, 1-hop isolation, keys-only, search, and inspector', async () => {
  await withDom(async (doc) => {
    const viewerEl = doc.getElementById('viewer');
    const conn = { id: 'c1', label: 'acme', driver: 'postgres', source: 'saved', host: 'localhost', port: 5432, database: 'acme' };
    const erdPayload = {
      connId: 'c1',
      driver: 'postgres',
      database: 'acme',
      schema: '',
      schemas: ['public'],
      totalTables: 4,
      tableCount: 4,
      relationCount: 2,
      explicitRelationCount: 1,
      inferredRelationCount: 1,
      truncated: false,
      tables: [
        { schema: 'public', name: 'customers', approxRows: 3400, columns: [{ name: 'id', type: 'bigint', pk: true }, { name: 'email', type: 'text', pk: false }] },
        { schema: 'public', name: 'orders', approxRows: 5120, columns: [{ name: 'id', type: 'bigint', pk: true }, { name: 'customer_id', type: 'bigint', pk: false }, { name: 'coupon_id', type: 'uuid', pk: false }] },
        { schema: 'public', name: 'coupons', approxRows: 64, columns: [{ name: 'id', type: 'uuid', pk: true }, { name: 'code', type: 'varchar', pk: false }] },
        { schema: 'public', name: 'audit_logs', approxRows: 14200, columns: [{ name: 'id', type: 'bigint', pk: true }] },
      ],
      relations: [
        { fromSchema: 'public', from: 'orders', toSchema: 'public', to: 'customers', fromColumns: ['customer_id'], toColumns: ['id'], toColumn: 'id', label: 'customer_id', inferred: false },
        { fromSchema: 'public', from: 'orders', toSchema: 'public', to: 'coupons', fromColumns: ['coupon_id'], toColumns: ['id'], toColumn: 'id', label: 'coupon_id', inferred: true },
      ],
      mermaid: 'erDiagram',
      durationMs: 4,
    };
    const openedTables = [];
    const { ctrl, views } = makeCtrl(
      async (_n, args) => {
        if (args.action === 'list_connections') return { connections: [conn] };
        if (args.action === 'schema_diagram') return erdPayload;
        return {};
      },
      {
        openTable: (c, t) => {
          openedTables.push(t);
          return { key: `db-table:${c.id}:${t.name}`, db: { connId: c.id, table: t.name } };
        },
      },
    );
    await ctrl.refresh({ silent: true });
    const erdTab = { key: 'db-query:c1:erd', dbQuery: { connId: 'c1', connLabel: 'acme', driver: 'postgres', mode: 'erd', database: 'acme' } };
    views.viewer = () => ctrl.renderDbQueryTabBody(erdTab, viewerEl);
    views.viewer();
    await new Promise((r) => setTimeout(r, 20));

    const stage = viewerEl.querySelector('#dbErdStage');
    assert.ok(stage.querySelectorAll('.db-erd-node[data-erd-table]').length === 4);
    assert.ok(stage.querySelector('.erd-edge[data-erd-from-col="customer_id"][data-erd-to-col="id"]'));
    assert.ok(stage.querySelector('.erd-edge.is-inferred[data-erd-from-col="coupon_id"]'));

    // Click orders card -> highlights neighborhood and opens Right Inspector + contextual bar
    const ordersNode = stage.querySelector('.db-erd-node[data-erd-table="orders"]');
    stage.onclick({ target: ordersNode });
    assert.ok(stage.classList.contains('has-focus'));
    assert.ok(ordersNode.classList.contains('is-focus'));
    const insp = viewerEl.querySelector('#dbErdInspector');
    assert.equal(insp.hidden, false);
    assert.ok(insp.textContent.includes('customer_id → customers.id'));
    assert.equal(viewerEl.querySelector('#dbErdCtxBar').hidden, false);

    // Focus 1-Hop hides isolated audit_logs card
    viewerEl.querySelector('#btnDbErdFocus1Hop').click();
    assert.equal(viewerEl.querySelectorAll('#dbErdStage .db-erd-node').length, 3);
    assert.equal(viewerEl.querySelector('#dbErdStage .db-erd-node[data-erd-table="audit_logs"]'), null);

    // Keys Only mode keeps only PK/FK columns
    viewerEl.querySelector('#btnDbErdColsMode').click();
    const customersCols = [...viewerEl.querySelectorAll('#dbErdStage .db-erd-node[data-erd-table="customers"] .db-erd-col-row')];
    assert.equal(customersCols.length, 1);
    assert.ok(customersCols[0].textContent.includes('id'));

    // Open Data from Inspector launches table preview
    viewerEl.querySelector('#btnDbErdInspOpenData').click();
    assert.equal(openedTables[0].name, 'orders');

    // Draw.io-style 2D wheel pan and Ctrl+wheel focal zoom update viewport transform
    const vp = stage.querySelector('.db-erd-viewport');
    assert.ok(vp);
    const panBefore = { ...erdTab.dbQuery.erdPan };
    stage.onwheel({ deltaX: 40, deltaY: -25, ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() {} });
    assert.equal(erdTab.dbQuery.erdPan.x, panBefore.x - 40);
    assert.equal(erdTab.dbQuery.erdPan.y, panBefore.y + 25);
    stage.onwheel({ deltaX: 0, deltaY: -80, clientX: 120, clientY: 90, ctrlKey: true, metaKey: false, preventDefault() {} });
    assert.ok(erdTab.dbQuery.erdZoom > 1);
    assert.ok(vp.style.transform.includes('translate3d('));
  });
});

test('UI: Sidebar pin + column peek, Data Grid FK jump, and Row Inspector with JSON formatting', async () => {
  await withDom(async (doc) => {
    const sideEl = doc.getElementById('side');
    const viewerEl = doc.getElementById('viewer');
    const conn = { id: 'c1', label: 'acme', driver: 'postgres', source: 'saved', host: 'localhost', port: 5432, database: 'acme' };
    const openedTabs = new Map();
    const calls = [];
    const { ctrl, views } = makeCtrl(
      async (_n, args) => {
        calls.push(args);
        if (args.action === 'list_connections') return { connections: [conn] };
        if (args.action === 'list_tables') {
          return {
            tables: [
              { schema: 'public', name: 'audit_logs', type: 'table', approxRows: 100 },
              { schema: 'public', name: 'orders', type: 'table', approxRows: 50 },
              { schema: 'public', name: 'customers', type: 'table', approxRows: 10 },
            ],
          };
        }
        if (args.action === 'table_schema') {
          return {
            columns: [
              { name: 'id', type: 'bigint', isPk: true, nullable: false },
              { name: 'customer_id', type: 'bigint', isPk: false, nullable: false },
            ],
          };
        }
        if (args.action === 'preview_table') {
          if (args.table === 'customers') {
            return {
              driver: 'postgres',
              columns: ['id', 'email'],
              schemaColumns: [
                { name: 'id', type: 'bigint', isPk: true, nullable: false },
                { name: 'email', type: 'text', nullable: false },
              ],
              foreignKeys: [],
              rows: [[1041, 'maya@example.com']],
              rowCount: 1,
              totalCount: 1,
            };
          }
          return {
            driver: 'postgres',
            columns: ['id', 'customer_id', 'paid', 'meta'],
            schemaColumns: [
              { name: 'id', type: 'bigint', isPk: true, nullable: false },
              { name: 'customer_id', type: 'bigint', nullable: false },
              { name: 'paid', type: 'boolean', nullable: true },
              { name: 'meta', type: 'jsonb', nullable: true },
            ],
            foreignKeys: [{ columns: ['customer_id'], refSchema: 'public', refTable: 'customers', refColumns: ['id'] }],
            rows: [[98241, 1041, true, '{"channel":"web"}'], [98242, 1042, null, null]],
            rowCount: 2,
            totalCount: 2,
          };
        }
        return {};
      },
      {
        openTable: (c, t) => {
          const k = `db-table:${c.id}:${t.schema}:${t.name}`;
          const existing = openedTabs.get(k) || {
            key: k,
            db: { connId: c.id, driver: c.driver, schema: t.schema, table: t.name, limit: 100, offset: 0, viewMode: 'data', data: null },
          };
          openedTabs.set(k, existing);
          views.viewer = () => ctrl.renderDbTableTabBody(existing, viewerEl);
          return existing;
        },
      },
    );
    views.side = sideEl;
    await ctrl.refresh({ silent: true });
    ctrl.renderDbSidebarBody(sideEl);
    sideEl.querySelector('[data-db-toggle="c1"]').click();
    await new Promise((r) => setTimeout(r, 15));

    // Pin 'orders' -> moves first in list
    sideEl.querySelector('[data-db-pin][data-db-pin*="orders"]').click();
    const tableOrder = [...sideEl.querySelectorAll('[data-db-open-table]')].map((b) => b.dataset.dbTable);
    assert.equal(tableOrder[0], 'orders');

    // Column peek loads schema inline in sidebar
    sideEl.querySelector('[data-db-peek][data-db-table="orders"]').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(sideEl.querySelector('.db-col-peek').textContent.includes('customer_id'));

    // Open orders table -> type chips, FK jump, and Row Inspector
    sideEl.querySelector('[data-db-open-table][data-db-table="orders"]').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(viewerEl.querySelector('.db-bool-chip.is-true'));
    assert.ok(viewerEl.querySelector('.db-null-chip'));

    // Inspect row via cell click + Inspect Row button
    viewerEl.querySelector('td[data-cell-r="0"][data-cell-c="3"]').click();
    assert.ok(viewerEl.querySelector('#btnDbCtxInspect'));
    viewerEl.querySelector('#btnDbInspectRow').click();
    assert.ok(viewerEl.querySelector('.db-row-form'));

    // FK jump opens customers filtered by id=1041
    viewerEl.querySelector('[data-db-fk-jump]').click();
    await new Promise((r) => setTimeout(r, 15));
    const jumpPv = calls.filter((c) => c.action === 'preview_table' && c.table === 'customers').pop();
    assert.deepEqual(jumpPv.filters, [{ column: 'id', op: '=', value: '1041' }]);
  });
});

test('UI & Backend: Connection form supports Test Connection on unsaved draft and puts checkboxes cleanly in check row', async () => {
  await withDom(async (doc) => {
    const sideEl = doc.getElementById('side');
    const calls = [];
    const { ctrl, views } = makeCtrl(async (_n, args) => {
      calls.push(args);
      if (args.action === 'list_connections') return { connections: [] };
      if (args.action === 'test_connection') {
        if (args.host === 'bad-host') throw new Error('ECONNREFUSED');
        return { ok: true, driver: args.driver, database: args.database || 'postgres', serverVersion: 'PostgreSQL 16.4', durationMs: 12 };
      }
      return {};
    });
    views.side = sideEl;
    await ctrl.refresh({ silent: true });
    ctrl.renderDbSidebarBody(sideEl);
    sideEl.querySelector('#btnDbEmptyAdd').click();

    const form = sideEl.querySelector('#dbConnForm');
    assert.ok(form.classList.contains('db-conn-form'));
    assert.ok(form.querySelector('.db-check-row #dbFieldReadOnly'), 'Read-only checkbox moved into .db-check-row');

    const pwInput = form.querySelector('#dbFieldPassword');
    const pwToggle = form.querySelector('#btnDbTogglePassword');
    assert.equal(pwInput.type, 'password');
    assert.equal(pwToggle.getAttribute('aria-pressed'), 'false');
    pwToggle.click();
    assert.equal(pwInput.type, 'text');
    assert.equal(pwToggle.getAttribute('aria-pressed'), 'true');
    pwToggle.click();
    assert.equal(pwInput.type, 'password');
    assert.equal(pwToggle.getAttribute('aria-pressed'), 'false');

    const hostInp = form.querySelector('#dbFieldHost');
    hostInp.value = '127.0.0.1';
    hostInp.oninput();
    form.querySelector('#btnDbTestForm').click();
    await new Promise((r) => setTimeout(r, 15));
    const tc = calls.find((c) => c.action === 'test_connection');
    assert.equal(tc.host, '127.0.0.1');
    assert.ok(sideEl.querySelector('.db-form-test-status.is-ok').textContent.includes('PostgreSQL 16.4'));

    const hostInp2 = sideEl.querySelector('#dbFieldHost');
    hostInp2.value = 'bad-host';
    hostInp2.oninput();
    sideEl.querySelector('#btnDbTestForm').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(sideEl.querySelector('.db-form-test-status.is-error').textContent.includes('ECONNREFUSED'));
  });
});
