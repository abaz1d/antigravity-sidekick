import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  HostStore,
  SnippetStore,
  deleteHostPassword,
  getHostPassword,
  parseImportedHosts,
  parseQuickConnect,
  parseSshConfig,
  validateHostFields,
} from '../src/ssh_hosts.mjs';
import { TerminalManager, classifySshChunk, resolveTerminalDefaultCwd } from '../src/terminal.mjs';
import { SftpManager } from '../src/sftp.mjs';
import { isKeychainAvailable, realPath as realpathSync } from '../src/shared.mjs';

const HAS_SECRET_STORE = isKeychainAvailable();

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

test('SSH config, quick connect, and multi-format host import parsers validate boundaries', () => {
  const cfg = `
# comment
Host *
  ServerAliveInterval 60

Host prod-api staging-api
  HostName 10.10.0.22
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
`;
  const parsed = parseSshConfig(cfg);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].label, 'prod-api');
  assert.equal(parsed[0].hostname, '10.10.0.22');
  assert.equal(parsed[0].username, 'deploy');
  assert.equal(parsed[0].port, 2222);
  assert.equal(parsed[0].identityFile, '~/.ssh/id_ed25519');

  const q1 = parseQuickConnect('ssh -p 2200 -i ~/.ssh/id_ed25519 root@192.168.1.50');
  assert.equal(q1.username, 'root');
  assert.equal(q1.hostname, '192.168.1.50');
  assert.equal(q1.port, 2200);
  assert.equal(q1.identityFile, '~/.ssh/id_ed25519');

  const q2 = parseQuickConnect('ubuntu@db.internal:5432');
  assert.equal(q2.username, 'ubuntu');
  assert.equal(q2.hostname, 'db.internal');
  assert.equal(q2.port, 5432);

  const qAlias = parseQuickConnect('prod-api', parsed);
  assert.equal(qAlias.hostname, '10.10.0.22');

  assert.throws(() => validateHostFields({ hostname: '-oProxyCommand=id' }), /Invalid hostname/);
  assert.throws(() => validateHostFields({ hostname: 'ok.host', port: 99999 }), /Port must be/);
  assert.throws(() => validateHostFields({ hostname: 'ok.host', username: '-evil' }), /Invalid username/);

  const fromJson = parseImportedHosts(
    'json',
    JSON.stringify({
      hosts: [{ label: 'App 1', address: '10.0.0.1', port: 22, username: 'ubuntu', group: 'Prod' }],
    }),
  );
  assert.equal(fromJson.length, 1);
  assert.equal(fromJson[0].hostname, '10.0.0.1');

  const fromCsv = parseImportedHosts(
    'csv',
    'label,hostname,port,username,group\n"Web, Main",10.0.0.2,2222,admin,Production\n',
  );
  assert.equal(fromCsv.length, 1);
  assert.equal(fromCsv[0].label, 'Web, Main');
  assert.equal(fromCsv[0].port, 2222);
});

