// MongoDB support for the Database Monitor: a small mongosh-style parser (no eval), URI helpers and a command
// executor. The `mongodb` driver is only imported when a MongoDB connection is actually used.

import { randomBytes } from 'node:crypto';
import { dbLimits } from './db_limits.mjs';

const MAX_DOC_BYTES = 200 * 1024;
const MAX_RESULT_BYTES = 600 * 1024;

let mongoModPromise = null;
export function loadMongoModule() {
  if (!mongoModPromise) {
    mongoModPromise = import('mongodb').catch((err) => {
      mongoModPromise = null;
      throw new Error(`MongoDB driver is not installed (${err.message}). Run "npm install" in the Sidekick folder.`);
    });
  }
  return mongoModPromise;
}

// ---------------------------------------------------------------------------------------------------------------
// URI helpers
// ---------------------------------------------------------------------------------------------------------------

const MONGO_URI_RE = /^(mongodb(?:\+srv)?):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^/?#]+)(?:\/([^?#]*))?(?:\?([^#]*))?$/i;

export function isMongoUri(raw) {
  return /^mongodb(\+srv)?:\/\//i.test(String(raw || '').trim());
}

export function parseMongoUri(raw) {
  const text = String(raw || '').trim();
  const m = MONGO_URI_RE.exec(text);
  if (!m) throw new Error('Invalid MongoDB connection URI.');
  const srv = m[1].toLowerCase() === 'mongodb+srv';
  const hosts = m[4];
  const params = new URLSearchParams(m[6] || '');
  let host = hosts;
  let port = 0;
  if (!srv && !hosts.includes(',')) {
    const hp = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hosts);
    if (hp) {
      host = hp[1];
      port = Number(hp[2]) || 27017;
    }
  }
  const tlsParam = String(params.get('tls') ?? params.get('ssl') ?? '').toLowerCase();
  return {
    driver: 'mongodb',
    host,
    port,
    database: decodeURIComponent(m[5] || ''),
    username: decodeURIComponent(m[2] || ''),
    password: decodeURIComponent(m[3] || ''),
    ssl: srv ? tlsParam !== 'false' : tlsParam === 'true',
    sslRejectUnauthorized: true,
    srv,
    options: params.toString(),
    filePath: '',
  };
}

export function buildMongoUri(conn, { withPassword = true } = {}) {
  const scheme = conn.srv ? 'mongodb+srv' : 'mongodb';
  const user = conn.username ? encodeURIComponent(conn.username) : '';
  const pass = withPassword && conn.password ? `:${encodeURIComponent(conn.password)}` : '';
  const auth = user ? `${user}${pass}@` : '';
  const host = String(conn.host || 'localhost').trim();
  const hostPart = conn.srv || host.includes(',') || /:\d+$/.test(host) ? host : `${host}:${conn.port || 27017}`;
  const params = new URLSearchParams(conn.options || '');
  if (conn.ssl && !conn.srv && !params.has('tls') && !params.has('ssl')) params.set('tls', 'true');
  const qs = params.toString();
  return `${scheme}://${auth}${hostPart}/${encodeURIComponent(conn.database || '')}${qs ? `?${qs}` : ''}`;
}

// ---------------------------------------------------------------------------------------------------------------
// mongosh-style literal / expression parser (safe subset; nothing is evaluated as JavaScript)
// ---------------------------------------------------------------------------------------------------------------

const PUNCT = new Set(['{', '}', '[', ']', '(', ')', ',', ':', '.', ';']);
const REGEX_PREV = new Set(['(', ',', '[', '{', ':', ';', null]);

