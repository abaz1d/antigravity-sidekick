import { execFile } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { fileLimits } from './file_limits.mjs';
import { resolveInsideWorkspaceNoFollow } from './file_ops.mjs';
import { isBinaryBuffer, realPath as realpathSync } from './shared.mjs';
import { detectLanguage, resolveInsideWorkspace, resolveWorkspaceRoot } from './workspace.mjs';

const execFileAsync = promisify(execFile);
export const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

export const MEDIA_MIME_BY_EXT = {
  '.mp3': { kind: 'audio', mime: 'audio/mpeg' },
  '.wav': { kind: 'audio', mime: 'audio/wav' },
  '.m4a': { kind: 'audio', mime: 'audio/mp4' },
  '.ogg': { kind: 'audio', mime: 'audio/ogg' },
  '.aac': { kind: 'audio', mime: 'audio/aac' },
  '.flac': { kind: 'audio', mime: 'audio/flac' },
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.webm': { kind: 'video', mime: 'video/webm' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.m4v': { kind: 'video', mime: 'video/mp4' },
  '.pdf': { kind: 'pdf', mime: 'application/pdf' },
};

function normalizeRel(root, absTarget) {
  return relative(root, absTarget).split(sep).join('/');
}

/**
 * Reads a file for viewing/editing with mtimeMs metadata and a generous 2 MiB editable cap.
 */
export function readWorkspaceFile(workspaceRoot, relPath, { maxBytes = 2 * 1024 * 1024 } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const target = resolveInsideWorkspace(root, relPath);
  const st = statSync(target);
  if (st.isDirectory()) {
    throw new Error('Cannot read a directory as a file.');
  }

  const normalizedRel = normalizeRel(root, target);
  const fileUri = pathToFileURL(target).href;
  const name = basename(target);
  const ext = extname(name).toLowerCase();
  const mediaInfo = MEDIA_MIME_BY_EXT[ext] || null;
  if (mediaInfo) {
    return {
      workspace: root,
      relPath: normalizedRel,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      binary: true,
      truncated: false,
      readOnly: true,
      lineCount: 0,
      language: mediaInfo.kind,
      mimeType: mediaInfo.mime,
      imageDataUrl: null,
      imageTooLarge: false,
      content: '',
      fileUri,
    };
  }

  const readLimit = Math.max(1024, Math.min(maxBytes, 4 * 1024 * 1024));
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

  const imageMime = IMAGE_MIME_BY_EXT[ext] || null;

  if (imageMime || isBinaryBuffer(buf.subarray(0, bytesRead))) {
    let imageDataUrl = null;
    let imageTooLarge = false;
    if (imageMime) {
      // Settings → Files & Preview; never above what was actually read into the buffer
      if (st.size <= Math.min(fileLimits.get().imagePreviewBytes, readLimit)) {
        imageDataUrl = `data:${imageMime};base64,${buf.subarray(0, bytesRead).toString('base64')}`;
      } else {
        imageTooLarge = true;
      }
    }
    return {
      workspace: root,
      relPath: normalizedRel,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      binary: true,
      truncated: false,
      readOnly: true,
      lineCount: 0,
      language: imageMime ? 'image' : 'binary',
      mimeType: imageMime,
      imageDataUrl,
      imageTooLarge,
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
    mtimeMs: st.mtimeMs,
    binary: false,
    truncated,
    readOnly: truncated,
    lineCount,
    language: detectLanguage(name),
    content,
    fileUri,
  };
}

/**
 * Writes content to a file inside the workspace with optional mtimeMs conflict protection.
 */
export function writeWorkspaceFile(
  workspaceRoot,
  { relPath, content = '', expectedMtimeMs = null, force = false, createDirs = false } = {},
) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  if (!relPath || typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('File relative path is required.');
  }
  const target = resolveInsideWorkspace(root, relPath, { allowMissing: true });
  if (target === root) {
    throw new Error('Cannot overwrite workspace root.');
  }

  const exists = existsSync(target);
  let existingMode = 0o644;

  if (exists) {
    const currentSt = statSync(target);
    if (currentSt.isDirectory()) {
      throw new Error(`Cannot overwrite directory: ${relPath}`);
    }
    existingMode = currentSt.mode;

    if (
      !force &&
      typeof expectedMtimeMs === 'number' &&
      expectedMtimeMs > 0 &&
      Math.abs(currentSt.mtimeMs - expectedMtimeMs) > 50
    ) {
      const diskContent = readFileSync(target, 'utf-8');
      if (diskContent !== content) {
        return {
          ok: false,
          conflict: true,
          workspace: root,
          relPath: normalizeRel(root, target),
          name: basename(target),
          diskMtimeMs: currentSt.mtimeMs,
          diskSize: currentSt.size,
          message: 'File was modified on disk after it was opened in Sidekick.',
        };
      }
    }
  } else {
    const parentDir = dirname(target);
    if (!existsSync(parentDir)) {
      if (!createDirs) {
        throw new Error(`Parent directory does not exist: ${dirname(relPath)}`);
      }
      mkdirSync(parentDir, { recursive: true });
    }
    resolveInsideWorkspace(root, relative(root, parentDir));
  }

  const text = String(content ?? '');
  const tmpFile = join(
    dirname(target),
    `.sidekick-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.tmp`,
  );

  try {
    writeFileSync(tmpFile, text, { encoding: 'utf-8', mode: existingMode });
    renameSync(tmpFile, target);
  } catch {
    try {
      if (existsSync(tmpFile)) unlinkSync(tmpFile);
    } catch {}
    writeFileSync(target, text, 'utf-8');
  }

  const realTarget = resolveInsideWorkspace(root, relPath);
  const st = statSync(realTarget);
  const normalizedRel = normalizeRel(root, realTarget);
  const name = basename(realTarget);

  return {
    ok: true,
    conflict: false,
    workspace: root,
    relPath: normalizedRel,
    name,
    size: st.size,
    mtimeMs: st.mtimeMs,
    lineCount: text.length === 0 ? 0 : text.split(/\r?\n/).length,
    language: detectLanguage(name),
    fileUri: pathToFileURL(realTarget).href,
  };
}

