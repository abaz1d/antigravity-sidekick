// Explorer file operations with VS Code semantics: move to Trash (restorable for Undo), move/copy with
// incremental "copy" naming, import from Finder paths, chunked uploads, compact-folder chains,
// gitignore + files.exclude annotation, lightweight syntax "Problems", per-file Timeline and Compare.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { realPath as realpathSync } from './shared.mjs';
import { readSideFile } from './git_extra.mjs';
import { resolveInsideWorkspace, resolveWorkspaceRoot } from './workspace.mjs';

const execFileAsync = promisify(execFile);

export const MAX_UPLOAD_CHUNK_BYTES = 512 * 1024;
const MAX_COMPACT_DEPTH = 12;
const MAX_PROBLEM_FILE_BYTES = 1024 * 1024;
const MAX_PROBLEM_FILES = 300;

function toPosix(p) {
  return String(p).split(sep).join('/');
}

function cleanRel(rel) {
  return typeof rel === 'string' ? rel.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
}

function relOf(root, abs) {
  return toPosix(relative(root, abs));
}

function assertNotRoot(root, abs, what = 'workspace root') {
  if (abs === root) throw new Error(`Cannot modify the ${what}.`);
}

// ---------------------------------------------------------------------------------------------
// files.exclude (VS Code glob semantics, simplified: `**/name` matches anywhere, `dir/**` subtree)
// ---------------------------------------------------------------------------------------------

export const DEFAULT_FILES_EXCLUDE = '**/.git, **/.svn, **/.hg, **/CVS, **/.DS_Store, **/Thumbs.db';

