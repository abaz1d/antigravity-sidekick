import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findSupportedNode, isElectronHostBinary, parseNodeMajor } from '../bin/sidekick-server.mjs';
import { parseNetstatOutput, parseSsOutput } from '../src/services.mjs';
import { ensureStandardPath, checkPlatformDependencies, friendlyCliError, realPath } from '../src/shared.mjs';
import { resolveDefaultShell, resolveSshBinary } from '../src/terminal.mjs';

test('launcher parses Node versions and enforces Node >= 22', () => {
  assert.equal(parseNodeMajor('v26.13.1'), 26);
  assert.equal(parseNodeMajor('22.19.0'), 22);
  assert.equal(parseNodeMajor('bad'), 0);

  // Already running Node >= 22 returns current execPath immediately
  assert.equal(
    findSupportedNode('/nonexistent', { currentMajor: 22, currentExecPath: '/my/node22' }),
    '/my/node22',
  );

  // Rejects candidates below Node 22
  assert.equal(
    findSupportedNode('/nonexistent', {
      currentMajor: 20,
      currentExecPath: '/my/node20',
      probeFn: () => 20,
    }),
    null,
  );

  assert.equal(isElectronHostBinary('/Applications/Antigravity.app/Contents/MacOS/Antigravity'), true);
  assert.equal(isElectronHostBinary('/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE'), true);
  assert.equal(isElectronHostBinary('/usr/local/bin/node'), false);

  // Detects bundled portable runtime under .runtime/node before falling back
  const tmpPlugin = mkdtempSync(join(tmpdir(), 'sk-runtime-'));
  try {
    const isWin = process.platform === 'win32';
    const portableBin = join(tmpPlugin, '.runtime', 'node', ...(isWin ? ['node.exe'] : ['bin', 'node']));
    mkdirSync(join(portableBin, '..'), { recursive: true });
    writeFileSync(portableBin, 'stub');
    assert.equal(
      findSupportedNode(tmpPlugin, {
        currentMajor: 18,
        currentExecPath: '/my/node18',
        probeFn: (p) => (p === portableBin ? 22 : 0),
      }),
      portableBin,
    );
  } finally {
    rmSync(tmpPlugin, { recursive: true, force: true });
  }
});

test('resolveSshBinary and resolveDefaultShell work across darwin, linux, and win32', () => {
  assert.equal(resolveSshBinary('darwin', {}, (p) => p === '/usr/bin/ssh'), '/usr/bin/ssh');
  assert.equal(resolveSshBinary('linux', {}, () => false), 'ssh');
  assert.equal(
    resolveSshBinary('win32', { SystemRoot: 'C:\\Windows' }, (p) => p.endsWith('ssh.exe')),
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
  );
  assert.equal(resolveSshBinary('win32', {}, () => false), 'ssh.exe');

  assert.deepEqual(
    resolveDefaultShell('linux', { SHELL: '/bin/bash' }, (p) => p === '/bin/bash'),
    { command: '/bin/bash', args: ['-l'] },
  );
  assert.deepEqual(
    resolveDefaultShell('linux', {}, (p) => p === '/bin/sh'),
    { command: '/bin/sh', args: ['-l'] },
  );
  assert.deepEqual(
    resolveDefaultShell(
      'win32',
      { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
      (p) => p.endsWith('powershell.exe'),
    ),
    { command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: [] },
  );
  assert.deepEqual(
    resolveDefaultShell('win32', { COMSPEC: 'C:\\Windows\\system32\\cmd.exe' }, () => false),
    { command: 'C:\\Windows\\system32\\cmd.exe', args: [] },
  );
});

test('parseSsOutput (Linux) and parseNetstatOutput (Windows) parse listening TCP ports', () => {
  const ssPorts = parseSsOutput(`
LISTEN 0 4096 127.0.0.1:5432 0.0.0.0:* users:(("postgres",pid=412,fd=6))
LISTEN 0 511 [::]:3000 [::]:* users:(("node",pid=9981,fd=21))
`);
  assert.equal(ssPorts.length, 2);
  assert.equal(ssPorts[0].port, 3000);
  assert.equal(ssPorts[0].command, 'node');
  assert.equal(ssPorts[0].pid, 9981);
  assert.equal(ssPorts[1].port, 5432);
  assert.equal(ssPorts[1].command, 'postgres');

  const winPorts = parseNetstatOutput(`
  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4200
  TCP    127.0.0.1:8080         0.0.0.0:0              ESTABLISHED     5100
  TCP    [::1]:5173             [::]:0                 LISTENING       7300
`);
  assert.equal(winPorts.length, 2);
  assert.equal(winPorts[0].port, 3000);
  assert.equal(winPorts[0].pid, 4200);
  assert.equal(winPorts[1].port, 5173);
  assert.equal(winPorts[1].address, '[::1]');
});

test('ensureStandardPath uses OS-appropriate paths without macOS Homebrew pollution on win32/linux', () => {
  const winEnv = { PATH: 'C:\\Tools', SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' };
  const winPath = ensureStandardPath(winEnv, { platform: 'win32' });
  assert.ok(winPath.includes('C:\\Windows\\System32\\OpenSSH'));
  assert.ok(!winPath.includes('/opt/homebrew'));

  const linuxEnv = { PATH: '/custom/bin' };
  const linuxPath = ensureStandardPath(linuxEnv, { platform: 'linux' });
  assert.ok(linuxPath.includes('/usr/bin'));
  assert.ok(!linuxPath.includes('/opt/homebrew'));
});

test('checkPlatformDependencies and friendlyCliError report clear install hints', () => {
  const linuxMissing = checkPlatformDependencies({
    platform: 'linux',
    env: { PATH: '/empty' },
    hasBuiltinSqlite: false,
    existsFn: () => false,
  });
  const byId = Object.fromEntries(linuxMissing.map((d) => [d.id, d]));
  assert.equal(byId.git.available, false);
  assert.equal(byId.git.required, true);
  assert.match(byId.zenity.message, /zenity/);
  assert.match(byId['xdg-open'].message, /xdg-utils/);
  assert.match(byId['secret-tool'].message, /libsecret-tools/);
  assert.match(byId.sqlite.message, /sqlite3/);
  assert.match(byId.ports.message, /iproute2|lsof/);

  const winPresent = checkPlatformDependencies({
    platform: 'win32',
    env: { PATH: 'C:\\Tools', PATHEXT: '.EXE;.CMD' },
    hasBuiltinSqlite: true,
    existsFn: (p) => p === 'C:\\Tools\\git.EXE' || p === 'C:\\Tools\\docker.EXE',
  });
  const winById = Object.fromEntries(winPresent.map((d) => [d.id, d]));
  assert.equal(winById.git.available, true);
  assert.equal(winById.sqlite.available, true);
  assert.equal(winById.docker.available, true);
  assert.equal(winById.zenity, undefined);

  const err = friendlyCliError(Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }), 'docker', 'Install Docker.');
  assert.match(err.message, /docker is not installed.*Install Docker/);
});

test('realPath resolves existing directories cleanly and throws ENOENT for missing targets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-realpath-'));
  try {
    const canonical = realPath(dir);
    assert.equal(realPath(canonical), canonical);
    assert.throws(() => realPath(join(dir, 'does-not-exist')), { code: 'ENOENT' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
