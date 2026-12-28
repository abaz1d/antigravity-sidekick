import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  TunnelStore,
  WG_ROOT_HELPER_VERSION,
  buildStandaloneWgSetupAndRunScript,
  buildWgRootHelperScript,
  deleteTunnelConfSecret,
  deriveWireGuardPublicKey,
  detectSystemVpnProtocol,
  detectVpnConfigProtocol,
  extractConfFilesFromZipBase64,
  generateWireGuardKeyPair,
  getMenuBarVpnStatus,
  getTunnelAuthSecret,
  getTunnelConfSecret,
  hasPasswordlessWgRoot,
  isWgQuickTunnelActive,
  normalizeVpnState,
  parseOpenVpnConf,
  parseScutilList,
  parseWireGuardConf,
  stopMenuBarHelperSync,
  wgQuickConfigStem,
} from '../src/vpn.mjs';
import { CliSqliteDatabaseSync } from '../src/db.mjs';
import { ensureStandardPath, isBinaryBuffer, isKeychainAvailable } from '../src/shared.mjs';
import { createScriptPtyAdapter } from '../src/terminal.mjs';
import { createVpnController } from '../src/ui/vpn_view.mjs';

const HAS_SECRET_STORE = isKeychainAvailable();

test('Curve25519 keygen, public key derivation, and WireGuard .conf parser validate cleanly', () => {
  const kp1 = generateWireGuardKeyPair();
  const kp2 = generateWireGuardKeyPair();
  const psk = generateWireGuardKeyPair().privateKey;

  assert.equal(deriveWireGuardPublicKey(kp1.privateKey), kp1.publicKey);
  assert.throws(() => deriveWireGuardPublicKey('not-a-valid-key'), /PrivateKey/);

  const sampleConf = `
# WireGuard sample
[Interface]
PrivateKey = ${kp1.privateKey}
Address = 10.10.0.2/32, fd00::2/128
DNS = 1.1.1.1, 8.8.8.8
ListenPort = 51820
MTU = 1420

[Peer]
PublicKey = ${kp2.publicKey}
PresharedKey = ${psk}
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = vpn.example.com:51820
PersistentKeepalive = 25
`;
  const parsed = parseWireGuardConf(sampleConf);
  assert.equal(parsed.interface.publicKey, kp1.publicKey);
  assert.deepEqual(parsed.interface.addresses, ['10.10.0.2/32', 'fd00::2/128']);
  assert.deepEqual(parsed.interface.dns, ['1.1.1.1', '8.8.8.8']);
  assert.equal(parsed.interface.listenPort, 51820);
  assert.equal(parsed.interface.mtu, 1420);
  assert.equal(parsed.peers.length, 1);
  assert.equal(parsed.peers[0].publicKey, kp2.publicKey);
  assert.equal(parsed.peers[0].hasPresharedKey, true);
  assert.equal(parsed.peers[0].endpoint, 'vpn.example.com:51820');
  assert.equal(parsed.peers[0].persistentKeepalive, 25);

  assert.throws(() => parseWireGuardConf('[Peer]\nPublicKey = abc\n'), /Missing \[Interface\]/);
  assert.throws(
    () => parseWireGuardConf(`[Interface]\nPrivateKey = ${kp1.privateKey}\nListenPort = 99999\n`),
    /Invalid ListenPort/,
  );
});

