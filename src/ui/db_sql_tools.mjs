// Small, dependency-free SQL helpers for the Database view: statement splitting with offsets (run statement at
// cursor), a light formatter, destructive-statement detection, INSERT generation and CRUD templates.

/** Split SQL into statements with their [start, end) offsets; respects quotes, comments and $tag$ bodies. */
export function splitSqlWithRanges(sql, { backslashEscape = false } = {}) {
  const src = String(sql || '');
  const out = [];
  let start = 0;
  let i = 0;
  const n = src.length;
  const push = (end) => {
    const text = src.slice(start, end);
    if (text.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').trim()) {
      const lead = text.length - text.replace(/^\s+/, '').length;
      out.push({ text: text.trim(), start: start + lead, end });
    }
  };
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '-' && next === '-') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '#' && backslashEscape) {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      const e = src.indexOf('*/', i + 2);
      i = e === -1 ? n : e + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i++;
      while (i < n) {
        if (backslashEscape && src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === ch) {
          if (src[i + 1] === ch) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      i++;
      continue;
    }
    if (ch === '$') {
      const m = /^\$[A-Za-z_]*\$/.exec(src.slice(i, i + 64));
      if (m) {
        const e = src.indexOf(m[0], i + m[0].length);
        i = e === -1 ? n : e + m[0].length;
        continue;
      }
    }
    if (ch === ';') {
      push(i);
      start = i + 1;
    }
    i++;
  }
  push(n);
  return out;
}

/** The statement under the cursor (or the last one before it when the cursor sits after a ";"). */
export function statementAtOffset(sql, offset, opts) {
  const parts = splitSqlWithRanges(sql, opts);
  if (!parts.length) return null;
  let best = parts[0];
  for (const p of parts) {
    if (offset >= p.start - 1) best = p;
    if (offset >= p.start && offset <= p.end + 1) return p;
  }
  return best;
}

