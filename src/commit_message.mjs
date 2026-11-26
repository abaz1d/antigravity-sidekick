// Local commit message generation (no AI): heuristics over the diff plus what the repository's
// own history says about types, scopes and style. Pure functions except commitWarnings (stat).
import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

const GENERIC_ROOT_DIRS = new Set([
  'src',
  'lib',
  'app',
  'pkg',
  'internal',
  'cmd',
  'packages',
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'bin',
  'scripts',
]);

const GENERIC_LAYER_DIRS = new Set([
  'ui',
  'components',
  'views',
  'pages',
  'screens',
  'features',
  'modules',
  'domains',
  'services',
  'controllers',
  'models',
  'routes',
  'handlers',
  'hooks',
  'utils',
  'helpers',
  'widgets',
  'store',
  'state',
  'core',
  'common',
  'shared',
]);

const GENERIC_STEMS = new Set([
  'index',
  'main',
  'app',
  'styles',
  'style',
  'template',
  'layout',
  'types',
  'constants',
  'utils',
  'helpers',
  'shared',
  'common',
  'config',
  'readme',
]);

const LAYER_SUFFIX_RE =
  /[-_.](?:view|views|client|service|controller|model|route|routes|handler|handlers|component|page|screen|widget|drawer|tab|tabs|modal|dialog|panel|store|state|slice|hook|hooks|util|utils|helper|helpers|manager|provider|repo|repository|cli|menubar)$/i;

const isDocFile = (p) =>
  /(^|\/)(readme|changelog|license|contributing|docs\/)/i.test(p) || /\.(md|mdx|txt)$/i.test(p);

const isTestFile = (p) =>
  /(^|\/)(test|tests|__tests__|spec|specs|integration_test)\//i.test(p) ||
  /[._-](test|spec|e2e)\.[a-z0-9]+$/i.test(p) ||
  /(^|\/)test_[^/]+\.py$/i.test(p) ||
  /Tests?\.(swift|kt|java|cs|m)$/.test(p);

const isStyleFile = (p) => /\.(css|scss|sass|less)$/i.test(p);

const isBuildOrConfigFile = (p) =>
  /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|tsconfig.*\.json|\.eslintrc.*|\.prettierrc.*|dockerfile|makefile|mise\.toml|\.gitignore|mcp_config\.json|plugin\.json|\.github\/)/i.test(
    p,
  );

const isNoiseDiffFile = (p) =>
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|composer\.lock|cargo\.lock|gemfile\.lock|poetry\.lock)$/i.test(
    p,
  ) ||
  /(^|\/)(dist|build|\.next|\.nuxt|coverage)\//i.test(p) ||
  /\.(min\.(js|css)|map|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|pdf|zip|dmg)$/i.test(p);

function normalizeScopeName(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 24);
}

export function inferFeatureArea(relPath) {
  const norm = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (isDocFile(norm)) return 'docs';
  if (isBuildOrConfigFile(norm)) {
    if (/^\.github\//i.test(norm)) return 'ci';
    if (/(^|\/)(package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb)$/i.test(norm)) return 'deps';
    return 'config';
  }

  const parts = norm.split('/').filter(Boolean);
  const file = parts[parts.length - 1] || '';
  const rawStem = basename(file, extname(file))
    .replace(/\.(test|spec|d|min)$/i, '')
    .replace(/[-_](test|spec)$/i, '');

  const dirParts = parts.slice(0, -1);
  let idx = 0;
  while (idx < dirParts.length && GENERIC_ROOT_DIRS.has(dirParts[idx].toLowerCase())) {
    idx++;
  }

  if (idx < dirParts.length) {
    const seg = dirParts[idx].toLowerCase();
    if ((seg === 'features' || seg === 'modules' || seg === 'domains') && idx + 1 < dirParts.length) {
      const feat = normalizeScopeName(dirParts[idx + 1]);
      if (feat) return feat;
    }
    if (!GENERIC_LAYER_DIRS.has(seg)) {
      const feat = normalizeScopeName(dirParts[idx]);
      if (feat) return feat;
    }
  }

  const strippedStem = rawStem.replace(LAYER_SUFFIX_RE, '');
  const candidate = normalizeScopeName(strippedStem || rawStem);
  if (candidate && !GENERIC_STEMS.has(candidate)) {
    return candidate;
  }

  if (idx < dirParts.length) {
    const layer = normalizeScopeName(dirParts[idx]);
    if (layer) return layer;
  }

  const fallbackStem = normalizeScopeName(rawStem);
  if (fallbackStem && fallbackStem !== 'index') return fallbackStem;
  return 'core';
}

export function parseNumstatZ(stdout) {
  const numstat = {};
  if (!stdout) return numstat;
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const del = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    let rel = parts.slice(2).join('\t');
    if (rel === '' && i + 2 < tokens.length) {
      // Rename in `git diff --numstat -z`: "<add>\t<del>\t\0<old>\0<new>\0"
      rel = tokens[i + 2];
      i += 2;
    }
    if (rel) numstat[rel] = { add, del };
  }
  return numstat;
}

export function splitDiffByFile(patchText) {
  const byFile = new Map();
  if (!patchText) return byFile;
  const sections = patchText.split(/(?=^diff --git )/m);
  for (const sec of sections) {
    if (!sec.startsWith('diff --git ')) continue;
    const nl = sec.indexOf('\n');
    const firstLine = nl >= 0 ? sec.slice(0, nl) : sec;
    const plusMatch = sec.match(/^\+\+\+ b\/(.+)$/m);
    const minusMatch = sec.match(/^--- a\/(.+)$/m);
    let rel = plusMatch ? plusMatch[1].trim() : minusMatch ? minusMatch[1].trim() : '';
    if (!rel) {
      const m = firstLine.match(/^diff --git a\/.+ b\/(.+)$/);
      if (m) rel = m[1].trim();
    }
    if (rel) byFile.set(rel, sec);
  }
  return byFile;
}

function fileChurn(relPath, numstat) {
  const st = numstat[relPath];
  return st ? st.add + st.del : 0;
}

export function filePriority(relPath) {
  if (isNoiseDiffFile(relPath)) return 0;
  if (isBuildOrConfigFile(relPath)) return 1;
  if (isDocFile(relPath)) return 2;
  if (isTestFile(relPath)) return 3;
  return 4;
}

export function sortFilesByImpact(files, numstat) {
  return [...files].sort((a, b) => {
    const prioDiff = filePriority(b.relPath) - filePriority(a.relPath);
    if (prioDiff !== 0) return prioDiff;
    const churnDiff = fileChurn(b.relPath, numstat) - fileChurn(a.relPath, numstat);
    if (churnDiff !== 0) return churnDiff;
    return a.relPath.localeCompare(b.relPath);
  });
}

export function buildPrioritizedDiffExcerpt(files, numstat, diffByFile, maxChars = 14000) {
  const ordered = sortFilesByImpact(files, numstat);
  const nonNoise = ordered.filter((f) => !isNoiseDiffFile(f.relPath));
  const pool = nonNoise.length > 0 ? nonNoise : ordered;
  const perFileCap =
    pool.length > 1 ? Math.max(2400, Math.floor(maxChars / Math.min(pool.length, 3))) : maxChars;
  const parts = [];
  let total = 0;
  for (const f of pool) {
    const patch = diffByFile.get(f.relPath);
    if (!patch) continue;
    const remaining = maxChars - total;
    if (remaining <= 120) break;
    const limit = Math.min(remaining, perFileCap);
    const chunk = patch.length > limit ? `${patch.slice(0, limit)}\n` : patch;
    parts.push(chunk);
    total += chunk.length;
  }
  return parts.join('\n');
}