function tokenize(src) {
  const toks = [];
  let i = 0;
  const n = src.length;
  const prevPunct = () => {
    const t = toks[toks.length - 1];
    if (!t) return null;
    return t.t === 'punc' ? t.v : 'x';
  };
  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      let out = '';
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\' && i + 1 < n) {
          const e = src[i + 1];
          const map = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
          if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
            out += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
            i += 6;
            continue;
          }
          out += map[e] ?? e;
          i += 2;
          continue;
        }
        out += src[i++];
      }
      if (i >= n) throw new Error('Unterminated string literal.');
      i++;
      toks.push({ t: 'str', v: out });
      continue;
    }
    if (ch === '/' && REGEX_PREV.has(prevPunct())) {
      let j = i + 1;
      let inClass = false;
      while (j < n) {
        const c = src[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        else if (c === '\n') break;
        j++;
      }
      if (src[j] !== '/') throw new Error('Unterminated regular expression.');
      const pattern = src.slice(i + 1, j);
      j++;
      let flags = '';
      while (j < n && /[a-z]/i.test(src[j])) flags += src[j++];
      toks.push({ t: 'regex', v: { pattern, flags } });
      i = j;
      continue;
    }
    const numM = /^-?(?:0x[0-9a-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/i.exec(src.slice(i));
    if (numM && (ch !== '-' || prevPunct() !== 'x')) {
      toks.push({ t: 'num', v: Number(numM[0]), raw: numM[0] });
      i += numM[0].length;
      continue;
    }
    const idM = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
    if (idM) {
      toks.push({ t: 'ident', v: idM[0] });
      i += idM[0].length;
      continue;
    }
    if (PUNCT.has(ch)) {
      toks.push({ t: 'punc', v: ch });
      i++;
      continue;
    }
    throw new Error(`Unexpected character "${ch}" at position ${i + 1}.`);
  }
  return toks;
}

class Parser {
  constructor(src) {
    this.toks = tokenize(src);
    this.pos = 0;
  }
  peek(o = 0) {
    return this.toks[this.pos + o];
  }
  next() {
    return this.toks[this.pos++];
  }
  isPunc(v, o = 0) {
    const t = this.peek(o);
    return Boolean(t && t.t === 'punc' && t.v === v);
  }
  expect(v) {
    const t = this.next();
    if (!t || t.t !== 'punc' || t.v !== v) {
      throw new Error(`Expected "${v}"${t ? ` but found "${t.raw ?? (typeof t.v === 'object' ? '/regex/' : t.v)}"` : ' before end of input'}.`);
    }
  }
  atEnd() {
    while (this.isPunc(';')) this.pos++;
    return this.pos >= this.toks.length;
  }
  parseExpression() {
    let node = this.parsePrimary();
    for (;;) {
      if (this.isPunc('.')) {
        this.next();
        const id = this.next();
        if (!id || id.t !== 'ident') throw new Error('Expected a property name after ".".');
        node = { k: 'member', obj: node, prop: id.v };
      } else if (this.isPunc('[') && node.k !== 'array') {
        this.next();
        const prop = this.parseExpression();
        this.expect(']');
        node = { k: 'index', obj: node, prop };
      } else if (this.isPunc('(')) {
        node = { k: 'call', callee: node, args: this.parseArgs() };
      } else {
        break;
      }
    }
    return node;
  }
  parseArgs() {
    this.expect('(');
    const args = [];
    while (!this.isPunc(')')) {
      args.push(this.parseExpression());
      if (this.isPunc(',')) this.next();
      else break;
    }
    this.expect(')');
    return args;
  }
  parsePrimary() {
    const t = this.peek();
    if (!t) throw new Error('Unexpected end of input.');
    if (t.t === 'str' || t.t === 'num') {
      this.next();
      return { k: 'lit', v: t.v };
    }
    if (t.t === 'regex') {
      this.next();
      return { k: 'regex', v: t.v };
    }
    if (t.t === 'punc' && t.v === '{') return this.parseObject();
    if (t.t === 'punc' && t.v === '[') return this.parseArray();
    if (t.t === 'punc' && t.v === '(') {
      this.next();
      const e = this.parseExpression();
      this.expect(')');
      return e;
    }
    if (t.t === 'ident') {
      this.next();
      if (t.v === 'new') {
        const ctor = this.next();
        if (!ctor || ctor.t !== 'ident') throw new Error('Expected a constructor after "new".');
        const args = this.isPunc('(') ? this.parseArgs() : [];
        return { k: 'call', callee: { k: 'ident', v: ctor.v }, args, isNew: true };
      }
      return { k: 'ident', v: t.v };
    }
    throw new Error(`Unexpected "${t.v}".`);
  }
  parseObject() {
    this.expect('{');
    const props = [];
    while (!this.isPunc('}')) {
      const kt = this.next();
      if (!kt) throw new Error('Unterminated object literal.');
      let key;
      if (kt.t === 'str' || kt.t === 'ident') key = String(kt.v);
      else if (kt.t === 'num') key = kt.raw;
      else throw new Error('Expected a property name in object literal.');
      // `$gt`-style keys tokenize as identifiers; `a.b` dotted keys must be quoted
      this.expect(':');
      props.push([key, this.parseExpression()]);
      if (this.isPunc(',')) this.next();
      else break;
    }
    this.expect('}');
    return { k: 'object', props };
  }
  parseArray() {
    this.expect('[');
    const items = [];
    while (!this.isPunc(']')) {
      items.push(this.parseExpression());
      if (this.isPunc(',')) this.next();
      else break;
    }
    this.expect(']');
    return { k: 'array', items };
  }
}

function str(node, what) {
  if (!node) return undefined;
  if (node.k === 'lit') return String(node.v);
  throw new Error(`${what} expects a string argument.`);
}

// Turns a literal AST node into canonical Extended JSON (plain data); EJSON.deserialize builds BSON types later.
function toEjson(node) {
  switch (node.k) {
    case 'lit':
      if (typeof node.v === 'number') {
        if (!Number.isFinite(node.v)) return { $numberDouble: String(node.v) };
        return node.v;
      }
      return node.v;
    case 'regex':
      return { $regularExpression: { pattern: node.v.pattern, options: node.v.flags.split('').sort().join('') } };
    case 'object': {
      const o = {};
      for (const [k, v] of node.props) {
        const val = toEjson(v);
        if (k === '__proto__') Object.defineProperty(o, k, { value: val, enumerable: true, configurable: true, writable: true });
        else o[k] = val;
      }
      return o;
    }
    case 'array':
      return node.items.map(toEjson);
    case 'ident':
      if (node.v === 'true') return true;
      if (node.v === 'false') return false;
      if (node.v === 'null' || node.v === 'undefined') return null;
      if (node.v === 'Infinity') return { $numberDouble: 'Infinity' };
      if (node.v === 'NaN') return { $numberDouble: 'NaN' };
      if (node.v === 'MinKey') return { $minKey: 1 };
      if (node.v === 'MaxKey') return { $maxKey: 1 };
      throw new Error(`Unknown identifier "${node.v}". Quote strings and use ObjectId("…"), ISODate("…") for BSON types.`);
    case 'member':
      if (node.obj.k === 'ident' && node.obj.v === 'Number' && node.prop === 'MAX_SAFE_INTEGER') return Number.MAX_SAFE_INTEGER;
      throw new Error('Property access is not allowed inside values.');
    case 'call': {
      const name = node.callee.k === 'ident' ? node.callee.v : '';
      const a = node.args;
      switch (name) {
        case 'ObjectId':
        case 'ObjectID': {
          const hex = a[0] ? str(a[0], 'ObjectId') : null;
          if (hex === null) return { $oid: newObjectIdHex() };
          if (!/^[0-9a-fA-F]{24}$/.test(hex)) throw new Error(`ObjectId("${hex}") must be a 24-character hex string.`);
          return { $oid: hex.toLowerCase() };
        }
        case 'ISODate':
        case 'Date': {
          if (!a.length) return node.isNew || name === 'ISODate' ? { $date: new Date().toISOString() } : new Date().toString();
          const v = a[0].k === 'lit' ? a[0].v : toEjson(a[0]);
          const d = new Date(v);
          if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${JSON.stringify(v)}`);
          return { $date: d.toISOString() };
        }
        case 'NumberLong':
        case 'Long':
          return { $numberLong: String(a[0] ? (a[0].k === 'lit' ? a[0].v : 0) : 0) };
        case 'NumberInt':
        case 'Int32':
          return { $numberInt: String(Math.trunc(Number(a[0] ? a[0].v : 0))) };
        case 'NumberDecimal':
        case 'Decimal128':
          return { $numberDecimal: String(a[0] ? a[0].v : '0') };
        case 'Double':
          return { $numberDouble: String(Number(a[0] ? a[0].v : 0)) };
        case 'UUID': {
          const s = a[0] ? str(a[0], 'UUID') : globalThis.crypto?.randomUUID?.() || '';
          return { $uuid: s };
        }
        case 'Timestamp': {
          if (a.length === 1 && a[0].k === 'object') return { $timestamp: toEjson(a[0]) };
          return { $timestamp: { t: Number(a[0]?.v || 0), i: Number(a[1]?.v || 0) } };
        }
        case 'BinData':
          return { $binary: { base64: str(a[1], 'BinData'), subType: Number(a[0]?.v || 0).toString(16).padStart(2, '0') } };
        case 'RegExp':
          return { $regularExpression: { pattern: str(a[0], 'RegExp'), options: a[1] ? str(a[1], 'RegExp') : '' } };
        case 'MinKey':
          return { $minKey: 1 };
        case 'MaxKey':
          return { $maxKey: 1 };
        default:
          throw new Error(`Function calls are not allowed in values (${name || 'expression'}).`);
      }
    }
    default:
      throw new Error('Unsupported value expression.');
  }
}

let oidCounter = randomBytes(3).readUIntBE(0, 3);
function newObjectIdHex() {
  const ts = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
  const rnd = randomBytes(5).toString('hex');
  oidCounter = (oidCounter + 1) % 0xffffff;
  return `${ts}${rnd}${oidCounter.toString(16).padStart(6, '0')}`;
}

/** Parse one mongosh-style value (object, array, literal) into canonical Extended JSON. Empty text → fallback. */
export function parseShellValue(text, fallback = undefined) {
  const src = String(text ?? '').trim();
  if (!src) {
    if (fallback !== undefined) return fallback;
    throw new Error('Value is empty.');
  }
  const p = new Parser(src);
  const node = p.parseExpression();
  if (!p.atEnd()) throw new Error('Unexpected input after the value. Wrap multiple documents in [ … ].');
  return toEjson(node);
}

const SHOW_RE = /^show\s+(dbs|databases|collections|tables|users|roles|profile)\s*;?\s*$/i;
const USE_RE = /^use\s+([^\s;]+)\s*;?\s*$/i;

/**
 * Parse a mongosh command into a structured plan.
 * Supports `show dbs|collections`, `use <db>`, `db.stats()`, `db.<coll>.<method>(…)[.<cursor>(…)]…`,
 * `db.getCollection("x")…`, `db.getSiblingDB("x")…` and `db["x"]…`.
 */
export function parseMongoCommand(text) {
  const src = String(text || '').trim().replace(/;\s*$/, '');
  if (!src) throw new Error('Command is empty.');
  const show = SHOW_RE.exec(src);
  if (show) {
    const w = show[1].toLowerCase();
    return { kind: 'show', what: w === 'databases' ? 'dbs' : w === 'tables' ? 'collections' : w };
  }
  const use = USE_RE.exec(src);
  if (use) return { kind: 'use', db: use[1] };

  const p = new Parser(src);
  const ast = p.parseExpression();
  if (!p.atEnd()) throw new Error('Run one command at a time (unexpected input after the command).');

  // Flatten the call chain: db . a . b ( … ) . c ( … )
  const chain = [];
  let node = ast;
  while (node.k === 'member' || node.k === 'call' || node.k === 'index') {
    if (node.k === 'call') {
      if (node.callee.k !== 'member') throw new Error('Commands must start with "db.".');
      chain.unshift({ call: node.callee.prop, args: node.args });
      node = node.callee.obj;
    } else if (node.k === 'member') {
      chain.unshift({ prop: node.prop });
      node = node.obj;
    } else {
      chain.unshift({ prop: str(node.prop, 'db[…]') });
      node = node.obj;
    }
  }
  if (node.k !== 'ident' || node.v !== 'db') throw new Error('Commands must start with "db." (or use "show dbs", "show collections", "use <db>").');

  const plan = { kind: 'db', db: null, collection: null, method: null, args: [], cursor: [] };
  let i = 0;
  if (chain[i]?.call === 'getSiblingDB' || chain[i]?.call === 'getMongo') {
    if (chain[i].call === 'getSiblingDB') plan.db = str(chain[i].args[0], 'getSiblingDB');
    i++;
  }
  const step = chain[i];
  if (!step) throw new Error('Incomplete command: add a collection and method, e.g. db.users.find({}).');
  if (step.call === 'getCollection') {
    plan.collection = str(step.args[0], 'getCollection');
    i++;
  } else if (step.prop !== undefined) {
    plan.collection = step.prop;
    i++;
  } else {
    // Database-level method: db.stats(), db.runCommand({…}), db.getCollectionNames()
    plan.method = step.call;
    plan.args = step.args.map(toEjson);
    i++;
    if (i < chain.length) throw new Error(`Chaining after db.${step.call}() is not supported.`);
    return plan;
  }
  // Collection names with dots: db.system.profile / db.foo.bar.find()
  while (chain[i] && chain[i].prop !== undefined) {
    plan.collection = `${plan.collection}.${chain[i].prop}`;
    i++;
  }
  const m = chain[i];
  if (!m || m.call === undefined) throw new Error(`Add a method, e.g. db.${plan.collection}.find({}).`);
  plan.method = m.call;
  plan.args = m.args.map(toEjson);
  i++;
  for (; i < chain.length; i++) {
    const c = chain[i];
    if (c.call === undefined) throw new Error(`Unexpected property ".${c.prop}" in the command.`);
    plan.cursor.push({ name: c.call, args: c.args.map(toEjson) });
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------------------------

const READ_COLL_METHODS = new Set([
  'find',
  'findOne',
  'aggregate',
  'countDocuments',
  'count',
  'estimatedDocumentCount',
  'distinct',
  'getIndexes',
  'indexes',
  'stats',
  'dataSize',
  'totalSize',
  'storageSize',
  'totalIndexSize',
]);
const WRITE_COLL_METHODS = new Set([
  'insertOne',
  'insertMany',
  'insert',
  'updateOne',
  'updateMany',
  'update',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'remove',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'createIndex',
  'createIndexes',
  'ensureIndex',
  'dropIndex',
  'dropIndexes',
  'drop',
  'renameCollection',
  'bulkWrite',
]);
const READ_DB_METHODS = new Set(['stats', 'getCollectionNames', 'getCollectionInfos', 'getName', 'version', 'serverStatus', 'hostInfo', 'listCommands']);
const WRITE_DB_METHODS = new Set(['createCollection', 'createView', 'dropDatabase', 'runCommand', 'adminCommand']);
const READ_ONLY_COMMANDS = new Set([
  'ping',
  'buildinfo',
  'serverstatus',
  'dbstats',
  'collstats',
  'listcollections',
  'listdatabases',
  'listindexes',
  'hostinfo',
  'connectionstatus',
  'getparameter',
  'ismaster',
  'hello',
  'count',
  'distinct',
  'find',
  'aggregate',
  'explain',
  'currentop',
  'top',
  'validate',
]);
const CURSOR_METHODS = new Set(['sort', 'limit', 'skip', 'project', 'projection', 'toArray', 'pretty', 'explain', 'hint', 'maxTimeMS', 'batchSize', 'count', 'itcount', 'size', 'allowDiskUse', 'collation', 'comment']);

/** Whether a parsed command only reads data (used for read-only connections and the MCP inspect tool). */
export function isReadOnlyMongoPlan(plan) {
  if (plan.kind === 'show' || plan.kind === 'use') return true;
  if (!plan.collection) {
    if (READ_DB_METHODS.has(plan.method)) return true;
    if (plan.method === 'runCommand' || plan.method === 'adminCommand') {
      const cmd = plan.args[0];
      const name = cmd && typeof cmd === 'object' ? Object.keys(cmd)[0] : typeof cmd === 'string' ? cmd : '';
      if (!READ_ONLY_COMMANDS.has(String(name).toLowerCase())) return false;
      if (String(name).toLowerCase() === 'aggregate') return !pipelineWrites(cmd.pipeline);
      return true;
    }
    return false;
  }
  if (!READ_COLL_METHODS.has(plan.method)) return false;
  if (plan.method === 'aggregate' && pipelineWrites(plan.args[0])) return false;
  return true;
}

export function pipelineWrites(pipeline) {
  if (!Array.isArray(pipeline)) return false;
  return pipeline.some((st) => st && typeof st === 'object' && ('$out' in st || '$merge' in st));
}

/** True for commands that destroy or rewrite many documents (the UI asks before running these). */
export function isDestructiveMongoPlan(plan) {
  if (plan.kind !== 'db') return false;
  if (!plan.collection) return plan.method === 'dropDatabase';
  if (['drop', 'dropIndexes', 'renameCollection'].includes(plan.method)) return true;
  if (['deleteMany', 'remove', 'updateMany', 'update'].includes(plan.method)) {
    const f = plan.args[0];
    return !f || (typeof f === 'object' && !Array.isArray(f) && Object.keys(f).length === 0);
  }
  return false;
}

/** Relaxed EJSON for the UI with oversized documents replaced by a stub. */
export function serializeDocs(EJSON, docs, maxDocs = Infinity) {
  const out = [];
  let bytes = 0;
  let truncatedReason = null;
  for (const d of docs) {
    if (out.length >= maxDocs) break;
    let s = EJSON.stringify(d, { relaxed: true });
    let doc;
    if (s.length > MAX_DOC_BYTES) {
      doc = {
        _id: d && typeof d === 'object' && '_id' in d ? JSON.parse(EJSON.stringify({ v: d._id }, { relaxed: true })).v : null,
        __sidekickTruncated: Math.round(s.length / 1024),
      };
      s = JSON.stringify(doc);
    } else {
      doc = JSON.parse(s);
    }
    if (bytes + s.length > MAX_RESULT_BYTES) {
      truncatedReason = `Showing first ${out.length} document(s): result is larger than the ${Math.round(MAX_RESULT_BYTES / 1024)} KB view limit.`;
      break;
    }
    bytes += s.length;
    out.push(doc);
  }
  return { docs: out, truncatedReason };
}

export function topLevelColumns(docs, max = 60) {
  const cols = [];
  const seen = new Set();
  for (const d of docs) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
    for (const k of Object.keys(d)) {
      if (k === '__sidekickTruncated' || seen.has(k)) continue;
      seen.add(k);
      cols.push(k);
      if (cols.length >= max) return cols;
    }
  }
  const idIdx = cols.indexOf('_id');
  if (idIdx > 0) {
    cols.splice(idIdx, 1);
    cols.unshift('_id');
  }
  return cols;
}

function bsonTypeName(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof Date) return 'date';
  if (typeof v === 'object' && v._bsontype) {
    const t = String(v._bsontype);
    return t === 'ObjectID' ? 'objectId' : t.charAt(0).toLowerCase() + t.slice(1);
  }
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'double';
  if (typeof v === 'object') return 'object';
  return typeof v;
}

/** Infer a field list (dotted paths, types, presence) from sampled documents. */
export function inferSchema(docs, { maxDepth = 3, maxFields = 300 } = {}) {
  const fields = new Map();
  const walk = (obj, prefix, depth) => {
    for (const [k, v] of Object.entries(obj)) {
      const path = prefix ? `${prefix}.${k}` : k;
      let f = fields.get(path);
      if (!f) {
        if (fields.size >= maxFields) continue;
        f = { path, count: 0, types: new Map(), sample: undefined };
        fields.set(path, f);
      }
      f.count++;
      const t = bsonTypeName(v);
      f.types.set(t, (f.types.get(t) || 0) + 1);
      if (f.sample === undefined && v !== null && typeof v !== 'object') f.sample = String(v).slice(0, 80);
      if (t === 'object' && depth < maxDepth) walk(v, path, depth + 1);
    }
  };
  for (const d of docs) if (d && typeof d === 'object') walk(d, '', 1);
  const total = docs.length || 1;
  return [...fields.values()].map((f) => ({
    path: f.path,
    types: [...f.types.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t),
    presence: Math.round((f.count / total) * 1000) / 10,
    sample: f.sample ?? null,
  }));
}

function deser(EJSON, v) {
  return v === undefined ? undefined : EJSON.deserialize(v, { relaxed: true });
}

function scalarResult(value, command, extra = {}) {
  return { command, value, docs: [], columns: [], ...extra };
}

/**
 * Run a parsed mongosh plan. Returns { command, docs?, value?, useDb?, columns, truncatedReason }.
 * `mongo` is the loaded driver module, `client` a connected MongoClient.
 */
export async function executeMongoPlan({ mongo, client, defaultDb, plan, limit = 100, readOnly = false }) {
  const { EJSON } = mongo.BSON;
  const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
  if (readOnly && !isReadOnlyMongoPlan(plan)) {
    throw new Error('Read-only mode only allows find, findOne, aggregate (without $out/$merge), count, distinct, indexes and stats.');
  }
  const dbName = plan.db || defaultDb || 'test';
  if (plan.kind === 'use') return scalarResult(`switched to db ${plan.db}`, 'use', { useDb: plan.db });
  if (plan.kind === 'show') {
    if (plan.what === 'dbs') {
      const res = await client.db('admin').admin().listDatabases({ nameOnly: false });
      const docs = (res.databases || []).map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk, empty: d.empty }));
      return { command: 'show dbs', docs, columns: ['name', 'sizeOnDisk', 'empty'] };
    }
    if (plan.what === 'collections') {
      const list = await client.db(dbName).listCollections({}, { nameOnly: true }).toArray();
      const docs = list.map((c) => ({ name: c.name, type: c.type || 'collection' })).sort((a, b) => a.name.localeCompare(b.name));
      return { command: 'show collections', docs, columns: ['name', 'type'] };
    }
    const cmd = plan.what === 'users' ? { usersInfo: 1 } : plan.what === 'roles' ? { rolesInfo: 1 } : null;
    if (!cmd) throw new Error(`"show ${plan.what}" is not supported.`);
    const r = await client.db(dbName).command(cmd);
    const docs = serializeDocs(EJSON, r.users || r.roles || []).docs;
    return { command: `show ${plan.what}`, docs, columns: topLevelColumns(docs) };
  }

  const db = client.db(dbName);
  const a = plan.args.map((x) => deser(EJSON, x));
  const t = plan.method;

  if (!plan.collection) {
    let out;
    switch (t) {
      case 'stats':
        out = await db.command({ dbStats: 1, scale: Number(a[0]) || 1 });
        break;
      case 'getCollectionNames':
        out = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
        break;
      case 'getCollectionInfos':
        out = await db.listCollections(a[0] || {}).toArray();
        break;
      case 'getName':
        out = dbName;
        break;
      case 'version':
      case 'serverStatus':
      case 'hostInfo':
      case 'listCommands': {
        const map = { version: { buildInfo: 1 }, serverStatus: { serverStatus: 1 }, hostInfo: { hostInfo: 1 }, listCommands: { listCommands: 1 } };
        out = await db.admin().command(map[t]);
        if (t === 'version') out = out.version;
        break;
      }
      case 'runCommand':
        out = await db.command(typeof a[0] === 'string' ? { [a[0]]: 1 } : a[0] || {});
        break;
      case 'adminCommand':
        out = await db.admin().command(typeof a[0] === 'string' ? { [a[0]]: 1 } : a[0] || {});
        break;
      case 'createCollection':
        await db.createCollection(String(a[0] || ''), a[1] || {});
        out = { ok: 1, created: String(a[0] || '') };
        break;
      case 'createView':
        await db.createCollection(String(a[0] || ''), { viewOn: String(a[1] || ''), pipeline: a[2] || [] });
        out = { ok: 1, created: String(a[0] || '') };
        break;
      case 'dropDatabase':
        out = { ok: (await db.dropDatabase()) ? 1 : 0, dropped: dbName };
        break;
      default:
        throw new Error(`db.${t}() is not supported.`);
    }
    return wrapAny(EJSON, out, `db.${t}`, safeLimit);
  }

  const coll = db.collection(plan.collection);
  const label = `${plan.collection}.${t}`;
  const cursorOps = plan.cursor;
  for (const c of cursorOps) {
    if (!CURSOR_METHODS.has(c.name)) throw new Error(`.${c.name}() is not supported after ${t}().`);
  }
  if (cursorOps.length && !['find', 'aggregate'].includes(t)) {
    throw new Error(`Cursor methods can only follow find() or aggregate().`);
  }
  const maxTimeMS = dbLimits.get().statementTimeoutMs; // Settings → Database

  switch (t) {
    case 'find': {
      const opts = { maxTimeMS };
      if (a[1]) opts.projection = a[1];
      let cursor = coll.find(a[0] || {}, opts);
      let userLimit = null;
      let wantCount = false;
      let wantExplain = false;
      for (const c of cursorOps) {
        const v = c.args.map((x) => deser(EJSON, x));
        if (c.name === 'sort') cursor = cursor.sort(v[0] || {});
        else if (c.name === 'limit') userLimit = Math.max(0, Number(v[0]) || 0);
        else if (c.name === 'skip') cursor = cursor.skip(Math.max(0, Number(v[0]) || 0));
        else if (c.name === 'project' || c.name === 'projection') cursor = cursor.project(v[0] || {});
        else if (c.name === 'hint') cursor = cursor.hint(v[0]);
        else if (c.name === 'maxTimeMS') cursor = cursor.maxTimeMS(Number(v[0]) || maxTimeMS);
        else if (c.name === 'collation') cursor = cursor.collation(v[0]);
        else if (c.name === 'comment') cursor = cursor.comment(String(v[0] ?? ''));
        else if (c.name === 'count' || c.name === 'itcount' || c.name === 'size') wantCount = true;
        else if (c.name === 'explain') wantExplain = true;
      }
      if (wantCount) {
        const n = await coll.countDocuments(a[0] || {}, { maxTimeMS });
        return scalarResult(n, `${label}().count`);
      }
      if (wantExplain) {
        const ex = await cursor.explain('queryPlanner');
        return wrapAny(EJSON, ex, `${label}().explain`, safeLimit);
      }
      const cap = userLimit ? Math.min(userLimit, safeLimit) : safeLimit;
      const rows = await cursor.limit(cap + 1).toArray();
      const more = rows.length > cap;
      const { docs, truncatedReason } = serializeDocs(EJSON, rows.slice(0, cap));
      return {
        command: label,
        docs,
        columns: topLevelColumns(docs),
        truncatedReason: truncatedReason || (more ? `Showing first ${cap} documents (add .limit(n) or raise "Max rows").` : null),
      };
    }
    case 'findOne': {
      const doc = await coll.findOne(a[0] || {}, { projection: a[1] || undefined, maxTimeMS });
      if (!doc) return scalarResult(null, label);
      const { docs } = serializeDocs(EJSON, [doc]);
      return { command: label, docs, columns: topLevelColumns(docs) };
    }
    case 'aggregate': {
      const pipeline = Array.isArray(a[0]) ? a[0] : a.filter((x) => x && typeof x === 'object');
      const opts = { maxTimeMS, ...(Array.isArray(a[0]) && a[1] && typeof a[1] === 'object' ? a[1] : {}) };
      let cursor = coll.aggregate(pipeline, opts);
      let wantExplain = false;
      for (const c of cursorOps) {
        if (c.name === 'explain') wantExplain = true;
        else if (c.name === 'allowDiskUse') cursor = cursor.allowDiskUse(true);
      }
      if (wantExplain) return wrapAny(EJSON, await cursor.explain('queryPlanner'), `${label}().explain`, safeLimit);
      if (pipelineWrites(pipeline)) {
        await cursor.toArray();
        return scalarResult('Pipeline finished ($out/$merge wrote its output).', label);
      }
      const rows = [];
      for await (const d of cursor) {
        rows.push(d);
        if (rows.length > safeLimit) break;
      }
      await cursor.close().catch(() => {});
      const more = rows.length > safeLimit;
      const { docs, truncatedReason } = serializeDocs(EJSON, rows.slice(0, safeLimit));
      return {
        command: label,
        docs,
        columns: topLevelColumns(docs),
        truncatedReason: truncatedReason || (more ? `Showing first ${safeLimit} documents of the pipeline output.` : null),
      };
    }
    case 'countDocuments':
    case 'count':
      return scalarResult(await coll.countDocuments(a[0] || {}, { maxTimeMS, ...(a[1] || {}) }), label);
    case 'estimatedDocumentCount':
      return scalarResult(await coll.estimatedDocumentCount({ maxTimeMS }), label);
    case 'distinct': {
      const vals = await coll.distinct(String(a[0] || ''), a[1] || {}, { maxTimeMS });
      const { docs } = serializeDocs(EJSON, vals.slice(0, safeLimit).map((v) => ({ value: v })));
      return { command: label, docs, columns: ['value'], truncatedReason: vals.length > safeLimit ? `Showing ${safeLimit} of ${vals.length} distinct values.` : null };
    }
    case 'getIndexes':
    case 'indexes':
      return wrapAny(EJSON, await coll.indexes(), label, safeLimit);
    case 'stats':
    case 'dataSize':
    case 'totalSize':
    case 'storageSize':
    case 'totalIndexSize': {
      const st = await collStats(coll);
      if (t === 'stats') return wrapAny(EJSON, st, label, safeLimit);
      const map = { dataSize: st.size, totalSize: (st.storageSize || 0) + (st.totalIndexSize || 0), storageSize: st.storageSize, totalIndexSize: st.totalIndexSize };
      return scalarResult(map[t] ?? null, label);
    }
    case 'insertOne': {
      const r = await coll.insertOne(a[0] || {});
      return wrapAny(EJSON, { acknowledged: r.acknowledged, insertedId: r.insertedId }, label, safeLimit, { affected: 1 });
    }
    case 'insertMany':
    case 'insert': {
      const docsIn = Array.isArray(a[0]) ? a[0] : [a[0] || {}];
      const r = await coll.insertMany(docsIn, a[1] || {});
      return wrapAny(EJSON, { acknowledged: r.acknowledged, insertedCount: r.insertedCount, insertedIds: Object.values(r.insertedIds) }, label, safeLimit, { affected: r.insertedCount });
    }
    case 'updateOne':
    case 'updateMany':
    case 'update':
    case 'replaceOne': {
      const fn = t === 'update' ? (a[2]?.multi ? 'updateMany' : 'updateOne') : t;
      const r = await coll[fn](a[0] || {}, a[1] || {}, t === 'update' ? { upsert: Boolean(a[2]?.upsert) } : a[2] || {});
      return wrapAny(
        EJSON,
        { acknowledged: r.acknowledged, matchedCount: r.matchedCount, modifiedCount: r.modifiedCount, upsertedId: r.upsertedId ?? null },
        label,
        safeLimit,
        { affected: r.modifiedCount },
      );
    }
    case 'deleteOne':
    case 'deleteMany':
    case 'remove': {
      const fn = t === 'remove' ? (a[1] === true || a[1]?.justOne ? 'deleteOne' : 'deleteMany') : t;
      const r = await coll[fn](a[0] || {});
      return wrapAny(EJSON, { acknowledged: r.acknowledged, deletedCount: r.deletedCount }, label, safeLimit, { affected: r.deletedCount });
    }
    case 'findOneAndUpdate':
    case 'findOneAndReplace':
    case 'findOneAndDelete': {
      const r = t === 'findOneAndDelete' ? await coll.findOneAndDelete(a[0] || {}, a[1] || {}) : await coll[t](a[0] || {}, a[1] || {}, a[2] || {});
      const doc = r && typeof r === 'object' && 'value' in r && 'ok' in r ? r.value : r;
      if (!doc) return scalarResult(null, label);
      const { docs } = serializeDocs(EJSON, [doc]);
      return { command: label, docs, columns: topLevelColumns(docs), affected: 1 };
    }
    case 'createIndex':
    case 'ensureIndex':
      return scalarResult(await coll.createIndex(a[0] || {}, a[1] || {}), label);
    case 'createIndexes': {
      const specs = (Array.isArray(a[0]) ? a[0] : []).map((k) => ({ key: k, ...(a[1] || {}) }));
      return wrapAny(EJSON, await coll.createIndexes(specs), label, safeLimit);
    }
    case 'dropIndex':
      await coll.dropIndex(a[0]);
      return scalarResult(`Dropped index ${typeof a[0] === 'string' ? a[0] : JSON.stringify(a[0])}`, label);
    case 'dropIndexes':
      await coll.dropIndexes();
      return scalarResult('Dropped all non-_id indexes', label);
    case 'drop':
      return scalarResult(await coll.drop(), label);
    case 'renameCollection':
      await coll.rename(String(a[0] || ''), { dropTarget: Boolean(a[1]) });
      return scalarResult(`Renamed to ${a[0]}`, label);
    case 'bulkWrite': {
      const r = await coll.bulkWrite(Array.isArray(a[0]) ? a[0] : [], a[1] || {});
      return wrapAny(EJSON, { insertedCount: r.insertedCount, matchedCount: r.matchedCount, modifiedCount: r.modifiedCount, deletedCount: r.deletedCount, upsertedCount: r.upsertedCount }, label, safeLimit);
    }
    default:
      throw new Error(`db.${plan.collection}.${t}() is not supported in Sidekick's shell.`);
  }
}

export async function collStats(coll) {
  try {
    const rows = await coll.aggregate([{ $collStats: { storageStats: {} } }]).toArray();
    const s = rows[0]?.storageStats || {};
    return { ns: rows[0]?.ns, count: s.count, size: s.size, avgObjSize: s.avgObjSize, storageSize: s.storageSize, totalIndexSize: s.totalIndexSize, nindexes: s.nindexes, indexSizes: s.indexSizes, capped: s.capped };
  } catch {
    try {
      return await coll.s?.db?.command?.({ collStats: coll.collectionName });
    } catch {
      return {};
    }
  }
}

function wrapAny(EJSON, value, command, limit, extra = {}) {
  if (Array.isArray(value)) {
    const objs = value.every((v) => v && typeof v === 'object' && !Array.isArray(v) && !v._bsontype && !(v instanceof Date));
    const { docs, truncatedReason } = serializeDocs(EJSON, objs ? value : value.map((v) => ({ value: v })), limit);
    return { command, docs, columns: topLevelColumns(docs), truncatedReason: truncatedReason || (value.length > limit ? `Showing ${limit} of ${value.length} items.` : null), ...extra };
  }
  if (value && typeof value === 'object' && !(value instanceof Date) && !value._bsontype) {
    const { docs } = serializeDocs(EJSON, [value]);
    return { command, docs, columns: topLevelColumns(docs), single: true, ...extra };
  }
  const v = value === undefined ? null : JSON.parse(EJSON.stringify({ v: value }, { relaxed: true })).v;
  return { command, value: v, docs: [], columns: [], ...extra };
}

/** Parse documents for import: a JSON/mongosh array, a single document, or NDJSON (one document per line). */
export function parseImportDocuments(text) {
  const src = String(text || '').trim();
  if (!src) throw new Error('Nothing to import.');
  if (src.startsWith('[')) {
    const v = parseShellValue(src);
    if (!Array.isArray(v)) throw new Error('Expected an array of documents.');
    return v;
  }
  try {
    const v = parseShellValue(src);
    if (v && typeof v === 'object' && !Array.isArray(v)) return [v];
  } catch {
    // fall through to NDJSON
  }
  const lines = src.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.map((l, i) => {
    try {
      return parseShellValue(l);
    } catch (err) {
      throw new Error(`Line ${i + 1}: ${err.message}`);
    }
  });
}
