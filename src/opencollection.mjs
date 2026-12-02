/**
 * Lightweight zero-dependency YAML subset parser & OpenCollection v1 (.yml)
 * serializer/parser for Bruno v2+ collections, folders, requests, and environments.
 */

function stripInlineComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function unquoteYamlString(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    let out = '';
    for (let i = 1; i < s.length - 1; i++) {
      const ch = s[i];
      if (ch === '\\' && i + 1 < s.length - 1) {
        const next = s[++i];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === '\\') out += '\\';
        else if (next === '"') out += '"';
        else if (next === '/') out += '/';
        else out += next;
      } else {
        out += ch;
      }
    }
    return out;
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return null;
}

function splitFlowItems(inner) {
  const parts = [];
  let cur = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '[' || ch === '{') {
      depth++;
      cur += ch;
    } else if (ch === ']' || ch === '}') {
      depth--;
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseYamlScalar(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const quoted = unquoteYamlString(s);
  if (quoted !== null) return quoted;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (s === '[]') return [];
  if (s === '{}') return {};
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    return inner ? splitFlowItems(inner).map((item) => parseYamlScalar(item)) : [];
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

function findUnquotedColon(str) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === '"' && ch === '\\') i++;
      else if (quote === "'" && ch === "'" && str[i + 1] === "'") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ':' && (i + 1 === str.length || /\s/.test(str[i + 1]))) {
      return i;
    }
  }
  return -1;
}

function parseBlockScalar(lines, startIdx, minIndent, header) {
  const folded = header.startsWith('>');
  const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip';
  const digitMatch = header.match(/(\d+)/);
  let blockIndent = digitMatch ? minIndent + Number(digitMatch[1]) : null;

  const rawLines = [];
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      rawLines.push('');
      i++;
      continue;
    }
    const ind = line.match(/^(\s*)/)[1].length;
    if (blockIndent === null) {
      if (ind <= minIndent) break;
      blockIndent = ind;
    } else if (ind < blockIndent) {
      break;
    }
    rawLines.push(line.slice(blockIndent));
    i++;
  }

  let trailingCount = 0;
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
    trailingCount++;
  }

  let text;
  if (folded) {
    const out = [];
    for (let k = 0; k < rawLines.length; k++) {
      const cur = rawLines[k];
      if (cur === '') {
        out.push('\n');
      } else if (k > 0 && rawLines[k - 1] !== '' && !/^\s/.test(cur) && !/^\s/.test(rawLines[k - 1])) {
        out.push(' ', cur);
      } else if (k > 0 && rawLines[k - 1] !== '') {
        out.push('\n', cur);
      } else {
        out.push(cur);
      }
    }
    text = out.join('');
  } else {
    text = rawLines.join('\n');
  }

  if (chomp === 'keep') text += '\n'.repeat(trailingCount + (rawLines.length > 0 ? 1 : 0));
  else if (chomp === 'clip' && (rawLines.length > 0 || trailingCount > 0)) text += '\n';

  return { value: text, nextIdx: i };
}