function stripComments(sql) {
  return String(sql || '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim();
}

function stripStrings(sql) {
  return sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""').replace(/`[^`]*`/g, '``');
}

const READ_LEAD = /^(SELECT|WITH|SHOW|EXPLAIN|DESCRIBE|DESC|PRAGMA|VALUES|TABLE)\b/i;

/** Classify statements: which ones write, and which ones are dangerous enough to confirm first. */
export function analyzeSqlStatements(statements) {
  const dangers = [];
  let writes = 0;
  for (const raw of statements) {
    const s = stripStrings(stripComments(raw));
    if (!s) continue;
    const lead = (/^\(?\s*([A-Za-z]+)/.exec(s)?.[1] || '').toUpperCase();
    const isRead = READ_LEAD.test(s.replace(/^\(\s*/, '')) && !/\b(INSERT|UPDATE|DELETE|MERGE)\b/i.test(lead === 'WITH' ? s : '');
    if (!isRead) writes++;
    if (lead === 'DROP') dangers.push(`DROP: ${s.slice(0, 80)}`);
    else if (lead === 'TRUNCATE') dangers.push(`TRUNCATE: ${s.slice(0, 80)}`);
    else if (lead === 'ALTER') dangers.push(`ALTER: ${s.slice(0, 80)}`);
    else if ((lead === 'DELETE' || lead === 'UPDATE') && !/\bWHERE\b/i.test(s)) dangers.push(`${lead} without WHERE affects every row: ${s.slice(0, 80)}`);
    else if (lead === 'FLUSHALL' || lead === 'FLUSHDB') dangers.push(`${lead} removes every key`);
  }
  return { writes, dangers };
}

const KW_BREAK = [
  'SELECT',
  'FROM',
  'WHERE',
  'GROUP BY',
  'HAVING',
  'ORDER BY',
  'LIMIT',
  'OFFSET',
  'UNION ALL',
  'UNION',
  'EXCEPT',
  'INTERSECT',
  'VALUES',
  'SET',
  'RETURNING',
  'INSERT INTO',
  'UPDATE',
  'DELETE FROM',
  'LEFT OUTER JOIN',
  'RIGHT OUTER JOIN',
  'FULL OUTER JOIN',
  'LEFT JOIN',
  'RIGHT JOIN',
  'INNER JOIN',
  'CROSS JOIN',
  'FULL JOIN',
  'JOIN',
  'ON CONFLICT',
  'WINDOW',
];
const KEYWORDS = new Set(
  `select from where and or not in is null like ilike between exists group by having order asc desc limit offset union all
  except intersect distinct as on join left right inner outer full cross natural using insert into values update set delete
  returning create table view index drop alter add column primary key foreign references default unique check constraint
  case when then else end cast coalesce count sum avg min max with recursive true false conflict do nothing truncate
  begin commit rollback transaction explain analyze show describe if replace interval current_date current_timestamp now
  lateral filter over partition window rows range preceding following unbounded nulls first last fetch next only`
    .split(/\s+/)
    .filter(Boolean),
);

/** Light SQL formatter: uppercase keywords, one clause per line, AND/OR on their own lines. Strings are untouched. */
export function formatSql(sql) {
  const out = [];
  for (const stmt of splitSqlWithRanges(sql)) {
    out.push(formatStatement(stmt.text));
  }
  return out.join(';\n\n') + (out.length ? ';' : '');
}

function formatStatement(text) {
  // Tokenize into words / strings / symbols, preserving literals and comments
  const toks = [];
  const re = /(--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\$[A-Za-z_]*\$[\s\S]*?\$[A-Za-z_]*\$|[A-Za-z_][\w$]*|\d+(?:\.\d+)?|::|<=|>=|<>|!=|\|\||\s+|.)/g;
  let m;
  while ((m = re.exec(text))) toks.push(m[0]);
  let depth = 0;
  let res = '';
  const words = toks.map((t) => (/^[A-Za-z_]/.test(t) && KEYWORDS.has(t.toLowerCase()) ? t.toUpperCase() : t));
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\s+$/.test(w)) {
      if (!/\s$/.test(res) && res) res += ' ';
      continue;
    }
    if (w.startsWith('--')) {
      res += `${w}\n${'  '.repeat(depth)}`;
      continue;
    }
    if (w === '(') depth++;
    if (w === ')') depth = Math.max(0, depth - 1);
    // Multi-word clause starting here?
    let clause = null;
    if (/^[A-Z]/.test(w)) {
      for (const k of KW_BREAK) {
        const parts = k.split(' ');
        let j = i;
        let ok = true;
        for (const p of parts) {
          while (j < words.length && /^\s+$/.test(words[j])) j++;
          if (words[j] !== p) {
            ok = false;
            break;
          }
          j++;
        }
        if (ok) {
          clause = { k, end: j };
          break;
        }
      }
    }
    const indent = '  '.repeat(depth);
    if (clause && res.trim()) {
      res = `${res.replace(/\s+$/, '')}\n${indent}${clause.k} `;
      i = clause.end - 1;
      continue;
    }
    if (clause) {
      res += `${clause.k} `;
      i = clause.end - 1;
      continue;
    }
    if ((w === 'AND' || w === 'OR') && depth === 0) {
      res = `${res.replace(/\s+$/, '')}\n  ${w} `;
      continue;
    }
    if (w === ',' && depth === 0) {
      res = `${res.replace(/\s+$/, '')},\n  `;
      continue;
    }
    res += w;
  }
  return res
    .split('\n')
    .map((l) => l.replace(/\s+$/, '').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/\s+,/g, ','))
    .join('\n')
    .trim();
}

export function quoteIdentFor(driver, ident) {
  const s = String(ident ?? '');
  if (driver === 'mysql') return `\`${s.replace(/`/g, '``')}\``;
  return `"${s.replace(/"/g, '""')}"`;
}

export function qualifiedName(driver, schema, table) {
  const withSchema = (driver === 'postgres' || driver === 'mysql') && schema && schema !== 'main' && !(driver === 'mysql' && schema === 'public');
  return withSchema ? `${quoteIdentFor(driver, schema)}.${quoteIdentFor(driver, table)}` : quoteIdentFor(driver, table);
}