/**
 * Creates a new file or folder inside the workspace.
 */
export function createWorkspaceEntry(
  workspaceRoot,
  { relPath, kind = 'file', content = '' } = {},
) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const cleaned = typeof relPath === 'string' ? relPath.trim().replace(/^[/\\]+|[/\\]+$/g, '') : '';
  if (!cleaned) {
    throw new Error('Name or relative path is required.');
  }

  const target = resolveInsideWorkspace(root, cleaned, { allowMissing: true });
  if (target === root) {
    throw new Error('Invalid entry path.');
  }
  if (existsSync(target)) {
    throw new Error(`Already exists: ${cleaned}`);
  }

  const parentDir = dirname(target);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }
  resolveInsideWorkspace(root, relative(root, parentDir));

  if (kind === 'dir') {
    mkdirSync(target, { recursive: true });
    const realDir = resolveInsideWorkspace(root, cleaned);
    return {
      ok: true,
      kind: 'dir',
      workspace: root,
      relPath: normalizeRel(root, realDir),
      name: basename(realDir),
    };
  }

  writeFileSync(target, String(content ?? ''), 'utf-8');
  const realFile = resolveInsideWorkspace(root, cleaned);
  const st = statSync(realFile);
  return {
    ok: true,
    kind: 'file',
    workspace: root,
    relPath: normalizeRel(root, realFile),
    name: basename(realFile),
    size: st.size,
    mtimeMs: st.mtimeMs,
    fileUri: pathToFileURL(realFile).href,
  };
}

/**
 * Renames or moves a file or directory inside the workspace.
 */
