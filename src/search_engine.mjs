// Workspace search with VS Code semantics: ripgrep (the same engine VS Code ships, usually bundled
// with Antigravity) streamed into a job the UI polls, so results appear while searching and large
// result sets never exceed the MCP message size. Falls back to the built-in JS walker when no rg.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, relative, sep } from 'node:path';
import { resolveInsideWorkspace, resolveWorkspaceRoot, searchWorkspace } from './workspace.mjs';

export const MAX_SEARCH_RESULTS = 20000; // VS Code search.maxResults
const POLL_BUDGET_BYTES = 350 * 1024;
const JOB_IDLE_TTL_MS = 60 * 1000;
const MAX_PREVIEW = 220;

// ---------------------------------------------------------------------------------------------
// Locating ripgrep
// ---------------------------------------------------------------------------------------------

function bundledCandidates(platform, home) {
  const rgName = platform === 'win32' ? 'rg.exe' : 'rg';
  const tails = [
    ['node_modules', '@vscode', 'ripgrep', 'bin', rgName],
    ['node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', rgName],
  ];
  const appRoots = [];
  if (platform === 'darwin') {
    for (const base of ['/Applications', join(home, 'Applications')]) {
      for (const app of ['Antigravity.app', 'Antigravity IDE.app', 'Visual Studio Code.app', 'Cursor.app', 'Windsurf.app']) {
        appRoots.push(join(base, app, 'Contents', 'Resources', 'app'));
      }
    }
  } else if (platform === 'win32') {
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    for (const app of ['Antigravity', 'Antigravity IDE', 'Microsoft VS Code', 'cursor']) {
      appRoots.push(join(local, 'Programs', app, 'resources', 'app'));
    }
  } else {
    for (const app of ['antigravity', 'antigravity-ide', 'code', 'cursor']) {
      appRoots.push(join('/usr/share', app, 'resources', 'app'), join('/opt', app, 'resources', 'app'));
    }
  }
  return appRoots.flatMap((r) => tails.map((t) => join(r, ...t)));
}

let cachedRg;

/** Path of a usable ripgrep binary, or null. Override with SIDEKICK_RG (set to "off" to disable). */
export function findRipgrep({ env = process.env, platform = process.platform, home = homedir(), exists = existsSync, refresh = false } = {}) {
  if (cachedRg !== undefined && !refresh) return cachedRg;
  if (env.SIDEKICK_RG === 'off') return (cachedRg = null);
  const rgName = platform === 'win32' ? 'rg.exe' : 'rg';
  const candidates = [
    env.SIDEKICK_RG,
    ...String(env.PATH || '')
      .split(platform === 'win32' ? ';' : delimiter)
      .filter(Boolean)
      .map((d) => join(d, rgName)),
    '/opt/homebrew/bin/rg',
    '/usr/local/bin/rg',
    '/usr/bin/rg',
    ...bundledCandidates(platform, home),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (exists(c) && statSync(c).isFile()) return (cachedRg = c);
    } catch {
      // keep looking
    }
  }
  return (cachedRg = null);
}

// ---------------------------------------------------------------------------------------------
// Arguments & parsing
// ---------------------------------------------------------------------------------------------

