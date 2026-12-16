import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  closeSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { applyPreserveCase } from './highlight.mjs';
import { collectFileHunks, commitGroupsViaTempIndex } from './split_commit.mjs';
import { groupByRelations } from './split_relations.mjs';
import { isBinaryBuffer, realPath as realpathSync } from './shared.mjs';
import {
  appendTrailer,
  buildCommitSuggestions,
  buildHeuristicCommitMessage,
  buildPrioritizedDiffExcerpt,
  commitWarnings,
  assetFamilies,
  detectCommitLanguage,
  filePriority,
  groupFilesByFeature,
  isSecretFile,
  learnRepoStyle,
  makeBatchId,
  parseNumstatZ,
  routeHunksToGroups,
  sortFilesByImpact,
  splitDiffByFile,
  ticketFromBranch,
  usesConventional,
} from './commit_message.mjs';

export { applyPreserveCase };

const execFileAsync = promisify(execFile);

const ALWAYS_HIDDEN = new Set(['.git', '.DS_Store']);
const SEARCH_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'coverage',
  '.turbo',
  '.parcel-cache',
]);
const MUTED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.next',
  '.svelte-kit',
  'target',
  '.venv',
  '__pycache__',
  'coverage',
]);

const EXT_LANG = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.tsx': 'typescript',
  '.svelte': 'svelte',
  '.vue': 'html',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'html',
  '.svg': 'html',
  '.css': 'css',
  '.scss': 'css',
  '.less': 'css',
  '.json': 'json',
  '.jsonc': 'json',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'yaml',
  '.sql': 'sql',
  '.dart': 'dart',
  '.swift': 'swift',
  '.php': 'php',
  '.rb': 'ruby',
  '.java': 'java',
  '.kt': 'kotlin',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.env': 'bash',
};

export function expandHome(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return '';
  const trimmed = inputPath.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveWorkspaceRoot(inputPath) {
  const expanded = expandHome(inputPath);
  if (!expanded) throw new Error('Workspace path is required.');
  const abs = resolve(expanded);
  if (!existsSync(abs)) throw new Error(`Path does not exist: ${abs}`);
  const st = statSync(abs);
  if (!st.isDirectory()) throw new Error(`Path is not a directory: ${abs}`);
  return realpathSync(abs);
}

/**
 * Resolves a relative path safely inside workspaceRoot.
 * Rejects traversal (`..`) and symlinks that escape the workspace.
 */
export function resolveInsideWorkspace(workspaceRoot, relPath = '', { allowMissing = false } = {}) {
  const root = realpathSync(workspaceRoot);
  const cleaned = typeof relPath === 'string' ? relPath.replace(/^[/\\]+/, '') : '';
  const candidate = resolve(root, cleaned);
  const rootPrefix = root.endsWith(sep) ? root : root + sep;

  if (candidate !== root && !candidate.startsWith(rootPrefix)) {
    throw new Error('Path escapes workspace root.');
  }

  if (existsSync(candidate)) {
    const realTarget = realpathSync(candidate);
    if (realTarget !== root && !realTarget.startsWith(rootPrefix)) {
      throw new Error('Symlink escapes workspace root.');
    }
    return realTarget;
  }

  // Reject dangling symlinks (existsSync is false even when the symlink entry exists)
  try {
    if (lstatSync(candidate).isSymbolicLink()) {
      throw new Error('Symlink escapes workspace root.');
    }
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
  }

  if (!allowMissing) {
    throw new Error(`Path not found: ${cleaned || '.'}`);
  }

  // Ensure the nearest existing ancestor does not traverse through an escaping symlink
  let ancestor = dirname(candidate);
  while (ancestor && ancestor !== root && ancestor.startsWith(rootPrefix)) {
    if (existsSync(ancestor)) {
      const realAncestor = realpathSync(ancestor);
      if (realAncestor !== root && !realAncestor.startsWith(rootPrefix)) {
        throw new Error('Symlink escapes workspace root.');
      }
      return join(realAncestor, relative(ancestor, candidate));
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }

  return candidate;
}

export function detectLanguage(filename) {
  const lower = filename.toLowerCase();
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) return 'bash';
  if (lower === 'makefile') return 'bash';
  if (lower.startsWith('.env')) return 'bash';
  return EXT_LANG[extname(lower)] || 'plaintext';
}

const GIT_DIR_PRIORITY = { '!': 4, D: 3, M: 3, R: 3, A: 2, U: 1 };

export function listDirectory(workspaceRoot, relPath = '', gitMap = null) {
  const root = realpathSync(workspaceRoot);
  const targetDir = resolveInsideWorkspace(root, relPath);
  const st = statSync(targetDir);
  if (!st.isDirectory()) {
    throw new Error(`Not a directory: ${relPath}`);
  }

  const dirStatusMap = new Map();
  if (gitMap) {
    for (const [fileRel, code] of Object.entries(gitMap)) {
      const weight = GIT_DIR_PRIORITY[code] || 1;
      let cur = dirname(fileRel);
      while (cur && cur !== '.' && cur !== '/') {
        const prev = dirStatusMap.get(cur);
        if (!prev || weight > (GIT_DIR_PRIORITY[prev] || 0)) {
          dirStatusMap.set(cur, code);
        }
        cur = dirname(cur);
      }
    }
  }

  const dirents = readdirSync(targetDir, { withFileTypes: true });
  const entries = [];

  for (const d of dirents) {
    if (ALWAYS_HIDDEN.has(d.name)) continue;
    const entryAbs = join(targetDir, d.name);
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) {
      try {
        const real = realpathSync(entryAbs);
        const rootPrefix = root.endsWith(sep) ? root : root + sep;
        if (real !== root && !real.startsWith(rootPrefix)) continue;
        isDir = statSync(real).isDirectory();
      } catch {
        continue;
      }
    }

    const entryRel = relative(root, entryAbs).split(sep).join('/');
    const dirGitStatus = isDir ? dirStatusMap.get(entryRel) || null : null;
    entries.push({
      name: d.name,
      relPath: entryRel,
      type: isDir ? 'dir' : 'file',
      ext: isDir ? '' : extname(d.name).toLowerCase(),
      muted: isDir && MUTED_DIRS.has(d.name),
      gitStatus: isDir ? dirGitStatus : gitMap ? gitMap[entryRel] || null : null,
      gitDirty: isDir ? Boolean(dirGitStatus) : false,
    });
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  return {
    workspace: root,
    relPath: relative(root, targetDir).split(sep).join('/'),
    entries,
  };
}

export function readFilePreview(workspaceRoot, relPath, { maxBytes = 262144 } = {}) {
  const root = realpathSync(workspaceRoot);
  const target = resolveInsideWorkspace(root, relPath);
  const st = statSync(target);
  if (st.isDirectory()) {
    throw new Error('Cannot read a directory as a file.');
  }

  const normalizedRel = relative(root, target).split(sep).join('/');
  const readLimit = Math.max(1024, Math.min(maxBytes, 524288));
  const buf = Buffer.allocUnsafe(Math.min(st.size, readLimit + 1));
  let bytesRead = 0;

  if (buf.length > 0) {
    const fd = openSync(target, 'r');
    try {
      bytesRead = readSync(fd, buf, 0, buf.length, 0);
    } finally {
      closeSync(fd);
    }
  }

  const fileUri = pathToFileURL(target).href;
  const name = basename(target);

  if (isBinaryBuffer(buf, bytesRead)) {
    return {
      workspace: root,
      relPath: normalizedRel,
      name,
      size: st.size,
      binary: true,
      truncated: false,
      lineCount: 0,
      language: 'binary',
      content: '',
      fileUri,
    };
  }

  const truncated = bytesRead > readLimit || st.size > readLimit;
  const sliceLen = truncated ? readLimit : bytesRead;
  const content = buf.subarray(0, sliceLen).toString('utf-8');
  const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;

  return {
    workspace: root,
    relPath: normalizedRel,
    name,
    size: st.size,
    binary: false,
    truncated,
    lineCount,
    language: detectLanguage(name),
    content,
    fileUri,
  };
}

function globToRegex(pattern) {
  // "./src" (as VS Code's Find in Folder writes it) means the workspace-relative "src"
  const cleaned = pattern.trim().replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  const escaped = cleaned
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/::DOUBLE_STAR::/g, '.*');
  const anchored = cleaned.includes('/') ? `^${escaped}($|/)` : `(^|/)${escaped}($|/)`;
  return new RegExp(anchored, 'i');
}

function parseGlobMatchers(globStr) {
  if (!globStr || !globStr.trim()) return null;
  const parts = globStr
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length ? parts.map(globToRegex) : null;
}

export function buildSearchRegex({
  query,
  caseSensitive = false,
  wholeWord = false,
  isRegex = false,
}) {
  if (!query || typeof query !== 'string') {
    throw new Error('Search query is required.');
  }
  const flags = caseSensitive ? 'g' : 'gi';
  let source = isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (wholeWord) {
    if (isRegex) {
      source = `\\b(?:${source})\\b`;
    } else {
      const lead = /^\w/.test(query) ? '\\b' : '';
      const trail = /\w$/.test(query) ? '\\b' : '';
      source = `${lead}${source}${trail}`;
    }
  }
  try {
    return new RegExp(source, flags);
  } catch (err) {
    throw new Error(`Invalid regex pattern: ${err.message}`);
  }
}

function computeReplacement(matchArr, replaceText, { isRegex = false, preserveCase = false } = {}) {
  const matched = matchArr[0];
  let out = replaceText;
  if (isRegex) {
    out = replaceText.replace(/\$(\$|&|\d+)/g, (_, token) => {
      if (token === '$') return '$';
      if (token === '&') return matched;
      const idx = Number(token);
      return idx > 0 && idx < matchArr.length ? matchArr[idx] ?? '' : `$${token}`;
    });
  }
  return preserveCase ? applyPreserveCase(matched, out) : out;
}

function loadRootGitignoreDirs(root) {
  const ignored = new Set();
  const giPath = join(root, '.gitignore');
  if (!existsSync(giPath)) return ignored;
  try {
    const text = readFileSync(giPath, 'utf-8');
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      if (line.includes('*') || line.includes('?')) continue;
      const clean = line.replace(/^\/+|\/+$/g, '');
      if (clean && !clean.includes('/')) ignored.add(clean);
    }
  } catch {
    // Ignore unreadable .gitignore
  }
  return ignored;
}

