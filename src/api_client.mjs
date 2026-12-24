import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { resolveInsideWorkspace, resolveWorkspaceRoot } from './workspace.mjs';
import { interpretScript } from './bru_script.mjs';
import { parseDotEnv, realPath as realpathSync, writeJsonAtomic } from './shared.mjs';
import { mergeBruEnv, mergeOpenCollectionEnv } from './env_store.mjs';
import {
  MAX_RUNTIME_VARS,
  buildResContext,
  extractPostVars,
  isSafeVarKey,
  isSensitiveVarKey,
  maskRuntimeValue,
  runAssertions,
} from './api_tests.mjs';
import {
  parseOpenCollectionEnv,
  parseOpenCollectionMeta,
  parseOpenCollectionRequest,
  serializeOpenCollectionEnv,
  serializeOpenCollectionRequest,
} from './opencollection.mjs';
import { DEFAULT_API_LIMITS } from './api_limits.mjs';

export { parseDotEnv, parseOpenCollectionEnv, parseOpenCollectionRequest, serializeOpenCollectionRequest };

const SENSITIVE_UPLOAD_RE =
  /(?:^|[/\\])(?:\.env(?:\.[^/\\]*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*(?:secret|credential|private[_-]?key).*)$|\.(?:pem|key|p12|pfx|jks|keystore|ovpn)$/i;

function formatLimitMb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(1));
}

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const REQUEST_METHODS = new Set([...HTTP_METHODS, 'WS']);
const MAX_RESPONSE_PREVIEW_BYTES = 256 * 1024;
const MAX_WS_SESSIONS = 12;
const MAX_WS_EVENTS = 400;
const MAX_SCAN_FILES = 10000;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'vendor',
  'target',
  '__pycache__',
]);

function sanitizeSlug(name, fallback = 'request') {
  const clean = String(name || '')
    .replace(/\.(?:bru|ya?ml)$/i, '')
    .replace(/[<>:"/\\|?*\0]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (!clean || clean === '.' || clean === '..') return fallback;
  return clean;
}

export function normalizeRequest(raw = {}) {
  const method = String(raw.method || 'GET').toUpperCase();
  const safeMethod = REQUEST_METHODS.has(method) ? method : 'GET';
  const normPairs = (arr, allowType = false, allowIn = false) =>
    (Array.isArray(arr) ? arr : [])
      .filter((x) => x && typeof x === 'object')
      .map((x) => {
        const base = {
          key: String(x.key ?? ''),
          value: String(x.value ?? ''),
          enabled: x.enabled !== false,
        };
        if (allowIn && x.in === 'path') base.in = 'path';
        if (allowType) {
          base.type = x.type === 'file' ? 'file' : 'text';
          if (x.fileName) base.fileName = String(x.fileName);
          if (x.mimeType) base.mimeType = String(x.mimeType);
          if (x.fileBase64) base.fileBase64 = String(x.fileBase64);
        }
        return base;
      });

  const authType = ['none', 'inherit', 'bearer', 'basic', 'apikey'].includes(raw.auth?.type)
    ? raw.auth.type
    : 'none';
  const bodyMode = ['none', 'json', 'form', 'multipart', 'text'].includes(raw.body?.mode)
    ? raw.body.mode
    : 'none';

  const normalized = {
    name: String(raw.name || 'Untitled Request').trim() || 'Untitled Request',
    method: safeMethod,
    url: String(raw.url || '').trim(),
    params: normPairs(raw.params, false, true),
    headers: normPairs(raw.headers),
    vars: { pre: normPairs(raw.vars?.pre), post: normPairs(raw.vars?.post) },
    assertions: normPairs(raw.assertions),
    auth: {
      type: authType,
      token: String(raw.auth?.token ?? ''),
      username: String(raw.auth?.username ?? ''),
      password: String(raw.auth?.password ?? ''),
      key: String(raw.auth?.key ?? ''),
      value: String(raw.auth?.value ?? ''),
      in: raw.auth?.in === 'query' ? 'query' : 'header',
    },
    body: {
      mode: bodyMode,
      raw: String(raw.body?.raw ?? ''),
      form: normPairs(raw.body?.form, true),
    },
    relPath: raw.relPath ? String(raw.relPath) : null,
    seq: Number.isInteger(raw.seq) ? raw.seq : 1,
  };
  if (raw.docs) normalized.docs = String(raw.docs);
  return normalized;
}

// ---- Bruno .bru Parser (tracks brace depth for multi-line body:json blocks) ----
function extractBruBlocks(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    const openBrace = trimmed.match(/^([a-zA-Z0-9_:-]+)\s*\{$/);
    const openBracket = trimmed.match(/^([a-zA-Z0-9_:-]+)\s*\[$/);

    if (openBrace) {
      const name = openBrace[1].toLowerCase();
      const isRawBody =
        name === 'body:json' ||
        name === 'body:text' ||
        name === 'body:xml' ||
        name === 'body:graphql' ||
        name === 'body:graphql:vars';
      // JS / markdown blocks hold their own braces: Bruno indents the content, so only a `}` in column 0 closes them
      const closesAtColumnZero = name.startsWith('script:') || name === 'tests' || name === 'docs';
      const startIdx = i;
      let depth = 1;
      const bodyLines = [];
      i++;
      while (i < lines.length && depth > 0) {
        const line = lines[i];
        if (closesAtColumnZero) {
          if (/^\}\s*$/.test(line)) {
            depth = 0;
            i++;
            break;
          }
          bodyLines.push(line);
          i++;
          continue;
        }
        if (isRawBody) {
          // Only track closing '}' at column 0 or balanced braces outside JSON strings
          let inStr = false;
          let escaped = false;
          for (let c = 0; c < line.length; c++) {
            const ch = line[c];
            if (escaped) {
              escaped = false;
              continue;
            }
            if (ch === '\\' && inStr) {
              escaped = true;
              continue;
            }
            if (ch === '"') inStr = !inStr;
            else if (!inStr) {
              if (ch === '{') depth++;
              else if (ch === '}') depth--;
            }
          }
          if (depth <= 0 && line.trim() === '}') {
            i++;
            break;
          }
          if (depth <= 0) {
            bodyLines.push(line.replace(/\}\s*$/, ''));
            i++;
            break;
          }
          bodyLines.push(line);
        } else {
          if (line.trim() === '}') {
            depth--;
            i++;
            break;
          }
          bodyLines.push(line);
        }
        i++;
      }
      const raw = lines.slice(startIdx, i).join('\n');
      blocks.push({ name, kind: 'brace', lines: bodyLines, raw: /\}\s*$/.test(raw) ? raw : '' });
      continue;
    }

    if (openBracket) {
      const name = openBracket[1].toLowerCase();
      const bodyLines = [];
      const startIdx = i;
      i++;
      while (i < lines.length) {
        const line = lines[i];
        if (line.trim() === ']') {
          i++;
          break;
        }
        bodyLines.push(line);
        i++;
      }
      const raw = lines.slice(startIdx, i).join('\n');
      blocks.push({ name, kind: 'bracket', lines: bodyLines, raw: /\]\s*$/.test(raw) ? raw : '' });
      continue;
    }

    i++;
  }

  return blocks;
}

function parseBruKeyValues(lines) {
  const pairs = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    let key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    let enabled = true;
    if (key.startsWith('~')) {
      enabled = false;
      key = key.slice(1).trim();
    }
    if (key) pairs.push({ key, value, enabled });
  }
  return pairs;
}

function unindentBlock(lines) {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (!nonEmpty.length) return '';
  const minIndent = Math.min(
    ...nonEmpty.map((l) => {
      const m = l.match(/^(\s*)/);
      return m ? m[1].length : 0;
    }),
  );
  return lines.map((l) => l.slice(minIndent)).join('\n').trim();
}

// Blocks Sidekick has no editor for (scripts, vars, assert, tests, settings, other auth modes, inactive bodies,
// meta tags) are kept as raw text and written back on save, so editing a request here never strips them.
// Held under a private symbol: it never travels through JSON, so UI or agent input cannot inject raw blocks.
const BRU_PRESERVE = Symbol('bruPreserve');
const BRU_MODELED_AUTH = new Set(['none', 'inherit', 'bearer', 'basic', 'apikey']);
const BRU_BODY_BLOCKS = {
  json: 'body:json',
  text: 'body:text',
  xml: 'body:xml',
  graphql: 'body:graphql',
  formurlencoded: 'body:form-urlencoded',
  multipartform: 'body:multipart-form',
};

export function parseBru(text, fallbackName = 'Request') {
  const blocks = extractBruBlocks(text);
  const req = normalizeRequest({ name: fallbackName });
  const keep = { blocks: [], metaType: '', metaExtra: [], authMode: '', bodyTag: '', bodyKind: '' };
  let methodAuthTag = '';
  let rawAuthTag = '';
  let rawBodyTag = '';

  // The method block names the auth and body that are actually in use
  const methodBlock = blocks.find((b) => REQUEST_METHODS.has(b.name.toUpperCase()));
  if (methodBlock) {
    for (const kv of parseBruKeyValues(methodBlock.lines)) {
      if (kv.key === 'auth') {
        rawAuthTag = kv.value;
        methodAuthTag = kv.value.toLowerCase();
      } else if (kv.key === 'body') {
        rawBodyTag = kv.value;
      }
    }
  }
  const bodyTag = rawBodyTag.toLowerCase().replace(/[^a-z]/g, '');
  const activeBodyBlock = BRU_BODY_BLOCKS[bodyTag] || '';
  const bodyActive = (name) => !bodyTag || activeBodyBlock === name;
  const authActive = (kind) => !methodAuthTag || methodAuthTag === kind;
  const stash = (b) => {
    if (b.raw) keep.blocks.push({ name: b.name, raw: b.raw });
  };

  for (const b of blocks) {
    if (b.name === 'meta') {
      for (const kv of parseBruKeyValues(b.lines)) {
        if (kv.key === 'name' && kv.value) req.name = kv.value;
        else if (kv.key === 'seq' && Number.isInteger(Number(kv.value))) req.seq = Number(kv.value);
        else if (kv.key === 'type' && kv.value && !['http', 'ws'].includes(kv.value.toLowerCase())) {
          keep.metaType = kv.value;
        }
      }
      keep.metaExtra = b.lines
        .filter((l) => l.trim() && !/^\s*(?:name|type|seq)\s*:/.test(l))
        .map((l) => l.replace(/\s+$/, ''));
    } else if (REQUEST_METHODS.has(b.name.toUpperCase())) {
      req.method = b.name.toUpperCase();
      for (const kv of parseBruKeyValues(b.lines)) {
        if (kv.key === 'url') req.url = kv.value;
      }
    } else if (b.name === 'params:query' || b.name === 'query') {
      req.params.push(...parseBruKeyValues(b.lines));
    } else if (b.name === 'params:path') {
      req.params.push(...parseBruKeyValues(b.lines).map((p) => ({ ...p, in: 'path' })));
    } else if (b.name === 'headers') {
      req.headers.push(...parseBruKeyValues(b.lines));
    } else if (b.name === 'auth') {
      for (const kv of parseBruKeyValues(b.lines)) {
        if (kv.key === 'mode' && ['none', 'inherit', 'bearer', 'basic', 'apikey'].includes(kv.value.toLowerCase())) {
          req.auth.type = kv.value.toLowerCase();
        }
      }
    } else if (b.name === 'auth:bearer') {
      if (authActive('bearer')) {
        req.auth.type = 'bearer';
        for (const kv of parseBruKeyValues(b.lines)) {
          if (kv.key === 'token') req.auth.token = kv.value;
        }
      }
    } else if (b.name === 'auth:basic') {
      if (authActive('basic')) {
        req.auth.type = 'basic';
        for (const kv of parseBruKeyValues(b.lines)) {
          if (kv.key === 'username') req.auth.username = kv.value;
          else if (kv.key === 'password') req.auth.password = kv.value;
        }
      }
    } else if (b.name === 'auth:apikey') {
      if (authActive('apikey')) {
        req.auth.type = 'apikey';
        for (const kv of parseBruKeyValues(b.lines)) {
          if (kv.key === 'key') req.auth.key = kv.value;
          else if (kv.key === 'value') req.auth.value = kv.value;
          else if (kv.key === 'placement') req.auth.in = kv.value === 'queryparams' || kv.value === 'query' ? 'query' : 'header';
        }
      }
    } else if (b.name === 'body:json') {
      if (bodyActive(b.name)) {
        req.body.mode = 'json';
        req.body.raw = unindentBlock(b.lines);
      } else {
        stash(b);
      }
    } else if (b.name === 'body:text' || b.name === 'body:xml' || b.name === 'body:graphql') {
      if (bodyActive(b.name)) {
        req.body.mode = 'text';
        req.body.raw = unindentBlock(b.lines);
        keep.bodyKind = b.name === 'body:text' ? '' : b.name.slice('body:'.length);
      } else {
        stash(b);
      }
    } else if (b.name === 'body:form-urlencoded') {
      if (bodyActive(b.name)) {
        req.body.mode = 'form';
        req.body.form.push(...parseBruKeyValues(b.lines).map((f) => ({ ...f, type: 'text' })));
      } else {
        stash(b);
      }
    } else if (b.name === 'body:multipart-form') {
      if (bodyActive(b.name)) {
        req.body.mode = 'multipart';
        for (const kv of parseBruKeyValues(b.lines)) {
          const fileMatch = kv.value.match(/^@file\((.+)\)$/);
          req.body.form.push(
            fileMatch
              ? { key: kv.key, value: fileMatch[1].trim(), enabled: kv.enabled, type: 'file' }
              : { key: kv.key, value: kv.value, enabled: kv.enabled, type: 'text' },
          );
        }
      } else {
        stash(b);
      }
    } else if (b.name === 'vars:pre-request') {
      req.vars.pre.push(...parseBruKeyValues(b.lines));
    } else if (b.name === 'vars:post-response') {
      req.vars.post.push(...parseBruKeyValues(b.lines));
    } else if (b.name === 'assert') {
      req.assertions.push(...parseBruKeyValues(b.lines));
    } else if (b.name === 'docs') {
      req.docs = unindentBlock(b.lines);
    } else {
      stash(b);
    }
  }

  if (req.auth.type === 'none' && methodAuthTag === 'inherit') {
    req.auth.type = 'inherit';
  }
  if (methodAuthTag && !BRU_MODELED_AUTH.has(methodAuthTag)) keep.authMode = rawAuthTag;
  if (rawBodyTag && bodyTag !== 'none' && !activeBodyBlock) keep.bodyTag = rawBodyTag;
  if (keep.blocks.length || keep.metaType || keep.metaExtra.length || keep.authMode || keep.bodyTag || keep.bodyKind) {
    req[BRU_PRESERVE] = keep;
  }

  return req;
}