test('HostStore persists hosts without plaintext passwords and integrates with macOS Keychain', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-hosts-'));
  let createdId = null;
  try {
    const store = new HostStore(dataDir);
    const saved = store.saveHost({
      label: 'Test Server',
      hostname: '127.0.0.1',
      port: 2222,
      username: 'tester',
      group: 'Lab',
      password: HAS_SECRET_STORE ? 's3cr3t!pw' : undefined,
    });
    createdId = saved.id;

    // Raw hosts.json must NEVER contain the plaintext password
    const rawFile = readFileSync(join(dataDir, 'hosts.json'), 'utf-8');
    assert.ok(!rawFile.includes('s3cr3t!pw'), 'Password must not be stored in plaintext hosts.json');

    if (HAS_SECRET_STORE) {
      assert.equal(saved.hasPassword, true);
      assert.equal(getHostPassword(saved.id), 's3cr3t!pw');

      // Non-ASCII and all-hex passwords must both round-trip verbatim
      store.saveHost({ ...saved, password: 'päss€🔑' });
      assert.equal(getHostPassword(saved.id), 'päss€🔑');
      store.saveHost({ ...saved, password: '12345678' });
      assert.equal(getHostPassword(saved.id), '12345678');
    }

    const imp = store.importMany('csv', 'label,hostname,port,username,group\nNode A,10.0.1.5,22,ops,Ops\nNode A,10.0.1.5,22,ops,Ops\n');
    assert.equal(imp.imported, 1);
    assert.equal(imp.skipped, 1);

    store.deleteHost(saved.id);
    if (HAS_SECRET_STORE) {
      assert.equal(getHostPassword(saved.id), null, 'Keychain entry must be removed on delete');
    }
    createdId = null;

    // SnippetStore validation & CRUD
    const snipStore = new SnippetStore(dataDir);
    assert.throws(() => snipStore.save({ title: '', command: 'ls' }), /title is required/);
    assert.throws(() => snipStore.save({ title: 'List', command: '   ' }), /command is required/);
    const sn = snipStore.save({ title: 'Check Disk', command: 'df -h', group: 'Ops' });
    assert.equal(snipStore.list().length, 1);
    const updated = snipStore.save({ id: sn.id, title: 'Check Disk Free', command: 'df -h /', group: 'Ops' });
    assert.equal(updated.id, sn.id);
    assert.equal(snipStore.list()[0].title, 'Check Disk Free');
    snipStore.delete(sn.id);
    assert.equal(snipStore.list().length, 0);
  } finally {
    if (createdId) deleteHostPassword(createdId);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('TerminalManager streams PTY over authenticated local WebSocket, blocks bad tokens, and supports IPC fallback', async () => {
  const tm = new TerminalManager();
  try {
    const sess = await tm.openSession({ kind: 'local', cwd: PROJECT_ROOT, cols: 80, rows: 24 });
    assert.ok(sess.sessionId.startsWith('term_'));
    assert.ok(sess.wsUrl.startsWith('ws://127.0.0.1:'));

    // Unauthorized token must be rejected
    const badUrl = sess.wsUrl.replace(/token=[^&]+/, 'token=invalid_token');
    await assert.rejects(
      () =>
        new Promise((resolveWs, rejectWs) => {
          const ws = new WebSocket(badUrl);
          ws.on('open', () => {
            ws.close();
            resolveWs('unexpected-open');
          });
          ws.on('error', rejectWs);
        }),
      /401/,
    );

    // Authenticated WebSocket streams real PTY output
    const gotWsOutput = await new Promise((resolveOut, rejectOut) => {
      const ws = new WebSocket(sess.wsUrl);
      let acc = '';
      const timer = setTimeout(() => {
        ws.close();
        rejectOut(new Error(`Timeout waiting for WS output. Got: ${acc}`));
      }, 6000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'resize', cols: 90, rows: 25 }));
        ws.send(JSON.stringify({ type: 'input', data: 'echo SIDEKICK_WS_OK\r' }));
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf-8'));
        if (msg.data) acc += msg.data;
        if (acc.includes('SIDEKICK_WS_OK')) {
          clearTimeout(timer);
          ws.close();
          resolveOut(acc);
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        rejectOut(err);
      });
    });
    assert.ok(gotWsOutput.includes('SIDEKICK_WS_OK'));

    // IPC fallback write + poll
    const before = tm.pollSession(sess.sessionId, 0);
    tm.writeSession(sess.sessionId, 'echo SIDEKICK_IPC_OK\r');
    let ipcOut = '';
    let cursor = before.cursor;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 80));
      const polled = tm.pollSession(sess.sessionId, cursor);
      cursor = polled.cursor;
      ipcOut += polled.data;
      if (ipcOut.includes('SIDEKICK_IPC_OK')) break;
    }
    assert.ok(ipcOut.includes('SIDEKICK_IPC_OK'));

    const closed = tm.closeSession(sess.sessionId);
    assert.equal(closed.closed, true);
  } finally {
    await tm.disposeAll();
  }
});