function extractSymbolsFromDiff(diffText) {
  const exportedRaw = [];
  const internalRaw = [];
  const addedSeen = new Set();
  const removedSeen = new Set();
  const hunkSeen = new Set();
  const hunkModified = [];
  const patterns = [
    /^([+-])\s{0,2}(?:(export)\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]{2,})\s*\(/,
    /^([+-])\s{0,2}(?:(export|public|open)\s+(?:default\s+)?)?(?:abstract\s+|final\s+|internal\s+)?class\s+([A-Za-z_$][\w$]{2,})\b/,
    /^([+-])\s{0,2}(?:(export)\s+)?(?:const|let)\s+([A-Za-z_$][\w$]{2,})\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    /^([+-])\s*(server\.registerTool|registerAppTool)\(\s*(?:server\s*,\s*)?['"`]([^'"`]+)['"`]/,
    /^([+-])\s{0,4}(?:async\s+)?(def)\s+([A-Za-z_][\w]{2,})\s*\(/,
    /^([+-])\s{0,4}(?:(?:(public|open)|private|internal|fileprivate|static|override)\s+)*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][\w]{2,})\s*[<(]/,
    /^([+-])\s{0,4}(?:(pub)(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]{2,})\s*[<(]/,
    /^([+-])\s{0,4}(?:(?:(public)|private|protected|internal|override|suspend)\s+)*fun\s+([A-Za-z_][\w]{2,})\s*[<(]/,
    /^([+-])\s{0,2}(?:(export)\s+)?(?:declare\s+)?(?:interface|enum|type)\s+([A-Za-z_$][\w$]{2,})\b/,
    /^([+-])type\s+(()[A-Z][\w]{2,})\s+(?:struct|interface)\b/,
    /^([+-])\s{2,4}(?:(?:static|@override)\s+)*(?:Future<[^>]*>|Stream<[^>]*>|void|Widget|bool|int|double|String)\s+(()[a-zA-Z_][\w]{2,})\s*\(/,
    /^([+-])\s*(export)\s+let\s+([A-Za-z_$][\w$]{2,})\b/,
  ];
  const hunkRx =
    /^@@ [^@]+ @@\s*(?:export\s+)?(?:async\s+)?(?:function|class|def|func|fn|fun)\s+(?:\([^)]+\)\s*)?([A-Za-z_$][\w$]{2,})/;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('@@ ')) {
      const hm = line.match(hunkRx);
      if (hm && hm[1] && !hunkSeen.has(hm[1])) {
        hunkSeen.add(hm[1]);
        hunkModified.push(hm[1]);
      }
      continue;
    }
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    const prefix = line[0];
    if (prefix !== '+' && prefix !== '-') continue;
    for (const rx of patterns) {
      const m = line.match(rx);
      const isPublic = Boolean(m?.[2] && m[2] !== 'def');
      const name = m?.[3];
      if (name) {
        if (prefix === '-') {
          removedSeen.add(name);
        } else if (!addedSeen.has(name)) {
          addedSeen.add(name);
          if (isPublic) exportedRaw.push(name);
          else internalRaw.push(name);
        }
        break;
      }
    }
  }

  const GENERIC = /^(add|get|set|run|init|main|new|handle|handler|update|render|load|save|start|stop|test|setup|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|default|index|value|data|item|props|state|config|options|callback|helper|util|utils|build|create|remove|delete|fetch|parse|format|toString|equals|hashCode|dispose|didChangeDependencies|initState|createState)$/;
  const orderedRaw = [...exportedRaw, ...internalRaw].filter((n) => !GENERIC.test(n));
  const added = [];
  const modified = [];
  const modSeen = new Set();
  for (const name of orderedRaw) {
    if (removedSeen.has(name)) {
      if (!modSeen.has(name)) {
        modSeen.add(name);
        modified.push(name);
      }
    } else if (added.length < 6) {
      added.push(name);
    }
  }
  for (const name of hunkModified) {
    if (!addedSeen.has(name) && !modSeen.has(name) && modified.length < 6) {
      modSeen.add(name);
      modified.push(name);
    }
  }
  return { added, modified };
}

function truncateSubject(subject, maxLen = 72) {
  if (subject.length <= maxLen) return subject;
  const cut = subject.slice(0, maxLen - 3);
  const lastBreak = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf(','));
  if (lastBreak > Math.floor(maxLen * 0.5)) {
    const clean = cut
      .slice(0, lastBreak)
      .replace(/[,:\s-]+$/, '')
      .replace(/\s+(?:and|in|of|to|for|with|on|from)$/i, '');
    return `${clean}...`;
  }
  return `${cut.trimEnd()}...`;
}

function isUnderUiDir(relPath) {
  return /(^|\/)(ui|components|views|pages|screens|styles)\//i.test(relPath);
}

export function groupFilesByFeature(files, numstat = {}) {
  const byArea = new Map();
  for (const f of files) {
    const area = inferFeatureArea(f.relPath);
    if (!byArea.has(area)) byArea.set(area, []);
    byArea.get(area).push(f);
  }

  const makeGroup = (scope, list) => {
    let add = 0;
    let del = 0;
    for (const f of list) {
      const st = numstat[f.relPath];
      if (st) {
        add += st.add;
        del += st.del;
      }
    }
    return {
      id: scope,
      scope,
      files: sortFilesByImpact(list, numstat),
      add,
      del,
      churn: add + del,
    };
  };

  let groups = [...byArea.entries()].map(([scope, list]) => makeGroup(scope, list));
  groups.sort((a, b) => b.churn - a.churn || b.files.length - a.files.length || a.scope.localeCompare(b.scope));

  // Consolidate tiny single-file spillover groups when changes span many areas
  const majorCount = groups.filter((g) => g.files.length >= 2 || g.churn >= 80).length;
  if (groups.length > 4 || (majorCount >= 2 && groups.some((g) => g.files.length === 1 && g.churn <= 25))) {
    const kept = [];
    const uiBucket = [];
    const miscBucket = [];
    const hasUiGroup = groups.some((g) => g.scope === 'ui');

    for (const g of groups) {
      const isTinySpillover =
        g.files.length === 1 &&
        g.churn <= 25 &&
        !['docs', 'ci', 'deps', 'config'].includes(g.scope);
      if (isTinySpillover && (groups.length > 4 || majorCount >= 2)) {
        if (hasUiGroup && isUnderUiDir(g.files[0].relPath)) {
          uiBucket.push(...g.files);
        } else {
          miscBucket.push(...g.files);
        }
      } else {
        kept.push(g);
      }
    }

    if (uiBucket.length > 0) {
      const uiGroup = kept.find((g) => g.scope === 'ui');
      if (uiGroup) {
        uiGroup.files = sortFilesByImpact([...uiGroup.files, ...uiBucket], numstat);
        for (const f of uiBucket) {
          const st = numstat[f.relPath];
          if (st) {
            uiGroup.add += st.add;
            uiGroup.del += st.del;
            uiGroup.churn += st.add + st.del;
          }
        }
      } else {
        miscBucket.push(...uiBucket);
      }
    }

    if (miscBucket.length > 0) {
      const coreGroup = kept.find((g) => g.scope === 'core' || g.scope === 'server');
      if (coreGroup && kept.length >= 4) {
        coreGroup.files = sortFilesByImpact([...coreGroup.files, ...miscBucket], numstat);
        for (const f of miscBucket) {
          const st = numstat[f.relPath];
          if (st) {
            coreGroup.add += st.add;
            coreGroup.del += st.del;
            coreGroup.churn += st.add + st.del;
          }
        }
      } else {
        kept.push(makeGroup(miscBucket.length === 1 ? inferFeatureArea(miscBucket[0].relPath) : 'core', miscBucket));
      }
    }

    groups = kept.sort(
      (a, b) => b.churn - a.churn || b.files.length - a.files.length || a.scope.localeCompare(b.scope),
    );
  }

  return groups;
}

export function makeBatchId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}`;
  const suffix = randomBytes(2).toString('hex');
  return `${stamp}-${suffix}`;
}

export function appendTrailer(message, trailer) {
  if (!trailer) return message;
  const trimmed = message.trim();
  if (trimmed.includes(trailer)) return trimmed;
  return `${trimmed}\n\n${trailer}`;
}

// ---- Commit message generation --------------------------------------------------------------

const SECRET_FILE_RE =
  /(^|\/)(\.env(?!\.(?:example|sample|template|dist)$)(?:\.[\w.-]+)?|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials(?:\.[\w-]+)?\.json|secrets?\.(?:json|ya?ml|toml)|service-account[\w-]*\.json)$|\.(pem|key|p12|pfx|keystore|jks|kdbx|ovpn)$/i;

export const isSecretFile = (p) => SECRET_FILE_RE.test(String(p || '').replace(/\\/g, '/'));

const UNUSUAL_FILE_RE = /\.(patch|diff|orig|rej|log|tmp|swp|swo|bak)$|(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$|(^|\/)(node_modules|coverage|\.next|\.nuxt|\.svelte-kit|__pycache__)\//i;

const LANG_TEXT = {
  en: { add: 'add', update: 'update', remove: 'remove', rename: 'rename', fix: 'fix', resolve: 'resolve conflicts in', and: 'and', more: (n) => `${n} more`, files: (n) => `${n} file${n === 1 ? '' : 's'}`, andMoreFiles: (n) => `...and ${n} more file${n === 1 ? '' : 's'}` },
  id: { add: 'tambah', update: 'perbarui', remove: 'hapus', rename: 'ganti nama', fix: 'perbaiki', resolve: 'selesaikan konflik di', and: 'dan', more: (n) => `${n} lainnya`, files: (n) => `${n} file`, andMoreFiles: (n) => `...dan ${n} file lainnya` },
};

const ID_WORDS_RE = /\b(tambah|menambahkan|perbaiki|memperbaiki|perbarui|memperbarui|ubah|mengubah|hapus|menghapus|ganti|untuk|dan|yang|dengan|pada|agar|supaya|halaman|fitur)\b/i;

export function detectCommitLanguage(recentSubjects = [], preferred = 'auto') {
  if (preferred === 'en' || preferred === 'id') return preferred;
  const subjects = recentSubjects.filter(Boolean);
  if (!subjects.length) return 'en';
  const hits = subjects.filter((s) => ID_WORDS_RE.test(s)).length;
  return hits >= 2 || hits / subjects.length >= 0.4 ? 'id' : 'en';
}

/** Ticket reference from the branch name: feature/PLY-123-login → PLY-123; 123-fix-login → #123 (GitLab issue branches). */
export function ticketFromBranch(branch) {
  const b = String(branch || '');
  const jira = b.match(/(?:^|[/_-])([A-Z][A-Z0-9]{1,9}-\d{1,7})(?=$|[/_-])/);
  if (jira) return { ref: jira[1], trailer: `Refs: ${jira[1]}` };
  const issue = b.match(/^(?:[\w.-]+\/)?(\d{1,7})-[a-z0-9]/i);
  if (issue) return { ref: `#${issue[1]}`, trailer: `Refs #${issue[1]}` };
  return null;
}

function humanizeFileName(relPath) {
  const name = basename(relPath, extname(relPath)).replace(/\.(test|spec|d|min)$/i, '');
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_.]+/g, ' ')
    .trim()
    .toLowerCase();
}

function joinList(items, lang) {
  const t = LANG_TEXT[lang] || LANG_TEXT.en;
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${t.and} ${items[items.length - 1]}`;
}

const META_SCOPES = new Set(['docs', 'ci', 'deps', 'config']);

function isCodeFile(f) {
  return !isTestFile(f.relPath) && !isDocFile(f.relPath) && !isNoiseDiffFile(f.relPath) && !isBuildOrConfigFile(f.relPath);
}

/** What a set of files did: { verb, items, phrase } — new symbols first, then new files, changed symbols, file names. */
function describeChange(allFiles, diffByFile, lang, type) {
  const t = LANG_TEXT[lang] || LANG_TEXT.en;
  // When code and its tests change together, the code says what the commit does
  const nonTest = allFiles.filter((f) => !isTestFile(f.relPath));
  const files = nonTest.length ? nonTest : allFiles;
  const diff = files
    .map((f) => diffByFile.get(f.relPath) || '')
    .join('\n')
    .slice(0, 16000);
  const { added, modified } = extractSymbolsFromDiff(diff);
  if (files.every((f) => f.code === 'D')) {
    const items = files.slice(0, 2).map((f) => f.name);
    if (files.length > 2) items.push(t.more(files.length - 2));
    return { verb: t.remove, items, phrase: `${t.remove} ${joinList(items, lang)}` };
  }
  if (files.every((f) => f.code === '!')) {
    const items = files.slice(0, 2).map((f) => f.name);
    return { verb: t.resolve, items, phrase: `${t.resolve} ${joinList(items, lang)}` };
  }
  if (files.length === 1 && files[0].code === 'R' && !added.length && !modified.length) {
    const f = files[0];
    const from = f.origPath ? basename(f.origPath) : '';
    return { verb: t.rename, items: [f.name], phrase: from ? `${t.rename} ${from} → ${f.name}` : `${t.rename} ${f.name}` };
  }
  const newFiles = files.filter((f) => (f.code === 'A' || f.code === 'U') && isCodeFile(f));
  if (newFiles.length) {
    // A new module says more than the functions inside it ("add search view")
    const nonStyle = newFiles.filter((f) => !isStyleFile(f.relPath));
    const names = [...new Set((nonStyle.length ? nonStyle : newFiles).map((f) => routeName(f.relPath) || humanizeFileName(f.relPath)))];
    // "search" is covered by "search view"
    const items = names.filter((n) => !names.some((o) => o !== n && o.startsWith(`${n} `))).slice(0, 3);
    return { verb: t.add, items, phrase: `${t.add} ${joinList(items, lang)}` };
  }
  if (added.length) {
    const items = added.slice(0, 3);
    return { verb: t.add, items, phrase: `${t.add} ${joinList(items, lang)}` };
  }
  if (modified.length) {
    const verb = type === 'fix' ? t.fix : t.update;
    const items = modified.slice(0, 3);
    return { verb, items, phrase: `${verb} ${joinList(items, lang)}` };
  }
  const verb = type === 'fix' ? t.fix : t.update;
  const items = files.slice(0, 2).map((f) => routeName(f.relPath) || f.name);
  if (files.length > 2) items.push(t.more(files.length - 2));
  return { verb, items, phrase: `${verb} ${joinList(items, lang)}` };
}

function fitPhrase(phrase, describe, maxLen) {
  if (phrase.length <= maxLen) return phrase;
  // Drop list items from the end until it fits, then fall back to truncation
  for (let n = describe.items.length - 1; n >= 1; n--) {
    const shorter = `${describe.verb} ${describe.items.slice(0, n).join(', ')}`;
    if (shorter.length <= maxLen) return shorter;
  }
  return phrase;
}

export function usesConventional(recentSubjects) {
  return (
    recentSubjects.length === 0 ||
    recentSubjects.some((s) => /^(feat|fix|chore|docs|style|refactor|test|perf|build|ci|revert)(\([^)]+\))?!?:/i.test(s))
  );
}

function workingFileSize(root, rel) {
  try {
    return statSync(join(root, rel)).size;
  } catch {
    return 0;
  }
}

/** Warnings shown under the commit box before committing. */
export function commitWarnings(root, files, groups) {
  const warnings = [];
  const secrets = files.filter((f) => f.code !== 'D' && isSecretFile(f.relPath)).map((f) => f.relPath);
  if (secrets.length) warnings.push({ kind: 'secret', files: secrets, text: `Looks like a secrets file: ${secrets.slice(0, 3).join(', ')}` });
  const unusual = files.filter((f) => f.code !== 'D' && UNUSUAL_FILE_RE.test(f.relPath)).map((f) => f.relPath);
  if (unusual.length) warnings.push({ kind: 'unusual', files: unusual, text: `Usually not committed: ${unusual.slice(0, 3).join(', ')}${unusual.length > 3 ? ` +${unusual.length - 3}` : ''}` });
  const large = files.filter((f) => f.code !== 'D' && workingFileSize(root, f.relPath) > 1024 * 1024).map((f) => f.relPath);
  if (large.length) warnings.push({ kind: 'large', files: large, text: `Large file (>1 MB): ${large.slice(0, 2).join(', ')}` });
  const codeGroups = groups.filter((g) => !META_SCOPES.has(g.scope));
  const suggestSplit = codeGroups.length >= 4 && files.length >= 6;
  return { warnings, suggestSplit };
}

// ---- Repo style learning (from `git log --name-status`, trees only: cheap) -------------------

const CONV_RE = /^(?:(\p{Extended_Pictographic}|:[a-z_]+:)\s*)?(\w+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/u;
const KNOWN_TYPES = ['feat', 'fix', 'refactor', 'perf', 'docs', 'test', 'style', 'chore', 'build', 'ci', 'revert'];
const BUMP_RE = /\b(bump|upgrade|update|updated|upgrades?)\b.*\b(from|to|dependenc|deps?|v?\d+\.\d+)|\bdeps?\b|\bdependenc/i;
const RELEASE_RE = /\b(release|version|v\d+\.\d+\.\d+)\b/i;
const GITMOJI_BY_TYPE = { feat: '✨', fix: '🐛', refactor: '♻️', perf: '⚡️', docs: '📝', test: '✅', style: '💄', chore: '🔧', build: '📦', ci: '👷', revert: '⏪' };

export function parseConventional(subject) {
  const m = String(subject || '').match(CONV_RE);
  if (!m) return null;
  const type = m[2].toLowerCase();
  return { emoji: m[1] || '', type, scope: m[3] || '', breaking: Boolean(m[4]), desc: m[5] };
}

function scopeKeysForPath(p) {
  const parts = String(p).split('/');
  const keys = [];
  for (let d = 1; d < parts.length && d <= 8; d++) keys.push({ key: parts.slice(0, d).join('/'), w: d });
  keys.push({ key: p, w: parts.length + 1 });
  return keys;
}

const CI_PATH_RE = /(^|\/)(\.github\/workflows\/|\.gitlab-ci\.yml$|\.circleci\/|azure-pipelines\.ya?ml$|\.travis\.yml$|Jenkinsfile$|bitbucket-pipelines\.yml$)/i;
const MANIFEST_RE = /(^|\/)(package\.json|go\.mod|pubspec\.yaml|requirements[\w.-]*\.txt|pyproject\.toml|Cargo\.toml|composer\.json|Gemfile|build\.gradle(\.kts)?|pom\.xml)$/i;
const LOCK_RE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.sum|pubspec\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock)$/i;

/** Feature tokens for the per-repo type model (paths + status + kinds; no file contents). */
export function typeTokens(files) {
  const t = new Set();
  for (const f of files) {
    const parts = f.relPath.split('/');
    t.add(`d1:${parts.length > 1 ? parts[0] : '.'}`);
    if (parts.length > 2) t.add(`d2:${parts[0]}/${parts[1]}`);
    const ext = extname(f.relPath).toLowerCase();
    if (ext) t.add(`e:${ext}`);
    t.add(`s:${f.code === 'U' ? 'A' : f.code}`);
    if (parts.some((x) => /^(examples?|demo|samples?|playground|example_app)$/i.test(x))) t.add('k:example');
    if (parts.some((x) => /^(ios|android|macos|windows|linux|web)$/.test(x))) t.add('k:platform');
    if (isTestFile(f.relPath)) t.add('k:test');
    else if (isDocFile(f.relPath)) t.add('k:doc');
    else if (CI_PATH_RE.test(f.relPath)) t.add('k:ci');
    else if (MANIFEST_RE.test(f.relPath) || LOCK_RE.test(f.relPath)) t.add('k:dep');
    else if (isStyleFile(f.relPath)) t.add('k:css');
    else if (isBuildOrConfigFile(f.relPath)) t.add('k:cfg');
    else t.add('k:code');
  }
  const n = files.length;
  t.add(`n:${n === 1 ? '1' : n <= 3 ? '2-3' : n <= 9 ? '4-9' : '10+'}`);
  const kinds = [...t].filter((x) => x.startsWith('k:'));
  if (kinds.length === 1) t.add(`only:${kinds[0].slice(2)}`);
  return [...t];
}

/**
 * Learns how this repository writes commit messages from `git log -n N --no-merges
 * --format=%x1e%s --name-status` output.
 */
export function learnRepoStyle(logText) {
  const style = {
    n: 0,
    conventional: 0,
    scoped: 0,
    capitalized: 0,
    gitmoji: 0,
    periods: 0,
    ticketPrefixed: 0,
    ticketPrefixFormat: '',
    typeCount: {},
    tokenCount: {},
    vocab: new Set(),
    pathScopes: new Map(),
    pathScoped: new Map(), // dir key -> [scoped commits, all commits]
    backticks: 0,
    scopes: new Map(),
    bumpPrefix: new Map(),
    releasePrefix: new Map(),
  };
  if (!logText) return style;
  for (const chunk of logText.split('\x1e')) {
    const lines = chunk.split('\n').filter((l) => l.trim());
    if (!lines.length) continue;
    const subject = lines[0].trim();
    const files = [];
    for (const l of lines.slice(1)) {
      const parts = l.split('\t');
      if (parts.length < 2 || !/^[AMDRCTU]\d*$/.test(parts[0])) continue;
      const code = parts[0][0];
      files.push({ code: code === 'C' ? 'A' : code, relPath: parts[parts.length - 1] });
    }
    style.n++;
    const ticket = subject.match(/^\[?([A-Z][A-Z0-9]{1,9}-\d+)\]?[:\s]/);
    if (ticket) {
      style.ticketPrefixed++;
      style.ticketPrefixFormat = subject.startsWith('[') ? '[{t}] ' : subject.slice(ticket[1].length).startsWith(':') ? '{t}: ' : '{t} ';
    }
    const cleanSubject = ticket ? subject.slice(ticket[0].length).trim() : subject;
    const c = parseConventional(cleanSubject);
    if (!c) {
      if (/^[A-Z]/.test(cleanSubject)) style.capitalized++;
      if (/\.$/.test(cleanSubject)) style.periods++;
      continue;
    }
    if (!KNOWN_TYPES.includes(c.type) && c.type !== 'deps' && c.type !== 'release') continue;
    style.conventional++;
    if (c.emoji) style.gitmoji++;
    if (/^[A-Z]/.test(c.desc)) style.capitalized++;
    if (/\.$/.test(c.desc)) style.periods++;
    if (BUMP_RE.test(c.desc) && files.length && files.every((f) => MANIFEST_RE.test(f.relPath) || LOCK_RE.test(f.relPath) || CI_PATH_RE.test(f.relPath))) {
      const k = `${c.type}${c.scope ? `(${c.scope})` : ''}`;
      style.bumpPrefix.set(k, (style.bumpPrefix.get(k) || 0) + 1);
    }
    if (RELEASE_RE.test(c.desc) && /release|version/i.test(`${c.scope} ${c.desc}`)) {
      const k = `${c.type}${c.scope ? `(${c.scope})` : ''}`;
      style.releasePrefix.set(k, (style.releasePrefix.get(k) || 0) + 1);
    }
    if (/`[^`]+`/.test(c.desc)) style.backticks++;
    if (!files.length) continue;
    // Dependency bots and repo-wide sweeps say nothing about which scope a folder uses
    const learnScopes = files.length <= 40 && !files.every((f) => MANIFEST_RE.test(f.relPath) || LOCK_RE.test(f.relPath) || CI_PATH_RE.test(f.relPath));
    const dirKeys = new Set();
    for (const f of files) for (const { key } of scopeKeysForPath(f.relPath).slice(0, -1)) dirKeys.add(key);
    for (const k of learnScopes ? dirKeys : []) {
      const v = style.pathScoped.get(k) || [0, 0];
      v[1]++;
      if (c.scope) v[0]++;
      style.pathScoped.set(k, v);
    }
    // Dependency-only commits have their own path (bumpPrefix); they would skew the code type model
    const depsOnly = files.every((f) => MANIFEST_RE.test(f.relPath) || LOCK_RE.test(f.relPath) || CI_PATH_RE.test(f.relPath)) || (c.scope === 'deps' && BUMP_RE.test(c.desc));
    if (depsOnly) continue;
    style.typeCount[c.type] = (style.typeCount[c.type] || 0) + 1;
    for (const tok of typeTokens(files)) {
      style.vocab.add(tok);
      const key = `${c.type}\u0000${tok}`;
      style.tokenCount[key] = (style.tokenCount[key] || 0) + 1;
    }
    if (c.scope) style.scoped++;
    if (c.scope && learnScopes) {
      for (const sc of c.scope.split(/\s*,\s*/).filter(Boolean)) {
        style.scopes.set(sc, (style.scopes.get(sc) || 0) + 1);
        for (const f of files) {
          for (const { key } of scopeKeysForPath(f.relPath)) {
            for (const k of [key, `${c.type}\u0000${key}`]) {
              let m = style.pathScopes.get(k);
              if (!m) style.pathScopes.set(k, (m = new Map()));
              m.set(sc, (m.get(sc) || 0) + 1 / Math.sqrt(files.length));
            }
          }
        }
      }
    }
  }
  return style;
}

const top = (map) => [...map.entries()].sort((a, b) => b[1] - a[1])[0];

export function styleSummary(style) {
  const conv = style.conventional;
  return {
    usesConventional: style.n === 0 || conv / style.n >= 0.5,
    usesScopes: conv === 0 ? true : style.scoped / conv >= 0.25,
    capitalize: style.n > 0 && style.capitalized / Math.max(1, style.n) >= 0.6,
    gitmoji: conv > 0 && style.gitmoji / conv >= 0.5,
    period: style.n > 0 && style.periods / style.n >= 0.6,
    ticketPrefix: style.n > 0 && style.ticketPrefixed / style.n >= 0.3 ? style.ticketPrefixFormat || '{t}: ' : '',
    backticks: conv > 0 && style.backticks / conv >= 0.15,
    bumpPrefix: style.bumpPrefix.size ? top(style.bumpPrefix)[0] : '',
    releasePrefix: style.releasePrefix.size ? top(style.releasePrefix)[0] : '',
  };
}

/** How often commits touching these folders had a scope (null: no history for them). */
export function scopedRatioForFiles(style, files) {
  let best = null;
  for (const f of files) {
    const keys = scopeKeysForPath(f.relPath).slice(0, -1).reverse();
    for (const { key } of keys) {
      const v = style?.pathScoped?.get(key);
      if (v && v[1] >= 3) {
        const r = v[0] / v[1];
        best = best === null ? r : Math.max(best, r);
        break;
      }
    }
  }
  return best;
}

/** Scope this repo historically used for these files (null when history does not say). */
export function scopeFromHistory(style, files, type = '') {
  if (!style?.pathScopes?.size) return null;
  const score = new Map();
  for (const f of files) {
    // Back off from the file itself to its parent folders: the most specific level with data wins;
    // scopes used by commits of the same type (docs, test…) are preferred
    const keys = scopeKeysForPath(f.relPath).reverse();
    const lookups = type ? [...keys.map((k) => `${type}\u0000${k.key}`), ...keys.map((k) => k.key)] : keys.map((k) => k.key);
    for (const key of lookups) {
      const m = style.pathScopes.get(key);
      if (!m) continue;
      let total = 0;
      for (const v of m.values()) total += v;
      if (total < 1.5) continue;
      for (const [sc, v] of m) score.set(sc, (score.get(sc) || 0) + v / total);
      break;
    }
  }
  if (!score.size) return null;
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]);
  const total = ranked.reduce((acc, [, v]) => acc + v, 0);
  const [best, bestV] = ranked[0];
  if (bestV / total < 0.3) return null;
  return { scope: best, confidence: bestV / total, runnerUp: ranked[1]?.[0] || null };
}

