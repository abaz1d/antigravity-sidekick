/**
 * Declarative post-response checks for the API client (no script sandbox):
 *  - `res.*` path expressions (res.status, res.body.items[0].id, res.headers['content-type'], ...)
 *  - Bruno-style assertions (`res.status: eq 200`)
 *  - vars:post-response extraction (`token: res.body.token`)
 */

const MAX_PREVIEW = 120;
const MAX_VAR_VALUE = 8 * 1024;
const MAX_RUNTIME_VARS = 200;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_KEY_RE = /token|secret|pass|auth|key|bearer|cookie|session|jwt|credential/i;
const VAR_KEY_RE = /^[A-Za-z0-9_.-]+$/;

export function isSensitiveVarKey(key) {
  return SENSITIVE_KEY_RE.test(String(key));
}

/** A variable name the `{{name}}` syntax can reach and that cannot touch object prototypes. */
export function isSafeVarKey(key) {
  const k = String(key);
  return VAR_KEY_RE.test(k) && !FORBIDDEN_KEYS.has(k);
}

/** Split `res.body.items[0]['a b']` into path tokens, or null when it is not a plain path. */
export function tokenizeResPath(expr) {
  const s = String(expr ?? '').trim();
  if (!/^res(?![A-Za-z0-9_$])/.test(s)) return null;
  const toks = [];
  let i = 3;
  while (i < s.length) {
    const rest = s.slice(i);
    if (rest[0] === '.') {
      const m = /^\.([A-Za-z0-9_$][A-Za-z0-9_$-]*)/.exec(rest);
      if (!m) return null;
      toks.push(m[1]);
      i += m[0].length;
    } else if (rest[0] === '[') {
      const m = /^\[\s*(?:(\d+)|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")\s*\]/.exec(rest);
      if (!m) return null;
      toks.push(m[1] !== undefined ? Number(m[1]) : (m[2] ?? m[3]).replace(/\\(.)/g, '$1'));
      i += m[0].length;
    } else {
      return null;
    }
  }
  return toks;
}

/** Build the object `res.*` expressions read from. */
export function buildResContext(result) {
  const headers = {};
  for (const h of result.headers || []) headers[String(h.key).toLowerCase()] = h.value;
  return {
    status: result.status,
    statusText: result.statusText,
    headers,
    body: result.parsedJson !== undefined ? result.parsedJson : result.bodyText ?? '',
    responseTime: result.durationMs,
    size: result.sizeBytes,
  };
}

/** @returns {{ supported: boolean, value?: any }} */
export function evalResExpr(expr, ctx) {
  const toks = tokenizeResPath(expr);
  if (!toks) return { supported: false };
  let cur = ctx;
  for (let idx = 0; idx < toks.length; idx++) {
    const t = toks[idx];
    if (cur === null || cur === undefined) return { supported: true, value: undefined };
    if (typeof t === 'string' && FORBIDDEN_KEYS.has(t)) return { supported: true, value: undefined };
    let key = t;
    // Header names are case-insensitive: `res.headers['Content-Type']`
    if (idx === 1 && toks[0] === 'headers' && typeof t === 'string') key = t.toLowerCase();
    if (typeof cur !== 'object' && typeof cur !== 'string') return { supported: true, value: undefined };
    cur = Object.prototype.hasOwnProperty.call(Object(cur), key) ? Object(cur)[key] : undefined;
  }
  return { supported: true, value: cur };
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

function parseOperand(text, interpolate) {
  const t = interpolate(String(text ?? '').trim());
  if (t === '') return '';
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

function preview(v) {
  let s;
  if (v === undefined) s = 'undefined';
  else if (typeof v === 'string') s = JSON.stringify(v);
  else {
    try {
      s = JSON.stringify(v);
    } catch {
      s = String(v);
    }
  }
  s = String(s ?? 'undefined');
  return s.length > MAX_PREVIEW ? `${s.slice(0, MAX_PREVIEW)}…` : s;
}

const NO_OPERAND_OPS = new Set([
  'isNull',
  'isUndefined',
  'isDefined',
  'isTruthy',
  'isFalsy',
  'isEmpty',
  'isJson',
  'isNumber',
  'isString',
  'isBoolean',
  'isArray',
]);

function numberOf(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v);
  return NaN;
}

function runOp(op, actual, operand) {
  switch (op) {
    case 'eq':
      return deepEqual(actual, operand);
    case 'neq':
      return !deepEqual(actual, operand);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = numberOf(actual);
      const b = numberOf(operand);
      if (Number.isNaN(a) || Number.isNaN(b)) return false;
      return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
    }
    case 'in':
      return Array.isArray(operand) && operand.some((x) => deepEqual(actual, x));
    case 'notIn':
      return Array.isArray(operand) && !operand.some((x) => deepEqual(actual, x));
    case 'contains':
      if (typeof actual === 'string') return actual.includes(String(operand));
      return Array.isArray(actual) && actual.some((x) => deepEqual(x, operand));
    case 'notContains':
      if (typeof actual === 'string') return !actual.includes(String(operand));
      return Array.isArray(actual) && !actual.some((x) => deepEqual(x, operand));
    case 'length':
      return actual !== null && actual !== undefined && actual.length === numberOf(operand);
    case 'matches':
    case 'notMatches': {
      const pattern = String(operand);
      if (pattern.length > 200 || typeof actual !== 'string' || actual.length > 20000) return false;
      const hit = new RegExp(pattern).test(actual);
      return op === 'matches' ? hit : !hit;
    }
    case 'startsWith':
      return typeof actual === 'string' && actual.startsWith(String(operand));
    case 'endsWith':
      return typeof actual === 'string' && actual.endsWith(String(operand));
    case 'isNull':
      return actual === null;
    case 'isUndefined':
      return actual === undefined;
    case 'isDefined':
      return actual !== undefined;
    case 'isTruthy':
      return Boolean(actual);
    case 'isFalsy':
      return !actual;
    case 'isEmpty':
      if (typeof actual === 'string' || Array.isArray(actual)) return actual.length === 0;
      return actual !== null && typeof actual === 'object' && Object.keys(actual).length === 0;
    case 'isJson':
      return actual !== null && typeof actual === 'object';
    case 'isNumber':
      return typeof actual === 'number';
    case 'isString':
      return typeof actual === 'string';
    case 'isBoolean':
      return typeof actual === 'boolean';
    case 'isArray':
      return Array.isArray(actual);
    default:
      throw new Error(`Unknown operator "${op}"`);
  }
}

/**
 * Evaluate Bruno-style assertions. Never throws: a broken line becomes a failed result with `error`.
 * @param {{key: string, value: string, enabled?: boolean}[]} assertions
 */
export function runAssertions(assertions, ctx, interpolate = (s) => s) {
  const results = [];
  for (const a of assertions || []) {
    if (a.enabled === false || !String(a.key || '').trim()) continue;
    const key = String(a.key).trim();
    const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(String(a.value ?? '').trim());
    if (!m) {
      results.push({ key, op: '', expected: '', actual: '', passed: false, error: 'Missing operator (e.g. eq 200)' });
      continue;
    }
    const op = m[1];
    const rawOperand = m[2] ?? '';
    const evaluated = evalResExpr(key, ctx);
    if (!evaluated.supported) {
      results.push({
        key,
        op,
        expected: rawOperand,
        actual: '',
        passed: false,
        error: 'Only res.status, res.body…, res.headers… and res.responseTime paths are supported',
      });
      continue;
    }
    try {
      const operand = NO_OPERAND_OPS.has(op) ? undefined : parseOperand(rawOperand, interpolate);
      const passed = runOp(op, evaluated.value, operand);
      results.push({
        key,
        op,
        expected: NO_OPERAND_OPS.has(op) ? '' : preview(operand),
        actual: preview(evaluated.value),
        passed,
      });
    } catch (err) {
      results.push({
        key,
        op,
        expected: rawOperand,
        actual: preview(evaluated.value),
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

/**
 * Evaluate vars:post-response rows against the response.
 * @returns {{ set: {key: string, value: string}[], errors: {key: string, error: string}[] }}
 */
export function extractPostVars(rows, ctx, interpolate = (s) => s) {
  const set = [];
  const errors = [];
  for (const row of rows || []) {
    if (row.enabled === false) continue;
    const key = String(row.key || '').trim();
    if (!key) continue;
    if (!isSafeVarKey(key)) {
      errors.push({ key, error: 'Variable names may only use letters, digits, _ . -' });
      continue;
    }
    const expr = String(row.value ?? '').trim();
    let value;
    const evaluated = evalResExpr(expr, ctx);
    if (evaluated.supported) {
      if (evaluated.value === undefined) {
        errors.push({ key, error: `No value at ${expr}` });
        continue;
      }
      const v = evaluated.value;
      value = typeof v === 'string' ? v : v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v);
    } else {
      value = interpolate(expr);
    }
    if (value.length > MAX_VAR_VALUE) {
      errors.push({ key, error: 'Value is larger than 8 KB' });
      continue;
    }
    set.push({ key, value });
  }
  return { set, errors };
}

/** Values of variables that came from responses are shown masked when the name suggests a secret. */
export function maskRuntimeValue(key, value) {
  if (isSensitiveVarKey(key)) return '••••';
  const s = String(value);
  return s.length > 60 ? `${s.slice(0, 60)}…` : s;
}

export { MAX_RUNTIME_VARS };
