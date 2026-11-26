import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED = new Set(['config', 'known_hosts', 'authorized_keys', 'environment', 'rc']);
const MAX_IMPORT_BYTES = 64 * 1024;

function sshDir() {
  return join(homedir(), '.ssh');
}

function keyPathFor(name) {
  const clean = String(name || '').trim();
  if (!NAME_RE.test(clean) || RESERVED.has(clean) || clean.endsWith('.pub')) {
    throw new Error('Key name may use letters, digits, "." "_" and "-" (and must not start with a dot).');
  }
  return join(sshDir(), clean);
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    // execFile with an argument array: no shell, so the name and comment cannot inject commands
    execFile(cmd, args, { timeout: 20000, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err.message || '').trim().split('\n').pop();
        reject(new Error(detail || `${cmd} failed`));
      } else {
        resolve(String(stdout || ''));
      }
    });
  });
}

function ensureSshDir() {
  mkdirSync(sshDir(), { recursive: true, mode: 0o700 });
}

/**
 * Creates a new unencrypted key pair. No passphrase on purpose: passing one as an ssh-keygen argument
 * would expose it in the process list. Users can add one later with `ssh-keygen -p`.
 */
export async function generateSshKey({ name, type = 'ed25519', comment = '' } = {}) {
  if (!['ed25519', 'rsa'].includes(type)) throw new Error('Key type must be ed25519 or rsa.');
  const keyPath = keyPathFor(name);
  if (existsSync(keyPath)) throw new Error(`${name} already exists in ~/.ssh.`);
  ensureSshDir();
  const args = ['-t', type];
  if (type === 'rsa') args.push('-b', '4096');
  args.push('-f', keyPath, '-N', '', '-C', String(comment || '').slice(0, 200), '-q');
  await run('ssh-keygen', args);
  return {
    path: `~/.ssh/${name}`,
    publicKey: readFileSync(`${keyPath}.pub`, 'utf-8').trim(),
  };
}

/** Imports an unencrypted private key (pasted or from a file) and derives its .pub file. */
export async function importSshKey({ name, privateKeyText = '' } = {}) {
  const keyPath = keyPathFor(name);
  if (existsSync(keyPath)) throw new Error(`${name} already exists in ~/.ssh.`);
  const text = String(privateKeyText || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new Error('Choose a private key file to import.');
  if (Buffer.byteLength(text, 'utf-8') > MAX_IMPORT_BYTES) throw new Error('That file is too large to be a private key.');
  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) throw new Error('That file does not look like a private key.');
  ensureSshDir();
  writeFileSync(keyPath, `${text}\n`, { mode: 0o600, flag: 'wx' });
  try {
    const pub = (await run('ssh-keygen', ['-y', '-f', keyPath])).trim();
    if (!pub.startsWith('ssh-') && !pub.startsWith('ecdsa-')) throw new Error('Could not read the public key.');
    writeFileSync(`${keyPath}.pub`, `${pub}\n`, { mode: 0o644, flag: 'wx' });
    return { path: `~/.ssh/${name}`, publicKey: pub };
  } catch (err) {
    rmSync(keyPath, { force: true });
    throw new Error(
      `Import failed: ${err.message}. Passphrase-protected keys cannot be imported yet; decrypt the key with ssh-keygen -p first.`,
    );
  }
}
