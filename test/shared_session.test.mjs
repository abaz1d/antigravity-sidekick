// One Sidekick UI session per project folder, shared by every conversation's panel.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { realPath as realpathSync } from '../src/shared.mjs';

import {
  WorkspaceStateStore,
  resolveConfiguredProjectWorkspaces,
  resolveConversationProjectWorkspaces,
  sanitizeUiSession,
} from '../src/workspace.mjs';
import { TerminalManager } from '../src/terminal.mjs';

const WS = '/Users/me/proj';

test('UI session revisions: bump only on change, remember the writer, hide bookkeeping fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-shared-'));
  try {
    const store = new WorkspaceStateStore(dir);
    assert.deepEqual(store.getUiSessionState(WS), { session: null, rev: 0, writer: null });

    const a = store.saveUiSession(WS, { activeView: 'explorer', expandedDirs: [`${WS}::src`] }, { writer: 'panel-A' });
    assert.deepEqual(a, { rev: 1, changed: true });
    const same = store.saveUiSession(WS, { activeView: 'explorer', expandedDirs: [`${WS}::src`] }, { writer: 'panel-B' });
    assert.deepEqual(same, { rev: 1, changed: false }, 'identical content does not bump the revision');

    const b = store.saveUiSession(WS, { activeView: 'git', collapsedRoots: [WS], selectedTreeKey: `${WS}::a.ts` }, { writer: 'panel-B' });
    assert.equal(b.rev, 2);
    const state = store.getUiSessionState(WS);
    assert.equal(state.rev, 2);
    assert.equal(state.writer, 'panel-B');
    assert.equal(state.session.activeView, 'git');
    assert.deepEqual(state.session.collapsedRoots, [WS]);
    assert.equal(state.session.selectedTreeKey, `${WS}::a.ts`);
    assert.equal('_rev' in state.session, false);
    assert.equal('_rev' in store.getUiSession(WS), false, 'getUiSession stays free of bookkeeping');

    // A second store on the same data dir (another server process) sees the change
    const other = new WorkspaceStateStore(dir);
    assert.equal(other.getUiSessionState(WS).rev, 2);
    store.saveUiSession(WS, { activeView: 'search' }, { writer: 'panel-A' });
    assert.equal(other.getUiSessionState(WS).session.activeView, 'search', 'cache is refreshed when the file changes');

    // Projects are independent
    assert.equal(store.getUiSessionState('/Users/me/other').rev, 0);

    // Stale expectedRev from another panel returns conflict instead of overwriting newer tab closures
    const revBefore = store.getUiSessionState(WS).rev;
    store.saveUiSession(WS, { activeView: 'explorer', openTabs: [{ kind: 'file', workspace: WS, relPath: 'a.ts' }] }, { writer: 'panel-A' });
    const conflict = store.saveUiSession(
      WS,
      {
        activeView: 'explorer',
        openTabs: [
          { kind: 'file', workspace: WS, relPath: 'a.ts' },
          { kind: 'file', workspace: WS, relPath: 'b.ts' },
        ],
      },
      { writer: 'panel-B', expectedRev: revBefore },
    );
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.changed, false);
    assert.equal(conflict.rev, revBefore + 1);
    assert.equal(store.getUiSession(WS).openTabs.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeUiSession keeps explorer panes, collapsed roots and the selected item', () => {
  const clean = sanitizeUiSession({
    activeView: 'explorer',
    collapsedRoots: [WS, 42],
    selectedTreeKey: `${WS}::src/a.ts`,
    explorerPanes: { openEditors: 1, outline: false, timeline: 'yes', extra: true },
  });
  assert.deepEqual(clean.collapsedRoots, [WS]);
  assert.equal(clean.selectedTreeKey, `${WS}::src/a.ts`);
  assert.deepEqual(clean.explorerPanes, { openEditors: true, outline: false, timeline: true });
  const bare = sanitizeUiSession({ activeView: 'explorer' });
  assert.equal('explorerPanes' in bare, false);
  assert.equal('collapsedRoots' in bare, false);
});