/** Naive Bayes P(type | path tokens) learned from the repo; null without enough history. */
export function predictTypeFromHistory(style, files) {
  const types = Object.keys(style?.typeCount || {});
  const total = types.reduce((s, t) => s + style.typeCount[t], 0);
  if (total < 15) return null;
  const toks = typeTokens(files);
  const V = Math.max(1, style.vocab.size);
  const scores = {};
  for (const t of types) {
    let lp = Math.log((style.typeCount[t] + 1) / (total + types.length));
    for (const tok of toks) {
      const c = style.tokenCount[`${t}\u0000${tok}`] || 0;
      lp += Math.log((c + 0.5) / (style.typeCount[t] + 0.5 * V)) * 0.6;
    }
    scores[t] = lp;
  }
  const max = Math.max(...Object.values(scores));
  let z = 0;
  for (const t of types) z += Math.exp(scores[t] - max);
  const probs = {};
  for (const t of types) probs[t] = Math.exp(scores[t] - max) / z;
  return probs;
}

// ---- Change detectors (special kinds of commits get precise messages) -------------------------

const strip = (v) => String(v ?? '').replace(/^[\^~=v>< ]+/, '').trim();

function addedRemoved(patch) {
  const added = [];
  const removed = [];
  for (const l of String(patch || '').split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) added.push(l.slice(1));
    else if (l.startsWith('-')) removed.push(l.slice(1));
  }
  return { added, removed };
}

function safeJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** Dependency changes in manifests: [{ name, from, to, kind: 'bump'|'add'|'remove' }] plus version bumps. */
export function detectDependencyChanges(files, diffByFile, getOld, getNew) {
  const changes = [];
  let version = null;
  const push = (name, from, to) => {
    if (from && to && strip(from) === strip(to)) return;
    changes.push({ name, from: from ? strip(from) : '', to: to ? strip(to) : '', kind: from && to ? 'bump' : to ? 'add' : 'remove' });
  };
  for (const f of files) {
    const p = f.relPath;
    const base = basename(p);
    const { added, removed } = addedRemoved(diffByFile.get(p));
    if (/^(package|composer)\.json$/.test(base)) {
      const o = safeJson(getOld?.(p)) || {};
      const n = safeJson(getNew?.(p)) || {};
      const sections = base === 'package.json' ? ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] : ['require', 'require-dev'];
      for (const s of sections) {
        const a = o[s] || {};
        const b = n[s] || {};
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[k] !== b[k]) push(k, a[k], b[k]);
      }
      if (o.version && n.version && o.version !== n.version) version = n.version;
      continue;
    }
    if (base === 'go.mod') {
      const rx = /^\s*(?:require\s+)?([\w.\-~/]+\.[\w.\-~/]+)\s+(v[\w.\-+]+)/;
      const rm = new Map(removed.map((l) => l.match(rx)).filter(Boolean).map((m) => [m[1], m[2]]));
      const ad = new Map(added.map((l) => l.match(rx)).filter(Boolean).map((m) => [m[1], m[2]]));
      for (const k of new Set([...rm.keys(), ...ad.keys()])) push(k, rm.get(k), ad.get(k));
      continue;
    }
    if (base === 'pubspec.yaml' || /^requirements[\w.-]*\.txt$/.test(base) || base === 'Cargo.toml' || base === 'pyproject.toml') {
      const rx =
        base === 'pubspec.yaml'
          ? /^\s{2,4}([a-z_][\w]*):\s*["']?([\^~><=]*\s*\d[\w.+\-]*)["']?\s*$/
          : base.endsWith('.txt')
            ? /^([A-Za-z0-9_.\-\[\]]+)\s*[=~><!]=\s*([\w.*+\-]+)/
            : /^\s*"?([A-Za-z0-9_\-]+)"?\s*=\s*(?:\{[^}]*version\s*=\s*)?"([^"]+)"/;
      const rm = new Map(removed.map((l) => l.match(rx)).filter(Boolean).map((m) => [m[1], m[2]]));
      const ad = new Map(added.map((l) => l.match(rx)).filter(Boolean).map((m) => [m[1], m[2]]));
      for (const k of new Set([...rm.keys(), ...ad.keys()])) {
        if (k === 'version' || k === 'sdk' || k === 'flutter') continue;
        push(k, rm.get(k), ad.get(k));
      }
      const vr = added.map((l) => l.match(/^version:\s*([\w.+\-]+)/) || l.match(/^version\s*=\s*"([^"]+)"/)).find(Boolean);
      if (vr && removed.some((l) => /^version[:=\s]/.test(l))) version = vr[1];
      continue;
    }
    if (CI_PATH_RE.test(p) && /\.ya?ml$/.test(p)) {
      const rx = /uses:\s*["']?([\w.\-]+\/[\w.\-]+)(?:\/[\w.\-/]+)?@([\w.\-]+)/;
      const rm = new Map(removed.map((l) => l.match(rx)).filter(Boolean).map((m) => [m[1], m[2]]));
      const ad = new Map(added.map((l) => l.match(rx)).filter(Boolean).map((m) => [m[1], m[2]]));
      for (const k of new Set([...rm.keys(), ...ad.keys()])) push(k, rm.get(k), ad.get(k));
    }
  }
  // Lockfile-only bumps (pnpm / yarn / npm / go.sum / pubspec.lock): read versions from the lock diff
  if (!changes.length) {
    for (const f of files) {
      const base = basename(f.relPath);
      if (!LOCK_RE.test(f.relPath)) continue;
      const { added, removed } = addedRemoved(diffByFile.get(f.relPath));
      let rx;
      if (base === 'pnpm-lock.yaml') rx = /^\s{2}'?\/?((?:@[\w.-]+\/)?[\w.-]+)@(\d[\w.+-]*)(?:\(.*\))?'?:\s*$/;
      else if (base === 'go.sum') rx = /^([\w.\-~]+\.[\w.\-~/]+)\s+(v[\w.\-+]+?)(?:\/go\.mod)?\s+h1:/;
      else if (base === 'yarn.lock') rx = /^"?((?:@[\w.-]+\/)?[\w.-]+)@[^:]*:?\s*$/;
      else if (base === 'package-lock.json') rx = /^\s*"node_modules\/((?:@[\w.-]+\/)?[\w.-]+)":\s*\{/;
      else continue;
      if (base === 'package-lock.json' || base === 'yarn.lock') {
        // name on one line, version on a following one
        const collect = (list) => {
          const m = new Map();
          let cur = null;
          for (const l of list) {
            const n = l.match(rx);
            if (n) cur = n[1];
            const v = l.match(/^\s*"?version"?:?\s*"([^"]+)"/);
            if (cur && v) {
              m.set(cur, v[1]);
              cur = null;
            }
          }
          return m;
        };
        const rm = collect(removed);
        const ad = collect(added);
        for (const k of new Set([...rm.keys(), ...ad.keys()])) if (rm.get(k) && ad.get(k)) push(k, rm.get(k), ad.get(k));
      } else {
        const rm = new Map(removed.map((l) => l.match(rx)).filter(Boolean).map((m) => [m[1], m[2]]));
        const ad = new Map(added.map((l) => l.match(rx)).filter(Boolean).map((m) => [m[1], m[2]]));
        for (const k of new Set([...rm.keys(), ...ad.keys()])) push(k, rm.get(k), ad.get(k));
      }
    }
  }
  // Same package bumped in several manifests counts once
  const seen = new Map();
  for (const c of changes) if (!seen.has(c.name)) seen.set(c.name, c);
  return { changes: [...seen.values()], version };
}

