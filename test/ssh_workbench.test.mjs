import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, symlinkSync, chmodSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostsAndSftpController } from '../src/ui/hosts_sftp.mjs';
import { SftpManager, isSftpPermissionError, isSudoAuthError } from '../src/sftp.mjs';
import {
  buildOscOpenCommand,
  formatRemoteOpenError,
  isSftpConnError,
  parseNanoFileCommand,
  parseSkeditCommand,
  parseSkeditOsc,
} from '../src/ui/terminal_copy.mjs';

const require = createRequire(import.meta.url);
let JSDOM = null;
try {
  ({ JSDOM } = require('jsdom'));
} catch {
  // jsdom unavailable
}

test('SSH Hosts sidebar exposes subtabs, password visibility toggle, and Test Connection probe', async (t) => {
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
    const calls = [];
    const ctrl = createHostsAndSftpController({
      callTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'sidekick_ssh_hosts' && args.action === 'list') {
          return {
            hosts: [
              {
                id: 'h1',
                label: 'prod-api',
                hostname: '10.20.1.14',
                port: 22,
                username: 'ubuntu',
                group: 'Production',
                source: 'local',
                hasPassword: true,
                portForwards: [{ type: 'local', bindPort: 5432, destHost: '127.0.0.1', destPort: 5432 }],
              },
            ],
            snippets: [{ id: 's1', title: 'Logs', command: 'docker logs api', group: 'General' }],
            sshKeys: ['~/.ssh/id_ed25519'],
          };
        }
        if (name === 'sidekick_ssh_hosts' && args.action === 'test_connection') {
          return { ok: true, durationMs: 12, target: 'ubuntu@10.20.1.14:22', via: 'bastion' };
        }
        return { tunnels: [] };
      },
      ICONS: { chevronDown: 'v', chevronRight: '>', plus: '+', refresh: 'r', clear: 'x', ellipsis: '...' },
      getHostSessionStates: () => new Map([['h1', { state: 'connected' }]]),
      rerenderSidebar: () => ctrl.renderHostsBody(sidebar),
      showToast: () => {},
    });

    await ctrl.loadHosts();
    ctrl.renderHostsBody(sidebar);

    // Live session strip + dot rendered on connected host card
    const card = sidebar.querySelector('[data-host-id="h1"]');
    assert.ok(card.classList.contains('is-live'));
    assert.ok(card.querySelector('.hosts-dot.is-live'));

    // Subtabs filter between Tunnels and All
    sidebar.querySelector('[data-hosts-subtab="tunnels"]').click();
    assert.ok(sidebar.querySelector('.hosts-tunnel-group'));
    assert.equal(sidebar.querySelector('[data-host-group="__snippets__"]'), null);
    sidebar.querySelector('[data-hosts-subtab="all"]').click();
    assert.ok(sidebar.querySelector('[data-host-group="__hosts__"]'));
    assert.ok(sidebar.querySelector('[data-host-group="__snippets__"]'));

    // Edit form has eye-toggle password + Test Connection probe
    ctrl.openEditHostById('h1');
    const pwInput = sidebar.querySelector('#hfPassword');
    assert.equal(pwInput.getAttribute('type'), 'password');
    assert.ok(sidebar.querySelector('#hfClearPassword'), 'uses explicit Clear saved password checkbox instead of instant button');
    assert.equal(sidebar.querySelector('#hostClearPw'), null);
    pwInput.value = 'secret123';
    sidebar.querySelector('#btnHostTogglePassword').click();
    assert.equal(sidebar.querySelector('#hfPassword').getAttribute('type'), 'text');
    assert.equal(sidebar.querySelector('#hfPassword').value, 'secret123');

    sidebar.querySelector('#btnHostTestForm').click();
    await new Promise((r) => setTimeout(r, 20));
    const probeCall = calls.find((c) => c.args?.action === 'test_connection');
    assert.ok(probeCall, 'called test_connection action');
    assert.equal(probeCall.args.password, 'secret123', 'test_connection sends typed password');
    assert.match(sidebar.querySelector('.db-form-test-status.is-ok').textContent, /12 ms/);
    assert.equal(sidebar.querySelector('#hfPassword').value, 'secret123', 'typed password survives Test Connection rerenders');

    sidebar.querySelector('#hostForm').dispatchEvent(
      new dom.window.Event('submit', { cancelable: true, bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const saveCall = calls.find((c) => c.args?.action === 'save');
    assert.ok(saveCall, 'Save Host submits after Test Connection');
    assert.equal(saveCall.args.password, 'secret123', 'Save Host preserves typed password after Test Connection');
  } finally {
    g.window = prev.window;
    g.document = prev.document;
    g.localStorage = prev.localStorage;
    dom.window.close();
  }
});