test('sanitizeUiSession preserves all project tab types, capped drafts, SCM/search state, and terminal split ids', () => {
  const clean = sanitizeUiSession({
    activeView: 'git',
    terminalOpen: true,
    terminalSidebarVisible: false,
    terminalMaximized: true,
    activeTerminalSessionId: 'term_2',
    terminalGroups: [
      {
        panes: [
          { kind: 'local', cwd: WS, sessionId: 'term_1', title: 'zsh' },
          { kind: 'local', cwd: `${WS}/api`, sessionId: 'term_2', title: 'zsh' },
        ],
      },
    ],
    commitMessages: { [WS]: 'feat: sync all project tabs', '': 'drop' },
    collapsedGitSections: [`${WS}::staged`],
    expandedGitSections: [WS],
    gitGraphOpen: true,
    gitGraphWs: WS,
    gitGraphHeight: 360,
    diffViewMode: 'inline',
    search: {
      query: 'sanitizeUiSession',
      replace: 'x',
      replaceOpen: true,
      detailsOpen: true,
      caseSensitive: true,
      viewMode: 'tree',
      useIgnoreFiles: false,
    },
    openTabs: [
      { kind: 'file', workspace: WS, relPath: 'a.js', draft: 'edited()', previewMode: true, cursorLine: 12, cursorCol: 4 },
      { kind: 'file', workspace: WS, relPath: 'huge.js', draft: 'x'.repeat(300 * 1024) },
      { kind: 'untitled', key: 'untitled:2', name: 'Untitled-2', workspace: WS, draft: 'scratch' },
      { kind: 'diff', workspace: WS, relPath: 'b.js', commitHash: 'abc1234', oldRelPath: 'old.js' },
      { kind: 'commit', workspace: WS, commitHash: 'abc1234', commitSubject: 'msg' },
      { kind: 'compare', key: 'cmp:1', name: 'a ↔ b', compareSpec: { kind: 'files', left: { workspace: WS, relPath: 'a.js' }, right: { workspace: WS, relPath: 'b.js' } } },
      { kind: 'db-table', connId: 'pg1', table: 'users', offset: 200, orderBy: 'id', orderDir: 'DESC' },
      { kind: 'db-query', key: 'db-query:pg1:3', connId: 'pg1', sql: 'SELECT 1;', limit: 250 },
      { kind: 'db-query', key: 'db-query:pg1:4', connId: 'pg1', driver: 'postgres', database: 'app', schema: 'public', mode: 'erd', limit: 100 },
      { kind: 'search-editor', key: 'search-editor:1', searchSnapshot: { query: 'foo', flags: { caseSensitive: true }, files: [{ relPath: 'dropped.js' }], totalMatches: 99 } },
      { kind: 'ssh', relPath: 'root@host:22' },
    ],
  });

  assert.equal(clean.terminalSidebarVisible, false);
  assert.equal(clean.terminalMaximized, true);
  assert.equal(clean.activeTerminalSessionId, 'term_2');
  assert.equal(clean.terminalGroups[0].panes[1].sessionId, 'term_2');
  assert.deepEqual(clean.commitMessages, { [WS]: 'feat: sync all project tabs' });
  assert.deepEqual(clean.collapsedGitSections, [`${WS}::staged`]);
  assert.deepEqual(clean.expandedGitSections, [WS]);
  assert.equal(clean.gitGraphOpen, true);
  assert.equal(clean.gitGraphWs, WS);
  assert.equal(clean.gitGraphHeight, 360);
  assert.equal(clean.diffViewMode, 'inline');
  assert.equal(clean.search.query, 'sanitizeUiSession');
  assert.equal(clean.search.viewMode, 'tree');
  assert.equal(clean.search.useIgnoreFiles, false);

  assert.equal(clean.openTabs.length, 10, 'ssh remains excluded while all 10 project tabs are preserved');
  assert.equal(clean.openTabs[0].draft, 'edited()');
  assert.equal(clean.openTabs[0].previewMode, true);
  assert.equal(clean.openTabs[0].cursorLine, 12);
  assert.equal('draft' in clean.openTabs[1], false, 'oversized drafts are omitted');
  assert.equal(clean.openTabs[2].kind, 'untitled');
  assert.equal(clean.openTabs[3].commitHash, 'abc1234');
  assert.equal(clean.openTabs[4].kind, 'commit');
  assert.equal(clean.openTabs[5].compareSpec.kind, 'files');
  assert.equal(clean.openTabs[6].offset, 200);
  assert.equal(clean.openTabs[6].orderDir, 'DESC');
  assert.equal(clean.openTabs[7].sql, 'SELECT 1;');
  assert.equal(clean.openTabs[8].mode, 'erd');
  assert.equal(clean.openTabs[8].database, 'app');
  assert.equal(clean.openTabs[8].schema, 'public');
  assert.equal('files' in clean.openTabs[9].searchSnapshot, false, 'search-editor strips cached match list');
});

