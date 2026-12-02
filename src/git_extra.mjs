// Extra Source Control helpers (VS Code / GitLens parity, kept light): file sides for the
// side-by-side diff editor, hunk/selection staging via `git apply`, commit file lists, paged
// log with outgoing markers, stashes, branch/commit operations, blame details and remote URLs.
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const MAX_SIDE_BYTES = 2 * 1024 * 1024;
// Binary images get an inline preview in the diff view (kept small: bigger files only report their size)
const MAX_IMAGE_DIFF_BYTES = 512 * 1024;
const IMAGE_DIFF_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
};

/** { image } for a binary side that is a known image type, else {}. Large images report size only. */
function imageInfo(rel, buf) {
  const mime = IMAGE_DIFF_MIME[extname(rel).toLowerCase()];
  if (!mime) return {};
  const bytes = buf.length;
  if (bytes > MAX_IMAGE_DIFF_BYTES) return { image: { mime, bytes, tooLarge: true } };
  return { image: { mime, bytes, dataUrl: `data:${mime};base64,${buf.toString('base64')}` } };
}

function gitError(stderr, stdout, fallback) {
  const raw = (stderr || stdout || fallback || 'Git command failed').trim();
  return new Error(
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 4)
      .join(' ') || fallback,
  );
}

/** Runs git with optional stdin. Resolves { stdout, stderr, code }; rejects on non-zero exit unless allowFail. */
export function git(root, args, { input = null, timeout = 15000, maxBytes = 8 * 1024 * 1024, allowFail = false, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('git', ['-c', 'core.quotePath=false', '-C', root, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    const out = [];
    const errBuf = [];
    let size = 0;
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, timeout);
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size > maxBytes) {
        killed = true;
        child.kill('SIGKILL');
        return;
      }
      out.push(d);
    });
    child.stderr.on('data', (d) => errBuf.push(d));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err.code === 'ENOENT' ? new Error('git is not installed or not on PATH.') : err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(out);
      const stdout = encoding === 'buffer' ? buf : buf.toString('utf8');
      const stderr = Buffer.concat(errBuf).toString('utf8');
      if (killed) {
        reject(new Error(size > maxBytes ? 'Output too large' : 'git timed out'));
        return;
      }
      if (code !== 0 && !allowFail) {
        reject(gitError(stderr, encoding === 'buffer' ? '' : stdout, `git ${args[0]} failed`));
        return;
      }
      resolve({ stdout, stderr, code });
    });
    child.stdin.on('error', () => {});
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

const HASH_RE = /^[0-9a-f]{4,40}$/i;
const REF_RE = /^(?!-)[A-Za-z0-9._/@{}^~+-]{1,200}$/;

export function assertHash(hash) {
  const h = String(hash || '').trim();
  if (!HASH_RE.test(h)) throw new Error('Invalid commit hash.');
  return h;
}

export function assertRef(ref, label = 'branch') {
  const r = String(ref || '').trim();
  if (!REF_RE.test(r) || r.includes('..')) throw new Error(`Invalid ${label} name.`);
  return r;
}