function mdHeadingAt(text, line) {
  if (!text) return '';
  const lines = text.split('\n');
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
    const m = lines[i].match(/^#{1,4}\s+(.+?)\s*#*\s*$/);
    if (m) return m[1].replace(/[`*_]/g, '').trim();
  }
  return '';
}

function hunkNewStarts(patch) {
  const out = [];
  const rx = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
  let m;
  while ((m = rx.exec(String(patch || ''))) !== null) out.push(Number(m[1]) + 2);
  return out;
}

/** Headings of the Markdown sections touched by the diff. */
export function docsSections(files, diffByFile, getNew) {
  const added = [];
  const touched = [];
  for (const f of files) {
    if (!/\.(md|mdx)$/i.test(f.relPath)) continue;
    const patch = diffByFile.get(f.relPath) || '';
    for (const l of patch.split('\n')) {
      const m = l.match(/^\+#{1,4}\s+(.+?)\s*$/);
      if (m) added.push(m[1].replace(/[`*_]/g, '').trim());
    }
    if (f.code === 'A') continue;
    const text = getNew?.(f.relPath);
    for (const ln of hunkNewStarts(patch)) {
      const h = mdHeadingAt(text, ln);
      if (h && !touched.includes(h)) touched.push(h);
    }
  }
  return { added: [...new Set(added)], touched };
}