export function serializeBru(rawReq) {
  const req = normalizeRequest(rawReq);
  const keep = rawReq?.[BRU_PRESERVE] || null;
  const textKind = keep?.bodyKind === 'xml' || keep?.bodyKind === 'graphql' ? keep.bodyKind : 'text';
  const bodyTag =
    req.body.mode === 'json'
      ? 'json'
      : req.body.mode === 'form'
        ? 'formUrlEncoded'
        : req.body.mode === 'multipart'
          ? 'multipartForm'
          : req.body.mode === 'text'
            ? textKind
            : keep?.bodyTag || 'none';
  const authTag = req.auth.type !== 'none' ? req.auth.type : keep?.authMode || 'none';

  const parts = [];
  const metaType = req.method === 'WS' ? 'ws' : keep?.metaType || 'http';
  const metaLines = [
    `  name: ${req.name}`,
    `  type: ${metaType}`,
    `  seq: ${req.seq || 1}`,
    ...(keep?.metaExtra || []),
  ];
  parts.push(`meta {\n${metaLines.join('\n')}\n}`);
  parts.push(
    `${req.method.toLowerCase()} {\n  url: ${req.url}\n  body: ${bodyTag}\n  auth: ${authTag}\n}`,
  );

  const queryParams = req.params.filter((p) => p.key.trim() && p.in !== 'path');
  if (queryParams.length > 0) {
    const lines = queryParams.map(
      (p) => `  ${p.enabled ? '' : '~'}${p.key.trim()}: ${p.value}`,
    );
    parts.push(`params:query {\n${lines.join('\n')}\n}`);
  }

  const pathParams = req.params.filter((p) => p.key.trim() && p.in === 'path');
  if (pathParams.length > 0) {
    const lines = pathParams.map(
      (p) => `  ${p.enabled ? '' : '~'}${p.key.trim()}: ${p.value}`,
    );
    parts.push(`params:path {\n${lines.join('\n')}\n}`);
  }

  const validHeaders = req.headers.filter((h) => h.key.trim());
  if (validHeaders.length > 0) {
    const lines = validHeaders.map(
      (h) => `  ${h.enabled ? '' : '~'}${h.key.trim()}: ${h.value}`,
    );
    parts.push(`headers {\n${lines.join('\n')}\n}`);
  }

  if (req.auth.type === 'bearer') {
    parts.push(`auth:bearer {\n  token: ${req.auth.token}\n}`);
  } else if (req.auth.type === 'basic') {
    parts.push(
      `auth:basic {\n  username: ${req.auth.username}\n  password: ${req.auth.password}\n}`,
    );
  } else if (req.auth.type === 'apikey') {
    parts.push(
      `auth:apikey {\n  key: ${req.auth.key}\n  value: ${req.auth.value}\n  placement: ${req.auth.in === 'query' ? 'queryparams' : 'header'}\n}`,
    );
  }

  if (req.body.mode === 'json' && req.body.raw.trim()) {
    const indented = req.body.raw
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => `  ${l}`)
      .join('\n');
    parts.push(`body:json {\n${indented}\n}`);
  } else if (req.body.mode === 'text' && req.body.raw.trim()) {
    const indented = req.body.raw
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => `  ${l}`)
      .join('\n');
    parts.push(`body:${textKind} {\n${indented}\n}`);
  } else if (req.body.mode === 'form') {
    const validForm = req.body.form.filter((f) => f.key.trim());
    if (validForm.length > 0) {
      const lines = validForm.map(
        (f) => `  ${f.enabled ? '' : '~'}${f.key.trim()}: ${f.value}`,
      );
      parts.push(`body:form-urlencoded {\n${lines.join('\n')}\n}`);
    }
  } else if (req.body.mode === 'multipart') {
    const validForm = req.body.form.filter((f) => f.key.trim());
    if (validForm.length > 0) {
      const lines = validForm.map((f) => {
        const val = f.type === 'file' ? `@file(${f.value || f.fileName || ''})` : f.value;
        return `  ${f.enabled ? '' : '~'}${f.key.trim()}: ${val}`;
      });
      parts.push(`body:multipart-form {\n${lines.join('\n')}\n}`);
    }
  }

  const kvBlock = (blockName, rows) => {
    const valid = (rows || []).filter((r) => r.key.trim());
    if (valid.length === 0) return;
    const lines = valid.map((r) => `  ${r.enabled ? '' : '~'}${r.key.trim()}: ${r.value}`);
    parts.push(`${blockName} {\n${lines.join('\n')}\n}`);
  };
  kvBlock('vars:pre-request', req.vars.pre);
  kvBlock('vars:post-response', req.vars.post);
  kvBlock('assert', req.assertions);

  if (keep?.blocks?.length) {
    const have = new Set(parts.map((part) => (part.match(/^[A-Za-z0-9_:-]+/)?.[0] || '').toLowerCase()));
    // Switching to a modeled auth type retires the old unmodeled auth block (e.g. oauth2)
    const dropAuth = ['bearer', 'basic', 'apikey'].includes(req.auth.type);
    for (const blk of keep.blocks) {
      if (have.has(blk.name) || (dropAuth && blk.name.startsWith('auth:'))) continue;
      parts.push(blk.raw.replace(/\s+$/, ''));
      have.add(blk.name);
    }
  }

  if (req.docs && String(req.docs).trim()) {
    const indented = String(req.docs)
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => `  ${l}`)
      .join('\n');
    parts.push(`docs {\n${indented}\n}`);
  }

  return `${parts.join('\n\n')}\n`;
}

export function parseBruEnv(text) {
  const blocks = extractBruBlocks(text);
  const vars = {};
  const secretKeys = new Set();

  for (const b of blocks) {
    if (b.name === 'vars') {
      for (const kv of parseBruKeyValues(b.lines)) {
        if (kv.enabled) vars[kv.key] = kv.value;
      }
    } else if (b.name === 'vars:secret') {
      for (const rawLine of b.lines) {
        const clean = rawLine.trim().replace(/,$/, '').trim();
        if (clean && !clean.startsWith('#') && !clean.startsWith('//')) {
          secretKeys.add(clean);
        }
      }
    }
  }

  return { vars, secretKeys: [...secretKeys] };
}

// ---- cURL Parser & Generator ----
function tokenizeShellCommand(cmd) {
  const normalized = String(cmd || '').replace(/\\\r?\n/g, ' ');
  const tokens = [];
  let cur = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < normalized.length) {
        const next = normalized[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          cur += next;
          i++;
          continue;
        }
      }
      if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

export function parseCurl(curlText) {
  const tokens = tokenizeShellCommand(curlText);
  if (!tokens.length) throw new Error('Empty cURL command.');

  let i = 0;
  if (tokens[0].toLowerCase() === 'curl') i = 1;

  let method = null;
  let forceGet = false;
  let url = '';
  const headers = [];
  const dataParts = [];
  const formParts = [];
  let auth = { type: 'none', token: '', username: '', password: '' };

  while (i < tokens.length) {
    const t = tokens[i];
    if (t === '-X' || t === '--request') {
      method = String(tokens[i + 1] || 'GET').toUpperCase();
      i += 2;
    } else if (t === '-G' || t === '--get') {
      forceGet = true;
      i += 1;
    } else if (t === '--url') {
      url = tokens[i + 1] || '';
      i += 2;
    } else if (t === '-H' || t === '--header') {
      const rawH = tokens[i + 1] || '';
      const sepIdx = rawH.indexOf(':');
      if (sepIdx > 0) {
        const k = rawH.slice(0, sepIdx).trim();
        const v = rawH.slice(sepIdx + 1).trim();
        if (k.toLowerCase() === 'authorization' && /^bearer\s+/i.test(v)) {
          auth = { type: 'bearer', token: v.replace(/^bearer\s+/i, '').trim(), username: '', password: '' };
        } else {
          headers.push({ key: k, value: v, enabled: true });
        }
      }
      i += 2;
    } else if (t === '-b' || t === '--cookie') {
      if (tokens[i + 1]) headers.push({ key: 'Cookie', value: tokens[i + 1], enabled: true });
      i += 2;
    } else if (t === '-A' || t === '--user-agent') {
      if (tokens[i + 1]) headers.push({ key: 'User-Agent', value: tokens[i + 1], enabled: true });
      i += 2;
    } else if (t === '-u' || t === '--user') {
      const rawU = tokens[i + 1] || '';
      const c = rawU.indexOf(':');
      auth = {
        type: 'basic',
        token: '',
        username: c === -1 ? rawU : rawU.slice(0, c),
        password: c === -1 ? '' : rawU.slice(c + 1),
      };
      i += 2;
    } else if (
      t === '-d' ||
      t === '--data' ||
      t === '--data-raw' ||
      t === '--data-binary' ||
      t === '--data-ascii' ||
      t === '--data-urlencode'
    ) {
      if (tokens[i + 1] !== undefined) dataParts.push(tokens[i + 1]);
      i += 2;
    } else if (t === '-F' || t === '--form') {
      const rawF = tokens[i + 1] || '';
      const eq = rawF.indexOf('=');
      if (eq > 0) {
        const key = rawF.slice(0, eq);
        const val = rawF.slice(eq + 1);
        if (val.startsWith('@')) {
          formParts.push({ key, value: val.slice(1).split(';')[0].trim(), enabled: true, type: 'file' });
        } else {
          formParts.push({ key, value: val, enabled: true, type: 'text' });
        }
      }
      i += 2;
    } else if (t.startsWith('--') && t.includes('=')) {
      const eq = t.indexOf('=');
      const flag = t.slice(0, eq);
      const val = t.slice(eq + 1);
      if (flag === '--request') method = val.toUpperCase();
      else if (flag === '--url') url = val;
      else if (flag === '--data' || flag === '--data-raw') dataParts.push(val);
      i += 1;
    } else if (
      t === '-o' ||
      t === '--output' ||
      t === '-m' ||
      t === '--max-time' ||
      t === '--connect-timeout' ||
      t === '-x' ||
      t === '--proxy'
    ) {
      i += 2;
    } else if (t.startsWith('-')) {
      i += 1;
    } else if (!url) {
      url = t;
      i += 1;
    } else {
      i += 1;
    }
  }

  if (!url) throw new Error('Could not find URL in cURL command.');

  // Extract inline query parameters cleanly
  const params = [];
  let cleanUrl = url;
  const qIdx = url.indexOf('?');
  if (qIdx !== -1 && !url.slice(qIdx).includes('{{')) {
    cleanUrl = url.slice(0, qIdx);
    const sp = new URLSearchParams(url.slice(qIdx + 1));
    for (const [k, v] of sp.entries()) params.push({ key: k, value: v, enabled: true });
  }

  let body = { mode: 'none', raw: '', form: [] };
  if (forceGet) {
    method = 'GET';
    for (const d of dataParts) {
      const sp = new URLSearchParams(d);
      for (const [k, v] of sp.entries()) params.push({ key: k, value: v, enabled: true });
    }
  } else if (formParts.length > 0) {
    if (!method) method = 'POST';
    body = { mode: 'multipart', raw: '', form: formParts };
  } else if (dataParts.length > 0) {
    if (!method) method = 'POST';
    const joined = dataParts.join('&');
    const ct = headers.find((h) => h.key.toLowerCase() === 'content-type')?.value.toLowerCase() || '';
    const trimmed = joined.trim();
    if (ct.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let pretty = joined;
      try {
        pretty = JSON.stringify(JSON.parse(joined), null, 2);
      } catch {
        // Keep raw if contains {{vars}} or non-strict JSON
      }
      body = { mode: 'json', raw: pretty, form: [] };
    } else if (ct.includes('x-www-form-urlencoded') && joined.includes('=')) {
      const form = [];
      const sp = new URLSearchParams(joined);
      for (const [k, v] of sp.entries()) form.push({ key: k, value: v, enabled: true });
      body = { mode: 'form', raw: '', form };
    } else {
      body = { mode: 'text', raw: joined, form: [] };
    }
  }

  let label = 'cURL Request';
  try {
    const parsed = new URL(cleanUrl.startsWith('http') ? cleanUrl : `https://${cleanUrl}`);
    const segs = parsed.pathname.split('/').filter(Boolean);
    label = `${method || 'GET'} /${segs.slice(-2).join('/')}`;
  } catch {
    label = `${method || 'GET'} Request`;
  }

  return normalizeRequest({
    name: label,
    method: method || 'GET',
    url: cleanUrl,
    params,
    headers,
    auth,
    body,
  });
}