test('SftpManager manages local pane operations safely and rejects dangerous root deletions', async () => {
  const sftp = new SftpManager();
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-sftp-'));
  try {
    writeFileSync(join(dir, 'hello.txt'), 'hello');
    const listing = sftp.listLocal(dir);
    assert.equal(listing.path, dir);
    assert.ok(listing.entries.some((e) => e.name === 'hello.txt'));

    const sub = join(dir, 'sub');
    await sftp.mkdir({ side: 'local', targetPath: sub });
    assert.ok(existsSync(sub));

    const renamed = join(dir, 'sub2');
    await sftp.rename({ side: 'local', oldPath: sub, newPath: renamed });
    assert.ok(existsSync(renamed));

    await sftp.remove({ side: 'local', targetPath: renamed, isDir: true });
    assert.ok(!existsSync(renamed));

    await assert.rejects(() => sftp.remove({ side: 'local', targetPath: '/', isDir: true }), /Refusing/);
    await assert.rejects(() => sftp.remove({ side: 'local', targetPath: homedir(), isDir: true }), /Refusing/);
  } finally {
    await sftp.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP stdio server exposes WS CSP connectDomains on ui resource and serves Phase 4 tools', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-p4-data-'));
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
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveMsg(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  let baseDir = null;
  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.1.0' },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    // UI resource must declare local WebSocket origin in CSP connectDomains
    const resRead = await rpc('resources/read', { uri: 'ui://sidekick/app.html' });
    const item = resRead.result.contents[0];
    assert.ok(item.text.includes('terminalDrawer'));
    const domains = item._meta?.ui?.csp?.connectDomains || [];
    // ws:// for the terminal socket, plus the matching http:// origin so the PDF viewer can fetch() from /media
    assert.ok(
      domains.length === 2 &&
        domains[0].startsWith('ws://127.0.0.1:') &&
        domains[1] === domains[0].replace(/^ws:/, 'http:'),
      `Expected ws + http connectDomains, got ${JSON.stringify(domains)}`,
    );

    // nested frames are allowed for the same local origin so the browser PDF viewer can load /media
    const frames = item._meta?.ui?.csp?.frameDomains || [];
    assert.deepEqual(frames, [domains[0].replace(/^ws:/, 'http:'), 'https://*.officeapps.live.com']);

    // SSH hosts tool CRUD
    const saveHost = await rpc('tools/call', {
      name: 'sidekick_ssh_hosts',
      arguments: {
        action: 'save',
        label: 'Dev Box',
        hostname: '10.0.0.99',
        port: 22,
        username: 'dev',
        group: 'Dev',
      },
    });
    assert.ok(!saveHost.result.isError);
    assert.ok(saveHost.result.structuredContent.hosts.some((h) => h.label === 'Dev Box'));

    // Snippets CRUD via sidekick_ssh_hosts
    const saveSnip = await rpc('tools/call', {
      name: 'sidekick_ssh_hosts',
      arguments: {
        action: 'snippet_save',
        title: 'Uptime',
        command: 'uptime',
        group: 'Monitor',
      },
    });
    assert.ok(!saveSnip.result.isError);
    const snipId = saveSnip.result.structuredContent.saved.id;
    assert.equal(saveSnip.result.structuredContent.snippets.length, 1);

    const delSnip = await rpc('tools/call', {
      name: 'sidekick_ssh_hosts',
      arguments: { action: 'snippet_delete', id: snipId },
    });
    assert.ok(!delSnip.result.isError);
    assert.equal(delSnip.result.structuredContent.snippets.length, 0);

    // Terminal open + reuse per project + close over MCP
    const openTerm = await rpc('tools/call', {
      name: 'sidekick_term_open',
      arguments: { kind: 'local', cwd: PROJECT_ROOT, projectRoot: PROJECT_ROOT, cols: 80, rows: 20 },
    });
    assert.ok(!openTerm.result.isError);
    const sid = openTerm.result.structuredContent.sessionId;
    assert.equal(openTerm.result.structuredContent.reused, false);
    assert.ok(openTerm.result.structuredContent.wsUrl.startsWith(domains[0]));

    // Second open for the same project (e.g. from another conversation or subdir) reuses same session
    const reopenTerm = await rpc('tools/call', {
      name: 'sidekick_term_open',
      arguments: {
        kind: 'local',
        cwd: join(PROJECT_ROOT, 'src'),
        projectRoot: PROJECT_ROOT,
        cols: 90,
        rows: 22,
      },
    });
    assert.ok(!reopenTerm.result.isError);
    assert.equal(reopenTerm.result.structuredContent.reused, true);
    assert.equal(reopenTerm.result.structuredContent.sessionId, sid);

    const listTerm = await rpc('tools/call', {
      name: 'sidekick_term_io',
      arguments: { action: 'list' },
    });
    assert.ok(!listTerm.result.isError);
    assert.equal(listTerm.result.structuredContent.sessions.length, 1);
    assert.ok(listTerm.result.structuredContent.sessions[0].projectRoot);

    // Multi-root conversations sharing roots or common parent project reuse the same 1 terminal,
    // while unrelated single-folder projects stay isolated
    baseDir = mkdtempSync(join(tmpdir(), 'sidekick-multi-'));
    const svcA = join(baseDir, 'svc-a');
    const svcB = join(baseDir, 'svc-b');
    const svcC = join(baseDir, 'svc-c');
    const svcD = join(baseDir, 'svc-d');
    const svcE = join(baseDir, 'svc-e');
    const otherSingle = join(baseDir, 'other-single');
    for (const d of [svcA, svcB, svcC, svcD, svcE, otherSingle]) mkdirSync(d, { recursive: true });
    const m1 = await rpc('tools/call', {
      name: 'sidekick_term_open',
      arguments: { kind: 'local', cwd: svcB, projectRoot: svcA, projectRoots: [svcA, svcB], cols: 80, rows: 20 },
    });
    const mSid = m1.result.structuredContent.sessionId;
    assert.equal(m1.result.structuredContent.reused, false);
    assert.notEqual(mSid, sid);

    // Overlapping subset with different primary root reuses same terminal
    const m2 = await rpc('tools/call', {
      name: 'sidekick_term_open',
      arguments: { kind: 'local', cwd: svcC, projectRoot: svcB, projectRoots: [svcB, svcC], cols: 80, rows: 20 },
    });
    assert.equal(m2.result.structuredContent.reused, true);
    assert.equal(m2.result.structuredContent.sessionId, mSid);

    // Disjoint multi-root inside same container dir (baseDir) reuses same terminal
    const m3 = await rpc('tools/call', {
      name: 'sidekick_term_open',
      arguments: { kind: 'local', cwd: svcE, projectRoot: svcD, projectRoots: [svcD, svcE], cols: 80, rows: 20 },
    });
    assert.equal(m3.result.structuredContent.reused, true);
    assert.equal(m3.result.structuredContent.sessionId, mSid);

    // Unrelated single-folder project under same parent does NOT collide
    const sOther = await rpc('tools/call', {
      name: 'sidekick_term_open',
      arguments: { kind: 'local', cwd: otherSingle, projectRoot: otherSingle, projectRoots: [otherSingle], cols: 80, rows: 20 },
    });
    assert.equal(sOther.result.structuredContent.reused, false);
    assert.notEqual(sOther.result.structuredContent.sessionId, mSid);

    await rpc('tools/call', { name: 'sidekick_term_io', arguments: { action: 'close', sessionId: mSid } });
    await rpc('tools/call', {
      name: 'sidekick_term_io',
      arguments: { action: 'close', sessionId: sOther.result.structuredContent.sessionId },
    });

    const closeTerm = await rpc('tools/call', {
      name: 'sidekick_term_io',
      arguments: { action: 'close', sessionId: sid },
    });
    assert.equal(closeTerm.result.structuredContent.closed, true);

    // SFTP local list over MCP
    const sftpLocal = await rpc('tools/call', {
      name: 'sidekick_sftp',
      arguments: { action: 'list_local', path: PROJECT_ROOT },
    });
    assert.ok(!sftpLocal.result.isError);
    assert.ok(sftpLocal.result.structuredContent.entries.some((e) => e.name === 'package.json'));
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    try { child.stdin.end(); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    if (baseDir) rmSync(baseDir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
  }
});

test('classifySshChunk and TerminalManager capture real SSH connection failure logs cleanly', async () => {
  const errRes = classifySshChunk('ssh: connect to host 192.168.1.22 port 22: Operation timed out\r\n');
  assert.equal(errRes.errorLines.length, 1);
  assert.equal(errRes.interactive, false);

  const okRes = classifySshChunk('Welcome to Ubuntu 24.04.2 LTS\r\ndev@web-01:~$ ');
  assert.equal(okRes.errorLines.length, 0);
  assert.equal(okRes.interactive, true);

  const pwRes = classifySshChunk('[sudo] password for dev: ');
  assert.equal(pwRes.interactive, true);

  // Connecting to closed loopback port transitions cleanly to failed with real logs
  const tm = new TerminalManager();
  try {
    const opened = await tm.openSession({
      kind: 'ssh',
      host: { label: 'Closed Local', hostname: '127.0.0.1', port: 1, username: 'test' },
    });
    assert.equal(opened.sshState, 'connecting');
    assert.ok(Array.isArray(opened.connLogs) && opened.connLogs.length >= 3);

    let polled = null;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 100));
      polled = tm.pollSession(opened.sessionId, 0);
      if (!polled.alive) break;
    }
    assert.equal(polled.alive, false);
    assert.equal(polled.sshState, 'failed');
    assert.ok(polled.connLogs.some((l) => l.status === 'error'));
  } finally {
    await tm.disposeAll();
  }
});