export function parseYaml(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');

  function nextContentIdx(idx) {
    let i = idx;
    while (i < lines.length) {
      const stripped = stripInlineComment(lines[i]).trim();
      if (stripped && stripped !== '---' && stripped !== '...') return i;
      i++;
    }
    return -1;
  }

  function parseNode(idx, minIndent) {
    const first = nextContentIdx(idx);
    if (first === -1) return { value: undefined, nextIdx: lines.length };
    const lineIndent = lines[first].match(/^(\s*)/)[1].length;
    if (lineIndent < minIndent) return { value: undefined, nextIdx: first };
    const trimmed = stripInlineComment(lines[first]).trim();
    if (trimmed === '-' || trimmed.startsWith('- ')) {
      return parseSequence(first, lineIndent);
    }
    return parseMapping(first, lineIndent);
  }

  function parseSequence(startIdx, seqIndent) {
    const arr = [];
    let i = startIdx;
    while (i < lines.length) {
      const next = nextContentIdx(i);
      if (next === -1) {
        i = lines.length;
        break;
      }
      const line = lines[next];
      const ind = line.match(/^(\s*)/)[1].length;
      if (ind < seqIndent) {
        i = next;
        break;
      }
      if (ind > seqIndent) break;
      const content = stripInlineComment(line).trim();
      if (content !== '-' && !content.startsWith('- ')) {
        i = next;
        break;
      }

      const afterDash = content.slice(1).trim();
      if (!afterDash) {
        const child = parseNode(next + 1, seqIndent + 1);
        arr.push(child.value === undefined ? null : child.value);
        i = child.nextIdx;
        continue;
      }

      if (/^[|>][+-]?\d*$/.test(afterDash)) {
        const blk = parseBlockScalar(lines, next + 1, seqIndent, afterDash);
        arr.push(blk.value);
        i = blk.nextIdx;
        continue;
      }

      const colon = findUnquotedColon(afterDash);
      if (colon !== -1) {
        const keyRaw = afterDash.slice(0, colon).trim();
        const key = String(unquoteYamlString(keyRaw) ?? keyRaw);
        const valPart = afterDash.slice(colon + 1).trim();
        const obj = {};
        const itemIndent = ind + 2;
        if (/^[|>][+-]?\d*$/.test(valPart)) {
          const blk = parseBlockScalar(lines, next + 1, seqIndent, valPart);
          obj[key] = blk.value;
          i = blk.nextIdx;
        } else if (!valPart) {
          const child = parseNode(next + 1, itemIndent + 1);
          obj[key] = child.value === undefined ? null : child.value;
          i = child.nextIdx;
        } else {
          obj[key] = parseYamlScalar(valPart);
          i = next + 1;
        }
        const rest = parseMapping(i, itemIndent, obj);
        arr.push(rest.value);
        i = rest.nextIdx;
        continue;
      }

      arr.push(parseYamlScalar(afterDash));
      i = next + 1;
    }
    return { value: arr, nextIdx: i };
  }

  function parseMapping(startIdx, mapIndent, target = {}) {
    let i = startIdx;
    while (i < lines.length) {
      const next = nextContentIdx(i);
      if (next === -1) {
        i = lines.length;
        break;
      }
      const line = lines[next];
      const ind = line.match(/^(\s*)/)[1].length;
      if (ind < mapIndent) {
        i = next;
        break;
      }
      const content = stripInlineComment(line).trim();
      if (content === '-' || content.startsWith('- ')) {
        i = next;
        break;
      }
      const colon = findUnquotedColon(content);
      if (colon === -1) {
        i = next + 1;
        continue;
      }
      const keyRaw = content.slice(0, colon).trim();
      const key = String(unquoteYamlString(keyRaw) ?? keyRaw);
      const valPart = content.slice(colon + 1).trim();

      if (/^[|>][+-]?\d*$/.test(valPart)) {
        const blk = parseBlockScalar(lines, next + 1, ind, valPart);
        target[key] = blk.value;
        i = blk.nextIdx;
      } else if (!valPart) {
        const child = parseNode(next + 1, ind + 1);
        target[key] = child.value === undefined ? '' : child.value;
        i = child.nextIdx;
      } else {
        target[key] = parseYamlScalar(valPart);
        i = next + 1;
      }
    }
    return { value: target, nextIdx: i };
  }

  const res = parseNode(0, 0);
  return res.value && typeof res.value === 'object' ? res.value : {};
}

