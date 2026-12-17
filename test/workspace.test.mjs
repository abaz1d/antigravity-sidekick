import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { highlightLine } from '../src/highlight.mjs';
import { realPath } from '../src/shared.mjs';
import { extractOsc7Cwd } from '../src/terminal.mjs';
import {
  WorkspaceStateStore,
  sanitizeUiSession,
  applyPreserveCase,
  browseDirectories,
  discoverGitRepos,
  extractWorkspaceFromMeta,
  extractWorkspacesFromMeta,
  generateCommitMessage,
  generateCommitPlan,
  getGitDiff,
  getGitStatus,
  gitCheckoutBranch,
  gitCloneRepository,
  gitCommit,
  gitCommitGroups,
  gitDiscard,
  gitListBranches,
  gitLog,
  gitShowCommit,
  gitStage,
  gitSyncAction,
  gitUnstage,
  groupFilesByFeature,
  inferFeatureArea,
  inferWorkspaceFromArtifactsDir,
  inferWorkspacesFromArtifactsDir,
  listAllFiles,
  listDirectory,
  parseGitCloneUrl,
  readFilePreview,
  replaceInWorkspace,
  resolveInsideWorkspace,
  searchWorkspace,
} from '../src/workspace.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

function makeTempProject() {
  const dir = realPath(mkdtempSync(join(tmpdir(), 'sidekick-test-')));
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(dir, '.env'), 'PORT=3000\n');
  writeFileSync(join(dir, 'README.md'), '# Demo Project\nHello Sidekick!\n');
  writeFileSync(
    join(dir, 'src', 'index.ts'),
    'export function greet(name: string) {\n  return `Hello ${name}`;\n}\n',
  );
  writeFileSync(join(dir, 'src', 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'const Hello = "ignored";\n');
  return dir;
}

test('highlightLine escapes HTML outside tokens in JSON/JSONC and code', () => {
  const jsoncLine = '  "key": true, // Promise<User> <img src=x onerror=alert(1)>';
  const rendered = highlightLine(jsoncLine, 'json');
  assert.ok(!rendered.includes('<User>'), 'Must escape <User> in JSONC comment');
  assert.ok(!rendered.includes('<img'), 'Must escape <img tag in JSONC');
  assert.ok(rendered.includes('&lt;User&gt;'));
  assert.ok(rendered.includes('tok-key'));
  assert.ok(rendered.includes('tok-kw'));

  const brokenJson = '{"a": 1} <script>alert(1)</script>';
  const renderedBroken = highlightLine(brokenJson, 'json');
  assert.ok(!renderedBroken.includes('<script>'));
  assert.ok(renderedBroken.includes('&lt;script&gt;'));
});

