import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HostStore,
  exportHosts,
  hostOptionArgs,
  normalizePortForwards,
  parseImportedHosts,
  portForwardArgs,
  validateHostFields,
} from '../src/ssh_hosts.mjs';
import { buildTunnelCommand, PortForwardManager } from '../src/port_forward.mjs';
import { parseJumpSpec, parseModeString, rightsToMode } from '../src/sftp.mjs';
import { classifySshChunk } from '../src/terminal.mjs';
import { formatHostSshConfig } from '../src/ui/terminal_copy.mjs';

test('port forwarding rules are validated and turned into ssh arguments', () => {
  const rules = normalizePortForwards([
    { type: 'local', bindPort: 8080, destHost: 'db.internal', destPort: 5432 },
    { type: 'remote', bindPort: 9000, destHost: '127.0.0.1', destPort: 3000 },
    { type: 'dynamic', bindPort: 1080 },
    { type: 'local', bindAddress: '::1', bindPort: 8443, destHost: '2001:db8::5', destPort: 443 },
  ]);
  assert.deepEqual(rules.map(portForwardArgs), [
    ['-L', '127.0.0.1:8080:db.internal:5432'],
    ['-R', 'localhost:9000:127.0.0.1:3000'],
    ['-D', '127.0.0.1:1080'],
    ['-L', '[::1]:8443:[2001:db8::5]:443'],
  ]);
  assert.throws(() => normalizePortForwards([{ type: 'local', bindPort: 80 }]), /destination host/);
  assert.throws(() => normalizePortForwards([{ type: 'local', bindPort: 70000, destHost: 'a', destPort: 1 }]), /port/);
  assert.throws(() => normalizePortForwards([{ type: 'local', bindPort: 1, destHost: '-oProxyCommand=x', destPort: 1 }]), /Invalid/);
  assert.throws(() => normalizePortForwards([{ type: 'x', bindPort: 1 }]), /type/);
});

test('host options: keepalive and agent forwarding map to ssh flags; startup command must be one line', () => {
  const h = validateHostFields({ hostname: 'h', keepAliveInterval: 30, agentForwarding: true, startupCommand: 'tmux a' });
  assert.deepEqual(hostOptionArgs(h), ['-o', 'ServerAliveInterval=30', '-A']);
  assert.equal(h.autoReconnect, true);
  assert.equal(validateHostFields({ hostname: 'h', keepAliveInterval: -5 }).keepAliveInterval, 0);
  assert.throws(() => validateHostFields({ hostname: 'h', startupCommand: 'a\nb' }), /single line/);
});

test('protocols: telnet defaults to port 23, serial needs a /dev path and a known baud rate', () => {
  assert.equal(validateHostFields({ hostname: 'router', protocol: 'telnet' }).port, 23);
  const serial = validateHostFields({ hostname: '/dev/tty.usbserial-1410', protocol: 'serial', baudRate: 9600 });
  assert.equal(serial.baudRate, 9600);
  assert.deepEqual(serial.portForwards, []);
  assert.throws(() => validateHostFields({ hostname: '/etc/passwd; rm', protocol: 'serial' }), /Serial device/);
  assert.throws(() => validateHostFields({ hostname: '/dev/ttyS0', protocol: 'serial', baudRate: 123 }), /baud/);
  assert.equal(validateHostFields({ hostname: 'x', protocol: 'bogus' }).protocol, 'ssh');
});

test('PuTTY .reg and MobaXterm imports keep host, port, user, protocol and forwards', () => {
  const reg = [
    'Windows Registry Editor Version 5.00',
    '',
    '[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\prod%20web]',
    '"HostName"="deploy@10.0.0.5"',
    '"PortNumber"=dword:00000016',
    '"Protocol"="ssh"',
    '"PortForwardings"="L8080=localhost:80,D1080"',
    '',
    '[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\switch]',
    '"HostName"="192.168.1.2"',
    '"PortNumber"=dword:00000017',
    '"Protocol"="telnet"',
    '',
    '[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\serial]',
    '"HostName"="COM3"',
    '"Protocol"="serial"',
  ].join('\r\n');
  const putty = parseImportedHosts('putty', reg);
  assert.equal(putty.length, 2);
  assert.equal(putty[0].label, 'prod web');
  assert.equal(putty[0].username, 'deploy');
  assert.equal(putty[0].port, 22);
  assert.equal(putty[0].portForwards.length, 2);
  assert.equal(putty[1].protocol, 'telnet');
  assert.equal(putty[1].port, 23);

  const moba = parseImportedHosts(
    'mobaxterm',
    '[Bookmarks]\nSubRep=\nImgNum=42\nweb01=#109#0%10.1.1.1%2222%root%%-1%-1%%%\n[Bookmarks_1]\nSubRep=Prod\\DB\ndb=#109#0%db.example.com%22%pg%%-1\nrdp=#91#4%win%3389%%\n',
  );
  assert.deepEqual(
    moba.map((h) => [h.label, h.hostname, h.port, h.username, h.group]),
    [
      ['web01', '10.1.1.1', 2222, 'root', 'MobaXterm'],
      ['db', 'db.example.com', 22, 'pg', 'DB'],
    ],
  );
});