function walkProjectFiles(
  root,
  {
    includeMatchers = null,
    excludeMatchers = null,
    useIgnoreFiles = true,
    maxFilesToScan = 4000,
  } = {},
  onFile,
) {
  const gitignoreDirs = useIgnoreFiles ? loadRootGitignoreDirs(root) : new Set();
  const rootPrefix = root.endsWith(sep) ? root : root + sep;
  const stack = [root];
  let filesScanned = 0;
  let truncated = false;

  while (stack.length > 0 && !truncated) {
    const currentDir = stack.pop();
    let dirents;
    try {
      dirents = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    dirents.sort((a, b) => b.name.localeCompare(a.name));

    for (const d of dirents) {
      if (ALWAYS_HIDDEN.has(d.name) || d.isSymbolicLink()) continue;
      const abs = join(currentDir, d.name);

      if (d.isDirectory()) {
        if (useIgnoreFiles) {
          if (SEARCH_IGNORE_DIRS.has(d.name)) continue;
          if (currentDir === root && gitignoreDirs.has(d.name)) continue;
        }
        if (excludeMatchers) {
          const dirRel = relative(root, abs).split(sep).join('/');
          if (excludeMatchers.some((rx) => rx.test(dirRel))) continue;
        }
        stack.push(abs);
        continue;
      }

      if (!d.isFile() || !abs.startsWith(rootPrefix)) continue;

      const rel = relative(root, abs).split(sep).join('/');
      if (excludeMatchers && excludeMatchers.some((rx) => rx.test(rel))) continue;
      if (includeMatchers && !includeMatchers.some((rx) => rx.test(rel))) continue;

      filesScanned++;
      if (filesScanned > maxFilesToScan) {
        truncated = true;
        break;
      }

      const keepGoing = onFile(abs, rel, d.name);
      if (keepGoing === false) {
        truncated = true;
        break;
      }
    }
  }

  return { truncated };
}

export function searchWorkspace(
  workspaceRoot,
  {
    query,
    caseSensitive = false,
    wholeWord = false,
    isRegex = false,
    includeGlob = '',
    excludeGlob = '',
    useIgnoreFiles = true,
    maxMatches = 500,
    maxFiles = 100,
    onlyFiles = null,
  } = {},
) {
  const root = realpathSync(workspaceRoot);
  if (!query || typeof query !== 'string' || !query.trim()) {
    return { workspace: root, query: '', totalMatches: 0, fileCount: 0, truncated: false, files: [] };
  }

  const matcher = buildSearchRegex({ query, caseSensitive, wholeWord, isRegex });
  const multiline = String(query).includes('\n') || (isRegex && /\\n|\\r/.test(query));
  const includeMatchers = parseGlobMatchers(includeGlob);
  const excludeMatchers = parseGlobMatchers(excludeGlob);
  const results = [];
  let totalMatches = 0;
  const MAX_FILE_BYTES = 512 * 1024;

  const visit = (abs, rel) => {
      let st;
      try {
        st = statSync(abs);
      } catch {
        return true;
      }
      if (st.size === 0 || st.size > MAX_FILE_BYTES) return true;

      let buf;
      try {
        buf = readFileSync(abs);
      } catch {
        return true;
      }
      if (isBinaryBuffer(buf, buf.length)) return true;

      const text = buf.toString('utf-8');
      const lines = text.split(/\r?\n/);
      const fileMatches = [];
      let hitLimit = false;

      if (multiline) {
        // Match across lines on the whole text; report the line each match starts on
        const normalized = text.replace(/\r\n/g, '\n');
        matcher.lastIndex = 0;
        let m;
        while ((m = matcher.exec(normalized)) !== null) {
          if (m[0].length === 0) {
            matcher.lastIndex++;
            continue;
          }
          const lineIdx = normalized.slice(0, m.index).split('\n').length - 1;
          const lineStart = normalized.lastIndexOf('\n', m.index - 1) + 1;
          const lineText = lines[lineIdx] ?? '';
          fileMatches.push({
            line: lineIdx + 1,
            col: m.index - lineStart,
            rawCol: m.index - lineStart,
            matchLen: m[0].length,
            matchText: m[0],
            text: lineText.length > 220 ? `${lineText.slice(0, 220)}…` : lineText,
          });
          totalMatches++;
          if (totalMatches >= maxMatches) {
            hitLimit = true;
            break;
          }
        }
      }

      for (let idx = 0; !multiline && idx < lines.length; idx++) {
        const lineText = lines[idx];
        matcher.lastIndex = 0;
        let m;
        while ((m = matcher.exec(lineText)) !== null) {
          if (m[0].length === 0) {
            matcher.lastIndex++;
            continue;
          }

          const matchLen = m[0].length;
          const rawCol = m.index;
          let preview = lineText;
          let previewCol = rawCol;
          if (preview.length > 220) {
            const start = Math.max(0, rawCol - 60);
            const end = Math.min(preview.length, start + 220);
            preview =
              (start > 0 ? '…' : '') +
              preview.slice(start, end) +
              (end < lineText.length ? '…' : '');
            previewCol = rawCol - start + (start > 0 ? 1 : 0);
          }

          fileMatches.push({
            line: idx + 1,
            col: previewCol,
            rawCol,
            matchLen,
            matchText: m[0],
            text: preview,
          });
          totalMatches++;

          if (totalMatches >= maxMatches) {
            hitLimit = true;
            break;
          }
        }
        if (hitLimit) break;
      }

      if (fileMatches.length > 0) {
        const dName = dirname(rel);
        results.push({
          relPath: rel,
          name: basename(rel),
          dir: dName === '.' ? '' : dName,
          matches: fileMatches,
        });
        if (results.length >= maxFiles || hitLimit) return false;
      }
      return !hitLimit;
  };

  let truncated = false;
  if (Array.isArray(onlyFiles)) {
    for (const f of onlyFiles) {
      let abs;
      try {
        abs = resolveInsideWorkspace(root, f);
      } catch {
        continue;
      }
      if (visit(abs, relative(root, abs).split(sep).join('/')) === false) {
        truncated = true;
        break;
      }
    }
  } else {
    ({ truncated } = walkProjectFiles(
      root,
      { includeMatchers, excludeMatchers, useIgnoreFiles, maxFilesToScan: 20000 },
      visit,
    ));
  }

  return {
    workspace: root,
    query,
    totalMatches,
    fileCount: results.length,
    truncated,
    files: results,
  };
}

export function replaceInWorkspace(
  workspaceRoot,
  {
    query,
    replaceText = '',
    caseSensitive = false,
    wholeWord = false,
    isRegex = false,
    preserveCase = false,
    includeGlob = '',
    excludeGlob = '',
    useIgnoreFiles = true,
    relPath = null,
    onlyFiles = null,
    line = null,
    rawCol = null,
    matchLen = null,
    onWrite = null,
    dryRun = false,
  } = {},
) {
  const root = realpathSync(workspaceRoot);
  if (!query || typeof query !== 'string') {
    throw new Error('Search query is required for replace.');
  }
  const multiline = query.includes('\n') || (isRegex && /\\n|\\r/.test(query));
  const previews = [];
  // Every write goes through here: undo bookkeeping (onWrite) and replace preview (dryRun)
  const commit = (abs, before, after) => {
    onWrite?.(abs, before, after);
    if (dryRun) previews.push({ relPath: relative(root, abs).split(sep).join('/'), before, after });
    else writeFileSync(abs, after, 'utf-8');
  };

  const matcher = buildSearchRegex({ query, caseSensitive, wholeWord, isRegex });
  const MAX_FILE_BYTES = 512 * 1024;
  let replacedCount = 0;
  const modifiedPaths = [];

  const replaceSingleInFile = (targetRel) => {
    const abs = resolveInsideWorkspace(root, targetRel);
    const buf = readFileSync(abs);
    if (isBinaryBuffer(buf, buf.length)) throw new Error('Cannot replace in a binary file.');
    const raw = buf.toString('utf-8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    const idx = line - 1;
    if (idx < 0 || idx >= lines.length) {
      throw new Error(`Line ${line} is out of range.`);
    }
    const lineText = lines[idx];
    matcher.lastIndex = 0;
    let found = null;
    let m;
    while ((m = matcher.exec(lineText)) !== null) {
      if (m[0].length === 0) {
        matcher.lastIndex++;
        continue;
      }
      if (m.index === rawCol && (matchLen === null || m[0].length === matchLen)) {
        found = m;
        break;
      }
    }
    if (!found) {
      throw new Error('Match no longer exists at that position (file may have changed).');
    }
    const rep = computeReplacement(found, replaceText, { isRegex, preserveCase });
    lines[idx] = lineText.slice(0, found.index) + rep + lineText.slice(found.index + found[0].length);
    commit(abs, raw, lines.join(eol));
    replacedCount = 1;
    modifiedPaths.push(relative(root, abs).split(sep).join('/'));
  };

  const replaceAllInFile = (abs, rel) => {
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (st.size === 0 || st.size > MAX_FILE_BYTES) return;
    let buf;
    try {
      buf = readFileSync(abs);
    } catch {
      return;
    }
    if (isBinaryBuffer(buf, buf.length)) return;

    const raw = buf.toString('utf-8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    let fileCount = 0;

    if (multiline) {
      const normalized = raw.replace(/\r\n/g, '\n');
      matcher.lastIndex = 0;
      const next = normalized.replace(matcher, (...args) => {
        // (match, p1..pn, offset, string[, namedGroups])
        const tail = typeof args[args.length - 1] === 'object' ? 3 : 2;
        const m = Object.assign(args.slice(0, -tail), { index: args[args.length - tail] });
        fileCount++;
        return computeReplacement(m, replaceText, { isRegex, preserveCase });
      });
      if (fileCount > 0) {
        commit(abs, raw, eol === '\r\n' ? next.replace(/\n/g, '\r\n') : next);
        replacedCount += fileCount;
        modifiedPaths.push(rel);
      }
      return;
    }

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      matcher.lastIndex = 0;
      let nextLine = '';
      let lastIdx = 0;
      let m;
      let changed = false;
      while ((m = matcher.exec(lineText)) !== null) {
        if (m[0].length === 0) {
          matcher.lastIndex++;
          continue;
        }
        changed = true;
        fileCount++;
        const rep = computeReplacement(m, replaceText, { isRegex, preserveCase });
        nextLine += lineText.slice(lastIdx, m.index) + rep;
        lastIdx = m.index + m[0].length;
      }
      if (changed) {
        lines[i] = nextLine + lineText.slice(lastIdx);
      }
    }

    if (fileCount > 0) {
      commit(abs, raw, lines.join(eol));
      replacedCount += fileCount;
      modifiedPaths.push(rel);
    }
  };

  if (relPath && line !== null && rawCol !== null) {
    replaceSingleInFile(relPath);
  } else if (relPath) {
    const abs = resolveInsideWorkspace(root, relPath);
    const rel = relative(root, abs).split(sep).join('/');
    replaceAllInFile(abs, rel);
  } else if (Array.isArray(onlyFiles) && onlyFiles.length > 0) {
    for (const f of onlyFiles) {
      try {
        const abs = resolveInsideWorkspace(root, f);
        const rel = relative(root, abs).split(sep).join('/');
        replaceAllInFile(abs, rel);
      } catch {
        // Skip invalid or missing file paths
      }
    }
  } else {
    const includeMatchers = parseGlobMatchers(includeGlob);
    const excludeMatchers = parseGlobMatchers(excludeGlob);
    walkProjectFiles(
      root,
      { includeMatchers, excludeMatchers, useIgnoreFiles, maxFilesToScan: 4000 },
      (abs, rel) => {
        replaceAllInFile(abs, rel);
        return true;
      },
    );
  }

  return {
    workspace: root,
    replacedCount,
    filesModified: modifiedPaths.length,
    modifiedPaths,
    ...(dryRun ? { previews } : {}),
  };
}

export function listAllFiles(workspaceRoot, { maxFiles = 1500 } = {}) {
  const root = realpathSync(workspaceRoot);
  const files = [];
  const { truncated } = walkProjectFiles(root, { maxFilesToScan: maxFiles * 4 }, (_abs, rel, name) => {
    if (files.length >= maxFiles) return false;
    const parent = dirname(rel);
    files.push({
      relPath: rel,
      name,
      dir: parent === '.' ? '' : parent,
      ext: extname(name).toLowerCase(),
    });
    return true;
  });
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, truncated };
}

function unquoteGitPath(rawPath) {
  let p = rawPath;
  if (p.includes(' -> ')) {
    p = p.split(' -> ').pop();
  }
  if (p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return p;
}

const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function formatGitError(err, fallback = 'Git command failed') {
  if (err?.code === 'ENOENT') {
    return new Error('git is not installed or not on PATH. Install Git for Source Control.');
  }
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
  const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
  const raw = stderr || stdout || (err instanceof Error ? err.message : String(err));
  const firstLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 4)
    .join(' ');
  return new Error(firstLines || fallback);
}

async function runGit(root, args, { timeout = 12000, maxBuffer = 4 * 1024 * 1024, literalPathspecs = false } = {}) {
  try {
    const prefix = literalPathspecs
      ? ['--literal-pathspecs', '-c', 'core.quotePath=false', '-C', root]
      : ['-c', 'core.quotePath=false', '-C', root];
    return await execFileAsync('git', [...prefix, ...args], {
      maxBuffer,
      timeout,
      windowsHide: true,
    });
  } catch (err) {
    throw formatGitError(err);
  }
}

export async function getGitStatus(workspaceRoot) {
  const root = realpathSync(workspaceRoot);
  try {
    const { stdout } = await runGit(
      root,
      [
        'status',
        '--porcelain=v1',
        '-b',
        '-uall',
        '--',
        '.',
        ':!node_modules',
        ':!**/node_modules',
        ':!.DS_Store',
        ':!**/.DS_Store',
      ],
      {
        timeout: 6000,
      },
    );

    let branch = 'HEAD';
    let upstream = null;
    let ahead = 0;
    let behind = 0;
    let hasCommits = true;
    const staged = [];
    const unstaged = [];
    const merged = [];
    const map = {};

    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith('## ')) {
        const header = line.slice(3).trim();
        if (header.startsWith('No commits yet on ')) {
          branch = header.slice('No commits yet on '.length);
          hasCommits = false;
        } else if (header.startsWith('Initial commit on ')) {
          branch = header.slice('Initial commit on '.length);
          hasCommits = false;
        } else {
          const [refPart, trackPart] = header.split('...');
          branch = refPart.replace(/\s+\[.*\]$/, '').trim();
          if (trackPart) {
            const bracketMatch = trackPart.match(/\[(.*)\]$/);
            upstream = trackPart.replace(/\s*\[.*\]$/, '').trim();
            if (bracketMatch) {
              const ah = bracketMatch[1].match(/ahead (\d+)/);
              const bh = bracketMatch[1].match(/behind (\d+)/);
              if (ah) ahead = Number(ah[1]);
              if (bh) behind = Number(bh[1]);
            }
          }
        }
        continue;
      }

      if (line.length < 4) continue;
      const x = line[0];
      const y = line[1];
      const xy = x + y;
      const rawPath = line.slice(3);
      const relPath = unquoteGitPath(rawPath);
      const dName = dirname(relPath);
      const itemBase = {
        relPath,
        name: basename(relPath),
        dir: dName === '.' ? '' : dName,
      };
      if (rawPath.includes(' -> ')) itemBase.origPath = unquoteGitPath(rawPath.split(' -> ')[0]);

      if (UNMERGED_CODES.has(xy)) {
        merged.push({ ...itemBase, code: '!', conflict: true });
        map[relPath] = '!';
        continue;
      }

      if (x === '?' && y === '?') {
        unstaged.push({ ...itemBase, code: 'U', untracked: true });
        map[relPath] = 'U';
        continue;
      }

      if (x !== ' ') {
        staged.push({ ...itemBase, code: x, staged: true });
        map[relPath] = x;
      }
      if (y !== ' ') {
        unstaged.push({ ...itemBase, code: y, untracked: false });
        map[relPath] = y;
      }
    }

    return {
      workspace: root,
      isRepo: true,
      branch,
      upstream,
      ahead,
      behind,
      hasCommits,
      totalChanges: staged.length + unstaged.length + merged.length,
      staged,
      unstaged,
      merged,
      map,
    };
  } catch {
    return {
      workspace: root,
      isRepo: false,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      hasCommits: false,
      totalChanges: 0,
      staged: [],
      unstaged: [],
      merged: [],
      map: {},
    };
  }
}

export async function getGitDiff(workspaceRoot, relPath, { staged = false, untracked = false } = {}) {
  const root = realpathSync(workspaceRoot);
  resolveInsideWorkspace(root, relPath, { allowMissing: true });
  const normalizedRel = relPath.replace(/^[/\\]+/, '').split('\\').join('/');

  if (untracked) {
    const preview = readFilePreview(root, normalizedRel, { maxBytes: 131072 });
    if (preview.binary) {
      return {
        workspace: root,
        relPath: normalizedRel,
        staged: false,
        untracked: true,
        binary: true,
        diff: `Binary untracked file: ${normalizedRel} (${preview.size} bytes)`,
      };
    }
    const lines = preview.content.split(/\r?\n/);
    const header = [
      `diff --git a/${normalizedRel} b/${normalizedRel}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${normalizedRel}`,
      `@@ -0,0 +1,${lines.length} @@`,
    ];
    const body = lines.map((l) => `+${l}`);
    return {
      workspace: root,
      relPath: normalizedRel,
      staged: false,
      untracked: true,
      binary: false,
      truncated: preview.truncated,
      diff: [...header, ...body].join('\n'),
    };
  }

  const args = ['--literal-pathspecs', '-C', root, 'diff', '--no-color', '--unified=3'];
  if (staged) args.push('--cached');
  args.push('--', normalizedRel);

  const { stdout } = await execFileAsync('git', args, {
    maxBuffer: 2 * 1024 * 1024,
    timeout: 6000,
  });

  const maxLen = 256 * 1024;
  const truncated = stdout.length > maxLen;
  const diff = truncated ? stdout.slice(0, maxLen) : stdout;

  return {
    workspace: root,
    relPath: normalizedRel,
    staged,
    untracked: false,
    binary: /^Binary files /m.test(diff),
    truncated,
    diff: diff || '(No diff output)',
  };
}

function sanitizeRelPaths(root, relPaths) {
  if (!Array.isArray(relPaths) || relPaths.length === 0) return [];
  const out = [];
  for (const raw of relPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    resolveInsideWorkspace(root, raw, { allowMissing: true });
    out.push(raw.replace(/^[/\\]+/, '').split('\\').join('/'));
  }
  return out;
}

export async function gitStage(workspaceRoot, { relPaths = [], all = false } = {}) {
  const root = realpathSync(workspaceRoot);
  if (all) {
    await runGit(root, ['add', '-A']);
    return { ok: true, output: 'Staged all changes' };
  }
  const clean = sanitizeRelPaths(root, relPaths);
  if (clean.length === 0) throw new Error('No files specified to stage.');
  await runGit(root, ['add', '--', ...clean], { literalPathspecs: true });
  return { ok: true, output: `Staged ${clean.length} file(s)` };
}

export async function gitUnstage(workspaceRoot, { relPaths = [], all = false } = {}) {
  const root = realpathSync(workspaceRoot);
  const status = await getGitStatus(root);
  const clean = all ? [] : sanitizeRelPaths(root, relPaths);
  if (!all && clean.length === 0) throw new Error('No files specified to unstage.');

  if (!status.hasCommits) {
    if (all) {
      await runGit(root, ['rm', '--cached', '-r', '--quiet', '--', '.']);
    } else {
      await runGit(root, ['rm', '--cached', '--quiet', '--', ...clean], { literalPathspecs: true });
    }
    return { ok: true, output: all ? 'Unstaged all changes' : `Unstaged ${clean.length} file(s)` };
  }

  if (all) {
    await runGit(root, ['reset', 'HEAD', '--']);
    return { ok: true, output: 'Unstaged all changes' };
  }
  await runGit(root, ['reset', 'HEAD', '--', ...clean], { literalPathspecs: true });
  return { ok: true, output: `Unstaged ${clean.length} file(s)` };
}

export async function gitDiscard(workspaceRoot, { items = [], all = false } = {}) {
  const root = realpathSync(workspaceRoot);
  if (all) {
    const status = await getGitStatus(root);
    if (status.hasCommits) {
      await runGit(root, ['checkout', '--', '.']);
    }
    await runGit(root, ['clean', '-fd']);
    return { ok: true, output: 'Discarded all unstaged changes' };
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('No files specified to discard.');
  }

  const tracked = [];
  const untracked = [];
  for (const item of items) {
    const rel = typeof item === 'string' ? item : item?.relPath;
    if (!rel) continue;
    const normRel = rel.replace(/^[/\\]+|[/\\]+$/g, '').split('\\').join('/');
    if (typeof item === 'object' && item.untracked) {
      const base = basename(normRel);
      if (!normRel || !base || base === '.' || base === '..') {
        throw new Error('Cannot discard the workspace root.');
      }
      const parentRel = dirname(normRel) === '.' ? '' : dirname(normRel);
      const parentAbs = resolveInsideWorkspace(root, parentRel);
      const abs = join(parentAbs, base);
      if (abs === root || !abs.startsWith(root + sep)) {
        throw new Error('Path escapes workspace root.');
      }
      untracked.push(abs);
    } else {
      resolveInsideWorkspace(root, normRel, { allowMissing: true });
      tracked.push(normRel);
    }
  }

  if (tracked.length > 0) {
    await runGit(root, ['checkout', '--', ...tracked], { literalPathspecs: true });
  }
  for (const abs of untracked) {
    let present = false;
    try {
      lstatSync(abs);
      present = true;
    } catch {
      present = false;
    }
    if (present) {
      rmSync(abs, { recursive: true, force: true });
    }
  }
  return { ok: true, output: `Discarded ${tracked.length + untracked.length} file(s)` };
}