test('resolveInsideWorkspace blocks traversal and escaping symlinks', () => {
  const dir = makeTempProject();
  const outside = mkdtempSync(join(tmpdir(), 'sidekick-outside-'));
  writeFileSync(join(outside, 'secret.txt'), 'nope');
  symlinkSync(join(outside, 'secret.txt'), join(dir, 'escape.txt'));

  try {
    assert.throws(() => resolveInsideWorkspace(dir, '../secret.txt'), /escapes workspace/);
    assert.throws(() => resolveInsideWorkspace(dir, 'escape.txt'), /escapes workspace/);
    assert.equal(resolveInsideWorkspace(dir, 'src/index.ts'), join(dir, 'src', 'index.ts'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('listDirectory, listAllFiles, and browseDirectories work and report truncation', () => {
  const dir = makeTempProject();
  try {
    const res = listDirectory(dir, '', { 'src/index.ts': 'M' });
    const names = res.entries.map((e) => e.name);
    assert.equal(res.entries[0].type, 'dir');
    assert.ok(names.includes('.env'));
    const srcDir = res.entries.find((e) => e.name === 'src');
    assert.equal(srcDir.gitDirty, true);

    const all = listAllFiles(dir);
    assert.equal(all.truncated, false);
    assert.ok(all.files.some((f) => f.relPath === 'src/index.ts'));
    assert.ok(!all.files.some((f) => f.relPath.includes('node_modules')));

    const capped = listAllFiles(dir, { maxFiles: 1 });
    assert.equal(capped.files.length, 1);
    assert.equal(capped.truncated, true);

    const browsed = browseDirectories(dir);
    assert.ok(browsed.dirs.some((d) => d.name === 'src'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readFilePreview handles text, truncation, and binary files', () => {
  const dir = makeTempProject();
  try {
    const txt = readFilePreview(dir, 'src/index.ts');
    assert.equal(txt.binary, false);
    assert.equal(txt.language, 'typescript');
    assert.ok(txt.content.includes('export function greet'));
    assert.ok(txt.fileUri.startsWith('file://'));

    const bin = readFilePreview(dir, 'src/bin.dat');
    assert.equal(bin.binary, true);
    assert.equal(bin.content, '');

    writeFileSync(join(dir, 'big.txt'), 'a'.repeat(5000));
    const trunc = readFilePreview(dir, 'big.txt', { maxBytes: 1024 });
    assert.equal(trunc.truncated, true);
    assert.equal(trunc.content.length, 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('searchWorkspace and replaceInWorkspace support whole-word, exclude glob, ignore toggle, regex, and preserve case', () => {
  const dir = makeTempProject();
  try {
    writeFileSync(
      join(dir, 'src', 'words.ts'),
      'const foo = "foo bar foobar";\nconst Foo = "FOO";\n',
    );

    const r1 = searchWorkspace(dir, { query: 'hello' });
    assert.equal(r1.fileCount, 2);
    assert.ok(!r1.files.some((f) => f.relPath.includes('node_modules')));

    // Disabling ignore files allows searching node_modules
    const rIgnored = searchWorkspace(dir, { query: 'ignored', useIgnoreFiles: false });
    assert.equal(rIgnored.fileCount, 1);
    assert.ok(rIgnored.files[0].relPath.includes('node_modules'));

    const r2 = searchWorkspace(dir, { query: 'hello', caseSensitive: true });
    assert.equal(r2.totalMatches, 0);

    // Whole word finds multiple matches on the same line and excludes "foobar"
    const rWhole = searchWorkspace(dir, { query: 'foo', wholeWord: true });
    assert.equal(rWhole.fileCount, 1);
    assert.equal(rWhole.totalMatches, 4); // foo, foo, Foo, FOO

    // Exclude glob skips matching files
    const rExc = searchWorkspace(dir, { query: 'hello', excludeGlob: '*.md' });
    assert.equal(rExc.fileCount, 1);
    assert.equal(rExc.files[0].relPath, 'src/index.ts');

    const r3 = searchWorkspace(dir, { query: 'greet\\(', isRegex: true, includeGlob: '*.ts' });
    assert.equal(r3.fileCount, 1);
    assert.equal(r3.files[0].relPath, 'src/index.ts');
    assert.equal(r3.files[0].matches[0].line, 1);

    assert.throws(() => searchWorkspace(dir, { query: '[unclosed', isRegex: true }), /Invalid regex/);

    // Preserve case rules
    assert.equal(applyPreserveCase('FOO', 'baz'), 'BAZ');
    assert.equal(applyPreserveCase('Foo', 'baz'), 'Baz');
    assert.equal(applyPreserveCase('foo', 'BAZ'), 'baz');

    // Single match replace
    const firstMatch = rWhole.files[0].matches[0];
    const repOne = replaceInWorkspace(dir, {
      query: 'foo',
      replaceText: 'baz',
      wholeWord: true,
      preserveCase: true,
      relPath: 'src/words.ts',
      line: firstMatch.line,
      rawCol: firstMatch.rawCol,
      matchLen: firstMatch.matchLen,
    });
    assert.equal(repOne.replacedCount, 1);
    assert.ok(readFilePreview(dir, 'src/words.ts').content.startsWith('const baz = "foo bar foobar";'));

    // Replace all in file with preserveCase
    const repFile = replaceInWorkspace(dir, {
      query: 'foo',
      replaceText: 'qux',
      wholeWord: true,
      preserveCase: true,
      relPath: 'src/words.ts',
    });
    assert.equal(repFile.replacedCount, 3);
    const updated = readFilePreview(dir, 'src/words.ts').content;
    assert.equal(updated, 'const baz = "qux bar foobar";\nconst Qux = "QUX";\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('git actions (stage, unstage, discard, commit, branches, graph, stash, generateCommitMessage)', async () => {
  const dir = makeTempProject();
  try {
    execFileSync('git', ['-C', dir, 'init', '-b', 'main']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);

    // Stage & unstage before initial commit (unborn HEAD)
    await gitStage(dir, { relPaths: ['README.md'] });
    let st = await getGitStatus(dir);
    assert.equal(st.hasCommits, false);
    assert.equal(st.staged.length, 1);
    await gitUnstage(dir, { relPaths: ['README.md'] });
    st = await getGitStatus(dir);
    assert.equal(st.staged.length, 0);

    // Stage all & commit
    await gitStage(dir, { all: true });
    await gitCommit(dir, { message: 'feat: initial commit' });
    st = await getGitStatus(dir);
    assert.equal(st.hasCommits, true);
    assert.equal(st.totalChanges, 0);

    // Modify tracked file & create untracked file -> discard untracked & tracked
    writeFileSync(join(dir, 'README.md'), '# Demo Project\nModified content\n');
    writeFileSync(join(dir, 'temp-untracked.txt'), 'temp\n');
    await gitDiscard(dir, {
      items: [
        { relPath: 'README.md', untracked: false },
        { relPath: 'temp-untracked.txt', untracked: true },
      ],
    });
    st = await getGitStatus(dir);
    assert.equal(st.totalChanges, 0);

    // Create feature change & generate commit message (diff-analysis + mocked AI sampling)
    writeFileSync(
      join(dir, 'src', 'index.ts'),
      'export function greet(name: string) {\n  return `Hello ${name}`;\n}\nexport function formatTitle(s: string) {\n  return s.trim();\n}\n',
    );
    await gitStage(dir, { relPaths: ['src/index.ts'] });
    const genLocal = await generateCommitMessage(dir);
    assert.equal(genLocal.source, 'diff-analysis');
    assert.equal(genLocal.target, 'staged');
    assert.ok(genLocal.message.includes('formatTitle') || genLocal.message.includes('index.ts'));

    // Mocked MCP sampling should take precedence when client advertises sampling
    const mockMcp = {
      server: {
        getClientCapabilities: () => ({ sampling: {} }),
        createMessage: async () => ({ content: { type: 'text', text: 'feat(index): add formatTitle helper' } }),
      },
    };
    const genAi = await generateCommitMessage(dir, { mcpServer: mockMcp });
    assert.equal(genAi.source, 'ai');
    assert.equal(genAi.message, 'feat(index): add formatTitle helper');

    // Commit & inspect log + show
    await gitCommit(dir, { message: genAi.message });
    const log = await gitLog(dir, { limit: 10 });
    assert.equal(log.commits.length, 2);
    assert.equal(log.commits[0].subject, 'feat(index): add formatTitle helper');

    const shown = await gitShowCommit(dir, log.commits[0].hash);
    assert.ok(shown.diff.includes('+export function formatTitle'));
    await assert.rejects(() => gitShowCommit(dir, '--invalid'), /Invalid commit hash/);

    // Branch creation, listing, checkout, and validation
    await gitCheckoutBranch(dir, { branch: 'feat/test-branch', create: true });
    const branches = await gitListBranches(dir);
    assert.ok(branches.local.some((b) => b.name === 'feat/test-branch' && b.current));
    await gitCheckoutBranch(dir, { branch: 'main', create: false });
    await assert.rejects(() => gitCheckoutBranch(dir, { branch: '-evil' }), /Invalid branch name/);

    // Undo last commit keeps changes staged
    await gitSyncAction(dir, 'undo_last_commit');
    st = await getGitStatus(dir);
    assert.equal(st.staged.length, 1);

    // Stash & stash pop
    await gitSyncAction(dir, 'stash');
    st = await getGitStatus(dir);
    assert.equal(st.totalChanges, 0);
    await gitSyncAction(dir, 'stash_pop');
    st = await getGitStatus(dir);
    assert.ok(st.totalChanges >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('getGitStatus and getGitDiff support modified, staged, untracked, and non-ASCII filenames', async () => {
  const dir = makeTempProject();
  try {
    const noGit = await getGitStatus(dir);
    assert.equal(noGit.isRepo, false);

    execFileSync('git', ['-C', dir, 'init', '-b', 'main']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', dir, 'add', 'README.md', 'src/index.ts']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init']);

    writeFileSync(join(dir, 'README.md'), '# Demo Project\nUpdated line!\n');
    writeFileSync(join(dir, 'café.txt'), 'bonjour café\n');

    const status = await getGitStatus(dir);
    assert.equal(status.isRepo, true);
    assert.equal(status.branch, 'main');
    assert.equal(status.map['README.md'], 'M');
    assert.equal(status.map['café.txt'], 'U');
    assert.ok(status.unstaged.some((u) => u.relPath === 'café.txt'));

    const modDiff = await getGitDiff(dir, 'README.md');
    assert.ok(modDiff.diff.includes('+Updated line!'));

    const unicodeDiff = await getGitDiff(dir, 'café.txt', { untracked: true });
    assert.ok(unicodeDiff.diff.includes('+bonjour café'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractWorkspacesFromMeta and inferWorkspacesFromArtifactsDir support multi-root and caching', () => {
  const artifactsDir = mkdtempSync(join(tmpdir(), 'sidekick-brain-'));
  try {
    mkdirSync(join(artifactsDir, '.system_generated', 'logs'), { recursive: true });
    const realProjectFile = join(PROJECT_ROOT, 'src', 'server.mjs');
    const transcriptFile = join(artifactsDir, '.system_generated', 'logs', 'transcript.jsonl');
    writeFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 1,
        tool_calls: [
          { name: 'read_file', args: { Path: '"/Users/dev/.gemini/antigravity/builtin/skills/plugin/SKILL.md"' } },
          { name: 'edit_file', args: { Path: JSON.stringify(realProjectFile) } },
        ],
      }) + '\n',
    );

    const inferred1 = inferWorkspacesFromArtifactsDir(artifactsDir);
    const inferred2 = inferWorkspacesFromArtifactsDir(artifactsDir);
    assert.deepEqual(inferred1, [PROJECT_ROOT]);
    assert.equal(inferred1, inferred2, 'Should return cached array on unchanged mtime/size');
    assert.equal(inferWorkspaceFromArtifactsDir(artifactsDir), PROJECT_ROOT);

    const fromMeta = extractWorkspacesFromMeta({
      'antigravity.google/artifacts_dir': artifactsDir,
      'antigravity.google/workspace_uris': [pathToFileURL(PROJECT_ROOT).href],
    });
    assert.deepEqual(fromMeta, [PROJECT_ROOT]);
    assert.equal(extractWorkspaceFromMeta({ workspace_path: PROJECT_ROOT }), PROJECT_ROOT);

    const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-store-'));
    try {
      const store = new WorkspaceStateStore(dataDir);
      store.recordWorkspace(PROJECT_ROOT, 'conv-unpinned', { pinned: false });
      assert.equal(store.load().conversationWorkspaces['conv-unpinned'], undefined);
      store.recordWorkspace([PROJECT_ROOT], 'conv-a', { pinned: true });
      const loaded = store.load();
      assert.equal(loaded.conversationWorkspaces['conv-a'], PROJECT_ROOT);
      assert.deepEqual(loaded.conversationRoots['conv-a'], [PROJECT_ROOT]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(artifactsDir, { recursive: true, force: true });
  }
});

test('MCP stdio server exercises all 19 tools, search/replace, git commit & generator, multi-root, and pinned sync', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-data-'));
  const projA = makeTempProject();
  const projB = makeTempProject();
  const child = spawn(process.execPath, [join(PROJECT_ROOT, 'src/server.mjs'), '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf-8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolveMsg, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveMsg(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.1.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsRes = await rpc('tools/list');
    assert.ok(toolsRes.result.tools.length >= 20, `Expected >= 20 tools, got ${toolsRes.result.tools.length}`);
    assert.ok(toolsRes.result.tools.some((t) => t.name === 'sidekick_api'));

    // 1. open_sidekick
    const openRes = await rpc('tools/call', {
      name: 'open_sidekick',
      arguments: { workspace_path: projA },
      _meta: { 'antigravity.google/conversation_id': 'conv-test-1' },
    });
    assert.ok(!openRes.result.isError);
    assert.equal(openRes.result.structuredContent.roots.length, 1);

    // 2. sidekick_set_workspace (add second folder -> multi-root!)
    const addRes = await rpc('tools/call', {
      name: 'sidekick_set_workspace',
      arguments: {
        path: projB,
        mode: 'add',
        currentWorkspaces: [projA],
        conversationId: 'conv-test-1',
        pinned: true,
      },
    });
    assert.ok(!addRes.result.isError);
    assert.equal(addRes.result.structuredContent.roots.length, 2);
    const pinnedWorkspaces = addRes.result.structuredContent.roots.map((r) => r.workspace);

    // 3. sidekick_sync must respect pinned workspace even if _meta sends a different workspace_uris,
    // and must NOT rewrite state.json when unchanged!
    const stateFile = join(dataDir, 'state.json');
    const mtimeBefore = statSync(stateFile).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    const syncUnchanged = await rpc('tools/call', {
      name: 'sidekick_sync',
      arguments: {
        currentConversationId: 'conv-test-1',
        currentWorkspaces: pinnedWorkspaces,
        force: false,
      },
      _meta: {
        'antigravity.google/conversation_id': 'conv-test-1',
        'antigravity.google/workspace_uris': [pathToFileURL(PROJECT_ROOT).href],
      },
    });
    assert.equal(syncUnchanged.result.structuredContent.unchanged, true);
    assert.deepEqual(syncUnchanged.result.structuredContent.workspaces, pinnedWorkspaces);
    assert.equal(statSync(stateFile).mtimeMs, mtimeBefore, 'Unchanged sync poll must not write state.json');

    // 4. sidekick_list_dir
    const listRes = await rpc('tools/call', {
      name: 'sidekick_list_dir',
      arguments: { workspace: projA, relPath: 'src' },
    });
    assert.ok(listRes.result.structuredContent.entries.some((e) => e.name === 'index.ts'));

    // 5. sidekick_read_file
    const readRes = await rpc('tools/call', {
      name: 'sidekick_read_file',
      arguments: { workspace: projA, relPath: 'src/index.ts' },
    });
    assert.ok(readRes.result.structuredContent.content.includes('greet'));

    // 6. sidekick_search across multi-root
    const searchRes = await rpc('tools/call', {
      name: 'sidekick_search',
      arguments: { workspace: projA, workspaces: [projA, projB], query: 'greet' },
    });
    assert.equal(searchRes.result.structuredContent.fileCount, 2);

    // 7. sidekick_git_status & 8. sidekick_git_diff
    const gitRes = await rpc('tools/call', {
      name: 'sidekick_git_status',
      arguments: { workspace: projA },
    });
    assert.equal(gitRes.result.structuredContent.isRepo, false);

    const diffRes = await rpc('tools/call', {
      name: 'sidekick_git_diff',
      arguments: { workspace: projA, relPath: 'README.md', untracked: true },
    });
    assert.ok(diffRes.result.structuredContent.diff.includes('+Hello Sidekick!'));

    // 9. sidekick_browse_fs & 10. sidekick_quick_files
    const browseRes = await rpc('tools/call', {
      name: 'sidekick_browse_fs',
      arguments: { path: projA },
    });
    assert.ok(browseRes.result.structuredContent.dirs.some((d) => d.name === 'src'));

    const quickRes = await rpc('tools/call', {
      name: 'sidekick_quick_files',
      arguments: { workspace: projA, workspaces: [projA, projB] },
    });
    assert.ok(quickRes.result.structuredContent.files.length >= 6);

    // 11. sidekick_replace
    const repRes = await rpc('tools/call', {
      name: 'sidekick_replace',
      arguments: {
        workspace: projA,
        query: 'Sidekick',
        replaceText: 'Antigravity',
        relPath: 'README.md',
      },
    });
    assert.equal(repRes.result.structuredContent.replacedCount, 1);

    // 12-14. sidekick_git_action, sidekick_git_generate_commit_msg, sidekick_git_info
    execFileSync('git', ['-C', projA, 'init', '-b', 'main']);
    execFileSync('git', ['-C', projA, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', projA, 'config', 'user.name', 'Test']);

    const stageRes = await rpc('tools/call', {
      name: 'sidekick_git_action',
      arguments: { workspace: projA, action: 'stage', all: true },
    });
    assert.ok(!stageRes.result.isError);
    assert.ok(stageRes.result.structuredContent.git.staged.length > 0);

    const genRes = await rpc('tools/call', {
      name: 'sidekick_git_generate_commit_msg',
      arguments: { workspace: projA },
    });
    assert.ok(!genRes.result.isError);
    assert.ok(genRes.result.structuredContent.message.length > 5);

    const commitRes = await rpc('tools/call', {
      name: 'sidekick_git_action',
      arguments: {
        workspace: projA,
        action: 'commit',
        message: genRes.result.structuredContent.message,
      },
    });
    assert.ok(!commitRes.result.isError);
    assert.equal(commitRes.result.structuredContent.git.totalChanges, 0);

    const logRes = await rpc('tools/call', {
      name: 'sidekick_git_info',
      arguments: { workspace: projA, kind: 'log', limit: 5 },
    });
    assert.equal(logRes.result.structuredContent.commits.length, 1);

    const brRes = await rpc('tools/call', {
      name: 'sidekick_git_info',
      arguments: { workspace: projA, kind: 'branches' },
    });
    assert.ok(brRes.result.structuredContent.local.some((b) => b.name === 'main'));

    // 14b. Failing git hook preserves full stdout + stderr in structuredContent.detail
    const hookPath = join(projA, '.git', 'hooks', 'pre-commit');
    writeFileSync(hookPath, '#!/bin/sh\necho "src/index.js:12:5 error missing semi"\necho "husky - pre-commit failed" >&2\nexit 1\n');
    chmodSync(hookPath, 0o755);
    writeFileSync(join(projA, 'README.md'), '# Hook test\n');
    const hookErr = await rpc('tools/call', {
      name: 'sidekick_git_action',
      arguments: { workspace: projA, action: 'commit', stageAll: true, message: 'test: hook' },
    });
    assert.equal(hookErr.result.isError, true);
    assert.match(hookErr.result.structuredContent.detail || '', /src\/index\.js:12:5 error missing semi/);
    assert.match(hookErr.result.structuredContent.detail || '', /husky - pre-commit failed/);
    rmSync(hookPath, { force: true });

    // 15. sidekick_git_clone rejects unsafe URLs cleanly
    const badClone = await rpc('tools/call', {
      name: 'sidekick_git_clone',
      arguments: { url: '--upload-pack=evil', parentDir: projA },
    });
    assert.equal(badClone.result.isError, true);

    // 16. sidekick_commit_context(mode='plan') + sidekick_set_commit_plan -> pendingPlan pickup
    writeFileSync(join(projA, 'README.md'), '# Updated\nMore docs\n');
    const planCtxRes = await rpc('tools/call', {
      name: 'sidekick_commit_context',
      arguments: { workspace_path: projA, mode: 'plan' },
    });
    assert.ok(!planCtxRes.result.isError);
    assert.match(planCtxRes.result.content[0].text, /Suggested split groups/);
    const setPlanRes = await rpc('tools/call', {
      name: 'sidekick_set_commit_plan',
      arguments: {
        workspace_path: projA,
        groups: [{ scope: 'docs', message: 'docs: update README overview', relPaths: ['README.md'] }],
      },
    });
    assert.ok(!setPlanRes.result.isError);
    assert.equal(setPlanRes.result.structuredContent.groupCount, 1);
    const pendingPlanRes = await rpc('tools/call', {
      name: 'sidekick_git_generate_commit_msg',
      arguments: { workspace: projA, mode: 'pending' },
    });
    assert.equal(pendingPlanRes.result.structuredContent.pendingPlan.plan.groups[0].scope, 'docs');
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    try { child.stdin.end(); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(projA, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(projB, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('parseGitCloneUrl validates schemes/SCP and blocks unsafe inputs', async () => {
  assert.deepEqual(parseGitCloneUrl('https://github.com/org/my-repo.git'), {
    url: 'https://github.com/org/my-repo.git',
    repoName: 'my-repo',
  });
  assert.deepEqual(parseGitCloneUrl('git@gitlab.com:team/sub/sidekick.git'), {
    url: 'git@gitlab.com:team/sub/sidekick.git',
    repoName: 'sidekick',
  });
  assert.deepEqual(parseGitCloneUrl('ssh://git@example.com/app/'), {
    url: 'ssh://git@example.com/app/',
    repoName: 'app',
  });
  for (const bad of ['', '--upload-pack=id', 'file:///etc/passwd', 'ext::sh -c id', 'https://a.com/x y', 'not-a-url']) {
    assert.throws(() => parseGitCloneUrl(bad));
  }

  const parent = mkdtempSync(join(tmpdir(), 'sidekick-clone-parent-'));
  try {
    mkdirSync(join(parent, 'my-repo'));
    await assert.rejects(
      () => gitCloneRepository('https://github.com/org/my-repo.git', parent),
      /already exists/,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('discoverGitRepos and open_sidekick dynamically detect all nested Git repos under a parent folder', async () => {
  const container = mkdtempSync(join(tmpdir(), 'sidekick-multirepo-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-multirepo-data-'));
  try {
    const repoNames = ['app-api', 'app-mobile-admin', 'app-mobile-public', 'web-portal'];
    for (const name of repoNames) {
      const repoDir = join(container, name);
      mkdirSync(repoDir, { recursive: true });
      execFileSync('git', ['-C', repoDir, 'init', '-b', 'dev']);
      writeFileSync(join(repoDir, 'README.md'), `# ${name}\n`);
    }
    mkdirSync(join(container, 'docs'), { recursive: true });
    mkdirSync(join(container, 'node_modules', 'ignored-repo', '.git'), { recursive: true });

    const discovered = discoverGitRepos(container);
    assert.deepEqual(
      discovered.map((p) => basename(p)),
      repoNames,
    );
    assert.equal(discoverGitRepos(join(container, 'app-api')).length, 1);

    // Verify open_sidekick returns all 4 repos in gitRepos when opening parent container
    const child = spawn(process.execPath, [join(PROJECT_ROOT, 'src/server.mjs'), '--data-dir', dataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let nextId = 1;
    let buf = '';
    const pending = new Map();
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const fn = pending.get(msg.id);
        if (fn) {
          pending.delete(msg.id);
          fn(msg);
        }
      }
    });
    const rpc = (method, params) =>
      new Promise((res) => {
        const id = nextId++;
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const openRes = await rpc('tools/call', {
        name: 'open_sidekick',
        arguments: { workspace_path: container },
      });
      const sc = openRes.result.structuredContent;
      assert.equal(sc.roots.length, 1);
      assert.equal(sc.gitRepos.length, 4);
      assert.deepEqual(
        sc.gitRepos.map((r) => r.name),
        repoNames,
      );
      assert.ok(sc.gitRepos.every((r) => r.git.isRepo && r.git.branch === 'dev'));
    } finally {
      const exited = new Promise((r) => child.once('exit', r));
      try { child.stdin.end(); } catch {}
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
    }
  } finally {
    rmSync(container, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('feature-aware commit generator, split plan with Batch trailers, and gitCommitGroups', async () => {
  assert.equal(inferFeatureArea('src/api_client.mjs'), 'api');
  assert.equal(inferFeatureArea('src/ui/api_view.mjs'), 'api');
  assert.equal(inferFeatureArea('test/api_client.test.mjs'), 'api');
  assert.equal(inferFeatureArea('src/features/checkout/CartButton.tsx'), 'checkout');
  assert.equal(inferFeatureArea('README.md'), 'docs');
  assert.equal(inferFeatureArea('package.json'), 'deps');

  const dir = mkdtempSync(join(tmpdir(), 'sidekick-commit-plan-'));
  try {
    execFileSync('git', ['-C', dir, 'init', '-b', 'main']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);

    mkdirSync(join(dir, 'src', 'ui'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'src', 'api_client.mjs'), 'export function send() { return 1; }\n');
    writeFileSync(join(dir, 'src', 'vpn.mjs'), 'export function connect() { return true; }\n');
    await gitStage(dir, { all: true });
    await gitCommit(dir, { message: 'chore: initial scaffold' });

    // Multi-feature edits + parenthesized local variables (must NOT be false-positive symbols!)
    writeFileSync(
      join(dir, 'src', 'api_client.mjs'),
      'export function send() { return 1; }\n' +
        'export class WsClientManager {\n  connect() {\n    const isConn = (1 === 1);\n    return isConn;\n  }\n}\n',
    );
    writeFileSync(
      join(dir, 'src', 'ui', 'api_view.mjs'),
      'export function renderApiView() {\n  const minutes = (120 / 60);\n  return minutes;\n}\n',
    );
    writeFileSync(
      join(dir, 'test', 'api_client.test.mjs'),
      'export function testWs() { return true; }\n',
    );
    writeFileSync(
      join(dir, 'src', 'vpn.mjs'),
      'export function connect() { return true; }\n' +
        'export function parseOpenVpnConfig(raw) {\n  const isOk = (raw.length > 0);\n  return isOk;\n}\n',
    );
    writeFileSync(
      join(dir, 'src', 'ui', 'vpn_view.mjs'),
      'export function renderVpnView() { return "vpn"; }\n',
    );

    // Single commit message groups body by feature and avoids false-positive local vars
    const single = await generateCommitMessage(dir);
    assert.equal(single.groupCount, 2);
    assert.ok(!single.message.includes('isConn'));
    assert.ok(!single.message.includes('minutes'));
    assert.ok(single.message.split('\n')[0].length <= 72);
    assert.ok(single.message.includes('api:') && single.message.includes('vpn:'));

    // Split plan produces 2 feature groups linked by a shared Batch trailer
    const plainPlan = await generateCommitPlan(dir);
    assert.ok(plainPlan.groups.every((g) => !g.message.includes('Batch:')));
    const plan = await generateCommitPlan(dir, { batchId: '20261122-1935-abcd', batchTrailer: true });
    assert.equal(plan.groups.length, 2);
    assert.equal(plan.batchId, '20261122-1935-abcd');
    const scopes = plan.groups.map((g) => g.scope).sort();
    assert.deepEqual(scopes, ['api', 'vpn']);
    assert.ok(plan.groups[0].message.includes('Batch: 20261122-1935-abcd (1/2)'));
    assert.ok(plan.groups[1].message.includes('Batch: 20261122-1935-abcd (2/2)'));
    assert.ok(plan.groups.every((g) => g.subject.length <= 72));

    // Reject duplicate files across groups
    await assert.rejects(
      () =>
        gitCommitGroups(dir, {
          groups: [
            { message: 'feat(api): a', relPaths: ['src/api_client.mjs'] },
            { message: 'feat(api): b', relPaths: ['src/api_client.mjs'] },
          ],
        }),
      /more than one commit group/,
    );

    // Execute split commit plan cleanly
    const res = await gitCommitGroups(dir, {
      groups: plan.groups.map((g) => ({ message: g.message, relPaths: g.relPaths })),
    });
    assert.equal(res.committed.length, 2);

    const st = await getGitStatus(dir);
    assert.equal(st.totalChanges, 0);

    // Both commits are traceable via native `git log --grep="Batch: ..."`
    const traced = execFileSync(
      'git',
      ['-C', dir, 'log', '--grep=Batch: 20261122-1935-abcd', '--pretty=format:%s'],
      { encoding: 'utf-8' },
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.equal(traced.length, 2);

    // Partially staged file: only the staged content is committed, the unstaged edit stays
    writeFileSync(join(dir, 'src', 'vpn.mjs'), 'export function connect() { return false; }\n');
    await gitStage(dir, { relPaths: ['src/vpn.mjs'] });
    writeFileSync(join(dir, 'src', 'vpn.mjs'), 'export function connect() { return "partial"; }\n');
    await gitCommitGroups(dir, {
      groups: [{ message: 'fix(vpn): partial', relPaths: ['src/vpn.mjs'] }],
    });
    const committedVpn = execFileSync('git', ['-C', dir, 'show', 'HEAD:src/vpn.mjs'], { encoding: 'utf-8' });
    assert.match(committedVpn, /return false/);
    const afterPartial = await getGitStatus(dir);
    assert.deepEqual(afterPartial.staged, []);
    assert.deepEqual(afterPartial.unstaged.map((f) => f.relPath), ['src/vpn.mjs']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkspaceStateStore persists per-project UI sessions, layout sizes, and multi-root activeWorkspaces cleanly', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-uisess-'));
  const projA = makeTempProject();
  const projB = makeTempProject();
  try {
    const store = new WorkspaceStateStore(dataDir);
    store.recordWorkspace([projA, projB]);

    store.saveUiSession(projA, {
      activeView: 'api',
      sidebarCollapsed: true,
      sidebarWidth: 999,
      terminalOpen: true,
      terminalHeight: 50,
      activeTerminalGroupIdx: 9,
      terminalGroups: [
        {
          panes: [
            { kind: 'local', cwd: projA, title: 'zsh' },
            { kind: 'local', cwd: projB, title: 'zsh' },
            { kind: 'local', cwd: projA, title: 'zsh' },
          ],
        },
        {
          panes: [
            { kind: 'local', cwd: projB, title: 'api' },
            { kind: 'local', cwd: projA, title: 'worker' },
            { kind: 'local', cwd: projB, title: 'extra1' },
            { kind: 'local', cwd: projB, title: 'extra2-dropped' },
          ],
        },
      ],
      activeTabKey: `api:${projA}::.sidekick/api/health.bru`,
      expandedDirs: [`${projA}::src`],
      openTabs: [
        { kind: 'file', workspace: projA, relPath: 'README.md', pinned: true },
        { kind: 'api', workspace: projA, relPath: '.sidekick/api/health.bru', name: 'Health', method: 'POST', token: 'secret-dropped' },
        { kind: 'db-table', connId: 'pg_local', schema: 'public', table: 'users', limit: 50 },
        { kind: 'ssh', relPath: 'user@host:22' },
        { kind: 'settings' },
      ],
    });
    store.saveUiSession(projB, {
      activeView: 'git',
      openFiles: [{ workspace: projB, relPath: 'index.js' }],
    });

    const reloaded = new WorkspaceStateStore(dataDir);
    assert.deepEqual(reloaded.load().activeWorkspaces, [projA, projB]);

    const sessA = reloaded.getUiSession(projA);
    assert.equal(sessA.activeView, 'api');
    assert.equal(sessA.sidebarCollapsed, true);
    assert.equal(sessA.sidebarWidth, 560);
    assert.equal(sessA.terminalHeight, 120);
    assert.equal(sessA.terminalGroups.length, 2);
    assert.equal(sessA.terminalGroups[0].panes.length, 3);
    assert.equal(sessA.terminalGroups[1].panes.length, 3);
    assert.equal(sessA.activeTerminalGroupIdx, 1);
    const osc7Url = pathToFileURL(projB).href.replace('file://', 'file://mac');
    assert.equal(extractOsc7Cwd(`ok\x1b]7;${osc7Url}\x07prompt`), projB);
    assert.equal(extractOsc7Cwd(`ok\x1b]7;${pathToFileURL(projB).href}\x07prompt`), projB);
    assert.equal(extractOsc7Cwd('\x1b]7;file://mac/definitely/missing/path\x07'), null);
    assert.equal(sessA.openTabs.length, 4);
    assert.equal(sessA.openTabs[0].pinned, true);
    assert.equal(sessA.openTabs[1].method, 'POST');
    assert.equal('token' in sessA.openTabs[1], false);
    assert.equal(sessA.openTabs[2].kind, 'db-table');
    assert.equal(sessA.openTabs[3].kind, 'settings');
    assert.deepEqual(sessA.openFiles, [{ workspace: projA, relPath: 'README.md' }]);

    const sessB = reloaded.getUiSession(projB);
    assert.equal(sessB.activeView, 'git');
    assert.deepEqual(sessB.openTabs, [{ kind: 'file', workspace: projB, relPath: 'index.js' }]);

    assert.equal(sanitizeUiSession(null), null);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(projA, { recursive: true, force: true });
    rmSync(projB, { recursive: true, force: true });
  }
});
