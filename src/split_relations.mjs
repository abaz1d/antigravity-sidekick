/**
 * Groups the pieces of a working-tree change by how the code relates, not by which folder it is in:
 * a hunk that calls something another hunk introduces belongs to the same commit. Local and
 * regex-based on purpose (no parser, no AI). Returns null when there is no evidence, so the caller
 * keeps its path-based grouping.
 */

// Folder / file names that say "which layer", not "which feature"
const LAYERS = new Set(
  ('api app apps assets web src lib libs internal pkg cmd ui core server client backend frontend ' +
    'handler handlers service services repository repositories repo controller controllers model models ' +
    'middleware route routes router routers pages page components component views view screens screen ' +
    'utils util helpers helper common shared config main index style styles types type constants ' +
    'data domain usecase usecases widgets providers stores store layout init mod test tests').split(' '),
);

const GENERIC_STEMS = new Set('main index app common base util utils shared core'.split(' '));

const NOT_SYMBOLS = new Set(
  ('main init self this super new nil null true false undefined return func function const class type struct ' +
    'interface import export from default async await error errors string number boolean object array ' +
    'name value data result item items list index test run get set then catch else case break continue ' +
    'while switch package public private protected static final void var let props state').split(' '),
);

const MAX_FILES_PER_LINK = 6; // used by more files than this = a shared helper, not a feature link
const BIG_COMPONENT_FILES = 8; // beyond this, a chain of links is split where it is thinnest

const extOf = (p) => (p.match(/\.([A-Za-z0-9]+)$/)?.[1] || '').toLowerCase();
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);

const plainStem = (relPath) =>
  baseOf(String(relPath || '')).replace(/^\+/, '').replace(/\.[A-Za-z0-9]+$/, '').replace(/[._-](test|spec|d|min)$/i, '').toLowerCase();

/** "api/service/pendaftar_service_test.go" → "pendaftar"; '' for layer names such as main or index. */
export function featureStem(relPath) {
  let s = baseOf(String(relPath || '')).replace(/^\+/, '').replace(/\.[A-Za-z0-9]+$/, '');
  s = s.replace(/[._-](test|spec|d|min)$/i, '');
  const full = s;
  s = s.replace(/([._-](handler|service|repository|repo|controller|model|view|page|screen|store|provider)s?)$/i, '');
  s = s.replace(/(Handler|Service|Repository|Controller|Model|View|Page|Screen|Store|Provider|Widget)$/, '');
  // "services_view" is about services; a bare "services" folder or file only names a layer
  const suffixed = s !== full;
  s = s.toLowerCase();
  if (!s || s.length < 3 || GENERIC_STEMS.has(s)) return '';
  if (!suffixed && (LAYERS.has(s) || NOT_SYMBOLS.has(s))) return '';
  return s;
}