function sq(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

function substitutePathParams(urlStr, params, vars = null) {
  let out = String(urlStr || '');
  for (const p of params || []) {
    if (!p.enabled || p.in !== 'path' || !p.key.trim()) continue;
    const key = p.key.trim();
    const rawVal = vars ? interpolateVars(p.value, vars) : p.value;
    if (!rawVal) continue;
    const encoded = encodeURIComponent(rawVal);
    const escKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(^|\\/):${escKey}(?=\\/|$|\\?)`, 'g'), `$1${encoded}`);
  }
  return out;
}

export function toCurl(rawReq) {
  const req = normalizeRequest(rawReq);
  const parts = [`curl -X ${req.method}`];
  let fullUrl = substitutePathParams(req.url, req.params);
  const activeParams = req.params.filter((p) => p.enabled && p.in !== 'path' && p.key.trim());
  if (activeParams.length > 0) {
    const qs = activeParams
      .map((p) => `${encodeURIComponent(p.key.trim())}=${encodeURIComponent(p.value)}`)
      .join('&');
    fullUrl += fullUrl.includes('?') ? `&${qs}` : `?${qs}`;
  }
  parts.push(sq(fullUrl));

  if (req.auth.type === 'bearer' && req.auth.token) {
    parts.push(`-H ${sq(`Authorization: Bearer ${req.auth.token}`)}`);
  } else if (req.auth.type === 'basic' && (req.auth.username || req.auth.password)) {
    parts.push(`-u ${sq(`${req.auth.username}:${req.auth.password}`)}`);
  } else if (req.auth.type === 'apikey' && req.auth.key) {
    if (req.auth.in === 'query') {
      const sepChar = fullUrl.includes('?') ? '&' : '?';
      parts[1] = sq(`${fullUrl}${sepChar}${encodeURIComponent(req.auth.key)}=${encodeURIComponent(req.auth.value)}`);
    } else {
      parts.push(`-H ${sq(`${req.auth.key}: ${req.auth.value}`)}`);
    }
  }

  for (const h of req.headers) {
    if (!h.enabled || !h.key.trim()) continue;
    parts.push(`-H ${sq(`${h.key.trim()}: ${h.value}`)}`);
  }

  if (req.body.mode === 'json' && req.body.raw.trim()) {
    if (!req.headers.some((h) => h.enabled && h.key.toLowerCase() === 'content-type')) {
      parts.push(`-H 'Content-Type: application/json'`);
    }
    parts.push(`--data-raw ${sq(req.body.raw)}`);
  } else if (req.body.mode === 'text' && req.body.raw.trim()) {
    parts.push(`--data-raw ${sq(req.body.raw)}`);
  } else if (req.body.mode === 'form') {
    for (const f of req.body.form) {
      if (!f.enabled || !f.key.trim()) continue;
      parts.push(`--data-urlencode ${sq(`${f.key.trim()}=${f.value}`)}`);
    }
  } else if (req.body.mode === 'multipart') {
    for (const f of req.body.form) {
      if (!f.enabled || !f.key.trim()) continue;
      const val = f.type === 'file' ? `@${f.value || f.fileName || ''}` : f.value;
      parts.push(`-F ${sq(`${f.key.trim()}=${val}`)}`);
    }
  }

  return parts.join(' \\\n  ');
}

// ---- Postman v2.0 / v2.1 Importer (Collection & Environment) ----
function extractPostmanAuth(authObj) {
  if (!authObj || typeof authObj !== 'object') {
    return { type: 'none', token: '', username: '', password: '' };
  }
  const toMap = (list) => {
    const m = {};
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item?.key) m[item.key] = String(item.value ?? '');
      }
    } else if (list && typeof list === 'object') {
      Object.assign(m, list);
    }
    return m;
  };
  if (authObj.type === 'bearer') {
    const m = toMap(authObj.bearer);
    return { type: 'bearer', token: m.token || '', username: '', password: '' };
  }
  if (authObj.type === 'basic') {
    const m = toMap(authObj.basic);
    return { type: 'basic', token: '', username: m.username || '', password: m.password || '' };
  }
  if (authObj.type === 'apikey') {
    const m = toMap(authObj.apikey);
    return {
      type: 'apikey',
      token: '',
      username: '',
      password: '',
      key: m.key || '',
      value: m.value || '',
      in: m.in === 'query' ? 'query' : 'header',
    };
  }
  return { type: 'none', token: '', username: '', password: '' };
}

export function parsePostmanCollection(jsonText) {
  let doc;
  try {
    doc = JSON.parse(String(jsonText || ''));
  } catch {
    throw new Error('Invalid JSON file.');
  }

  // Postman Environment JSON?
  if (Array.isArray(doc?.values) && !Array.isArray(doc?.item)) {
    const envName = sanitizeSlug(doc.name || 'imported-env', 'imported-env');
    const vars = {};
    const secretKeys = [];
    for (const v of doc.values) {
      if (!v?.key || v.enabled === false) continue;
      if (v.type === 'secret') {
        secretKeys.push(String(v.key));
      } else {
        vars[String(v.key)] = String(v.value ?? '');
      }
    }
    return { kind: 'environment', name: envName, vars, secretKeys };
  }

  if (!Array.isArray(doc?.item)) {
    throw new Error('JSON is not a valid Postman Collection v2.0/v2.1 or Environment.');
  }

  const colName = sanitizeSlug(doc.info?.name || 'Imported Collection', 'Imported');
  const rootAuth = extractPostmanAuth(doc.auth);
  const requests = [];
  let seq = 1;

  function walk(items, folderParts, inheritedAuth) {
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const folderAuth = item.auth ? extractPostmanAuth(item.auth) : inheritedAuth;
      if (Array.isArray(item.item)) {
        walk(item.item, [...folderParts, sanitizeSlug(item.name || 'folder', 'folder')], folderAuth);
        continue;
      }
      const r = item.request;
      if (!r) continue;
      const rawUrl =
        typeof r.url === 'string'
          ? r.url
          : r.url?.raw ||
            [
              r.url?.protocol ? `${r.url.protocol}://` : '',
              Array.isArray(r.url?.host) ? r.url.host.join('.') : r.url?.host || '',
              Array.isArray(r.url?.path) ? `/${r.url.path.join('/')}` : '',
            ].join('');

      const params = [];
      let cleanUrl = rawUrl;
      if (typeof r.url === 'object' && Array.isArray(r.url?.query) && r.url.query.length > 0) {
        const qIdx = rawUrl.indexOf('?');
        if (qIdx !== -1) cleanUrl = rawUrl.slice(0, qIdx);
        for (const q of r.url.query) {
          if (!q?.key) continue;
          params.push({ key: String(q.key), value: String(q.value ?? ''), enabled: !q.disabled });
        }
      }

      const headers = (Array.isArray(r.header) ? r.header : [])
        .filter((h) => h?.key)
        .map((h) => ({ key: String(h.key), value: String(h.value ?? ''), enabled: !h.disabled }));

      const auth = r.auth ? extractPostmanAuth(r.auth) : folderAuth;

      let body = { mode: 'none', raw: '', form: [] };
      if (r.body && typeof r.body === 'object') {
        if (r.body.mode === 'raw') {
          const lang = r.body.options?.raw?.language || '';
          const rawStr = String(r.body.raw ?? '');
          const isJson =
            lang === 'json' ||
            headers.some(
              (h) => h.key.toLowerCase() === 'content-type' && h.value.toLowerCase().includes('json'),
            ) ||
            rawStr.trim().startsWith('{') ||
            rawStr.trim().startsWith('[');
          body = { mode: isJson ? 'json' : 'text', raw: rawStr, form: [] };
        } else if (r.body.mode === 'urlencoded' && Array.isArray(r.body.urlencoded)) {
          body = {
            mode: 'form',
            raw: '',
            form: r.body.urlencoded
              .filter((f) => f?.key)
              .map((f) => ({ key: String(f.key), value: String(f.value ?? ''), enabled: !f.disabled })),
          };
        } else if (r.body.mode === 'formdata' && Array.isArray(r.body.formdata)) {
          body = {
            mode: 'multipart',
            raw: '',
            form: r.body.formdata
              .filter((f) => f?.key)
              .map((f) => ({
                key: String(f.key),
                value: f.type === 'file' ? String(f.src ?? '') : String(f.value ?? ''),
                enabled: !f.disabled,
                type: f.type === 'file' ? 'file' : 'text',
              })),
          };
        }
      }

      requests.push({
        folderParts,
        request: normalizeRequest({
          name: item.name || `Request ${seq}`,
          method: r.method || 'GET',
          url: cleanUrl,
          params,
          headers,
          auth,
          body,
          seq: seq++,
        }),
      });
    }
  }

  walk(doc.item, [colName], rootAuth);
  return { kind: 'collection', name: colName, requests };
}

// ---- Project-Aware Collection & Environment Discovery (Bruno + OpenCollection) ----
function detectCollectionKind(dir) {
  if (existsSync(join(dir, 'opencollection.yml'))) return 'opencollection';
  if (existsSync(join(dir, 'bruno.json'))) return 'bruno';
  return null;
}

function discoverRootsInDir(baseDir, workspaceRoot, { linkedCol = null } = {}) {
  const roots = [];
  const seen = new Set();
  const addRoot = (absDir, kind, label, relPrefix) => {
    const r = resolve(absDir);
    if (seen.has(r) || !existsSync(r)) return;
    seen.add(r);
    roots.push({
      absDir: r,
      relDir: linkedCol ? relPrefix : relative(workspaceRoot, r) || '.',
      relPrefix,
      kind,
      label,
      linkedId: linkedCol?.id || null,
      linkedPath: linkedCol?.path || null,
      agentCreated: Boolean(linkedCol?.agentCreated),
    });
  };

  if (!linkedCol) {
    const sidekickApi = join(baseDir, '.sidekick', 'api');
    if (existsSync(sidekickApi) && statSync(sidekickApi).isDirectory()) {
      addRoot(sidekickApi, 'sidekick', '.sidekick/api', '.sidekick/api');
    }
  }

  const rootKind = detectCollectionKind(baseDir);
  if (rootKind) {
    const label = linkedCol?.name || basename(baseDir);
    const prefix = linkedCol ? `@ext/${linkedCol.id}` : '';
    addRoot(baseDir, rootKind, label, prefix);
    return roots;
  }

  let foundChild = false;
  try {
    const ents = readdirSync(baseDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
    for (const ent of ents) {
      if (!ent.isDirectory() || SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
      const sub = join(baseDir, ent.name);
      const subKind = detectCollectionKind(sub);
      if (subKind) {
        foundChild = true;
        const prefix = linkedCol ? `@ext/${linkedCol.id}/${ent.name}` : ent.name;
        const label = linkedCol ? `${linkedCol.name || basename(baseDir)}/${ent.name}` : ent.name;
        addRoot(sub, subKind, label, prefix);
      }
    }
  } catch {
    // Ignore unreadable root
  }

  // If a linked folder itself has raw .bru/.yml files without marker files, still open it as a collection
  if (linkedCol && !foundChild) {
    addRoot(baseDir, 'bruno', linkedCol.name || basename(baseDir), `@ext/${linkedCol.id}`);
  }

  return roots;
}

function findCollectionRoots(workspaceRoot, linkedCollections = []) {
  const roots = [...discoverRootsInDir(workspaceRoot, workspaceRoot)];
  for (const col of linkedCollections || []) {
    if (!col?.path || !existsSync(col.path)) continue;
    try {
      if (!statSync(col.path).isDirectory()) continue;
      roots.push(...discoverRootsInDir(col.path, workspaceRoot, { linkedCol: col }));
    } catch {
      // Skip inaccessible linked collection
    }
  }
  return roots;
}

function resolveRequestPath(workspaceRoot, relPath, linkedCollections = [], { allowMissing = false } = {}) {
  const raw = String(relPath || '');
  if (raw.startsWith('@ext/')) {
    const rest = raw.slice('@ext/'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) throw new Error('Invalid linked collection path.');
    const colId = rest.slice(0, slash);
    const inner = rest.slice(slash + 1);
    const col = (linkedCollections || []).find((c) => c.id === colId);
    if (!col?.path) throw new Error(`Linked collection "${colId}" not found.`);
    const absPath = resolveInsideWorkspace(col.path, inner, { allowMissing });
    return { absPath, baseRoot: col.path, relPath: `@ext/${colId}/${relative(col.path, absPath).split(sep).join('/')}`, linkedCol: col };
  }
  const absPath = resolveInsideWorkspace(workspaceRoot, raw, { allowMissing });
  return { absPath, baseRoot: workspaceRoot, relPath: relative(workspaceRoot, absPath).split(sep).join('/'), linkedCol: null };
}

function resolveInheritedAuth(fileAbsPath, colAbsDir, auth) {
  if (!auth || auth.type !== 'inherit') return { effectiveAuth: auth || { type: 'none' }, inheritedFrom: '' };
  let cur = dirname(resolve(fileAbsPath));
  const stop = resolve(colAbsDir);
  while (true) {
    const folderYml = join(cur, 'folder.yml');
    const folderBru = join(cur, 'folder.bru');
    const colYml = join(cur, 'opencollection.yml');
    const colBru = join(cur, 'collection.bru');
    for (const candidate of [folderYml, colYml]) {
      if (existsSync(candidate)) {
        try {
          const meta = parseOpenCollectionMeta(readFileSync(candidate, 'utf-8'));
          if (meta.auth && meta.auth.type !== 'inherit') {
            return { effectiveAuth: meta.auth, inheritedFrom: meta.name || basename(cur) };
          }
        } catch {
          // Ignore malformed folder/collection meta
        }
      }
    }
    for (const candidate of [folderBru, colBru]) {
      if (existsSync(candidate)) {
        try {
          const parsed = parseBru(readFileSync(candidate, 'utf-8'));
          if (parsed.auth && parsed.auth.type !== 'inherit') {
            return { effectiveAuth: parsed.auth, inheritedFrom: parsed.name || basename(cur) };
          }
        } catch {
          // Ignore malformed folder/collection bru
        }
      }
    }
    if (cur === stop || dirname(cur) === cur) break;
    cur = dirname(cur);
  }
  return {
    effectiveAuth: { type: 'none', token: '', username: '', password: '', key: '', value: '', in: 'header' },
    inheritedFrom: basename(stop),
  };
}

function findCollectionRootForFile(absPath, workspaceRoot, linkedCollections = []) {
  const roots = findCollectionRoots(workspaceRoot, linkedCollections);
  const resolved = resolve(absPath);
  let best = null;
  for (const col of roots) {
    const prefix = col.absDir.endsWith(sep) ? col.absDir : `${col.absDir}${sep}`;
    if (resolved === col.absDir || resolved.startsWith(prefix)) {
      if (!best || col.absDir.length > best.absDir.length) best = col;
    }
  }
  return best;
}

const AGENT_CREATED_MARKER = '# sidekick:agent-created';

function isAgentCreatedBru(text) {
  return String(text || '').startsWith(AGENT_CREATED_MARKER);
}

export function loadWorkspaceEnvironments(workspaceRoot, { linkedCollections = [] } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const envs = [];

  // .env & .env.local (auto-detected per project, values masked in UI preview!)
  const dotEnvVars = {};
  for (const fname of ['.env', '.env.local']) {
    const p = join(root, fname);
    if (existsSync(p)) {
      try {
        Object.assign(dotEnvVars, parseDotEnv(readFileSync(p, 'utf-8')));
      } catch {
        // Ignore unreadable .env
      }
    }
  }
  const dotEnvKeys = Object.keys(dotEnvVars);
  if (dotEnvKeys.length > 0) {
    envs.push({
      id: 'dotenv',
      name: '.env (Project)',
      collection: '',
      source: 'dotenv',
      vars: dotEnvVars,
      trustedVars: dotEnvVars,
      secretKeys: dotEnvKeys,
    });
  }

  // environments/*.bru and environments/*.yml across discovered collection roots
  for (const col of findCollectionRoots(root, linkedCollections)) {
    const envDir = join(col.absDir, 'environments');
    if (!existsSync(envDir) || !statSync(envDir).isDirectory()) continue;
    try {
      const ents = readdirSync(envDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true }),
      );
      for (const ent of ents) {
        if (!ent.isFile()) continue;
        const isBru = ent.name.endsWith('.bru');
        const isYml = ent.name.endsWith('.yml') || ent.name.endsWith('.yaml');
        if (!isBru && !isYml) continue;
        const abs = join(envDir, ent.name);
        const rawText = readFileSync(abs, 'utf-8');
        const agentCreated = Boolean(col.agentCreated) || isAgentCreatedBru(rawText);
        const parsed = isBru
          ? parseBruEnv(rawText)
          : parseOpenCollectionEnv(rawText, basename(ent.name, extname(ent.name)));
        const merged = { ...dotEnvVars, ...parsed.vars };
        const eName = isBru ? basename(ent.name, '.bru') : parsed.name || basename(ent.name, extname(ent.name));
        const envId = col.linkedId
          ? `extenv:${col.linkedId}:${relative(col.linkedPath, abs).split(sep).join('/')}`
          : `bru:${relative(root, abs).split(sep).join('/')}`;
        envs.push({
          id: envId,
          name: eName,
          collection: col.kind === 'sidekick' ? '' : col.label,
          source: isBru ? 'bru' : 'opencollection',
          agentCreated,
          vars: merged,
          // Never let an agent-imported environment add new trusted hosts for .env secrets
          trustedVars: agentCreated ? dotEnvVars : merged,
          secretKeys: [...new Set([...dotEnvKeys, ...parsed.secretKeys])],
        });
      }
    } catch {
      // Skip unreadable env dir
    }
  }

  return envs;
}

