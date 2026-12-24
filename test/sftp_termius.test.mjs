import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import {
  SftpManager,
  assertSafeArchiveEntries,
  modeToRwx,
  rightsToMode,
} from '../src/sftp.mjs';
import {
  buildGroupTree,
  collectGroupPaths,
  createHostsAndSftpController,
  filterSftpEntries,
  formatEta,
  formatSpeed,
  loadCollapsedGroups,
  modeBitsToObject,
  objectToModeOctal,
  parseGroupSegments,
  saveCollapsedGroups,
  sortSftpEntries,
  splitBreadcrumbSegments,
} from '../src/ui/hosts_sftp.mjs';

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}

function createInMemoryRemote(initialFiles = {}, { onExec = null } = {}) {
  const files = new Map();
  const dirs = new Set(['/']);
  const modes = new Map([['/', 0o755]]);

  const ensureDirs = (p) => {
    const parts = posix.normalize(p).split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += `/${parts[i]}`;
      dirs.add(cur);
    }
  };

  for (const [k, v] of Object.entries(initialFiles)) {
    const clean = posix.normalize(k);
    ensureDirs(clean);
    files.set(clean, Buffer.from(v));
    modes.set(clean, 0o644);
  }

  return {
    files,
    dirs,
    modes,
    client: {
      exec: onExec
        ? (cmd, cb) => {
            const stream = new EventEmitter();
            stream.stderr = new EventEmitter();
            cb(null, stream);
            setImmediate(async () => {
              try {
                const { stdout = '', stderr = '', code = 0 } = (await onExec(cmd)) || {};
                if (stdout) stream.emit('data', Buffer.from(stdout));
                if (stderr) stream.stderr.emit('data', Buffer.from(stderr));
                stream.emit('close', code);
              } catch (err) {
                stream.stderr.emit('data', Buffer.from(err.message));
                stream.emit('close', 1);
              }
            });
          }
        : undefined,
    },
    async exists(p) {
      const clean = posix.normalize(p);
      if (dirs.has(clean)) return 'd';
      if (files.has(clean)) return '-';
      return false;
    },
    async stat(p) {
      const clean = posix.normalize(p);
      if (dirs.has(clean)) return { isDirectory: true, isFile: false, size: 0, modifyTime: 1000 };
      if (files.has(clean)) {
        return { isDirectory: false, isFile: true, size: files.get(clean).length, modifyTime: 2000 };
      }
      throw new Error(`No such file: ${clean}`);
    },
    async mkdir(p) {
      const clean = posix.normalize(p);
      ensureDirs(`${clean}/x`);
      dirs.add(clean);
      if (!modes.has(clean)) modes.set(clean, 0o755);
    },
    async list(p) {
      const clean = posix.normalize(p);
      const prefix = clean === '/' ? '/' : `${clean}/`;
      const out = [];
      for (const d of dirs) {
        if (d !== clean && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
          out.push({
            name: d.slice(prefix.length),
            type: 'd',
            size: 0,
            modifyTime: 1000,
            rights: { user: 'rwx', group: 'r-x', other: 'r-x' },
          });
        }
      }
      for (const [f, buf] of files) {
        if (f.startsWith(prefix) && !f.slice(prefix.length).includes('/')) {
          out.push({
            name: f.slice(prefix.length),
            type: '-',
            size: buf.length,
            modifyTime: 2000,
            rights: { user: 'rw-', group: 'r--', other: 'r--' },
          });
        }
      }
      return out;
    },
    async chmod(p, mode) {
      modes.set(posix.normalize(p), mode);
    },
    async delete(p) {
      files.delete(posix.normalize(p));
    },
    createReadStream(p) {
      const clean = posix.normalize(p);
      if (!files.has(clean)) {
        const s = new Readable({ read() {} });
        setImmediate(() => s.emit('error', new Error(`Missing ${clean}`)));
        return s;
      }
      return Readable.from([files.get(clean)]);
    },
    createWriteStream(p) {
      const clean = posix.normalize(p);
      ensureDirs(clean);
      const chunks = [];
      const pt = new PassThrough();
      pt.on('data', (c) => chunks.push(c));
      pt.on('end', () => {
        files.set(clean, Buffer.concat(chunks));
        modes.set(clean, 0o644);
      });
      return pt;
    },
  };
}

