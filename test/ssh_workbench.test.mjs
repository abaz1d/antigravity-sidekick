import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHostsAndSftpController } from '../src/ui/hosts_sftp.mjs';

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
});