export function listWorkspaceCollections(
  workspaceRoot,
  { linkedCollections = [], summaryOnly = false, maxScanFiles = MAX_SCAN_FILES } = {},
) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const colRoots = findCollectionRoots(root, linkedCollections);
  const items = [];
  const collectionMeta = [];
  const folderSet = new Set();
  let count = 0;

  function scanDir(absDir, groupPrefix, col) {
    if (count >= maxScanFiles) return 0;
    if (groupPrefix) folderSet.add(groupPrefix);
    let ents;
    try {
      ents = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    ents.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    // When a directory has OpenCollection .yml requests, skip legacy .bru duplicates in the same folder
    const ymlRequestFiles = ents.filter(
      (e) =>
        e.isFile() &&
        (e.name.endsWith('.yml') || e.name.endsWith('.yaml')) &&
        e.name !== 'opencollection.yml' &&
        e.name !== 'folder.yml',
    );
    const bruRequestFiles = ents.filter(
      (e) => e.isFile() && e.name.endsWith('.bru') && e.name !== 'collection.bru' && e.name !== 'folder.bru',
    );
    const candidateFiles =
      col.kind === 'opencollection' && ymlRequestFiles.length > 0 ? ymlRequestFiles : [...ymlRequestFiles, ...bruRequestFiles];

    let addedHere = 0;
    for (const ent of candidateFiles) {
      if (count >= maxScanFiles) break;
      const full = join(absDir, ent.name);
      try {
        const raw = readFileSync(full, 'utf-8');
        const isYml = ent.name.endsWith('.yml') || ent.name.endsWith('.yaml');
        const fallback = basename(ent.name, extname(ent.name));
        const req = isYml ? parseOpenCollectionRequest(raw, fallback) : parseBru(raw, fallback);
        if (!req) continue;
        const relPath = col.linkedId
          ? `@ext/${col.linkedId}/${relative(col.linkedPath, full).split(sep).join('/')}`
          : relative(root, full).split(sep).join('/');
        req.relPath = relPath;
        const entry = {
          relPath,
          group: groupPrefix || 'Requests',
          name: req.name,
          method: req.method,
          url: req.url,
          seq: req.seq,
          format: isYml ? 'yml' : 'bru',
          agentCreated: Boolean(col.agentCreated) || isAgentCreatedBru(raw),
        };
        if (!summaryOnly) entry.request = req;
        items.push(entry);
        count++;
        addedHere++;
      } catch {
        // Skip unreadable request file
      }
    }

    for (const ent of ents) {
      if (count >= maxScanFiles) break;
      if (!ent.isDirectory() || ent.name === 'environments' || SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) {
        continue;
      }
      const full = join(absDir, ent.name);
      addedHere += scanDir(full, groupPrefix ? `${groupPrefix}/${ent.name}` : ent.name, col);
    }
    return addedHere;
  }

  for (const col of colRoots) {
    const colCount = scanDir(col.absDir, col.kind === 'sidekick' ? '' : col.label, col);
    collectionMeta.push({
      id: col.linkedId || col.relDir,
      label: col.label,
      kind: col.kind,
      linked: Boolean(col.linkedId),
      path: col.linkedPath || col.absDir,
      agentCreated: col.agentCreated,
      count: colCount,
    });
  }

  items.sort((a, b) => {
    const g = a.group.localeCompare(b.group);
    if (g !== 0) return g;
    return (a.seq || 0) - (b.seq || 0) || a.name.localeCompare(b.name);
  });

  // Expose ONLY masked variable previews to UI (never leak raw .env secrets into UI state)
  const rawEnvs = loadWorkspaceEnvironments(root, { linkedCollections });
  const publicEnvs = rawEnvs.map((e) => {
    const secretSet = new Set(e.secretKeys);
    const preview = Object.keys(e.vars).map((k) => ({
      key: k,
      value: secretSet.has(k) ? '••••' : e.vars[k],
      secret: secretSet.has(k),
    }));
    return {
      id: e.id,
      name: e.name,
      collection: e.collection || '',
      source: e.source,
      varCount: preview.length,
      preview,
    };
  });

  return {
    workspace: root,
    requests: items,
    environments: publicEnvs,
    collections: collectionMeta,
    folders: [...folderSet].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).slice(0, 500),
    truncated: count >= maxScanFiles,
    hasCollections: items.length > 0 || collectionMeta.some((c) => c.linked),
  };
}

export function getWorkspaceRequest(workspaceRoot, relPath, { linkedCollections = [] } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const { absPath, relPath: normRel } = resolveRequestPath(root, relPath, linkedCollections);
  if (!/\.(?:bru|ya?ml)$/i.test(absPath) || !statSync(absPath).isFile()) {
    throw new Error('Request file not found.');
  }
  const raw = readFileSync(absPath, 'utf-8');
  const isYml = /\.ya?ml$/i.test(absPath);
  const fallback = basename(absPath, extname(absPath));
  const req = isYml ? parseOpenCollectionRequest(raw, fallback) : parseBru(raw, fallback);
  if (!req) throw new Error('File is not an HTTP/WS API request.');
  const norm = normalizeRequest({ ...req, relPath: normRel });
  if (!isYml && req[BRU_PRESERVE]?.authMode) norm.authNotice = String(req[BRU_PRESERVE].authMode).slice(0, 40);
  const col = findCollectionRootForFile(absPath, root, linkedCollections);
  if (col && norm.auth.type === 'inherit') {
    const { effectiveAuth, inheritedFrom } = resolveInheritedAuth(absPath, col.absDir, norm.auth);
    norm.effectiveAuth = effectiveAuth;
    norm.inheritedFrom = inheritedFrom;
  }
  if (col) {
    try {
      const inh = loadInheritedContext(absPath, col.absDir);
      if (inh.headers.length > 0 || inh.varSources.length > 0) {
        // Names only: values stay on the server
        norm.inherited = {
          headers: inh.headers.map((h) => ({ key: h.key, from: h.from })),
          vars: inh.varSources,
        };
      }
    } catch {
      // Inheritance info is advisory
    }
  }
  return norm;
}

export function saveRequestToWorkspace(
  workspaceRoot,
  rawReq,
  { folder = '', targetRelPath = '', markAgentCreated = false, linkedCollections = [] } = {},
) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const req = normalizeRequest(rawReq);
  const incomingKeep = rawReq?.[BRU_PRESERVE] || null;
  let absPath;
  let outRelPath;

  if (targetRelPath) {
    const resolved = resolveRequestPath(root, targetRelPath, linkedCollections, { allowMissing: true });
    absPath = resolved.absPath;
    outRelPath = resolved.relPath;
    if (!/\.(?:bru|ya?ml)$/i.test(absPath)) {
      throw new Error('Request files must use the .bru or .yml extension.');
    }
  } else {
    const folderSegs = String(folder || '')
      .split('/')
      .map((s) => sanitizeSlug(s, ''))
      .filter(Boolean);
    const fileName = `${sanitizeSlug(req.name, 'request')}.bru`;
    absPath = resolveInsideWorkspace(root, join('.sidekick', 'api', ...folderSegs, fileName), {
      allowMissing: true,
    });
    outRelPath = relative(root, absPath).split(sep).join('/');
  }

  mkdirSync(dirname(absPath), { recursive: true });
  const isYml = /\.ya?ml$/i.test(absPath);
  // Updating an existing .bru in place: carry over the blocks the editor does not model (scripts, vars, tests, ...)
  let keep = incomingKeep;
  if (!keep && targetRelPath && !isYml && existsSync(absPath)) {
    try {
      keep = parseBru(readFileSync(absPath, 'utf-8'))[BRU_PRESERVE] || null;
    } catch {
      keep = null;
    }
  }
  if (keep) req[BRU_PRESERVE] = keep;
  const body = isYml ? serializeOpenCollectionRequest(req) : serializeBru(req);
  writeFileSync(absPath, markAgentCreated ? `${AGENT_CREATED_MARKER}\n${body}` : body, 'utf-8');
  return { relPath: outRelPath, request: { ...req, relPath: outRelPath } };
}

function relPathFor(root, absPath, linkedCol) {
  return linkedCol
    ? `@ext/${linkedCol.id}/${relative(linkedCol.path, absPath).split(sep).join('/')}`
    : relative(root, absPath).split(sep).join('/');
}

/** Change only the `name:` / `seq:` lines of the meta block so the rest of the file stays byte-identical. */
function patchBruMeta(text, { name, seq, type = 'http' }) {
  const src = String(text).replace(/\r\n/g, '\n');
  const lines = src.split('\n');
  const start = lines.findIndex((l) => /^meta\s*\{\s*$/.test(l));
  let end = -1;
  if (start !== -1) {
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\}\s*$/.test(lines[i])) {
        end = i;
        break;
      }
    }
  }
  if (start === -1 || end === -1) {
    const meta = `meta {\n  name: ${name ?? 'Request'}\n  type: ${type}\n  seq: ${seq ?? 1}\n}\n\n`;
    const marker = lines[0]?.startsWith(AGENT_CREATED_MARKER) ? `${lines.shift()}\n` : '';
    return `${marker}${meta}${lines.join('\n')}`;
  }
  const setLine = (key, value) => {
    if (value === undefined) return;
    let at = -1;
    for (let i = start + 1; i < end; i++) {
      if (new RegExp(`^\\s*${key}\\s*:`).test(lines[i])) {
        at = i;
        break;
      }
    }
    if (at !== -1) {
      lines[at] = `  ${key}: ${value}`;
    } else {
      lines.splice(start + 1, 0, `  ${key}: ${value}`);
      end++;
    }
  };
  setLine('name', name);
  setLine('seq', seq);
  return lines.join('\n');
}

function cleanRequestName(name) {
  return String(name ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
}

function resolveBruRequestFile(workspaceRoot, relPath, linkedCollections, action) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const { absPath, baseRoot, linkedCol } = resolveRequestPath(root, relPath, linkedCollections);
  if (!/\.bru$/i.test(absPath) || !statSync(absPath).isFile()) {
    throw new Error(`${action} supports .bru request files.`);
  }
  return { root, absPath, baseRoot, linkedCol };
}

function bruSiblings(absPath) {
  const dir = dirname(absPath);
  const items = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith('.bru') || ent.name === 'collection.bru' || ent.name === 'folder.bru') continue;
    const full = join(dir, ent.name);
    try {
      const text = readFileSync(full, 'utf-8');
      const parsed = parseBru(text, basename(ent.name, '.bru'));
      items.push({ full, text, name: parsed.name, seq: parsed.seq, method: parsed.method });
    } catch {
      // Skip unreadable sibling
    }
  }
  items.sort((a, b) => (a.seq || 0) - (b.seq || 0) || a.name.localeCompare(b.name));
  return items;
}

export function renameWorkspaceRequest(workspaceRoot, relPath, newName, { linkedCollections = [] } = {}) {
  const { root, absPath, baseRoot, linkedCol } = resolveBruRequestFile(workspaceRoot, relPath, linkedCollections, 'Rename');
  const name = cleanRequestName(newName);
  if (!name) throw new Error('Request name is required.');
  const text = readFileSync(absPath, 'utf-8');
  const parsed = parseBru(text, basename(absPath, '.bru'));
  const targetRel = join(relative(baseRoot, dirname(absPath)), `${sanitizeSlug(name, 'request')}.bru`);
  const newAbs = resolveInsideWorkspace(baseRoot, targetRel, { allowMissing: true });
  const sameFile = newAbs.toLowerCase() === absPath.toLowerCase();
  if (!sameFile && existsSync(newAbs)) {
    throw new Error(`A request file named "${basename(newAbs)}" already exists in this folder.`);
  }
  writeFileSync(absPath, patchBruMeta(text, { name, type: parsed.method === 'WS' ? 'ws' : 'http' }), 'utf-8');
  if (newAbs !== absPath) renameSync(absPath, newAbs);
  return { relPath: relPathFor(root, newAbs, linkedCol), name };
}