test('TunnelStore starts empty, stores .conf secrets in Keychain (never plaintext), and imports .zip', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-wg-store-'));
  const workDir = mkdtempSync(join(tmpdir(), 'sidekick-wg-zip-'));
  const createdIds = [];
  try {
    const store = new TunnelStore(dataDir);

    // Must start completely empty (must NOT auto-populate system macOS VPN profiles)
    const emptySnap = await store.getSnapshot();
    assert.equal(emptySnap.tunnels.length, 0);
    assert.equal(emptySnap.primary, null);

    const draft = store.newEmptyDraft();
    const peerKp = generateWireGuardKeyPair();
    const fullConf = `${draft.confText}Address = 10.0.9.2/32\n\n[Peer]\nPublicKey = ${peerKp.publicKey}\nEndpoint = 203.0.113.10:51820\nAllowedIPs = 10.0.9.0/24\n`;

    const saved = store.saveTunnel({ name: 'office-wg', confText: fullConf });
    createdIds.push(saved.id);
    assert.equal(saved.interface.publicKey, draft.publicKey);

    // tunnels.json must NOT contain raw PrivateKey
    const rawDisk = readFileSync(join(dataDir, 'wireguard', 'tunnels.json'), 'utf-8');
    const privLine = draft.confText.match(/PrivateKey\s*=\s*(\S+)/)[1];
    assert.ok(!rawDisk.includes(privLine), 'PrivateKey must never be saved plaintext in tunnels.json');

    if (HAS_SECRET_STORE) {
      const roundtrip = store.getTunnelConf(saved.id);
      assert.ok(roundtrip.confText.includes(privLine), 'Multiline .conf must round-trip cleanly from Keychain');
      assert.ok(roundtrip.confText.includes('Endpoint = 203.0.113.10:51820'));
    }

    // ZIP import test using macOS /usr/bin/zip
    if (process.platform === 'darwin') {
      const kpZip = generateWireGuardKeyPair();
      const confPath = join(workDir, 'staging-wg.conf');
      const zipPath = join(workDir, 'bundle.zip');
      writeFileSync(
        confPath,
        `[Interface]\nPrivateKey = ${kpZip.privateKey}\nAddress = 10.2.0.5/32\n`,
      );
      execFileSync('/usr/bin/zip', ['-j', '-q', zipPath, confPath]);
      const zipB64 = readFileSync(zipPath).toString('base64');
      const extracted = extractConfFilesFromZipBase64(zipB64);
      assert.equal(extracted.length, 1);
      assert.equal(extracted[0].name, 'staging-wg');

      const impRes = store.importFiles([{ name: 'bundle.zip', base64: zipB64, isZip: true }]);
      assert.equal(impRes.imported, 1);
      const snapAfter = await store.getSnapshot();
      assert.equal(snapAfter.tunnels.length, 2);
      const stg = snapAfter.tunnels.find((t) => t.name === 'staging-wg');
      if (stg) createdIds.push(stg.id);
    }

    // Delete cleans up Keychain too
    for (const id of [...createdIds]) {
      store.deleteTunnel(id);
      if (HAS_SECRET_STORE) {
        assert.equal(getTunnelConfSecret(id), null);
      }
    }
    createdIds.length = 0;
  } finally {
    for (const id of createdIds) deleteTunnelConfSecret(id);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('parseScutilList and getMenuBarVpnStatus work reliably on macOS', async () => {
  const sample = `
Available network connection services in the current set (*=enabled):
* (Disconnected)   AAAAAAAA-BBBB-CCCC-DDDD-111111111111 IPSec (com.apple.ikev2) "Office IKEv2" [VPN:com.apple.ikev2]
* (Connected)      1478AE8D-CA3B-4676-BD8F-0EC85183C68F VPN (com.wireguard.macos) "Office WireGuard" [VPN:com.wireguard.macos]
`;
  const services = parseScutilList(sample);
  assert.equal(services.length, 2);
  assert.equal(services[0].name, 'Office WireGuard');
  assert.equal(services[0].isWireGuard, true);
  assert.equal(services[0].state, 'connected');
  assert.equal(normalizeVpnState('Reasserting'), 'connecting');

  const mb = await getMenuBarVpnStatus();
  if (process.platform === 'darwin') {
    assert.equal(mb.supported, true);
    assert.equal(typeof mb.visible, 'boolean');

    // stopMenuBarHelperSync removes pid file while preserving menubar.json pref
    const mbDir = mkdtempSync(join(tmpdir(), 'sidekick-mb-'));
    try {
      const wgDir = join(mbDir, 'wireguard');
      mkdirSync(wgDir, { recursive: true });
      writeFileSync(join(wgDir, 'menubar.json'), '{"visible":true}\n');
      // Passive status check must NOT lazily spawn the Swift menubar helper when idle
      const passive = await getMenuBarVpnStatus(mbDir);
      assert.equal(passive.visible, true);
      assert.equal(existsSync(join(wgDir, 'menubar.pid')), false);

      writeFileSync(join(wgDir, 'menubar.pid'), '999999\n');
      stopMenuBarHelperSync(mbDir);
      assert.equal(existsSync(join(wgDir, 'menubar.pid')), false);
      assert.equal(existsSync(join(wgDir, 'menubar.json')), true);
    } finally {
      rmSync(mbDir, { recursive: true, force: true });
    }
  }

  // Standalone wg-quick active state detection via /var/run/wireguard/*.name + *.sock
  const fakeRunDir = mkdtempSync(join(tmpdir(), 'sidekick-wgrun-'));
  try {
    const stem = wgQuickConfigStem('office-wg');
    assert.equal(isWgQuickTunnelActive('office-wg', fakeRunDir), false);
    writeFileSync(join(fakeRunDir, `${stem}.name`), 'utun7\n');
    assert.equal(isWgQuickTunnelActive('office-wg', fakeRunDir), false);
    writeFileSync(join(fakeRunDir, 'utun7.sock'), '');
    assert.equal(isWgQuickTunnelActive('office-wg', fakeRunDir), true);
  } finally {
    rmSync(fakeRunDir, { recursive: true, force: true });
  }
});

test('Standalone WireGuard script, scutil-to-conf upgrade, CliSqliteDatabaseSync fallback, and PATH/PTY helpers work end-to-end', async () => {
  // 1. Standalone WireGuard root setup script
  const script = buildStandaloneWgSetupAndRunScript('up', '/tmp/sidekick-wg/office_wg.conf');
  assert.ok(script.includes('BASH_FUNC_launchctl%%'));
  assert.ok(script.includes('/usr/local/libexec/sidekick-wg-root'));
  assert.ok(script.includes('/usr/sbin/visudo -cf /etc/sudoers.d/sidekick-wireguard.tmp'));

  // 2. Upgrading a scutil-only tunnel to a standalone .conf tunnel clears scutilService
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-wg-upg-'));
  let createdId = null;
  try {
    const store = new TunnelStore(dataDir);
    store.writeSaved([
      {
        id: 'wg_legacy123',
        name: 'Office WireGuard',
        hasConf: false,
        scutilService: 'Office WireGuard',
        scutilSubtype: 'com.wireguard.macos',
        interface: { publicKey: '', addresses: [], dns: [], listenPort: null, mtu: null },
        peers: [],
      },
    ]);
    const kp = generateWireGuardKeyPair();
    const upgraded = store.saveTunnel({
      name: 'Office WireGuard',
      confText: `[Interface]\nPrivateKey = ${kp.privateKey}\nAddress = 10.9.0.2/32\n`,
    });
    createdId = upgraded.id;
    assert.equal(upgraded.id, 'wg_legacy123');
    assert.equal(upgraded.hasConf, true);
    assert.equal(upgraded.scutilService, null);
  } finally {
    if (createdId) deleteTunnelConfSecret(createdId);
    rmSync(dataDir, { recursive: true, force: true });
  }

  // 3. CliSqliteDatabaseSync fallback via sqlite3 CLI when available
  const sqliteBin =
    process.platform !== 'win32' && existsSync('/usr/bin/sqlite3')
      ? '/usr/bin/sqlite3'
      : process.platform === 'win32'
        ? 'sqlite3.exe'
        : 'sqlite3';
  if (spawnSync(sqliteBin, ['--version'], { stdio: 'ignore' }).status === 0) {
    const dbDir = mkdtempSync(join(tmpdir(), 'sidekick-clisqlite-'));
    try {
      const dbPath = join(dbDir, 'test.sqlite');
      const cliDb = new CliSqliteDatabaseSync(dbPath);
      await cliDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
      const ins = await cliDb.prepare('INSERT INTO items (label) VALUES (?)').run('hello');
      assert.equal(ins.changes, 1);
      assert.equal(ins.lastInsertRowid, 1);
      const row = await cliDb.prepare('SELECT id, label FROM items WHERE id = ?').get(1);
      assert.deepEqual(row, { id: 1, label: 'hello' });
      cliDb.close();
    } finally {
      rmSync(dbDir, { recursive: true, force: true });
    }
  }

  // 4. ensureStandardPath & isBinaryBuffer
  assert.ok(ensureStandardPath({ PATH: '/usr/bin:/bin' }, { platform: 'darwin' }).includes('/opt/homebrew/bin'));
  assert.ok(ensureStandardPath({ PATH: '/usr/bin:/bin' }, { platform: 'linux' }).includes('/usr/local/bin'));
  assert.ok(ensureStandardPath({ PATH: 'C:\\Windows\\System32' }, { platform: 'win32' }).includes('\\System32\\OpenSSH'));
  assert.equal(isBinaryBuffer(Buffer.from('hello world', 'utf-8')), false);
  assert.equal(isBinaryBuffer(Buffer.from([0x68, 0x00, 0x69])), true);

  // 5. createScriptPtyAdapter fallback
  const adapter = createScriptPtyAdapter();
  const proc = adapter.spawn(process.execPath, ['-e', "process.stdout.write('pty-fallback-ok\\n')"], {
    cols: 80,
    rows: 24,
  });
  let output = '';
  const exitCode = await new Promise((resolve) => {
    proc.onData((chunk) => {
      output += chunk;
    });
    proc.onExit(({ exitCode: code }) => resolve(code));
  });
  assert.equal(exitCode, 0);
  assert.ok(output.includes('pty-fallback-ok'));
});

test('WireGuard root helper and parser block PostUp/PreUp/PreDown/PostDown, symlinks, bad names, and shell injection', () => {
  const kp1 = generateWireGuardKeyPair();
  const kp2 = generateWireGuardKeyPair();

  // 1. parseWireGuardConf rejects command hooks and SaveConfig immediately
  for (const badDirective of [
    'PostUp = id > /tmp/pwned',
    'PreUp = touch /tmp/pwned',
    'PreDown = whoami',
    'PostDown = uname -a',
    'SaveConfig = true',
  ]) {
    assert.throws(
      () =>
        parseWireGuardConf(
          `[Interface]\nPrivateKey = ${kp1.privateKey}\n${badDirective}\n[Peer]\nPublicKey = ${kp2.publicKey}\n`,
        ),
      /blocked for security/i,
    );
  }

  // 2. hasPasswordlessWgRoot rejects outdated v1 helper without v2 version marker
  const verDir = mkdtempSync(join(tmpdir(), 'sidekick-wg-ver-'));
  try {
    const oldHelper = join(verDir, 'helper-v1');
    const newHelper = join(verDir, 'helper-v2');
    const sudoers = join(verDir, 'sudoers');
    writeFileSync(oldHelper, '#!/bin/sh\nwg-quick "$1" "$2"\n');
    writeFileSync(newHelper, buildWgRootHelperScript());
    writeFileSync(sudoers, '%admin ALL=(root) NOPASSWD: /usr/local/libexec/sidekick-wg-root\n');
    assert.equal(hasPasswordlessWgRoot(oldHelper, sudoers), false);
    assert.equal(hasPasswordlessWgRoot(newHelper, sudoers), true);
    assert.ok(buildWgRootHelperScript().includes(WG_ROOT_HELPER_VERSION));
  } finally {
    rmSync(verDir, { recursive: true, force: true });
  }

  if (process.platform === 'win32') return;

  // 3. Execute real hardened helper script in /bin/sh with sandboxed run dir & stub wg-quick
  const sandbox = mkdtempSync(join(tmpdir(), 'sidekick-wg-sec-'));
  try {
    const rawHelper = buildWgRootHelperScript();
    const rawPath = join(sandbox, 'raw-helper.sh');
    writeFileSync(rawPath, rawHelper, { mode: 0o755 });
    const syntax = spawnSync('/bin/sh', ['-n', rawPath], { encoding: 'utf-8' });
    assert.equal(syntax.status, 0, `Helper syntax error: ${syntax.stderr}`);

    const safeBase = join(sandbox, 'root-run');
    const logFile = join(sandbox, 'wg-quick.log');
    const stubWgQuick = join(sandbox, 'fake-wg-quick.sh');
    writeFileSync(
      stubWgQuick,
      `#!/bin/sh\nprintf '%s|%s\\n' "$1" "$2" >> '${logFile}'\n`,
      { mode: 0o755 },
    );
    chmodSync(stubWgQuick, 0o755);

    // Swap only root-only paths & pinned wg-quick/bash hash checks to run without sudo
    const fakeHashFile = join(sandbox, 'wg-root.sha256');
    const shHash = spawnSync('/usr/bin/shasum', ['-a', '256', '/bin/sh'], { encoding: 'utf-8' }).stdout.trim();
    writeFileSync(fakeHashFile, `${shHash}\n`, { mode: 0o644 });
    const fakeBinDir = join(sandbox, 'wg-bin');
    mkdirSync(fakeBinDir, { recursive: true });
    writeFileSync(
      join(fakeBinDir, 'wg-quick'),
      `#!/bin/sh\nprintf '%s|%s\\n' "$1" "$2" >> '${logFile}'\n`,
      { mode: 0o755 },
    );
    chmodSync(join(fakeBinDir, 'wg-quick'), 0o755);

    const testHelper = rawHelper
      .replaceAll('/var/run/sidekick-wg', safeBase)
      .replaceAll('/Library/PrivilegedHelperTools/sidekick-wg-bin', fakeBinDir)
      .replaceAll('/Library/PrivilegedHelperTools/sidekick-wg-root.sha256', fakeHashFile)
      .replace('/usr/sbin/chown root:wheel ', ': ');
    const helperPath = join(sandbox, 'helper.sh');
    writeFileSync(helperPath, testHelper, { mode: 0o755 });

    const runHelper = (verb, confPath) =>
      spawnSync('/bin/sh', [helperPath, verb, confPath], { encoding: 'utf-8' });

    // Valid WireGuard config (IPv4 + IPv6 endpoint + comments + CRLF) passes and runs on copied file
    const validConf = join(sandbox, 'office_wg.conf');
    writeFileSync(
      validConf,
      [
        '# Office tunnel (prod & staging)',
        '[Interface]',
        `PrivateKey = ${kp1.privateKey}`,
        'Address = 10.8.0.2/24, fd00::2/64 # dual-stack',
        'DNS = 1.1.1.1, 8.8.8.8',
        'MTU = 1420',
        'Table = auto',
        '[Peer]',
        `PublicKey = ${kp2.publicKey}`,
        'AllowedIPs = 0.0.0.0/0, ::/0',
        'Endpoint = [2001:db8::1]:51820',
        'PersistentKeepalive = 25',
      ].join('\r\n') + '\r\n',
    );
    const okRes = runHelper('up', validConf);
    assert.equal(okRes.status, 0, `Valid config rejected: ${okRes.stderr}`);
    const logLines = readFileSync(logFile, 'utf-8').trim().split('\n');
    assert.equal(logLines.length, 1);
    assert.ok(logLines[0].startsWith(`up|${safeBase}/run.`), 'wg-quick must run on root-owned copy');
    assert.ok(logLines[0].endsWith('/office_wg.conf'));
    const copiedPath = logLines[0].split('|')[1];
    assert.equal(existsSync(copiedPath), false, 'Temp root-owned copy must be cleaned up on exit');

    // Reject dangerous hooks and shell injection payloads
    const badConfigs = [
      `[Interface]\nPrivateKey = ${kp1.privateKey}\nPostUp = id > /tmp/pwn\n`,
      `[Interface]\nPrivateKey = ${kp1.privateKey}\n  postup = whoami\n`,
      `[Interface]\nPrivateKey = ${kp1.privateKey}\nPreUp = /bin/sh -c id\n`,
      `[Interface]\nPrivateKey = ${kp1.privateKey}\nPreDown = id\n`,
      `[Interface]\nPrivateKey = ${kp1.privateKey}\nPostDown = id\n`,
      `[Interface]\nPrivateKey = ${kp1.privateKey}\nSaveConfig = true\n`,
      `[Interface]\nPrivateKey = ${kp1.privateKey}\nAddress = 10.0.0.2/24; id\n`,
      `[Interface]\nPrivateKey = ${kp1.privateKey}\nDNS = $(whoami)\n`,
      `[Interface]\nPrivateKey = ${kp1.privateKey}\nEndpoint = \`id\`:51820\n`,
      `[Interface]\nPrivateKey = ${kp1.privateKey}\nUnknownKey = foo\n`,
    ];
    for (let i = 0; i < badConfigs.length; i++) {
      const p = join(sandbox, `bad_${i}.conf`);
      writeFileSync(p, badConfigs[i]);
      const r = runHelper('up', p);
      assert.equal(r.status, 4, `Payload #${i} must fail with exit 4, got ${r.status}`);
    }

    // Reject symlink
    const linkConf = join(sandbox, 'link_wg.conf');
    symlinkSync(validConf, linkConf);
    assert.equal(runHelper('up', linkConf).status, 3);

    // Reject invalid filenames and oversized file
    const badName = join(sandbox, 'bad;name.conf');
    writeFileSync(badName, `[Interface]\nPrivateKey = ${kp1.privateKey}\n`);
    assert.equal(runHelper('up', badName).status, 3);

    const longName = join(sandbox, 'way_too_long_interface_name.conf');
    writeFileSync(longName, `[Interface]\nPrivateKey = ${kp1.privateKey}\n`);
    assert.equal(runHelper('up', longName).status, 3);

    const hugeConf = join(sandbox, 'huge.conf');
    writeFileSync(hugeConf, `[Interface]\nPrivateKey = ${kp1.privateKey}\n# ${'a'.repeat(70000)}\n`);
    assert.equal(runHelper('up', hugeConf).status, 3);

    // Confirm wg-quick was NEVER invoked for any rejected payload
    assert.equal(readFileSync(logFile, 'utf-8').trim().split('\n').length, 1);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Multi-protocol VPN: OpenVPN parser, protocol detection, and TunnelStore Keychain roundtrip', async () => {
  assert.equal(detectSystemVpnProtocol('IPSec', 'com.apple.ikev2').protocolLabel, 'IKEv2');
  assert.equal(detectSystemVpnProtocol('PPP', 'com.apple.ppp.l2tp').protocolLabel, 'L2TP');
  assert.equal(detectSystemVpnProtocol('VPN', 'net.openvpn.connect').protocolLabel, 'OpenVPN');
  assert.equal(detectSystemVpnProtocol('VPN', 'com.wireguard.macos').protocolLabel, 'WireGuard');

  const sampleOvpn = `
client
dev tun
proto udp
remote vpn.corp.example 1194
cipher AES-256-GCM
auth SHA256
auth-user-pass
<ca>
-----BEGIN CERTIFICATE-----
TESTCERTDATA
-----END CERTIFICATE-----
</ca>
`;
  assert.equal(detectVpnConfigProtocol(sampleOvpn, 'corp.ovpn'), 'openvpn');
  const parsed = parseOpenVpnConf(sampleOvpn);
  assert.deepEqual(parsed.remotes, ['vpn.corp.example:1194']);
  assert.equal(parsed.proto, 'udp');
  assert.equal(parsed.dev, 'tun');
  assert.equal(parsed.cipher, 'AES-256-GCM');
  assert.equal(parsed.needsUserPass, true);
  assert.deepEqual(parsed.inlineBlocks, ['ca']);

  // Security: block script execution directives and malformed configs
  assert.throws(() => parseOpenVpnConf('client\nremote a.b 1194\nscript-security 2\n'), /blocked/i);
  assert.throws(() => parseOpenVpnConf('client\nremote a.b 1194\nup /tmp/evil.sh\n'), /blocked/i);
  assert.throws(() => parseOpenVpnConf('client\nremote a.b 1194\nplugin /tmp/p.so\n'), /blocked/i);
  assert.throws(() => parseOpenVpnConf('client\ndev tun\n'), /remote/);

  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-ovpn-store-'));
  const createdIds = [];
  try {
    const store = new TunnelStore(dataDir);
    const saved = store.saveTunnel({
      name: 'corp-ovpn.ovpn',
      protocol: 'openvpn',
      confText: sampleOvpn,
      username: 'alice',
      password: 'super-secret-vpn-password',
    });
    createdIds.push(saved.id);
    assert.equal(saved.name, 'corp-ovpn');
    assert.equal(saved.protocol, 'openvpn');
    assert.equal(saved.protocolLabel, 'OpenVPN');

    const rawDisk = readFileSync(join(dataDir, 'wireguard', 'tunnels.json'), 'utf-8');
    assert.ok(!rawDisk.includes('TESTCERTDATA'), 'Raw .ovpn must not be saved plaintext on disk');
    assert.ok(!rawDisk.includes('super-secret-vpn-password'), 'VPN password must not be saved plaintext on disk');

    if (HAS_SECRET_STORE) {
      const loaded = store.getTunnelConf(saved.id);
      assert.equal(loaded.protocol, 'openvpn');
      assert.equal(loaded.username, 'alice');
      assert.equal(loaded.hasPassword, true);
      assert.ok(loaded.confText.includes('vpn.corp.example 1194'));
      assert.equal(getTunnelAuthSecret(saved.id)?.password, 'super-secret-vpn-password');
    }

    for (const id of createdIds) {
      store.deleteTunnel(id);
      if (HAS_SECRET_STORE) {
        assert.equal(getTunnelConfSecret(id), null);
        assert.equal(getTunnelAuthSecret(id), null);
      }
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('VPN audit fixes: OpenVPN --directive bypass, WireGuard strict keys/stems, credential clear, import overwrite, and UI form/tab isolation', async () => {
  // 1. OpenVPN blocks --prefixed directives, iproute, config, management, and auth-user-pass with file path
  for (const blocked of [
    '--up /tmp/evil.sh',
    '--script-security 2',
    '--plugin /tmp/p.so',
    'iproute /tmp/evil.sh',
    'config /etc/passwd',
    'management 127.0.0.1 7505',
    'auth-user-pass /etc/shadow',
    'writepid /tmp/x.pid',
  ]) {
    assert.throws(
      () => parseOpenVpnConf(`client\nremote a.b 1194\n${blocked}\n`),
      /blocked for security/i,
      `Expected OpenVPN directive "${blocked}" to be blocked`,
    );
  }

  // 2. parseWireGuardConf rejects unknown directives and shell metacharacters at save time
  const kp = generateWireGuardKeyPair();
  assert.throws(
    () => parseWireGuardConf(`[Interface]\nPrivateKey = ${kp.privateKey}\nUnknownKey = foo\n`),
    /Unsupported \[Interface\] directive/i,
  );
  assert.throws(
    () => parseWireGuardConf(`[Interface]\nPrivateKey = ${kp.privateKey}\nAddress = 10.0.0.2/24; id\n`),
    /Invalid or unsafe value/i,
  );

  // 3. wgQuickConfigStem hashes >15-char names deterministically to avoid prefix collisions
  const stemEast = wgQuickConfigStem('prod-cluster-east-1');
  const stemWest = wgQuickConfigStem('prod-cluster-west-1');
  assert.equal(stemEast.length, 15);
  assert.equal(stemWest.length, 15);
  assert.notEqual(stemEast, stemWest);

  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-vpn-audit-'));
  try {
    const store = new TunnelStore(dataDir);
    const wgConf = `[Interface]\nPrivateKey = ${kp.privateKey}\nAddress = 10.0.0.2/32\n`;

    // Colliding <=15-char stems (e.g. office.wg vs office@wg -> office_wg) are rejected
    store.saveTunnel({ name: 'office.wg', confText: wgConf });
    assert.throws(
      () => store.saveTunnel({ name: 'office@wg', confText: wgConf }),
      /conflicts with WireGuard interface name/i,
    );

    // 4. OpenVPN credential clear & username edit sync
    const ovpnConf = 'client\ndev tun\nproto udp\nremote vpn.example.com 1194\nauth-user-pass\n';
    const ovpn = store.saveTunnel({
      name: 'corp-ovpn',
      protocol: 'openvpn',
      confText: ovpnConf,
      username: 'alice',
      password: 'secret-password',
    });
    assert.equal(ovpn.openvpn.username, 'alice');
    assert.equal(ovpn.openvpn.hasAuth, true);

    // Clearing username updates record username to '' instead of falling back to old username
    const clearedUser = store.saveTunnel({
      id: ovpn.id,
      name: 'corp-ovpn',
      protocol: 'openvpn',
      confText: ovpnConf,
      username: '',
    });
    assert.equal(clearedUser.openvpn.username, '');

    // clearAuth removes Keychain credentials completely
    const wipedAuth = store.saveTunnel({
      id: ovpn.id,
      name: 'corp-ovpn',
      protocol: 'openvpn',
      confText: ovpnConf,
      username: '',
      clearAuth: true,
    });
    assert.equal(wipedAuth.openvpn.hasAuth, false);
    if (HAS_SECRET_STORE) {
      assert.equal(getTunnelAuthSecret(ovpn.id), null);
    }

    // 5. importFiles refuses to overwrite existing profile unless overwrite: true
    assert.throws(
      () => store.importFiles([{ name: 'office.wg.conf', content: wgConf }]),
      /already exists/i,
    );
    const impOverwrite = store.importFiles(
      [{ name: 'office.wg.conf', content: wgConf }],
      { overwrite: true },
    );
    assert.equal(impOverwrite.imported, 1);
    assert.equal(impOverwrite.lastSaved?.name, 'office.wg');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }

  // 6. DOM test: background silent refresh preserves typed form text, and editor is scoped per tab
  let JSDOM = null;
  try {
    ({ JSDOM } = await import('jsdom'));
  } catch {
    JSDOM = null;
  }
  if (!JSDOM) return;

  const dom = new JSDOM(
    '<!doctype html><html><body><div id="sidebar"></div><div id="viewer"></div></body></html>',
    { pretendToBeVisual: true, url: 'http://localhost/' },
  );
  const g = globalThis;
  const prevWin = Object.getOwnPropertyDescriptor(g, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(g, 'document');
  Object.defineProperty(g, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(g, 'document', { value: dom.window.document, configurable: true, writable: true });
  try {
    const sidebarEl = dom.window.document.getElementById('sidebar');
    const viewerEl = dom.window.document.getElementById('viewer');
    const closedTabs = [];
    let activeTab = { vpnId: '__new__' };
    const fakeTunnels = [
      { id: 'wg_1', name: 'alpha', protocol: 'wireguard', hasConf: true, state: 'disconnected', status: 'Inactive' },
      { id: 'wg_2', name: 'beta', protocol: 'wireguard', hasConf: true, state: 'disconnected', status: 'Inactive', lastError: 'utun failed' },
    ];

    const ctrl = createVpnController({
      callTool: async (_name, args) => {
        if (args.action === 'new_draft') {
          return { name: '', protocol: 'wireguard', publicKey: 'pub1', confText: '[Interface]\n' };
        }
        if (args.action === 'get_conf') {
          return { id: args.id, name: 'alpha', protocol: 'wireguard', hasConf: true, publicKey: 'pub1', confText: '[Interface]\n' };
        }
        return { supported: true, tunnels: fakeTunnels, primary: fakeTunnels[0], menuBar: { supported: true, visible: false } };
      },
      ICONS: { plus: '+', refresh: 'r', clear: 'x' },
      showToast: () => {},
      openVpnTabInWorkbench: (t) => {
        activeTab = { vpnId: t.id };
      },
      closeVpnTabById: (id) => closedTabs.push(id),
      rerenderSidebar: () => ctrl.renderVpnSidebarBody(sidebarEl),
      rerenderViewer: () => ctrl.renderVpnTabBody(activeTab, viewerEl),
      rerenderChrome: () => {},
    });

    await ctrl.openNewTunnelEditor('wireguard');
    const nameInput = dom.window.document.getElementById('wgEditName');
    nameInput.value = 'typing-in-progress';
    nameInput.oninput();

    // Silent background refresh must NOT wipe in-progress editor draft
    await ctrl.refresh({ silent: true });
    assert.equal(dom.window.document.getElementById('wgEditName').value, 'typing-in-progress');

    // Viewing tab wg_2 while wg_1 is being edited must NOT leak wg_1's edit form into wg_2
    activeTab = { vpnId: 'wg_2' };
    ctrl.renderVpnTabBody(activeTab, viewerEl);
    assert.equal(dom.window.document.getElementById('wgEditorForm'), null);
    assert.ok(viewerEl.innerHTML.includes('utun failed'), 'Failed tunnel detail shows error');
    assert.ok(sidebarEl.innerHTML.includes('vpn-dot failed'), 'Sidebar dot shows failed state');
  } finally {
    if (prevWin) Object.defineProperty(g, 'window', prevWin);
    if (prevDoc) Object.defineProperty(g, 'document', prevDoc);
  }
});

test('controlTunnel refuses to start a WireGuard profile that has no Peer/Address', { skip: !HAS_SECRET_STORE }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-wg-nopeer-'));
  const store = new TunnelStore(dataDir);
  const saved = store.saveTunnel({ name: 'empty-wg', confText: store.newEmptyDraft().confText });
  try {
    await assert.rejects(
      () => store.controlTunnel({ id: saved.id, mode: 'start' }),
      process.platform === 'darwin' ? /no \[Peer\] or Address/ : /only supported on macOS/,
    );
  } finally {
    deleteTunnelConfSecret(saved.id);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('VPN sidebar list toggles tunnel on double-click without opening detail tab, while single-click selects it', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="sidebar"></div></body></html>',
    { pretendToBeVisual: true, url: 'http://localhost/' },
  );
  const g = globalThis;
  const prevWin = Object.getOwnPropertyDescriptor(g, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(g, 'document');
  Object.defineProperty(g, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(g, 'document', { value: dom.window.document, configurable: true, writable: true });
  try {
    const sidebarEl = dom.window.document.getElementById('sidebar');
    const openedTabs = [];
    const calls = [];
    let tunnels = [
      { id: 'wg_1', name: 'alpha', protocol: 'wireguard', hasConf: true, state: 'disconnected', status: 'Inactive' },
      { id: 'wg_2', name: 'beta', protocol: 'wireguard', hasConf: true, state: 'connected', status: 'Active' },
    ];

    const ctrl = createVpnController({
      callTool: async (_name, args) => {
        calls.push(args);
        if (args.action === 'toggle') {
          tunnels = tunnels.map((t) =>
            t.id === args.id
              ? { ...t, state: t.state === 'connected' ? 'disconnected' : 'connected', status: t.state === 'connected' ? 'Inactive' : 'Active' }
              : t,
          );
          const hit = tunnels.find((t) => t.id === args.id);
          return {
            supported: true,
            action: hit.state === 'connected' ? 'start' : 'stop',
            targetName: hit.name,
            tunnels,
            primary: tunnels[0],
            menuBar: { supported: true, visible: false },
          };
        }
        return { supported: true, tunnels, primary: tunnels[0], menuBar: { supported: true, visible: false } };
      },
      ICONS: { plus: '+', refresh: 'r', clear: 'x' },
      showToast: () => {},
      openVpnTabInWorkbench: (t) => openedTabs.push(t.id),
      closeVpnTabById: () => {},
      rerenderSidebar: () => ctrl.renderVpnSidebarBody(sidebarEl),
      rerenderViewer: () => {},
      rerenderChrome: () => {},
    });

    await ctrl.refresh({ silent: false });
    ctrl.renderVpnSidebarBody(sidebarEl);

    const row1 = sidebarEl.querySelector('[data-vpn-select="wg_1"]');
    assert.ok(row1.getAttribute('title').includes('Double-click to connect'));
    // Two rapid clicks trigger direct toggle without opening the detail tab
    row1.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }));
    row1.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }));
    await new Promise((r) => setTimeout(r, 280));
    assert.deepEqual(openedTabs, []);
    assert.deepEqual(
      calls.filter((c) => c.action === 'toggle'),
      [{ action: 'toggle', id: 'wg_1' }],
    );

    // Native dblclick on connected tunnel toggles it off directly
    const row2 = sidebarEl.querySelector('[data-vpn-select="wg_2"]');
    assert.ok(row2.getAttribute('title').includes('Double-click to disconnect'));
    row2.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(openedTabs, []);
    assert.deepEqual(
      calls.filter((c) => c.action === 'toggle'),
      [{ action: 'toggle', id: 'wg_1' }, { action: 'toggle', id: 'wg_2' }],
    );

    // Single click selects and opens the detail tab after the double-click window
    sidebarEl.querySelector('[data-vpn-select="wg_2"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }));
    await new Promise((r) => setTimeout(r, 280));
    assert.deepEqual(openedTabs, ['wg_2']);
  } finally {
    if (prevWin) Object.defineProperty(g, 'window', prevWin);
    if (prevDoc) Object.defineProperty(g, 'document', prevDoc);
  }
});

test('VPN 2-Tier Workbench supports inline peek, segmented modes, peer inspector, and guard rail toggle', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="sidebar"></div><div id="viewer"></div></body></html>',
    { pretendToBeVisual: true, url: 'http://localhost/' },
  );
  const g = globalThis;
  const prevWin = Object.getOwnPropertyDescriptor(g, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(g, 'document');
  Object.defineProperty(g, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(g, 'document', { value: dom.window.document, configurable: true, writable: true });
  try {
    const doc = dom.window.document;
    const sidebarEl = doc.getElementById('sidebar');
    const viewerEl = doc.getElementById('viewer');
    const openedTabs = [];
    const activeTab = { vpnId: 'wg_1' };
    const tunnels = [
      {
        id: 'wg_1',
        name: 'office-wg',
        protocol: 'wireguard',
        protocolLabel: 'WireGuard',
        engine: 'wg-quick',
        hasConf: true,
        state: 'connected',
        status: 'Active',
        interface: { publicKey: 'pub_iface', addresses: ['10.8.0.2/24'], dns: ['10.8.0.1'], listenPort: 51820, mtu: 1420 },
        peers: [
          { publicKey: 'pub_peer_1', hasPresharedKey: true, allowedIPs: ['10.8.0.0/24'], endpoint: 'vpn1.example:51820', persistentKeepalive: 25 },
          { publicKey: 'pub_peer_2', hasPresharedKey: false, allowedIPs: ['0.0.0.0/0'], endpoint: 'vpn2.example:51820' },
        ],
      },
      {
        id: 'ovpn_1',
        name: 'prod-ovpn',
        protocol: 'openvpn',
        protocolLabel: 'OpenVPN',
        engine: 'openvpn',
        hasConf: true,
        state: 'disconnected',
        status: 'Inactive',
        openvpn: { remotes: ['198.51.100.10:1194'], proto: 'udp', dev: 'tun' },
        peers: [],
      },
    ];

    const ctrl = createVpnController({
      callTool: async (_name, args) => {
        if (args.action === 'get_conf') {
          return { id: 'wg_1', name: 'office-wg', protocol: 'wireguard', hasConf: true, confText: '[Interface]\nAddress = 10.8.0.2/24\n' };
        }
        return { supported: true, tunnels, primary: tunnels[0], menuBar: { supported: true, visible: true } };
      },
      ICONS: { plus: '+', refresh: 'r', clear: 'x' },
      showToast: () => {},
      openVpnTabInWorkbench: (t) => openedTabs.push(t.id),
      closeVpnTabById: () => {},
      rerenderSidebar: () => ctrl.renderVpnSidebarBody(sidebarEl),
      rerenderViewer: () => ctrl.renderVpnTabBody(activeTab, viewerEl),
      rerenderChrome: () => {},
    });

    await ctrl.refresh({ silent: false });
    ctrl.renderVpnSidebarBody(sidebarEl);
    ctrl.renderVpnTabBody(activeTab, viewerEl);

    // Sidebar groups Active vs Profiles & toggles inline peek without opening tab
    const groupText = (id) =>
      sidebarEl.querySelector(`[data-vpn-group="${id}"]`).textContent.replace(/\s+/g, ' ').trim();
    assert.equal(groupText('active'), 'Active & Alerts 1');
    assert.equal(groupText('rest'), 'Profiles 1');

    // A group folds and unfolds like the sections on the other pages
    const rowCount = () => sidebarEl.querySelectorAll('.vpn-tunnel-row').length;
    assert.equal(rowCount(), 2);
    sidebarEl.querySelector('[data-vpn-group="rest"]').click();
    assert.equal(rowCount(), 1);
    assert.equal(sidebarEl.querySelector('[data-vpn-group="rest"]').getAttribute('aria-expanded'), 'false');
    sidebarEl.querySelector('[data-vpn-group="rest"]').click();
    assert.equal(rowCount(), 2);
    sidebarEl.querySelector('[data-vpn-peek-row="wg_1"]').click();
    assert.equal(openedTabs.length, 0);
    assert.ok(sidebarEl.querySelector('.vpn-peek-drawer').textContent.includes('vpn1.example:51820'));

    // Workbench switches peers in Guard Rail, switches to Routing & DNS and Config modes, and toggles Guard Rail
    viewerEl.querySelector('[data-vpn-peer-idx="1"]').click();
    assert.ok(viewerEl.querySelector('.vpn-guard-rail').textContent.includes('pub_peer_2'));

    viewerEl.querySelector('[data-vpn-tab-mode="routes"]').click();
    assert.ok(viewerEl.querySelector('.vpn-route-table').textContent.includes('0.0.0.0/0'));

    viewerEl.querySelector('[data-vpn-tab-mode="config"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(viewerEl.querySelector('.vpn-conf-preview').textContent.includes('Address = 10.8.0.2/24'));

    doc.getElementById('wgBtnInspector').click();
    assert.equal(viewerEl.querySelector('.vpn-guard-rail'), null);
  } finally {
    if (prevWin) Object.defineProperty(g, 'window', prevWin);
    if (prevDoc) Object.defineProperty(g, 'document', prevDoc);
  }
});