export function renameWorkspaceEntry(workspaceRoot, { oldRelPath, newRelPath } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const oldClean = typeof oldRelPath === 'string' ? oldRelPath.trim().replace(/^[/\\]+|[/\\]+$/g, '') : '';
  const newClean = typeof newRelPath === 'string' ? newRelPath.trim().replace(/^[/\\]+|[/\\]+$/g, '') : '';
  if (!oldClean || !newClean) {
    throw new Error('Both current and new relative paths are required.');
  }

  const oldTarget = resolveInsideWorkspaceNoFollow(root, oldClean);
  if (oldTarget === root) {
    throw new Error('Cannot rename the workspace root folder.');
  }

  const newTarget = resolveInsideWorkspace(root, newClean, { allowMissing: true });
  if (newTarget === root) {
    throw new Error('Invalid target path.');
  }
  if (lstatSync(oldTarget).isDirectory() && (newTarget === oldTarget || newTarget.startsWith(oldTarget + sep))) {
    throw new Error('Cannot move a folder into itself.');
  }

  if (existsSync(newTarget)) {
    const sameInode = realpathSync(newTarget) === (lstatSync(oldTarget).isSymbolicLink() ? oldTarget : realpathSync(oldTarget));
    if (!sameInode) {
      throw new Error(`Target already exists: ${newClean}`);
    }
  }

  const newParent = dirname(newTarget);
  if (!existsSync(newParent)) {
    mkdirSync(newParent, { recursive: true });
  }
  resolveInsideWorkspace(root, relative(root, newParent));

  renameSync(oldTarget, newTarget);
  const st = lstatSync(newTarget);

  return {
    ok: true,
    workspace: root,
    oldRelPath: oldClean.split('\\').join('/'),
    newRelPath: normalizeRel(root, newTarget),
    name: basename(newTarget),
    isDir: st.isDirectory(),
    mtimeMs: st.mtimeMs,
  };
}

/**
 * Deletes a file or directory inside the workspace (never the workspace root).
 */
export function deleteWorkspaceEntry(workspaceRoot, { relPath } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const cleaned = typeof relPath === 'string' ? relPath.trim().replace(/^[/\\]+|[/\\]+$/g, '') : '';
  if (!cleaned || cleaned === '.') {
    throw new Error('Cannot delete workspace root.');
  }

  const target = resolveInsideWorkspaceNoFollow(root, cleaned);
  if (target === root) {
    throw new Error('Cannot delete workspace root.');
  }

  const st = lstatSync(target);
  const isDir = st.isDirectory();
  const normalizedRel = normalizeRel(root, target);
  rmSync(target, { recursive: true, force: false });

  return {
    ok: true,
    workspace: root,
    relPath: normalizedRel,
    name: basename(target),
    isDir,
  };
}

/**
 * Duplicates a file inside the workspace, automatically picking a non-colliding copy filename.
 */
export function duplicateWorkspaceFile(workspaceRoot, { relPath, targetRelPath = null } = {}) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const src = resolveInsideWorkspace(root, relPath);
  const st = statSync(src);
  if (st.isDirectory()) {
    throw new Error('Cannot duplicate a directory.');
  }

  const srcRel = normalizeRel(root, src);
  let dstRel = targetRelPath ? targetRelPath.trim().replace(/^[/\\]+/, '') : '';
  if (!dstRel) {
    const dir = dirname(srcRel);
    const ext = extname(srcRel);
    const stem = basename(srcRel, ext);
    let idx = 1;
    while (idx < 1000) {
      const suffix = idx === 1 ? ' copy' : ` copy ${idx}`;
      const candidateName = `${stem}${suffix}${ext}`;
      const candidateRel = dir === '.' ? candidateName : `${dir}/${candidateName}`;
      const candidateAbs = resolveInsideWorkspace(root, candidateRel, { allowMissing: true });
      if (!existsSync(candidateAbs)) {
        dstRel = candidateRel;
        break;
      }
      idx++;
    }
  }

  const dstAbs = resolveInsideWorkspace(root, dstRel, { allowMissing: true });
  if (existsSync(dstAbs)) {
    throw new Error(`Target already exists: ${dstRel}`);
  }
  copyFileSync(src, dstAbs);
  const realDst = resolveInsideWorkspace(root, dstRel);
  const dstSt = statSync(realDst);

  return {
    ok: true,
    workspace: root,
    relPath: normalizeRel(root, realDst),
    name: basename(realDst),
    size: dstSt.size,
    mtimeMs: dstSt.mtimeMs,
  };
}

