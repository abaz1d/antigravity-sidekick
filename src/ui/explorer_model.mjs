// Pure Explorer tree model (no DOM): flattening with compact folders + file nesting, keyboard
// navigation, range selection, find-in-tree matching, inline-name validation and a lightweight
// regex outline. Kept DOM-free so it can be unit tested in Node.

// Live binding (importers see updates). Keep in sync with .explorer-panes .tree-row in explorer.css.
export const ROW_HEIGHTS = Object.freeze({ comfortable: 26, compact: 22 });
export let ROW_HEIGHT = ROW_HEIGHTS.comfortable;
export function setExplorerDensity(density) {
  ROW_HEIGHT = ROW_HEIGHTS[density] ?? ROW_HEIGHTS.comfortable;
  return ROW_HEIGHT;
}

// VS Code's default `explorer.fileNesting.patterns`
export const DEFAULT_NESTING_PATTERNS = Object.freeze({
  '*.ts': '${capture}.js',
  '*.js': '${capture}.js.map, ${capture}.min.js, ${capture}.d.ts',
  '*.jsx': '${capture}.js',
  '*.tsx': '${capture}.ts',
  'tsconfig.json': 'tsconfig.*.json',
  'package.json': 'package-lock.json, yarn.lock, pnpm-lock.yaml, bun.lockb, bun.lock',
});

export function treeKey(ws, rel) {
  return `${ws}::${rel}`;
}

export function splitKey(key) {
  const idx = String(key).indexOf('::');
  return idx < 0 ? [String(key), ''] : [key.slice(0, idx), key.slice(idx + 2)];
}

export function parentRel(rel) {
  const r = String(rel || '');
  return r.includes('/') ? r.slice(0, r.lastIndexOf('/')) : '';
}

export function baseName(rel) {
  const r = String(rel || '');
  return r.includes('/') ? r.slice(r.lastIndexOf('/') + 1) : r;
}

export function joinRel(dir, name) {
  return dir ? `${dir}/${name}` : name;
}

