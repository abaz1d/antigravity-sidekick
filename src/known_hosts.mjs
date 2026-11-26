import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// OpenSSH-compatible known_hosts checking for connections that do not go through the `ssh` binary
// (SFTP via ssh2). Mirrors `StrictHostKeyChecking=accept-new`, which the terminal uses: unknown hosts
// are trusted on first use and recorded; a changed key is always refused.

export function defaultKnownHostsFile() {
  return join(homedir(), '.ssh', 'known_hosts');
}

export function knownHostsPattern(hostname, port = 22) {
  const host = String(hostname || '').toLowerCase();
  return Number(port) && Number(port) !== 22 ? `[${host}]:${Number(port)}` : host;
}

/** Key type ("ssh-ed25519", ...) from an SSH wire-format public key blob. */
export function sshKeyType(keyBlob) {
  const buf = Buffer.isBuffer(keyBlob) ? keyBlob : Buffer.from(keyBlob || []);
  if (buf.length < 4) return '';
  const len = buf.readUInt32BE(0);
  if (len <= 0 || len > 64 || buf.length < 4 + len) return '';
  return buf.subarray(4, 4 + len).toString('latin1');
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function hostFieldMatches(field, pattern) {
  if (field.startsWith('|1|')) {
    const [, , salt, hash] = field.split('|');
    if (!salt || !hash) return false;
    try {
      const digest = createHmac('sha1', Buffer.from(salt, 'base64')).update(pattern).digest('base64');
      return digest === hash;
    } catch {
      return false;
    }
  }
  let matched = false;
  for (const part of field.split(',')) {
    if (!part) continue;
    if (part.startsWith('!')) {
      if (globToRegExp(part.slice(1)).test(pattern)) return false;
    } else if (globToRegExp(part).test(pattern)) {
      matched = true;
    }
  }
  return matched;
}

/** Parses known_hosts text into the entries that apply to `pattern`. */
export function findKnownHostEntries(text, pattern) {
  const entries = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    let marker = '';
    if (fields[0].startsWith('@')) marker = fields.shift();
    if (fields.length < 3) continue;
    const [hosts, keyType, keyB64] = fields;
    if (marker === '@cert-authority') continue; // CA trust is not supported here; fall through to normal checks
    if (!hostFieldMatches(hosts, pattern)) continue;
    entries.push({ marker, keyType, keyB64 });
  }
  return entries;
}

/**
 * Checks a presented host key against known_hosts.
 * Returns { ok, status: 'known' | 'added' | 'changed' | 'revoked', message? }.
 */
export function checkHostKey(hostname, port, keyBlob, { file = defaultKnownHostsFile(), addUnknown = true } = {}) {
  const pattern = knownHostsPattern(hostname, port);
  const presented = Buffer.from(keyBlob).toString('base64');
  const keyType = sshKeyType(keyBlob);
  const text = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  const entries = findKnownHostEntries(text, pattern);

  if (entries.some((e) => e.marker === '@revoked' && e.keyB64 === presented)) {
    return { ok: false, status: 'revoked', message: `Host key for ${pattern} is marked @revoked in ${file}.` };
  }
  const normal = entries.filter((e) => !e.marker);
  if (normal.some((e) => e.keyB64 === presented)) return { ok: true, status: 'known' };

  // Match OpenSSH StrictHostKeyChecking=accept-new: once any key is recorded for a host, refuse
  // any different key (even of another algorithm) so a MITM cannot downgrade/switch key types.
  if (normal.length > 0) {
    return {
      ok: false,
      status: 'changed',
      message:
        `REMOTE HOST KEY CHANGED for ${pattern} (${keyType || 'unknown type'}). ` +
        `This can mean someone is intercepting the connection. If the server was legitimately reinstalled, ` +
        `remove the old entry with: ssh-keygen -R "${pattern}"`,
    };
  }

  if (!addUnknown) {
    return { ok: false, status: 'unknown', message: `Host ${pattern} is not in ${file}.` };
  }
  if (!keyType) {
    return { ok: false, status: 'unknown', message: `Could not read the host key type for ${pattern}.` };
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const needsNewline = text.length > 0 && !text.endsWith('\n');
  appendFileSync(file, `${needsNewline ? '\n' : ''}${pattern} ${keyType} ${presented}\n`, { mode: 0o600 });
  return { ok: true, status: 'added' };
}

/** Builds an ssh2 `hostVerifier` and a holder for the refusal reason (ssh2 only reports a generic error). */
export function createHostVerifier(hostname, port, options = {}) {
  const result = { status: null, message: null };
  const verifier = (keyBlob) => {
    try {
      const r = checkHostKey(hostname, port, keyBlob, options);
      result.status = r.status;
      result.message = r.message || null;
      return r.ok;
    } catch (err) {
      result.status = 'error';
      result.message = `Host key check failed: ${err?.message || err}`;
      return false;
    }
  };
  return { verifier, result };
}

/** OpenSSH-style SHA256 fingerprint for a base64 key blob (as stored in known_hosts). */
export function fingerprintSha256(keyB64) {
  const digest = createHash('sha256').update(Buffer.from(String(keyB64 || ''), 'base64')).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

/** Lists every key line in known_hosts. Hashed host names are shown as "(hashed)". */
export function listKnownHosts(file = defaultKnownHostsFile()) {
  const text = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  const out = [];
  text.split('\n').forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const fields = line.split(/\s+/);
    let marker = '';
    if (fields[0].startsWith('@')) marker = fields.shift();
    if (fields.length < 3) return;
    const [hosts, keyType, keyB64] = fields;
    out.push({
      lineNo: idx + 1,
      line: raw.replace(/\r$/, ''),
      marker,
      hosts: hosts.startsWith('|1|') ? '(hashed)' : hosts,
      keyType,
      fingerprint: fingerprintSha256(keyB64),
    });
  });
  return out;
}

/**
 * Removes one known_hosts line. The caller passes the line it saw; if the file changed since
 * (line moved or edited), nothing is removed. A backup is written next to the file first.
 */
export function removeKnownHostLine({ file = defaultKnownHostsFile(), lineNo, line } = {}) {
  if (!existsSync(file)) throw new Error('known_hosts does not exist.');
  const text = readFileSync(file, 'utf-8');
  const lines = text.split('\n');
  const idx = Number(lineNo) - 1;
  const current = lines[idx];
  if (current === undefined || current.replace(/\r$/, '') !== String(line ?? '').replace(/\r$/, '')) {
    throw new Error('known_hosts changed since it was listed. Reload the list and try again.');
  }
  writeFileSync(`${file}.sidekick.bak`, text, { mode: 0o600 });
  lines.splice(idx, 1);
  writeFileSync(file, lines.join('\n'), { mode: 0o600 });
  return { removed: true, backup: `${file}.sidekick.bak` };
}
