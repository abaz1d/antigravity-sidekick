import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { chmod as chmodLocal } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, posix, resolve, sep } from 'node:path';
import { expandTilde, getHostPassword, validateHostFields } from './ssh_hosts.mjs';
import { createHostVerifier } from './known_hosts.mjs';

const MAX_LIST_ENTRIES = 2000;
const IDLE_TTL_MS = 20 * 60 * 1000;
const MAX_UPLOAD_CHUNK_BYTES = 512 * 1024;
export const MAX_EDIT_BYTES = 5 * 1024 * 1024;

let ssh2Promise = null;
async function loadSsh2() {
  if (!ssh2Promise) ssh2Promise = import('ssh2').then((m) => m.default || m);
  return ssh2Promise;
}

/** "[user@]host[:port]" (IPv6 as [addr]:port) -> parts. */
export function parseJumpSpec(spec) {
  const clean = String(spec || '').trim();
  let rest = clean;
  let username = '';
  const at = rest.lastIndexOf('@');
  if (at > 0) {
    username = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  let hostname = rest;
  let port = 22;
  const v6 = rest.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) {
    hostname = v6[1];
    if (v6[2]) port = Number(v6[2]);
  } else if (/^[^:]+:\d+$/.test(rest)) {
    const idx = rest.lastIndexOf(':');
    hostname = rest.slice(0, idx);
    port = Number(rest.slice(idx + 1));
  }
  return { hostname, port, username };
}

/** Mode helpers: "rwxr-xr-x" <-> 0o755 */
export function rightsToMode(rights) {
  if (!rights) return null;
  const part = (str = '') => (str.includes('r') ? 4 : 0) + (str.includes('w') ? 2 : 0) + (/[xst]/.test(str) ? 1 : 0);
  return (part(rights.user) << 6) | (part(rights.group) << 3) | part(rights.other);
}

export function parseModeString(mode) {
  const clean = String(mode ?? '').trim();
  if (!/^[0-7]{3,4}$/.test(clean)) throw new Error('Permissions must be an octal mode like 644 or 0755.');
  return parseInt(clean, 8);
}

function buildAuthConfig(clean, host, { password = '', passphrase = '' } = {}) {
  const cfg = {};
  const resolvedPassword = password || (host.hasPassword && host.id ? getHostPassword(host.id) : null);
  if (clean.identityFile) {
    const keyPath = expandTilde(clean.identityFile);
    if (!existsSync(keyPath)) throw new Error(`SSH key not found: ${clean.identityFile}`);
    cfg.privateKey = readFileSync(keyPath);
    if (passphrase) cfg.passphrase = passphrase;
  }
  if (resolvedPassword) cfg.password = resolvedPassword;
  if (!cfg.privateKey && !cfg.password) {
    if (process.env.SSH_AUTH_SOCK) {
      cfg.agent = process.env.SSH_AUTH_SOCK;
    } else {
      const fallbackKey = defaultPrivateKey({ allowEncrypted: Boolean(passphrase) });
      if (fallbackKey) {
        cfg.privateKey = fallbackKey;
        if (passphrase) cfg.passphrase = passphrase;
      }
    }
  }
  return cfg;
}

let sftpCtorPromise = null;
async function loadSftpClient() {
  if (!sftpCtorPromise) {
    sftpCtorPromise = import('ssh2-sftp-client').then((m) => m.default || m);
  }
  return sftpCtorPromise;
}

function publicTransfer(rec) {
  const { channel: _channel, ...rest } = rec;
  return rest;
}