test('SFTP auth prompt offers Save password checkbox and persists secret on connect', async (t) => {
  if (!JSDOM) {
    t.skip('jsdom not installed');
    return;
  }
  const dom = new JSDOM('<div id="sidebar"></div><div id="viewer"></div>', { url: 'http://localhost/' });
  const g = globalThis;
  const prev = { window: g.window, document: g.document, localStorage: g.localStorage };
  g.window = dom.window;
  g.document = dom.window.document;
  g.localStorage = dom.window.localStorage;
  try {
    const sidebar = dom.window.document.getElementById('sidebar');
    const viewer = dom.window.document.getElementById('viewer');
    const calls = [];
    const hostRec = {
      id: 'h22',
      label: 'SERVER 22',
      hostname: '192.168.1.22',
      port: 22,
      username: 'traspac',
      group: 'TRASPAC',
      source: 'local',
      protocol: 'ssh',
      tags: ['prod'],
      hasPassword: false,
      portForwards: [],
    };
    let embTab = null;
    const ctrl = createHostsAndSftpController({
      callTool: async (name, args) => {
        calls.push({ name, args });
        if (name === 'sidekick_ssh_hosts' && args.action === 'list') {
          return { hosts: [hostRec], snippets: [], sshKeys: [], keychainAvailable: true };
        }
        if (name === 'sidekick_ssh_hosts' && args.action === 'save') {
          const saved = { ...hostRec, hasPassword: true };
          return { saved, hosts: [saved] };
        }
        if (name === 'sidekick_sftp' && args.action === 'connect') {
          if (!args.password) throw new Error('All configured authentication methods failed');
          return { connId: 'sftp_1', cwd: '/home/traspac', hostLabel: 'SERVER 22' };
        }
        if (name === 'sidekick_sftp' && args.action === 'ls') {
          return { path: '/home/traspac', parent: '/home', entries: [] };
        }
        if (name === 'sidekick_file_tree') {
          return { entries: [] };
        }
        return { tunnels: [] };
      },
      ICONS: { chevronDown: 'v', chevronRight: '>', plus: '+', refresh: 'r', clear: 'x', ellipsis: '...' },
      getWorkspace: () => '/tmp',
      rerenderSidebar: () => ctrl.renderHostsBody(sidebar),
      rerenderViewer: () => {
        if (embTab) ctrl.renderSftpTabBody(embTab, viewer);
      },
      showToast: () => {},
    });

    await ctrl.loadHosts();
    embTab = ctrl.createEmbeddedSftpTab(hostRec);
    await ctrl.connectEmbeddedSftpTab(embTab);
    ctrl.renderSftpTabBody(embTab, viewer);

    const pwInput = viewer.querySelector('#sftpAuthPw_right');
    const saveChk = viewer.querySelector('#sftpSavePw_right');
    assert.ok(pwInput, 'renders SFTP password input');
    assert.ok(saveChk, 'renders Save password checkbox');
    assert.equal(saveChk.checked, true, 'Save password is checked by default');

    pwInput.value = 'top-secret';
    viewer.querySelector('[data-sftp-pw-toggle="right"]').click();
    assert.equal(viewer.querySelector('#sftpAuthPw_right').value, 'top-secret');
    assert.equal(viewer.querySelector('#sftpSavePw_right').checked, true);

    viewer.querySelector('[data-sftp-auth-form="right"]').dispatchEvent(
      new dom.window.Event('submit', { cancelable: true, bubbles: true }),
    );
    await new Promise((r) => setTimeout(r, 30));

    const sftpConnectWithPw = calls.find((c) => c.name === 'sidekick_sftp' && c.args.action === 'connect' && c.args.password === 'top-secret');
    assert.ok(sftpConnectWithPw, 'retries SFTP connect with entered password');
    const saveCall = calls.find((c) => c.name === 'sidekick_ssh_hosts' && c.args.action === 'save');
    assert.ok(saveCall, 'persists entered password back to saved host');
    assert.equal(saveCall.args.id, 'h22');
    assert.equal(saveCall.args.password, 'top-secret');
    assert.equal(ctrl.getHosts()[0].hasPassword, true);
  } finally {
    g.window = prev.window;
    g.document = prev.document;
    g.localStorage = prev.localStorage;
    dom.window.close();
  }
});