function escapeRx(s) {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globToRx(glob) {
  return new RegExp(`^${glob.split('*').map(escapeRx).join('.*')}$`, 'i');
}

/** Compiles `{ parentPattern: "child, child" }` into matchers. */
export function compileNestingPatterns(patterns = DEFAULT_NESTING_PATTERNS) {
  const out = [];
  for (const [parentPattern, childList] of Object.entries(patterns || {})) {
    const starIdx = parentPattern.indexOf('*');
    const parentRx =
      starIdx >= 0
        ? new RegExp(`^${escapeRx(parentPattern.slice(0, starIdx))}(.+)${escapeRx(parentPattern.slice(starIdx + 1))}$`, 'i')
        : new RegExp(`^${escapeRx(parentPattern)}$`, 'i');
    const children = String(childList || '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    out.push({ parentRx, hasCapture: starIdx >= 0, children });
  }
  return out;
}

function expandChildPattern(child, capture, parentName) {
  const dot = parentName.lastIndexOf('.');
  const base = dot > 0 ? parentName.slice(0, dot) : parentName;
  const ext = dot > 0 ? parentName.slice(dot + 1) : '';
  return child
    .replace(/\$\{capture\}/g, capture ?? '')
    .replace(/\$\{basename\}/g, base)
    .replace(/\$\{extname\}/g, ext)
    .replace(/\$\{dirname\}/g, '');
}

/**
 * Groups sibling files under nesting parents. Nesting is one level deep like VS Code: children of a
 * nested child are lifted to the top-most parent.
 * Returns { visible: entries[] (nested children removed), nests: Map(parentRelPath -> entries[]) }.
 */
export function nestEntries(entries, compiled) {
  const files = entries.filter((e) => e.type !== 'dir');
  const byName = new Map(files.map((e) => [e.name.toLowerCase(), e]));
  const byRel = new Map(files.map((e) => [e.relPath, e]));
  const childOf = new Map(); // childRel -> parentRel
  for (const parent of files) {
    for (const rule of compiled) {
      const m = parent.name.match(rule.parentRx);
      if (!m) continue;
      const capture = rule.hasCapture ? m[1] : '';
      for (const childPattern of rule.children) {
        const expanded = expandChildPattern(childPattern, capture, parent.name);
        const matches = expanded.includes('*')
          ? files.filter((f) => globToRx(expanded).test(f.name))
          : [byName.get(expanded.toLowerCase())].filter(Boolean);
        for (const f of matches) {
          if (f.relPath !== parent.relPath && !childOf.has(f.relPath)) childOf.set(f.relPath, parent.relPath);
        }
      }
    }
  }
  const topOf = (rel) => {
    const seen = new Set([rel]);
    let cur = rel;
    while (childOf.has(cur)) {
      const next = childOf.get(cur);
      if (seen.has(next)) return null; // cycle: leave unnested
      seen.add(next);
      cur = next;
    }
    return cur;
  };
  const nests = new Map();
  const hidden = new Set();
  for (const childRel of childOf.keys()) {
    const top = topOf(childRel);
    if (!top || top === childRel) continue;
    if (!nests.has(top)) nests.set(top, []);
    nests.get(top).push(byRel.get(childRel));
    hidden.add(childRel);
  }
  for (const list of nests.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  }
  return { visible: entries.filter((e) => !hidden.has(e.relPath)), nests };
}

/**
 * Flattens one workspace root into visible rows.
 * Row: { key, ws, rel, name, label, type, depth, isDir, isOpen, ancestors[], parentKey, entry,
 *        nestParentKey?, nestCount?, compact?: [{ name, rel }] }
 */
export function flattenRoot(ws, opts) {
  const {
    treeChildren,
    expandedDirs,
    expandedNests = new Set(),
    collapsedNests = new Set(),
    loadingDirs = new Set(),
    compactFolders = true,
    nesting = null, // compiled patterns or null
    nestExpandDefault = true,
  } = opts;
  const rows = [];
  const walk = (dirRel, depth, ancestors) => {
    const entries = treeChildren.get(treeKey(ws, dirRel)) || [];
    const { visible, nests } = nesting ? nestEntries(entries, nesting) : { visible: entries, nests: new Map() };
    for (const entry of visible) {
      const isDir = entry.type === 'dir';
      let rel = entry.relPath;
      let label = entry.name;
      let compact = null;
      if (isDir && compactFolders && Array.isArray(entry.compact) && entry.compact.length) {
        compact = [{ name: entry.name, rel: entry.relPath }];
        let acc = entry.relPath;
        for (const seg of entry.compact) {
          acc = `${acc}/${seg}`;
          compact.push({ name: seg, rel: acc });
        }
        rel = acc;
        label = compact.map((c) => c.name).join('/');
      }
      const key = treeKey(ws, rel);
      const kids = !isDir ? nests.get(entry.relPath) : null;
      const nestOpen = kids?.length
        ? nestExpandDefault
          ? !collapsedNests.has(key)
          : expandedNests.has(key)
        : false;
      const row = {
        key,
        ws,
        rel,
        name: baseName(rel),
        label,
        type: entry.type,
        isDir,
        isOpen: isDir ? expandedDirs.has(key) : nestOpen,
        depth,
        ancestors,
        parentKey: ancestors.length ? ancestors[ancestors.length - 1] : null,
        entry,
        ...(compact ? { compact } : {}),
        ...(kids?.length ? { nestCount: kids.length } : {}),
      };
      rows.push(row);
      if (isDir && row.isOpen) {
        if (loadingDirs.has(key)) {
          rows.push({ key: `${key}::loading`, ws, rel: `${rel}/…`, placeholder: true, depth: depth + 1, ancestors: [...ancestors, key], parentKey: key });
        } else {
          walk(rel, depth + 1, [...ancestors, key]);
        }
      } else if (kids?.length && nestOpen) {
        for (const kid of kids) {
          rows.push({
            key: treeKey(ws, kid.relPath),
            ws,
            rel: kid.relPath,
            name: kid.name,
            label: kid.name,
            type: kid.type,
            isDir: false,
            isOpen: false,
            depth: depth + 1,
            ancestors: [...ancestors, key],
            parentKey: key,
            entry: kid,
            nestParentKey: key,
          });
        }
      }
    }
  };
  walk('', 0, []);
  return rows;
}

/** Which ancestor's indent guide is highlighted (VS Code "active indent guide"). */
export function activeGuideKey(rows, focusKey) {
  const row = rows.find((r) => r.key === focusKey);
  if (!row) return null;
  if ((row.isDir || row.nestCount) && row.isOpen) return row.key;
  return row.parentKey;
}

/** Keyboard navigation target. Returns { focus, toggle?, open?, expand?, collapse? }. */
export function navigate(rows, focusKey, key, { pageSize = 10 } = {}) {
  const live = rows.filter((r) => !r.placeholder);
  if (!live.length) return { focus: null };
  let idx = live.findIndex((r) => r.key === focusKey);
  const row = idx >= 0 ? live[idx] : null;
  const clamp = (i) => Math.max(0, Math.min(live.length - 1, i));
  switch (key) {
    case 'ArrowDown':
      return { focus: live[idx < 0 ? 0 : clamp(idx + 1)].key };
    case 'ArrowUp':
      return { focus: live[idx < 0 ? 0 : clamp(idx - 1)].key };
    case 'Home':
      return { focus: live[0].key };
    case 'End':
      return { focus: live[live.length - 1].key };
    case 'PageDown':
      return { focus: live[clamp((idx < 0 ? 0 : idx) + pageSize)].key };
    case 'PageUp':
      return { focus: live[clamp((idx < 0 ? 0 : idx) - pageSize)].key };
    case 'ArrowRight': {
      if (!row) return { focus: live[0].key };
      const expandable = row.isDir || row.nestCount;
      if (expandable && !row.isOpen) return { focus: row.key, expand: row.key };
      if (expandable && row.isOpen) {
        const next = live[idx + 1];
        return { focus: next && next.parentKey === row.key ? next.key : row.key };
      }
      return { focus: row.key };
    }
    case 'ArrowLeft': {
      if (!row) return { focus: live[0].key };
      if ((row.isDir || row.nestCount) && row.isOpen) return { focus: row.key, collapse: row.key };
      return { focus: row.parentKey && live.some((r) => r.key === row.parentKey) ? row.parentKey : row.key };
    }
    default:
      return { focus: focusKey };
  }
}

/** Keys between anchor and target (inclusive) in visible order. */
export function rangeKeys(rows, anchorKey, toKey) {
  const live = rows.filter((r) => !r.placeholder);
  const a = live.findIndex((r) => r.key === anchorKey);
  const b = live.findIndex((r) => r.key === toKey);
  if (a < 0 || b < 0) return b >= 0 ? [live[b].key] : [];
  const [lo, hi] = a <= b ? [a, b] : [b, a];
  return live.slice(lo, hi + 1).map((r) => r.key);
}

/** Drops keys whose ancestor is also selected (so a folder and its child are not moved twice). */
export function topLevelKeys(keys) {
  const list = [...keys];
  return list.filter((k) => {
    const [ws, rel] = splitKey(k);
    return !list.some((o) => {
      if (o === k) return false;
      const [ows, orel] = splitKey(o);
      return ows === ws && (orel === '' || rel.startsWith(`${orel}/`));
    });
  });
}

/** Find-in-tree: case-insensitive substring or fuzzy (in-order chars) match on the label. */
export function matchLabel(label, query) {
  const q = String(query || '').toLowerCase();
  if (!q) return null;
  const l = String(label || '').toLowerCase();
  const idx = l.indexOf(q);
  if (idx >= 0) return [[idx, idx + q.length]];
  const ranges = [];
  let li = 0;
  for (const ch of q) {
    const found = l.indexOf(ch, li);
    if (found < 0) return null;
    if (ranges.length && ranges[ranges.length - 1][1] === found) ranges[ranges.length - 1][1] = found + 1;
    else ranges.push([found, found + 1]);
    li = found + 1;
  }
  return ranges;
}

/** Rows kept by the find filter: matches plus their ancestors. */
export function filterRows(rows, query) {
  if (!query) return rows;
  const keep = new Set();
  for (const r of rows) {
    if (!r.placeholder && matchLabel(r.label, query)) {
      keep.add(r.key);
      for (const a of r.ancestors) keep.add(a);
    }
  }
  return rows.filter((r) => keep.has(r.key));
}

const INVALID_NAME_CHARS = /[\\:*?"<>|\u0000]/;

/** VS Code-style validation for the inline new/rename box. Returns { error?, warning? } or null. */
export function validateEntryName(value, { siblings = [], original = null, platform = 'darwin' } = {}) {
  const raw = String(value ?? '');
  if (!raw.trim()) return { error: 'A file or folder name must be provided.' };
  const segments = raw.split('/');
  if (raw.startsWith('/')) return { error: 'A file or folder name cannot start with a slash.' };
  for (const seg of segments) {
    if (!seg && segments.length > 1) continue;
    if (seg === '.' || seg === '..') return { error: `The name **${seg}** is not valid as a file or folder name.` };
    if (platform === 'win32' ? INVALID_NAME_CHARS.test(seg) : seg.includes('\u0000')) {
      return { error: `The name **${seg}** is not valid as a file or folder name. Please choose a different name.` };
    }
  }
  const first = segments.find(Boolean) || '';
  if (first !== original && siblings.some((s) => s.toLowerCase() === first.toLowerCase() && s !== original)) {
    return { error: `A file or folder **${first}** already exists at this location. Please choose a different name.` };
  }
  if (/^\s|\s$/.test(raw)) return { warning: 'Leading or trailing whitespace detected in file or folder name.' };
  return null;
}

/** Initial selection range in the rename box: the name without its extension. */
export function renameSelection(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? [0, dot] : [0, name.length];
}

// ---------------------------------------------------------------------------------------------
// Lightweight outline (regex based; no language server)
// ---------------------------------------------------------------------------------------------

const JS_RULES = [
  { rx: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { rx: /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
  { rx: /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
  { rx: /^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/, kind: 'type' },
  { rx: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: 'function' },
  {
    rx: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
    kind: 'function',
  },
  { rx: /^\s*(?:export\s+)?const\s+([A-Z][A-Z0-9_]+)\s*(?::[^=]+)?=/, kind: 'constant' },
  { rx: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/, kind: 'variable', topOnly: true },
  { rx: /^\s*(?:export\s+)?(?:declare\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$.]*)/, kind: 'namespace' },
  {
    rx: /^\s+(?:(?:public|private|protected|static|readonly|async|override|get|set)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{/,
    kind: 'method',
    inClassOnly: true,
  },
];

const LANG_RULES = {
  go: [
    { rx: /^func\s+\([^)]*\)\s*([A-Za-z_]\w*)/, kind: 'method' },
    { rx: /^func\s+([A-Za-z_]\w*)/, kind: 'function' },
    { rx: /^type\s+([A-Za-z_]\w*)\s+struct\b/, kind: 'struct' },
    { rx: /^type\s+([A-Za-z_]\w*)\s+interface\b/, kind: 'interface' },
    { rx: /^type\s+([A-Za-z_]\w*)/, kind: 'type' },
    { rx: /^(?:const|var)\s+([A-Za-z_]\w*)/, kind: 'constant' },
  ],
  python: [
    { rx: /^(\s*)class\s+([A-Za-z_]\w*)/, kind: 'class', indentGroup: 1, nameGroup: 2 },
    { rx: /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: 'function', indentGroup: 1, nameGroup: 2 },
  ],
  dart: [
    { rx: /^\s*(?:abstract\s+|sealed\s+|base\s+|final\s+)*class\s+([A-Za-z_]\w*)/, kind: 'class' },
    { rx: /^\s*mixin\s+([A-Za-z_]\w*)/, kind: 'class' },
    { rx: /^\s*enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
    { rx: /^\s*extension\s+([A-Za-z_]\w*)/, kind: 'namespace' },
    {
      rx: /^\s*(?:static\s+|@override\s+)?(?:Future<[^>]*>|Stream<[^>]*>|[A-Za-z_][\w<>,?\s]*?)\s+([a-zA-Z_]\w*)\s*\([^)]*\)\s*(?:async\s*\*?\s*)?\{/,
      kind: 'method',
    },
  ],
  rust: [
    { rx: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/, kind: 'struct' },
    { rx: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
    { rx: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/, kind: 'interface' },
    { rx: /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([A-Za-z_][\w:<>]*)/, kind: 'namespace' },
    { rx: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
  ],
  php: [
    { rx: /^\s*(?:abstract\s+|final\s+)?class\s+([A-Za-z_]\w*)/, kind: 'class' },
    { rx: /^\s*interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
    { rx: /^\s*(?:public|private|protected|static|\s)*function\s+([A-Za-z_]\w*)/, kind: 'function' },
  ],
};

const EXT_TO_LANG = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', mts: 'js', cts: 'js', tsx: 'js', svelte: 'js', vue: 'js',
  go: 'go', py: 'python', dart: 'dart', rs: 'rust', php: 'php',
  md: 'markdown', markdown: 'markdown', css: 'css', scss: 'css', less: 'css', json: 'json', yaml: 'yaml', yml: 'yaml',
};

function stripBlockComments(lines) {
  let inBlock = false;
  return lines.map((line) => {
    let out = '';
    let i = 0;
    while (i < line.length) {
      if (inBlock) {
        const end = line.indexOf('*/', i);
        if (end < 0) return out;
        inBlock = false;
        i = end + 2;
      } else {
        const start = line.indexOf('/*', i);
        const lineComment = line.indexOf('//', i);
        if (lineComment >= 0 && (start < 0 || lineComment < start) && !/['"`]/.test(line.slice(0, lineComment).replace(/(['"`]).*?\1/g, ''))) {
          return out + line.slice(i, lineComment);
        }
        if (start < 0) return out + line.slice(i);
        out += line.slice(i, start);
        inBlock = true;
        i = start + 2;
      }
    }
    return out;
  });
}

function braceNest(lines, rules) {
  const symbols = [];
  const stack = []; // { sym, depth }
  let depth = 0;
  const cleaned = stripBlockComments(lines);
  cleaned.forEach((line, i) => {
    while (stack.length && depth < stack[stack.length - 1].depth) stack.pop();
    const parent = stack.length ? stack[stack.length - 1].sym : null;
    const inClass = parent && ['class', 'interface', 'struct', 'namespace'].includes(parent.kind);
    for (const rule of rules) {
      if (rule.inClassOnly && !inClass) continue;
      if (rule.topOnly && depth > 0) continue;
      const m = line.match(rule.rx);
      if (!m) continue;
      const name = m[rule.nameGroup || 1];
      if (!name || ['if', 'for', 'while', 'switch', 'catch', 'return', 'constructor'].includes(name) && rule.kind === 'method' && name !== 'constructor') continue;
      const sym = { name, kind: rule.kind, line: i + 1, children: [] };
      (parent ? parent.children : symbols).push(sym);
      const opens = (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
      if (opens > 0) stack.push({ sym, depth: depth + 1 });
      break;
    }
    depth += (line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '').match(/\{/g) || []).length;
    depth -= (line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '').match(/\}/g) || []).length;
    if (depth < 0) depth = 0;
  });
  return symbols;
}

function indentNest(lines, rules) {
  const symbols = [];
  const stack = []; // { sym, indent }
  lines.forEach((line, i) => {
    for (const rule of rules) {
      const m = line.match(rule.rx);
      if (!m) continue;
      const indent = (m[rule.indentGroup] || '').length;
      const name = m[rule.nameGroup];
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      const parent = stack.length ? stack[stack.length - 1].sym : null;
      const sym = { name, kind: parent && rule.kind === 'function' ? 'method' : rule.kind, line: i + 1, children: [] };
      (parent ? parent.children : symbols).push(sym);
      stack.push({ sym, indent });
      break;
    }
  });
  return symbols;
}

function markdownOutline(lines) {
  const symbols = [];
  const stack = [];
  let inFence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) return;
    const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!m) return;
    const level = m[1].length;
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    const sym = { name: m[2], kind: 'string', line: i + 1, children: [] };
    (stack.length ? stack[stack.length - 1].sym.children : symbols).push(sym);
    stack.push({ sym, level });
  });
  return symbols;
}

function keyOutline(lines, rx, kind) {
  const out = [];
  lines.forEach((line, i) => {
    const m = line.match(rx);
    if (m) out.push({ name: m[1], kind, line: i + 1, children: [] });
  });
  return out;
}

/** Symbols for the Outline view: [{ name, kind, line, children }]. */
export function outlineSymbols(text, fileName = '') {
  const ext = String(fileName).toLowerCase().split('.').pop();
  const lang = EXT_TO_LANG[ext];
  if (!lang || typeof text !== 'string') return [];
  let lines = text.split(/\r?\n/);
  if (lines.length > 20000) lines = lines.slice(0, 20000);
  if (lang === 'markdown') return markdownOutline(lines);
  if (lang === 'css') return keyOutline(lines, /^([^\s{@/][^{]*?)\s*\{/, 'class');
  if (lang === 'json') return keyOutline(lines, /^\s{0,2}"([^"]+)"\s*:/, 'key');
  if (lang === 'yaml') return keyOutline(lines, /^([A-Za-z_][\w.-]*)\s*:/, 'key');
  if (lang === 'python') return indentNest(lines, LANG_RULES.python);
  if (lang === 'js') {
    if (ext === 'svelte' || ext === 'vue') {
      // Only the <script> part
      const start = lines.findIndex((l) => /<script\b/i.test(l));
      const end = lines.findIndex((l, i) => i > start && /<\/script>/i.test(l));
      if (start < 0) return [];
      const masked = lines.map((l, i) => (i > start && (end < 0 || i < end) ? l : ''));
      return braceNest(masked, JS_RULES);
    }
    return braceNest(lines, JS_RULES);
  }
  return braceNest(lines, LANG_RULES[lang] || []);
}

export const OUTLINE_ICONS = {
  class: 'symbol-class',
  interface: 'symbol-interface',
  enum: 'symbol-enum',
  type: 'symbol-parameter',
  function: 'symbol-method',
  method: 'symbol-method',
  constant: 'symbol-constant',
  variable: 'symbol-variable',
  namespace: 'symbol-namespace',
  struct: 'symbol-structure',
  key: 'symbol-key',
  string: 'symbol-string',
};

/** Relative time like VS Code's Timeline ("5 mins", "2 days"). */
export function fromNow(ts, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  const units = [
    [60, 'sec', 1],
    [3600, 'min', 60],
    [86400, 'hr', 3600],
    [604800, 'day', 86400],
    [2629800, 'wk', 604800],
    [31557600, 'mo', 2629800],
    [Infinity, 'yr', 31557600],
  ];
  if (s < 30) return 'now';
  for (const [limit, label, div] of units) {
    if (s < limit) {
      const n = Math.max(1, Math.floor(s / div));
      return `${n} ${label}${n === 1 ? '' : 's'}`;
    }
  }
  return '';
}
