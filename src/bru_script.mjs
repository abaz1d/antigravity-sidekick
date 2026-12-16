// Safe, declarative reading of the most common Bruno script lines.
// Nothing here evaluates JavaScript: each line is matched against a fixed set of patterns and translated into the
// same variable / assertion rows the Vars and Assert tabs use. Every other line is reported as "not run".

const MAX_SCRIPT_CHARS = 64 * 1024;
const MAX_LINES = 400;

const RES_PATH_RE = /^res\.(?:status|statusText|responseTime|size|body|headers)(?:\.[A-Za-z0-9_$-]+|\[\s*(?:\d+|'[^'\\]*'|"[^"\\]*")\s*\])*$/;

/** Turn `res.getBody()`, `res.getStatus()`, `res.getHeader("x")` into plain `res.*` paths; null when it is neither. */
function toResPath(expr) {
  let e = String(expr).trim();
  e = e
    .replace(/^res\.getBody\(\s*\)/, 'res.body')
    .replace(/^res\.getStatus\(\s*\)/, 'res.status')
    .replace(/^res\.getResponseTime\(\s*\)/, 'res.responseTime')
    .replace(/^res\.getHeader\(\s*(["'])([^"'\\]+)\1\s*\)/, (_m, _q, name) => `res.headers['${name}']`)
    .replace(/^res\.getHeaders\(\s*\)/, 'res.headers');
  return RES_PATH_RE.test(e) ? e : null;
}

/** JS literal -> JSON text, or null when it is not a plain string / number / boolean / null / array of those. */
function toJsonLiteral(text) {
  const t = String(text).trim();
  if (t === '') return null;
  const single = /^'((?:[^'\\]|\\.)*)'$/.exec(t);
  if (single) return JSON.stringify(single[1].replace(/\\(.)/g, '$1'));
  const converted = t.replace(/'((?:[^'\\]|\\.)*)'/g, (_m, inner) => JSON.stringify(inner.replace(/\\(.)/g, '$1')));
  try {
    JSON.parse(converted);
    return converted;
  } catch {
    return null;
  }
}

function literalValue(text) {
  const json = toJsonLiteral(text);
  if (json === null) return null;
  try {
    const v = JSON.parse(json);
    if (v !== null && typeof v === 'object') return null;
    return String(v);
  } catch {
    return null;
  }
}

const FILLER = new Set(['to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same', 'does', 'also']);
const TYPE_OPS = { string: 'isString', number: 'isNumber', boolean: 'isBoolean', array: 'isArray' };
const NEGATE = {
  eq: 'neq',
  neq: 'eq',
  contains: 'notContains',
  notContains: 'contains',
  matches: 'notMatches',
  notMatches: 'matches',
  in: 'notIn',
  notIn: 'in',
  isDefined: 'isUndefined',
  isUndefined: 'isDefined',
  isTruthy: 'isFalsy',
  isFalsy: 'isTruthy',
  isNull: null,
};

function translateExpect(line) {
  const m = /^expect\(\s*([\s\S]+?)\s*\)\s*((?:\.[A-Za-z]+)+)\s*(?:\(([\s\S]*)\))?\s*;?$/.exec(line);
  if (!m) return null;
  const path = toResPath(m[1]);
  if (!path) return null;
  const words = m[2].split('.').filter(Boolean).filter((w) => !FILLER.has(w));
  let negated = false;
  const rest = [];
  for (const w of words) {
    if (w === 'not') negated = !negated;
    else if (w === 'deep' || w === 'strictly') continue;
    else rest.push(w);
  }
  if (rest.length !== 1) return null;
  const word = rest[0];
  const arg = m[3] === undefined ? undefined : m[3].trim();
  let op = '';
  let operand = '';
  const needJson = () => {
    const j = arg === undefined ? null : toJsonLiteral(arg);
    return j;
  };
  switch (word) {
    case 'equal':
    case 'equals':
    case 'eq':
    case 'eql':
    case 'eqls':
    case 'equalTo': {
      const j = needJson();
      if (j === null) return null;
      op = 'eq';
      operand = j;
      break;
    }
    case 'above':
    case 'gt':
    case 'greaterThan':
    case 'least':
    case 'gte':
    case 'below':
    case 'lt':
    case 'lessThan':
    case 'most':
    case 'lte': {
      if (negated) return null;
      const j = needJson();
      if (j === null || !/^-?\d+(?:\.\d+)?$/.test(j)) return null;
      op = { above: 'gt', gt: 'gt', greaterThan: 'gt', least: 'gte', gte: 'gte', below: 'lt', lt: 'lt', lessThan: 'lt', most: 'lte', lte: 'lte' }[word];
      operand = j;
      break;
    }
    case 'include':
    case 'includes':
    case 'contain':
    case 'contains': {
      const j = needJson();
      if (j === null) return null;
      op = 'contains';
      operand = JSON.parse(j) !== null && typeof JSON.parse(j) === 'string' ? JSON.parse(j) : j;
      break;
    }
    case 'lengthOf':
    case 'length': {
      if (negated) return null;
      const j = needJson();
      if (j === null || !/^\d+$/.test(j)) return null;
      op = 'length';
      operand = j;
      break;
    }
    case 'startWith':
    case 'startsWith':
    case 'endWith':
    case 'endsWith': {
      if (negated) return null;
      const j = needJson();
      if (j === null) return null;
      const v = JSON.parse(j);
      if (typeof v !== 'string') return null;
      op = word.startsWith('start') ? 'startsWith' : 'endsWith';
      operand = v;
      break;
    }
    case 'oneOf': {
      const j = needJson();
      if (j === null || !Array.isArray(JSON.parse(j))) return null;
      op = 'in';
      operand = j;
      break;
    }
    case 'match':
    case 'matches': {
      const rx = arg === undefined ? null : /^\/((?:[^/\\\n]|\\.)+)\/$/.exec(arg);
      if (!rx) return null;
      op = 'matches';
      operand = rx[1];
      break;
    }
    case 'a':
    case 'an': {
      const j = needJson();
      const type = j === null ? '' : String(JSON.parse(j));
      if (!TYPE_OPS[type]) return null;
      op = TYPE_OPS[type];
      break;
    }
    case 'true':
    case 'false':
      op = 'eq';
      operand = word;
      break;
    case 'null':
      op = negated ? 'neq' : 'isNull';
      if (negated) {
        operand = 'null';
        negated = false;
      }
      break;
    case 'undefined':
      op = 'isUndefined';
      break;
    case 'exist':
    case 'defined':
      op = 'isDefined';
      break;
    case 'ok':
    case 'truthy':
      op = 'isTruthy';
      break;
    case 'falsy':
      op = 'isFalsy';
      break;
    case 'empty':
      if (negated) return null;
      op = 'isEmpty';
      break;
    default:
      return null;
  }
  if (negated) {
    const flipped = NEGATE[op];
    if (!flipped) return null;
    op = flipped;
  }
  return { key: path, value: operand === '' ? op : `${op} ${operand}`, enabled: true };
}

const TEST_OPEN_RE = /^(?:test|it)\(\s*(["'`])(?:(?!\1)[^\\]|\\.)*\1\s*,\s*(?:async\s*)?(?:function\s*\(\s*\)|\(\s*\)\s*=>)\s*\{\s*/;
const TEST_CLOSE_RE = /\}\s*\)\s*;?\s*$/;
const SET_VAR_RE = /^bru\.(?:setVar|setEnvVar)\(\s*(["'])([A-Za-z0-9_.-]+)\1\s*,\s*([\s\S]+?)\s*\)\s*;?$/;

/**
 * @param {string} text script or tests block content
 * @param {'pre'|'post'} phase
 * @returns {{ pre: {key,value,enabled}[], post: {key,value,enabled}[], assertions: {key,value,enabled}[], skipped: string[] }}
 */
export function interpretScript(text, phase) {
  const out = { pre: [], post: [], assertions: [], skipped: [] };
  const src = String(text || '');
  if (src.length > MAX_SCRIPT_CHARS) {
    out.skipped.push('(script too large to read)');
    return out;
  }
  const lines = src.split(/\r?\n/).slice(0, MAX_LINES);
  for (const raw of lines) {
    let t = raw.trim();
    if (!t || t.startsWith('//') || t === '{' || /^\}\s*\)?\s*;?$/.test(t) || /^(?:const|let|var)\s+[\w$]+\s*=\s*require\(/.test(t)) continue;
    // `test("name", () => { expect(...) })` on one line, or just the opening/closing line of such a wrapper
    const open = TEST_OPEN_RE.exec(t);
    if (open) t = t.slice(open[0].length).trim();
    if (TEST_CLOSE_RE.test(t) && open) t = t.replace(TEST_CLOSE_RE, '').trim();
    if (!t || t === '});' || t === '})') continue;
    t = t.replace(/;\s*$/, '');

    const set = SET_VAR_RE.exec(t);
    if (set) {
      const key = set[2];
      const valueText = set[3].trim();
      if (phase === 'pre') {
        const lit = literalValue(valueText);
        if (lit !== null && !/^res(?![A-Za-z0-9_$])/.test(lit)) {
          out.pre.push({ key, value: lit, enabled: true });
          continue;
        }
      } else {
        const path = toResPath(valueText);
        if (path) {
          out.post.push({ key, value: path, enabled: true });
          continue;
        }
        const lit = literalValue(valueText);
        if (lit !== null && !/^res(?![A-Za-z0-9_$])/.test(lit)) {
          out.post.push({ key, value: lit, enabled: true });
          continue;
        }
      }
      out.skipped.push(raw.trim());
      continue;
    }
    if (phase !== 'pre' && t.startsWith('expect(')) {
      const a = translateExpect(t);
      if (a) {
        out.assertions.push(a);
        continue;
      }
    }
    out.skipped.push(raw.trim());
  }
  return out;
}
