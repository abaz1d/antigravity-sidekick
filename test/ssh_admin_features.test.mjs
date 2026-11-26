import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HostStore,
  filterSshOptions,
  normalizeTags,
  parseQuickConnect,
  parseSshConfig,
  validateHostFields,
} from '../src/ssh_hosts.mjs';
import { fingerprintSha256, listKnownHosts, removeKnownHostLine } from '../src/known_hosts.mjs';
import { generateSshKey, importSshKey } from '../src/ssh_keys.mjs';

function withHome(fn) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), 'sk-home-'));
    mkdirSync(join(home, '.ssh'), { recursive: true, mode: 0o700 });
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      await fn(home);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevProfile;
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  };
}

test('Quick Connect parses -J and safe -o options and rejects forwarding flags', () => {
  const jump = parseQuickConnect('ssh -J bastion ubuntu@10.0.5.20', []);
  assert.equal(jump.hostname, '10.0.5.20');
  assert.equal(jump.username, 'ubuntu');
  assert.equal(jump.proxyJump, 'bastion');

  const opts = parseQuickConnect('ssh -o ServerAliveInterval=30 user@host', []);
  assert.equal(opts.hostname, 'host');
  assert.deepEqual(opts.sshOptions, ['ServerAliveInterval=30']);

  assert.throws(() => parseQuickConnect('ssh -L 8080:localhost:80 root@example.com', []), /not supported/);
  assert.throws(() => parseQuickConnect('ssh -o ProxyCommand=evil host', []), /does not support/);
  assert.throws(() => parseQuickConnect('ssh host ls -la', []), /Unexpected argument/);
});

test('filterSshOptions keeps only allowlisted Key=value pairs', () => {
  assert.deepEqual(
    filterSshOptions(['ServerAliveInterval=30', 'ProxyCommand=curl x', 'ForwardAgent=yes', 'Bad Value', 42]),
    ['ServerAliveInterval=30', 'ForwardAgent=yes'],
  );
});

test('normalizeTags trims, dedupes case-insensitively and caps the count', () => {
  assert.deepEqual(normalizeTags('prod, DB, prod,, web'), ['prod', 'DB', 'web']);
  assert.equal(normalizeTags(Array.from({ length: 30 }, (_, i) => `t${i}`)).length, 10);
  assert.deepEqual(validateHostFields({ hostname: 'h', tags: ['a', 'a'] }).tags, ['a']);
});

test('ssh_config: Host * supplies defaults and Match blocks do not leak into the previous host', () => {
  const hosts = parseSshConfig(
    'Host *\n  User deploy\nHost bastion\n  HostName b.example.com\nHost prod-db\n  HostName 10.0.5.20\n  ProxyJump bastion\nMatch host *.internal\n  User admin\n',
  );
  const byLabel = Object.fromEntries(hosts.map((h) => [h.label, h]));
  assert.equal(byLabel.bastion.username, 'deploy');
  assert.equal(byLabel['prod-db'].proxyJump, 'bastion');
  assert.equal(byLabel['prod-db'].username, 'deploy');
  assert.equal(hosts.some((h) => h.label === '*'), false);
});

test('HostStore keeps tags and ProxyJump on import and records last use', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-store-'));
  const store = new HostStore(dir);
  store.importMany('ssh_config', 'Host prod-db\n  HostName 10.0.5.20\n  ProxyJump bastion\n');
  const [saved] = store.loadSaved();
  assert.equal(saved.proxyJump, 'bastion');
  const saveRes = store.saveHost({ id: saved.id, label: 'prod-db', hostname: '10.0.5.20', tags: ['prod'], proxyJump: 'bastion' });
  assert.deepEqual(saveRes.tags, ['prod']);
  store.markUsed(saved.id, 1700000000000);
  assert.equal(store.listAll().hosts.find((h) => h.id === saved.id).lastUsedAt, 1700000000000);
});

test('known_hosts: lists fingerprints, hides hashed names, and removes only the exact line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-kh-'));
  const file = join(dir, 'known_hosts');
  const key = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
  writeFileSync(file, `# c\nexample.com ssh-ed25519 ${key}\n|1|abc= ssh-ed25519 ${key}\n`);
  const entries = listKnownHosts(file);
  assert.deepEqual(entries.map((e) => e.hosts), ['example.com', '(hashed)']);
  assert.equal(entries[0].fingerprint, fingerprintSha256(key));
  assert.throws(() => removeKnownHostLine({ file, lineNo: 2, line: 'stale' }), /changed since/);
  const res = removeKnownHostLine({ file, lineNo: 2, line: entries[0].line });
  assert.equal(res.removed, true);
  assert.equal(existsSync(`${file}.sidekick.bak`), true);
  assert.equal(listKnownHosts(file).length, 1);
});

test('key generation and import write private keys with 0600 and reject unsafe names', withHome(async (home) => {
  const gen = await generateSshKey({ name: 'sk_test', type: 'ed25519', comment: 't' });
  assert.match(gen.publicKey, /^ssh-ed25519 /);
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(home, '.ssh', 'sk_test')).mode & 0o777, 0o600);
  }
  await assert.rejects(generateSshKey({ name: 'sk_test' }), /already exists/);
  await assert.rejects(generateSshKey({ name: '../escape' }), /may use letters/);
  await assert.rejects(generateSshKey({ name: 'config' }), /may use letters|config/);

  const srcDir = join(home, 'src');
  mkdirSync(srcDir);
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', join(srcDir, 'k'), '-q']);
  const priv = readFileSync(join(srcDir, 'k'), 'utf-8');
  const imp = await importSshKey({ name: 'imported', privateKeyText: priv });
  assert.match(imp.publicKey, /^ssh-ed25519 /);
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(home, '.ssh', 'imported')).mode & 0o777, 0o600);
  }
  await assert.rejects(importSshKey({ name: 'nope', privateKeyText: 'hello' }), /does not look like a private key/);
  assert.equal(existsSync(join(home, '.ssh', 'nope')), false);
}));
