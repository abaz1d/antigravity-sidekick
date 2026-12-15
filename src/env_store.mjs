/**
 * Environment files: in-place editing that keeps everything the editor does not show
 * (descriptions, disabled variables, colors, comments), plus the cross-project global env.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from './shared.mjs';
import { parseOpenCollectionEnv, parseYaml, serializeOpenCollectionEnv } from './opencollection.mjs';

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => !line.trim() || line.trim().startsWith('#');
const eolOf = (text) => (text.includes('\r\n') ? '\r\n' : '\n');

// Index just past the last line carrying content, so appended lines land before trailing blanks/comments
function contentEnd(lines) {
  let n = lines.length;
  while (n > 0 && isBlank(lines[n - 1])) n--;
  return n;
}

function yamlVarLines(key, value, secret, indent) {
  const out = serializeOpenCollectionEnv({ vars: { [key]: value }, secretKeys: secret ? [key] : [] })
    .split('\n')
    .slice(2)
    .filter(Boolean);
  return out.map((l) => `${indent}${l.slice(2)}`);
}

export function mergeOpenCollectionEnv(text, { name = '', vars = {}, secretKeys = [] } = {}) {
  const eol = eolOf(text);
  const lines = text.split(/\r?\n/);
  const secrets = new Set(secretKeys);
  const current = parseOpenCollectionEnv(text, name);

  if (name && name !== current.name) {
    const at = lines.findIndex((l) => /^name\s*:/.test(l));
    const nameLine = serializeOpenCollectionEnv({ name }).split('\n')[0];
    if (at >= 0) lines[at] = nameLine;
    else lines.unshift(nameLine);
  }

  let head = lines.findIndex((l) => /^variables\s*:\s*(\[\s*\])?\s*(#.*)?$/.test(l));
  if (head < 0) {
    lines.splice(contentEnd(lines), 0, 'variables:');
    head = lines.indexOf('variables:');
  }
  lines[head] = 'variables:';

  const first = lines.slice(head + 1).find((l) => !isBlank(l));
  const itemIndent = first && /^\s*-(\s|$)/.test(first) ? indentOf(first) : 2;
  let end = head + 1;
  while (end < lines.length) {
    const l = lines[end];
    if (!isBlank(l) && (indentOf(l) < itemIndent || (indentOf(l) === itemIndent && !l.trim().startsWith('-')))) break;
    end++;
  }

  const preamble = [];
  const items = [];
  for (const line of lines.slice(head + 1, end)) {
    if (indentOf(line) === itemIndent && /^\s*-(\s|$)/.test(line)) items.push([line]);
    else if (items.length) items[items.length - 1].push(line);
    else preamble.push(line);
  }

  const seen = new Set();
  const kept = [];
  for (const item of items) {
    const doc = parseYaml(`variables:\n${item.map((l) => `  ${l.slice(itemIndent)}`).join('\n')}\n`);
    const v = doc?.variables?.[0];
    const key = v?.name ? String(v.name).trim() : '';
    if (!key || v.disabled === true) {
      kept.push(...item);
      continue;
    }
    if (!has(vars, key)) continue; // removed in the editor
    seen.add(key);

    let out = [...item];
    const prop = itemIndent + 2;
    const pad = ' '.repeat(prop);
    const findProp = (p) =>
      out.findIndex((l, i) => {
        const bare = i === 0 ? l.slice(itemIndent + 1).trimStart() : indentOf(l) === prop ? l.trim() : '';
        return bare.startsWith(`${p}:`);
      });

    if (String(v.value ?? '') !== String(vars[key] ?? '')) {
      const valueLine = yamlVarLines(key, String(vars[key] ?? ''), false, ' '.repeat(itemIndent))[1].trim();
      const at = findProp('value');
      if (at < 0) {
        out.splice(contentEnd(out), 0, `${pad}${valueLine}`);
      } else {
        let stop = at + 1;
        while (stop < out.length && !isBlank(out[stop]) && indentOf(out[stop]) > prop) stop++;
        const lead = at === 0 ? `${' '.repeat(itemIndent)}- ` : pad;
        out.splice(at, stop - at, `${lead}${valueLine}`);
      }
    }

    const wantSecret = secrets.has(key);
    if ((v.secret === true) !== wantSecret) {
      const at = findProp('secret');
      if (at >= 0) out[at] = out[at].replace(/(secret\s*:\s*)\S+/, `$1${wantSecret}`);
      else if (wantSecret) out.splice(contentEnd(out), 0, `${pad}secret: true`);
    }
    kept.push(...out);
  }

  const added = Object.keys(vars)
    .filter((k) => k.trim() && !seen.has(k))
    .flatMap((k) => yamlVarLines(k, String(vars[k] ?? ''), secrets.has(k), ' '.repeat(itemIndent)));
  kept.splice(contentEnd(kept), 0, ...added);

  const section = [...preamble, ...kept];
  if (!section.some((l) => !isBlank(l))) lines[head] = 'variables: []';
  lines.splice(head + 1, end - head - 1, ...section);
  const result = lines.join(eol);
  return result.endsWith(eol) ? result : `${result}${eol}`;
}

/** `knownKeys` = variables the editor was shown; secret names it never saw (no value on disk) are kept. */
export function mergeBruEnv(text, { vars = {}, secretKeys = [] } = {}, knownKeys = []) {
  const eol = eolOf(text);
  const lines = text.split(/\r?\n/);
  const known = new Set(knownKeys);

  let open = lines.findIndex((l) => /^vars\s*\{$/i.test(l.trim()));
  if (open < 0) {
    lines.splice(contentEnd(lines), 0, 'vars {', '}');
    open = lines.indexOf('vars {');
  }
  let close = open + 1;
  while (close < lines.length && lines[close].trim() !== '}') close++;

  const seen = new Set();
  const body = [];
  for (const line of lines.slice(open + 1, close)) {
    const trimmed = line.trim();
    const colon = trimmed.indexOf(':');
    const key = colon > 0 ? trimmed.slice(0, colon).trim() : '';
    if (!key || /^(~|#|\/\/|@)/.test(trimmed)) {
      body.push(line);
      continue;
    }
    if (!has(vars, key)) continue;
    seen.add(key);
    const value = String(vars[key] ?? '');
    body.push(trimmed.slice(colon + 1).trim() === value.trim() ? line : `${line.slice(0, indentOf(line))}${key}: ${value}`);
  }
  for (const k of Object.keys(vars)) {
    if (k.trim() && !seen.has(k)) body.push(`  ${k}: ${String(vars[k] ?? '')}`);
  }
  lines.splice(open + 1, close - open - 1, ...body);

  const sOpen = lines.findIndex((l) => /^vars:secret\s*\[$/i.test(l.trim()));
  let sClose = sOpen + 1;
  while (sOpen >= 0 && sClose < lines.length && lines[sClose].trim() !== ']') sClose++;
  const old = sOpen >= 0 ? lines.slice(sOpen + 1, sClose) : [];
  const commas = old.some((l) => l.trim().endsWith(','));
  const wanted = new Set(secretKeys.map((k) => String(k).trim()).filter(Boolean));
  const names = [];
  for (const line of old) {
    const n = line.trim().replace(/,$/, '').trim();
    if (!n) continue;
    if (wanted.has(n)) {
      names.push(n);
      wanted.delete(n);
    } else if (n.startsWith('~') || !known.has(n)) {
      names.push(n);
    }
  }
  names.push(...wanted);
  const entries = names.map((n, i) => `  ${n}${commas && i < names.length - 1 ? ',' : ''}`);

  if (sOpen >= 0) {
    if (entries.length) lines.splice(sOpen + 1, sClose - sOpen - 1, ...entries);
    else lines.splice(sOpen, sClose - sOpen + 1);
  } else if (entries.length) {
    lines.splice(contentEnd(lines), 0, '', 'vars:secret [', ...entries, ']');
  }
  const result = lines.join(eol).replace(/(\r?\n){3,}/g, `${eol}${eol}`);
  return result.endsWith(eol) ? result : `${result}${eol}`;
}

/** One variable set shared by every project; project environments override it. */
export class GlobalEnvStore {
  constructor(dataDir) {
    this.filePath = join(dataDir, 'global_env.json');
  }

  // Read from disk every time: each conversation runs its own server process
  get() {
    const vars = {};
    const secretKeys = [];
    if (existsSync(this.filePath)) {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
      } catch {
        throw new Error(`Global env file is corrupt: ${this.filePath}`);
      }
      for (const v of Array.isArray(parsed?.vars) ? parsed.vars : []) {
        if (!v?.key) continue;
        vars[v.key] = String(v.value ?? '');
        if (v.secret) secretKeys.push(v.key);
      }
    }
    return { vars, secretKeys };
  }

  save({ vars = {}, secretKeys = [] } = {}) {
    const secrets = new Set(secretKeys);
    const list = Object.entries(vars)
      .filter(([k]) => k.trim())
      .map(([key, value]) => ({ key: key.trim(), value: String(value ?? ''), secret: secrets.has(key) }));
    writeJsonAtomic(this.filePath, { version: 1, vars: list }, { mode: 0o600, dirMode: 0o700 });
    return this.preview();
  }

  preview() {
    const { vars, secretKeys } = this.get();
    const secrets = new Set(secretKeys);
    const preview = Object.keys(vars).map((key) => ({
      key,
      value: secrets.has(key) ? '••••' : vars[key],
      secret: secrets.has(key),
    }));
    return { varCount: preview.length, preview };
  }
}