const STYLE_EXT = new Set(['css', 'scss', 'sass', 'less']);
const ESM_EXT = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'svelte', 'vue']);
const IMPORT_LINE_RE = /^\s*(import\b|export\s+[*{][^=]*\bfrom\b|\}\s*from\s+['"])/;

function stripNoise(line) {
  return line
    .replace(/\/\*.*?\*\//g, ' ')
    .replace(/(^|\s)\/\/.*$/, '$1')
    .replace(/^\s*[#*].*$/, ' ')
    .replace(/`([^`]*)`/g, (_m, inner) => (inner.match(/\$\{[^}]*\}/g) || []).join(' '))
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
}

const DECL_RES = [
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*[([]/, // Go
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum|trait|struct|type|mixin|extension)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var|final)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
  /^\s*(?:(?:public|private|protected|static)\s+)+(?:function\s+)?(?:[\w<>?[\], ]+\s+)?([A-Za-z_]\w*)\s*\(/,
  /^\s*(?:Future<[^>]*>|Widget|void|String|int|bool|double)\s+([A-Za-z_]\w*)\s*\(/, // Dart
];

/** Declarations on one line: { name, local, sig } */
function declarations(line, ext) {
  const out = [];
  const indented = /^\s/.test(line);
  const sig = line.trim();
  for (const re of DECL_RES) {
    const m = line.match(re);
    if (m) {
      const isVar = /^\s*(?:export\s+)?(?:const|let|var|final)\s/.test(line);
      // Another ES module can only see what is exported
      const hidden = ESM_EXT.has(ext) && !indented && !/^export\s/.test(line);
      out.push({ name: m[1], local: (indented && isVar) || hidden, sig });
      break;
    }
  }
  const short = line.match(/^\s+([A-Za-z_]\w*)(?:\s*,\s*[A-Za-z_]\w*)*\s*:=/); // Go locals
  if (short) out.push({ name: short[1], local: true, sig });
  const imp = line.match(/^\s*import\s+(?:type\s+)?(.+?)\s+from\s+['"]/); // JS / Svelte imports
  if (imp) for (const n of imp[1].replace(/[{}*]/g, ' ').split(',')) {
    const name = n.trim().split(/\s+as\s+/).pop();
    if (/^[A-Za-z_$][\w$]*$/.test(name || '')) out.push({ name, local: true, sig });
  }
  const goImp = ext === 'go' && line.match(/^\s*(?:import\s+)?(?:([A-Za-z_]\w*)\s+)?"[^"]*\/([A-Za-z_]\w*)"\s*$/);
  if (goImp) out.push({ name: goImp[1] || goImp[2], local: true, sig });
  const table = line.match(/\b(?:create\s+table|alter\s+table)\s+(?:if\s+not\s+exists\s+)?["`]?(?:\w+\.)?([A-Za-z_]\w*)/i);
  if (table) out.push({ name: `sql:${table[1].toLowerCase()}`, local: false, sig });
  if (STYLE_EXT.has(ext) || /[{,]\s*$/.test(line)) {
    if (/^\s*[.#&:[a-z*]/i.test(line) && /[{,]\s*$/.test(line)) {
      // Only the class a rule starts with is "its" class; `.tree .btn-sm` does not define .btn-sm
      for (const part of line.split(',')) {
        const m = part.match(/^\s*\.([A-Za-z_][\w-]*-[\w-]+)/);
        if (m) out.push({ name: `css:${m[1]}`, local: false, sig });
      }
    }
  }
  return out;
}

/** Names used on one line: { name, qualifier } */
function references(line) {
  const out = [];
  for (const m of line.matchAll(/(?:class(?:Name)?\s*=\s*|classList\.\w+\(\s*)["'`{]([^"'`}]*)/g)) {
    for (const c of m[1].split(/\s+/)) if (c.includes('-')) out.push({ name: `css:${c}`, qualifier: '' });
  }
  for (const m of line.matchAll(/\bclass:([A-Za-z_][\w-]*-[\w-]+)/g)) out.push({ name: `css:${m[1]}`, qualifier: '' });
  if (/\b(select|insert|update|delete)\b/i.test(line)) {
    for (const m of line.matchAll(/\b(?:from|into|update|join)\s+["`]?(?:\w+\.)?([A-Za-z_]\w*)/gi)) {
      out.push({ name: `sql:${m[1].toLowerCase()}`, qualifier: '' });
    }
  }
  const code = stripNoise(line);
  for (const m of code.matchAll(/(?:([A-Za-z_$][\w$]*)\s*\.\s*)?([A-Za-z_$][\w$]*)/g)) {
    out.push({ name: m[2], qualifier: m[1] || '' });
    if (m[1]) out.push({ name: m[1], qualifier: '' });
  }
  return out;
}

/** "/pendaftar/export" in a fetch() and in a router registration ties the two together. */
function routesIn(line) {
  return [...line.matchAll(/["'`](\/[a-z0-9_-]+(?:\/[:{]?[a-z0-9_-]+\}?)+)\/?["'`]/gi)].map((m) => m[1].toLowerCase());
}

function analyze(unit) {
  const ext = extOf(unit.relPath);
  const added = unit.added || [];
  const removed = unit.removed || [];
  const before = new Map();
  for (const l of removed) for (const d of declarations(l, ext)) before.set(d.name, d.sig);
  const introduced = [];
  const stillThere = new Set();
  for (const l of added) {
    for (const d of declarations(l, ext)) {
      stillThere.add(d.name);
      if (before.get(d.name) !== d.sig) introduced.push(d);
    }
  }
  const deleted = [...before.keys()].filter((n) => !stillThere.has(n));
  const code = (l) => !IMPORT_LINE_RE.test(l);
  const refs = added.filter(code).flatMap(references);
  const oldRefs = removed.filter(code).flatMap(references);
  // A hunk that only rearranges imports goes where the imported names are used
  const importOnly = added.length > 0 && added.some((l) => IMPORT_LINE_RE.test(l)) &&
    added.every((l) => IMPORT_LINE_RE.test(l) || /^\s*([\w$]+\s*,?)?\s*$/.test(l));
  const routes = new Set([...added, ...removed].flatMap(routesIn));
  return { ext, introduced, deleted, refs, oldRefs, routes, importOnly };
}

/** Unlikely to be a coincidence across files: camelCase, snake_case, or long. */
const distinctive = (name) => name.includes(':') || name.length >= 9 || /[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]/.test(name);
// Case-sensitive: `export` is a keyword, Go's `Export` is a real symbol
const usable = (name) => name.includes(':') || (name.length >= 3 && !NOT_SYMBOLS.has(name));

/** Which definitions a reference can mean; [] when it is too ambiguous to trust. */
function resolve(ref, from, defs, units) {
  const all = defs.filter((d) => d.unit !== from && (!d.local || units[d.unit].relPath === units[from].relPath));
  if (!all.length) return [];
  const sameFile = all.filter((d) => units[d.unit].relPath === units[from].relPath);
  if (sameFile.length) return sameFile;
  if (ref.name.includes(':')) return all;
  const here = dirOf(units[from].relPath);
  if (ref.qualifier) {
    const q = ref.qualifier.toLowerCase();
    const named = all.filter((d) => {
      const p = units[d.unit].relPath;
      return baseOf(dirOf(p)).toLowerCase() === q || baseOf(p).replace(/\.[^.]+$/, '').toLowerCase() === q;
    });
    if (named.length) return named;
    return all.length === 1 && distinctive(ref.name) ? all : [];
  }
  const near = all.filter((d) => dirOf(units[d.unit].relPath) === here);
  // A Go package is its folder: every name is visible there and nowhere else without a qualifier
  if (extOf(units[from].relPath) === 'go') return near;
  if (!distinctive(ref.name)) return [];
  if (near.length) return near;
  return all.length === 1 ? all : [];
}

/**
 * Greedy modularity clustering: a large change where everything touches something is still several
 * features, joined by a few thin links. edges: [{ a, b, w }]; returns arrays of node ids.
 */
function communities(ids, edges) {
  const owner = new Map(ids.map((i) => [i, i]));
  const members = new Map(ids.map((i) => [i, [i]]));
  const degree = new Map(ids.map((i) => [i, 0]));
  let total = 0;
  for (const { a, b, w } of edges) {
    degree.set(a, degree.get(a) + w);
    degree.set(b, degree.get(b) + w);
    total += w;
  }
  while (total > 0) {
    const between = new Map();
    for (const { a, b, w } of edges) {
      const x = owner.get(a);
      const y = owner.get(b);
      if (x === y) continue;
      const key = x < y ? `${x} ${y}` : `${y} ${x}`;
      between.set(key, (between.get(key) || 0) + w);
    }
    let best = null;
    let gain = 0;
    for (const [key, w] of between) {
      const [x, y] = key.split(' ').map(Number);
      const g = w / total - (degree.get(x) * degree.get(y)) / (2 * total * total);
      if (g > gain) {
        gain = g;
        best = [x, y];
      }
    }
    if (!best) break;
    const [x, y] = best;
    for (const i of members.get(y)) owner.set(i, x);
    members.get(x).push(...members.get(y));
    members.delete(y);
    degree.set(x, degree.get(x) + degree.get(y));
  }
  return [...members.values()];
}

/**
 * units: [{ relPath, hunkId, scope, follower, isNew, churn, added: [], removed: [] }]
 *   scope = path-based group the unit is in now; follower = tests/docs/config, which join a group
 *   but never tie two groups together.
 * Returns [{ scope, units: [index] }] in a safe commit order, or null.
 */
export function groupByRelations(units) {
  if (!Array.isArray(units) || units.length < 2) return null;
  const info = units.map(analyze);
  units = units.map((u, i) => (info[i].importOnly ? { ...u, follower: true } : u));
  const defs = new Map();
  const gone = new Map();
  info.forEach((a, i) => {
    for (const d of a.introduced) {
      if (!usable(d.name)) continue;
      if (!defs.has(d.name)) defs.set(d.name, []);
      defs.get(d.name).push({ unit: i, local: d.local });
    }
    for (const name of a.deleted) {
      if (!usable(name)) continue;
      if (!gone.has(name)) gone.set(name, []);
      gone.get(name).push({ unit: i, local: false });
    }
  });

  const links = []; // { user, provider, name }
  info.forEach((a, i) => {
    for (const [index, refs] of [[defs, a.refs], [gone, a.oldRefs]]) {
      for (const ref of refs) {
        const found = index.get(ref.name);
        if (found) for (const d of resolve(ref, i, found, units)) links.push({ user: i, provider: d.unit, name: ref.name });
      }
    }
  });
  const byRoute = new Map();
  info.forEach((a, i) => {
    for (const r of a.routes) {
      if (!byRoute.has(r)) byRoute.set(r, []);
      byRoute.get(r).push(i);
    }
  });
  for (const [route, ids] of byRoute) for (const i of ids.slice(1)) links.push({ user: i, provider: ids[0], name: `route:${route}` });

  // A name used all over the change is shared plumbing: keep its users apart, commit it first
  const users = new Map();
  for (const l of links) {
    const key = `${l.provider}\u0000${l.name}`;
    if (!users.has(key)) users.set(key, new Set());
    users.get(key).add(units[l.user].relPath);
  }
  const isHub = (l) => users.get(`${l.provider}\u0000${l.name}`).size > MAX_FILES_PER_LINK;

  const parent = units.map((_u, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => {
    parent[find(a)] = find(b);
  };
  const tied = new Set();
  for (const l of links) {
    if (units[l.user].follower || units[l.provider].follower || isHub(l)) continue;
    union(l.user, l.provider);
    tied.add(l.user);
    tied.add(l.provider);
  }

  const comps = new Map(); // root -> Set of unit indexes
  for (const i of tied) {
    const r = find(i);
    if (!comps.has(r)) comps.set(r, new Set());
    comps.get(r).add(i);
  }
  const fileCount = (set) => new Set([...set].map((i) => units[i].relPath)).size;
  const groups = [];
  for (const comp of comps.values()) {
    if (fileCount(comp) <= BIG_COMPONENT_FILES) {
      groups.push(comp);
      continue;
    }
    const edges = links
      .filter((l) => l.user !== l.provider && comp.has(l.user) && comp.has(l.provider) && !isHub(l))
      // A name many places use says less about which feature a place belongs to
      .map((l) => ({ a: l.user, b: l.provider, w: 1 / users.get(`${l.provider}\u0000${l.name}`).size }));
    for (const ids of communities([...comp], edges)) groups.push(new Set(ids));
  }
  const home = new Map();
  groups.forEach((g) => g.forEach((i) => home.set(i, g)));
  const put = (i, g) => {
    g.add(i);
    home.set(i, g);
  };

  // Same feature name across layers (handler/pendaftar + repository/pendaftar) without a visible call
  const loose = () => units.map((_u, i) => i).filter((i) => !home.has(i) && !units[i].follower);
  const stems = units.map((u) => featureStem(u.relPath));
  for (const i of loose()) {
    if (!stems[i]) continue;
    const owners = groups.filter((g) => [...g].some((j) => stems[j] === stems[i]));
    if (owners.length === 1) put(i, owners[0]);
  }
  const byStem = new Map();
  for (const i of loose()) {
    if (!stems[i]) continue;
    if (!byStem.has(stems[i])) byStem.set(stems[i], []);
    byStem.get(stems[i]).push(i);
  }
  for (const ids of byStem.values()) {
    if (new Set(ids.map((i) => dirOf(units[i].relPath))).size < 2) continue;
    const g = new Set();
    groups.push(g);
    ids.forEach((i) => put(i, g));
  }
  // An unexplained hunk stays with the rest of its file
  for (const i of loose()) {
    if (!LAYERS.has(String(units[i].scope).toLowerCase())) continue;
    const owners = [...new Set(units.map((u, j) => (u.relPath === units[i].relPath ? home.get(j) : null)).filter(Boolean))];
    if (owners.length === 1) put(i, owners[0]);
  }
  if (!groups.length) return null;

  // Components that the path grouping already called one specific feature stay one commit
  const featureScopes = (g) => new Set([...g].map((i) => String(units[i].scope).toLowerCase()).filter((s) => !LAYERS.has(s)));
  for (let a = 0; a < groups.length; a++) {
    for (let b = groups.length - 1; b > a; b--) {
      const scopes = featureScopes(groups[a]);
      if (![...featureScopes(groups[b])].some((s) => scopes.has(s))) continue;
      if (fileCount(new Set([...groups[a], ...groups[b]])) > BIG_COMPONENT_FILES) continue;
      groups[b].forEach((i) => put(i, groups[a]));
      groups.splice(b, 1);
    }
  }

  const nameOf = (g) => {
    const seen = new Map(); // stem -> { files, isNew, churn }
    for (const i of g) {
      if (!stems[i] || units[i].follower) continue;
      const s = seen.get(stems[i]) || { files: new Set(), isNew: false, churn: 0 };
      s.files.add(units[i].relPath);
      s.isNew ||= Boolean(units[i].isNew);
      s.churn += units[i].churn || 0;
      seen.set(stems[i], s);
    }
    const best = [...seen].sort((a, b) => b[1].files.size - a[1].files.size || b[1].isNew - a[1].isNew || b[1].churn - a[1].churn)[0];
    if (best) return best[0];
    const biggest = [...g].sort((a, b) => (units[b].churn || 0) - (units[a].churn || 0))[0];
    return units[biggest].scope;
  };
  // Groups that end up with the same name are one topic; two commits called the same help nobody
  let named = [];
  for (const g of groups) {
    const scope = nameOf(g);
    const same = named.find((n) => n.scope === scope);
    if (same) g.forEach((i) => put(i, same.set));
    else named.push({ scope, set: g });
  }

  // Followers join what they use most; leftovers keep their path-based group
  const leftovers = new Map();
  for (let i = 0; i < units.length; i++) {
    if (home.has(i)) continue;
    let target = null;
    if (units[i].follower) {
      const mine = plainStem(units[i].relPath);
      // test/services.test.mjs belongs with services.mjs even though "services" alone names a layer
      const score = named.map(
        (n) => links.filter((l) => (l.user === i && n.set.has(l.provider)) || (l.provider === i && n.set.has(l.user))).length +
          ([...n.set].some((j) => !units[j].follower && plainStem(units[j].relPath) === mine) ? 1000 : 0),
      );
      const top = Math.max(0, ...score);
      if (top > 0) target = named[score.indexOf(top)];
    }
    target ||= named.find((n) => n.scope === units[i].scope) ||
      named.find((n) => [...n.set].some((j) => stems[j] === String(units[i].scope).toLowerCase()));
    if (target) {
      put(i, target.set);
      continue;
    }
    if (!leftovers.has(units[i].scope)) leftovers.set(units[i].scope, new Set());
    leftovers.get(units[i].scope).add(i);
  }

  // Too weak to split something the path grouping saw as one feature
  if (named.length === 1 && new Set(units.map((u) => u.scope)).size === 1) return null;
  named = [...named, ...[...leftovers].map(([scope, set]) => ({ scope, set }))];

  const churn = (n) => [...n.set].reduce((sum, i) => sum + (units[i].churn || 0), 0);
  named.sort((a, b) => churn(b) - churn(a) || String(a.scope).localeCompare(String(b.scope)));
  // Whoever provides something shared goes before those who use it
  const ordered = [];
  const visiting = new Set();
  const visit = (n) => {
    if (ordered.includes(n) || visiting.has(n)) return;
    visiting.add(n);
    for (const l of links) {
      if (!n.set.has(l.user) || n.set.has(l.provider)) continue;
      const dep = named.find((m) => m.set.has(l.provider));
      if (dep) visit(dep);
    }
    ordered.push(n);
  };
  named.forEach(visit);
  return ordered.map((n) => ({ scope: n.scope, units: [...n.set].sort((a, b) => a - b) }));
}
