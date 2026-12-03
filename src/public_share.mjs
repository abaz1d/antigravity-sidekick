// Temporary, opt-in public link for ONE local file, so Microsoft's online Office viewer (which downloads the file
// itself from a public URL) can render it. A tiny dedicated HTTP server serves only registered files under an
// unguessable token path and is exposed through a Cloudflare quick tunnel (cloudflared). Links expire after ttlMs
// and the tunnel is shut down when idle. Nothing else on this machine (terminal socket, workspace) is exposed.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';

const MIME_BY_EXT = {
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.docm': 'application/vnd.ms-word.document.macroEnabled.12',
  '.dotx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppsx': 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
};

export class ShareError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ShareError';
    this.code = code;
  }
}

/** Locates cloudflared (SIDEKICK_CLOUDFLARED overrides). Returns null when it isn't installed. */
export function findCloudflared({
  env = process.env,
  plat = process.platform,
  exists = existsSync,
  home = homedir(),
} = {}) {
  if (env.SIDEKICK_CLOUDFLARED) return exists(env.SIDEKICK_CLOUDFLARED) ? env.SIDEKICK_CLOUDFLARED : null;
  const candidates =
    plat === 'darwin'
      ? ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', join(home, 'bin/cloudflared')]
      : plat === 'win32'
        ? ['C:\\Program Files (x86)\\cloudflared\\cloudflared.exe', 'C:\\Program Files\\cloudflared\\cloudflared.exe']
        : ['/usr/bin/cloudflared', '/usr/local/bin/cloudflared', '/snap/bin/cloudflared'];
  return candidates.find((p) => exists(p)) || null;
}

export class PublicFileShare {
  constructor({ ttlMs = 10 * 60 * 1000, tunnelTimeoutMs = 30_000 } = {}) {
    this.ttlMs = ttlMs;
    this.tunnelTimeoutMs = tunnelTimeoutMs;
    this.files = new Map(); // token -> { path, name, mime, expires }
    this.server = null;
    this.child = null;
    this.publicBase = '';
    this.starting = null;
    this.idleTimer = null;
  }

  #serve(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    const m = /^\/([0-9a-f]{32})\/[^/]+$/.exec(String(req.url || '').split('?')[0]);
    const entry = m ? this.files.get(m[1]) : null;
    if (!entry || entry.expires < Date.now()) {
      if (entry) this.files.delete(m[1]);
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const st = statSync(entry.path);
      res.writeHead(200, {
        'Content-Type': entry.mime,
        'Content-Length': st.size,
        'Content-Disposition': 'inline',
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const rs = createReadStream(entry.path);
      rs.on('error', () => res.destroy());
      res.on('close', () => rs.destroy());
      rs.pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  }

  async #ensureTunnel(cloudflared) {
    if (this.publicBase && this.child && !this.child.killed) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      this.server = createServer((req, res) => this.#serve(req, res));
      this.server.unref(); // never keep the host process alive just for a share
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(0, '127.0.0.1', resolve);
      });
      const port = this.server.address().port;
      try {
        this.publicBase = await new Promise((resolve, reject) => {
          const child = spawn(cloudflared, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          this.child = child;
          child.unref();
          child.stdout.unref?.();
          child.stderr.unref?.();
          let done = false;
          const finish = (fn, v) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            fn(v);
          };
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            finish(reject, new ShareError('TUNNEL_TIMEOUT', 'The tunnel did not start in time (check your internet connection).'));
          }, this.tunnelTimeoutMs);
          const onData = (d) => {
            const hit = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(String(d));
            if (hit) finish(resolve, hit[0]);
          };
          child.stdout.on('data', onData);
          child.stderr.on('data', onData);
          child.on('error', (e) => finish(reject, new ShareError('TUNNEL_FAILED', `Could not start cloudflared: ${e.message}`)));
          child.on('close', () => {
            finish(reject, new ShareError('TUNNEL_FAILED', 'cloudflared exited before the tunnel was ready.'));
            if (this.child === child) this.stop();
          });
        });
      } catch (err) {
        this.stop();
        throw err;
      }
    })();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  /** Makes `absPath` reachable at a temporary public URL. Resolves to { url, expiresAt }. */
  async share(absPath, { cloudflared = findCloudflared() } = {}) {
    const st = statSync(absPath);
    if (!st.isFile()) throw new ShareError('NOT_A_FILE', 'Only files can be shared.');
    const ext = extname(absPath).toLowerCase();
    const mime = MIME_BY_EXT[ext];
    if (!mime) throw new ShareError('UNSUPPORTED', 'This file type cannot be shared to the Microsoft viewer.');
    if (!cloudflared) {
      throw new ShareError(
        'NO_CLOUDFLARED',
        'cloudflared not found. Install it (brew install cloudflared) or set SIDEKICK_CLOUDFLARED to its path.',
      );
    }
    await this.#ensureTunnel(cloudflared);
    const token = randomBytes(16).toString('hex');
    const name = basename(absPath);
    const expires = Date.now() + this.ttlMs;
    this.files.set(token, { path: absPath, name, mime, expires });
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), this.ttlMs + 5_000);
    this.idleTimer.unref?.();
    return { url: `${this.publicBase}/${token}/${encodeURIComponent(name)}`, expiresAt: expires };
  }

  stop() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.files.clear();
    this.publicBase = '';
    const child = this.child;
    this.child = null;
    try {
      child?.kill('SIGTERM');
    } catch {
      // already gone
    }
    const server = this.server;
    this.server = null;
    try {
      server?.close();
      server?.closeAllConnections?.();
    } catch {
      // already closed
    }
  }
}