test('resolveTerminalDefaultCwd picks outer parent for 1-folder projects with subfolders and keeps folder 1 for multi-folder settings', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sidekick-term-cwd-')));
  const proj = join(base, 'monorepo');
  const be = join(proj, 'backend');
  const fe = join(proj, 'frontend');
  const other = join(base, 'other-repo');
  for (const d of [be, fe, other]) mkdirSync(d, { recursive: true });
  try {
    // 1 folder in project settings, workspaces contain subfolders -> outer parent (monorepo)
    assert.equal(
      resolveTerminalDefaultCwd({
        workspaces: [be, fe],
        configuredRoots: [proj],
        workspaceSource: 'inferred',
      }),
      proj,
    );
    assert.equal(
      resolveTerminalDefaultCwd({
        workspaces: [be],
        configuredRoots: [proj],
        workspaceSource: 'inferred',
      }),
      proj,
    );

    // >1 folders explicitly in project settings -> keep folder 1 (workspaces[0])
    assert.equal(
      resolveTerminalDefaultCwd({
        workspaces: [be, fe],
        configuredRoots: [be, fe],
        workspaceSource: 'meta',
      }),
      be,
    );

    // No host configuredRoots, auto-inferred sibling subfolders -> common parent (monorepo)
    assert.equal(
      resolveTerminalDefaultCwd({
        workspaces: [be, fe],
        configuredRoots: [],
        workspaceSource: 'inferred',
      }),
      proj,
    );

    // Manually pinned multi-root (not nested) -> keep folder 1
    assert.equal(
      resolveTerminalDefaultCwd({
        workspaces: [be, fe],
        configuredRoots: [],
        workspaceSource: 'pinned',
      }),
      be,
    );

    // Nested roots where one is ancestor of the other -> outermost ancestor
    assert.equal(
      resolveTerminalDefaultCwd({
        workspaces: [be, proj],
        configuredRoots: [],
        workspaceSource: 'pinned',
      }),
      proj,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
