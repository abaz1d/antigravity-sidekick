import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGitError } from './shared.mjs';

const MAX_HUNKS_PER_FILE = 60;

/** git with optional env (GIT_INDEX_FILE) and stdin. Resolves { stdout, stderr, code }; rejects on failure unless allowFail. */
export function gitRun(root, args, { env = null, input = null, allowFail = false, timeout = 30000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['-c', 'core.quotePath=false', '-C', root, ...args], {
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !allowFail) {
        const err = buildGitError({ stdout, stderr, args, fallback: `git ${args[0]} failed`, takeLast: true });
        err.code = code;
        reject(err);
      } else resolvePromise({ stdout, stderr, code });
    });
    child.stdin.on('error', () => {});
    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

function hunkId(index, text) {
  return `${index}:${createHash('sha1').update(text).digest('hex').slice(0, 10)}`;
}

/**
 * Splits one file's unified diff into its header and hunks. Returns null for diffs that cannot be
 * split by hunk (binary, new, deleted, renamed or mode-only changes).
 */
export function parseFileHunks(fileDiff) {
  const text = String(fileDiff || '');
  if (!text.startsWith('diff --git ')) return null;
  if (/^(new file mode|deleted file mode|rename from|copy from|Binary files|GIT binary patch)/m.test(text)) return null;
  const firstHunk = text.search(/^@@ /m);
  if (firstHunk < 0) return null;
  const header = text.slice(0, firstHunk);
  const parts = text.slice(firstHunk).split(/(?=^@@ )/m);
  const hunks = parts.map((part, i) => {
    const body = part.endsWith('\n') ? part : `${part}\n`;
    const lines = body.split('\n');
    const changed = lines.slice(1).filter((l) => l.startsWith('+') || l.startsWith('-'));
    return {
      id: hunkId(i, body),
      header: lines[0],
      text: body,
      add: changed.filter((l) => l.startsWith('+')).length,
      del: changed.filter((l) => l.startsWith('-')).length,
      preview: changed.slice(0, 3).map((l) => l.slice(0, 120)),
    };
  });
  return { header, hunks };
}

function splitByFile(patchText) {
  const out = new Map();
  for (const sec of String(patchText || '').split(/(?=^diff --git )/m)) {
    if (!sec.startsWith('diff --git ')) continue;
    const m = sec.match(/^\+\+\+ b\/(.+)$/m) || sec.match(/^diff --git a\/.+ b\/(.+)$/m);
    if (m) out.set(m[1].trim(), sec);
  }
  return out;
}

/** Hunks per file. Staged files use the staged diff, others the working-tree diff. */
export async function collectFileHunks(root, { stagedPaths = [], unstagedPaths = [] } = {}) {
  const result = new Map();
  const load = async (paths, cached) => {
    if (!paths.length) return;
    const args = ['diff', ...(cached ? ['--cached'] : []), '--no-color', '--no-ext-diff', '--no-renames', '-U3', '--', ...paths];
    const { stdout } = await gitRun(root, args, { timeout: 15000 });
    for (const [rel, sec] of splitByFile(stdout)) {
      const parsed = parseFileHunks(sec);
      if (parsed && parsed.hunks.length <= MAX_HUNKS_PER_FILE) result.set(rel, { ...parsed, source: cached ? 'index' : 'worktree' });
    }
  };
  await load(stagedPaths, true);
  await load(
    unstagedPaths.filter((p) => !stagedPaths.includes(p)),
    false,
  );
  return result;
}

/**
 * Commits groups one after another through a temporary index, so each commit contains exactly:
 *  - staged files: their staged content (unstaged edits to the same file stay uncommitted)
 *  - other files: their working-tree content
 *  - selected hunks: only those hunks
 * Files staged but not in any group stay staged and are never swept in. Git hooks still run.
 *
 * groups: [{ message, relPaths: [...], hunks: [{ relPath, ids: [...] }] }]
 * status: getGitStatus() result. hunkMap: collectFileHunks() result taken when the plan was shown.
 */