export function duplicateWorkspaceRequest(workspaceRoot, relPath, { linkedCollections = [] } = {}) {
  const { root, absPath, baseRoot, linkedCol } = resolveBruRequestFile(workspaceRoot, relPath, linkedCollections, 'Duplicate');
  const text = readFileSync(absPath, 'utf-8');
  const parsed = parseBru(text, basename(absPath, '.bru'));
  const siblings = bruSiblings(absPath);
  const nextSeq = siblings.reduce((m, s) => Math.max(m, s.seq || 0), 0) + 1;
  let name = '';
  let newAbs = '';
  for (let n = 1; n < 100; n++) {
    name = cleanRequestName(`${parsed.name} Copy${n > 1 ? ` ${n}` : ''}`);
    newAbs = resolveInsideWorkspace(baseRoot, join(relative(baseRoot, dirname(absPath)), `${sanitizeSlug(name, 'request')}.bru`), {
      allowMissing: true,
    });
    if (!existsSync(newAbs)) break;
    newAbs = '';
  }
  if (!newAbs) throw new Error('Could not find a free name for the copy.');
  // A copy made by hand is no longer "agent created"
  const body = text.startsWith(AGENT_CREATED_MARKER) ? text.slice(text.indexOf('\n') + 1) : text;
  writeFileSync(newAbs, patchBruMeta(body, { name, seq: nextSeq, type: parsed.method === 'WS' ? 'ws' : 'http' }), {
    encoding: 'utf-8',
    flag: 'wx',
  });
  return { relPath: relPathFor(root, newAbs, linkedCol), name };
}

export function moveWorkspaceRequest(workspaceRoot, relPath, direction, { linkedCollections = [] } = {}) {
  if (direction !== 'up' && direction !== 'down') throw new Error('direction must be "up" or "down".');
  const { root, absPath, linkedCol } = resolveBruRequestFile(workspaceRoot, relPath, linkedCollections, 'Reorder');
  const items = bruSiblings(absPath);
  const idx = items.findIndex((it) => it.full === absPath);
  const swapWith = direction === 'up' ? idx - 1 : idx + 1;
  const outRel = relPathFor(root, absPath, linkedCol);
  if (idx === -1 || swapWith < 0 || swapWith >= items.length) return { relPath: outRel, moved: false };
  [items[idx], items[swapWith]] = [items[swapWith], items[idx]];
  items.forEach((it, i) => {
    const seq = i + 1;
    if (it.seq !== seq) writeFileSync(it.full, patchBruMeta(it.text, { seq, type: it.method === 'WS' ? 'ws' : 'http' }), 'utf-8');
  });
  return { relPath: outRel, moved: true };
}


const MAX_RUN_REQUESTS = 100;

/**
 * Run saved requests one after another (Bruno "Run folder"). Response bodies are not returned: only status, timing,
 * assertion results and the names of captured variables, so a large run stays small.
 */
export async function runWorkspaceRequests(
  workspaceRoot,
  relPaths,
  {
    envId = '',
    timeoutMs = 0,
    stopOnFail = false,
    linkedCollections = [],
    globalEnv = null,
    restrictSecretsToKnownHosts = false,
    limits = DEFAULT_API_LIMITS,
  } = {},
) {
  const list = (Array.isArray(relPaths) ? relPaths : []).map(String).filter(Boolean);
  if (list.length === 0) throw new Error('No requests to run.');
  if (list.length > MAX_RUN_REQUESTS) throw new Error(`Too many requests (max ${MAX_RUN_REQUESTS} per run).`);
  const started = Date.now();
  const results = [];
  let stopped = false;
  for (const relPath of list) {
    const entry = { relPath, name: relPath, method: '', url: '', status: 0, durationMs: 0, passed: false };
    try {
      const req = getWorkspaceRequest(workspaceRoot, relPath, { linkedCollections });
      entry.name = req.name;
      entry.method = req.method;
      entry.url = req.url;
      if (req.method === 'WS') {
        entry.skipped = true;
        entry.error = 'WebSocket request skipped';
        results.push(entry);
        continue;
      }
      const res = await executeApiRequest(req, {
        workspace: workspaceRoot,
        envId,
        timeoutMs,
        linkedCollections,
        globalEnv,
        restrictSecretsToKnownHosts,
        limits,
      });
      entry.status = res.status;
      entry.durationMs = res.durationMs;
      const checks = res.assertions || [];
      entry.assertTotal = checks.length;
      entry.assertPassed = checks.filter((c) => c.passed).length;
      entry.failures = checks
        .filter((c) => !c.passed)
        .slice(0, 10)
        .map((c) => ({ key: c.key, op: c.op, expected: c.expected, actual: c.actual, error: c.error || '' }));
      if (res.varErrors?.length) entry.varErrors = res.varErrors.slice(0, 10);
      if (res.varsSet?.length) entry.varsSet = res.varsSet.map((v) => v.key);
      if (res.scriptSkipped?.length) entry.scriptSkipped = res.scriptSkipped.length;
      entry.passed = entry.assertPassed === entry.assertTotal && !res.varErrors?.length;
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
    }
    results.push(entry);
    if (!entry.passed && !entry.skipped && stopOnFail) {
      stopped = true;
      break;
    }
  }
  const ran = results.filter((r) => !r.skipped);
  return {
    results,
    summary: {
      total: list.length,
      ran: ran.length,
      passed: ran.filter((r) => r.passed).length,
      failed: ran.filter((r) => !r.passed).length,
      skipped: results.length - ran.length,
      notRun: list.length - results.length,
      stopped,
      durationMs: Date.now() - started,
    },
  };
}

export function createWorkspaceFolder(workspaceRoot, folderPath) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const segs = String(folderPath || '')
    .split('/')
    .map((s) => sanitizeSlug(s, ''))
    .filter(Boolean);
  if (segs.length === 0) throw new Error('Enter a folder name.');
  if (segs.length > 6) throw new Error('Folder path is too deep.');
  const absDir = resolveInsideWorkspace(root, join('.sidekick', 'api', ...segs), { allowMissing: true });
  if (existsSync(absDir)) throw new Error('A folder with that name already exists.');
  mkdirSync(absDir, { recursive: true });
  return { folder: segs.join('/') };
}

export function deleteRequestFromWorkspace(workspaceRoot, relPath, { linkedCollections = [] } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  if (!relPath || !/\.(?:bru|ya?ml)$/i.test(String(relPath))) {
    throw new Error('Valid .bru or .yml request path is required.');
  }
  const { absPath } = resolveRequestPath(root, relPath, linkedCollections);
  if (!/\.(?:bru|ya?ml)$/i.test(absPath) || !statSync(absPath).isFile()) {
    throw new Error('Valid .bru or .yml request path is required.');
  }
  rmSync(absPath);
  return { deleted: relPath };
}

export function serializeBruEnv({ vars = {}, secretKeys = [] } = {}) {
  const lines = [];
  const entries = Object.entries(vars || {}).filter(([k]) => String(k || '').trim());
  lines.push('vars {');
  for (const [k, v] of entries) {
    lines.push(`  ${String(k).trim()}: ${String(v ?? '')}`);
  }
  lines.push('}');
  const secrets = (Array.isArray(secretKeys) ? secretKeys : [])
    .map((k) => String(k || '').trim())
    .filter(Boolean);
  if (secrets.length > 0) {
    lines.push('', 'vars:secret [');
    for (const s of secrets) lines.push(`  ${s}`);
    lines.push(']');
  }
  return `${lines.join('\n')}\n`;
}

function resolveEnvPath(workspaceRoot, envId, linkedCollections = []) {
  const idStr = String(envId || '');
  if (idStr.startsWith('bru:')) {
    const relPath = idStr.slice('bru:'.length);
    const absPath = resolveInsideWorkspace(workspaceRoot, relPath);
    return { absPath, idPrefix: 'bru:', baseRoot: workspaceRoot };
  }
  if (idStr.startsWith('extenv:')) {
    const rest = idStr.slice('extenv:'.length);
    const colon = rest.indexOf(':');
    if (colon <= 0) throw new Error('Invalid external environment ID.');
    const colId = rest.slice(0, colon);
    const inner = rest.slice(colon + 1);
    const col = (linkedCollections || []).find((c) => c.id === colId);
    if (!col?.path) throw new Error(`Linked collection "${colId}" not found.`);
    const absPath = resolveInsideWorkspace(col.path, inner);
    return { absPath, idPrefix: `extenv:${colId}:`, baseRoot: col.path };
  }
  throw new Error('Only .bru or .yml environment files can be edited here.');
}

export function getWorkspaceEnvironment(workspaceRoot, envId, { linkedCollections = [] } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const { absPath, idPrefix, baseRoot } = resolveEnvPath(root, envId, linkedCollections);
  if (!/\.(?:bru|ya?ml)$/i.test(absPath) || !statSync(absPath).isFile()) {
    throw new Error('Environment file not found.');
  }
  const raw = readFileSync(absPath, 'utf-8');
  const isYml = /\.ya?ml$/i.test(absPath);
  const fallback = basename(absPath, extname(absPath));
  const parsed = isYml ? parseOpenCollectionEnv(raw, fallback) : parseBruEnv(raw);
  return {
    id: `${idPrefix}${relative(baseRoot, absPath).split(sep).join('/')}`,
    name: isYml ? parsed.name || fallback : fallback,
    vars: parsed.vars,
    secretKeys: parsed.secretKeys,
  };
}

// Edit an existing env file in place, and refuse to write if the result would not read back as requested
function mergeEnvFile(absPath, { name, vars, secretKeys }) {
  const raw = readFileSync(absPath, 'utf-8');
  const isYml = /\.ya?ml$/i.test(absPath);
  const before = isYml ? parseOpenCollectionEnv(raw, name) : parseBruEnv(raw);
  const merged = isYml
    ? mergeOpenCollectionEnv(raw, { name, vars, secretKeys })
    : mergeBruEnv(raw, { vars, secretKeys }, Object.keys(before.vars));
  const after = isYml ? parseOpenCollectionEnv(merged, name) : parseBruEnv(merged);
  const same =
    Object.keys(after.vars).length === Object.keys(vars).length &&
    Object.entries(vars).every(([k, v]) => after.vars[k] === String(v ?? '').trim() || after.vars[k] === String(v ?? '')) &&
    secretKeys.every((k) => after.secretKeys.includes(k));
  if (!same) {
    throw new Error(`Could not update ${basename(absPath)} safely; edit the file directly instead.`);
  }
  return merged;
}

export function saveWorkspaceEnvironment(
  workspaceRoot,
  { id = '', name = '', vars = {}, secretKeys = [] } = {},
  { linkedCollections = [] } = {},
) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  let absPath;
  let idPrefix = 'bru:';
  let baseRoot = root;
  if (id && (String(id).startsWith('bru:') || String(id).startsWith('extenv:'))) {
    const resolved = resolveEnvPath(root, id, linkedCollections);
    absPath = resolved.absPath;
    idPrefix = resolved.idPrefix;
    baseRoot = resolved.baseRoot;
    if (!/\.(?:bru|ya?ml)$/i.test(absPath)) throw new Error('Environment files must use .bru or .yml.');
  } else {
    const slug = sanitizeSlug(name, '');
    if (!slug) throw new Error('Environment name is required.');
    const colRoots = findCollectionRoots(root, linkedCollections).filter((c) => !c.linkedId);
    const baseDir = colRoots[0]?.absDir || join(root, '.sidekick', 'api');
    absPath = resolveInsideWorkspace(root, join(relative(root, baseDir), 'environments', `${slug}.bru`), {
      allowMissing: true,
    });
  }
  mkdirSync(dirname(absPath), { recursive: true });
  const isYml = /\.ya?ml$/i.test(absPath);
  const envName = name || basename(absPath, extname(absPath));
  const content = existsSync(absPath)
    ? mergeEnvFile(absPath, { name: envName, vars, secretKeys })
    : isYml
      ? serializeOpenCollectionEnv({ name: envName, vars, secretKeys })
      : serializeBruEnv({ vars, secretKeys });
  writeFileSync(absPath, content, 'utf-8');
  const rel = relative(baseRoot, absPath).split(sep).join('/');
  return {
    id: `${idPrefix}${rel}`,
    name: envName,
    relPath: rel,
  };
}

export function deleteWorkspaceEnvironment(workspaceRoot, envId, { linkedCollections = [] } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const { absPath } = resolveEnvPath(root, envId, linkedCollections);
  if (!/\.(?:bru|ya?ml)$/i.test(absPath) || !statSync(absPath).isFile()) {
    throw new Error('Environment file not found.');
  }
  rmSync(absPath);
  return { deleted: envId };
}