test('export round-trips through import and never includes passwords', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-exp-'));
  const store = new HostStore(dir);
  store.saveHost({
    label: 'api',
    hostname: '10.0.0.9',
    username: 'ubuntu',
    tags: ['prod'],
    proxyJump: 'bastion',
    keepAliveInterval: 20,
    portForwards: [{ type: 'local', bindPort: 15432, destHost: 'db', destPort: 5432 }],
  });
  const saved = store.loadSaved();
  const json = exportHosts(saved, 'json');
  assert.equal(/password/i.test(json), false);
  const back = parseImportedHosts('json', json);
  assert.equal(back[0].proxyJump, 'bastion');
  assert.deepEqual(back[0].tags, ['prod']);
  assert.equal(back[0].portForwards[0].destPort, 5432);
  assert.equal(back[0].keepAliveInterval, 20);

  const cfg = exportHosts(saved, 'ssh_config');
  assert.match(cfg, /Host api\n  HostName 10\.0\.0\.9\n  User ubuntu\n/);
  assert.match(cfg, /ProxyJump bastion/);
  assert.match(cfg, /LocalForward 127\.0\.0\.1:15432 db:5432/);

  const csv = exportHosts(saved, 'csv');
  const fromCsv = parseImportedHosts('csv', csv);
  assert.equal(fromCsv[0].proxyJump, 'bastion');
  assert.deepEqual(fromCsv[0].tags, ['prod']);
});

test('tunnel command uses -N, ExitOnForwardFailure and BatchMode without a saved password', () => {
  const host = { id: 'h', hostname: '10.0.0.1', username: 'u', proxyJump: 'jump', agentForwarding: true };
  const { args } = buildTunnelCommand(host, { type: 'dynamic', bindPort: 1080 });
  assert.equal(args[0], '-N');
  assert.ok(args.includes('ExitOnForwardFailure=yes'));
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(!args.includes('-A'), 'tunnels never forward the agent');
  assert.deepEqual(args.slice(-3), ['-D', '127.0.0.1:1080', 'u@10.0.0.1']);
  const alias = buildTunnelCommand({ id: 'a', source: 'ssh_config', sshAlias: 'prod' }, { type: 'local', bindPort: 1, destHost: 'x', destPort: 2 });
  assert.deepEqual(alias.args.slice(-3), ['-L', '127.0.0.1:1:x:2', 'prod']);
});

test('PortForwardManager reports failures from ssh stderr and stops cleanly', async () => {
  const { EventEmitter } = await import('node:events');
  const fakeSpawn = () => {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => setImmediate(() => proc.emit('exit', 0));
    setImmediate(() => {
      proc.stderr.emit('data', Buffer.from('bind [127.0.0.1]:8080: Address already in use\n'));
      proc.emit('exit', 255);
    });
    return proc;
  };
  const pf = new PortForwardManager({ spawnFn: fakeSpawn });
  const host = { id: 'h1', hostname: 'x', portForwards: [{ type: 'local', bindPort: 8080, destHost: 'y', destPort: 80 }] };
  const t = await pf.start(host, 0);
  assert.equal(t.status, 'failed');
  assert.match(t.error, /Address already in use/);
  await assert.rejects(pf.start(host, 5), /not found/);
  await assert.rejects(pf.start({ ...host, id: undefined }, 0), /Save the host/);
});

test('SFTP helpers: jump spec, permission modes', () => {
  assert.deepEqual(parseJumpSpec('ops@bastion:2200'), { hostname: 'bastion', port: 2200, username: 'ops' });
  assert.deepEqual(parseJumpSpec('[2001:db8::1]:22'), { hostname: '2001:db8::1', port: 22, username: '' });
  assert.deepEqual(parseJumpSpec('bastion'), { hostname: 'bastion', port: 22, username: '' });
  assert.equal(rightsToMode({ user: 'rwx', group: 'r-x', other: 'r--' }), 0o754);
  assert.equal(parseModeString('0644'), 0o644);
  assert.throws(() => parseModeString('888'), /octal/);
});

test('ssh notices without a tty are not mistaken for a ready shell', () => {
  assert.equal(classifySshChunk('Pseudo-terminal will not be allocated because stdin is not a terminal.\r\n').interactive, false);
  assert.equal(classifySshChunk('Trying 10.0.0.1...\r\n').interactive, false);
});

test('Copy SSH config includes ProxyJump, keepalive and forwards', () => {
  const text = formatHostSshConfig({
    label: 'api',
    hostname: '10.0.0.9',
    proxyJump: 'bastion',
    keepAliveInterval: 15,
    portForwards: [{ type: 'dynamic', bindPort: 1080 }],
  });
  assert.match(text, /ProxyJump bastion/);
  assert.match(text, /ServerAliveInterval 15/);
  assert.match(text, /DynamicForward 127\.0\.0\.1:1080/);
});