export async function gitCommit(workspaceRoot, { message = '', amend = false, stageAll = false } = {}) {
  const root = realpathSync(workspaceRoot);
  const trimmed = typeof message === 'string' ? message.trim() : '';
  if (!amend && !trimmed) {
    throw new Error('Please enter a commit message.');
  }

  if (stageAll) {
    await runGit(root, ['add', '-A']);
  }

  const args = ['commit'];
  if (amend) {
    args.push('--amend');
    if (trimmed) args.push('-m', trimmed);
    else args.push('--no-edit');
  } else {
    args.push('-m', trimmed);
  }

  const { stdout } = await runGit(root, args, { timeout: 20000 });
  const summary = stdout.trim().split(/\r?\n/)[0] || 'Committed';
  return { ok: true, output: summary };
}

export async function gitSyncAction(workspaceRoot, action) {
  const root = realpathSync(workspaceRoot);
  const status = await getGitStatus(root);
  if (!status.isRepo) throw new Error('Not a git repository.');

  switch (action) {
    case 'pull': {
      const { stdout } = await runGit(root, ['pull'], { timeout: 30000 });
      return { ok: true, output: stdout.trim().split(/\r?\n/)[0] || 'Pulled latest changes' };
    }
    case 'push': {
      const { stdout } = await runGit(root, ['push'], { timeout: 30000 });
      return { ok: true, output: stdout.trim().split(/\r?\n/)[0] || 'Pushed commits' };
    }
    case 'publish': {
      const branch = status.branch;
      if (!branch || branch === 'HEAD') throw new Error('Cannot publish detached HEAD.');
      await runGit(root, ['push', '-u', 'origin', branch], { timeout: 30000 });
      return { ok: true, output: `Published branch ${branch} to origin` };
    }
    case 'sync': {
      if (status.upstream) {
        await runGit(root, ['pull'], { timeout: 30000 });
        await runGit(root, ['push'], { timeout: 30000 });
        return { ok: true, output: 'Synced with remote' };
      }
      if (!status.branch || status.branch === 'HEAD') throw new Error('Cannot publish detached HEAD.');
      await runGit(root, ['push', '-u', 'origin', status.branch], { timeout: 30000 });
      return { ok: true, output: `Published branch ${status.branch}` };
    }
    case 'fetch': {
      await runGit(root, ['fetch', '--all', '--prune'], { timeout: 30000 });
      return { ok: true, output: 'Fetched remotes' };
    }
    case 'stash': {
      const { stdout } = await runGit(root, ['stash', 'push', '-u'], { timeout: 15000 });
      return { ok: true, output: stdout.trim() || 'Stashed changes' };
    }
    case 'stash_pop': {
      const { stdout } = await runGit(root, ['stash', 'pop'], { timeout: 15000 });
      return { ok: true, output: stdout.trim().split(/\r?\n/)[0] || 'Popped latest stash' };
    }
    case 'undo_last_commit': {
      await runGit(root, ['reset', '--soft', 'HEAD~1'], { timeout: 15000 });
      return { ok: true, output: 'Undid last commit (changes kept staged)' };
    }
    default:
      throw new Error(`Unknown git action: ${action}`);
  }
}

export async function gitListBranches(workspaceRoot) {
  const root = realpathSync(workspaceRoot);
  try {
    const { stdout } = await runGit(root, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(HEAD)\t%(refname:short)\t%(refname)\t%(upstream:short)\t%(objectname:short)\t%(contents:subject)',
      'refs/heads',
      'refs/remotes',
    ]);
    const local = [];
    const remote = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [head, name, fullRef, upstream, hash, ...subjectParts] = line.split('\t');
      if (fullRef.endsWith('/HEAD')) continue;
      const entry = {
        current: head === '*',
        name,
        upstream: upstream || null,
        hash: hash || '',
        subject: subjectParts.join('\t') || '',
        isRemote: fullRef.startsWith('refs/remotes/'),
      };
      if (entry.isRemote) remote.push(entry);
      else local.push(entry);
    }
    return { workspace: root, local, remote };
  } catch {
    return { workspace: root, local: [], remote: [] };
  }
}

export async function gitCheckoutBranch(workspaceRoot, { branch, create = false } = {}) {
  const root = realpathSync(workspaceRoot);
  const name = typeof branch === 'string' ? branch.trim() : '';
  if (!name || name.startsWith('-')) {
    throw new Error('Invalid branch name.');
  }
  await runGit(root, ['check-ref-format', '--branch', name]);
  if (create) {
    await runGit(root, ['switch', '-c', name]);
    return { ok: true, output: `Created and switched to branch ${name}` };
  }
  await runGit(root, ['switch', name]);
  return { ok: true, output: `Switched to branch ${name}` };
}

export async function gitLog(workspaceRoot, { limit = 20 } = {}) {
  const root = realpathSync(workspaceRoot);
  const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 50));
  try {
    const { stdout } = await runGit(root, [
      'log',
      `-${safeLimit}`,
      '--format=%H\t%h\t%P\t%D\t%an\t%ar\t%s',
    ]);
    const commits = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [hash, shortHash, parents, refsRaw, author, relativeDate, ...subjectParts] = line.split('\t');
      const refs = refsRaw
        ? refsRaw
            .split(',')
            .map((r) => r.trim())
            .filter(Boolean)
        : [];
      commits.push({
        hash,
        shortHash,
        parents: parents ? parents.split(' ').filter(Boolean) : [],
        refs,
        author,
        relativeDate,
        subject: subjectParts.join('\t') || '',
      });
    }
    return { workspace: root, commits };
  } catch {
    return { workspace: root, commits: [] };
  }
}

export async function gitShowCommit(workspaceRoot, hash) {
  const root = realpathSync(workspaceRoot);
  if (typeof hash !== 'string' || !/^[0-9a-f]{4,40}$/i.test(hash.trim())) {
    throw new Error('Invalid commit hash.');
  }
  const cleanHash = hash.trim();
  const { stdout } = await runGit(
    root,
    ['show', '--stat', '--patch', '--no-color', cleanHash],
    { maxBuffer: 2 * 1024 * 1024, timeout: 8000 },
  );
  const maxLen = 256 * 1024;
  const truncated = stdout.length > maxLen;
  const diff = truncated ? stdout.slice(0, maxLen) : stdout;
  return {
    workspace: root,
    relPath: cleanHash.slice(0, 8),
    commitHash: cleanHash,
    staged: false,
    untracked: false,
    binary: false,
    truncated,
    diff: diff || '(Empty commit)',
  };
}

export function parseGitCloneUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url) throw new Error('Repository URL is required.');
  if (url.startsWith('-')) throw new Error('Repository URL cannot start with "-".');
  if (/[\s\0\r\n]/.test(url)) throw new Error('Repository URL cannot contain whitespace.');
  if (/^(file|ext):/i.test(url)) throw new Error('Unsupported repository URL scheme.');

  let pathPart = '';
  if (/^(https?|ssh|git):\/\//i.test(url)) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('Invalid repository URL.');
    }
    if (!parsed.hostname) throw new Error('Repository URL must include a host.');
    pathPart = parsed.pathname;
  } else if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s:]+$/.test(url)) {
    // SCP-style SSH URL, e.g. git@github.com:org/repo.git
    pathPart = url.slice(url.indexOf(':') + 1);
  } else {
    throw new Error('Enter a valid Git URL (https://... or git@host:org/repo.git).');
  }

  const trimmedPath = pathPart.replace(/\/+$/, '');
  const lastSeg = trimmedPath.split('/').pop() || '';
  const repoName = lastSeg.replace(/\.git$/i, '').trim();
  if (!repoName || repoName === '.' || repoName === '..' || /[/\\\0]/.test(repoName)) {
    throw new Error('Could not determine a safe repository folder name from URL.');
  }
  return { url, repoName };
}