export function importIntoWorkspace(workspaceRoot, { format, rawText, fileName = '', markAgentCreated = false }) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const text = String(rawText || '').trim();
  if (!text) throw new Error('Provide content to import.');

  if (format === 'curl') {
    const req = parseCurl(text);
    const saved = saveRequestToWorkspace(root, req, { markAgentCreated });
    return { imported: 1, savedRelPath: saved.relPath, request: saved.request };
  }

  if (format === 'bru') {
    const fallback = basename(fileName || 'imported-request', extname(fileName || '')) || 'Request';
    const req = parseBru(text, fallback);
    const saved = saveRequestToWorkspace(root, req, { markAgentCreated });
    return { imported: 1, savedRelPath: saved.relPath, request: saved.request };
  }

  if (format === 'opencollection') {
    const fallback = basename(fileName || 'imported-request', extname(fileName || '')) || 'Request';
    const req = parseOpenCollectionRequest(text, fallback);
    if (req) {
      const saved = saveRequestToWorkspace(root, req, { markAgentCreated });
      return { imported: 1, savedRelPath: saved.relPath, request: saved.request };
    }
    const envParsed = parseOpenCollectionEnv(text, fallback);
    if (Object.keys(envParsed.vars).length > 0) {
      const slug = sanitizeSlug(envParsed.name, 'imported-env');
      const envFile = resolveInsideWorkspace(root, join('.sidekick', 'api', 'environments', `${slug}.bru`), {
        allowMissing: true,
      });
      mkdirSync(dirname(envFile), { recursive: true });
      const envBody = serializeBruEnv({ vars: envParsed.vars, secretKeys: envParsed.secretKeys });
      writeFileSync(envFile, markAgentCreated ? `${AGENT_CREATED_MARKER}\n${envBody}` : envBody, 'utf-8');
      return { imported: 1, kind: 'environment', name: envParsed.name };
    }
    throw new Error('YAML file is not a valid OpenCollection request or environment.');
  }

  if (format === 'postman') {
    const parsed = parsePostmanCollection(text);
    if (parsed.kind === 'environment') {
      const envDir = resolveInsideWorkspace(root, join('.sidekick', 'api', 'environments'), {
        allowMissing: true,
      });
      mkdirSync(envDir, { recursive: true });
      const lines = Object.entries(parsed.vars).map(([k, v]) => `  ${k}: ${v}`);
      const blocks = [`vars {\n${lines.join('\n')}\n}`];
      if (parsed.secretKeys.length > 0) {
        blocks.push(`vars:secret [\n  ${parsed.secretKeys.join(',\n  ')}\n]`);
      }
      const envFile = resolveInsideWorkspace(
        root,
        join('.sidekick', 'api', 'environments', `${parsed.name}.bru`),
        { allowMissing: true },
      );
      const envBody = `${blocks.join('\n\n')}\n`;
      writeFileSync(envFile, markAgentCreated ? `${AGENT_CREATED_MARKER}\n${envBody}` : envBody, 'utf-8');
      return { imported: 1, kind: 'environment', name: parsed.name };
    }

    let count = 0;
    let firstRel = null;
    for (const entry of parsed.requests) {
      const folder = entry.folderParts.join('/');
      const saved = saveRequestToWorkspace(root, entry.request, { folder, markAgentCreated });
      if (!firstRel) firstRel = saved.relPath;
      count++;
    }
    return { imported: count, kind: 'collection', name: parsed.name, savedRelPath: firstRel };
  }

  throw new Error(`Unsupported import format: ${format}`);
}

export function importCollectionFolderToWorkspace(
  workspaceRoot,
  folderPath,
  { markAgentCreated = false } = {},
) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const absFolder = realpathSync(resolve(String(folderPath || '').trim()));
  if (!existsSync(absFolder) || !statSync(absFolder).isDirectory()) {
    throw new Error(`Collection directory not found: ${folderPath}`);
  }

  const tempCol = { id: 'import', path: absFolder, name: basename(absFolder), agentCreated: markAgentCreated };
  const roots = discoverRootsInDir(absFolder, absFolder, { linkedCol: tempCol });
  const rootLabel = sanitizeSlug(basename(absFolder), 'imported');
  let count = 0;
  let envCount = 0;
  let firstRel = null;

  const list = listWorkspaceCollections(root, { linkedCollections: [tempCol], summaryOnly: false });
  for (const item of list.requests) {
    if (!item.request) continue;
    const folder = item.group === 'Requests' ? rootLabel : item.group;
    const saved = saveRequestToWorkspace(root, item.request, { folder, markAgentCreated });
    if (!firstRel) firstRel = saved.relPath;
    count++;
  }

  for (const col of roots) {
    const envDir = join(col.absDir, 'environments');
    if (!existsSync(envDir) || !statSync(envDir).isDirectory()) continue;
    for (const ent of readdirSync(envDir, { withFileTypes: true })) {
      if (!ent.isFile() || (!ent.name.endsWith('.bru') && !ent.name.endsWith('.yml') && !ent.name.endsWith('.yaml'))) continue;
      const raw = readFileSync(join(envDir, ent.name), 'utf-8');
      const parsed = ent.name.endsWith('.bru')
        ? parseBruEnv(raw)
        : parseOpenCollectionEnv(raw, basename(ent.name, extname(ent.name)));
      const slug = sanitizeSlug(`${col.label}-${basename(ent.name, extname(ent.name))}`, 'env');
      const envFile = resolveInsideWorkspace(root, join('.sidekick', 'api', 'environments', `${slug}.bru`), {
        allowMissing: true,
      });
      mkdirSync(dirname(envFile), { recursive: true });
      const envBody = serializeBruEnv({ vars: parsed.vars, secretKeys: parsed.secretKeys });
      writeFileSync(envFile, markAgentCreated ? `${AGENT_CREATED_MARKER}\n${envBody}` : envBody, 'utf-8');
      envCount++;
    }
  }

  return { imported: count, environments: envCount, name: basename(absFolder), savedRelPath: firstRel };
}

// ---- Variable Interpolation & Node fetch() HTTP Runner ----

let insecureDispatcher = null;
/**
 * A dispatcher that skips certificate verification, for local / staging servers with self-signed certificates.
 * Node's built-in fetch ships undici but does not export it, so build the dispatcher from the class of the
 * global one (no extra dependency). Throws a clear error if a future Node hides it, instead of silently verifying.
 */
function getInsecureDispatcher() {
  if (insecureDispatcher) return insecureDispatcher;
  // Node 26 registers undici's constructable Agent under .2 and wraps .1 in Dispatcher1Wrapper
  const globalAgent =
    globalThis[Symbol.for('undici.globalDispatcher.2')] ||
    globalThis[Symbol.for('undici.globalDispatcher.1')];
  const Agent = globalAgent?.constructor;
  if (typeof Agent !== 'function') {
    throw new Error('Turning off TLS verification is not supported by this Node version. Turn it back on in Settings → API Client.');
  }
  insecureDispatcher = new Agent({ connect: { rejectUnauthorized: false } });
  return insecureDispatcher;
}
export function interpolateVars(str, vars) {
  if (!str || !vars) return String(str ?? '');
  return String(str).replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  );
}

function hostOfUrl(str) {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(str) ? str : `http://${str}`);
    return u.hostname.toLowerCase();
  } catch {
    return '';
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Hosts this workspace already talks to: hosts of its saved .bru requests and URL-valued variables.
 * Model-initiated requests may only carry secret variables to these hosts (or loopback).
 */
export function workspaceTrustedHosts(workspaceRoot, vars = {}, { linkedCollections = [] } = {}) {
  const hosts = new Set(LOOPBACK_HOSTS);
  for (const value of Object.values(vars)) {
    const v = String(value ?? '').trim();
    if (/^https?:\/\//i.test(v) || /^wss?:\/\//i.test(v)) {
      const h = hostOfUrl(v);
      if (h) hosts.add(h);
    }
  }
  try {
    for (const item of listWorkspaceCollections(workspaceRoot, { linkedCollections, summaryOnly: true }).requests) {
      if (item.agentCreated) continue;
      const h = hostOfUrl(interpolateVars(item.url || '', vars).trim());
      if (h) hosts.add(h);
    }
  } catch {
    // No collections: only variable-derived hosts are trusted
  }
  return hosts;
}

function redactSecretValues(text, secretValues) {
  let out = String(text ?? '');
  for (const val of secretValues) {
    if (!val) continue;
    out = out.split(val).join('••••');
    const enc = encodeURIComponent(val);
    if (enc && enc !== val) out = out.split(enc).join('••••');
  }
  return out;
}

function requestTemplateText(req) {
  return [
    req.url,
    ...req.params.flatMap((p) => [p.key, p.value]),
    ...req.headers.flatMap((h) => [h.key, h.value]),
    req.auth?.token,
    req.auth?.username,
    req.auth?.password,
    req.auth?.key,
    req.auth?.value,
    req.body?.raw,
    ...(req.body?.form || []).flatMap((f) => [f.key, f.value]),
    ...(req.vars?.pre || []).filter((v) => v?.enabled !== false).map((v) => v.value),
  ]
    .filter((x) => typeof x === 'string')
    .join('\n');
}

function referencedVarKeys(text) {
  const keys = new Set();
  for (const m of String(text).matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)) keys.add(m[1]);
  return keys;
}

// ---- Runtime variables (vars:post-response), per workspace, memory only ----
const runtimeVarStore = new Map();

function runtimeKey(workspace) {
  if (!workspace) return '';
  try {
    return resolveWorkspaceRoot(workspace);
  } catch {
    return String(workspace);
  }
}

function runtimeStoreFor(workspace) {
  const key = runtimeKey(workspace);
  let store = runtimeVarStore.get(key);
  if (!store) {
    store = new Map();
    runtimeVarStore.set(key, store);
  }
  return store;
}

function getRuntimeVars(workspace) {
  return runtimeVarStore.get(runtimeKey(workspace)) || new Map();
}

/** Masked view for the UI: names plus a short value (hidden when the name looks like a secret). */
export function listRuntimeVars(workspace) {
  return [...getRuntimeVars(workspace)].map(([key, value]) => ({
    key,
    value: maskRuntimeValue(key, value),
    secret: isSensitiveVarKey(key),
  }));
}

export function clearRuntimeVars(workspace) {
  runtimeVarStore.delete(runtimeKey(workspace));
  return { cleared: true };
}

// ---- Collection / folder level headers and variables ----
function readLevelMeta(dir) {
  const level = { name: '', headers: [], vars: {} };
  let found = false;
  for (const file of ['folder.yml', 'opencollection.yml']) {
    const full = join(dir, file);
    if (!existsSync(full)) continue;
    try {
      const meta = parseOpenCollectionMeta(readFileSync(full, 'utf-8'));
      found = true;
      if (meta.name && !level.name) level.name = meta.name;
      level.headers.push(...(meta.headers || []));
    } catch {
      // Ignore malformed folder/collection meta
    }
  }
  for (const file of ['folder.bru', 'collection.bru']) {
    const full = join(dir, file);
    if (!existsSync(full)) continue;
    try {
      const parsed = parseBru(readFileSync(full, 'utf-8'));
      found = true;
      if (parsed.name && parsed.name !== 'Untitled Request' && !level.name) level.name = parsed.name;
      level.headers.push(...parsed.headers);
      for (const v of parsed.vars.pre) {
        if (v.enabled && isSafeVarKey(v.key.trim())) level.vars[v.key.trim()] = v.value;
      }
    } catch {
      // Ignore malformed folder/collection bru
    }
  }
  if (!found) return null;
  if (!level.name) level.name = basename(dir);
  return level;
}

/**
 * Headers and vars:pre-request that a request inherits from its folders and collection.
 * Inner levels win over outer ones; request-level values are applied by the caller.
 */
function loadInheritedContext(fileAbsPath, colAbsDir) {
  const levels = [];
  let cur = dirname(resolve(fileAbsPath));
  const stop = resolve(colAbsDir);
  while (true) {
    const isCollection = cur === stop;
    const meta = readLevelMeta(cur);
    if (meta) levels.push({ ...meta, isCollection });
    if (isCollection || dirname(cur) === cur) break;
    cur = dirname(cur);
  }
  levels.reverse();
  const headerMap = new Map();
  const collectionVars = {};
  const folderVars = {};
  const varSources = [];
  for (const lvl of levels) {
    for (const h of lvl.headers) {
      const key = String(h.key || '').trim();
      if (!h.enabled || !key) continue;
      headerMap.set(key.toLowerCase(), { key, value: h.value, enabled: true, from: lvl.name });
    }
    const target = lvl.isCollection ? collectionVars : folderVars;
    for (const [k, v] of Object.entries(lvl.vars)) {
      target[k] = v;
      varSources.push({ key: k, from: lvl.name });
    }
  }
  return { headers: [...headerMap.values()], collectionVars, folderVars, varSources };
}

const NO_INHERITED = { headers: [], collectionVars: {}, folderVars: {}, varSources: [] };

function mergeInheritedHeaders(inherited, own) {
  const ownKeys = new Set(own.filter((h) => h.enabled && h.key.trim()).map((h) => h.key.trim().toLowerCase()));
  const kept = inherited
    .filter((h) => !ownKeys.has(h.key.toLowerCase()))
    .map((h) => ({ key: h.key, value: h.value, enabled: true }));
  return [...kept, ...own];
}

/**
 * Precedence, low to high: global < collection vars < environment < folder vars < request vars < runtime vars.
 * Values defined in files may reference earlier layers ({{host}}/api).
 * When `secretSet` is passed, any variable whose value interpolates a secret key is tainted as secret too.
 */
function applyVarLayers(baseVars, envOnlyVars, inherited, requestPre, runtime, secretSet = null) {
  const out = { ...baseVars };
  const assign = (k, rawVal) => {
    const val = String(rawVal ?? '');
    if (secretSet) {
      for (const ref of referencedVarKeys(val)) {
        if (secretSet.has(ref)) {
          secretSet.add(k);
          break;
        }
      }
    }
    out[k] = interpolateVars(val, out);
  };
  for (const [k, v] of Object.entries(inherited.collectionVars)) {
    if (!Object.prototype.hasOwnProperty.call(envOnlyVars, k)) assign(k, v);
  }
  for (const [k, v] of Object.entries(inherited.folderVars)) assign(k, v);
  for (const row of requestPre || []) {
    const k = row.key.trim();
    if (row.enabled && isSafeVarKey(k)) assign(k, row.value);
  }
  for (const [k, v] of runtime) if (isSafeVarKey(k)) out[k] = v;
  return out;
}

/** vars:post-response and assert, evaluated against the response. Empty object when the request has neither. */
function runResponseChecks(req, result, vars, workspace) {
  const post = (req.vars?.post || []).filter((r) => r.enabled && r.key.trim());
  const asserts = req.assertions || [];
  if (post.length === 0 && asserts.length === 0) return {};
  const ctx = buildResContext(result);
  const out = {};
  let live = vars;
  if (post.length > 0) {
    const { set, errors } = extractPostVars(post, ctx, (s) => interpolateVars(s, vars));
    const store = runtimeStoreFor(workspace);
    const accepted = [];
    for (const item of set) {
      if (!store.has(item.key) && store.size >= MAX_RUNTIME_VARS) {
        errors.push({ key: item.key, error: `Too many runtime variables (max ${MAX_RUNTIME_VARS})` });
        continue;
      }
      store.set(item.key, item.value);
      accepted.push(item);
    }
    live = { ...vars };
    for (const item of accepted) live[item.key] = item.value;
    out.varsSet = accepted.map((item) => ({ key: item.key, value: maskRuntimeValue(item.key, item.value) }));
    if (errors.length > 0) out.varErrors = errors;
  }
  const results = runAssertions(asserts, ctx, (s) => interpolateVars(s, live));
  if (results.length > 0) out.assertions = results;
  return out;
}