export async function commitGroupsViaTempIndex(root, status, normalizedGroups, hunkMap) {
  const stagedSet = new Set(status.staged.map((f) => f.relPath));
  const origByPath = new Map();
  for (const f of [...status.staged, ...status.unstaged]) if (f.origPath) origByPath.set(f.relPath, f.origPath);
  const indexSourced = new Set(stagedSet);
  for (const rel of stagedSet) if (origByPath.has(rel)) indexSourced.add(origByPath.get(rel));

  const tmp = mkdtempSync(join(tmpdir(), 'sidekick-split-'));
  const env = { GIT_INDEX_FILE: join(tmp, 'index') };
  const committed = [];
  let hasHead = Boolean(status.hasCommits);
  try {
    for (const g of normalizedGroups) {
      try {
        rmSync(env.GIT_INDEX_FILE, { force: true });
        await gitRun(root, hasHead ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], { env });

        const paths = [];
        for (const rel of g.relPaths) {
          paths.push(rel);
          const orig = origByPath.get(rel);
          if (orig && !paths.includes(orig)) paths.push(orig);
        }
        const fromIndex = paths.filter((p) => indexSourced.has(p));
        const fromWorktree = paths.filter((p) => !indexSourced.has(p));

        if (fromWorktree.length) await gitRun(root, ['add', '-A', '--', ...fromWorktree], { env });
        if (fromIndex.length) {
          // Copy the exact staged entries from the real index; paths missing there are deletions
          const { stdout } = await gitRun(root, ['ls-files', '-s', '-z', '--', ...fromIndex]);
          const entries = stdout.split('\0').filter(Boolean);
          const present = new Set(entries.map((e) => e.slice(e.indexOf('\t') + 1)));
          if (entries.length) await gitRun(root, ['update-index', '-z', '--index-info'], { env, input: `${entries.join('\0')}\0` });
          const removed = fromIndex.filter((p) => !present.has(p));
          if (removed.length) await gitRun(root, ['update-index', '--force-remove', '--', ...removed], { env });
        }

        for (const h of g.hunks) {
          const file = hunkMap.get(h.relPath);
          const chosen = file.hunks.filter((hk) => h.ids.includes(hk.id));
          const patch = file.header + chosen.map((hk) => hk.text).join('');
          const res = await gitRun(root, ['apply', '--cached', '--recount', '--whitespace=nowarn', '-'], {
            env,
            input: patch,
            allowFail: true,
          });
          if (res.code !== 0) {
            throw new Error(
              `The selected hunks of ${h.relPath} no longer apply cleanly; they depend on hunks in another group. Put them in the same group.`,
            );
          }
        }

        const diff = await gitRun(root, ['diff', '--cached', '--quiet'], { env, allowFail: true });
        if (diff.code === 0) throw new Error('This group has nothing left to commit.');

        await gitRun(root, ['commit', '-m', g.message], { env, timeout: 120000 });
        hasHead = true;

        // Working-tree files are now committed: point the real index at the new HEAD for them.
        // Staged files already match what was committed (or keep their remaining staged hunks).
        const syncPaths = [...fromWorktree, ...g.hunks.map((h) => h.relPath).filter((p) => !indexSourced.has(p))];
        if (syncPaths.length) await gitRun(root, ['reset', '-q', 'HEAD', '--', ...syncPaths], { allowFail: true });

        const { stdout: oneline } = await gitRun(root, ['log', '-1', '--format=%h %s']);
        committed.push({
          subject: g.message.split(/\r?\n/)[0],
          summary: oneline.trim(),
          fileCount: g.relPaths.length + g.hunks.length,
        });
      } catch (err) {
        const doneNote = committed.length > 0 ? ` (${committed.length}/${normalizedGroups.length} committed before this error)` : '';
        const wrapped = new Error(`Commit ${committed.length + 1} "${g.message.split('\n')[0]}": ${err.message}${doneNote}`);
        if (err.detail) wrapped.detail = `Commit ${committed.length + 1} "${g.message.split('\n')[0]}"${doneNote}\n\n${err.detail}`;
        throw wrapped;
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return committed;
}