function sortEntries(entries) {
  return entries.sort((a, b) => {
    const aDir = a.type === 'dir' ? 0 : 1;
    const bDir = b.type === 'dir' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

function isEncryptedKeyBuffer(buf) {
  const head = buf.subarray(0, 512).toString('utf-8');
  if (/ENCRYPTED/i.test(head)) return true;
  if (head.includes('BEGIN OPENSSH PRIVATE KEY')) {
    const b64 = buf
      .toString('utf-8')
      .replace(/-----BEGIN OPENSSH PRIVATE KEY-----/, '')
      .replace(/-----END OPENSSH PRIVATE KEY-----/, '')
      .replace(/\s+/g, '');
    try {
      const raw = Buffer.from(b64, 'base64');
      // OpenSSH key header: "openssh-key-v1\0" + uint32 len + ciphername ("none" when unencrypted)
      const magic = 'openssh-key-v1\0';
      if (raw.subarray(0, magic.length).toString('latin1') === magic && raw.length >= magic.length + 8) {
        const len = raw.readUInt32BE(magic.length);
        const cipher = raw.subarray(magic.length + 4, magic.length + 4 + len).toString('latin1');
        return cipher !== 'none';
      }
    } catch {
      return true;
    }
  }
  return false;
}

function defaultPrivateKey({ allowEncrypted = false } = {}) {
  for (const name of ['id_ed25519', 'id_rsa', 'id_ecdsa']) {
    const p = join(homedir(), '.ssh', name);
    if (existsSync(p)) {
      try {
        const buf = readFileSync(p);
        if (!allowEncrypted && isEncryptedKeyBuffer(buf)) continue;
        return buf;
      } catch {
        // Try next key
      }
    }
  }
  return null;
}

function assertNotDangerousRoot(targetPath) {
  const clean = String(targetPath || '').trim();
  const abs = clean ? resolve(clean) : '';
  if (
    !clean ||
    clean === '/' ||
    clean === homedir() ||
    clean === '.' ||
    clean === '..' ||
    (abs && dirname(abs) === abs)
  ) {
    throw new Error('Refusing to remove root or home directory.');
  }
}

export class SftpManager {
  constructor() {
    this.connections = new Map();
    this.transfers = new Map();
    this.pruneTimer = setInterval(() => this._pruneIdle(), 60_000);
    this.pruneTimer.unref();
  }

  _pruneIdle() {
    const now = Date.now();
    for (const [id, entry] of this.connections) {
      if (now - entry.lastUsed > IDLE_TTL_MS) {
        this.disconnect(id).catch(() => {});
      }
    }
    // Keep only recent finished transfers
    for (const [tid, t] of this.transfers) {
      if (t.status !== 'running' && now - t.updatedAt > 5 * 60 * 1000) {
        this.transfers.delete(tid);
      }
    }
  }

  _getConn(connId) {
    const entry = this.connections.get(connId);
    if (!entry) throw new Error('SFTP connection is not active. Reconnect first.');
    entry.lastUsed = Date.now();
    return entry;
  }

  /**
   * Connects to the ProxyJump hop and opens a direct-tcpip channel to the final host.
   * One hop only; the hop's key is checked against known_hosts like the target's.
   */
  async _openJump(clean, { resolveJumpHost, timeoutMs, knownHostsFile }) {
    const { Client } = await loadSsh2();
    const resolved = (resolveJumpHost && resolveJumpHost(clean.proxyJump)) || null;
    const spec = parseJumpSpec(clean.proxyJump);
    const jumpHost = resolved
      ? { ...resolved }
      : { hostname: spec.hostname, port: spec.port, username: spec.username, label: clean.proxyJump };
    if (resolved && spec.username && !resolved.username) jumpHost.username = spec.username;
    const jumpClean = validateHostFields({ ...jumpHost, proxyJump: '' });
    const check = createHostVerifier(jumpClean.hostname, jumpClean.port, knownHostsFile ? { file: knownHostsFile } : {});
    const jumpCfg = {
      host: jumpClean.hostname,
      port: jumpClean.port,
      username: jumpClean.username || userInfo().username,
      readyTimeout: timeoutMs,
      hostVerifier: check.verifier,
      ...buildAuthConfig(jumpClean, jumpHost),
    };
    const conn = new Client();
    await new Promise((resolvePromise, reject) => {
      const onConnectError = (err) => {
        const msg =
          check.result.message && check.result.status !== 'known' && check.result.status !== 'added'
            ? check.result.message
            : err.message;
        reject(new Error(`Jump host ${jumpClean.hostname}:${jumpClean.port}: ${msg}`));
      };
      conn.once('ready', () => {
        conn.off('error', onConnectError);
        // Keep an error listener attached after connect so a dropped jump host never crashes Node
        conn.on('error', () => {});
        resolvePromise();
      });
      conn.once('error', onConnectError);
      conn.connect(jumpCfg);
    });
    const stream = await new Promise((resolvePromise, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        conn.end();
        reject(new Error(`Jump host could not reach ${clean.hostname}:${clean.port}: ${err.message}`));
      };
      const onClose = () => fail(new Error('Jump host closed before forwarding'));
      conn.once('close', onClose);
      conn.forwardOut('127.0.0.1', 0, clean.hostname, clean.port, (err, ch) => {
        conn.off('close', onClose);
        if (settled) {
          ch?.end?.();
          return;
        }
        settled = true;
        if (err) {
          conn.end();
          reject(new Error(`Jump host could not reach ${clean.hostname}:${clean.port}: ${err.message}`));
        } else resolvePromise(ch);
      });
    });
    return { conn, stream, label: `${jumpClean.hostname}:${jumpClean.port}` };
  }

  async connect(host, { password = '', passphrase = '', timeoutMs = 15000, knownHostsFile, resolveJumpHost } = {}) {
    const clean = validateHostFields(host);
    const SftpClient = await loadSftpClient();
    const client = new SftpClient();

    const username = clean.username || userInfo().username;
    // Verify the server key against ~/.ssh/known_hosts before any password or key is sent
    const hostCheck = createHostVerifier(
      clean.hostname,
      clean.port,
      knownHostsFile ? { file: knownHostsFile } : {},
    );
    const cfg = {
      host: clean.hostname,
      port: clean.port,
      username,
      readyTimeout: Math.max(3000, Math.min(30000, Number(timeoutMs) || 15000)),
      retries: 1,
      hostVerifier: hostCheck.verifier,
    };

    Object.assign(cfg, buildAuthConfig(clean, host, { password, passphrase }));

    let jump = null;
    if (clean.proxyJump) {
      jump = await this._openJump(clean, { resolveJumpHost, timeoutMs: cfg.readyTimeout, knownHostsFile });
      cfg.sock = jump.stream;
      cfg.retries = 0; // the forwarded channel cannot be reused for a retry
    }

    try {
      await client.connect(cfg);
      const cwd = await client.cwd();
      const connId = `sftp_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      this.connections.set(connId, {
        connId,
        client,
        hostLabel: clean.label,
        hostname: clean.hostname,
        port: clean.port,
        username,
        jump,
        lastUsed: Date.now(),
      });
      return {
        connId,
        cwd: cwd || '/',
        hostLabel: clean.label,
        target: `${username}@${clean.hostname}:${clean.port}`,
        via: jump ? jump.label : null,
      };
    } catch (err) {
      await client.end().catch(() => {});
      if (jump) jump.conn.end();
      const msg =
        hostCheck.result.message && hostCheck.result.status !== 'known' && hostCheck.result.status !== 'added'
          ? hostCheck.result.message
          : err instanceof Error
            ? err.message
            : String(err);
      throw new Error(`SFTP connect failed (${clean.hostname}:${clean.port}): ${msg}`);
    }
  }

  async disconnect(connId) {
    const entry = this.connections.get(connId);
    if (!entry) return { disconnected: false };
    this.connections.delete(connId);
    for (const t of this.transfers.values()) {
      if (t.connId === connId && t.status === 'running') this.cancelTransfer(t.transferId);
    }
    try {
      await entry.client.end();
    } catch {
      // Ignore disconnect errors
    }
    if (entry.jump) entry.jump.conn.end();
    return { disconnected: true, connId };
  }

  listLocal(dirPath) {
    const target = resolve(expandTilde(dirPath || '') || homedir());
    if (!existsSync(target) || !statSync(target).isDirectory()) {
      throw new Error(`Local directory not found: ${target}`);
    }
    const raw = readdirSync(target, { withFileTypes: true });
    const entries = [];
    for (const ent of raw) {
      const full = join(target, ent.name);
      let type = ent.isDirectory() ? 'dir' : ent.isSymbolicLink() ? 'link' : 'file';
      let size = 0;
      let mtime = 0;
      try {
        const st = statSync(full);
        if (st.isDirectory()) type = 'dir';
        size = st.size;
        mtime = st.mtimeMs;
      } catch {
        // Broken symlink or unreadable entry
      }
      entries.push({ name: ent.name, path: full, type, size, mtime });
    }
    sortEntries(entries);
    const truncated = entries.length > MAX_LIST_ENTRIES;
    const parent = dirname(target);
    return {
      path: target,
      parent: parent !== target ? parent : null,
      entries: truncated ? entries.slice(0, MAX_LIST_ENTRIES) : entries,
      truncated,
    };
  }

  async listRemote(connId, remotePath = '/') {
    const { client } = this._getConn(connId);
    const cleanPath = posix.normalize(remotePath || '/');
    const raw = await client.list(cleanPath);
    const entries = [];
    for (const item of raw) {
      if (item.name === '.' || item.name === '..') continue;
      const type = item.type === 'd' ? 'dir' : item.type === 'l' ? 'link' : 'file';
      entries.push({
        name: item.name,
        path: posix.join(cleanPath, item.name),
        type,
        size: Number(item.size) || 0,
        mtime: Number(item.modifyTime) || 0,
        mode: rightsToMode(item.rights),
      });
    }
    sortEntries(entries);
    const truncated = entries.length > MAX_LIST_ENTRIES;
    const parent = posix.dirname(cleanPath);
    return {
      path: cleanPath,
      parent: parent !== cleanPath ? parent : null,
      entries: truncated ? entries.slice(0, MAX_LIST_ENTRIES) : entries,
      truncated,
    };
  }

  startTransfer({ connId, direction, localPath, remotePath, isDir = false }) {
    const { client } = this._getConn(connId);
    const resolvedLocal = resolve(expandTilde(localPath));
    const cleanRemote = posix.normalize(remotePath);
    if (direction !== 'upload' && direction !== 'download') {
      throw new Error('Transfer direction must be "upload" or "download".');
    }

    const transferId = `xfer_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const name = direction === 'upload' ? basename(resolvedLocal) : posix.basename(cleanRemote);
    const record = {
      transferId,
      connId,
      direction,
      name,
      localPath: resolvedLocal,
      remotePath: cleanRemote,
      isDir: Boolean(isDir),
      transferred: 0,
      total: 0,
      percent: 0,
      status: 'running',
      error: null,
      updatedAt: Date.now(),
    };
    this.transfers.set(transferId, record);

    const step = (totalTransferred, _chunk, total) => {
      record.transferred = totalTransferred;
      record.total = total;
      record.percent = total > 0 ? Math.min(100, Math.round((totalTransferred / total) * 100)) : 0;
      record.updatedAt = Date.now();
    };

    // Directory transfers check this between files; file transfers close their own channel.
    const notCancelled = () => !record.cancelled;
    const fileXfer = (method, from, to) =>
      new Promise((resolvePromise, reject) => {
        const sshConn = client.client;
        if (!sshConn || typeof sshConn.sftp !== 'function') {
          // Fallback: shared channel (not cancellable mid-file)
          client[method](from, to, { step }).then(resolvePromise, reject);
          return;
        }
        sshConn.sftp((err, channel) => {
          if (err) return reject(err);
          if (record.cancelled) {
            // Cancelled while the channel was opening
            try {
              channel.end();
            } catch {
              // ignore
            }
            return reject(new Error('Cancelled'));
          }
          record.channel = channel;
          channel[method](from, to, { step }, (xferErr) => {
            record.channel = null;
            try {
              channel.end();
            } catch {
              // already closed
            }
            if (record.cancelled) reject(new Error('Cancelled'));
            else if (xferErr) reject(xferErr);
            else resolvePromise();
          });
        });
      });

    const run = async () => {
      try {
        if (direction === 'upload') {
          if (!existsSync(resolvedLocal)) throw new Error(`Local source not found: ${resolvedLocal}`);
          const srcIsDir = isDir || statSync(resolvedLocal).isDirectory();
          if (srcIsDir) {
            await client.uploadDir(resolvedLocal, cleanRemote, { filter: notCancelled });
            record.percent = 100;
          } else {
            const st = statSync(resolvedLocal);
            record.total = st.size;
            await fileXfer('fastPut', resolvedLocal, cleanRemote);
            record.transferred = st.size;
            record.percent = 100;
          }
        } else {
          if (isDir) {
            mkdirSync(resolvedLocal, { recursive: true });
            const remotePrefix = cleanRemote.endsWith('/') ? cleanRemote : `${cleanRemote}/`;
            const safeDownloadFilter = (fullRemotePath) => {
              if (record.cancelled) return false;
              const p = String(fullRemotePath || '');
              const rel = p.startsWith(remotePrefix) ? p.slice(remotePrefix.length) : p.slice(cleanRemote.length);
              if (rel.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(rel)) return false;
              const dest = resolve(resolvedLocal, rel.replace(/^\/+/, ''));
              return dest === resolvedLocal || dest.startsWith(resolvedLocal + sep);
            };
            await client.downloadDir(cleanRemote, resolvedLocal, { filter: safeDownloadFilter });
            if (!record.cancelled) record.percent = 100;
          } else {
            mkdirSync(dirname(resolvedLocal), { recursive: true });
            const st = await client.stat(cleanRemote).catch(() => null);
            if (st?.size) record.total = st.size;
            await fileXfer('fastGet', cleanRemote, resolvedLocal);
            if (record.total) record.transferred = record.total;
            record.percent = 100;
          }
        }
        record.status = record.cancelled ? 'cancelled' : 'done';
        record.updatedAt = Date.now();
      } catch (err) {
        record.status = record.cancelled ? 'cancelled' : 'error';
        record.error = record.cancelled ? null : err instanceof Error ? err.message : String(err);
        record.updatedAt = Date.now();
        // A cancelled single file leaves a truncated copy behind; remove it (directories keep finished files)
        if (record.cancelled && !record.isDir) {
          try {
            if (direction === 'download') rmSync(resolvedLocal, { force: true });
            else await client.delete(cleanRemote, true);
          } catch {
            // best effort
          }
        }
      }
    };

    run();
    return publicTransfer(record);
  }

  cancelTransfer(transferId) {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new Error('Transfer not found.');
    if (rec.status !== 'running') return publicTransfer(rec);
    rec.cancelled = true;
    rec.updatedAt = Date.now();
    if (rec.channel) {
      try {
        rec.channel.end();
      } catch {
        // already closed
      }
    }
    return publicTransfer(rec);
  }

  async chmod({ side, connId, targetPath, mode }) {
    const numeric = parseModeString(mode);
    if (!targetPath) throw new Error('Path is required.');
    if (side === 'local') {
      const resolved = resolve(expandTilde(targetPath));
      await chmodLocal(resolved, numeric);
      return { ok: true, path: resolved, mode: numeric };
    }
    const { client } = this._getConn(connId);
    const clean = posix.normalize(targetPath);
    await client.chmod(clean, numeric);
    return { ok: true, path: clean, mode: numeric };
  }

  /** Reads a remote text file for editing. Refuses large or binary files. */
  async readRemoteFile({ connId, remotePath }) {
    const { client } = this._getConn(connId);
    const clean = posix.normalize(remotePath || '');
    const st = await client.stat(clean);
    if (!st.isFile) throw new Error('Only regular files can be opened for editing.');
    if (st.size > MAX_EDIT_BYTES) throw new Error('File is larger than 5 MB; download it instead.');
    const buf = await client.get(clean);
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (data.includes(0)) throw new Error('This looks like a binary file; download it instead.');
    return { path: clean, content: data.toString('utf-8'), size: data.length, mtime: Number(st.modifyTime) || 0 };
  }

  /**
   * Saves an edited remote file. When expectedMtime is given and the file changed on the server since
   * it was opened, nothing is written unless force is set.
   */
  async writeRemoteFile({ connId, remotePath, content, expectedMtime, force = false }) {
    const { client } = this._getConn(connId);
    const clean = posix.normalize(remotePath || '');
    const data = Buffer.from(String(content ?? ''), 'utf-8');
    if (data.length > MAX_EDIT_BYTES) throw new Error('File is larger than 5 MB.');
    if (expectedMtime && !force) {
      const st = await client.stat(clean).catch(() => null);
      if (st && Number(st.modifyTime) && Number(st.modifyTime) !== Number(expectedMtime)) {
        const err = new Error('The file changed on the server since you opened it. Save again to overwrite it.');
        err.code = 'REMOTE_CHANGED';
        throw err;
      }
    }
    await client.put(data, clean);
    const after = await client.stat(clean).catch(() => null);
    return { ok: true, path: clean, size: data.length, mtime: Number(after?.modifyTime) || 0 };
  }

  getTransferProgress(transferId) {
    if (transferId) {
      const rec = this.transfers.get(transferId);
      if (!rec) throw new Error('Transfer not found.');
      return publicTransfer(rec);
    }
    return {
      transfers: [...this.transfers.values()].slice(-10).map(publicTransfer),
    };
  }

  async uploadChunk({ connId, remotePath, base64, append = false }) {
    const { client } = this._getConn(connId);
    const cleanRemote = posix.normalize(remotePath);
    const buf = Buffer.from(String(base64 || ''), 'base64');
    if (buf.length > MAX_UPLOAD_CHUNK_BYTES) {
      throw new Error(`Upload chunk exceeds ${MAX_UPLOAD_CHUNK_BYTES} byte limit.`);
    }
    if (append) {
      await client.append(buf, cleanRemote);
    } else {
      await client.put(buf, cleanRemote);
    }
    return { ok: true, remotePath: cleanRemote, bytes: buf.length };
  }

  async mkdir({ side, connId, targetPath }) {
    if (!targetPath || !String(targetPath).trim()) throw new Error('Folder path is required.');
    if (side === 'local') {
      const resolved = resolve(expandTilde(targetPath));
      mkdirSync(resolved, { recursive: true });
      return { ok: true, path: resolved };
    }
    const { client } = this._getConn(connId);
    const clean = posix.normalize(targetPath);
    await client.mkdir(clean, true);
    return { ok: true, path: clean };
  }

  async rename({ side, connId, oldPath, newPath }) {
    if (!oldPath || !newPath) throw new Error('Both source and destination paths are required.');
    if (side === 'local') {
      const src = resolve(expandTilde(oldPath));
      const dst = resolve(expandTilde(newPath));
      renameSync(src, dst);
      return { ok: true, path: dst };
    }
    const { client } = this._getConn(connId);
    const src = posix.normalize(oldPath);
    const dst = posix.normalize(newPath);
    await client.rename(src, dst);
    return { ok: true, path: dst };
  }

  async remove({ side, connId, targetPath, isDir = false }) {
    assertNotDangerousRoot(targetPath);
    if (side === 'local') {
      const resolved = resolve(expandTilde(targetPath));
      assertNotDangerousRoot(resolved);
      rmSync(resolved, { recursive: Boolean(isDir), force: false });
      return { ok: true, removed: resolved };
    }
    const { client } = this._getConn(connId);
    const clean = posix.normalize(targetPath);
    assertNotDangerousRoot(clean);
    if (isDir) {
      await client.rmdir(clean, true);
    } else {
      await client.delete(clean);
    }
    return { ok: true, removed: clean };
  }

  async disposeAll() {
    clearInterval(this.pruneTimer);
    const ids = [...this.connections.keys()];
    await Promise.all(ids.map((id) => this.disconnect(id)));
  }
}