function yamlStr(val) {
  const s = String(val ?? '');
  if (s === '') return '""';
  if (/[:#{}[\],&*!|>'"%@`]|^\s|\s$|^(true|false|null|~|-?\d+(\.\d+)?)$/i.test(s) || s.includes('\n')) {
    return JSON.stringify(s);
  }
  return s;
}

function parseOcAuth(rawAuth) {
  if (rawAuth === 'inherit') return { type: 'inherit', token: '', username: '', password: '', key: '', value: '', in: 'header' };
  if (!rawAuth || rawAuth === 'none' || typeof rawAuth !== 'object') {
    return { type: 'none', token: '', username: '', password: '', key: '', value: '', in: 'header' };
  }
  const type = String(rawAuth.type || 'none').toLowerCase();
  if (type === 'inherit') return { type: 'inherit', token: '', username: '', password: '', key: '', value: '', in: 'header' };
  if (type === 'bearer') {
    return { type: 'bearer', token: String(rawAuth.token ?? ''), username: '', password: '', key: '', value: '', in: 'header' };
  }
  if (type === 'basic') {
    return {
      type: 'basic',
      token: '',
      username: String(rawAuth.username ?? ''),
      password: String(rawAuth.password ?? ''),
      key: '',
      value: '',
      in: 'header',
    };
  }
  if (type === 'apikey') {
    const place = String(rawAuth.placement || rawAuth.in || 'header').toLowerCase();
    return {
      type: 'apikey',
      token: '',
      username: '',
      password: '',
      key: String(rawAuth.key ?? ''),
      value: String(rawAuth.value ?? ''),
      in: place === 'query' || place === 'queryparams' ? 'query' : 'header',
    };
  }
  return { type: 'none', token: '', username: '', password: '', key: '', value: '', in: 'header' };
}

export function parseOpenCollectionMeta(text) {
  const doc = parseYaml(text);
  const info = doc?.info && typeof doc.info === 'object' ? doc.info : {};
  const reqNode = doc?.request && typeof doc.request === 'object' ? doc.request : {};
  const headers = Array.isArray(reqNode.headers)
    ? reqNode.headers
        .filter((h) => h && h.name)
        .map((h) => ({ key: String(h.name), value: String(h.value ?? ''), enabled: !h.disabled }))
    : [];
  const auth = parseOcAuth(reqNode.auth ?? doc?.auth);
  return {
    isOpenCollection: Boolean(doc?.opencollection),
    type: String(info.type || (doc?.opencollection ? 'collection' : '')).toLowerCase(),
    name: String(info.name || '').trim(),
    seq: Number.isInteger(Number(info.seq)) ? Number(info.seq) : 1,
    auth,
    headers,
  };
}

export function parseOpenCollectionRequest(text, fallbackName = 'Request') {
  const doc = parseYaml(text);
  const info = doc?.info && typeof doc.info === 'object' ? doc.info : {};
  if (String(info.type || '').toLowerCase() === 'folder' || doc?.opencollection) {
    return null;
  }

  const transport =
    doc?.http && typeof doc.http === 'object'
      ? doc.http
      : doc?.ws && typeof doc.ws === 'object'
        ? doc.ws
        : doc?.request && typeof doc.request === 'object'
          ? doc.request
          : null;
  if (!transport) return null;

  const isWs = String(info.type || '').toLowerCase() === 'ws' || Boolean(doc?.ws);
  const method = isWs ? 'WS' : String(transport.method || 'GET').toUpperCase();
  const url = String(transport.url ?? '');

  const params = (Array.isArray(transport.params) ? transport.params : [])
    .filter((p) => p && p.name)
    .map((p) => ({
      key: String(p.name),
      value: String(p.value ?? ''),
      enabled: !p.disabled,
      ...(String(p.type || 'query').toLowerCase() === 'path' ? { in: 'path' } : {}),
    }));

  const headers = (Array.isArray(transport.headers) ? transport.headers : [])
    .filter((h) => h && h.name)
    .map((h) => ({
      key: String(h.name),
      value: String(h.value ?? ''),
      enabled: !h.disabled,
    }));

  const auth = parseOcAuth(transport.auth);
  let body = { mode: 'none', raw: '', form: [] };
  const b = transport.body;
  if (b && typeof b === 'object') {
    const bType = String(b.type || 'none').toLowerCase();
    if (bType === 'json') {
      const raw = typeof b.data === 'string' ? b.data : b.data != null ? JSON.stringify(b.data, null, 2) : '';
      body = { mode: 'json', raw, form: [] };
    } else if (bType === 'text' || bType === 'xml' || bType === 'graphql') {
      body = { mode: 'text', raw: String(b.data ?? ''), form: [] };
    } else if (bType === 'form-urlencoded' && Array.isArray(b.data)) {
      body = {
        mode: 'form',
        raw: '',
        form: b.data
          .filter((f) => f && f.name)
          .map((f) => ({
            key: String(f.name),
            value: String(f.value ?? ''),
            enabled: !f.disabled,
            type: 'text',
          })),
      };
    } else if (bType === 'multipart-form' && Array.isArray(b.data)) {
      body = {
        mode: 'multipart',
        raw: '',
        form: b.data
          .filter((f) => f && f.name)
          .map((f) => {
            const isFile = String(f.type || 'text').toLowerCase() === 'file';
            const rawVal = Array.isArray(f.value) ? (f.value.find((x) => String(x || '').trim()) || '') : f.value;
            return {
              key: String(f.name),
              value: String(rawVal ?? ''),
              enabled: !f.disabled,
              type: isFile ? 'file' : 'text',
              ...(f.contentType ? { mimeType: String(f.contentType) } : {}),
            };
          }),
      };
    }
  }

  return {
    name: String(info.name || fallbackName || 'Untitled Request').trim() || 'Untitled Request',
    method,
    url,
    params,
    headers,
    auth,
    body,
    seq: Number.isInteger(Number(info.seq)) ? Number(info.seq) : 1,
    docs: typeof doc?.docs === 'string' ? doc.docs : '',
  };
}

export function serializeOpenCollectionRequest(req) {
  const lines = [
    'info:',
    `  name: ${yamlStr(req.name || 'Untitled Request')}`,
    `  type: ${req.method === 'WS' ? 'ws' : 'http'}`,
    `  seq: ${req.seq || 1}`,
    '',
    req.method === 'WS' ? 'ws:' : 'http:',
    `  method: ${req.method || 'GET'}`,
    `  url: ${yamlStr(req.url || '')}`,
  ];

  const validHeaders = (req.headers || []).filter((h) => h.key?.trim());
  if (validHeaders.length > 0) {
    lines.push('  headers:');
    for (const h of validHeaders) {
      lines.push(`    - name: ${yamlStr(h.key.trim())}`);
      lines.push(`      value: ${yamlStr(h.value ?? '')}`);
      if (h.enabled === false) lines.push('      disabled: true');
    }
  }

  const validParams = (req.params || []).filter((p) => p.key?.trim());
  if (validParams.length > 0) {
    lines.push('  params:');
    for (const p of validParams) {
      lines.push(`    - name: ${yamlStr(p.key.trim())}`);
      lines.push(`      value: ${yamlStr(p.value ?? '')}`);
      lines.push(`      type: ${p.in === 'path' ? 'path' : 'query'}`);
      if (p.enabled === false) lines.push('      disabled: true');
    }
  }

  if (req.body?.mode && req.body.mode !== 'none') {
    lines.push('  body:');
    if (req.body.mode === 'json' || req.body.mode === 'text') {
      lines.push(`    type: ${req.body.mode}`);
      const raw = String(req.body.raw ?? '').replace(/\r\n/g, '\n');
      if (raw) {
        lines.push('    data: |-');
        for (const l of raw.split('\n')) lines.push(`      ${l}`);
      } else {
        lines.push('    data: ""');
      }
    } else if (req.body.mode === 'form' || req.body.mode === 'multipart') {
      lines.push(`    type: ${req.body.mode === 'form' ? 'form-urlencoded' : 'multipart-form'}`);
      const validForm = (req.body.form || []).filter((f) => f.key?.trim());
      if (validForm.length > 0) {
        lines.push('    data:');
        for (const f of validForm) {
          lines.push(`      - name: ${yamlStr(f.key.trim())}`);
          if (req.body.mode === 'multipart') {
            lines.push(`        type: ${f.type === 'file' ? 'file' : 'text'}`);
            if (f.type === 'file') {
              const fileVal = f.value || f.fileName || '';
              if (fileVal) {
                lines.push('        value:');
                lines.push(`          - ${yamlStr(fileVal)}`);
              } else {
                lines.push('        value: []');
              }
              if (f.mimeType) lines.push(`        contentType: ${yamlStr(f.mimeType)}`);
            } else {
              lines.push(`        value: ${yamlStr(f.value ?? '')}`);
            }
          } else {
            lines.push(`        value: ${yamlStr(f.value ?? '')}`);
          }
          if (f.enabled === false) lines.push('        disabled: true');
        }
      }
    }
  }

  const auth = req.auth || {};
  if (auth.type === 'inherit') {
    lines.push('  auth: inherit');
  } else if (auth.type === 'bearer') {
    lines.push('  auth:', '    type: bearer', `    token: ${yamlStr(auth.token ?? '')}`);
  } else if (auth.type === 'basic') {
    lines.push(
      '  auth:',
      '    type: basic',
      `    username: ${yamlStr(auth.username ?? '')}`,
      `    password: ${yamlStr(auth.password ?? '')}`,
    );
  } else if (auth.type === 'apikey') {
    lines.push(
      '  auth:',
      '    type: apikey',
      `    key: ${yamlStr(auth.key ?? '')}`,
      `    value: ${yamlStr(auth.value ?? '')}`,
      `    placement: ${auth.in === 'query' ? 'query' : 'header'}`,
    );
  } else {
    lines.push('  auth: none');
  }

  if (req.docs && String(req.docs).trim()) {
    lines.push('', 'docs: |-');
    for (const l of String(req.docs).replace(/\r\n/g, '\n').split('\n')) {
      lines.push(`  ${l}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function parseOpenCollectionEnv(text, fallbackName = 'env') {
  const doc = parseYaml(text);
  const name = String(doc?.name || fallbackName || 'env').trim() || fallbackName;
  const vars = {};
  const secretKeys = [];
  const list = Array.isArray(doc?.variables) ? doc.variables : [];
  for (const v of list) {
    if (!v || !v.name || v.disabled === true) continue;
    const key = String(v.name).trim();
    if (!key) continue;
    if (v.value !== undefined && v.value !== null) {
      vars[key] = String(v.value);
    } else if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      vars[key] = '';
    }
    if (v.secret === true) secretKeys.push(key);
  }
  return { name, vars, secretKeys };
}

export function serializeOpenCollectionEnv({ name = 'env', vars = {}, secretKeys = [] } = {}) {
  const secretSet = new Set((Array.isArray(secretKeys) ? secretKeys : []).map((k) => String(k || '').trim()).filter(Boolean));
  const entries = Object.entries(vars || {}).filter(([k]) => String(k || '').trim());
  const lines = [`name: ${yamlStr(name)}`, 'variables:'];
  for (const [k, v] of entries) {
    const key = String(k).trim();
    lines.push(`  - name: ${yamlStr(key)}`);
    lines.push(`    value: ${yamlStr(String(v ?? ''))}`);
    if (secretSet.has(key)) lines.push('    secret: true');
  }
  if (entries.length === 0) lines[1] = 'variables: []';
  return `${lines.join('\n')}\n`;
}