// Scripts in a saved .bru file are never executed. Lines that match a known pattern (bru.setVar, expect(res...))
// are turned into the same variable / assertion rows the Vars and Assert tabs use; the rest are reported as skipped.
function loadScriptChecks(workspace, relPath, linkedCollections) {
  try {
    if (!workspace || !relPath || !/\.bru$/i.test(String(relPath))) return null;
    const root = resolveWorkspaceRoot(workspace);
    const { absPath } = resolveRequestPath(root, relPath, linkedCollections);
    const st = statSync(absPath);
    if (!st.isFile() || st.size > 512 * 1024) return null;
    const blocks = extractBruBlocks(readFileSync(absPath, 'utf-8'));
    const textOf = (name) => blocks.filter((b) => b.name === name).map((b) => b.lines.join('\n')).join('\n');
    const pre = interpretScript(textOf('script:pre-request'), 'pre');
    const post = interpretScript(textOf('script:post-response'), 'post');
    const tests = interpretScript(textOf('tests'), 'post');
    const out = {
      pre: pre.pre,
      post: [...post.post, ...tests.post],
      assertions: [...post.assertions, ...tests.assertions],
      skipped: [...pre.skipped, ...post.skipped, ...tests.skipped],
    };
    return out.pre.length + out.post.length + out.assertions.length + out.skipped.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function withScriptChecks(rawReq, checks) {
  const addRows = (existing, extra) => {
    const rows = Array.isArray(existing) ? [...existing] : [];
    for (const r of extra) {
      if (!rows.some((x) => x && String(x.key) === r.key && String(x.value) === r.value)) rows.push(r);
    }
    return rows;
  };
  return {
    ...rawReq,
    vars: { pre: addRows(rawReq?.vars?.pre, checks.pre), post: addRows(rawReq?.vars?.post, checks.post) },
    assertions: addRows(rawReq?.assertions, checks.assertions),
  };
}

function resolveRequestConnection(
  rawReq,
  {
    workspace = '',
    envId = '',
    allowWs = false,
    restrictSecretsToKnownHosts = false,
    linkedCollections = [],
    globalEnv = null,
  } = {},
) {
  const req = normalizeRequest(rawReq);
  let inherited = NO_INHERITED;
  if (workspace && req.relPath) {
    try {
      const root = resolveWorkspaceRoot(workspace);
      const { absPath } = resolveRequestPath(root, req.relPath, linkedCollections);
      const col = findCollectionRootForFile(absPath, root, linkedCollections);
      if (col) {
        if (req.auth.type === 'inherit') {
          req.auth = resolveInheritedAuth(absPath, col.absDir, req.auth).effectiveAuth;
        }
        inherited = loadInheritedContext(absPath, col.absDir);
        req.headers = mergeInheritedHeaders(inherited.headers, req.headers);
      }
    } catch {
      // Leave auth and headers as-is if relPath cannot be resolved
    }
  }

  // Global variables are the lowest layer; the project environment overrides them
  const globalVars = globalEnv?.vars || {};
  const globalSecrets = globalEnv?.secretKeys || [];
  let vars = { ...globalVars };
  let trustedVars = { ...globalVars };
  let secretKeys = [...globalSecrets];
  let projectVars = {};
  if (workspace) {
    try {
      const envs = loadWorkspaceEnvironments(workspace, { linkedCollections });
      const selected = envId ? envs.find((e) => e.id === envId) : envs.find((e) => e.id === 'dotenv');
      if (selected) {
        projectVars = selected.vars;
        vars = { ...globalVars, ...selected.vars };
        trustedVars = { ...globalVars, ...(selected.trustedVars || selected.vars) };
        secretKeys = [...new Set([...globalSecrets, ...(selected.secretKeys || [])])];
      }
    } catch {
      // Continue without env vars if workspace invalid
    }
  }

  // Collection / folder / request variables and values captured from earlier responses
  const runtime = getRuntimeVars(workspace);

  // Global secrets span every project, so agent requests never get them: a repo's own files could
  // otherwise name any host as trusted. Check and strip them BEFORE applyVarLayers so vars.pre /
  // folder vars cannot copy a global secret into a new variable name.
  if (restrictSecretsToKnownHosts) {
    const globalOnly = globalSecrets.filter((k) => !Object.prototype.hasOwnProperty.call(projectVars, k));
    const allRefText = [
      requestTemplateText(req),
      ...Object.values(inherited.collectionVars || {}),
      ...Object.values(inherited.folderVars || {}),
    ]
      .filter((x) => typeof x === 'string')
      .join('\n');
    const used = referencedVarKeys(allRefText);
    const blocked = globalOnly.filter((k) => used.has(k));
    if (blocked.length > 0) {
      throw new Error(
        `Refusing to use global secret variable(s) ${blocked.map((k) => `{{${k}}}`).join(', ')} in an agent request. ` +
          'Open the request in the Sidekick API Client to send it yourself.',
      );
    }
    for (const k of globalOnly) delete vars[k];
  }

  // Captured values often are tokens: agent requests treat them as secrets. Taint derived vars too.
  const secretSet = new Set([...secretKeys, ...runtime.keys()]);
  vars = applyVarLayers(vars, projectVars, inherited, req.vars?.pre, runtime, secretSet);
  secretKeys = [...secretSet];

  const usedSecrets = [...referencedVarKeys(requestTemplateText(req))].filter(
    (k) => secretKeys.includes(k) && Object.prototype.hasOwnProperty.call(vars, k),
  );
  const secretValues = restrictSecretsToKnownHosts
    ? [...new Set(usedSecrets.map((k) => String(vars[k] ?? '')).filter(Boolean))].sort((a, b) => b.length - a.length)
    : [];

  let hostTrusted = !restrictSecretsToKnownHosts;
  if (restrictSecretsToKnownHosts && secretKeys.length > 0) {
    const targetHost = hostOfUrl(interpolateVars(req.url, vars).trim());
    const trusted = workspaceTrustedHosts(workspace, trustedVars, { linkedCollections });
    hostTrusted = Boolean(targetHost && trusted.has(targetHost));
    if (usedSecrets.length > 0 && !hostTrusted) {
      throw new Error(
        `Refusing to send secret variable(s) ${usedSecrets.map((k) => `{{${k}}}`).join(', ')} to ` +
          `"${targetHost || req.url}": agent requests may only send secrets to hosts already used by this ` +
          `workspace's .bru requests or environment URLs (${[...trusted].filter((h) => !LOOPBACK_HOSTS.has(h)).join(', ') || 'none'}). ` +
          'Open the request in the Sidekick API Client to send it yourself.',
      );
    }
  }

  const resolvedUrlStr = substitutePathParams(interpolateVars(req.url, vars).trim(), req.params, vars);
  if (!resolvedUrlStr) throw new Error('Request URL is required.');

  const hasScheme =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(resolvedUrlStr) ||
    /^(file|ftp|data|javascript|ws|wss|mailto):/i.test(resolvedUrlStr);
  const defaultPrefix = allowWs ? 'ws://' : 'http://';
  let urlObj;
  try {
    urlObj = new URL(hasScheme ? resolvedUrlStr : `${defaultPrefix}${resolvedUrlStr}`);
  } catch {
    throw new Error(`Invalid URL: ${restrictSecretsToKnownHosts ? req.url : resolvedUrlStr}`);
  }
  const allowed = allowWs ? ['ws:', 'wss:'] : ['http:', 'https:'];
  if (!allowed.includes(urlObj.protocol)) {
    throw new Error(
      `Unsupported protocol "${urlObj.protocol}". Only ${allowWs ? 'ws and wss' : 'http and https'} are allowed.`,
    );
  }

  for (const p of req.params) {
    if (!p.enabled || p.in === 'path' || !p.key.trim()) continue;
    urlObj.searchParams.append(interpolateVars(p.key.trim(), vars), interpolateVars(p.value, vars));
  }

  const headers = new Headers();
  for (const h of req.headers) {
    if (!h.enabled || !h.key.trim()) continue;
    headers.set(interpolateVars(h.key.trim(), vars), interpolateVars(h.value, vars));
  }

  if (req.auth.type === 'bearer' && req.auth.token) {
    headers.set('Authorization', `Bearer ${interpolateVars(req.auth.token, vars)}`);
  } else if (req.auth.type === 'basic') {
    const u = interpolateVars(req.auth.username, vars);
    const p = interpolateVars(req.auth.password, vars);
    headers.set('Authorization', `Basic ${Buffer.from(`${u}:${p}`, 'utf-8').toString('base64')}`);
  } else if (req.auth.type === 'apikey' && req.auth.key.trim()) {
    const k = interpolateVars(req.auth.key.trim(), vars);
    const v = interpolateVars(req.auth.value, vars);
    if (req.auth.in === 'query') urlObj.searchParams.append(k, v);
    else headers.set(k, v);
  }

  return { req, vars, urlObj, headers, secretValues, secretKeys, hostTrusted };
}

export async function executeApiRequest(
  rawReq,
  {
    workspace = '',
    envId = '',
    timeoutMs = 0, // 0 = use the Settings default (limits.timeoutMs)
    restrictSecretsToKnownHosts = false,
    linkedCollections = [],
    globalEnv = null,
    limits = DEFAULT_API_LIMITS, // user-configurable caps, see api_limits.mjs
  } = {},
) {
  if (String(rawReq?.method || '').toUpperCase() === 'WS') {
    throw new Error('WebSocket requests use Connect instead of HTTP Send.');
  }
  const scriptChecks = loadScriptChecks(workspace, rawReq?.relPath, linkedCollections);
  if (scriptChecks) rawReq = withScriptChecks(rawReq, scriptChecks);
  const { req, vars, urlObj, headers, secretValues } = resolveRequestConnection(rawReq, {
    workspace,
    envId,
    allowWs: false,
    restrictSecretsToKnownHosts,
    linkedCollections,
    globalEnv,
  });

  let body;
  const allowsBody = req.method !== 'GET' && req.method !== 'HEAD';
  if (allowsBody && req.body.mode === 'json' && req.body.raw.length > 0) {
    if (!headers.has('content-type')) headers.set('Content-Type', 'application/json');
    body = interpolateVars(req.body.raw, vars);
  } else if (allowsBody && req.body.mode === 'text' && req.body.raw.length > 0) {
    if (!headers.has('content-type')) headers.set('Content-Type', 'text/plain; charset=utf-8');
    body = interpolateVars(req.body.raw, vars);
  } else if (allowsBody && req.body.mode === 'form') {
    const formParams = new URLSearchParams();
    for (const f of req.body.form) {
      if (!f.enabled || !f.key.trim()) continue;
      formParams.append(interpolateVars(f.key.trim(), vars), interpolateVars(f.value, vars));
    }
    if (!headers.has('content-type')) {
      headers.set('Content-Type', 'application/x-www-form-urlencoded');
    }
    body = formParams.toString();
  } else if (allowsBody && req.body.mode === 'multipart') {
    const fd = new FormData();
    const wsRoot = workspace ? resolveWorkspaceRoot(workspace) : null;
    for (const f of req.body.form) {
      if (!f.enabled || !f.key.trim()) continue;
      const k = interpolateVars(f.key.trim(), vars);
      if (f.type === 'file') {
        if (f.fileBase64) {
          const buf = Buffer.from(f.fileBase64, 'base64');
          if (buf.byteLength > limits.inlineUploadBytes) {
            throw new Error(
              `Uploaded file "${f.fileName || k}" exceeds the ${formatLimitMb(limits.inlineUploadBytes)} MB inline limit (Settings → API Client).`,
            );
          }
          const blob = new Blob([buf], { type: f.mimeType || 'application/octet-stream' });
          fd.append(k, blob, f.fileName || basename(f.value || 'upload.bin'));
        } else {
          const rawPath = interpolateVars(f.value, vars).trim();
          if (!rawPath) throw new Error(`File path is required for multipart field "${k}".`);
          if (!wsRoot) throw new Error('Workspace path is required to attach workspace files.');
          const absFile = resolveInsideWorkspace(wsRoot, rawPath);
          if (restrictSecretsToKnownHosts && SENSITIVE_UPLOAD_RE.test(relative(wsRoot, absFile))) {
            throw new Error(`Refusing to upload sensitive file "${rawPath}" from agent request.`);
          }
          const st = statSync(absFile);
          if (!st.isFile()) throw new Error(`Multipart attachment is not a file: ${rawPath}`);
          if (st.size > limits.pathUploadBytes) {
            throw new Error(
              `Multipart file "${rawPath}" exceeds the ${formatLimitMb(limits.pathUploadBytes)} MB limit (Settings → API Client).`,
            );
          }
          const blob = new Blob([readFileSync(absFile)]);
          fd.append(k, blob, basename(absFile));
        }
      } else {
        fd.append(k, interpolateVars(f.value, vars));
      }
    }
    if ((headers.get('content-type') || '').toLowerCase().includes('multipart/form-data')) {
      headers.delete('content-type'); // Let fetch attach the generated boundary
    }
    body = fd;
  }

  // Settings → API Client → Verify TLS Certificates. Only for requests the user sends; agent requests always verify.
  const dispatcher = !limits.verifyTls && !restrictSecretsToKnownHosts ? getInsecureDispatcher() : undefined;

  const safeTimeout = Math.max(1000, Math.min(limits.maxTimeoutMs, Number(timeoutMs) || limits.timeoutMs));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), safeTimeout);
  const started = performance.now();

  try {
    const res = await fetch(urlObj.toString(), {
      method: req.method,
      headers,
      body,
      // Agent requests never follow redirects, so a trusted host cannot bounce secrets onward
      redirect: restrictSecretsToKnownHosts || !limits.followRedirects ? 'manual' : 'follow',
      signal: controller.signal,
      ...(dispatcher ? { dispatcher } : {}),
    });

    const respHeaders = [];
    res.headers.forEach((value, key) => respHeaders.push({ key, value }));
    const contentType = res.headers.get('content-type') || '';

    // Stream response up to MAX_RESPONSE_PREVIEW_BYTES to stay well below MCP 1 MiB IPC limit
    const previewChunks = [];
    let previewBytes = 0;
    let totalBytes = 0;
    let truncated = false;

    if (res.body) {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (previewBytes < limits.responsePreviewBytes) {
            const remain = limits.responsePreviewBytes - previewBytes;
            if (value.byteLength <= remain) {
              previewChunks.push(value);
              previewBytes += value.byteLength;
            } else {
              previewChunks.push(value.subarray(0, remain));
              previewBytes += remain;
              truncated = true;
            }
          } else {
            truncated = true;
            // Stop draining huge bodies beyond 4 MB
            if (totalBytes > 4 * 1024 * 1024) {
              await reader.cancel().catch(() => {});
              break;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    }

    const durationMs = Math.round(performance.now() - started);
    const buf = Buffer.concat(previewChunks);
    const isBinary =
      /^(image|audio|video|font)\//i.test(contentType) ||
      contentType.includes('octet-stream') ||
      contentType.includes('pdf') ||
      contentType.includes('zip') ||
      buf.subarray(0, 512).includes(0);

    let bodyText = '';
    let isJson = false;
    let parsedJson;
    if (!isBinary) {
      bodyText = buf.toString('utf-8');
      if (
        !truncated &&
        (contentType.includes('json') ||
          bodyText.trimStart().startsWith('{') ||
          bodyText.trimStart().startsWith('['))
      ) {
        try {
          parsedJson = JSON.parse(bodyText);
          isJson = true;
        } catch {
          // Leave isJson false when body isn't valid JSON
        }
      }
    }

    const rawFinalUrl = res.url || urlObj.toString();
    const result = {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText || '',
      finalUrl: secretValues.length ? redactSecretValues(rawFinalUrl, secretValues) : rawFinalUrl,
      durationMs,
      sizeBytes: totalBytes,
      truncated,
      isBinary,
      isJson,
      contentType,
      headers: respHeaders,
      bodyText,
    };
    const scriptNote = scriptChecks?.skipped?.length ? { scriptSkipped: scriptChecks.skipped.slice(0, 20) } : {};
    return { ...result, ...runResponseChecks(req, { ...result, parsedJson }, vars, workspace), ...scriptNote };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(safeTimeout / 1000)}s.`);
    }
    const cause = err?.cause?.code ? ` (${err.cause.code})` : '';
    throw new Error(`Request failed${cause}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

// ---- WebSocket Proxy / Client Manager (reuses installed `ws`) ----
let wsClientModulePromise = null;
async function loadWsClient() {
  if (!wsClientModulePromise) wsClientModulePromise = import('ws');
  return wsClientModulePromise;
}

function tryDetectJson(text) {
  const t = text.trimStart();
  if (!t.startsWith('{') && !t.startsWith('[')) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

export class WsClientManager {
  constructor() {
    this.sessions = new Map();
  }

  _evictIfFull() {
    if (this.sessions.size < MAX_WS_SESSIONS) return;
    for (const [id, s] of this.sessions) {
      if (s.status === 'closed') {
        this.sessions.delete(id);
        if (this.sessions.size < MAX_WS_SESSIONS) return;
      }
    }
    throw new Error(`Maximum concurrent WebSocket sessions (${MAX_WS_SESSIONS}) reached.`);
  }

  _pushEvent(session, dir, kind, fields = {}) {
    const event = {
      seq: ++session.seq,
      ts: Date.now(),
      dir,
      kind,
      ...fields,
    };
    session.events.push(event);
    if (session.events.length > MAX_WS_EVENTS) {
      session.events.splice(0, session.events.length - MAX_WS_EVENTS);
    }
    const wire = JSON.stringify({ type: 'event', status: session.status, event });
    for (const client of session.clients) {
      if (client.readyState === 1) {
        try {
          client.send(wire);
        } catch {
          // Ignore broken bridge socket
        }
      }
    }
    return event;
  }

  async connect(
    rawReq,
    {
      workspace = '',
      envId = '',
      rejectUnauthorized = true,
      restrictSecretsToKnownHosts = false,
      linkedCollections = [],
      globalEnv = null,
    } = {},
  ) {
    this._evictIfFull();
    const { req, vars, urlObj, headers, secretKeys, hostTrusted } = resolveRequestConnection(rawReq, {
      workspace,
      envId,
      allowWs: true,
      restrictSecretsToKnownHosts,
      linkedCollections,
      globalEnv,
    });
    const { default: WebSocket } = await loadWsClient();
    const headerObj = Object.fromEntries(headers.entries());
    const id = randomUUID();
    const displayUrl = req.url || `${urlObj.origin}${urlObj.pathname}`;
    const session = {
      id,
      url: urlObj.toString(),
      displayUrl,
      vars,
      secretKeys,
      hostTrusted,
      restrictSecretsToKnownHosts,
      status: 'connecting',
      seq: 0,
      events: [],
      clients: new Set(),
      upstream: null,
      handshakeStatus: null,
    };
    this.sessions.set(id, session);

    const upstream = new WebSocket(session.url, {
      headers: headerObj,
      handshakeTimeout: 15000,
      rejectUnauthorized: rejectUnauthorized !== false,
    });
    session.upstream = upstream;

    upstream.on('upgrade', (res) => {
      session.handshakeStatus = res?.statusCode || 101;
    });

    upstream.on('open', () => {
      session.status = 'open';
      this._pushEvent(session, 'sys', 'open', {
        data: `Connected to ${session.displayUrl}`,
        statusCode: session.handshakeStatus || 101,
      });
    });

    upstream.on('message', (raw, isBinary) => {
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      const bytes = buf.byteLength;
      const truncated = bytes > MAX_RESPONSE_PREVIEW_BYTES;
      const slice = truncated ? buf.subarray(0, MAX_RESPONSE_PREVIEW_BYTES) : buf;
      if (isBinary) {
        this._pushEvent(session, 'in', 'binary', {
          data: `[binary ${bytes} B] ${slice.subarray(0, 64).toString('hex')}`,
          bytes,
          truncated,
          isJson: false,
        });
      } else {
        const text = slice.toString('utf-8');
        this._pushEvent(session, 'in', 'text', {
          data: text,
          bytes,
          truncated,
          isJson: !truncated && tryDetectJson(text),
        });
      }
    });

    upstream.on('error', (err) => {
      this._pushEvent(session, 'sys', 'error', {
        data: err?.message || String(err),
      });
    });

    upstream.on('close', (code, reasonBuf) => {
      const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf-8') : String(reasonBuf || '');
      session.status = 'closed';
      session.upstream = null;
      this._pushEvent(session, 'sys', 'close', {
        code: Number(code) || 1000,
        reason,
        data: `Closed (${code || 1000}${reason ? `: ${reason}` : ''})`,
      });
    });

    return {
      sessionId: session.id,
      status: session.status,
      url: session.displayUrl,
      events: [...session.events],
      cursor: session.seq,
    };
  }

  send(sessionId, payload) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('WebSocket session not found.');
    if (!session.upstream || session.upstream.readyState !== 1) {
      throw new Error('WebSocket is not connected.');
    }
    const raw = String(payload ?? '');
    if (session.restrictSecretsToKnownHosts && !session.hostTrusted && session.secretKeys?.length) {
      const used = [...referencedVarKeys(raw)].filter((k) => session.secretKeys.includes(k));
      if (used.length > 0) {
        throw new Error(
          `Refusing to send secret variable(s) ${used.map((k) => `{{${k}}}`).join(', ')} to an untrusted WebSocket host.`,
        );
      }
    }
    const text = interpolateVars(raw, session.vars);
    session.upstream.send(text);
    const logged = session.restrictSecretsToKnownHosts ? raw : text;
    const event = this._pushEvent(session, 'out', 'text', {
      data: logged,
      bytes: Buffer.byteLength(text, 'utf-8'),
      truncated: false,
      isJson: tryDetectJson(text),
    });
    return { ok: true, event };
  }

  poll(sessionId, since = 0) {
    const session = this.sessions.get(sessionId);
    if (!session) return { sessionId, status: 'closed', events: [], cursor: since };
    const events = session.events.filter((e) => e.seq > since);
    return { sessionId, status: session.status, events, cursor: session.seq };
  }

  attachBridgeClient(sessionId, clientWs, since = 0) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      try {
        clientWs.close(4004, 'Session not found');
      } catch {
        // Ignore
      }
      return;
    }
    session.clients.add(clientWs);
    try {
      clientWs.send(
        JSON.stringify({
          type: 'snapshot',
          status: session.status,
          events: session.events.filter((e) => e.seq > since),
          cursor: session.seq,
        }),
      );
    } catch {
      // Ignore immediate close
    }
    const detach = () => session.clients.delete(clientWs);
    clientWs.on('close', detach);
    clientWs.on('error', detach);
  }

  disconnect(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return { closed: false, sessionId };
    if (session.upstream) {
      try {
        if (session.upstream.readyState === 1) session.upstream.close(1000, 'Client disconnect');
        else session.upstream.terminate();
      } catch {
        // Ignore already closed
      }
      session.upstream = null;
    }
    session.status = 'closed';
    for (const c of session.clients) {
      try {
        c.close(1000);
      } catch {
        // Ignore
      }
    }
    session.clients.clear();
    this.sessions.delete(sessionId);
    return { closed: true, sessionId };
  }

  disposeAll() {
    for (const id of [...this.sessions.keys()]) {
      this.disconnect(id);
    }
  }
}

export class ApiHistoryStore {
  constructor(dataDir, { maxPerWorkspace = 30 } = {}) {
    this.filePath = join(dataDir, 'api_history.json');
    this.maxPerWorkspace = maxPerWorkspace;
    this._cache = null;
  }

  _load() {
    if (this._cache) return this._cache;
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
        if (parsed && typeof parsed.byWorkspace === 'object' && parsed.byWorkspace) {
          this._cache = parsed.byWorkspace;
          return this._cache;
        }
      }
    } catch {
      // Ignore corrupt cache
    }
    this._cache = {};
    return this._cache;
  }

  _save() {
    writeJsonAtomic(this.filePath, { version: 1, byWorkspace: this._load() }, { mode: 0o600, dirMode: 0o700 });
  }

  _key(ws) {
    return ws ? resolve(String(ws)) : '__global__';
  }

  list(workspace = '') {
    const all = this._load();
    return { history: [...(all[this._key(workspace)] || [])] };
  }

  add(workspace = '', entry = {}) {
    const all = this._load();
    const key = this._key(workspace);
    const req = normalizeRequest(entry.request || {});
    if (Array.isArray(req.body?.form)) {
      req.body.form = req.body.form.map(({ fileBase64: _b, mimeType: _m, ...rest }) => rest);
    }
    const rec = {
      id: randomUUID(),
      at: Date.now(),
      name: String(entry.name || req.name || req.url || 'Request'),
      method: String(entry.method || req.method || 'GET'),
      url: String(entry.url || req.url || ''),
      status: entry.status ?? null,
      durationMs: Number(entry.durationMs) || 0,
      request: req,
    };
    const prev = Array.isArray(all[key]) ? all[key] : [];
    all[key] = [rec, ...prev].slice(0, this.maxPerWorkspace);
    this._save();
    return { history: [...all[key]] };
  }

  clear(workspace = '') {
    const all = this._load();
    delete all[this._key(workspace)];
    this._save();
    return { history: [] };
  }
}