const TEST_NAME_RES = [
  /^\+\s*(?:it|test|describe|testWidgets|group|context|suite)(?:\.\w+)?\(\s*['"`]([^'"`]{3,80})['"`]/,
  /^\+\s*func\s+(Test\w+)\s*\(/,
  /^\+\s*(?:async\s+)?def\s+(test_\w+)\s*\(/,
  /^\+\s*@Test[\s\S]*?fun\s+`?([\w ]+)`?/,
];

export function testNames(files, diffByFile) {
  const names = [];
  for (const f of files) {
    for (const l of (diffByFile.get(f.relPath) || '').split('\n')) {
      for (const rx of TEST_NAME_RES) {
        const m = l.match(rx);
        if (m) {
          names.push(m[1]);
          break;
        }
      }
    }
  }
  return [...new Set(names)];
}

const COMMENT_LINE_RE = /^\s*(\/\/|#(?!include|define|!)|\/\*|\*\/?|<!--|-->|--\s|;;|"""|''')/;

/** 'format' when only whitespace changed, 'comments' when only comments changed, else null. */
export function cosmeticKind(files, diffByFile) {
  let any = false;
  const rm = [];
  const ad = [];
  let onlyComments = true;
  for (const f of files) {
    const { added, removed } = addedRemoved(diffByFile.get(f.relPath));
    if (!added.length && !removed.length) continue;
    any = true;
    for (const l of added) {
      if (l.trim()) {
        ad.push(l.replace(/\s+/g, ''));
        if (!COMMENT_LINE_RE.test(l)) onlyComments = false;
      }
    }
    for (const l of removed) {
      if (l.trim()) {
        rm.push(l.replace(/\s+/g, ''));
        if (!COMMENT_LINE_RE.test(l)) onlyComments = false;
      }
    }
  }
  if (!any) return null;
  if (rm.join('\n') === ad.join('\n') || rm.slice().sort().join('\n') === ad.slice().sort().join('\n')) return 'format';
  return onlyComments ? 'comments' : null;
}

/** "admin users detail page" from src/routes/(app)/admin/users/[id]/+page.svelte, Next app/ pages, Flutter screens. */
export function routeName(relPath) {
  const p = relPath.replace(/\\/g, '/');
  let m = p.match(/(?:^|\/)(?:src\/)?routes\/(.*?)\/?\+(page|layout|server|error)(?:\.server)?\.\w+$/);
  if (!m) m = p.match(/(?:^|\/)(?:src\/)?app\/(.*?)\/?(page|layout|route|loading|error)\.(?:tsx?|jsx?)$/);
  if (!m) m = p.match(/(?:^|\/)pages\/(.+?)()\.(?:tsx?|jsx?|vue|svelte)$/);
  if (!m) return null;
  const segs = m[1]
    .split('/')
    .filter((s) => s && !/^\(.*\)$/.test(s) && s !== 'index')
    .map((s) => (/^\[+\.{0,3}[\w-]+\]+$/.test(s) ? 'detail' : s.replace(/[-_]+/g, ' ')));
  const kind = m[2] === 'server' || m[2] === 'route' ? 'endpoint' : m[2] === 'layout' ? 'layout' : m[2] === 'error' ? 'error page' : 'page';
  return `${segs.length ? segs.join(' ') : 'home'} ${kind}`.trim();
}

/** Database migrations: "add users table", "add email column to users". */
export function migrationSummary(files, diffByFile) {
  const items = [];
  for (const f of files) {
    if (!/(^|\/)(migrations?|migrate|db\/schema)\b|\.sql$/i.test(f.relPath)) continue;
    for (const l of (diffByFile.get(f.relPath) || '').split('\n')) {
      if (!l.startsWith('+')) continue;
      let m = l.match(/create\s+table\s+(?:if\s+not\s+exists\s+)?[`"[]?(?:\w+\.)?(\w+)/i);
      if (m) items.push(`${m[1]} table`);
      m = l.match(/alter\s+table\s+[`"[]?(?:\w+\.)?(\w+)[`"\]]?\s+add\s+(?:column\s+)?[`"[]?(\w+)/i);
      if (m) items.push(`${m[2]} column to ${m[1]}`);
      m = l.match(/create\s+(?:unique\s+)?index\s+(?:if\s+not\s+exists\s+)?[`"[]?(\w+)/i);
      if (m) items.push(`${m[1]} index`);
    }
  }
  return [...new Set(items)];
}

// ---- Suggestions -----------------------------------------------------------------------------

const PERF_RE = /\b(cache[ds]?|memoi[sz]e|lazy|debounce|throttle|perf|optimi[sz]e|faster|batch(ed|ing)?)\b/i;

function codeEvidence(files, numstat, diffByFile) {
  const code = files.filter(isCodeFile);
  const pool = code.length ? code : files;
  let add = 0;
  let del = 0;
  for (const f of pool) {
    const s = numstat[f.relPath];
    if (s) {
      add += s.add;
      del += s.del;
    }
  }
  const diff = pool
    .map((f) => diffByFile.get(f.relPath) || '')
    .join('\n')
    .slice(0, 24000);
  const { added, modified } = extractSymbolsFromDiff(diff);
  const addedComments = diff
    .split('\n')
    .filter((l) => /^\+\s*(\/\/|#|\/\*|\*|<!--)/.test(l))
    .join('\n');
  const addedCode = diff
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .join('\n');
  const docsToo = files.some((f) => isDocFile(f.relPath)) && code.length > 0;
  const newOptions = (diff.match(/^\+\s+(?:readonly\s+)?[\w$]+\?:\s*\S/gm) || []).length;
  return {
    docsToo,
    newOptions,
    add,
    del,
    added,
    modified,
    newCode: code.some((f) => f.code === 'A' || f.code === 'U'),
    fixSignal: /\b(fix(e[sd])?|bug|crash|regression|workaround|perbaik\w*|bugfix|prevent|guard)\b/i.test(addedComments),
    perfSignal: PERF_RE.test(addedCode),
  };
}

/** Scores per commit type: diff evidence plus the repo's own habits for these paths. */
export const TYPE_WEIGHTS = { newCode: 1.2, symbols: 0.8, bigAdd: 0.5, fixWord: 1.2, small: 0.7, refactor: 0.7, perf: 0.25, nb: 1.4, docsToo: 0.6, options: 0.5 };
try {
  if (globalThis.process?.env?.SK_W) Object.assign(TYPE_WEIGHTS, JSON.parse(globalThis.process.env.SK_W));
} catch {
  // tuning override only
}

export function scoreCommitTypes(files, numstat, diffByFile, style) {
  const W = TYPE_WEIGHTS;
  const ev = codeEvidence(files, numstat, diffByFile);
  const s = { feat: 0, fix: 0, refactor: 0, perf: 0, chore: 0 };
  if (ev.newCode) s.feat += W.newCode;
  if (ev.added.length && ev.add > ev.del * 1.5) s.feat += W.symbols;
  if (ev.add >= 40 && ev.add > ev.del * 3) s.feat += W.bigAdd;
  if (ev.fixSignal) s.fix += W.fixWord;
  if (!ev.newCode && !ev.added.length && ev.add + ev.del <= 60) s.fix += W.small;
  if (!ev.newCode && ev.del >= 20 && ev.add <= ev.del * 1.2) s.refactor += W.refactor;
  if (ev.perfSignal && !ev.newCode) s.perf += W.perf;
  // New options documented together with the code are how most features land
  if (ev.docsToo) s.feat += W.docsToo;
  if (ev.newOptions) s.feat += W.options;
  const nb = predictTypeFromHistory(style, files);
  if (nb) {
    for (const t of Object.keys(nb)) if (KNOWN_TYPES.includes(t)) s[t] = (s[t] || 0) + W.nb * Math.log(nb[t] + 0.02) + 5.5;
    // Types this repo never uses are not suggested
    for (const t of Object.keys(s)) if (!(t in nb) || !KNOWN_TYPES.includes(t)) delete s[t];
    if (!Object.keys(s).length) Object.assign(s, { feat: 0, fix: 0 });
  }
  return { scores: s, evidence: ev };
}

const rankTypes = (scores) => Object.entries(scores).sort((a, b) => b[1] - a[1]).map(([t]) => t);

function parsePrefixSpec(spec) {
  const m = String(spec || '').match(/^(\w+)(?:\(([^)]+)\))?$/);
  return m ? { type: m[1], scope: m[2] || '' } : null;
}

function normalizeScope(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
}

function listPhrase(items, lang, max = 3) {
  const t = LANG_TEXT[lang] || LANG_TEXT.en;
  const shown = items.slice(0, max);
  if (items.length > max) shown.push(t.more(items.length - max));
  return joinList(shown, lang);
}

function depsPhrase(changes, lang) {
  const t = LANG_TEXT[lang] || LANG_TEXT.en;
  const bump = lang === 'id' ? 'naikkan' : 'bump';
  if (changes.length === 1) {
    const c = changes[0];
    if (c.kind === 'bump') return lang === 'id' ? `${bump} ${c.name} dari ${c.from} ke ${c.to}` : `${bump} ${c.name} from ${c.from} to ${c.to}`;
    return `${c.kind === 'add' ? t.add : t.remove} ${c.name}${c.kind === 'add' && c.to ? ` ${c.to}` : ''}`;
  }
  const kinds = new Set(changes.map((c) => c.kind));
  if (changes.length <= 3) {
    const verb = kinds.size === 1 ? (kinds.has('bump') ? bump : kinds.has('add') ? t.add : t.remove) : t.update;
    return `${verb} ${joinList(changes.map((c) => c.name), lang)}`;
  }
  return lang === 'id' ? `perbarui ${changes.length} dependensi` : `update ${changes.length} dependencies`;
}

const CHANGE_VERB_RE = /^(avoid|keep|ensure|prevent|handle|skip|use|allow|support|only|don't|do not|make|guard|fall ?back|preserve|ignore|reuse|cache|retry|wait|respect|normalize|strip|trim|resolve|treat|always|never|defer|limit)\b/i;

/** A sentence-like comment added in the diff often says why the code changed. */
function commentDescription(files, diffByFile, maxLen) {
  for (const f of files) {
    if (!isCodeFile(f)) continue;
    for (const l of (diffByFile.get(f.relPath) || '').split('\n')) {
      const m = l.match(/^\+\s*(?:\/\/+|#|\/\*+|\*)\s*(.+?)\s*(?:\*\/)?$/);
      if (!m) continue;
      const text = m[1].replace(/\s+/g, ' ').trim();
      if (text.length < 14 || text.length > maxLen) continue;
      if (text.split(' ').length < 3 || !/^[A-Za-z]/.test(text)) continue;
      if (/[;{}=]|=>|eslint|prettier|ts-(ignore|expect)|istanbul|todo|fixme|copyright|license|@\w+|https?:|^\w+:/i.test(text)) continue;
      return (/^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text).replace(/[.:]$/, '');
    }
  }
  return null;
}

function backtickIdentifiers(desc, items) {
  let out = desc;
  for (const it of items || []) {
    if (!/^[A-Za-z_$][\w$]*$/.test(it) || !/[a-z][A-Z]|_|\$/.test(it)) continue;
    out = out.replace(new RegExp(`(^|[\\s(])${it.replace(/\$/g, '\\$')}(?=$|[\\s,)])`), `$1\`${it}\``);
  }
  return out;
}

/** Classifies the whole change; returns null for ordinary code changes. */
function specialChange(ctx, lang) {
  const { files, diffByFile, getOld, getNew, numstat } = ctx;
  const t = LANG_TEXT[lang] || LANG_TEXT.en;
  const all = (fn) => files.length > 0 && files.every(fn);
  const names = (list) => list.map((f) => f.name);

  const deps = detectDependencyChanges(files, diffByFile, getOld, getNew);
  const onlyUsesBumps = (f) => {
    const { added, removed } = addedRemoved(diffByFile.get(f.relPath));
    const lines = [...added, ...removed].filter((l) => l.trim() && !/^\s*#/.test(l));
    return lines.length > 0 && added.length === removed.length && lines.every((l) => /uses:\s*\S+@\S+/.test(l));
  };
  const depFile = (f) => LOCK_RE.test(f.relPath) || MANIFEST_RE.test(f.relPath) || (CI_PATH_RE.test(f.relPath) && deps.changes.length > 0 && onlyUsesBumps(f));
  if (all((f) => LOCK_RE.test(f.relPath))) {
    if (deps.changes.length && deps.changes.length <= 3) return { kind: 'deps', desc: depsPhrase(deps.changes, lang), body: [] };
    return { kind: 'deps', desc: lang === 'id' ? 'perbarui lockfile' : 'update lockfile', body: [] };
  }
  if (all(depFile) && (deps.changes.length || deps.version)) {
    if (!deps.changes.length && deps.version) return { kind: 'release', desc: lang === 'id' ? `rilis ${deps.version}` : `release ${deps.version}`, body: [] };
    return { kind: 'deps', desc: depsPhrase(deps.changes, lang), body: deps.changes.length > 1 ? deps.changes.slice(0, 12).map((c) => `- ${depsPhrase([c], lang)}`) : [] };
  }
  if (all((f) => f.code === 'R' && !(numstat[f.relPath]?.add || numstat[f.relPath]?.del))) {
    if (files.length === 1 && files[0].origPath) {
      const f = files[0];
      const sameDir = dirname(f.origPath) === dirname(f.relPath);
      return { kind: 'rename', type: 'refactor', desc: sameDir ? `${t.rename} ${basename(f.origPath)} → ${f.name}` : `${lang === 'id' ? 'pindahkan' : 'move'} ${f.name} ${lang === 'id' ? 'ke' : 'to'} ${dirname(f.relPath)}`, body: [] };
    }
    const dirs = [...new Set(files.map((f) => dirname(f.relPath)))];
    return { kind: 'rename', type: 'refactor', desc: dirs.length === 1 ? `${lang === 'id' ? 'pindahkan' : 'move'} ${files.length} files ${lang === 'id' ? 'ke' : 'to'} ${dirs[0]}` : `${t.rename} ${listPhrase(names(files), lang, 2)}`, body: [] };
  }
  if (all((f) => f.code === 'D')) return { kind: 'delete', type: 'chore', desc: `${t.remove} ${listPhrase(names(files), lang, 2)}`, body: [] };
  if (all((f) => isDocFile(f.relPath))) {
    const sec = docsSections(files, diffByFile, getNew);
    const readme = files.length === 1 && /^readme/i.test(files[0].name) ? 'README' : files.length === 1 ? files[0].name : '';
    let desc;
    if (sec.added.length) desc = `${t.add} ${listPhrase(sec.added, lang, 2)} ${lang === 'id' ? 'di' : 'to'} ${readme || 'docs'}`;
    else if (sec.touched.length) desc = `${t.update} ${listPhrase(sec.touched, lang, 2)}${readme ? ` ${lang === 'id' ? 'di' : 'in'} ${readme}` : ''}`;
    else desc = `${t.update} ${readme || listPhrase(names(files), lang, 2)}`;
    return { kind: 'docs', type: 'docs', desc, body: [] };
  }
  if (all((f) => isTestFile(f.relPath) || /(^|\/)(__snapshots__|fixtures?|testdata|__mocks__)\//.test(f.relPath))) {
    const subjects = [...new Set(files.filter((f) => isTestFile(f.relPath)).map((f) => humanizeFileName(f.relPath).replace(/\s*(test|spec)s?$/, '').trim()))].filter(Boolean);
    const isNew = files.some((f) => f.code === 'A');
    const what = listPhrase(subjects.length ? subjects : names(files), lang, 2);
    const desc = isNew ? (lang === 'id' ? `tambah tes untuk ${what}` : `add tests for ${what}`) : lang === 'id' ? `perbarui tes ${what}` : `update ${what} tests`;
    const tn = testNames(files, diffByFile);
    return { kind: 'test', type: 'test', desc, body: tn.length > 1 ? tn.slice(0, 6).map((n) => `- ${n}`) : [] };
  }
  if (all((f) => CI_PATH_RE.test(f.relPath))) {
    const wf = files
      .map((f) => (getNew?.(f.relPath) || '').match(/^name:\s*["']?(.+?)["']?\s*$/m)?.[1] || humanizeFileName(f.relPath))
      .filter(Boolean);
    return { kind: 'ci', type: 'ci', desc: `${t.update} ${listPhrase([...new Set(wf)], lang, 2)} ${lang === 'id' ? '' : 'workflow'}`.trim(), body: [] };
  }
  const mig = migrationSummary(files, diffByFile);
  if (mig.length && files.filter((f) => /(^|\/)(migrations?|migrate)\b|\.sql$/i.test(f.relPath)).length * 2 >= files.length) {
    return { kind: 'migration', type: 'feat', desc: `${t.add} ${listPhrase(mig, lang, 2)}`, body: [] };
  }
  const cos = cosmeticKind(files, diffByFile);
  if (cos === 'format') return { kind: 'format', type: 'style', desc: `${lang === 'id' ? 'rapikan format' : 'format'} ${listPhrase(names(files), lang, 2)}`, body: [] };
  if (cos === 'comments') return { kind: 'comments', type: 'docs', desc: `${t.update} ${lang === 'id' ? 'komentar di' : 'comments in'} ${listPhrase(names(files), lang, 2)}`, body: [] };
  if (all((f) => isStyleFile(f.relPath))) return { kind: 'css', type: 'style', desc: `${t.update} ${listPhrase(names(files), lang, 2)}`, body: [] };
  return null;
}

function formatSubject({ type, scope, desc, summary, conventional, ticket }) {
  let d = desc.trim();
  if (summary.capitalize || !conventional) d = d.charAt(0).toUpperCase() + d.slice(1);
  if (summary.period && !d.endsWith('.')) d = `${d}.`;
  let subject = conventional ? `${summary.gitmoji ? `${GITMOJI_BY_TYPE[type] || '🔧'} ` : ''}${type}${scope ? `(${scope})` : ''}: ${d}` : d;
  if (ticket && summary.ticketPrefix) subject = summary.ticketPrefix.replace('{t}', ticket.ref.replace(/^#/, '')) + subject;
  return truncateSubject(subject, 72);
}

/**
 * Local commit message suggestions (no AI). ctx: { files, numstat, diffByFile, recentSubjects,
 * branch, getOld(path), getNew(path) }. Returns { message, alternatives, type, scope }.
 */
export function buildCommitSuggestions(
  ctx,
  { language = 'auto', style = null, prefix = '', scopeHint = '', forcedScope = null, trailer = '', groups = null } = {},
) {
  const lang = detectCommitLanguage(ctx.recentSubjects || [], language);
  const t = LANG_TEXT[lang] || LANG_TEXT.en;
  const st = style || learnRepoStyle('');
  const summary = styleSummary(st);
  const numstat = ctx.numstat || {};
  const diffByFile = ctx.diffByFile || new Map();
  const files = sortFilesByImpact(ctx.files || [], numstat);
  const featureGroups = groups || groupFilesByFeature(files, numstat);
  const ticket = ctx.ticket !== undefined ? ctx.ticket : ticketFromBranch(ctx.branch);
  const conventional = summary.usesConventional || usesConventional(ctx.recentSubjects || []);
  const typed = parsePrefixSpec(String(prefix || '').replace(/!?:\s*$/, ''));
  const c2 = { ...ctx, files, numstat, diffByFile };

  const codeGroups = featureGroups.filter((g) => !META_SCOPES.has(g.scope));
  const dominant = codeGroups[0] || featureGroups[0];
  const special = specialChange(c2, lang);

  // ---- type candidates
  let typeOrder;
  if (special?.kind === 'deps' || special?.kind === 'release') {
    const spec = parsePrefixSpec(special.kind === 'deps' ? summary.bumpPrefix : summary.releasePrefix) || { type: special.kind === 'deps' ? (st.typeCount.build && !st.typeCount.chore ? 'build' : 'chore') : 'chore', scope: special.kind === 'deps' ? 'deps' : 'release' };
    typeOrder = [spec.type];
    special.scope = summary.usesScopes || spec.scope ? spec.scope : '';
  } else if (special?.type) {
    typeOrder = [special.type, ...rankTypes(scoreCommitTypes(files, numstat, diffByFile, st).scores).filter((x) => x !== special.type)];
  } else {
    typeOrder = rankTypes(scoreCommitTypes(files, numstat, diffByFile, st).scores);
  }
  if (typed?.type) typeOrder = [typed.type, ...typeOrder.filter((x) => x !== typed.type)];

  // ---- scope candidates
  const scopeCands = [];
  const pushScope = (s) => {
    const v = s === '' ? '' : s && normalizeScope(s);
    if (v !== undefined && v !== null && !scopeCands.includes(v)) scopeCands.push(v);
  };
  if (typed?.scope) pushScope(typed.scope);
  else if (special && 'scope' in special) pushScope(special.scope);
  else if (forcedScope !== null) pushScope(forcedScope === 'core' && files.length === 1 ? '' : forcedScope);
  else if (!summary.usesScopes) pushScope('');
  else {
    const scopeFiles = dominant ? dominant.files : files;
    // Type-specific scopes only when the type is certain (docs, tests, CI…), not a guess
    const hist = scopeFromHistory(st, scopeFiles, special?.type || '');
    const inferred = scopeHint || (dominant && dominant.scope !== 'core' ? dominant.scope : '');
    // Do commits touching these folders usually carry a scope? (SvelteKit: rarely; Angular: always)
    const ratio = scopedRatioForFiles(st, scopeFiles);
    const repoRatio = st.conventional ? st.scoped / st.conventional : 1;
    const wantScope = (hist && hist.confidence >= 0.6) || (ratio === null ? repoRatio >= 0.5 : ratio >= 0.45);
    if (!wantScope) pushScope('');
    if (hist) {
      pushScope(hist.scope);
      if (hist.runnerUp) pushScope(hist.runnerUp);
    }
    // A repo with an established scope vocabulary does not get invented scopes
    if (st.scopes.has(inferred) || st.scopes.size < 5) pushScope(inferred);
    pushScope('');
  }
  if (!scopeCands.length) scopeCands.push('');

  // ---- description
  const maxDesc = Math.max(24, 72 - (conventional ? `${typeOrder[0]}(${scopeCands[0]}): `.length : 0));
  let desc;
  let altDesc = null;
  let commentDesc = null;
  if (special) desc = special.desc;
  else {
    const subjectFiles = forcedScope !== null || featureGroups.length === 1 ? files : dominant.files;
    const d = describeChange(subjectFiles, diffByFile, lang, typeOrder[0]);
    desc = fitPhrase(d.phrase, d, maxDesc);
    // "fix: fix x" reads badly; the type already says it is a fix
    if (lang === 'en' && conventional && typeOrder[0] === 'fix' && desc.startsWith('fix ')) desc = `update ${desc.slice(4)}`;
    if (summary.backticks) desc = backtickIdentifiers(desc, d.items);
    commentDesc = commentDescription(subjectFiles, diffByFile, maxDesc);
    if (commentDesc && CHANGE_VERB_RE.test(commentDesc)) [desc, commentDesc] = [commentDesc, desc];
    if (codeGroups[1]) {
      const d2 = describeChange(codeGroups[1].files, diffByFile, lang, typeOrder[0]);
      altDesc = { desc: fitPhrase(d2.phrase, d2, maxDesc), scope: summary.usesScopes ? scopeFromHistory(st, codeGroups[1].files)?.scope || codeGroups[1].scope : '' };
    }
  }

  // ---- body (what changed per area / per file / per dependency), never a plain file list
  let bodyLines = special?.body || [];
  if (!special) {
    if (featureGroups.length > 1 && forcedScope === null) {
      for (const g of featureGroups.slice(0, 6)) bodyLines.push(`- ${g.scope}: ${describeChange(g.files, diffByFile, lang, typeOrder[0]).phrase}`);
      if (featureGroups.length > 6) bodyLines.push(`- ${t.more(featureGroups.length - 6)}`);
    } else if (files.length > 1) {
      const shown = files.slice(0, 6);
      for (const f of shown) {
        const fd = describeChange([f], diffByFile, lang, typeOrder[0]);
        bodyLines.push(`- ${fd.items.length === 1 && fd.items[0] === f.name ? fd.phrase : `${f.name}: ${fd.phrase}`}`);
      }
      if (files.length > shown.length) bodyLines.push(`- ${t.andMoreFiles(files.length - shown.length)}`);
    }
  }
  const trailers = [ticket && !summary.ticketPrefix ? ticket.trailer : '', trailer].filter(Boolean).join('\n');
  const compose = (subject) => {
    let m = bodyLines.length ? `${subject}\n\n${bodyLines.join('\n')}` : subject;
    if (trailers) m = `${m}\n\n${trailers}`;
    return m;
  };

  const subjects = [];
  const add = (type, scope, d) => {
    if (scope && scope === type) scope = '';
    const s = formatSubject({ type, scope, desc: d, summary, conventional, ticket });
    if (!subjects.includes(s)) subjects.push(s);
  };
  add(typeOrder[0], scopeCands[0], desc);
  if (commentDesc) add(typeOrder[0], scopeCands[0], commentDesc);
  if (typeOrder[1] && !special?.kind?.match(/^(deps|release)$/)) add(typeOrder[1], scopeCands[0], desc);
  if (scopeCands[1] !== undefined) add(typeOrder[0], scopeCands[1], desc);
  if (altDesc) add(typeOrder[0], altDesc.scope, altDesc.desc);
  return {
    message: compose(subjects[0]),
    alternatives: subjects.slice(1, 4).map(compose),
    type: typeOrder[0],
    scope: scopeCands[0],
    kind: special?.kind || 'code',
    language: lang,
  };
}

/** Back-compat wrapper (split plan, tests). */
export function buildHeuristicCommitMessage({
  files,
  numstat,
  diffByFile = new Map(),
  recentSubjects = [],
  forcedScope = null,
  groups = null,
  trailer = '',
  language = 'en',
  ticket = null,
  style = null,
  getOld = null,
  getNew = null,
}) {
  return buildCommitSuggestions({ files, numstat, diffByFile, recentSubjects, ticket, getOld, getNew }, { language, forcedScope, groups, trailer, style }).message;
}

/** Same as buildCommitSuggestions, with the repo style learned from source.historyLog(). */
export async function buildCommitSuggestionsFromSource(src, opts = {}) {
  const style = opts.style || learnRepoStyle(src.historyLog ? await src.historyLog() : '');
  return buildCommitSuggestions(src, { ...opts, style });
}