async function waitForTransfer(sftp, transferId) {
  for (let i = 0; i < 100; i++) {
    const rec = sftp.getTransferProgress(transferId);
    if (['done', 'error', 'cancelled'].includes(rec.status)) return rec;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Transfer timed out');
}

test('Remote-to-Remote transfer streams files and folders directly between two hosts + conflict policies', async () => {
  const sftp = new SftpManager();
  try {
    const hostA = createInMemoryRemote({
      '/var/app/release.tar.gz': 'v2-payload',
      '/var/app/conf/env.txt': 'PORT=8080',
    });
    const hostB = createInMemoryRemote({
      '/opt/deploy/release.tar.gz': 'old-v1',
    });
    sftp.connections.set('connA', { connId: 'connA', client: hostA, lastUsed: Date.now() });
    sftp.connections.set('connB', { connId: 'connB', client: hostB, lastUsed: Date.now() });

    const conflicts = await sftp.checkConflicts({
      side: 'remote',
      connId: 'connB',
      dirPath: '/opt/deploy',
      names: ['release.tar.gz', 'missing.txt'],
    });
    assert.deepEqual(conflicts.conflicts, ['release.tar.gz']);

    // Keep Both ('rename') preserves .tar.gz compound extension -> release (1).tar.gz
    const keepBoth = sftp.startTransfer({
      srcConnId: 'connA',
      dstConnId: 'connB',
      direction: 'remote_to_remote',
      srcPath: '/var/app/release.tar.gz',
      dstPath: '/opt/deploy/release.tar.gz',
      conflictPolicy: 'rename',
    });
    const doneKeep = await waitForTransfer(sftp, keepBoth.transferId);
    assert.equal(doneKeep.status, 'done');
    assert.equal(hostB.files.get('/opt/deploy/release.tar.gz').toString(), 'old-v1');
    assert.equal(hostB.files.get('/opt/deploy/release (1).tar.gz').toString(), 'v2-payload');

    // Skip policy leaves existing destination untouched
    const skipped = sftp.startTransfer({
      srcConnId: 'connA',
      dstConnId: 'connB',
      direction: 'remote_to_remote',
      srcPath: '/var/app/release.tar.gz',
      dstPath: '/opt/deploy/release.tar.gz',
      conflictPolicy: 'skip',
    });
    await waitForTransfer(sftp, skipped.transferId);
    assert.equal(hostB.files.get('/opt/deploy/release.tar.gz').toString(), 'old-v1');

    // Directory relay copies nested tree
    const dirRelay = sftp.startTransfer({
      srcConnId: 'connA',
      dstConnId: 'connB',
      direction: 'remote_to_remote',
      srcPath: '/var/app',
      dstPath: '/opt/mirrored',
      isDir: true,
    });
    const doneDir = await waitForTransfer(sftp, dirRelay.transferId);
    assert.equal(doneDir.status, 'done');
    assert.equal(hostB.files.get('/opt/mirrored/conf/env.txt').toString(), 'PORT=8080');
  } finally {
    await sftp.disposeAll();
  }
});

test('Transfer queue supports pause, resume, retry, and clearTransfers', async () => {
  const sftp = new SftpManager();
  try {
    const slowStream = new PassThrough();
    let failFirst = true;
    const remote = createInMemoryRemote({ '/data/retry.txt': 'recovered-ok' });
    const origRead = remote.createReadStream.bind(remote);
    remote.createReadStream = (p) => {
      if (p === '/data/slow.bin') return slowStream;
      if (p === '/data/retry.txt' && failFirst) {
        failFirst = false;
        const bad = new Readable({ read() {} });
        setImmediate(() => bad.emit('error', new Error('Network glitch')));
        return bad;
      }
      return origRead(p);
    };
    remote.files.set('/data/slow.bin', Buffer.alloc(64, 1));
    sftp.connections.set('c1', { connId: 'c1', client: remote, lastUsed: Date.now() });

    const dir = mkdtempSync(join(tmpdir(), 'sk-sftp-q-'));
    try {
      const slow = sftp.startTransfer({
        connId: 'c1',
        direction: 'download',
        remotePath: '/data/slow.bin',
        localPath: join(dir, 'slow.bin'),
      });
      slowStream.write(Buffer.alloc(32, 1));
      await new Promise((r) => setTimeout(r, 15));
      const paused = sftp.pauseTransfer(slow.transferId);
      assert.equal(paused.status, 'paused');

      const resumed = sftp.resumeTransfer(slow.transferId);
      assert.equal(resumed.status, 'running');
      slowStream.end(Buffer.alloc(32, 2));
      const finishedSlow = await waitForTransfer(sftp, slow.transferId);
      assert.equal(finishedSlow.status, 'done');
      assert.equal(statSync(join(dir, 'slow.bin')).size, 64);

      // Failed transfer can be retried cleanly
      const flaky = sftp.startTransfer({
        connId: 'c1',
        direction: 'download',
        remotePath: '/data/retry.txt',
        localPath: join(dir, 'retry.txt'),
      });
      const failed = await waitForTransfer(sftp, flaky.transferId);
      assert.equal(failed.status, 'error');
      sftp.retryTransfer(flaky.transferId);
      const retried = await waitForTransfer(sftp, flaky.transferId);
      assert.equal(retried.status, 'done');
      assert.equal(readFileSync(join(dir, 'retry.txt'), 'utf-8'), 'recovered-ok');

      const afterClear = sftp.clearTransfers();
      assert.equal(afterClear.transfers.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await sftp.disposeAll();
  }
});

test('Permissions helpers, recursive chmod (skipping symlinks), duplicate copy, and archive compress/extract + Zip-Slip guard', async () => {
  assert.equal(rightsToMode({ user: 'rws', group: 'r-s', other: 'r-t' }), 0o7755);
  assert.equal(modeToRwx(0o4755), 'rwsr-xr-x');
  const bits = modeBitsToObject(0o2750);
  assert.equal(bits.sgid, true);
  assert.equal(bits.ur, true);
  assert.equal(bits.or, false);
  assert.equal(objectToModeOctal(bits), '2750');

  assert.throws(() => assertSafeArchiveEntries('safe/file.txt\n../../etc/passwd\n'), /Unsafe path/);
  assert.throws(() => assertSafeArchiveEntries('/etc/shadow\n'), /Unsafe path/);
  assert.doesNotThrow(() => assertSafeArchiveEntries('folder/\nfolder/notes.md\n'));

  const sftp = new SftpManager();
  const dir = mkdtempSync(join(tmpdir(), 'sk-sftp-arch-'));
  try {
    const sub = join(dir, 'project');
    const outside = join(dir, 'outside.txt');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'hello.txt'), 'hello termius parity');
    writeFileSync(outside, 'keep-600', { mode: 0o600 });
    symlinkSync(outside, join(sub, 'link-out'));

    // Recursive local chmod updates folder + file, but skips symlinks
    await sftp.chmod({ side: 'local', targetPath: sub, mode: '0755', recursive: true });
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(sub, 'hello.txt')).mode & 0o777, 0o755);
      assert.equal(statSync(outside).mode & 0o777, 0o600);
    }

    // Duplicate local file
    const dup = await sftp.copy({
      side: 'local',
      srcPath: join(sub, 'hello.txt'),
      dstPath: join(sub, 'hello.txt'),
    });
    assert.ok(existsSync(dup.path));
    assert.match(dup.path, /hello copy\.txt$/);

    // Local compress & extract (.tar.gz)
    const arch = await sftp.compress({
      side: 'local',
      cwd: dir,
      names: ['project'],
      archiveName: 'bundle.tar.gz',
    });
    assert.ok(existsSync(arch.path));

    const unpackDir = join(dir, 'unpacked');
    await sftp.extract({ side: 'local', archivePath: arch.path, destDir: unpackDir });
    assert.equal(readFileSync(join(unpackDir, 'project', 'hello.txt'), 'utf-8'), 'hello termius parity');

    // Remote archive exec quotes dangerous names and blocks Zip-Slip
    const execCalls = [];
    const remote = createInMemoryRemote(
      {},
      {
        onExec: (cmd) => {
          execCalls.push(cmd);
          if (cmd.startsWith('tar -tf')) return { stdout: '../evil.sh\n', code: 0 };
          return { stdout: '', code: 0 };
        },
      },
    );
    sftp.connections.set('r1', { connId: 'r1', client: remote, lastUsed: Date.now() });
    await sftp.compress({
      side: 'remote',
      connId: 'r1',
      cwd: '/srv/app',
      names: ["weird 'name'; echo pwned"],
      archiveName: 'safe.tar.gz',
    });
    assert.match(execCalls[0], /'weird '\\''name'\\''; echo pwned'/);
    await assert.rejects(
      () => sftp.extract({ side: 'remote', connId: 'r1', archivePath: '/srv/app/bad.tar.gz', destDir: '/srv/app' }),
      /Unsafe path/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await sftp.disposeAll();
  }
});