function globPartToRegex(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` = zero or more directories, `**` at end = anything
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end > i) {
        out += `(?:${glob
          .slice(i + 1, end)
          .split(',')
          .map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
          .join('|')})`;
        i = end;
      } else {
        out += '\\{';
      }
    } else {
      out += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
    }
  }
  return out;
}

/** Compiles comma/newline separated globs into a predicate over workspace-relative POSIX paths. */
export function compileExcludeGlobs(globs) {
  // Split on commas / newlines that are not inside {a,b} alternations
  const parts = [];
  let cur = '';
  let depth = 0;
  for (const ch of String(globs ?? '')) {
    if (ch === '{') depth++;
    if (ch === '}') depth = Math.max(0, depth - 1);
    if ((ch === ',' && depth === 0) || ch === '\n') {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  for (let i = parts.length - 1; i >= 0; i--) {
    parts[i] = parts[i].trim().replace(/^\.\//, '');
    if (!parts[i]) parts.splice(i, 1);
  }
  if (!parts.length) return () => false;
  const regexes = parts.map((p) => new RegExp(`^${globPartToRegex(p.replace(/^\/+/, ''))}$`));
  return (relPath) => {
    const rel = cleanRel(relPath);
    return Boolean(rel) && regexes.some((rx) => rx.test(rel));
  };
}

// ---------------------------------------------------------------------------------------------
// Listing annotations: compact folder chains, gitignored, files.exclude
// ---------------------------------------------------------------------------------------------

/** Follows a chain of directories that each contain exactly one visible directory and nothing else. */
export function compactChainFor(root, dirRel, { isExcluded = () => false, hidden = new Set(['.git', '.DS_Store']) } = {}) {
  const chain = [];
  let cur = dirRel;
  for (let depth = 0; depth < MAX_COMPACT_DEPTH; depth++) {
    let ents;
    try {
      ents = readdirSync(join(root, cur), { withFileTypes: true });
    } catch {
      break;
    }
    const visible = ents.filter((d) => !hidden.has(d.name) && !isExcluded(cur ? `${cur}/${d.name}` : d.name));
    if (visible.length !== 1 || !visible[0].isDirectory() || visible[0].isSymbolicLink()) break;
    chain.push(visible[0].name);
    cur = cur ? `${cur}/${visible[0].name}` : visible[0].name;
  }
  return chain;
}

/** Returns the subset of `names` (inside dirAbs) that git considers ignored. Empty outside a repo. */
export async function gitIgnoredNames(dirAbs, names, { execFn = execWithInput } = {}) {
  if (!names.length) return new Set();
  try {
    const { stdout } = await execFn('git', ['-C', dirAbs, 'check-ignore', '--stdin', '-z'], {
      input: `${names.join('\0')}\0`,
      timeout: 4000,
      maxBuffer: 1024 * 1024,
    }).catch((err) => {
      // Exit 1 = nothing ignored; 128 = not a repository
      if (err?.code === 1) return { stdout: err.stdout || '' };
      throw err;
    });
    return new Set(String(stdout || '').split('\0').filter(Boolean).map((n) => basename(n)));
  } catch {
    return new Set();
  }
}

// promisify(execFile) does not forward `input`; this wrapper does.
function execWithInput(cmd, args, { input, ...opts }) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(cmd, args, { encoding: 'utf-8', ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolvePromise({ stdout, stderr });
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

/**
 * Adds `ignored` and `compact` to directory listing entries and drops files.exclude matches.
 * Mutates nothing; returns a new array.
 */
export async function annotateListing(root, entries, { filesExclude = DEFAULT_FILES_EXCLUDE, execFn = execWithInput } = {}) {
  const isExcluded = compileExcludeGlobs(filesExclude);
  const kept = entries.filter((e) => !isExcluded(e.relPath));
  const byDir = new Map();
  for (const e of kept) {
    const parent = e.relPath.includes('/') ? e.relPath.slice(0, e.relPath.lastIndexOf('/')) : '';
    if (!byDir.has(parent)) byDir.set(parent, []);
    byDir.get(parent).push(e);
  }
  const ignored = new Set();
  for (const [parent, list] of byDir) {
    const names = await gitIgnoredNames(join(root, parent), list.map((e) => e.name), { execFn });
    for (const e of list) if (names.has(e.name)) ignored.add(e.relPath);
  }
  return kept.map((e) => {
    const out = { ...e, ignored: ignored.has(e.relPath) };
    if (e.type === 'dir' && !out.ignored) {
      const chain = compactChainFor(root, e.relPath, { isExcluded });
      if (chain.length) out.compact = chain;
    }
    return out;
  });
}

// ---------------------------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------------------------

/** VS Code "simple" incremental naming: `a.ts` -> `a copy.ts` -> `a copy 2.ts`. */
export function incrementalName(name, exists, { isDir = false } = {}) {
  if (!exists(name)) return name;
  const dotIdx = isDir || name.startsWith('.') ? -1 : name.lastIndexOf('.');
  const stem = dotIdx > 0 ? name.slice(0, dotIdx) : name;
  const ext = dotIdx > 0 ? name.slice(dotIdx) : '';
  const m = stem.match(/^(.*) copy(?: (\d+))?$/);
  const baseStem = m ? m[1] : stem;
  let n = m ? Number(m[2] || 1) + 1 : 1;
  for (let i = 0; i < 10000; i++, n++) {
    const candidate = `${baseStem} copy${n === 1 ? '' : ` ${n}`}${ext}`;
    if (!exists(candidate)) return candidate;
  }
  throw new Error(`Could not find a free name for ${name}`);
}

function freeNameIn(dirAbs, name, isDir) {
  return incrementalName(name, (n) => existsSync(join(dirAbs, n)), { isDir });
}

// ---------------------------------------------------------------------------------------------
// Trash (macOS: NSFileManager.trashItem via JXA, so Finder "Put Back" works; Linux: XDG trash spec;
// Windows: Recycle Bin). Undo restores from the trash when possible, otherwise from a cheap
// copy-on-write backup kept in Sidekick's data dir (macOS protects ~/.Trash from most apps).
// ---------------------------------------------------------------------------------------------

const MAX_UNDO_BACKUP_BYTES = 256 * 1024 * 1024;
const MAX_UNDO_BACKUPS = 30;
const UNDO_BACKUP_TTL_MS = 24 * 60 * 60 * 1000;

function xdgTrash(home = homedir()) {
  const base = process.env.XDG_DATA_HOME || join(home, '.local', 'share');
  return { files: join(base, 'Trash', 'files'), info: join(base, 'Trash', 'info') };
}

function moveAcrossDevices(src, dst) {
  try {
    renameSync(src, dst);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    cpSync(src, dst, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    rmSync(src, { recursive: true, force: true });
  }
}

function freeTrashName(dir, name) {
  if (!existsSync(join(dir, name))) return name;
  const dotIdx = name.lastIndexOf('.');
  const stem = dotIdx > 0 ? name.slice(0, dotIdx) : name;
  const ext = dotIdx > 0 ? name.slice(dotIdx) : '';
  let i = 2;
  while (existsSync(join(dir, `${stem}.${i}${ext}`))) i++;
  return `${stem}.${i}${ext}`;
}

function sizeUpTo(abs, cap) {
  let total = 0;
  const stack = [abs];
  while (stack.length) {
    const p = stack.pop();
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    total += st.isFile() ? st.size : 0;
    if (total > cap) return total;
    if (st.isDirectory()) {
      for (const n of readdirSync(p)) stack.push(join(p, n));
    }
  }
  return total;
}

function undoDir(dataDir) {
  return join(dataDir || join(homedir(), '.sidekick'), 'undo-trash');
}

/** Drops expired / excess undo backups. */
export function pruneUndoBackups(dataDir, now = Date.now()) {
  const dir = undoDir(dataDir);
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir)
    .map((name) => {
      try {
        return { name, mtime: statSync(join(dir, name)).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
  entries.forEach((e, idx) => {
    if (idx >= MAX_UNDO_BACKUPS || now - e.mtime > UNDO_BACKUP_TTL_MS) {
      rmSync(join(dir, e.name), { recursive: true, force: true });
    }
  });
}

function backupForUndo(abs, dataDir) {
  try {
    if (sizeUpTo(abs, MAX_UNDO_BACKUP_BYTES) > MAX_UNDO_BACKUP_BYTES) return null;
    const id = randomUUID();
    const dir = join(undoDir(dataDir), id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // COPYFILE_FICLONE (=2) makes this an instant copy-on-write clone on APFS/btrfs/ReFS
    cpSync(abs, join(dir, basename(abs)), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, mode: 2 });
    return id;
  } catch {
    return null;
  }
}

const MAC_TRASH_JXA = `ObjC.import('Foundation');
function run(argv) {
  const fm = $.NSFileManager.defaultManager;
  for (const p of argv) {
    // Pass null for out-params (resultingItemURL/error): dereferencing JXA Ref out-params segfaults on macOS.
    const ok = fm.trashItemAtURLResultingItemURLError($.NSURL.fileURLWithPath(p), null, null);
    if (!ok) throw 'Could not move to Trash: ' + p;
  }
  return JSON.stringify(argv.map(() => ''));
}`;

async function osTrash(absPaths, { platform = process.platform, execFn = execFileAsync, home = homedir() } = {}) {
  if (platform === 'darwin') {
    const { stdout } = await execFn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_TRASH_JXA, ...absPaths], {
      timeout: 30000,
    });
    const parsed = JSON.parse(String(stdout).trim() || '[]');
    return absPaths.map((_, i) => parsed[i] || null);
  }
  if (platform === 'linux') {
    const { files, info } = xdgTrash(home);
    mkdirSync(files, { recursive: true, mode: 0o700 });
    mkdirSync(info, { recursive: true, mode: 0o700 });
    return absPaths.map((abs) => {
      const name = freeTrashName(files, basename(abs));
      const stamp = new Date().toISOString().slice(0, 19);
      writeFileSync(join(info, `${name}.trashinfo`), `[Trash Info]\nPath=${encodeURI(abs)}\nDeletionDate=${stamp}\n`, {
        mode: 0o600,
      });
      moveAcrossDevices(abs, join(files, name));
      return join(files, name);
    });
  }
  if (platform === 'win32') {
    const ps =
      'Add-Type -AssemblyName Microsoft.VisualBasic; $raw = [Console]::In.ReadToEnd(); $paths = @($raw | ConvertFrom-Json); foreach ($p in $paths) { if (Test-Path -LiteralPath $p -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, "OnlyErrorDialogs", "SendToRecycleBin") } else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, "OnlyErrorDialogs", "SendToRecycleBin") } }';
    const runner = execFn === execFileAsync ? execWithInput : execFn;
    await runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      input: JSON.stringify(absPaths),
      timeout: 30000,
    });
    return absPaths.map(() => null);
  }
  throw new Error(`Moving to Trash is not supported on ${platform}.`);
}

/** Moves entries to the OS Trash. Returns what is needed to restore them (Undo). */
export async function trashEntries(workspaceRoot, relPaths, { dataDir, platform, execFn, home } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const targets = relPaths.map((raw) => {
    const rel = cleanRel(raw);
    if (!rel) throw new Error('Cannot delete the workspace root.');
    const abs = resolveInsideWorkspaceNoFollow(root, rel);
    assertNotRoot(root, abs);
    return { abs, rel: relOf(root, abs), isDir: lstatSync(abs).isDirectory() };
  });
  // Skip children whose ancestor is also being trashed
  const unique = targets.filter((t) => !targets.some((o) => o !== t && t.abs.startsWith(o.abs + sep)));
  pruneUndoBackups(dataDir);
  const backups = unique.map((t) => backupForUndo(t.abs, dataDir));
  let trashPaths;
  try {
    trashPaths = await osTrash(
      unique.map((t) => t.abs),
      { platform, execFn, home },
    );
  } catch (err) {
    for (const id of backups) if (id) rmSync(join(undoDir(dataDir), id), { recursive: true, force: true });
    const stderr = String(err?.stderr || '').trim();
    const msg = stderr
      ? stderr.split('\n').pop()
      : err?.signal
        ? `Move to Trash failed (${err.signal}).`
        : String(err?.message || err).trim().split('\n')[0];
    throw new Error(msg || 'Move to Trash failed.');
  }
  return {
    workspace: root,
    trashed: unique.map((t, i) => ({
      relPath: t.rel,
      name: basename(t.abs),
      isDir: t.isDir,
      trashPath: trashPaths[i] || null,
      backupId: backups[i] || null,
    })),
  };
}

/** Restores entries previously returned by trashEntries (from the Trash, or the undo backup). */
export function restoreEntries(workspaceRoot, items, { dataDir, home = homedir() } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const trashRoots = [join(home, '.Trash'), xdgTrash(home).files]
    .filter((p) => existsSync(p))
    .map((p) => {
      try {
        return realpathSync(p);
      } catch {
        return p;
      }
    });
  const restored = [];
  for (const it of items) {
    const rel = cleanRel(it?.relPath);
    if (!rel) throw new Error('Invalid restore item.');
    const dst = resolveInsideWorkspace(root, rel, { allowMissing: true });
    if (existsSync(dst)) throw new Error(`Cannot restore ${rel}: a file or folder with that name already exists.`);

    const ensureParent = () => {
      mkdirSync(dirname(dst), { recursive: true });
      resolveInsideWorkspace(root, dirname(rel) === '.' ? '' : dirname(rel));
    };

    let done = false;
    const trashPath = it?.trashPath ? resolve(String(it.trashPath)) : '';
    const trashBase = trashPath ? basename(trashPath) : '';
    const trashParentReal = trashPath
      ? (() => {
          try {
            return realpathSync(dirname(trashPath));
          } catch {
            return dirname(trashPath);
          }
        })()
      : '';
    if (trashPath && trashBase && trashBase !== '.' && trashBase !== '..' && trashRoots.includes(trashParentReal)) {
      const realTrashItem = join(trashParentReal, trashBase);
      try {
        lstatSync(realTrashItem);
        ensureParent();
        moveAcrossDevices(realTrashItem, dst);
        rmSync(join(xdgTrash(home).info, `${trashBase}.trashinfo`), { force: true });
        done = true;
      } catch {
        // macOS denies access to ~/.Trash for most apps; fall back to the backup
      }
    }
    const backupId = /^[0-9a-f-]{36}$/i.test(String(it?.backupId || '')) ? it.backupId : null;
    if (!done && backupId) {
      const src = join(undoDir(dataDir), backupId, basename(rel));
      let hasBackup = false;
      try {
        lstatSync(src);
        hasBackup = true;
      } catch {
        hasBackup = false;
      }
      if (hasBackup) {
        ensureParent();
        cpSync(src, dst, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, mode: 2 });
        done = true;
      }
    }
    if (!done) throw new Error(`Cannot undo delete of ${rel}: restore it from the Trash (Put Back).`);
    if (backupId) rmSync(join(undoDir(dataDir), backupId), { recursive: true, force: true });
    restored.push({ relPath: relOf(root, dst) });
  }
  return { workspace: root, restored };
}

/** Permanently deletes entries (Shift+Delete). */
export function deleteEntriesPermanently(workspaceRoot, relPaths) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const deleted = [];
  for (const raw of relPaths) {
    const rel = cleanRel(raw);
    if (!rel) throw new Error('Cannot delete the workspace root.');
    const abs = resolveInsideWorkspaceNoFollow(root, rel);
    assertNotRoot(root, abs);
    rmSync(abs, { recursive: true, force: true });
    deleted.push({ relPath: relOf(root, abs) });
  }
  return { workspace: root, deleted };
}

// Like resolveInsideWorkspace, but a symlink itself (not its target) is the thing being trashed.
export function resolveInsideWorkspaceNoFollow(root, rel) {
  const base = basename(rel);
  if (!base || base === '.' || base === '..') {
    throw new Error('Path escapes workspace root.');
  }
  const parent = resolveInsideWorkspace(root, dirname(rel) === '.' ? '' : dirname(rel));
  const abs = join(parent, base);
  if (!abs.startsWith(root + sep)) {
    throw new Error('Path escapes workspace root.');
  }
  lstatSync(abs); // throws ENOENT
  return abs;
}

// ---------------------------------------------------------------------------------------------
// Move / copy / import / upload
// ---------------------------------------------------------------------------------------------

function isInside(child, parent) {
  return child === parent || child.startsWith(parent + sep);
}

/** Moves entries (possibly into another workspace root). items: [{ relPath, newRelPath }]. */
export function moveEntries(workspaceRoot, items, { targetWorkspace = null, overwrite = false } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const dstRoot = targetWorkspace ? resolveWorkspaceRoot(targetWorkspace) : root;
  const moved = [];
  for (const it of items) {
    const srcRel = cleanRel(it?.relPath);
    const dstRel = cleanRel(it?.newRelPath);
    if (!srcRel || !dstRel) throw new Error('Source and target paths are required.');
    const src = resolveInsideWorkspaceNoFollow(root, srcRel);
    assertNotRoot(root, src);
    const dst = resolveInsideWorkspace(dstRoot, dstRel, { allowMissing: true });
    assertNotRoot(dstRoot, dst, 'target workspace root');
    if (src === dst) continue;
    if (lstatSync(src).isDirectory() && isInside(dst, src)) {
      throw new Error(`Cannot move "${basename(src)}" into itself.`);
    }
    if (existsSync(dst)) {
      let sameFile = false;
      if (src.toLowerCase() === dst.toLowerCase()) {
        const srcSt = lstatSync(src);
        const dstSt = lstatSync(dst);
        sameFile =
          srcSt.ino && dstSt.ino
            ? srcSt.dev === dstSt.dev && srcSt.ino === dstSt.ino
            : process.platform === 'win32';
      }
      if (!sameFile) {
        if (!overwrite) throw new Error(`A file or folder "${dstRel}" already exists in the destination folder.`);
        rmSync(dst, { recursive: true, force: true });
      }
    }
    mkdirSync(dirname(dst), { recursive: true });
    moveAcrossDevices(src, dst);
    moved.push({ oldRelPath: relOf(root, src), newRelPath: relOf(dstRoot, dst), isDir: lstatSync(dst).isDirectory() });
  }
  return { workspace: root, targetWorkspace: dstRoot, moved };
}

/** Copies entries into targetDirRel (of targetWorkspace), picking "x copy" names on conflict. */
export function copyEntries(workspaceRoot, relPaths, { targetWorkspace = null, targetDirRel = '' } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const dstRoot = targetWorkspace ? resolveWorkspaceRoot(targetWorkspace) : root;
  const dstDir = resolveInsideWorkspace(dstRoot, cleanRel(targetDirRel));
  if (!statSync(dstDir).isDirectory()) throw new Error('Paste target is not a folder.');
  const created = [];
  for (const raw of relPaths) {
    const src = resolveInsideWorkspace(root, cleanRel(raw));
    assertNotRoot(root, src);
    const isDir = statSync(src).isDirectory();
    if (isDir && isInside(dstDir, src)) throw new Error(`Cannot copy "${basename(src)}" into itself.`);
    const name = freeNameIn(dstDir, basename(src), isDir);
    const dst = join(dstDir, name);
    cpSync(src, dst, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true });
    created.push({ relPath: relOf(dstRoot, dst), name, isDir });
  }
  return { workspace: dstRoot, created };
}

/** Copies absolute local paths (e.g. files dropped or pasted from Finder) into the workspace. */
export function importExternalPaths(workspaceRoot, absPaths, { targetDirRel = '' } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const dstDir = resolveInsideWorkspace(root, cleanRel(targetDirRel));
  const created = [];
  for (const raw of absPaths) {
    const src = resolve(String(raw || ''));
    if (!isAbsolute(src) || !existsSync(src)) throw new Error(`Not found: ${raw}`);
    const isDir = statSync(src).isDirectory();
    if (isDir && isInside(dstDir, realpathSync(src))) throw new Error(`Cannot copy "${basename(src)}" into itself.`);
    const name = freeNameIn(dstDir, basename(src), isDir);
    const dst = join(dstDir, name);
    cpSync(src, dst, { recursive: true, preserveTimestamps: true, dereference: false, errorOnExist: true });
    created.push({ relPath: relOf(root, dst), name, isDir });
  }
  return { workspace: root, created };
}

/**
 * Writes one chunk of an uploaded file. The first chunk (append=false) picks a free name and
 * returns the final relPath, which later chunks must use with append=true.
 */
export function writeUploadChunk(workspaceRoot, { relPath, base64 = '', append = false, isDir = false } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const rel = cleanRel(relPath);
  if (!rel) throw new Error('Upload path is required.');
  const buf = Buffer.from(String(base64), 'base64');
  if (buf.length > MAX_UPLOAD_CHUNK_BYTES * 1.05) throw new Error('Upload chunk too large.');
  if (append) {
    const abs = resolveInsideWorkspace(root, rel);
    appendFileSync(abs, buf);
    return { relPath: relOf(root, abs), size: statSync(abs).size };
  }
  const parentRel = dirname(rel) === '.' ? '' : dirname(rel);
  const parentAbs = resolveInsideWorkspace(root, parentRel, { allowMissing: true });
  mkdirSync(parentAbs, { recursive: true });
  resolveInsideWorkspace(root, parentRel);
  const name = freeNameIn(parentAbs, basename(rel), isDir);
  const abs = join(parentAbs, name);
  if (isDir) mkdirSync(abs);
  else writeFileSync(abs, buf, { flag: 'wx' });
  return { relPath: relOf(root, abs), name, size: isDir ? 0 : buf.length };
}

// ---------------------------------------------------------------------------------------------
// Problems (syntax only): esbuild for JS/TS/JSX/CSS, JSON.parse for JSON, <script> of Svelte/Vue
// ---------------------------------------------------------------------------------------------

let esbuildPromise = null;
function loadEsbuild() {
  if (!esbuildPromise) esbuildPromise = import('esbuild').catch(() => null);
  return esbuildPromise;
}

const ESBUILD_LOADERS = {
  '.js': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.css': 'css',
};

function isJsonc(rel) {
  const name = basename(rel).toLowerCase();
  return (
    name.endsWith('.jsonc') ||
    /^(ts|js)config(\..+)?\.json$/.test(name) ||
    name === 'devcontainer.json' ||
    name === '.eslintrc.json' ||
    name === 'settings.json' ||
    name === 'launch.json' ||
    name === 'tasks.json' ||
    name === 'extensions.json' ||
    rel.includes('.vscode/')
  );
}

function stripJsonc(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === '\\') out += text[++i] ?? '';
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i++;
      }
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const chunk = end < 0 ? text.slice(i) : text.slice(i, end + 2);
      out += chunk.replace(/[^\n]/g, ' ');
      i += chunk.length - 1;
    } else {
      out += c;
    }
  }
  return out.replace(/,(\s*[}\]])/g, ' $1');
}

function lineColAt(text, offset) {
  let line = 1;
  let col = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') {
      line++;
      col = 1;
    } else col++;
  }
  return { line, col };
}

export function checkJson(text, rel) {
  if (!text.trim()) return [];
  try {
    JSON.parse(isJsonc(rel) ? stripJsonc(text) : text);
    return [];
  } catch (err) {
    const msg = String(err?.message || err);
    const posMatch = msg.match(/position (\d+)/);
    const lc = msg.match(/line (\d+) column (\d+)/);
    const where = lc ? { line: Number(lc[1]), col: Number(lc[2]) } : posMatch ? lineColAt(text, Number(posMatch[1])) : { line: 1, col: 1 };
    return [{ severity: 'error', message: msg.replace(/^JSON\.parse: /, '').replace(/ in JSON at position \d+.*$/, ''), ...where }];
  }
}

function extractScriptBlocks(text) {
  const blocks = [];
  const rx = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = rx.exec(text))) {
    const attrs = m[1];
    const ts = /lang=["']?ts/i.test(attrs);
    const startOffset = m.index + m[0].indexOf('>') + 1;
    blocks.push({ code: m[2], loader: ts ? 'ts' : 'js', lineOffset: lineColAt(text, startOffset).line - 1 });
  }
  return blocks;
}

async function esbuildErrors(esbuild, code, loader, lineOffset = 0) {
  try {
    await esbuild.transform(code, { loader, logLevel: 'silent', sourcemap: false });
    return [];
  } catch (err) {
    return (err?.errors || []).slice(0, 20).map((e) => ({
      severity: 'error',
      message: e.text,
      line: (e.location?.line || 1) + lineOffset,
      col: (e.location?.column ?? 0) + 1,
    }));
  }
}

const problemCache = new Map(); // abs -> { sig, problems }

/** Syntax-checks the given files. Returns { files: { [relPath]: Problem[] } } (only files with problems). */
export async function checkProblems(workspaceRoot, relPaths) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const esbuild = await loadEsbuild();
  const out = {};
  for (const raw of relPaths.slice(0, MAX_PROBLEM_FILES)) {
    const rel = cleanRel(raw);
    let abs;
    let st;
    try {
      abs = resolveInsideWorkspace(root, rel);
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > MAX_PROBLEM_FILE_BYTES) continue;
    const ext = extname(rel).toLowerCase();
    const supported = ext === '.json' || ext === '.jsonc' || ext === '.svelte' || ext === '.vue' || ESBUILD_LOADERS[ext];
    if (!supported) continue;
    const sig = `${st.mtimeMs}:${st.size}`;
    const cached = problemCache.get(abs);
    let problems;
    if (cached && cached.sig === sig) {
      problems = cached.problems;
    } else {
      const text = readFileSync(abs, 'utf-8');
      if (ext === '.json' || ext === '.jsonc') {
        problems = checkJson(text, rel);
      } else if (!esbuild) {
        problems = [];
      } else if (ext === '.svelte' || ext === '.vue') {
        problems = [];
        for (const b of extractScriptBlocks(text)) {
          problems.push(...(await esbuildErrors(esbuild, b.code, b.loader, b.lineOffset)));
        }
      } else {
        problems = await esbuildErrors(esbuild, text, ESBUILD_LOADERS[ext]);
      }
      problemCache.set(abs, { sig, problems });
      if (problemCache.size > 2000) problemCache.delete(problemCache.keys().next().value);
    }
    if (problems.length) out[relOf(root, abs)] = problems;
  }
  return { workspace: root, files: out, checked: Math.min(relPaths.length, MAX_PROBLEM_FILES) };
}

// ---------------------------------------------------------------------------------------------
// Timeline (git history of one file) and Compare
// ---------------------------------------------------------------------------------------------

async function git(root, args, { timeout = 8000, maxBuffer = 4 * 1024 * 1024, okCodes = [] } = {}) {
  try {
    return await execFileAsync('git', ['-c', 'core.quotePath=false', '-C', root, ...args], { timeout, maxBuffer });
  } catch (err) {
    if (okCodes.includes(err?.code)) return { stdout: err.stdout || '', stderr: err.stderr || '' };
    const msg = String(err?.stderr || err?.message || err).trim().split('\n').pop();
    throw new Error(msg || 'git failed');
  }
}

/** Commits that touched relPath (following renames). */
export async function fileTimeline(workspaceRoot, relPath, { limit = 50 } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const abs = resolveInsideWorkspace(root, cleanRel(relPath), { allowMissing: true });
  const dir = existsSync(abs) && statSync(abs).isDirectory() ? abs : dirname(abs);
  let top;
  try {
    top = (await git(dir, ['rev-parse', '--show-toplevel'])).stdout.trim();
  } catch {
    return { workspace: root, relPath: cleanRel(relPath), isRepo: false, entries: [] };
  }
  const repoRel = toPosix(relative(realpathSync(top), abs));
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const { stdout } = await git(top, [
    'log',
    '--follow',
    `-n${safeLimit}`,
    '--format=%x1e%H%x1f%h%x1f%an%x1f%at%x1f%s',
    '--name-only',
    '--',
    repoRel,
  ]);
  const entries = [];
  for (const block of stdout.split('\x1e')) {
    if (!block.trim()) continue;
    const [head, ...rest] = block.split('\n');
    const [hash, shortHash, author, at, subject] = head.split('\x1f');
    const pathAtCommit = rest.map((s) => s.trim()).filter(Boolean)[0] || repoRel;
    entries.push({ hash, shortHash, author, timestamp: Number(at) * 1000, subject, path: pathAtCommit });
  }
  return { workspace: root, relPath: cleanRel(relPath), isRepo: true, repoRoot: top, entries };
}

/** Diff of one file in one commit (against its first parent). */
export async function commitFileDiff(repoRoot, hash, repoRelPath) {
  if (!/^[0-9a-f]{4,40}$/i.test(String(hash || ''))) throw new Error('Invalid commit hash.');
  const root = realpathSync(repoRoot);
  const { stdout } = await git(root, ['show', '--no-color', '--format=commit %H%nAuthor: %an <%ae>%nDate:   %ad%n%n    %s%n', '--patch', hash, '--', cleanRel(repoRelPath)], {
    maxBuffer: 4 * 1024 * 1024,
  });
  const max = 256 * 1024;
  return { diff: stdout.length > max ? stdout.slice(0, max) : stdout || '(No changes to this file in this commit)', truncated: stdout.length > max };
}

const MAX_COMPARE_SIDE_BYTES = 2 * 1024 * 1024;

function materializeSideData(side, materialized) {
  if (side && typeof side.content === 'string') {
    if (Buffer.byteLength(side.content, 'utf8') > MAX_COMPARE_SIDE_BYTES) {
      return { exists: true, tooLarge: true, text: '' };
    }
    return { exists: true, text: side.content };
  }
  return readSideFile(materialized.path, materialized.label);
}

/**
 * Unified diff + Monaco side-by-side payload between two sides. Each side is
 * { workspace, relPath } (file on disk) or { content, label } (e.g. an unsaved editor buffer).
 */
export async function compareSides(left, right) {
  const tmp = mkdtempSync(join(tmpdir(), 'sidekick-cmp-'));
  try {
    const materialize = (side, tag) => {
      if (side && typeof side.content === 'string') {
        const p = join(tmp, `${tag}-${basename(side.label || 'untitled')}`);
        writeFileSync(p, side.content);
        return { path: p, label: side.label || 'untitled', rel: cleanRel(side.relPath || '') || side.label || 'untitled' };
      }
      const root = resolveWorkspaceRoot(side?.workspace || '');
      const rel = cleanRel(side?.relPath);
      const abs = resolveInsideWorkspace(root, rel);
      if (!statSync(abs).isFile()) throw new Error('Compare works on files only.');
      return { path: abs, label: relOf(root, abs), rel };
    };
    const a = materialize(left, 'a');
    const b = materialize(right, 'b');
    const leftSide = materializeSideData(left, a);
    const rightSide = materializeSideData(right, b);
    const { stdout } = await git(tmp, ['diff', '--no-index', '--no-color', '--unified=3', '--', a.path, b.path], {
      okCodes: [1],
      maxBuffer: 8 * 1024 * 1024,
    });
    const rewritten = stdout
      .split('\n')
      .map((line) => {
        if (line.startsWith('diff --git ')) return `diff --git a/${a.label} b/${b.label}`;
        if (line.startsWith('--- ')) return `--- a/${a.label}`;
        if (line.startsWith('+++ ')) return `+++ b/${b.label}`;
        return line;
      })
      .join('\n');
    return {
      leftLabel: a.label,
      rightLabel: b.label,
      identical: !stdout.trim(),
      diff: stdout.trim() ? rewritten : `Files are identical: ${a.label} ↔ ${b.label}`,
      sides: {
        relPath: b.rel || a.rel,
        leftRelPath: a.rel,
        mode: 'compare',
        left: leftSide,
        right: rightSide,
        leftLabel: a.label,
        rightLabel: b.label,
      },
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
