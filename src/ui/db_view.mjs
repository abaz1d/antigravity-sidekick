import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';

const DB_ICONS = {
  add: ci('add'),
  importIcon: ci('cloud-download'),
  table: ci('table'),
  view: ci('eye'),
  sql: ci('terminal'),
  edit: ci('edit'),
  trash: ci('trash'),
  play: ci('play'),
  copy: ci('copy'),
  filter: ci('filter'),
};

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
  return '5432';
}

function driverBadgeLabel(driver) {
  if (driver === 'mysql') return 'MySQL';
  if (driver === 'redis') return 'Redis';
  if (driver === 'sqlite') return 'SQLite';
  return 'PG';
}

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
  return names === 'field,value' || names === 'member,score';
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
}) {
  function openMenu(anchor, items) {
    if (typeof openContextMenu === 'function') {
      openContextMenu(anchor, items);
      return;
    }
    // Fallback (tests / hosts without a menu): run the first enabled item
    items.find((it) => !it.sep && !it.disabled)?.onClick?.();
  }

  function openExportMenu(anchor, columns, rows, baseName) {
    openMenu(anchor, [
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

  const dbState = {
    loaded: false,
    loading: false,
    error: null,
    connections: [],
    sqliteSupported: true,
    nodeVersion: '',

    expandedConns: new Set(),
    tablesByConn: new Map(), // connId -> { loading, error, tables: [], durationMs }
    tableFilterByConn: new Map(), // connId -> string
    selectedTableKey: null, // `${connId}:${schema}:${name}`

    // Inline sidebar panel: 'add' | 'edit' | 'import' | null
    sidebarPanel: null,
    formDraft: null,
    formError: null,
    formBusy: false,
    confirmDeleteId: null,

    importFormat: 'uri',
    importText: '',
    importError: null,
    importBusy: false,
  };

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

  async function loadTablesForConnection(connId, { force = false } = {}) {
    const cur = dbState.tablesByConn.get(connId);
    if (cur?.loading) return;
    if (cur?.tables && !force && !cur.error) return;
    dbState.tablesByConn.set(connId, {
      loading: true,
      error: null,
      tables: cur?.tables || [],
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
      });
      const conn = findConnection(connId);
      if (conn) conn.connected = true;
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
    dbState.sidebarPanel = 'add';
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
      hasPassword: false,
      clearPassword: false,
    };
    rerenderSidebar();
  }

  function openEditForm(conn) {
    dbState.confirmDeleteId = null;
    dbState.formError = null;
    dbState.sidebarPanel = 'edit';
    dbState.formDraft = {
      id: conn.id,
      uri: '',
      driver: conn.driver || 'postgres',
      label: conn.label || '',
      host: conn.host || 'localhost',
      port: String(conn.port || 5432),
      database: conn.database || '',
      username: conn.username || '',
      password: '',
      ssl: Boolean(conn.ssl),
      sslRejectUnauthorized: Boolean(conn.sslRejectUnauthorized),
      filePath: conn.filePath || '',
      hasPassword: Boolean(conn.hasPassword),
      clearPassword: false,
    };
    rerenderSidebar();
  }

  function openImportPanel() {
    dbState.confirmDeleteId = null;
    dbState.importError = null;
    dbState.sidebarPanel = dbState.sidebarPanel === 'import' ? null : 'import';
    rerenderSidebar();
  }

  function closeInlinePanel() {
    dbState.sidebarPanel = null;
    dbState.formError = null;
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
        dbState.formError = 'Supported URI schemes: postgresql://, mysql://, mariadb://, redis://, rediss://, sqlite:, file:';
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

  async function submitConnForm() {
    const d = dbState.formDraft;
    if (!d || dbState.formBusy) return;
    dbState.formError = null;

    if (!d.uri?.trim()) {
      if (d.driver === 'sqlite' && !d.filePath?.trim()) {
        dbState.formError = 'SQLite file path is required.';
        rerenderSidebar();
        return;
      }
      if (d.driver !== 'sqlite' && !d.host?.trim()) {
        dbState.formError = `Host is required for ${driverBadgeLabel(d.driver)}.`;
        rerenderSidebar();
        return;
      }
    }

    dbState.formBusy = true;
    rerenderSidebar();
    try {
      const payload = {
        action: 'save_connection',
        workspaces: getWorkspaceList(),
        id: d.id || undefined,
        label: d.label.trim() || undefined,
        driver: d.driver,
        uri: d.uri.trim() || undefined,
        host: d.host.trim(),
        port: Number(d.port) || Number(defaultPortForDriver(d.driver)),
        database: d.database.trim(),
        username: d.username.trim(),
        password: d.password || undefined,
        ssl: Boolean(d.ssl),
        sslRejectUnauthorized: Boolean(d.sslRejectUnauthorized),
        filePath: d.filePath.trim(),
        clearPassword: Boolean(d.clearPassword),
      };
      const res = await callTool('sidekick_db', payload);
      dbState.connections = Array.isArray(res.connections) ? res.connections : dbState.connections;
      dbState.sidebarPanel = null;
      dbState.formDraft = null;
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

  async function loadTableTabData(tab) {
    const db = tab.db;
    if (!db) return;
    tab.loading = true;
    tab.error = null;
    rerenderViewer();
    try {
      const res = await callTool('sidekick_db', {
        action: 'preview_table',
        connId: db.connId,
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
      schema: db.schema,
      table: db.table,
    });
  }

  // Shared by the table editor and editable SQL-runner results.
  async function saveCellEdit({ holder, res, schemaCols, connId, schema, table }) {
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
  function pkFilterForRow(res, ri) {
    const pkCols = (res?.schemaColumns || []).filter((c) => c.isPk);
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

  function openRowForm(tab, mode, ri = null) {
    const db = tab.db;
    const res = db?.data;
    if (!res) return;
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

  function requestDeleteRows(tab) {
    const db = tab.db;
    const idxs = rowsTargetedForDelete(db);
    if (!idxs.length || !db.data) return;
    try {
      const pkFilters = idxs.map((ri) => pkFilterForRow(db.data, ri));
      db.confirmDelete = { rows: idxs, pkFilters, busy: false };
      db.editingCell = null;
      rerenderViewer();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function performDeleteRows(tab) {
    const db = tab.db;
    const pending = db?.confirmDelete;
    if (!pending || pending.busy) return;
    pending.busy = true;
    rerenderViewer();
    try {
      const result = await callTool('sidekick_db', {
        action: 'delete_rows',
        connId: db.connId,
        schema: db.schema,
        table: db.table,
        pkFilters: pending.pkFilters,
        workspaces: getWorkspaceList(),
      });
      const n = Number(result?.affected ?? 0);
      const asked = pending.pkFilters.length;
      db.confirmDelete = null;
      if (db.rowForm?.mode === 'edit' && pending.rows.includes(db.rowForm.rowIndex)) db.rowForm = null;
      showToast(n === asked ? `Deleted ${n} row(s) from ${db.table}` : `Deleted ${n} of ${asked} row(s) (others were already gone)`);
      if (db.data && pending.rows.length >= db.data.rows.length && db.offset > 0) {
        db.offset = Math.max(0, db.offset - db.limit);
      }
      await loadTableTabData(tab);
    } catch (err) {
      pending.busy = false;
      showToast(`Delete failed: ${err.message}`);
      rerenderViewer();
    }
  }

  function applyFilters(tab, filters) {
    const db = tab.db;
    db.filters = filters;
    db.offset = 0;
    loadTableTabData(tab);
  }

  async function runQueryTab(tab) {
    const q = tab.dbQuery;
    if (!q || q.running) return;
    const sql = (q.sql || '').trim();
    if (!sql) {
      q.error = 'Write a SQL query to run.';
      rerenderViewer();
      return;
    }
    q.running = true;
    q.error = null;
    q.selectedCell = null;
    rerenderViewer();
    try {
      const res = await callTool('sidekick_db', {
        action: 'run_query',
        connId: q.connId,
        sql,
        limit: q.limit,
        workspaces: getWorkspaceList(),
      });
      q.result = res;
      q.resultSql = sql;
      q.error = null;
      q.edit = null;
      q.editingCell = null;
    } catch (err) {
      q.error = err.message;
    } finally {
      q.running = false;
      rerenderViewer();
      rerenderStatus?.();
    }
    if (q.result && !q.error) resolveQueryEditTarget(q);
  }

  // pgAdmin-style: results of a plain single-table SELECT that include the primary key are editable in place.
  async function resolveQueryEditTarget(q) {
    const res = q.result;
    const target = res?.columns?.length ? detectSingleTableSelect(q.resultSql, q.driver) : null;
    if (!target) return;
    const conn = findConnection(q.connId);
    const schema =
      target.schema || (q.driver === 'sqlite' ? 'main' : q.driver === 'mysql' ? conn?.database || 'public' : 'public');
    const token = (q.editToken = (q.editToken || 0) + 1);
    q.edit = { schema, table: target.table, loading: true, columns: [], pkOk: false, reason: '' };
    try {
      const sch = await callTool('sidekick_db', {
        action: 'table_schema',
        connId: q.connId,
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
      q.edit = { schema, table: target.table, loading: false, columns, pkOk: !reason, reason };
    } catch (err) {
      if (q.editToken !== token) return;
      q.edit = { schema, table: target.table, loading: false, columns: [], pkOk: false, reason: err.message };
    }
    rerenderViewer();
  }

  function openTablePreview(conn, tableObj) {
    dbState.selectedTableKey = `${conn.id}:${tableObj.schema}:${tableObj.name}`;
    const tab = openDbTableTabInWorkbench(conn, tableObj);
    if (tab && !tab.db?.data && !tab.loading) {
      loadTableTabData(tab);
    }
    rerenderSidebar();
  }

  function openQueryRunner(conn, initialSql = '') {
    openDbQueryTabInWorkbench(conn, initialSql);
  }

  function getSidebarHeaderActionsHtml() {
    return `
      <button type="button" class="icon-btn" id="actDbAdd" title="Add Database Connection" aria-label="Add Database Connection">${DB_ICONS.add}</button>
      <button type="button" class="icon-btn" id="actDbImport" title="Import URI / pgAdmin / DBeaver" aria-label="Import Database Connections">${DB_ICONS.importIcon}</button>
      <button type="button" class="icon-btn" id="actDbRefresh" title="Refresh Connections (.env &amp; SQLite)" aria-label="Refresh Database Connections">${ICONS.refresh}</button>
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
    const impBtn = document.getElementById('actDbImport');
    if (impBtn) impBtn.onclick = () => openImportPanel();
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
  }

  function renderConnFormHtml() {
    const d = dbState.formDraft;
    if (!d) return '';
    const isEdit = dbState.sidebarPanel === 'edit';
    return `
      <form id="dbConnForm" class="hosts-form" novalidate>
        <div class="hosts-form-title">${isEdit ? 'Edit Connection' : 'Add Database Connection'}</div>

        <label class="hosts-field">
          <span>Connection URI (optional)</span>
          <div class="db-uri-row">
            <input type="text" id="dbFieldUri" class="sk-sensitive" value="${esc(d.uri)}" placeholder="postgresql:// | mysql:// | redis:// | sqlite:" autocomplete="off" spellcheck="false" />
            <button type="button" class="btn-sm secondary" id="btnDbParseUri">Parse</button>
          </div>
        </label>

        <div class="hosts-field-row">
          <label class="hosts-field">
            <span>Driver</span>
            <select id="dbFieldDriver" class="hosts-select">
              <option value="postgres" ${d.driver === 'postgres' ? 'selected' : ''}>PostgreSQL</option>
              <option value="mysql" ${d.driver === 'mysql' ? 'selected' : ''}>MySQL / MariaDB</option>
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
            <label class="hosts-field" style="flex:2">
              <span>Host</span>
              <input type="text" id="dbFieldHost" class="sk-sensitive" value="${esc(d.host)}" placeholder="${d.driver === 'redis' ? '127.0.0.1' : 'localhost'}" autocomplete="off" spellcheck="false" />
            </label>
            <label class="hosts-field" style="flex:1">
              <span>Port</span>
              <input type="number" id="dbFieldPort" value="${esc(d.port)}" placeholder="${defaultPortForDriver(d.driver)}" min="1" max="65535" />
            </label>
          </div>
          <div class="hosts-field-row">
            <label class="hosts-field">
              <span>${d.driver === 'redis' ? 'DB Index' : 'Database'}</span>
              <input type="text" id="dbFieldDatabase" value="${esc(d.database)}" placeholder="${d.driver === 'redis' ? '0' : d.driver === 'mysql' ? 'mydb' : 'postgres'}" autocomplete="off" spellcheck="false" />
            </label>
            <label class="hosts-field">
              <span>Username</span>
              <input type="text" id="dbFieldUsername" class="sk-sensitive" value="${esc(d.username)}" placeholder="${d.driver === 'redis' ? 'Optional' : d.driver === 'mysql' ? 'root' : 'postgres'}" autocomplete="off" spellcheck="false" />
            </label>
          </div>
          <label class="hosts-field">
            <span>Password (stored in OS Credential Store)</span>
            <input type="password" id="dbFieldPassword" value="${esc(d.password)}" placeholder="${d.hasPassword ? 'Saved in Credential Store (leave blank to keep)' : 'Optional'}" autocomplete="new-password" />
          </label>
          <div class="db-check-row">
            <label class="db-checkbox"><input type="checkbox" id="dbFieldSsl" ${d.ssl ? 'checked' : ''} /> Require SSL</label>
            ${
              d.hasPassword
                ? `<label class="db-checkbox"><input type="checkbox" id="dbFieldClearPass" ${d.clearPassword ? 'checked' : ''} /> Clear saved password</label>`
                : ''
            }
          </div>`
        }

        ${dbState.formError ? `<div class="hosts-error" role="alert">${esc(dbState.formError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${dbState.formBusy ? 'disabled' : ''}>${dbState.formBusy ? 'Saving...' : 'Save'}</button>
          <button type="button" class="btn-sm secondary" id="btnDbCancelForm">Cancel</button>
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

  function renderDbSidebarBody(container) {
    if (!dbState.loaded && !dbState.loading) {
      queueMicrotask(() => refreshConnections({ silent: false }));
    }

    const panelHtml =
      dbState.sidebarPanel === 'add' || dbState.sidebarPanel === 'edit'
        ? renderConnFormHtml()
        : dbState.sidebarPanel === 'import'
          ? renderImportPanelHtml()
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
        <div class="sidebar-empty db-empty-state">
          <div class="vpn-empty-title">No databases detected</div>
          <div>No PostgreSQL, MySQL, Redis, or SQLite credentials found in workspace <code>.env</code> or local <code>.sqlite</code> files.</div>
          <div class="vpn-empty-actions">
            <button type="button" class="btn-sm primary" id="btnDbEmptyAdd">Add Connection</button>
            <button type="button" class="btn-sm secondary" id="btnDbEmptyImport">Import URI / JSON</button>
          </div>
        </div>`;
    } else {
      const itemsHtml = dbState.connections
        .map((c) => {
          const isOpen = dbState.expandedConns.has(c.id);
          const tState = dbState.tablesByConn.get(c.id);
          const statusClass = tState?.error ? 'error' : c.connected ? 'connected' : 'idle';
          const driverTag = driverBadgeLabel(c.driver);
          const sourceTag = c.source === 'env' ? '.env' : c.source === 'file' ? 'file' : 'saved';
          const subText =
            c.driver !== 'sqlite'
              ? `${c.username ? `${c.username}@` : ''}${c.host}:${c.port}${c.database ? `/${c.database}` : ''}`
              : c.sourceRel || c.filePath;

          let childrenHtml = '';
          if (isOpen) {
            if (tState?.loading) {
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
                const rowsHtml = filtered
                  .map((t) => {
                    const key = `${c.id}:${t.schema}:${t.name}`;
                    const sel = dbState.selectedTableKey === key ? 'selected' : '';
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
                    return `
                      <button type="button" class="tree-row db-table-row ${sel}" data-db-open-table="${esc(c.id)}" data-db-schema="${esc(t.schema || 'public')}" data-db-table="${esc(t.name)}" title="${esc(display)}">
                        <span class="tree-icon">${t.type === 'view' ? DB_ICONS.view : DB_ICONS.table}</span>
                        <span class="tree-name">${esc(display)}</span>
                        ${hint}
                      </button>`;
                  })
                  .join('');
                childrenHtml = `${filterBox}<div class="db-table-list">${rowsHtml}</div>`;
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
              <div class="db-conn-row ${isOpen ? 'expanded' : ''}">
                <button type="button" class="db-conn-main" data-db-toggle="${esc(c.id)}" aria-expanded="${isOpen}" title="${esc(c.label)} (${esc(subText)})">
                  <span class="tree-chevron">${isOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
                  <span class="db-dot ${statusClass}" aria-hidden="true"></span>
                  <span class="db-conn-text">
                    <span class="db-conn-title">
                      <span class="tree-name">${esc(c.label)}</span>
                      <span class="host-meta-tag">${esc(driverTag)}</span>
                      <span class="host-meta-tag">${esc(sourceTag)}</span>
                    </span>
                    <span class="db-conn-sub sk-sensitive">${esc(subText)}</span>
                  </span>
                </button>
                <div class="db-conn-actions">
                  <button type="button" class="row-action-btn" data-db-sql="${esc(c.id)}" title="Open SQL Query Runner" aria-label="Open SQL Runner for ${esc(c.label)}">${DB_ICONS.sql}</button>
                  ${
                    c.source === 'saved'
                      ? `
                    <button type="button" class="row-action-btn" data-db-edit="${esc(c.id)}" title="Edit Connection" aria-label="Edit ${esc(c.label)}">${DB_ICONS.edit}</button>
                    <button type="button" class="row-action-btn" data-db-del="${esc(c.id)}" title="Delete Connection" aria-label="Delete ${esc(c.label)}">${DB_ICONS.trash}</button>`
                      : ''
                  }
                </div>
              </div>
              ${deleteConfirmHtml}
              ${childrenHtml}
            </div>`;
        })
        .join('');
      contentHtml = `<div class="db-conn-list">${itemsHtml}</div>`;
    }

    container.innerHTML = `<div class="scroller db-sidebar-wrap">${panelHtml}${contentHtml}</div>`;
    wireSidebarDom(container);
  }

  function wireSidebarDom(container) {
    // Connection form bindings
    const form = container.querySelector('#dbConnForm');
    if (form && dbState.formDraft) {
      const d = dbState.formDraft;
      const syncText = (id, key, clearsUri = false) => {
        const el = form.querySelector(id);
        if (el) {
          el.oninput = () => {
            d[key] = el.value;
            if (clearsUri && d.uri) d.uri = '';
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
      syncText('#dbFieldFilePath', 'filePath', true);

      const drv = form.querySelector('#dbFieldDriver');
      if (drv) {
        drv.onchange = () => {
          const prevDefault = defaultPortForDriver(d.driver);
          d.driver = drv.value;
          d.uri = '';
          if (d.driver !== 'sqlite' && (!d.port || d.port === prevDefault)) {
            d.port = defaultPortForDriver(d.driver);
          }
          if (d.driver === 'redis' && (!d.database || d.database === 'postgres')) {
            d.database = '0';
          }
          rerenderSidebar();
        };
      }
      const ssl = form.querySelector('#dbFieldSsl');
      if (ssl) {
        ssl.onchange = () => {
          d.ssl = ssl.checked;
          if (!d.ssl) d.sslRejectUnauthorized = false;
          d.uri = '';
        };
      }
      const clr = form.querySelector('#dbFieldClearPass');
      if (clr) clr.onchange = () => { d.clearPassword = clr.checked; };

      const parseBtn = form.querySelector('#btnDbParseUri');
      if (parseBtn) {
        parseBtn.onclick = () => parseUriIntoDraft(form.querySelector('#dbFieldUri')?.value || '');
      }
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

    const retryBtn = container.querySelector('#btnDbRetryList');
    if (retryBtn) retryBtn.onclick = () => refreshConnections({ silent: false });
    const emptyAdd = container.querySelector('#btnDbEmptyAdd');
    if (emptyAdd) emptyAdd.onclick = () => openAddForm();
    const emptyImp = container.querySelector('#btnDbEmptyImport');
    if (emptyImp) emptyImp.onclick = () => openImportPanel();

    // Table filter inputs
    container.querySelectorAll('[data-db-filter]').forEach((inp) => {
      inp.oninput = () => {
        const id = inp.dataset.dbFilter;
        const pos = inp.selectionStart;
        dbState.tableFilterByConn.set(id, inp.value);
        rerenderSidebar();
        const next = document.querySelector(`[data-db-filter="${CSS.escape(id)}"]`);
        if (next) {
          next.focus();
          try { next.setSelectionRange(pos, pos); } catch {}
        }
      };
    });

    // Delegated clicks for connections & tables
    container.onclick = (e) => {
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
      const tableBtn = e.target.closest('[data-db-open-table]');
      if (tableBtn) {
        const conn = findConnection(tableBtn.dataset.dbOpenTable);
        if (conn) {
          openTablePreview(conn, {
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
    selectedRows = null,
    rowSelectable = false,
    clippedSet = null,
    canFilter = false,
    readOnlyHtml = '',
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

    const headCells = columns
      .map((col) => {
        const pkMark = pkNames.has(col) ? '<span class="db-th-pk" title="Primary key">PK</span>' : '';
        if (!sortable) {
          return `<th><span class="db-th-text">${esc(col)}${pkMark}</span></th>`;
        }
        const active = orderBy === col;
        const arrow = active ? (orderDir === 'DESC' ? ' ↓' : ' ↑') : '';
        return `<th><button type="button" class="db-sort-btn ${active ? 'active' : ''}" data-db-sort="${esc(col)}" title="Sort by ${esc(col)}">${esc(col)}${pkMark}${arrow}</button></th>`;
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
                  value="${esc(editVal)}"
                  ${editingCell.isNull ? 'disabled' : ''}
                  ${editingCell.saving ? 'disabled' : ''}
                  autocomplete="off"
                  spellcheck="false"
                />
              </td>`;
            }
            if (val === null || val === undefined) {
              return `<td class="db-cell db-null ${isSel ? 'selected' : ''}" data-cell-r="${ri}" data-cell-c="${ci}">NULL</td>`;
            }
            const typeCls =
              typeof val === 'number' ? 'db-num' : typeof val === 'boolean' ? 'db-bool' : '';
            const clipCls = isClipped(ri, ci) ? 'db-clipped' : '';
            const text = String(val);
            return `<td class="db-cell ${typeCls} ${clipCls} ${isSel ? 'selected' : ''}" data-cell-r="${ri}" data-cell-c="${ci}" title="${esc(text.slice(0, 300))}">${esc(text)}</td>`;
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
              ${editingCell.saving ? 'Saving...' : 'Save'}
            </button>
            <button type="button" class="btn-sm secondary" id="btnDbCancelEdit" ${editingCell.saving ? 'disabled' : ''}>Cancel</button>
            ${
              editingCell.error
                ? `<span class="db-cell-edit-error" title="${esc(editingCell.error)}">${esc(editingCell.error)}</span>`
                : '<span class="db-inspector-hint">Enter to save · Esc to cancel</span>'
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

  function renderRowFormHtml(db, res) {
    const form = db.rowForm;
    if (!form) return '';
    const isEdit = form.mode === 'edit';
    const title =
      form.mode === 'edit'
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
        } else if (isLongTextType(col.type) || String(f.value).length > 60 || String(f.value).includes('\n')) {
          input = `<textarea class="db-field-input is-multiline" rows="${Math.min(8, Math.max(2, String(f.value).split('\n').length))}" placeholder="${esc(placeholder)}" ${attrs}>${f.mode === 'value' ? esc(f.value) : ''}</textarea>`;
        } else {
          input = `<input type="text" class="db-field-input" value="${f.mode === 'value' ? esc(f.value) : ''}" placeholder="${esc(placeholder)}" ${attrs} />`;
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
          <span class="db-row-form-sub">${esc(db.table)}${isEdit && form.pkFilter ? ` · ${esc(describePkFilter(form.pkFilter))}` : ''}</span>
          <div class="db-toolbar-spacer"></div>
          <button type="button" class="db-action" id="btnDbRowFormClose" aria-label="Close row editor" title="Close (Esc)">${codicon('close')}</button>
        </div>
        <div class="db-row-form-body scroller">${fieldsHtml}</div>
        <div class="db-row-form-foot">
          ${form.error ? `<div class="db-row-form-error" role="alert">${esc(form.error)}</div>` : ''}
          <div class="db-row-form-actions">
            <button type="button" class="btn-sm primary" id="btnDbRowFormSubmit" ${form.saving ? 'disabled' : ''}>${esc(submitLabel)}</button>
            <button type="button" class="btn-sm secondary" id="btnDbRowFormCancel" ${form.saving ? 'disabled' : ''}>Cancel</button>
            <span class="db-inspector-hint">⌘/Ctrl+Enter to ${isEdit ? 'save' : 'insert'} · Esc to close</span>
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

  // ---- Main Viewer: Table Preview Tab ----
  function renderDbTableTabBody(tab, body) {
    body.classList.add('db-mode');
    const db = tab.db;
    if (!db) return;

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
    if (!(db.selectedRows instanceof Set)) db.selectedRows = new Set();
    const clippedSet = clippedKeySet(res);

    // Preserve scroll + focus across re-renders of the same page of data
    const viewSig = JSON.stringify([tab.key, mode, db.offset, db.limit, db.orderBy, db.orderDir, db.filters || []]);
    const prevGrid = body.querySelector('.db-grid-wrap');
    const prevForm = body.querySelector('.db-row-form-body');
    const keepScroll = body.dataset.dbViewSig === viewSig;
    const scrollState = keepScroll
      ? {
          top: prevGrid?.scrollTop || 0,
          left: prevGrid?.scrollLeft || 0,
          formTop: prevForm?.scrollTop || 0,
        }
      : null;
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
    const canEdit = pkCols.length > 0;
    const canRowOps = canEdit && (!isRedis || redisRowOpsSupported(res));
    const canInsert = (res.schemaColumns || []).length > 0 && (!isRedis || redisRowOpsSupported(res));
    const canFilter = !isRedis && (res.schemaColumns || []).length > 0;
    const busy = tab.loading || Boolean(db.rowForm?.saving) || Boolean(db.confirmDelete?.busy);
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

    const noPkHint = 'This table has no primary key, so rows cannot be safely edited or deleted from the grid. Use the SQL runner.';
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
          <button type="button" role="tab" aria-selected="${mode === 'schema'}" class="db-viewtab ${mode === 'schema' ? 'is-active' : ''}" id="btnDbModeSchema">Schema<span class="db-count">${(res.schemaColumns || []).length}</span></button>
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
          ${actionBtn({ id: 'btnDbTableOpenSql', icon: 'terminal', title: 'Open in SQL Query' })}
          ${mode === 'data' && res.rows.length > 0 ? actionBtn({ id: 'btnDbExport', icon: 'export', title: 'Export…' }) : ''}
        </div>
      </div>
      ${tab.error ? `<div class="db-banner-error" role="alert">${esc(tab.error)}</div>` : ''}
      ${res.truncatedReason ? `<div class="notice-banner">${esc(res.truncatedReason)}</div>` : ''}
    `;

    let confirmHtml = '';
    if (mode === 'data' && db.confirmDelete) {
      const c = db.confirmDelete;
      const n = c.pkFilters.length;
      const preview = c.pkFilters.slice(0, 3).map(describePkFilter).join('; ');
      confirmHtml = `
        <div class="db-confirm-bar" role="alertdialog" aria-label="Confirm delete">
          <span class="db-confirm-icon">${codicon('warning')}</span>
          <span class="db-confirm-text">Delete ${n} row${n === 1 ? '' : 's'} from <code>${esc(db.table)}</code>?
            <span class="db-confirm-sub">${esc(preview)}${n > 3 ? ` and ${n - 3} more` : ''}. This action cannot be undone.</span></span>
          <span class="db-confirm-actions">
            <button type="button" class="btn-sm primary" id="btnDbConfirmDelete" ${c.busy ? 'disabled' : ''}>${c.busy ? 'Deleting…' : 'Delete'}</button>
            <button type="button" class="btn-sm secondary" id="btnDbCancelDelete" ${c.busy ? 'disabled' : ''}>Cancel</button>
          </span>
        </div>`;
    }
    const filterHtml =
      mode === 'data' && canFilter && (db.showFilters || activeFilters.length) ? renderFilterBarHtml(db, res) : '';

    function startEditingCell(ri, ci) {
      if (!canEdit || !res.rows[ri]) return;
      if (clippedSet.has(`${ri}:${ci}`)) {
        showToast('This value is truncated/binary in the preview — edit it via the SQL runner.');
        return;
      }
      const rawVal = res.rows[ri][ci];
      db.selectedCell = { row: ri, col: ci };
      db.editingCell = {
        row: ri,
        col: ci,
        value: rawVal === null || rawVal === undefined ? '' : String(rawVal),
        isNull: rawVal === null || rawVal === undefined,
        saving: false,
        error: null,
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
      const cols = res.schemaColumns || [];
      if (!cols.length) {
        mainHtml = '<div class="sidebar-empty">No column metadata returned for this table.</div>';
      } else {
        mainHtml = `
          <div class="db-grid-wrap scroller">
            <table class="db-grid db-schema-grid">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Column</th>
                  <th>Type</th>
                  <th>Nullable</th>
                  <th>Default</th>
                  <th>Key</th>
                </tr>
              </thead>
              <tbody>
                ${cols
                  .map(
                    (col, i) => `
                  <tr>
                    <td class="db-rownum-col">${i + 1}</td>
                    <td class="db-cell"><strong>${esc(col.name)}</strong></td>
                    <td class="db-cell db-type-cell">${esc(col.type)}</td>
                    <td class="db-cell">${col.nullable ? 'YES' : 'NO'}</td>
                    <td class="db-cell ${col.defaultVal == null ? 'db-null' : ''}">${col.defaultVal == null ? 'NULL' : esc(col.defaultVal)}</td>
                    <td class="db-cell">${col.isPk ? '<span class="db-pk-tag">PK</span>' : ''}${col.autoIncrement ? ' <span class="db-pk-tag">AUTO</span>' : ''}${col.generated ? ' <span class="db-pk-tag">GEN</span>' : ''}</td>
                  </tr>`,
                  )
                  .join('')}
              </tbody>
            </table>
          </div>`;
      }
    } else {
      const gridHtml = renderGridHtml({
        columns: res.columns || [],
        rows: res.rows || [],
        rowOffset: db.offset,
        orderBy: db.orderBy || '',
        orderDir: db.orderDir || 'ASC',
        sortable: true,
        selectedCell: db.selectedCell,
        editingCell: db.editingCell,
        canEdit,
        schemaColumns: res.schemaColumns || [],
        selectedRows: db.selectedRows,
        rowSelectable: canRowOps || canInsert,
        clippedSet,
        canFilter,
      });
      mainHtml = db.rowForm
        ? `<div class="db-split"><div class="db-split-main">${gridHtml}</div>${renderRowFormHtml(db, res)}</div>`
        : gridHtml;
    }

    body.innerHTML = `${toolbarHtml}${confirmHtml}${filterHtml}${mainHtml}`;
    body.dataset.dbViewSig = viewSig;

    const newGrid = body.querySelector('.db-grid-wrap');
    if (scrollState && newGrid) {
      newGrid.scrollTop = scrollState.top;
      newGrid.scrollLeft = scrollState.left;
    }
    const newFormBody = body.querySelector('.db-row-form-body');
    if (scrollState && newFormBody) newFormBody.scrollTop = scrollState.formTop;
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
    body.querySelector('#btnDbTableRefresh').onclick = () => loadTableTabData(tab);
    body.querySelector('#btnDbTableOpenSql').onclick = () => {
      const conn = findConnection(db.connId) || db.connSnapshot;
      if (conn) {
        openQueryRunner(conn, buildSelectSql(conn.driver, db.schema, db.table, db.limit));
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
    if (exportBtn) exportBtn.onclick = () => openExportMenu(exportBtn, res.columns, res.rows, db.table);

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
      items.push(
        { label: 'Copy Row as JSON', onClick: () => copyText(JSON.stringify(rowAsObject(res, ri), null, 2), 'Copied row as JSON') },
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
      formEl.querySelector('#btnDbRowFormSubmit').onclick = () => submitRowForm(tab);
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
      if (e.target.closest('[data-row-select-all]')) {
        if (db.selectedRows.size === res.rows.length) db.selectedRows.clear();
        else db.selectedRows = new Set(res.rows.map((_, i) => i));
        db.selectedCell = null;
        db.editingCell = null;
        rerenderViewer();
        return;
      }
      const rowHead = e.target.closest('[data-row-select]');
      if (rowHead) {
        const ri = Number(rowHead.dataset.rowSelect);
        if (!e.shiftKey && !e.metaKey && !e.ctrlKey && isDoubleClick(`r:${ri}`)) {
          if (canRowOps && !isRedis) {
            db.selectedRows = new Set([ri]);
            db.rowAnchor = ri;
            openRowForm(tab, 'edit', ri);
          }
          return;
        }
        if (e.shiftKey && db.rowAnchor != null) {
          const [a, b] = db.rowAnchor < ri ? [db.rowAnchor, ri] : [ri, db.rowAnchor];
          if (!(e.metaKey || e.ctrlKey)) db.selectedRows.clear();
          for (let i = a; i <= b; i++) db.selectedRows.add(i);
        } else if (e.metaKey || e.ctrlKey) {
          if (db.selectedRows.has(ri)) db.selectedRows.delete(ri);
          else db.selectedRows.add(ri);
          db.rowAnchor = ri;
        } else {
          const only = db.selectedRows.size === 1 && db.selectedRows.has(ri);
          db.selectedRows = only ? new Set() : new Set([ri]);
          db.rowAnchor = ri;
        }
        db.selectedCell = null;
        db.editingCell = null;
        rerenderViewer();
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
        saveEditingCell(tab);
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
          saveEditingCell(tab);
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
          saveEditingCell(tab);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          db.editingCell = null;
          rerenderViewer();
        }
      };
    }

    body.onkeydown = (e) => {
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

  // ---- Main Viewer: SQL Query Runner Tab ----
  function renderDbQueryTabBody(tab, body) {
    body.classList.add('db-mode');
    const q = tab.dbQuery;
    if (!q) return;
    const res = q.result;

    const editTarget = res?.columns?.length ? detectSingleTableSelect(q.resultSql, q.driver) : null;
    const qEdit = editTarget && q.edit && q.edit.table === editTarget.table ? q.edit : null;
    const canEditResult = Boolean(qEdit?.pkOk);
    const qSchemaCols = qEdit?.columns || [];
    const qClipped = clippedKeySet(res);
    const readOnlyHtml = editTarget
      ? `${
          qEdit && !qEdit.loading && qEdit.reason
            ? `<span class="db-inspector-readonly" title="${esc(qEdit.reason)}">Read-only · ${esc(qEdit.reason)}</span>`
            : qEdit?.loading
              ? '<span class="db-inspector-readonly">Checking primary key…</span>'
              : ''
        }<button type="button" class="btn-sm secondary" id="btnDbEditInTable" title="Open ${esc(editTarget.table)} in the table editor">Edit in table</button>`
      : `<span class="db-inspector-readonly" title="Only plain SELECT … FROM one table (no JOIN/GROUP BY) can be edited. Open a table from the sidebar, or run UPDATE/INSERT/DELETE here.">Read-only (query result)</span>`;

    const statusText = q.running
      ? 'Running query...'
      : q.error
        ? ''
        : res
          ? `${res.command || 'SQL'} · ${res.columns?.length ? `${res.rows.length} row(s)` : `${res.rowCount ?? 0} affected`} · ${res.durationMs ?? 0} ms${canEditResult ? ` · editable: double-click a cell to edit ${editTarget.table}` : ''}`
          : 'Press Cmd+Enter (or Ctrl+Enter) to run.';

    // Every click re-renders the tab; keep the result grid and SQL editor where the user left them.
    const prevGrid = body.querySelector('.db-grid-wrap');
    const prevSql = body.querySelector('#dbSqlInput');
    const sameResult = body.__skDbQueryKey === tab.key && body.__skDbQueryRes === res;
    const gridScroll = sameResult && prevGrid ? { top: prevGrid.scrollTop, left: prevGrid.scrollLeft } : null;
    const sqlScroll = body.__skDbQueryKey === tab.key && prevSql ? prevSql.scrollTop : null;

    body.innerHTML = `
      <div class="db-toolbar">
        <div class="db-toolbar-group">
          <button type="button" class="btn-sm primary db-run-btn" id="btnDbRunSql" title="Run Query (⌘/Ctrl+Enter)" ${q.running ? 'disabled' : ''}>${codicon('play')}<span>${q.running ? 'Running…' : 'Run'}</span></button>
          <select id="selDbQueryLimit" class="db-select" aria-label="Max returned rows" title="Max returned rows">
            ${[100, 250, 500].map((n) => `<option value="${n}" ${q.limit === n ? 'selected' : ''}>Max ${n} rows</option>`).join('')}
          </select>
          <div class="db-actionbar">${actionBtn({ id: 'btnDbClearSql', icon: 'clear', title: 'Clear Query and Results' })}</div>
        </div>
        <div class="db-toolbar-spacer"></div>
        <div class="db-actionbar" role="toolbar" aria-label="Result actions">
          ${
            editTarget
              ? `<button type="button" class="btn-sm secondary db-btn-icon-text" id="btnDbEditInTableTop" title="Open ${esc(editTarget.table)} in the editable table view">${codicon('edit')}<span>Edit ${esc(editTarget.table)}</span></button>`
              : ''
          }
          ${res?.rows?.length ? actionBtn({ id: 'btnDbQueryExport', icon: 'export', title: 'Export…' }) : ''}
        </div>
      </div>

      <div class="db-sql-editor-wrap">
        <textarea id="dbSqlInput" class="db-sql-input" rows="5" placeholder="SELECT * FROM your_table LIMIT 100;" spellcheck="false" aria-label="SQL query editor">${esc(q.sql || '')}</textarea>
      </div>

      <div class="db-query-status ${q.error ? 'is-error' : ''}" role="${q.error ? 'alert' : 'status'}">
        ${q.error ? esc(q.error) : esc(statusText)}
      </div>
      ${res?.truncatedReason ? `<div class="notice-banner">${esc(res.truncatedReason)}</div>` : ''}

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
                clippedSet: qClipped,
                readOnlyHtml,
              })
            : '<div class="sidebar-empty">Run a query to inspect results here.</div>'
        }
      </div>
    `;

    body.__skDbQueryKey = tab.key;
    body.__skDbQueryRes = res;
    const newGrid = body.querySelector('.db-grid-wrap');
    if (gridScroll && newGrid) {
      newGrid.scrollTop = gridScroll.top;
      newGrid.scrollLeft = gridScroll.left;
    }
    const newSql = body.querySelector('#dbSqlInput');
    if (sqlScroll != null && newSql) newSql.scrollTop = sqlScroll;

    const inputEl = body.querySelector('#dbSqlInput');
    if (inputEl) {
      inputEl.oninput = () => {
        q.sql = inputEl.value;
        onSessionChange?.();
      };
      inputEl.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          q.sql = inputEl.value;
          runQueryTab(tab);
        }
      };
    }

    body.querySelector('#btnDbRunSql').onclick = () => {
      if (inputEl) q.sql = inputEl.value;
      runQueryTab(tab);
    };
    body.querySelector('#selDbQueryLimit').onchange = (e) => {
      q.limit = Number(e.target.value) || 100;
      onSessionChange?.();
    };
    body.querySelector('#btnDbClearSql').onclick = () => {
      q.sql = '';
      q.result = null;
      q.error = null;
      q.selectedCell = null;
      onSessionChange?.();
      rerenderViewer();
    };

    const qExportBtn = body.querySelector('#btnDbQueryExport');
    if (qExportBtn && res) qExportBtn.onclick = () => openExportMenu(qExportBtn, res.columns, res.rows, 'query-result');

    body.oncontextmenu = (e) => {
      const cellEl = e.target.closest('td[data-cell-r]');
      if (!cellEl || !res) return;
      e.preventDefault();
      const ri = Number(cellEl.dataset.cellR);
      const ci = Number(cellEl.dataset.cellC);
      q.selectedCell = { row: ri, col: ci };
      q.editingCell = null;
      rerenderViewer();
      const raw = res.rows[ri]?.[ci];
      openMenu({ clientX: e.clientX, clientY: e.clientY }, [
        { label: 'Edit Cell', hint: 'Enter', disabled: !canEditResult, onClick: () => startQueryCellEdit(ri, ci) },
        { sep: true },
        { label: 'Copy Value', onClick: () => copyText(raw === null || raw === undefined ? 'NULL' : String(raw), 'Copied value') },
        { label: 'Copy Row as JSON', onClick: () => copyText(JSON.stringify(rowAsObject(res, ri), null, 2), 'Copied row as JSON') },
      ]);
    };

    const openEditTarget = () => {
      if (!editTarget) return;
      const conn = findConnection(q.connId);
      if (!conn) {
        showToast('Connection not found. Refresh the Database sidebar and try again.');
        return;
      }
      const schema = editTarget.schema || (conn.driver === 'sqlite' ? 'main' : conn.driver === 'mysql' ? conn.database || 'public' : 'public');
      openTablePreview(conn, { schema, name: editTarget.table });
    };
    const editTopBtn = body.querySelector('#btnDbEditInTableTop');
    if (editTopBtn) editTopBtn.onclick = openEditTarget;

    const saveQueryCell = () =>
      saveCellEdit({
        holder: q,
        res,
        schemaCols: qSchemaCols,
        connId: q.connId,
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
    const resultPane = body.querySelector('.db-query-result-pane');
    if (resultPane) {
      resultPane.onkeydown = (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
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
    hasInlinePanel: () => Boolean(dbState.sidebarPanel),
    closeInlinePanel,
  };
}