function cleanRel(rel) {
  const r = String(rel || '').replace(/^[/\\]+/, '').split('\\').join('/');
  if (!r || r.split('/').includes('..')) throw new Error('Invalid path.');
  return r;
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function showBlob(root, spec) {
  const res = await git(root, ['show', spec], { allowFail: true, encoding: 'buffer', maxBytes: MAX_SIDE_BYTES + 1 }).catch((err) => {
    if (/too large/i.test(err.message)) return { tooLarge: true };
    return { code: 1 };
  });
  if (res.tooLarge) return { exists: true, tooLarge: true, text: '' };
  if (res.code !== 0) return { exists: false, text: '' };
  if (looksBinary(res.stdout)) return { exists: true, binary: true, text: '', ...imageInfo(spec.slice(spec.indexOf(':') + 1), res.stdout) };
  return { exists: true, text: res.stdout.toString('utf8') };
}

function readWorking(root, rel) {
  try {
    const abs = join(root, rel);
    const st = statSync(abs);
    if (!st.isFile()) return { exists: false, text: '' };
    if (st.size > MAX_SIDE_BYTES) return { exists: true, tooLarge: true, text: '' };
    const buf = readFileSync(abs);
    if (looksBinary(buf)) return { exists: true, binary: true, text: '', ...imageInfo(rel, buf) };
    return { exists: true, text: buf.toString('utf8') };
  } catch {
    return { exists: false, text: '' };
  }
}

/**
 * Both sides of a change, for the side-by-side diff editor and quick-diff gutter.
 * mode: 'unstaged' (index → working tree), 'staged' (HEAD → index), 'untracked' (∅ → working tree),
 *       'commit' (hash^ → hash), 'base' (index or HEAD only, for the gutter), 'revision' (ref:rel → working tree).
 */
export async function gitFileSides(root, { relPath, mode = 'unstaged', hash = '', oldRelPath = '', ref = '' }) {
  const rel = cleanRel(relPath);
  const oldRel = oldRelPath ? cleanRel(oldRelPath) : rel;
  let left;
  let right;
  let leftLabel;
  let rightLabel;
  if (mode === 'base') {
    left = await showBlob(root, `:${rel}`);
    if (!left.exists) left = await showBlob(root, `HEAD:${rel}`);
    return { relPath: rel, mode, left: left.exists ? left : null };
  }
  if (mode === 'unstaged') {
    left = await showBlob(root, `:${rel}`);
    if (!left.exists) left = await showBlob(root, `HEAD:${rel}`);
    right = readWorking(root, rel);
    leftLabel = 'Index';
    rightLabel = 'Working Tree';
  } else if (mode === 'staged') {
    left = await showBlob(root, `HEAD:${oldRel}`);
    right = await showBlob(root, `:${rel}`);
    leftLabel = 'HEAD';
    rightLabel = 'Index';
  } else if (mode === 'untracked') {
    left = { exists: false, text: '' };
    right = readWorking(root, rel);
    leftLabel = '';
    rightLabel = 'Untracked';
  } else if (mode === 'commit') {
    const h = assertHash(hash);
    const parent = await git(root, ['rev-parse', '--verify', '--quiet', `${h}^`], { allowFail: true });
    left = parent.code === 0 ? await showBlob(root, `${h}^:${oldRel}`) : { exists: false, text: '' };
    right = await showBlob(root, `${h}:${rel}`);
    leftLabel = parent.code === 0 ? `${h.slice(0, 8)}^` : '';
    rightLabel = h.slice(0, 8);
  } else if (mode === 'revision') {
    const r = assertRef(ref, 'revision');
    left = await showBlob(root, `${r}:${rel}`);
    right = readWorking(root, rel);
    leftLabel = r.length >= 12 && HASH_RE.test(r) ? r.slice(0, 8) : r;
    rightLabel = 'Working Tree';
  } else {
    throw new Error(`Unknown diff mode: ${mode}`);
  }
  return { relPath: rel, oldRelPath: oldRel, mode, left, right, leftLabel, rightLabel };
}

/** Applies a client-built patch. target: 'index' (stage), 'index-reverse' (unstage), 'worktree-reverse' (revert). */
export async function gitApplyPatch(root, { patch, target }) {
  if (typeof patch !== 'string' || !patch.includes('\n@@ ')) throw new Error('Invalid patch.');
  if (patch.length > 4 * 1024 * 1024) throw new Error('Patch too large.');
  const args = ['apply', '--recount', '--whitespace=nowarn'];
  if (target === 'index') args.push('--cached');
  else if (target === 'index-reverse') args.push('--cached', '-R');
  else if (target === 'worktree-reverse') args.push('-R');
  else throw new Error('Invalid patch target.');
  args.push('-');
  await git(root, args, { input: patch.endsWith('\n') ? patch : `${patch}\n` });
  return { ok: true, output: target === 'index' ? 'Staged selected changes' : target === 'index-reverse' ? 'Unstaged selected changes' : 'Reverted selected changes' };
}

/** Files changed by a commit (first parent for merges), plus its full message. */
export async function gitCommitFiles(root, hash) {
  const h = assertHash(hash);
  const meta = await git(root, ['show', '-s', '--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%ar%x00%B', h]);
  const [full, parents, author, email, dateIso, relDate, ...msg] = meta.stdout.split('\0');
  const parentList = parents.trim() ? parents.trim().split(' ') : [];
  const range = parentList.length ? [parentList[0], full] : ['--root', full];
  const res = await git(root, ['diff-tree', '-r', '-z', '-M', '--name-status', '--no-commit-id', ...range]);
  const tokens = res.stdout.split('\0').filter((t) => t !== '');
  const files = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const from = tokens[i++];
      const to = tokens[i++];
      files.push({ code, relPath: to, oldRelPath: from });
    } else {
      files.push({ code, relPath: tokens[i++] });
    }
  }
  let stat = { add: 0, del: 0 };
  try {
    const ns = await git(root, ['diff-tree', '-r', '-M', '--numstat', '--no-commit-id', ...range]);
    for (const line of ns.stdout.split('\n')) {
      const m = line.match(/^(\d+|-)\t(\d+|-)\t/);
      if (m) {
        stat.add += m[1] === '-' ? 0 : Number(m[1]);
        stat.del += m[2] === '-' ? 0 : Number(m[2]);
      }
    }
  } catch {
    stat = null;
  }
  for (const f of files) {
    const parts = f.relPath.split('/');
    f.name = parts.pop();
    f.dir = parts.join('/');
  }
  return {
    hash: full,
    shortHash: full.slice(0, 8),
    parents: parentList,
    author,
    email,
    date: dateIso,
    relativeDate: relDate,
    message: msg.join('\0').trim(),
    files,
    stat,
  };
}