export async function gitCloneRepository(repoUrl, parentDir) {
  const { url, repoName } = parseGitCloneUrl(repoUrl);
  const parentRoot = resolveWorkspaceRoot(parentDir);
  const targetDir = join(parentRoot, repoName);
  if (existsSync(targetDir)) {
    throw new Error(`Destination folder already exists: ${targetDir}`);
  }
  try {
    await execFileAsync('git', ['clone', '--', url, targetDir], {
      cwd: parentRoot,
      timeout: 120000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (err) {
    const detail = (err?.stderr || err?.stdout || err?.message || 'git clone failed').trim();
    throw new Error(detail.split(/\r?\n/).slice(-3).join(' '));
  }
  return {
    ok: true,
    repoName,
    targetDir: realpathSync(targetDir),
    parentDir: parentRoot,
  };
}

// Commit message heuristics live in commit_message.mjs (re-exported for existing callers)
export {
  buildCommitSuggestions,
  buildCommitSuggestionsFromSource,
  buildHeuristicCommitMessage,
  commitWarnings,
  detectCommitLanguage,
  groupFilesByFeature,
  inferFeatureArea,
  isSecretFile,
  learnRepoStyle,
  ticketFromBranch,
} from './commit_message.mjs';
// Repo commit style learned from history, cached per HEAD (one cheap `git log`, trees only)
const repoStyleCache = new Map();

async function repoCommitStyle(root) {
  let head = '';
  try {
    head = (await runGit(root, ['rev-parse', 'HEAD'], { timeout: 3000 })).stdout.trim();
  } catch {
    return learnRepoStyle('');
  }
  const hit = repoStyleCache.get(root);
  if (hit && hit.head === head) return hit.style;
  let style;
  try {
    const { stdout } = await runGit(root, ['log', '-n', '400', '--no-merges', '--format=%x1e%s', '--name-status', '-M'], {
      timeout: 8000,
      maxBuffer: 16 * 1024 * 1024,
    });
    style = learnRepoStyle(stdout);
  } catch {
    style = learnRepoStyle('');
  }
  repoStyleCache.set(root, { head, style });
  if (repoStyleCache.size > 20) repoStyleCache.delete(repoStyleCache.keys().next().value);
  return style;
}

const SIDE_FILE_RE = /(^|\/)(package\.json|composer\.json)$|\.(md|mdx)$|(^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(^|\/)\.gitlab-ci\.yml$/i;

/** Old / new text of the few files the generator reads whole (manifests, Markdown, CI). */
async function prefetchSides(root, files, useStaged) {
  const oldText = new Map();
  const newText = new Map();
  const picks = files.filter((f) => SIDE_FILE_RE.test(f.relPath) && !isSecretFile(f.relPath)).slice(0, 12);
  const show = async (spec) => {
    try {
      const { stdout } = await runGit(root, ['show', spec], { timeout: 3000, maxBuffer: 512 * 1024 });
      return stdout;
    } catch {
      return null;
    }
  };
  await Promise.all(
    picks.map(async (f) => {
      const oldPath = f.origPath || f.relPath;
      oldText.set(f.relPath, useStaged ? await show(`HEAD:${oldPath}`) : (await show(`:${oldPath}`)) ?? (await show(`HEAD:${oldPath}`)));
      if (f.code === 'D') newText.set(f.relPath, null);
      else if (useStaged) newText.set(f.relPath, await show(`:${f.relPath}`));
      else {
        try {
          const p = readFilePreview(root, f.relPath, { maxBytes: 512 * 1024 });
          newText.set(f.relPath, p.binary ? null : p.content);
        } catch {
          newText.set(f.relPath, null);
        }
      }
    }),
  );
  return { getOld: (p) => oldText.get(p) ?? null, getNew: (p) => newText.get(p) ?? null };
}

async function collectGitCommitContext(root) {
  const status = await getGitStatus(root);
  if (!status.isRepo) throw new Error('Not a git repository.');

  const useStaged = status.staged.length > 0;
  const targetFiles = useStaged ? status.staged : [...status.unstaged, ...status.merged];
  if (targetFiles.length === 0) {
    throw new Error('No changes to generate a commit message for.');
  }

  let numstat = {};
  const diffByFile = new Map();
  try {
    const diffFlags = useStaged ? ['--cached'] : [];
    const [{ stdout: statOut }, { stdout: patchOut }] = await Promise.all([
      runGit(root, ['diff', ...diffFlags, '-M', '--numstat', '-z'], { timeout: 6000 }),
      runGit(root, ['diff', ...diffFlags, '-M', '--no-color', '--unified=2'], { maxBuffer: 4 * 1024 * 1024, timeout: 6000 }),
    ]);
    numstat = parseNumstatZ(statOut);
    for (const [rel, sec] of splitDiffByFile(patchOut)) diffByFile.set(rel, sec);
  } catch {
    // Proceed with file list + untracked preview
  }

  if (!useStaged) {
    const untrackedFiles = targetFiles
      .filter((f) => f.untracked && !isSecretFile(f.relPath))
      .sort((a, b) => filePriority(b.relPath) - filePriority(a.relPath))
      .slice(0, 12);
    for (const uf of untrackedFiles) {
      try {
        const p = readFilePreview(root, uf.relPath, { maxBytes: 65536 });
        if (!p.binary) {
          const lines = p.content.split(/\r?\n/);
          numstat[uf.relPath] = { add: lines.length, del: 0 };
          const snippet =
            `diff --git a/${uf.relPath} b/${uf.relPath}\n--- /dev/null\n+++ b/${uf.relPath}\n` +
            lines
              .slice(0, 60)
              .map((l) => `+${l}`)
              .join('\n');
          diffByFile.set(uf.relPath, snippet);
        }
      } catch {
        // Skip unreadable untracked file
      }
    }
  }

  // Never analyze or send the contents of secrets files
  for (const rel of [...diffByFile.keys()]) {
    if (isSecretFile(rel)) diffByFile.set(rel, `diff --git a/${rel} b/${rel}\n(contents hidden: secrets file)`);
  }

  let recentSubjects = [];
  if (status.hasCommits) {
    try {
      const { stdout: logOut } = await runGit(root, ['log', '-n', '10', '--no-merges', '--pretty=format:%s'], { timeout: 4000 });
      recentSubjects = logOut
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      recentSubjects = [];
    }
  }

  const [sides, style] = await Promise.all([prefetchSides(root, targetFiles, useStaged), repoCommitStyle(root)]);
  return {
    status,
    useStaged,
    targetFiles,
    numstat,
    diffByFile,
    recentSubjects,
    ticket: ticketFromBranch(status.branch),
    style,
    getOld: sides.getOld,
    getNew: sides.getNew,
  };
}

function commitPromptRules({ recentSubjects, language, scopeHint = '', trailer = '', ticket = null }) {
  const formatRule = usesConventional(recentSubjects)
    ? `- Subject line <= 72 characters, imperative mood, Conventional Commits format${scopeHint ? ` using scope "${scopeHint}" (e.g. feat(${scopeHint}): ...)` : ' (e.g. feat(scope): ...)'}.`
    : `- Subject line <= 72 characters, imperative mood, matching the repo's commit style.`;
  const langRule =
    language === 'id'
      ? '- Write the description and body in Indonesian (keep the Conventional Commits type/scope in English).'
      : '- Write in English.';
  return [
    formatRule,
    langRule,
    '- Say what changed for the user or the behavior, and why if non-obvious (avoid bare file lists or internal variable names).',
    '- For any non-trivial change (multiple files, multiple behaviors/guards, or >12 changed lines), add a blank line and 2-5 concise, informative bullet points explaining the specific updates.',
    ticket ? `- End with the trailer line: ${ticket.trailer}` : '',
    trailer ? `- End with the exact trailer line: ${trailer}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function commitPromptMaterial({ files, numstat, diffExcerpt, recentSubjects }) {
  const fileSummary = sortFilesByImpact(files, numstat)
    .slice(0, 40)
    .map((f) => {
      const st = numstat[f.relPath];
      const delta = st && (st.add || st.del) ? ` (+${st.add}/-${st.del})` : '';
      return `${f.code} ${f.origPath ? `${f.origPath} -> ` : ''}${f.relPath}${delta}`;
    })
    .join('\n');
  const styleHint = recentSubjects.length ? `Recent commit subjects in this repo:\n${recentSubjects.slice(0, 6).join('\n')}\n\n` : '';
  return `${styleHint}Changed files:\n${fileSummary}\n\nDiff excerpt:\n${diffExcerpt}`;
}

async function sampleCommitMessageViaMcp(mcpServer, { files, numstat, diffExcerpt, recentSubjects, useStaged, scopeHint = '', trailer = '', language = 'en', ticket = null }) {
  const clientCaps = mcpServer?.server?.getClientCapabilities?.();
  if (!clientCaps?.sampling || typeof mcpServer?.server?.createMessage !== 'function') return null;
  const prompt =
    `Write a concise, accurate git commit message for the following ${useStaged ? 'staged' : 'working tree'} changes.\n` +
    `Rules:\n${commitPromptRules({ recentSubjects, language, scopeHint, trailer, ticket })}\n` +
    `- Return ONLY the commit message text (no markdown fences, no commentary).\n\n` +
    commitPromptMaterial({ files, numstat, diffExcerpt: diffExcerpt.slice(0, 10000), recentSubjects });
  let samplingTimer;
  try {
    const sampled = await Promise.race([
      mcpServer.server.createMessage({
        messages: [{ role: 'user', content: { type: 'text', text: prompt } }],
        modelPreferences: { speedPriority: 0.8, costPriority: 0.7, intelligencePriority: 0.5 },
        maxTokens: 320,
      }),
      new Promise((_, reject) => {
        samplingTimer = setTimeout(() => reject(new Error('sampling timeout')), 15000);
      }),
    ]).finally(() => clearTimeout(samplingTimer));
    const rawText =
      typeof sampled?.content?.text === 'string'
        ? sampled.content.text
        : Array.isArray(sampled?.content)
          ? sampled.content.map((c) => c?.text || '').join('\n')
          : '';
    const cleaned = rawText
      .trim()
      .replace(/^```[a-z]*\n?/i, '')
      .replace(/\n?```$/i, '')
      .trim();
    if (!cleaned) return null;
    return appendTrailer(cleaned, trailer);
  } catch {
    return null;
  }
}

async function buildDynamicGroupsWithHunks(root, ctx) {
  const baseGroups = groupFilesByFeature(ctx.targetFiles, ctx.numstat, {
    diffByFile: ctx.diffByFile,
    getNew: ctx.getNew,
  });
  let hunkMap = new Map();
  try {
    const rels = ctx.targetFiles.map((f) => f.relPath);
    hunkMap = await collectFileHunks(root, ctx.useStaged ? { stagedPaths: rels } : { unstagedPaths: rels });
  } catch {
    // Plan still works at file level
  }

  // Clone groups with per-entry hunkIds tracking (null = whole file)
  const byScope = new Map(
    baseGroups.map((g) => [g.scope, { ...g, entries: g.files.map((file) => ({ file, hunkIds: null })) }]),
  );
  const ensureGroup = (scope) => {
    if (!byScope.has(scope)) byScope.set(scope, { id: scope, scope, files: [], entries: [], add: 0, del: 0, churn: 0 });
    return byScope.get(scope);
  };

  if (baseGroups.length >= 2 && hunkMap.size > 0) {
    const snapshots = baseGroups.map((g) => [g.scope, [...byScope.get(g.scope).entries]]);
    for (const [scope] of snapshots) byScope.get(scope).entries = [];
    for (const [scope, origEntries] of snapshots) {
      const grp = byScope.get(scope);
      for (const entry of origEntries) {
        const hInfo = hunkMap.get(entry.file.relPath);
        const routed = hInfo && hInfo.hunks.length >= 1 && !isSecretFile(entry.file.relPath)
          ? routeHunksToGroups(entry.file, hInfo.hunks, baseGroups, ctx.diffByFile)
          : null;
        if (!routed) {
          grp.entries.push(entry);
          continue;
        }
        if (routed.singleScope && routed.singleScope !== scope) {
          ensureGroup(routed.singleScope).entries.push(entry);
        } else if (routed.byScope) {
          for (const [targetScope, ids] of routed.byScope.entries()) {
            ensureGroup(targetScope).entries.push({ file: entry.file, hunkIds: ids });
          }
        } else {
          grp.entries.push(entry);
        }
      }
    }
  }

  // Regroup by what calls what; keeps the path groups when the code shows no relation
  const related = regroupByRelations(root, ctx, [...byScope.values()], hunkMap);

  const groups = (related || [...byScope.values()])
    .filter((g) => g.entries.length > 0)
    .map((g) => {
      let add = 0;
      let del = 0;
      const diffByFile = new Map(ctx.diffByFile);
      const numstat = { ...ctx.numstat };
      for (const e of g.entries) {
        const rel = e.file.relPath;
        if (e.hunkIds && hunkMap.has(rel)) {
          const hInfo = hunkMap.get(rel);
          const chosen = hInfo.hunks.filter((hk) => e.hunkIds.includes(hk.id));
          diffByFile.set(rel, hInfo.header + chosen.map((hk) => hk.text).join(''));
          const hAdd = chosen.reduce((n, hk) => n + hk.add, 0);
          const hDel = chosen.reduce((n, hk) => n + hk.del, 0);
          numstat[rel] = { add: hAdd, del: hDel };
          add += hAdd;
          del += hDel;
        } else if (numstat[rel]) {
          add += numstat[rel].add;
          del += numstat[rel].del;
        }
      }
      const files = sortFilesByImpact(g.entries.map((e) => e.file), numstat);
      const entryByPath = new Map(g.entries.map((e) => [e.file.relPath, e]));
      return {
        id: g.id,
        scope: g.scope,
        files,
        entries: files.map((f) => entryByPath.get(f.relPath)),
        diffByFile,
        numstat,
        add,
        del,
        churn: add + del,
      };
    });
  // The relation order already puts shared code before its users; only the path groups need sorting
  if (!related) groups.sort((a, b) => b.churn - a.churn || b.files.length - a.files.length || a.scope.localeCompare(b.scope));

  return { groups, hunkMap };
}

const FOLLOWER_SCOPES = new Set(['docs', 'ci', 'deps', 'config']);
const FOLLOWER_PATH_RE = /(^|\/)(tests?|__tests__)\/|[._](test|spec)\.[a-z]+$/i;

/** Every line of a new or unsplittable file, for analysis and preview. Secrets are never read. */
function fileDiffSection(root, ctx, f) {
  if (isSecretFile(f.relPath)) return `diff --git a/${f.relPath} b/${f.relPath}\n(contents hidden: secrets file)`;
  if (f.untracked) {
    try {
      const p = readFilePreview(root, f.relPath, { maxBytes: 65536 });
      if (p.binary) return '';
      const lines = p.content.replace(/\n$/, '').split(/\r?\n/);
      return `diff --git a/${f.relPath} b/${f.relPath}\n--- /dev/null\n+++ b/${f.relPath}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
    } catch {
      return '';
    }
  }
  return ctx.diffByFile.get(f.relPath) || '';
}

function changedLines(diffText) {
  const added = [];
  const removed = [];
  let inHunk = false;
  for (const line of String(diffText).split('\n')) {
    if (line.startsWith('@@')) inHunk = true;
    else if (!inHunk) continue;
    else if (line[0] === '+') added.push(line.slice(1));
    else if (line[0] === '-') removed.push(line.slice(1));
  }
  return { added, removed };
}

function regroupByRelations(root, ctx, pathGroups, hunkMap) {
  const units = [];
  for (const g of pathGroups) {
    for (const { file, hunkIds } of g.entries) {
      const rel = file.relPath;
      const follower = FOLLOWER_SCOPES.has(g.scope) || FOLLOWER_PATH_RE.test(rel);
      const base = { relPath: rel, file, scope: g.scope, follower, isNew: Boolean(file.untracked) || file.code === 'A' };
      const info = isSecretFile(rel) ? null : hunkMap.get(rel);
      if (info) {
        for (const hk of info.hunks) {
          if (hunkIds && !hunkIds.includes(hk.id)) continue;
          units.push({ ...base, hunkId: hk.id, churn: hk.add + hk.del, ...changedLines(hk.text) });
        }
      } else {
        const lines = isSecretFile(rel) ? { added: [], removed: [] } : changedLines(fileDiffSection(root, ctx, file));
        units.push({ ...base, hunkId: null, churn: lines.added.length + lines.removed.length, ...lines });
      }
    }
  }
  const result = groupByRelations(units);
  if (!result) return null;

  return result.map((group, index) => {
    const byFile = new Map();
    for (const i of group.units) {
      const u = units[i];
      if (!byFile.has(u.relPath)) byFile.set(u.relPath, { file: u.file, ids: [] });
      if (u.hunkId) byFile.get(u.relPath).ids.push(u.hunkId);
    }
    const entries = [...byFile].map(([rel, { file, ids }]) => ({
      file,
      // All of a file's hunks in one group means the whole file
      hunkIds: ids.length && ids.length < hunkMap.get(rel).hunks.length ? ids : null,
    }));
    const clash = result.findIndex((other) => other.scope === group.scope) !== index;
    return { id: clash ? `${group.scope}-${index + 1}` : group.scope, scope: group.scope, entries };
  });
}

/**
 * Context for the Antigravity agent to write the message itself (sampling is not available there):
 * file list, a prioritized diff excerpt with secrets removed, and the repo's conventions.
 */
export async function buildAgentCommitContext(workspaceRoot, { language = 'auto', mode = 'single' } = {}) {
  const root = realpathSync(workspaceRoot);
  const ctx = await collectGitCommitContext(root);
  const lang = detectCommitLanguage(ctx.recentSubjects, language);
  const groups = groupFilesByFeature(ctx.targetFiles, ctx.numstat, { diffByFile: ctx.diffByFile, getNew: ctx.getNew });
  const diffExcerpt = buildPrioritizedDiffExcerpt(ctx.targetFiles, ctx.numstat, ctx.diffByFile, 24000);
  const { warnings, suggestSplit } = commitWarnings(root, ctx.targetFiles, groups);
  const assetNotes = assetFamilies(ctx.targetFiles, 'en').map((fam) => {
    const owner = groups.find((g) => g.files.includes(fam.files[0]));
    return `${fam.label} [${fam.code === 'A' ? 'new' : fam.code === 'D' ? 'deleted' : 'modified'}]${owner ? ` in "${owner.scope}"` : ''}`;
  });

  let planText = '';
  if (mode === 'plan') {
    const { groups: dynGroups, hunkMap } = await buildDynamicGroupsWithHunks(root, ctx);
    const lines = ['\nSuggested split groups (you can adjust and send via sidekick_set_commit_plan):'];
    dynGroups.forEach((g, idx) => {
      const items = g.entries.map((e) =>
        e.hunkIds ? `${e.file.relPath} [hunks: ${e.hunkIds.join(', ')}]` : e.file.relPath,
      );
      lines.push(`${idx + 1}. scope="${g.scope}": ${items.join(', ')}`);
    });
    const multiHunk = [...hunkMap.entries()].filter(([rel, h]) => h.hunks.length > 1 && !isSecretFile(rel));
    if (multiHunk.length) {
      lines.push('\nAvailable hunks for multi-hunk files:');
      for (const [rel, h] of multiHunk.slice(0, 10)) {
        lines.push(`- ${rel}:`);
        for (const hk of h.hunks.slice(0, 12)) {
          lines.push(`  * ${hk.id} (${hk.header.slice(0, 80)}) [+${hk.add}/-${hk.del}]`);
        }
      }
    }
    planText = `${lines.join('\n')}\n`;
  }

  const text =
    `Repository: ${root}\nBranch: ${ctx.status.branch}\nChanges: ${ctx.useStaged ? 'staged (only these will be committed)' : 'working tree (nothing staged; all changes will be committed)'}\n` +
    `Feature areas: ${groups.map((g) => g.scope).join(', ')}\n` +
    (assetNotes.length ? `Assets (binary, no text diff; density copies are one asset): ${assetNotes.join('; ')}\n` : '') +
    (warnings.length ? `Warnings for the user: ${warnings.map((w) => w.text).join('; ')}\n` : '') +
    (suggestSplit ? 'Note: the changes span many areas; mention in your chat reply that Split & Commit by Feature may be better (or call sidekick_set_commit_plan).\n' : '') +
    planText +
    `\nRules for the message:\n${commitPromptRules({ recentSubjects: ctx.recentSubjects, language: lang, scopeHint: groups.length === 1 ? groups[0].scope : '', ticket: ctx.ticket })}\n\n` +
    commitPromptMaterial({ files: ctx.targetFiles, numstat: ctx.numstat, diffExcerpt, recentSubjects: ctx.recentSubjects });
  return { workspace: root, text, language: lang, target: ctx.useStaged ? 'staged' : 'working-tree' };
}

export async function generateCommitMessage(workspaceRoot, { mcpServer = null, language = 'auto', prefix = '' } = {}) {
  const root = realpathSync(workspaceRoot);
  const ctx = await collectGitCommitContext(root);
  const lang = detectCommitLanguage(ctx.recentSubjects, language);
  const groups = groupFilesByFeature(ctx.targetFiles, ctx.numstat, { diffByFile: ctx.diffByFile, getNew: ctx.getNew });
  const diffExcerpt = buildPrioritizedDiffExcerpt(ctx.targetFiles, ctx.numstat, ctx.diffByFile, 14000);
  const { warnings, suggestSplit } = commitWarnings(root, ctx.targetFiles, groups);
  const base = {
    workspace: root,
    target: ctx.useStaged ? 'staged' : 'working-tree',
    fileCount: ctx.targetFiles.length,
    groupCount: groups.length,
    features: groups.map((g) => g.scope),
    language: lang,
    warnings,
    suggestSplit,
  };

  const aiMessage = await sampleCommitMessageViaMcp(mcpServer, {
    files: ctx.targetFiles,
    numstat: ctx.numstat,
    diffExcerpt,
    recentSubjects: ctx.recentSubjects,
    useStaged: ctx.useStaged,
    scopeHint: groups.length === 1 ? groups[0].scope : '',
    language: lang,
    ticket: ctx.ticket,
  });
  if (aiMessage) return { ...base, message: aiMessage, source: 'ai' };

  const sug = buildCommitSuggestions(
    {
      files: ctx.targetFiles,
      numstat: ctx.numstat,
      diffByFile: ctx.diffByFile,
      recentSubjects: ctx.recentSubjects,
      branch: ctx.status.branch,
      ticket: ctx.ticket,
      getOld: ctx.getOld,
      getNew: ctx.getNew,
    },
    { language: lang, style: ctx.style, prefix, groups },
  );
  return { ...base, message: sug.message, alternatives: sug.alternatives, kind: sug.kind, source: 'diff-analysis' };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const PLAN_DIFF_LINES = 400; // per file or hunk
const PLAN_DIFF_TOTAL = 8000; // per plan, so a huge change cannot flood the panel

/** Returns a text clipper that keeps the whole plan's previews bounded. */
function planDiffClipper() {
  let left = PLAN_DIFF_TOTAL;
  return (text) => {
    const lines = String(text || '').replace(/\n$/, '').split('\n');
    const keep = Math.max(0, Math.min(lines.length, PLAN_DIFF_LINES, left));
    left -= keep;
    if (keep === lines.length) return lines.join('\n');
    return [...lines.slice(0, keep), '… (truncated — open the file to see the rest)'].join('\n');
  };
}

function formatPlanFileEntry(f, numstat, hunkMap, hunkIds = null, preview = null) {
  const h = isSecretFile(f.relPath) ? null : hunkMap.get(f.relPath);
  const hunks = h && h.hunks.length > 1
    ? h.hunks.map((hk) => ({
        id: hk.id,
        header: hk.header,
        add: hk.add,
        del: hk.del,
        preview: hk.preview,
        // Only the group that holds a hunk carries its text
        ...(preview && (!hunkIds || hunkIds.includes(hk.id)) ? { text: preview.clip(hk.text) } : {}),
      }))
    : undefined;
  const diff = preview && !hunks ? preview.clip(fileDiffSection(preview.root, preview.ctx, f)) : '';
  return {
    relPath: f.relPath,
    name: f.name,
    code: f.code,
    ...(f.origPath ? { origPath: f.origPath } : {}),
    add: numstat[f.relPath]?.add || 0,
    del: numstat[f.relPath]?.del || 0,
    ...(hunkIds ? { hunkIds } : {}),
    ...(hunks ? { hunks } : {}),
    ...(diff ? { diff } : {}),
  };
}

export async function generateCommitPlan(workspaceRoot, { mcpServer = null, batchId = null, batchTrailer = false, language = 'auto' } = {}) {
  const root = realpathSync(workspaceRoot);
  const ctx = await collectGitCommitContext(root);
  const lang = detectCommitLanguage(ctx.recentSubjects, language);
  const { groups: rawGroups, hunkMap } = await buildDynamicGroupsWithHunks(root, ctx);
  const resolvedBatchId = batchId || makeBatchId();
  const totalGroups = rawGroups.length;
  let usedAi = false;
  const preview = { root, ctx, clip: planDiffClipper() };

  const plannedGroups = await mapLimit(rawGroups, 3, async (g, i) => {
    const trailer = batchTrailer && totalGroups > 1 ? `Batch: ${resolvedBatchId} (${i + 1}/${totalGroups})` : '';
    const groupDiff = buildPrioritizedDiffExcerpt(g.files, g.numstat, g.diffByFile, 10000);
    let message = await sampleCommitMessageViaMcp(mcpServer, {
      files: g.files,
      numstat: g.numstat,
      diffExcerpt: groupDiff,
      recentSubjects: ctx.recentSubjects,
      useStaged: ctx.useStaged,
      scopeHint: g.scope,
      trailer,
      language: lang,
      ticket: ctx.ticket,
    });
    if (message) usedAi = true;
    else {
      message = buildCommitSuggestions(
        {
          files: g.files,
          numstat: g.numstat,
          diffByFile: g.diffByFile,
          recentSubjects: ctx.recentSubjects,
          branch: ctx.status.branch,
          ticket: ctx.ticket,
          getOld: ctx.getOld,
          getNew: ctx.getNew,
        },
        { language: lang, style: ctx.style, scopeHint: g.scope, groups: [g], trailer },
      ).message;
    }
    const relPaths = g.entries.filter((e) => !e.hunkIds).map((e) => e.file.relPath);
    const hunks = g.entries.filter((e) => e.hunkIds).map((e) => ({ relPath: e.file.relPath, ids: e.hunkIds }));
    return {
      id: g.id,
      scope: g.scope,
      files: g.entries.map((e) => formatPlanFileEntry(e.file, g.numstat, hunkMap, e.hunkIds, preview)),
      relPaths,
      ...(hunks.length ? { hunks } : {}),
      message,
      subject: message.split(/\r?\n/)[0] || '',
    };
  });

  return {
    workspace: root,
    target: ctx.useStaged ? 'staged' : 'working-tree',
    batchId: resolvedBatchId,
    source: usedAi ? 'ai' : 'diff-analysis',
    fileCount: ctx.targetFiles.length,
    groups: plannedGroups,
  };
}

/** Validates and hydrates an AI-supplied split commit plan into the UI plan format. */
export async function hydrateAgentCommitPlan(workspaceRoot, { groups = [], batchTrailer = false } = {}) {
  const root = realpathSync(workspaceRoot);
  const ctx = await collectGitCommitContext(root);
  if (!Array.isArray(groups) || !groups.length) throw new Error('Provide at least one commit group.');
  const targetByPath = new Map(ctx.targetFiles.map((f) => [f.relPath, f]));
  const hunkMap = await collectFileHunks(
    root,
    ctx.useStaged ? { stagedPaths: ctx.targetFiles.map((f) => f.relPath) } : { unstagedPaths: ctx.targetFiles.map((f) => f.relPath) },
  ).catch(() => new Map());

  const resolvedBatchId = makeBatchId();
  const wholeUsed = new Set();
  const hunkUsed = new Set();
  const hydrated = [];
  const preview = { root, ctx, clip: planDiffClipper() };

  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const cleanMsg = String(g?.message || '')
      .trim()
      .replace(/^```[a-z]*\n?/i, '')
      .replace(/\n?```$/i, '')
      .trim();
    if (!cleanMsg) throw new Error(`Commit group #${i + 1} is missing a commit message.`);
    const relPaths = sanitizeRelPaths(root, g?.relPaths || []);
    const hunks = (Array.isArray(g?.hunks) ? g.hunks : [])
      .map((h) => ({ relPath: sanitizeRelPaths(root, [h?.relPath])[0], ids: [...new Set((h?.ids || []).map(String))] }))
      .filter((h) => h.relPath && h.ids.length);
    if (!relPaths.length && !hunks.length) throw new Error(`Commit group #${i + 1} has no files or hunks.`);

    const files = [];
    for (const rel of relPaths) {
      const f = targetByPath.get(rel);
      if (!f) throw new Error(`File "${rel}" has no changes to commit.`);
      if (wholeUsed.has(rel)) throw new Error(`File "${rel}" appears in more than one commit group.`);
      wholeUsed.add(rel);
      files.push(formatPlanFileEntry(f, ctx.numstat, hunkMap, null, preview));
    }
    for (const h of hunks) {
      const f = targetByPath.get(h.relPath);
      if (!f) throw new Error(`File "${h.relPath}" has no changes to commit.`);
      if (wholeUsed.has(h.relPath)) throw new Error(`File "${h.relPath}" appears in more than one commit group.`);
      const hInfo = hunkMap.get(h.relPath);
      const known = new Set((hInfo?.hunks || []).map((hk) => hk.id));
      for (const id of h.ids) {
        if (!known.has(id)) throw new Error(`Unknown hunk "${id}" for "${h.relPath}".`);
        const key = `${h.relPath}\u0000${id}`;
        if (hunkUsed.has(key)) throw new Error(`Hunk "${id}" of "${h.relPath}" appears in more than one group.`);
        hunkUsed.add(key);
      }
      const chosen = (hInfo?.hunks || []).filter((hk) => h.ids.includes(hk.id));
      const hStat = {
        [h.relPath]: {
          add: chosen.reduce((n, hk) => n + hk.add, 0),
          del: chosen.reduce((n, hk) => n + hk.del, 0),
        },
      };
      files.push(formatPlanFileEntry(f, hStat, hunkMap, h.ids, preview));
    }

    const trailer = batchTrailer && groups.length > 1 ? `Batch: ${resolvedBatchId} (${i + 1}/${groups.length})` : '';
    const message = trailer ? appendTrailer(cleanMsg, trailer) : cleanMsg;
    const scope = String(g?.scope || inferFeatureArea(files[0].relPath) || '').trim();
    hydrated.push({
      id: scope || `group-${i + 1}`,
      scope,
      files,
      relPaths,
      ...(hunks.length ? { hunks } : {}),
      message,
      subject: message.split(/\r?\n/)[0] || '',
    });
  }

  return {
    workspace: root,
    target: ctx.useStaged ? 'staged' : 'working-tree',
    batchId: resolvedBatchId,
    source: 'ai',
    fileCount: ctx.targetFiles.length,
    groups: hydrated,
  };
}

/** Message for an edited split group (files moved between groups in the UI). */
export async function generateGroupMessage(
  workspaceRoot,
  { relPaths = [], hunks = [], mcpServer = null, language = 'auto', trailer = '' } = {},
) {
  const root = realpathSync(workspaceRoot);
  const ctx = await collectGitCommitContext(root);
  // Files contributing only some hunks: describe just those hunks, not the whole file
  const hunkSel = (Array.isArray(hunks) ? hunks : []).filter((h) => h?.relPath && Array.isArray(h.ids) && h.ids.length);
  if (hunkSel.length) {
    const rels = sanitizeRelPaths(root, hunkSel.map((h) => h.relPath));
    const hunkMap = await collectFileHunks(root, ctx.useStaged ? { stagedPaths: rels } : { unstagedPaths: rels });
    for (const h of hunkSel) {
      const file = hunkMap.get(h.relPath);
      if (!file || isSecretFile(h.relPath)) continue;
      const chosen = file.hunks.filter((hk) => h.ids.includes(hk.id));
      if (!chosen.length) continue;
      ctx.diffByFile.set(h.relPath, file.header + chosen.map((hk) => hk.text).join(''));
      ctx.numstat[h.relPath] = {
        add: chosen.reduce((n, hk) => n + hk.add, 0),
        del: chosen.reduce((n, hk) => n + hk.del, 0),
      };
    }
  }
  const wanted = new Set(sanitizeRelPaths(root, [...relPaths, ...hunkSel.map((h) => h.relPath)]));
  const files = ctx.targetFiles.filter((f) => wanted.has(f.relPath));
  if (!files.length) throw new Error('None of these files have changes to describe.');
  const lang = detectCommitLanguage(ctx.recentSubjects, language);
  const featureGroups = groupFilesByFeature(files, ctx.numstat);
  // Files from several areas get no scope rather than a misleading one
  const group = featureGroups.length === 1 ? featureGroups[0] : { scope: '', files };
  const diffExcerpt = buildPrioritizedDiffExcerpt(files, ctx.numstat, ctx.diffByFile, 10000);
  let message = await sampleCommitMessageViaMcp(mcpServer, {
    files,
    numstat: ctx.numstat,
    diffExcerpt,
    recentSubjects: ctx.recentSubjects,
    useStaged: ctx.useStaged,
    scopeHint: group.scope,
    trailer,
    language: lang,
    ticket: ctx.ticket,
  });
  const source = message ? 'ai' : 'diff-analysis';
  if (!message) {
    message = buildCommitSuggestions(
      {
        files,
        numstat: ctx.numstat,
        diffByFile: ctx.diffByFile,
        recentSubjects: ctx.recentSubjects,
        branch: ctx.status.branch,
        ticket: ctx.ticket,
        getOld: ctx.getOld,
        getNew: ctx.getNew,
      },
      { language: lang, style: ctx.style, scopeHint: group.scope, groups: [{ ...group, files }], trailer },
    ).message;
  }
  return { message, scope: group.scope, source };
}

export async function gitCommitGroups(workspaceRoot, { groups = [] } = {}) {
  const root = realpathSync(workspaceRoot);
  const status = await getGitStatus(root);
  if (!status.isRepo) throw new Error('Not a git repository.');
  if (status.merged.length > 0) {
    throw new Error('Resolve merge conflicts before running a split commit.');
  }
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new Error('No commit groups provided.');
  }

  const changed = new Set([...status.staged, ...status.unstaged].flatMap((f) => [f.relPath, f.origPath].filter(Boolean)));
  const stagedSet = new Set(status.staged.map((f) => f.relPath));

  const normalized = [];
  const wholeFiles = new Set();
  const hunkFiles = new Set();
  const usedHunks = new Set();
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const message = typeof g?.message === 'string' ? g.message.trim() : '';
    if (!message) throw new Error(`Commit group #${i + 1} is missing a commit message.`);
    const relPaths = sanitizeRelPaths(root, g?.relPaths || []);
    const hunks = (Array.isArray(g?.hunks) ? g.hunks : [])
      .map((h) => ({ relPath: sanitizeRelPaths(root, [h?.relPath])[0], ids: [...new Set((h?.ids || []).map(String))] }))
      .filter((h) => h.relPath && h.ids.length);
    if (relPaths.length === 0 && hunks.length === 0) throw new Error(`Commit group #${i + 1} has no files.`);
    for (const rel of relPaths) {
      if (wholeFiles.has(rel) || hunkFiles.has(rel)) throw new Error(`File "${rel}" appears in more than one commit group.`);
      if (!changed.has(rel)) throw new Error(`File "${rel}" has no changes to commit.`);
      wholeFiles.add(rel);
    }
    for (const h of hunks) {
      if (wholeFiles.has(h.relPath)) throw new Error(`File "${h.relPath}" appears in more than one commit group.`);
      hunkFiles.add(h.relPath);
      for (const id of h.ids) {
        const key = `${h.relPath}\u0000${id}`;
        if (usedHunks.has(key)) throw new Error(`A hunk of "${h.relPath}" appears in more than one commit group.`);
        usedHunks.add(key);
      }
    }
    normalized.push({ message, relPaths, hunks });
  }

  // Hunks are identified by content; refuse if the file changed since the plan was shown
  let hunkMap = new Map();
  if (hunkFiles.size) {
    const list = [...hunkFiles];
    hunkMap = await collectFileHunks(root, {
      stagedPaths: list.filter((r) => stagedSet.has(r)),
      unstagedPaths: list.filter((r) => !stagedSet.has(r)),
    });
    for (const g of normalized) {
      for (const h of g.hunks) {
        const known = new Set((hunkMap.get(h.relPath)?.hunks || []).map((hk) => hk.id));
        if (!h.ids.every((id) => known.has(id))) {
          throw new Error(`"${h.relPath}" changed since the plan was made. Regenerate the split plan.`);
        }
      }
    }
  }

  const committed = await commitGroupsViaTempIndex(root, status, normalized, hunkMap);
  return {
    ok: true,
    committed,
    output: `Committed ${committed.length} split commit${committed.length > 1 ? 's' : ''}`,
  };
}

export function browseDirectories(startPath) {
  let target = homedir();
  if (startPath && typeof startPath === 'string') {
    const candidate = resolve(expandHome(startPath));
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      target = realpathSync(candidate);
    }
  }

  const parent = dirname(target);
  const dirs = [];
  try {
    const dirents = readdirSync(target, { withFileTypes: true });
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue;
      if (!d.isDirectory()) continue;
      const full = join(target, d.name);
      dirs.push({
        name: d.name,
        path: full,
        isGit: existsSync(join(full, '.git')),
      });
    }
  } catch {
    // Ignore permission errors on protected OS folders
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

  return {
    current: target,
    parent: parent !== target ? parent : null,
    dirs,
  };
}