/** Splits "a, {b,c}/**, d" on top-level commas. */
export function splitGlobList(str) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (const ch of String(str || '')) {
    if (ch === '{') depth++;
    if (ch === '}') depth = Math.max(0, depth - 1);
    if ((ch === ',' && depth === 0) || ch === '\n') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((p) => p.trim().replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')).filter(Boolean);
}

export function isMultilineQuery(query, isRegex) {
  return String(query).includes('\n') || (isRegex && /\\n|\\r/.test(String(query)));
}

export function buildRgArgs({
  query,
  caseSensitive = false,
  wholeWord = false,
  isRegex = false,
  includeGlob = '',
  excludeGlob = '',
  useIgnoreFiles = true,
  filesExclude = '',
  engineFlag = true,
  files = null,
}) {
  const args = ['--json', '--hidden', '--no-config', '--max-filesize', '5M', '--max-columns', '2000', '--max-columns-preview'];
  args.push(caseSensitive ? '--case-sensitive' : '--ignore-case');
  if (!isRegex) args.push('--fixed-strings');
  else if (engineFlag) args.push('--engine', 'auto'); // PCRE2 for look-around / back-references, like VS Code
  if (wholeWord) args.push('--word-regexp');
  if (isMultilineQuery(query, isRegex)) args.push('--multiline');
  if (!useIgnoreFiles) args.push('--no-ignore');
  args.push('--glob', '!.git');
  for (const p of splitGlobList(includeGlob)) {
    args.push('--glob', p);
    if (!p.endsWith('**')) args.push('--glob', `${p}/**`);
  }
  const excludes = [...splitGlobList(excludeGlob), ...(useIgnoreFiles ? splitGlobList(filesExclude) : [])];
  for (const p of excludes) {
    args.push('--glob', `!${p}`);
    if (!p.endsWith('**')) args.push('--glob', `!${p}/**`);
  }
  args.push('--regexp', String(query), '--');
  if (Array.isArray(files) && files.length) args.push(...files);
  else args.push('.');
  return args;
}

function byteToCharIndex(text, byteOffset) {
  // Fast path: ASCII
  if (/^[\x00-\x7f]*$/.test(text)) return byteOffset;
  return Buffer.from(text, 'utf-8').subarray(0, byteOffset).toString('utf-8').length;
}

function previewFor(lineText, col, len) {
  if (lineText.length <= MAX_PREVIEW) return { text: lineText, col };
  const start = Math.max(0, col - 60);
  const end = Math.min(lineText.length, Math.max(start + MAX_PREVIEW, col + len + 20));
  return {
    text: (start > 0 ? '…' : '') + lineText.slice(start, end) + (end < lineText.length ? '…' : ''),
    col: col - start + (start > 0 ? 1 : 0),
  };
}

/** Converts one rg --json "match" event into match records (one per submatch). */
export function parseRgMatch(data) {
  // lines.text holds every line the match touches (several for --multiline matches)
  const raw = String(data?.lines?.text ?? '').replace(/\r?\n$/, '');
  const out = [];
  for (const sm of data?.submatches || []) {
    const col = byteToCharIndex(raw, sm.start);
    const end = byteToCharIndex(raw, sm.end);
    const lineStart = raw.lastIndexOf('\n', col - 1) + 1;
    const nl = raw.indexOf('\n', col);
    const lineEnd = nl < 0 ? raw.length : nl;
    const lineText = raw.slice(lineStart, lineEnd).replace(/\r$/, '');
    const lineOffset = raw.slice(0, lineStart).split('\n').length - 1;
    const rawCol = col - lineStart;
    const matchText = raw.slice(col, end);
    const p = previewFor(lineText, rawCol, Math.min(end, lineEnd) - col);
    out.push({
      line: Number(data.line_number) + lineOffset,
      col: p.col,
      rawCol,
      matchLen: matchText.length,
      matchText,
      text: p.text,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------------------------

export class SearchJobs {
  constructor({ rgPath = undefined, spawnFn = spawn } = {}) {
    this.jobs = new Map();
    this.rgPath = rgPath;
    this.spawnFn = spawnFn;
    this.engineFlagOk = true;
  }

  _rg() {
    return this.rgPath === undefined ? findRipgrep() : this.rgPath;
  }

  /**
   * roots: [{ root, name, files? }], opts: search options. Returns { jobId, engine }.
   */
  start(roots, opts) {
    this._gc();
    const id = randomUUID();
    const job = {
      id,
      files: [],
      totalMatches: 0,
      done: false,
      limitHit: false,
      truncated: false,
      error: null,
      engine: this._rg() ? 'ripgrep' : 'builtin',
      child: null,
      cancelled: false,
      touchedAt: Date.now(),
      multiRoot: roots.length > 1,
    };
    this.jobs.set(id, job);
    this._run(job, roots, opts).catch((err) => {
      job.error = String(err?.message || err);
      job.done = true;
    });
    return { jobId: id, engine: job.engine };
  }

  _pushFile(job, root, rootName, relPath, matches) {
    const dir = dirname(relPath);
    const shortDir = dir === '.' ? '' : dir;
    job.files.push({
      workspace: root,
      ...(job.multiRoot ? { workspaceName: rootName } : {}),
      relPath,
      name: basename(relPath),
      dir: job.multiRoot ? (shortDir ? `${rootName}/${shortDir}` : rootName) : shortDir,
      matches,
    });
  }

  async _run(job, roots, opts) {
    const rg = job.engine === 'ripgrep' ? this._rg() : null;
    for (const { root, name, files } of roots) {
      if (job.cancelled || job.limitHit) break;
      if (Array.isArray(files) && files.length === 0) continue;
      if (rg) await this._runRg(job, rg, root, name, opts, files);
      else this._runBuiltin(job, root, name, opts, files);
    }
    job.done = true;
  }

  _runRg(job, rg, root, rootName, opts, files) {
    let safeFiles = files;
    if (Array.isArray(files)) {
      let realRoot;
      try {
        realRoot = resolveWorkspaceRoot(root);
      } catch {
        return Promise.resolve();
      }
      safeFiles = [];
      for (const f of files) {
        try {
          const abs = resolveInsideWorkspace(realRoot, f);
          const rel = relative(realRoot, abs).split(sep).join('/');
          if (rel && !rel.startsWith('..')) safeFiles.push(rel);
        } catch {
          // Skip paths that escape the workspace root or do not exist
        }
      }
      if (safeFiles.length === 0) return Promise.resolve();
    }
    return new Promise((resolvePromise) => {
      const args = buildRgArgs({ ...opts, engineFlag: this.engineFlagOk, files: safeFiles });
      const child = this.spawnFn(rg, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
      job.child = child;
      let buf = '';
      let stderr = '';
      let current = null;
      const flush = () => {
        if (current && current.matches.length) this._pushFile(job, root, rootName, current.rel, current.matches);
        current = null;
      };
      const onLine = (line) => {
        if (!line) return;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev.type === 'begin') {
          flush();
          current = { rel: String(ev.data?.path?.text || '').replace(/^\.\//, ''), matches: [] };
        } else if (ev.type === 'match' && current) {
          for (const m of parseRgMatch(ev.data)) {
            if (job.totalMatches >= MAX_SEARCH_RESULTS) {
              job.limitHit = true;
              job.truncated = true;
              break;
            }
            current.matches.push(m);
            job.totalMatches++;
          }
          if (job.limitHit) {
            flush();
            child.kill();
          }
        } else if (ev.type === 'end') {
          flush();
        }
      };
      child.stdout.setEncoding('utf-8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          onLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      });
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.on('error', (err) => {
        job.error = `ripgrep failed: ${err.message}`;
        resolvePromise();
      });
      child.on('close', async (code) => {
        onLine(buf);
        flush();
        job.child = null;
        // rg exit codes: 0 = matches, 1 = none, 2 = error (bad regex / flag)
        if (code === 2 && !job.cancelled && !job.limitHit) {
          if (this.engineFlagOk && /engine/i.test(stderr)) {
            this.engineFlagOk = false; // older ripgrep without --engine
            await this._runRg(job, rg, root, rootName, opts, files);
            resolvePromise();
            return;
          }
          // A ripgrep without PCRE2 cannot do look-around / back-references: JavaScript regex can
          if (opts.isRegex && /could not be compiled|PCRE2 is not available|look-around|backreference/i.test(stderr)) {
            try {
              this._runBuiltin(job, root, rootName, opts, files);
            } catch (err) {
              job.error = String(err?.message || err);
            }
            resolvePromise();
            return;
          }
          const msg = stderr.trim().split('\n').filter(Boolean).slice(-3).join(' ');
          if (msg && !job.files.length) job.error = msg.replace(/^rg: /, '');
        }
        resolvePromise();
      });
    });
  }

  _runBuiltin(job, root, rootName, opts, files) {
    const remaining = MAX_SEARCH_RESULTS - job.totalMatches;
    const res = searchWorkspace(root, {
      ...opts,
      maxMatches: Math.min(remaining, 5000),
      maxFiles: 2000,
      onlyFiles: Array.isArray(files) ? files : null,
    });
    for (const f of res.files) this._pushFile(job, root, rootName, f.relPath, f.matches);
    job.totalMatches += res.totalMatches;
    if (res.truncated) job.truncated = true;
  }

  /** Files found since `cursor`, at most ~350 KB per call. */
  poll(jobId, cursor = 0) {
    const job = this.jobs.get(jobId);
    if (!job) return { error: 'Search expired. Run it again.', done: true, files: [], cursor };
    job.touchedAt = Date.now();
    const files = [];
    let bytes = 0;
    let i = Math.max(0, cursor);
    for (; i < job.files.length; i++) {
      const size = JSON.stringify(job.files[i]).length;
      if (files.length && bytes + size > POLL_BUDGET_BYTES) break;
      files.push(job.files[i]);
      bytes += size;
    }
    const finished = job.done && i >= job.files.length;
    if (finished) setTimeout(() => this.jobs.delete(jobId), 30000).unref?.();
    return {
      jobId,
      files,
      cursor: i,
      done: finished,
      totalMatches: job.totalMatches,
      fileCount: job.files.length,
      truncated: job.truncated,
      limitHit: job.limitHit,
      engine: job.engine,
      error: job.error,
    };
  }

  cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    job.cancelled = true;
    try {
      job.child?.kill();
    } catch {
      // already gone
    }
    this.jobs.delete(jobId);
    return true;
  }

  _gc(now = Date.now()) {
    for (const [id, job] of this.jobs) {
      if (now - job.touchedAt > JOB_IDLE_TTL_MS) this.cancel(id);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Replace undo (in memory: restores files only if nobody edited them since)
// ---------------------------------------------------------------------------------------------

export class ReplaceUndoStore {
  constructor({ max = 10 } = {}) {
    this.entries = new Map();
    this.max = max;
  }

  /** files: [{ abs, before, after }] */
  record(files) {
    if (!files.length) return null;
    const id = randomUUID();
    this.entries.set(id, files);
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
    return id;
  }

  /** Restores; returns { restored: [abs], skipped: [abs] } (skipped = changed after the replace). */
  undo(id, { readFile, writeFile }) {
    const files = this.entries.get(id);
    if (!files) throw new Error('Nothing to undo (the replace is too old or was already undone).');
    const restored = [];
    const skipped = [];
    for (const f of files) {
      let now;
      try {
        now = readFile(f.abs);
      } catch {
        skipped.push(f.abs);
        continue;
      }
      if (now !== f.after) {
        skipped.push(f.abs);
        continue;
      }
      writeFile(f.abs, f.before);
      restored.push(f.abs);
    }
    this.entries.delete(id);
    return { restored, skipped };
  }
}