/** Paged log for the graph, with outgoing (unpushed) markers. */
export async function gitLogPage(root, { skip = 0, limit = 100, search = '' } = {}) {
  const n = Math.max(1, Math.min(Number(limit) || 100, 300));
  const s = Math.max(0, Number(skip) || 0);
  const args = ['log', `--max-count=${n + 1}`, `--skip=${s}`, '--format=%H%x00%h%x00%P%x00%D%x00%an%x00%ae%x00%ar%x00%aI%x00%s', '--topo-order'];
  const q = String(search || '').trim();
  if (q) {
    if (HASH_RE.test(q)) args.push(q, '-n', '1');
    else if (q.startsWith('@')) args.push(`--author=${q.slice(1)}`, '-i');
    else args.push(`--grep=${q}`, '-i', '--fixed-strings');
  } else {
    args.push('HEAD');
  }
  const res = await git(root, args, { allowFail: true });
  const commits = [];
  if (res.code === 0) {
    for (const line of res.stdout.split('\n')) {
      if (!line) continue;
      const [hash, shortHash, parents, refs, author, email, relativeDate, date, ...subject] = line.split('\0');
      commits.push({
        hash,
        shortHash,
        parents: parents ? parents.split(' ').filter(Boolean) : [],
        refs: refs ? refs.split(',').map((r) => r.trim()).filter(Boolean) : [],
        author,
        email,
        relativeDate,
        date,
        subject: subject.join('\0'),
      });
    }
  }
  const hasMore = commits.length > n;
  if (hasMore) commits.length = n;
  let outgoing = [];
  if (!q) {
    const out = await git(root, ['rev-list', '--max-count=500', '@{upstream}..HEAD'], { allowFail: true });
    if (out.code === 0) outgoing = out.stdout.split('\n').filter(Boolean);
  }
  return { commits, hasMore, skip: s, outgoing };
}

export async function gitStashList(root) {
  const res = await git(root, ['stash', 'list', '--format=%gd%x00%gs%x00%cr'], { allowFail: true });
  const stashes = [];
  for (const line of (res.stdout || '').split('\n')) {
    if (!line) continue;
    const [ref, subject, when] = line.split('\0');
    const m = ref.match(/^stash@\{(\d+)\}$/);
    if (m) stashes.push({ index: Number(m[1]), ref, subject, when });
  }
  return { stashes };
}

function stashRef(index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i > 10000) throw new Error('Invalid stash.');
  return `stash@{${i}}`;
}