test('SFTP UI helpers and dual-pane DOM controller (sorting, dotfiles, multi-select, endpoints, terminal jump)', { skip: !JSDOM && 'jsdom missing' }, async () => {
  const sample = [
    { name: '.env', path: '/app/.env', type: 'file', size: 120, mtime: 300 },
    { name: 'file10.txt', path: '/app/file10.txt', type: 'file', size: 50, mtime: 100 },
    { name: 'file2.txt', path: '/app/file2.txt', type: 'file', size: 900, mtime: 200 },
    { name: 'src', path: '/app/src', type: 'dir', size: 0, mtime: 50 },
  ];
  assert.deepEqual(
    filterSftpEntries(sample, { showHidden: false, filterQuery: 'file' }).map((e) => e.name),
    ['file10.txt', 'file2.txt'],
  );
  assert.deepEqual(
    sortSftpEntries(sample, 'name', 'ascending').map((e) => e.name),
    ['src', '.env', 'file2.txt', 'file10.txt'],
  );
  assert.deepEqual(
    sortSftpEntries(sample, 'size', 'descending').map((e) => e.name),
    ['src', 'file2.txt', '.env', 'file10.txt'],
  );
  assert.deepEqual(splitBreadcrumbSegments('/var/www/html'), [
    { label: '/', path: '/' },
    { label: 'var', path: '/var' },
    { label: 'www', path: '/var/www' },
    { label: 'html', path: '/var/www/html' },
  ]);
  assert.equal(formatSpeed(2 * 1024 * 1024), '2.0 MB/s');
  assert.equal(formatEta(75), '1m 15s left');

  const dom = new JSDOM('<!doctype html><html><body><div id="viewerBody"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const g = globalThis;
  const prev = { window: g.window, document: g.document, localStorage: g.localStorage };
  g.window = dom.window;
  g.document = dom.window.document;
  g.localStorage = dom.window.localStorage;

  try {
    let activeTab = null;
    const sshJumpCalls = [];
    let lastMenu = null;
    const body = dom.window.document.getElementById('viewerBody');

    const ctrl = createHostsAndSftpController({
      callTool: async (name, args) => {
        if (name === 'sidekick_ssh_hosts' && args.action === 'list') {
          return {
            hosts: [
              { id: 'h1', label: 'Prod A', hostname: '10.0.0.1', port: 22, protocol: 'ssh' },
              { id: 'h2', label: 'Staging B', hostname: '10.0.0.2', port: 22, protocol: 'ssh' },
            ],
            snippets: [],
            sshKeys: [],
          };
        }
        if (name === 'sidekick_sftp') {
          if (args.action === 'connect') return { connId: `conn_${args.hostId}`, cwd: '/srv/www' };
          if (args.action === 'list_local') {
            return {
              path: '/Users/dev/app',
              parent: '/Users/dev',
              entries: [
                { name: '.git', path: '/Users/dev/app/.git', type: 'dir', size: 0, mtime: 10 },
                { name: 'index.js', path: '/Users/dev/app/index.js', type: 'file', size: 512, mtime: 20, mode: 0o644 },
              ],
            };
          }
          if (args.action === 'list_remote') {
            return {
              path: args.path || '/srv/www',
              parent: '/srv',
              entries: sample,
            };
          }
          if (args.action === 'check_conflicts') return { conflicts: ['index.js'] };
        }
        return {};
      },
      ICONS: { folderClosed: '📁', folderAdd: '+', refresh: '↻', clear: '✕' },
      fileIconSvg: () => '📄',
      getWorkspace: () => '/Users/dev/app',
      showToast: () => {},
      openSshTerminal: (host, opts) => sshJumpCalls.push({ host, opts }),
      openLocalTerminal: () => {},
      openContextMenu: (_anchor, items) => {
        lastMenu = items;
      },
      openSftpTabInWorkbench: (host, sftp) => {
        activeTab = { kind: 'sftp', host, sftp };
        return activeTab;
      },
      openRemoteFile: () => {},
      rerenderSidebar: () => {},
      rerenderViewer: () => {
        if (activeTab) ctrl.renderSftpTabBody(activeTab, body);
      },
    });

    await ctrl.loadHosts();
    await ctrl.openSftpForHost({ id: 'h1', label: 'Prod A', hostname: '10.0.0.1', port: 22, protocol: 'ssh' });
    ctrl.renderSftpTabBody(activeTab, body);

    // Endpoint dropdowns allow switching Left pane to Staging B (Remote-to-Remote)
    const leftSelect = body.querySelector('[data-sftp-endpoint="left"]');
    assert.ok(leftSelect.querySelector('option[value="h2"]'));

    // Toggle hidden files hides .env on right pane (excluding pinned '..' parent row)
    assert.equal(body.querySelectorAll('[data-sftp-tbody="right"] tr.sftp-row:not(.sftp-parent-row)').length, 4);
    body.querySelector('[data-sftp-hidden-toggle="right"]').click();
    assert.equal(body.querySelectorAll('[data-sftp-tbody="right"] tr.sftp-row:not(.sftp-parent-row)').length, 3);

    // Clicking a folder breadcrumb jumps directly to that folder; clicking empty bar switches to text input
    const srvCrumb = body.querySelector('[data-sftp-crumb-slot="right"][data-sftp-crumb-path="/srv"]');
    assert.ok(srvCrumb, 'folder breadcrumb button exists');
    srvCrumb.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(activeTab.sftp.panes.right.path, '/srv');

    const crumbsBar = body.querySelector('[data-sftp-edit-path="right"]');
    crumbsBar.click();
    const pathInp = body.querySelector('[data-sftp-path-input="right"]');
    assert.ok(pathInp, 'clicking outside folder chips switches path bar into text input');
    assert.equal(pathInp.value, '/srv/');
    pathInp.value = '/srv/www/';
    pathInp.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(activeTab.sftp.panes.right.path, '/srv/www');
    assert.ok(body.querySelector('[data-sftp-edit-path="right"]'), 'returns to folder breadcrumbs after Enter');

    // Sortable column header sets aria-sort and reorders rows in place
    const sizeSortBtn = body.querySelector('[data-sftp-sort-slot="right"][data-sftp-sort-col="size"]');
    sizeSortBtn.click();
    assert.equal(sizeSortBtn.closest('th').getAttribute('aria-sort'), 'ascending');
    sizeSortBtn.click();
    assert.equal(sizeSortBtn.closest('th').getAttribute('aria-sort'), 'descending');

    // Open in Terminal Here jumps to active remote folder
    body.querySelector('[data-sftp-open-term="right"]').click();
    assert.equal(sshJumpCalls.length, 1);
    assert.equal(sshJumpCalls[0].opts.cwd, '/srv/www');

    // Multi-select header checkbox reveals batch toolbar
    const checkAll = body.querySelector('[data-sftp-all-check="right"]');
    checkAll.checked = true;
    checkAll.dispatchEvent(new dom.window.Event('change'));
    assert.ok(body.querySelector('[data-sftp-batch-xfer="right"]'));

    // Right-click context menu populates Termius-style actions on file/folder rows
    const firstRow = body.querySelector('[data-sftp-tbody="right"] tr.sftp-row:not(.sftp-parent-row)');
    firstRow.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true }));
    assert.ok(lastMenu.some((i) => i.label === 'Open in Terminal Here'));
    assert.ok(lastMenu.some((i) => /Permissions/.test(i.label)));
    assert.ok(lastMenu.some((i) => /Compress/.test(i.label)));

    // Resizable sash adjusts panel split width and resets on double-click
    const sash = body.querySelector('[data-sftp-sash]');
    assert.ok(sash, 'resizable sash rendered between panes');
    sash.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert.equal(activeTab.sftp.splitPct, 53);
    assert.equal(dom.window.localStorage.getItem('sidekick_sftp_split_pct'), '53');
    sash.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    assert.equal(activeTab.sftp.splitPct, 50);

    // Transferring conflicting file opens conflict resolution prompt
    body.querySelector('[data-sftp-xfer-slot="left"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(body.querySelector('[data-sftp-conflict-act="overwrite"]'));
    assert.ok(body.querySelector('[data-sftp-conflict-act="rename"]'));
    assert.ok(body.querySelector('[data-sftp-conflict-act="skip"]'));
  } finally {
    g.window = prev.window;
    g.document = prev.document;
    g.localStorage = prev.localStorage;
    dom.window.close();
  }
});

