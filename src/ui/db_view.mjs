import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';
import { folderIconFor } from './file_icons.mjs';
import { MONACO_SCROLLBAR } from './scrollbar_size.mjs';
import { hasRuntimePayload } from './runtime_payload.mjs';
import { currentThemeKey, currentThemeKind, getEditorRuntime, loadEditorRuntime, VSCODE_EDITOR_FONT } from './monaco_host.mjs';
import {
  analyzeSqlStatements,
  buildInsertStatements,
  buildSqlTemplate,
  formatSql,
  MONGO_COLLECTION_METHODS,
  MONGO_OPERATORS,
  qualifiedName,
  referencedTables,
  splitSqlWithRanges,
  SQL_KEYWORDS,
  statementAtOffset,
} from './db_sql_tools.mjs';
import { createMongoView } from './mongo_view.mjs';
import { buildInteractiveErd } from './db_erd.mjs';
import { renderMermaidSvg } from './rich_preview.mjs';
import { wireSashDrag } from './sash_drag.mjs';

const DB_ICONS = {
  add: ci('add'),
  importIcon: ci('sign-in'),
  table: ci('table'),
  view: ci('eye'),
  eyeClosed: ci('eye-closed'),
  sql: ci('terminal'),
  erd: ci('symbol-structure'),
  edit: ci('edit'),
  trash: ci('trash'),
  play: ci('play'),
  copy: ci('copy'),
  filter: ci('filter'),
  key: ci('key'),
  listTree: ci('list-tree'),
  listFlat: ci('list-flat'),
  broadcast: ci('broadcast'),
  database: ci('database'),
  lock: ci('lock'),
  info: ci('info'),
  json: ci('json'),
  history: ci('history'),
};

const ENV_TAG_LABEL = { local: 'LOCAL', dev: 'DEV', staging: 'STAGING', production: 'PROD' };

const CODICON_NAMES = {
  add: 'add',
  edit: 'edit',
  copy: 'copy',
  trash: 'trash',
  filter: 'filter',
  refresh: 'refresh',
  chevronLeft: 'chevron-left',
  chevronRight: 'chevron-right',
  export: 'export',
  terminal: 'terminal',
  close: 'close',
  clear: 'clear-all',
  warning: 'warning',
  play: 'play',
  stop: 'debug-stop',
  rename: 'rename',
  check: 'check',
  save: 'save',
  json: 'json',
  key: 'key',
};

function codicon(name) {
  return ci(CODICON_NAMES[name] || name, 'db-codicon');
}

function actionBtn({ id, icon, title, disabled = false, active = false, badge = '', extraClass = '' }) {
  return `<button type="button" class="db-action ${active ? 'is-active' : ''} ${extraClass}" id="${id}" title="${title}" aria-label="${title}" ${active ? 'aria-pressed="true"' : ''} ${disabled ? 'disabled' : ''}>${codicon(icon)}${badge !== '' && badge !== null && badge !== undefined ? `<span class="db-action-badge">${badge}</span>` : ''}</button>`;
}

function quoteSqlIdent(ident, driver = 'postgres') {
  const s = String(ident || '');
  if (driver === 'mysql') return `\`${s.replace(/`/g, '``')}\``;
  return `"${s.replace(/"/g, '""')}"`;
}

function defaultPortForDriver(driver) {
  if (driver === 'mysql') return '3306';
  if (driver === 'redis') return '6379';
  if (driver === 'mongodb') return '27017';
  return '5432';
}

function driverBadgeLabel(driver) {
  if (driver === 'mysql') return 'MySQL';
  if (driver === 'redis') return 'Redis';
  if (driver === 'sqlite') return 'SQLite';
  if (driver === 'mongodb') return 'Mongo';
  return 'PG';
}

function parseMongoUriClient(raw) {
  const m = /^(mongodb(?:\+srv)?):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^/?#]+)(?:\/([^?#]*))?(?:\?([^#]*))?$/i.exec(String(raw || '').trim());
  if (!m) return null;
  const srv = m[1].toLowerCase() === 'mongodb+srv';
  let host = m[4];
  let port = '';
  if (!srv && !host.includes(',')) {
    const hp = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host);
    if (hp) {
      host = hp[1];
      port = hp[2] || '27017';
    }
  }
  const params = new URLSearchParams(m[6] || '');
  const tls = String(params.get('tls') ?? params.get('ssl') ?? '').toLowerCase();
  return {
    srv,
    host,
    port,
    database: decodeURIComponent(m[5] || ''),
    username: decodeURIComponent(m[2] || ''),
    password: decodeURIComponent(m[3] || ''),
    options: params.toString(),
    ssl: srv ? tls !== 'false' : tls === 'true',
  };
}

function relativeTime(ts) {
  const d = Date.now() - Number(ts || 0);
  if (!Number.isFinite(d) || d < 0) return '';
  if (d < 60_000) return 'just now';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h ago`;
  return `${Math.floor(d / 86_400_000)}d ago`;
}

function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

let editorRuntimeFailed = false;
let edThemeKind = null;
const editorOwners = new Map(); // monaco model uri -> { tab, q, getCtx }
let completionsRegistered = false;

function buildSelectSql(driver, schema, table, limit = 100) {
  if (driver === 'redis') {
    return `GET ${JSON.stringify(String(table || ''))}`;
  }
  const target =
    (driver === 'postgres' || driver === 'mysql') && schema && schema !== 'main'
      ? `${quoteSqlIdent(schema, driver)}.${quoteSqlIdent(table, driver)}`
      : quoteSqlIdent(table, driver);
  return `SELECT * FROM ${target}\nLIMIT ${limit};`;
}

function formatApproxRows(n) {
  if (n == null || n < 0) return '';
  if (n >= 1_000_000) return `~${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `~${(n / 1_000).toFixed(1)}K`;
  return `~${n}`;
}

function toCsv(columns, rows) {
  const escapeCell = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const header = columns.map(escapeCell).join(',');
  const lines = rows.map((r) => r.map(escapeCell).join(','));
  return [header, ...lines].join('\n');
}

function toMarkdown(columns, rows) {
  const cell = (v) => (v === null || v === undefined ? 'NULL' : String(v)).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  return [`| ${columns.map(cell).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
}

function toJsonObjects(columns, rows) {
  const objs = rows.map((r) => {
    const o = {};
    for (let i = 0; i < columns.length; i++) {
      o[columns[i]] = r[i] ?? null;
    }
    return o;
  });
  return JSON.stringify(objs, null, 2);
}

function triggerDownloadOrCopy(content, filename, mime, showToast) {
  try {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Exported ${filename}`);
  } catch {
    navigator.clipboard?.writeText(content).then(
      () => showToast(`Copied ${filename} to clipboard`),
      () => showToast('Export failed'),
    );
  }
}

const FILTER_OPS = [
  ['=', '='],
  ['!=', '≠'],
  ['<', '<'],
  ['<=', '≤'],
  ['>', '>'],
  ['>=', '≥'],
  ['contains', 'contains'],
  ['not_contains', 'not contains'],
  ['starts', 'starts with'],
  ['ends', 'ends with'],
  ['is_null', 'is NULL'],
  ['not_null', 'is not NULL'],
];
const FILTER_OP_LABEL = new Map(FILTER_OPS);
const NO_VALUE_FILTER_OPS = new Set(['is_null', 'not_null']);

function clippedKeySet(res) {
  return new Set((res?.clippedCells || []).map(([r, c]) => `${r}:${c}`));
}

function isLongTextType(type) {
  return /json|xml|clob|longtext|mediumtext/i.test(String(type || ''));
}

function isBoolType(type) {
  return /^(bool|boolean|tinyint\(1\))$/i.test(String(type || '').trim());
}

function redisRowOpsSupported(res) {
  const names = (res?.schemaColumns || []).map((c) => c.name).join(',');
  return names === 'field,value' || names === 'member,score' || names === 'member' || names === 'index,value';
}

function formatRedisTtl(ttl) {
  if (ttl === null || ttl === undefined) return '—';
  const n = Number(ttl);
  if (!Number.isFinite(n)) return '—';
  if (n === -1) return 'No limit';
  if (n <= -2) return 'Expired';
  if (n < 60) return `${n}s`;
  const d = Math.floor(n / 86400);
  const h = Math.floor((n % 86400) / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function formatRedisTtlShort(ttl) {
  if (ttl === null || ttl === undefined) return '';
  const n = Number(ttl);
  if (!Number.isFinite(n) || n === -1) return '';
  if (n <= -2) return 'exp';
  if (n < 60) return `${n}s`;
  if (n < 3600) return `${Math.floor(n / 60)}m`;
  if (n < 86400) return `${Math.floor(n / 3600)}h`;
  return `${Math.floor(n / 86400)}d`;
}

function formatRedisBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function redisTypeMeta(type) {
  const t = String(type || 'key').toLowerCase();
  if (t === 'string') return { label: 'STRING', short: 'STR', cls: 'str' };
  if (t === 'hash') return { label: 'HASH', short: 'HASH', cls: 'hash' };
  if (t === 'list') return { label: 'LIST', short: 'LIST', cls: 'list' };
  if (t === 'set') return { label: 'SET', short: 'SET', cls: 'set' };
  if (t === 'zset') return { label: 'SORTED SET', short: 'ZSET', cls: 'zset' };
  if (t === 'stream') return { label: 'STREAM', short: 'STRM', cls: 'stream' };
  return { label: t.toUpperCase(), short: t.slice(0, 4).toUpperCase(), cls: 'other' };
}

function tryPrettyJson(raw) {
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return { ok: false };
  try {
    const parsed = JSON.parse(trimmed);
    return { ok: true, parsed, formatted: JSON.stringify(parsed, null, 2) };
  } catch {
    return { ok: false };
  }
}

function highlightJsonHtml(jsonText) {
  const tokenRe = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = tokenRe.exec(jsonText)) !== null) {
    if (m.index > last) out += esc(jsonText.slice(last, m.index));
    const tok = m[0];
    let cls = 'db-json-num';
    if (tok[0] === '"') cls = m[2] ? 'db-json-key' : 'db-json-str';
    else if (tok === 'true' || tok === 'false' || tok === 'null') cls = 'db-json-kw';
    out += `<span class="${cls}">${esc(tok)}</span>`;
    last = m.index + tok.length;
  }
  if (last < jsonText.length) out += esc(jsonText.slice(last));
  return out;
}

function formatStreamIdTime(id) {
  const m = String(id || '').match(/^(\d+)-(\d+)$/);
  if (!m) return '';
  const ms = Number(m[1]);
  if (!Number.isFinite(ms) || ms < 1_000_000_000_000) return '';
  try {
    return new Date(ms).toISOString().replace('T', ' ').replace('Z', ' UTC');
  } catch {
    return '';
  }
}

function parseRedisInfo(text) {
  const sections = [];
  let cur = { section: 'General', entries: [] };
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (cur.entries.length) sections.push(cur);
      cur = { section: line.replace(/^#+\s*/, '').trim() || 'Info', entries: [] };
      continue;
    }
    const idx = line.indexOf(':');
    if (idx > 0) {
      cur.entries.push([line.slice(0, idx), line.slice(idx + 1)]);
    } else {
      cur.entries.push([line, '']);
    }
  }
  if (cur.entries.length) sections.push(cur);
  return sections;
}

function buildRedisNamespaceTree(keys) {
  const root = { segment: '', path: '', folders: new Map(), keys: [], count: 0 };
  for (const item of keys) {
    const parts = String(item.name || '').split(':');
    let node = root;
    node.count += 1;
    if (parts.length > 1) {
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i] || '(empty)';
        const path = node.path ? `${node.path}:${seg}` : seg;
        let child = node.folders.get(seg);
        if (!child) {
          child = { segment: seg, path, folders: new Map(), keys: [], count: 0 };
          node.folders.set(seg, child);
        }
        child.count += 1;
        node = child;
      }
      node.keys.push({ ...item, leafName: parts[parts.length - 1] || item.name });
    } else {
      node.keys.push({ ...item, leafName: item.name });
    }
  }
  return root;
}

const SQL_IDENT = String.raw`(?:"(?:[^"]|"")+"|\`(?:[^\`]|\`\`)+\`|\[[^\]]+\]|[A-Za-z_][\w$]*)`;
const SIMPLE_SELECT_RE = new RegExp(
  String.raw`^select\s[\s\S]*?\sfrom\s+(${SQL_IDENT})(?:\s*\.\s*(${SQL_IDENT}))?(?:\s+(?:as\s+)?[A-Za-z_]\w*)?\s*(?:where\b[\s\S]*|order\s+by\b[\s\S]*|limit\b[\s\S]*|offset\b[\s\S]*)?$`,
  'i',
);

function unquoteSqlIdent(raw) {
  const s = String(raw || '');
  if (s.startsWith('"')) return s.slice(1, -1).replace(/""/g, '"');
  if (s.startsWith('`')) return s.slice(1, -1).replace(/``/g, '`');
  if (s.startsWith('[')) return s.slice(1, -1);
  return s;
}

// Returns { schema, table } when `sql` is a plain `SELECT ... FROM <table> [WHERE/ORDER BY/LIMIT]`
// (no joins, subqueries, unions or grouping), so its rows map 1:1 onto a single table.
export function detectSingleTableSelect(sql, driver) {
  if (!sql || driver === 'redis') return null;
  const clean = String(sql)
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
    .replace(/;\s*$/, '')
    .trim();
  if (!clean || clean.includes(';')) return null;
  if (/\b(join|union|intersect|except|group\s+by|having|distinct|with)\b/i.test(clean)) return null;
  if ((clean.match(/\bselect\b/gi) || []).length !== 1) return null;
  const m = clean.match(SIMPLE_SELECT_RE);
  if (!m) return null;
  const [first, second] = [m[1], m[2]];
  if (second) return { schema: unquoteSqlIdent(first), table: unquoteSqlIdent(second) };
  return { schema: null, table: unquoteSqlIdent(first) };
}

function describePkFilter(filter) {
  return Object.entries(filter || {})
    .map(([k, v]) => `${k}=${v === null || v === undefined ? 'NULL' : String(v)}`)
    .join(', ');
}

export function createDbController({
  callTool,
  ICONS,
  getWorkspaces,
  showToast,
  openDbTableTabInWorkbench,
  openDbQueryTabInWorkbench,
  closeDbTabsForConnection,
  rerenderSidebar,
  rerenderViewer,
  rerenderStatus,
  openContextMenu = null,
  onSessionChange = null,
  getSshHosts = null,
}) {
  function openMenu(anchor, items) {
    if (typeof openContextMenu === 'function') {
      openContextMenu(anchor, items);
      return;
    }
    // Fallback (tests / hosts without a menu): run the first enabled item
    items.find((it) => !it.sep && !it.disabled)?.onClick?.();
  }

  function openExportMenu(anchor, columns, rows, baseName, sqlInfo = null) {
    const sqlItems = sqlInfo
      ? [
          {
            label: 'Export as SQL INSERT',
            hint: `${rows.length} rows`,
            onClick: () =>
              triggerDownloadOrCopy(buildInsertStatements(sqlInfo.driver, sqlInfo.target, columns, rows, sqlInfo.colTypes || {}), `${baseName}.sql`, 'application/sql;charset=utf-8', showToast),
          },
          { label: 'Copy as SQL INSERT', onClick: () => copyText(buildInsertStatements(sqlInfo.driver, sqlInfo.target, columns, rows, sqlInfo.colTypes || {}), 'Copied INSERT statements') },
        ]
      : [];
    openMenu(anchor, [
      ...sqlItems,
      ...(sqlItems.length ? [{ sep: true }] : []),
      { label: 'Copy as CSV', onClick: () => copyText(toCsv(columns, rows), 'Copied CSV') },
      { label: 'Copy as Markdown Table', onClick: () => copyText(toMarkdown(columns, rows), 'Copied Markdown table') },
      { sep: true },
      {
        label: 'Export as CSV',
        hint: `${rows.length} rows`,
        onClick: () => triggerDownloadOrCopy(toCsv(columns, rows), `${baseName}.csv`, 'text/csv;charset=utf-8', showToast),
      },
      {
        label: 'Export as JSON',
        hint: `${rows.length} rows`,
        onClick: () =>
          triggerDownloadOrCopy(toJsonObjects(columns, rows), `${baseName}.json`, 'application/json;charset=utf-8', showToast),
      },
    ]);
  }

  function copyText(text, label = 'Copied') {
    navigator.clipboard?.writeText(text).then(
      () => showToast(label),
      () => showToast(text.slice(0, 60)),
    );
  }

  function rowAsObject(res, ri) {
    const o = {};
    res.columns.forEach((c, ci) => {
      o[c] = res.rows[ri]?.[ci] ?? null;
    });
    return o;
  }

  function loadPinnedTables() {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('sidekick.db.pinnedTables') : null;
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }

  function savePinnedTables(set) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('sidekick.db.pinnedTables', JSON.stringify([...set]));
      }
    } catch {
      // Ignore storage failures in sandboxed environments
    }
  }

  const dbState = {
    loaded: false,
    loading: false,
    error: null,
    connections: [],
    sqliteSupported: true,
    nodeVersion: '',

    expandedConns: new Set(),
    connFilter: '',
    tablesByConn: new Map(), // connId -> { loading, error, tables: [], durationMs, totalKeys, dbIndex, hasMore }
    tableFilterByConn: new Map(), // connId -> string
    pinnedTables: loadPinnedTables(), // Set<tableSelectionKey>
    peekedTables: new Set(), // Set<tableSelectionKey>
    peekLoading: new Set(), // Set<tableSelectionKey>
    peekData: new Map(), // tableSelectionKey -> { columns, error }
    redisSearchByConn: new Map(), // connId -> { query, pattern, loading, error, tables: [], hasMore }
    redisSearchTimers: new Map(), // connId -> timerId
    redisViewModeByConn: new Map(), // connId -> 'tree' | 'flat'
    expandedRedisNamespaces: new Set(), // `${connId}:${path}`
    selectedTableKey: null, // `${connId}:${schema}:${name}`
    sidebarScrollTop: 0,

    // Inline sidebar panel: 'add' | 'edit' | 'import' | 'redis-add' | null
    sidebarPanel: null,
    formDraft: null,
    formError: null,
    formBusy: false,
    formTesting: false,
    formTestResult: null,
    showFormPassword: false,
    redisAddDraft: null,
    confirmDeleteId: null,

    tableActionConfirm: null, // { connId, database, schema, table, kind, op, busy, cascade, error }
    redisInfoByConn: new Map(),
    mongo: { expandedDbs: new Set(), inline: null, collFilter: new Map() },
    pg: { expandedDbs: new Set(), initialized: new Set() },

    importFormat: 'uri',
    importText: '',
    importError: null,
    importBusy: false,
  };

  const columnCache = new Map(); // `${connId}|${database}|${schema}|${table}` -> { at, columns }

  function tableSelectionKey(connId, schema, name, database = '') {
    return database ? `${connId}:${database}:${schema}:${name}` : `${connId}:${schema}:${name}`;
  }

  // Function declarations below are hoisted, so the Mongo views can be wired up front.
  const mongoView = createMongoView({
    callTool,
    esc,
    codicon,
    actionBtn,
    showToast,
    openMenu,
    copyText,
    getWorkspaceList,
    findConnection,
    rerenderViewer,
    rerenderSidebar,
    onSessionChange,
    openDbTableTabInWorkbench,
    openDbQueryTabInWorkbench,
    dbState,
    loadTablesForConnection,
    triggerDownloadOrCopy,
    mountQueryEditor,
    runQueryTab,
    renderConfirmRunHtml,
    runConfirmed,
    renderHistoryPanelHtml,
    wireHistoryPanel,
    toggleHistoryPanel,
    wireEditorResizer,
    setQueryText,
    DB_ICONS,
    ICONS,
    formatApproxRows,
    formatBytes,
    ENV_TAG_LABEL,
  });

  function getWorkspaceList() {
    const ws = getWorkspaces?.();
    if (Array.isArray(ws)) return ws.filter(Boolean);
    return ws ? [ws] : [];
  }

  function findConnection(connId) {
    return dbState.connections.find((c) => c.id === connId) || null;
  }

  async function refreshConnections({ silent = false } = {}) {
    if (dbState.loading && silent) return;
    dbState.loading = true;
    dbState.error = null;
    if (!silent) rerenderSidebar();
    try {
      const res = await callTool('sidekick_db', {
        action: 'list_connections',
        workspaces: getWorkspaceList(),
      });
      dbState.connections = Array.isArray(res.connections) ? res.connections : [];
      dbState.sqliteSupported = res.sqliteSupported !== false;
      dbState.nodeVersion = res.nodeVersion || '';
      dbState.loaded = true;
    } catch (err) {
      dbState.error = err.message;
      dbState.loaded = true;
    } finally {
      dbState.loading = false;
      rerenderSidebar();
    }
  }

  async function loadPgDbTables(connId, dbName, { force = false } = {}) {
    const tState = dbState.tablesByConn.get(connId);
    const d = tState?.databases?.find((x) => x.name === dbName);
    if (!d || d.loading || (!force && d.loaded)) return;
    d.loading = true;
    d.error = null;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_db', {
        action: 'list_tables',
        connId,
        database: dbName,
        workspaces: getWorkspaceList(),
      });
      const incoming = (Array.isArray(res.tables) ? res.tables : []).map((t) => ({ ...t, database: t.database || dbName }));
      tState.tables = [...(tState.tables || []).filter((t) => (t.database || tState.defaultDatabase) !== dbName), ...incoming];
      d.loaded = true;
      d.error = null;
    } catch (err) {
      d.error = err.message;
    } finally {
      d.loading = false;
      rerenderSidebar();
    }
  }

  async function togglePgDb(connId, dbName) {
    const k = `${connId}:${dbName}`;
    if (dbState.pg.expandedDbs.has(k)) {
      dbState.pg.expandedDbs.delete(k);
      rerenderSidebar();
      return;
    }
    dbState.pg.expandedDbs.add(k);
    const tState = dbState.tablesByConn.get(connId);
    const d = tState?.databases?.find((x) => x.name === dbName);
    if (d && d.loaded === false && !d.loading) {
      await loadPgDbTables(connId, dbName);
      return;
    }
    rerenderSidebar();
  }

  async function loadTablesForConnection(connId, { force = false } = {}) {
    const cur = dbState.tablesByConn.get(connId);
    if (cur?.loading) return;
    if (cur?.tables && !force && !cur.error) return;
    dbState.tablesByConn.set(connId, {
      loading: true,
      error: null,
      tables: cur?.tables || [],
      ...(cur?.databases ? { databases: cur.databases } : {}),
      durationMs: null,
    });
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_db', {
        action: 'list_tables',
        connId,
        workspaces: getWorkspaceList(),
      });
      dbState.tablesByConn.set(connId, {
        loading: false,
        error: null,
        tables: Array.isArray(res.tables) ? res.tables : [],
        durationMs: res.durationMs ?? null,
        totalKeys: res.totalKeys ?? null,
        dbIndex: res.dbIndex ?? null,
        hasMore: Boolean(res.hasMore),
        ...(res.databases ? { databases: res.databases, defaultDatabase: res.defaultDatabase || '' } : {}),
      });
      dbState.redisSearchByConn.delete(connId);
      const conn = findConnection(connId);
      if (conn) conn.connected = true;
      if (conn?.driver === 'postgres' && Array.isArray(res.databases)) {
        for (const d of res.databases) {
          if (d.loaded === false && dbState.pg.expandedDbs.has(`${connId}:${d.name}`)) {
            loadPgDbTables(connId, d.name);
          }
        }
      }
    } catch (err) {
      dbState.tablesByConn.set(connId, {
        loading: false,
        error: err.message,
        tables: [],
        durationMs: null,
      });
    } finally {
      rerenderSidebar();
    }
  }

  async function toggleConnection(connId) {
    if (dbState.expandedConns.has(connId)) {
      dbState.expandedConns.delete(connId);
      rerenderSidebar();
      return;
    }
    dbState.expandedConns.add(connId);
    rerenderSidebar();
    await loadTablesForConnection(connId);
  }

  function openAddForm() {
    dbState.confirmDeleteId = null;
    dbState.formError = null;
    dbState.formTesting = false;
    dbState.formTestResult = null;
    dbState.showFormPassword = false;
    dbState.sidebarPanel = 'add';
    dbState.sidebarScrollTop = 0;
    dbState.formDraft = {
      id: null,
      uri: '',
      driver: 'postgres',
      label: '',
      host: '',
      port: '5432',
      database: '',
      username: '',
      password: '',
      ssl: false,
      sslRejectUnauthorized: false,
      filePath: '',
      srv: false,
      options: '',
      readOnly: false,
      envTag: '',
      sshHostId: '',
      hasPassword: false,
      clearPassword: false,
    };
    rerenderSidebar();
  }

  function openEditForm(conn) {
    dbState.confirmDeleteId = null;
    dbState.formError = null;
    dbState.formTesting = false;
    dbState.formTestResult = null;
    dbState.showFormPassword = false;
    dbState.sidebarPanel = 'edit';
    dbState.sidebarScrollTop = 0;
    dbState.formDraft = {
      id: conn.id,
      uri: '',
      driver: conn.driver || 'postgres',
      label: conn.label || '',
      host: conn.host || 'localhost',
      port: conn.port ? String(conn.port) : conn.driver === 'mongodb' ? '' : defaultPortForDriver(conn.driver),
      database: conn.database || '',
      username: conn.username || '',
      password: '',
      ssl: Boolean(conn.ssl),
      sslRejectUnauthorized: Boolean(conn.sslRejectUnauthorized),
      filePath: conn.filePath || '',
      srv: Boolean(conn.srv),
      options: conn.options || '',
      readOnly: Boolean(conn.readOnly),
      envTag: conn.envTag || '',
      sshHostId: conn.sshHostId || '',
      hasPassword: Boolean(conn.hasPassword),
      clearPassword: false,
    };
    rerenderSidebar();
  }

  function openImportPanel() {
    dbState.confirmDeleteId = null;
    dbState.importError = null;
    dbState.sidebarPanel = dbState.sidebarPanel === 'import' ? null : 'import';
    if (dbState.sidebarPanel) dbState.sidebarScrollTop = 0;
    rerenderSidebar();
  }

  function closeInlinePanel() {
    dbState.sidebarPanel = null;
    dbState.formError = null;
    dbState.formTesting = false;
    dbState.formTestResult = null;
    dbState.showFormPassword = false;
    dbState.importError = null;
    dbState.confirmDeleteId = null;
    rerenderSidebar();
  }

  function parseUriIntoDraft(rawUri) {
    const uri = String(rawUri || '').trim();
    if (!uri || !dbState.formDraft) return;
    if (/^(sqlite3?|file):/i.test(uri)) {
      let p = uri.replace(/^(sqlite3?|file):/i, '');
      if (p.startsWith('///')) p = p.slice(2);
      else if (p.startsWith('//')) p = p.slice(2);
      const q = p.indexOf('?');
      if (q !== -1) p = p.slice(0, q);
      dbState.formDraft.driver = 'sqlite';
      dbState.formDraft.filePath = decodeURIComponent(p);
      dbState.formDraft.uri = '';
      if (!dbState.formDraft.label) {
        dbState.formDraft.label = dbState.formDraft.filePath.split('/').pop() || 'SQLite';
      }
      dbState.formError = null;
      rerenderSidebar();
      return;
    }
    if (/^mongodb(\+srv)?:\/\//i.test(uri)) {
      const m = parseMongoUriClient(uri);
      if (!m) {
        dbState.formError = 'Could not parse MongoDB URI. Example: mongodb://user:pass@localhost:27017/app?authSource=admin';
        rerenderSidebar();
        return;
      }
      Object.assign(dbState.formDraft, { driver: 'mongodb', ...m, uri: '' });
      if (!dbState.formDraft.label) dbState.formDraft.label = `${m.database || 'mongo'}@${m.host.split(',')[0]}`;
      dbState.formError = null;
      rerenderSidebar();
      return;
    }
    try {
      const u = new URL(uri);
      const proto = u.protocol.toLowerCase();
      if (proto === 'postgres:' || proto === 'postgresql:') {
        dbState.formDraft.driver = 'postgres';
        dbState.formDraft.port = u.port || '5432';
        dbState.formDraft.database = decodeURIComponent((u.pathname || '').replace(/^\/+/, '')) || 'postgres';
      } else if (proto === 'mysql:' || proto === 'mariadb:') {
        dbState.formDraft.driver = 'mysql';
        dbState.formDraft.port = u.port || '3306';
        dbState.formDraft.database = decodeURIComponent((u.pathname || '').replace(/^\/+/, ''));
      } else if (proto === 'redis:' || proto === 'rediss:') {
        dbState.formDraft.driver = 'redis';
        dbState.formDraft.port = u.port || '6379';
        dbState.formDraft.database = decodeURIComponent((u.pathname || '').replace(/^\/+/, '')) || '0';
      } else {
        dbState.formError = 'Supported URI schemes: postgresql://, mysql://, mariadb://, mongodb://, mongodb+srv://, redis://, rediss://, sqlite:, file:';
        rerenderSidebar();
        return;
      }
      dbState.formDraft.host = u.hostname || (dbState.formDraft.driver === 'redis' ? '127.0.0.1' : 'localhost');
      dbState.formDraft.username = decodeURIComponent(u.username || '');
      dbState.formDraft.password = decodeURIComponent(u.password || '');
      const sslm = (u.searchParams.get('sslmode') || u.searchParams.get('ssl') || '').toLowerCase();
      dbState.formDraft.ssl =
        proto === 'rediss:' ||
        sslm === 'require' ||
        sslm === 'verify-ca' ||
        sslm === 'verify-full' ||
        sslm === 'true' ||
        sslm === '1';
      dbState.formDraft.sslRejectUnauthorized = sslm === 'verify-ca' || sslm === 'verify-full';
      dbState.formDraft.uri = '';
      if (!dbState.formDraft.label) {
        dbState.formDraft.label =
          dbState.formDraft.driver === 'redis'
            ? `redis@${dbState.formDraft.host}:${dbState.formDraft.port}/${dbState.formDraft.database}`
            : `${dbState.formDraft.database || dbState.formDraft.driver}@${dbState.formDraft.host}`;
      }
      dbState.formError = null;
      rerenderSidebar();
    } catch {
      dbState.formError = 'Could not parse URI. Example: postgresql://user:pass@localhost:5432/mydb';
      rerenderSidebar();
    }
  }

  function buildConnDraftPayload(d) {
    return {
      workspaces: getWorkspaceList(),
      id: d.id || undefined,
      label: d.label.trim() || undefined,
      driver: d.driver,
      uri: d.uri.trim() || undefined,
      host: d.host.trim(),
      port: d.driver === 'mongodb' && (d.srv || /[,:]/.test(d.host)) ? 0 : Number(d.port) || Number(defaultPortForDriver(d.driver)),
      srv: d.driver === 'mongodb' ? Boolean(d.srv) : undefined,
      options: d.driver === 'mongodb' ? String(d.options || '').trim() : undefined,
      readOnly: Boolean(d.readOnly),
      envTag: d.envTag || '',
      sshHostId: d.driver !== 'sqlite' ? d.sshHostId || '' : '',
      database: d.database.trim(),
      username: d.username.trim(),
      password: d.password || undefined,
      ssl: Boolean(d.ssl),
      sslRejectUnauthorized: d.driver === 'mongodb' ? true : Boolean(d.sslRejectUnauthorized),
      filePath: d.filePath.trim(),
      clearPassword: Boolean(d.clearPassword),
    };
  }

  function validateConnDraft(d) {
    if (!d.uri?.trim()) {
      if (d.driver === 'sqlite' && !d.filePath?.trim()) return 'SQLite file path is required.';
      if (d.driver !== 'sqlite' && !d.host?.trim()) return `Host is required for ${driverBadgeLabel(d.driver)}.`;
    }
    return null;
  }

  async function testConnForm() {
    const d = dbState.formDraft;
    if (!d || dbState.formBusy || dbState.formTesting) return;
    dbState.formError = null;
    dbState.formTestResult = null;
    const err = validateConnDraft(d);
    if (err) {
      dbState.formError = err;
      rerenderSidebar();
      return;
    }
    dbState.formTesting = true;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_db', {
        action: 'test_connection',
        ...buildConnDraftPayload(d),
      });
      const ver = res.serverVersion ? `${res.serverVersion} · ` : '';
      dbState.formTestResult = { ok: true, message: `Connected (${ver}${res.durationMs ?? 0} ms)` };
    } catch (e) {
      dbState.formTestResult = { ok: false, message: e.message || 'Connection failed' };
    } finally {
      dbState.formTesting = false;
      rerenderSidebar();
    }
  }

  async function submitConnForm() {
    const d = dbState.formDraft;
    if (!d || dbState.formBusy) return;
    dbState.formError = null;
    const err = validateConnDraft(d);
    if (err) {
      dbState.formError = err;
      rerenderSidebar();
      return;
    }

    dbState.formBusy = true;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_db', {
        action: 'save_connection',
        ...buildConnDraftPayload(d),
      });
      dbState.connections = Array.isArray(res.connections) ? res.connections : dbState.connections;
      dbState.sidebarPanel = null;
      dbState.formDraft = null;
      dbState.formTestResult = null;
      if (res.saved?.id) {
        dbState.tablesByConn.delete(res.saved.id);
        dbState.expandedConns.add(res.saved.id);
      }
      showToast(`Saved connection ${res.saved?.label || ''}`.trim());
      rerenderSidebar();
      if (res.saved?.id) {
        loadTablesForConnection(res.saved.id, { force: true });
      }
    } catch (err) {
      dbState.formError = err.message;
      rerenderSidebar();
    } finally {
      dbState.formBusy = false;
    }
  }

  async function submitImport() {
    if (dbState.importBusy) return;
    if (!dbState.importText.trim()) {
      dbState.importError = 'Paste connection URI(s) or JSON content first.';
      rerenderSidebar();
      return;
    }
    dbState.importBusy = true;
    dbState.importError = null;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_db', {
        action: 'import_connections',
        workspaces: getWorkspaceList(),
        format: dbState.importFormat,
        rawText: dbState.importText,
      });
      dbState.connections = Array.isArray(res.connections) ? res.connections : dbState.connections;
      dbState.sidebarPanel = null;
      dbState.importText = '';
      showToast(`Imported ${res.imported || 0} connection(s)`);
    } catch (err) {
      dbState.importError = err.message;
    } finally {
      dbState.importBusy = false;
      rerenderSidebar();
    }
  }

  async function deleteSavedConnection(connId) {
    try {
      const res = await callTool('sidekick_db', {
        action: 'delete_connection',
        workspaces: getWorkspaceList(),
        connId,
      });
      dbState.connections = Array.isArray(res.connections) ? res.connections : [];
      dbState.expandedConns.delete(connId);
      dbState.tablesByConn.delete(connId);
      dbState.confirmDeleteId = null;
      closeDbTabsForConnection?.(connId);
      showToast('Deleted saved connection', 'success');
      rerenderSidebar();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function loadTableStructure(tab, { force = false } = {}) {
    const db = tab.db;
    if (!db || (db.structure?.loading && !force)) return;
    if (db.structure?.data && !force) return;
    db.structure = { loading: true, error: null, data: db.structure?.data || null };
    rerenderViewer();
    try {
      const data = await callTool('sidekick_db', {
        action: 'table_structure',
        connId: db.connId,
        database: db.database || undefined,
        schema: db.schema,
        table: db.table,
        workspaces: getWorkspaceList(),
      });
      db.structure = { loading: false, error: null, data };
    } catch (err) {
      db.structure = { loading: false, error: err.message, data: null };
    }
    rerenderViewer();
  }

  function renderStructureHtml(db, res) {
    const cols = res.schemaColumns || [];
    const st = db.structure?.data || null;
    const sub = db.structTab || 'columns';
    const n = (arr) => (Array.isArray(arr) ? arr.length : '');
    const tabsHtml = [
      ['columns', 'Columns', cols.length],
      ['indexes', 'Indexes', st ? n(st.indexes) : ''],
      ['fks', 'Foreign Keys', st ? n(st.foreignKeys) : ''],
      ['refs', 'Referenced By', st ? n(st.referencedBy) : ''],
      ['ddl', 'DDL', ''],
    ]
      .map(
        ([id, label, count]) =>
          `<button type="button" class="db-subtab ${sub === id ? 'is-active' : ''}" data-db-struct-tab="${id}" role="tab" aria-selected="${sub === id}">${label}${count !== '' ? `<span class="db-count">${count}</span>` : ''}</button>`,
      )
      .join('');
    const metaBits = st
      ? [st.kind, st.engine, st.approxRows != null ? `~${Number(st.approxRows).toLocaleString()} rows` : '', st.sizeBytes != null ? formatBytes(st.sizeBytes) : '']
          .filter(Boolean)
          .join(' · ')
      : '';
    let content = '';
    if (sub === 'columns') {
      content = !cols.length
        ? '<div class="sidebar-empty">No column metadata returned for this table.</div>'
        : `<div class="db-grid-wrap scroller">
            <table class="db-grid db-schema-grid">
              <thead><tr><th class="db-rownum-col">#</th><th>Column</th><th>Type</th><th>Nullable</th><th>Default</th><th>Key</th></tr></thead>
              <tbody>
                ${cols
                  .map((col, i) => {
                    const fk = st?.foreignKeys?.find((f) => f.columns.includes(col.name));
                    return `
                  <tr>
                    <td class="db-rownum-col">${i + 1}</td>
                    <td class="db-cell"><strong>${esc(col.name)}</strong></td>
                    <td class="db-cell db-type-cell">${esc(col.type)}</td>
                    <td class="db-cell">${col.nullable ? 'YES' : 'NO'}</td>
                    <td class="db-cell ${col.defaultVal == null ? 'db-null' : ''}">${col.defaultVal == null ? 'NULL' : esc(col.defaultVal)}</td>
                    <td class="db-cell">${col.isPk ? '<span class="db-pk-tag">PK</span>' : ''}${col.autoIncrement ? ' <span class="db-pk-tag">AUTO</span>' : ''}${col.generated ? ' <span class="db-pk-tag">GEN</span>' : ''}${fk ? ` <span class="db-pk-tag db-fk-tag" title="→ ${esc(fk.refTable)}(${esc(fk.refColumns.join(', '))})">FK</span>` : ''}</td>
                  </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>`;
    } else if (db.structure?.loading && !st) {
      content = '<div class="sidebar-empty">Loading structure…</div>';
    } else if (db.structure?.error) {
      content = `<div class="sidebar-empty"><div class="db-err-text">${esc(db.structure.error)}</div><button type="button" class="btn-sm secondary" id="btnDbStructRetry">Retry</button></div>`;
    } else if (!st) {
      content = '<div class="sidebar-empty">Loading structure…</div>';
    } else if (sub === 'indexes') {
      content = st.indexes.length
        ? `<div class="db-grid-wrap scroller"><table class="db-grid db-schema-grid"><thead><tr><th>Name</th><th>Columns</th><th>Type</th><th>Unique</th><th>Size</th></tr></thead><tbody>
          ${st.indexes
            .map(
              (ix) => `<tr title="${esc(ix.definition || '')}"><td class="db-cell"><strong>${esc(ix.name)}</strong>${ix.primary ? ' <span class="db-pk-tag">PK</span>' : ''}</td><td class="db-cell db-mono">${esc(ix.columns.join(', '))}</td><td class="db-cell">${esc(ix.method || '')}</td><td class="db-cell">${ix.unique ? 'YES' : 'NO'}</td><td class="db-cell">${ix.sizeBytes != null ? esc(formatBytes(ix.sizeBytes)) : ''}</td></tr>`,
            )
            .join('')}</tbody></table></div>`
        : '<div class="sidebar-empty">No indexes.</div>';
    } else if (sub === 'fks') {
      content = st.foreignKeys.length
        ? `<div class="db-grid-wrap scroller"><table class="db-grid db-schema-grid"><thead><tr><th>Name</th><th>Columns</th><th>References</th><th>On Update</th><th>On Delete</th></tr></thead><tbody>
          ${st.foreignKeys
            .map(
              (fk) => `<tr><td class="db-cell"><strong>${esc(fk.name)}</strong></td><td class="db-cell db-mono">${esc(fk.columns.join(', '))}</td><td class="db-cell"><button type="button" class="db-link-btn" data-db-open-ref="${esc(fk.refSchema || '')}|${esc(fk.refTable)}">${esc(fk.refTable)}</button><span class="db-mono"> (${esc(fk.refColumns.join(', '))})</span></td><td class="db-cell">${esc(fk.onUpdate || '')}</td><td class="db-cell">${esc(fk.onDelete || '')}</td></tr>`,
            )
            .join('')}</tbody></table></div>`
        : '<div class="sidebar-empty">This table has no foreign keys.</div>';
    } else if (sub === 'refs') {
      content = st.referencedBy.length
        ? `<div class="db-grid-wrap scroller"><table class="db-grid db-schema-grid"><thead><tr><th>Table</th><th>Columns</th><th>→ ${esc(db.table)}</th><th>Constraint</th></tr></thead><tbody>
          ${st.referencedBy
            .map(
              (r) => `<tr><td class="db-cell"><button type="button" class="db-link-btn" data-db-open-ref="${esc(r.schema || '')}|${esc(r.table)}">${esc(r.schema && r.schema !== 'public' && r.schema !== 'main' ? `${r.schema}.${r.table}` : r.table)}</button></td><td class="db-cell db-mono">${esc(r.columns.join(', '))}</td><td class="db-cell db-mono">${esc(r.refColumns.join(', '))}</td><td class="db-cell">${esc(r.name)}</td></tr>`,
            )
            .join('')}</tbody></table></div>`
        : '<div class="sidebar-empty">No other table references this one.</div>';
    } else if (sub === 'ddl') {
      content = `<div class="db-ddl-wrap"><div class="db-ddl-actions"><button type="button" class="btn-sm secondary" id="btnDbCopyDdl">${codicon('copy')} Copy</button><button type="button" class="btn-sm secondary" id="btnDbDdlToSql">${codicon('terminal')} Open in Query</button></div><pre class="db-ddl scroller">${esc(st.ddl || '')}</pre></div>`;
    }
    return `
      <div class="db-struct">
        <div class="db-subtabs" role="tablist">${tabsHtml}<span class="db-toolbar-spacer"></span>${metaBits ? `<span class="db-page-meta">${esc(metaBits)}</span>` : ''}</div>
        ${st?.constraints?.length && sub === 'columns' ? `<div class="db-constraints">${st.constraints.map((c) => `<span class="db-constraint" title="${esc(c.definition)}"><span class="db-pk-tag">${esc(c.type)}</span> ${esc(c.name)}</span>`).join('')}</div>` : ''}
        ${content}
      </div>`;
  }

  // ---- Staged grid edits (DBeaver / TablePlus style: edit many cells, then Save or Discard) ----
  function pendingMap(db) {
    if (!(db.pending instanceof Map)) db.pending = new Map();
    return db.pending;
  }

  function stageCellEdit(tab) {
    const db = tab.db;
    const ec = db?.editingCell;
    const res = db?.data;
    if (!ec || !res) return;
    const key = `${ec.row}:${ec.col}`;
    const orig = res.rows[ec.row]?.[ec.col];
    const origNull = orig === null || orig === undefined;
    const same = ec.isNull ? origNull : !origNull && String(orig) === String(ec.value ?? '');
    const pend = pendingMap(db);
    if (same) pend.delete(key);
    else pend.set(key, { value: ec.isNull ? null : String(ec.value ?? ''), isNull: Boolean(ec.isNull) });
    db.editingCell = null;
    onSessionChange?.();
    rerenderViewer();
  }

  async function commitPending(tab) {
    const db = tab.db;
    const res = db?.data;
    const pend = pendingMap(db);
    if (!res || !pend.size || db.committing) return;
    const byRow = new Map();
    try {
      for (const [key, p] of pend) {
        const [ri, ci] = key.split(':').map(Number);
        if (!byRow.has(ri)) byRow.set(ri, { pkFilter: pkFilterForRow(res, ri), values: {} });
        byRow.get(ri).values[res.columns[ci]] = p.isNull ? null : p.value;
      }
    } catch (err) {
      showToast(err.message, 'error');
      return;
    }
    db.committing = true;
    rerenderViewer();
    try {
      const out = await callTool('sidekick_db', {
        action: 'apply_changes',
        connId: db.connId,
        database: db.database || undefined,
        schema: db.schema,
        table: db.table,
        changes: [...byRow.values()],
        workspaces: getWorkspaceList(),
      });
      const cells = pend.size;
      pend.clear();
      db.committing = false;
      showToast(`Saved ${cells} change${cells === 1 ? '' : 's'} in ${out.affected} row${out.affected === 1 ? '' : 's'}`, 'success');
      await loadTableTabData(tab, { force: true });
    } catch (err) {
      db.committing = false;
      showToast(`Save failed (nothing was changed): ${err.message}`, 'error');
      rerenderViewer();
    }
  }

  function discardPending(tab) {
    const db = tab.db;
    if (!db) return;
    pendingMap(db).clear();
    db.editingCell = null;
    onSessionChange?.();
    rerenderViewer();
  }

  function sqlTargetFor(db) {
    return qualifiedName(db.driver, db.schema, db.table);
  }

  async function loadTableTabData(tab, { force = false } = {}) {
    if (tab?.db?.driver === 'mongodb') return mongoView.loadCollection(tab);
    if (!force && tab?.db?.pending?.size) {
      showToast(`Save or discard ${tab.db.pending.size} pending change(s) first (⌘S to save).`, 'info');
      rerenderViewer();
      return;
    }
    const db = tab.db;
    if (!db) return;
    tab.loading = true;
    tab.error = null;
    rerenderViewer();
    try {
      const res = await callTool('sidekick_db', {
        action: 'preview_table',
        connId: db.connId,
        database: db.database || undefined,
        schema: db.schema,
        table: db.table,
        limit: db.limit,
        offset: db.offset,
        orderBy: db.orderBy || undefined,
        orderDir: db.orderDir || 'ASC',
        filters: db.driver === 'redis' ? undefined : getActiveFilters(db),
        workspaces: getWorkspaceList(),
      });
      db.data = res;
      if (db.pending) db.pending.clear();
      db.selectedCell = null;
      db.editingCell = null;
      db.selectedRows = new Set();
      db.rowAnchor = null;
      db.confirmDelete = null;
      if (db.rowForm && db.rowForm.mode !== 'insert') db.rowForm = null;
      tab.loading = false;
      tab.error = null;
    } catch (err) {
      tab.loading = false;
      tab.error = err.message;
    } finally {
      rerenderViewer();
      rerenderStatus?.();
    }
  }

  async function saveEditingCell(tab) {
    const db = tab.db;
    if (!db || !db.editingCell || !db.data) return;
    await saveCellEdit({
      holder: db,
      res: db.data,
      schemaCols: db.data.schemaColumns || [],
      connId: db.connId,
      database: db.database,
      schema: db.schema,
      table: db.table,
    });
  }

  // Shared by the table editor and editable SQL-runner results.
  async function saveCellEdit({ holder, res, schemaCols, connId, database = '', schema, table }) {
    if (!holder?.editingCell || !res) return;
    const { row, col, value, isNull } = holder.editingCell;
    const colName = res.columns[col];
    const pkCols = (schemaCols || []).filter((c) => c.isPk);

    if (pkCols.length === 0) {
      showToast('Cannot save: Table has no primary key.');
      return;
    }

    const pkFilter = {};
    for (const pk of pkCols) {
      const idx = res.columns.indexOf(pk.name);
      if (idx === -1) {
        showToast(`Primary key column "${pk.name}" missing from the result`);
        return;
      }
      pkFilter[pk.name] = res.rows[row][idx];
    }

    holder.editingCell.saving = true;
    holder.editingCell.error = null;
    rerenderViewer();

    try {
      const result = await callTool('sidekick_db', {
        action: 'update_cell',
        connId,
        database: database || undefined,
        schema,
        table,
        column: colName,
        value: isNull ? null : value,
        isNull: Boolean(isNull),
        pkFilter,
        workspaces: getWorkspaceList(),
      });

      const updatedVal = isNull ? null : result?.value !== undefined ? result.value : value;
      res.rows[row][col] = updatedVal;

      if (result?.updatedRow && typeof result.updatedRow === 'object') {
        for (let ci = 0; ci < res.columns.length; ci++) {
          const cname = res.columns[ci];
          if (cname in result.updatedRow) {
            res.rows[row][ci] = result.updatedRow[cname];
          }
        }
      }

      holder.editingCell = null;
      showToast(`Saved ${table}.${colName} = ${isNull ? 'NULL' : String(updatedVal).slice(0, 30)}`);
    } catch (err) {
      if (holder.editingCell) {
        holder.editingCell.saving = false;
        holder.editingCell.error = err.message;
      }
      showToast(`Save failed: ${err.message}`);
    } finally {
      rerenderViewer();
      if (holder.editingCell) {
        const inp = document.getElementById('dbInlineCellInput') || document.getElementById('dbInspectorEditInput');
        inp?.focus();
      }
    }
  }

  // ---- Table data editing (pgAdmin-style CRUD) ----
  function pkFilterForRow(res, ri, schemaCols = res?.schemaColumns) {
    const pkCols = (schemaCols || []).filter((c) => c.isPk);
    if (!pkCols.length) throw new Error('Table has no primary key; rows cannot be edited or deleted from the grid.');
    const row = res.rows[ri];
    if (!row) throw new Error('Row is no longer in view. Refresh and try again.');
    const filter = {};
    for (const pk of pkCols) {
      const idx = res.columns.indexOf(pk.name);
      if (idx === -1) throw new Error(`Primary key column "${pk.name}" is missing from the result.`);
      filter[pk.name] = row[idx];
    }
    return filter;
  }

  function getActiveFilters(db) {
    return (db.filters || []).filter((f) => f && f.column && f.op);
  }

  function focusRowFormField(body, name) {
    const el = name
      ? body?.querySelector(`[data-field-input="${CSS.escape(name)}"]`)
      : body?.querySelector('.db-row-form .db-field:not(.is-pk) [data-field-input]:not(:disabled)') ||
        body?.querySelector('.db-row-form [data-field-input]:not(:disabled)');
    if (el && !el.disabled) {
      el.focus({ preventScroll: false });
      if (typeof el.select === 'function' && el.tagName !== 'SELECT') el.select();
    }
  }

  function blockedByPending(db) {
    if (db?.pending?.size) {
      showToast(`Save or discard the ${db.pending.size} pending cell change(s) first.`, 'info');
      return true;
    }
    return false;
  }

  function openRowForm(tab, mode, ri = null) {
    const db = tab.db;
    const res = db?.data;
    if (!res || blockedByPending(db)) return;
    let pkFilter = null;
    if (mode === 'edit') {
      try {
        pkFilter = pkFilterForRow(res, ri);
      } catch (err) {
        showToast(err.message, 'error');
        return;
      }
    }
    const clipped = clippedKeySet(res);
    const isRedis = db.driver === 'redis' || res.driver === 'redis';
    const fields = {};
    for (const col of res.schemaColumns || []) {
      const ci = res.columns.indexOf(col.name);
      const hasSource = ri !== null && ri !== undefined && ci !== -1 && res.rows[ri];
      const raw = hasSource ? res.rows[ri][ci] : undefined;
      const isClipped = hasSource && clipped.has(`${ri}:${ci}`);
      const hasDefault = col.defaultVal != null || col.autoIncrement || col.generated;
      let f;
      const blank = () => ({
        mode: isRedis ? 'value' : hasDefault ? 'default' : col.nullable ? 'null' : 'value',
        value: '',
      });
      if (mode === 'insert') {
        f = blank();
      } else if (mode === 'duplicate' && (col.autoIncrement || col.generated || isClipped)) {
        f = blank();
        if (isClipped) f.note = 'Original value is too large to copy here.';
      } else {
        f = raw === null || raw === undefined ? { mode: 'null', value: '' } : { mode: 'value', value: String(raw) };
      }
      if (mode === 'edit') {
        f.original = { mode: f.mode, value: f.value };
        if (isClipped) {
          f.locked = true;
          f.note = 'Truncated/binary in preview — edit this column via SQL.';
        }
      }
      if (col.generated) {
        f.locked = true;
        if (mode !== 'edit') f.mode = 'default';
        f.note = 'Generated column (read-only).';
      }
      fields[col.name] = f;
    }
    if (mode === 'inspect') {
      Object.values(fields).forEach((f) => {
        f.locked = true;
      });
    }
    db.rowForm = { mode, rowIndex: ri, pkFilter, fields, saving: false, error: null };
    db.editingCell = null;
    db.confirmDelete = null;
    rerenderViewer();
  }

  function closeRowForm(tab) {
    if (!tab.db) return;
    tab.db.rowForm = null;
    rerenderViewer();
  }

  function isRowFieldChanged(f) {
    if (!f?.original) return false;
    return f.mode !== f.original.mode || (f.mode === 'value' && f.value !== f.original.value);
  }

  async function submitRowForm(tab) {
    const db = tab.db;
    const form = db?.rowForm;
    const res = db?.data;
    if (!form || form.saving || !res) return;
    const values = {};
    for (const col of res.schemaColumns || []) {
      const f = form.fields[col.name];
      if (!f || f.locked) continue;
      if (form.mode === 'edit' && !isRowFieldChanged(f)) continue;
      if (f.mode === 'default') continue;
      values[col.name] = f.mode === 'null' ? null : f.value;
    }
    if (form.mode === 'edit' && !Object.keys(values).length) {
      showToast('No changes to save');
      return;
    }
    form.saving = true;
    form.error = null;
    rerenderViewer();
    try {
      const base = {
        connId: db.connId,
        database: db.database || undefined,
        schema: db.schema,
        table: db.table,
        values,
        workspaces: getWorkspaceList(),
      };
      const result =
        form.mode === 'edit'
          ? await callTool('sidekick_db', { action: 'update_row', ...base, pkFilter: form.pkFilter })
          : await callTool('sidekick_db', { action: 'insert_row', ...base });
      db.rowForm = null;
      if (form.mode === 'edit') {
        showToast(`Saved row (${describePkFilter(form.pkFilter)})`);
      } else {
        const pkNames = (res.schemaColumns || []).filter((c) => c.isPk).map((c) => c.name);
        const row = result?.row || null;
        const pkDesc = row && pkNames.length ? describePkFilter(Object.fromEntries(pkNames.map((n) => [n, row[n]]))) : '';
        showToast(`Inserted row into ${db.table}${pkDesc ? ` (${pkDesc})` : ''}`);
      }
      await loadTableTabData(tab);
    } catch (err) {
      form.saving = false;
      form.error = err.message;
      rerenderViewer();
    }
  }

  function rowsTargetedForDelete(db) {
    if (db.selectedRows?.size) return [...db.selectedRows].sort((a, b) => a - b);
    if (db.selectedCell) return [db.selectedCell.row];
    return [];
  }

  function renderConfirmDeleteBarHtml(tableName, confirmDelete) {
    if (!confirmDelete) return '';
    const n = confirmDelete.pkFilters.length;
    const preview = confirmDelete.pkFilters.slice(0, 3).map(describePkFilter).join('; ');
    return `
      <div class="db-confirm-bar" role="alertdialog" aria-label="Confirm delete">
        <span class="db-confirm-icon">${codicon('warning')}</span>
        <span class="db-confirm-text">Delete ${n} row${n === 1 ? '' : 's'} from <code>${esc(tableName)}</code>?
          <span class="db-confirm-sub">${esc(preview)}${n > 3 ? ` and ${n - 3} more` : ''}. This action cannot be undone.</span></span>
        <span class="db-confirm-actions">
          <button type="button" class="btn-sm danger" id="btnDbConfirmDelete" ${confirmDelete.busy ? 'disabled' : ''}>${confirmDelete.busy ? 'Deleting…' : 'Delete'}</button>
          <button type="button" class="btn-sm secondary" id="btnDbCancelDelete" ${confirmDelete.busy ? 'disabled' : ''}>Cancel</button>
        </span>
      </div>`;
  }

  function requestRowsDelete({ holder, res, schemaCols }) {
    const idxs = rowsTargetedForDelete(holder);
    if (!idxs.length || !res) return false;
    try {
      const pkFilters = idxs.map((ri) => pkFilterForRow(res, ri, schemaCols));
      holder.confirmDelete = { rows: idxs, pkFilters, busy: false };
      holder.editingCell = null;
      rerenderViewer();
      return true;
    } catch (err) {
      showToast(err.message, 'error');
      return false;
    }
  }

  async function performRowsDelete({ holder, connId, database = '', schema, table, onSuccess }) {
    const pending = holder?.confirmDelete;
    if (!pending || pending.busy) return;
    pending.busy = true;
    rerenderViewer();
    try {
      const result = await callTool('sidekick_db', {
        action: 'delete_rows',
        connId,
        database: database || undefined,
        schema,
        table,
        pkFilters: pending.pkFilters,
        workspaces: getWorkspaceList(),
      });
      const n = Number(result?.affected ?? 0);
      const asked = pending.pkFilters.length;
      holder.confirmDelete = null;
      showToast(n === asked ? `Deleted ${n} row(s) from ${table}` : `Deleted ${n} of ${asked} row(s) (others were already gone)`);
      await onSuccess(pending, result);
    } catch (err) {
      pending.busy = false;
      showToast(`Delete failed: ${err.message}`);
      rerenderViewer();
    }
  }

  function handleGridRowSelection(e, holder, rows, { onRowDoubleClick } = {}) {
    if (e.target.closest('[data-row-select-all]')) {
      if (holder.selectedRows.size === rows.length) holder.selectedRows.clear();
      else holder.selectedRows = new Set(rows.map((_, i) => i));
      holder.selectedCell = null;
      holder.editingCell = null;
      rerenderViewer();
      return true;
    }
    const rowHead = e.target.closest('[data-row-select]');
    if (!rowHead) return false;
    const ri = Number(rowHead.dataset.rowSelect);
    if (!e.shiftKey && !e.metaKey && !e.ctrlKey && onRowDoubleClick && isDoubleClick(`r:${ri}`)) {
      onRowDoubleClick(ri);
      return true;
    }
    if (e.shiftKey && holder.rowAnchor != null) {
      const [a, b] = holder.rowAnchor < ri ? [holder.rowAnchor, ri] : [ri, holder.rowAnchor];
      if (!(e.metaKey || e.ctrlKey)) holder.selectedRows.clear();
      for (let i = a; i <= b; i++) holder.selectedRows.add(i);
    } else if (e.metaKey || e.ctrlKey) {
      if (holder.selectedRows.has(ri)) holder.selectedRows.delete(ri);
      else holder.selectedRows.add(ri);
      holder.rowAnchor = ri;
    } else {
      const only = holder.selectedRows.size === 1 && holder.selectedRows.has(ri);
      holder.selectedRows = only ? new Set() : new Set([ri]);
      holder.rowAnchor = ri;
    }
    holder.selectedCell = null;
    holder.editingCell = null;
    rerenderViewer();
    return true;
  }

  function requestDeleteRows(tab) {
    const db = tab.db;
    if (!db?.data || blockedByPending(db)) return;
    requestRowsDelete({ holder: db, res: db.data, schemaCols: db.data.schemaColumns });
  }

  function performDeleteRows(tab) {
    const db = tab.db;
    return performRowsDelete({
      holder: db,
      connId: db.connId,
      database: db.database,
      schema: db.schema,
      table: db.table,
      onSuccess: async (pending) => {
        if (db.rowForm?.mode === 'edit' && pending.rows.includes(db.rowForm.rowIndex)) db.rowForm = null;
        if (db.data && pending.rows.length >= db.data.rows.length && db.offset > 0) {
          db.offset = Math.max(0, db.offset - db.limit);
        }
        await loadTableTabData(tab);
      },
    });
  }

  function applyFilters(tab, filters) {
    const db = tab.db;
    db.filters = filters;
    db.offset = 0;
    loadTableTabData(tab);
  }

  // ---- Query editor (Monaco, like the IDE's own editor; plain textarea while it unpacks or in tests) ----
  function queryLanguage(driver) {
    return driver === 'mongodb' ? 'javascript' : 'sql';
  }

  function setQueryText(q, text) {
    q.sql = text;
    const ed = q.__ed;
    const model = ed?.getModel?.();
    if (model && model.getValue() !== text) {
      ed.executeEdits('sidekick', [{ range: model.getFullModelRange(), text }]);
      ed.pushUndoStop?.();
    }
    onSessionChange?.();
  }

  /** Text to run: selection, else the statement under the cursor (mode "statement"), else everything. */
  function getRunText(q, mode) {
    const full = String(q.sql || '');
    const ed = q.__ed;
    let selText = '';
    let offset = full.length;
    if (ed?.getModel?.()) {
      const model = ed.getModel();
      const sel = ed.getSelection();
      if (sel && !sel.isEmpty()) selText = model.getValueInRange(sel);
      const pos = ed.getPosition();
      if (pos) offset = model.getOffsetAt(pos);
    } else if (q.__ta && q.__ta.isConnected) {
      const ta = q.__ta;
      if (ta.selectionEnd > ta.selectionStart) selText = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      offset = ta.selectionStart ?? full.length;
    }
    if (selText.trim()) return { text: selText.trim(), scope: 'selection' };
    if (mode === 'all' || q.driver === 'redis') return { text: full.trim(), scope: 'all' };
    if (q.driver === 'mongodb') {
      // Command around the cursor: blocks separated by blank lines or ";"
      const parts = full.split(/\n\s*\n|;\s*\n/);
      let acc = 0;
      for (const p of parts) {
        const end = acc + p.length + 1;
        if (offset <= end && p.trim()) return { text: p.trim(), scope: 'statement' };
        acc = end;
      }
      return { text: full.trim(), scope: 'all' };
    }
    const stmt = statementAtOffset(full, offset, { backslashEscape: q.driver === 'mysql' });
    return { text: stmt ? stmt.text : full.trim(), scope: 'statement' };
  }

  function mountQueryEditor(tab, slot, { placeholder = '', onRun, onRunAll, onFormat } = {}) {
    const q = tab.dbQuery;
    if (!slot) return;
    const rt = getEditorRuntime();
    if (rt) {
      if (!q.__ed) {
        try {
          const monaco = rt.monaco;
          const lang = queryLanguage(q.driver);
          rt.ensureLanguage(lang);
          const key = currentThemeKey();
          if (edThemeKind !== key) {
            edThemeKind = key;
            rt.setThemeKind(currentThemeKind());
          }
          const host = document.createElement('div');
          host.className = 'db-sql-monaco sk-monaco-host';
          const uri = monaco.Uri.parse(`sidekick-db://query/${encodeURIComponent(tab.key)}.${lang === 'sql' ? 'sql' : 'js'}`);
          const model = monaco.editor.getModel(uri) || monaco.editor.createModel(q.sql || '', lang, uri);
          if (model.getValue() !== (q.sql || '')) model.setValue(q.sql || '');
          // Attach before creating Monaco so ElementSizeObserver sees live slot geometry.
          slot.innerHTML = '';
          slot.appendChild(host);
          const ed = monaco.editor.create(host, {
            model,
            automaticLayout: true,
            fixedOverflowWidgets: true,
            scrollbar: { ...MONACO_SCROLLBAR },
            minimap: { enabled: false },
            lineNumbers: 'on',
            lineNumbersMinChars: 3,
            glyphMargin: false,
            folding: true,
            scrollBeyondLastLine: false,
            fontFamily: VSCODE_EDITOR_FONT,
            fontSize: 12,
            wordWrap: 'on',
            renderLineHighlight: 'line',
            tabSize: 2,
            insertSpaces: true,
            padding: { top: 6, bottom: 6 },
            quickSuggestions: { other: true, comments: false, strings: false },
            suggestOnTriggerCharacters: true,
            wordBasedSuggestions: 'currentDocument',
            ariaLabel: q.driver === 'mongodb' ? 'Mongo shell editor' : 'SQL query editor',
            contextmenu: true,
          });
          model.onDidChangeContent(() => {
            q.sql = model.getValue();
            onSessionChange?.();
          });
          ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => q.__onRun?.());
          ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter, () => q.__onRunAll?.());
          ed.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => q.__onFormat?.());
          q.__ed = ed;
          q.__edHost = host;
          editorOwners.set(uri.toString(), { tab, q });
          registerDbCompletions(monaco);
          if (q.__focusOnMount !== false) queueMicrotask(() => ed.focus());
        } catch (err) {
          editorRuntimeFailed = true;
          q.__ed = null;
        }
      }
      if (q.__ed) {
        const model = q.__ed.getModel?.();
        // Shared sessions can update q.sql from another window: follow it unless the user is typing here
        if (model && model.getValue() !== (q.sql || '') && !q.__ed.hasTextFocus?.()) model.setValue(q.sql || '');
        q.__onRun = onRun;
        q.__onRunAll = onRunAll;
        q.__onFormat = onFormat;
        if (q.__edHost.parentElement !== slot) {
          slot.innerHTML = '';
          slot.appendChild(q.__edHost);
        }
        q.__ed.layout?.();
        return;
      }
    }
    // Fallback: plain textarea (also what tests see)
    slot.innerHTML = `<textarea id="dbSqlInput" class="db-sql-input" rows="6" placeholder="${esc(placeholder)}" spellcheck="false" aria-label="${q.driver === 'mongodb' ? 'Mongo shell editor' : 'SQL query editor'}">${esc(q.sql || '')}</textarea>`;
    const ta = slot.querySelector('#dbSqlInput');
    q.__ta = ta;
    ta.oninput = () => {
      q.sql = ta.value;
      onSessionChange?.();
    };
    ta.onkeydown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        q.sql = ta.value;
        if (e.shiftKey) onRunAll?.();
        else onRun?.();
      } else if (e.shiftKey && e.altKey && (e.key === 'F' || e.key === 'f' || e.code === 'KeyF')) {
        e.preventDefault();
        onFormat?.();
      }
    };
    if (q.__taScroll != null) ta.scrollTop = q.__taScroll;
    ta.onscroll = () => {
      q.__taScroll = ta.scrollTop;
    };
    if (!editorRuntimeFailed && hasRuntimePayload('skMonacoPayload')) {
      loadEditorRuntime()
        .then(() => {
          if (slot.isConnected) rerenderViewer();
        })
        .catch(() => {
          editorRuntimeFailed = true;
        });
    }
  }

  function disposeQueryEditor(q) {
    if (!q?.__ed) return;
    try {
      const model = q.__ed.getModel();
      if (model) editorOwners.delete(model.uri.toString());
      q.__ed.dispose();
      model?.dispose();
    } catch {
      // already disposed
    }
    q.__ed = null;
    q.__edHost = null;
  }

  function registerDbCompletions(monaco) {
    if (completionsRegistered) return;
    completionsRegistered = true;
    const K = monaco.languages.CompletionItemKind;
    monaco.languages.registerCompletionItemProvider('sql', {
      triggerCharacters: ['.', ' '],
      async provideCompletionItems(model, position) {
        const owner = editorOwners.get(model.uri.toString());
        if (!owner) return { suggestions: [] };
        const { q } = owner;
        const word = model.getWordUntilPosition(position);
        const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
        const lineBefore = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
        const full = model.getValue();
        const stmt = statementAtOffset(full, model.getOffsetAt(position), { backslashEscape: q.driver === 'mysql' });
        const refs = referencedTables(stmt?.text || '');
        const tState = dbState.tablesByConn.get(q.connId);
        const allTables = tState?.tables || [];
        const targetPgDb = q.driver === 'postgres' ? q.database || tState?.defaultDatabase || findConnection(q.connId)?.database || 'postgres' : '';
        const tables = targetPgDb ? allTables.filter((t) => (t.database || tState?.defaultDatabase) === targetPgDb) : allTables;
        const defSchema = q.driver === 'sqlite' ? 'main' : q.driver === 'mysql' ? findConnection(q.connId)?.database || '' : 'public';
        const resolveRef = (r) => {
          const t = tables.find((x) => x.name === r.table && (!r.schema || x.schema === r.schema)) || tables.find((x) => x.name.toLowerCase() === r.table.toLowerCase());
          return t ? { schema: t.schema || defSchema, table: t.name } : { schema: r.schema || defSchema, table: r.table };
        };
        const colsFor = async (r) => {
          const t = resolveRef(r);
          try {
            return { t, cols: await fetchTableColumns(q.connId, t.schema, t.table, targetPgDb) };
          } catch {
            return { t, cols: [] };
          }
        };
        const dot = /([A-Za-z_][\w$]*|"[^"]+"|`[^`]+`)\.$/.exec(lineBefore);
        if (dot) {
          const name = dot[1].replace(/^["`]|["`]$/g, '');
          const ref = refs.find((r) => r.alias === name || r.table === name);
          if (ref) {
            const { cols } = await colsFor(ref);
            return { suggestions: cols.map((c) => ({ label: c.name, kind: K.Field, detail: c.type, insertText: c.name, range, sortText: `0${c.name}` })) };
          }
          // schema.<table>
          return {
            suggestions: tables
              .filter((t) => t.schema === name)
              .map((t) => ({ label: t.name, kind: t.type === 'view' ? K.Interface : K.Struct, detail: t.type, insertText: t.name, range })),
          };
        }
        const out = [];
        const seen = new Set();
        for (const r of refs.slice(0, 6)) {
          const { t, cols } = await colsFor(r);
          for (const c of cols) {
            if (seen.has(c.name)) continue;
            seen.add(c.name);
            out.push({ label: c.name, kind: K.Field, detail: `${t.table} · ${c.type}`, insertText: c.name, range, sortText: `0${c.name}` });
          }
        }
        for (const t of tables.slice(0, 1500)) {
          const label = t.schema && t.schema !== defSchema && t.schema !== 'main' ? `${t.schema}.${t.name}` : t.name;
          out.push({ label, kind: t.type === 'view' ? K.Interface : K.Struct, detail: t.type === 'view' ? 'view' : 'table', insertText: label, range, sortText: `1${label}` });
        }
        for (const kw of SQL_KEYWORDS) out.push({ label: kw, kind: K.Keyword, insertText: kw, range, sortText: `2${kw}` });
        return { suggestions: out };
      },
    });
    monaco.languages.registerCompletionItemProvider('javascript', {
      triggerCharacters: ['.', '$'],
      provideCompletionItems(model, position) {
        const owner = editorOwners.get(model.uri.toString());
        if (!owner) return { suggestions: [] };
        const { q } = owner;
        const word = model.getWordUntilPosition(position);
        const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
        const before = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
        const dbName = q.mongoDb || findConnection(q.connId)?.database || '';
        const colls = (dbState.tablesByConn.get(q.connId)?.tables || []).filter((t) => !dbName || t.schema === dbName);
        if (/\bdb\.$/.test(before)) {
          return {
            suggestions: [
              ...colls.map((c) => ({ label: c.name, kind: K.Struct, detail: `${c.schema} · collection`, insertText: /^[A-Za-z_$][\w$]*$/.test(c.name) ? c.name : `getCollection("${c.name}")`, range })),
              ...['getCollection("")', 'stats()', 'getCollectionNames()', 'runCommand({ })', 'createCollection("")', 'getSiblingDB("")'].map((m) => ({
                label: m.replace(/\(.*$/, ''),
                kind: K.Method,
                insertText: m,
                range,
              })),
            ],
          };
        }
        if (/\bdb\.(?:[\w$]+|getCollection\([^)]*\))\.$/.test(before)) {
          return { suggestions: MONGO_COLLECTION_METHODS.map(([label, insertText, detail]) => ({ label, kind: K.Method, insertText, detail, range })) };
        }
        if (/\)\.$/.test(before)) {
          return {
            suggestions: ['sort({ })', 'limit(20)', 'skip(0)', 'project({ })', 'count()', 'explain()', 'hint({ })'].map((m) => ({ label: m.replace(/\(.*$/, ''), kind: K.Method, insertText: m, range })),
          };
        }
        const dollar = /\$[\w]*$/.test(before + word.word) || model.getLineContent(position.lineNumber)[word.startColumn - 2] === '$';
        if (dollar) {
          const r = { ...range, startColumn: Math.max(1, word.startColumn - (model.getLineContent(position.lineNumber)[word.startColumn - 2] === '$' ? 1 : 0)) };
          return { suggestions: MONGO_OPERATORS.map((op) => ({ label: op, kind: K.Operator, insertText: op, range: r })) };
        }
        return { suggestions: [] };
      },
    });
  }

  // ---- History & saved queries side panel ----
  async function loadQueryHistory(q) {
    try {
      const res = await callTool('sidekick_db', { action: 'history_list', connId: q.connId });
      q.historyData = res;
    } catch (err) {
      q.historyData = { history: [], saved: [], error: err.message };
    }
    rerenderViewer();
  }

  function renderHistoryPanelHtml(q) {
    const data = q.historyData;
    const filter = (q.historyFilter || '').toLowerCase();
    const tabSel = q.historyTab || 'recent';
    const list = !data ? null : tabSel === 'saved' ? data.saved || [] : data.history || [];
    const filtered = list ? list.filter((h) => !filter || h.sql.toLowerCase().includes(filter) || (h.name || '').toLowerCase().includes(filter)) : [];
    return `
      <aside class="db-history-panel" aria-label="Query history">
        <div class="db-history-head">
          <div class="db-subtabs">
            <button type="button" class="db-subtab ${tabSel === 'recent' ? 'is-active' : ''}" data-hist-tab="recent">Recent${data ? `<span class="db-count">${(data.history || []).length}</span>` : ''}</button>
            <button type="button" class="db-subtab ${tabSel === 'saved' ? 'is-active' : ''}" data-hist-tab="saved">Saved${data ? `<span class="db-count">${(data.saved || []).length}</span>` : ''}</button>
          </div>
          <span class="db-toolbar-spacer"></span>
          ${tabSel === 'recent' && data?.history?.length ? `<button type="button" class="db-action" id="btnHistClear" title="Clear History">${codicon('clear')}</button>` : ''}
          <button type="button" class="db-action" id="btnHistClose" title="Close">${codicon('close')}</button>
        </div>
        <input type="text" class="db-inline-filter db-history-filter" id="inpHistFilter" value="${esc(q.historyFilter || '')}" placeholder="Filter…" aria-label="Filter history" />
        ${q.saveDraft != null ? `<form class="db-history-save" id="dbHistSaveForm"><input type="text" id="inpHistSaveName" value="${esc(q.saveDraft)}" placeholder="Name this query" aria-label="Saved query name" /><button type="submit" class="btn-sm primary">Save</button><button type="button" class="btn-sm secondary" id="btnHistSaveCancel">Cancel</button></form>` : ''}
        <div class="db-history-list scroller">
          ${
            !list
              ? '<div class="db-tree-msg">Loading…</div>'
              : !filtered.length
                ? `<div class="db-tree-msg">${tabSel === 'saved' ? 'No saved queries yet. Use “Save Query” to keep one.' : 'Queries you run appear here.'}</div>`
                : filtered
                    .slice(0, 100)
                    .map((h, i) => {
                      const idx = list.indexOf(h);
                      return `<div class="db-history-item ${h.ok === false ? 'is-error' : ''}" data-hist-idx="${idx}" title="${esc(h.sql.slice(0, 600))}">
                <div class="db-history-meta">${tabSel === 'saved' ? `<strong>${esc(h.name)}</strong>` : `<span>${esc(relativeTime(h.at))}</span>${h.ms != null ? `<span>${h.ms} ms</span>` : ''}${h.ok === false ? '<span class="db-err-text">failed</span>' : ''}${h.db ? `<span>${esc(h.db)}</span>` : ''}`}
                  <span class="db-history-actions">
                    <button type="button" class="db-action" data-hist-run="${idx}" title="Run">${codicon('play')}</button>
                    ${tabSel === 'saved' ? `<button type="button" class="db-action" data-hist-del="${esc(h.id)}" title="Delete saved query">${codicon('trash')}</button>` : `<button type="button" class="db-action" data-hist-star="${idx}" title="Save query">${codicon('star-empty')}</button>`}
                  </span>
                </div>
                <code class="db-history-sql">${esc(h.sql.length > 300 ? `${h.sql.slice(0, 300)}…` : h.sql)}</code>
              </div>`;
                    })
                    .join('')
          }
        </div>
      </aside>`;
  }

  function wireHistoryPanel(tab, body) {
    const q = tab.dbQuery;
    const panel = body.querySelector('.db-history-panel');
    if (!panel) return;
    const list = () => (q.historyTab === 'saved' ? q.historyData?.saved : q.historyData?.history) || [];
    panel.onclick = async (e) => {
      const t = e.target.closest('[data-hist-tab]');
      if (t) {
        q.historyTab = t.dataset.histTab;
        rerenderViewer();
        return;
      }
      if (e.target.closest('#btnHistClose')) {
        q.sidePanel = null;
        rerenderViewer();
        return;
      }
      if (e.target.closest('#btnHistClear')) {
        q.historyData = await callTool('sidekick_db', { action: 'history_clear', connId: q.connId }).catch(() => q.historyData);
        rerenderViewer();
        return;
      }
      if (e.target.closest('#btnHistSaveCancel')) {
        q.saveDraft = null;
        rerenderViewer();
        return;
      }
      const del = e.target.closest('[data-hist-del]');
      if (del) {
        q.historyData = await callTool('sidekick_db', { action: 'saved_query_delete', id: del.dataset.histDel, connId: q.connId }).catch((err) => {
          showToast(err.message, 'error');
          return q.historyData;
        });
        rerenderViewer();
        return;
      }
      const star = e.target.closest('[data-hist-star]');
      if (star) {
        const h = list()[Number(star.dataset.histStar)];
        if (h) {
          q.saveDraft = '';
          q.saveDraftSql = h.sql;
          rerenderViewer();
          body.querySelector('#inpHistSaveName')?.focus();
        }
        return;
      }
      const run = e.target.closest('[data-hist-run]');
      if (run) {
        const h = list()[Number(run.dataset.histRun)];
        if (h) {
          setQueryText(q, h.sql);
          if (h.db && q.driver === 'mongodb') q.mongoDb = h.db;
          else if (h.db && q.driver === 'postgres') q.database = h.db;
          runQueryTab(tab, { mode: 'all' });
        }
        return;
      }
      const item = e.target.closest('[data-hist-idx]');
      if (item) {
        const h = list()[Number(item.dataset.histIdx)];
        if (h) {
          setQueryText(q, h.sql);
          if (h.db && q.driver === 'mongodb') q.mongoDb = h.db;
          else if (h.db && q.driver === 'postgres') q.database = h.db;
          rerenderViewer();
          q.__ed?.focus();
        }
      }
    };
    const f = panel.querySelector('#inpHistFilter');
    if (f) {
      f.oninput = () => {
        const pos = f.selectionStart;
        q.historyFilter = f.value;
        rerenderViewer();
        const nf = body.querySelector('#inpHistFilter');
        if (nf) {
          nf.focus();
          try {
            nf.setSelectionRange(pos, pos);
          } catch {}
        }
      };
    }
    const saveForm = panel.querySelector('#dbHistSaveForm');
    if (saveForm) {
      const nameEl = saveForm.querySelector('#inpHistSaveName');
      nameEl.oninput = () => {
        q.saveDraft = nameEl.value;
      };
      saveForm.onsubmit = async (e) => {
        e.preventDefault();
        try {
          q.historyData = await callTool('sidekick_db', {
            action: 'saved_query_save',
            name: nameEl.value,
            sql: q.saveDraftSql || q.sql,
            connId: q.connId,
            driver: q.driver,
          });
          q.saveDraft = null;
          q.historyTab = 'saved';
          showToast('Saved query', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
        rerenderViewer();
      };
    }
  }

  function toggleHistoryPanel(q, { save = false } = {}) {
    if (save) {
      q.sidePanel = 'history';
      q.saveDraft = '';
      q.saveDraftSql = q.sql;
    } else {
      q.sidePanel = q.sidePanel === 'history' ? null : 'history';
    }
    if (q.sidePanel && !q.historyData) loadQueryHistory(q);
    rerenderViewer();
  }

  const REDIS_DANGER = /^(FLUSHALL|FLUSHDB|SHUTDOWN|DEBUG|CONFIG\s+SET|CONFIG\s+RESETSTAT|SCRIPT\s+FLUSH|CLUSTER\s+RESET|SWAPDB)\b/i;

  function assessRun(q, text) {
    const conn = findConnection(q.connId);
    const production = conn?.envTag === 'production';
    if (q.driver === 'redis') {
      const danger = REDIS_DANGER.test(text) ? [`${text.split(/\s+/).slice(0, 2).join(' ').toUpperCase()} on ${conn?.label || 'this server'}`] : [];
      const isRead = /^(GET|MGET|HGET|HGETALL|HKEYS|HVALS|HLEN|LRANGE|LLEN|SMEMBERS|SCARD|ZRANGE|ZCARD|ZSCORE|SCAN|HSCAN|SSCAN|ZSCAN|TYPE|TTL|PTTL|EXISTS|INFO|PING|DBSIZE|STRLEN|XRANGE|XLEN|TIME|MEMORY\s+USAGE|OBJECT)\b/i.test(text);
      return { dangers: danger, needsConfirm: danger.length > 0 || (production && !isRead), production };
    }
    if (q.driver === 'mongodb') {
      const dangers = [];
      for (const line of text.split(/\n\s*\n|;\s*\n/)) {
        const t = line.trim();
        if (/\.(drop|dropDatabase|dropIndexes)\(\s*\)/.test(t)) dangers.push(t.slice(0, 80));
        else if (/\.(deleteMany|updateMany|remove)\(\s*(\{\s*\})?\s*[,)]/.test(t)) dangers.push(`${t.slice(0, 80)} (empty filter: every document)`);
      }
      const writes = /\.(insert|update|replace|delete|remove|drop|createIndex|dropIndex|renameCollection|findOneAnd|bulkWrite|createCollection)/.test(text);
      return { dangers, needsConfirm: dangers.length > 0 || (production && writes), production };
    }
    const stmts = splitSqlWithRanges(text, { backslashEscape: q.driver === 'mysql' }).map((s) => s.text);
    const { writes, dangers } = analyzeSqlStatements(stmts);
    return { dangers, needsConfirm: dangers.length > 0 || (production && writes > 0), production, statements: stmts.length };
  }

  async function runQueryTab(tab, { mode = 'statement', explain = false, confirmed = false, text: forcedText = null, scope: forcedScope = null } = {}) {
    const q = tab.dbQuery;
    if (!q || q.running) return;
    if (q.__ta?.isConnected) q.sql = q.__ta.value;
    let { text, scope } = forcedText != null ? { text: forcedText, scope: forcedScope || 'all' } : getRunText(q, mode);
    if (!text) {
      q.error = q.driver === 'mongodb' ? 'Write a mongosh command to run, e.g. db.users.find({})' : q.driver === 'redis' ? 'Write a Redis command to run.' : 'Write a SQL query to run.';
      rerenderViewer();
      return;
    }
    if (explain) {
      const stmt = statementAtOffset(text, 0)?.text || text;
      text = q.driver === 'sqlite' ? `EXPLAIN QUERY PLAN ${stmt}` : q.driver === 'postgres' ? `EXPLAIN (VERBOSE, COSTS) ${stmt}` : `EXPLAIN ${stmt}`;
    }
    if (!confirmed && !explain) {
      const a = assessRun(q, text);
      if (a.needsConfirm) {
        q.confirmRun = { text, mode, scope, dangers: a.dangers, production: a.production };
        rerenderViewer();
        return;
      }
    }
    q.confirmRun = null;
    const statements = q.driver === 'redis' || q.driver === 'mongodb' || explain ? 1 : splitSqlWithRanges(text, { backslashEscape: q.driver === 'mysql' }).length;
    const multi = q.driver === 'mongodb' ? scope === 'all' && text.split(/\n\s*\n|;\s*\n/).filter((x) => x.trim()).length > 1 : statements > 1;
    q.running = true;
    q.error = null;
    q.selectedCell = null;
    q.selectedRows = new Set();
    q.confirmDelete = null;
    q.rowAnchor = null;
    q.runScope = scope;
    rerenderViewer();
    try {
      const res = await callTool('sidekick_db', {
        action: multi ? 'run_script' : 'run_query',
        connId: q.connId,
        sql: text,
        limit: q.limit,
        readOnly: explain || undefined,
        database: q.driver === 'postgres' ? q.database || undefined : undefined,
        mongoDb: q.driver === 'mongodb' ? q.mongoDb || undefined : undefined,
        workspaces: getWorkspaceList(),
      });
      if (multi) {
        q.results = (res.results || []).map((r) => ({ ...r }));
        q.activeResult = Math.max(0, q.results.findIndex((r) => r.error) >= 0 ? q.results.findIndex((r) => r.error) : q.results.length - 1);
        const cur = q.results[q.activeResult];
        q.result = cur && !cur.error ? cur : null;
        q.resultSql = cur?.statement || text;
        q.error = cur?.error ? `Statement ${q.activeResult + 1} of ${res.statements}: ${cur.error}` : null;
        if (res.db) q.mongoDb = res.db;
      } else {
        q.results = null;
        q.result = { ...res, statement: text, explain };
        q.resultSql = text;
        q.error = null;
        if (q.driver === 'mongodb' && res.useDb) q.mongoDb = res.useDb;
        else if (q.driver === 'mongodb' && res.db) q.mongoDb = res.db;
      }
      q.edit = null;
      q.editingCell = null;
      q.resultView = q.resultView || 'grid';
    } catch (err) {
      q.error = err.message;
    } finally {
      q.running = false;
      if (q.sidePanel === 'history') loadQueryHistory(q);
      else q.historyData = null;
      rerenderViewer();
      rerenderStatus?.();
    }
    if (q.result && !q.error && q.driver !== 'mongodb' && q.driver !== 'redis') resolveQueryEditTarget(q);
    if (q.driver !== 'mongodb' && q.driver !== 'redis' && q.result?.command && /^(CREATE|DROP|ALTER|RENAME)/i.test(q.result.command)) {
      if (q.driver === 'postgres' && q.database && dbState.tablesByConn.get(q.connId)?.databases) {
        loadPgDbTables(q.connId, q.database, { force: true });
      } else {
        loadTablesForConnection(q.connId, { force: true });
      }
    }
  }

  function renderConfirmRunHtml(q) {
    const c = q.confirmRun;
    if (!c) return '';
    const head = c.dangers.length ? 'This can destroy data' : 'Production connection';
    return `
      <div class="db-confirm-bar is-danger" role="alertdialog" aria-label="Confirm run">
        <span class="db-confirm-icon">${codicon('warning')}</span>
        <span class="db-confirm-text"><strong>${head}.</strong>
          <span class="db-confirm-sub">${c.dangers.length ? c.dangers.slice(0, 3).map(esc).join('<br/>') : `${esc(findConnection(q.connId)?.label || '')} is tagged as production and this changes data.`}</span></span>
        <span class="db-confirm-actions">
          <button type="button" class="btn-sm danger" id="btnDbConfirmRun">Run anyway</button>
          <button type="button" class="btn-sm secondary" id="btnDbCancelRun">Cancel</button>
        </span>
      </div>`;
  }

  function runConfirmed(tab, c) {
    return runQueryTab(tab, { mode: c.mode, confirmed: true, text: c.text, scope: c.scope });
  }

  function wireEditorResizer(body, q) {
    const handle = body.querySelector('.db-sql-resizer');
    const wrap = body.querySelector('.db-sql-editor-wrap');
    if (!handle || !wrap) return;
    let startY = 0;
    let startH = 0;
    wireSashDrag(handle, {
      start: (e) => {
        startY = e.clientY;
        startH = wrap.getBoundingClientRect().height;
      },
      move: (ev) => {
        const h = Math.max(70, Math.min(window.innerHeight * 0.75, startH + ev.clientY - startY));
        q.editorHeight = Math.round(h);
        wrap.style.height = `${q.editorHeight}px`;
      },
      end: () => onSessionChange?.(),
    });
  }

  // pgAdmin-style: results of a plain single-table SELECT that include the primary key are editable in place.
  async function resolveQueryEditTarget(q) {
    const res = q.result;
    const target = res?.columns?.length ? detectSingleTableSelect(q.resultSql, q.driver) : null;
    if (!target) return;
    const conn = findConnection(q.connId);
    const schema =
      target.schema || (q.driver === 'sqlite' ? 'main' : q.driver === 'mysql' ? conn?.database || 'public' : 'public');
    const database = q.driver === 'postgres' ? q.database || conn?.database || '' : '';
    const token = (q.editToken = (q.editToken || 0) + 1);
    q.edit = { database, schema, table: target.table, loading: true, columns: [], pkOk: false, reason: '' };
    try {
      const sch = await callTool('sidekick_db', {
        action: 'table_schema',
        connId: q.connId,
        database: database || undefined,
        schema,
        table: target.table,
        workspaces: getWorkspaceList(),
      });
      if (q.editToken !== token || q.result !== res) return;
      const columns = sch?.columns || [];
      const pkCols = columns.filter((c) => c.isPk);
      const dupCols = res.columns.filter((c, i) => res.columns.indexOf(c) !== i);
      let reason = '';
      if (!columns.length) reason = `Table ${target.table} not found`;
      else if (!pkCols.length) reason = `${target.table} has no primary key`;
      else if (dupCols.length) reason = 'Result has duplicate column names';
      else {
        const missing = pkCols.filter((pk) => !res.columns.includes(pk.name)).map((pk) => pk.name);
        if (missing.length) reason = `Add ${missing.join(', ')} to the SELECT to edit`;
      }
      q.edit = { database, schema, table: target.table, loading: false, columns, pkOk: !reason, reason };
    } catch (err) {
      if (q.editToken !== token) return;
      q.edit = { database, schema, table: target.table, loading: false, columns: [], pkOk: false, reason: err.message };
    }
    rerenderViewer();
  }

  function openTablePreview(conn, tableObj) {
    dbState.selectedTableKey = tableSelectionKey(conn.id, tableObj.schema, tableObj.name, tableObj.database || '');
    const tab = openDbTableTabInWorkbench(conn, tableObj);
    if (tab?.db && Array.isArray(tableObj.filters)) {
      tab.db.filters = tableObj.filters;
      tab.db.showFilters = tableObj.filters.length > 0;
      tab.db.offset = 0;
      tab.db.selectedCell = null;
      tab.db.selectedRows = new Set();
      loadTableTabData(tab, { force: true });
    } else if (tab && !tab.db?.data && !tab.loading) {
      loadTableTabData(tab);
    }
    rerenderSidebar();
  }

  function openQueryRunner(conn, initialSql = '', opts = {}) {
    openDbQueryTabInWorkbench(conn, initialSql, opts);
  }

  function ensureMonitorState(q) {
    if (!q.monitor) {
      q.monitor = {
        sessionId: null,
        status: 'stopped', // 'starting' | 'running' | 'stopped'
        cursor: 0,
        events: [],
        error: null,
        dbFilter: 'all',
        textFilter: '',
        paused: false,
        pollTimer: null,
        selectedSeq: null,
        selectedEv: null,
        scrollTop: 0,
        frozenSeq: null,
        detailExpanded: false,
      };
    }
    return q.monitor;
  }

  function stopMonitorTimer(m) {
    if (m?.pollTimer) {
      clearInterval(m.pollTimer);
      m.pollTimer = null;
    }
  }

  async function stopRedisMonitorTab(tab) {
    const q = tab?.dbQuery;
    if (!q?.monitor) return;
    const m = q.monitor;
    stopMonitorTimer(m);
    const sid = m.sessionId;
    m.sessionId = null;
    m.status = 'stopped';
    rerenderViewer();
    rerenderStatus?.();
    if (sid) {
      try {
        await callTool('sidekick_db', { action: 'redis_monitor_stop', sessionId: sid });
      } catch {}
    }
  }

  async function startRedisMonitorTab(tab) {
    const q = tab?.dbQuery;
    if (!q) return;
    const m = ensureMonitorState(q);
    if (m.status === 'starting' || m.status === 'running') return;
    stopMonitorTimer(m);
    m.status = 'starting';
    m.error = null;
    m.cursor = 0;
    rerenderViewer();
    rerenderStatus?.();
    try {
      const res = await callTool('sidekick_db', {
        action: 'redis_monitor_start',
        connId: q.connId,
        workspaces: getWorkspaceList(),
      });
      if (m.status !== 'starting') {
        if (res?.sessionId) {
          callTool('sidekick_db', { action: 'redis_monitor_stop', sessionId: res.sessionId }).catch(() => {});
        }
        return;
      }
      m.sessionId = res.sessionId;
      m.status = res.status || 'running';
      m.cursor = res.cursor || 0;
      m.pollTimer = setInterval(() => pollRedisMonitorTab(tab), 500);
    } catch (err) {
      m.status = 'stopped';
      m.error = err.message;
    } finally {
      rerenderViewer();
      rerenderStatus?.();
    }
  }

  async function pollRedisMonitorTab(tab) {
    const q = tab?.dbQuery;
    const m = q?.monitor;
    if (!m || !m.sessionId || m.status !== 'running' || m._polling) return;
    m._polling = true;
    try {
      const res = await callTool('sidekick_db', {
        action: 'redis_monitor_poll',
        sessionId: m.sessionId,
        since: m.cursor,
      });
      let changed = false;
      if (Array.isArray(res?.events) && res.events.length) {
        m.events.push(...res.events);
        if (m.events.length > 1000) {
          m.events.splice(0, m.events.length - 1000);
        }
        changed = true;
      }
      if (typeof res?.cursor === 'number' && res.cursor > m.cursor) {
        m.cursor = res.cursor;
      }
      if (res?.status && res.status !== m.status) {
        m.status = res.status;
        if (res.error) m.error = res.error;
        stopMonitorTimer(m);
        m.sessionId = null;
        rerenderViewer();
        rerenderStatus?.();
        return;
      }
      if (changed) {
        patchRedisMonitorDom(tab);
        rerenderStatus?.();
      }
    } catch (err) {
      m.status = 'stopped';
      m.error = err.message;
      stopMonitorTimer(m);
      m.sessionId = null;
      rerenderViewer();
      rerenderStatus?.();
    } finally {
      m._polling = false;
    }
  }

  function openRedisMonitor(conn) {
    const tab = openDbQueryTabInWorkbench(conn, '', { mode: 'monitor' });
    if (tab) startRedisMonitorTab(tab);
  }

  function disposeDbQueryTab(tab) {
    const q = tab?.dbQuery;
    disposeQueryEditor(q);
    if (q?.monitor) {
      stopMonitorTimer(q.monitor);
      const sid = q.monitor.sessionId;
      q.monitor.sessionId = null;
      q.monitor.status = 'stopped';
      if (sid) {
        callTool('sidekick_db', { action: 'redis_monitor_stop', sessionId: sid }).catch(() => {});
      }
    }
  }

  function getSidebarHeaderActionsHtml() {
    return `
      <button type="button" class="icon-btn" id="actDbAdd" title="Add Database Connection" aria-label="Add Database Connection">${DB_ICONS.add}</button>
      <button type="button" class="icon-btn" id="actDbRefresh" title="Refresh Connections (.env &amp; SQLite)" aria-label="Refresh Database Connections">${ICONS.refresh}</button>
      <button type="button" class="icon-btn" id="actDbMore" title="Import URI / pgAdmin / DBeaver..." aria-label="Database Import Options">${ICONS.ellipsis}</button>
    `;
  }

  function bindSidebarHeaderActions() {
    const addBtn = document.getElementById('actDbAdd');
    if (addBtn) {
      addBtn.onclick = () => {
        if (dbState.sidebarPanel === 'add') closeInlinePanel();
        else openAddForm();
      };
    }
    const refBtn = document.getElementById('actDbRefresh');
    if (refBtn) {
      refBtn.onclick = async () => {
        await refreshConnections({ silent: false });
        for (const connId of dbState.expandedConns) {
          if (findConnection(connId)) {
            loadTablesForConnection(connId, { force: true });
          }
        }
      };
    }
    const moreBtn = document.getElementById('actDbMore');
    if (moreBtn) {
      moreBtn.onclick = (e) => {
        e.stopPropagation();
        openMenu(moreBtn, [
          { label: 'Import URI / pgAdmin / DBeaver…', onClick: () => openImportPanel() },
          { label: 'Add Database Connection…', onClick: () => openAddForm() },
        ]);
      };
    }
  }

  function renderConnFormHtml() {
    const d = dbState.formDraft;
    if (!d) return '';
    const isEdit = dbState.sidebarPanel === 'edit';
    const busy = dbState.formBusy || dbState.formTesting;
    return `
      <form id="dbConnForm" class="hosts-form db-conn-form" novalidate>
        <div class="hosts-form-title">${isEdit ? 'Edit Connection' : 'Add Database Connection'}</div>

        <label class="hosts-field">
          <span>Connection URI (optional)</span>
          <div class="db-uri-row">
            <input type="text" id="dbFieldUri" class="sk-sensitive" value="${esc(d.uri)}" placeholder="postgresql:// | mysql:// | mongodb:// | redis:// | sqlite:" autocomplete="off" spellcheck="false" />
            <button type="button" class="btn-sm secondary" id="btnDbParseUri">Parse</button>
          </div>
        </label>

        <div class="hosts-field-row even">
          <label class="hosts-field">
            <span>Driver</span>
            <select id="dbFieldDriver" class="hosts-select">
              <option value="postgres" ${d.driver === 'postgres' ? 'selected' : ''}>PostgreSQL</option>
              <option value="mysql" ${d.driver === 'mysql' ? 'selected' : ''}>MySQL / MariaDB</option>
              <option value="mongodb" ${d.driver === 'mongodb' ? 'selected' : ''}>MongoDB</option>
              <option value="redis" ${d.driver === 'redis' ? 'selected' : ''}>Redis</option>
              <option value="sqlite" ${d.driver === 'sqlite' ? 'selected' : ''}>SQLite</option>
            </select>
          </label>
          <label class="hosts-field">
            <span>Label</span>
            <input type="text" id="dbFieldLabel" value="${esc(d.label)}" placeholder="Local DB" autocomplete="off" />
          </label>
        </div>

        ${
          d.driver === 'sqlite'
            ? `
          <label class="hosts-field">
            <span>SQLite File Path</span>
            <input type="text" id="dbFieldFilePath" value="${esc(d.filePath)}" placeholder="/path/to/database.sqlite" autocomplete="off" spellcheck="false" />
          </label>`
            : `
          <div class="hosts-field-row">
            <label class="hosts-field">
              <span>${d.driver === 'mongodb' ? (d.srv ? 'SRV Host' : 'Host(s)') : 'Host'}</span>
              <input type="text" id="dbFieldHost" class="sk-sensitive" value="${esc(d.host)}" placeholder="${d.driver === 'redis' ? '127.0.0.1' : d.driver === 'mongodb' ? (d.srv ? 'cluster0.xxxx.mongodb.net' : 'localhost or h1:27017,h2:27017') : 'localhost'}" autocomplete="off" spellcheck="false" />
            </label>
            ${
              d.driver === 'mongodb' && (d.srv || String(d.host || '').includes(','))
                ? ''
                : `<label class="hosts-field">
              <span>Port</span>
              <input type="number" id="dbFieldPort" value="${esc(d.port)}" placeholder="${defaultPortForDriver(d.driver)}" min="1" max="65535" />
            </label>`
            }
          </div>
          <div class="hosts-field-row even">
            <label class="hosts-field">
              <span>${d.driver === 'redis' ? 'DB Index' : d.driver === 'mongodb' ? 'Default Database' : 'Database'}</span>
              <input type="text" id="dbFieldDatabase" value="${esc(d.database)}" placeholder="${d.driver === 'redis' ? '0' : d.driver === 'mysql' ? 'mydb' : d.driver === 'mongodb' ? 'Optional (all databases)' : 'postgres'}" autocomplete="off" spellcheck="false" />
            </label>
            <label class="hosts-field">
              <span>Username</span>
              <input type="text" id="dbFieldUsername" class="sk-sensitive" value="${esc(d.username)}" placeholder="${d.driver === 'redis' || d.driver === 'mongodb' ? 'Optional' : d.driver === 'mysql' ? 'root' : 'postgres'}" autocomplete="off" spellcheck="false" />
            </label>
          </div>
          ${
            d.driver === 'mongodb'
              ? `<label class="hosts-field">
            <span>Options (query string)</span>
            <input type="text" id="dbFieldOptions" class="sk-sensitive" value="${esc(d.options || '')}" placeholder="authSource=admin&amp;replicaSet=rs0" autocomplete="off" spellcheck="false" />
          </label>`
              : ''
          }
          <div class="hosts-field">
            <label for="dbFieldPassword">Password (stored in OS Credential Store)</label>
            <div class="db-password-wrap">
              <input type="${dbState.showFormPassword ? 'text' : 'password'}" id="dbFieldPassword" value="${esc(d.password)}" placeholder="${d.hasPassword ? 'Saved in Credential Store (leave blank to keep)' : 'Optional'}" autocomplete="new-password" />
              <button type="button" class="db-password-toggle" id="btnDbTogglePassword" title="${dbState.showFormPassword ? 'Hide password' : 'Show password'}" aria-label="${dbState.showFormPassword ? 'Hide password' : 'Show password'}" aria-pressed="${dbState.showFormPassword ? 'true' : 'false'}">${dbState.showFormPassword ? DB_ICONS.eyeClosed : DB_ICONS.view}</button>
            </div>
          </div>`
        }

        <div class="${d.driver !== 'sqlite' ? 'hosts-field-row even' : ''}">
          <label class="hosts-field">
            <span>Environment</span>
            <select id="dbFieldEnvTag" class="hosts-select">
              ${[['', 'None'], ['local', 'Local'], ['dev', 'Development'], ['staging', 'Staging'], ['production', 'Production']]
                .map(([v, l]) => `<option value="${v}" ${(d.envTag || '') === v ? 'selected' : ''}>${l}</option>`)
                .join('')}
            </select>
          </label>
          ${
            d.driver !== 'sqlite'
              ? `<label class="hosts-field">
            <span>SSH Tunnel (optional)</span>
            <select id="dbFieldSshHost" class="hosts-select">
              <option value="">Direct</option>
              ${(getSshHosts?.() || [])
                .map(
                  (h) =>
                    `<option value="${esc(h.id)}" ${d.sshHostId === h.id ? 'selected' : ''}>${esc(h.label || h.hostname)} (${esc(h.username ? `${h.username}@${h.hostname}` : h.hostname)})</option>`,
                )
                .join('')}
            </select>
          </label>`
              : ''
          }
        </div>

        <div class="db-check-row">
          ${
            d.driver !== 'sqlite'
              ? `<label class="db-checkbox"><input type="checkbox" id="dbFieldSsl" ${d.ssl ? 'checked' : ''} /> ${d.driver === 'mongodb' ? 'TLS' : 'Require SSL'}</label>`
              : ''
          }
          ${d.driver === 'mongodb' ? `<label class="db-checkbox"><input type="checkbox" id="dbFieldSrv" ${d.srv ? 'checked' : ''} /> DNS seed list (+srv)</label>` : ''}
          <label class="db-checkbox"><input type="checkbox" id="dbFieldReadOnly" ${d.readOnly ? 'checked' : ''} /> Read-only (block writes)</label>
          ${
            d.driver !== 'sqlite' && d.hasPassword
              ? `<label class="db-checkbox"><input type="checkbox" id="dbFieldClearPass" ${d.clearPassword ? 'checked' : ''} /> Clear saved password</label>`
              : ''
          }
        </div>

        ${
          dbState.formTestResult
            ? `<div class="db-form-test-status ${dbState.formTestResult.ok ? 'is-ok' : 'is-error'}" role="status">${esc(dbState.formTestResult.message)}</div>`
            : ''
        }
        ${dbState.formError ? `<div class="hosts-error" role="alert">${esc(dbState.formError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${busy ? 'disabled' : ''}>${dbState.formBusy ? 'Saving…' : 'Save'}</button>
          <button type="button" class="btn-sm secondary" id="btnDbTestForm" ${busy ? 'disabled' : ''}>${dbState.formTesting ? 'Testing…' : 'Test Connection'}</button>
          <button type="button" class="btn-sm secondary" id="btnDbCancelForm" ${dbState.formBusy ? 'disabled' : ''}>Cancel</button>
        </div>
      </form>
    `;
  }

  function renderImportPanelHtml() {
    return `
      <form id="dbImportForm" class="hosts-form" novalidate>
        <div class="hosts-form-title">Import Database Connections</div>
        <label class="hosts-field">
          <span>Format</span>
          <select id="dbImportFormat" class="hosts-select">
            <option value="uri" ${dbState.importFormat === 'uri' ? 'selected' : ''}>Connection URI (one per line)</option>
            <option value="pgadmin" ${dbState.importFormat === 'pgadmin' ? 'selected' : ''}>pgAdmin 4 (servers.json)</option>
            <option value="dbeaver" ${dbState.importFormat === 'dbeaver' ? 'selected' : ''}>DBeaver (data-sources.json)</option>
          </select>
        </label>
        <div class="db-import-file-row">
          <input type="file" id="dbImportFileInput" accept=".json,.txt,.env" hidden />
          <button type="button" class="btn-sm secondary" id="btnDbPickImportFile">Load from file...</button>
        </div>
        <label class="hosts-field">
          <span>Content</span>
          <textarea id="dbImportText" class="hosts-textarea" rows="4" placeholder="${
            dbState.importFormat === 'uri'
              ? 'postgresql://user:pass@localhost:5432/app\nmysql://root:pass@localhost:3306/app\nredis://127.0.0.1:6379/0\nsqlite:///path/to/dev.db'
              : 'Paste exported JSON here...'
          }" spellcheck="false">${esc(dbState.importText)}</textarea>
        </label>
        ${dbState.importError ? `<div class="hosts-error" role="alert">${esc(dbState.importError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${dbState.importBusy ? 'disabled' : ''}>${dbState.importBusy ? 'Importing...' : 'Import'}</button>
          <button type="button" class="btn-sm secondary" id="btnDbCancelImport">Cancel</button>
        </div>
      </form>
    `;
  }

  function openRedisAddForm(conn) {
    dbState.confirmDeleteId = null;
    dbState.formError = null;
    dbState.sidebarPanel = 'redis-add';
    dbState.sidebarScrollTop = 0;
    dbState.redisAddDraft = {
      connId: conn.id,
      connLabel: conn.label,
      key: '',
      keyType: 'string',
      ttl: '',
      field: '',
      member: '',
      score: '0',
      value: '',
    };
    rerenderSidebar();
  }

  function renderRedisAddFormHtml() {
    const d = dbState.redisAddDraft;
    if (!d) return '';
    return `
      <form id="dbRedisAddForm" class="hosts-form" novalidate>
        <div class="hosts-form-title">New Redis Key · ${esc(d.connLabel || '')}</div>
        <label class="hosts-field">
          <span>Key Name</span>
          <input type="text" id="dbRedisAddKey" value="${esc(d.key)}" placeholder="e.g. user:100 or session:abc" autocomplete="off" spellcheck="false" />
        </label>
        <div class="hosts-field-row">
          <label class="hosts-field">
            <span>Type</span>
            <select id="dbRedisAddType" class="hosts-select">
              <option value="string" ${d.keyType === 'string' ? 'selected' : ''}>String</option>
              <option value="hash" ${d.keyType === 'hash' ? 'selected' : ''}>Hash</option>
              <option value="list" ${d.keyType === 'list' ? 'selected' : ''}>List</option>
              <option value="set" ${d.keyType === 'set' ? 'selected' : ''}>Set</option>
              <option value="zset" ${d.keyType === 'zset' ? 'selected' : ''}>Sorted Set</option>
            </select>
          </label>
          <label class="hosts-field">
            <span>TTL (seconds, optional)</span>
            <input type="number" id="dbRedisAddTtl" value="${esc(d.ttl)}" placeholder="No limit" min="1" />
          </label>
        </div>
        ${
          d.keyType === 'hash'
            ? `<label class="hosts-field">
                <span>Initial Field</span>
                <input type="text" id="dbRedisAddField" value="${esc(d.field)}" placeholder="field_name" autocomplete="off" spellcheck="false" />
              </label>`
            : ''
        }
        ${
          d.keyType === 'set' || d.keyType === 'zset'
            ? `<div class="hosts-field-row">
                <label class="hosts-field" style="flex:2">
                  <span>Initial Member</span>
                  <input type="text" id="dbRedisAddMember" value="${esc(d.member)}" placeholder="member" autocomplete="off" spellcheck="false" />
                </label>
                ${
                  d.keyType === 'zset'
                    ? `<label class="hosts-field" style="flex:1">
                        <span>Score</span>
                        <input type="number" step="any" id="dbRedisAddScore" value="${esc(d.score)}" placeholder="0" />
                      </label>`
                    : ''
                }
              </div>`
            : ''
        }
        ${
          d.keyType === 'string' || d.keyType === 'hash' || d.keyType === 'list'
            ? `<label class="hosts-field">
                <span>${d.keyType === 'list' ? 'Initial Item' : 'Value'}</span>
                <textarea id="dbRedisAddValue" class="hosts-textarea" rows="3" placeholder="${d.keyType === 'string' ? 'Plain text or JSON...' : 'Value'}" spellcheck="false">${esc(d.value)}</textarea>
              </label>`
            : ''
        }
        ${dbState.formError ? `<div class="hosts-error" role="alert">${esc(dbState.formError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${dbState.formBusy ? 'disabled' : ''}>${dbState.formBusy ? 'Creating...' : 'Create Key'}</button>
          <button type="button" class="btn-sm secondary" id="btnDbCancelRedisAdd">Cancel</button>
        </div>
      </form>
    `;
  }

  async function submitRedisAddForm() {
    const d = dbState.redisAddDraft;
    if (!d || dbState.formBusy) return;
    dbState.formError = null;
    if (!d.key.trim()) {
      dbState.formError = 'Key name is required.';
      rerenderSidebar();
      return;
    }
    dbState.formBusy = true;
    rerenderSidebar();
    try {
      const ttlNum = d.ttl.trim() ? Number(d.ttl.trim()) : null;
      await callTool('sidekick_db', {
        action: 'redis_action',
        op: 'create_key',
        connId: d.connId,
        table: d.key.trim(),
        keyType: d.keyType,
        ttl: ttlNum && Number.isFinite(ttlNum) ? Math.floor(ttlNum) : null,
        field: d.field,
        member: d.member,
        score: d.score !== '' ? Number(d.score) : 0,
        value: d.value,
        workspaces: getWorkspaceList(),
      });
      const createdKey = d.key.trim();
      const conn = findConnection(d.connId);
      dbState.sidebarPanel = null;
      dbState.redisAddDraft = null;
      dbState.expandedConns.add(d.connId);
      showToast(`Created key "${createdKey}"`);
      await loadTablesForConnection(d.connId, { force: true });
      if (conn) {
        openTablePreview(conn, { schema: `db${conn.database || '0'}`, name: createdKey });
      }
    } catch (err) {
      dbState.formError = err.message;
      rerenderSidebar();
    } finally {
      dbState.formBusy = false;
    }
  }

  function matchesRedisKeyFilter(item, rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) return true;
    const lower = q.toLowerCase();
    if (lower.startsWith('type:')) {
      const t = lower.slice(5).trim();
      return !t || String(item.type || '').toLowerCase().includes(t);
    }
    if (q.includes('*') || q.includes('?')) {
      const escRe = q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      try {
        return new RegExp(`^${escRe}$`, 'i').test(item.name);
      } catch {
        // fallback to substring
      }
    }
    return item.name.toLowerCase().includes(lower) || String(item.type || '').toLowerCase().includes(lower);
  }

  function toRedisScanPattern(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q || q.toLowerCase().startsWith('type:')) return '*';
    if (q.includes('*') || q.includes('?')) return q;
    return `*${q}*`;
  }

  async function searchRedisKeysOnServer(connId, rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) {
      dbState.redisSearchByConn.delete(connId);
      rerenderSidebar();
      return;
    }
    const pattern = toRedisScanPattern(q);
    if (pattern === '*') {
      dbState.redisSearchByConn.delete(connId);
      rerenderSidebar();
      return;
    }
    const prev = dbState.redisSearchByConn.get(connId);
    dbState.redisSearchByConn.set(connId, {
      query: q,
      pattern,
      loading: true,
      error: null,
      tables: prev?.tables || [],
      hasMore: false,
    });
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_db', {
        action: 'list_tables',
        connId,
        pattern,
        maxKeys: 2000,
        workspaces: getWorkspaceList(),
      });
      // Ignore stale response if user changed the filter while request was in-flight
      const latest = (dbState.tableFilterByConn.get(connId) || '').trim();
      if (latest !== q) return;
      dbState.redisSearchByConn.set(connId, {
        query: q,
        pattern,
        loading: false,
        error: null,
        tables: Array.isArray(res.tables) ? res.tables : [],
        hasMore: Boolean(res.hasMore),
      });
    } catch (err) {
      dbState.redisSearchByConn.set(connId, {
        query: q,
        pattern,
        loading: false,
        error: err.message,
        tables: [],
        hasMore: false,
      });
    } finally {
      rerenderSidebar();
    }
  }

  function renderRedisSidebarChildrenHtml(c, tState) {
    if (tState?.loading) {
      return '<div class="db-tree-msg">Scanning Redis keys...</div>';
    }
    if (tState?.error) {
      return `
        <div class="db-tree-error" role="alert">
          <div>${esc(tState.error)}</div>
          <button type="button" class="btn-sm secondary" data-db-retry-conn="${esc(c.id)}">Retry</button>
        </div>`;
    }
    if (!tState) return '';

    const rawFilter = dbState.tableFilterByConn.get(c.id) || '';
    const filterVal = rawFilter.trim();
    const sState = filterVal ? dbState.redisSearchByConn.get(c.id) : null;
    const baseKeys = sState && !sState.error && !sState.loading ? sState.tables : tState.tables || [];
    const allKeys = tState.tables || [];
    const filtered = filterVal ? baseKeys.filter((k) => matchesRedisKeyFilter(k, filterVal)) : allKeys;

    const viewMode = dbState.redisViewModeByConn.get(c.id) || 'tree';
    const dbIdx = tState.dbIndex ?? c.database ?? '0';
    const countText =
      tState.totalKeys != null && tState.totalKeys > allKeys.length
        ? `${allKeys.length.toLocaleString()} of ${tState.totalKeys.toLocaleString()} keys`
        : `${(tState.totalKeys ?? allKeys.length).toLocaleString()} key${(tState.totalKeys ?? allKeys.length) === 1 ? '' : 's'}`;

    const summaryBar = `
      <div class="db-redis-side-bar">
        <span class="db-redis-side-meta" title="db${esc(dbIdx)} · ${esc(countText)}"><button type="button" class="db-redis-db-btn" data-db-redis-dbsel="${esc(c.id)}" title="Switch database (SELECT)" aria-label="Switch Redis database">db${esc(dbIdx)}${codicon('chevron-down')}</button> · ${esc(countText)}</span>
        <div class="db-redis-side-btns">
          <button type="button" class="row-action-btn ${viewMode === 'tree' ? 'is-active' : ''}" data-db-redis-view="${esc(c.id)}" data-mode="tree" title="Tree View (group by :)" aria-label="Tree View" aria-pressed="${viewMode === 'tree'}">${DB_ICONS.listTree}</button>
          <button type="button" class="row-action-btn ${viewMode === 'flat' ? 'is-active' : ''}" data-db-redis-view="${esc(c.id)}" data-mode="flat" title="List View" aria-label="List View" aria-pressed="${viewMode === 'flat'}">${DB_ICONS.listFlat}</button>
        </div>
      </div>`;

    const filterBox =
      allKeys.length > 0 || filterVal
        ? `<div class="db-table-filter-wrap">
            <div class="db-filter-input-box">
              <input type="text" class="db-table-filter" data-db-filter="${esc(c.id)}" value="${esc(rawFilter)}" placeholder="Search keys (mfa*, *token*, type:hash)..." aria-label="Search keys in ${esc(c.label)}" />
              ${rawFilter ? `<button type="button" class="db-filter-clear-btn" data-db-filter-clear="${esc(c.id)}" title="Clear search" aria-label="Clear search">${codicon('close')}</button>` : ''}
            </div>
          </div>`
        : '';

    const searchStatusHtml = sState?.loading
      ? `<div class="db-redis-search-meta">Scanning Redis for <code>${esc(sState.pattern)}</code>…</div>`
      : sState?.error
        ? `<div class="db-redis-search-meta is-err">${esc(sState.error)}</div>`
        : sState
          ? `<div class="db-redis-search-meta">Server match <code>${esc(sState.pattern)}</code>: ${filtered.length} key${filtered.length === 1 ? '' : 's'}${sState.hasMore ? ' (partial)' : ''}</div>`
          : filterVal && tState.hasMore
            ? `<div class="db-redis-search-meta"><span>Filtering ${allKeys.length.toLocaleString()} loaded keys</span><button type="button" class="db-link-btn" data-db-redis-scan="${esc(c.id)}">Scan server</button></div>`
            : filterVal
              ? `<div class="db-redis-search-meta">${filtered.length} match${filtered.length === 1 ? '' : 'es'}</div>`
              : '';

    if (allKeys.length === 0 && !filterVal) {
      return `
        ${summaryBar}
        <div class="db-tree-msg">
          <span>No keys in db${esc(dbIdx)}.</span>
          <button type="button" class="btn-sm secondary" data-db-redis-add="${esc(c.id)}">Add Key</button>
          <button type="button" class="btn-sm secondary" data-db-sql="${esc(c.id)}">CLI</button>
        </div>`;
    }
    if (filtered.length === 0) {
      return `
        ${summaryBar}${filterBox}${searchStatusHtml}
        <div class="db-tree-msg">
          <span>No keys match "${esc(filterVal)}".</span>
          ${tState.hasMore && !sState?.loading ? `<button type="button" class="btn-sm secondary" data-db-redis-scan="${esc(c.id)}">Scan Server</button>` : ''}
        </div>`;
    }

    const renderLeafRow = (item, labelText, depth = 0) => {
      const key = `${c.id}:${item.schema}:${item.name}`;
      const sel = dbState.selectedTableKey === key ? 'selected' : '';
      const meta = redisTypeMeta(item.type);
      const ttlShort = formatRedisTtlShort(item.ttl);
      return `
        <button type="button" class="tree-row sk-row is-leaf db-table-row db-redis-key-row ${sel}" style="--depth:${depth + 1}" data-db-open-table="${esc(c.id)}" data-db-schema="${esc(item.schema || `db${dbIdx}`)}" data-db-table="${esc(item.name)}" title="${esc(item.name)} (${meta.label}${item.ttl != null ? ` · TTL ${formatRedisTtl(item.ttl)}` : ''})">
          <span class="db-redis-type is-${meta.cls}">${meta.short}</span>
          <span class="tree-name">${esc(labelText)}</span>
          ${ttlShort ? `<span class="db-row-hint">${esc(ttlShort)}</span>` : ''}
        </button>`;
    };

    let listHtml = '';
    if (viewMode === 'flat') {
      listHtml = filtered.map((item) => renderLeafRow(item, item.name, 0)).join('');
    } else {
      const tree = buildRedisNamespaceTree(filtered);
      const renderNode = (node, depth) => {
        let html = '';
        const folders = [...node.folders.values()].sort((a, b) => a.segment.localeCompare(b.segment));
        for (const folder of folders) {
          const nsKey = `${c.id}:${folder.path}`;
          const expanded = Boolean(filterVal) || dbState.expandedRedisNamespaces.has(nsKey);
          html += `
            <button type="button" class="tree-row sk-row db-redis-ns-row" style="--depth:${depth + 1}" data-db-redis-ns="${esc(nsKey)}" aria-expanded="${expanded}" title="${esc(folder.path)}:* (${folder.count})">
              <span class="tree-chevron">${expanded ? ICONS.chevronDown : ICONS.chevronRight}</span>
              <span class="tree-icon db-redis-ns-icon">${folderIconFor(folder.segment)}</span>
              <span class="tree-name">${esc(folder.segment)}</span>
              <span class="sk-row-count">${folder.count}</span>
            </button>`;
          if (expanded) {
            html += renderNode(folder, depth + 1);
          }
        }
        for (const item of node.keys) {
          html += renderLeafRow(item, item.leafName || item.name, depth);
        }
        return html;
      };
      listHtml = renderNode(tree, 0);
    }

    return `${summaryBar}${filterBox}${searchStatusHtml}<div class="db-table-list">${listHtml}</div>`;
  }

  // ---- Connection & table context menus (VS Code style right-click actions) ----
  async function setConnPrefs(conn, prefs) {
    try {
      const res = await callTool('sidekick_db', { action: 'set_conn_prefs', connId: conn.id, ...prefs, workspaces: getWorkspaceList() });
      if (Array.isArray(res.connections)) dbState.connections = res.connections;
      showToast(
        prefs.readOnly !== undefined
          ? prefs.readOnly
            ? `${conn.label} is now read-only`
            : `${conn.label} can be edited again`
          : `Environment set to ${prefs.envTag || 'none'}`,
        'info',
      );
      rerenderSidebar();
      rerenderViewer();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function disconnectConnection(conn) {
    try {
      await callTool('sidekick_db', { action: 'disconnect', connId: conn.id });
      conn.connected = false;
      dbState.tablesByConn.delete(conn.id);
      dbState.expandedConns.delete(conn.id);
      dbState.pg.initialized.delete(conn.id);
      showToast(`Disconnected ${conn.label}`, 'info');
      rerenderSidebar();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function testConnectionNow(conn) {
    try {
      const res = await callTool('sidekick_db', { action: 'test_connection', connId: conn.id, workspaces: getWorkspaceList() });
      showToast(`${conn.label}: ${res.serverVersion || 'connected'} · ${res.durationMs} ms`, 'success');
      conn.connected = true;
      rerenderSidebar();
    } catch (err) {
      showToast(`${conn.label}: ${err.message}`, 'error');
    }
  }

  function openConnectionMenu(anchor, conn) {
    const isRedis = conn.driver === 'redis';
    const isMongo = conn.driver === 'mongodb';
    const items = [
      { label: dbState.expandedConns.has(conn.id) ? 'Refresh' : 'Connect', onClick: () => (dbState.expandedConns.has(conn.id) ? loadTablesForConnection(conn.id, { force: true }) : toggleConnection(conn.id)) },
      { label: isRedis ? 'Open Redis CLI' : isMongo ? 'Open Mongo Shell' : 'New SQL Query', onClick: () => openQueryRunner(conn) },
      ...(!isRedis && !isMongo ? [{ label: 'ER Diagram', onClick: () => openSchemaDiagram(conn) }] : []),
      ...(isRedis
        ? [
            { label: 'Server Info', onClick: () => openRedisInfo(conn) },
            { label: 'Switch Database…', onClick: () => openRedisDbMenu(anchor, conn) },
            { label: 'Live Monitor', onClick: () => openRedisMonitor(conn) },
          ]
        : []),
      ...(isMongo ? [{ label: 'Create Collection…', disabled: conn.readOnly, onClick: () => mongoView.startInline(conn, conn.database || 'test', 'create') }] : []),
      { label: 'Test Connection', onClick: () => testConnectionNow(conn) },
      { label: 'Disconnect', disabled: !conn.connected, onClick: () => disconnectConnection(conn) },
      { sep: true },
      { label: conn.readOnly ? '✓ Read-only (click to allow writes)' : 'Lock as Read-only', onClick: () => setConnPrefs(conn, { readOnly: !conn.readOnly }) },
      ...[['', 'No environment tag'], ['local', 'Tag: Local'], ['dev', 'Tag: Development'], ['staging', 'Tag: Staging'], ['production', 'Tag: Production']].map(([v, l]) => ({
        label: `${(conn.envTag || '') === v ? '✓ ' : ''}${l}`,
        onClick: () => setConnPrefs(conn, { envTag: v }),
      })),
      { sep: true },
      { label: 'Copy Connection Name', onClick: () => copyText(conn.label, 'Copied name') },
    ];
    if (conn.source === 'saved') {
      items.push(
        { label: 'Edit Connection…', onClick: () => openEditForm(conn) },
        {
          label: 'Delete Connection…',
          danger: true,
          onClick: () => {
            dbState.confirmDeleteId = conn.id;
            rerenderSidebar();
          },
        },
      );
    }
    openMenu(anchor, items);
  }

  async function fetchTableColumns(connId, schema, table, database = '') {
    const key = `${connId}|${database || ''}|${schema}|${table}`;
    const hit = columnCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.columns;
    const res = await callTool('sidekick_db', {
      action: 'table_schema',
      connId,
      database: database || undefined,
      schema,
      table,
      workspaces: getWorkspaceList(),
    });
    const columns = res?.columns || [];
    columnCache.set(key, { at: Date.now(), columns });
    return columns;
  }

  async function openTemplateQuery(conn, schema, table, kind, database = '') {
    let cols = [];
    try {
      if (kind !== 'count') cols = await fetchTableColumns(conn.id, schema, table, database);
    } catch {
      // templates still work without column metadata
    }
    openQueryRunner(conn, buildSqlTemplate(kind, conn.driver, schema, table, cols), database ? { database } : {});
  }

  async function countRows(conn, schema, table, database = '') {
    try {
      const res = await callTool('sidekick_db', {
        action: 'table_action',
        op: 'count',
        connId: conn.id,
        database: database || undefined,
        schema,
        table,
        workspaces: getWorkspaceList(),
      });
      showToast(`${table}: ${Number(res.count).toLocaleString()} row(s) · ${res.durationMs} ms`, 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function openTableMenu(anchor, conn, schema, table, kind, database = '') {
    const isView = kind === 'view';
    const qualified = qualifiedName(conn.driver, schema, table);
    openMenu(anchor, [
      { label: 'Open Data', onClick: () => openTablePreview(conn, { schema, name: table, ...(database ? { database } : {}) }) },
      {
        label: 'Open Structure',
        onClick: () => {
          const tab = openDbTableTabInWorkbench(conn, { schema, name: table, ...(database ? { database } : {}) });
          if (tab?.db) {
            tab.db.viewMode = 'schema';
            if (!tab.db.data && !tab.loading) loadTableTabData(tab);
            rerenderViewer();
          }
        },
      },
      { sep: true },
      { label: 'New Query: SELECT', onClick: () => openTemplateQuery(conn, schema, table, 'select', database) },
      { label: 'Generate INSERT', disabled: isView, onClick: () => openTemplateQuery(conn, schema, table, 'insert', database) },
      { label: 'Generate UPDATE', disabled: isView, onClick: () => openTemplateQuery(conn, schema, table, 'update', database) },
      { label: 'Generate DELETE', disabled: isView, onClick: () => openTemplateQuery(conn, schema, table, 'delete', database) },
      { sep: true },
      { label: 'Count Rows', onClick: () => countRows(conn, schema, table, database) },
      { label: 'Copy Name', onClick: () => copyText(table, 'Copied table name') },
      { label: 'Copy Qualified Name', onClick: () => copyText(qualified, 'Copied qualified name') },
      { sep: true },
      { label: 'Truncate Table…', danger: true, disabled: isView || conn.readOnly, onClick: () => requestTableAction(conn, schema, table, kind, 'truncate', database) },
      { label: isView ? 'Drop View…' : 'Drop Table…', danger: true, disabled: conn.readOnly, onClick: () => requestTableAction(conn, schema, table, kind, 'drop', database) },
    ]);
  }

  function requestTableAction(conn, schema, table, kind, op, database = '') {
    dbState.tableActionConfirm = { connId: conn.id, database, schema, table, kind, op, busy: false, cascade: false, error: null };
    dbState.expandedConns.add(conn.id);
    rerenderSidebar();
  }

  function renderTableActionConfirmHtml(c) {
    const a = dbState.tableActionConfirm;
    if (!a || a.connId !== c.id) return '';
    const verb = a.op === 'truncate' ? 'Truncate' : 'Drop';
    const what = a.kind === 'view' ? 'view' : 'table';
    const effect = a.op === 'truncate' ? 'deletes every row' : `permanently removes the ${what} and its data`;
    return `
      <div class="inline-confirm db-table-confirm" role="alertdialog">
        <span>${verb} ${what} <code>${esc(a.table)}</code>? This ${effect} and cannot be undone.</span>
        ${c.driver === 'postgres' ? `<label class="db-checkbox"><input type="checkbox" id="dbTableActCascade" ${a.cascade ? 'checked' : ''} /> CASCADE</label>` : ''}
        ${a.error ? `<div class="hosts-error">${esc(a.error)}</div>` : ''}
        <div class="inline-confirm-actions">
          <button type="button" class="btn-sm danger" id="btnDbTableActYes" ${a.busy ? 'disabled' : ''}>${a.busy ? `${verb}…` : verb}</button>
          <button type="button" class="btn-sm secondary" id="btnDbTableActNo" ${a.busy ? 'disabled' : ''}>Cancel</button>
        </div>
      </div>`;
  }

  async function performTableAction() {
    const a = dbState.tableActionConfirm;
    if (!a || a.busy) return;
    a.busy = true;
    a.error = null;
    rerenderSidebar();
    try {
      await callTool('sidekick_db', {
        action: 'table_action',
        op: a.op,
        connId: a.connId,
        database: a.database || undefined,
        schema: a.schema,
        table: a.table,
        kind: a.kind,
        cascade: a.cascade,
        workspaces: getWorkspaceList(),
      });
      const targetDb = a.database;
      const targetConnId = a.connId;
      dbState.tableActionConfirm = null;
      showToast(`${a.op === 'truncate' ? 'Truncated' : 'Dropped'} ${a.table}`, 'success');
      if (targetDb && dbState.tablesByConn.get(targetConnId)?.databases) {
        await loadPgDbTables(targetConnId, targetDb, { force: true });
      } else {
        await loadTablesForConnection(targetConnId, { force: true });
      }
    } catch (err) {
      a.busy = false;
      a.error = err.message;
      rerenderSidebar();
    }
  }

  // ---- Redis: logical DB switcher + server info tab ----
  async function openRedisDbMenu(anchor, conn) {
    let info = dbState.redisInfoByConn.get(conn.id);
    if (!info) {
      try {
        info = await callTool('sidekick_db', { action: 'redis_info', connId: conn.id, workspaces: getWorkspaceList() });
        dbState.redisInfoByConn.set(conn.id, info);
      } catch {
        info = { keyspace: [], databases: 16 };
      }
    }
    const counts = new Map((info.keyspace || []).map((k) => [String(k.db), k.keys]));
    const total = Math.max(Number(info.databases) || 16, ...[...counts.keys()].map((d) => Number(d) + 1));
    const cur = String(conn.database || '0');
    const items = [];
    for (let i = 0; i < Math.min(total, 64); i++) {
      const n = counts.get(String(i));
      if (i >= 16 && !n && String(i) !== cur) continue;
      items.push({
        label: `${String(i) === cur ? '✓ ' : ''}db${i}`,
        hint: n ? `${n.toLocaleString()} keys` : 'empty',
        onClick: () => switchRedisDb(conn, i),
      });
    }
    openMenu(anchor, items);
  }

  async function switchRedisDb(conn, idx) {
    try {
      await callTool('sidekick_db', { action: 'redis_select_db', connId: conn.id, db: String(idx), workspaces: getWorkspaceList() });
      conn.database = String(idx);
      dbState.redisSearchByConn.delete(conn.id);
      dbState.tableFilterByConn.set(conn.id, '');
      dbState.redisInfoByConn.delete(conn.id);
      await refreshConnections({ silent: true });
      await loadTablesForConnection(conn.id, { force: true });
      showToast(`Switched ${conn.label} to db${idx}`, 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function openRedisInfo(conn) {
    const tab = openDbQueryTabInWorkbench(conn, '', { mode: 'info' });
    if (tab?.dbQuery) loadRedisInfoTab(tab);
  }

  function openSchemaDiagram(conn, opts = {}) {
    const tab = openDbQueryTabInWorkbench(conn, '', { mode: 'erd', ...opts });
    if (tab?.dbQuery) loadSchemaDiagramTab(tab);
  }

  async function loadSchemaDiagramTab(tab) {
    const q = tab.dbQuery;
    q.running = true;
    q.error = null;
    rerenderViewer();
    try {
      q.erd = await callTool('sidekick_db', {
        action: 'schema_diagram',
        connId: q.connId,
        database: q.database || undefined,
        schema: q.schema || undefined,
        maxTables: q.maxTables || undefined,
        inferRelations: q.inferRelations || undefined,
        workspaces: getWorkspaceList(),
      });
    } catch (err) {
      q.error = err.message;
    } finally {
      q.running = false;
      rerenderViewer();
    }
  }

  function renderErdTabBody(tab, body, q) {
    body.classList.add('db-mode');
    const erd = q.erd;
    if (!erd) {
      if (!q.running && !q.error) queueMicrotask(() => loadSchemaDiagramTab(tab));
      body.innerHTML = q.error
        ? `<div class="sidebar-empty"><div class="db-err-text">${esc(q.error)}</div><button type="button" class="btn-sm secondary" id="btnDbErdRetry">Retry</button></div>`
        : '<div class="sidebar-empty">Generating ER diagram…</div>';
      const retry = body.querySelector('#btnDbErdRetry');
      if (retry) retry.onclick = () => loadSchemaDiagramTab(tab);
      return;
    }
    if (!(q.erdExpandedTables instanceof Set)) q.erdExpandedTables = new Set();
    const schemas = Array.isArray(erd.schemas) ? erd.schemas : [];
    const schemaSelHtml =
      schemas.length > 1
        ? `<select id="selDbErdSchema" class="db-select" aria-label="Schema filter" title="Filter by schema">
            <option value="" ${!q.schema ? 'selected' : ''}>All schemas (${schemas.length})</option>
            ${schemas.map((s) => `<option value="${esc(s)}" ${q.schema === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
          </select>`
        : '';
    const relCount = erd.relationCount || 0;
    const infCount = erd.inferredRelationCount || 0;
    const countLabel = erd.truncated
      ? `${erd.tableCount || 0}/${erd.totalTables} tables · ${relCount} rels`
      : `${erd.tableCount || 0} tables · ${relCount} rels`;
    const countTitle = [
      erd.truncated ? `Showing ${erd.tableCount || 0} of ${erd.totalTables} tables` : `${erd.tableCount || 0} tables`,
      infCount > 0 ? `${relCount} relations (${infCount} inferred)` : `${relCount} relations`,
      erd.durationMs != null ? `Generated in ${erd.durationMs} ms` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const targetCap = Math.min(erd.totalTables || 0, 200);
    const loadMoreBtn =
      erd.truncated && (erd.tableCount || 0) < targetCap
        ? `<button type="button" class="db-link-btn" id="btnDbErdMore" title="Load up to ${targetCap} tables">${erd.totalTables <= 200 ? `Load all (${erd.totalTables})` : `Load ${targetCap}`}</button>`
        : '';
    const inferActive = q.inferRelations === 'on' || (q.inferRelations !== 'off' && infCount > 0);
    const zoom = Number.isFinite(q.erdZoom) ? q.erdZoom : 1;
    const erdTheme = q.erdTheme === 'light' || q.erdTheme === 'dark' ? q.erdTheme : currentThemeKind() === 'light' ? 'light' : 'dark';
    const hasTables = (erd.tableCount || 0) > 0;
    const colsMode = q.erdColsMode === 'keys' ? 'keys' : 'all';

    const erdThemeIconHtml = (theme) =>
      theme === 'dark'
        ? '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="3.2"/><path d="M8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M12.6 3.4l-1 1M4.4 11.6l-1 1"/></svg>'
        : '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.4 9.8A5.6 5.6 0 0 1 6.2 2.6a5.6 5.6 0 1 0 7.2 7.2z"/></svg>';

    const layout = hasTables
      ? buildInteractiveErd(erd, {
          focusTable: q.erdSelected || '',
          focus1Hop: Boolean(q.erdFocus1Hop),
          hideIsolated: Boolean(q.erdHideIsolated),
          colsMode,
          expandedTables: q.erdExpandedTables,
          searchQuery: q.erdSearch || '',
        })
      : null;
    const fallbackRendered = hasTables && !layout ? renderMermaidSvg(erd.mermaid || '') : null;

    const pan = q.erdPan && Number.isFinite(q.erdPan.x) && Number.isFinite(q.erdPan.y) ? q.erdPan : { x: 24, y: 24 };
    const stageInnerHtml = layout
      ? `<div class="db-erd-viewport" style="width:${layout.width}px;height:${layout.height}px;transform:translate3d(${pan.x}px,${pan.y}px,0) scale(${zoom})">
            ${layout.svgHtml}
            <div class="db-erd-nodes">${layout.nodesHtml}</div>
        </div>`
      : fallbackRendered?.html || '';

    body.innerHTML = `
      <div class="db-toolbar db-erd-toolbar">
        <div class="db-toolbar-group">
          ${schemaSelHtml}
          ${
            hasTables
              ? `<input type="text" id="inpDbErdSearch" class="db-filter-input db-erd-search" value="${esc(q.erdSearch || '')}" placeholder="Filter / jump table…" aria-label="Search tables or columns in diagram" spellcheck="false" autocomplete="off" />`
              : ''
          }
          <span class="db-page-meta" title="${esc(countTitle)}">${esc(countLabel)}</span>
          ${loadMoreBtn}
        </div>
        <div class="db-toolbar-spacer"></div>
        <div class="db-actionbar">
          ${
            hasTables
              ? `<button type="button" class="btn-sm ${colsMode === 'keys' ? 'primary' : 'secondary'}" id="btnDbErdColsMode" title="Show only Primary & Foreign Key columns" aria-pressed="${colsMode === 'keys'}">Keys Only</button>
                <button type="button" class="btn-sm ${inferActive ? 'primary' : 'secondary'}" id="btnDbErdInfer" title="Infer relationships from matching *_id columns when foreign key constraints are missing" aria-pressed="${inferActive}">Infer FKs</button>
                <button type="button" class="db-action" id="btnDbErdTheme" title="${erdTheme === 'dark' ? 'Diagram theme: Dark (switch to Light)' : 'Diagram theme: Light (switch to Dark)'}" aria-label="Toggle diagram theme" aria-pressed="${erdTheme === 'dark'}">${erdThemeIconHtml(erdTheme)}</button>
                ${actionBtn({ id: 'btnDbErdExport', icon: 'export', title: 'Export diagram (SVG / Mermaid)…' })}`
              : ''
          }
          ${actionBtn({ id: 'btnDbErdRefresh', icon: 'refresh', title: q.running ? 'Loading…' : 'Refresh', disabled: q.running, extraClass: q.running ? 'is-spinning' : '' })}
        </div>
      </div>
      ${hasTables ? '<div class="db-ctx-bar" id="dbErdCtxBar" hidden></div>' : ''}
      ${q.error ? `<div class="db-query-status is-error" role="alert">${esc(q.error)}</div>` : ''}
      ${
        hasTables
          ? `<div class="db-split db-erd-split">
              <div class="db-split-main db-erd-stage-wrap">
                <div class="db-erd-stage" id="dbErdStage" tabindex="0" data-erd-theme="${erdTheme}"><div class="db-erd-canvas">${stageInnerHtml}</div></div>
                <div class="db-erd-legend" aria-hidden="true">
                  <span class="db-erd-legend-item"><span class="db-erd-swatch is-fk"></span>FK</span>
                  <span class="db-erd-legend-item"><span class="db-erd-swatch is-inf"></span>Inferred</span>
                  <span class="db-erd-legend-tip">Drag/swipe pan · ⌘+scroll zoom</span>
                </div>
                <div class="db-erd-hud" role="group" aria-label="Diagram zoom">
                  <button type="button" class="db-erd-hud-btn" id="btnDbErdZoomOut" title="Zoom out" aria-label="Zoom out">−</button>
                  <button type="button" class="db-erd-hud-btn is-pct" id="btnDbErdZoomReset" title="Reset zoom (100%)">${Math.round(zoom * 100)}%</button>
                  <button type="button" class="db-erd-hud-btn" id="btnDbErdZoomIn" title="Zoom in" aria-label="Zoom in">+</button>
                  <button type="button" class="db-erd-hud-btn" id="btnDbErdZoomFit" title="Fit diagram to view">Fit</button>
                </div>
              </div>
              <aside class="db-row-form db-erd-inspector" id="dbErdInspector" aria-label="Table relation inspector" hidden></aside>
            </div>`
          : `<div class="sidebar-empty">No tables found${q.schema ? ` in schema "${esc(q.schema)}"` : ''}.</div>`
      }
    `;

    body.querySelector('#btnDbErdRefresh').onclick = () => loadSchemaDiagramTab(tab);
    const schemaSel = body.querySelector('#selDbErdSchema');
    if (schemaSel) {
      schemaSel.onchange = () => {
        q.schema = schemaSel.value || '';
        q.erdSelected = '';
        q.erdFocus1Hop = false;
        loadSchemaDiagramTab(tab);
      };
    }
    const moreBtn = body.querySelector('#btnDbErdMore');
    if (moreBtn) {
      moreBtn.onclick = () => {
        q.maxTables = Math.min(erd.totalTables || 200, 200);
        loadSchemaDiagramTab(tab);
      };
    }
    const colsBtn = body.querySelector('#btnDbErdColsMode');
    if (colsBtn) {
      colsBtn.onclick = () => {
        q.erdColsMode = colsMode === 'keys' ? 'all' : 'keys';
        rerenderViewer();
      };
    }
    const inferBtn = body.querySelector('#btnDbErdInfer');
    if (inferBtn) {
      inferBtn.onclick = () => {
        q.inferRelations = inferActive ? 'off' : 'on';
        loadSchemaDiagramTab(tab);
      };
    }
    const exportBtn = body.querySelector('#btnDbErdExport');
    if (exportBtn) {
      exportBtn.onclick = () => {
        openMenu(exportBtn, [
          {
            label: 'Copy SVG Diagram',
            onClick: () => {
              if (layout) copyText(layout.buildExportSvg(q.erdTheme || erdTheme), 'Copied SVG diagram');
              else {
                const svgEl = body.querySelector('#dbErdStage svg');
                if (svgEl) copyText(svgEl.outerHTML, 'Copied SVG diagram');
              }
            },
          },
          {
            label: 'Copy Mermaid erDiagram',
            onClick: () => copyText(erd.mermaid || '', 'Copied Mermaid erDiagram'),
          },
        ]);
      };
    }

    const stage = body.querySelector('#dbErdStage');
    const themeBtn = body.querySelector('#btnDbErdTheme');
    const applyErdTheme = (next) => {
      q.erdTheme = next === 'light' ? 'light' : 'dark';
      if (stage) stage.dataset.erdTheme = q.erdTheme;
      if (themeBtn) {
        themeBtn.innerHTML = erdThemeIconHtml(q.erdTheme);
        themeBtn.title = q.erdTheme === 'dark' ? 'Diagram theme: Dark (switch to Light)' : 'Diagram theme: Light (switch to Dark)';
        themeBtn.setAttribute('aria-pressed', String(q.erdTheme === 'dark'));
      }
    };
    if (themeBtn) themeBtn.onclick = () => applyErdTheme(q.erdTheme === 'dark' || (!q.erdTheme && erdTheme === 'dark') ? 'light' : 'dark');

    const svgEl = stage?.querySelector('svg');
    const ctxBar = body.querySelector('#dbErdCtxBar');
    const inspectorEl = body.querySelector('#dbErdInspector');

    const openTableByKey = (tableKey) => {
      const ent = layout?.entities?.get(tableKey);
      const conn = findConnection(q.connId);
      if (!conn || !ent) return;
      openTablePreview(conn, {
        ...(q.database ? { database: q.database } : {}),
        schema: ent.schema || 'public',
        name: ent.name,
      });
    };

    const syncErdPanels = () => {
      if (!ctxBar || !inspectorEl || !layout) return;
      const selKey = q.erdSelected && layout.entities.has(q.erdSelected) ? q.erdSelected : '';
      const selEnt = selKey ? layout.entities.get(selKey) : null;
      const outgoing = selEnt ? layout.allRels.filter((r) => r.from === selKey) : [];
      const incoming = selEnt ? layout.allRels.filter((r) => r.to === selKey) : [];
      const showCtx = Boolean(selEnt || q.erdFocus1Hop || q.erdHideIsolated);
      ctxBar.hidden = !showCtx;
      if (showCtx) {
        ctxBar.innerHTML = `
          ${
            selEnt
              ? `<span class="db-ctx-title">${esc(selEnt.key)}</span>
                 <span class="db-ctx-meta">${incoming.length} incoming · ${outgoing.length} outgoing · ${selEnt.columns.length} cols</span>
                 <button type="button" class="btn-sm ${q.erdFocus1Hop ? 'primary' : 'secondary'}" id="btnDbErdFocus1Hop" aria-pressed="${Boolean(q.erdFocus1Hop)}">Focus 1-Hop</button>`
              : '<span class="db-ctx-meta">Diagram filter active</span>'
          }
          <button type="button" class="btn-sm ${q.erdHideIsolated ? 'primary' : 'secondary'}" id="btnDbErdHideIso" aria-pressed="${Boolean(q.erdHideIsolated)}">Hide Isolated</button>
          <span class="db-toolbar-spacer"></span>
          ${
            selEnt
              ? `<button type="button" class="btn-sm secondary" id="btnDbErdToggleInsp">${q.erdInspectorOpen === false ? 'Show Inspector' : 'Hide Inspector'}</button>
                 <button type="button" class="btn-sm primary" id="btnDbErdOpenSelected">Open ${esc(selEnt.name)} Data ${codicon('link-external')}</button>
                 <button type="button" class="btn-sm secondary" id="btnDbErdClearSel">Clear</button>`
              : ''
          }
        `;
        ctxBar.querySelector('#btnDbErdFocus1Hop')?.addEventListener('click', () => {
          q.erdFocus1Hop = !q.erdFocus1Hop;
          rerenderViewer();
        });
        ctxBar.querySelector('#btnDbErdHideIso')?.addEventListener('click', () => {
          q.erdHideIsolated = !q.erdHideIsolated;
          rerenderViewer();
        });
        ctxBar.querySelector('#btnDbErdOpenSelected')?.addEventListener('click', () => openTableByKey(selKey));
        ctxBar.querySelector('#btnDbErdToggleInsp')?.addEventListener('click', () => {
          q.erdInspectorOpen = q.erdInspectorOpen === false ? true : false;
          syncErdPanels();
        });
        ctxBar.querySelector('#btnDbErdClearSel')?.addEventListener('click', () => {
          q.erdFocus1Hop = false;
          applyHighlight('');
        });
      }

      const showInsp = Boolean(selEnt && q.erdInspectorOpen !== false);
      inspectorEl.hidden = !showInsp;
      if (showInsp && selEnt) {
        const outHtml = outgoing.length
          ? outgoing
              .map(
                (r) => `<button type="button" class="db-erd-rel-item" data-erd-jump-table="${esc(r.to)}">
                  <span class="db-erd-key ${r.inferred ? 'is-inferred' : 'is-fk'}">${r.inferred ? '~FK' : 'FK'}</span>
                  <span class="db-mono">${esc(r.fromCol || r.label)} → ${esc(r.to)}${r.toCol ? `.${esc(r.toCol)}` : ''}</span>
                </button>`,
              )
              .join('')
          : '<div class="db-erd-insp-empty">No outgoing foreign keys.</div>';
        const inHtml = incoming.length
          ? incoming
              .map(
                (r) => `<button type="button" class="db-erd-rel-item" data-erd-jump-table="${esc(r.from)}">
                  <span class="db-erd-key is-pk">REF</span>
                  <span class="db-mono">${esc(r.from)}.${esc(r.fromCol || r.label)} → ${esc(r.toCol || 'pk')}</span>
                </button>`,
              )
              .join('')
          : '<div class="db-erd-insp-empty">Not referenced by other tables.</div>';
        const colsHtml = selEnt.columns
          .map(
            (c) => `<div class="db-erd-insp-col">
              <span class="db-erd-key ${c.pk ? 'is-pk' : c.fk ? 'is-fk' : 'is-col'}">${c.pk ? 'PK' : c.fk ? 'FK' : ''}</span>
              <span class="db-mono db-erd-insp-cname">${esc(c.name)}</span>
              <span class="db-mono db-erd-insp-ctype">${esc(c.type)}</span>
            </div>`,
          )
          .join('');
        inspectorEl.innerHTML = `
          <div class="db-row-form-head">
            <strong>Table Inspector</strong>
            <span class="db-row-form-sub">${esc(selEnt.key)}</span>
            <div class="db-toolbar-spacer"></div>
            <button type="button" class="db-action" id="btnDbErdInspClose" title="Close inspector" aria-label="Close inspector">${codicon('close')}</button>
          </div>
          <div class="db-row-form-body scroller">
            <div class="db-erd-insp-actions">
              <button type="button" class="btn-sm primary" id="btnDbErdInspOpenData">Open Data ${codicon('link-external')}</button>
              <button type="button" class="btn-sm secondary" id="btnDbErdInspSql">SELECT *</button>
            </div>
            <div class="db-erd-insp-sec">
              <div class="db-erd-insp-sec-title">Outgoing Foreign Keys <span class="sk-count">${outgoing.length}</span></div>
              ${outHtml}
            </div>
            <div class="db-erd-insp-sec">
              <div class="db-erd-insp-sec-title">Referenced By <span class="sk-count">${incoming.length}</span></div>
              ${inHtml}
            </div>
            <div class="db-erd-insp-sec">
              <div class="db-erd-insp-sec-title">Columns <span class="sk-count">${selEnt.columns.length}</span></div>
              <div class="db-erd-insp-cols">${colsHtml}</div>
            </div>
          </div>
        `;
        inspectorEl.querySelector('#btnDbErdInspClose').onclick = () => {
          q.erdInspectorOpen = false;
          syncErdPanels();
        };
        inspectorEl.querySelector('#btnDbErdInspOpenData').onclick = () => openTableByKey(selKey);
        inspectorEl.querySelector('#btnDbErdInspSql').onclick = () => {
          const conn = findConnection(q.connId);
          if (conn) {
            openQueryRunner(conn, buildSelectSql(conn.driver, selEnt.schema || 'public', selEnt.name, 100), q.database ? { database: q.database } : {});
          }
        };
        inspectorEl.querySelectorAll('[data-erd-jump-table]').forEach((b) => {
          b.onclick = () => {
            const target = b.dataset.erdJumpTable;
            if (!target) return;
            applyHighlight(target);
            centerOnTable(target, { animate: true });
          };
        });
      }
    };

    const applyHighlight = (name, colFilter = '') => {
      q.erdSelected = name || '';
      if (!stage || !svgEl) return;
      const tables = [...stage.querySelectorAll('[data-erd-table]')];
      const edges = [...svgEl.querySelectorAll('.erd-edge')];
      if (!q.erdSelected) {
        svgEl.classList.remove('has-focus');
        stage.classList.remove('has-focus');
        for (const el of tables) el.classList.remove('is-focus', 'is-neighbor');
        for (const el of edges) el.classList.remove('is-focus');
        syncErdPanels();
        return;
      }
      svgEl.classList.add('has-focus');
      stage.classList.add('has-focus');
      const neighbors = new Set([q.erdSelected]);
      for (const el of edges) {
        const from = el.getAttribute('data-erd-edge');
        const to = el.getAttribute('data-erd-edge-to');
        const fCol = el.getAttribute('data-erd-from-col') || '';
        const tCol = el.getAttribute('data-erd-to-col') || '';
        const tableHit = from === q.erdSelected || to === q.erdSelected;
        const colHit = !colFilter || (from === q.erdSelected && fCol === colFilter) || (to === q.erdSelected && tCol === colFilter);
        const hit = tableHit && colHit;
        el.classList.toggle('is-focus', hit);
        if (hit) {
          neighbors.add(from);
          neighbors.add(to);
        }
      }
      for (const el of tables) {
        const nm = el.getAttribute('data-erd-table');
        el.classList.toggle('is-focus', nm === q.erdSelected);
        el.classList.toggle('is-neighbor', nm !== q.erdSelected && neighbors.has(nm));
      }
      syncErdPanels();
    };

    let centerOnTable = () => {};
    if (stage && svgEl) {
      const natW = Number(svgEl.getAttribute('width')) || 600;
      const natH = Number(svgEl.getAttribute('height')) || 400;
      const viewport = stage.querySelector('.db-erd-viewport');
      const setViewport = (nextZoom, nextX, nextY, { animate = false } = {}) => {
        const z = Math.max(0.2, Math.min(2.5, Math.round(nextZoom * 100) / 100));
        const sw = stage.clientWidth || 0;
        const sh = stage.clientHeight || 0;
        let px = Number.isFinite(nextX) ? nextX : 24;
        let py = Number.isFinite(nextY) ? nextY : 24;
        if (sw > 0 && sh > 0) {
          const margin = 96;
          px = Math.max(-natW * z + margin, Math.min(sw - margin, px));
          py = Math.max(-natH * z + margin, Math.min(sh - margin, py));
        }
        q.erdZoom = z;
        q.erdPan = { x: Math.round(px * 10) / 10, y: Math.round(py * 10) / 10 };
        if (viewport) {
          viewport.classList.toggle('is-animating', Boolean(animate));
          viewport.style.transform = `translate3d(${q.erdPan.x}px, ${q.erdPan.y}px, 0) scale(${z})`;
        } else {
          svgEl.style.width = `${Math.round(natW * z)}px`;
          svgEl.style.height = `${Math.round(natH * z)}px`;
        }
        const dotStep = Math.max(10, Math.round(18 * z * 10) / 10);
        stage.style.backgroundPosition = `${q.erdPan.x}px ${q.erdPan.y}px`;
        stage.style.backgroundSize = `${dotStep}px ${dotStep}px`;
        const lbl = body.querySelector('#btnDbErdZoomReset');
        if (lbl) lbl.textContent = `${Math.round(z * 100)}%`;
      };

      const zoomAt = (nextZoom, clientX = null, clientY = null, opts = {}) => {
        const z0 = q.erdZoom || 1;
        const z1 = Math.max(0.2, Math.min(2.5, Math.round(nextZoom * 100) / 100));
        const p0 = q.erdPan || { x: 24, y: 24 };
        const rect = stage.getBoundingClientRect?.();
        const sw = stage.clientWidth || rect?.width || 600;
        const sh = stage.clientHeight || rect?.height || 400;
        const ax = clientX != null && rect ? clientX - rect.left : sw / 2;
        const ay = clientY != null && rect ? clientY - rect.top : sh / 2;
        const worldX = (ax - p0.x) / z0;
        const worldY = (ay - p0.y) / z0;
        setViewport(z1, ax - worldX * z1, ay - worldY * z1, opts);
      };

      const fitDiagram = (opts = {}) => {
        const sw = stage.clientWidth || natW;
        const sh = stage.clientHeight || natH;
        const availW = Math.max(200, sw - 56);
        const availH = Math.max(200, sh - 64);
        const z = Math.max(0.2, Math.min(1.15, availW / natW, availH / natH));
        const cx = (sw - natW * z) / 2;
        const cy = Math.max(20, (sh - natH * z) / 2);
        setViewport(z, cx, cy, opts);
      };

      centerOnTable = (tableKey, opts = {}) => {
        const p = layout?.pos?.get(tableKey);
        if (!p) return;
        const z = q.erdZoom || 1;
        const sw = stage.clientWidth || 600;
        const sh = stage.clientHeight || 400;
        setViewport(z, sw / 2 - p.cx * z, sh / 2 - p.cy * z, opts);
      };

      if (!q.erdPan && stage.clientWidth > 0 && stage.clientHeight > 0) {
        if (natW * zoom <= stage.clientWidth - 48 && natH * zoom <= stage.clientHeight - 48) {
          setViewport(zoom, (stage.clientWidth - natW * zoom) / 2, Math.max(24, (stage.clientHeight - natH * zoom) / 2));
        } else {
          const availW = Math.max(200, stage.clientWidth - 40);
          const availH = Math.max(200, stage.clientHeight - 56);
          const z = Math.max(0.72, Math.min(1, Math.round(Math.min(availW / natW, availH / natH) * 100) / 100));
          const cx = Math.max(16, (stage.clientWidth - natW * z) / 2);
          const cy = Math.max(20, (stage.clientHeight - natH * z) / 2);
          setViewport(z, cx, cy);
        }
      } else {
        setViewport(zoom, pan.x, pan.y);
      }

      body.querySelector('#btnDbErdZoomOut').onclick = () => zoomAt((q.erdZoom || 1) - 0.15, null, null, { animate: true });
      body.querySelector('#btnDbErdZoomIn').onclick = () => zoomAt((q.erdZoom || 1) + 0.15, null, null, { animate: true });
      body.querySelector('#btnDbErdZoomReset').onclick = () => {
        if (Math.abs((q.erdZoom || 1) - 1) < 0.01) {
          const sw = stage.clientWidth || natW;
          const sh = stage.clientHeight || natH;
          setViewport(1, Math.max(24, (sw - natW) / 2), Math.max(24, (sh - natH) / 2), { animate: true });
        } else {
          zoomAt(1, null, null, { animate: true });
        }
      };
      body.querySelector('#btnDbErdZoomFit').onclick = () => fitDiagram({ animate: true });
      stage.ondblclick = (e) => {
        if (e.target.closest('[data-erd-table]') || e.target.closest('button')) return;
        fitDiagram({ animate: true });
      };
      stage.onwheel = (e) => {
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          const z0 = q.erdZoom || 1;
          const factor = Math.abs(e.deltaY) >= 40 ? (e.deltaY < 0 ? 1.12 : 1 / 1.12) : Math.exp(-e.deltaY * 0.008);
          zoomAt(z0 * factor, e.clientX, e.clientY);
          return;
        }
        const p0 = q.erdPan || { x: 24, y: 24 };
        const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
        const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
        setViewport(q.erdZoom || 1, p0.x - dx, p0.y - dy);
      };

      const searchInp = body.querySelector('#inpDbErdSearch');
      if (searchInp) {
        searchInp.oninput = () => {
          q.erdSearch = searchInp.value;
          const needle = q.erdSearch.trim().toLowerCase();
          stage.querySelectorAll('[data-erd-table]').forEach((card) => {
            const tbl = card.getAttribute('data-erd-table') || '';
            const cols = [...card.querySelectorAll('[data-erd-col]')];
            let anyCol = false;
            for (const cEl of cols) {
              const hit = Boolean(needle && (cEl.getAttribute('data-erd-col') || '').toLowerCase().includes(needle));
              cEl.classList.toggle('is-search-hit', hit);
              if (hit) anyCol = true;
            }
            card.classList.toggle('is-search-match', Boolean(needle && (tbl.toLowerCase().includes(needle) || anyCol)));
          });
        };
        searchInp.onkeydown = (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const firstMatch = stage.querySelector('[data-erd-table].is-search-match');
            if (firstMatch) {
              const name = firstMatch.getAttribute('data-erd-table');
              applyHighlight(name);
              centerOnTable(name, { animate: true });
            }
          } else if (e.key === 'Escape' && q.erdSearch) {
            e.preventDefault();
            searchInp.value = '';
            searchInp.oninput();
          }
        };
      }

      const activePointers = new Map();
      let drag = null;
      let pinch = null;
      let moved = false;
      if (q.erdSelected) applyHighlight(q.erdSelected);
      else syncErdPanels();

      stage.onpointerdown = (e) => {
        if ((e.button !== 0 && e.button !== 1) || e.target.closest('button')) return;
        if (e.button === 1) e.preventDefault();
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        stage.setPointerCapture?.(e.pointerId);
        if (activePointers.size === 2) {
          const pts = [...activePointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
          const midX = (pts[0].x + pts[1].x) / 2;
          const midY = (pts[0].y + pts[1].y) / 2;
          pinch = { dist, midX, midY, z0: q.erdZoom || 1, pan0: { ...(q.erdPan || { x: 24, y: 24 }) } };
          drag = null;
          moved = true;
          return;
        }
        moved = false;
        const p0 = q.erdPan || { x: 24, y: 24 };
        drag = { x: e.clientX, y: e.clientY, px: p0.x, py: p0.y };
        stage.classList.add('is-dragging');
      };
      stage.onpointermove = (e) => {
        if (activePointers.has(e.pointerId)) {
          activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        }
        if (pinch && activePointers.size >= 2) {
          const pts = [...activePointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
          const midX = (pts[0].x + pts[1].x) / 2;
          const midY = (pts[0].y + pts[1].y) / 2;
          const scale = dist / pinch.dist;
          const z1 = Math.max(0.2, Math.min(2.5, pinch.z0 * scale));
          const rect = stage.getBoundingClientRect?.();
          const ax = rect ? midX - rect.left : midX;
          const ay = rect ? midY - rect.top : midY;
          const ox = rect ? pinch.midX - rect.left : pinch.midX;
          const oy = rect ? pinch.midY - rect.top : pinch.midY;
          const worldX = (ox - pinch.pan0.x) / pinch.z0;
          const worldY = (oy - pinch.pan0.y) / pinch.z0;
          setViewport(z1, ax - worldX * z1, ay - worldY * z1);
          return;
        }
        if (!drag) return;
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
        setViewport(q.erdZoom || 1, drag.px + dx, drag.py + dy);
      };
      const endDrag = (e) => {
        if (e?.pointerId != null) activePointers.delete(e.pointerId);
        if (activePointers.size < 2) pinch = null;
        drag = null;
        stage.classList.remove('is-dragging');
      };
      stage.onpointerup = endDrag;
      stage.onpointercancel = endDrag;
      stage.onkeydown = (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
        if (e.key === '=' || e.key === '+') {
          e.preventDefault();
          zoomAt((q.erdZoom || 1) + 0.15, null, null, { animate: true });
        } else if (e.key === '-') {
          e.preventDefault();
          zoomAt((q.erdZoom || 1) - 0.15, null, null, { animate: true });
        } else if (e.key === '0') {
          e.preventDefault();
          zoomAt(1, null, null, { animate: true });
        } else if (e.key === 'f' || e.key === 'F') {
          e.preventDefault();
          fitDiagram({ animate: true });
        }
      };
      stage.onclick = (e) => {
        if (moved) return;
        const openBtn = e.target.closest('[data-erd-open-table]');
        if (openBtn) {
          openTableByKey(openBtn.dataset.erdOpenTable);
          return;
        }
        const expBtn = e.target.closest('[data-erd-expand]');
        if (expBtn) {
          const k = expBtn.dataset.erdExpand;
          if (q.erdExpandedTables.has(k)) q.erdExpandedTables.delete(k);
          else q.erdExpandedTables.add(k);
          rerenderViewer();
          return;
        }
        const colEl = e.target.closest('[data-erd-col]');
        const box = e.target.closest('[data-erd-table]');
        const clicked = box?.getAttribute('data-erd-table') || '';
        if (colEl && clicked && (colEl.classList.contains('is-fk') || colEl.classList.contains('is-pk'))) {
          applyHighlight(clicked, colEl.getAttribute('data-erd-col') || '');
          return;
        }
        applyHighlight(clicked === q.erdSelected ? '' : clicked);
      };
    }
  }

  async function loadRedisInfoTab(tab) {
    const q = tab.dbQuery;
    q.running = true;
    q.error = null;
    rerenderViewer();
    try {
      q.info = await callTool('sidekick_db', { action: 'redis_info', connId: q.connId, workspaces: getWorkspaceList() });
      dbState.redisInfoByConn.set(q.connId, q.info);
    } catch (err) {
      q.error = err.message;
    } finally {
      q.running = false;
      rerenderViewer();
    }
  }

  function renderRedisInfoTabBody(tab, body, q) {
    body.classList.add('db-mode');
    const info = q.info;
    if (!info) {
      if (!q.running && !q.error) queueMicrotask(() => loadRedisInfoTab(tab));
      body.innerHTML = q.error
        ? `<div class="sidebar-empty"><div class="db-err-text">${esc(q.error)}</div><button type="button" class="btn-sm secondary" id="btnRedisInfoRetry">Retry</button></div>`
        : '<div class="sidebar-empty">Loading server info…</div>';
      const retry = body.querySelector('#btnRedisInfoRetry');
      if (retry) retry.onclick = () => loadRedisInfoTab(tab);
      return;
    }
    const sections = parseRedisInfo(info.info || '');
    const get = (sec, k) => sections.find((s) => s.section.toLowerCase() === sec)?.entries.find(([key]) => key === k)?.[1] ?? '';
    const stat = (label, value, sub = '') =>
      `<div class="db-stat-card"><div class="db-stat-label">${esc(label)}</div><div class="db-stat-value">${esc(String(value || '—'))}</div>${sub ? `<div class="db-stat-sub">${esc(sub)}</div>` : ''}</div>`;
    const hits = Number(get('stats', 'keyspace_hits')) || 0;
    const misses = Number(get('stats', 'keyspace_misses')) || 0;
    const hitRate = hits + misses ? `${((hits / (hits + misses)) * 100).toFixed(1)}%` : '—';
    const uptime = Number(get('server', 'uptime_in_seconds')) || 0;
    const filter = (q.infoFilter || '').toLowerCase();
    body.innerHTML = `
      <div class="db-toolbar">
        <div class="db-toolbar-group"><strong class="db-toolbar-title">${esc(q.connLabel || '')}</strong><span class="db-page-meta">Redis ${esc(get('server', 'redis_version'))} · ${esc(get('server', 'redis_mode') || 'standalone')} · current db${esc(info.currentDb)}</span></div>
        <div class="db-toolbar-spacer"></div>
        <div class="db-actionbar">${actionBtn({ id: 'btnRedisInfoRefresh', icon: 'refresh', title: q.running ? 'Loading…' : 'Refresh', disabled: q.running, extraClass: q.running ? 'is-spinning' : '' })}</div>
      </div>
      <div class="db-info-scroll scroller">
        <div class="db-stat-grid">
          ${stat('Memory used', get('memory', 'used_memory_human'), `peak ${get('memory', 'used_memory_peak_human') || '—'}`)}
          ${stat('Clients', info.clients ?? get('clients', 'connected_clients'), `blocked ${get('clients', 'blocked_clients') || 0}`)}
          ${stat('Ops / sec', get('stats', 'instantaneous_ops_per_sec'))}
          ${stat('Hit rate', hitRate, `${hits.toLocaleString()} hits · ${misses.toLocaleString()} misses`)}
          ${stat('Uptime', formatRedisTtl(uptime))}
          ${stat('Total keys', (info.keyspace || []).reduce((a, k) => a + k.keys, 0).toLocaleString(), `${(info.keyspace || []).length} database(s)`)}
        </div>
        <div class="db-section-title">Keyspace</div>
        ${
          (info.keyspace || []).length
            ? `<table class="db-grid db-mini-grid"><thead><tr><th>DB</th><th>Keys</th><th>With TTL</th><th>Avg TTL</th><th></th></tr></thead><tbody>
            ${info.keyspace
              .map(
                (k) => `<tr class="${String(k.db) === String(info.currentDb) ? 'is-row-selected' : ''}"><td class="db-cell">db${esc(k.db)}</td><td class="db-cell db-num">${k.keys.toLocaleString()}</td><td class="db-cell db-num">${k.expires.toLocaleString()}</td><td class="db-cell">${k.avgTtl ? formatRedisTtl(Math.round(k.avgTtl / 1000)) : '—'}</td>
                <td class="db-cell">${String(k.db) === String(info.currentDb) ? '<span class="db-pk-tag">CURRENT</span>' : `<button type="button" class="db-link-btn" data-redis-use-db="${esc(k.db)}">Use</button>`}</td></tr>`,
              )
              .join('')}
          </tbody></table>`
            : '<div class="db-tree-msg">No keys in any database.</div>'
        }
        ${
          (info.slowlog || []).length
            ? `<div class="db-section-title">Slow log (latest ${info.slowlog.length})</div>
          <table class="db-grid db-mini-grid"><thead><tr><th>When</th><th>Duration</th><th>Command</th></tr></thead><tbody>
          ${info.slowlog
            .map((e) => `<tr><td class="db-cell">${esc(relativeTime(e.at))}</td><td class="db-cell db-num">${(e.micros / 1000).toFixed(1)} ms</td><td class="db-cell db-mono">${esc(e.command)}</td></tr>`)
            .join('')}
          </tbody></table>`
            : ''
        }
        <div class="db-section-title">INFO <input type="text" class="db-inline-filter" id="inpRedisInfoFilter" value="${esc(q.infoFilter || '')}" placeholder="Filter fields…" aria-label="Filter INFO fields" /></div>
        <div class="db-redis-info-wrap db-redis-info-inline">
          ${sections
            .map((sec) => {
              const rows = sec.entries.filter(([k, v]) => !filter || k.toLowerCase().includes(filter) || String(v).toLowerCase().includes(filter));
              if (!rows.length) return '';
              return `<div class="db-redis-info-sec"><div class="db-redis-info-title">${esc(sec.section)}</div><table class="db-grid db-redis-info-table"><tbody>${rows
                .map(([k, v]) => `<tr><td class="db-cell db-redis-info-k">${esc(k)}</td><td class="db-cell db-redis-info-v">${esc(v)}</td></tr>`)
                .join('')}</tbody></table></div>`;
            })
            .join('')}
        </div>
      </div>`;
    body.querySelector('#btnRedisInfoRefresh').onclick = () => loadRedisInfoTab(tab);
    const f = body.querySelector('#inpRedisInfoFilter');
    if (f) {
      f.oninput = () => {
        const pos = f.selectionStart;
        q.infoFilter = f.value;
        rerenderViewer();
        const nf = body.querySelector('#inpRedisInfoFilter');
        if (nf) {
          nf.focus();
          try {
            nf.setSelectionRange(pos, pos);
          } catch {}
        }
      };
    }
    body.onclick = (e) => {
      const use = e.target.closest('[data-redis-use-db]');
      if (use) {
        const conn = findConnection(q.connId);
        if (conn) switchRedisDb(conn, use.dataset.redisUseDb).then(() => loadRedisInfoTab(tab));
      }
    };
  }

  function sortTablesWithPins(connId, list, database = '') {
    if (!dbState.pinnedTables.size) return list;
    const pinned = [];
    const rest = [];
    for (const t of list) {
      const k = tableSelectionKey(connId, t.schema, t.name, database);
      if (dbState.pinnedTables.has(k)) pinned.push(t);
      else rest.push(t);
    }
    return [...pinned, ...rest];
  }

  function togglePinTable(key) {
    if (!key) return;
    if (dbState.pinnedTables.has(key)) dbState.pinnedTables.delete(key);
    else dbState.pinnedTables.add(key);
    savePinnedTables(dbState.pinnedTables);
    rerenderSidebar();
  }

  async function togglePeekTable(c, { database = '', schema = 'public', name, key }) {
    if (!c || !name || !key) return;
    if (dbState.peekedTables.has(key)) {
      dbState.peekedTables.delete(key);
      rerenderSidebar();
      return;
    }
    dbState.peekedTables.add(key);
    const cacheKey = `${c.id}|${database}|${schema}|${name}`;
    const cached = columnCache.get(cacheKey);
    if (cached?.columns?.length) {
      dbState.peekData.set(key, { columns: cached.columns, error: null });
      rerenderSidebar();
      return;
    }
    dbState.peekLoading.add(key);
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_db', {
        action: 'table_schema',
        connId: c.id,
        database: database || undefined,
        schema,
        table: name,
        workspaces: getWorkspaceList(),
      });
      const cols = Array.isArray(res.columns) ? res.columns : [];
      columnCache.set(cacheKey, { at: Date.now(), columns: cols });
      dbState.peekData.set(key, { columns: cols, error: null });
    } catch (err) {
      dbState.peekData.set(key, { columns: [], error: err.message });
    } finally {
      dbState.peekLoading.delete(key);
      rerenderSidebar();
    }
  }

  function renderPgTableRowHtml(c, t, { database = '', indent = false } = {}) {
    const depth = indent ? 2 : 1; // under a database row, or straight under the connection
    const key = tableSelectionKey(c.id, t.schema, t.name, database);
    const sel = dbState.selectedTableKey === key ? 'selected' : '';
    const isPinned = dbState.pinnedTables.has(key);
    const isPeeked = dbState.peekedTables.has(key);
    const canPeek = c.driver !== 'redis' && c.driver !== 'mongodb';
    const display =
      t.schema && t.schema !== 'public' && t.schema !== 'main'
        ? `${t.schema}.${t.name}`
        : t.name;
    const hint =
      t.type === 'view'
        ? '<span class="host-meta-tag">VIEW</span>'
        : t.approxRows != null
          ? `<span class="db-row-hint">${esc(formatApproxRows(t.approxRows))}</span>`
          : '';
    let peekHtml = '';
    if (canPeek && isPeeked) {
      if (dbState.peekLoading.has(key)) {
        peekHtml = `<div class="db-col-peek" style="--depth:${depth}">Loading columns…</div>`;
      } else {
        const pd = dbState.peekData.get(key);
        if (pd?.error) {
          peekHtml = `<div class="db-col-peek is-err" style="--depth:${depth}">${esc(pd.error)}</div>`;
        } else {
          const cols = pd?.columns || [];
          peekHtml = `<div class="db-col-peek" style="--depth:${depth}">${
            cols.length
              ? cols
                  .slice(0, 18)
                  .map(
                    (col) => `<div class="db-col-peek-row">
                      <span class="db-col-peek-k ${col.isPk ? 'is-pk' : ''}">${col.isPk ? 'PK' : ''}</span>
                      <span class="db-col-peek-n">${esc(col.name)}</span>
                      <span class="db-col-peek-t">${esc(col.type || '')}</span>
                    </div>`,
                  )
                  .join('') + (cols.length > 18 ? `<div class="db-col-peek-more">+${cols.length - 18} more</div>` : '')
              : '<div class="db-col-peek-more">No columns</div>'
          }</div>`;
        }
      }
    }
    return `
      <div class="db-table-item ${isPinned ? 'is-pinned' : ''} ${isPeeked ? 'is-peeked' : ''}">
        <div class="db-table-row-wrap">
          <button type="button" class="tree-row sk-row is-leaf db-table-row ${sel}" style="--depth:${depth}" data-db-open-table="${esc(c.id)}" ${database ? `data-db-database="${esc(database)}"` : ''} data-db-schema="${esc(t.schema || 'public')}" data-db-table="${esc(t.name)}" data-db-kind="${esc(t.type || 'table')}" title="${esc(database ? `${database}.${display}` : display)}">
            <span class="tree-icon">${t.type === 'view' ? DB_ICONS.view : DB_ICONS.table}</span>
            <span class="tree-name">${isPinned ? `<span class="db-pin-dot" title="Pinned">${codicon('pinned')}</span>` : ''}${esc(display)}</span>
            ${hint}
          </button>
          ${
            canPeek
              ? `<div class="db-table-row-acts">
                  <button type="button" class="row-action-btn db-row-pin-btn ${isPinned ? 'is-active' : ''}" data-db-pin="${esc(key)}" title="${isPinned ? 'Unpin table' : 'Pin table to top'}" aria-label="${isPinned ? 'Unpin' : 'Pin'} ${esc(t.name)}" aria-pressed="${isPinned}">${codicon('pinned')}</button>
                  <button type="button" class="row-action-btn db-row-peek-btn ${isPeeked ? 'is-active' : ''}" data-db-peek="${esc(key)}" data-db-conn="${esc(c.id)}" ${database ? `data-db-database="${esc(database)}"` : ''} data-db-schema="${esc(t.schema || 'public')}" data-db-table="${esc(t.name)}" title="${isPeeked ? 'Hide columns' : 'Peek columns'}" aria-label="Peek columns of ${esc(t.name)}" aria-expanded="${isPeeked}">${isPeeked ? ICONS.chevronDown : ICONS.chevronRight}</button>
                </div>`
              : ''
          }
        </div>
        ${peekHtml}
      </div>`;
  }

  function renderPgSidebarChildrenHtml(c, tState) {
    if (tState?.loading && !tState.databases) {
      return '<div class="db-tree-msg">Connecting and loading databases...</div>';
    }
    if (tState?.error) {
      return `
        <div class="db-tree-error" role="alert">
          <div>${esc(tState.error)}</div>
          <button type="button" class="btn-sm secondary" data-db-retry-conn="${esc(c.id)}">Retry</button>
        </div>`;
    }
    if (!tState) return '';
    const dbs = tState.databases || [];
    if (!dbState.pg.initialized.has(c.id)) {
      dbState.pg.initialized.add(c.id);
      const def = dbs.find((d) => d.name === (tState.defaultDatabase || c.database || 'postgres')) || dbs[0];
      if (def) dbState.pg.expandedDbs.add(`${c.id}:${def.name}`);
    }
    const rawFilter = dbState.tableFilterByConn.get(c.id) || '';
    const filterVal = rawFilter.trim().toLowerCase();
    const allTables = tState.tables || [];
    const filterBox =
      allTables.length > 8 || filterVal || dbs.length > 1
        ? `<div class="db-table-filter-wrap"><input type="text" class="db-table-filter" data-db-filter="${esc(c.id)}" value="${esc(rawFilter)}" placeholder="Filter databases or tables..." aria-label="Filter databases or tables in ${esc(c.label)}" /></div>`
        : '';
    const rows = dbs
      .map((d) => {
        const dbTables = allTables.filter((t) => (t.database || tState.defaultDatabase) === d.name);
        const filtered = filterVal
          ? dbTables.filter(
              (t) =>
                t.name.toLowerCase().includes(filterVal) ||
                (t.schema && t.schema.toLowerCase().includes(filterVal)),
            )
          : dbTables;
        if (filterVal && !filtered.length && !d.name.toLowerCase().includes(filterVal)) return '';
        const open = dbState.pg.expandedDbs.has(`${c.id}:${d.name}`) || Boolean(filterVal && filtered.length);
        const count = d.loaded === false ? (d.canConnect === false ? 'locked' : '') : `${dbTables.length}`;
        let children = '';
        if (open) {
          if (d.loading) children = '<div class="db-tree-msg" style="--depth:2">Loading tables…</div>';
          else if (d.error) {
            children = `
              <div class="db-tree-msg db-err-text" style="--depth:2">
                <span>${esc(d.error)}</span>
                <button type="button" class="db-link-btn" data-pg-db-retry="${esc(c.id)}" data-pg-dbname="${esc(d.name)}">Retry</button>
              </div>`;
          } else if (!filtered.length) {
            children = `<div class="db-tree-msg" style="--depth:2">${filterVal ? 'No matching tables.' : 'No tables found.'}</div>`;
          } else {
            children = sortTablesWithPins(c.id, filtered, d.name)
              .map((t) => renderPgTableRowHtml(c, t, { database: d.name, indent: true }))
              .join('');
          }
        }
        return `
          <div class="db-mongo-db">
            <div class="tree-row sk-row db-mongo-db-row" style="--depth:1" data-pg-db="${esc(d.name)}" data-pg-conn="${esc(c.id)}" title="${esc(d.name)}${d.canConnect === false ? ' (no CONNECT privilege)' : ''}">
              <button type="button" class="db-mongo-db-main" data-pg-db-toggle="${esc(c.id)}" data-pg-dbname="${esc(d.name)}" aria-expanded="${open}">
                <span class="tree-chevron">${open ? ICONS.chevronDown : ICONS.chevronRight}</span>
                <span class="tree-icon">${DB_ICONS.database}</span>
                <span class="tree-name">${esc(d.name)}</span>
                ${count !== '' ? `<span class="db-row-hint">${esc(count)}</span>` : ''}
              </button>
              <span class="db-mongo-db-actions">
                <button type="button" class="row-action-btn" data-pg-erd="${esc(c.id)}" data-pg-dbname="${esc(d.name)}" title="ER Diagram (${esc(d.name)})" aria-label="ER Diagram for ${esc(d.name)}">${DB_ICONS.erd}</button>
                <button type="button" class="row-action-btn" data-pg-sql="${esc(c.id)}" data-pg-dbname="${esc(d.name)}" title="New SQL Query (${esc(d.name)})" aria-label="New SQL Query for ${esc(d.name)}">${DB_ICONS.sql}</button>
              </span>
            </div>
            ${children}
          </div>`;
      })
      .join('');
    return `${filterBox}${renderTableActionConfirmHtml(c)}<div class="db-table-list db-mongo-tree">${rows || '<div class="db-tree-msg">No databases found.</div>'}</div>`;
  }

  // One row per target: .env entries of several services that point at the same database are merged
  function groupConnections(list) {
    const groups = new Map();
    for (const c of list) {
      const key = c.targetId ? `${c.targetId}|${c.readOnly}|${c.envTag}` : c.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    return [...groups.values()].map((members) => ({
      conn: members.find((m) => dbState.expandedConns.has(m.id)) || members.find((m) => m.connected) || members[0],
      members,
    }));
  }

  function describeConnection(c, members) {
    const address = `${c.host}:${c.port}`;
    const full = c.driver === 'sqlite' ? c.sourceRel || c.filePath : `${c.username ? `${c.username}@` : ''}${address}${c.database ? `/${c.database}` : ''}`;
    if (c.source !== 'env') {
      return { title: c.label, sub: c.driver === 'sqlite' ? full : `${address}${c.database ? `/${c.database}` : ''}`, tooltip: `${c.label} (${full})` };
    }
    const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
    const services = [...new Set(members.map((m) => {
      const parts = String(m.sourceRel || '').split(/[\\/]/);
      return parts.length > 1 ? parts[parts.length - 2] : baseName(m.workspace);
    }).filter(Boolean))];
    const title = c.driver === 'redis' ? `db${c.database || 0}` : c.driver === 'sqlite' ? baseName(c.filePath) : c.database || c.host;
    const owner = services.length > 1 ? `${services.length} services` : services[0] || '';
    const sub = c.driver === 'sqlite' ? full : [owner, address].filter(Boolean).join(' · ');
    const files = members.map((m) => m.sourceRel).filter(Boolean);
    return { title, sub, tooltip: [full, ...files].join('\n') };
  }

  function renderDbSidebarBody(container) {
    // Capture live scroll position before replacing innerHTML; skip zeroing when hidden (display: none in narrow-viewer)
    const prevWrap = container.querySelector('.db-sidebar-wrap');
    if (prevWrap && (prevWrap.scrollTop > 0 || prevWrap.clientHeight > 0)) {
      dbState.sidebarScrollTop = prevWrap.scrollTop;
    }

    if (!dbState.loaded && !dbState.loading) {
      queueMicrotask(() => refreshConnections({ silent: false }));
    }

    const panelHtml =
      dbState.sidebarPanel === 'add' || dbState.sidebarPanel === 'edit'
        ? renderConnFormHtml()
        : dbState.sidebarPanel === 'import'
          ? renderImportPanelHtml()
          : dbState.sidebarPanel === 'redis-add'
            ? renderRedisAddFormHtml()
            : '';

    let contentHtml = '';
    if (dbState.loading && !dbState.loaded) {
      contentHtml = '<div class="sidebar-empty">Scanning workspace .env and SQLite files...</div>';
    } else if (dbState.error) {
      contentHtml = `
        <div class="sidebar-empty">
          <div style="color:var(--sk-git-deleted);margin-bottom:8px">${esc(dbState.error)}</div>
          <button type="button" class="btn-sm secondary" id="btnDbRetryList">Retry</button>
        </div>`;
    } else if (dbState.connections.length === 0) {
      contentHtml = `
        <div class="ops-empty-card">
          <div class="ops-empty-title">No databases detected</div>
          <div>No PostgreSQL, MySQL, MongoDB, Redis, or SQLite credentials found in <code>.env</code> or workspace files.</div>
          <div class="ops-empty-actions">
            <button type="button" class="btn-sm primary" id="btnDbEmptyAdd">Add Connection</button>
            <button type="button" class="btn-sm secondary" id="btnDbEmptyImport">Import URI</button>
          </div>
        </div>`;
    } else {
      const cq = dbState.connFilter.trim().toLowerCase();
      const grouped = groupConnections(dbState.connections).filter(({ conn: c }) => {
        if (!cq) return true;
        return (
          String(c.label || '').toLowerCase().includes(cq) ||
          String(c.driver || '').toLowerCase().includes(cq) ||
          String(c.host || '').toLowerCase().includes(cq) ||
          String(c.database || '').toLowerCase().includes(cq)
        );
      });
      const itemsHtml = grouped
        .map(({ conn: c, members }) => {
          const isOpen = dbState.expandedConns.has(c.id);
          const tState = dbState.tablesByConn.get(c.id);
          const statusClass = tState?.error ? 'error' : c.connected ? 'connected' : 'idle';
          const driverTag = driverBadgeLabel(c.driver);
          // Saved is the normal case; only connections found in a file are marked
          const sourceTag = c.source === 'file' ? 'file' : '';
          const shown = describeConnection(c, members);

          let childrenHtml = '';
          if (isOpen) {
            if (c.driver === 'redis') {
              childrenHtml = renderRedisSidebarChildrenHtml(c, tState);
            } else if (c.driver === 'mongodb') {
              childrenHtml = mongoView.renderSidebarChildrenHtml(c, tState);
            } else if (c.driver === 'postgres' && Array.isArray(tState?.databases) && tState.databases.length > 0) {
              childrenHtml = renderPgSidebarChildrenHtml(c, tState);
            } else if (tState?.loading) {
              childrenHtml = '<div class="db-tree-msg">Connecting and loading tables...</div>';
            } else if (tState?.error) {
              childrenHtml = `
                <div class="db-tree-error" role="alert">
                  <div>${esc(tState.error)}</div>
                  <button type="button" class="btn-sm secondary" data-db-retry-conn="${esc(c.id)}">Retry</button>
                </div>`;
            } else if (tState) {
              const filterVal = (dbState.tableFilterByConn.get(c.id) || '').trim().toLowerCase();
              const allTables = tState.tables || [];
              const filtered = filterVal
                ? allTables.filter(
                    (t) =>
                      t.name.toLowerCase().includes(filterVal) ||
                      (t.schema && t.schema.toLowerCase().includes(filterVal)),
                  )
                : allTables;
              const filterBox =
                allTables.length > 8
                  ? `<div class="db-table-filter-wrap"><input type="text" class="db-table-filter" data-db-filter="${esc(c.id)}" value="${esc(dbState.tableFilterByConn.get(c.id) || '')}" placeholder="Filter ${allTables.length} tables..." aria-label="Filter tables in ${esc(c.label)}" /></div>`
                  : '';
              if (allTables.length === 0) {
                childrenHtml = `
                  <div class="db-tree-msg">
                    <span>No tables found.</span>
                    <button type="button" class="btn-sm secondary" data-db-sql="${esc(c.id)}">Open SQL Runner</button>
                  </div>`;
              } else if (filtered.length === 0) {
                childrenHtml = `${filterBox}<div class="db-tree-msg">No tables match "${esc(filterVal)}".</div>`;
              } else {
                const rowsHtml = sortTablesWithPins(c.id, filtered)
                  .map((t) => renderPgTableRowHtml(c, t))
                  .join('');
                childrenHtml = `${filterBox}${renderTableActionConfirmHtml(c)}<div class="db-table-list">${rowsHtml}</div>`;
              }
            }
          }

          const deleteConfirmHtml =
            dbState.confirmDeleteId === c.id
              ? `
              <div class="inline-confirm" style="margin:4px 8px">
                <span>Delete saved connection "${esc(c.label)}"?</span>
                <div class="inline-confirm-actions">
                  <button type="button" class="btn-sm danger" data-db-del-yes="${esc(c.id)}">Delete</button>
                  <button type="button" class="btn-sm secondary" id="btnDbDelNo">Cancel</button>
                </div>
              </div>`
              : '';

          return `
            <div class="db-conn-group">
              <div class="db-conn-row ${isOpen ? 'expanded' : ''} ${c.connected ? 'is-connected' : ''} ${tState?.error ? 'is-error' : ''} ${c.envTag === 'production' ? 'is-production' : ''}" data-db-conn-row="${esc(c.id)}">
                <button type="button" class="db-conn-main" data-db-toggle="${esc(c.id)}" aria-expanded="${isOpen}" title="${esc(shown.tooltip)}">
                  <span class="tree-chevron">${isOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
                  <span class="db-dot ${statusClass}" aria-hidden="true"></span>
                  <span class="db-conn-text">
                    <span class="db-conn-title">
                      <span class="tree-name">${esc(shown.title || c.label || c.name || c.database || c.host || 'Database')}</span>
                      <span class="host-meta-tag">${esc(driverTag)}</span>
                      ${sourceTag ? `<span class="host-meta-tag">${esc(sourceTag)}</span>` : ''}
                      ${c.envTag ? `<span class="host-meta-tag db-env-tag is-${esc(c.envTag)}" title="Environment: ${esc(c.envTag)}">${esc(ENV_TAG_LABEL[c.envTag] || c.envTag)}</span>` : ''}
                      ${c.readOnly ? `<span class="db-ro-badge" title="Read-only: writes are blocked">${DB_ICONS.lock}</span>` : ''}
                    </span>
                    <span class="db-conn-sub sk-sensitive">${esc(shown.sub)}</span>
                  </span>
                </button>
                <div class="db-conn-actions">
                  ${c.driver !== 'redis' && c.driver !== 'mongodb' ? `<button type="button" class="row-action-btn" data-db-erd="${esc(c.id)}" title="Open ER Diagram" aria-label="Open ER Diagram for ${esc(c.label)}">${DB_ICONS.erd}</button>` : ''}
                  <button type="button" class="row-action-btn" data-db-sql="${esc(c.id)}" title="${c.driver === 'redis' ? 'Open Redis CLI' : c.driver === 'mongodb' ? 'Open Mongo Shell' : 'Open SQL Query Runner'}" aria-label="${c.driver === 'redis' ? 'Open Redis CLI' : c.driver === 'mongodb' ? 'Open Mongo Shell' : 'Open SQL Runner'} for ${esc(c.label)}">${DB_ICONS.sql}</button>
                  <button type="button" class="row-action-btn" data-db-more="${esc(c.id)}" title="More Connection Actions" aria-label="More actions for ${esc(c.label)}">${ICONS.ellipsis}</button>
                </div>
              </div>
              ${deleteConfirmHtml}
              ${childrenHtml}
            </div>`;
        })
        .join('');
      const connFilterBar =
        dbState.connections.length > 5
          ? `<div class="ops-filter-bar"><div class="input-wrap"><input id="dbConnFilterInput" type="text" placeholder="Filter connections…" value="${esc(dbState.connFilter)}" autocomplete="off" spellcheck="false" aria-label="Filter database connections" /></div></div>`
          : '';
      contentHtml = `${connFilterBar}<div class="db-conn-list">${itemsHtml || '<div class="sidebar-empty">No connections match this filter.</div>'}</div>`;
    }

    container.innerHTML = `<div class="scroller db-sidebar-wrap">${panelHtml}${contentHtml}</div>`;
    const wrap = container.querySelector('.db-sidebar-wrap');
    if (wrap) {
      wrap.scrollTop = dbState.sidebarScrollTop;
      wrap.addEventListener('scroll', () => {
        if (wrap.scrollTop > 0 || wrap.clientHeight > 0) {
          dbState.sidebarScrollTop = wrap.scrollTop;
        }
      });
    }
    wireSidebarDom(container);
  }

  // Folding from a stuck (sticky) header: bring the list back to that header instead of jumping further down
  function keepFoldedHeaderInView(button) {
    if (button?.getAttribute('aria-expanded') !== 'true') return;
    const wrap = button.closest('.db-sidebar-wrap');
    const isDatabase = !button.hasAttribute('data-db-toggle');
    const group = button.closest(isDatabase ? '.db-mongo-db' : '.db-conn-group');
    if (!wrap || !group) return;
    const above = isDatabase ? group.closest('.db-conn-group')?.querySelector('.db-conn-row')?.offsetHeight || 0 : 0;
    const delta = group.getBoundingClientRect().top - wrap.getBoundingClientRect().top - above;
    if (delta < 0) wrap.scrollTop += delta;
  }

  function wireSidebarDom(container) {
    // Connection form bindings
    const form = container.querySelector('#dbConnForm');
    if (form && dbState.formDraft) {
      const d = dbState.formDraft;
      const clearFormTestStatus = () => {
        if (!dbState.formTestResult) return;
        dbState.formTestResult = null;
        form.querySelector('.db-form-test-status')?.remove();
      };
      const syncText = (id, key, clearsUri = false) => {
        const el = form.querySelector(id);
        if (el) {
          el.oninput = () => {
            d[key] = el.value;
            if (clearsUri && d.uri) d.uri = '';
            clearFormTestStatus();
          };
        }
      };
      syncText('#dbFieldUri', 'uri');
      syncText('#dbFieldLabel', 'label');
      syncText('#dbFieldHost', 'host', true);
      syncText('#dbFieldPort', 'port', true);
      syncText('#dbFieldDatabase', 'database', true);
      syncText('#dbFieldUsername', 'username', true);
      syncText('#dbFieldPassword', 'password');
      const pwToggleBtn = form.querySelector('#btnDbTogglePassword');
      const pwInput = form.querySelector('#dbFieldPassword');
      if (pwToggleBtn && pwInput) {
        pwToggleBtn.onclick = () => {
          dbState.showFormPassword = !dbState.showFormPassword;
          const show = dbState.showFormPassword;
          pwInput.type = show ? 'text' : 'password';
          pwToggleBtn.innerHTML = show ? DB_ICONS.eyeClosed : DB_ICONS.view;
          const label = show ? 'Hide password' : 'Show password';
          pwToggleBtn.title = label;
          pwToggleBtn.setAttribute('aria-label', label);
          pwToggleBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
        };
      }
      syncText('#dbFieldFilePath', 'filePath', true);
      syncText('#dbFieldOptions', 'options', true);
      const hostEl = form.querySelector('#dbFieldHost');
      if (hostEl && d.driver === 'mongodb') {
        // Port field hides for multi-host seed lists ("h1:27017,h2:27017")
        hostEl.onchange = () => rerenderSidebar();
      }
      const srvEl = form.querySelector('#dbFieldSrv');
      if (srvEl) {
        srvEl.onchange = () => {
          d.srv = srvEl.checked;
          if (d.srv) d.ssl = true;
          d.uri = '';
          dbState.formTestResult = null;
          rerenderSidebar();
        };
      }
      const envEl = form.querySelector('#dbFieldEnvTag');
      if (envEl) envEl.onchange = () => { d.envTag = envEl.value; };
      const roEl = form.querySelector('#dbFieldReadOnly');
      if (roEl) roEl.onchange = () => { d.readOnly = roEl.checked; };
      const sshEl = form.querySelector('#dbFieldSshHost');
      if (sshEl) sshEl.onchange = () => { d.sshHostId = sshEl.value; clearFormTestStatus(); };

      const drv = form.querySelector('#dbFieldDriver');
      if (drv) {
        drv.onchange = () => {
          const prevDefault = defaultPortForDriver(d.driver);
          d.driver = drv.value;
          d.uri = '';
          dbState.formTestResult = null;
          if (d.driver !== 'sqlite' && (!d.port || d.port === prevDefault)) {
            d.port = defaultPortForDriver(d.driver);
          }
          if (d.driver === 'redis' && (!d.database || d.database === 'postgres')) {
            d.database = '0';
          }
          if (d.driver === 'mongodb' && (d.database === 'postgres' || d.database === '0')) d.database = '';
          rerenderSidebar();
        };
      }
      const ssl = form.querySelector('#dbFieldSsl');
      if (ssl) {
        ssl.onchange = () => {
          d.ssl = ssl.checked;
          if (!d.ssl) d.sslRejectUnauthorized = false;
          d.uri = '';
          clearFormTestStatus();
        };
      }
      const clr = form.querySelector('#dbFieldClearPass');
      if (clr) clr.onchange = () => { d.clearPassword = clr.checked; clearFormTestStatus(); };

      const parseBtn = form.querySelector('#btnDbParseUri');
      if (parseBtn) {
        parseBtn.onclick = () => parseUriIntoDraft(form.querySelector('#dbFieldUri')?.value || '');
      }
      const testBtn = form.querySelector('#btnDbTestForm');
      if (testBtn) testBtn.onclick = () => testConnForm();
      const cancelBtn = form.querySelector('#btnDbCancelForm');
      if (cancelBtn) cancelBtn.onclick = () => closeInlinePanel();
      form.onsubmit = (e) => {
        e.preventDefault();
        submitConnForm();
      };
    }

    // Import form bindings
    const impForm = container.querySelector('#dbImportForm');
    if (impForm) {
      const fmt = impForm.querySelector('#dbImportFormat');
      if (fmt) {
        fmt.onchange = () => {
          dbState.importFormat = fmt.value;
          rerenderSidebar();
        };
      }
      const txt = impForm.querySelector('#dbImportText');
      if (txt) txt.oninput = () => { dbState.importText = txt.value; };
      const fileInput = impForm.querySelector('#dbImportFileInput');
      const pickBtn = impForm.querySelector('#btnDbPickImportFile');
      if (pickBtn && fileInput) {
        pickBtn.onclick = () => fileInput.click();
        fileInput.onchange = async () => {
          const f = fileInput.files?.[0];
          if (!f) return;
          dbState.importText = await f.text();
          if (f.name.includes('servers')) dbState.importFormat = 'pgadmin';
          else if (f.name.includes('data-sources')) dbState.importFormat = 'dbeaver';
          rerenderSidebar();
        };
      }
      const cancelImp = impForm.querySelector('#btnDbCancelImport');
      if (cancelImp) cancelImp.onclick = () => closeInlinePanel();
      impForm.onsubmit = (e) => {
        e.preventDefault();
        submitImport();
      };
    }

    // Redis Add Key form bindings
    const redisAddForm = container.querySelector('#dbRedisAddForm');
    if (redisAddForm && dbState.redisAddDraft) {
      const d = dbState.redisAddDraft;
      const syncRedisField = (id, key) => {
        const el = redisAddForm.querySelector(id);
        if (el) el.oninput = () => { d[key] = el.value; };
      };
      syncRedisField('#dbRedisAddKey', 'key');
      syncRedisField('#dbRedisAddTtl', 'ttl');
      syncRedisField('#dbRedisAddField', 'field');
      syncRedisField('#dbRedisAddMember', 'member');
      syncRedisField('#dbRedisAddScore', 'score');
      syncRedisField('#dbRedisAddValue', 'value');
      const rType = redisAddForm.querySelector('#dbRedisAddType');
      if (rType) {
        rType.onchange = () => {
          d.keyType = rType.value;
          rerenderSidebar();
        };
      }
      const cancelRedisAdd = redisAddForm.querySelector('#btnDbCancelRedisAdd');
      if (cancelRedisAdd) cancelRedisAdd.onclick = () => closeInlinePanel();
      redisAddForm.onsubmit = (e) => {
        e.preventDefault();
        submitRedisAddForm();
      };
    }

    const retryBtn = container.querySelector('#btnDbRetryList');
    if (retryBtn) retryBtn.onclick = () => refreshConnections({ silent: false });
    const emptyAdd = container.querySelector('#btnDbEmptyAdd');
    if (emptyAdd) emptyAdd.onclick = () => openAddForm();
    const emptyImp = container.querySelector('#btnDbEmptyImport');
    if (emptyImp) emptyImp.onclick = () => openImportPanel();

    // Table / Redis key filter inputs
    container.querySelectorAll('[data-db-filter]').forEach((inp) => {
      inp.oninput = () => {
        const id = inp.dataset.dbFilter;
        const pos = inp.selectionStart;
        const val = inp.value;
        dbState.tableFilterByConn.set(id, val);
        const conn = findConnection(id);
        const tState = dbState.tablesByConn.get(id);
        const prevTimer = dbState.redisSearchTimers.get(id);
        if (prevTimer) clearTimeout(prevTimer);
        if (conn?.driver === 'redis') {
          if (!val.trim()) {
            dbState.redisSearchByConn.delete(id);
          } else if (tState?.hasMore && val.trim().length >= 2) {
            dbState.redisSearchTimers.set(
              id,
              setTimeout(() => {
                dbState.redisSearchTimers.delete(id);
                searchRedisKeysOnServer(id, val);
              }, 320),
            );
          }
        }
        rerenderSidebar();
        const next = document.querySelector(`[data-db-filter="${CSS.escape(id)}"]`);
        if (next) {
          next.focus({ preventScroll: true });
          try { next.setSelectionRange(pos, pos); } catch {}
        }
      };
      inp.onkeydown = (e) => {
        const id = inp.dataset.dbFilter;
        const conn = findConnection(id);
        if (conn?.driver !== 'redis') return;
        if (e.key === 'Enter') {
          e.preventDefault();
          const prevTimer = dbState.redisSearchTimers.get(id);
          if (prevTimer) clearTimeout(prevTimer);
          searchRedisKeysOnServer(id, inp.value);
        } else if (e.key === 'Escape' && inp.value) {
          e.preventDefault();
          dbState.tableFilterByConn.set(id, '');
          dbState.redisSearchByConn.delete(id);
          rerenderSidebar();
          document.querySelector(`[data-db-filter="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
        }
      };
    });

    const cascadeEl = container.querySelector('#dbTableActCascade');
    if (cascadeEl && dbState.tableActionConfirm) cascadeEl.onchange = () => { dbState.tableActionConfirm.cascade = cascadeEl.checked; };
    mongoView.wireSidebar(container);

    container.oncontextmenu = (e) => {
      const tableRow = e.target.closest('[data-db-open-table]');
      if (tableRow) {
        const conn = findConnection(tableRow.dataset.dbOpenTable);
        if (!conn) return;
        e.preventDefault();
        if (conn.driver === 'mongodb') {
          mongoView.openCollectionMenu({ clientX: e.clientX, clientY: e.clientY }, conn, tableRow.dataset.dbSchema, tableRow.dataset.dbTable, tableRow.dataset.dbKind);
        } else if (conn.driver !== 'redis') {
          openTableMenu({ clientX: e.clientX, clientY: e.clientY }, conn, tableRow.dataset.dbSchema || 'public', tableRow.dataset.dbTable, tableRow.dataset.dbKind || 'table', tableRow.dataset.dbDatabase || '');
        }
        return;
      }
      const pgDbRow = e.target.closest('[data-pg-db]');
      if (pgDbRow) {
        const conn = findConnection(pgDbRow.dataset.pgConn);
        const dbName = pgDbRow.dataset.pgDb;
        if (!conn || !dbName) return;
        e.preventDefault();
        openMenu({ clientX: e.clientX, clientY: e.clientY }, [
          { label: 'Refresh Tables', onClick: () => loadPgDbTables(conn.id, dbName, { force: true }) },
          { label: 'New SQL Query', onClick: () => openQueryRunner(conn, '', { database: dbName }) },
          { label: 'ER Diagram', onClick: () => openSchemaDiagram(conn, { database: dbName }) },
        ]);
        return;
      }
      const mongoDbRow = e.target.closest('[data-mongo-db]');
      if (mongoDbRow) {
        const conn = findConnection(mongoDbRow.dataset.mongoConn);
        if (!conn) return;
        e.preventDefault();
        mongoView.openDatabaseMenu({ clientX: e.clientX, clientY: e.clientY }, conn, mongoDbRow.dataset.mongoDb);
        return;
      }
      const connRow = e.target.closest('[data-db-conn-row]');
      if (connRow) {
        const conn = findConnection(connRow.dataset.dbConnRow);
        if (!conn) return;
        e.preventDefault();
        openConnectionMenu({ clientX: e.clientX, clientY: e.clientY }, conn);
      }
    };

    const connFilter = container.querySelector('#dbConnFilterInput');
    if (connFilter) {
      connFilter.oninput = () => {
        dbState.connFilter = connFilter.value;
        const pos = connFilter.selectionStart;
        rerenderSidebar();
        const next = document.getElementById('dbConnFilterInput');
        if (next) {
          next.focus({ preventScroll: true });
          try { next.setSelectionRange(pos, pos); } catch {}
        }
      };
    }

    // Delegated clicks for connections & tables
    container.onclick = (e) => {
      const moreBtn = e.target.closest('[data-db-more]');
      if (moreBtn) {
        e.stopPropagation();
        const conn = findConnection(moreBtn.dataset.dbMore);
        if (conn) openConnectionMenu(moreBtn, conn);
        return;
      }
      keepFoldedHeaderInView(e.target.closest('[data-db-toggle], [data-pg-db-toggle], [data-mongo-db-toggle]'));
      if (mongoView.handleSidebarClick(e)) return;
      const pgErdBtn = e.target.closest('[data-pg-erd]');
      if (pgErdBtn) {
        const conn = findConnection(pgErdBtn.dataset.pgErd);
        if (conn) openSchemaDiagram(conn, { database: pgErdBtn.dataset.pgDbname || '' });
        return;
      }
      const pgSqlBtn = e.target.closest('[data-pg-sql]');
      if (pgSqlBtn) {
        const conn = findConnection(pgSqlBtn.dataset.pgSql);
        if (conn) openQueryRunner(conn, '', { database: pgSqlBtn.dataset.pgDbname || '' });
        return;
      }
      const pgRetryBtn = e.target.closest('[data-pg-db-retry]');
      if (pgRetryBtn) {
        loadPgDbTables(pgRetryBtn.dataset.pgDbRetry, pgRetryBtn.dataset.pgDbname, { force: true });
        return;
      }
      const pgToggle = e.target.closest('[data-pg-db-toggle]');
      if (pgToggle) {
        togglePgDb(pgToggle.dataset.pgDbToggle, pgToggle.dataset.pgDbname);
        return;
      }
      if (e.target.closest('#btnDbTableActYes')) {
        performTableAction();
        return;
      }
      if (e.target.closest('#btnDbTableActNo')) {
        dbState.tableActionConfirm = null;
        rerenderSidebar();
        return;
      }
      const redisInfoBtn = e.target.closest('[data-db-redis-info]');
      if (redisInfoBtn) {
        const conn = findConnection(redisInfoBtn.dataset.dbRedisInfo);
        if (conn) openRedisInfo(conn);
        return;
      }
      const redisDbSel = e.target.closest('[data-db-redis-dbsel]');
      if (redisDbSel) {
        const conn = findConnection(redisDbSel.dataset.dbRedisDbsel);
        if (conn) openRedisDbMenu(redisDbSel, conn);
        return;
      }
      const clearFilterBtn = e.target.closest('[data-db-filter-clear]');
      if (clearFilterBtn) {
        const id = clearFilterBtn.dataset.dbFilterClear;
        dbState.tableFilterByConn.set(id, '');
        dbState.redisSearchByConn.delete(id);
        rerenderSidebar();
        document.querySelector(`[data-db-filter="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
        return;
      }
      const redisScanBtn = e.target.closest('[data-db-redis-scan]');
      if (redisScanBtn) {
        const id = redisScanBtn.dataset.dbRedisScan;
        searchRedisKeysOnServer(id, dbState.tableFilterByConn.get(id) || '');
        return;
      }
      const toggleEl = e.target.closest('[data-db-toggle]');
      if (toggleEl) {
        toggleConnection(toggleEl.dataset.dbToggle);
        return;
      }
      const retryConn = e.target.closest('[data-db-retry-conn]');
      if (retryConn) {
        loadTablesForConnection(retryConn.dataset.dbRetryConn, { force: true });
        return;
      }
      const redisAddBtn = e.target.closest('[data-db-redis-add]');
      if (redisAddBtn) {
        const conn = findConnection(redisAddBtn.dataset.dbRedisAdd);
        if (conn) openRedisAddForm(conn);
        return;
      }
      const redisMonBtn = e.target.closest('[data-db-redis-monitor]');
      if (redisMonBtn) {
        const conn = findConnection(redisMonBtn.dataset.dbRedisMonitor);
        if (conn) openRedisMonitor(conn);
        return;
      }
      const redisViewBtn = e.target.closest('[data-db-redis-view]');
      if (redisViewBtn) {
        dbState.redisViewModeByConn.set(redisViewBtn.dataset.dbRedisView, redisViewBtn.dataset.mode || 'tree');
        rerenderSidebar();
        return;
      }
      const redisNsBtn = e.target.closest('[data-db-redis-ns]');
      if (redisNsBtn) {
        const nsKey = redisNsBtn.dataset.dbRedisNs;
        if (dbState.expandedRedisNamespaces.has(nsKey)) dbState.expandedRedisNamespaces.delete(nsKey);
        else dbState.expandedRedisNamespaces.add(nsKey);
        rerenderSidebar();
        return;
      }
      const erdBtn = e.target.closest('[data-db-erd]');
      if (erdBtn) {
        const conn = findConnection(erdBtn.dataset.dbErd);
        if (conn) openSchemaDiagram(conn);
        return;
      }
      const sqlBtn = e.target.closest('[data-db-sql]');
      if (sqlBtn) {
        const conn = findConnection(sqlBtn.dataset.dbSql);
        if (conn) openQueryRunner(conn);
        return;
      }
      const editBtn = e.target.closest('[data-db-edit]');
      if (editBtn) {
        const conn = findConnection(editBtn.dataset.dbEdit);
        if (conn) openEditForm(conn);
        return;
      }
      const delBtn = e.target.closest('[data-db-del]');
      if (delBtn) {
        dbState.confirmDeleteId =
          dbState.confirmDeleteId === delBtn.dataset.dbDel ? null : delBtn.dataset.dbDel;
        rerenderSidebar();
        return;
      }
      const delYes = e.target.closest('[data-db-del-yes]');
      if (delYes) {
        deleteSavedConnection(delYes.dataset.dbDelYes);
        return;
      }
      if (e.target.closest('#btnDbDelNo')) {
        dbState.confirmDeleteId = null;
        rerenderSidebar();
        return;
      }
      const pinBtn = e.target.closest('[data-db-pin]');
      if (pinBtn) {
        e.stopPropagation();
        togglePinTable(pinBtn.dataset.dbPin);
        return;
      }
      const peekBtn = e.target.closest('[data-db-peek]');
      if (peekBtn) {
        e.stopPropagation();
        const conn = findConnection(peekBtn.dataset.dbConn);
        if (conn) {
          togglePeekTable(conn, {
            database: peekBtn.dataset.dbDatabase || '',
            schema: peekBtn.dataset.dbSchema || 'public',
            name: peekBtn.dataset.dbTable,
            key: peekBtn.dataset.dbPeek,
          });
        }
        return;
      }
      const tableBtn = e.target.closest('[data-db-open-table]');
      if (tableBtn) {
        const conn = findConnection(tableBtn.dataset.dbOpenTable);
        if (conn) {
          openTablePreview(conn, {
            ...(tableBtn.dataset.dbDatabase ? { database: tableBtn.dataset.dbDatabase } : {}),
            schema: tableBtn.dataset.dbSchema || 'public',
            name: tableBtn.dataset.dbTable,
          });
        }
      }
    };
  }

  // ---- Shared Result Grid Renderer (used by both Table Preview & SQL Runner) ----
  function renderGridHtml({
    columns,
    rows,
    rowOffset = 0,
    orderBy = '',
    orderDir = 'ASC',
    sortable = false,
    selectedCell = null,
    editingCell = null,
    canEdit = false,
    schemaColumns = [],
    foreignKeys = [],
    selectedRows = null,
    rowSelectable = false,
    clippedSet = null,
    canFilter = false,
    readOnlyHtml = '',
    dirtySet = null,
    canInspectRow = false,
  }) {
    if (!columns.length) {
      return '<div class="sidebar-empty">Query completed with no tabular result set.</div>';
    }
    if (!rows.length) {
      return `
        <div class="db-grid-wrap scroller" tabindex="-1">
          <table class="db-grid">
            <thead>
              <tr>
                <th class="db-rownum-col">#</th>
                ${columns.map((c) => `<th><span class="db-th-text">${esc(c)}</span></th>`).join('')}
              </tr>
            </thead>
          </table>
          <div class="sidebar-empty">0 rows returned.</div>
        </div>`;
    }

    const isClipped = (ri, ci) => Boolean(clippedSet && clippedSet.has(`${ri}:${ci}`));
    const pkNames = new Set((schemaColumns || []).filter((c) => c.isPk).map((c) => c.name));
    const fkByCol = new Map();
    for (const fk of foreignKeys || []) {
      const cols = Array.isArray(fk.columns) ? fk.columns : [];
      const refCols = Array.isArray(fk.refColumns) ? fk.refColumns : [];
      cols.forEach((cName, idx) => {
        if (!fkByCol.has(cName) && fk.refTable) {
          fkByCol.set(cName, {
            refSchema: fk.refSchema || '',
            refTable: fk.refTable,
            refColumn: refCols[idx] || refCols[0] || '',
          });
        }
      });
    }

    const headCells = columns
      .map((col) => {
        const pkMark = pkNames.has(col) ? '<span class="db-th-pk" title="Primary key">PK</span>' : '';
        const fkInfo = fkByCol.get(col);
        const fkMark = fkInfo
          ? `<span class="db-th-fk" title="Foreign key → ${esc(fkInfo.refTable)}${fkInfo.refColumn ? `.${esc(fkInfo.refColumn)}` : ''}">FK</span>`
          : '';
        if (!sortable) {
          return `<th><span class="db-th-text">${esc(col)}${pkMark}${fkMark}</span></th>`;
        }
        const active = orderBy === col;
        const arrow = active ? (orderDir === 'DESC' ? ' ↓' : ' ↑') : '';
        return `<th><button type="button" class="db-sort-btn ${active ? 'active' : ''}" data-db-sort="${esc(col)}" title="Sort by ${esc(col)}">${esc(col)}${pkMark}${fkMark}${arrow}</button></th>`;
      })
      .join('');

    const allSelected = rowSelectable && selectedRows && selectedRows.size === rows.length;
    const rownumHead = rowSelectable
      ? `<th class="db-rownum-col"><button type="button" class="db-rowsel-all ${allSelected ? 'active' : ''}" data-row-select-all title="${allSelected ? 'Clear row selection' : 'Select all rows on this page'}" aria-label="${allSelected ? 'Clear row selection' : 'Select all rows on this page'}">${allSelected ? '✓' : '#'}</button></th>`
      : '<th class="db-rownum-col">#</th>';

    const bodyRows = rows
      .map((row, ri) => {
        const cells = row
          .map((val, ci) => {
            const isEditing = editingCell && editingCell.row === ri && editingCell.col === ci;
            const isSel = isEditing || (selectedCell && selectedCell.row === ri && selectedCell.col === ci);
            if (isEditing) {
              const editVal = editingCell.isNull ? 'NULL' : (editingCell.value ?? '');
              return `<td class="db-cell is-editing selected" data-cell-r="${ri}" data-cell-c="${ci}">
                <input
                  type="text"
                  class="db-cell-inline-input ${editingCell.isNull ? 'db-null' : ''}"
                  id="dbInlineCellInput"
                  aria-label="Edit ${esc(columns[ci] || 'cell')} value"
                  value="${esc(editVal)}"
                  ${editingCell.isNull ? 'disabled' : ''}
                  ${editingCell.saving ? 'disabled' : ''}
                  autocomplete="off"
                  spellcheck="false"
                />
              </td>`;
            }
            const dirtyCls = dirtySet && dirtySet.has(`${ri}:${ci}`) ? 'is-dirty' : '';
            if (val === null || val === undefined) {
              return `<td class="db-cell db-null ${dirtyCls} ${isSel ? 'selected' : ''}" data-cell-r="${ri}" data-cell-c="${ci}"><span class="db-null-chip">NULL</span></td>`;
            }
            const colName = columns[ci] || '';
            const fkInfo = fkByCol.get(colName);
            const clip = isClipped(ri, ci);
            const text = String(val);
            if (typeof val === 'boolean') {
              return `<td class="db-cell db-bool ${clip ? 'db-clipped ' : ''}${dirtyCls} ${isSel ? 'selected' : ''}" data-cell-r="${ri}" data-cell-c="${ci}" title="${esc(text)}"><span class="db-bool-chip ${val ? 'is-true' : 'is-false'}">${val ? 'true' : 'false'}</span></td>`;
            }
            const isJsonLike = !clip && typeof val === 'string' && ((val.startsWith('{') && val.endsWith('}')) || (val.startsWith('[') && val.endsWith(']')));
            const typeCls = typeof val === 'number' ? 'db-num' : isJsonLike ? 'db-json-cell' : '';
            const clipCls = clip ? 'db-clipped' : '';
            if (fkInfo && !clip) {
              const jumpPayload = `${fkInfo.refSchema}|${fkInfo.refTable}|${fkInfo.refColumn}|${text}`;
              return `<td class="db-cell db-fk-cell ${typeCls} ${dirtyCls} ${isSel ? 'selected' : ''}" data-cell-r="${ri}" data-cell-c="${ci}" title="${esc(`${text} → ${fkInfo.refTable}${fkInfo.refColumn ? `.${fkInfo.refColumn}` : ''}`)}"><span class="db-cell-fk-wrap"><span class="db-cell-val">${esc(text)}</span><button type="button" class="db-fk-jump" data-db-fk-jump="${esc(jumpPayload)}" title="Open ${esc(fkInfo.refTable)} where ${esc(fkInfo.refColumn || 'id')} = ${esc(text)}" aria-label="Jump to ${esc(fkInfo.refTable)}">↗</button></span></td>`;
            }
            return `<td class="db-cell ${typeCls} ${clipCls} ${dirtyCls} ${isSel ? 'selected' : ''}" data-cell-r="${ri}" data-cell-c="${ci}" title="${esc(text.slice(0, 300))}">${esc(text)}</td>`;
          })
          .join('');
        const rowSel = rowSelectable && selectedRows?.has(ri);
        const rownum = rowSelectable
          ? `<td class="db-rownum-col db-rowsel ${rowSel ? 'is-selected' : ''}" data-row-select="${ri}" title="Select row · ⌘/Ctrl-click to add · Shift-click for a range · double-click to edit">${rowOffset + ri + 1}</td>`
          : `<td class="db-rownum-col">${rowOffset + ri + 1}</td>`;
        return `<tr class="${rowSel ? 'is-row-selected' : ''}">${rownum}${cells}</tr>`;
      })
      .join('');

    let inspectorHtml = '';
    const activeCell = editingCell || selectedCell;
    if (activeCell && rows[activeCell.row]) {
      const colName = columns[activeCell.col] || '';
      const rawVal = rows[activeCell.row][activeCell.col];
      const colDef = (schemaColumns || []).find((c) => c.name === colName);
      const isNullable = colDef ? colDef.nullable : true;
      const clipped = isClipped(activeCell.row, activeCell.col);

      if (editingCell) {
        inspectorHtml = `
          <div class="db-cell-inspector is-editing">
            <span class="db-inspector-meta">Editing Row ${rowOffset + activeCell.row + 1} · ${esc(colName)}</span>
            <input
              type="text"
              class="db-inspector-edit-input"
              id="dbInspectorEditInput"
              aria-label="Edit ${esc(colName || 'cell')} value"
              value="${esc(editingCell.isNull ? 'NULL' : (editingCell.value ?? ''))}"
              ${editingCell.isNull ? 'disabled' : ''}
              ${editingCell.saving ? 'disabled' : ''}
              autocomplete="off"
              spellcheck="false"
              placeholder="Value..."
            />
            ${
              isNullable
                ? `<button type="button" class="btn-sm secondary ${editingCell.isNull ? 'active' : ''}" id="btnDbToggleNull" title="${editingCell.isNull ? 'Revert to typed value' : 'Set to NULL'}">${editingCell.isNull ? 'NULL ✓' : 'Set NULL'}</button>`
                : ''
            }
            <button type="button" class="btn-sm primary" id="btnDbSaveCell" ${editingCell.saving ? 'disabled' : ''}>
              ${editingCell.saving ? 'Saving...' : editingCell.staged ? 'Apply' : 'Save'}
            </button>
            <button type="button" class="btn-sm secondary" id="btnDbCancelEdit" ${editingCell.saving ? 'disabled' : ''}>Cancel</button>
            ${
              editingCell.error
                ? `<span class="db-cell-edit-error" title="${esc(editingCell.error)}">${esc(editingCell.error)}</span>`
                : `<span class="db-inspector-hint">${editingCell.staged ? 'Enter to stage · Esc to cancel · ⌘S saves all' : 'Enter to save · Esc to cancel'}</span>`
            }
          </div>`;
      } else {
        const displayVal = rawVal === null || rawVal === undefined ? 'NULL' : String(rawVal);
        let editHtml;
        if (!canEdit && readOnlyHtml) {
          editHtml = readOnlyHtml;
        } else if (!canEdit) {
          editHtml = `<span class="db-inspector-readonly" title="This table has no primary key, so a row cannot be identified safely. Use the SQL runner (UPDATE ... WHERE ...).">Read-only (no PK)</span>`;
        } else if (clipped) {
          editHtml = `<span class="db-inspector-readonly" title="The preview only holds a truncated copy of this value">Truncated — edit via SQL</span>`;
        } else {
          editHtml = `<button type="button" class="btn-sm secondary" id="btnDbEditCell" title="Edit this cell (Enter, F2 or double click)">Edit</button>`;
        }
        inspectorHtml = `
          <div class="db-cell-inspector">
            <span class="db-inspector-meta">Row ${rowOffset + activeCell.row + 1} · ${esc(colName)}</span>
            <code class="db-inspector-val">${esc(displayVal)}</code>
            <button type="button" class="btn-sm secondary" id="btnDbCopyCell">Copy</button>
            ${
              canFilter && !clipped
                ? `<button type="button" class="btn-sm secondary" id="btnDbFilterByCell" title="Show only rows where ${esc(colName)} ${rawVal === null || rawVal === undefined ? 'is NULL' : '= this value'}">Filter</button>`
                : ''
            }
            ${
              canInspectRow
                ? `<button type="button" class="btn-sm secondary" id="btnDbInspectRow" title="Open full Row &amp; JSON Inspector in the right rail">Inspect Row</button>`
                : ''
            }
            ${editHtml}
            <button type="button" class="db-action" id="btnDbCloseInspector" aria-label="Close" title="Close">${codicon('close')}</button>
          </div>`;
      }
    }

    return `
      <div class="db-grid-wrap scroller" tabindex="-1">
        <table class="db-grid">
          <thead>
            <tr>
              ${rownumHead}
              ${headCells}
            </tr>
          </thead>
          <tbody>${bodyRows}</tbody>
        </table>
      </div>
      ${inspectorHtml}
    `;
  }

  function renderRowFormHtml(db, res, canRowOps = false) {
    const form = db.rowForm;
    if (!form) return '';
    const isEdit = form.mode === 'edit';
    const isInspect = form.mode === 'inspect';
    const title =
      isInspect
        ? `Inspect row ${db.offset + form.rowIndex + 1}`
        : isEdit
          ? `Edit row ${db.offset + form.rowIndex + 1}`
          : form.mode === 'duplicate'
            ? 'Duplicate row'
            : 'Insert row';
    const changedCount = isEdit
      ? Object.values(form.fields).filter((f) => !f.locked && isRowFieldChanged(f)).length
      : 0;
    const fieldsHtml = (res.schemaColumns || [])
      .map((col) => {
        const f = form.fields[col.name];
        if (!f) return '';
        const disabled = f.locked || f.mode !== 'value' || form.saving;
        const changed = isEdit && isRowFieldChanged(f);
        const desc = [
          col.type || '',
          col.isPk ? 'primary key' : '',
          col.autoIncrement ? 'auto-increment' : '',
          col.generated ? 'generated' : '',
          !col.nullable && !col.isPk ? 'required' : '',
          col.defaultVal != null && !col.autoIncrement ? `default ${col.defaultVal}` : '',
        ]
          .filter(Boolean)
          .map(esc)
          .join(' · ');
        const placeholder =
          f.mode === 'null' ? 'NULL' : f.mode === 'default' ? `DEFAULT${col.defaultVal != null ? ` · ${col.defaultVal}` : ''}` : col.type || '';
        const attrs = `data-field-input="${esc(col.name)}" id="dbField_${esc(col.name)}" ${disabled ? 'disabled' : ''} spellcheck="false" autocomplete="off"`;
        let displayValue = f.value;
        if (isInspect && f.mode === 'value') {
          const pretty = tryPrettyJson(f.value);
          if (pretty) displayValue = pretty;
        }
        let input;
        if (isBoolType(col.type) && f.mode === 'value' && !f.locked) {
          const v = String(f.value).toLowerCase();
          const isTrue = ['true', 't', '1'].includes(v);
          const isFalse = ['false', 'f', '0'].includes(v);
          input = `<select class="db-field-input" ${attrs}>
              ${!isTrue && !isFalse ? `<option value="${esc(f.value)}" selected>${esc(f.value || '(choose)')}</option>` : ''}
              <option value="true" ${isTrue ? 'selected' : ''}>true</option>
              <option value="false" ${isFalse ? 'selected' : ''}>false</option>
            </select>`;
        } else if (isLongTextType(col.type) || String(displayValue).length > 60 || String(displayValue).includes('\n')) {
          input = `<textarea class="db-field-input is-multiline" rows="${Math.min(10, Math.max(2, String(displayValue).split('\n').length))}" placeholder="${esc(placeholder)}" ${attrs}>${f.mode === 'value' ? esc(displayValue) : ''}</textarea>`;
        } else {
          input = `<input type="text" class="db-field-input" value="${f.mode === 'value' ? esc(displayValue) : ''}" placeholder="${esc(placeholder)}" ${attrs} />`;
        }
        const nullBtn =
          col.nullable && !f.locked
            ? `<button type="button" class="db-field-mode ${f.mode === 'null' ? 'active' : ''}" data-field-mode="${esc(col.name)}" data-mode="null" title="${f.mode === 'null' ? 'Type a value instead' : 'Set NULL'}" ${form.saving ? 'disabled' : ''}>NULL</button>`
            : '';
        const defaultBtn =
          !isEdit && !f.locked && (col.defaultVal != null || col.autoIncrement)
            ? `<button type="button" class="db-field-mode ${f.mode === 'default' ? 'active' : ''}" data-field-mode="${esc(col.name)}" data-mode="default" title="${f.mode === 'default' ? 'Type a value instead' : `Use column default${col.defaultVal != null ? `: ${esc(col.defaultVal)}` : ''}`}" ${form.saving ? 'disabled' : ''}>DEF</button>`
            : '';
        return `
          <div class="db-field ${changed ? 'is-changed' : ''} ${f.locked ? 'is-locked' : ''} ${col.isPk ? 'is-pk' : ''}" data-field="${esc(col.name)}">
            <label class="db-field-label" for="dbField_${esc(col.name)}">
              <span class="db-field-name">${esc(col.name)}</span>
            </label>
            <div class="db-field-type">${desc}</div>
            <div class="db-field-row ${disabled ? 'is-disabled' : ''}">
              ${input}
              ${nullBtn || defaultBtn ? `<span class="db-field-options">${nullBtn}${defaultBtn}</span>` : ''}
            </div>
            ${f.note ? `<div class="db-field-note">${esc(f.note)}</div>` : ''}
          </div>`;
      })
      .join('');
    const submitLabel = form.saving ? 'Saving…' : isEdit ? `Save${changedCount ? ` (${changedCount})` : ''}` : 'Insert';
    return `
      <aside class="db-row-form" aria-label="${esc(title)}">
        <div class="db-row-form-head">
          <strong>${esc(title)}</strong>
          <span class="db-row-form-sub">${esc(db.table)}${(isEdit || isInspect) && form.pkFilter ? ` · ${esc(describePkFilter(form.pkFilter))}` : ''}</span>
          <div class="db-toolbar-spacer"></div>
          <button type="button" class="db-action" id="btnDbRowFormClose" aria-label="Close row editor" title="Close (Esc)">${codicon('close')}</button>
        </div>
        <div class="db-row-form-body scroller">${fieldsHtml}</div>
        <div class="db-row-form-foot">
          ${form.error ? `<div class="db-row-form-error" role="alert">${esc(form.error)}</div>` : ''}
          <div class="db-row-form-actions">
            ${
              isInspect
                ? `${canRowOps ? '<button type="button" class="btn-sm primary" id="btnDbRowFormSwitchEdit">Edit Row</button>' : ''}<button type="button" class="btn-sm secondary" id="btnDbRowFormCancel">Close</button><span class="db-inspector-hint">Esc to close</span>`
                : `<button type="button" class="btn-sm primary" id="btnDbRowFormSubmit" ${form.saving ? 'disabled' : ''}>${esc(submitLabel)}</button><button type="button" class="btn-sm secondary" id="btnDbRowFormCancel" ${form.saving ? 'disabled' : ''}>Cancel</button><span class="db-inspector-hint">⌘/Ctrl+Enter to ${isEdit ? 'save' : 'insert'} · Esc to close</span>`
            }
          </div>
        </div>
      </aside>`;
  }

  function renderFilterBarHtml(db, res) {
    const cols = (res.schemaColumns || []).map((c) => c.name);
    const draft = db.filterDraft || { column: cols[0] || '', op: '=', value: '' };
    if (!cols.includes(draft.column)) draft.column = cols[0] || '';
    db.filterDraft = draft;
    const chips = getActiveFilters(db)
      .map(
        (f, i) => `
        <span class="db-filter-chip">
          <code>${esc(f.column)}</code> ${esc(FILTER_OP_LABEL.get(f.op) || f.op)}${NO_VALUE_FILTER_OPS.has(f.op) ? '' : ` <code>${esc(f.value === '' ? "''" : f.value)}</code>`}
          <button type="button" class="db-filter-chip-x" data-filter-remove="${i}" aria-label="Remove filter" title="Remove filter">${codicon('close')}</button>
        </span>`,
      )
      .join('');
    const noValue = NO_VALUE_FILTER_OPS.has(draft.op);
    return `
      <div class="db-filter-bar">
        <span class="db-filter-icon" aria-hidden="true">${codicon('filter')}</span>
        ${chips}
        <div class="db-filter-editor">
          <select id="selDbFilterCol" class="db-select" aria-label="Filter column">
            ${cols.map((c) => `<option value="${esc(c)}" ${c === draft.column ? 'selected' : ''}>${esc(c)}</option>`).join('')}
          </select>
          <select id="selDbFilterOp" class="db-select" aria-label="Filter operator">
            ${FILTER_OPS.map(([v, l]) => `<option value="${esc(v)}" ${v === draft.op ? 'selected' : ''}>${esc(l)}</option>`).join('')}
          </select>
          <input type="text" id="inpDbFilterVal" class="db-filter-input" placeholder="${noValue ? '—' : 'value'}" value="${noValue ? '' : esc(draft.value)}" ${noValue ? 'disabled' : ''} spellcheck="false" autocomplete="off" aria-label="Filter value" />
          <button type="button" class="btn-sm primary" id="btnDbFilterAdd">Apply</button>
          ${getActiveFilters(db).length ? '<button type="button" class="btn-sm secondary" id="btnDbFilterClear">Clear all</button>' : ''}
        </div>
      </div>`;
  }

  // ---- Redis Key Inspector (Redis Insight style) ----
  function inferRedisKeyType(res) {
    if (res?.keyType && res.keyType !== 'none') return res.keyType;
    const cols = (res?.schemaColumns || []).map((c) => c.name).join(',');
    if (cols === 'field,value') return 'hash';
    if (cols === 'member,score') return 'zset';
    if (cols === 'index,value') return 'list';
    if (cols === 'member') return 'set';
    if (cols === 'id,fields') return 'stream';
    return res?.keyType || 'string';
  }

  function renderRedisKeyTabBody(tab, body, db, res) {
    const keyType = inferRedisKeyType(res);
    const typeMeta = redisTypeMeta(keyType);
    const ttl = res.ttl ?? (res.columns?.[1] === 'ttl' ? res.rows?.[0]?.[1] : null);
    const totalCount = res.totalCount ?? res.rows?.length ?? 0;

    if (!(db.selectedRows instanceof Set)) db.selectedRows = new Set();

    const rawStrVal = res.fullValue !== undefined ? res.fullValue : (res.rows?.[0]?.[2] ?? '');
    const strVal = rawStrVal == null ? '' : String(rawStrVal);
    const sizeText =
      keyType === 'string'
        ? formatRedisBytes(res.keySize ?? strVal.length)
        : keyType === 'hash'
          ? `${totalCount.toLocaleString()} field${totalCount === 1 ? '' : 's'}`
          : keyType === 'list'
            ? `${totalCount.toLocaleString()} item${totalCount === 1 ? '' : 's'}`
            : keyType === 'stream'
              ? `${totalCount.toLocaleString()} entr${totalCount === 1 ? 'y' : 'ies'}`
              : `${totalCount.toLocaleString()} member${totalCount === 1 ? '' : 's'}`;


    const ttlTitle =
      ttl != null && Number(ttl) >= 0
        ? `Exact TTL: ${ttl}s · Click to edit TTL`
        : `${formatRedisTtl(ttl)} · Click to set TTL`;

    const headerHtml = `
      <div class="db-redis-header">
        <div class="db-redis-title-group">
          <span class="db-redis-type is-${typeMeta.cls}">${esc(typeMeta.label)}</span>
          <code class="db-redis-keyname" title="${esc(db.table)}">${esc(db.table)}</code>
          ${actionBtn({ id: 'btnRedisCopyKey', icon: 'copy', title: 'Copy key name' })}
        </div>
        <div class="db-redis-meta">
          <button type="button" class="db-redis-pill is-clickable ${db.redisTtlEditing ? 'is-active' : ''}" id="btnRedisEditTtl" title="${esc(ttlTitle)}">
            TTL: <strong>${esc(formatRedisTtl(ttl))}</strong>
          </button>
          <span class="db-redis-pill">Size: <strong>${esc(sizeText)}</strong></span>
          ${res.encoding ? `<span class="db-redis-pill">Encoding: <strong>${esc(res.encoding)}</strong></span>` : ''}
          <span class="db-redis-pill">${esc(db.schema || 'db0')}</span>
        </div>
        <div class="db-actionbar" role="toolbar" aria-label="Redis key actions">
          ${actionBtn({ id: 'btnRedisRefresh', icon: 'refresh', title: tab.loading ? 'Loading…' : 'Refresh Key', disabled: tab.loading, extraClass: tab.loading ? 'is-spinning' : '' })}
          ${actionBtn({ id: 'btnRedisRename', icon: 'rename', title: 'Rename Key', active: Boolean(db.redisRenameEditing) })}
          ${actionBtn({ id: 'btnRedisOpenCli', icon: 'terminal', title: 'Open in Redis CLI' })}
          ${actionBtn({ id: 'btnRedisDeleteKey', icon: 'trash', title: 'Delete Key', active: Boolean(db.redisConfirmDeleteKey) })}
        </div>
      </div>
      ${tab.error ? `<div class="db-banner-error" role="alert">${esc(tab.error)}</div>` : ''}
    `;

    let inlineBarHtml = '';
    if (db.redisTtlEditing) {
      const te = db.redisTtlEditing;
      inlineBarHtml = `
        <form id="dbRedisTtlForm" class="db-redis-inline-bar">
          <label for="inpRedisTtl">TTL (seconds):</label>
          <input type="number" id="inpRedisTtl" class="db-filter-input" min="1" placeholder="e.g. 3600" value="${esc(te.value)}" ${te.saving ? 'disabled' : ''} />
          <button type="submit" class="btn-sm primary" ${te.saving ? 'disabled' : ''}>${te.saving ? 'Saving…' : 'Set TTL'}</button>
          <button type="button" class="btn-sm secondary" id="btnRedisPersist" ${te.saving ? 'disabled' : ''}>No limit</button>
          <button type="button" class="btn-sm secondary" id="btnRedisTtlCancel" ${te.saving ? 'disabled' : ''}>Cancel</button>
          ${te.error ? `<span class="db-cell-edit-error">${esc(te.error)}</span>` : ''}
        </form>`;
    } else if (db.redisRenameEditing) {
      const re = db.redisRenameEditing;
      inlineBarHtml = `
        <form id="dbRedisRenameForm" class="db-redis-inline-bar">
          <label for="inpRedisRename">New key name:</label>
          <input type="text" id="inpRedisRename" class="db-filter-input" style="flex:1;max-width:360px" value="${esc(re.value)}" ${re.saving ? 'disabled' : ''} spellcheck="false" autocomplete="off" />
          <button type="submit" class="btn-sm primary" ${re.saving ? 'disabled' : ''}>${re.saving ? 'Renaming…' : 'Rename'}</button>
          <button type="button" class="btn-sm secondary" id="btnRedisRenameCancel" ${re.saving ? 'disabled' : ''}>Cancel</button>
          ${re.error ? `<span class="db-cell-edit-error">${esc(re.error)}</span>` : ''}
        </form>`;
    } else if (db.redisConfirmDeleteKey) {
      const dk = db.redisConfirmDeleteKey;
      inlineBarHtml = `
        <div class="db-confirm-bar" role="alertdialog" aria-label="Confirm delete key">
          <span class="db-confirm-icon">${codicon('warning')}</span>
          <span class="db-confirm-text">Delete Redis key <code>${esc(db.table)}</code>?
            <span class="db-confirm-sub">This permanently removes the key from ${esc(db.schema || 'db0')}.</span></span>
          <span class="db-confirm-actions">
            <button type="button" class="btn-sm danger" id="btnRedisConfirmDelKey" ${dk.busy ? 'disabled' : ''}>${dk.busy ? 'Deleting…' : 'Delete Key'}</button>
            <button type="button" class="btn-sm secondary" id="btnRedisCancelDelKey" ${dk.busy ? 'disabled' : ''}>Cancel</button>
          </span>
        </div>`;
    } else if (db.confirmDelete) {
      const c = db.confirmDelete;
      const n = c.pkFilters.length;
      inlineBarHtml = `
        <div class="db-confirm-bar" role="alertdialog" aria-label="Confirm delete entries">
          <span class="db-confirm-icon">${codicon('warning')}</span>
          <span class="db-confirm-text">Remove ${n} selected entr${n === 1 ? 'y' : 'ies'} from <code>${esc(db.table)}</code>?</span>
          <span class="db-confirm-actions">
            <button type="button" class="btn-sm danger" id="btnDbConfirmDelete" ${c.busy ? 'disabled' : ''}>${c.busy ? 'Removing…' : 'Remove'}</button>
            <button type="button" class="btn-sm secondary" id="btnDbCancelDelete" ${c.busy ? 'disabled' : ''}>Cancel</button>
          </span>
        </div>`;
    }

    let contentHtml = '';
    let filteredEntries = [];
    let selectedEntry = null;

    if (keyType === 'none') {
      contentHtml = '<div class="sidebar-empty">This key no longer exists or has expired.</div>';
    } else if (keyType === 'string') {
      const jsonCheck = tryPrettyJson(strVal);
      const fmt = db.redisFormat || 'auto';
      const showJson = (fmt === 'auto' || fmt === 'json') && jsonCheck.ok;
      const editing = db.redisStringEditing;

      const subbar = `
        <div class="db-redis-subbar">
          <div class="db-redis-seg" role="group" aria-label="Value format">
            <button type="button" class="db-redis-seg-btn ${fmt === 'auto' ? 'is-active' : ''}" data-redis-fmt="auto">Auto${jsonCheck.ok ? ' (JSON)' : ''}</button>
            <button type="button" class="db-redis-seg-btn ${fmt === 'json' ? 'is-active' : ''}" data-redis-fmt="json" ${!jsonCheck.ok ? 'disabled title="Value is not valid JSON"' : ''}>JSON</button>
            <button type="button" class="db-redis-seg-btn ${fmt === 'text' ? 'is-active' : ''}" data-redis-fmt="text">Plain Text</button>
          </div>
          <span class="db-page-meta">${strVal.length.toLocaleString()} chars · ${esc(formatRedisBytes(res.keySize ?? strVal.length))}</span>
          <div class="db-toolbar-spacer"></div>
          ${
            editing
              ? `
                ${tryPrettyJson(editing.value).ok ? '<button type="button" class="btn-sm secondary" id="btnRedisStrPretty">Format JSON</button>' : ''}
                <button type="button" class="btn-sm primary" id="btnRedisStrSave" ${editing.saving ? 'disabled' : ''}>${editing.saving ? 'Saving…' : 'Save'}</button>
                <button type="button" class="btn-sm secondary" id="btnRedisStrCancel" ${editing.saving ? 'disabled' : ''}>Cancel</button>`
              : `
                <button type="button" class="btn-sm secondary" id="btnRedisStrCopy">Copy Value</button>
                <button type="button" class="btn-sm primary" id="btnRedisStrEdit">Edit</button>`
          }
        </div>`;

      let viewer = '';
      if (editing) {
        viewer = `
          <div class="db-redis-str-pane">
            ${editing.error ? `<div class="db-banner-error" role="alert">${esc(editing.error)}</div>` : ''}
            <textarea id="inpRedisStrVal" class="db-redis-str-textarea scroller" spellcheck="false" aria-label="Redis string value">${esc(editing.value)}</textarea>
          </div>`;
      } else if (showJson) {
        viewer = `<pre class="db-redis-code scroller">${highlightJsonHtml(jsonCheck.formatted)}</pre>`;
      } else if (strVal === '') {
        viewer = '<div class="sidebar-empty">(empty string)</div>';
      } else {
        viewer = `<pre class="db-redis-code is-plain scroller">${esc(strVal)}</pre>`;
      }
      contentHtml = `${subbar}${viewer}`;
    } else {
      // Collection types: hash, list, set, zset, stream
      const canMutate = keyType === 'hash' || keyType === 'list' || keyType === 'set' || keyType === 'zset';
      const filterStr = (db.redisFilter || '').trim().toLowerCase();
      const rows = res.rows || [];
      filteredEntries = rows
        .map((r, ri) => ({ r, ri }))
        .filter(({ r }) => !filterStr || r.some((cell) => cell != null && String(cell).toLowerCase().includes(filterStr)));

      const startIdx = rows.length ? db.offset + 1 : 0;
      const endIdx = db.offset + rows.length;
      const pageMeta =
        res.totalCount != null ? `${startIdx}–${endIdx} of ${res.totalCount.toLocaleString()}` : `${rows.length} item(s)`;
      const canPrev = db.offset > 0;
      const canNext = res.totalCount != null ? db.offset + db.limit < res.totalCount : rows.length >= db.limit;
      const addLabel = keyType === 'hash' ? 'Add Field' : keyType === 'list' ? 'Push Item' : 'Add Member';
      const filterPlaceholder =
        keyType === 'hash'
          ? 'Filter fields & values...'
          : keyType === 'list'
            ? 'Filter list items...'
            : keyType === 'stream'
              ? 'Filter stream entries...'
              : 'Filter members...';

      const subbar = `
        <div class="db-redis-subbar">
          <input type="text" id="inpRedisColFilter" class="db-filter-input db-redis-col-filter" value="${esc(db.redisFilter || '')}" placeholder="${esc(filterPlaceholder)}" spellcheck="false" autocomplete="off" aria-label="${esc(filterPlaceholder)}" />
          ${
            canMutate
              ? `
                <button type="button" class="btn-sm primary db-btn-icon-text" id="btnRedisAddEntry">${codicon('add')}<span>${addLabel}</span></button>
                <button type="button" class="btn-sm secondary db-btn-icon-text" id="btnRedisDelEntries" ${db.selectedRows.size === 0 ? 'disabled' : ''}>${codicon('trash')}<span>Delete${db.selectedRows.size > 1 ? ` (${db.selectedRows.size})` : ''}</span></button>`
              : ''
          }
          <div class="db-toolbar-spacer"></div>
          <div class="db-pager">
            <span class="db-page-meta">${esc(pageMeta)}</span>
            ${actionBtn({ id: 'btnDbPrev', icon: 'chevronLeft', title: 'Previous Page', disabled: !(canPrev && !tab.loading) })}
            ${actionBtn({ id: 'btnDbNext', icon: 'chevronRight', title: 'Next Page', disabled: !(canNext && !tab.loading) })}
            <select id="selDbLimit" class="db-select" aria-label="Items per page">
              ${[50, 100, 200, 500].map((n) => `<option value="${n}" ${db.limit === n ? 'selected' : ''}>${n} items</option>`).join('')}
            </select>
          </div>
          ${rows.length > 0 ? actionBtn({ id: 'btnDbExport', icon: 'export', title: 'Export…' }) : ''}
        </div>`;

      const cols =
        keyType === 'hash'
          ? ['Field', 'Value']
          : keyType === 'list'
            ? ['Value']
            : keyType === 'set'
              ? ['Member']
              : keyType === 'zset'
                ? ['Member', 'Score']
                : ['Entry ID', 'Fields'];

      if (db.redisSelectedIndex != null && !rows[db.redisSelectedIndex]) {
        db.redisSelectedIndex = null;
      }
      if (db.redisSelectedIndex != null && rows[db.redisSelectedIndex]) {
        selectedEntry = { r: rows[db.redisSelectedIndex], ri: db.redisSelectedIndex };
      }

      const allSelected = canMutate && rows.length > 0 && db.selectedRows.size === rows.length;
      const rownumHead = canMutate
        ? `<th class="db-rownum-col"><button type="button" class="db-rowsel-all ${allSelected ? 'active' : ''}" data-row-select-all title="${allSelected ? 'Clear selection' : 'Select all'}" aria-label="${allSelected ? 'Clear selection' : 'Select all'}">${allSelected ? '✓' : keyType === 'list' ? 'Idx' : '#'}</button></th>`
        : `<th class="db-rownum-col">#</th>`;

      const tableRowsHtml = filteredEntries.length
        ? filteredEntries
            .map(({ r, ri }) => {
              const isRowSel = db.selectedRows.has(ri) || db.redisSelectedIndex === ri;
              let cellsHtml = '';
              if (keyType === 'list') {
                const val = r[1] == null ? '' : String(r[1]);
                const isJson = tryPrettyJson(val).ok;
                cellsHtml = `<td class="db-cell">${esc(val)}${isJson ? ' <span class="db-redis-json-tag">JSON</span>' : ''}</td>`;
              } else if (keyType === 'stream') {
                const entryId = String(r[0] || '');
                const ts = formatStreamIdTime(entryId);
                let preview = String(r[1] || '');
                try {
                  const obj = JSON.parse(preview);
                  preview = Object.entries(obj)
                    .map(([k, v]) => `${k}: ${v}`)
                    .join(' · ');
                } catch {}
                cellsHtml = `
                  <td class="db-cell"><span class="db-redis-entry-id">${esc(entryId)}</span>${ts ? ` <span class="db-redis-entry-ts">${esc(ts)}</span>` : ''}</td>
                  <td class="db-cell">${esc(preview)}</td>`;
              } else {
                cellsHtml = r
                  .map((cell, ci) => {
                    const txt = cell == null ? '' : String(cell);
                    const isScore = keyType === 'zset' && ci === 1;
                    const isJson = !isScore && ci === r.length - 1 && tryPrettyJson(txt).ok;
                    return `<td class="db-cell ${isScore ? 'db-num' : ''}">${esc(txt)}${isJson ? ' <span class="db-redis-json-tag">JSON</span>' : ''}</td>`;
                  })
                  .join('');
              }
              const rowNumLabel = keyType === 'list' ? String(r[0]) : String(db.offset + ri + 1);
              return `
                <tr class="${isRowSel ? 'is-row-selected' : ''}" data-redis-row="${ri}">
                  <td class="db-rownum-col ${canMutate ? 'db-rowsel' : ''}" data-row-select="${ri}" title="Click to inspect · ⌘/Ctrl-click to multi-select">${esc(rowNumLabel)}</td>
                  ${cellsHtml}
                </tr>`;
            })
            .join('')
        : '';

      const gridHtml = rows.length
        ? filteredEntries.length
          ? `
            <div class="db-grid-wrap scroller" tabindex="-1">
              <table class="db-grid db-redis-grid">
                <thead>
                  <tr>
                    ${rownumHead}
                    ${cols.map((c) => `<th><span class="db-th-text">${esc(c)}</span></th>`).join('')}
                  </tr>
                </thead>
                <tbody>${tableRowsHtml}</tbody>
              </table>
            </div>`
          : `<div class="sidebar-empty">No entries match "${esc(filterStr)}".</div>`
        : '<div class="sidebar-empty">This key has no entries.</div>';

      let sidePaneHtml = '';
      if (db.redisAddEntry) {
        const ae = db.redisAddEntry;
        const addTitle =
          keyType === 'hash'
            ? 'Add Hash Field'
            : keyType === 'list'
              ? 'Push List Item'
              : keyType === 'zset'
                ? 'Add Sorted Set Member'
                : 'Add Set Member';
        sidePaneHtml = `
          <aside class="db-row-form" aria-label="${esc(addTitle)}">
            <div class="db-row-form-head">
              <strong>${esc(addTitle)}</strong>
              <div class="db-toolbar-spacer"></div>
              <button type="button" class="db-action" id="btnRedisSideClose" title="Close">${codicon('close')}</button>
            </div>
            <div class="db-row-form-body scroller">
              ${
                keyType === 'hash'
                  ? `<div class="db-field">
                      <label class="db-field-label" for="inpRedisAddField"><span class="db-field-name">Field</span></label>
                      <div class="db-field-row"><input type="text" id="inpRedisAddField" class="db-field-input" value="${esc(ae.field)}" placeholder="field_name" spellcheck="false" autocomplete="off" /></div>
                    </div>`
                  : ''
              }
              ${
                keyType === 'list'
                  ? `<div class="db-field">
                      <label class="db-field-label" for="selRedisAddPos"><span class="db-field-name">Push Position</span></label>
                      <div class="db-field-row">
                        <select id="selRedisAddPos" class="db-field-input">
                          <option value="tail" ${ae.position !== 'head' ? 'selected' : ''}>Tail (RPUSH)</option>
                          <option value="head" ${ae.position === 'head' ? 'selected' : ''}>Head (LPUSH)</option>
                        </select>
                      </div>
                    </div>`
                  : ''
              }
              ${
                keyType === 'zset'
                  ? `<div class="db-field">
                      <label class="db-field-label" for="inpRedisAddScore"><span class="db-field-name">Score</span></label>
                      <div class="db-field-row"><input type="number" step="any" id="inpRedisAddScore" class="db-field-input" value="${esc(ae.score)}" placeholder="0" /></div>
                    </div>`
                  : ''
              }
              <div class="db-field">
                <label class="db-field-label" for="inpRedisAddVal"><span class="db-field-name">${keyType === 'set' || keyType === 'zset' ? 'Member' : 'Value'}</span></label>
                <div class="db-field-row">
                  <textarea id="inpRedisAddVal" class="db-field-input is-multiline" rows="5" placeholder="Plain text or JSON..." spellcheck="false">${esc(keyType === 'set' || keyType === 'zset' ? ae.member : ae.value)}</textarea>
                </div>
              </div>
            </div>
            <div class="db-row-form-foot">
              ${ae.error ? `<div class="db-row-form-error" role="alert">${esc(ae.error)}</div>` : ''}
              <div class="db-row-form-actions">
                <button type="button" class="btn-sm primary" id="btnRedisAddSubmit" ${ae.saving ? 'disabled' : ''}>${ae.saving ? 'Adding…' : 'Add'}</button>
                <button type="button" class="btn-sm secondary" id="btnRedisSideClose2" ${ae.saving ? 'disabled' : ''}>Cancel</button>
              </div>
            </div>
          </aside>`;
      } else if (selectedEntry) {
        const sr = selectedEntry.r;
        const sri = selectedEntry.ri;
        const de = db.redisDetailEditing;
        const primaryLabel =
          keyType === 'hash'
            ? `Field: ${sr[0]}`
            : keyType === 'list'
              ? `Index #${sr[0]}`
              : keyType === 'set'
                ? 'Set Member'
                : keyType === 'zset'
                  ? 'Sorted Set Member'
                  : `Entry ${sr[0]}`;
        const rawDetailVal =
          keyType === 'hash' || keyType === 'list' || keyType === 'stream'
            ? String(sr[1] ?? '')
            : String(sr[0] ?? '');
        const detailJson = tryPrettyJson(rawDetailVal);
        const detailFmt = db.redisDetailFormat || 'auto';
        const showDetailJson = detailJson.ok && detailFmt !== 'text';
        const streamTs = keyType === 'stream' ? formatStreamIdTime(sr[0]) : '';

        sidePaneHtml = `
          <aside class="db-row-form db-redis-detail" aria-label="Entry details">
            <div class="db-row-form-head">
              <strong>${esc(primaryLabel)}</strong>
              ${streamTs ? `<span class="db-row-form-sub">${esc(streamTs)}</span>` : ''}
              <div class="db-toolbar-spacer"></div>
              <button type="button" class="db-action" id="btnRedisSideClose" title="Close">${codicon('close')}</button>
            </div>
            <div class="db-row-form-body scroller">
              ${
                keyType === 'hash'
                  ? `<div class="db-redis-detail-kv"><span class="db-redis-detail-lbl">Field</span><code class="db-redis-detail-key">${esc(sr[0])}</code></div>`
                  : keyType === 'zset' && !de
                    ? `<div class="db-redis-detail-kv"><span class="db-redis-detail-lbl">Score</span><code class="db-redis-detail-key">${esc(sr[1])}</code></div>`
                    : ''
              }
              ${
                de
                  ? `
                    ${
                      keyType === 'zset'
                        ? `<div class="db-field">
                            <label class="db-field-label" for="inpRedisDetailScore"><span class="db-field-name">Score</span></label>
                            <div class="db-field-row"><input type="number" step="any" id="inpRedisDetailScore" class="db-field-input" value="${esc(de.score)}" /></div>
                          </div>`
                        : ''
                    }
                    ${
                      keyType !== 'zset'
                        ? `<div class="db-field">
                            <label class="db-field-label" for="inpRedisDetailVal"><span class="db-field-name">${keyType === 'set' ? 'Member' : 'Value'}</span></label>
                            <div class="db-field-row">
                              <textarea id="inpRedisDetailVal" class="db-field-input is-multiline" rows="8" spellcheck="false">${esc(de.val)}</textarea>
                            </div>
                          </div>`
                        : `<div class="db-redis-detail-kv"><span class="db-redis-detail-lbl">Member</span><pre class="db-redis-detail-pre">${esc(sr[0])}</pre></div>`
                    }`
                  : `
                    <div class="db-redis-detail-bar">
                      <span class="db-redis-detail-lbl">${keyType === 'stream' ? 'Fields (JSON)' : keyType === 'set' || keyType === 'zset' ? 'Member' : 'Value'}</span>
                      ${
                        detailJson.ok
                          ? `<div class="db-redis-seg">
                              <button type="button" class="db-redis-seg-btn ${detailFmt !== 'text' ? 'is-active' : ''}" data-redis-dfmt="auto">JSON</button>
                              <button type="button" class="db-redis-seg-btn ${detailFmt === 'text' ? 'is-active' : ''}" data-redis-dfmt="text">Raw</button>
                            </div>`
                          : ''
                      }
                    </div>
                    <pre class="db-redis-detail-pre scroller">${
                      showDetailJson ? highlightJsonHtml(detailJson.formatted) : esc(rawDetailVal || '(empty)')
                    }</pre>`
              }
            </div>
            <div class="db-row-form-foot">
              ${de?.error ? `<div class="db-row-form-error" role="alert">${esc(de.error)}</div>` : ''}
              <div class="db-row-form-actions">
                ${
                  de
                    ? `
                      ${keyType !== 'zset' && tryPrettyJson(de.val).ok ? '<button type="button" class="btn-sm secondary" id="btnRedisDetailPretty">Format JSON</button>' : ''}
                      <button type="button" class="btn-sm primary" id="btnRedisDetailSave" ${de.saving ? 'disabled' : ''}>${de.saving ? 'Saving…' : 'Save'}</button>
                      <button type="button" class="btn-sm secondary" id="btnRedisDetailCancel" ${de.saving ? 'disabled' : ''}>Cancel</button>`
                    : `
                      <button type="button" class="btn-sm secondary" id="btnRedisDetailCopy">Copy</button>
                      ${canMutate ? `<button type="button" class="btn-sm primary" id="btnRedisDetailEdit">${keyType === 'zset' ? 'Edit Score' : 'Edit'}</button>` : ''}
                      ${canMutate ? `<button type="button" class="btn-sm secondary" data-redis-del-one="${sri}">Delete</button>` : ''}`
                }
              </div>
            </div>
          </aside>`;
      }

      const mainBody = sidePaneHtml ? `<div class="db-split"><div class="db-split-main">${gridHtml}</div>${sidePaneHtml}</div>` : gridHtml;
      contentHtml = `${subbar}${mainBody}`;
    }

    body.dataset.scrollScope = `${tab.key}|redis|${keyType}`;
    body.dataset.scrollPage = JSON.stringify([db.offset, db.limit]);
    body.innerHTML = `${headerHtml}${inlineBarHtml}${contentHtml}`;

    // Header actions
    body.querySelector('#btnRedisCopyKey')?.addEventListener('click', () => copyText(db.table, 'Copied key name'));
    body.querySelector('#btnRedisRefresh')?.addEventListener('click', () => loadTableTabData(tab));
    body.querySelector('#btnRedisOpenCli')?.addEventListener('click', () => {
      const conn = findConnection(db.connId) || db.connSnapshot;
      if (conn) openQueryRunner(conn, buildSelectSql('redis', db.schema, db.table));
    });

    body.querySelector('#btnRedisEditTtl')?.addEventListener('click', () => {
      db.redisRenameEditing = null;
      db.redisConfirmDeleteKey = null;
      db.redisTtlEditing = db.redisTtlEditing
        ? null
        : { value: ttl != null && Number(ttl) > 0 ? String(ttl) : '', saving: false, error: null };
      rerenderViewer();
      body.querySelector('#inpRedisTtl')?.focus();
    });
    body.querySelector('#btnRedisRename')?.addEventListener('click', () => {
      db.redisTtlEditing = null;
      db.redisConfirmDeleteKey = null;
      db.redisRenameEditing = db.redisRenameEditing ? null : { value: db.table, saving: false, error: null };
      rerenderViewer();
      const inp = body.querySelector('#inpRedisRename');
      if (inp) {
        inp.focus();
        inp.select();
      }
    });
    body.querySelector('#btnRedisDeleteKey')?.addEventListener('click', () => {
      db.redisTtlEditing = null;
      db.redisRenameEditing = null;
      db.redisConfirmDeleteKey = db.redisConfirmDeleteKey ? null : { busy: false };
      rerenderViewer();
    });

    // Inline TTL form
    const ttlForm = body.querySelector('#dbRedisTtlForm');
    if (ttlForm && db.redisTtlEditing) {
      const inpTtl = ttlForm.querySelector('#inpRedisTtl');
      if (inpTtl) inpTtl.oninput = () => { db.redisTtlEditing.value = inpTtl.value; };
      const applyTtl = async (newTtl) => {
        db.redisTtlEditing.saving = true;
        db.redisTtlEditing.error = null;
        rerenderViewer();
        try {
          await callTool('sidekick_db', {
            action: 'redis_action',
            op: 'set_ttl',
            connId: db.connId,
            table: db.table,
            ttl: newTtl,
            workspaces: getWorkspaceList(),
          });
          db.redisTtlEditing = null;
          showToast(newTtl == null ? 'Removed TTL (No limit)' : `Set TTL to ${formatRedisTtl(newTtl)}`);
          await loadTableTabData(tab);
          loadTablesForConnection(db.connId, { force: true });
        } catch (err) {
          if (db.redisTtlEditing) {
            db.redisTtlEditing.saving = false;
            db.redisTtlEditing.error = err.message;
          }
          rerenderViewer();
        }
      };
      ttlForm.onsubmit = (e) => {
        e.preventDefault();
        const raw = (db.redisTtlEditing.value || '').trim();
        applyTtl(raw === '' ? null : Number(raw));
      };
      ttlForm.querySelector('#btnRedisPersist')?.addEventListener('click', () => applyTtl(null));
      ttlForm.querySelector('#btnRedisTtlCancel')?.addEventListener('click', () => {
        db.redisTtlEditing = null;
        rerenderViewer();
      });
    }

    // Inline Rename form
    const renameForm = body.querySelector('#dbRedisRenameForm');
    if (renameForm && db.redisRenameEditing) {
      const inpRen = renameForm.querySelector('#inpRedisRename');
      if (inpRen) inpRen.oninput = () => { db.redisRenameEditing.value = inpRen.value; };
      renameForm.onsubmit = async (e) => {
        e.preventDefault();
        const newKey = (db.redisRenameEditing.value || '').trim();
        if (!newKey) {
          db.redisRenameEditing.error = 'New key name is required.';
          rerenderViewer();
          return;
        }
        db.redisRenameEditing.saving = true;
        db.redisRenameEditing.error = null;
        rerenderViewer();
        try {
          const out = await callTool('sidekick_db', {
            action: 'redis_action',
            op: 'rename_key',
            connId: db.connId,
            table: db.table,
            newKey,
            workspaces: getWorkspaceList(),
          });
          db.redisRenameEditing = null;
          if (out?.renamed !== false) {
            db.table = newKey;
            tab.name = newKey;
            tab.relPath = `${db.schema}.${newKey}`;
            dbState.selectedTableKey = `${db.connId}:${db.schema}:${newKey}`;
            showToast(`Renamed key to "${newKey}"`);
            loadTablesForConnection(db.connId, { force: true });
          }
          await loadTableTabData(tab);
        } catch (err) {
          if (db.redisRenameEditing) {
            db.redisRenameEditing.saving = false;
            db.redisRenameEditing.error = err.message;
          }
          rerenderViewer();
        }
      };
      renameForm.querySelector('#btnRedisRenameCancel')?.addEventListener('click', () => {
        db.redisRenameEditing = null;
        rerenderViewer();
      });
    }

    // Inline Delete Key confirm
    body.querySelector('#btnRedisCancelDelKey')?.addEventListener('click', () => {
      db.redisConfirmDeleteKey = null;
      rerenderViewer();
    });
    body.querySelector('#btnRedisConfirmDelKey')?.addEventListener('click', async () => {
      if (!db.redisConfirmDeleteKey) return;
      db.redisConfirmDeleteKey.busy = true;
      rerenderViewer();
      try {
        await callTool('sidekick_db', {
          action: 'redis_action',
          op: 'delete_key',
          connId: db.connId,
          table: db.table,
          workspaces: getWorkspaceList(),
        });
        db.redisConfirmDeleteKey = null;
        showToast(`Deleted key "${db.table}"`);
        loadTablesForConnection(db.connId, { force: true });
        await loadTableTabData(tab);
      } catch (err) {
        if (db.redisConfirmDeleteKey) db.redisConfirmDeleteKey.busy = false;
        showToast(`Delete failed: ${err.message}`, 'error');
        rerenderViewer();
      }
    });

    // String controls
    body.querySelectorAll('[data-redis-fmt]').forEach((btn) => {
      btn.onclick = () => {
        db.redisFormat = btn.dataset.redisFmt;
        rerenderViewer();
      };
    });
    body.querySelector('#btnRedisStrCopy')?.addEventListener('click', () => copyText(strVal, 'Copied string value'));
    body.querySelector('#btnRedisStrEdit')?.addEventListener('click', () => {
      const jsonCheck = tryPrettyJson(strVal);
      db.redisStringEditing = { value: jsonCheck.ok ? jsonCheck.formatted : strVal, saving: false, error: null };
      rerenderViewer();
      body.querySelector('#inpRedisStrVal')?.focus();
    });
    body.querySelector('#btnRedisStrCancel')?.addEventListener('click', () => {
      db.redisStringEditing = null;
      rerenderViewer();
    });
    body.querySelector('#btnRedisStrPretty')?.addEventListener('click', () => {
      if (!db.redisStringEditing) return;
      const p = tryPrettyJson(db.redisStringEditing.value);
      if (p.ok) {
        db.redisStringEditing.value = p.formatted;
        rerenderViewer();
      }
    });
    const inpStr = body.querySelector('#inpRedisStrVal');
    if (inpStr && db.redisStringEditing) {
      inpStr.oninput = () => { db.redisStringEditing.value = inpStr.value; };
    }
    body.querySelector('#btnRedisStrSave')?.addEventListener('click', async () => {
      if (!db.redisStringEditing || db.redisStringEditing.saving) return;
      db.redisStringEditing.saving = true;
      db.redisStringEditing.error = null;
      rerenderViewer();
      try {
        await callTool('sidekick_db', {
          action: 'update_cell',
          connId: db.connId,
          schema: db.schema,
          table: db.table,
          column: 'value',
          value: db.redisStringEditing.value,
          isNull: false,
          pkFilter: { key: db.table },
          workspaces: getWorkspaceList(),
        });
        db.redisStringEditing = null;
        showToast(`Saved "${db.table}"`);
        await loadTableTabData(tab);
      } catch (err) {
        if (db.redisStringEditing) {
          db.redisStringEditing.saving = false;
          db.redisStringEditing.error = err.message;
        }
        rerenderViewer();
      }
    });

    // Collection filter, pagination, export, and CRUD
    const colFilter = body.querySelector('#inpRedisColFilter');
    if (colFilter) {
      colFilter.oninput = () => {
        const pos = colFilter.selectionStart;
        db.redisFilter = colFilter.value;
        rerenderViewer();
        const next = body.querySelector('#inpRedisColFilter');
        if (next) {
          next.focus({ preventScroll: true });
          try { next.setSelectionRange(pos, pos); } catch {}
        }
      };
    }

    body.querySelector('#btnDbPrev')?.addEventListener('click', () => {
      db.offset = Math.max(0, db.offset - db.limit);
      onSessionChange?.();
      loadTableTabData(tab);
    });
    body.querySelector('#btnDbNext')?.addEventListener('click', () => {
      db.offset += db.limit;
      onSessionChange?.();
      loadTableTabData(tab);
    });
    const limitSel = body.querySelector('#selDbLimit');
    if (limitSel) {
      limitSel.onchange = () => {
        db.limit = Number(limitSel.value) || 100;
        db.offset = 0;
        onSessionChange?.();
        loadTableTabData(tab);
      };
    }
    const expBtn = body.querySelector('#btnDbExport');
    if (expBtn) expBtn.onclick = () => openExportMenu(expBtn, res.columns, res.rows, db.table);

    body.querySelector('#btnRedisAddEntry')?.addEventListener('click', () => {
      db.redisDetailEditing = null;
      db.redisAddEntry = { field: '', value: '', member: '', score: '0', position: 'tail', saving: false, error: null };
      rerenderViewer();
      body.querySelector('#inpRedisAddField, #inpRedisAddVal')?.focus();
    });
    body.querySelector('#btnRedisDelEntries')?.addEventListener('click', () => requestDeleteRows(tab));
    body.querySelector('#btnDbConfirmDelete')?.addEventListener('click', () => performDeleteRows(tab));
    body.querySelector('#btnDbCancelDelete')?.addEventListener('click', () => {
      db.confirmDelete = null;
      rerenderViewer();
    });

    // Add entry form bindings
    if (db.redisAddEntry) {
      const ae = db.redisAddEntry;
      body.querySelector('#inpRedisAddField')?.addEventListener('input', (e) => { ae.field = e.target.value; });
      body.querySelector('#inpRedisAddScore')?.addEventListener('input', (e) => { ae.score = e.target.value; });
      body.querySelector('#selRedisAddPos')?.addEventListener('change', (e) => { ae.position = e.target.value; });
      body.querySelector('#inpRedisAddVal')?.addEventListener('input', (e) => {
        if (keyType === 'set' || keyType === 'zset') ae.member = e.target.value;
        else ae.value = e.target.value;
      });
      body.querySelector('#btnRedisAddSubmit')?.addEventListener('click', async () => {
        if (ae.saving) return;
        ae.saving = true;
        ae.error = null;
        rerenderViewer();
        try {
          const values =
            keyType === 'hash'
              ? { field: ae.field, value: ae.value }
              : keyType === 'list'
                ? { value: ae.value, position: ae.position }
                : keyType === 'set'
                  ? { member: ae.member }
                  : { member: ae.member, score: Number(ae.score) };
          await callTool('sidekick_db', {
            action: 'insert_row',
            connId: db.connId,
            schema: db.schema,
            table: db.table,
            values,
            workspaces: getWorkspaceList(),
          });
          db.redisAddEntry = null;
          showToast(`Added entry to "${db.table}"`);
          await loadTableTabData(tab);
        } catch (err) {
          if (db.redisAddEntry) {
            db.redisAddEntry.saving = false;
            db.redisAddEntry.error = err.message;
          }
          rerenderViewer();
        }
      });
    }

    // Side pane close / detail actions
    const closeSide = () => {
      db.redisAddEntry = null;
      db.redisDetailEditing = null;
      db.redisSelectedIndex = null;
      rerenderViewer();
    };
    body.querySelector('#btnRedisSideClose')?.addEventListener('click', closeSide);
    body.querySelector('#btnRedisSideClose2')?.addEventListener('click', closeSide);

    if (selectedEntry) {
      const sr = selectedEntry.r;
      const rawDetailVal =
        keyType === 'hash' || keyType === 'list' || keyType === 'stream' ? String(sr[1] ?? '') : String(sr[0] ?? '');
      body.querySelectorAll('[data-redis-dfmt]').forEach((b) => {
        b.onclick = () => {
          db.redisDetailFormat = b.dataset.redisDfmt;
          rerenderViewer();
        };
      });
      body.querySelector('#btnRedisDetailCopy')?.addEventListener('click', () => copyText(rawDetailVal, 'Copied value'));
      body.querySelector('#btnRedisDetailEdit')?.addEventListener('click', () => {
        const j = tryPrettyJson(rawDetailVal);
        db.redisDetailEditing = {
          val: j.ok ? j.formatted : rawDetailVal,
          score: keyType === 'zset' ? String(sr[1] ?? '0') : '',
          saving: false,
          error: null,
        };
        rerenderViewer();
        body.querySelector('#inpRedisDetailVal, #inpRedisDetailScore')?.focus();
      });
      body.querySelector('#btnRedisDetailCancel')?.addEventListener('click', () => {
        db.redisDetailEditing = null;
        rerenderViewer();
      });
      body.querySelector('#btnRedisDetailPretty')?.addEventListener('click', () => {
        if (!db.redisDetailEditing) return;
        const p = tryPrettyJson(db.redisDetailEditing.val);
        if (p.ok) {
          db.redisDetailEditing.val = p.formatted;
          rerenderViewer();
        }
      });
      body.querySelector('#inpRedisDetailVal')?.addEventListener('input', (e) => {
        if (db.redisDetailEditing) db.redisDetailEditing.val = e.target.value;
      });
      body.querySelector('#inpRedisDetailScore')?.addEventListener('input', (e) => {
        if (db.redisDetailEditing) db.redisDetailEditing.score = e.target.value;
      });
      body.querySelector('#btnRedisDetailSave')?.addEventListener('click', async () => {
        const de = db.redisDetailEditing;
        if (!de || de.saving) return;
        de.saving = true;
        de.error = null;
        rerenderViewer();
        try {
          const pkFilter = pkFilterForRow(res, selectedEntry.ri);
          await callTool('sidekick_db', {
            action: 'update_cell',
            connId: db.connId,
            schema: db.schema,
            table: db.table,
            column: keyType === 'zset' ? 'score' : keyType === 'set' ? 'member' : 'value',
            value: keyType === 'zset' ? de.score : de.val,
            isNull: false,
            pkFilter,
            workspaces: getWorkspaceList(),
          });
          db.redisDetailEditing = null;
          showToast(`Updated "${db.table}"`);
          await loadTableTabData(tab);
        } catch (err) {
          if (db.redisDetailEditing) {
            db.redisDetailEditing.saving = false;
            db.redisDetailEditing.error = err.message;
          }
          rerenderViewer();
        }
      });
    }

    // Delegated clicks for table rows & single-entry delete
    body.oncontextmenu = null;
    body.onclick = (e) => {
      const delOne = e.target.closest('[data-redis-del-one]');
      if (delOne) {
        const ri = Number(delOne.dataset.redisDelOne);
        db.selectedRows = new Set([ri]);
        requestDeleteRows(tab);
        return;
      }
      if (e.target.closest('[data-row-select-all]')) {
        const rows = res.rows || [];
        if (db.selectedRows.size === rows.length) db.selectedRows.clear();
        else db.selectedRows = new Set(rows.map((_, i) => i));
        rerenderViewer();
        return;
      }
      const rowSelEl = e.target.closest('[data-row-select]');
      const rowEl = e.target.closest('tr[data-redis-row]');
      if (rowSelEl || rowEl) {
        const ri = Number(rowSelEl ? rowSelEl.dataset.rowSelect : rowEl.dataset.redisRow);
        if (e.metaKey || e.ctrlKey) {
          if (db.selectedRows.has(ri)) db.selectedRows.delete(ri);
          else db.selectedRows.add(ri);
          db.rowAnchor = ri;
        } else if (e.shiftKey && db.rowAnchor != null) {
          const [a, b] = db.rowAnchor < ri ? [db.rowAnchor, ri] : [ri, db.rowAnchor];
          db.selectedRows.clear();
          for (let i = a; i <= b; i++) db.selectedRows.add(i);
        } else {
          db.selectedRows = new Set([ri]);
          db.rowAnchor = ri;
        }
        db.redisAddEntry = null;
        db.redisDetailEditing = null;
        db.redisSelectedIndex = ri;
        rerenderViewer();
      }
    };

    body.onkeydown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        if (db.redisStringEditing) {
          e.preventDefault();
          body.querySelector('#btnRedisStrSave')?.click();
        } else if (db.redisAddEntry) {
          e.preventDefault();
          body.querySelector('#btnRedisAddSubmit')?.click();
        } else if (db.redisDetailEditing) {
          e.preventDefault();
          body.querySelector('#btnRedisDetailSave')?.click();
        }
        return;
      }
      if (e.key === 'Escape') {
        if (db.redisTtlEditing || db.redisRenameEditing || db.redisConfirmDeleteKey || db.confirmDelete) {
          e.preventDefault();
          db.redisTtlEditing = null;
          db.redisRenameEditing = null;
          db.redisConfirmDeleteKey = null;
          db.confirmDelete = null;
          rerenderViewer();
        } else if (db.redisStringEditing) {
          e.preventDefault();
          db.redisStringEditing = null;
          rerenderViewer();
        } else if (db.redisAddEntry || db.redisDetailEditing) {
          e.preventDefault();
          db.redisAddEntry = null;
          db.redisDetailEditing = null;
          rerenderViewer();
        }
      }
    };
  }

  // ---- Main Viewer: Table Preview Tab ----
  function renderDbTableTabBody(tab, body) {
    body.classList.add('db-mode');
    const db = tab.db;
    if (!db) return;
    if (db.driver === 'mongodb' || db.data?.driver === 'mongodb') {
      mongoView.renderCollectionTab(tab, body);
      return;
    }

    if (tab.loading && !db.data) {
      body.innerHTML = `<div class="sidebar-empty">Loading ${esc(db.table)}...</div>`;
      return;
    }
    if (tab.error && !db.data) {
      body.innerHTML = `
        <div class="sidebar-empty">
          <div style="color:var(--sk-git-deleted);margin-bottom:8px">${esc(tab.error)}</div>
          <button type="button" class="btn-sm secondary" id="btnDbTableRetry">Retry</button>
        </div>`;
      const retry = body.querySelector('#btnDbTableRetry');
      if (retry) retry.onclick = () => loadTableTabData(tab);
      return;
    }

    const res = db.data || { columns: [], schemaColumns: [], rows: [], rowCount: 0, totalCount: null };
    const mode = db.viewMode || 'data';
    const isRedis = db.driver === 'redis' || res.driver === 'redis';
    if (isRedis) {
      renderRedisKeyTabBody(tab, body, db, res);
      return;
    }
    if (!(db.selectedRows instanceof Set)) db.selectedRows = new Set();
    const clippedSet = clippedKeySet(res);
    const pend = pendingMap(db);
    const connInfo = findConnection(db.connId);
    const lockedRo = Boolean(connInfo?.readOnly);
    if (mode === 'schema' && !db.structure) queueMicrotask(() => loadTableStructure(tab));

    // Preserve focus across re-renders (scroll is handled by scroll_memory)
    const prevGrid = body.querySelector('.db-grid-wrap');
    const gridHadFocus = Boolean(prevGrid && prevGrid.contains(document.activeElement));
    const focusedFieldEl = body.contains(document.activeElement) ? document.activeElement.closest?.('[data-field-input]') : null;
    const focusedField = focusedFieldEl
      ? {
          name: focusedFieldEl.dataset.fieldInput,
          start: focusedFieldEl.selectionStart ?? null,
          end: focusedFieldEl.selectionEnd ?? null,
        }
      : null;

    const pkCols = (res.schemaColumns || []).filter((c) => c.isPk);
    const canEdit = pkCols.length > 0 && !lockedRo;
    const canRowOps = canEdit && (!isRedis || redisRowOpsSupported(res));
    const canInsert = (res.schemaColumns || []).length > 0 && (!isRedis || redisRowOpsSupported(res)) && !lockedRo;
    const canFilter = !isRedis && (res.schemaColumns || []).length > 0;
    const busy = tab.loading || Boolean(db.rowForm?.saving) || Boolean(db.confirmDelete?.busy) || Boolean(db.committing);
    const targetRows = rowsTargetedForDelete(db);
    const singleRow =
      db.selectedRows.size === 1 ? [...db.selectedRows][0] : db.selectedRows.size === 0 && db.selectedCell ? db.selectedCell.row : null;
    const activeFilters = getActiveFilters(db);

    const startIdx = res.rows.length ? db.offset + 1 : 0;
    const endIdx = db.offset + res.rows.length;
    const totalStr =
      res.totalCount != null
        ? `${startIdx}–${endIdx} of ${res.totalCount.toLocaleString()}`
        : `${res.rows.length} row(s)`;
    const canPrev = db.offset > 0;
    const canNext =
      res.totalCount != null ? db.offset + db.limit < res.totalCount : res.rows.length >= db.limit;

    const noPkHint = lockedRo
      ? 'This connection is locked as read-only.'
      : 'This table has no primary key, so rows cannot be safely edited or deleted from the grid. Use the SQL runner.';
    const pendingHtml =
      mode === 'data' && pend.size
        ? `<div class="db-pending-bar" role="status">
            <span class="db-pending-dot" aria-hidden="true"></span>
            <span>${pend.size} pending change${pend.size === 1 ? '' : 's'}</span>
            <button type="button" class="btn-sm primary" id="btnDbCommit" ${db.committing ? 'disabled' : ''} title="Save all changes in one transaction (⌘S)">${db.committing ? 'Saving…' : 'Save'}</button>
            <button type="button" class="btn-sm secondary" id="btnDbDiscard" ${db.committing ? 'disabled' : ''}>Discard</button>
            <button type="button" class="db-link-btn" id="btnDbPreviewSql">Preview SQL</button>
          </div>`
        : '';
    const actionsHtml =
      mode === 'data'
        ? `
          <div class="db-actionbar" role="toolbar" aria-label="Row actions">
            ${actionBtn({ id: 'btnDbAddRow', icon: 'add', title: 'Add Row', disabled: !canInsert || busy })}
            ${actionBtn({ id: 'btnDbEditRow', icon: 'edit', title: canRowOps ? 'Edit Row… (double-click row number)' : esc(noPkHint), disabled: !(canRowOps && !isRedis && singleRow !== null && !busy) })}
            ${actionBtn({ id: 'btnDbDuplicateRow', icon: 'copy', title: 'Duplicate Row', disabled: !(canInsert && !isRedis && singleRow !== null && !busy) })}
            ${actionBtn({ id: 'btnDbDeleteRows', icon: 'trash', title: canRowOps ? 'Delete Rows (Delete)' : esc(noPkHint), disabled: !(canRowOps && targetRows.length && !busy), badge: targetRows.length > 1 ? targetRows.length : '' })}
            ${
              canFilter
                ? `<span class="db-action-sep" aria-hidden="true"></span>${actionBtn({ id: 'btnDbToggleFilter', icon: 'filter', title: 'Filter Rows', active: Boolean(db.showFilters || activeFilters.length), badge: activeFilters.length || '' })}`
                : ''
            }
          </div>`
        : '';

    const toolbarHtml = `
      <div class="db-toolbar">
        <div class="db-viewtabs" role="tablist" aria-label="Table view mode">
          <button type="button" role="tab" aria-selected="${mode === 'data'}" class="db-viewtab ${mode === 'data' ? 'is-active' : ''}" id="btnDbModeData">Data</button>
          <button type="button" role="tab" aria-selected="${mode === 'schema'}" class="db-viewtab ${mode === 'schema' ? 'is-active' : ''}" id="btnDbModeSchema">Structure<span class="db-count">${(res.schemaColumns || []).length}</span></button>
          ${!isRedis ? '<button type="button" class="db-viewtab" id="btnDbModeErd" title="Open ER Diagram for this database">ERD</button>' : ''}
        </div>
        ${actionsHtml}
        <div class="db-toolbar-spacer"></div>
        ${
          mode === 'data'
            ? `
          <div class="db-pager">
            <span class="db-page-meta" title="${res.durationMs != null ? `Loaded in ${res.durationMs} ms` : ''}">${esc(totalStr)}</span>
            ${actionBtn({ id: 'btnDbPrev', icon: 'chevronLeft', title: 'Previous Page', disabled: !(canPrev && !tab.loading) })}
            ${actionBtn({ id: 'btnDbNext', icon: 'chevronRight', title: 'Next Page', disabled: !(canNext && !tab.loading) })}
            <select id="selDbLimit" class="db-select" aria-label="Rows per page" title="Rows per page">
              ${[50, 100, 200, 500].map((n) => `<option value="${n}" ${db.limit === n ? 'selected' : ''}>${n} rows</option>`).join('')}
            </select>
          </div>
          <span class="db-action-sep" aria-hidden="true"></span>`
            : ''
        }
        <div class="db-actionbar" role="toolbar" aria-label="Table actions">
          ${actionBtn({ id: 'btnDbTableRefresh', icon: 'refresh', title: tab.loading ? 'Loading…' : 'Refresh', disabled: tab.loading, extraClass: tab.loading ? 'is-spinning' : '' })}
          ${lockedRo ? `<span class="db-ro-badge" title="Read-only connection: editing is disabled">${DB_ICONS.lock}</span>` : ''}
          ${actionBtn({ id: 'btnDbTableOpenSql', icon: 'terminal', title: 'Open in SQL Query' })}
          ${canInsert && mode === 'data' ? actionBtn({ id: 'btnDbImportRows', icon: 'add', title: 'Import CSV / JSON Rows…', active: Boolean(db.importRowsOpen) }) : ''}
          ${mode === 'data' && res.rows.length > 0 ? actionBtn({ id: 'btnDbExport', icon: 'export', title: 'Export…' }) : ''}
        </div>
      </div>
      ${
        mode === 'data' && (db.selectedRows.size > 0 || (db.selectedCell && !db.rowForm))
          ? `<div class="db-ctx-bar">
              <span class="db-ctx-title">${db.selectedRows.size > 0 ? `${db.selectedRows.size} row${db.selectedRows.size === 1 ? '' : 's'} selected` : `Row ${db.offset + db.selectedCell.row + 1} · ${esc(res.columns[db.selectedCell.col] || '')}`}</span>
              ${singleRow !== null ? `<button type="button" class="btn-sm secondary" id="btnDbCtxInspect">Inspect Row</button>` : ''}
              ${canRowOps && singleRow !== null ? `<button type="button" class="btn-sm secondary" id="btnDbCtxEdit">Edit Row</button>` : ''}
              ${canRowOps && targetRows.length ? `<button type="button" class="btn-sm danger" id="btnDbCtxDelete">Delete (${targetRows.length})</button>` : ''}
              <span class="db-toolbar-spacer"></span>
              <button type="button" class="btn-sm secondary" id="btnDbCtxClear">Clear</button>
            </div>`
          : ''
      }
      ${tab.error ? `<div class="db-banner-error" role="alert">${esc(tab.error)}</div>` : ''}
      ${res.truncatedReason ? `<div class="notice-banner">${esc(res.truncatedReason)}</div>` : ''}
      ${pendingHtml}
      ${
        db.importRowsOpen && mode === 'data'
          ? `
        <form id="dbSqlImportForm" class="db-confirm-bar" style="flex-direction:column;align-items:stretch;gap:6px" novalidate>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <strong>Import into ${esc(db.table)}</strong>
            <select id="selDbSqlImportFmt" class="db-select" aria-label="Import format">
              <option value="csv" ${(db.importRowsFmt || 'csv') === 'csv' ? 'selected' : ''}>CSV / TSV</option>
              <option value="json" ${db.importRowsFmt === 'json' ? 'selected' : ''}>JSON / NDJSON</option>
            </select>
            <input id="inpDbSqlImportFile" type="file" accept=".csv,.tsv,.json,.ndjson,.txt" aria-label="Choose import file" />
            <div style="margin-left:auto;display:flex;gap:6px">
              <button type="submit" class="btn-sm primary" ${db.importRowsBusy ? 'disabled' : ''}>${db.importRowsBusy ? 'Importing…' : 'Import Rows'}</button>
              <button type="button" class="btn-sm secondary" id="btnDbSqlImportCancel">Cancel</button>
            </div>
          </div>
          <textarea id="txtDbSqlImport" class="hosts-textarea" rows="4" aria-label="Import data rows" placeholder="${db.importRowsFmt === 'json' ? '[{"name":"Alice","email":"a@example.com"}]' : 'name,email\nAlice,a@example.com'}" spellcheck="false">${esc(db.importRowsText || '')}</textarea>
          ${db.importRowsErr ? `<div class="hosts-error" role="alert">${esc(db.importRowsErr)}</div>` : ''}
        </form>`
          : ''
      }
    `;

    const confirmHtml = mode === 'data' ? renderConfirmDeleteBarHtml(db.table, db.confirmDelete) : '';
    const filterHtml =
      mode === 'data' && canFilter && (db.showFilters || activeFilters.length) ? renderFilterBarHtml(db, res) : '';

    function startEditingCell(ri, ci) {
      if (!canEdit || !res.rows[ri]) return;
      if (clippedSet.has(`${ri}:${ci}`)) {
        showToast('This value is truncated/binary in the preview — edit it via the SQL runner.');
        return;
      }
      const staged = pend.get(`${ri}:${ci}`);
      const rawVal = staged ? staged.value : res.rows[ri][ci];
      db.selectedCell = { row: ri, col: ci };
      db.editingCell = {
        row: ri,
        col: ci,
        value: rawVal === null || rawVal === undefined ? '' : String(rawVal),
        isNull: rawVal === null || rawVal === undefined,
        saving: false,
        error: null,
        staged: true,
      };
      rerenderViewer();
      const inp = body.querySelector('#dbInlineCellInput') || body.querySelector('#dbInspectorEditInput');
      if (inp) {
        inp.focus();
        if (!db.editingCell.isNull) inp.select();
      }
    }

    let mainHtml = '';
    if (mode === 'schema') {
      mainHtml = renderStructureHtml(db, res);
    } else {
      const displayRows = pend.size
        ? (res.rows || []).map((row, ri) =>
            row.map((v, ci) => {
              const p = pend.get(`${ri}:${ci}`);
              return p ? p.value : v;
            }),
          )
        : res.rows || [];
      const gridHtml = renderGridHtml({
        columns: res.columns || [],
        rows: displayRows,
        dirtySet: pend.size ? new Set(pend.keys()) : null,
        rowOffset: db.offset,
        orderBy: db.orderBy || '',
        orderDir: db.orderDir || 'ASC',
        sortable: true,
        selectedCell: db.selectedCell,
        editingCell: db.editingCell,
        canEdit,
        schemaColumns: res.schemaColumns || [],
        foreignKeys: res.foreignKeys || [],
        selectedRows: db.selectedRows,
        rowSelectable: canRowOps || canInsert,
        clippedSet,
        canFilter,
        canInspectRow: (res.schemaColumns || []).length > 0,
      });
      mainHtml = db.rowForm
        ? `<div class="db-split"><div class="db-split-main">${gridHtml}</div>${renderRowFormHtml(db, res, canRowOps && !isRedis)}</div>`
        : gridHtml;
    }

    body.dataset.scrollScope = `${tab.key}|${mode}`;
    body.dataset.scrollPage = JSON.stringify([db.offset, db.limit, db.filters || []]);
    body.innerHTML = `${toolbarHtml}${confirmHtml}${filterHtml}${mainHtml}`;

    const newGrid = body.querySelector('.db-grid-wrap');
    if (gridHadFocus && newGrid && !db.editingCell && !db.confirmDelete) {
      newGrid.focus({ preventScroll: true });
    }
    if (focusedField && db.rowForm) {
      const el = body.querySelector(`[data-field-input="${CSS.escape(focusedField.name)}"]`);
      if (el && !el.disabled) {
        el.focus({ preventScroll: true });
        if (focusedField.start != null && typeof el.setSelectionRange === 'function') {
          try {
            el.setSelectionRange(focusedField.start, focusedField.end ?? focusedField.start);
          } catch {
            // select elements have no caret
          }
        }
      }
    }

    body.querySelector('#btnDbModeData').onclick = () => {
      db.viewMode = 'data';
      rerenderViewer();
      onSessionChange?.();
    };
    body.querySelector('#btnDbModeSchema').onclick = () => {
      db.viewMode = 'schema';
      rerenderViewer();
      onSessionChange?.();
    };
    const erdModeBtn = body.querySelector('#btnDbModeErd');
    if (erdModeBtn) {
      erdModeBtn.onclick = () => {
        const conn = findConnection(db.connId) || db.connSnapshot;
        if (conn) openSchemaDiagram(conn, { ...(db.database ? { database: db.database } : {}), schema: db.schema || '' });
      };
    }
    body.querySelector('#btnDbCtxInspect')?.addEventListener('click', () => {
      if (singleRow !== null) openRowForm(tab, canRowOps && !isRedis ? 'edit' : 'inspect', singleRow);
    });
    body.querySelector('#btnDbCtxEdit')?.addEventListener('click', () => {
      if (singleRow !== null && canRowOps && !isRedis) openRowForm(tab, 'edit', singleRow);
    });
    body.querySelector('#btnDbCtxDelete')?.addEventListener('click', () => requestDeleteRows(tab));
    body.querySelector('#btnDbCtxClear')?.addEventListener('click', () => {
      db.selectedRows.clear();
      db.selectedCell = null;
      db.editingCell = null;
      rerenderViewer();
    });
    body.querySelector('#btnDbTableRefresh').onclick = () => loadTableTabData(tab);
    body.querySelector('#btnDbTableOpenSql').onclick = () => {
      const conn = findConnection(db.connId) || db.connSnapshot;
      if (conn) {
        openQueryRunner(conn, buildSelectSql(conn.driver, db.schema, db.table, db.limit), db.database ? { database: db.database } : {});
      }
    };

    const prevBtn = body.querySelector('#btnDbPrev');
    if (prevBtn) {
      prevBtn.onclick = () => {
        db.offset = Math.max(0, db.offset - db.limit);
        onSessionChange?.();
        loadTableTabData(tab);
      };
    }
    const nextBtn = body.querySelector('#btnDbNext');
    if (nextBtn) {
      nextBtn.onclick = () => {
        db.offset += db.limit;
        onSessionChange?.();
        loadTableTabData(tab);
      };
    }
    const limitSel = body.querySelector('#selDbLimit');
    if (limitSel) {
      limitSel.onchange = () => {
        db.limit = Number(limitSel.value) || 100;
        db.offset = 0;
        onSessionChange?.();
        loadTableTabData(tab);
      };
    }
    const exportBtn = body.querySelector('#btnDbExport');
    const colTypes = Object.fromEntries((res.schemaColumns || []).map((c) => [c.name, c.type]));
    if (exportBtn) exportBtn.onclick = () => openExportMenu(exportBtn, res.columns, res.rows, db.table, { driver: db.driver, target: sqlTargetFor(db), colTypes });

    const impBtn = body.querySelector('#btnDbImportRows');
    if (impBtn) {
      impBtn.onclick = () => {
        db.importRowsOpen = !db.importRowsOpen;
        db.importRowsErr = null;
        rerenderViewer();
      };
    }
    const impForm = body.querySelector('#dbSqlImportForm');
    if (impForm) {
      const fmtSel = impForm.querySelector('#selDbSqlImportFmt');
      const txtEl = impForm.querySelector('#txtDbSqlImport');
      const fileEl = impForm.querySelector('#inpDbSqlImportFile');
      const cancelBtn = impForm.querySelector('#btnDbSqlImportCancel');
      if (fmtSel) fmtSel.onchange = () => { db.importRowsFmt = fmtSel.value; rerenderViewer(); };
      if (txtEl) txtEl.oninput = () => { db.importRowsText = txtEl.value; };
      if (fileEl) {
        fileEl.onchange = async () => {
          const f = fileEl.files?.[0];
          if (!f) return;
          db.importRowsText = await f.text();
          if (/\.json|\.ndjson/i.test(f.name)) db.importRowsFmt = 'json';
          else db.importRowsFmt = 'csv';
          rerenderViewer();
        };
      }
      if (cancelBtn) cancelBtn.onclick = () => { db.importRowsOpen = false; db.importRowsErr = null; rerenderViewer(); };
      impForm.onsubmit = async (e) => {
        e.preventDefault();
        if (db.importRowsBusy) return;
        db.importRowsBusy = true;
        db.importRowsErr = null;
        rerenderViewer();
        try {
          const r = await callTool('sidekick_db', {
            action: 'import_rows',
            connId: db.connId,
            database: db.database || undefined,
            schema: db.schema,
            table: db.table,
            format: db.importRowsFmt || 'csv',
            rawText: db.importRowsText || '',
            workspaces: getWorkspaceList(),
          });
          db.importRowsOpen = false;
          db.importRowsText = '';
          showToast(`Imported ${r.inserted} row(s) into ${db.table}`, 'success');
          await loadTableTabData(tab);
        } catch (err) {
          db.importRowsErr = err.message;
          rerenderViewer();
        } finally {
          db.importRowsBusy = false;
        }
      };
    }

    // ---- Structure view ----
    body.querySelectorAll('[data-db-struct-tab]').forEach((b) => {
      b.onclick = () => {
        db.structTab = b.dataset.dbStructTab;
        rerenderViewer();
      };
    });
    const structRetry = body.querySelector('#btnDbStructRetry');
    if (structRetry) structRetry.onclick = () => loadTableStructure(tab, { force: true });
    const ddlCopy = body.querySelector('#btnDbCopyDdl');
    if (ddlCopy) ddlCopy.onclick = () => copyText(db.structure?.data?.ddl || '', 'Copied DDL');
    const ddlSql = body.querySelector('#btnDbDdlToSql');
    if (ddlSql) {
      ddlSql.onclick = () => {
        const conn = findConnection(db.connId) || db.connSnapshot;
        if (conn) openQueryRunner(conn, db.structure?.data?.ddl || '');
      };
    }
    body.querySelectorAll('[data-db-open-ref]').forEach((b) => {
      b.onclick = () => {
        const [refSchema, refTable] = b.dataset.dbOpenRef.split('|');
        const conn = findConnection(db.connId) || db.connSnapshot;
        if (conn) openTablePreview(conn, { schema: refSchema || db.schema, name: refTable });
      };
    });

    // ---- Pending (staged) edits ----
    const commitBtn = body.querySelector('#btnDbCommit');
    if (commitBtn) commitBtn.onclick = () => commitPending(tab);
    const discardBtn = body.querySelector('#btnDbDiscard');
    if (discardBtn) discardBtn.onclick = () => discardPending(tab);
    const previewSqlBtn = body.querySelector('#btnDbPreviewSql');
    if (previewSqlBtn) {
      previewSqlBtn.onclick = () => {
        const conn = findConnection(db.connId) || db.connSnapshot;
        if (!conn) return;
        const lines = [];
        const byRow = new Map();
        for (const [key, p] of pend) {
          const [ri, ci] = key.split(':').map(Number);
          if (!byRow.has(ri)) byRow.set(ri, []);
          byRow.get(ri).push([res.columns[ci], p.isNull ? null : p.value]);
        }
        for (const [ri, sets] of byRow) {
          let where = '';
          try {
            where = Object.entries(pkFilterForRow(res, ri))
              .map(([k, v]) => `${quoteSqlIdent(k, db.driver)} = ${v === null ? 'NULL' : typeof v === 'number' ? v : `'${String(v).replace(/'/g, "''")}'`}`)
              .join(' AND ');
          } catch {
            where = '/* no primary key */';
          }
          const setSql = sets.map(([c, v]) => `${quoteSqlIdent(c, db.driver)} = ${v === null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`}`).join(', ');
          lines.push(`UPDATE ${sqlTargetFor(db)} SET ${setSql} WHERE ${where};`);
        }
        openQueryRunner(conn, `-- Preview of ${pend.size} pending change(s); Sidekick saves them in one transaction\n${lines.join('\n')}`);
      };
    }

    // Right-click menu on cells / row numbers (VS Code style context actions)
    body.oncontextmenu = (e) => {
      const cellEl = e.target.closest('td[data-cell-r]');
      const rowEl = e.target.closest('[data-row-select]');
      if (!cellEl && !rowEl) return;
      e.preventDefault();
      const ri = Number(cellEl ? cellEl.dataset.cellR : rowEl.dataset.rowSelect);
      const ci = cellEl ? Number(cellEl.dataset.cellC) : null;
      if (cellEl) {
        if (!(db.selectedRows.has(ri) && db.selectedRows.size > 1)) db.selectedRows.clear();
        db.selectedCell = { row: ri, col: ci };
      } else if (!db.selectedRows.has(ri)) {
        db.selectedRows = new Set([ri]);
        db.selectedCell = null;
      }
      db.editingCell = null;
      rerenderViewer();
      const raw = ci !== null ? res.rows[ri]?.[ci] : undefined;
      const clipped = ci !== null && clippedSet.has(`${ri}:${ci}`);
      const nDel = rowsTargetedForDelete(db).length;
      const items = [];
      if (ci !== null) {
        items.push({ label: 'Edit Cell', hint: 'Enter', disabled: !canEdit || clipped, onClick: () => startEditingCell(ri, ci) });
      }
      items.push(
        { label: 'Edit Row…', disabled: !(canRowOps && !isRedis), onClick: () => openRowForm(tab, 'edit', ri) },
        { label: 'Duplicate Row', disabled: !(canInsert && !isRedis), onClick: () => openRowForm(tab, 'duplicate', ri) },
        { sep: true },
      );
      if (ci !== null) {
        items.push(
          { label: 'Copy Value', onClick: () => copyText(raw === null || raw === undefined ? 'NULL' : String(raw), 'Copied value') },
          {
            label: 'Filter by This Value',
            disabled: !canFilter || clipped,
            onClick: () => {
              db.showFilters = true;
              const isNullVal = raw === null || raw === undefined;
              applyFilters(tab, [
                ...activeFilters,
                { column: res.columns[ci], op: isNullVal ? 'is_null' : '=', value: isNullVal ? null : String(raw) },
              ]);
            },
          },
        );
      }
      if (ci !== null && pend.has(`${ri}:${ci}`)) {
        items.push({
          label: 'Revert Cell Change',
          onClick: () => {
            pend.delete(`${ri}:${ci}`);
            rerenderViewer();
          },
        });
      }
      const targetIdx = db.selectedRows.size > 1 ? [...db.selectedRows].sort((a, b) => a - b) : [ri];
      items.push(
        { label: 'Copy Row as JSON', onClick: () => copyText(JSON.stringify(rowAsObject(res, ri), null, 2), 'Copied row as JSON') },
        {
          label: targetIdx.length > 1 ? `Copy ${targetIdx.length} Rows as INSERT` : 'Copy Row as INSERT',
          onClick: () =>
            copyText(
              buildInsertStatements(db.driver, sqlTargetFor(db), res.columns, targetIdx.map((i) => res.rows[i]).filter(Boolean), colTypes),
              'Copied INSERT statement(s)',
            ),
        },
        { sep: true },
        {
          label: nDel > 1 ? `Delete ${nDel} Rows` : 'Delete Row',
          hint: 'Del',
          danger: true,
          disabled: !canRowOps,
          onClick: () => requestDeleteRows(tab),
        },
      );
      openMenu({ clientX: e.clientX, clientY: e.clientY }, items);
    };

    // ---- Edit toolbar ----
    const addBtn = body.querySelector('#btnDbAddRow');
    if (addBtn) addBtn.onclick = () => openRowForm(tab, 'insert');
    const editRowBtn = body.querySelector('#btnDbEditRow');
    if (editRowBtn) editRowBtn.onclick = () => singleRow !== null && openRowForm(tab, 'edit', singleRow);
    const dupBtn = body.querySelector('#btnDbDuplicateRow');
    if (dupBtn) dupBtn.onclick = () => singleRow !== null && openRowForm(tab, 'duplicate', singleRow);
    const delBtn = body.querySelector('#btnDbDeleteRows');
    if (delBtn) delBtn.onclick = () => requestDeleteRows(tab);
    const filterToggle = body.querySelector('#btnDbToggleFilter');
    if (filterToggle) {
      filterToggle.onclick = () => {
        db.showFilters = !db.showFilters;
        rerenderViewer();
        if (db.showFilters) body.querySelector('#inpDbFilterVal')?.focus();
      };
    }

    // ---- Delete confirmation ----
    const confirmBtn = body.querySelector('#btnDbConfirmDelete');
    if (confirmBtn) {
      confirmBtn.onclick = () => performDeleteRows(tab);
      if (!db.confirmDelete?.busy) confirmBtn.focus({ preventScroll: true });
    }
    const cancelDelBtn = body.querySelector('#btnDbCancelDelete');
    if (cancelDelBtn) {
      cancelDelBtn.onclick = () => {
        db.confirmDelete = null;
        rerenderViewer();
      };
    }

    // ---- Filter bar ----
    const fCol = body.querySelector('#selDbFilterCol');
    const fOp = body.querySelector('#selDbFilterOp');
    const fVal = body.querySelector('#inpDbFilterVal');
    if (fCol && fOp && fVal) {
      const syncDraft = () => {
        db.filterDraft = { column: fCol.value, op: fOp.value, value: fVal.value };
      };
      const addFilter = () => {
        syncDraft();
        const d = db.filterDraft;
        if (!d.column || !d.op) return;
        const next = [...activeFilters, { column: d.column, op: d.op, value: NO_VALUE_FILTER_OPS.has(d.op) ? null : d.value }];
        db.filterDraft = { ...d, value: '' };
        applyFilters(tab, next);
      };
      fCol.onchange = syncDraft;
      fOp.onchange = () => {
        syncDraft();
        rerenderViewer();
        if (!NO_VALUE_FILTER_OPS.has(fOp.value)) body.querySelector('#inpDbFilterVal')?.focus();
      };
      fVal.oninput = syncDraft;
      fVal.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addFilter();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          db.showFilters = false;
          rerenderViewer();
        }
      };
      body.querySelector('#btnDbFilterAdd').onclick = addFilter;
      const clearBtn = body.querySelector('#btnDbFilterClear');
      if (clearBtn) clearBtn.onclick = () => applyFilters(tab, []);
    }

    // ---- Row form ----
    const formEl = body.querySelector('.db-row-form');
    if (formEl && db.rowForm) {
      formEl.querySelector('#btnDbRowFormClose').onclick = () => closeRowForm(tab);
      formEl.querySelector('#btnDbRowFormCancel').onclick = () => closeRowForm(tab);
      const submitBtn = formEl.querySelector('#btnDbRowFormSubmit');
      if (submitBtn) submitBtn.onclick = () => submitRowForm(tab);
      const switchEditBtn = formEl.querySelector('#btnDbRowFormSwitchEdit');
      if (switchEditBtn) switchEditBtn.onclick = () => openRowForm(tab, 'edit', db.rowForm.rowIndex);
      formEl.oninput = (e) => {
        const el = e.target.closest('[data-field-input]');
        if (!el || !db.rowForm) return;
        const f = db.rowForm.fields[el.dataset.fieldInput];
        if (!f) return;
        f.value = el.value;
        f.mode = 'value';
        const wrap = el.closest('.db-field');
        if (wrap && db.rowForm.mode === 'edit') wrap.classList.toggle('is-changed', isRowFieldChanged(f));
        if (db.rowForm.mode === 'edit') {
          const n = Object.values(db.rowForm.fields).filter((x) => !x.locked && isRowFieldChanged(x)).length;
          const submit = formEl.querySelector('#btnDbRowFormSubmit');
          if (submit && !db.rowForm.saving) submit.textContent = `Save${n ? ` (${n})` : ''}`;
        }
      };
      formEl.onclick = (e) => {
        const modeBtn = e.target.closest('[data-field-mode]');
        if (!modeBtn || !db.rowForm) return;
        const name = modeBtn.dataset.fieldMode;
        const f = db.rowForm.fields[name];
        if (!f) return;
        f.mode = f.mode === modeBtn.dataset.mode ? 'value' : modeBtn.dataset.mode;
        rerenderViewer();
        if (f.mode === 'value') focusRowFormField(body, name);
      };
      if (!formEl.contains(document.activeElement) && !db.rowForm.saving && !db.rowForm.focused) {
        db.rowForm.focused = true;
        focusRowFormField(body, null);
      }
    }

    // Native dblclick is unreliable here: the first click re-renders the grid, so the second click lands on a
    // fresh element and the browser resets its click count. Detect double clicks by target + timing instead.
    body.ondblclick = null;
    const isDoubleClick = (key) => {
      const now = Date.now();
      const prev = db.lastClick;
      db.lastClick = { key, t: now };
      if (prev && prev.key === key && now - prev.t < 450) {
        db.lastClick = null;
        return true;
      }
      return false;
    };

    body.onclick = (e) => {
      if (e.target.closest('.db-row-form') || e.target.closest('.db-filter-bar') || e.target.closest('.db-confirm-bar')) {
        const rm = e.target.closest('[data-filter-remove]');
        if (rm) {
          const idx = Number(rm.dataset.filterRemove);
          applyFilters(
            tab,
            activeFilters.filter((_, i) => i !== idx),
          );
        }
        return;
      }
      const sortBtn = e.target.closest('[data-db-sort]');
      if (sortBtn) {
        const col = sortBtn.dataset.dbSort;
        if (db.orderBy === col) {
          db.orderDir = db.orderDir === 'ASC' ? 'DESC' : 'ASC';
        } else {
          db.orderBy = col;
          db.orderDir = 'ASC';
        }
        db.offset = 0;
        onSessionChange?.();
        loadTableTabData(tab);
        return;
      }
      if (
        handleGridRowSelection(e, db, res.rows, {
          onRowDoubleClick:
            canRowOps && !isRedis
              ? (ri) => {
                  db.selectedRows = new Set([ri]);
                  db.rowAnchor = ri;
                  openRowForm(tab, 'edit', ri);
                }
              : null,
        })
      ) {
        return;
      }
      if (e.target.closest('#btnDbInspectRow')) {
        if (db.selectedCell) openRowForm(tab, canRowOps && !isRedis ? 'edit' : 'inspect', db.selectedCell.row);
        return;
      }
      const fkJump = e.target.closest('[data-db-fk-jump]');
      if (fkJump) {
        const [refSchema, refTable, refCol, val] = fkJump.dataset.dbFkJump.split('|');
        const conn = findConnection(db.connId) || db.connSnapshot;
        if (conn && refTable) {
          openTablePreview(conn, {
            ...(db.database ? { database: db.database } : {}),
            schema: refSchema || db.schema || 'public',
            name: refTable,
            ...(refCol ? { filters: [{ column: refCol, op: '=', value: val }] } : {}),
          });
        }
        return;
      }
      if (e.target.closest('#btnDbEditCell')) {
        if (db.selectedCell && canEdit) {
          startEditingCell(db.selectedCell.row, db.selectedCell.col);
        }
        return;
      }
      if (e.target.closest('#btnDbFilterByCell') && db.selectedCell && res.rows[db.selectedCell.row]) {
        const colName = res.columns[db.selectedCell.col];
        const raw = res.rows[db.selectedCell.row][db.selectedCell.col];
        const isNull = raw === null || raw === undefined;
        db.showFilters = true;
        applyFilters(tab, [
          ...activeFilters,
          { column: colName, op: isNull ? 'is_null' : '=', value: isNull ? null : String(raw) },
        ]);
        return;
      }
      if (e.target.closest('#btnDbSaveCell')) {
        stageCellEdit(tab);
        return;
      }
      if (e.target.closest('#btnDbCancelEdit')) {
        db.editingCell = null;
        rerenderViewer();
        return;
      }
      if (e.target.closest('#btnDbToggleNull')) {
        if (db.editingCell) {
          db.editingCell.isNull = !db.editingCell.isNull;
          rerenderViewer();
          const inp = body.querySelector('#dbInlineCellInput') || body.querySelector('#dbInspectorEditInput');
          if (inp) {
            inp.focus();
            if (!db.editingCell.isNull) inp.select();
          }
        }
        return;
      }
      if (e.target.closest('#btnDbCloseInspector')) {
        db.selectedCell = null;
        db.editingCell = null;
        rerenderViewer();
        return;
      }
      if (e.target.closest('#btnDbCopyCell') && db.selectedCell && res.rows[db.selectedCell.row]) {
        const raw = res.rows[db.selectedCell.row][db.selectedCell.col];
        const text = raw === null || raw === undefined ? 'NULL' : String(raw);
        navigator.clipboard?.writeText(text).then(
          () => showToast('Copied cell value'),
          () => showToast(text.slice(0, 60)),
        );
        return;
      }
      const cell = e.target.closest('td[data-cell-r]');
      if (cell) {
        const ri = Number(cell.dataset.cellR);
        const ci = Number(cell.dataset.cellC);
        if (db.editingCell && (db.editingCell.row !== ri || db.editingCell.col !== ci)) {
          db.editingCell = null;
        }
        if (db.editingCell) return; // clicking inside the cell being edited
        if (isDoubleClick(`c:${ri}:${ci}`)) {
          if (canEdit) startEditingCell(ri, ci);
          return;
        }
        db.selectedCell = { row: ri, col: ci };
        db.selectedRows.clear();
        db.rowAnchor = ri;
        rerenderViewer();
        return;
      }
    };

    const inlineInp = body.querySelector('#dbInlineCellInput');
    const inspectorInp = body.querySelector('#dbInspectorEditInput');

    if (inlineInp) {
      inlineInp.oninput = () => {
        if (db.editingCell) {
          db.editingCell.value = inlineInp.value;
          db.editingCell.isNull = false;
          if (inspectorInp) inspectorInp.value = inlineInp.value;
        }
      };
      inlineInp.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          stageCellEdit(tab);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          db.editingCell = null;
          rerenderViewer();
        }
      };
    }

    if (inspectorInp) {
      inspectorInp.oninput = () => {
        if (db.editingCell) {
          db.editingCell.value = inspectorInp.value;
          db.editingCell.isNull = false;
          if (inlineInp) inlineInp.value = inspectorInp.value;
        }
      };
      inspectorInp.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          stageCellEdit(tab);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          db.editingCell = null;
          rerenderViewer();
        }
      };
    }

    body.onkeydown = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === 's' || e.key === 'S') && pend.size) {
        e.preventDefault();
        e.stopPropagation();
        if (db.editingCell) stageCellEdit(tab);
        commitPending(tab);
        return;
      }
      if (e.target.closest?.('.db-row-form')) {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          submitRowForm(tab);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeRowForm(tab);
        }
        return;
      }
      if (e.target.closest?.('.db-confirm-bar') && e.key === 'Escape') {
        e.preventDefault();
        db.confirmDelete = null;
        rerenderViewer();
        return;
      }
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') {
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && canRowOps && db.selectedRows.size && !db.confirmDelete) {
        e.preventDefault();
        requestDeleteRows(tab);
        return;
      }
      if (e.key === 'Escape' && (db.selectedRows.size || db.selectedCell)) {
        e.preventDefault();
        db.selectedRows.clear();
        db.selectedCell = null;
        rerenderViewer();
        return;
      }
      if ((e.key === 'Enter' || e.key === 'F2') && db.selectedCell && !db.editingCell && canEdit) {
        e.preventDefault();
        startEditingCell(db.selectedCell.row, db.selectedCell.col);
      }
    };

    if (db.editingCell) {
      const activeInp = inlineInp || inspectorInp;
      if (activeInp && document.activeElement !== inlineInp && document.activeElement !== inspectorInp) {
        activeInp.focus();
        if (!db.editingCell.isNull) activeInp.select();
      }
    }
  }

  // ---- Redis CLI / Workbench Renderer ----
  function renderRedisCliResultHtml(res) {
    if (!res) {
      return '<div class="sidebar-empty">Run a Redis command to inspect the response here.</div>';
    }
    const raw = res.rawResult;
    if (res.command === 'INFO' && typeof raw === 'string') {
      const sections = parseRedisInfo(raw);
      if (sections.length) {
        return `
          <div class="db-redis-info-wrap scroller">
            ${sections
              .map(
                (sec) => `
              <div class="db-redis-info-sec">
                <div class="db-redis-info-title">${esc(sec.section)}</div>
                <table class="db-grid db-redis-info-table">
                  <tbody>
                    ${sec.entries
                      .map(
                        ([k, v]) => `
                      <tr>
                        <td class="db-cell db-redis-info-k">${esc(k)}</td>
                        <td class="db-cell db-redis-info-v">${esc(v)}</td>
                      </tr>`,
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>`,
              )
              .join('')}
          </div>`;
      }
    }
    if (res.command === 'SCAN' && Array.isArray(raw) && raw.length === 2 && Array.isArray(raw[1])) {
      const nextCursor = String(raw[0] ?? '0');
      const keys = raw[1];
      return `
        <div class="db-redis-scan-wrap scroller">
          <div class="db-redis-scan-head">
            <span class="db-redis-pill">Next cursor: <strong>${esc(nextCursor)}</strong></span>
            <span class="db-redis-pill">Matched: <strong>${keys.length} key${keys.length === 1 ? '' : 's'}</strong></span>
            ${
              nextCursor !== '0'
                ? `<button type="button" class="btn-sm secondary" data-redis-next-scan="${esc(nextCursor)}">Scan Next (${esc(nextCursor)})</button>`
                : ''
            }
          </div>
          ${
            keys.length
              ? `<div class="db-redis-scan-list">
                  ${keys
                    .map(
                      (k) => `<button type="button" class="db-redis-scan-item" data-redis-cli-open-key="${esc(k)}" title="Open key ${esc(k)} in inspector">${DB_ICONS.key}<span>${esc(k)}</span></button>`,
                    )
                    .join('')}
                </div>`
              : '<div class="sidebar-empty">No keys returned in this SCAN batch.</div>'
          }
        </div>`;
    }
    if (raw === null) {
      return '<div class="db-redis-cli-scalar scroller"><span class="db-redis-cli-nil">(nil)</span></div>';
    }
    if (typeof raw === 'number') {
      return `<div class="db-redis-cli-scalar scroller"><span class="db-redis-cli-tag">(integer)</span> <code>${esc(String(raw))}</code></div>`;
    }
    if (typeof raw === 'string') {
      const j = tryPrettyJson(raw);
      if (j.ok) {
        return `<pre class="db-redis-code scroller">${highlightJsonHtml(j.formatted)}</pre>`;
      }
      if (raw === 'OK' || raw === 'PONG') {
        return `<div class="db-redis-cli-scalar scroller"><span class="db-redis-cli-ok">${esc(raw)}</span></div>`;
      }
      return `<pre class="db-redis-code is-plain scroller">${esc(raw)}</pre>`;
    }
    return renderGridHtml({
      columns: res.columns || [],
      rows: res.rows || [],
      rowOffset: 0,
      sortable: false,
      canEdit: false,
    });
  }

  function renderRedisCliTabBody(tab, body, q) {
    const res = q.result;
    if (!Array.isArray(q.history)) q.history = [];
    const statusText = q.running
      ? 'Running command...'
      : q.error
        ? ''
        : res
          ? `${res.command || 'CMD'} · ${res.durationMs ?? 0} ms${Array.isArray(res.rawResult) ? ` · ${res.rawResult.length} item(s)` : ''}`
          : 'Enter a Redis command (e.g. GET key, HGETALL key, SCAN 0 COUNT 50, INFO) · ⌘/Ctrl+Enter to run.';

    body.innerHTML = `
      <div class="db-toolbar">
        <div class="db-toolbar-group">
          <button type="button" class="btn-sm primary db-run-btn" id="btnDbRunSql" title="Run Command (⌘/Ctrl+Enter)" ${q.running ? 'disabled' : ''}>${codicon('play')}<span>${q.running ? 'Running…' : 'Run'}</span></button>
          <select id="selDbQueryLimit" class="db-select" aria-label="Max returned items" title="Max returned items">
            ${[100, 250, 500].map((n) => `<option value="${n}" ${q.limit === n ? 'selected' : ''}>Max ${n}</option>`).join('')}
          </select>
          <div class="db-actionbar">${actionBtn({ id: 'btnDbClearSql', icon: 'clear', title: 'Clear Command and Output' })}</div>
        </div>
        <div class="db-redis-cli-presets">
          ${['PING', 'DBSIZE', 'INFO', 'SCAN 0 COUNT 50']
            .map((cmd) => `<button type="button" class="db-redis-preset" data-redis-preset="${esc(cmd)}" title="Run ${esc(cmd)}">${esc(cmd)}</button>`)
            .join('')}
        </div>
        <div class="db-toolbar-spacer"></div>
        <div class="db-actionbar" role="toolbar" aria-label="Result actions">
          ${res?.rows?.length ? actionBtn({ id: 'btnDbQueryExport', icon: 'export', title: 'Export…' }) : ''}
        </div>
      </div>

      ${renderConfirmRunHtml(q)}
      <div class="db-sql-editor-wrap db-redis-cli-prompt-wrap">
        <span class="db-redis-cli-prompt" aria-hidden="true">redis&gt;</span>
        <textarea id="dbSqlInput" class="db-sql-input db-redis-cli-input" rows="2" placeholder="GET user:100 · HGETALL session:abc · SCAN 0 MATCH * COUNT 50 · INFO" spellcheck="false" aria-label="Redis command input">${esc(q.sql || '')}</textarea>
      </div>

      <div class="db-query-status ${q.error ? 'is-error' : ''}" role="${q.error ? 'alert' : 'status'}">
        ${q.error ? esc(q.error) : esc(statusText)}
      </div>

      <div class="db-query-result-pane">
        ${renderRedisCliResultHtml(res)}
      </div>
    `;

    const cliConfirm = body.querySelector('#btnDbConfirmRun');
    if (cliConfirm) {
      cliConfirm.onclick = () => {
        const c = q.confirmRun;
        q.confirmRun = null;
        if (c) runConfirmed(tab, c);
      };
    }
    const cliCancel = body.querySelector('#btnDbCancelRun');
    if (cliCancel) {
      cliCancel.onclick = () => {
        q.confirmRun = null;
        rerenderViewer();
      };
    }
    const inputEl = body.querySelector('#dbSqlInput');
    const execCmd = () => {
      if (inputEl) q.sql = inputEl.value;
      const trimmed = (q.sql || '').trim();
      if (trimmed && q.history[0] !== trimmed) {
        q.history.unshift(trimmed);
        if (q.history.length > 50) q.history.pop();
      }
      q.historyIdx = -1;
      runQueryTab(tab);
    };

    if (inputEl) {
      inputEl.oninput = () => {
        q.sql = inputEl.value;
        onSessionChange?.();
      };
      inputEl.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          execCmd();
        } else if (e.key === 'ArrowUp' && !inputEl.value.includes('\n') && q.history.length) {
          e.preventDefault();
          q.historyIdx = Math.min(q.history.length - 1, (q.historyIdx ?? -1) + 1);
          q.sql = q.history[q.historyIdx] || '';
          inputEl.value = q.sql;
        } else if (e.key === 'ArrowDown' && !inputEl.value.includes('\n') && (q.historyIdx ?? -1) >= 0) {
          e.preventDefault();
          q.historyIdx -= 1;
          q.sql = q.historyIdx >= 0 ? q.history[q.historyIdx] : '';
          inputEl.value = q.sql;
        }
      };
    }

    body.querySelector('#btnDbRunSql')?.addEventListener('click', execCmd);
    body.querySelector('#selDbQueryLimit')?.addEventListener('change', (e) => {
      q.limit = Number(e.target.value) || 100;
      onSessionChange?.();
    });
    body.querySelector('#btnDbClearSql')?.addEventListener('click', () => {
      q.sql = '';
      q.result = null;
      q.error = null;
      onSessionChange?.();
      rerenderViewer();
    });
    const qExp = body.querySelector('#btnDbQueryExport');
    if (qExp && res) qExp.onclick = () => openExportMenu(qExp, res.columns, res.rows, 'redis-output');

    body.querySelectorAll('[data-redis-preset]').forEach((btn) => {
      btn.onclick = () => {
        q.sql = btn.dataset.redisPreset;
        onSessionChange?.();
        execCmd();
      };
    });
    body.querySelector('[data-redis-next-scan]')?.addEventListener('click', (e) => {
      const cursor = e.currentTarget.dataset.redisNextScan;
      q.sql = `SCAN ${cursor} COUNT 50`;
      onSessionChange?.();
      execCmd();
    });
    body.querySelectorAll('[data-redis-cli-open-key]').forEach((btn) => {
      btn.onclick = () => {
        const conn = findConnection(q.connId);
        if (conn) {
          openTablePreview(conn, { schema: `db${conn.database || '0'}`, name: btn.dataset.redisCliOpenKey });
        }
      };
    });
  }

  // ---- Redis Live Command Monitor (MONITOR) ----
  const REDIS_KEY_CMDS = new Set([
    'GET', 'SET', 'SETEX', 'PSETEX', 'SETNX', 'MGET', 'DEL', 'UNLINK', 'EXISTS', 'EXPIRE', 'PEXPIRE',
    'PERSIST', 'TTL', 'PTTL', 'TYPE', 'RENAME', 'RENAMENX', 'INCR', 'DECR', 'INCRBY', 'APPEND',
    'HGET', 'HSET', 'HMGET', 'HMSET', 'HGETALL', 'HDEL', 'HEXISTS', 'HLEN', 'HINCRBY',
    'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'LRANGE', 'LLEN', 'LSET', 'LREM',
    'SADD', 'SREM', 'SMEMBERS', 'SCARD', 'SISMEMBER',
    'ZADD', 'ZREM', 'ZRANGE', 'ZREVRANGE', 'ZSCORE', 'ZCARD',
    'XADD', 'XRANGE', 'XLEN',
  ]);
  const REDIS_WRITE_CMDS = new Set([
    'SET', 'SETEX', 'PSETEX', 'SETNX', 'MSET', 'DEL', 'UNLINK', 'EXPIRE', 'PEXPIRE', 'PERSIST',
    'RENAME', 'RENAMENX', 'INCR', 'DECR', 'INCRBY', 'APPEND',
    'HSET', 'HMSET', 'HDEL', 'HINCRBY', 'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'LSET', 'LREM',
    'SADD', 'SREM', 'ZADD', 'ZREM', 'ZINCRBY', 'XADD', 'FLUSHDB', 'FLUSHALL',
  ]);

  function filterMonitorEvents(m) {
    const dbF = m.dbFilter || 'all';
    const q = (m.textFilter || '').trim().toLowerCase();
    return (m.events || []).filter((ev) => {
      if (dbF !== 'all' && String(ev.db) !== String(dbF)) return false;
      if (!q) return true;
      return (
        String(ev.cmd || '').toLowerCase().includes(q) ||
        String(ev.client || '').toLowerCase().includes(q) ||
        String(ev.raw || '').toLowerCase().includes(q) ||
        (ev.args || []).some((a) => String(a).toLowerCase().includes(q))
      );
    });
  }

  function renderMonitorRowsHtml(m) {
    const list = filterMonitorEvents(m);
    if (!list.length) {
      return `<tr><td colspan="5" class="db-mon-empty">${
        m.events.length
          ? 'No captured commands match current filters.'
          : m.status === 'running'
            ? 'Listening for Redis commands… Trigger an action in your app (e.g. OTP / login) to see commands in real time.'
            : 'Click Start Monitor to stream live Redis commands.'
      }</td></tr>`;
    }
    return list
      .map((ev) => {
        const isWrite = REDIS_WRITE_CMDS.has(ev.cmd);
        const sel = m.selectedSeq === ev.seq ? 'is-row-selected' : '';
        const hasKeyArg = REDIS_KEY_CMDS.has(ev.cmd) && ev.args?.length > 0;
        const argsHtml = (ev.args || [])
          .map((arg, idx) => {
            const s = String(arg);
            if (idx === 0 && hasKeyArg) {
              return `<button type="button" class="db-mon-key-btn" data-mon-open-key="${esc(s)}" data-mon-db="${esc(ev.db)}" title="Inspect key ${esc(s)} in db${esc(ev.db)}">${esc(s)}</button>`;
            }
            return `<span class="db-mon-arg">${esc(s)}</span>`;
          })
          .join(' ');
        return `
          <tr class="${sel}" data-mon-seq="${ev.seq}">
            <td class="db-cell db-mon-time">${esc(ev.timeStr || '')}</td>
            <td class="db-cell db-mon-db"><span class="db-mon-db-pill">db${esc(ev.db || '?')}</span></td>
            <td class="db-cell"><span class="db-mon-cmd ${isWrite ? 'is-write' : 'is-read'}">${esc(ev.cmd || '')}</span></td>
            <td class="db-cell db-mon-args">${argsHtml || '<span class="db-null">—</span>'}</td>
            <td class="db-cell db-mon-client">${esc(ev.client || '')}</td>
          </tr>`;
      })
      .join('');
  }

  function monMetaText(m) {
    const shown = filterMonitorEvents(m).length;
    const base = shown === m.events.length ? `${m.events.length} cmd(s)` : `${shown} / ${m.events.length} cmd(s)`;
    const fresh = m.paused && m.frozenSeq != null ? m.events.filter((e) => e.seq > m.frozenSeq).length : 0;
    return fresh ? `${base} · ${fresh} new while paused` : base;
  }

  // Pausing freezes the list (events are still captured); resuming or filtering redraws it.
  function setMonitorPaused(m, paused) {
    m.paused = paused;
    m.frozenSeq = paused ? (m.events.at(-1)?.seq ?? m.cursor) : null;
  }

  function patchRedisMonitorDom(tab, { force = false } = {}) {
    const q = tab?.dbQuery;
    const m = q?.monitor;
    if (!m) return;
    const root = document.querySelector(`[data-db-monitor-tab="${CSS.escape(tab.key)}"]`);
    if (!root) return;
    // Don't replace rows under the pointer: a click needs the same row on press and release.
    const holdRows = !force && (m.paused || Date.now() < (m._pressUntil || 0));
    const tbody = root.querySelector('#dbMonitorRows');
    if (tbody && !holdRows) tbody.innerHTML = renderMonitorRowsHtml(m);
    if (force && m.paused) m.frozenSeq = m.events.at(-1)?.seq ?? m.cursor;
    const meta = root.querySelector('#dbMonitorMeta');
    if (meta) meta.textContent = monMetaText(m);
    const wrap = root.querySelector('.db-grid-wrap');
    if (wrap && !holdRows && !m.paused) {
      wrap.scrollTop = wrap.scrollHeight;
    }
  }

  function renderRedisMonitorTabBody(tab, body, q) {
    const m = ensureMonitorState(q);
    const isRunning = m.status === 'running';
    const isStarting = m.status === 'starting';
    const filtered = filterMonitorEvents(m);
    const dbSet = new Set(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
    for (const ev of m.events) {
      if (ev.db !== '') dbSet.add(String(ev.db));
    }
    const dbOptions = [...dbSet].sort((a, b) => Number(a) - Number(b));
    const selEv = m.selectedEv || null;

    body.innerHTML = `
      <div class="db-mon-shell" data-db-monitor-tab="${esc(tab.key)}">
        <div class="db-toolbar">
          <div class="db-toolbar-group">
            ${
              isRunning || isStarting
                ? `<button type="button" class="btn-sm primary db-run-btn db-mon-stop-btn" id="btnDbMonStop">${codicon('stop')}<span>${isStarting ? 'Starting…' : 'Stop'}</span></button>`
                : `<button type="button" class="btn-sm primary db-run-btn" id="btnDbMonStart">${codicon('play')}<span>Start Monitor</span></button>`
            }
            <span class="db-mon-status ${isRunning ? 'is-live' : ''}">
              <span class="db-dot ${isRunning ? 'connected' : m.error ? 'error' : 'idle'}"></span>
              <span>${isRunning ? 'Streaming' : isStarting ? 'Connecting…' : 'Stopped'}</span>
            </span>
            <span class="db-page-meta" id="dbMonitorMeta">${monMetaText(m)}</span>
          </div>
          <div class="db-toolbar-spacer"></div>
          <div class="db-mon-filters">
            <select id="selDbMonDb" class="db-select" aria-label="Filter by DB index">
              <option value="all" ${m.dbFilter === 'all' ? 'selected' : ''}>All DBs</option>
              ${dbOptions.map((d) => `<option value="${esc(d)}" ${m.dbFilter === d ? 'selected' : ''}>db${esc(d)}</option>`).join('')}
            </select>
            <input type="text" id="inpDbMonFilter" class="db-filter-input db-mon-filter" value="${esc(m.textFilter)}" placeholder="Filter key, command, client (e.g. mfa)..." spellcheck="false" autocomplete="off" aria-label="Filter monitor events" />
          </div>
          <div class="db-actionbar">
            <button type="button" class="btn-sm secondary ${m.paused ? 'active' : ''}" id="btnDbMonPause" title="Freeze the list; new commands are still captured">${m.paused ? 'Resume' : 'Pause'}</button>
            ${actionBtn({ id: 'btnDbMonClear', icon: 'clear', title: 'Clear captured events' })}
            ${m.events.length ? actionBtn({ id: 'btnDbMonExport', icon: 'export', title: 'Export captured events…' }) : ''}
          </div>
        </div>
        ${m.error ? `<div class="db-banner-error" role="alert">${esc(m.error)}</div>` : ''}
        <div class="notice-banner db-mon-notice">Redis <code>MONITOR</code> streams every command executed on this server across all DBs in real time. Stop when done.</div>
        <div class="db-grid-wrap scroller" tabindex="-1">
          <table class="db-grid db-mon-grid">
            <thead>
              <tr>
                <th><span class="db-th-text">Time</span></th>
                <th><span class="db-th-text">DB</span></th>
                <th><span class="db-th-text">Command</span></th>
                <th><span class="db-th-text">Arguments</span></th>
                <th><span class="db-th-text">Client</span></th>
              </tr>
            </thead>
            <tbody id="dbMonitorRows">${renderMonitorRowsHtml(m)}</tbody>
          </table>
        </div>
        ${
          selEv
            ? m.detailExpanded
              ? `<div class="db-cell-inspector is-expanded">
                <div class="db-inspector-head">
                  <span class="db-inspector-meta">db${esc(selEv.db)} · ${esc(selEv.timeStr)} · ${esc(selEv.client)}</span>
                  <span class="db-inspector-spacer"></span>
                  <button type="button" class="btn-sm secondary" id="btnDbMonCopy">Copy</button>
                  <button type="button" class="db-action" id="btnDbMonToggleFull" title="Collapse" aria-label="Collapse command detail">${codicon('chevron-down')}</button>
                  <button type="button" class="db-action" id="btnDbMonCloseSel" title="Close">${codicon('close')}</button>
                </div>
                <div class="db-mon-full scroller">
                  <div class="db-mon-full-row"><span class="db-mon-full-label">Command</span><code class="db-mon-full-val">${esc(selEv.cmd || '')}</code></div>
                  ${(selEv.args || []).map((a, i) => `<div class="db-mon-full-row"><span class="db-mon-full-label">Arg ${i + 1}</span><code class="db-mon-full-val">${esc(String(a))}</code></div>`).join('')}
                  <div class="db-mon-full-row"><span class="db-mon-full-label">Raw</span><code class="db-mon-full-val">${esc(selEv.raw)}</code></div>
                </div>
              </div>`
              : `<div class="db-cell-inspector">
                <span class="db-inspector-meta">db${esc(selEv.db)} · ${esc(selEv.timeStr)} · ${esc(selEv.client)}</span>
                <code class="db-inspector-val">${esc(selEv.raw)}</code>
                <button type="button" class="btn-sm secondary" id="btnDbMonCopy">Copy</button>
                <button type="button" class="db-action" id="btnDbMonToggleFull" title="View full command" aria-label="View full command">${codicon('chevron-up')}</button>
                <button type="button" class="db-action" id="btnDbMonCloseSel" title="Close">${codicon('close')}</button>
              </div>`
            : ''
        }
      </div>
    `;

    const wrap = body.querySelector('.db-grid-wrap');
    // Paused: keep the reading position across redraws instead of jumping to the bottom/top
    if (wrap) wrap.scrollTop = m.paused ? m.scrollTop || 0 : wrap.scrollHeight;
    const rememberScroll = () => {
      const w = body.querySelector('.db-grid-wrap');
      if (w) m.scrollTop = w.scrollTop;
    };
    wrap?.addEventListener('pointerdown', () => {
      m._pressUntil = Date.now() + 1500;
    });

    body.querySelector('#btnDbMonStart')?.addEventListener('click', () => startRedisMonitorTab(tab));
    body.querySelector('#btnDbMonStop')?.addEventListener('click', () => stopRedisMonitorTab(tab));
    body.querySelector('#btnDbMonPause')?.addEventListener('click', () => {
      rememberScroll();
      setMonitorPaused(m, !m.paused);
      rerenderViewer();
    });
    body.querySelector('#btnDbMonClear')?.addEventListener('click', () => {
      m.events = [];
      m.selectedSeq = null;
      m.selectedEv = null;
      if (m.paused) m.frozenSeq = m.cursor;
      rerenderViewer();
      rerenderStatus?.();
    });
    const expBtn = body.querySelector('#btnDbMonExport');
    if (expBtn) {
      expBtn.onclick = () =>
        openExportMenu(
          expBtn,
          ['time', 'db', 'command', 'args', 'client', 'raw'],
          filtered.map((e) => [e.timeStr, `db${e.db}`, e.cmd, (e.args || []).join(' '), e.client, e.raw]),
          'redis-monitor',
        );
    }
    const dbSel = body.querySelector('#selDbMonDb');
    if (dbSel) {
      dbSel.onchange = () => {
        m.dbFilter = dbSel.value;
        patchRedisMonitorDom(tab, { force: true });
      };
    }
    const fInp = body.querySelector('#inpDbMonFilter');
    if (fInp) {
      fInp.oninput = () => {
        m.textFilter = fInp.value;
        patchRedisMonitorDom(tab, { force: true });
      };
    }
    body.querySelector('#btnDbMonCopy')?.addEventListener('click', () => {
      if (selEv) copyText(selEv.raw, 'Copied command');
    });
    body.querySelector('#btnDbMonToggleFull')?.addEventListener('click', () => {
      rememberScroll();
      m.detailExpanded = !m.detailExpanded;
      rerenderViewer();
    });
    body.querySelector('#btnDbMonCloseSel')?.addEventListener('click', () => {
      rememberScroll();
      m.selectedSeq = null;
      m.selectedEv = null;
      rerenderViewer();
    });

    body.oncontextmenu = null;
    body.onkeydown = null;
    body.onclick = (e) => {
      const keyBtn = e.target.closest('[data-mon-open-key]');
      if (keyBtn) {
        const keyName = keyBtn.dataset.monOpenKey;
        const evDb = keyBtn.dataset.monDb;
        const conn = findConnection(q.connId);
        if (conn) {
          if (evDb && String(conn.database || '0') !== String(evDb)) {
            showToast(`Key "${keyName}" was logged on db${evDb} (current connection uses db${conn.database || '0'}).`);
          } else {
            openTablePreview(conn, { schema: `db${conn.database || '0'}`, name: keyName });
          }
        }
        return;
      }
      const row = e.target.closest('tr[data-mon-seq]');
      if (row) {
        const seq = Number(row.dataset.monSeq);
        rememberScroll();
        if (m.selectedSeq === seq) {
          m.selectedSeq = null;
          m.selectedEv = null;
        } else {
          // Keep our own copy: the live buffer drops old events, which used to close the detail
          const ev = m.events.find((x) => x.seq === seq) || (m.selectedEv?.seq === seq ? m.selectedEv : null);
          if (!ev) return;
          m.selectedSeq = seq;
          m.selectedEv = ev;
          if (!m.paused) setMonitorPaused(m, true);
        }
        rerenderViewer();
      }
    };
  }

  // ---- Main Viewer: SQL Query Runner Tab ----
  function renderDbQueryTabBody(tab, body) {
    body.classList.add('db-mode');
    const q = tab.dbQuery;
    if (!q) return;
    if (q.mode === 'monitor') {
      renderRedisMonitorTabBody(tab, body, q);
      return;
    }
    if (q.mode === 'info') {
      renderRedisInfoTabBody(tab, body, q);
      return;
    }
    if (q.mode === 'erd') {
      renderErdTabBody(tab, body, q);
      return;
    }
    if (q.driver === 'redis') {
      renderRedisCliTabBody(tab, body, q);
      return;
    }
    if (q.driver === 'mongodb') {
      mongoView.renderShellTab(tab, body);
      return;
    }
    const res = q.result;
    if (!(q.selectedRows instanceof Set)) q.selectedRows = new Set();

    const editTarget = res?.columns?.length ? detectSingleTableSelect(q.resultSql, q.driver) : null;
    const qEdit = editTarget && q.edit && q.edit.table === editTarget.table ? q.edit : null;
    const conn = findConnection(q.connId);
    const canEditResult = Boolean(qEdit?.pkOk) && !conn?.readOnly;
    const qSchemaCols = qEdit?.columns || [];
    const qClipped = clippedKeySet(res);
    const rowSelectable = canEditResult && Boolean(res?.rows?.length);
    const targetRows = rowSelectable ? rowsTargetedForDelete(q) : [];
    const deleteDisabledReason = qEdit?.reason || (conn?.readOnly ? 'Read-only connection' : 'Primary key required to delete');
    const readOnlyHtml = editTarget
      ? `${
          qEdit && !qEdit.loading && qEdit.reason
            ? `<span class="db-inspector-readonly" title="${esc(qEdit.reason)}">Read-only · ${esc(qEdit.reason)}</span>`
            : qEdit?.loading
              ? '<span class="db-inspector-readonly">Checking primary key…</span>'
              : ''
        }<button type="button" class="btn-sm secondary" id="btnDbEditInTable" title="Open ${esc(editTarget.table)} in the table editor">Edit in table</button>`
      : `<span class="db-inspector-readonly" title="Only plain SELECT … FROM one table (no JOIN/GROUP BY) can be edited. Open a table from the sidebar, or run UPDATE/INSERT/DELETE here.">Read-only (query result)</span>`;

    const resultCount = q.results?.length || 0;
    const statusText = q.running
      ? q.runScope === 'selection'
        ? 'Running selection…'
        : 'Running query…'
      : q.error
        ? ''
        : res
          ? `${res.explain ? 'EXPLAIN' : res.command || 'SQL'} · ${res.columns?.length ? `${res.rows.length} row(s)` : `${res.rowCount ?? 0} affected`} · ${res.durationMs ?? 0} ms${canEditResult ? ` · editable: double-click cell to edit, select row (#) to delete (${editTarget.table})` : ''}`
          : '⌘↵ runs the statement at the cursor (or the selection) · ⇧⌘↵ runs everything · ⇧⌥F formats';

    const prevGrid = body.querySelector('.db-grid-wrap');
    const gridHadFocus = Boolean(prevGrid && prevGrid.contains(document.activeElement));
    const edHeight = q.editorHeight || 170;
    const resultTabsHtml =
      resultCount > 1
        ? `<div class="db-result-tabs" role="tablist">${q.results
            .map(
              (r, i) =>
                `<button type="button" class="db-subtab ${i === q.activeResult ? 'is-active' : ''} ${r.error ? 'is-error' : ''}" data-db-result="${i}" title="${esc((r.statement || '').slice(0, 300))}">${r.error ? codicon('error') : ''}${i + 1}. ${esc(r.error ? 'Error' : r.columns?.length ? `${r.command || 'SELECT'} (${r.rows.length})` : `${r.command || 'SQL'} · ${r.rowCount ?? 0}`)}</button>`,
            )
            .join('')}</div>`
        : '';

    const pgDbList =
      q.driver === 'postgres'
        ? (() => {
            const cur = q.database || conn?.database || 'postgres';
            const names = (dbState.tablesByConn.get(q.connId)?.databases || []).map((d) => d.name);
            if (!names.includes(cur)) names.unshift(cur);
            return { cur, names };
          })()
        : null;

    // Same columns = same view (keeps the columns in view); another statement starts at the top
    body.dataset.scrollScope = `${tab.key}|sql|${q.activeResult || 0}|${(res?.columns || []).join('\u0001')}`;
    body.dataset.scrollPage = res?.statement || q.resultSql || '';
    body.innerHTML = `
      <div class="db-toolbar">
        <div class="db-toolbar-group">
          <button type="button" class="btn-sm primary db-run-btn" id="btnDbRunSql" title="Run statement at cursor / selection (⌘↵)" ${q.running ? 'disabled' : ''}>${codicon('play')}<span>${q.running ? 'Running…' : 'Run'}</span></button>
          <div class="db-actionbar">
            ${actionBtn({ id: 'btnDbRunAll', icon: 'run-all', title: 'Run All Statements (⇧⌘↵)', disabled: q.running })}
            ${actionBtn({ id: 'btnDbExplain', icon: 'debug-alt', title: 'Explain Plan (statement at cursor)', disabled: q.running })}
            ${actionBtn({ id: 'btnDbFormatSql', icon: 'wand', title: 'Format SQL (⇧⌥F)' })}
          </div>
          ${
            pgDbList
              ? `<select id="selDbQueryDb" class="db-select" aria-label="Target database" title="Target database">${pgDbList.names.map((n) => `<option value="${esc(n)}" ${n === pgDbList.cur ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`
              : ''
          }
          <select id="selDbQueryLimit" class="db-select" aria-label="Max returned rows" title="Max returned rows">
            ${[100, 250, 500, 1000].map((n) => `<option value="${n}" ${q.limit === n ? 'selected' : ''}>Max ${n} rows</option>`).join('')}
          </select>
          <div class="db-actionbar">
            ${actionBtn({ id: 'btnDbHistory', icon: 'history', title: 'History & Saved Queries', active: q.sidePanel === 'history' })}
            ${actionBtn({ id: 'btnDbSaveQuery', icon: 'star-empty', title: 'Save Query…' })}
            ${actionBtn({ id: 'btnDbClearSql', icon: 'clear', title: 'Clear Query and Results' })}
          </div>
        </div>
        <div class="db-toolbar-spacer"></div>
        <div class="db-actionbar" role="toolbar" aria-label="Result actions">
          ${conn?.readOnly ? `<span class="db-ro-badge" title="Read-only connection: only SELECT / SHOW / EXPLAIN run">${DB_ICONS.lock}</span>` : ''}
          ${conn?.envTag ? `<span class="host-meta-tag db-env-tag is-${esc(conn.envTag)}">${esc(ENV_TAG_LABEL[conn.envTag] || conn.envTag)}</span>` : ''}
          ${
            editTarget
              ? `<button type="button" class="btn-sm secondary db-btn-icon-text" id="btnDbEditInTableTop" title="Open ${esc(editTarget.table)} in the editable table view">${codicon('edit')}<span>Edit ${esc(editTarget.table)}</span></button>`
              : ''
          }
          ${
            editTarget && res?.rows?.length
              ? actionBtn({
                  id: 'btnDbQueryDeleteRows',
                  icon: 'trash',
                  title: canEditResult
                    ? targetRows.length
                      ? 'Delete Selected Rows (Delete)'
                      : 'Select a row (# or cell) to delete'
                    : deleteDisabledReason,
                  disabled: !(canEditResult && targetRows.length && !q.running && !q.confirmDelete?.busy),
                  badge: targetRows.length > 1 ? targetRows.length : '',
                })
              : ''
          }
          ${res?.rows?.length ? actionBtn({ id: 'btnDbQueryExport', icon: 'export', title: 'Export…' }) : ''}
        </div>
      </div>
      ${renderConfirmRunHtml(q)}
      <div class="db-query-layout ${q.sidePanel ? 'has-side' : ''}">
        <div class="db-query-main">
          <div class="db-sql-editor-wrap" style="height:${edHeight}px"><div class="db-sql-editor-slot" id="dbSqlEditorSlot"></div></div>
          <div class="db-sql-resizer" role="separator" aria-orientation="horizontal" aria-label="Resize editor" title="Drag to resize"></div>
          <div class="db-query-status ${q.error ? 'is-error' : ''}" role="${q.error ? 'alert' : 'status'}">
            ${q.error ? esc(q.error) : esc(statusText)}
          </div>
          ${resultTabsHtml}
          ${res?.truncatedReason ? `<div class="notice-banner">${esc(res.truncatedReason)}</div>` : ''}
          ${canEditResult ? renderConfirmDeleteBarHtml(qEdit.table, q.confirmDelete) : ''}
          <div class="db-query-result-pane">
            ${
              res
                ? renderGridHtml({
                    columns: res.columns || [],
                    rows: res.rows || [],
                    rowOffset: 0,
                    sortable: false,
                    selectedCell: q.selectedCell,
                    editingCell: canEditResult ? q.editingCell : null,
                    canEdit: canEditResult,
                    schemaColumns: qSchemaCols,
                    selectedRows: q.selectedRows,
                    rowSelectable,
                    clippedSet: qClipped,
                    readOnlyHtml,
                  })
                : q.results?.[q.activeResult]?.error
                  ? `<div class="sidebar-empty"><div class="db-err-text">${esc(q.results[q.activeResult].error)}</div><pre class="db-err-stmt">${esc(q.results[q.activeResult].statement || '')}</pre></div>`
                  : '<div class="sidebar-empty">Run a query to inspect results here.</div>'
            }
          </div>
        </div>
        ${q.sidePanel === 'history' ? renderHistoryPanelHtml(q) : ''}
      </div>
    `;

    const newGrid = body.querySelector('.db-grid-wrap');
    if (gridHadFocus && newGrid && !q.editingCell && !q.confirmDelete) {
      newGrid.focus({ preventScroll: true });
    }

    const doFormat = () => {
      try {
        const formatted = formatSql(q.sql || '');
        if (formatted) setQueryText(q, formatted);
        if (!q.__ed) rerenderViewer();
      } catch (err) {
        showToast(`Format failed: ${err.message}`, 'error');
      }
    };
    mountQueryEditor(tab, body.querySelector('#dbSqlEditorSlot'), {
      placeholder: 'SELECT * FROM your_table LIMIT 100;',
      onRun: () => runQueryTab(tab, { mode: 'statement' }),
      onRunAll: () => runQueryTab(tab, { mode: 'all' }),
      onFormat: doFormat,
    });
    wireEditorResizer(body, q);
    wireHistoryPanel(tab, body);

    body.querySelector('#btnDbRunSql').onclick = () => runQueryTab(tab, { mode: 'statement' });
    body.querySelector('#btnDbRunAll').onclick = () => runQueryTab(tab, { mode: 'all' });
    body.querySelector('#btnDbExplain').onclick = () => runQueryTab(tab, { mode: 'statement', explain: true });
    body.querySelector('#btnDbFormatSql').onclick = doFormat;
    body.querySelector('#btnDbHistory').onclick = () => toggleHistoryPanel(q);
    body.querySelector('#btnDbSaveQuery').onclick = () => {
      if (!String(q.sql || '').trim()) {
        showToast('Write a query first.', 'info');
        return;
      }
      toggleHistoryPanel(q, { save: true });
      body.querySelector('#inpHistSaveName')?.focus();
    };
    const confirmRunBtn = body.querySelector('#btnDbConfirmRun');
    if (confirmRunBtn) {
      confirmRunBtn.onclick = () => {
        const c = q.confirmRun;
        q.confirmRun = null;
        if (c) runConfirmed(tab, c);
      };
    }
    const cancelRunBtn = body.querySelector('#btnDbCancelRun');
    if (cancelRunBtn) {
      cancelRunBtn.onclick = () => {
        q.confirmRun = null;
        rerenderViewer();
      };
    }
    body.querySelectorAll('[data-db-result]').forEach((b) => {
      b.onclick = () => {
        const i = Number(b.dataset.dbResult);
        q.activeResult = i;
        const cur = q.results?.[i];
        q.result = cur && !cur.error ? cur : null;
        q.resultSql = cur?.statement || '';
        q.error = cur?.error ? `Statement ${i + 1}: ${cur.error}` : null;
        q.selectedCell = null;
        q.selectedRows = new Set();
        q.confirmDelete = null;
        q.rowAnchor = null;
        q.editingCell = null;
        q.edit = null;
        rerenderViewer();
        if (q.result) resolveQueryEditTarget(q);
      };
    });
    const pgDbSel = body.querySelector('#selDbQueryDb');
    if (pgDbSel) {
      pgDbSel.onchange = (e) => {
        q.database = e.target.value;
        q.edit = null;
        onSessionChange?.();
        const tState = dbState.tablesByConn.get(q.connId);
        if (tState?.databases?.some((d) => d.name === q.database && d.loaded === false)) {
          loadPgDbTables(q.connId, q.database);
        }
      };
    }
    body.querySelector('#selDbQueryLimit').onchange = (e) => {
      q.limit = Number(e.target.value) || 100;
      onSessionChange?.();
    };
    body.querySelector('#btnDbClearSql').onclick = () => {
      setQueryText(q, '');
      q.result = null;
      q.results = null;
      q.error = null;
      q.selectedCell = null;
      q.selectedRows = new Set();
      q.confirmDelete = null;
      q.rowAnchor = null;
      rerenderViewer();
    };

    const requestQueryDelete = () => {
      if (!canEditResult || !res?.rows?.length) return;
      requestRowsDelete({ holder: q, res, schemaCols: qSchemaCols });
    };
    const performQueryDelete = () => {
      if (!canEditResult || !qEdit) return;
      performRowsDelete({
        holder: q,
        connId: q.connId,
        database: qEdit.database || q.database || '',
        schema: qEdit.schema,
        table: qEdit.table,
        onSuccess: (pending) => {
          const removed = new Set(pending.rows);
          if (q.result?.rows) {
            q.result.rows = q.result.rows.filter((_, idx) => !removed.has(idx));
            if (typeof q.result.rowCount === 'number') q.result.rowCount = q.result.rows.length;
          }
          const cur = q.results?.[q.activeResult];
          if (cur && cur !== q.result && cur.rows) {
            cur.rows = cur.rows.filter((_, idx) => !removed.has(idx));
            if (typeof cur.rowCount === 'number') cur.rowCount = cur.rows.length;
          }
          q.selectedRows.clear();
          q.selectedCell = null;
          q.editingCell = null;
          q.rowAnchor = null;
          rerenderViewer();
        },
      });
    };

    const qDelBtn = body.querySelector('#btnDbQueryDeleteRows');
    if (qDelBtn) qDelBtn.onclick = requestQueryDelete;
    const confirmDelBtn = body.querySelector('#btnDbConfirmDelete');
    if (confirmDelBtn) {
      confirmDelBtn.onclick = performQueryDelete;
      if (!q.confirmDelete?.busy) confirmDelBtn.focus({ preventScroll: true });
    }
    const cancelDelBtn = body.querySelector('#btnDbCancelDelete');
    if (cancelDelBtn) {
      cancelDelBtn.onclick = () => {
        q.confirmDelete = null;
        rerenderViewer();
      };
    }

    const qExportBtn = body.querySelector('#btnDbQueryExport');
    if (qExportBtn && res) {
      qExportBtn.onclick = () =>
        openExportMenu(qExportBtn, res.columns, res.rows, editTarget?.table || 'query-result', {
          driver: q.driver,
          target: editTarget ? qualifiedName(q.driver, editTarget.schema, editTarget.table) : quoteSqlIdent(editTarget?.table || 'query_result', q.driver),
        });
    }

    body.oncontextmenu = (e) => {
      const cellEl = e.target.closest('td[data-cell-r]');
      const rowEl = e.target.closest('[data-row-select]');
      if ((!cellEl && !rowEl) || !res) return;
      e.preventDefault();
      const ri = Number(cellEl ? cellEl.dataset.cellR : rowEl.dataset.rowSelect);
      const ci = cellEl ? Number(cellEl.dataset.cellC) : null;
      if (cellEl) {
        if (!(q.selectedRows.has(ri) && q.selectedRows.size > 1)) q.selectedRows.clear();
        q.selectedCell = { row: ri, col: ci };
      } else if (!q.selectedRows.has(ri)) {
        q.selectedRows = new Set([ri]);
        q.selectedCell = null;
      }
      q.editingCell = null;
      rerenderViewer();
      const raw = ci !== null ? res.rows[ri]?.[ci] : undefined;
      const nDel = rowsTargetedForDelete(q).length;
      const items = [];
      if (ci !== null) {
        items.push(
          { label: 'Edit Cell', hint: 'Enter', disabled: !canEditResult, onClick: () => startQueryCellEdit(ri, ci) },
          { sep: true },
          { label: 'Copy Value', onClick: () => copyText(raw === null || raw === undefined ? 'NULL' : String(raw), 'Copied value') },
        );
      }
      items.push(
        { label: 'Copy Row as JSON', onClick: () => copyText(JSON.stringify(rowAsObject(res, ri), null, 2), 'Copied row as JSON') },
        { sep: true },
        {
          label: nDel > 1 ? `Delete ${nDel} Rows` : 'Delete Row',
          hint: 'Del',
          danger: true,
          disabled: !canEditResult,
          onClick: requestQueryDelete,
        },
      );
      openMenu({ clientX: e.clientX, clientY: e.clientY }, items);
    };

    const openEditTarget = () => {
      if (!editTarget) return;
      const conn = findConnection(q.connId);
      if (!conn) {
        showToast('Connection not found. Refresh the Database sidebar and try again.');
        return;
      }
      const schema = editTarget.schema || (conn.driver === 'sqlite' ? 'main' : conn.driver === 'mysql' ? conn.database || 'public' : 'public');
      openTablePreview(conn, { ...(conn.driver === 'postgres' && q.database ? { database: q.database } : {}), schema, name: editTarget.table });
    };
    const editTopBtn = body.querySelector('#btnDbEditInTableTop');
    if (editTopBtn) editTopBtn.onclick = openEditTarget;

    const saveQueryCell = () =>
      saveCellEdit({
        holder: q,
        res,
        schemaCols: qSchemaCols,
        connId: q.connId,
        database: qEdit?.database || q.database || '',
        schema: qEdit?.schema,
        table: qEdit?.table,
      });
    const focusQueryEditInput = () => {
      const inp = body.querySelector('#dbInlineCellInput') || body.querySelector('#dbInspectorEditInput');
      if (inp) {
        inp.focus();
        if (!q.editingCell?.isNull) inp.select();
      }
    };
    const startQueryCellEdit = (ri, ci) => {
      if (!canEditResult || !res?.rows?.[ri]) return;
      const colName = res.columns[ci];
      if (!qSchemaCols.some((c) => c.name === colName)) {
        showToast(`"${colName}" is not a column of ${qEdit.table} (computed/aliased), so it cannot be edited.`);
        return;
      }
      if (qClipped.has(`${ri}:${ci}`)) {
        showToast('This value is truncated/binary in the result — edit it with an UPDATE statement.');
        return;
      }
      const raw = res.rows[ri][ci];
      q.selectedCell = { row: ri, col: ci };
      q.editingCell = {
        row: ri,
        col: ci,
        value: raw === null || raw === undefined ? '' : String(raw),
        isNull: raw === null || raw === undefined,
        saving: false,
        error: null,
      };
      rerenderViewer();
      focusQueryEditInput();
    };

    body.onclick = (e) => {
      if (e.target.closest('#btnDbEditInTable')) {
        openEditTarget();
        return;
      }
      if (e.target.closest('#btnDbInspectRow')) {
        if (db.selectedCell) openRowForm(tab, canRowOps && !isRedis ? 'edit' : 'inspect', db.selectedCell.row);
        return;
      }
      const fkJump = e.target.closest('[data-db-fk-jump]');
      if (fkJump) {
        const [refSchema, refTable, refCol, val] = fkJump.dataset.dbFkJump.split('|');
        const conn = findConnection(db.connId) || db.connSnapshot;
        if (conn && refTable) {
          openTablePreview(conn, {
            ...(db.database ? { database: db.database } : {}),
            schema: refSchema || db.schema || 'public',
            name: refTable,
            ...(refCol ? { filters: [{ column: refCol, op: '=', value: val }] } : {}),
          });
        }
        return;
      }
      if (e.target.closest('#btnDbEditCell')) {
        if (q.selectedCell) startQueryCellEdit(q.selectedCell.row, q.selectedCell.col);
        return;
      }
      if (e.target.closest('#btnDbSaveCell')) {
        saveQueryCell();
        return;
      }
      if (e.target.closest('#btnDbCancelEdit')) {
        q.editingCell = null;
        rerenderViewer();
        return;
      }
      if (e.target.closest('#btnDbToggleNull')) {
        if (q.editingCell) {
          q.editingCell.isNull = !q.editingCell.isNull;
          rerenderViewer();
          focusQueryEditInput();
        }
        return;
      }
      if (rowSelectable && res?.rows && handleGridRowSelection(e, q, res.rows)) {
        return;
      }
      const cell = e.target.closest('td[data-cell-r]');
      if (cell) {
        const ri = Number(cell.dataset.cellR);
        const ci = Number(cell.dataset.cellC);
        if (q.editingCell && (q.editingCell.row !== ri || q.editingCell.col !== ci)) q.editingCell = null;
        if (q.editingCell) return;
        const now = Date.now();
        const key = `${ri}:${ci}`;
        const isDouble = q.lastClick && q.lastClick.key === key && now - q.lastClick.t < 450;
        q.lastClick = isDouble ? null : { key, t: now };
        if (isDouble && canEditResult) {
          startQueryCellEdit(ri, ci);
          return;
        }
        q.selectedRows.clear();
        q.selectedCell = { row: ri, col: ci };
        rerenderViewer();
        return;
      }
      if (e.target.closest('#btnDbCloseInspector')) {
        q.selectedCell = null;
        q.editingCell = null;
        rerenderViewer();
        return;
      }
      if (e.target.closest('#btnDbCopyCell') && q.selectedCell && res?.rows?.[q.selectedCell.row]) {
        const raw = res.rows[q.selectedCell.row][q.selectedCell.col];
        const text = raw === null || raw === undefined ? 'NULL' : String(raw);
        navigator.clipboard?.writeText(text).then(
          () => showToast('Copied cell value'),
          () => showToast(text.slice(0, 60)),
        );
      }
    };

    const qInline = body.querySelector('#dbInlineCellInput');
    const qInspector = body.querySelector('#dbInspectorEditInput');
    for (const inp of [qInline, qInspector]) {
      if (!inp) continue;
      const other = inp === qInline ? qInspector : qInline;
      inp.oninput = () => {
        if (!q.editingCell) return;
        q.editingCell.value = inp.value;
        q.editingCell.isNull = false;
        if (other) other.value = inp.value;
      };
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveQueryCell();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          q.editingCell = null;
          rerenderViewer();
        }
      };
    }
    body.onkeydown = (e) => {
      if (e.target.closest?.('.db-confirm-bar') && e.key === 'Escape') {
        e.preventDefault();
        q.confirmDelete = null;
        rerenderViewer();
      }
    };
    const resultPane = body.querySelector('.db-query-result-pane');
    if (resultPane) {
      resultPane.onkeydown = (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
        if ((e.key === 'Delete' || e.key === 'Backspace') && canEditResult && targetRows.length && !q.confirmDelete) {
          e.preventDefault();
          requestQueryDelete();
          return;
        }
        if (e.key === 'Escape' && (q.selectedRows.size || q.selectedCell)) {
          e.preventDefault();
          q.selectedRows.clear();
          q.selectedCell = null;
          rerenderViewer();
          return;
        }
        if ((e.key === 'Enter' || e.key === 'F2') && q.selectedCell && !q.editingCell && canEditResult) {
          e.preventDefault();
          startQueryCellEdit(q.selectedCell.row, q.selectedCell.col);
        }
      };
    }
    if (q.editingCell && canEditResult && document.activeElement !== qInline && document.activeElement !== qInspector) {
      focusQueryEditInput();
    }
  }

  return {
    getState: () => dbState,
    refresh: refreshConnections,
    loadTableTabData,
    onWorkspacesChanged: () => {
      dbState.tablesByConn.clear();
      dbState.expandedConns.clear();
      if (dbState.loaded) refreshConnections({ silent: true });
    },
    getSidebarHeaderActionsHtml,
    bindSidebarHeaderActions,
    renderDbSidebarBody,
    renderDbTableTabBody,
    renderDbQueryTabBody,
    disposeDbQueryTab,
    hasInlinePanel: () => Boolean(dbState.sidebarPanel),
    closeInlinePanel,
    hasPendingChanges: (tab) => Boolean(tab?.db?.pending?.size),
  };
}
