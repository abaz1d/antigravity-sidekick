import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { chmod as chmodLocal } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, extname, join, posix, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { expandTilde, getHostPassword, validateHostFields } from './ssh_hosts.mjs';
import { createHostVerifier } from './known_hosts.mjs';
import { IMAGE_MIME_BY_EXT, MEDIA_MIME_BY_EXT } from './file_editor.mjs';
import { fileLimits, formatMb } from './file_limits.mjs';
import { isBinaryBuffer, shQuote } from './shared.mjs';

const execFileAsync = promisify(execFile);

const MAX_LIST_ENTRIES = 2000;
const IDLE_TTL_MS = 20 * 60 * 1000;
const MAX_UPLOAD_CHUNK_BYTES = 512 * 1024;
const MAX_CONCURRENT_TRANSFERS = 2;
const MAX_RECURSIVE_CHMOD_ITEMS = 5000;
export const ARCHIVE_EXT_RE = /\.(tar\.(?:gz|bz2|xz)|tgz|tar|zip)$/i;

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

/** Mode helpers: "rwxr-xr-x" <-> 0o755 (including setuid/setgid/sticky) */
export function rightsToMode(rights) {
  if (!rights) return null;
  const part = (str = '') => (str.includes('r') ? 4 : 0) + (str.includes('w') ? 2 : 0) + (/[xst]/.test(str) ? 1 : 0);
  const special =
    (/[sS]/.test(rights.user || '') ? 0o4000 : 0) |
    (/[sS]/.test(rights.group || '') ? 0o2000 : 0) |
    (/[tT]/.test(rights.other || '') ? 0o1000 : 0);
  return special | (part(rights.user) << 6) | (part(rights.group) << 3) | part(rights.other);
}

export function modeToRwx(mode) {
  if (mode == null || !Number.isFinite(Number(mode))) return '';
  const m = Number(mode) & 0o7777;
  const u = `${m & 0o400 ? 'r' : '-'}${m & 0o200 ? 'w' : '-'}${m & 0o4000 ? (m & 0o100 ? 's' : 'S') : m & 0o100 ? 'x' : '-'}`;
  const g = `${m & 0o040 ? 'r' : '-'}${m & 0o020 ? 'w' : '-'}${m & 0o2000 ? (m & 0o010 ? 's' : 'S') : m & 0o010 ? 'x' : '-'}`;
  const o = `${m & 0o004 ? 'r' : '-'}${m & 0o002 ? 'w' : '-'}${m & 0o1000 ? (m & 0o001 ? 't' : 'T') : m & 0o001 ? 'x' : '-'}`;
  return `${u}${g}${o}`;
}

export function parseModeString(mode) {
  const clean = String(mode ?? '').trim();
  if (!/^[0-7]{3,4}$/.test(clean)) throw new Error('Permissions must be an octal mode like 644 or 0755.');
  return parseInt(clean, 8);
}

export function isSftpPermissionError(err) {
  const msg = String(err?.message || err || '');
  return err?.code === 3 || err?.code === 'EACCES' || err?.code === 'EPERM' || /permission denied|eacces|eperm/i.test(msg);
}

export function isSudoAuthError(err) {
  const msg = String(err?.message || err || '');
  return /a password is required|sorry, try again|incorrect password|authentication failure|no password was provided/i.test(msg);
}

function splitNameExt(fileName) {
  const m = ARCHIVE_EXT_RE.exec(fileName);
  if (m) return { stem: fileName.slice(0, -m[0].length), ext: m[0] };
  const ext = extname(fileName);
  return ext && ext !== fileName ? { stem: fileName.slice(0, -ext.length), ext } : { stem: fileName, ext: '' };
}

export function assertSafeArchiveEntries(rawOutput) {
  const lines = String(rawOutput || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const entry of lines) {
    if (
      entry.startsWith('/') ||
      entry.startsWith('\\') ||
      entry.startsWith('~') ||
      /^[A-Za-z]:/.test(entry) ||
      /(?:^|\/|\\)\.\.(?:\/|\\|$)/.test(entry)
    ) {
      throw new Error(`Unsafe path inside archive refused: ${entry}`);
    }
  }
}

function assertBareName(name, label = 'Name') {
  const clean = String(name ?? '').trim();
  if (!clean || clean === '.' || clean === '..' || /[/\\\0]/.test(clean)) {
    throw new Error(`${label} must be a single file or folder name.`);
  }
  return clean;
}