/**
 * Formats a Unix epoch timestamp (seconds) into GitLens-style relative time ("2 weeks ago", "3 days ago").
 */
export function formatRelativeBlameTime(unixSeconds, nowMs = Date.now()) {
  if (!unixSeconds || unixSeconds <= 0) return 'just now';
  const diffSec = Math.max(0, Math.floor((nowMs - unixSeconds * 1000) / 1000));
  if (diffSec < 60) return 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  const weeks = Math.floor(days / 7);
  if (days < 30) return `${weeks} week${weeks === 1 ? '' : 's'} ago`;
  const months = Math.floor(days / 30);
  if (days < 365) return `${months} month${months === 1 ? '' : 's'} ago`;
  const years = Math.floor(days / 365);
  return `${years} year${years === 1 ? '' : 's'} ago`;
}

/**
 * Formats a single line's blame metadata into the exact GitLens inline string:
 * "You, 2 weeks ago • refactor: improve SelectField component positio..."
 */
export function formatGitLensInlineText(entry, { maxSummaryLen = 50, nowMs = Date.now() } = {}) {
  if (!entry || entry.uncommitted) {
    return 'You, Uncommitted changes';
  }
  const who = entry.isYou ? 'You' : entry.author || 'Unknown';
  const when = entry.relativeTime || formatRelativeBlameTime(entry.authorTime, nowMs);
  const rawSummary = String(entry.summary || '').trim();
  if (!rawSummary) return `${who}, ${when}`;
  const summary =
    rawSummary.length > maxSummaryLen
      ? `${rawSummary.slice(0, maxSummaryLen - 3)}...`
      : rawSummary;
  return `${who}, ${when} • ${summary}`;
}

/**
 * Parses `git blame --porcelain` output into compact per-line blame objects.
 */
export function parseGitBlamePorcelain(
  stdout,
  { currentUserName = '', currentUserEmail = '', nowMs = Date.now() } = {},
) {
  const commits = new Map();
  const lines = {};
  const rawLines = String(stdout || '').split(/\r?\n/);
  const normUser = currentUserName.trim().toLowerCase();
  const normMail = currentUserEmail.trim().toLowerCase().replace(/^<|>$/g, '');

  let currentHash = null;
  let currentFinalLine = null;

  for (let i = 0; i < rawLines.length; i++) {
    const row = rawLines[i];
    if (!row) continue;

    const headerMatch = row.match(/^([0-9a-f]{40})\s+(\d+)\s+(\d+)(?:\s+\d+)?$/);
    if (headerMatch) {
      currentHash = headerMatch[1];
      currentFinalLine = Number(headerMatch[3]);
      if (!commits.has(currentHash)) {
        commits.set(currentHash, {
          hash: currentHash,
          shortHash: currentHash.slice(0, 7),
          uncommitted: /^0+$/.test(currentHash),
          author: '',
          authorMail: '',
          authorTime: 0,
          summary: '',
        });
      }
      continue;
    }

    if (!currentHash) continue;

    if (row.startsWith('\t')) {
      const meta = commits.get(currentHash);
      if (meta && currentFinalLine) {
        const cleanMail = meta.authorMail.replace(/^<|>$/g, '').toLowerCase();
        const isUncommitted =
          meta.uncommitted || meta.author === 'Not Committed Yet' || cleanMail === 'not.committed.yet';
        const isYou =
          isUncommitted ||
          (Boolean(normMail) && cleanMail === normMail) ||
          (Boolean(normUser) && meta.author.trim().toLowerCase() === normUser);
        const entry = {
          hash: isUncommitted ? null : meta.shortHash,
          uncommitted: isUncommitted,
          author: isYou ? 'You' : meta.author || 'Unknown',
          rawAuthor: meta.author || 'Unknown',
          authorTime: meta.authorTime,
          relativeTime: isUncommitted ? '' : formatRelativeBlameTime(meta.authorTime, nowMs),
          summary: isUncommitted ? 'Uncommitted changes' : meta.summary,
          isYou,
        };
        entry.inlineText = formatGitLensInlineText(entry, { nowMs });
        lines[currentFinalLine] = entry;
      }
      currentHash = null;
      currentFinalLine = null;
      continue;
    }

    const meta = commits.get(currentHash);
    if (!meta) continue;
    if (row.startsWith('author ')) {
      meta.author = row.slice('author '.length).trim();
    } else if (row.startsWith('author-mail ')) {
      meta.authorMail = row.slice('author-mail '.length).trim();
    } else if (row.startsWith('author-time ')) {
      meta.authorTime = Number(row.slice('author-time '.length).trim()) || 0;
    } else if (row.startsWith('summary ')) {
      meta.summary = row.slice('summary '.length).trim();
    }
  }

  return lines;
}

