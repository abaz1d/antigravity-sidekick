import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { userInfo } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHostVerifier } from './known_hosts.mjs';
import { buildAuthConfig } from './sftp.mjs';
import { validateHostFields } from './ssh_hosts.mjs';
import { dbLimits } from './db_limits.mjs';
import {
  SAFE_KEYCHAIN_ID_RE,
  deleteKeychainSecret,
  friendlyCliError,
  getKeychainSecret,
  parseDotEnv,
  setKeychainSecret,
  writeJsonAtomic,
} from './shared.mjs';
import {
  RedisClient,
  isReadOnlyRedisCommand,
  parseMonitorLine,
  tokenizeRedisCommand,
} from './redis_client.mjs';
import {
  buildMongoUri,
  collStats,
  executeMongoPlan,
  inferSchema,
  isMongoUri,
  isReadOnlyMongoPlan,
  loadMongoModule,
  parseImportDocuments,
  parseMongoCommand,
  parseMongoUri,
  parseShellValue,
  pipelineWrites,
  serializeDocs,
  topLevelColumns,
} from './mongo.mjs';

export { parseDotEnv, isReadOnlyRedisCommand, tokenizeRedisCommand };

const KEYCHAIN_SERVICE = 'sidekick.db';
const SAFE_ID_RE = SAFE_KEYCHAIN_ID_RE;
const MAX_PREVIEW_LIMIT = 500;
const DEFAULT_PREVIEW_LIMIT = 100;
const MAX_PAYLOAD_BYTES = 700 * 1024; // stay safely under MCP App 1 MiB CallToolResult cap
// Cell size, timeouts and idle disconnect follow Settings → Database: dbLimits.get() (see db_limits.mjs)

const SQLITE_EXTS = new Set(['.sqlite', '.sqlite3', '.db']);
const ENV_TAGS = new Set(['', 'local', 'dev', 'staging', 'production']);
const MAX_SCRIPT_STATEMENTS = 50;
const HISTORY_PER_CONN = 100;
const MAX_SAVED_QUERIES = 200;
const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'vendor',
  'target',
  '.venv',
  'venv',
]);

// ---- OS Credential Store helpers (via shared.mjs) ----
export function setDbPassword(connId, password) {
  setKeychainSecret(KEYCHAIN_SERVICE, connId, password, { throwOnUnsupported: true });
}

export function getDbPassword(connId) {
  return getKeychainSecret(KEYCHAIN_SERVICE, connId);
}

export function deleteDbPassword(connId) {
  deleteKeychainSecret(KEYCHAIN_SERVICE, connId);
}

// ---- Identifier & value helpers ----
export function quoteIdent(ident) {
  const s = String(ident ?? '');
  if (!s) throw new Error('Identifier cannot be empty.');
  return `"${s.replace(/"/g, '""')}"`;
}

export function quoteMysqlIdent(ident) {
  const s = String(ident ?? '');
  if (!s) throw new Error('Identifier cannot be empty.');
  return `\`${s.replace(/`/g, '``')}\``;
}

const SAFE_READ_ONLY_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'table_list',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'database_list',
  'collation_list',
  'compile_options',
  'encoding',
  'journal_mode',
  'page_size',
  'page_count',
  'schema_version',
  'user_version',
  'freelist_count',
  'integrity_check',
  'quick_check',
]);

function stripSqlCommentsAndSingleStrings(sql, { hashComment = false } = {}) {
  let out = '';
  let inSingle = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        out += ' ';
        i++;
      }
      continue;
    }
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length - 1;
        dollarTag = null;
        out += "''";
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\' && (next === "'" || next === '\\')) {
        i++;
      } else if (ch === "'" && next === "'") {
        i++;
      } else if (ch === "'") {
        inSingle = false;
        out += "''";
      }
      continue;
    }
    if (hashComment && ch === '#') {
      inLineComment = true;
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '$') {
      const m = sql.slice(i).match(/^\$[A-Za-z0-9_]*\$/);
      if (m) {
        dollarTag = m[0];
        i += dollarTag.length - 1;
        continue;
      }
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    out += ch;
  }
  return out;
}

export function isReadOnlySql(sql, { dialect = '' } = {}) {
  const raw = String(sql || '');
  const hashComment = dialect === 'mysql';
  // Reject MySQL executable conditional comments (/*!50000 ... */) which hide statements from comment strippers
  if (/\/\*!/.test(raw)) return false;
  // Require a single statement under both standard-SQL and backslash-escape parsing so neither PG nor MySQL can split it
  const stmtsStd = splitSqlStatements(raw, { backslashEscape: false, hashComment });
  const stmtsBs = splitSqlStatements(raw, { backslashEscape: true, hashComment });
  if (stmtsStd.length !== 1 || stmtsBs.length !== 1) return false;
  const stmt = stmtsStd[0];
  const stripped = stmt
    .replace(/^(?:\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/))+/, '')
    .trim();
  if (!stripped) return false;
  if (!/^(?:SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN|PRAGMA)\b/i.test(stripped)) {
    return false;
  }
  const noSingleStrings = stripSqlCommentsAndSingleStrings(stripped, { hashComment });
  // Strip double-quoted & backtick identifiers for mutating keyword check (so column names like "update" still work)
  const noStringsOrIdents = noSingleStrings
    .replace(/"(?:""|[^"])*"/g, '""')
    .replace(/`(?:``|[^`])*`/g, '``');
  if (
    /\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|MERGE|GRANT|REVOKE|CALL|EXEC|EXECUTE|COPY|VACUUM|ATTACH|DETACH|ROLLBACK|COMMIT|BEGIN|START|SET|INTO\s+OUTFILE|INTO\s+DUMPFILE)\b/i.test(
      noStringsOrIdents,
    )
  ) {
    return false;
  }
  if (/^PRAGMA\b/i.test(noStringsOrIdents)) {
    if (/=/.test(noStringsOrIdents)) return false;
    const pm = noSingleStrings.match(/^PRAGMA\s+(?:[A-Za-z0-9_."`]+\.)?["`]?([A-Za-z0-9_]+)["`]?\b/i);
    if (!pm || !SAFE_READ_ONLY_PRAGMAS.has(pm[1].toLowerCase())) return false;
  }
  // SELECT ... INTO creates tables (Postgres) or writes variables/files (MySQL); FOR UPDATE/SHARE takes locks
  if (/\bINTO\b|\bFOR\s+(?:UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(noStringsOrIdents)) {
    return false;
  }
  // Unquote identifier quotes before testing side-effect function names (blocks "pg_terminate_backend"(1) and `sleep`(1))
  const unquotedIdents = noSingleStrings
    .replace(/"((?:""|[^"])*)"/g, (_, inner) => inner.replace(/""/g, '"'))
    .replace(/`((?:``|[^`])*)`/g, (_, inner) => inner.replace(/``/g, '`'));
  if (SIDE_EFFECT_SQL_FUNCTIONS_RE.test(unquotedIdents)) {
    return false;
  }
  return true;
}

// Functions that act outside the transaction (kill sessions, reload config, touch files, remote exec, locks)
// and so are not stopped by a READ ONLY transaction.
const SIDE_EFFECT_SQL_FUNCTIONS_RE =
  /\b(?:pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_promote|pg_switch_wal|pg_create_restore_point|pg_log_backend_memory_contexts|pg_advisory_(?:xact_)?lock(?:_shared)?|pg_try_advisory_(?:xact_)?lock(?:_shared)?|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_import|lo_export|lo_unlink|dblink|dblink_exec|dblink_send_query|setval|nextval|set_config|get_lock|release_lock|release_all_locks|benchmark|sleep|load_file|sys_exec|sys_eval|load_extension|writefile|readfile|edit)\s*\(/i;

function clampLimit(val, fallback = DEFAULT_PREVIEW_LIMIT) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), MAX_PREVIEW_LIMIT);
}

function clampOffset(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function serializeCell(val) {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'bigint') return val.toString();
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return `<BLOB ${val.byteLength} bytes>`;
  }
  if (typeof val === 'object') {
    let s;
    try {
      s = JSON.stringify(val);
    } catch {
      s = String(val);
    }
    const max = dbLimits.get().maxCellChars;
    return s.length > max ? `${s.slice(0, max)}...` : s;
  }
  if (typeof val === 'string') {
    const max = dbLimits.get().maxCellChars;
    return val.length > max ? `${val.slice(0, max)}...` : val;
  }
  return val;
}

function isClippedCell(raw) {
  if (raw === null || raw === undefined) return false;
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return true;
  if (typeof raw === 'string') return raw.length > dbLimits.get().maxCellChars;
  if (typeof raw === 'object' && !(raw instanceof Date)) {
    try {
      return JSON.stringify(raw).length > dbLimits.get().maxCellChars;
    } catch {
      return true;
    }
  }
  return false;
}

function packRows(rawRows, columnNames, maxRows) {
  const rows = [];
  const clippedCells = [];
  let bytes = 0;
  let truncated = false;
  let truncatedReason = null;

  for (const raw of rawRows) {
    if (rows.length >= maxRows) {
      truncated = true;
      truncatedReason = `Row limit (${maxRows}) reached.`;
      break;
    }
    const rawCells = Array.isArray(raw) ? raw : columnNames.map((col) => raw[col]);
    const row = rawCells.map(serializeCell);
    rawCells.forEach((cell, ci) => {
      if (isClippedCell(cell)) clippedCells.push([rows.length, ci]);
    });
    const approx = Buffer.byteLength(JSON.stringify(row), 'utf-8');
    if (rows.length > 0 && bytes + approx > MAX_PAYLOAD_BYTES) {
      truncated = true;
      truncatedReason = 'Result truncated to stay under 1 MiB IPC limit.';
      break;
    }
    bytes += approx;
    rows.push(row);
  }
  return { rows, truncated, truncatedReason, clippedCells };
}

// ---- Table data editing helpers (pgAdmin-style CRUD) ----
const FILTER_OPS = new Set([
  '=',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'contains',
  'not_contains',
  'starts',
  'ends',
  'is_null',
  'not_null',
]);
const MAX_FILTERS = 20;
const MAX_MUTATION_ROWS = 500;

function identQuoterFor(driver) {
  return driver === 'mysql' ? quoteMysqlIdent : quoteIdent;
}

function makePlaceholder(driver, startIdx = 1) {
  let idx = startIdx;
  return {
    next: () => (driver === 'postgres' ? `$${idx++}` : '?'),
    get index() {
      return idx;
    },
  };
}

export function buildFilterWhere(driver, filters, validCols, ph) {
  const q = identQuoterFor(driver);
  const clauses = [];
  const params = [];
  const list = Array.isArray(filters) ? filters.slice(0, MAX_FILTERS) : [];
  for (const f of list) {
    if (!f || typeof f !== 'object' || !validCols.has(f.column)) continue;
    const op = String(f.op || '=');
    if (!FILTER_OPS.has(op)) continue;
    const col = q(f.column);
    if (op === 'is_null') {
      clauses.push(`${col} IS NULL`);
      continue;
    }
    if (op === 'not_null') {
      clauses.push(`${col} IS NOT NULL`);
      continue;
    }
    const val = f.value === null || f.value === undefined ? '' : String(f.value);
    if (op === 'contains' || op === 'not_contains' || op === 'starts' || op === 'ends') {
      const pattern = op === 'starts' ? `${val}%` : op === 'ends' ? `%${val}` : `%${val}%`;
      const textCol =
        driver === 'postgres' ? `CAST(${col} AS TEXT)` : driver === 'mysql' ? `CAST(${col} AS CHAR)` : col;
      const like = driver === 'postgres' ? 'ILIKE' : 'LIKE';
      clauses.push(`${textCol} ${op === 'not_contains' ? 'NOT ' : ''}${like} ${ph.next()}`);
      params.push(pattern);
      continue;
    }
    clauses.push(`${col} ${op === '!=' ? '<>' : op} ${ph.next()}`);
    params.push(val);
  }
  return { sql: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}

export function coerceValueForColumn(colDef, value, driver) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    if (typeof value === 'boolean' && driver === 'sqlite') return value ? 1 : 0;
    if (typeof value === 'object') return JSON.stringify(value);
    return value;
  }
  const colType = String(colDef?.type || '').toLowerCase();
  const trimmed = value.trim();
  if (trimmed === '') return value;
  if (/^(tinyint\(1\)|bool|boolean)$/.test(colType) || /^bool/.test(colType)) {
    const lower = trimmed.toLowerCase();
    if (['true', 't', '1', 'yes', 'y'].includes(lower)) return driver === 'postgres' ? true : 1;
    if (['false', 'f', '0', 'no', 'n'].includes(lower)) return driver === 'postgres' ? false : 0;
    return value;
  }
  if (driver === 'postgres') return value; // pg infers the parameter type from the column
  if (/int|serial/.test(colType)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n)) return n;
    return value;
  }
  if (/numeric|decimal|float|real|double/.test(colType)) {
    const n = Number(trimmed);
    if (Number.isFinite(n) && String(n) === trimmed) return n;
    return value;
  }
  return value;
}

function serializeRowObject(row) {
  if (!row || typeof row !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = serializeCell(v);
  return out;
}

function isPkValueMissing(filter, pkName) {
  return !filter || !(pkName in filter) || filter[pkName] === undefined;
}

function stableHash(input) {
  return createHash('sha256').update(String(input)).digest('hex').slice(0, 12);
}

// ---- SQL statement splitter (respects quotes, dollar-quoting & comments) ----
export function splitSqlStatements(sql, { backslashEscape = false, hashComment = false } = {}) {
  const s = String(sql || '');
  const stmts = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag = null;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];

    if (inLineComment) {
      cur += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      cur += ch;
      if (ch === '*' && next === '/') {
        cur += '/';
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (dollarTag) {
      if (s.startsWith(dollarTag, i)) {
        cur += dollarTag;
        i += dollarTag.length - 1;
        dollarTag = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (backslashEscape && ch === '\\' && next !== undefined) {
        cur += next;
        i++;
      } else if (ch === "'" && next === "'") {
        cur += "'";
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === '"' && next === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === '`' && next === '`') {
        cur += '`';
        i++;
      } else if (ch === '`') {
        inBacktick = false;
      }
      continue;
    }

    if (hashComment && ch === '#') {
      cur += '#';
      inLineComment = true;
    } else if (ch === '-' && next === '-') {
      cur += '--';
      i++;
      inLineComment = true;
    } else if (ch === '/' && next === '*') {
      cur += '/*';
      i++;
      inBlockComment = true;
    } else if (ch === '$') {
      const m = s.slice(i).match(/^\$[A-Za-z0-9_]*\$/);
      if (m) {
        dollarTag = m[0];
        cur += dollarTag;
        i += dollarTag.length - 1;
      } else {
        cur += ch;
      }
    } else if (ch === "'") {
      cur += ch;
      inSingle = true;
    } else if (ch === '"') {
      cur += ch;
      inDouble = true;
    } else if (ch === '`') {
      cur += ch;
      inBacktick = true;
    } else if (ch === ';') {
      if (cur.trim()) stmts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) stmts.push(cur.trim());
  return stmts;
}

// ---- URI parser ----

export function parseConnectionUri(uri, baseDir = null) {
  const raw = String(uri || '').trim();
  if (!raw) throw new Error('Connection URI is empty.');

  // SQLite forms: sqlite:///abs/path.db, sqlite:./rel.db, file:./dev.db
  if (/^(sqlite3?|file):/i.test(raw)) {
    let p = raw.replace(/^(sqlite3?|file):/i, '');
    if (p.startsWith('///')) {
      p = p.slice(2); // keep leading /
    } else if (p.startsWith('//')) {
      p = p.slice(2);
    }
    const qIdx = p.indexOf('?');
    if (qIdx !== -1) p = p.slice(0, qIdx);
    p = decodeURIComponent(p);
    if (!p) throw new Error('SQLite URI must include a file path.');
    const resolved = !isAbsolute(p) && baseDir ? resolve(baseDir, p) : resolve(p);
    return {
      driver: 'sqlite',
      filePath: resolved,
      database: basename(resolved),
      host: '',
      port: 0,
      username: '',
      password: '',
      ssl: false,
    };
  }

  // PostgreSQL URI: postgres:// or postgresql://
  if (/^postgres(ql)?:\/\//i.test(raw)) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new Error('Invalid PostgreSQL connection URI.');
    }
    const sslMode = (u.searchParams.get('sslmode') || u.searchParams.get('ssl') || '').toLowerCase();
    const ssl = sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full' || sslMode === 'true' || sslMode === '1';
    const sslRejectUnauthorized = sslMode === 'verify-ca' || sslMode === 'verify-full';
    const database = decodeURIComponent((u.pathname || '').replace(/^\/+/, '')) || 'postgres';
    return {
      driver: 'postgres',
      host: u.hostname || 'localhost',
      port: Number(u.port) || 5432,
      database,
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
      ssl,
      sslRejectUnauthorized,
      filePath: '',
    };
  }

  // MySQL / MariaDB URI: mysql:// or mariadb://
  if (/^(mysql|mariadb):\/\//i.test(raw)) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new Error('Invalid MySQL connection URI.');
    }
    const sslMode = (u.searchParams.get('sslmode') || u.searchParams.get('ssl') || '').toLowerCase();
    const ssl = sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full' || sslMode === 'true' || sslMode === '1';
    const sslRejectUnauthorized = sslMode === 'verify-ca' || sslMode === 'verify-full';
    const database = decodeURIComponent((u.pathname || '').replace(/^\/+/, ''));
    return {
      driver: 'mysql',
      host: u.hostname || 'localhost',
      port: Number(u.port) || 3306,
      database,
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
      ssl,
      sslRejectUnauthorized,
      filePath: '',
    };
  }

  // Redis URI: redis:// or rediss://
  if (/^rediss?:\/\//i.test(raw)) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new Error('Invalid Redis connection URI.');
    }
    const ssl = u.protocol.toLowerCase() === 'rediss:';
    const dbPart = decodeURIComponent((u.pathname || '').replace(/^\/+/, '')) || '0';
    return {
      driver: 'redis',
      host: u.hostname || '127.0.0.1',
      port: Number(u.port) || 6379,
      database: /^\d+$/.test(dbPart) ? dbPart : '0',
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
      ssl,
      sslRejectUnauthorized: false,
      filePath: '',
    };
  }

  if (isMongoUri(raw)) return parseMongoUri(raw);

  throw new Error('Unsupported URI scheme. Supported: postgresql://, postgres://, mysql://, mariadb://, mongodb://, mongodb+srv://, redis://, rediss://, sqlite:, file:');
}

function normalizeDriverName(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (!v) return null;
  if (['pg', 'pgsql', 'postgres', 'postgresql', 'pgx'].includes(v)) return 'postgres';
  if (['sqlite', 'sqlite3', 'better-sqlite3'].includes(v)) return 'sqlite';
  if (['mysql', 'mysql2', 'mariadb'].includes(v)) return 'mysql';
  if (['redis', 'rediss'].includes(v)) return 'redis';
  if (['mongodb', 'mongo', 'mongodb+srv'].includes(v)) return 'mongodb';
  return 'unsupported';
}

function extractConnectionsFromEnvMap(envMap, envFilePath, workspaceRoot) {
  const results = [];
  const envDir = dirname(envFilePath);
  const relSource = workspaceRoot ? relative(workspaceRoot, envFilePath) || basename(envFilePath) : basename(envFilePath);
  const folderTag = relSource.includes('/') ? dirname(relSource) : basename(workspaceRoot || envDir);

  const pushConn = (keyTag, spec) => {
    const id = `env-${stableHash(`${envFilePath}:${keyTag}`)}`;
    const defaultLabel =
      spec.driver === 'sqlite'
        ? `${basename(spec.filePath)} (${relSource})`
        : `${spec.database || spec.host} (${folderTag})`;
    results.push({
      id,
      label: defaultLabel,
      driver: spec.driver,
      source: 'env',
      sourceFile: envFilePath,
      sourceRel: relSource,
      workspace: workspaceRoot || envDir,
      host: spec.host || '',
      port: spec.port || 0,
      database: spec.database || '',
      username: spec.username || '',
      password: spec.password || '',
      ssl: Boolean(spec.ssl),
      sslRejectUnauthorized: Boolean(spec.sslRejectUnauthorized),
      filePath: spec.filePath || '',
      ...(spec.driver === 'mongodb' ? { srv: Boolean(spec.srv), options: spec.options || '' } : {}),
      hasPassword: Boolean(spec.password),
    });
  };

  // 1. URL-based keys
  const urlKeys = [
    'DATABASE_URL',
    'DB_URL',
    'POSTGRES_URL',
    'POSTGRESQL_URL',
    'MYSQL_URL',
    'MARIADB_URL',
    'REDIS_URL',
    'SQLITE_URL',
    'MONGO_URL',
    'MONGODB_URL',
    'MONGO_URI',
    'MONGODB_URI',
    'MONGO_DSN',
    'MONGODB_DSN',
    'MONGO_CONNECTION_STRING',
    'MONGODB_CONNECTION_STRING',
    'DB_URI',
    'DB_DSN',
  ];
  const seenSignatures = new Set();
  for (const key of urlKeys) {
    const val = envMap[key];
    if (!val) continue;
    try {
      const parsed = parseConnectionUri(val, envDir);
      const sig = parsed.driver === 'sqlite'
        ? `sqlite:${parsed.filePath}`
        : `${parsed.driver}:${parsed.host}:${parsed.port}/${parsed.database}@${parsed.username}`;
      if (seenSignatures.has(sig)) continue;
      seenSignatures.add(sig);
      pushConn(key, parsed);
    } catch {
      // Ignore unsupported URL schemes
    }
  }

  // 2. DB_* discrete keys (Laravel / Go / Node style)
  const rawDriver = envMap.DB_CONNECTION || envMap.DB_DRIVER || '';
  let driver = normalizeDriverName(rawDriver);
  const dbPath = envMap.DB_PATH || envMap.SQLITE_PATH || envMap.SQLITE_DB_PATH || '';
  const dbHost = envMap.DB_HOST || '';
  const dbPort = Number(envMap.DB_PORT) || 0;
  const dbName = envMap.DB_DATABASE || envMap.DB_NAME || '';
  const dbUser = envMap.DB_USERNAME || envMap.DB_USER || '';
  const dbPass = envMap.DB_PASSWORD || envMap.DB_PASS || '';
  const sslMode = (envMap.DB_SSLMODE || envMap.DB_SSL || '').toLowerCase();

  if (!driver && dbPath && SQLITE_EXTS.has(extname(dbPath).toLowerCase())) {
    driver = 'sqlite';
  } else if (!driver && (dbHost || dbName) && dbPort === 3306) {
    driver = 'mysql';
  } else if (!driver && (dbHost || dbName) && dbPort === 27017) {
    driver = 'mongodb';
  } else if (!driver && (dbHost || dbName) && (dbPort === 5432 || !dbPort)) {
    driver = 'postgres';
  }

  if (driver === 'sqlite') {
    const target = dbPath || dbName;
    if (target && target !== ':memory:') {
      const resolved = isAbsolute(target) ? target : resolve(envDir, target);
      const sig = `sqlite:${resolved}`;
      if (!seenSignatures.has(sig)) {
        seenSignatures.add(sig);
        pushConn('DB_SQLITE', {
          driver: 'sqlite',
          filePath: resolved,
          database: basename(resolved),
        });
      }
    }
  } else if ((driver === 'postgres' || driver === 'mysql') && (dbHost || dbName)) {
    const host = dbHost || 'localhost';
    const port = dbPort || (driver === 'mysql' ? 3306 : 5432);
    const database = dbName || (driver === 'mysql' ? '' : 'postgres');
    const sig = `${driver}:${host}:${port}/${database}@${dbUser}`;
    if (!seenSignatures.has(sig)) {
      seenSignatures.add(sig);
      pushConn(driver === 'mysql' ? 'DB_MYSQL' : 'DB_PG', {
        driver,
        host,
        port,
        database,
        username: dbUser,
        password: dbPass,
        ssl: sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full' || sslMode === 'true' || sslMode === '1',
        sslRejectUnauthorized: sslMode === 'verify-ca' || sslMode === 'verify-full',
      });
    }
  }

  // 3. PG* / POSTGRES_* standard keys
  const pgHost = envMap.PGHOST || envMap.POSTGRES_HOST || '';
  const pgDb = envMap.PGDATABASE || envMap.POSTGRES_DB || '';
  const pgUser = envMap.PGUSER || envMap.POSTGRES_USER || '';
  const pgPass = envMap.PGPASSWORD || envMap.POSTGRES_PASSWORD || '';
  const pgPort = Number(envMap.PGPORT || envMap.POSTGRES_PORT) || 5432;
  const pgSsl = (envMap.PGSSLMODE || '').toLowerCase();
  if (pgHost || pgDb) {
    const host = pgHost || 'localhost';
    const database = pgDb || 'postgres';
    const sig = `postgres:${host}:${pgPort}/${database}@${pgUser}`;
    if (!seenSignatures.has(sig)) {
      seenSignatures.add(sig);
      pushConn('PG_ENV', {
        driver: 'postgres',
        host,
        port: pgPort,
        database,
        username: pgUser,
        password: pgPass,
        ssl: pgSsl === 'require' || pgSsl === 'verify-ca' || pgSsl === 'verify-full',
        sslRejectUnauthorized: pgSsl === 'verify-ca' || pgSsl === 'verify-full',
      });
    }
  }

  // 4. MYSQL_* standard keys
  const myHost = envMap.MYSQL_HOST || '';
  const myDb = envMap.MYSQL_DATABASE || envMap.MYSQL_DB || '';
  const myUser = envMap.MYSQL_USER || envMap.MYSQL_USERNAME || '';
  const myPass = envMap.MYSQL_PASSWORD || envMap.MYSQL_ROOT_PASSWORD || '';
  const myPort = Number(envMap.MYSQL_PORT) || 3306;
  if (myHost || myDb) {
    const host = myHost || 'localhost';
    const sig = `mysql:${host}:${myPort}/${myDb}@${myUser}`;
    if (!seenSignatures.has(sig)) {
      seenSignatures.add(sig);
      pushConn('MYSQL_ENV', {
        driver: 'mysql',
        host,
        port: myPort,
        database: myDb,
        username: myUser,
        password: myPass,
        ssl: false,
      });
    }
  }

  // 4b. MongoDB: DB_CONNECTION=mongodb (Laravel) or MONGO_* / MONGODB_* discrete keys
  const moHost = envMap.MONGO_HOST || envMap.MONGODB_HOST || (driver === 'mongodb' ? dbHost : '') || '';
  if (moHost || (driver === 'mongodb' && dbName)) {
    const host = moHost || 'localhost';
    const port = Number(envMap.MONGO_PORT || envMap.MONGODB_PORT || (driver === 'mongodb' ? dbPort : 0)) || 27017;
    const database =
      envMap.MONGO_DB || envMap.MONGO_DATABASE || envMap.MONGODB_DB || envMap.MONGODB_DATABASE || envMap.MONGO_INITDB_DATABASE || (driver === 'mongodb' ? dbName : '') || '';
    const username =
      envMap.MONGO_USER || envMap.MONGO_USERNAME || envMap.MONGODB_USER || envMap.MONGODB_USERNAME || envMap.MONGO_INITDB_ROOT_USERNAME || (driver === 'mongodb' ? dbUser : '') || '';
    const password =
      envMap.MONGO_PASSWORD || envMap.MONGO_PASS || envMap.MONGODB_PASSWORD || envMap.MONGO_INITDB_ROOT_PASSWORD || (driver === 'mongodb' ? dbPass : '') || '';
    const authSource = envMap.MONGO_AUTH_SOURCE || envMap.MONGODB_AUTH_SOURCE || envMap.DB_AUTHENTICATION_DATABASE || '';
    const sig = `mongodb:${host}:${port}/${database}@${username}`;
    if (!seenSignatures.has(sig) && ![...seenSignatures].some((x) => x.startsWith(`mongodb:${host}:`))) {
      seenSignatures.add(sig);
      pushConn('MONGO_ENV', {
        driver: 'mongodb',
        host,
        port,
        database,
        username,
        password,
        ssl: ['1', 'true', 'yes'].includes(String(envMap.MONGO_TLS || envMap.MONGODB_TLS || '').toLowerCase()),
        sslRejectUnauthorized: true,
        srv: false,
        options: authSource ? `authSource=${encodeURIComponent(authSource)}` : username && !database ? '' : username ? 'authSource=admin' : '',
      });
    }
  }

  // 5. REDIS_* standard keys
  const rdHost = envMap.REDIS_HOST || '';
  const rdPort = Number(envMap.REDIS_PORT) || 6379;
  const rdPass = envMap.REDIS_PASSWORD || '';
  const rdUser = envMap.REDIS_USERNAME || '';
  const rdDb = String(envMap.REDIS_DB || '0').trim() || '0';
  const rdTls = ['1', 'true', 'yes'].includes(String(envMap.REDIS_TLS || '').toLowerCase());
  if (rdHost) {
    const sig = `redis:${rdHost}:${rdPort}/${rdDb}@${rdUser}`;
    if (!seenSignatures.has(sig)) {
      seenSignatures.add(sig);
      pushConn('REDIS_ENV', {
        driver: 'redis',
        host: rdHost,
        port: rdPort,
        database: rdDb,
        username: rdUser,
        password: rdPass,
        ssl: rdTls,
      });
    }
  }

  return results;
}