export function buildAuthConfig(clean, host, { password = '', passphrase = '' } = {}) {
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
  const {
    channel: _channel,
    _streams,
    _paused,
    _pausedMs,
    _pauseStartedAt,
    _wasStarted,
    ...rest
  } = rec;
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
    // Keep finished transfers for 10 minutes so the queue history stays inspectable
    for (const [tid, t] of this.transfers) {
      if (!['running', 'queued', 'paused'].includes(t.status) && now - t.updatedAt > 10 * 60 * 1000) {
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

    // Some SSH servers disable "password" auth and expose password prompts via PAM keyboard-interactive.
    let kbdHandler = null;
    if (cfg.password) {
      cfg.tryKeyboard = true;
      let kbdAttempted = false;
      kbdHandler = (_name, _instructions, _lang, prompts, finish) => {
        if (kbdAttempted || !Array.isArray(prompts) || prompts.length === 0) return finish([]);
        kbdAttempted = true;
        finish(prompts.map((p) => (/pass/i.test(p?.prompt || '') || prompts.length === 1 ? cfg.password : '')));
      };
      client.on('keyboard-interactive', kbdHandler);
    }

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
        hostId: host?.id || '',
        hasPassword: Boolean(host?.hasPassword),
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
    } finally {
      if (kbdHandler) client.removeListener('keyboard-interactive', kbdHandler);
    }
  }

  async disconnect(connId) {
    const entry = this.connections.get(connId);
    if (!entry) return { disconnected: false };
    this.connections.delete(connId);
    for (const t of this.transfers.values()) {
      const usesConn = t.connId === connId || t.srcConnId === connId || t.dstConnId === connId;
      if (usesConn && ['running', 'queued', 'paused'].includes(t.status)) this.cancelTransfer(t.transferId);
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
      const isSymlink = ent.isSymbolicLink();
      let type = ent.isDirectory() ? 'dir' : isSymlink ? 'link' : 'file';
      let size = 0;
      let mtime = 0;
      let mode = null;
      let linkTarget = null;
      if (isSymlink) {
        try {
          linkTarget = readlinkSync(full);
        } catch {
          // Unreadable symlink
        }
      }
      try {
        const st = statSync(full);
        if (st.isDirectory()) type = 'dir';
        size = st.size;
        mtime = st.mtimeMs;
        mode = st.mode & 0o7777;
      } catch {
        // Broken symlink or unreadable entry
      }
      entries.push({ name: ent.name, path: full, type, size, mtime, mode, ...(linkTarget ? { linkTarget } : {}) });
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
      let linkTarget = null;
      if (item.type === 'l' && typeof item.longname === 'string') {
        const arrowIdx = item.longname.indexOf(' -> ');
        if (arrowIdx > 0) linkTarget = item.longname.slice(arrowIdx + 4);
      }
      entries.push({
        name: item.name,
        path: posix.join(cleanPath, item.name),
        type,
        size: Number(item.size) || 0,
        mtime: Number(item.modifyTime) || 0,
        mode: rightsToMode(item.rights),
        ...(linkTarget ? { linkTarget } : {}),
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

  async checkConflicts({ side, connId, dirPath, names = [] }) {
    const cleanNames = (Array.isArray(names) ? names : []).map((n) => assertBareName(n, 'Item name'));
    if (cleanNames.length === 0) return { conflicts: [] };
    if (side === 'local') {
      const target = resolve(expandTilde(dirPath || '') || homedir());
      const conflicts = cleanNames.filter((n) => existsSync(join(target, n)));
      return { conflicts };
    }
    const { client } = this._getConn(connId);
    const cleanDir = posix.normalize(dirPath || '/');
    const list = await client.list(cleanDir);
    const existing = new Set(list.map((i) => i.name));
    return { conflicts: cleanNames.filter((n) => existing.has(n)) };
  }

  async _resolveDestinationPath(existsFn, targetPath, pathMod, conflictPolicy) {
    if (conflictPolicy !== 'skip' && conflictPolicy !== 'rename') {
      return { skip: false, path: targetPath };
    }
    const exists = await existsFn(targetPath);
    if (!exists) return { skip: false, path: targetPath };
    if (conflictPolicy === 'skip') return { skip: true, path: targetPath };
    const dir = pathMod.dirname(targetPath);
    const base = pathMod.basename(targetPath);
    const { stem, ext } = splitNameExt(base);
    for (let i = 1; i <= 999; i++) {
      const candidate = pathMod.join(dir, `${stem} (${i})${ext}`);
      if (!(await existsFn(candidate))) return { skip: false, path: candidate };
    }
    throw new Error(`Too many conflicting copies for ${base}`);
  }

  _updateMetrics(record) {
    const now = Date.now();
    record.updatedAt = now;
    if (record.connId && this.connections.has(record.connId)) this.connections.get(record.connId).lastUsed = now;
    if (record.srcConnId && this.connections.has(record.srcConnId)) this.connections.get(record.srcConnId).lastUsed = now;
    if (record.dstConnId && this.connections.has(record.dstConnId)) this.connections.get(record.dstConnId).lastUsed = now;
    if (record.total > 0) {
      record.percent = Math.min(100, Math.round((record.transferred / record.total) * 100));
    }
    const activeMs = Math.max(100, now - (record.startedAt || now) - (record._pausedMs || 0));
    record.speedBps = record.transferred > 0 ? Math.round((record.transferred * 1000) / activeMs) : 0;
    record.etaSec =
      record.total > record.transferred && record.speedBps > 0
        ? Math.ceil((record.total - record.transferred) / record.speedBps)
        : 0;
  }

  _pipeStreams(record, rs, ws) {
    return new Promise((resolvePromise, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        record._streams = null;
        try {
          rs.destroy?.();
        } catch {}
        try {
          ws.destroy?.();
        } catch {}
        if (record.cancelled) reject(new Error('Cancelled'));
        else if (err) reject(err);
        else resolvePromise();
      };
      record._streams = { rs, ws };
      if (record._paused) rs.pause?.();
      rs.on('data', (chunk) => {
        if (record.cancelled) return done(new Error('Cancelled'));
        record.transferred += chunk.length;
        this._updateMetrics(record);
        if (ws.write(chunk) === false) rs.pause?.();
      });
      ws.on('drain', () => {
        if (!record._paused && !record.cancelled) rs.resume?.();
      });
      rs.on('error', done);
      ws.on('error', done);
      ws.on('finish', () => done(null));
      ws.on('close', () => done(null));
      rs.on('end', () => ws.end());
    });
  }

  async _copyRemoteTree(record, srcClient, dstClient, srcDir, dstDir) {
    if (record.cancelled) throw new Error('Cancelled');
    await dstClient.mkdir(dstDir, true);
    const items = await srcClient.list(srcDir);
    for (const item of items) {
      if (record.cancelled) throw new Error('Cancelled');
      if (item.name === '.' || item.name === '..' || item.type === 'l') continue;
      if (item.name.includes('/') || item.name.includes('\\')) continue;
      const sPath = posix.join(srcDir, item.name);
      const dPath = posix.join(dstDir, item.name);
      if (item.type === 'd') {
        await this._copyRemoteTree(record, srcClient, dstClient, sPath, dPath);
      } else {
        if (record.conflictPolicy === 'skip' && (await dstClient.exists(dPath))) continue;
        record.total += Number(item.size) || 0;
        const rs = srcClient.createReadStream(sPath);
        const ws = dstClient.createWriteStream(dPath);
        await this._pipeStreams(record, rs, ws);
      }
    }
  }

  startTransfer({
    connId = '',
    srcConnId = '',
    dstConnId = '',
    direction,
    localPath = '',
    remotePath = '',
    srcPath = '',
    dstPath = '',
    isDir = false,
    conflictPolicy = 'overwrite',
  }) {
    if (!['upload', 'download', 'remote_to_remote', 'local_copy'].includes(direction)) {
      throw new Error('Transfer direction must be "upload", "download", "remote_to_remote", or "local_copy".');
    }
    if (direction === 'upload' || direction === 'download') this._getConn(connId);
    if (direction === 'remote_to_remote') {
      this._getConn(srcConnId);
      this._getConn(dstConnId);
    }

    const resolvedLocal = localPath ? resolve(expandTilde(localPath)) : '';
    const cleanRemote = remotePath ? posix.normalize(remotePath) : '';
    const cleanSrc =
      direction === 'local_copy' ? resolve(expandTilde(srcPath)) : srcPath ? posix.normalize(srcPath) : '';
    const cleanDst =
      direction === 'local_copy' ? resolve(expandTilde(dstPath)) : dstPath ? posix.normalize(dstPath) : '';

    const transferId = `xfer_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const name =
      direction === 'upload'
        ? basename(resolvedLocal)
        : direction === 'download'
          ? posix.basename(cleanRemote)
          : direction === 'local_copy'
            ? basename(cleanSrc)
            : posix.basename(cleanSrc);

    const record = {
      transferId,
      connId: connId || srcConnId || dstConnId || '',
      srcConnId: srcConnId || '',
      dstConnId: dstConnId || '',
      direction,
      name,
      localPath: resolvedLocal,
      remotePath: cleanRemote,
      srcPath: cleanSrc,
      dstPath: cleanDst,
      isDir: Boolean(isDir),
      conflictPolicy,
      transferred: 0,
      total: 0,
      percent: 0,
      speedBps: 0,
      etaSec: 0,
      status: 'queued',
      error: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      _paused: false,
      _pausedMs: 0,
      _pauseStartedAt: 0,
      _wasStarted: false,
    };
    this.transfers.set(transferId, record);
    this._pumpQueue();
    return publicTransfer(record);
  }

  _pumpQueue() {
    let runningCount = 0;
    for (const t of this.transfers.values()) {
      if (t.status === 'running') runningCount++;
    }
    for (const t of this.transfers.values()) {
      if (runningCount >= MAX_CONCURRENT_TRANSFERS) break;
      if (t.status === 'queued') {
        runningCount++;
        this._runTransfer(t);
      }
    }
  }

  _runTransfer(record) {
    record.status = 'running';
    record.startedAt = Date.now();
    record.updatedAt = record.startedAt;
    record._wasStarted = true;

    const step = (totalTransferred, _chunk, total) => {
      record.transferred = totalTransferred;
      record.total = total;
      this._updateMetrics(record);
    };
    const notCancelled = () => !record.cancelled;

    const run = async () => {
      let effectiveTarget = null;
      let clientForCleanup = null;
      try {
        if (record.direction === 'local_copy') {
          if (!existsSync(record.srcPath)) throw new Error(`Local source not found: ${record.srcPath}`);
          const res = await this._resolveDestinationPath(
            (p) => existsSync(p),
            record.dstPath,
            { dirname, basename, join },
            record.conflictPolicy,
          );
          if (!res.skip) {
            effectiveTarget = res.path;
            mkdirSync(dirname(res.path), { recursive: true });
            const st = statSync(record.srcPath);
            record.total = st.isDirectory() ? 0 : st.size;
            cpSync(record.srcPath, res.path, { recursive: true });
            record.transferred = record.total;
          }
          record.percent = 100;
        } else if (record.direction === 'remote_to_remote') {
          const { client: srcClient } = this._getConn(record.srcConnId);
          const { client: dstClient } = this._getConn(record.dstConnId);
          clientForCleanup = dstClient;
          const res = await this._resolveDestinationPath(
            (p) => dstClient.exists(p),
            record.dstPath,
            posix,
            record.conflictPolicy,
          );
          if (!res.skip) {
            effectiveTarget = res.path;
            record.dstPath = res.path;
            const st = await srcClient.stat(record.srcPath);
            if (record.isDir || st.isDirectory) {
              record.isDir = true;
              await this._copyRemoteTree(record, srcClient, dstClient, record.srcPath, res.path);
            } else {
              record.total = Number(st.size) || 0;
              await dstClient.mkdir(posix.dirname(res.path), true);
              const rs = srcClient.createReadStream(record.srcPath);
              const ws = dstClient.createWriteStream(res.path);
              await this._pipeStreams(record, rs, ws);
            }
          }
          record.percent = 100;
        } else if (record.direction === 'upload') {
          const { client } = this._getConn(record.connId);
          clientForCleanup = client;
          if (!existsSync(record.localPath)) throw new Error(`Local source not found: ${record.localPath}`);
          const res = await this._resolveDestinationPath(
            (p) => client.exists(p),
            record.remotePath,
            posix,
            record.conflictPolicy,
          );
          if (!res.skip) {
            effectiveTarget = res.path;
            record.remotePath = res.path;
            const srcIsDir = record.isDir || statSync(record.localPath).isDirectory();
            if (srcIsDir) {
              record.isDir = true;
              await client.uploadDir(record.localPath, res.path, { filter: notCancelled });
            } else {
              const st = statSync(record.localPath);
              record.total = st.size;
              if (typeof client.createWriteStream === 'function') {
                const rs = createReadStream(record.localPath);
                const ws = client.createWriteStream(res.path);
                await this._pipeStreams(record, rs, ws);
              } else {
                await client.fastPut(record.localPath, res.path, { step });
                record.transferred = st.size;
              }
            }
          }
          record.percent = 100;
        } else {
          const { client } = this._getConn(record.connId);
          const res = await this._resolveDestinationPath(
            (p) => existsSync(p),
            record.localPath,
            { dirname, basename, join },
            record.conflictPolicy,
          );
          if (!res.skip) {
            effectiveTarget = res.path;
            record.localPath = res.path;
            if (record.isDir) {
              mkdirSync(res.path, { recursive: true });
              const remotePrefix = record.remotePath.endsWith('/') ? record.remotePath : `${record.remotePath}/`;
              const safeDownloadFilter = (fullRemotePath) => {
                if (record.cancelled) return false;
                const p = String(fullRemotePath || '');
                const rel = p.startsWith(remotePrefix)
                  ? p.slice(remotePrefix.length)
                  : p.slice(record.remotePath.length);
                if (rel.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(rel)) return false;
                const dest = resolve(res.path, rel.replace(/^\/+/, ''));
                return dest === res.path || dest.startsWith(res.path + sep);
              };
              await client.downloadDir(record.remotePath, res.path, { filter: safeDownloadFilter });
            } else {
              mkdirSync(dirname(res.path), { recursive: true });
              const st = await client.stat(record.remotePath).catch(() => null);
              if (st?.size) record.total = Number(st.size);
              if (typeof client.createReadStream === 'function') {
                const rs = client.createReadStream(record.remotePath);
                const ws = createWriteStream(res.path);
                await this._pipeStreams(record, rs, ws);
              } else {
                await client.fastGet(record.remotePath, res.path, { step });
                if (record.total) record.transferred = record.total;
              }
            }
          }
          if (!record.cancelled) record.percent = 100;
        }
        record.etaSec = 0;
        record.status = record.cancelled ? 'cancelled' : 'done';
        record.updatedAt = Date.now();
      } catch (err) {
        record.etaSec = 0;
        record.status = record.cancelled ? 'cancelled' : 'error';
        record.error = record.cancelled ? null : err instanceof Error ? err.message : String(err);
        record.updatedAt = Date.now();
        // Remove partial single-file copies on cancellation
        if (record.cancelled && !record.isDir && effectiveTarget) {
          try {
            if (record.direction === 'download' || record.direction === 'local_copy') {
              rmSync(effectiveTarget, { force: true });
            } else if (clientForCleanup) {
              await clientForCleanup.delete(effectiveTarget, true);
            }
          } catch {
            // best effort
          }
        }
      } finally {
        this._pumpQueue();
      }
    };

    run();
  }

  pauseTransfer(transferId) {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new Error('Transfer not found.');
    if (rec.status !== 'running' && rec.status !== 'queued') return publicTransfer(rec);
    rec._paused = true;
    rec._pauseStartedAt = Date.now();
    rec.status = 'paused';
    rec.speedBps = 0;
    rec.updatedAt = Date.now();
    rec._streams?.rs?.pause?.();
    this._pumpQueue();
    return publicTransfer(rec);
  }

  resumeTransfer(transferId) {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new Error('Transfer not found.');
    if (rec.status !== 'paused') return publicTransfer(rec);
    if (rec._pauseStartedAt) {
      rec._pausedMs = (rec._pausedMs || 0) + (Date.now() - rec._pauseStartedAt);
      rec._pauseStartedAt = 0;
    }
    rec._paused = false;
    rec.updatedAt = Date.now();
    if (rec._wasStarted && rec._streams?.rs) {
      rec.status = 'running';
      rec._streams.rs.resume?.();
    } else {
      rec.status = 'queued';
      this._pumpQueue();
    }
    return publicTransfer(rec);
  }

  retryTransfer(transferId) {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new Error('Transfer not found.');
    if (!['error', 'cancelled'].includes(rec.status)) return publicTransfer(rec);
    rec.cancelled = false;
    rec._paused = false;
    rec._pausedMs = 0;
    rec._pauseStartedAt = 0;
    rec._wasStarted = false;
    rec.transferred = 0;
    rec.percent = 0;
    rec.speedBps = 0;
    rec.etaSec = 0;
    rec.error = null;
    rec.status = 'queued';
    rec.updatedAt = Date.now();
    this._pumpQueue();
    return publicTransfer(rec);
  }

  cancelTransfer(transferId) {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new Error('Transfer not found.');
    if (!['running', 'queued', 'paused'].includes(rec.status)) return publicTransfer(rec);
    const wasQueuedUnstarted = rec.status === 'queued' || (rec.status === 'paused' && !rec._wasStarted);
    rec.cancelled = true;
    rec._paused = false;
    rec.speedBps = 0;
    rec.etaSec = 0;
    rec.updatedAt = Date.now();
    if (wasQueuedUnstarted) {
      rec.status = 'cancelled';
      this._pumpQueue();
      return publicTransfer(rec);
    }
    if (rec._streams) {
      try {
        rec._streams.rs?.destroy?.();
      } catch {}
      try {
        rec._streams.ws?.destroy?.();
      } catch {}
    }
    if (rec.channel) {
      try {
        rec.channel.end();
      } catch {
        // already closed
      }
    }
    return publicTransfer(rec);
  }

  clearTransfers() {
    for (const [tid, rec] of this.transfers) {
      if (['done', 'error', 'cancelled'].includes(rec.status)) {
        this.transfers.delete(tid);
      }
    }
    return this.getTransferProgress();
  }

  async chmod({ side, connId, targetPath, mode, recursive = false }) {
    const numeric = parseModeString(mode);
    if (!targetPath) throw new Error('Path is required.');
    // shortcut: caps recursive chmod at 5000 entries to prevent accidental full-root lockups; raise or use shell when managing huge trees
    let count = 0;
    if (side === 'local') {
      const resolved = resolve(expandTilde(targetPath));
      if (recursive) assertNotDangerousRoot(resolved);
      const walkLocal = async (p) => {
        if (++count > MAX_RECURSIVE_CHMOD_ITEMS) throw new Error(`Recursive chmod capped at ${MAX_RECURSIVE_CHMOD_ITEMS} items.`);
        await chmodLocal(p, numeric);
        if (!recursive) return;
        let st;
        try {
          st = statSync(p);
        } catch {
          return;
        }
        if (!st.isDirectory()) return;
        for (const ent of readdirSync(p, { withFileTypes: true })) {
          if (ent.isSymbolicLink()) continue;
          await walkLocal(join(p, ent.name));
        }
      };
      await walkLocal(resolved);
      return { ok: true, path: resolved, mode: numeric, count };
    }
    const { client } = this._getConn(connId);
    const clean = posix.normalize(targetPath);
    if (recursive) assertNotDangerousRoot(clean);
    const walkRemote = async (p, knownDir = null) => {
      if (++count > MAX_RECURSIVE_CHMOD_ITEMS) throw new Error(`Recursive chmod capped at ${MAX_RECURSIVE_CHMOD_ITEMS} items.`);
      await client.chmod(p, numeric);
      if (!recursive) return;
      const isDir = knownDir ?? Boolean((await client.stat(p)).isDirectory);
      if (!isDir) return;
      const items = await client.list(p);
      for (const item of items) {
        if (item.name === '.' || item.name === '..' || item.type === 'l') continue;
        await walkRemote(posix.join(p, item.name), item.type === 'd');
      }
    };
    await walkRemote(clean);
    return { ok: true, path: clean, mode: numeric, count };
  }

  /** Reads a remote file for editing or previewing (images, audio/video, and binary metadata). */
  async readRemoteFile({ connId, remotePath }) {
    const { client } = this._getConn(connId);
    const clean = posix.normalize(remotePath || '');
    const st = await client.stat(clean);
    if (!st.isFile) throw new Error('Only regular files can be opened for viewing or editing.');
    const size = Number(st.size) || 0;
    const mtime = Number(st.modifyTime) || 0;
    const ext = posix.extname(clean).toLowerCase();
    const mediaInfo = MEDIA_MIME_BY_EXT[ext] || null;
    if (mediaInfo) {
      return {
        path: clean,
        content: '',
        size,
        mtime,
        binary: true,
        language: mediaInfo.kind,
        mimeType: mediaInfo.mime,
        imageDataUrl: null,
        imageTooLarge: false,
      };
    }
    const imageMime = IMAGE_MIME_BY_EXT[ext] || null;
    if (imageMime) {
      if (size > fileLimits.get().imagePreviewBytes) {
        return {
          path: clean,
          content: '',
          size,
          mtime,
          binary: true,
          language: 'image',
          mimeType: imageMime,
          imageDataUrl: null,
          imageTooLarge: true,
        };
      }
      const buf = await client.get(clean);
      const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      return {
        path: clean,
        content: '',
        size: data.length,
        mtime,
        binary: true,
        language: 'image',
        mimeType: imageMime,
        imageDataUrl: `data:${imageMime};base64,${data.toString('base64')}`,
        imageTooLarge: false,
      };
    }
    const editLimit = fileLimits.get().sftpEditBytes;
    if (size > editLimit) {
      throw new Error(`File is larger than ${formatMb(editLimit)} MB; download it instead (limit: Settings → Files & Preview).`);
    }
    const buf = await client.get(clean);
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (isBinaryBuffer(data, data.length)) {
      return {
        path: clean,
        content: '',
        size: data.length,
        mtime,
        binary: true,
        language: 'binary',
        mimeType: null,
        imageDataUrl: null,
        imageTooLarge: false,
      };
    }
    return {
      path: clean,
      content: data.toString('utf-8'),
      size: data.length,
      mtime,
      binary: false,
      imageDataUrl: null,
      imageTooLarge: false,
    };
  }

  /**
   * Saves an edited remote file. When expectedMtime is given and the file changed on the server since
   * it was opened, nothing is written unless force is set.
   */
  async writeRemoteFile({ connId, remotePath, content, expectedMtime, force = false, useSudo = false, sudoPassword = '' }) {
    const entry = this._getConn(connId);
    const { client } = entry;
    const clean = posix.normalize(remotePath || '');
    const data = Buffer.from(String(content ?? ''), 'utf-8');
    const editLimit = fileLimits.get().sftpEditBytes;
    if (data.length > editLimit) throw new Error(`File is larger than ${formatMb(editLimit)} MB (limit: Settings → Files & Preview).`);
    if (expectedMtime && !force) {
      const st = await client.stat(clean).catch((e) => {
        // A deleted file may be recreated; any other failure means the conflict check did not run.
        if (e?.code === 2 || e?.code === 'ENOENT' || /no such file/i.test(e?.message || '')) return null;
        throw new Error(`Could not check the remote file before saving: ${e?.message || e}`);
      });
      if (st && Number(st.modifyTime) && Number(st.modifyTime) !== Number(expectedMtime)) {
        const err = new Error('The file changed on the server since you opened it. Save again to overwrite it.');
        err.code = 'REMOTE_CHANGED';
        throw err;
      }
    }
    if (!useSudo) {
      try {
        await client.put(data, clean);
      } catch (err) {
        if (isSftpPermissionError(err)) {
          const pErr = new Error(`Permission denied saving ${clean}`);
          pErr.code = 'PERMISSION_DENIED';
          throw pErr;
        }
        throw err;
      }
      const statAfter = () => client.stat(clean).catch(() => null);
      const after = (await statAfter()) || (await statAfter());
      return { ok: true, path: clean, size: data.length, mtime: Number(after?.modifyTime) || 0 };
    }

    const pw = sudoPassword || (entry.hasPassword && entry.hostId ? getHostPassword(entry.hostId) || '' : '');
    const tmpPath = `/tmp/.sidekick_sudo_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    // Write to a 0600 temp file so secrets (like .env) aren't world-readable or leaked in argv
    await client.put(data, tmpPath, { writeStreamOptions: { mode: 0o600 } });
    try {
      const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
      // `cat > "$2"` preserves the target file's existing owner, group, and permissions
      const cmd = `sudo -S -p '' sh -c 'cat -- "$1" > "$2" && rm -f -- "$1"' _ ${sq(tmpPath)} ${sq(clean)}`;
      await this._execRemote(connId, cmd, { stdin: `${pw}\n` });
    } catch (err) {
      if (isSudoAuthError(err)) {
        const sErr = new Error(
          pw ? 'Sudo password was rejected. Enter your sudo password to save.' : 'Sudo password required to save this file.',
        );
        sErr.code = 'SUDO_AUTH_REQUIRED';
        throw sErr;
      }
      throw err;
    } finally {
      await client.delete(tmpPath).catch(() => {});
    }
    const statAfter = () => client.stat(clean).catch(() => null);
    const after = (await statAfter()) || (await statAfter());
    return { ok: true, path: clean, size: data.length, mtime: Number(after?.modifyTime) || 0, viaSudo: true };
  }

  getTransferProgress(transferId) {
    if (transferId) {
      const rec = this.transfers.get(transferId);
      if (!rec) throw new Error('Transfer not found.');
      return publicTransfer(rec);
    }
    return {
      transfers: [...this.transfers.values()].slice(-50).reverse().map(publicTransfer),
    };
  }

  async copy({ side, connId, srcPath, dstPath }) {
    if (!srcPath || !dstPath) throw new Error('Source and destination paths are required.');
    if (side === 'local') {
      const src = resolve(expandTilde(srcPath));
      const srcBase = basename(src);
      let dst = resolve(expandTilde(dstPath));
      if (dst === src) {
        const { stem, ext } = splitNameExt(srcBase);
        dst = (
          await this._resolveDestinationPath((p) => existsSync(p), join(dirname(src), `${stem} copy${ext}`), {
            dirname,
            basename,
            join,
          }, 'rename')
        ).path;
      }
      cpSync(src, dst, { recursive: true });
      return { ok: true, path: dst };
    }
    const { client } = this._getConn(connId);
    const src = posix.normalize(srcPath);
    let dst = posix.normalize(dstPath);
    if (dst === src) {
      const { stem, ext } = splitNameExt(posix.basename(src));
      dst = (
        await this._resolveDestinationPath(
          (p) => client.exists(p),
          posix.join(posix.dirname(src), `${stem} copy${ext}`),
          posix,
          'rename',
        )
      ).path;
    }
    const st = await client.stat(src);
    if (st.isDirectory) {
      const dummy = { cancelled: false, transferred: 0, total: 0, conflictPolicy: 'overwrite' };
      await this._copyRemoteTree(dummy, client, client, src, dst);
    } else if (typeof client.rcopy === 'function' && !(await client.exists(dst))) {
      await client.rcopy(src, dst);
    } else {
      const dummy = { cancelled: false, transferred: 0, total: Number(st.size) || 0 };
      await this._pipeStreams(dummy, client.createReadStream(src), client.createWriteStream(dst));
    }
    return { ok: true, path: dst };
  }

  _execRemote(connId, cmd, { stdin = null } = {}) {
    const { client } = this._getConn(connId);
    const sshConn = client.client;
    if (!sshConn || typeof sshConn.exec !== 'function') {
      throw new Error('Remote server does not allow shell commands for archive operations.');
    }
    return new Promise((resolvePromise, reject) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Remote command timed out.'));
      }, 60_000);
      timer.unref?.();
      sshConn.exec(cmd, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(err);
          }
          return;
        }
        stream.on('data', (d) => {
          if (stdout.length < 2 * 1024 * 1024) stdout += d.toString('utf-8');
        });
        stream.stderr?.on('data', (d) => {
          if (stderr.length < 256 * 1024) stderr += d.toString('utf-8');
        });
        stream.on('close', (code) => {
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          if (code === 0) resolvePromise({ stdout, stderr });
          else reject(new Error((stderr || stdout || `Remote command exited with code ${code}`).trim()));
        });
        if (stdin !== null) {
          stream.end(stdin);
        }
      });
    });
  }

  async compress({ side, connId, cwd, names = [], archiveName }) {
    const cleanArchive = assertBareName(archiveName, 'Archive name');
    if (!ARCHIVE_EXT_RE.test(cleanArchive)) {
      throw new Error('Archive name must end with .tar.gz, .tgz, .tar, or .zip.');
    }
    const cleanNames = (Array.isArray(names) ? names : []).map((n) => assertBareName(n, 'Entry name'));
    if (cleanNames.length === 0) throw new Error('Select at least one file or folder to compress.');
    const isZip = /\.zip$/i.test(cleanArchive);
    const isGzip = /\.(tar\.gz|tgz)$/i.test(cleanArchive);

    if (side === 'local') {
      const dir = resolve(expandTilde(cwd || '') || homedir());
      const outPath = join(dir, cleanArchive);
      if (isZip) {
        try {
          await execFileAsync('zip', ['-rq', outPath, '--', ...cleanNames], { cwd: dir });
        } catch {
          await execFileAsync('tar', ['-acf', outPath, '-C', dir, '--', ...cleanNames]);
        }
      } else {
        const flags = isGzip ? '-czf' : '-cf';
        await execFileAsync('tar', [flags, outPath, '-C', dir, '--', ...cleanNames]);
      }
      return { ok: true, path: outPath };
    }

    const dir = posix.normalize(cwd || '/');
    const outPath = posix.join(dir, cleanArchive);
    const quotedArgs = cleanNames.map(shQuote).join(' ');
    if (isZip) {
      const cmd = `cd -- ${shQuote(dir)} && (zip -rq ${shQuote(outPath)} -- ${quotedArgs} || python3 -m zipfile -c ${shQuote(outPath)} ${quotedArgs})`;
      await this._execRemote(connId, cmd);
    } else {
      const flags = isGzip ? '-czf' : '-cf';
      await this._execRemote(connId, `tar ${flags} ${shQuote(outPath)} -C ${shQuote(dir)} -- ${quotedArgs}`);
    }
    return { ok: true, path: outPath };
  }

  async extract({ side, connId, archivePath, destDir }) {
    if (!archivePath) throw new Error('Archive path is required.');
    const isZip = /\.zip$/i.test(archivePath);

    if (side === 'local') {
      const src = resolve(expandTilde(archivePath));
      const dst = resolve(expandTilde(destDir || dirname(src)));
      mkdirSync(dst, { recursive: true });
      if (isZip) {
        let listing = '';
        try {
          listing = (await execFileAsync('unzip', ['-Z1', src])).stdout;
        } catch {
          listing = (await execFileAsync('tar', ['-tf', src])).stdout;
        }
        assertSafeArchiveEntries(listing);
        try {
          await execFileAsync('unzip', ['-oq', src, '-d', dst]);
        } catch {
          await execFileAsync('tar', ['-xf', src, '-C', dst]);
        }
      } else {
        const { stdout } = await execFileAsync('tar', ['-tf', src]);
        assertSafeArchiveEntries(stdout);
        await execFileAsync('tar', ['-xf', src, '-C', dst]);
      }
      return { ok: true, path: dst };
    }

    const src = posix.normalize(archivePath);
    const dst = posix.normalize(destDir || posix.dirname(src));
    if (isZip) {
      const listCmd = `unzip -Z1 ${shQuote(src)} 2>/dev/null || python3 -c "import sys,zipfile;[print(n) for n in zipfile.ZipFile(sys.argv[1]).namelist()]" ${shQuote(src)}`;
      const { stdout } = await this._execRemote(connId, listCmd);
      assertSafeArchiveEntries(stdout);
      const extCmd = `mkdir -p -- ${shQuote(dst)} && (unzip -oq ${shQuote(src)} -d ${shQuote(dst)} || python3 -m zipfile -e ${shQuote(src)} ${shQuote(dst)})`;
      await this._execRemote(connId, extCmd);
    } else {
      const { stdout } = await this._execRemote(connId, `tar -tf ${shQuote(src)}`);
      assertSafeArchiveEntries(stdout);
      await this._execRemote(connId, `mkdir -p -- ${shQuote(dst)} && tar -xf ${shQuote(src)} -C ${shQuote(dst)}`);
    }
    return { ok: true, path: dst };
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