const PROJECT_ROOT_MARKERS = [
  '.git',
  'package.json',
  'Package.swift',
  'go.mod',
  'Cargo.toml',
  'pubspec.yaml',
  'pyproject.toml',
  'composer.json',
  'pom.xml',
  'Gemfile',
  'Makefile',
  'CONTEXT.md',
];

function hasProjectMarker(dirPath) {
  try {
    return PROJECT_ROOT_MARKERS.some((m) => existsSync(join(dirPath, m)));
  } catch {
    return false;
  }
}

/**
 * Dynamically detects a parent "collection" directory (e.g. ~/Documents, ~/Projects,
 * ~/Documents/work, ~/Projects/org) that is not a project itself
 * (no .git or project marker) but holds multiple distinct project subdirectories.
 */
function isCollectionDir(dirPath) {
  if (!dirPath || hasProjectMarker(dirPath)) return false;
  try {
    const dirents = readdirSync(dirPath, { withFileTypes: true });
    let childProjectCount = 0;
    for (const d of dirents) {
      if (d.name.startsWith('.') || !d.isDirectory()) continue;
      const childPath = join(dirPath, d.name);
      if (hasProjectMarker(childPath)) {
        childProjectCount++;
        if (childProjectCount >= 2) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isSystemOrTopExcluded(absPath) {
  const home = homedir();
  if (!absPath || absPath === '/' || absPath === home) return true;
  const osTopFolders = new Set([
    join(home, 'Documents'),
    join(home, 'Desktop'),
    join(home, 'Downloads'),
  ]);
  if (osTopFolders.has(absPath)) return true;
  const blockedPrefixes = [
    join(home, '.gemini'),
    join(home, '.claude'),
    join(home, '.npm'),
    join(home, '.cache'),
    join(home, '.local'),
    join(home, 'Library'),
    '/tmp',
    '/private/tmp',
    '/var',
    '/private/var',
    '/usr',
    '/System',
    '/Applications',
    '/etc',
    process.env.SystemRoot || '',
  ].filter(Boolean);
  return blockedPrefixes.some((p) => absPath === p || absPath.startsWith(p + sep));
}

function isExcludedAutoPath(absPath) {
  return isSystemOrTopExcluded(absPath) || isCollectionDir(absPath);
}

function toLocalDirPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let cleaned = raw.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (cleaned.startsWith('file://')) {
    try {
      const u = new URL(cleaned);
      u.hash = '';
      u.search = '';
      cleaned = fileURLToPath(u);
    } catch {
      return null;
    }
  }
  if (!cleaned.startsWith('/') && !cleaned.startsWith('~') && !/^[A-Za-z]:[/\\]/.test(cleaned)) return null;
  cleaned = expandHome(cleaned);
  if (!existsSync(cleaned)) {
    cleaned = cleaned.replace(/^([A-Za-z]:)?(.*)$/, (_, drv = '', rest) => drv + rest.replace(/[#?:].*$/, ''));
  }
  try {
    let cur = cleaned;
    const home = homedir();
    for (let depth = 0; depth < 6 && cur && cur !== '/' && cur !== home && !/^[A-Za-z]:[/\\]?$/.test(cur); depth++) {
      if (existsSync(cur)) {
        const real = realpathSync(cur);
        return statSync(real).isDirectory() ? real : dirname(real);
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  } catch {
    return null;
  }
}

export function findProjectRootForPath(inputPath) {
  const startDir = toLocalDirPath(inputPath);
  if (!startDir || isSystemOrTopExcluded(startDir)) return null;

  const home = realpathSync(homedir());
  let cur = startDir;
  let outerMarker = null;
  let gitRoot = null;

  while (cur && cur !== '/' && cur !== home && !isSystemOrTopExcluded(cur)) {
    if (existsSync(join(cur, '.git'))) {
      gitRoot = cur;
    }
    if (PROJECT_ROOT_MARKERS.some((m) => m !== '.git' && existsSync(join(cur, m)))) {
      outerMarker = cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const candidate = gitRoot || outerMarker || startDir;
  return isExcludedAutoPath(candidate) ? null : candidate;
}

export function extractWorkspacesFromMeta(meta) {
  if (!meta || typeof meta !== 'object') return [];
  const candidates = [];
  for (const [k, v] of Object.entries(meta)) {
    if (!/workspace|project_?dir|project_?path|project_?root|cwd/i.test(k)) continue;
    if (/artifact|conversation/i.test(k)) continue;
    if (typeof v === 'string') candidates.push(v);
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string') candidates.push(item);
        else if (item && typeof item.uri === 'string') candidates.push(item.uri);
        else if (item && typeof item.path === 'string') candidates.push(item.path);
      }
    }
  }
  const seen = new Set();
  const out = [];
  for (const raw of candidates) {
    const dir = toLocalDirPath(raw);
    // Host metadata reflects explicit project folder settings; keep multi-repo parent folders
    if (dir && !isSystemOrTopExcluded(dir) && !seen.has(dir)) {
      seen.add(dir);
      out.push(dir);
    }
  }
  return out;
}

export function extractWorkspaceFromMeta(meta) {
  return extractWorkspacesFromMeta(meta)[0] || null;
}

/**
 * Dynamically discover Git repositories at or beneath rootDir (up to maxDepth).
 * Skips ignored/hidden directories and escaping symlinks; stops descending inside each repo.
 */
export function discoverGitRepos(rootDir, { maxDepth = 2, maxRepos = 24 } = {}) {
  let realRoot;
  try {
    realRoot = realpathSync(resolve(String(rootDir || '')));
    if (!statSync(realRoot).isDirectory()) return [];
  } catch {
    return [];
  }

  if (existsSync(join(realRoot, '.git'))) {
    return [realRoot];
  }

  const found = [];
  const seen = new Set();
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  const queue = [{ dir: realRoot, depth: 0 }];

  while (queue.length > 0 && found.length < maxRepos) {
    const { dir, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    for (const d of dirents) {
      if (found.length >= maxRepos) break;
      if (d.name.startsWith('.') || SEARCH_IGNORE_DIRS.has(d.name)) continue;
      if (!d.isDirectory() && !d.isSymbolicLink()) continue;

      const absChild = join(dir, d.name);
      let realChild;
      try {
        realChild = realpathSync(absChild);
        if (!statSync(realChild).isDirectory()) continue;
      } catch {
        continue;
      }
      if (realChild !== realRoot && !realChild.startsWith(rootPrefix)) continue;

      if (existsSync(join(realChild, '.git'))) {
        if (!seen.has(realChild)) {
          seen.add(realChild);
          found.push(realChild);
        }
        continue;
      }

      if (depth + 1 < maxDepth) {
        queue.push({ dir: realChild, depth: depth + 1 });
      }
    }
  }

  return found;
}

/**
 * Resolve git status map relative to workspaceRoot (supporting parent folders that wrap sub-repos).
 */
export async function getWorkspaceGitMap(workspaceRoot, relPath = '', preloadedRepos = null) {
  const root = realpathSync(workspaceRoot);
  const direct = await getGitStatus(root);
  if (direct.isRepo) {
    return { git: direct, gitMap: direct.map };
  }

  const repos = Array.isArray(preloadedRepos)
    ? preloadedRepos
    : discoverGitRepos(root, { maxDepth: 2, maxRepos: 24 });
  if (repos.length === 0) {
    return { git: direct, gitMap: direct.map };
  }

  const targetAbs = relPath ? resolveInsideWorkspace(root, relPath) : root;
  const merged = {};
  const targetRepos = relPath
    ? repos.filter(
        (repo) =>
          targetAbs === repo ||
          targetAbs.startsWith(`${repo}${sep}`) ||
          repo.startsWith(`${targetAbs}${sep}`),
      )
    : repos;

  const statuses = await Promise.all(
    targetRepos.map(async (repo) => ({
      repo,
      status: await getGitStatus(repo),
    })),
  );
  for (const { repo, status } of statuses) {
    if (!status?.isRepo || !status.map) continue;
    const prefix = relative(root, repo).replace(/\\/g, '/');
    for (const [k, code] of Object.entries(status.map)) {
      merged[prefix ? `${prefix}/${k}` : k] = code;
    }
  }
  return { git: direct, gitMap: merged };
}

const transcriptInferenceCache = new Map();

/**
 * Infers the active conversation's project root(s) from its documented transcript.jsonl
 * located under <artifacts_dir>/.system_generated/logs/transcript.jsonl.
 * Cached by (transcriptPath, mtimeMs, size) to avoid re-reading on 2s sync polls.
 */
export function inferWorkspacesFromArtifactsDir(artifactsDir) {
  if (!artifactsDir || typeof artifactsDir !== 'string') return [];
  const logDir = join(artifactsDir, '.system_generated', 'logs');
  const transcriptPath = existsSync(join(logDir, 'transcript.jsonl'))
    ? join(logDir, 'transcript.jsonl')
    : existsSync(join(logDir, 'transcript_full.jsonl'))
      ? join(logDir, 'transcript_full.jsonl')
      : null;
  if (!transcriptPath) return [];

  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return [];
  }

  const cached = transcriptInferenceCache.get(transcriptPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.roots;
  }

  let text = '';
  try {
    const maxRead = 2 * 1024 * 1024;
    if (st.size <= maxRead) {
      text = readFileSync(transcriptPath, 'utf-8');
    } else {
      const fd = openSync(transcriptPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(maxRead);
        const bytesRead = readSync(fd, buf, 0, maxRead, st.size - maxRead);
        text = buf.subarray(0, bytesRead).toString('utf-8');
        const firstNl = text.indexOf('\n');
        if (firstNl !== -1) text = text.slice(firstNl + 1);
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    return [];
  }

  const scores = new Map();
  const hasMutation = new Set();
  let firstRoot = null;
  const home = homedir();
  const addCandidate = (raw, weight, mutated = false) => {
    const root = findProjectRootForPath(raw);
    if (!root || isExcludedAutoPath(root)) return;
    if (!firstRoot) {
      firstRoot = root;
      scores.set(root, (scores.get(root) || 0) + 20);
    }
    if (mutated) hasMutation.add(root);
    scores.set(root, (scores.get(root) || 0) + weight);
  };

  const badChars = process.platform === 'win32' ? '\\s"\'<>\\)\\]\\}`,;' : '\\s"\'<>\\)\\]\\}`\\\\,;';
  const absPathRx = new RegExp(`(?:file://)?(${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[/\\\\][^${badChars}]+)`, 'g');
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }

    if (Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        const toolName = String(tc?.name || '');
        const isWrite = /write|edit|create/i.test(toolName);
        const pathWeight = isWrite ? 12 : 3;
        const args = tc?.args;
        if (!args || typeof args !== 'object') continue;
        for (const [k, v] of Object.entries(args)) {
          if (typeof v !== 'string') continue;
          if (/^(Path|path|TargetFile|DirectoryPath|SearchPath|Cwd|cwd|workspace_path)$/i.test(k)) {
            addCandidate(v, pathWeight, isWrite);
          } else if (/CommandLine|command/i.test(k)) {
            for (const m of v.matchAll(absPathRx)) {
              addCandidate(m[1], 5, false);
            }
          }
        }
      }
    }
  }

  if (scores.size === 0) {
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const step = JSON.parse(line);
        if (step.type === 'USER_INPUT' && typeof step.content === 'string' && step.content.includes(home)) {
          for (const m of step.content.matchAll(absPathRx)) {
            addCandidate(m[1], 2, false);
          }
        }
      } catch {}
    }
  }

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) {
    transcriptInferenceCache.set(transcriptPath, { mtimeMs: st.mtimeMs, size: st.size, roots: [] });
    return [];
  }

  const primary = ranked[0][0];
  const primaryParent = dirname(primary);
  const roots = [primary];

  // Include additional project roots in the same conversation only when they were mutated
  // or are sibling project folders under the same multi-repo group with significant activity.
  for (let i = 1; i < ranked.length && roots.length < 16; i++) {
    const [dir, score] = ranked[i];
    if (hasMutation.has(dir) || (dirname(dir) === primaryParent && score >= 12)) {
      roots.push(dir);
    }
  }

  // When >=2 sibling project folders share a real collection parent (e.g. monorepo/workspace wrapper),
  // collapse to that single parent folder so Explorer mirrors VS Code / Antigravity Project Folders.
  const siblingsInParent = roots.filter((r) => dirname(r) === primaryParent).length;
  if (siblingsInParent >= 2 && !isSystemOrTopExcluded(primaryParent) && isCollectionDir(primaryParent)) {
    const collapsed = [primaryParent];
    if (transcriptInferenceCache.size > 100) transcriptInferenceCache.clear();
    transcriptInferenceCache.set(transcriptPath, { mtimeMs: st.mtimeMs, size: st.size, roots: collapsed });
    return collapsed;
  }

  if (transcriptInferenceCache.size > 100) transcriptInferenceCache.clear();
  transcriptInferenceCache.set(transcriptPath, { mtimeMs: st.mtimeMs, size: st.size, roots });
  return roots;
}

export function inferWorkspaceFromArtifactsDir(artifactsDir) {
  return inferWorkspacesFromArtifactsDir(artifactsDir)[0] || null;
}

const DEFAULT_ANTIGRAVITY_PROJECTS_DIR = join(homedir(), '.gemini', 'config', 'projects');
const DEFAULT_ANTIGRAVITY_SUMMARIES_DB = join(homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
let antigravityProjectsCache = { dir: '', sig: '', projects: [] };
let sqliteModulePromise = null;
const conversationProjectCache = new Map();

function fileStatSig(p) {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

function extractProjectResourceFolders(resources, { excludeSystem = true } = {}) {
  if (!Array.isArray(resources) || resources.length === 0) return [];
  const home = homedir();
  const seen = new Set();
  const folders = [];
  for (const r of resources) {
    const uri = typeof r?.folderUri === 'string' ? r.folderUri : r?.gitFolder?.folderUri;
    const local = toLocalDirPath(uri);
    if (!local || local === '/' || local === home) continue;
    if (excludeSystem && isExcludedConfiguredProjectRoot(local)) continue;
    if (!seen.has(local)) {
      seen.add(local);
      folders.push(local);
    }
  }
  return folders;
}

function isExcludedConfiguredProjectRoot(absPath) {
  const home = homedir();
  if (!absPath || absPath === '/' || absPath === home) return true;
  const exactBlocked = new Set([
    '/tmp',
    '/private/tmp',
    '/var',
    '/private/var',
    join(home, 'Documents'),
    join(home, 'Desktop'),
    join(home, 'Downloads'),
  ]);
  if (exactBlocked.has(absPath)) return true;
  const prefixBlocked = [
    join(home, '.gemini'),
    join(home, '.claude'),
    join(home, '.npm'),
    join(home, '.cache'),
    join(home, '.local'),
    join(home, 'Library'),
    '/usr',
    '/System',
    '/Applications',
    '/etc',
    process.env.SystemRoot || '',
  ].filter(Boolean);
  return prefixBlocked.some((p) => absPath === p || absPath.startsWith(p + sep));
}

function loadConfiguredAntigravityProjects(projectsDir = DEFAULT_ANTIGRAVITY_PROJECTS_DIR) {
  if (!projectsDir || typeof projectsDir !== 'string') return [];
  let dirStat;
  let files;
  try {
    dirStat = statSync(projectsDir);
    files = readdirSync(projectsDir).filter((f) => f.endsWith('.json') && f !== 'outside-of-project.json').sort();
  } catch {
    return [];
  }
  const sig = `${dirStat.mtimeMs}:${files.map((f) => {
    try {
      return `${f}@${statSync(join(projectsDir, f)).mtimeMs}`;
    } catch {
      return f;
    }
  }).join('|')}`;
  if (antigravityProjectsCache.dir === projectsDir && antigravityProjectsCache.sig === sig) {
    return antigravityProjectsCache.projects;
  }
  const projects = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(projectsDir, file), 'utf-8'));
      const folders = extractProjectResourceFolders(parsed?.projectResources?.resources, { excludeSystem: true });
      if (folders.length > 0) projects.push(folders);
    } catch {
      // Skip malformed project config
    }
  }
  antigravityProjectsCache = { dir: projectsDir, sig, projects };
  return projects;
}

function readProjectFoldersById(projectId, projectsDir) {
  if (!projectId || typeof projectId !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(projectId)) return [];
  if (projectId === 'outside-of-project') return [];
  try {
    const parsed = JSON.parse(readFileSync(join(projectsDir, `${projectId}.json`), 'utf-8'));
    return extractProjectResourceFolders(parsed?.projectResources?.resources, { excludeSystem: false });
  } catch {
    return [];
  }
}

/**
 * Resolves a conversation's configured Antigravity Project Folders (`Folders` in Project Settings)
 * from Antigravity's local `conversation_summaries.db` -> `config/projects/<project_id>.json`.
 */
export async function resolveConversationProjectWorkspaces(
  conversationId,
  { projectsDir = DEFAULT_ANTIGRAVITY_PROJECTS_DIR, summaryDbPath = DEFAULT_ANTIGRAVITY_SUMMARIES_DB } = {},
) {
  if (!conversationId || typeof conversationId !== 'string' || !summaryDbPath) return [];
  const dbSig = `${fileStatSig(summaryDbPath)}|${fileStatSig(`${summaryDbPath}-wal`)}`;
  if (!dbSig || dbSig === '|') return [];

  const cacheKey = `${conversationId}\0${summaryDbPath}\0${projectsDir}`;
  const cached = conversationProjectCache.get(cacheKey);
  if (cached && cached.dbSig === dbSig) {
    if (!cached.projPath || cached.projSig === fileStatSig(cached.projPath)) {
      return cached.roots;
    }
  }

  let DatabaseSync;
  try {
    if (!sqliteModulePromise) sqliteModulePromise = import('node:sqlite');
    ({ DatabaseSync } = await sqliteModulePromise);
  } catch {
    return [];
  }

  let row;
  let db;
  try {
    db = new DatabaseSync(summaryDbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 150;');
    row = db
      .prepare('SELECT project_id, workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
      .get(conversationId);
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }

  let roots = [];
  let projPath = '';
  let projSig = '';
  if (row) {
    if (typeof row.project_id === 'string' && row.project_id) {
      roots = readProjectFoldersById(row.project_id, projectsDir);
      if (roots.length > 0) {
        projPath = join(projectsDir, `${row.project_id}.json`);
        projSig = fileStatSig(projPath);
      }
    }
    if (roots.length === 0 && typeof row.workspace_uris === 'string' && row.workspace_uris) {
      try {
        const parsed = JSON.parse(row.workspace_uris);
        if (Array.isArray(parsed)) {
          roots = extractProjectResourceFolders(
            parsed.map((uri) => ({ folderUri: uri })),
            { excludeSystem: false },
          );
        }
      } catch {
        // Ignore malformed workspace_uris JSON
      }
    }
  }

  if (conversationProjectCache.size > 200) conversationProjectCache.clear();
  conversationProjectCache.set(cacheKey, { dbSig, projPath, projSig, roots });
  return roots;
}

let conversationIndexCache = { sig: '', at: 0, value: null };

/**
 * One-pass index of every Antigravity conversation: id -> { title, roots, lastModified }.
 * `roots` are the configured project folders (or the conversation's own workspace folders).
 * Opens the summaries DB once (read-only) and caches the result for a few seconds.
 */
export async function loadConversationIndex({
  projectsDir = DEFAULT_ANTIGRAVITY_PROJECTS_DIR,
  summaryDbPath = DEFAULT_ANTIGRAVITY_SUMMARIES_DB,
} = {}) {
  const dbSig = fileStatSig(summaryDbPath);
  if (!dbSig) return new Map();
  const sig = `${dbSig}|${fileStatSig(`${summaryDbPath}-wal`)}|${projectsDir}`;
  if (conversationIndexCache.value && conversationIndexCache.sig === sig && Date.now() - conversationIndexCache.at < 10_000) {
    return conversationIndexCache.value;
  }
  let DatabaseSync;
  try {
    if (!sqliteModulePromise) sqliteModulePromise = import('node:sqlite');
    ({ DatabaseSync } = await sqliteModulePromise);
  } catch {
    return new Map();
  }
  let rows = [];
  let db;
  try {
    db = new DatabaseSync(summaryDbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 250;');
    rows = db
      .prepare('SELECT conversation_id, title, project_id, workspace_uris, last_modified_time FROM conversation_summaries')
      .all();
  } catch {
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {}
  }
  const projectFolders = new Map();
  const index = new Map();
  for (const row of rows) {
    if (!row || typeof row.conversation_id !== 'string') continue;
    let roots = [];
    if (typeof row.project_id === 'string' && row.project_id) {
      if (!projectFolders.has(row.project_id)) projectFolders.set(row.project_id, readProjectFoldersById(row.project_id, projectsDir));
      roots = projectFolders.get(row.project_id);
    }
    if (roots.length === 0 && typeof row.workspace_uris === 'string' && row.workspace_uris) {
      try {
        const parsed = JSON.parse(row.workspace_uris);
        if (Array.isArray(parsed)) {
          roots = extractProjectResourceFolders(parsed.map((uri) => ({ folderUri: uri })), { excludeSystem: false });
        }
      } catch {
        // malformed workspace_uris
      }
    }
    index.set(row.conversation_id, {
      title: typeof row.title === 'string' ? row.title : '',
      roots,
      lastModified: row.last_modified_time == null ? '' : String(row.last_modified_time),
    });
  }
  conversationIndexCache = { sig, at: Date.now(), value: index };
  return index;
}

/**
 * Aligns inferred or sub-repo workspaces to their enclosing Antigravity Project root
 * (e.g. a conversation that only touched one sub-repo inside `monorepo-root` resolves to
 * `monorepo-root`), without letting broad parent catch-all folders swallow unrelated child projects.
 */
export function resolveConfiguredProjectWorkspaces(
  roots,
  { configuredRoots = [], projectsDir = DEFAULT_ANTIGRAVITY_PROJECTS_DIR } = {},
) {
  if (!Array.isArray(roots) || roots.length === 0) return [];
  const normRoots = roots.map((r) => resolveWorkspaceRoot(r)).filter(Boolean);
  if (normRoots.length === 0) return [];

  const normLive = (Array.isArray(configuredRoots) ? configuredRoots : [])
    .map((r) => resolveWorkspaceRoot(r))
    .filter((p) => p && !isExcludedConfiguredProjectRoot(p));
  if (normLive.length > 0) {
    const enclosesAll = normRoots.every((r) => normLive.some((pf) => r === pf || r.startsWith(pf + sep)));
    if (enclosesAll) return normLive;
  }

  const projects = loadConfiguredAntigravityProjects(projectsDir);
  if (projects.length === 0) return normRoots;

  const allFolders = [];
  for (const folders of projects) {
    for (const f of folders) allFolders.push(f);
  }
  const wrapsOtherProject = (pf) => allFolders.some((other) => other.startsWith(pf + sep));

  let best = null;
  for (const projFolders of projects) {
    const matched = [];
    let exactCount = 0;
    let valid = true;
    for (const r of normRoots) {
      const hit = projFolders.find((pf) => r === pf || r.startsWith(pf + sep));
      if (!hit || (hit !== r && wrapsOtherProject(hit))) {
        valid = false;
        break;
      }
      if (hit === r) exactCount++;
      matched.push(hit);
    }
    if (!valid) continue;

    // Single-folder lift returns [pf]; multi-folder project only returns full list when all folders match or single leaf
    const target = projFolders.length === 1 ? projFolders : [...new Set(matched)];
    const minLen = Math.min(...matched.map((m) => m.length));
    const exactAll = exactCount === normRoots.length ? 1 : 0;
    if (
      !best ||
      exactAll > best.exactAll ||
      (exactAll === best.exactAll && minLen > best.minLen) ||
      (exactAll === best.exactAll && minLen === best.minLen && target.length < best.target.length)
    ) {
      best = { target, exactAll, minLen };
    }
  }

  return best ? best.target : normRoots;
}

const VALID_UI_VIEWS = new Set([
  'explorer',
  'search',
  'git',
  'hosts',
  'vpn',
  'api',
  'db',
  'services',
]);

function clampSessionInt(val, min, max) {
  return typeof val === 'number' && Number.isFinite(val)
    ? Math.max(min, Math.min(max, Math.round(val)))
    : undefined;
}

function isAutoExcludedAgentDoc(relPath) {
  return /^(?:.*[/\\])?agents?\.md$/i.test(String(relPath || '').trim());
}

const MAX_SESSION_DRAFT_CHARS = 256 * 1024;
const MAX_SESSION_SQL_CHARS = 64 * 1024;

function strOpt(val, max) {
  return typeof val === 'string' && val ? val.slice(0, max) : undefined;
}

function sanitizeCompareSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  if (spec.kind === 'files' && spec.left?.workspace && spec.left?.relPath && spec.right?.workspace && spec.right?.relPath) {
    return {
      kind: 'files',
      left: { workspace: String(spec.left.workspace), relPath: String(spec.left.relPath) },
      right: { workspace: String(spec.right.workspace), relPath: String(spec.right.relPath) },
    };
  }
  if (spec.kind === 'saved' && typeof spec.workspace === 'string' && typeof spec.relPath === 'string' && typeof spec.rightContent === 'string' && spec.rightContent.length <= MAX_SESSION_DRAFT_CHARS) {
    return {
      kind: 'saved',
      workspace: spec.workspace,
      relPath: spec.relPath,
      rightContent: spec.rightContent,
      ...(strOpt(spec.label, 120) ? { label: strOpt(spec.label, 120) } : {}),
    };
  }
  if (spec.kind === 'timeline' && typeof spec.repoRoot === 'string' && typeof spec.hash === 'string' && typeof spec.relPath === 'string') {
    return {
      kind: 'timeline',
      repoRoot: spec.repoRoot,
      hash: spec.hash.slice(0, 64),
      relPath: spec.relPath,
    };
  }
  if (spec.kind === 'replace_preview' && typeof spec.workspace === 'string' && typeof spec.relPath === 'string' && typeof spec.query === 'string') {
    return {
      kind: 'replace_preview',
      workspace: spec.workspace,
      relPath: spec.relPath,
      query: spec.query.slice(0, 2000),
      replace: typeof spec.replace === 'string' ? spec.replace.slice(0, 2000) : '',
      ...(spec.caseSensitive ? { caseSensitive: true } : {}),
      ...(spec.wholeWord ? { wholeWord: true } : {}),
      ...(spec.isRegex ? { isRegex: true } : {}),
      ...(spec.preserveCase ? { preserveCase: true } : {}),
    };
  }
  return null;
}

function sanitizeSearchFlags(flags) {
  const f = flags && typeof flags === 'object' ? flags : {};
  return {
    caseSensitive: Boolean(f.caseSensitive),
    wholeWord: Boolean(f.wholeWord),
    isRegex: Boolean(f.isRegex),
    onlyOpenEditors: Boolean(f.onlyOpenEditors),
    useIgnoreFiles: f.useIgnoreFiles !== false,
  };
}

/** Editor group and preview flags shared by every tab kind. */
function sanitizeUiTab(t) {
  const clean = sanitizeUiTabEntry(t);
  if (!clean) return null;
  return { ...clean, ...(t.group === 1 ? { group: 1 } : {}), ...(t.preview === true ? { preview: true } : {}) };
}

function sanitizeEditorGroups(raw) {
  if (!raw || typeof raw !== 'object' || raw.open !== true) return undefined;
  const ratio = Number(raw.ratio);
  return {
    open: true,
    focus: raw.focus === 1 ? 1 : 0,
    otherKey: typeof raw.otherKey === 'string' ? raw.otherKey.slice(0, 2400) : null,
    dir: raw.dir === 'column' ? 'column' : 'row',
    ratio: ratio >= 0.2 && ratio <= 0.8 ? ratio : 0.5,
  };
}

function sanitizeUiTabEntry(t) {
  if (!t || typeof t !== 'object') return null;
  const pinned = Boolean(t.pinned);
  const draft = typeof t.draft === 'string' && t.draft.length <= MAX_SESSION_DRAFT_CHARS ? t.draft : undefined;
  const cursorLine = clampSessionInt(t.cursorLine, 1, 1_000_000);
  const cursorCol = clampSessionInt(t.cursorCol, 1, 100_000);
  const cursorProps = {
    ...(cursorLine && cursorLine > 1 ? { cursorLine } : {}),
    ...(cursorCol && cursorCol > 1 ? { cursorCol } : {}),
  };
  if (t.kind === 'file' && typeof t.workspace === 'string' && typeof t.relPath === 'string' && t.relPath) {
    if (!pinned && isAutoExcludedAgentDoc(t.relPath)) return null;
    return {
      kind: 'file',
      workspace: t.workspace,
      relPath: t.relPath,
      ...(draft !== undefined ? { draft } : {}),
      ...(typeof t.previewMode === 'boolean' ? { previewMode: t.previewMode } : {}),
      ...cursorProps,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'untitled' && typeof t.key === 'string' && t.key.startsWith('untitled:')) {
    return {
      kind: 'untitled',
      key: t.key.slice(0, 64),
      name: strOpt(t.name, 80) || 'Untitled',
      ...(strOpt(t.workspace, 2048) ? { workspace: t.workspace } : {}),
      ...(typeof t.suggestedDir === 'string' && t.suggestedDir ? { suggestedDir: t.suggestedDir.slice(0, 1024) } : {}),
      ...(draft !== undefined ? { draft } : {}),
      ...cursorProps,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'diff' && typeof t.workspace === 'string' && typeof t.relPath === 'string' && t.relPath) {
    const commitHash = strOpt(t.commitHash, 64);
    const oldRelPath = strOpt(t.oldRelPath, 1024);
    return {
      kind: 'diff',
      workspace: t.workspace,
      relPath: t.relPath,
      ...(t.staged ? { staged: true } : {}),
      ...(t.untracked ? { untracked: true } : {}),
      ...(commitHash ? { commitHash } : {}),
      ...(oldRelPath ? { oldRelPath } : {}),
      ...(typeof t.name === 'string' && t.name ? { name: t.name.slice(0, 120) } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'commit' && typeof t.workspace === 'string' && typeof t.commitHash === 'string' && t.commitHash) {
    return {
      kind: 'commit',
      workspace: t.workspace,
      commitHash: t.commitHash.slice(0, 64),
      ...(strOpt(t.commitSubject, 200) ? { commitSubject: strOpt(t.commitSubject, 200) } : {}),
      ...(strOpt(t.relPath, 240) ? { relPath: strOpt(t.relPath, 240) } : {}),
      ...(strOpt(t.name, 80) ? { name: strOpt(t.name, 80) } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'compare' && typeof t.key === 'string' && t.key) {
    const compareSpec = sanitizeCompareSpec(t.compareSpec);
    if (!compareSpec) return null;
    return {
      kind: 'compare',
      key: t.key.slice(0, 512),
      name: strOpt(t.name, 160) || 'Compare',
      ...(strOpt(t.workspace, 2048) ? { workspace: t.workspace } : {}),
      ...(strOpt(t.relPath, 1024) ? { relPath: strOpt(t.relPath, 1024) } : {}),
      ...(strOpt(t.badge, 32) ? { badge: strOpt(t.badge, 32) } : {}),
      ...(strOpt(t.tooltip, 240) ? { tooltip: strOpt(t.tooltip, 240) } : {}),
      compareSpec,
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'api' && typeof t.workspace === 'string' && typeof t.relPath === 'string' && t.relPath) {
    return {
      kind: 'api',
      workspace: t.workspace,
      relPath: t.relPath,
      ...(typeof t.name === 'string' && t.name ? { name: t.name.slice(0, 120) } : {}),
      ...(typeof t.method === 'string' && /^[A-Z]{2,10}$/.test(t.method) ? { method: t.method } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'db-table' && typeof t.connId === 'string' && t.connId && typeof t.table === 'string' && t.table) {
    const offset = clampSessionInt(t.offset, 0, 1_000_000);
    const orderBy = strOpt(t.orderBy, 128);
    const orderDir = t.orderDir === 'DESC' ? 'DESC' : undefined;
    return {
      kind: 'db-table',
      connId: t.connId,
      ...(typeof t.connLabel === 'string' && t.connLabel ? { connLabel: t.connLabel.slice(0, 120) } : {}),
      ...(typeof t.driver === 'string' && t.driver ? { driver: t.driver.slice(0, 32) } : {}),
      schema: typeof t.schema === 'string' && t.schema ? t.schema : 'public',
      table: t.table,
      ...(typeof t.workspace === 'string' && t.workspace ? { workspace: t.workspace } : {}),
      ...(t.viewMode === 'schema' ? { viewMode: 'schema' } : {}),
      ...(clampSessionInt(t.limit, 10, 1000) ? { limit: clampSessionInt(t.limit, 10, 1000) } : {}),
      ...(offset ? { offset } : {}),
      ...(orderBy ? { orderBy } : {}),
      ...(orderDir ? { orderDir } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'db-query' && typeof t.key === 'string' && t.key && typeof t.connId === 'string' && t.connId) {
    const sql = typeof t.sql === 'string' ? t.sql.slice(0, MAX_SESSION_SQL_CHARS) : '';
    const mode = t.mode === 'info' || t.mode === 'erd' ? t.mode : '';
    return {
      kind: 'db-query',
      key: t.key.slice(0, 160),
      connId: t.connId.slice(0, 120),
      ...(strOpt(t.connLabel, 120) ? { connLabel: strOpt(t.connLabel, 120) } : {}),
      ...(strOpt(t.driver, 32) ? { driver: strOpt(t.driver, 32) } : {}),
      ...(strOpt(t.database, 120) ? { database: strOpt(t.database, 120) } : {}),
      ...(strOpt(t.schema, 120) ? { schema: strOpt(t.schema, 120) } : {}),
      ...(mode ? { mode } : {}),
      ...(strOpt(t.workspace, 2048) ? { workspace: t.workspace } : {}),
      ...(sql ? { sql } : {}),
      ...(clampSessionInt(t.limit, 10, 1000) ? { limit: clampSessionInt(t.limit, 10, 1000) } : {}),
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'search-editor' && typeof t.key === 'string' && t.key && t.searchSnapshot && typeof t.searchSnapshot === 'object') {
    const snap = t.searchSnapshot;
    return {
      kind: 'search-editor',
      key: t.key.slice(0, 120),
      ...(strOpt(t.name, 120) ? { name: strOpt(t.name, 120) } : {}),
      searchSnapshot: {
        query: typeof snap.query === 'string' ? snap.query.slice(0, 2000) : '',
        flags: sanitizeSearchFlags(snap.flags),
        include: typeof snap.include === 'string' ? snap.include.slice(0, 500) : '',
        exclude: typeof snap.exclude === 'string' ? snap.exclude.slice(0, 500) : '',
      },
      ...(pinned ? { pinned: true } : {}),
    };
  }
  if (t.kind === 'settings') {
    return { kind: 'settings', ...(pinned ? { pinned: true } : {}) };
  }
  return null;
}

function sanitizeCommitMessages(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  let n = 0;
  for (const [ws, msg] of Object.entries(raw)) {
    if (n >= 16) break;
    if (typeof ws === 'string' && ws && typeof msg === 'string' && msg) {
      out[ws] = msg.slice(0, 8192);
      n++;
    }
  }
  return n > 0 ? out : undefined;
}

function sanitizeSearchSession(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const s = {
    query: typeof raw.query === 'string' ? raw.query.slice(0, 2000) : '',
    replace: typeof raw.replace === 'string' ? raw.replace.slice(0, 2000) : '',
    replaceOpen: Boolean(raw.replaceOpen),
    detailsOpen: Boolean(raw.detailsOpen),
    caseSensitive: Boolean(raw.caseSensitive),
    wholeWord: Boolean(raw.wholeWord),
    isRegex: Boolean(raw.isRegex),
    preserveCase: Boolean(raw.preserveCase),
    include: typeof raw.include === 'string' ? raw.include.slice(0, 500) : '',
    exclude: typeof raw.exclude === 'string' ? raw.exclude.slice(0, 500) : '',
    useIgnoreFiles: raw.useIgnoreFiles !== false,
    viewMode: raw.viewMode === 'tree' ? 'tree' : 'list',
    onlyOpenEditors: Boolean(raw.onlyOpenEditors),
  };
  const hasContent =
    s.query ||
    s.replace ||
    s.replaceOpen ||
    s.detailsOpen ||
    s.caseSensitive ||
    s.wholeWord ||
    s.isRegex ||
    s.preserveCase ||
    s.include ||
    s.exclude ||
    !s.useIgnoreFiles ||
    s.viewMode === 'tree' ||
    s.onlyOpenEditors;
  return hasContent ? s : undefined;
}

export function sanitizeUiSession(session) {
  if (!session || typeof session !== 'object' || Array.isArray(session)) return null;
  const openTabs = Array.isArray(session.openTabs)
    ? session.openTabs.map(sanitizeUiTab).filter(Boolean).slice(0, 24)
    : [];
  const openFilesRaw = Array.isArray(session.openFiles)
    ? session.openFiles
        .filter(
          (f) =>
            f &&
            typeof f.workspace === 'string' &&
            typeof f.relPath === 'string' &&
            f.relPath &&
            !isAutoExcludedAgentDoc(f.relPath),
        )
        .map((f) => ({ workspace: f.workspace, relPath: f.relPath }))
        .slice(0, 20)
    : [];
  const openFiles =
    openFilesRaw.length > 0
      ? openFilesRaw
      : openTabs
          .filter((t) => t.kind === 'file')
          .map((t) => ({ workspace: t.workspace, relPath: t.relPath }))
          .slice(0, 20);
  const sidebarWidth = clampSessionInt(session.sidebarWidth, 200, 560);
  const terminalHeight = clampSessionInt(session.terminalHeight, 120, 600);
  const gitGraphHeight = clampSessionInt(session.gitGraphHeight, 110, 800);
  const terminalGroups = [];
  let remainingPanes = 6;
  if (Array.isArray(session.terminalGroups)) {
    for (const grp of session.terminalGroups) {
      if (terminalGroups.length >= 4 || remainingPanes <= 0) break;
      const rawPanes = Array.isArray(grp?.panes) ? grp.panes : [];
      const panes = [];
      for (const p of rawPanes) {
        if (remainingPanes <= 0) break;
        if (!p || typeof p !== 'object' || typeof p.cwd !== 'string' || !p.cwd) continue;
        const sessionId = strOpt(p.sessionId, 64);
        panes.push({
          kind: 'local',
          cwd: p.cwd,
          ...(sessionId ? { sessionId } : {}),
          ...(typeof p.projectRoot === 'string' && p.projectRoot ? { projectRoot: p.projectRoot } : {}),
          ...(typeof p.title === 'string' && p.title ? { title: p.title.slice(0, 60) } : {}),
        });
        remainingPanes--;
      }
      if (panes.length > 0) terminalGroups.push({ panes });
    }
  }
  const activeTerminalGroupIdx = clampSessionInt(
    session.activeTerminalGroupIdx,
    0,
    Math.max(0, terminalGroups.length - 1),
  );
  const activeTerminalSessionId = strOpt(session.activeTerminalSessionId, 64);
  const commitMessages = sanitizeCommitMessages(session.commitMessages);
  const collapsedGitSections = Array.isArray(session.collapsedGitSections)
    ? session.collapsedGitSections.filter((s) => typeof s === 'string' && s).slice(0, 64)
    : [];
  const expandedGitSections = Array.isArray(session.expandedGitSections)
    ? session.expandedGitSections.filter((s) => typeof s === 'string' && s).slice(0, 32)
    : [];
  const search = sanitizeSearchSession(session.search);
  return {
    activeView: VALID_UI_VIEWS.has(session.activeView) ? session.activeView : 'explorer',
    ...(typeof session.sidebarCollapsed === 'boolean' ? { sidebarCollapsed: session.sidebarCollapsed } : {}),
    ...(sidebarWidth !== undefined ? { sidebarWidth } : {}),
    activeTabKey: typeof session.activeTabKey === 'string' ? session.activeTabKey : null,
    ...(sanitizeEditorGroups(session.editorGroups) ? { editorGroups: sanitizeEditorGroups(session.editorGroups) } : {}),
    terminalOpen: typeof session.terminalOpen === 'boolean' ? session.terminalOpen : undefined,
    ...(terminalHeight !== undefined ? { terminalHeight } : {}),
    ...(typeof session.terminalSidebarVisible === 'boolean' ? { terminalSidebarVisible: session.terminalSidebarVisible } : {}),
    ...(typeof session.terminalMaximized === 'boolean' ? { terminalMaximized: session.terminalMaximized } : {}),
    ...(terminalGroups.length > 0
      ? {
          terminalGroups,
          ...(activeTerminalGroupIdx !== undefined ? { activeTerminalGroupIdx } : {}),
          ...(activeTerminalSessionId ? { activeTerminalSessionId } : {}),
        }
      : {}),
    expandedDirs: Array.isArray(session.expandedDirs)
      ? session.expandedDirs.filter((d) => typeof d === 'string').slice(0, 60)
      : [],
    ...(Array.isArray(session.collapsedRoots)
      ? { collapsedRoots: session.collapsedRoots.filter((d) => typeof d === 'string').slice(0, 20) }
      : {}),
    ...(typeof session.selectedTreeKey === 'string' && session.selectedTreeKey.length < 4096
      ? { selectedTreeKey: session.selectedTreeKey }
      : {}),
    ...(session.explorerPanes && typeof session.explorerPanes === 'object'
      ? {
          explorerPanes: {
            openEditors: Boolean(session.explorerPanes.openEditors),
            outline: Boolean(session.explorerPanes.outline),
            timeline: Boolean(session.explorerPanes.timeline),
          },
        }
      : {}),
    ...(commitMessages ? { commitMessages } : {}),
    ...(collapsedGitSections.length > 0 ? { collapsedGitSections } : {}),
    ...(expandedGitSections.length > 0 ? { expandedGitSections } : {}),
    ...(typeof session.gitGraphOpen === 'boolean' ? { gitGraphOpen: session.gitGraphOpen } : {}),
    ...(strOpt(session.gitGraphWs, 2048) ? { gitGraphWs: strOpt(session.gitGraphWs, 2048) } : {}),
    ...(gitGraphHeight !== undefined ? { gitGraphHeight } : {}),
    ...(session.diffViewMode === 'inline' || session.diffViewMode === 'side' ? { diffViewMode: session.diffViewMode } : {}),
    ...(search ? { search } : {}),
    openTabs:
      openTabs.length > 0
        ? openTabs
        : openFiles.map((f) => ({ kind: 'file', workspace: f.workspace, relPath: f.relPath })),
    openFiles,
  };
}

// mtime alone misses two writes in the same clock tick (coarse-mtime filesystems, fast writers).
// Writes go through rename, so the inode changes on every save; size and ctime catch in-place edits.
function fileChangeSignature(st) {
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

export class WorkspaceStateStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.stateFile = join(dataDir, 'state.json');
    this.uiSessionFile = join(dataDir, 'ui-sessions.json');
    this.settingsFile = join(dataDir, 'settings.json');
    this._uiCache = null;
    this._settingsCache = null;
    this._settingsSig = '';
  }

  getSettings() {
    let sig = '';
    try {
      sig = fileChangeSignature(statSync(this.settingsFile));
    } catch {
      this._settingsCache = {};
      this._settingsSig = '';
      return this._settingsCache;
    }
    if (this._settingsCache && this._settingsSig === sig) return this._settingsCache;
    try {
      const parsed = JSON.parse(readFileSync(this.settingsFile, 'utf-8'));
      this._settingsCache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      this._settingsSig = sig;
    } catch {
      this._settingsCache = {};
      this._settingsSig = '';
    }
    return this._settingsCache;
  }

  saveSettings(settings) {
    const clean = settings && typeof settings === 'object' && !Array.isArray(settings) ? { ...settings } : {};
    this._settingsCache = clean;
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.settingsFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf-8');
      renameSync(tmp, this.settingsFile);
      this._settingsSig = fileChangeSignature(statSync(this.settingsFile));
    } catch {
      this._settingsSig = '';
    }
    return clean;
  }

  _loadUiSessions() {
    // Several Sidekick panels (one per conversation) may share this store, possibly from separate
    // server processes: re-read when the file changed on disk.
    let sig = '';
    try {
      sig = fileChangeSignature(statSync(this.uiSessionFile));
    } catch {
      sig = '';
    }
    if (this._uiCache && this._uiSig === sig) return this._uiCache;
    try {
      const parsed = JSON.parse(readFileSync(this.uiSessionFile, 'utf-8'));
      this._uiCache = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      this._uiCache = {};
    }
    this._uiSig = sig;
    return this._uiCache;
  }

  /** Saved UI session for a project folder, without bookkeeping fields. */
  getUiSession(workspace) {
    return this.getUiSessionState(workspace).session;
  }

  /** { session, rev, writer } — rev increases on every change, writer is the panel instance that made it. */
  getUiSessionState(workspace) {
    if (!workspace) return { session: null, rev: 0, writer: null };
    const stored = this._loadUiSessions()[workspace];
    if (!stored || typeof stored !== 'object') return { session: null, rev: 0, writer: null };
    const { _rev, _writer, _at, ...session } = stored;
    void _at;
    return { session, rev: Number(_rev) || 0, writer: typeof _writer === 'string' ? _writer : null };
  }

  saveUiSession(workspace, session, { writer = null, expectedRev = null } = {}) {
    if (!workspace) return { rev: 0, changed: false };
    const clean = sanitizeUiSession(session);
    const current = this.getUiSessionState(workspace);
    if (!clean) return { rev: current.rev, changed: false };
    const writerNorm = typeof writer === 'string' ? writer.slice(0, 64) : null;
    if (
      typeof expectedRev === 'number' &&
      Number.isFinite(expectedRev) &&
      current.rev > expectedRev &&
      current.writer !== writerNorm
    ) {
      return {
        conflict: true,
        changed: false,
        rev: current.rev,
        writer: current.writer,
        session: current.session,
      };
    }
    if (JSON.stringify(current.session) === JSON.stringify(clean)) return { rev: current.rev, changed: false };
    const all = this._loadUiSessions();
    const rev = current.rev + 1;
    all[workspace] = { ...clean, _rev: rev, _writer: writerNorm, _at: Date.now() };
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.uiSessionFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf-8');
      renameSync(tmp, this.uiSessionFile);
      this._uiSig = fileChangeSignature(statSync(this.uiSessionFile));
    } catch {
      // Non-fatal
    }
    return { rev, changed: true };
  }

  load() {
    const home = homedir();
    const isValidDir = (p) => typeof p === 'string' && p !== home && p !== '/' && existsSync(p);
    try {
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf-8'));
      const recent = Array.isArray(parsed.recentWorkspaces)
        ? parsed.recentWorkspaces.filter(isValidDir)
        : [];
      const active = isValidDir(parsed.activeWorkspace) ? parsed.activeWorkspace : null;
      const activeWorkspaces = Array.isArray(parsed.activeWorkspaces)
        ? parsed.activeWorkspaces.filter(isValidDir)
        : active
          ? [active]
          : [];
      const convMap = {};
      const convRootsMap = {};
      if (parsed.conversationWorkspaces && typeof parsed.conversationWorkspaces === 'object') {
        for (const [cid, val] of Object.entries(parsed.conversationWorkspaces)) {
          if (isValidDir(val)) {
            convMap[cid] = val;
            convRootsMap[cid] = [val];
          } else if (Array.isArray(val)) {
            const validList = val.filter(isValidDir);
            if (validList.length > 0) {
              convMap[cid] = validList[0];
              convRootsMap[cid] = validList;
            }
          }
        }
      }
      return {
        activeWorkspace: active,
        activeWorkspaces,
        recentWorkspaces: recent,
        conversationWorkspaces: convMap,
        conversationRoots: convRootsMap,
      };
    } catch {
      return {
        activeWorkspace: null,
        activeWorkspaces: [],
        recentWorkspaces: [],
        conversationWorkspaces: {},
        conversationRoots: {},
      };
    }
  }

  recordWorkspace(workspacePathOrPaths, conversationId = null, { pinned = false } = {}) {
    const home = homedir();
    const list = (Array.isArray(workspacePathOrPaths) ? workspacePathOrPaths : [workspacePathOrPaths]).filter(
      (p) => typeof p === 'string' && p !== home && p !== '/' && existsSync(p),
    );
    const primary = list[0] || null;
    const state = this.load();
    const nextRecent = [...list, ...state.recentWorkspaces.filter((p) => !list.includes(p))].slice(0, 12);

    const rawConvMap = {};
    for (const [cid, roots] of Object.entries(state.conversationRoots)) {
      rawConvMap[cid] = roots.length === 1 ? roots[0] : roots;
    }
    if (conversationId && pinned && list.length > 0) {
      rawConvMap[conversationId] = list.length === 1 ? list[0] : list;
      const keys = Object.keys(rawConvMap);
      if (keys.length > 50) {
        for (const oldKey of keys.slice(0, keys.length - 50)) delete rawConvMap[oldKey];
      }
    }

    const next = {
      activeWorkspace: primary || state.activeWorkspace,
      activeWorkspaces: list.length > 0 ? list : state.activeWorkspaces,
      recentWorkspaces: nextRecent,
      conversationWorkspaces: rawConvMap,
    };
    try {
      mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
      renameSync(tmp, this.stateFile);
    } catch {
      // Non-fatal if plugin data dir is read-only
    }
    return this.load();
  }
}