/** Branch / commit / stash operations used by the Source Control menus and the graph. */
export async function gitOperation(root, op, args = {}) {
  const out = async (gitArgs, label, opts) => {
    const res = await git(root, gitArgs, { timeout: 60000, ...opts });
    return { ok: true, output: label || (res.stdout || res.stderr).trim().split('\n')[0] || 'Done' };
  };
  switch (op) {
    case 'stash_save': {
      const msg = String(args.message || '').trim();
      const a = ['stash', 'push'];
      if (args.includeUntracked) a.push('--include-untracked');
      if (args.staged) a.push('--staged');
      if (msg) a.push('-m', msg);
      return out(a, 'Stashed changes');
    }
    case 'stash_apply':
      return out(['stash', 'apply', stashRef(args.index)], 'Applied stash');
    case 'stash_pop':
      return out(['stash', 'pop', stashRef(args.index)], 'Popped stash');
    case 'stash_drop':
      return out(['stash', 'drop', stashRef(args.index)], 'Dropped stash');
    case 'merge_branch':
      return out(['merge', '--no-edit', assertRef(args.branch)], `Merged ${args.branch}`);
    case 'rebase_branch':
      return out(['rebase', assertRef(args.branch)], `Rebased onto ${args.branch}`);
    case 'delete_branch':
      return out(['branch', args.force ? '-D' : '-d', assertRef(args.branch)], `Deleted branch ${args.branch}`);
    case 'rename_branch':
      return out(['branch', '-m', assertRef(args.newName)], `Renamed branch to ${args.newName}`);
    case 'create_branch_at':
      return out(['checkout', '-b', assertRef(args.branch), assertHash(args.hash)], `Created branch ${args.branch}`);
    case 'create_tag': {
      const name = assertRef(args.tag, 'tag');
      const msg = String(args.message || '').trim();
      return out(msg ? ['tag', '-a', name, '-m', msg, assertHash(args.hash)] : ['tag', name, assertHash(args.hash)], `Created tag ${name}`);
    }
    case 'checkout_commit':
      return out(['checkout', '--detach', assertHash(args.hash)], `Checked out ${String(args.hash).slice(0, 8)} (detached)`);
    case 'cherry_pick':
      return out(['cherry-pick', assertHash(args.hash)], `Cherry-picked ${String(args.hash).slice(0, 8)}`);
    case 'revert_commit':
      return out(['revert', '--no-edit', assertHash(args.hash)], `Reverted ${String(args.hash).slice(0, 8)}`);
    case 'merge_abort':
      return out(['merge', '--abort'], 'Merge aborted');
    case 'add_to_gitignore': {
      const { appendFileSync, existsSync } = await import('node:fs');
      const rel = cleanRel(args.relPath);
      const file = join(root, '.gitignore');
      const prefix = existsSync(file) && !readFileSync(file, 'utf8').endsWith('\n') && readFileSync(file, 'utf8').length ? '\n' : '';
      appendFileSync(file, `${prefix}/${rel}\n`);
      return { ok: true, output: `Added ${rel} to .gitignore` };
    }
    default:
      throw new Error(`Unknown git operation: ${op}`);
  }
}

/** Full commit message + author for the blame hover. */
export async function gitCommitDetails(root, hash) {
  const h = assertHash(hash);
  const res = await git(root, ['show', '-s', '--format=%H%x00%an%x00%ae%x00%aI%x00%ar%x00%B', h]);
  const [full, author, email, date, relativeDate, ...msg] = res.stdout.split('\0');
  return { hash: full, shortHash: full.slice(0, 8), author, email, date, relativeDate, message: msg.join('\0').trim() };
}

// ---- Open on Remote ---------------------------------------------------------------------------