test('Hosts & Snippets nested group tree, datalist paths, and collapsed persistence', async (t) => {
  assert.deepEqual(parseGroupSegments('Termius / BKPM / Prod'), ['Termius', 'BKPM', 'Prod']);
  assert.deepEqual(parseGroupSegments('///'), ['General']);

  const tree = buildGroupTree(
    [
      { id: '1', title: 'z-cmd', group: 'Termius/BKPM' },
      { id: '2', title: 'a-cmd', group: 'Termius/BKPM' },
      { id: '3', title: 'root-cmd', group: 'Termius' },
      { id: '4', title: 'gen-cmd', group: '' },
    ],
    { getLabel: (x) => x.title },
  );
  assert.equal(tree.totalCount, 4);
  assert.deepEqual(
    tree.children.map((c) => `${c.name}:${c.totalCount}`),
    ['General:1', 'Termius:3'],
  );
  assert.deepEqual(
    tree.children[1].children.map((c) => `${c.name}:${c.totalCount}`),
    ['BKPM:2'],
  );
  assert.deepEqual(
    tree.children[1].children[0].items.map((x) => x.title),
    ['a-cmd', 'z-cmd'],
  );
  assert.deepEqual(
    collectGroupPaths([{ group: 'Termius/BKPM' }, { group: 'General' }]),
    ['General', 'Termius', 'Termius/BKPM'],
  );

  // Storage round-trip
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v)),
  };
  saveCollapsedGroups(new Set(['__snippkg__:Termius', '__hosts__']), fakeStorage);
  assert.deepEqual([...loadCollapsedGroups(fakeStorage)], ['__snippkg__:Termius', '__hosts__']);

  if (!JSDOM) {
    t.skip('jsdom not installed');
    return;
  }
  const dom = new JSDOM('<div id="sidebar"></div>', { url: 'http://localhost/' });
  const g = globalThis;
  const prev = { window: g.window, document: g.document, localStorage: g.localStorage };
  g.window = dom.window;
  g.document = dom.window.document;
  g.localStorage = dom.window.localStorage;
  try {
    const sidebar = dom.window.document.getElementById('sidebar');
    const ctrl = createHostsAndSftpController({
      callTool: async (name, args) => {
        if (name === 'sidekick_ssh_hosts' && args.action === 'list') {
          return {
            hosts: [
              { id: 'h1', label: 'SERVER 6', hostname: '192.168.1.6', group: 'TRASPAC/Prod', source: 'local' },
              { id: 'h2', label: 'SERVER 12', hostname: '192.168.1.12', group: 'TRASPAC/Dev', source: 'local' },
            ],
            snippets: [
              { id: 's1', title: 'Engagment Dev', command: 'cd /var/www', group: 'General' },
              { id: 's2', title: 'BKPM Logs', command: 'tail -f app.log', group: 'Termius/BKPM' },
            ],
            sshKeys: [],
          };
        }
        return { tunnels: [] };
      },
      showToast: () => {},
      ICONS: { chevronDown: 'v', chevronRight: '>', plus: '+', refresh: 'r', clear: 'x' },
      rerenderSidebar: () => ctrl.renderHostsBody(sidebar),
    });

    await ctrl.loadHosts();
    ctrl.renderHostsBody(sidebar);

    // Distinct Hosts and Snippets top-level headers without icons (like other sidebar sections)
    const rootHeaders = [...sidebar.querySelectorAll('.hosts-root-header')];
    assert.deepEqual(
      rootHeaders.map((el) => el.dataset.hostGroup),
      ['__hosts__', '__snippets__'],
    );
    assert.equal(sidebar.querySelectorAll('.hosts-root-header .hosts-group-icon').length, 0);

    // Indentation and guides come from --depth (src/ui/tree.css): an item sits one level below its folder
    const bkpmFolder = sidebar.querySelector('[data-host-group="__snippkg__:Termius/BKPM"]');
    assert.equal(bkpmFolder.style.getPropertyValue('--depth'), '1');
    const bkpmItem = sidebar.querySelector('[data-snip-id="s2"]');
    assert.equal(bkpmItem.style.getPropertyValue('--depth'), '2');
    assert.ok(bkpmItem.classList.contains('sk-row'));

    // Nested folder hierarchy with depth variables
    const subgroups = [...sidebar.querySelectorAll('.hosts-subgroup')].map((el) => ({
      key: el.dataset.hostGroup,
      depth: el.style.getPropertyValue('--depth'),
    }));
    assert.deepEqual(subgroups, [
      { key: '__hostgrp__:TRASPAC', depth: '0' },
      { key: '__hostgrp__:TRASPAC/Dev', depth: '1' },
      { key: '__hostgrp__:TRASPAC/Prod', depth: '1' },
      { key: '__snippkg__:General', depth: '0' },
      { key: '__snippkg__:Termius', depth: '0' },
      { key: '__snippkg__:Termius/BKPM', depth: '1' },
    ]);

    // Collapsing a folder persists to localStorage and hides nested items
    sidebar.querySelector('[data-host-group="__snippkg__:Termius"]').click();
    assert.equal(sidebar.querySelector('[data-host-group="__snippkg__:Termius/BKPM"]'), null);
    assert.ok(loadCollapsedGroups(dom.window.localStorage).has('__snippkg__:Termius'));

    // Search filter temporarily reveals matching items inside collapsed folders
    const qInput = sidebar.querySelector('#hostQuickInput');
    qInput.value = 'BKPM';
    qInput.dispatchEvent(new dom.window.Event('input'));
    assert.ok(sidebar.querySelector('[data-snip-id="s2"]'));
    qInput.value = '';
    qInput.dispatchEvent(new dom.window.Event('input'));

    // Group "+" quick-add prefills the Group field
    sidebar.querySelector('[data-host-add-group="TRASPAC/Prod"]').click();
    assert.equal(sidebar.querySelector('#hfGroup').value, 'TRASPAC/Prod');
  } finally {
    g.window = prev.window;
    g.document = prev.document;
    g.localStorage = prev.localStorage;
    dom.window.close();
  }
});

test('remote save and recursive chmod fail loudly when stat fails', async () => {
  const remote = createInMemoryRemote({ '/dir/a.txt': 'old' });
  const manager = new SftpManager();
  manager._getConn = () => ({ client: remote });
  remote.put = async (data, p) => remote.files.set(p, data);
  const stat = remote.stat;
  remote.stat = async () => {
    throw new Error('Permission denied');
  };

  const save = () =>
    manager.writeRemoteFile({ connId: 'c', remotePath: '/dir/a.txt', content: 'new', expectedMtime: 2000 });
  await assert.rejects(save(), /Could not check the remote file/);
  assert.equal(String(remote.files.get('/dir/a.txt')), 'old');
  await assert.rejects(
    manager.chmod({ side: 'remote', connId: 'c', targetPath: '/dir', mode: '755', recursive: true }),
    /Permission denied/,
  );

  // A file deleted on the server can still be saved again.
  remote.files.delete('/dir/a.txt');
  remote.stat = stat;
  await save();
  assert.equal(String(remote.files.get('/dir/a.txt')), 'new');
});