const gitUserIdentityCache = new Map();

async function getGitUserIdentity(root) {
  if (gitUserIdentityCache.has(root)) return gitUserIdentityCache.get(root);
  let name = '';
  let email = '';
  try {
    const { stdout: nOut } = await execFileAsync('git', ['-C', root, 'config', 'user.name'], {
      timeout: 2000,
    });
    name = nOut.trim();
  } catch {}
  try {
    const { stdout: eOut } = await execFileAsync('git', ['-C', root, 'config', 'user.email'], {
      timeout: 2000,
    });
    email = eOut.trim();
  } catch {}
  const identity = { name, email };
  if (name || email) {
    if (gitUserIdentityCache.size >= 50) {
      const oldest = gitUserIdentityCache.keys().next().value;
      if (oldest) gitUserIdentityCache.delete(oldest);
    }
    gitUserIdentityCache.set(root, identity);
  }
  return identity;
}

/**
 * Runs `git blame --porcelain` on a workspace file and returns per-line GitLens blame info.
 */
export async function getGitFileBlame(workspaceRoot, relPath) {
  const root = resolveWorkspaceRoot(workspaceRoot);
  const target = resolveInsideWorkspace(root, relPath);
  const normalizedRel = normalizeRel(root, target);
  const fileDir = existsSync(target) && statSync(target).isDirectory() ? target : dirname(target);

  let repoRoot = '';
  try {
    const { stdout: topOut } = await execFileAsync(
      'git',
      ['-C', fileDir, 'rev-parse', '--show-toplevel'],
      { maxBuffer: 64 * 1024, timeout: 3000 },
    );
    repoRoot = realpathSync(topOut.trim());
  } catch {
    return {
      workspace: root,
      relPath: normalizedRel,
      isRepo: false,
      tracked: false,
      lines: {},
    };
  }

  const repoRel = normalizeRel(repoRoot, target);
  try {
    const [identity, blameRes] = await Promise.all([
      getGitUserIdentity(repoRoot),
      execFileAsync(
        'git',
        ['-c', 'core.quotePath=false', '-C', repoRoot, 'blame', '--porcelain', '--', repoRel],
        { maxBuffer: 4 * 1024 * 1024, timeout: 6000 },
      ),
    ]);

    const lines = parseGitBlamePorcelain(blameRes.stdout, {
      currentUserName: identity.name,
      currentUserEmail: identity.email,
    });

    return {
      workspace: root,
      relPath: normalizedRel,
      repoRoot,
      repoRelPath: repoRel,
      isRepo: true,
      tracked: true,
      lines,
    };
  } catch {
    return {
      workspace: root,
      relPath: normalizedRel,
      repoRoot,
      repoRelPath: repoRel,
      isRepo: true,
      tracked: false,
      lines: {},
    };
  }
}