test('server.mjs registers test_connection action on sidekick_ssh_hosts and ssh_tab exposes Unified Workbench controls', () => {
  const serverSrc = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf-8');
  const sshTabSrc = readFileSync(new URL('../src/ui/ssh_tab.mjs', import.meta.url), 'utf-8');
  const hostsSrc = readFileSync(new URL('../src/ui/hosts_sftp.mjs', import.meta.url), 'utf-8');
  const appSrc = readFileSync(new URL('../src/ui/app.mjs', import.meta.url), 'utf-8');
  const sftpSrc = readFileSync(new URL('../src/sftp.mjs', import.meta.url), 'utf-8');
  assert.ok(serverSrc.includes("'test_connection'"));
  assert.ok(sftpSrc.includes('tryKeyboard = true'));
  assert.ok(sftpSrc.includes("client.on('keyboard-interactive'"));
  assert.ok(sshTabSrc.includes('data-ssh-wb-mode="terminal"'));
  assert.ok(sshTabSrc.includes('data-ssh-wb-mode="sftp"'));
  assert.ok(sshTabSrc.includes('data-ssh-wb-mode="tunnels"'));
  assert.ok(sshTabSrc.includes('data-ssh-wb-mode="config"'));
  assert.ok(sshTabSrc.includes('data-ssh-wb-sftp-below'));
  assert.ok(sshTabSrc.includes('data-ssh-wb-rail'));
  assert.ok(sshTabSrc.includes('railOpen: false'));
  assert.ok(sshTabSrc.includes('data-ssh-wb-sftp-sash'));
  assert.ok(sshTabSrc.includes('Enter & save SSH password'));
  assert.ok(appSrc.includes('loadHosts({ force: true, silent: true })'));
  assert.ok(hostsSrc.includes('data-sftp-pw-toggle='));
  const cssSrc = readFileSync(new URL('../src/ui/styles.css', import.meta.url), 'utf-8');
  assert.match(cssSrc, /\.ssh-panes\.split-h\s*\{\s*flex-direction:\s*row;/);
  assert.match(cssSrc, /\.ssh-panes\.split-v\s*\{\s*flex-direction:\s*column;/);
  assert.ok(sshTabSrc.includes('registerOscHandler(777'));
  assert.ok(appSrc.includes('openRemoteFile: (opts) => openRemoteFile(opts)'));
});

test('nano & skedit helpers parse commands, build safe OSC 777 commands, and validate OSC payloads', () => {
  assert.deepEqual(parseNanoFileCommand('nano .env'), { target: '.env', line: null, isSudo: false });
  assert.deepEqual(parseNanoFileCommand('nano -w +42 "my config.yaml"'), {
    target: 'my config.yaml',
    line: 42,
    isSudo: false,
  });
  assert.deepEqual(parseNanoFileCommand('sudo -u root nano /etc/nginx/nginx.conf'), {
    target: '/etc/nginx/nginx.conf',
    line: null,
    isSudo: true,
  });
  assert.equal(parseNanoFileCommand('nano'), null);
  assert.equal(parseNanoFileCommand('nano -w'), null);
  assert.equal(parseNanoFileCommand('nano a.txt && ls'), null);
  assert.equal(parseNanoFileCommand('nano "unclosed'), null);
  assert.equal(parseNanoFileCommand('nano $(whoami)'), null);

  assert.deepEqual(parseSkeditCommand('skedit ~/.ssh/config'), {
    target: '~/.ssh/config',
    line: null,
    isSudo: false,
  });
  assert.deepEqual(parseSkeditCommand('skedit +12 app.mjs'), {
    target: 'app.mjs',
    line: 12,
    isSudo: false,
  });
  assert.equal(parseSkeditCommand('skedit'), null);

  const relCmd = buildOscOpenCommand("a'b.env", { line: 9 });
  assert.match(relCmd, /__skp='a'\\''b\.env'/);
  assert.match(relCmd, /\\033\]777;skedit;9;%s\\007/);
  const homeCmd = buildOscOpenCommand('~/.env');
  assert.match(homeCmd, /__skp="\$HOME\/"'\.env'/);

  assert.deepEqual(parseSkeditOsc('skedit;/var/www/.env'), { remotePath: '/var/www/.env', line: null, mode: 'edit' });
  assert.deepEqual(parseSkeditOsc('skedit;42;/var/www/a;b.js'), { remotePath: '/var/www/a;b.js', line: 42, mode: 'edit' });
  assert.deepEqual(parseSkeditOsc('skedit;ro;/etc/hosts'), { remotePath: '/etc/hosts', line: null, mode: 'ro' });
  assert.deepEqual(parseSkeditOsc('skedit;ro;12;/etc/hosts'), { remotePath: '/etc/hosts', line: 12, mode: 'ro' });
  assert.deepEqual(parseSkeditOsc('skedit;missing;/tmp/new.txt'), { remotePath: '/tmp/new.txt', line: null, mode: 'missing' });
  assert.equal(parseSkeditOsc('skedit;relative/path.env'), null);
  assert.equal(parseSkeditOsc('skedit;/bad\npath'), null);
  assert.equal(parseSkeditOsc('other;/var/www/.env'), null);

  assert.match(formatRemoteOpenError('/etc/secret', 'Permission denied'), /try sudo nano/);
  assert.match(formatRemoteOpenError('/tmp/nope.txt', 'No such file'), /File not found: nope\.txt/);
  assert.match(formatRemoteOpenError('/tmp/dir', 'Only regular files can be opened'), /not a regular file/);
  assert.equal(
    formatRemoteOpenError('/tmp/big.log', 'File is larger than 5 MB; download it instead'),
    'File is larger than 5 MB; download it instead',
  );
  assert.equal(isSftpConnError('Unknown connection id'), true);
  assert.equal(isSftpConnError('Connection lost'), true);
  assert.equal(isSftpConnError('Permission denied'), false);
});

test('buildOscOpenCommand handles real filesystem edge cases in POSIX sh', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'skedit-test-'));
  const realDir = realpathSync(dir);
  const runSh = (target, line = null) =>
    execFileSync('/bin/sh', ['-c', buildOscOpenCommand(target, { line })], {
      cwd: realDir,
      encoding: 'utf-8',
    });
  try {
    const rwFile = join(realDir, "a'b config.txt");
    writeFileSync(rwFile, 'hello');
    const rwOut = runSh("a'b config.txt", 7);
    assert.equal(rwOut, `\x1b]777;skedit;7;${rwFile}\x07`);
    assert.deepEqual(parseSkeditOsc(rwOut.slice(6, -1)), {
      remotePath: rwFile,
      line: 7,
      mode: 'edit',
    });

    const roFile = join(realDir, 'readonly.conf');
    writeFileSync(roFile, 'ro');
    chmodSync(roFile, 0o444);
    const roOut = runSh(roFile);
    assert.deepEqual(parseSkeditOsc(roOut.slice(6, -1)), {
      remotePath: roFile,
      line: null,
      mode: 'ro',
    });

    const missingOut = runSh('./new-file.env', 3);
    assert.deepEqual(parseSkeditOsc(missingOut.slice(6, -1)), {
      remotePath: join(realDir, 'new-file.env'),
      line: 3,
      mode: 'missing',
    });

    const noParentOut = runSh('nope-dir/file.txt');
    assert.match(noParentOut, /parent directory does not exist/);

    const subDir = join(realDir, 'folder');
    mkdirSync(subDir);
    assert.match(runSh('folder'), /is a directory/);

    const brokenLink = join(realDir, 'broken');
    symlinkSync(join(realDir, 'ghost-target'), brokenLink);
    assert.match(runSh('broken'), /broken symlink/);

    const validLink = join(realDir, 'valid-link');
    symlinkSync(rwFile, validLink);
    assert.equal(runSh('valid-link'), `\x1b]777;skedit;${rwFile}\x07`);

    // Note: root ignores chmod 0o000, so only assert unreadable when non-root
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const noRead = join(realDir, 'secret.txt');
      writeFileSync(noRead, 'topsecret');
      chmodSync(noRead, 0o000);
      assert.match(runSh(noRead), /permission denied/);
      chmodSync(noRead, 0o600);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeRemoteFile classifies permission denied and supports safe sudo write fallback', async () => {
  assert.equal(isSftpPermissionError({ code: 3, message: '_put: Write stream error: Permission denied /x/.env' }), true);
  assert.equal(isSftpPermissionError(new Error('No such file')), false);
  assert.equal(isSudoAuthError(new Error('Sorry, try again.')), true);
  assert.equal(isSudoAuthError(new Error('user is not in the sudoers file')), false);

  const mgr = new SftpManager();
  const puts = [];
  const deletes = [];
  const execCalls = [];
  let execFailMsg = '';
  const fakeClient = {
    stat: async () => ({ modifyTime: 1000, size: 5 }),
    put: async (buf, rPath, opts) => {
      puts.push({ content: buf.toString('utf-8'), rPath, opts });
      if (rPath === '/var/www/api/.env') {
        const e = new Error('_put: Write stream error: Permission denied /var/www/api/.env');
        e.code = 3;
        throw e;
      }
    },
    delete: async (rPath) => {
      deletes.push(rPath);
    },
    client: {
      exec: (cmd, cb) => {
        let stdinBuf = '';
        const listeners = {};
        const stream = {
          on: (ev, fn) => { listeners[ev] = fn; },
          stderr: { on: (ev, fn) => { listeners[`stderr:${ev}`] = fn; } },
          end: (chunk) => {
            stdinBuf += chunk || '';
            execCalls.push({ cmd, stdinBuf });
            if (execFailMsg) {
              listeners['stderr:data']?.(Buffer.from(execFailMsg));
              listeners.close?.(1);
            } else {
              listeners.close?.(0);
            }
          },
        };
        cb(null, stream);
      },
    },
  };
  mgr.connections.set('c1', { connId: 'c1', client: fakeClient, hostId: '', hasPassword: false, lastUsed: Date.now() });

  await assert.rejects(
    () => mgr.writeRemoteFile({ connId: 'c1', remotePath: '/var/www/api/.env', content: 'A=1' }),
    (err) => err.code === 'PERMISSION_DENIED',
  );

  // Sudo write uploads to 0600 /tmp file, pipes password via stdin (never argv), and deletes temp file
  const ok = await mgr.writeRemoteFile({
    connId: 'c1',
    remotePath: '/var/www/api/.env',
    content: 'SECRET=123',
    useSudo: true,
    sudoPassword: 'pw!',
  });
  assert.equal(ok.viaSudo, true);
  assert.equal(puts[1].opts?.writeStreamOptions?.mode, 0o600);
  assert.equal(puts[1].content, 'SECRET=123');
  assert.equal(execCalls[0].stdinBuf, 'pw!\n');
  assert.ok(!execCalls[0].cmd.includes('pw!'));
  assert.match(execCalls[0].cmd, /cat -- "\$1" > "\$2"/);
  assert.equal(deletes[0], puts[1].rPath);

  // Rejected sudo password raises SUDO_AUTH_REQUIRED and still removes temp file
  execFailMsg = 'sudo: 1 incorrect password attempt';
  await assert.rejects(
    () => mgr.writeRemoteFile({
      connId: 'c1',
      remotePath: '/var/www/api/.env',
      content: 'SECRET=456',
      useSudo: true,
      sudoPassword: 'wrong',
    }),
    (err) => err.code === 'SUDO_AUTH_REQUIRED',
  );
  assert.equal(deletes.length, 2);

  // SFTP connect must preserve host.id and host.hasPassword (validateHostFields strips them)
  const sftpSrc = readFileSync(new URL('../src/sftp.mjs', import.meta.url), 'utf-8');
  assert.match(sftpSrc, /hostId:\s*host\?\.id \|\| ''/);
  assert.match(sftpSrc, /hasPassword:\s*Boolean\(host\?\.hasPassword\)/);
});