export class ApiCollectionStore {
  constructor(dataDir) {
    this.filePath = join(dataDir, 'api_collections.json');
    this._cache = null;
  }

  _load() {
    if (this._cache) return this._cache;
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
        if (parsed && typeof parsed.byWorkspace === 'object' && parsed.byWorkspace) {
          this._cache = parsed.byWorkspace;
          return this._cache;
        }
      }
    } catch {
      // Ignore corrupt cache
    }
    this._cache = {};
    return this._cache;
  }

  _save() {
    writeJsonAtomic(this.filePath, { version: 1, byWorkspace: this._load() }, { mode: 0o600, dirMode: 0o700 });
  }

  _key(ws) {
    return ws ? resolve(String(ws)) : '__global__';
  }

  list(workspace = '') {
    const all = this._load();
    return [...(all[this._key(workspace)] || [])];
  }

  add(workspace = '', folderPath, { name = '', agentCreated = false } = {}) {
    const rawPath = String(folderPath || '').trim();
    if (!rawPath) throw new Error('Folder path is required.');
    const absPath = realpathSync(resolve(rawPath));
    if (!existsSync(absPath) || !statSync(absPath).isDirectory()) {
      throw new Error(`Directory not found: ${rawPath}`);
    }
    const all = this._load();
    const key = this._key(workspace);
    const prev = Array.isArray(all[key]) ? all[key] : [];
    const existing = prev.find((c) => c.path === absPath);
    if (existing) return existing;

    const baseSlug = sanitizeSlug(name || basename(absPath), 'collection')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'collection';
    let id = baseSlug;
    let n = 2;
    while (prev.some((c) => c.id === id)) {
      id = `${baseSlug}-${n++}`;
    }
    const entry = {
      id,
      path: absPath,
      name: String(name || basename(absPath)).trim() || basename(absPath),
      addedAt: Date.now(),
      agentCreated: Boolean(agentCreated),
    };
    all[key] = [...prev, entry];
    this._save();
    return entry;
  }

  remove(workspace = '', idOrPath) {
    const target = String(idOrPath || '').trim();
    const all = this._load();
    const key = this._key(workspace);
    const prev = Array.isArray(all[key]) ? all[key] : [];
    const next = prev.filter((c) => c.id !== target && c.path !== target);
    all[key] = next;
    this._save();
    return { removed: prev.length - next.length };
  }
}