/** git@host:group/repo.git | ssh://git@host:22/group/repo.git | https://user@host/group/repo.git → https://host/group/repo */
export function remoteToWebBase(remoteUrl) {
  let u = String(remoteUrl || '').trim();
  if (!u) return null;
  let m = u.match(/^[\w.-]+@([^:/]+):(?!\d+\/)(.+?)(?:\.git)?\/?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = u.match(/^ssh:\/\/(?:[^@/]+@)?([^:/]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = u.match(/^(https?):\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/);
  if (m) return `${m[1]}://${m[2]}/${m[3]}`;
  m = u.match(/^git:\/\/([^/]+)\/(.+?)(?:\.git)?\/?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  return null;
}

export function remoteProvider(base) {
  const host = (() => {
    try {
      return new URL(base).host.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (host.includes('github')) return 'github';
  if (host.includes('bitbucket')) return 'bitbucket';
  if (host.includes('dev.azure') || host.includes('visualstudio.com')) return 'azure';
  return 'gitlab'; // GitLab.com and self-hosted GitLab (the common case for custom hosts)
}

const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

/** kind: 'file' | 'commit' | 'branch' | 'repo' */
export function buildRemoteWebUrl(base, { kind, ref = '', relPath = '', line = 0, endLine = 0, hash = '' } = {}) {
  if (!base) return null;
  const p = remoteProvider(base);
  const L = line > 0 ? line : 0;
  const E = endLine > L ? endLine : 0;
  if (kind === 'repo') return base;
  if (kind === 'commit') {
    if (p === 'github') return `${base}/commit/${hash}`;
    if (p === 'bitbucket') return `${base}/commits/${hash}`;
    if (p === 'azure') return `${base}/commit/${hash}`;
    return `${base}/-/commit/${hash}`;
  }
  if (kind === 'branch') {
    if (p === 'github') return `${base}/tree/${encPath(ref)}`;
    if (p === 'bitbucket') return `${base}/branch/${encPath(ref)}`;
    if (p === 'azure') return `${base}?version=GB${encodeURIComponent(ref)}`;
    return `${base}/-/tree/${encPath(ref)}`;
  }
  const path = encPath(relPath);
  if (p === 'github') return `${base}/blob/${encPath(ref)}/${path}${L ? `#L${L}${E ? `-L${E}` : ''}` : ''}`;
  if (p === 'bitbucket') return `${base}/src/${encPath(ref)}/${path}${L ? `#lines-${L}${E ? `:${E}` : ''}` : ''}`;
  if (p === 'azure') return `${base}?path=/${path}&version=GB${encodeURIComponent(ref)}${L ? `&line=${L}${E ? `&lineEnd=${E}` : ''}` : ''}`;
  return `${base}/-/blob/${encPath(ref)}/${path}${L ? `#L${L}${E ? `-${E}` : ''}` : ''}`;
}

/** Web URL for a file/line, commit or branch on the repo's remote (upstream remote, else origin). */
export async function gitRemoteUrl(root, { kind = 'file', relPath = '', line = 0, endLine = 0, hash = '' } = {}) {
  const up = await git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { allowFail: true });
  const upstream = up.code === 0 ? up.stdout.trim() : '';
  let remote = upstream ? upstream.split('/')[0] : '';
  if (!remote) {
    const list = await git(root, ['remote'], { allowFail: true });
    const names = (list.stdout || '').split('\n').filter(Boolean);
    remote = names.includes('origin') ? 'origin' : names[0] || '';
  }
  if (!remote) throw new Error('This repository has no remote.');
  const urlRes = await git(root, ['remote', 'get-url', remote]);
  const base = remoteToWebBase(urlRes.stdout.trim());
  if (!base) throw new Error('Unsupported remote URL.');
  let ref = '';
  if (kind === 'file' || kind === 'branch') {
    if (upstream && kind === 'branch') ref = upstream.slice(remote.length + 1);
    else if (upstream) {
      // Pushed branch → branch link; otherwise a permalink to HEAD so the line numbers still match
      const ahead = await git(root, ['rev-list', '--count', '@{upstream}..HEAD'], { allowFail: true });
      ref = Number(ahead.stdout) === 0 ? upstream.slice(remote.length + 1) : (await git(root, ['rev-parse', '@{upstream}'])).stdout.trim();
    } else {
      ref = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
    }
  }
  return {
    url: buildRemoteWebUrl(base, { kind, ref, relPath: relPath ? cleanRel(relPath) : '', line, endLine, hash: hash ? assertHash(hash) : '' }),
    remote,
    provider: remoteProvider(base),
  };
}