export function sqlLiteral(driver, v, colType = '') {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return driver === 'sqlite' ? (v ? '1' : '0') : v ? 'TRUE' : 'FALSE';
  const s = String(v);
  if (/^(int|integer|bigint|smallint|tinyint|numeric|decimal|real|double|float|serial|bigserial)/i.test(colType) && /^-?\d+(\.\d+)?$/.test(s)) return s;
  let body = s.replace(/'/g, "''");
  if (driver === 'mysql') body = body.replace(/\\/g, '\\\\');
  return `'${body}'`;
}

export function buildInsertStatements(driver, target, columns, rows, colTypes = {}) {
  const cols = columns.map((c) => quoteIdentFor(driver, c)).join(', ');
  return rows
    .map((row) => `INSERT INTO ${target} (${cols}) VALUES (${row.map((v, i) => sqlLiteral(driver, v, colTypes[columns[i]] || '')).join(', ')});`)
    .join('\n');
}

/** SELECT / INSERT / UPDATE / DELETE templates for a table (uses column metadata when available). */
export function buildSqlTemplate(kind, driver, schema, table, columns = []) {
  const target = qualifiedName(driver, schema, table);
  const names = columns.map((c) => c.name);
  const pk = columns.filter((c) => c.isPk).map((c) => c.name);
  const where = (pk.length ? pk : names.slice(0, 1)).map((c) => `${quoteIdentFor(driver, c)} = ?`).join(' AND ') || '1 = 0';
  const ph = (i) => (driver === 'postgres' ? `$${i}` : '?');
  const editable = columns.filter((c) => !c.generated && !c.autoIncrement);
  switch (kind) {
    case 'select':
      return `SELECT ${names.length ? names.map((c) => quoteIdentFor(driver, c)).join(', ') : '*'}\nFROM ${target}\nLIMIT 100;`;
    case 'count':
      return `SELECT COUNT(*) FROM ${target};`;
    case 'insert':
      return `INSERT INTO ${target} (${editable.map((c) => quoteIdentFor(driver, c.name)).join(', ')})\nVALUES (${editable.map((_, i) => ph(i + 1)).join(', ')});`;
    case 'update': {
      const sets = editable.filter((c) => !c.isPk).map((c, i) => `  ${quoteIdentFor(driver, c.name)} = ${ph(i + 1)}`);
      return `UPDATE ${target}\nSET\n${sets.join(',\n') || '  -- column = value'}\nWHERE ${where.replace(/\?/g, () => ph(sets.length + 1))};`;
    }
    case 'delete':
      return `DELETE FROM ${target}\nWHERE ${where.replace(/\?/g, () => ph(1))};`;
    default:
      return `SELECT * FROM ${target} LIMIT 100;`;
  }
}

/** Table references in a statement (FROM / JOIN / UPDATE / INTO), with aliases, for column completion. */
export function referencedTables(sql) {
  const s = stripComments(sql).replace(/'(?:[^']|'')*'/g, "''");
  const refs = [];
  const re = /\b(?:FROM|JOIN|UPDATE|INTO)\s+((?:"[^"]+"|`[^`]+`|[\w$]+)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|[\w$]+))?)(?:\s+(?:AS\s+)?([A-Za-z_][\w$]*))?/gi;
  let m;
  const unq = (x) => x.replace(/^["`]|["`]$/g, '');
  while ((m = re.exec(s))) {
    const parts = m[1].split(/\s*\.\s*/).map(unq);
    const alias = m[2] && !KEYWORDS.has(m[2].toLowerCase()) ? m[2] : null;
    refs.push({ schema: parts.length > 1 ? parts[0] : null, table: parts[parts.length - 1], alias });
  }
  return refs;
}

export const SQL_KEYWORDS = [...KEYWORDS].map((k) => k.toUpperCase());

export const MONGO_COLLECTION_METHODS = [
  ['find', 'find({ })', 'Query documents'],
  ['findOne', 'findOne({ })', 'First matching document'],
  ['aggregate', 'aggregate([\n  { $match: { } }\n])', 'Aggregation pipeline'],
  ['countDocuments', 'countDocuments({ })', 'Exact count'],
  ['estimatedDocumentCount', 'estimatedDocumentCount()', 'Fast metadata count'],
  ['distinct', 'distinct("field")', 'Distinct values'],
  ['insertOne', 'insertOne({ })', 'Insert one document'],
  ['insertMany', 'insertMany([{ }])', 'Insert documents'],
  ['updateOne', 'updateOne({ }, { $set: { } })', 'Update first match'],
  ['updateMany', 'updateMany({ }, { $set: { } })', 'Update all matches'],
  ['replaceOne', 'replaceOne({ _id: }, { })', 'Replace a document'],
  ['deleteOne', 'deleteOne({ })', 'Delete first match'],
  ['deleteMany', 'deleteMany({ })', 'Delete all matches'],
  ['getIndexes', 'getIndexes()', 'List indexes'],
  ['createIndex', 'createIndex({ field: 1 })', 'Create an index'],
  ['dropIndex', 'dropIndex("name")', 'Drop an index'],
  ['stats', 'stats()', 'Collection stats'],
  ['drop', 'drop()', 'Drop collection'],
];

export const MONGO_OPERATORS = `$eq $ne $gt $gte $lt $lte $in $nin $and $or $nor $not $exists $type $regex $options $expr $elemMatch $size $all
$set $unset $inc $push $pull $addToSet $rename $setOnInsert $currentDate $match $group $project $sort $limit $skip $unwind $lookup
$addFields $count $facet $replaceRoot $sample $sum $avg $min $max $first $last $toString $toObjectId $dateToString $cond $ifNull`.split(/\s+/);