test('TerminalManager.openSession reuses exact live sessionId before projectRoot fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-term-reuse-'));
  const tm = new TerminalManager();
  try {
    const s1 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir });
    const s2 = await tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, forceNew: true });
    assert.notEqual(s1.sessionId, s2.sessionId);

    const attached = await tm.openSession({ kind: 'local', sessionId: s2.sessionId, cwd: dir, projectRoot: dir });
    assert.equal(attached.reused, true);
    assert.equal(attached.sessionId, s2.sessionId);
  } finally {
    await tm.disposeAll();
    await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

test('resolveConfiguredProjectWorkspaces lifts sub-repos to their Antigravity Project root without widening standalone repos', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sidekick-proj-map-')));
  const projectsDir = join(root, 'projects');
  const gitGroup = join(root, 'git-group');
  const suite = join(gitGroup, 'acme-suite');
  const mobile = join(suite, 'acme-mobile-app');
  const goApi = join(suite, 'acme-go-api');
  const standalone = join(gitGroup, 'standalone-app');
  try {
    mkdirSync(projectsDir, { recursive: true });
    mkdirSync(mobile, { recursive: true });
    mkdirSync(goApi, { recursive: true });
    mkdirSync(standalone, { recursive: true });

    writeFileSync(
      join(projectsDir, 'parent-group.json'),
      JSON.stringify({ projectResources: { resources: [{ folderUri: pathToFileURL(gitGroup).href }] } }),
    );
    writeFileSync(
      join(projectsDir, 'acme.json'),
      JSON.stringify({ projectResources: { resources: [{ folderUri: pathToFileURL(suite).href }] } }),
    );
    writeFileSync(
      join(projectsDir, 'outside-of-project.json'),
      JSON.stringify({ projectResources: { resources: [] } }),
    );

    // Conversations in different sub-repos under acme-suite both align to the acme-suite project
    assert.deepEqual(resolveConfiguredProjectWorkspaces([mobile], { projectsDir }), [suite]);
    assert.deepEqual(resolveConfiguredProjectWorkspaces([goApi], { projectsDir }), [suite]);
    assert.deepEqual(resolveConfiguredProjectWorkspaces([suite], { projectsDir }), [suite]);

    // Catch-all parent wrapping acme-suite must NOT swallow an unconfigured sibling repo unless host says so
    assert.deepEqual(resolveConfiguredProjectWorkspaces([standalone], { projectsDir }), [standalone]);
    assert.deepEqual(
      resolveConfiguredProjectWorkspaces([standalone], { projectsDir, configuredRoots: [gitGroup] }),
      [gitGroup],
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('resolveConversationProjectWorkspaces reads live Project Folders and invalidates when project json updates', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sidekick-conv-proj-')));
  const projectsDir = join(root, 'projects');
  const summaryDbPath = join(root, 'conversation_summaries.db');
  const folderA = join(root, 'acme-suite');
  const folderB = join(root, 'extra-folder');
  try {
    mkdirSync(projectsDir, { recursive: true });
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });

    const projFile = join(projectsDir, 'proj-acme.json');
    writeFileSync(
      projFile,
      JSON.stringify({ projectResources: { resources: [{ folderUri: pathToFileURL(folderA).href }] } }),
    );

    const db = new DatabaseSync(summaryDbPath);
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, workspace_uris TEXT);');
    db.prepare('INSERT INTO conversation_summaries (conversation_id, project_id, workspace_uris) VALUES (?, ?, ?)').run(
      'conv-acme-1',
      'proj-acme',
      '[]',
    );
    db.prepare('INSERT INTO conversation_summaries (conversation_id, project_id, workspace_uris) VALUES (?, ?, ?)').run(
      'conv-fallback',
      '',
      JSON.stringify([pathToFileURL(folderB).href]),
    );
    db.close();

    assert.deepEqual(
      await resolveConversationProjectWorkspaces('conv-acme-1', { projectsDir, summaryDbPath }),
      [folderA],
    );
    assert.deepEqual(
      await resolveConversationProjectWorkspaces('conv-fallback', { projectsDir, summaryDbPath }),
      [folderB],
    );

    // Simulating "+ Add Folder" in Antigravity Project Settings invalidates cache on next lookup
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(
      projFile,
      JSON.stringify({
        projectResources: {
          resources: [{ folderUri: pathToFileURL(folderA).href }, { gitFolder: { folderUri: pathToFileURL(folderB).href } }],
        },
      }),
    );
    assert.deepEqual(
      await resolveConversationProjectWorkspaces('conv-acme-1', { projectsDir, summaryDbPath }),
      [folderA, folderB],
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