export function discoverWorkspaceConnections(workspaces = []) {
  const list = Array.isArray(workspaces) ? workspaces : [workspaces];
  const discovered = [];
  const seenIds = new Set();
  const seenSqlitePaths = new Set();

  for (const wsRaw of list) {
    if (!wsRaw || !existsSync(wsRaw)) continue;
    let ws;
    try {
      if (!statSync(wsRaw).isDirectory()) continue;
      ws = resolve(wsRaw);
    } catch {
      continue;
    }

    // Check root .env variants
    const envFiles = [];
    for (const fname of ['.env', '.env.local', '.env.development']) {
      const full = join(ws, fname);
      if (existsSync(full)) envFiles.push(full);
    }

    // Check immediate 1-level child dirs for .env and sqlite files
    let rootEntries = [];
    try {
      rootEntries = readdirSync(ws, { withFileTypes: true });
    } catch {
      rootEntries = [];
    }

    let subDirScanned = 0;
    for (const ent of rootEntries) {
      if (ent.isFile() && SQLITE_EXTS.has(extname(ent.name).toLowerCase())) {
        const full = join(ws, ent.name);
        seenSqlitePaths.add(full);
      } else if (ent.isDirectory() && !ent.name.startsWith('.') && !SKIP_SCAN_DIRS.has(ent.name)) {
        subDirScanned++;
        if (subDirScanned > 16) continue;
        const sub = join(ws, ent.name);
        const subEnv = join(sub, '.env');
        if (existsSync(subEnv)) envFiles.push(subEnv);

        if (['data', 'db', 'database', 'storage', 'prisma'].includes(ent.name.toLowerCase())) {
          try {
            for (const subEnt of readdirSync(sub, { withFileTypes: true })) {
              if (subEnt.isFile() && SQLITE_EXTS.has(extname(subEnt.name).toLowerCase())) {
                seenSqlitePaths.add(join(sub, subEnt.name));
              }
            }
          } catch {
            // Skip unreadable subdir
          }
        }
      }
    }

    for (const envPath of envFiles) {
      try {
        const st = statSync(envPath);
        if (!st.isFile() || st.size > 256 * 1024) continue;
        const text = readFileSync(envPath, 'utf-8');
        const map = parseDotEnv(text);
        const found = extractConnectionsFromEnvMap(map, envPath, ws);
        for (const conn of found) {
          if (conn.driver === 'sqlite' && conn.filePath) {
            seenSqlitePaths.delete(conn.filePath); // prefer .env entry over duplicate bare file entry
          }
          if (!seenIds.has(conn.id)) {
            seenIds.add(conn.id);
            discovered.push(conn);
          }
        }
      } catch {
        // Ignore unreadable .env
      }
    }

    for (const dbFile of seenSqlitePaths) {
      if (!dbFile.startsWith(ws)) continue;
      const id = `file-${stableHash(dbFile)}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const rel = relative(ws, dbFile) || basename(dbFile);
      discovered.push({
        id,
        label: basename(dbFile),
        driver: 'sqlite',
        source: 'file',
        sourceFile: dbFile,
        sourceRel: rel,
        workspace: ws,
        host: '',
        port: 0,
        database: basename(dbFile),
        username: '',
        password: '',
        ssl: false,
        filePath: dbFile,
        hasPassword: false,
      });
    }
  }

  return discovered;
}

// Identity of the server/database a .env entry points at. Includes the password, so it never leaves this process.
function envTargetKey(c) {
  return JSON.stringify([c.driver, c.host, c.port, c.database, c.username, c.password, c.ssl, c.sslRejectUnauthorized, c.srv, c.options, c.filePath]);
}

export function sanitizeConnection(conn) {
  return {
    id: conn.id,
    label: conn.label,
    driver: conn.driver,
    source: conn.source,
    sourceRel: conn.sourceRel || '',
    workspace: conn.workspace || '',
    host: conn.host || '',
    port: conn.port || 0,
    database: conn.database || '',
    username: conn.username || '',
    ssl: Boolean(conn.ssl),
    sslRejectUnauthorized: Boolean(conn.sslRejectUnauthorized),
    filePath: conn.filePath || '',
    ...(conn.driver === 'mongodb' ? { srv: Boolean(conn.srv), options: conn.options || '' } : {}),
    hasPassword: Boolean(conn.hasPassword),
    readOnly: Boolean(conn.readOnly),
    envTag: conn.envTag || '',
    sshHostId: conn.sshHostId || '',
  };
}

export function parseSqlImportData(format, rawText, maxRows = 2000) {
  const raw = String(rawText || '').replace(/^\uFEFF/, '');
  if (!raw.trim()) throw new Error('Import content is empty.');
  if (format === 'json') {
    const trimmed = raw.trim();
    let docs;
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) throw new Error('JSON import must be an array of row objects.');
      docs = parsed;
    } else if (trimmed.startsWith('{') && !trimmed.includes('\n{')) {
      docs = [JSON.parse(trimmed)];
    } else {
      docs = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    }
    const rows = docs.filter((d) => d && typeof d === 'object' && !Array.isArray(d));
    if (!rows.length) throw new Error('No valid JSON objects found.');
    if (rows.length > maxRows) throw new Error(`Import capped at ${maxRows} rows per batch.`);
    const colSet = new Set();
    for (const r of rows) for (const k of Object.keys(r)) colSet.add(k);
    return { columns: [...colSet], rows };
  }

  // CSV / TSV / semicolon-delimited
  const firstLine = raw.split(/\r?\n/, 1)[0] || '';
  const delim = firstLine.includes('\t') ? '\t' : !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';
  const grid = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cell += '"';
          i++;
        } else inQuotes = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === delim) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && raw[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.length > 1 || row[0] !== '') grid.push(row);
      row = [];
      if (grid.length > maxRows + 1) throw new Error(`Import capped at ${maxRows} rows per batch.`);
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    if (row.length > 1 || row[0] !== '') grid.push(row);
  }
  if (grid.length < 2) throw new Error('CSV must include a header row and at least one data row.');
  const headers = grid[0].map((h) => String(h || '').trim());
  if (!headers.some(Boolean)) throw new Error('CSV header row has no column names.');
  const rows = grid.slice(1).map((r) => {
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      if (headers[c]) obj[headers[c]] = r[c] ?? '';
    }
    return obj;
  });
  return { columns: headers.filter(Boolean), rows };
}

// ---- Import parsers (pgAdmin servers.json, DBeaver data-sources.json, URI lines) ----
export function parseImportPayload(format, rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('Import content is empty.');

  if (format === 'uri') {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const items = [];
    for (const line of lines) {
      const parsed = parseConnectionUri(line);
      items.push({
        label: parsed.driver === 'sqlite' ? basename(parsed.filePath) : `${parsed.database || parsed.driver}@${parsed.host}`,
        ...parsed,
      });
    }
    if (!items.length) throw new Error('No valid database URIs found.');
    return items;
  }

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON content.');
  }

  const items = [];
  if (format === 'pgadmin' || (json && typeof json.Servers === 'object')) {
    const servers = json?.Servers || {};
    for (const s of Object.values(servers)) {
      if (!s || typeof s !== 'object' || !s.Host) continue;
      items.push({
        label: String(s.Name || `${s.MaintenanceDB || 'postgres'}@${s.Host}`).slice(0, 80),
        driver: 'postgres',
        host: String(s.Host),
        port: Number(s.Port) || 5432,
        database: String(s.MaintenanceDB || 'postgres'),
        username: String(s.Username || ''),
        password: '',
        ssl: ['require', 'verify-ca', 'verify-full'].includes(String(s.SSLMode || '').toLowerCase()),
        sslRejectUnauthorized: ['verify-ca', 'verify-full'].includes(String(s.SSLMode || '').toLowerCase()),
        filePath: '',
      });
    }
  } else if (format === 'dbeaver' || (json && typeof json.connections === 'object')) {
    const conns = json?.connections || {};
    for (const c of Object.values(conns)) {
      if (!c || typeof c !== 'object') continue;
      const prov = String(c.provider || c.driver || '').toLowerCase();
      const cfg = c.configuration || {};
      if (prov.includes('postgres')) {
        items.push({
          label: String(c.name || cfg.database || cfg.host || 'PostgreSQL').slice(0, 80),
          driver: 'postgres',
          host: String(cfg.host || 'localhost'),
          port: Number(cfg.port) || 5432,
          database: String(cfg.database || 'postgres'),
          username: String(cfg.user || ''),
          password: '',
          ssl: Boolean(cfg.handlers?.ssl?.enabled),
          filePath: '',
        });
      } else if (prov.includes('mysql') || prov.includes('mariadb')) {
        items.push({
          label: String(c.name || cfg.database || cfg.host || 'MySQL').slice(0, 80),
          driver: 'mysql',
          host: String(cfg.host || 'localhost'),
          port: Number(cfg.port) || 3306,
          database: String(cfg.database || ''),
          username: String(cfg.user || ''),
          password: '',
          ssl: Boolean(cfg.handlers?.ssl?.enabled),
          filePath: '',
        });
      } else if (prov.includes('redis')) {
        items.push({
          label: String(c.name || cfg.host || 'Redis').slice(0, 80),
          driver: 'redis',
          host: String(cfg.host || '127.0.0.1'),
          port: Number(cfg.port) || 6379,
          database: String(cfg.database || '0'),
          username: String(cfg.user || ''),
          password: '',
          ssl: Boolean(cfg.handlers?.ssl?.enabled),
          filePath: '',
        });
      } else if (prov.includes('sqlite') && cfg.database) {
        items.push({
          label: String(c.name || basename(String(cfg.database))).slice(0, 80),
          driver: 'sqlite',
          host: '',
          port: 0,
          database: basename(String(cfg.database)),
          username: '',
          password: '',
          ssl: false,
          filePath: resolve(String(cfg.database)),
        });
      }
    }
  }

  if (!items.length) {
    throw new Error('No supported PostgreSQL, MySQL, Redis, or SQLite connections found in file.');
  }
  return items;
}

// ---- Saved connections persistence (no plaintext passwords on disk) ----
function normalizeConnectionSpec(input) {
  let spec = {
    driver: input.driver,
    host: input.host || '',
    port: Number(input.port) || 0,
    database: input.database || '',
    username: input.username || '',
    password: input.password || '',
    ssl: Boolean(input.ssl),
    sslRejectUnauthorized: Boolean(input.sslRejectUnauthorized),
    filePath: input.filePath || '',
    srv: Boolean(input.srv),
    options: String(input.options || '').replace(/^\?/, ''),
  };

  if (input.uri && String(input.uri).trim()) {
    const parsed = parseConnectionUri(input.uri);
    spec = {
      ...parsed,
      password: input.password || parsed.password || '',
    };
  }

  if (!['postgres', 'sqlite', 'mysql', 'redis', 'mongodb'].includes(spec.driver)) {
    throw new Error('Driver must be "postgres", "mysql", "mongodb", "redis", or "sqlite".');
  }

  if (spec.driver === 'mongodb') {
    spec.host = String(spec.host || '').trim() || 'localhost';
    const multiHost = spec.srv || spec.host.includes(',') || /:\d+$/.test(spec.host);
    spec.port = multiHost ? 0 : Number(spec.port) || 27017;
    if (spec.port && (spec.port < 1 || spec.port > 65535)) throw new Error('Port must be between 1 and 65535.');
    spec.database = String(spec.database || '').trim();
    spec.username = String(spec.username || '').trim();
    spec.filePath = '';
    parseMongoUri(buildMongoUri({ ...spec, password: '' }));
  } else if (spec.driver === 'postgres' || spec.driver === 'mysql' || spec.driver === 'redis') {
    const defaultPort = spec.driver === 'mysql' ? 3306 : spec.driver === 'redis' ? 6379 : 5432;
    spec.host = String(spec.host || '').trim() || (spec.driver === 'redis' ? '127.0.0.1' : 'localhost');
    spec.port = Number(spec.port) || defaultPort;
    if (spec.port < 1 || spec.port > 65535) throw new Error('Port must be between 1 and 65535.');
    spec.database =
      String(spec.database || '').trim() ||
      (spec.driver === 'postgres' ? 'postgres' : spec.driver === 'redis' ? '0' : '');
    spec.username = String(spec.username || '').trim();
    spec.filePath = '';
  } else {
    const fp = String(spec.filePath || '').trim();
    if (!fp) throw new Error('SQLite file path is required.');
    spec.filePath = resolve(fp);
    spec.database = basename(spec.filePath);
    spec.host = '';
    spec.port = 0;
    spec.username = '';
    spec.ssl = false;
  }

  return spec;
}

export class DbConnectionStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = join(dataDir, 'db_connections.json');
  }

  _loadRaw() {
    try {
      if (!existsSync(this.filePath)) return [];
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
      return Array.isArray(parsed?.connections) ? parsed.connections : [];
    } catch {
      return [];
    }
  }

  _saveRaw(connections) {
    writeJsonAtomic(this.filePath, { version: 1, connections }, { mode: 0o600, dirMode: 0o700 });
  }

  listSaved() {
    return this._loadRaw().map((c) => sanitizeConnection({ ...c, source: 'saved', ...this.getPrefs(c.id) }));
  }

  // Per-connection safety preferences (read-only lock, environment tag). Kept apart from db_connections.json so
  // auto-detected .env connections can carry them too.
  _prefsPath() {
    return join(this.dataDir, 'db_conn_prefs.json');
  }

  _loadPrefs() {
    try {
      const p = this._prefsPath();
      if (!existsSync(p)) return {};
      const parsed = JSON.parse(readFileSync(p, 'utf-8'));
      return parsed && typeof parsed.prefs === 'object' && parsed.prefs ? parsed.prefs : {};
    } catch {
      return {};
    }
  }

  getPrefs(id) {
    const p = this._loadPrefs()[id];
    return { readOnly: Boolean(p?.readOnly), envTag: ENV_TAGS.has(p?.envTag) ? p.envTag : '' };
  }

  setPrefs(id, { readOnly, envTag } = {}) {
    if (!id || !SAFE_ID_RE.test(String(id))) throw new Error('Invalid connection id.');
    const all = this._loadPrefs();
    const cur = all[id] || {};
    const next = {
      readOnly: readOnly === undefined ? Boolean(cur.readOnly) : Boolean(readOnly),
      envTag: envTag === undefined ? cur.envTag || '' : ENV_TAGS.has(envTag) ? envTag : '',
    };
    if (!next.readOnly && !next.envTag) delete all[id];
    else all[id] = next;
    writeJsonAtomic(this._prefsPath(), { version: 1, prefs: all }, { mode: 0o600, dirMode: 0o700 });
    return this.getPrefs(id);
  }

  findSavedById(id) {
    const found = this._loadRaw().find((c) => c.id === id);
    return found ? { ...found, source: 'saved' } : null;
  }

  saveConnection(input) {
    const spec = normalizeConnectionSpec(input);

    const label =
      String(input.label || '').trim() ||
      (spec.driver === 'sqlite'
        ? basename(spec.filePath)
        : spec.driver === 'redis'
          ? `redis@${spec.host}:${spec.port}/${spec.database}`
          : spec.driver === 'mongodb'
            ? `${spec.database || 'mongo'}@${spec.host.split(',')[0]}`
            : `${spec.database || spec.driver}@${spec.host}`);

    const list = this._loadRaw();
    const id = input.id && SAFE_ID_RE.test(input.id) ? input.id : `db-${randomBytes(6).toString('hex')}`;
    const existingIdx = list.findIndex((c) => c.id === id);
    const existing = existingIdx >= 0 ? list[existingIdx] : null;

    let hasPassword = Boolean(existing?.hasPassword);
    if (input.clearPassword) {
      deleteDbPassword(id);
      hasPassword = false;
    } else if (spec.driver !== 'sqlite' && spec.password) {
      setDbPassword(id, spec.password);
      hasPassword = true;
    } else if (spec.driver === 'sqlite') {
      if (existing?.hasPassword) deleteDbPassword(id);
      hasPassword = false;
    }

    const record = {
      id,
      label: label.slice(0, 80),
      driver: spec.driver,
      source: 'saved',
      host: spec.host,
      port: spec.port,
      database: spec.database,
      username: spec.username,
      ssl: spec.ssl,
      sslRejectUnauthorized: Boolean(spec.sslRejectUnauthorized),
      filePath: spec.filePath,
      ...(spec.driver === 'mongodb' ? { srv: Boolean(spec.srv), options: spec.options || '' } : {}),
      ...(spec.driver !== 'sqlite' && input.sshHostId && SAFE_ID_RE.test(String(input.sshHostId))
        ? { sshHostId: String(input.sshHostId) }
        : {}),
      hasPassword,
    };

    if (input.readOnly !== undefined || input.envTag !== undefined) {
      this.setPrefs(id, { readOnly: input.readOnly, envTag: input.envTag });
    }

    if (existingIdx >= 0) list[existingIdx] = record;
    else list.push(record);
    this._saveRaw(list);
    return sanitizeConnection({ ...record, ...this.getPrefs(id) });
  }

  deleteConnection(id) {
    const list = this._loadRaw();
    const next = list.filter((c) => c.id !== id);
    if (next.length === list.length) throw new Error('Saved database connection not found.');
    this._saveRaw(next);
    deleteDbPassword(id);
    try {
      this.setPrefs(id, { readOnly: false, envTag: '' });
    } catch {
      // ignore
    }
    return { deleted: id };
  }

  importMany(format, rawText) {
    const parsed = parseImportPayload(format, rawText);
    const saved = [];
    for (const item of parsed) {
      saved.push(this.saveConnection(item));
    }
    return { imported: saved.length, connections: saved };
  }
}

// ---- Query history + saved queries (per connection, kept in dataDir) ----
export class DbHistoryStore {
  constructor(dataDir) {
    this.filePath = join(dataDir, 'db_history.json');
    this._cache = null;
  }

  _load() {
    if (this._cache) return this._cache;
    let data = { version: 1, history: {}, saved: [] };
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
        if (parsed && typeof parsed === 'object') {
          data = {
            version: 1,
            history: parsed.history && typeof parsed.history === 'object' ? parsed.history : {},
            saved: Array.isArray(parsed.saved) ? parsed.saved : [],
          };
        }
      }
    } catch {
      // corrupt file: start fresh
    }
    this._cache = data;
    return data;
  }

  _save() {
    writeJsonAtomic(this.filePath, this._cache, { mode: 0o600, dirMode: 0o700 });
  }

  list(connId) {
    const data = this._load();
    return {
      history: (data.history[connId] || []).slice(),
      saved: data.saved.filter((q) => !q.connId || q.connId === connId),
    };
  }

  add(connId, { sql, ok = true, durationMs = null, rows = null, error = null, db = null } = {}) {
    const text = String(sql || '').trim();
    if (!connId || !text || text.length > 50_000) return;
    const data = this._load();
    const list = (data.history[connId] || []).filter((h) => h.sql !== text);
    list.unshift({
      sql: text,
      at: Date.now(),
      ok: Boolean(ok),
      ...(durationMs != null ? { ms: durationMs } : {}),
      ...(rows != null ? { rows } : {}),
      ...(error ? { error: String(error).slice(0, 200) } : {}),
      ...(db ? { db } : {}),
    });
    data.history[connId] = list.slice(0, HISTORY_PER_CONN);
    try {
      this._save();
    } catch {
      // history is best-effort
    }
  }

  clear(connId) {
    const data = this._load();
    delete data.history[connId];
    this._save();
    return this.list(connId);
  }

  saveQuery({ id, name, sql, connId = null, driver = '' }) {
    const text = String(sql || '').trim();
    if (!text) throw new Error('Query is empty.');
    const data = this._load();
    const label = String(name || '').trim().slice(0, 80) || text.split('\n')[0].slice(0, 60);
    const existing = id ? data.saved.find((q) => q.id === id) : null;
    if (existing) {
      Object.assign(existing, { name: label, sql: text, at: Date.now() });
    } else {
      if (data.saved.length >= MAX_SAVED_QUERIES) throw new Error(`At most ${MAX_SAVED_QUERIES} saved queries.`);
      data.saved.push({ id: `q-${randomBytes(5).toString('hex')}`, name: label, sql: text, connId: connId || null, driver, at: Date.now() });
    }
    this._save();
    return this.list(connId);
  }

  deleteQuery(id, connId) {
    const data = this._load();
    data.saved = data.saved.filter((q) => q.id !== id);
    this._save();
    return this.list(connId);
  }
}

function formatSqliteLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'bigint') return String(val);
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return `X'${Buffer.from(val).toString('hex')}'`;
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

function bindSqliteParams(sql, params) {
  if (!params || params.length === 0) return sql;
  let idx = 0;
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
    } else if (ch === '?' && !inSingle && !inDouble && idx < params.length) {
      out += formatSqliteLiteral(params[idx++]);
    } else {
      out += ch;
    }
  }
  return out;
}

let cachedSqliteCli = undefined;
function findSqliteCli() {
  if (cachedSqliteCli !== undefined) return cachedSqliteCli;
  if (process.platform !== 'win32' && existsSync('/usr/bin/sqlite3')) {
    cachedSqliteCli = '/usr/bin/sqlite3';
    return cachedSqliteCli;
  }
  const bin = process.platform === 'win32' ? 'sqlite3.exe' : 'sqlite3';
  const res = spawnSync(bin, ['--version'], { stdio: 'ignore', timeout: 2000 });
  cachedSqliteCli = !res.error && res.status === 0 ? bin : null;
  return cachedSqliteCli;
}

export class CliSqliteDatabaseSync {
  constructor(filePath, { readOnly = false } = {}) {
    this.filePath = filePath;
    this.readOnly = Boolean(readOnly);
    this.sqliteBin = findSqliteCli() || (process.platform === 'win32' ? 'sqlite3.exe' : 'sqlite3');
    this._batchAls = new AsyncLocalStorage();
    if (!this.readOnly && filePath && filePath !== ':memory:' && !existsSync(filePath)) {
      writeFileSync(filePath, '');
    }
  }

  // Async (unlike node:sqlite): a sync spawn here would block the whole server event loop, terminals included.
  _run(args, input) {
    const finalArgs = this.readOnly ? ['-readonly', ...args] : args;
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.sqliteBin,
        finalArgs,
        { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024, timeout: 15000 },
        (err, stdout) =>
          err
            ? reject(
                friendlyCliError(
                  err,
                  this.sqliteBin,
                  'Install sqlite3 on PATH or use Node.js 22.5+ (node:sqlite).',
                ),
              )
            : resolve(stdout.trim()),
      );
      child.stdin.on('error', () => {}); // early exit surfaces through the callback
      child.stdin.end(input);
    });
  }

  async exec(sql) {
    const batch = this._activeBatch();
    if (batch) {
      batch.push(String(sql));
      return;
    }
    await this._run([this.filePath], `${sql}\n`);
  }

  _activeBatch() {
    const store = this._batchAls.getStore();
    return store && store.db === this ? store.statements : null;
  }

  async execTxnBatch(statements, { json = false } = {}) {
    if (!statements.length) return json ? [] : '';
    const script = `BEGIN IMMEDIATE;\n${statements.map((s) => `${String(s).replace(/;\s*$/, '')};`).join('\n')}\nCOMMIT;\n`;
    const args = ['-bail', ...(json ? ['-json'] : []), this.filePath];
    const stdout = await this._run(args, script);
    if (!json) return stdout;
    return stdout ? JSON.parse(stdout) : [];
  }

  async runInTransaction(fn) {
    const existing = this._activeBatch();
    if (existing) return fn();
    const statements = [];
    const out = await this._batchAls.run({ db: this, statements }, fn);
    if (statements.length) await this.execTxnBatch(statements);
    return out;
  }

  prepare(sql) {
    const db = this;
    const isReader = isReadOnlySql(sql) || /\bRETURNING\b/i.test(sql);
    return {
      isReader,
      async all(...params) {
        const bound = bindSqliteParams(sql, params);
        const stdout = await db._run(['-json', db.filePath], `${bound};\n`);
        if (!stdout) return [];
        return JSON.parse(stdout);
      },
      async get(...params) {
        return (await this.all(...params))[0];
      },
      async run(...params) {
        const bound = bindSqliteParams(sql, params);
        const batch = db._activeBatch();
        if (batch) {
          batch.push(bound);
          return { changes: 1, lastInsertRowid: 0 };
        }
        const stdout = await db._run(
          ['-json', db.filePath],
          `${bound};\nSELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid;\n`,
        );
        if (!stdout) return { changes: 0, lastInsertRowid: 0 };
        const parsed = JSON.parse(stdout);
        const row = Array.isArray(parsed) ? parsed[parsed.length - 1] : {};
        return {
          changes: Number(row?.changes ?? 0),
          lastInsertRowid: Number(row?.lastInsertRowid ?? 0),
        };
      },
    };
  }

  close() {}
}

export async function loadSqliteModule() {
  try {
    return await import('node:sqlite');
  } catch (err) {
    if (findSqliteCli()) {
      return { DatabaseSync: CliSqliteDatabaseSync };
    }
    throw new Error(
      `SQLite driver requires Node.js 22.5+ with node:sqlite or sqlite3 CLI (running ${process.version}). ${err?.message || ''}`.trim(),
    );
  }
}

// ---- Lazy DB driver manager (pg + mysql2 + redis + node:sqlite / sqlite3 CLI fallback) ----
function pgLiteral(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

export function friendlyMongoError(err) {
  const msg = String(err?.message || err || 'MongoDB error');
  if (/ECONNREFUSED|Server selection timed out|connect ETIMEDOUT/i.test(msg)) {
    return `Cannot reach MongoDB (${msg.split('\n')[0]}). Check host/port, VPN, and that mongod is running.`;
  }
  if (/Authentication failed|auth failed|bad auth/i.test(msg)) {
    return 'MongoDB authentication failed. Check username/password and authSource (often authSource=admin).';
  }
  if (/E11000/.test(msg)) return `Duplicate key: ${msg.replace(/^.*E11000/, 'E11000')}`;
  return msg;
}

/** Split a mongosh script into commands: on top-level ";" or new lines that start a new command. */
export function splitMongoScript(text) {
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  const src = String(text || '');
  const flush = () => {
    const t = cur.trim();
    if (t && !/^\/\//.test(t)) out.push(t);
    cur = '';
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') {
        cur += src[++i] ?? '';
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/' && depth === 0 && !cur.trim()) {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    if (depth === 0 && ch === ';') {
      flush();
      continue;
    }
    if (depth === 0 && ch === '\n') {
      const rest = src.slice(i + 1).replace(/^\s+/, '');
      if (cur.trim() && !rest.startsWith('.')) {
        flush();
        continue;
      }
    }
    cur += ch;
  }
  flush();
  return out;
}

function inferSchemaRelations(nodes, explicitRelations) {
  const keyOf = (sch, tbl) => `${sch || ''}.${tbl}`;
  const explicitColsByTable = new Map();
  for (const r of explicitRelations) {
    const fk = keyOf(r.fromSchema, r.from);
    if (!explicitColsByTable.has(fk)) explicitColsByTable.set(fk, new Set());
    for (const col of String(r.label || '').split(',').map((s) => s.trim()).filter(Boolean)) {
      explicitColsByTable.get(fk).add(col.toLowerCase());
    }
  }

  // Index tables by schema for fast, collision-safe matching
  const bySchema = new Map();
  for (const n of nodes) {
    const sch = n.schema || '';
    if (!bySchema.has(sch)) bySchema.set(sch, []);
    bySchema.get(sch).push(n);
  }

  const inferred = [];
  const seenEdge = new Set(explicitRelations.map((r) => `${keyOf(r.fromSchema, r.from)}->${keyOf(r.toSchema, r.to)}:${r.label}`));

  for (const [sch, schNodes] of bySchema.entries()) {
    // Map unique single-column PK names (excluding generic "id") -> target table
    const pkOwners = new Map();
    const tableByName = new Map();
    for (const n of schNodes) {
      tableByName.set(n.name.toLowerCase(), n);
      const pks = (n.columns || []).filter((c) => c.pk);
      if (pks.length === 1) {
        const pkName = pks[0].name.toLowerCase();
        if (pkName && pkName !== 'id') {
          if (!pkOwners.has(pkName)) pkOwners.set(pkName, []);
          pkOwners.get(pkName).push(n);
        }
      }
    }
    const uniquePkTarget = new Map();
    const suffixPkTargets = [];
    for (const [pkName, owners] of pkOwners.entries()) {
      if (owners.length === 1) {
        uniquePkTarget.set(pkName, owners[0]);
        if (pkName.length >= 5) suffixPkTargets.push([`_${pkName}`, owners[0]]);
      }
    }
    // Prefer longer PK suffixes first (e.g. _custom_elemen_data_id before _data_id)
    suffixPkTargets.sort((a, b) => b[0].length - a[0].length);

    const matchTableByBase = (base) => {
      if (!base || base.length < 2) return null;
      const cands = [base, `${base}s`, `${base}es`];
      if (base.endsWith('y')) cands.push(`${base.slice(0, -1)}ies`);
      for (const c of cands) {
        if (tableByName.has(c)) return tableByName.get(c);
      }
      // Match module-prefixed tables like gis_analisa from base "analisa" if unambiguous
      const suffixMatches = schNodes.filter((n) => {
        const ln = n.name.toLowerCase();
        return cands.some((c) => ln.endsWith(`_${c}`));
      });
      return suffixMatches.length === 1 ? suffixMatches[0] : null;
    };

    for (const src of schNodes) {
      const explicitCols = explicitColsByTable.get(keyOf(src.schema, src.name));
      for (const col of src.columns || []) {
        if (col.pk) continue;
        const colLow = String(col.name || '').toLowerCase();
        if (!colLow || explicitCols?.has(colLow)) continue;

        let target = null;
        if (uniquePkTarget.has(colLow)) {
          target = uniquePkTarget.get(colLow);
        } else if (colLow.endsWith('_id') && colLow.length > 3) {
          const base = colLow.slice(0, -3);
          target = matchTableByBase(base);
          if (!target) {
            for (const [sfx, owner] of suffixPkTargets) {
              if (colLow.endsWith(sfx) && owner !== src) {
                target = owner;
                break;
              }
            }
          }
        }
        if (!target || target === src) continue;
        const edgeKey = `${keyOf(src.schema, src.name)}->${keyOf(target.schema, target.name)}:${col.name}`;
        if (seenEdge.has(edgeKey)) continue;
        seenEdge.add(edgeKey);
        const targetPk = (target.columns || []).find((c) => c.pk)?.name || '';
        inferred.push({
          fromSchema: src.schema,
          from: src.name,
          toSchema: target.schema,
          to: target.name,
          fromColumns: [col.name],
          toColumns: targetPk ? [targetPk] : [],
          toColumn: targetPk,
          label: col.name,
          inferred: true,
        });
      }
    }
  }
  return inferred;
}

export class DbManager {
  constructor(store, { hostStore = null, knownHostsFile = null } = {}) {
    this.store = store;
    this.hostStore = hostStore;
    this.knownHostsFile = knownHostsFile;
    this.envCache = new Map(); // id -> full discovered connection (with sourceFile)
    this.activeClients = new Map(); // id -> { driver, client, timer, connectedAt }
    this._connecting = new Map(); // id -> in-flight connect promise
    this._txnLocks = new Map(); // lockKey -> { tail, waitPromise, waitResolve, inFlight, drainResolve }
    this._txnAls = new AsyncLocalStorage();
    this._redisMonitors = new Map(); // sessionId -> monitor session
    this._monitorSeq = 1;
    this._redisDbOverride = new Map(); // connId -> db index chosen in the UI (Redis SELECT)
    this._pgMod = null;
    this._mysqlMod = null;
    this._sqliteMod = null;
  }

  async _loadPg() {
    if (!this._pgMod) {
      this._pgMod = await import('pg');
    }
    return this._pgMod;
  }

  async _loadMysql() {
    if (!this._mysqlMod) {
      this._mysqlMod = await import('mysql2/promise');
    }
    return this._mysqlMod;
  }

  async _loadSqlite() {
    if (!this._sqliteMod) {
      this._sqliteMod = await loadSqliteModule();
    }
    return this._sqliteMod;
  }

  _isConnConnected(connId) {
    if (this.activeClients.has(connId)) return true;
    for (const entry of this.activeClients.values()) {
      if (entry.baseConnId === connId) return true;
    }
    return false;
  }

  _pgDbName(conn, database = '') {
    return String(database || '').trim() || conn.database || 'postgres';
  }

  _pgClientKey(conn, dbName) {
    const defDb = this._pgDbName(conn);
    return dbName === defDb ? conn.id : `${conn.id}\0pg\0${dbName}`;
  }

  _closeTunnelIfUnused(tunnel) {
    if (!tunnel) return;
    for (const entry of this.activeClients.values()) {
      if (entry.tunnel === tunnel) return;
    }
    try {
      tunnel.close();
    } catch {}
  }

  listConnections(workspaces = []) {
    const discovered = discoverWorkspaceConnections(workspaces);
    this.envCache.clear();
    for (const c of discovered) {
      this.envCache.set(c.id, c);
    }
    const saved = this.store.listSaved();
    const withRuntime = (c) => {
      const override = c.driver === 'redis' ? this._redisDbOverride.get(c.id) : undefined;
      return {
        ...c,
        ...(override !== undefined ? { database: override, configuredDatabase: c.database } : {}),
        connected: this._isConnConnected(c.id),
      };
    };
    // Services often share one server/database; targetId lets the sidebar show those .env entries as one row
    const targetIds = new Map();
    const targetIdOf = (c) => {
      const key = envTargetKey(c);
      if (!targetIds.has(key)) targetIds.set(key, c.id);
      return targetIds.get(key);
    };
    const all = [
      ...discovered.map((c) => withRuntime({ ...sanitizeConnection({ ...c, ...this.store.getPrefs(c.id) }), targetId: targetIdOf(c) })),
      ...saved.map(withRuntime),
    ];
    return {
      connections: all,
      nodeVersion: process.version,
      sqliteSupported:
        Number(process.versions.node.split('.')[0]) >= 22 || Boolean(findSqliteCli()),
    };
  }

  _resolveConnection(connId, workspaces = []) {
    const base = this._resolveConnectionBase(connId, workspaces);
    const prefs = this.store.getPrefs?.(base.id) || {};
    const override = base.driver === 'redis' ? this._redisDbOverride.get(base.id) : undefined;
    return { ...base, ...prefs, ...(override !== undefined ? { database: override } : {}) };
  }

  _assertWritable(conn, what = 'change data') {
    if (conn.readOnly) {
      throw new Error(`"${conn.label || conn.id}" is locked as read-only, so Sidekick will not ${what}. Unlock it from the connection's context menu.`);
    }
  }

  _resolveConnectionBase(connId, workspaces = []) {
    if (!connId) throw new Error('Connection ID is required.');
    // Saved connection: fetch password lazily from Keychain
    const saved = this.store.findSavedById(connId);
    if (saved) {
      const password = saved.hasPassword ? getDbPassword(saved.id) || '' : '';
      return { ...saved, password };
    }
    // Discovered .env / file connection: scan workspace only on cache miss (re-read sourceFile below for .env edits)
    if (!this.envCache.has(connId) && workspaces?.length) {
      const fresh = discoverWorkspaceConnections(workspaces);
      for (const c of fresh) this.envCache.set(c.id, c);
    }
    const cached = this.envCache.get(connId);
    if (!cached) {
      throw new Error('Database connection not found. Refresh the Database panel and try again.');
    }
    // Re-read .env dynamically for env-sourced connections
    if (cached.source === 'env' && cached.sourceFile && existsSync(cached.sourceFile)) {
      try {
        const map = parseDotEnv(readFileSync(cached.sourceFile, 'utf-8'));
        const reparsed = extractConnectionsFromEnvMap(map, cached.sourceFile, cached.workspace);
        const match = reparsed.find((c) => c.id === connId);
        if (match) {
          this.envCache.set(connId, match);
          return match;
        }
      } catch {
        // Fallback to cached snapshot
      }
    }
    return cached;
  }

  _touchIdleTimer(connId) {
    const entry = this.activeClients.get(connId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      this.disconnect(connId).catch(() => {});
    }, dbLimits.get().idleDisconnectMs);
    entry.timer.unref?.();
  }

  async _openSshTunnel(conn) {
    if (!conn.sshHostId) return null;
    if (conn.driver === 'sqlite') throw new Error('SSH tunnels are not applicable to SQLite files.');
    if (conn.driver === 'mongodb' && conn.srv) {
      throw new Error('SSH tunnel cannot be used with MongoDB +srv DNS seed lists. Use a direct host:port instead.');
    }
    const host = this.hostStore?.findById?.(conn.sshHostId);
    if (!host) throw new Error(`SSH tunnel host "${conn.sshHostId}" was not found.`);
    const clean = validateHostFields({ ...host, proxyJump: '' });
    const defaultPort = conn.driver === 'mysql' ? 3306 : conn.driver === 'redis' ? 6379 : conn.driver === 'mongodb' ? 27017 : 5432;
    const rawHost = String(conn.host || '127.0.0.1').split(',')[0].trim();
    const hostPortMatch = rawHost.match(/^(.+):(\d+)$/);
    const targetHost = hostPortMatch ? hostPortMatch[1] : rawHost || '127.0.0.1';
    const targetPort = Number(conn.port) || (hostPortMatch ? Number(hostPortMatch[2]) : defaultPort);

    const { Client } = await import('ssh2');
    const check = createHostVerifier(
      clean.hostname,
      clean.port,
      this.knownHostsFile ? { file: this.knownHostsFile } : {},
    );
    const sshCfg = {
      host: clean.hostname,
      port: clean.port,
      username: clean.username || userInfo().username,
      readyTimeout: dbLimits.get().connectTimeoutMs,
      hostVerifier: check.verifier,
      ...buildAuthConfig(clean, host),
    };
    const ssh = new Client();
    await new Promise((resolvePromise, reject) => {
      const onErr = (err) => {
        const msg =
          check.result.message && check.result.status !== 'known' && check.result.status !== 'added'
            ? check.result.message
            : err.message;
        reject(new Error(`SSH tunnel ${clean.hostname}:${clean.port}: ${msg}`));
      };
      ssh.once('ready', () => {
        ssh.off('error', onErr);
        ssh.on('error', () => {});
        resolvePromise();
      });
      ssh.once('error', onErr);
      ssh.connect(sshCfg);
    });

    const sockets = new Set();
    const server = net.createServer((sock) => {
      sockets.add(sock);
      sock.once('close', () => sockets.delete(sock));
      sock.on('error', () => {});
      ssh.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, stream) => {
        if (err) {
          sock.destroy();
          return;
        }
        stream.on('error', () => sock.destroy());
        sock.pipe(stream).pipe(sock);
      });
    });

    try {
      await new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolvePromise();
        });
      });
    } catch (err) {
      try {
        ssh.end();
      } catch {}
      throw err;
    }

    const addr = server.address();
    const localPort = typeof addr === 'object' && addr ? addr.port : 0;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {}
      }
      sockets.clear();
      try {
        server.close();
      } catch {}
      try {
        ssh.end();
      } catch {}
    };
    ssh.once('close', close);
    return {
      host: '127.0.0.1',
      port: localPort,
      closed: () => closed,
      close,
    };
  }

  _tunneledConn(conn, tunnel) {
    if (!tunnel) return conn;
    return {
      ...conn,
      host: tunnel.host,
      port: tunnel.port,
      ...(conn.driver === 'mongodb' ? { srv: false } : {}),
    };
  }

  async _connectDedup(connId, driver, isAlive, openFn) {
    const existing = this.activeClients.get(connId);
    if (existing && existing.driver === driver && (!existing.tunnel || !existing.tunnel.closed()) && isAlive(existing)) {
      this._touchIdleTimer(connId);
      return existing.client;
    }
    const inflight = this._connecting.get(connId);
    if (inflight) return inflight;
    const p = (async () => {
      const stale = this.activeClients.get(connId);
      if (stale) await this.disconnect(connId);
      const entry = await openFn();
      this.activeClients.set(connId, entry);
      this._touchIdleTimer(connId);
      return entry.client;
    })().finally(() => {
      if (this._connecting.get(connId) === p) this._connecting.delete(connId);
    });
    this._connecting.set(connId, p);
    return p;
  }

  async _openPgClient(conn) {
    const pg = await this._loadPg();
    const Client = pg.Client || pg.default?.Client;
    const client = new Client({
      host: conn.host || 'localhost',
      port: conn.port || 5432,
      database: conn.database || 'postgres',
      user: conn.username || undefined,
      password: conn.password ?? '',
      ssl: conn.ssl ? { rejectUnauthorized: Boolean(conn.sslRejectUnauthorized) } : false,
      connectionTimeoutMillis: dbLimits.get().connectTimeoutMs,
      statement_timeout: dbLimits.get().statementTimeoutMs,
      query_timeout: dbLimits.get().statementTimeoutMs,
      types: {
        // date, time, timestamp, timestamptz, timetz: show exactly what the server stores
        getTypeParser: (oid, format) =>
          [1082, 1083, 1114, 1184, 1266].includes(oid) && format !== 'binary'
            ? (v) => v
            : (pg.types || pg.default?.types).getTypeParser(oid, format),
      },
    });
    await client.connect();
    return client;
  }

  async _acquirePgTunnel(conn) {
    for (const entry of this.activeClients.values()) {
      if (entry.baseConnId === conn.id && entry.tunnel && !entry.tunnel.closed()) {
        return entry.tunnel;
      }
    }
    return this._openSshTunnel(conn);
  }

  _lockKey(conn, database = '') {
    if (conn.driver === 'postgres') {
      return this._pgClientKey(conn, this._pgDbName(conn, database));
    }
    return conn.id;
  }

  _txnState(lockKey) {
    let st = this._txnLocks.get(lockKey);
    if (!st) {
      st = { tail: Promise.resolve(), waitPromise: null, waitResolve: null, inFlight: 0, drainResolve: null };
      this._txnLocks.set(lockKey, st);
    }
    return st;
  }

  _isInOwnTxn(lockKey) {
    const owned = this._txnAls.getStore();
    return Boolean(owned && owned.has(lockKey));
  }

  async _waitTxnTurn(lockKey) {
    if (this._isInOwnTxn(lockKey)) return;
    while (true) {
      const st = this._txnLocks.get(lockKey);
      if (!st || !st.waitPromise) return;
      await st.waitPromise;
    }
  }

  _wrapClientForTxn(client, lockKey) {
    if (!client || client.__skTxnKey === lockKey || typeof client.query !== 'function') return client;
    const origQuery = client.query.bind(client);
    client.__skTxnKey = lockKey;
    client.query = async (...args) => {
      await this._waitTxnTurn(lockKey);
      const st = this._txnState(lockKey);
      st.inFlight += 1;
      try {
        return await origQuery(...args);
      } finally {
        st.inFlight -= 1;
        if (st.inFlight === 0 && st.drainResolve) {
          const resolve = st.drainResolve;
          st.drainResolve = null;
          resolve();
        }
      }
    };
    return client;
  }

  async _withTxnLock(lockKey, fn) {
    const prev = this._txnAls.getStore();
    if (prev && prev.has(lockKey)) return fn();
    const st = this._txnState(lockKey);
    let nextTail;
    const run = st.tail.then(async () => {
      st.waitPromise = new Promise((res) => {
        st.waitResolve = res;
      });
      if (st.inFlight > 0) {
        await new Promise((res) => {
          st.drainResolve = res;
        });
      }
      const nextStore = new Set(prev || []);
      nextStore.add(lockKey);
      try {
        return await this._txnAls.run(nextStore, fn);
      } finally {
        const res = st.waitResolve;
        st.waitResolve = null;
        st.waitPromise = null;
        res?.();
        if (this._txnLocks.get(lockKey) === st && st.tail === nextTail && st.inFlight === 0) {
          this._txnLocks.delete(lockKey);
        }
      }
    });
    nextTail = run.catch(() => {});
    st.tail = nextTail;
    return run;
  }

  async _getPgClient(conn, database = '') {
    const dbName = this._pgDbName(conn, database);
    const cacheKey = this._pgClientKey(conn, dbName);
    await this._waitTxnTurn(cacheKey);
    const client = await this._connectDedup(cacheKey, 'postgres', (e) => !e.broken, async () => {
      const tunnel = await this._acquirePgTunnel(conn);
      let client;
      try {
        client = await this._openPgClient(this._tunneledConn({ ...conn, database: dbName }, tunnel));
      } catch (err) {
        this._closeTunnelIfUnused(tunnel);
        throw err;
      }
      const entry = {
        baseConnId: conn.id,
        database: dbName,
        driver: 'postgres',
        client,
        tunnel,
        timer: null,
        broken: false,
        connectedAt: Date.now(),
      };
      const drop = () => {
        entry.broken = true;
        if (this.activeClients.get(cacheKey) === entry) this.activeClients.delete(cacheKey);
        if (entry.timer) clearTimeout(entry.timer);
        this._closeTunnelIfUnused(tunnel);
      };
      client.on('error', drop);
      client.on('end', drop);
      return entry;
    });
    return this._wrapClientForTxn(client, cacheKey);
  }

  async _getSqliteDb(conn) {
    await this._waitTxnTurn(conn.id);
    return this._connectDedup(conn.id, 'sqlite', () => true, async () => {
      const fp = conn.filePath;
      if (!fp || !existsSync(fp) || !statSync(fp).isFile()) {
        throw new Error(`SQLite database file not found: ${fp || '(empty path)'}`);
      }
      const { DatabaseSync } = await this._loadSqlite();
      const db = new DatabaseSync(fp);
      return { driver: 'sqlite', client: db, timer: null, broken: false, connectedAt: Date.now() };
    });
  }

  /** Opens a separate, uncached handle that SQLite itself refuses to write through. */
  async _openReadOnlySqliteDb(conn) {
    const fp = conn.filePath;
    if (!fp || !existsSync(fp) || !statSync(fp).isFile()) {
      throw new Error(`SQLite database file not found: ${fp || '(empty path)'}`);
    }
    const { DatabaseSync } = await this._loadSqlite();
    const db = new DatabaseSync(fp, { readOnly: true });
    // node:sqlite < 22.12 ignores readOnly; query_only blocks writes on that connection either way.
    // (The CLI fallback passes -readonly per call instead.)
    if (!(db instanceof CliSqliteDatabaseSync)) db.exec('PRAGMA query_only = ON;');
    return db;
  }

  /** Runs fn inside a READ ONLY transaction that is always rolled back. */
  async _inReadOnlyTxn(driver, client, fn) {
    const begin = driver === 'mysql' ? 'START TRANSACTION READ ONLY' : 'BEGIN TRANSACTION READ ONLY';
    await client.query(begin);
    try {
      return await fn();
    } finally {
      await client.query('ROLLBACK').catch(() => {});
    }
  }

  async _openMysqlClient(conn, { multipleStatements = true } = {}) {
    const mysql = await this._loadMysql();
    const createConnection = mysql.createConnection || mysql.default?.createConnection;
    return createConnection({
      host: conn.host || 'localhost',
      port: conn.port || 3306,
      database: conn.database || undefined,
      user: conn.username || undefined,
      password: conn.password ?? '',
      ssl: conn.ssl ? { rejectUnauthorized: Boolean(conn.sslRejectUnauthorized) } : undefined,
      connectTimeout: dbLimits.get().connectTimeoutMs,
      multipleStatements,
      dateStrings: true,
    });
  }

  async _getMysqlClient(conn) {
    await this._waitTxnTurn(conn.id);
    const client = await this._connectDedup(conn.id, 'mysql', (e) => !e.broken, async () => {
      const tunnel = await this._openSshTunnel(conn);
      let client;
      try {
        client = await this._openMysqlClient(this._tunneledConn(conn, tunnel), { multipleStatements: true });
      } catch (err) {
        tunnel?.close();
        throw err;
      }
      const entry = { driver: 'mysql', client, tunnel, timer: null, broken: false, connectedAt: Date.now() };
      client.on('error', () => {
        entry.broken = true;
        if (this.activeClients.get(conn.id) === entry) this.activeClients.delete(conn.id);
        if (entry.timer) clearTimeout(entry.timer);
        tunnel?.close();
      });
      client.on('end', () => {
        entry.broken = true;
        if (this.activeClients.get(conn.id) === entry) this.activeClients.delete(conn.id);
        if (entry.timer) clearTimeout(entry.timer);
        tunnel?.close();
      });
      return entry;
    });
    return this._wrapClientForTxn(client, conn.id);
  }

  async _getRedisClient(conn) {
    return this._connectDedup(conn.id, 'redis', (e) => !e.broken && !e.client.closed, async () => {
      const tunnel = await this._openSshTunnel(conn);
      const target = this._tunneledConn(conn, tunnel);
      const client = new RedisClient({
        host: target.host || '127.0.0.1',
        port: target.port || 6379,
        username: target.username || '',
        password: target.password ?? '',
        database: target.database || '0',
        tls: Boolean(target.ssl),
        rejectUnauthorized: Boolean(target.sslRejectUnauthorized),
        timeoutMs: dbLimits.get().connectTimeoutMs,
      });
      const entry = { driver: 'redis', client, tunnel, timer: null, broken: false, connectedAt: Date.now() };
      client.onError = () => {
        entry.broken = true;
        if (this.activeClients.get(conn.id) === entry) this.activeClients.delete(conn.id);
        if (entry.timer) clearTimeout(entry.timer);
        tunnel?.close();
      };
      try {
        await client.connect();
      } catch (err) {
        tunnel?.close();
        throw err;
      }
      return entry;
    });
  }

  async _getMongoClient(conn) {
    const mongo = await loadMongoModule();
    const client = await this._connectDedup(conn.id, 'mongodb', (e) => !e.broken, async () => {
      const tunnel = await this._openSshTunnel(conn);
      const target = this._tunneledConn(conn, tunnel);
      const opts = {
        serverSelectionTimeoutMS: dbLimits.get().connectTimeoutMs,
        connectTimeoutMS: dbLimits.get().connectTimeoutMs,
        appName: 'sidekick',
        maxPoolSize: 4,
        ignoreUndefined: true,
        ...(tunnel ? { directConnection: true } : {}),
      };
      if (target.ssl && target.sslRejectUnauthorized === false) opts.tlsAllowInvalidCertificates = true;
      const c = new mongo.MongoClient(buildMongoUri(target), opts);
      try {
        await c.connect();
      } catch (err) {
        await c.close().catch(() => {});
        tunnel?.close();
        throw new Error(friendlyMongoError(err));
      }
      const entry = { driver: 'mongodb', client: c, tunnel, timer: null, broken: false, connectedAt: Date.now() };
      c.on?.('topologyClosed', () => {
        entry.broken = true;
        if (this.activeClients.get(conn.id) === entry) this.activeClients.delete(conn.id);
        tunnel?.close();
      });
      return entry;
    });
    return { client, mongo };
  }

  _mongoDbName(conn, schema) {
    const s = String(schema || '').trim();
    return s && s !== 'public' ? s : conn.database || 'test';
  }

  async disconnect(connId) {
    for (const [sid, mon] of this._redisMonitors) {
      if (mon.connId === connId) this.stopRedisMonitor(sid);
    }
    const keys = [];
    for (const [key, entry] of this.activeClients) {
      if (key === connId || entry.baseConnId === connId) keys.push([key, entry]);
    }
    if (!keys.length) return { disconnected: false };
    for (const [key] of keys) this.activeClients.delete(key);
    await Promise.all(
      keys.map(async ([, entry]) => {
        if (entry.timer) clearTimeout(entry.timer);
        try {
          if (entry.driver === 'postgres' || entry.driver === 'mysql') await entry.client.end();
          else if (entry.driver === 'mongodb') await entry.client.close();
          else if (entry.driver === 'sqlite' || entry.driver === 'redis') entry.client.close();
        } catch {
          // Ignore close errors
        } finally {
          this._closeTunnelIfUnused(entry.tunnel);
        }
      }),
    );
    return { disconnected: true };
  }

  async closeAll() {
    for (const sid of [...this._redisMonitors.keys()]) {
      this.stopRedisMonitor(sid);
    }
    const ids = [...this.activeClients.keys()];
    await Promise.all(ids.map((id) => this.disconnect(id)));
  }

  async startRedisMonitor(connId, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver !== 'redis') throw new Error('MONITOR is only supported for Redis connections.');
    const sessionId = `rmon_${this._monitorSeq++}_${Date.now().toString(36)}`;
    const tunnel = await this._openSshTunnel(conn);
    const target = this._tunneledConn(conn, tunnel);
    const client = new RedisClient({
      host: target.host || '127.0.0.1',
      port: target.port || 6379,
      username: target.username || '',
      password: target.password ?? '',
      database: '0',
      tls: Boolean(target.ssl),
      rejectUnauthorized: Boolean(target.sslRejectUnauthorized),
      timeoutMs: dbLimits.get().connectTimeoutMs,
    });
    const session = {
      id: sessionId,
      connId: conn.id,
      client,
      tunnel,
      status: 'running',
      error: null,
      events: [],
      cursor: 0,
      idleTimer: null,
    };
    const resetIdle = () => {
      if (session.idleTimer) clearTimeout(session.idleTimer);
      session.idleTimer = setTimeout(() => {
        session.status = 'stopped';
        session.error = 'Monitor auto-stopped after 60s of inactivity.';
        try {
          session.client?.close();
        } catch {}
        try {
          session.tunnel?.close();
        } catch {}
        this._scheduleMonitorPrune(session);
      }, 60_000);
      session.idleTimer.unref?.();
    };
    session.resetIdle = resetIdle;

    client.onError = (err) => {
      if (session.status === 'running') {
        session.status = 'stopped';
        session.error = err?.message || 'Redis monitor connection closed.';
        this._scheduleMonitorPrune(session);
      }
      try {
        session.tunnel?.close();
      } catch {}
    };
    client.onMonitorLine = (line) => {
      const parsed = parseMonitorLine(line);
      session.cursor += 1;
      session.events.push({ seq: session.cursor, ...parsed });
      if (session.events.length > 1000) {
        session.events.splice(0, session.events.length - 1000);
      }
    };

    try {
      await client.connect();
      await client.command('MONITOR');
    } catch (err) {
      try {
        client.close();
      } catch {}
      try {
        tunnel?.close();
      } catch {}
      throw err;
    }

    this._pruneStoppedMonitors();
    this._redisMonitors.set(sessionId, session);
    resetIdle();
    return { sessionId, connId: conn.id, status: session.status, cursor: 0 };
  }

  _scheduleMonitorPrune(session, delayMs = 60_000) {
    if (session.pruneTimer) clearTimeout(session.pruneTimer);
    session.pruneTimer = setTimeout(() => {
      session.pruneTimer = null;
      if (this._redisMonitors.get(session.id) === session && session.status === 'stopped') {
        session.events = [];
        this._redisMonitors.delete(session.id);
      }
    }, delayMs);
    session.pruneTimer.unref?.();
    this._pruneStoppedMonitors(8);
  }

  _pruneStoppedMonitors(maxStopped = 0) {
    const stopped = [];
    for (const s of this._redisMonitors.values()) {
      if (s.status === 'stopped') stopped.push(s);
    }
    const excess = stopped.length - maxStopped;
    for (let i = 0; i < excess; i++) {
      const old = stopped[i];
      if (old.pruneTimer) clearTimeout(old.pruneTimer);
      old.events = [];
      this._redisMonitors.delete(old.id);
    }
  }

  pollRedisMonitor(sessionId, since = 0) {
    const session = this._redisMonitors.get(sessionId);
    if (!session) {
      return { sessionId, status: 'stopped', error: 'Monitor session ended.', events: [], cursor: since };
    }
    if (session.status === 'running') session.resetIdle();
    const minSeq = Number(since) || 0;
    const events = session.events.filter((e) => e.seq > minSeq);
    return {
      sessionId,
      status: session.status,
      error: session.error,
      events,
      cursor: session.cursor,
    };
  }

  stopRedisMonitor(sessionId) {
    const session = this._redisMonitors.get(sessionId);
    if (!session) return { sessionId, status: 'stopped' };
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.pruneTimer) clearTimeout(session.pruneTimer);
    session.status = 'stopped';
    session.events = [];
    try {
      session.client?.close();
    } catch {}
    try {
      session.tunnel?.close();
    } catch {}
    this._redisMonitors.delete(sessionId);
    return { sessionId, status: 'stopped' };
  }

  async testConnection(connId, workspaces = [], draft = null) {
    if (draft && (draft.driver || draft.uri)) {
      const spec = normalizeConnectionSpec(draft);
      let password = spec.password || '';
      if (!password && !draft.clearPassword && draft.id && SAFE_ID_RE.test(draft.id)) {
        password = getDbPassword(draft.id) || '';
      }
      const probeConn = {
        ...spec,
        id: `__probe_${randomBytes(5).toString('hex')}`,
        password,
        sshHostId: spec.driver !== 'sqlite' ? String(draft.sshHostId || '') : '',
      };
      try {
        return await this._probeConnection(probeConn);
      } finally {
        await this.disconnect(probeConn.id).catch(() => {});
      }
    }
    const conn = this._resolveConnection(connId, workspaces);
    return this._probeConnection(conn);
  }

  async _probeConnection(conn) {
    const t0 = Date.now();
    if (conn.driver === 'postgres') {
      const client = await this._getPgClient(conn);
      const res = await client.query('SELECT version() AS ver, current_database() AS db');
      const row = res.rows[0] || {};
      return {
        ok: true,
        driver: 'postgres',
        database: row.db || conn.database,
        serverVersion: String(row.ver || '').split(',')[0],
        durationMs: Date.now() - t0,
      };
    }
    if (conn.driver === 'mysql') {
      const client = await this._getMysqlClient(conn);
      const [rows] = await client.query('SELECT VERSION() AS ver, DATABASE() AS db');
      const row = rows[0] || {};
      return {
        ok: true,
        driver: 'mysql',
        database: row.db || conn.database || '',
        serverVersion: `MySQL ${row.ver || ''}`.trim(),
        durationMs: Date.now() - t0,
      };
    }
    if (conn.driver === 'redis') {
      const client = await this._getRedisClient(conn);
      await client.command('PING');
      let ver = 'Redis';
      try {
        const info = await client.command('INFO', 'server');
        const m = String(info || '').match(/redis_version:([^\r\n]+)/);
        if (m) ver = `Redis ${m[1].trim()}`;
      } catch {
        // INFO may be restricted by ACL
      }
      return {
        ok: true,
        driver: 'redis',
        database: `db${conn.database || '0'}`,
        serverVersion: ver,
        durationMs: Date.now() - t0,
      };
    }
    if (conn.driver === 'mongodb') {
      const { client } = await this._getMongoClient(conn);
      const info = await client.db(conn.database || 'admin').admin().command({ buildInfo: 1 });
      return {
        ok: true,
        driver: 'mongodb',
        database: conn.database || '',
        serverVersion: `MongoDB ${info?.version || ''}`.trim(),
        durationMs: Date.now() - t0,
      };
    }
    const db = await this._getSqliteDb(conn);
    const row = await db.prepare('SELECT sqlite_version() AS ver').get();
    return {
      ok: true,
      driver: 'sqlite',
      database: conn.database,
      serverVersion: `SQLite ${row?.ver || ''}`.trim(),
      durationMs: Date.now() - t0,
    };
  }

  async listTables(connId, workspaces = [], { pattern = '*', maxKeys = 2000, database = '' } = {}) {
    const conn = this._resolveConnection(connId, workspaces);
    const t0 = Date.now();
    if (conn.driver === 'mongodb') return this._listMongoCollections(conn, { database, t0 });
    if (conn.driver === 'postgres') {
      const targetDb = this._pgDbName(conn, database);
      const client = await this._getPgClient(conn, targetDb);
      const res = await client.query(`
        SELECT
          t.table_schema AS schema,
          t.table_name AS name,
          t.table_type AS type,
          COALESCE(c.reltuples::bigint, -1) AS approx_rows
        FROM information_schema.tables t
        LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = t.table_schema
        LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = t.table_name
        WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema')
        ORDER BY (CASE WHEN t.table_schema = 'public' THEN 0 ELSE 1 END), t.table_schema, t.table_type, t.table_name
      `);
      const tables = res.rows.map((r) => ({
        database: targetDb,
        schema: r.schema,
        name: r.name,
        type: r.type === 'VIEW' ? 'view' : 'table',
        approxRows: Number(r.approx_rows) >= 0 ? Number(r.approx_rows) : null,
      }));
      if (database) {
        return { connId: conn.id, driver: 'postgres', database: targetDb, tables, durationMs: Date.now() - t0 };
      }
      let databases = [];
      try {
        const dbRes = await client.query(`
          SELECT datname AS name, has_database_privilege(datname, 'CONNECT') AS can_connect
          FROM pg_catalog.pg_database
          WHERE NOT datistemplate
          ORDER BY (datname = current_database()) DESC, datname
        `);
        databases = (dbRes.rows || []).map((d) => ({
          name: String(d.name),
          canConnect: d.can_connect !== false,
          loaded: String(d.name) === targetDb,
        }));
      } catch {
        // Fallback when pg_database is restricted (e.g. strict proxy / managed role)
      }
      if (!databases.some((d) => d.name === targetDb)) {
        databases.unshift({ name: targetDb, canConnect: true, loaded: true });
      }
      return {
        connId: conn.id,
        driver: 'postgres',
        defaultDatabase: targetDb,
        database: targetDb,
        databases,
        tables,
        durationMs: Date.now() - t0,
      };
    }

    if (conn.driver === 'mysql') {
      const client = await this._getMysqlClient(conn);
      const targetDb = database || conn.database || '';
      const [rows] = targetDb
        ? await client.query(
            `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS approx_rows
             FROM information_schema.tables
             WHERE TABLE_SCHEMA = ?
             ORDER BY TABLE_TYPE, TABLE_NAME`,
            [targetDb],
          )
        : await client.query(
            `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS approx_rows
             FROM information_schema.tables
             WHERE TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
             ORDER BY TABLE_SCHEMA, TABLE_TYPE, TABLE_NAME`,
          );
      return {
        connId: conn.id,
        driver: 'mysql',
        tables: rows.map((r) => ({
          schema: String(r.schema || targetDb),
          name: String(r.name),
          type: String(r.type || '').toUpperCase().includes('VIEW') ? 'view' : 'table',
          approxRows: r.approx_rows != null && Number(r.approx_rows) >= 0 ? Number(r.approx_rows) : null,
        })),
        durationMs: Date.now() - t0,
      };
    }

    if (conn.driver === 'redis') {
      const client = await this._getRedisClient(conn);
      let totalKeys = null;
      try {
        const dbSz = await client.command('DBSIZE');
        if (Number.isFinite(Number(dbSz))) totalKeys = Number(dbSz);
      } catch {
        // DBSIZE may be unsupported or restricted
      }
      const matchPattern = String(pattern || '*').trim() || '*';
      const cap = Math.max(50, Math.min(5000, Number(maxKeys) || 2000));
      const scanCount = matchPattern === '*' ? '500' : '1000';
      const seen = new Set();
      let cursor = '0';
      let scanCalls = 0;
      const deadline = Date.now() + 5000;
      do {
        const scanRes = await client.command('SCAN', cursor, 'MATCH', matchPattern, 'COUNT', scanCount);
        cursor = scanRes?.[0] != null ? String(scanRes[0]) : '0';
        const batch = Array.isArray(scanRes?.[1]) ? scanRes[1] : [];
        for (const k of batch) {
          seen.add(String(k));
          if (seen.size >= cap) break;
        }
        scanCalls += 1;
      } while (cursor !== '0' && seen.size < cap && scanCalls < 120 && Date.now() < deadline);

      const keys = [...seen].slice(0, cap);
      const dbLabel = `db${conn.database || '0'}`;
      const tables = new Array(keys.length);
      // Pipeline TYPE and TTL in parallel chunks so hundreds of keys resolve in a handful of round-trips
      const CHUNK = 50;
      for (let i = 0; i < keys.length; i += CHUNK) {
        const chunk = keys.slice(i, i + CHUNK);
        await Promise.all(
          chunk.map(async (key, offset) => {
            const [typeRes, ttlRes] = await Promise.allSettled([
              client.command('TYPE', key),
              client.command('TTL', key),
            ]);
            const keyType =
              typeRes.status === 'fulfilled' && typeRes.value ? String(typeRes.value) : 'key';
            const rawTtl = ttlRes.status === 'fulfilled' ? Number(ttlRes.value) : NaN;
            tables[i + offset] = {
              schema: dbLabel,
              name: key,
              type: keyType,
              ttl: Number.isFinite(rawTtl) ? rawTtl : null,
              approxRows: null,
            };
          }),
        );
      }
      tables.sort((a, b) => a.name.localeCompare(b.name));
      return {
        connId: conn.id,
        driver: 'redis',
        dbIndex: String(conn.database || '0'),
        totalKeys,
        hasMore: cursor !== '0',
        pattern: matchPattern,
        tables,
        durationMs: Date.now() - t0,
      };
    }

    const db = await this._getSqliteDb(conn);
    const rows = await db
      .prepare(
        `SELECT name, type FROM sqlite_master
         WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
         ORDER BY type, name`,
      )
      .all();
    return {
      connId: conn.id,
      driver: 'sqlite',
      tables: rows.map((r) => ({
        schema: 'main',
        name: String(r.name),
        type: r.type === 'view' ? 'view' : 'table',
        approxRows: null,
      })),
      durationMs: Date.now() - t0,
    };
  }

  async _getTableSchemaForConn(conn, { database = '', schema = 'public', table }) {
    const t0 = Date.now();
    if (conn.driver === 'mongodb') return this._mongoSchema(conn, { schema, table });

    if (conn.driver === 'postgres') {
      const client = await this._getPgClient(conn, database);
      const targetSchema = schema || 'public';
      const colRes = await client.query(
        `
        SELECT
          c.column_name AS name,
          c.data_type AS type,
          c.udt_name AS udt,
          c.character_maximum_length AS max_len,
          c.is_nullable = 'YES' AS nullable,
          c.column_default AS default_val,
          c.is_identity = 'YES' AS is_identity,
          c.is_generated = 'ALWAYS' AS is_generated,
          -- pg_catalog instead of information_schema.table_constraints: the latter hides constraints
          -- unless the current role owns the table or holds a non-SELECT privilege on it.
          EXISTS (
            SELECT 1
            FROM pg_catalog.pg_index i
            JOIN pg_catalog.pg_class cl ON cl.oid = i.indrelid
            JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
            JOIN pg_catalog.pg_attribute a ON a.attrelid = cl.oid AND a.attnum = ANY (i.indkey)
            WHERE i.indisprimary
              AND ns.nspname = c.table_schema
              AND cl.relname = c.table_name
              AND a.attname = c.column_name
          ) AS is_pk
        FROM information_schema.columns c
        WHERE c.table_schema = $1 AND c.table_name = $2
        ORDER BY c.ordinal_position
        `,
        [targetSchema, table],
      );
      const columns = colRes.rows.map((r) => ({
        name: r.name,
        type: r.max_len ? `${r.type}(${r.max_len})` : r.type === 'USER-DEFINED' ? r.udt : r.type,
        nullable: Boolean(r.nullable),
        defaultVal: r.default_val == null ? null : String(r.default_val),
        isPk: Boolean(r.is_pk),
        autoIncrement: Boolean(r.is_identity) || /^nextval\(/i.test(String(r.default_val || '')),
        generated: Boolean(r.is_generated),
      }));
      return { connId: conn.id, schema: targetSchema, table, columns, durationMs: Date.now() - t0 };
    }

    if (conn.driver === 'mysql') {
      const client = await this._getMysqlClient(conn);
      const targetSchema = schema && schema !== 'public' ? schema : conn.database || '';
      const [rows] = await client.query(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
                COLUMN_DEFAULT AS default_val, COLUMN_KEY AS col_key, EXTRA AS extra
         FROM information_schema.columns
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
         ORDER BY ORDINAL_POSITION`,
        [targetSchema, table],
      );
      const columns = rows.map((r) => ({
        name: String(r.name),
        type: String(r.type || ''),
        nullable: String(r.nullable).toUpperCase() === 'YES',
        defaultVal: r.default_val == null ? null : String(r.default_val),
        isPk: String(r.col_key).toUpperCase() === 'PRI',
        autoIncrement: /auto_increment/i.test(String(r.extra || '')),
        generated: /GENERATED/i.test(String(r.extra || '')) && !/DEFAULT_GENERATED/i.test(String(r.extra || '')),
      }));
      return { connId: conn.id, schema: targetSchema, table, columns, durationMs: Date.now() - t0 };
    }

    if (conn.driver === 'redis') {
      const client = await this._getRedisClient(conn);
      const keyType = String((await client.command('TYPE', table)) || 'none');
      const ttl = Number(await client.command('TTL', table));
      let encoding = null;
      try {
        const enc = await client.command('OBJECT', 'ENCODING', table);
        if (enc != null) encoding = String(enc);
      } catch {
        // OBJECT ENCODING optional
      }
      const columns =
        keyType === 'hash'
          ? [
              { name: 'field', type: 'string', nullable: false, defaultVal: null, isPk: true },
              { name: 'value', type: 'string', nullable: true, defaultVal: null, isPk: false },
            ]
          : keyType === 'zset'
            ? [
                { name: 'member', type: 'string', nullable: false, defaultVal: null, isPk: true },
                { name: 'score', type: 'number', nullable: false, defaultVal: null, isPk: false },
              ]
            : keyType === 'list'
              ? [
                  { name: 'index', type: 'integer', nullable: false, defaultVal: null, isPk: true },
                  { name: 'value', type: 'string', nullable: true, defaultVal: null, isPk: false },
                ]
              : keyType === 'set'
                ? [{ name: 'member', type: 'string', nullable: false, defaultVal: null, isPk: true }]
                : keyType === 'stream'
                  ? [
                      { name: 'id', type: 'string', nullable: false, defaultVal: null, isPk: true },
                      { name: 'fields', type: 'json', nullable: true, defaultVal: null, isPk: false },
                    ]
                  : [
                      { name: 'key', type: keyType, nullable: false, defaultVal: null, isPk: true },
                      { name: 'ttl', type: 'integer', nullable: false, defaultVal: String(ttl), isPk: false },
                      { name: 'value', type: 'string', nullable: true, defaultVal: null, isPk: false },
                    ];
      return {
        connId: conn.id,
        schema: `db${conn.database || '0'}`,
        table,
        keyType,
        ttl,
        encoding,
        columns,
        durationMs: Date.now() - t0,
      };
    }

    const db = await this._getSqliteDb(conn);
    const info = await db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all();
    const pkCount = info.filter((r) => Number(r.pk) > 0).length;
    const columns = info.map((r) => ({
      name: String(r.name),
      type: String(r.type || 'ANY'),
      nullable: Number(r.notnull) === 0,
      defaultVal: r.dflt_value == null ? null : String(r.dflt_value),
      isPk: Number(r.pk) > 0,
      // INTEGER PRIMARY KEY is an alias of rowid and auto-assigns on insert
      autoIncrement: pkCount === 1 && Number(r.pk) > 0 && /^integer$/i.test(String(r.type || '').trim()),
      generated: false,
    }));
    return { connId: conn.id, schema: 'main', table, columns, durationMs: Date.now() - t0 };
  }

  async _getTableForeignKeys(conn, { database = '', schema = 'public', table }) {
    try {
      if (conn.driver === 'postgres') {
        const targetDb = this._pgDbName(conn, database);
        const client = await this._getPgClient(conn, targetDb);
        const targetSchema = schema || 'public';
        const res = await client.query(
          `SELECT
             ARRAY(
               SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
               ORDER BY k.ord
             )::text[] AS columns,
             fn.nspname AS ref_schema,
             ft.relname AS ref_table,
             ARRAY(
               SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
               ORDER BY k.ord
             )::text[] AS ref_columns
           FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_catalog.pg_class ft ON ft.oid = con.confrelid
           JOIN pg_catalog.pg_namespace fn ON fn.oid = ft.relnamespace
           WHERE con.contype = 'f' AND n.nspname = $1 AND c.relname = $2
           ORDER BY con.conname`,
          [targetSchema, table],
        );
        return (res.rows || []).map((r) => ({
          columns: r.columns || [],
          refSchema: r.ref_schema || 'public',
          refTable: r.ref_table,
          refColumns: r.ref_columns || [],
        }));
      }
      if (conn.driver === 'mysql') {
        const client = await this._getMysqlClient(conn);
        const targetSchema = schema && schema !== 'public' ? schema : conn.database || '';
        const [rows] = await client.query(
          `SELECT CONSTRAINT_NAME AS cname, COLUMN_NAME AS col,
                  REFERENCED_TABLE_SCHEMA AS ref_schema, REFERENCED_TABLE_NAME AS ref_table,
                  REFERENCED_COLUMN_NAME AS ref_col
           FROM information_schema.KEY_COLUMN_USAGE
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
           ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`,
          [targetSchema, table],
        );
        const byName = new Map();
        for (const r of rows || []) {
          const k = String(r.cname || '');
          if (!byName.has(k)) {
            byName.set(k, {
              columns: [],
              refSchema: String(r.ref_schema || targetSchema),
              refTable: String(r.ref_table || ''),
              refColumns: [],
            });
          }
          const entry = byName.get(k);
          entry.columns.push(String(r.col));
          if (r.ref_col) entry.refColumns.push(String(r.ref_col));
        }
        return [...byName.values()];
      }
      if (conn.driver === 'sqlite') {
        const db = await this._getSqliteDb(conn);
        const fkRows = await db.prepare(`PRAGMA foreign_key_list(${quoteIdent(table)})`).all();
        const byId = new Map();
        for (const f of fkRows || []) {
          if (!byId.has(f.id)) {
            byId.set(f.id, { columns: [], refSchema: 'main', refTable: String(f.table), refColumns: [] });
          }
          const entry = byId.get(f.id);
          entry.columns.push(String(f.from));
          if (f.to) entry.refColumns.push(String(f.to));
        }
        return [...byId.values()];
      }
    } catch {
      // Optional metadata: ignore permission/introspection errors in data preview
    }
    return [];
  }

  async getTableSchema(connId, { database = '', schema = 'public', table }, workspaces = []) {
    if (!table) throw new Error('Table name is required.');
    const conn = this._resolveConnection(connId, workspaces);
    return this._getTableSchemaForConn(conn, { database, schema, table });
  }

  async previewTable(
    connId,
    {
      database = '',
      schema = 'public',
      table,
      limit = DEFAULT_PREVIEW_LIMIT,
      offset = 0,
      orderBy = '',
      orderDir = 'ASC',
      filters = [],
      query = '',
      projection = '',
      sort = '',
    },
    workspaces = [],
  ) {
    if (!table) throw new Error('Table name is required.');
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver === 'mongodb') return this._previewMongo(conn, { schema, table, limit, offset, query, projection, sort });
    const safeLimit = clampLimit(limit, DEFAULT_PREVIEW_LIMIT);
    const safeOffset = clampOffset(offset);
    const safeDir = String(orderDir || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    const t0 = Date.now();

    const schemaRes = await this._getTableSchemaForConn(conn, { database, schema, table });
    const validCols = new Set(schemaRes.columns.map((c) => c.name));
    const orderClause =
      orderBy && validCols.has(orderBy)
        ? ` ORDER BY ${conn.driver === 'mysql' ? quoteMysqlIdent(orderBy) : quoteIdent(orderBy)} ${safeDir}`
        : '';

    if (conn.driver === 'redis') {
      const client = await this._getRedisClient(conn);
      const keyType = schemaRes.keyType || 'none';
      const ttl = schemaRes.ttl ?? -2;
      let colNames = ['key', 'ttl', 'value'];
      let rawRows = [];
      let totalCount = null;
      let keySize = null;
      let fullValue = null;

      if (keyType === 'string') {
        const val = await client.command('GET', table);
        rawRows = [[table, ttl, val]];
        totalCount = 1;
        if (val != null) {
          const s = String(val);
          keySize = Buffer.byteLength(s, 'utf8');
          if (s.length <= 200_000) fullValue = s;
        } else {
          keySize = 0;
        }
      } else if (keyType === 'hash') {
        colNames = ['field', 'value'];
        const pairs = (await client.command('HGETALL', table)) || [];
        for (let i = 0; i < pairs.length; i += 2) {
          rawRows.push([pairs[i], pairs[i + 1] ?? null]);
        }
        totalCount = rawRows.length;
        keySize = totalCount;
        rawRows = rawRows.slice(safeOffset, safeOffset + safeLimit);
      } else if (keyType === 'list') {
        colNames = ['index', 'value'];
        totalCount = Number(await client.command('LLEN', table));
        keySize = totalCount;
        const items = (await client.command('LRANGE', table, String(safeOffset), String(safeOffset + safeLimit - 1))) || [];
        rawRows = items.map((v, i) => [safeOffset + i, v]);
      } else if (keyType === 'set') {
        colNames = ['member'];
        const members = (await client.command('SMEMBERS', table)) || [];
        totalCount = members.length;
        keySize = totalCount;
        rawRows = members.slice(safeOffset, safeOffset + safeLimit).map((m) => [m]);
      } else if (keyType === 'zset') {
        colNames = ['member', 'score'];
        totalCount = Number(await client.command('ZCARD', table));
        keySize = totalCount;
        const pairs =
          (await client.command('ZRANGE', table, String(safeOffset), String(safeOffset + safeLimit - 1), 'WITHSCORES')) || [];
        for (let i = 0; i < pairs.length; i += 2) {
          rawRows.push([pairs[i], pairs[i + 1] ?? null]);
        }
      } else if (keyType === 'stream') {
        colNames = ['id', 'fields'];
        totalCount = Number(await client.command('XLEN', table));
        keySize = totalCount;
        const entries = (await client.command('XRANGE', table, '-', '+', 'COUNT', String(safeLimit))) || [];
        for (const entry of entries) {
          if (!Array.isArray(entry)) continue;
          const id = entry[0];
          const kv = Array.isArray(entry[1]) ? entry[1] : [];
          const obj = {};
          for (let i = 0; i < kv.length; i += 2) {
            obj[String(kv[i])] = kv[i + 1] ?? null;
          }
          rawRows.push([String(id), JSON.stringify(obj)]);
        }
      } else {
        rawRows = [[table, ttl, `(${keyType})`]];
        totalCount = 0;
        keySize = 0;
      }

      const packed = packRows(rawRows, colNames, safeLimit);
      return {
        connId: conn.id,
        driver: 'redis',
        schema: `db${conn.database || '0'}`,
        table,
        keyType,
        ttl,
        keySize,
        encoding: schemaRes.encoding || null,
        ...(fullValue !== null ? { fullValue } : {}),
        columns: colNames,
        schemaColumns: schemaRes.columns,
        rows: packed.rows,
        rowCount: packed.rows.length,
        totalCount,
        limit: safeLimit,
        offset: safeOffset,
        orderBy: '',
        orderDir: safeDir,
        truncated: packed.truncated,
        truncatedReason: packed.truncatedReason,
        clippedCells: packed.clippedCells,
        durationMs: Date.now() - t0,
      };
    }

    if (conn.driver === 'mysql') {
      const client = await this._getMysqlClient(conn);
      const targetSchema = schema && schema !== 'public' ? schema : conn.database || '';
      const qualified = targetSchema
        ? `${quoteMysqlIdent(targetSchema)}.${quoteMysqlIdent(table)}`
        : quoteMysqlIdent(table);
      const where = buildFilterWhere('mysql', filters, validCols, makePlaceholder('mysql'));
      const [rows, fields] = await client.query(
        { sql: `SELECT * FROM ${qualified}${where.sql}${orderClause} LIMIT ? OFFSET ?`, rowsAsArray: true },
        [...where.params, safeLimit, safeOffset],
      );
      const colNames = (fields || []).length
        ? fields.map((f) => f.name)
        : schemaRes.columns.map((c) => c.name);
      const packed = packRows(rows || [], colNames, safeLimit);

      let totalCount = null;
      try {
        const [cntRows] = await client.query(`SELECT COUNT(*) AS cnt FROM ${qualified}${where.sql}`, where.params);
        totalCount = Number(cntRows?.[0]?.cnt ?? 0);
      } catch {
        // Ignore count failures
      }

      let foreignKeys = [];
      try {
        foreignKeys = await this._getTableForeignKeys(conn, { database, schema: targetSchema, table });
      } catch {
        // Ignore FK fetch errors
      }

      return {
        connId: conn.id,
        driver: 'mysql',
        schema: targetSchema,
        table,
        columns: colNames,
        schemaColumns: schemaRes.columns,
        foreignKeys,
        rows: packed.rows,
        rowCount: packed.rows.length,
        totalCount,
        limit: safeLimit,
        offset: safeOffset,
        orderBy: orderClause ? orderBy : '',
        orderDir: safeDir,
        truncated: packed.truncated,
        truncatedReason: packed.truncatedReason,
        clippedCells: packed.clippedCells,
        durationMs: Date.now() - t0,
      };
    }

    if (conn.driver === 'postgres') {
      const targetDb = this._pgDbName(conn, database);
      const client = await this._getPgClient(conn, targetDb);
      const targetSchema = schema || 'public';
      const qualified = `${quoteIdent(targetSchema)}.${quoteIdent(table)}`;
      const ph = makePlaceholder('postgres');
      const where = buildFilterWhere('postgres', filters, validCols, ph);
      const limitPh = ph.next();
      const offsetPh = ph.next();
      const dataRes = await client.query(
        `SELECT * FROM ${qualified}${where.sql}${orderClause} LIMIT ${limitPh} OFFSET ${offsetPh}`,
        [...where.params, safeLimit, safeOffset],
      );
      const colNames = dataRes.fields.length
        ? dataRes.fields.map((f) => f.name)
        : schemaRes.columns.map((c) => c.name);
      const packed = packRows(dataRes.rows, colNames, safeLimit);

      let totalCount = null;
      try {
        const cntRes = await client.query(`SELECT COUNT(*)::bigint AS cnt FROM ${qualified}${where.sql}`, where.params);
        totalCount = Number(cntRes.rows[0]?.cnt ?? 0);
      } catch {
        // Count may time out on huge tables; keep totalCount null
      }

      let foreignKeys = [];
      try {
        foreignKeys = await this._getTableForeignKeys(conn, { database: targetDb, schema: targetSchema, table });
      } catch {
        // Ignore FK fetch errors
      }

      return {
        connId: conn.id,
        driver: 'postgres',
        database: targetDb,
        schema: targetSchema,
        table,
        columns: colNames,
        schemaColumns: schemaRes.columns,
        foreignKeys,
        rows: packed.rows,
        rowCount: packed.rows.length,
        totalCount,
        limit: safeLimit,
        offset: safeOffset,
        orderBy: orderClause ? orderBy : '',
        orderDir: safeDir,
        truncated: packed.truncated,
        truncatedReason: packed.truncatedReason,
        clippedCells: packed.clippedCells,
        durationMs: Date.now() - t0,
      };
    }

    const db = await this._getSqliteDb(conn);
    const qualified = quoteIdent(table);
    const where = buildFilterWhere('sqlite', filters, validCols, makePlaceholder('sqlite'));
    const stmt = db.prepare(`SELECT * FROM ${qualified}${where.sql}${orderClause} LIMIT ? OFFSET ?`);
    const stmtCols = stmt.columns ? stmt.columns().map((c) => c.name) : [];
    const colNames = stmtCols.length ? stmtCols : schemaRes.columns.map((c) => c.name);
    const iter = stmt.iterate
      ? stmt.iterate(...where.params, safeLimit, safeOffset)
      : await stmt.all(...where.params, safeLimit, safeOffset);
    const blobCols = new Set(
      (schemaRes.columns || []).filter((c) => /blob/i.test(c.type || '')).map((c) => c.name),
    );
    if (Array.isArray(iter) && blobCols.size > 0) {
      for (const r of iter) {
        for (const bc of blobCols) {
          if (typeof r?.[bc] === 'string') {
            r[bc] = Buffer.from(r[bc], 'latin1');
          }
        }
      }
    }
    const packed = packRows(iter, colNames, safeLimit);

    let totalCount = null;
    try {
      const cnt = await db.prepare(`SELECT COUNT(*) AS cnt FROM ${qualified}${where.sql}`).get(...where.params);
      totalCount = Number(cnt?.cnt ?? 0);
    } catch {
      // Ignore count failures on virtual tables
    }

    let foreignKeys = [];
    try {
      foreignKeys = await this._getTableForeignKeys(conn, { schema: 'main', table });
    } catch {
      // Ignore FK fetch errors
    }

    return {
      connId: conn.id,
      driver: 'sqlite',
      schema: 'main',
      table,
      columns: colNames,
      schemaColumns: schemaRes.columns,
      foreignKeys,
      rows: packed.rows,
      rowCount: packed.rows.length,
      totalCount,
      limit: safeLimit,
      offset: safeOffset,
      orderBy: orderClause ? orderBy : '',
      orderDir: safeDir,
      truncated: packed.truncated,
      truncatedReason: packed.truncatedReason,
      clippedCells: packed.clippedCells,
      durationMs: Date.now() - t0,
    };
  }

  async _getEditContext(conn, { database = '', schema = 'public', table }) {
    if (!table) throw new Error('Table name is required.');
    const schemaRes = await this._getTableSchemaForConn(conn, { database, schema, table });
    if (!schemaRes.columns.length) {
      throw new Error(`Table "${table}" was not found or has no columns.`);
    }
    const q = identQuoterFor(conn.driver);
    let targetSchema;
    let qualified;
    if (conn.driver === 'postgres') {
      targetSchema = schema || 'public';
      qualified = `${quoteIdent(targetSchema)}.${quoteIdent(table)}`;
    } else if (conn.driver === 'mysql') {
      targetSchema = schema && schema !== 'public' ? schema : conn.database || '';
      qualified = targetSchema ? `${quoteMysqlIdent(targetSchema)}.${quoteMysqlIdent(table)}` : quoteMysqlIdent(table);
    } else {
      targetSchema = 'main';
      qualified = quoteIdent(table);
    }
    const colMap = new Map(schemaRes.columns.map((c) => [c.name, c]));
    const pkCols = schemaRes.columns.filter((c) => c.isPk);
    return { schemaRes, q, targetSchema, qualified, colMap, pkCols };
  }

  _buildPkWhere(ctx, driver, pkFilters, ph) {
    const { q, pkCols, table } = ctx;
    if (pkCols.length === 0) {
      throw new Error(
        `Table "${table}" has no primary key. Row editing is disabled to prevent multi-row corruption.`,
      );
    }
    const params = [];
    const groups = pkFilters.map((filter) => {
      const parts = pkCols.map((pk) => {
        if (isPkValueMissing(filter, pk.name)) {
          throw new Error(`Missing primary key value for "${pk.name}".`);
        }
        params.push(coerceValueForColumn(pk, filter[pk.name], driver));
        return `${q(pk.name)} = ${ph.next()}`;
      });
      return parts.length === 1 ? parts[0] : `(${parts.join(' AND ')})`;
    });
    return { sql: groups.length === 1 ? groups[0] : groups.map((g) => `(${g})`).join(' OR '), params };
  }

  _normalizeValues(ctx, driver, values, { forInsert = false } = {}) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new Error('Row values must be an object of { column: value }.');
    }
    const out = [];
    for (const [name, raw] of Object.entries(values)) {
      const col = ctx.colMap.get(name);
      if (!col) throw new Error(`Column "${name}" does not exist in table "${ctx.table}".`);
      if (col.generated) throw new Error(`Column "${name}" is generated and cannot be written.`);
      if ((raw === null || raw === undefined) && !col.nullable) {
        if (forInsert && (col.defaultVal != null || col.autoIncrement)) continue; // let DEFAULT apply
        throw new Error(`Column "${name}" is NOT NULL and cannot be set to NULL.`);
      }
      out.push({ col, value: coerceValueForColumn(col, raw, driver) });
    }
    return out;
  }

  async _execWrite(conn, sql, params, { returning = false, database = '' } = {}) {
    if (conn.driver === 'postgres') {
      const client = await this._getPgClient(conn, database);
      const res = await client.query(sql, params);
      return { affected: res.rowCount ?? 0, rows: res.rows || [] };
    }
    if (conn.driver === 'mysql') {
      const client = await this._getMysqlClient(conn);
      const [res] = await client.query(sql, params);
      return { affected: res?.affectedRows ?? 0, insertId: res?.insertId ?? null, rows: [] };
    }
    const db = await this._getSqliteDb(conn);
    const stmt = db.prepare(sql);
    if (returning) {
      const rows = (await stmt.all(...params)) || [];
      return { affected: rows.length, rows };
    }
    const res = await stmt.run(...params);
    return { affected: Number(res?.changes ?? 0), insertId: res?.lastInsertRowid ?? null, rows: [] };
  }

  async updateCell(
    connId,
    { database = '', schema = 'public', table, column, value, isNull = false, pkFilter = {} },
    workspaces = [],
  ) {
    if (!table) throw new Error('Table name is required.');
    if (!column) throw new Error('Column name is required.');
    const conn = this._resolveConnection(connId, workspaces);
    this._assertWritable(conn, 'edit data');

    if (conn.driver === 'redis') {
      const schemaRes = await this._getTableSchemaForConn(conn, { schema, table });
      const client = await this._getRedisClient(conn);
      const keyType = schemaRes.keyType || 'none';
      const newVal = isNull ? '' : String(value ?? '');
      const base = { connId: conn.id, driver: 'redis', schema: `db${conn.database || '0'}`, table };
      if (keyType === 'hash') {
        const field = pkFilter?.field ?? column;
        await client.command('HSET', table, field, newVal);
        return { ...base, column: 'value', value: newVal };
      }
      if (keyType === 'zset' && column === 'score' && pkFilter?.member !== undefined) {
        const numScore = Number(newVal);
        if (!Number.isFinite(numScore)) throw new Error('Score must be a valid number.');
        await client.command('ZADD', table, String(numScore), String(pkFilter.member));
        return { ...base, column: 'score', value: String(numScore) };
      }
      if (keyType === 'list' && pkFilter?.index !== undefined) {
        await client.command('LSET', table, String(pkFilter.index), newVal);
        return { ...base, column: 'value', value: newVal };
      }
      if (keyType === 'set' && pkFilter?.member !== undefined) {
        const oldMember = String(pkFilter.member);
        if (oldMember !== newVal) {
          await client.command('SREM', table, oldMember);
          await client.command('SADD', table, newVal);
        }
        return { ...base, column: 'member', value: newVal };
      }
      if (keyType === 'string') {
        try {
          await client.command('SET', table, newVal, 'KEEPTTL'); // Redis 6+: preserve expiry
        } catch {
          await client.command('SET', table, newVal);
        }
        return { ...base, column: 'value', value: newVal };
      }
      throw new Error(`Updating Redis key type "${keyType}" is not supported inline.`);
    }

    const res = await this.updateRow(
      conn.id,
      { database, schema, table, values: { [column]: isNull ? null : value }, pkFilter },
      workspaces,
    );
    const updatedRow = res.row || null;
    return {
      ...res,
      column,
      value: updatedRow && column in updatedRow ? updatedRow[column] : isNull ? null : serializeCell(value),
      updatedRow,
    };
  }

  async updateRow(connId, { database = '', schema = 'public', table, values = {}, pkFilter = {} }, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    this._assertWritable(conn, 'edit data');
    if (conn.driver === 'redis') throw new Error('Use updateCell for Redis keys.');
    const ctx = { ...(await this._getEditContext(conn, { database, schema, table })), table };
    const entries = this._normalizeValues(ctx, conn.driver, values);
    if (!entries.length) throw new Error('No column values to update.');

    const ph = makePlaceholder(conn.driver);
    const params = [];
    const setSql = entries
      .map(({ col, value }) => {
        params.push(value);
        return `${ctx.q(col.name)} = ${ph.next()}`;
      })
      .join(', ');
    const where = this._buildPkWhere(ctx, conn.driver, [pkFilter], ph);
    params.push(...where.params);
    const returning = conn.driver !== 'mysql';
    const sql = `UPDATE ${ctx.qualified} SET ${setSql} WHERE ${where.sql}${returning ? ' RETURNING *' : ''}`;
    const res = await this._execWrite(conn, sql, params, { returning, database });
    if (res.affected === 0) throw new Error(`No matching row found to update in "${table}".`);
    if (res.affected > 1) throw new Error(`Update touched ${res.affected} rows; expected exactly 1.`);
    return {
      connId: conn.id,
      driver: conn.driver,
      schema: ctx.targetSchema,
      table,
      affected: res.affected,
      row: serializeRowObject(res.rows[0]),
    };
  }

  async insertRow(connId, { database = '', schema = 'public', table, values = {} }, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    this._assertWritable(conn, 'insert rows');

    if (conn.driver === 'redis') {
      const schemaRes = await this._getTableSchemaForConn(conn, { schema, table });
      const client = await this._getRedisClient(conn);
      const keyType = schemaRes.keyType || 'none';
      const base = { connId: conn.id, driver: 'redis', schema: `db${conn.database || '0'}`, table, affected: 1 };
      if (keyType === 'hash' || keyType === 'none') {
        const field = String(values.field ?? '').trim();
        if (!field) throw new Error('Hash field name is required.');
        await client.command('HSET', table, field, String(values.value ?? ''));
        return { ...base, row: { field, value: String(values.value ?? '') } };
      }
      if (keyType === 'list') {
        const val = String(values.value ?? '');
        const cmd = values.position === 'head' ? 'LPUSH' : 'RPUSH';
        await client.command(cmd, table, val);
        return { ...base, row: { value: val } };
      }
      if (keyType === 'set') {
        const member = String(values.member ?? '');
        if (!member) throw new Error('Set member is required.');
        await client.command('SADD', table, member);
        return { ...base, row: { member } };
      }
      if (keyType === 'zset') {
        const member = String(values.member ?? '');
        const score = Number(values.score);
        if (!member) throw new Error('Sorted-set member is required.');
        if (!Number.isFinite(score)) throw new Error('Score must be a number.');
        await client.command('ZADD', table, String(score), member);
        return { ...base, row: { member, score: String(score) } };
      }
      throw new Error(`Inserting into Redis key type "${keyType}" is not supported.`);
    }

    const ctx = { ...(await this._getEditContext(conn, { database, schema, table })), table };
    const entries = this._normalizeValues(ctx, conn.driver, values, { forInsert: true });
    const ph = makePlaceholder(conn.driver);
    const params = entries.map((e) => e.value);
    const returning = conn.driver !== 'mysql';
    let sql;
    if (!entries.length) {
      sql =
        conn.driver === 'mysql'
          ? `INSERT INTO ${ctx.qualified} () VALUES ()`
          : `INSERT INTO ${ctx.qualified} DEFAULT VALUES`;
    } else {
      const cols = entries.map(({ col }) => ctx.q(col.name)).join(', ');
      const vals = entries.map(() => ph.next()).join(', ');
      sql = `INSERT INTO ${ctx.qualified} (${cols}) VALUES (${vals})`;
    }
    if (returning) sql += ' RETURNING *';
    const res = await this._execWrite(conn, sql, params, { returning, database });
    return {
      connId: conn.id,
      driver: conn.driver,
      schema: ctx.targetSchema,
      table,
      affected: res.affected,
      insertId: res.insertId != null ? String(res.insertId) : null,
      row: serializeRowObject(res.rows[0]),
    };
  }

  async deleteRows(connId, { database = '', schema = 'public', table, pkFilters = [] }, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    this._assertWritable(conn, 'delete rows');
    const list = Array.isArray(pkFilters) ? pkFilters : [];
    if (!list.length) throw new Error('No rows selected to delete.');
    if (list.length > MAX_MUTATION_ROWS) {
      throw new Error(`Refusing to delete more than ${MAX_MUTATION_ROWS} rows at once.`);
    }

    if (conn.driver === 'redis') {
      const schemaRes = await this._getTableSchemaForConn(conn, { schema, table });
      const client = await this._getRedisClient(conn);
      const keyType = schemaRes.keyType || 'none';
      const base = { connId: conn.id, driver: 'redis', schema: `db${conn.database || '0'}`, table };
      if (keyType === 'hash') {
        const fields = list.map((f) => f?.field).filter((f) => f !== undefined && f !== null).map(String);
        if (!fields.length) throw new Error('Missing hash field to delete.');
        const n = Number(await client.command('HDEL', table, ...fields));
        return { ...base, affected: n, requested: list.length };
      }
      if (keyType === 'set') {
        const members = list.map((f) => f?.member).filter((m) => m !== undefined && m !== null).map(String);
        if (!members.length) throw new Error('Missing set member to delete.');
        const n = Number(await client.command('SREM', table, ...members));
        return { ...base, affected: n, requested: list.length };
      }
      if (keyType === 'list') {
        const indices = list
          .map((f) => Number(f?.index))
          .filter((n) => Number.isInteger(n) && n >= 0);
        if (!indices.length) throw new Error('Missing list index to delete.');
        const sentinel = `__SIDEKICK_DEL_${Date.now()}_${Math.random().toString(36).slice(2)}__`;
        for (const idx of indices) {
          await client.command('LSET', table, String(idx), sentinel);
        }
        const n = Number(await client.command('LREM', table, '0', sentinel));
        return { ...base, affected: n, requested: list.length };
      }
      if (keyType === 'zset') {
        const members = list.map((f) => f?.member).filter((m) => m !== undefined && m !== null).map(String);
        if (!members.length) throw new Error('Missing sorted-set member to delete.');
        const n = Number(await client.command('ZREM', table, ...members));
        return { ...base, affected: n, requested: list.length };
      }
      throw new Error(`Deleting rows from Redis key type "${keyType}" is not supported.`);
    }

    const ctx = { ...(await this._getEditContext(conn, { database, schema, table })), table };
    const ph = makePlaceholder(conn.driver);
    const where = this._buildPkWhere(ctx, conn.driver, list, ph);
    const sql = `DELETE FROM ${ctx.qualified} WHERE ${where.sql}`;
    const res = await this._execWrite(conn, sql, where.params, { database });
    return {
      connId: conn.id,
      driver: conn.driver,
      schema: ctx.targetSchema,
      table,
      affected: res.affected,
      requested: list.length,
    };
  }

  async redisAction(connId, { op, table, newKey, ttl, keyType = 'string', value, field, member, score }, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver !== 'redis') throw new Error('redis_action is only valid for Redis connections.');
    this._assertWritable(conn, 'change keys');
    const client = await this._getRedisClient(conn);
    const key = String(table || '');
    if (!key) throw new Error('Key name is required.');

    if (op === 'set_ttl') {
      if (ttl === null || ttl === undefined || ttl === '' || Number(ttl) < 0) {
        const persisted = Number(await client.command('PERSIST', key));
        return { connId: conn.id, driver: 'redis', table: key, ttl: -1, persisted };
      }
      const sec = Math.floor(Number(ttl));
      if (!Number.isFinite(sec) || sec <= 0) {
        throw new Error('TTL must be a positive integer (in seconds), or empty for no limit.');
      }
      const ok = Number(await client.command('EXPIRE', key, String(sec)));
      if (!ok) throw new Error(`Key "${key}" does not exist.`);
      return { connId: conn.id, driver: 'redis', table: key, ttl: sec };
    }

    if (op === 'rename_key') {
      const target = String(newKey || '');
      if (!target) throw new Error('New key name is required.');
      if (target === key) return { connId: conn.id, driver: 'redis', table: key, renamed: false };
      const ok = Number(await client.command('RENAMENX', key, target));
      if (!ok) throw new Error(`Cannot rename: key "${target}" already exists or "${key}" is missing.`);
      return { connId: conn.id, driver: 'redis', oldKey: key, table: target, renamed: true };
    }

    if (op === 'delete_key') {
      const deleted = Number(await client.command('DEL', key));
      return { connId: conn.id, driver: 'redis', table: key, deleted };
    }

    if (op === 'create_key') {
      const exists = Number(await client.command('EXISTS', key));
      if (exists) throw new Error(`Key "${key}" already exists.`);
      if (keyType === 'string') {
        await client.command('SET', key, String(value ?? ''));
      } else if (keyType === 'hash') {
        const f = String(field ?? '').trim();
        if (!f) throw new Error('Initial hash field name is required.');
        await client.command('HSET', key, f, String(value ?? ''));
      } else if (keyType === 'list') {
        await client.command('RPUSH', key, String(value ?? ''));
      } else if (keyType === 'set') {
        const m = String(member ?? value ?? '');
        if (!m) throw new Error('Initial set member is required.');
        await client.command('SADD', key, m);
      } else if (keyType === 'zset') {
        const m = String(member ?? value ?? '');
        const sc = Number(score ?? 0);
        if (!m) throw new Error('Initial sorted-set member is required.');
        if (!Number.isFinite(sc)) throw new Error('Score must be a valid number.');
        await client.command('ZADD', key, String(sc), m);
      } else {
        throw new Error(`Unsupported Redis key type "${keyType}".`);
      }
      if (ttl !== null && ttl !== undefined && ttl !== '' && Number(ttl) > 0) {
        await client.command('EXPIRE', key, String(Math.floor(Number(ttl))));
      }
      return { connId: conn.id, driver: 'redis', schema: `db${conn.database || '0'}`, table: key, keyType };
    }

    throw new Error(`Unsupported Redis operation "${op}".`);
  }

  async runQuery(connId, { sql, limit = DEFAULT_PREVIEW_LIMIT, readOnly = false, mongoDb = '', database = '' }, workspaces = []) {
    const trimmed = String(sql || '').trim();
    if (!trimmed) throw new Error('Query is empty.');
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver === 'mongodb') {
      try {
        return await this._runMongoQuery(conn, { sql: trimmed, limit, readOnly, mongoDb });
      } catch (err) {
        throw new Error(friendlyMongoError(err));
      }
    }
    if (conn.readOnly && !readOnly) {
      const lockedOk = conn.driver === 'redis' ? isReadOnlyRedisCommand(tokenizeRedisCommand(trimmed)[0] || '') : isReadOnlySql(trimmed, { dialect: conn.driver });
      if (!lockedOk) {
        throw new Error(`"${conn.label || conn.id}" is locked as read-only: only SELECT / SHOW / EXPLAIN (or read-only Redis commands) can run.`);
      }
      readOnly = true;
    }
    const safeLimit = clampLimit(limit, DEFAULT_PREVIEW_LIMIT);
    const t0 = Date.now();

    if (conn.driver === 'redis') {
      const tokens = tokenizeRedisCommand(trimmed);
      if (tokens.length === 0) throw new Error('Redis command is empty.');
      const cmd = tokens[0].toUpperCase();
      if (readOnly && !isReadOnlyRedisCommand(cmd)) {
        throw new Error(`Read-only mode blocks Redis command "${cmd}".`);
      }
      const client = await this._getRedisClient(conn);
      const result = await client.command(...tokens);
      let colNames = ['result'];
      let rawRows = [];
      if (Array.isArray(result)) {
        colNames = ['index', 'value'];
        rawRows = result.map((v, idx) => [idx, v instanceof Error ? `ERR: ${v.message}` : v]);
      } else {
        rawRows = [[result]];
      }
      let rawResult;
      if (result === null || result === undefined) rawResult = null;
      else if (typeof result === 'string') rawResult = result.length <= 200_000 ? result : result.slice(0, 200_000);
      else if (typeof result === 'number' || typeof result === 'boolean') rawResult = result;
      else if (Array.isArray(result) && result.length <= 500) {
        const mapped = result.map((v) => (v instanceof Error ? `ERR: ${v.message}` : v));
        try {
          if (JSON.stringify(mapped).length <= 200_000) rawResult = mapped;
        } catch {
          // ignore unserializable raw result
        }
      }
      const packed = packRows(rawRows, colNames, safeLimit);
      return {
        connId: conn.id,
        driver: 'redis',
        command: cmd,
        columns: colNames,
        rows: packed.rows,
        ...(rawResult !== undefined ? { rawResult } : {}),
        clippedCells: packed.clippedCells,
        rowCount: packed.rows.length,
        totalReturned: rawRows.length,
        limit: safeLimit,
        truncated: packed.truncated || rawRows.length > packed.rows.length,
        truncatedReason: packed.truncatedReason,
        durationMs: Date.now() - t0,
      };
    }

    if (readOnly && !isReadOnlySql(trimmed, { dialect: conn.driver })) {
      throw new Error('Read-only mode only allows SELECT, WITH, SHOW, DESCRIBE, EXPLAIN, or read-only PRAGMA queries.');
    }

    if (conn.driver === 'mysql') {
      let roTunnel = null;
      if (readOnly && conn.sshHostId) roTunnel = await this._openSshTunnel(conn);
      const client = readOnly
        ? await this._openMysqlClient(this._tunneledConn(conn, roTunnel), { multipleStatements: false }).catch((err) => {
            roTunnel?.close();
            throw err;
          })
        : await this._getMysqlClient(conn);
      const stmts = splitSqlStatements(trimmed);
      let queryText = trimmed;
      let wrappedLimit = false;
      if (stmts.length === 1) {
        const single = stmts[0];
        const strippedLead = single.replace(/^(?:\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/))+/, '').trim();
        if (
          /^(?:SELECT|WITH)\b/i.test(strippedLead) &&
          !/\b(?:LIMIT|FOR\s+UPDATE|INTO)\b/i.test(strippedLead)
        ) {
          queryText = `SELECT * FROM (${single}\n) AS _sidekick_lim LIMIT ${safeLimit + 1}`;
          wrappedLimit = true;
        }
      }
      let rawRows;
      let rawFields;
      try {
        const runMysql = () => client.query({ sql: queryText, rowsAsArray: true });
        [rawRows, rawFields] = readOnly
          ? await this._inReadOnlyTxn('mysql', client, runMysql)
          : await runMysql();
      } finally {
        if (readOnly) {
          await client.end().catch(() => {});
          roTunnel?.close();
        }
      }
      const isResultSet = Array.isArray(rawRows) && (Array.isArray(rawFields) || rawRows.length === 0 || Array.isArray(rawRows[0]));
      if (isResultSet && Array.isArray(rawFields) && rawFields.length > 0 && !Array.isArray(rawFields[0])) {
        const colNames = rawFields.map((f) => f.name);
        const packed = packRows(rawRows, colNames, safeLimit);
        const totalReturned = rawRows.length;
        const truncated = packed.truncated || totalReturned > packed.rows.length;
        return {
          connId: conn.id,
          driver: 'mysql',
          command: 'SELECT',
          columns: colNames,
          rows: packed.rows,
          clippedCells: packed.clippedCells,
          rowCount: wrappedLimit ? packed.rows.length : totalReturned,
          totalReturned,
          limit: safeLimit,
          truncated,
          truncatedReason:
            packed.truncatedReason ||
            (truncated
              ? wrappedLimit
                ? `Row limit (${safeLimit}) reached.`
                : `Showing first ${packed.rows.length} of ${totalReturned} rows.`
              : null),
          durationMs: Date.now() - t0,
        };
      }
      const affected = Number(rawRows?.affectedRows ?? 0);
      return {
        connId: conn.id,
        driver: 'mysql',
        command: (stmts[stmts.length - 1] || trimmed).split(/\s+/)[0].toUpperCase(),
        columns: [],
        rows: [],
        rowCount: affected,
        totalReturned: 0,
        limit: safeLimit,
        truncated: false,
        truncatedReason: null,
        durationMs: Date.now() - t0,
      };
    }

    if (conn.driver === 'postgres') {
      const targetDb = this._pgDbName(conn, database);
      let roTunnel = null;
      if (readOnly && conn.sshHostId) roTunnel = await this._acquirePgTunnel(conn);
      const client = readOnly
        ? await this._openPgClient(this._tunneledConn({ ...conn, database: targetDb }, roTunnel)).catch((err) => {
            this._closeTunnelIfUnused(roTunnel);
            throw err;
          })
        : await this._getPgClient(conn, targetDb);
      const stmts = splitSqlStatements(trimmed);
      let queryText = trimmed;
      let wrappedLimit = false;
      if (stmts.length === 1) {
        const single = stmts[0];
        const strippedLead = single.replace(/^(?:\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/))+/, '').trim();
        if (
          /^(?:SELECT|WITH)\b/i.test(strippedLead) &&
          !/\b(?:LIMIT|FETCH|FOR\s+UPDATE|FOR\s+SHARE|INTO)\b/i.test(strippedLead)
        ) {
          queryText = `SELECT * FROM (${single}\n) AS _sidekick_lim LIMIT ${safeLimit + 1}`;
          wrappedLimit = true;
        }
      }
      let raw;
      try {
        // Passing values: [] in read-only mode forces PostgreSQL Extended Query Protocol, which rejects multi-statement SQL
        const runPg = () =>
          client.query(readOnly ? { text: queryText, values: [], rowMode: 'array' } : { text: queryText, rowMode: 'array' });
        raw = readOnly ? await this._inReadOnlyTxn('postgres', client, runPg) : await runPg();
      } finally {
        if (readOnly) {
          await client.end().catch(() => {});
          this._closeTunnelIfUnused(roTunnel);
        }
      }
      // Multi-statement queries return an array of Result objects; show the last one
      const res = Array.isArray(raw) ? raw[raw.length - 1] : raw;
      const colNames = (res.fields || []).map((f) => f.name);
      const packed = packRows(res.rows || [], colNames, safeLimit);
      const totalReturned = Array.isArray(res.rows) ? res.rows.length : 0;
      const truncated = packed.truncated || totalReturned > packed.rows.length;
      return {
        connId: conn.id,
        driver: 'postgres',
        database: targetDb,
        command: res.command || 'SQL',
        columns: colNames,
        rows: packed.rows,
        clippedCells: packed.clippedCells,
        rowCount: wrappedLimit ? packed.rows.length : (res.rowCount ?? packed.rows.length),
        totalReturned,
        limit: safeLimit,
        truncated,
        truncatedReason:
          packed.truncatedReason ||
          (truncated
            ? wrappedLimit
              ? `Row limit (${safeLimit}) reached.`
              : `Showing first ${packed.rows.length} of ${totalReturned} rows.`
            : null),
        durationMs: Date.now() - t0,
      };
    }

    const db = readOnly ? await this._openReadOnlySqliteDb(conn) : await this._getSqliteDb(conn);
    try {
      return await this._runSqliteQuery(db, conn, trimmed, safeLimit, t0);
    } finally {
      if (readOnly) {
        try {
          db.close();
        } catch {
          // Ignore close errors on the throwaway read-only handle
        }
      }
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // MongoDB
  // ---------------------------------------------------------------------------------------------------------------

  async _listMongoCollections(conn, { database = '', t0 = Date.now() } = {}) {
    const { client } = await this._getMongoClient(conn);
    const listColls = async (dbName) => {
      const colls = await client.db(dbName).listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray();
      const rows = colls
        .filter((c) => !String(c.name).startsWith('system.') || dbName === 'admin')
        .map((c) => ({ schema: dbName, name: String(c.name), type: c.type === 'view' ? 'view' : c.type === 'timeseries' ? 'timeseries' : 'collection', approxRows: null }));
      // Estimated counts read collection metadata only, so this stays fast on big collections
      await Promise.all(
        rows.slice(0, 300).map(async (r) => {
          if (r.type === 'view') return;
          try {
            r.approxRows = await client.db(dbName).collection(r.name).estimatedDocumentCount({ maxTimeMS: 3000 });
          } catch {
            // counts are optional
          }
        }),
      );
      return rows.sort((a, b) => a.name.localeCompare(b.name));
    };

    if (database) {
      const tables = await listColls(database);
      return { connId: conn.id, driver: 'mongodb', database, tables, durationMs: Date.now() - t0 };
    }

    let databases = [];
    try {
      const r = await client.db('admin').admin().listDatabases({ nameOnly: false, authorizedDatabases: true });
      databases = (r.databases || []).map((d) => ({ name: String(d.name), sizeOnDisk: Number(d.sizeOnDisk) || 0, empty: Boolean(d.empty) }));
    } catch {
      // listDatabases needs a privilege some users lack: fall back to the URI database
    }
    const systemDbs = new Set(['admin', 'local', 'config']);
    if (conn.database && !databases.some((d) => d.name === conn.database)) {
      databases.unshift({ name: conn.database, sizeOnDisk: null, empty: false });
    }
    databases = databases.filter((d) => !systemDbs.has(d.name) || d.name === conn.database);
    if (!databases.length) databases = [{ name: conn.database || 'test', sizeOnDisk: null, empty: true }];
    databases.sort((a, b) => (a.name === conn.database ? -1 : b.name === conn.database ? 1 : a.name.localeCompare(b.name)));

    const eager = databases.length <= 12 ? databases : databases.filter((d) => d.name === conn.database).concat(databases.slice(0, 1));
    const tables = [];
    for (const d of databases) {
      if (eager.includes(d)) {
        try {
          const rows = await listColls(d.name);
          tables.push(...rows);
          d.collections = rows.length;
          d.loaded = true;
        } catch (err) {
          d.error = err.message;
          d.loaded = true;
        }
      } else {
        d.loaded = false;
      }
    }
    return {
      connId: conn.id,
      driver: 'mongodb',
      defaultDatabase: conn.database || '',
      databases,
      tables,
      durationMs: Date.now() - t0,
    };
  }

  async _mongoSchema(conn, { schema, table, sampleSize = 200 }) {
    const t0 = Date.now();
    const { client, mongo } = await this._getMongoClient(conn);
    const dbName = this._mongoDbName(conn, schema);
    const coll = client.db(dbName).collection(table);
    let sample = [];
    try {
      sample = await coll.aggregate([{ $sample: { size: sampleSize } }], { maxTimeMS: 8000 }).toArray();
    } catch {
      sample = await coll.find({}, { maxTimeMS: 8000 }).limit(sampleSize).toArray();
    }
    const fields = inferSchema(sample);
    let indexes = [];
    try {
      indexes = (await coll.indexes()).map((ix) => JSON.parse(mongo.BSON.EJSON.stringify(ix, { relaxed: true })));
    } catch {
      // views have no indexes
    }
    const stats = await collStats(coll);
    const columns = fields
      .filter((f) => !f.path.includes('.'))
      .map((f) => ({ name: f.path, type: f.types.join(' | '), nullable: f.presence < 100 || f.types.includes('null'), defaultVal: null, isPk: f.path === '_id', presence: f.presence }));
    return {
      connId: conn.id,
      driver: 'mongodb',
      schema: dbName,
      table,
      columns,
      fields,
      sampleSize: sample.length,
      indexes,
      stats: stats ? JSON.parse(mongo.BSON.EJSON.stringify(stats, { relaxed: true })) : null,
      durationMs: Date.now() - t0,
    };
  }

  async _previewMongo(conn, { schema, table, limit, offset, query = '', projection = '', sort = '' }) {
    const t0 = Date.now();
    const { client, mongo } = await this._getMongoClient(conn);
    const { EJSON } = mongo.BSON;
    const dbName = this._mongoDbName(conn, schema);
    const coll = client.db(dbName).collection(table);
    const filter = EJSON.deserialize(parseShellValue(query, {}), { relaxed: true });
    const proj = EJSON.deserialize(parseShellValue(projection, {}), { relaxed: true });
    const sortSpec = EJSON.deserialize(parseShellValue(sort, {}), { relaxed: true });
    for (const [name, v] of [['Filter', filter], ['Projection', proj], ['Sort', sortSpec]]) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${name} must be a document, e.g. { field: 1 }.`);
    }
    const safeLimit = clampLimit(limit, DEFAULT_PREVIEW_LIMIT);
    const safeOffset = clampOffset(offset);
    let cursor = coll.find(filter, { maxTimeMS: dbLimits.get().statementTimeoutMs });
    if (Object.keys(proj).length) cursor = cursor.project(proj);
    if (Object.keys(sortSpec).length) cursor = cursor.sort(sortSpec);
    const rows = await cursor.skip(safeOffset).limit(safeLimit).toArray();
    const { docs, truncatedReason } = serializeDocs(EJSON, rows);

    let totalCount = null;
    let countExact = true;
    try {
      if (Object.keys(filter).length) {
        totalCount = await coll.countDocuments(filter, { maxTimeMS: 5000 });
      } else {
        totalCount = await coll.estimatedDocumentCount({ maxTimeMS: 3000 });
        countExact = false;
      }
    } catch {
      totalCount = null;
    }
    return {
      connId: conn.id,
      driver: 'mongodb',
      schema: dbName,
      table,
      docs,
      columns: topLevelColumns(docs),
      rowCount: docs.length,
      totalCount,
      countExact,
      limit: safeLimit,
      offset: safeOffset,
      query: String(query || ''),
      projection: String(projection || ''),
      sort: String(sort || ''),
      truncatedReason,
      durationMs: Date.now() - t0,
    };
  }

  /** Document / collection / index operations behind the MongoDB views. */
  async mongoAction(connId, args = {}, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver !== 'mongodb') throw new Error('This action is only available for MongoDB connections.');
    const { op } = args;
    const READ_OPS = new Set(['aggregate', 'explain', 'export', 'distinct', 'list_indexes', 'stats']);
    if (!READ_OPS.has(op)) this._assertWritable(conn, 'modify this database');
    const t0 = Date.now();
    const { client, mongo } = await this._getMongoClient(conn);
    const { EJSON } = mongo.BSON;
    const dbName = this._mongoDbName(conn, args.schema);
    const db = client.db(dbName);
    const collName = String(args.table || '').trim();
    const needColl = () => {
      if (!collName) throw new Error('Collection name is required.');
      return db.collection(collName);
    };
    const value = (text, fallback) => EJSON.deserialize(parseShellValue(text, fallback), { relaxed: true });
    const idOf = (raw) => EJSON.deserialize({ v: raw }, { relaxed: true }).v;
    const base = { connId: conn.id, driver: 'mongodb', schema: dbName, table: collName, op };
    const done = (extra) => ({ ...base, ...extra, durationMs: Date.now() - t0 });

    switch (op) {
      case 'insert': {
        const parsed = value(args.doc);
        const docs = Array.isArray(parsed) ? parsed : [parsed];
        if (!docs.length || docs.some((d) => !d || typeof d !== 'object' || Array.isArray(d))) throw new Error('Insert expects a document or an array of documents.');
        if (docs.length > 1000) throw new Error('Insert at most 1000 documents at a time (use Import for more).');
        const r = docs.length === 1 ? await needColl().insertOne(docs[0]) : await needColl().insertMany(docs, { ordered: true });
        const ids = r.insertedId !== undefined ? [r.insertedId] : Object.values(r.insertedIds || {});
        return done({ affected: ids.length, insertedIds: JSON.parse(EJSON.stringify(ids, { relaxed: true })) });
      }
      case 'replace': {
        if (args.docId === undefined) throw new Error('Document _id is required.');
        const id = idOf(args.docId);
        const doc = value(args.doc);
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Expected one document.');
        if ('_id' in doc && EJSON.stringify({ v: doc._id }) !== EJSON.stringify({ v: id })) {
          throw new Error('Changing _id is not allowed. Duplicate the document with a new _id and delete the original instead.');
        }
        delete doc._id;
        const r = await needColl().replaceOne({ _id: id }, doc);
        if (!r.matchedCount) throw new Error('Document not found (it may have been deleted). Refresh and try again.');
        return done({ affected: r.modifiedCount, matched: r.matchedCount });
      }
      case 'set_field':
      case 'unset_field': {
        if (args.docId === undefined) throw new Error('Document _id is required.');
        const path = String(args.field || '').trim();
        if (!path || path === '_id' || path.startsWith('$')) throw new Error('A valid field path is required (and _id cannot be changed).');
        const update = op === 'unset_field' ? { $unset: { [path]: '' } } : { $set: { [path]: value(args.value) } };
        const r = await needColl().updateOne({ _id: idOf(args.docId) }, update);
        if (!r.matchedCount) throw new Error('Document not found (it may have been deleted). Refresh and try again.');
        return done({ affected: r.modifiedCount });
      }
      case 'delete': {
        const ids = Array.isArray(args.ids) ? args.ids.map(idOf) : [];
        if (!ids.length) throw new Error('Select at least one document to delete.');
        if (ids.length > MAX_MUTATION_ROWS) throw new Error(`Delete at most ${MAX_MUTATION_ROWS} documents at a time.`);
        const r = await needColl().deleteMany({ _id: { $in: ids } });
        return done({ affected: r.deletedCount });
      }
      case 'delete_by_filter': {
        const filter = value(args.query, {});
        if (!filter || typeof filter !== 'object' || !Object.keys(filter).length) throw new Error('Refusing to delete with an empty filter. Use Drop Collection to remove everything.');
        const r = await needColl().deleteMany(filter);
        return done({ affected: r.deletedCount });
      }
      case 'aggregate': {
        const pipeline = value(args.pipeline, []);
        if (!Array.isArray(pipeline)) throw new Error('Pipeline must be an array of stages, e.g. [ { $match: {} } ].');
        if (pipelineWrites(pipeline)) this._assertWritable(conn, 'run $out/$merge');
        const plan = { kind: 'db', db: dbName, collection: collName, method: 'aggregate', args: [JSON.parse(EJSON.stringify(pipeline))], cursor: [] };
        const res = await executeMongoPlan({ mongo, client, defaultDb: dbName, plan, limit: args.limit || DEFAULT_PREVIEW_LIMIT, readOnly: false });
        return done({ ...res, stageCount: pipeline.length });
      }
      case 'explain': {
        const filter = value(args.query, {});
        const sortSpec = value(args.sort, {});
        let cursor = needColl().find(filter);
        if (sortSpec && Object.keys(sortSpec).length) cursor = cursor.sort(sortSpec);
        const ex = await cursor.explain('executionStats');
        const plan = ex?.queryPlanner?.winningPlan;
        const stages = [];
        const walk = (p) => {
          if (!p) return;
          stages.push(p.stage + (p.indexName ? ` (${p.indexName})` : ''));
          walk(p.inputStage);
          (p.inputStages || []).forEach(walk);
        };
        walk(plan?.queryPlan || plan);
        const es = ex?.executionStats || {};
        return done({
          summary: {
            stages,
            usesIndex: stages.some((s) => /IXSCAN|IDHACK|EXPRESS/.test(s)),
            nReturned: es.nReturned ?? null,
            totalKeysExamined: es.totalKeysExamined ?? null,
            totalDocsExamined: es.totalDocsExamined ?? null,
            executionTimeMillis: es.executionTimeMillis ?? null,
          },
          explain: JSON.parse(EJSON.stringify(ex, { relaxed: true })),
        });
      }
      case 'distinct': {
        const vals = await needColl().distinct(String(args.field || ''), value(args.query, {}), { maxTimeMS: 8000 });
        return done({ values: JSON.parse(EJSON.stringify(vals.slice(0, 500), { relaxed: true })), total: vals.length });
      }
      case 'list_indexes':
        return done({ indexes: JSON.parse(EJSON.stringify(await needColl().indexes(), { relaxed: true })) });
      case 'create_index': {
        const keys = value(args.keys);
        if (!keys || typeof keys !== 'object' || Array.isArray(keys) || !Object.keys(keys).length) throw new Error('Index keys must be a document, e.g. { email: 1 }.');
        const o = args.options || {};
        const opts = {};
        if (o.name) opts.name = String(o.name);
        if (o.unique) opts.unique = true;
        if (o.sparse) opts.sparse = true;
        if (o.hidden) opts.hidden = true;
        if (o.expireAfterSeconds !== undefined && o.expireAfterSeconds !== null && o.expireAfterSeconds !== '') {
          const n = Number(o.expireAfterSeconds);
          if (!Number.isInteger(n) || n < 0) throw new Error('TTL must be a whole number of seconds.');
          opts.expireAfterSeconds = n;
        }
        if (o.partialFilterExpression) opts.partialFilterExpression = value(o.partialFilterExpression);
        const name = await needColl().createIndex(keys, opts);
        return done({ name });
      }
      case 'drop_index': {
        const name = String(args.name || '');
        if (!name || name === '_id_') throw new Error('The _id index cannot be dropped.');
        await needColl().dropIndex(name);
        return done({ dropped: name });
      }
      case 'create_collection': {
        const name = String(args.newName || collName || '').trim();
        if (!name) throw new Error('Collection name is required.');
        const o = args.options || {};
        const opts = {};
        if (o.capped) {
          opts.capped = true;
          opts.size = Math.max(4096, Number(o.size) || 1024 * 1024);
          if (o.max) opts.max = Number(o.max);
        }
        await db.createCollection(name, opts);
        return done({ created: name, table: name });
      }
      case 'drop_collection':
        await needColl().drop();
        return done({ dropped: collName });
      case 'rename_collection': {
        const to = String(args.newName || '').trim();
        if (!to) throw new Error('New collection name is required.');
        await needColl().rename(to);
        return done({ renamed: to });
      }
      case 'drop_database':
        if (String(args.confirm || '') !== dbName) throw new Error(`Type the database name "${dbName}" to confirm.`);
        await db.dropDatabase();
        return done({ dropped: dbName });
      case 'export': {
        const max = Math.max(1, Math.min(10_000, Number(args.limit) || 1000));
        let cursor = needColl().find(value(args.query, {}), { maxTimeMS: 30_000 });
        const sortSpec = value(args.sort, {});
        if (sortSpec && Object.keys(sortSpec).length) cursor = cursor.sort(sortSpec);
        const rows = await cursor.limit(max).toArray();
        const lines = [];
        let bytes = 0;
        for (const d of rows) {
          const line = EJSON.stringify(d, { relaxed: args.format !== 'canonical' });
          if (bytes + line.length > MAX_PAYLOAD_BYTES - 4096) break;
          bytes += line.length + 4;
          lines.push(line);
        }
        const content = args.format === 'ndjson' ? lines.join('\n') : `[\n  ${lines.join(',\n  ')}\n]`;
        return done({ content, count: lines.length, truncated: lines.length < rows.length });
      }
      case 'import': {
        const raw = parseImportDocuments(args.text);
        const docs = raw.map((d) => EJSON.deserialize(d, { relaxed: true }));
        if (!docs.length) throw new Error('Nothing to import.');
        if (docs.length > 20_000) throw new Error('Import at most 20,000 documents at a time.');
        let inserted = 0;
        const errors = [];
        try {
          const r = await needColl().insertMany(docs, { ordered: false });
          inserted = r.insertedCount;
        } catch (err) {
          inserted = err?.result?.insertedCount ?? err?.insertedCount ?? 0;
          errors.push(friendlyMongoError(err));
        }
        return done({ affected: inserted, total: docs.length, errors });
      }
      case 'stats':
        return done({ stats: JSON.parse(EJSON.stringify((await collStats(needColl())) || {}, { relaxed: true })) });
      default:
        throw new Error(`Unsupported MongoDB action: ${op}`);
    }
  }

  async _runMongoQuery(conn, { sql, limit, readOnly, mongoDb }) {
    const t0 = Date.now();
    const plan = parseMongoCommand(sql);
    const forcedRo = readOnly || conn.readOnly;
    if (forcedRo && !isReadOnlyMongoPlan(plan)) {
      throw new Error(
        conn.readOnly && !readOnly
          ? `"${conn.label || conn.id}" is locked as read-only. Only find/aggregate/count/distinct/index listing are allowed.`
          : 'Read-only mode only allows find, findOne, aggregate (without $out/$merge), count, distinct, indexes and stats.',
      );
    }
    const { client, mongo } = await this._getMongoClient(conn);
    const res = await executeMongoPlan({
      mongo,
      client,
      defaultDb: mongoDb || conn.database || 'test',
      plan,
      limit: clampLimit(limit, DEFAULT_PREVIEW_LIMIT),
      readOnly: forcedRo,
    });
    return {
      connId: conn.id,
      driver: 'mongodb',
      db: res.useDb || plan.db || mongoDb || conn.database || 'test',
      ...res,
      rowCount: res.docs?.length ?? 0,
      columns: res.columns || [],
      rows: [],
      durationMs: Date.now() - t0,
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // SQL structure (indexes, foreign keys, DDL), table actions, scripts, staged edits
  // ---------------------------------------------------------------------------------------------------------------

  async getTableStructure(connId, { database = '', schema = 'public', table }, workspaces = []) {
    if (!table) throw new Error('Table name is required.');
    const conn = this._resolveConnection(connId, workspaces);
    const t0 = Date.now();
    if (conn.driver === 'mongodb') {
      const res = await this._mongoSchema(conn, { schema, table });
      return { ...res, durationMs: Date.now() - t0 };
    }
    if (conn.driver === 'redis') throw new Error('Structure is not available for Redis keys.');
    const out =
      conn.driver === 'postgres'
        ? await this._pgStructure(conn, schema || 'public', table, database)
        : conn.driver === 'mysql'
          ? await this._mysqlStructure(conn, schema && schema !== 'public' ? schema : conn.database || '', table)
          : await this._sqliteStructure(conn, table);
    return { connId: conn.id, driver: conn.driver, table, ...out, durationMs: Date.now() - t0 };
  }

  async _pgStructure(conn, schema, table, database = '') {
    const client = await this._getPgClient(conn, database);
    const rel = await client.query(
      `SELECT c.oid, c.relkind, obj_description(c.oid, 'pg_class') AS comment,
              CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, true) END AS viewdef,
              CASE WHEN c.relkind IN ('r','p','m') THEN pg_total_relation_size(c.oid) END AS total_bytes,
              c.reltuples::bigint AS approx_rows
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, table],
    );
    const r = rel.rows[0];
    if (!r) throw new Error(`Table "${schema}.${table}" was not found.`);
    const cols = await client.query(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull,
              pg_get_expr(d.adbin, d.adrelid) AS def, a.attidentity AS identity, a.attgenerated AS generated,
              col_description(a.attrelid, a.attnum) AS comment
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [r.oid],
    );
    const idx = await client.query(
      `SELECT i.relname AS name, ix.indisunique AS is_unique, ix.indisprimary AS is_primary, am.amname AS method,
              pg_get_indexdef(ix.indexrelid) AS def, pg_relation_size(ix.indexrelid) AS bytes,
              ARRAY(SELECT pg_get_indexdef(ix.indexrelid, k + 1, true) FROM generate_subscripts(ix.indkey, 1) AS k ORDER BY k)::text[] AS columns,
              EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = ix.indexrelid AND con.contype IN ('p','u','x')) AS is_constraint
       FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_am am ON am.oid = i.relam
       WHERE ix.indrelid = $1 ORDER BY ix.indisprimary DESC, i.relname`,
      [r.oid],
    );
    const cons = await client.query(
      `SELECT con.conname AS name, con.contype AS type, pg_get_constraintdef(con.oid, true) AS def,
              ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord)::text[] AS columns,
              fn.nspname AS ref_schema, ft.relname AS ref_table,
              ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord)::text[] AS ref_columns,
              con.confupdtype AS on_update, con.confdeltype AS on_delete
       FROM pg_constraint con
       LEFT JOIN pg_class ft ON ft.oid = con.confrelid LEFT JOIN pg_namespace fn ON fn.oid = ft.relnamespace
       WHERE con.conrelid = $1 ORDER BY con.contype, con.conname`,
      [r.oid],
    );
    const incoming = await client.query(
      `SELECT con.conname AS name, n.nspname AS schema, t.relname AS table,
              ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord)::text[] AS columns,
              ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord)::text[] AS ref_columns
       FROM pg_constraint con JOIN pg_class t ON t.oid = con.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE con.confrelid = $1 AND con.contype = 'f' ORDER BY n.nspname, t.relname`,
      [r.oid],
    );
    const fkAction = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };
    const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`;
    let ddl;
    if (r.relkind === 'v' || r.relkind === 'm') {
      ddl = `${r.relkind === 'm' ? 'CREATE MATERIALIZED VIEW' : 'CREATE OR REPLACE VIEW'} ${qualified} AS\n${String(r.viewdef || '').trim()}`;
      if (!ddl.endsWith(';')) ddl += ';';
    } else {
      const lines = cols.rows.map((c) => {
        let line = `    ${quoteIdent(c.name)} ${c.type}`;
        if (c.identity === 'a') line += ' GENERATED ALWAYS AS IDENTITY';
        else if (c.identity === 'd') line += ' GENERATED BY DEFAULT AS IDENTITY';
        else if (c.generated === 's') line += ` GENERATED ALWAYS AS (${c.def}) STORED`;
        else if (c.def != null) line += ` DEFAULT ${c.def}`;
        if (c.notnull) line += ' NOT NULL';
        return line;
      });
      for (const c of cons.rows) {
        if (c.type === 'n') continue; // NOT NULL constraints (PG 18) are already on the column line
        lines.push(`    CONSTRAINT ${quoteIdent(c.name)} ${c.def}`);
      }
      ddl = `CREATE TABLE ${qualified} (\n${lines.join(',\n')}\n);`;
      const extraIdx = idx.rows.filter((i) => !i.is_constraint).map((i) => `${i.def};`);
      if (extraIdx.length) ddl += `\n\n${extraIdx.join('\n')}`;
    }
    if (r.comment) ddl += `\n\nCOMMENT ON ${r.relkind === 'v' ? 'VIEW' : r.relkind === 'm' ? 'MATERIALIZED VIEW' : 'TABLE'} ${qualified} IS ${pgLiteral(r.comment)};`;
    for (const c of cols.rows) {
      if (c.comment) ddl += `\nCOMMENT ON COLUMN ${qualified}.${quoteIdent(c.name)} IS ${pgLiteral(c.comment)};`;
    }
    return {
      schema,
      kind: r.relkind === 'v' ? 'view' : r.relkind === 'm' ? 'materialized view' : 'table',
      comment: r.comment || null,
      sizeBytes: r.total_bytes != null ? Number(r.total_bytes) : null,
      approxRows: Number(r.approx_rows) >= 0 ? Number(r.approx_rows) : null,
      indexes: idx.rows.map((i) => ({
        name: i.name,
        columns: i.columns || [],
        unique: Boolean(i.is_unique),
        primary: Boolean(i.is_primary),
        method: i.method,
        sizeBytes: i.bytes != null ? Number(i.bytes) : null,
        definition: i.def,
      })),
      foreignKeys: cons.rows
        .filter((c) => c.type === 'f')
        .map((c) => ({
          name: c.name,
          columns: c.columns || [],
          refSchema: c.ref_schema,
          refTable: c.ref_table,
          refColumns: c.ref_columns || [],
          onUpdate: fkAction[c.on_update] || null,
          onDelete: fkAction[c.on_delete] || null,
        })),
      constraints: cons.rows
        .filter((c) => c.type === 'c' || c.type === 'u' || c.type === 'x')
        .map((c) => ({ name: c.name, type: { c: 'CHECK', u: 'UNIQUE', x: 'EXCLUDE' }[c.type], definition: c.def })),
      referencedBy: incoming.rows.map((x) => ({ name: x.name, schema: x.schema, table: x.table, columns: x.columns || [], refColumns: x.ref_columns || [] })),
      ddl,
    };
  }

  async _mysqlStructure(conn, schema, table) {
    const client = await this._getMysqlClient(conn);
    const qualified = schema ? `${quoteMysqlIdent(schema)}.${quoteMysqlIdent(table)}` : quoteMysqlIdent(table);
    const [createRows] = await client.query(`SHOW CREATE TABLE ${qualified}`);
    const cr = createRows?.[0] || {};
    const isView = 'Create View' in cr;
    const ddl = `${String(cr['Create Table'] || cr['Create View'] || '').trim()};`;
    const [idxRows] = await client.query(
      `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, INDEX_TYPE AS method, COLUMN_NAME AS col, SUB_PART AS sub, EXPRESSION AS expr
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`,
      [schema, table],
    ).catch(async () =>
      client.query(
        `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, INDEX_TYPE AS method, COLUMN_NAME AS col, SUB_PART AS sub
         FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`,
        [schema, table],
      ),
    );
    const idxMap = new Map();
    for (const row of idxRows || []) {
      const name = String(row.name);
      if (!idxMap.has(name)) {
        idxMap.set(name, { name, columns: [], unique: Number(row.non_unique) === 0, primary: name === 'PRIMARY', method: String(row.method || '') });
      }
      idxMap.get(name).columns.push(row.col ? `${row.col}${row.sub ? `(${row.sub})` : ''}` : `(${row.expr || 'expr'})`);
    }
    const [fkRows] = await client.query(
      `SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_SCHEMA AS ref_schema,
              k.REFERENCED_TABLE_NAME AS ref_table, k.REFERENCED_COLUMN_NAME AS ref_col, r.UPDATE_RULE AS on_update, r.DELETE_RULE AS on_delete
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
       WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [schema, table],
    );
    const fkMap = new Map();
    for (const row of fkRows || []) {
      if (!fkMap.has(row.name)) {
        fkMap.set(row.name, { name: row.name, columns: [], refSchema: row.ref_schema, refTable: row.ref_table, refColumns: [], onUpdate: row.on_update, onDelete: row.on_delete });
      }
      const fk = fkMap.get(row.name);
      fk.columns.push(row.col);
      fk.refColumns.push(row.ref_col);
    }
    const [inRows] = await client.query(
      `SELECT CONSTRAINT_NAME AS name, TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS \`table\`, COLUMN_NAME AS col, REFERENCED_COLUMN_NAME AS ref_col
       FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?
       ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
      [schema, table],
    );
    const inMap = new Map();
    for (const row of inRows || []) {
      const key = `${row.schema}.${row.table}.${row.name}`;
      if (!inMap.has(key)) inMap.set(key, { name: row.name, schema: row.schema, table: row.table, columns: [], refColumns: [] });
      inMap.get(key).columns.push(row.col);
      inMap.get(key).refColumns.push(row.ref_col);
    }
    let meta = {};
    try {
      const [t] = await client.query(
        'SELECT TABLE_COMMENT AS comment, TABLE_ROWS AS approx_rows, DATA_LENGTH + INDEX_LENGTH AS bytes, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        [schema, table],
      );
      meta = t?.[0] || {};
    } catch {
      // optional
    }
    return {
      schema,
      kind: isView ? 'view' : 'table',
      engine: meta.engine || null,
      comment: meta.comment || null,
      sizeBytes: meta.bytes != null ? Number(meta.bytes) : null,
      approxRows: meta.approx_rows != null ? Number(meta.approx_rows) : null,
      indexes: [...idxMap.values()],
      foreignKeys: [...fkMap.values()],
      constraints: [],
      referencedBy: [...inMap.values()],
      ddl,
    };
  }

  async _sqliteStructure(conn, table) {
    const db = await this._getSqliteDb(conn);
    const master = await db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type = 'table' DESC, type = 'view' DESC, name`).all(table);
    const self = master.find((m) => m.name === table);
    if (!self) throw new Error(`Table "${table}" was not found.`);
    const idxList = await db.prepare(`PRAGMA index_list(${quoteIdent(table)})`).all();
    const indexes = [];
    for (const ix of idxList) {
      const info = await db.prepare(`PRAGMA index_info(${quoteIdent(ix.name)})`).all();
      const def = master.find((m) => m.type === 'index' && m.name === ix.name);
      indexes.push({
        name: String(ix.name),
        columns: info.map((c) => String(c.name ?? '(expr)')),
        unique: Number(ix.unique) === 1,
        primary: ix.origin === 'pk',
        method: ix.origin === 'pk' ? 'primary key' : ix.origin === 'u' ? 'unique constraint' : 'btree',
        definition: def?.sql || null,
      });
    }
    const pkCols = (await db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all()).filter((c) => Number(c.pk) > 0).sort((a, b) => a.pk - b.pk);
    if (pkCols.length && !indexes.some((i) => i.primary)) {
      indexes.unshift({ name: 'PRIMARY KEY', columns: pkCols.map((c) => String(c.name)), unique: true, primary: true, method: 'rowid', definition: null });
    }
    const fkRows = await db.prepare(`PRAGMA foreign_key_list(${quoteIdent(table)})`).all();
    const fkMap = new Map();
    for (const f of fkRows) {
      if (!fkMap.has(f.id)) fkMap.set(f.id, { name: `fk_${f.id}`, columns: [], refSchema: 'main', refTable: f.table, refColumns: [], onUpdate: f.on_update, onDelete: f.on_delete });
      fkMap.get(f.id).columns.push(f.from);
      fkMap.get(f.id).refColumns.push(f.to);
    }
    const referencedBy = [];
    const others = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> ? LIMIT 300`).all(table);
    for (const o of others) {
      try {
        const list = await db.prepare(`PRAGMA foreign_key_list(${quoteIdent(o.name)})`).all();
        const grouped = new Map();
        for (const f of list.filter((x) => x.table === table)) {
          if (!grouped.has(f.id)) grouped.set(f.id, { name: `fk_${f.id}`, schema: 'main', table: o.name, columns: [], refColumns: [] });
          grouped.get(f.id).columns.push(f.from);
          grouped.get(f.id).refColumns.push(f.to);
        }
        referencedBy.push(...grouped.values());
      } catch {
        // virtual tables
      }
    }
    const ddl = master.map((m) => `${String(m.sql).trim()};`).join('\n\n');
    return {
      schema: 'main',
      kind: self.type,
      comment: null,
      sizeBytes: null,
      approxRows: null,
      indexes,
      foreignKeys: [...fkMap.values()],
      constraints: [],
      referencedBy,
      ddl,
    };
  }

  _qualifiedFor(conn, schema, table) {
    if (conn.driver === 'postgres') return `${quoteIdent(schema || 'public')}.${quoteIdent(table)}`;
    if (conn.driver === 'mysql') {
      const s = schema && schema !== 'public' ? schema : conn.database || '';
      return s ? `${quoteMysqlIdent(s)}.${quoteMysqlIdent(table)}` : quoteMysqlIdent(table);
    }
    return quoteIdent(table);
  }

  /** count | truncate | drop for one table or view (SQL), keyed by identifiers so nothing is user-concatenated. */
  async tableAction(connId, { op, database = '', schema = 'public', table, kind = 'table', cascade = false }, workspaces = []) {
    if (!table) throw new Error('Table name is required.');
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver === 'redis' || conn.driver === 'mongodb') throw new Error('Use the key/collection actions for this connection.');
    const qualified = this._qualifiedFor(conn, schema, table);
    const t0 = Date.now();
    if (op === 'count') {
      const res = await this.runQuery(conn.id, { sql: `SELECT COUNT(*) AS count FROM ${qualified}`, limit: 1, readOnly: true, database }, workspaces);
      return { connId: conn.id, op, table, count: Number(res.rows?.[0]?.[0] ?? 0), durationMs: Date.now() - t0 };
    }
    this._assertWritable(conn, `${op} ${table}`);
    let sql;
    if (op === 'truncate') {
      if (kind !== 'table') throw new Error('Only tables can be truncated.');
      sql = conn.driver === 'sqlite' ? `DELETE FROM ${qualified}` : `TRUNCATE TABLE ${qualified}${conn.driver === 'postgres' && cascade ? ' CASCADE' : ''}`;
    } else if (op === 'drop') {
      const what = kind === 'view' ? 'VIEW' : kind === 'materialized view' && conn.driver === 'postgres' ? 'MATERIALIZED VIEW' : 'TABLE';
      sql = `DROP ${what} ${qualified}${conn.driver === 'postgres' && cascade ? ' CASCADE' : ''}`;
    } else {
      throw new Error(`Unsupported table action: ${op}`);
    }
    const res = await this.runQuery(conn.id, { sql, limit: 1, database }, workspaces);
    return { connId: conn.id, op, table, sql, affected: res.rowCount ?? 0, durationMs: Date.now() - t0 };
  }

  async _inTxn(conn, fn, database = '') {
    const lockKey = this._lockKey(conn, database);
    return this._withTxnLock(lockKey, async () => {
      if (conn.driver === 'postgres' || conn.driver === 'mysql') {
        const client = conn.driver === 'postgres' ? await this._getPgClient(conn, database) : await this._getMysqlClient(conn);
        this._wrapClientForTxn(client, lockKey);
        await client.query(conn.driver === 'mysql' ? 'START TRANSACTION' : 'BEGIN');
        try {
          const out = await fn();
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        }
      }
      const db = await this._getSqliteDb(conn);
      if (db instanceof CliSqliteDatabaseSync) return db.runInTransaction(fn);
      await db.exec('BEGIN');
      try {
        const out = await fn();
        await db.exec('COMMIT');
        return out;
      } catch (err) {
        try {
          await db.exec('ROLLBACK');
        } catch {
          // already rolled back
        }
        throw err;
      }
    });
  }

  /** Apply staged grid edits (many cells across rows) in one transaction: all of them or none. */
  async applyChanges(connId, { database = '', schema = 'public', table, changes = [] }, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver === 'redis' || conn.driver === 'mongodb') throw new Error('Staged edits are only available for SQL tables.');
    this._assertWritable(conn, 'save changes');
    if (!Array.isArray(changes) || !changes.length) throw new Error('No changes to save.');
    if (changes.length > MAX_MUTATION_ROWS) throw new Error(`At most ${MAX_MUTATION_ROWS} rows can be saved at once.`);
    const t0 = Date.now();
    const rows = await this._inTxn(
      conn,
      async () => {
        if (conn.driver === 'sqlite') {
          const db = await this._getSqliteDb(conn);
          if (db instanceof CliSqliteDatabaseSync) {
            const ctx = { ...(await this._getEditContext(conn, { database, schema, table })), table };
            const statements = ['CREATE TEMP TABLE __sk_assert(x INTEGER CHECK(x=1))'];
            const whereClauses = [];
            for (const ch of changes) {
              const entries = this._normalizeValues(ctx, conn.driver, ch.values || {});
              if (!entries.length) throw new Error('No column values to update.');
              const ph = makePlaceholder(conn.driver);
              const params = [];
              const setSql = entries
                .map(({ col, value }) => {
                  params.push(value);
                  return `${ctx.q(col.name)} = ${ph.next()}`;
                })
                .join(', ');
              const where = this._buildPkWhere(ctx, conn.driver, [ch.pkFilter || {}], ph);
              params.push(...where.params);
              statements.push(bindSqliteParams(`UPDATE ${ctx.qualified} SET ${setSql} WHERE ${where.sql}`, params));
              statements.push('INSERT INTO __sk_assert VALUES(changes())');
              whereClauses.push(`(${bindSqliteParams(where.sql, where.params)})`);
            }
            statements.push(`SELECT * FROM ${ctx.qualified} WHERE ${whereClauses.join(' OR ')}`);
            let updated;
            try {
              updated = await db.execTxnBatch(statements, { json: true });
            } catch (err) {
              if (/CHECK constraint failed/i.test(err?.message || '')) {
                throw new Error(`Expected every staged edit to touch exactly 1 row in "${table}".`);
              }
              throw err;
            }
            return (updated || []).map((r) => serializeRowObject(r));
          }
        }
        const out = [];
        for (const ch of changes) {
          const r = await this.updateRow(conn.id, { database, schema, table, values: ch.values || {}, pkFilter: ch.pkFilter || {} }, workspaces);
          out.push(r.row);
        }
        return out;
      },
      database,
    );
    return { connId: conn.id, driver: conn.driver, table, affected: rows.length, rows, durationMs: Date.now() - t0 };
  }

  /** Run several statements in order and return one result per statement (stops at the first error). */
  async runScript(connId, { sql, limit = DEFAULT_PREVIEW_LIMIT, readOnly = false, mongoDb = '', database = '' }, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    const text = String(sql || '').trim();
    if (!text) throw new Error('Query is empty.');
    const stmts =
      conn.driver === 'mongodb'
        ? splitMongoScript(text)
        : conn.driver === 'redis'
          ? text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('//'))
          : splitSqlStatements(text, { backslashEscape: conn.driver === 'mysql' });
    if (!stmts.length) throw new Error('Query is empty.');
    if (stmts.length > MAX_SCRIPT_STATEMENTS) throw new Error(`Run at most ${MAX_SCRIPT_STATEMENTS} statements at a time.`);
    const t0 = Date.now();
    const results = [];
    let db = mongoDb;
    for (const stmt of stmts) {
      try {
        const res = await this.runQuery(conn.id, { sql: stmt, limit, readOnly, mongoDb: db, database }, workspaces);
        if (res.useDb) db = res.useDb;
        results.push({ ...res, statement: stmt });
      } catch (err) {
        results.push({ statement: stmt, error: conn.driver === 'mongodb' ? friendlyMongoError(err) : err.message });
        break;
      }
    }
    return { connId: conn.id, driver: conn.driver, results, ...(conn.driver === 'mongodb' ? { db } : {}), statements: stmts.length, durationMs: Date.now() - t0 };
  }

  setConnectionPrefs(connId, prefs = {}, workspaces = []) {
    const conn = this._resolveConnectionBase(connId, workspaces);
    const saved = this.store.setPrefs(conn.id, prefs);
    // A read-only lock or env tag belongs to the whole merged row, not only to one service's .env entry
    if (conn.source === 'env') {
      const key = envTargetKey(conn);
      for (const twin of this.envCache.values()) {
        if (twin.id !== conn.id && envTargetKey(twin) === key) this.store.setPrefs(twin.id, prefs);
      }
    }
    return { connId: conn.id, ...saved };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Redis: switch logical database, server info
  // ---------------------------------------------------------------------------------------------------------------

  async redisSelectDb(connId, { db }, workspaces = []) {
    const conn = this._resolveConnectionBase(connId, workspaces);
    if (conn.driver !== 'redis') throw new Error('Database switching is only available for Redis.');
    const idx = String(db ?? '').trim();
    if (!/^\d{1,3}$/.test(idx)) throw new Error('Redis database index must be a number (0-15 on a default server).');
    if (idx === String(conn.database || '0')) this._redisDbOverride.delete(conn.id);
    else this._redisDbOverride.set(conn.id, idx);
    await this.disconnect(conn.id);
    const resolved = this._resolveConnection(conn.id, workspaces);
    try {
      await this._getRedisClient(resolved);
    } catch (err) {
      this._redisDbOverride.delete(conn.id);
      await this.disconnect(conn.id);
      throw err;
    }
    return { connId: conn.id, database: idx };
  }

  async redisInfo(connId, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver !== 'redis') throw new Error('Server info is only available for Redis.');
    const client = await this._getRedisClient(conn);
    const t0 = Date.now();
    const raw = String((await client.command('INFO')) || '');
    const keyspace = [];
    for (const line of raw.split(/\r?\n/)) {
      const m = /^db(\d+):keys=(\d+),expires=(\d+)(?:,avg_ttl=(\d+))?/.exec(line);
      if (m) keyspace.push({ db: m[1], keys: Number(m[2]), expires: Number(m[3]), avgTtl: m[4] != null ? Number(m[4]) : null });
    }
    let databases = null;
    try {
      const cfg = await client.command('CONFIG', 'GET', 'databases');
      if (Array.isArray(cfg) && cfg[1] != null) databases = Number(cfg[1]) || null;
    } catch {
      // CONFIG is often disabled on managed Redis
    }
    let slowlog = [];
    try {
      const sl = await client.command('SLOWLOG', 'GET', '10');
      slowlog = (Array.isArray(sl) ? sl : []).map((e) => ({
        id: e?.[0],
        at: Number(e?.[1]) * 1000,
        micros: Number(e?.[2]),
        command: Array.isArray(e?.[3]) ? e[3].map(String).join(' ').slice(0, 200) : '',
      }));
    } catch {
      // SLOWLOG may be restricted
    }
    let clients = null;
    try {
      const cl = String((await client.command('CLIENT', 'LIST')) || '');
      clients = cl.split(/\r?\n/).filter(Boolean).length;
    } catch {
      // restricted
    }
    return { connId: conn.id, currentDb: String(conn.database || '0'), info: raw, keyspace, databases, slowlog, clients, durationMs: Date.now() - t0 };
  }

  async _runSqliteQuery(db, conn, trimmed, safeLimit, t0) {
    const stmts = splitSqlStatements(trimmed);
    if (stmts.length === 0) throw new Error('SQL query is empty.');
    if (stmts.length > 1) {
      await db.exec(`${stmts.slice(0, -1).join(';\n')};`);
    }
    const lastSql = stmts[stmts.length - 1];
    const stmt = db.prepare(lastSql);
    const stmtCols = stmt.columns ? stmt.columns().map((c) => c.name) : [];
    if (stmtCols.length > 0 || stmt.isReader) {
      const iter = stmt.iterate ? stmt.iterate() : await stmt.all();
      const rowsArr = Array.isArray(iter) ? iter : null;
      const resolvedCols =
        stmtCols.length > 0
          ? stmtCols
          : rowsArr && rowsArr.length > 0
            ? Object.keys(rowsArr[0])
            : [];
      const packed = packRows(rowsArr || iter, resolvedCols, safeLimit);
      return {
        connId: conn.id,
        driver: 'sqlite',
        command: 'SELECT',
        columns: resolvedCols,
        rows: packed.rows,
        clippedCells: packed.clippedCells,
        rowCount: packed.rows.length,
        totalReturned: packed.rows.length,
        limit: safeLimit,
        truncated: packed.truncated,
        truncatedReason: packed.truncatedReason,
        durationMs: Date.now() - t0,
      };
    }

    const info = await stmt.run();
    return {
      connId: conn.id,
      driver: 'sqlite',
      command: lastSql.split(/\s+/)[0].toUpperCase(),
      columns: [],
      rows: [],
      rowCount: Number(info?.changes ?? 0),
      lastInsertRowid: info?.lastInsertRowid != null ? String(info.lastInsertRowid) : null,
      limit: safeLimit,
      truncated: false,
      truncatedReason: null,
      durationMs: Date.now() - t0,
    };
  }

  async importTableRows(connId, { database = '', schema = 'public', table, format = 'csv', rawText = '' }, workspaces = []) {
    if (!table) throw new Error('Table name is required.');
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver === 'redis' || conn.driver === 'mongodb') {
      throw new Error('SQL CSV/JSON import is only supported for SQL tables.');
    }
    this._assertWritable(conn, 'import rows');
    const parsed = parseSqlImportData(format, rawText);
    const ctx = { ...(await this._getEditContext(conn, { database, schema, table })), table };
    const colByLower = new Map(ctx.schemaRes.columns.map((c) => [c.name.toLowerCase(), c]));
    const matchedCols = [];
    for (const srcCol of parsed.columns) {
      const target = colByLower.get(String(srcCol).toLowerCase());
      if (target && !matchedCols.some((m) => m.col.name === target.name)) {
        matchedCols.push({ srcCol, col: target });
      }
    }
    if (!matchedCols.length) {
      throw new Error(`None of the input columns (${parsed.columns.join(', ')}) match "${table}".`);
    }

    const t0 = Date.now();
    const inserted = await this._inTxn(
      conn,
      async () => {
        let count = 0;
        for (const rowObj of parsed.rows) {
          const ph = makePlaceholder(conn.driver);
          const colNames = [];
          const params = [];
          for (const { srcCol, col } of matchedCols) {
            if (!(srcCol in rowObj)) continue;
            const rawVal = rowObj[srcCol];
            colNames.push(ctx.q(col.name));
            params.push(
              rawVal === null || rawVal === undefined || (rawVal === '' && col.nullable)
                ? null
                : coerceValueForColumn(col, rawVal, conn.driver),
            );
          }
          if (!colNames.length) continue;
          const placeholders = colNames.map(() => ph.next()).join(', ');
          const sql = `INSERT INTO ${ctx.qualified} (${colNames.join(', ')}) VALUES (${placeholders})`;
          await this._execWrite(conn, sql, params, { returning: false, database });
          count += 1;
        }
        return count;
      },
      database,
    );

    return {
      connId: conn.id,
      driver: conn.driver,
      schema: ctx.targetSchema,
      table,
      inserted,
      matchedColumns: matchedCols.map((m) => m.col.name),
      durationMs: Date.now() - t0,
    };
  }

  async getSchemaDiagram(connId, { database = '', schema = '', maxTables = 40, inferRelations = 'auto' } = {}, workspaces = []) {
    const conn = this._resolveConnection(connId, workspaces);
    if (conn.driver === 'redis' || conn.driver === 'mongodb') {
      throw new Error('ER Diagram is only supported for SQL databases (PostgreSQL, MySQL, SQLite).');
    }
    const t0 = Date.now();
    const cap = Math.max(5, Math.min(Number(maxTables) || 40, 200));
    const listRes = await this.listTables(conn.id, workspaces, { database });
    const allTables = (listRes.tables || []).filter((t) => t.type !== 'view');
    const defaultSchema = conn.driver === 'sqlite' ? 'main' : conn.driver === 'mysql' ? conn.database || '' : 'public';
    const schemas = [...new Set(allTables.map((t) => t.schema || defaultSchema).filter(Boolean))];
    let tables = schema ? allTables.filter((t) => (t.schema || defaultSchema) === schema) : allTables;
    const totalTables = tables.length;
    tables = tables.slice(0, cap);

    const nodes = [];
    const rawRelations = [];
    const cleanIdent = (s) => String(s || '').replace(/[^A-Za-z0-9_.-]/g, '_');
    const selectedSchemas = new Set(tables.map((t) => t.schema || defaultSchema));
    const nameCounts = new Map();
    for (const t of tables) nameCounts.set(t.name, (nameCounts.get(t.name) || 0) + 1);
    const qualifyNames = selectedSchemas.size > 1 || [...nameCounts.values()].some((n) => n > 1);
    const keyOf = (sch, tbl) => `${sch || defaultSchema}.${tbl}`;
    const labelOf = (sch, tbl) => (qualifyNames && sch ? `${sch}.${tbl}` : tbl);
    const approxRowsByKey = new Map(tables.map((t) => [keyOf(t.schema || defaultSchema, t.name), t.approxRows ?? null]));

    if (tables.length > 0 && conn.driver === 'postgres') {
      const targetDb = this._pgDbName(conn, database);
      const client = await this._getPgClient(conn, targetDb);
      const tableKeys = tables.map((t) => `${t.schema || 'public'}.${t.name}`);
      const [colRes, fkRes] = await Promise.all([
        client.query(
          `SELECT n.nspname AS schema, c.relname AS table_name, a.attname AS name,
                  format_type(a.atttypid, a.atttypmod) AS type,
                  EXISTS (
                    SELECT 1 FROM pg_catalog.pg_index i
                    WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)
                  ) AS is_pk
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
           WHERE (n.nspname || '.' || c.relname) = ANY ($1::text[])
             AND a.attnum > 0 AND NOT a.attisdropped
           ORDER BY n.nspname, c.relname, a.attnum`,
          [tableKeys],
        ),
        client.query(
          `SELECT n.nspname AS from_schema, c.relname AS from_table,
                  fn.nspname AS to_schema, ft.relname AS to_table,
                  ARRAY(
                    SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                    ORDER BY k.ord
                  )::text[] AS columns,
                  ARRAY(
                    SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
                    ORDER BY k.ord
                  )::text[] AS ref_columns
           FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_catalog.pg_class ft ON ft.oid = con.confrelid
           JOIN pg_catalog.pg_namespace fn ON fn.oid = ft.relnamespace
           WHERE con.contype = 'f'
             AND (n.nspname || '.' || c.relname) = ANY ($1::text[])
           ORDER BY n.nspname, c.relname, con.conname`,
          [tableKeys],
        ),
      ]);
      const colsByTable = new Map();
      for (const r of colRes.rows || []) {
        const k = keyOf(r.schema, r.table_name);
        if (!colsByTable.has(k)) colsByTable.set(k, []);
        colsByTable.get(k).push({ name: String(r.name), type: String(r.type || 'text'), pk: Boolean(r.is_pk) });
      }
      for (const t of tables) {
        const tblSchema = t.schema || 'public';
        const k = keyOf(tblSchema, t.name);
        nodes.push({ schema: tblSchema, name: t.name, approxRows: approxRowsByKey.get(k) ?? null, columns: colsByTable.get(k) || [] });
      }
      for (const r of fkRes.rows || []) {
        rawRelations.push({
          fromSchema: r.from_schema,
          from: r.from_table,
          toSchema: r.to_schema,
          to: r.to_table,
          fromColumns: r.columns || [],
          toColumns: r.ref_columns || [],
          toColumn: (r.ref_columns || [])[0] || '',
          label: (r.columns || []).join(', ') || 'fk',
        });
      }
    } else if (tables.length > 0 && conn.driver === 'mysql') {
      const client = await this._getMysqlClient(conn);
      const schemaList = [...new Set(tables.map((t) => t.schema || conn.database || '').filter(Boolean))];
      const tableNames = [...new Set(tables.map((t) => t.name))];
      const selectedSet = new Set(tables.map((t) => keyOf(t.schema || conn.database || '', t.name)));
      const schPlaceholders = schemaList.map(() => '?').join(', ');
      const tblPlaceholders = tableNames.map(() => '?').join(', ');
      const [colRes, fkRes] = await Promise.all([
        client.query(
          `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS table_name, COLUMN_NAME AS name,
                  COLUMN_TYPE AS type, COLUMN_KEY AS col_key
           FROM information_schema.columns
           WHERE TABLE_SCHEMA IN (${schPlaceholders}) AND TABLE_NAME IN (${tblPlaceholders})
           ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
          [...schemaList, ...tableNames],
        ),
        client.query(
          `SELECT TABLE_SCHEMA AS from_schema, TABLE_NAME AS from_table, CONSTRAINT_NAME AS cname,
                  COLUMN_NAME AS col, REFERENCED_TABLE_SCHEMA AS to_schema, REFERENCED_TABLE_NAME AS to_table,
                  REFERENCED_COLUMN_NAME AS ref_col
           FROM information_schema.KEY_COLUMN_USAGE
           WHERE TABLE_SCHEMA IN (${schPlaceholders}) AND TABLE_NAME IN (${tblPlaceholders})
             AND REFERENCED_TABLE_NAME IS NOT NULL
           ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
          [...schemaList, ...tableNames],
        ),
      ]);
      const colsByTable = new Map();
      for (const r of colRes[0] || []) {
        const k = keyOf(r.schema, r.table_name);
        if (!selectedSet.has(k)) continue;
        if (!colsByTable.has(k)) colsByTable.set(k, []);
        colsByTable.get(k).push({
          name: String(r.name),
          type: String(r.type || 'text'),
          pk: String(r.col_key || '').toUpperCase() === 'PRI',
        });
      }
      for (const t of tables) {
        const tblSchema = t.schema || conn.database || '';
        const k = keyOf(tblSchema, t.name);
        nodes.push({ schema: tblSchema, name: t.name, approxRows: approxRowsByKey.get(k) ?? null, columns: colsByTable.get(k) || [] });
      }
      const fkMap = new Map();
      for (const r of fkRes[0] || []) {
        const fromKey = keyOf(r.from_schema, r.from_table);
        if (!selectedSet.has(fromKey)) continue;
        const fkKey = `${fromKey}.${r.cname}`;
        if (!fkMap.has(fkKey)) {
          fkMap.set(fkKey, {
            fromSchema: String(r.from_schema),
            from: String(r.from_table),
            toSchema: String(r.to_schema || r.from_schema),
            to: String(r.to_table),
            columns: [],
            refColumns: [],
          });
        }
        fkMap.get(fkKey).columns.push(String(r.col));
        if (r.ref_col) fkMap.get(fkKey).refColumns.push(String(r.ref_col));
      }
      for (const fk of fkMap.values()) {
        rawRelations.push({
          fromSchema: fk.fromSchema,
          from: fk.from,
          toSchema: fk.toSchema,
          to: fk.to,
          fromColumns: fk.columns,
          toColumns: fk.refColumns,
          toColumn: fk.refColumns[0] || '',
          label: fk.columns.join(', ') || 'fk',
        });
      }
    } else if (tables.length > 0) {
      const db = await this._getSqliteDb(conn);
      for (const t of tables) {
        const [colRows, fkRows] = await Promise.all([
          db.prepare(`PRAGMA table_info(${quoteIdent(t.name)})`).all(),
          db.prepare(`PRAGMA foreign_key_list(${quoteIdent(t.name)})`).all(),
        ]);
        nodes.push({
          schema: 'main',
          name: t.name,
          approxRows: approxRowsByKey.get(keyOf('main', t.name)) ?? null,
          columns: (colRows || []).map((c) => ({
            name: String(c.name),
            type: String(c.type || 'ANY'),
            pk: Number(c.pk) > 0,
          })),
        });
        const fkMap = new Map();
        for (const f of fkRows || []) {
          if (!fkMap.has(f.id)) fkMap.set(f.id, { to: String(f.table), columns: [], refColumns: [] });
          fkMap.get(f.id).columns.push(String(f.from));
          if (f.to) fkMap.get(f.id).refColumns.push(String(f.to));
        }
        for (const fk of fkMap.values()) {
          rawRelations.push({
            fromSchema: 'main',
            from: t.name,
            toSchema: 'main',
            to: fk.to,
            fromColumns: fk.columns,
            toColumns: fk.refColumns,
            toColumn: fk.refColumns[0] || '',
            label: fk.columns.join(', ') || 'fk',
          });
        }
      }
    }

    const nodeKeySet = new Set(nodes.map((n) => keyOf(n.schema, n.name)));
    const explicitRelations = rawRelations
      .filter((r) => nodeKeySet.has(keyOf(r.fromSchema, r.from)) && nodeKeySet.has(keyOf(r.toSchema, r.to)))
      .map((r) => ({
        fromSchema: r.fromSchema,
        from: r.from,
        toSchema: r.toSchema,
        to: r.to,
        fromColumns: r.fromColumns || [],
        toColumns: r.toColumns || [],
        toColumn: r.toColumn || '',
        label: r.label,
        inferred: false,
      }));
    const inferMode = inferRelations === false || inferRelations === 'off' ? 'off' : inferRelations === true || inferRelations === 'on' ? 'on' : 'auto';
    const inferredRelations =
      inferMode === 'on' || (inferMode === 'auto' && explicitRelations.length === 0)
        ? inferSchemaRelations(nodes, explicitRelations)
        : [];
    const relations = [...explicitRelations, ...inferredRelations];

    const lines = ['erDiagram'];
    for (const r of relations) {
      const fromIdent = cleanIdent(labelOf(r.fromSchema, r.from));
      const toIdent = cleanIdent(labelOf(r.toSchema, r.to));
      const link = r.inferred ? '..' : '--';
      lines.push(`  ${toIdent} ||${link}o{ ${fromIdent} : "${String(r.label || 'fk').replace(/"/g, "'")}"`);
    }
    for (const n of nodes) {
      const fkCols = new Set(
        relations
          .filter((r) => keyOf(r.fromSchema, r.from) === keyOf(n.schema, n.name))
          .flatMap((r) => String(r.label || '').split(',').map((x) => x.trim())),
      );
      lines.push(`  ${cleanIdent(labelOf(n.schema, n.name))} {`);
      for (const c of n.columns.slice(0, 30)) {
        const typeTok = String(c.type || 'text').split(/\s+/)[0].replace(/[^A-Za-z0-9_()]/g, '') || 'text';
        const keyTag = c.pk ? ' PK' : fkCols.has(c.name) ? ' FK' : '';
        lines.push(`    ${typeTok} ${cleanIdent(c.name)}${keyTag}`);
      }
      lines.push('  }');
    }

    return {
      connId: conn.id,
      driver: conn.driver,
      database: database || listRes.database || conn.database || '',
      schema,
      schemas,
      totalTables,
      tableCount: nodes.length,
      relationCount: relations.length,
      explicitRelationCount: explicitRelations.length,
      inferredRelationCount: inferredRelations.length,
      truncated: totalTables > nodes.length,
      tables: nodes,
      relations,
      mermaid: lines.join('\n'),
      durationMs: Date.now() - t0,
    };
  }
}
