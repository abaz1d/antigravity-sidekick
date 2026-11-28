import net from 'node:net';
import tls from 'node:tls';

const DEFAULT_TIMEOUT_MS = 8000;

export const READ_ONLY_REDIS_COMMANDS = new Set([
  'PING',
  'ECHO',
  'INFO',
  'DBSIZE',
  'TIME',
  'SCAN',
  'KEYS',
  'TYPE',
  'TTL',
  'PTTL',
  'EXISTS',
  'GET',
  'MGET',
  'STRLEN',
  'GETRANGE',
  'HGET',
  'HMGET',
  'HGETALL',
  'HKEYS',
  'HVALS',
  'HLEN',
  'HEXISTS',
  'LRANGE',
  'LLEN',
  'LINDEX',
  'SMEMBERS',
  'SCARD',
  'SISMEMBER',
  'ZRANGE',
  'ZREVRANGE',
  'ZCARD',
  'ZSCORE',
  'ZRANK',
  'ZCOUNT',
  'XLEN',
  'XRANGE',
  'XREVRANGE',
  'HSCAN',
  'SSCAN',
  'ZSCAN',
]);

export function isReadOnlyRedisCommand(cmdName) {
  return READ_ONLY_REDIS_COMMANDS.has(String(cmdName || '').trim().toUpperCase());
}

export function encodeResp(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`, 'utf-8')];
  for (const arg of args) {
    const buf = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'utf-8');
    parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf-8'), buf, Buffer.from('\r\n', 'utf-8'));
  }
  return Buffer.concat(parts);
}

/**
 * Parses one RESP2 value starting at `offset`.
 * Returns `{ value, nextOffset, isError }` or `null` if more bytes are needed.
 */
export function parseRespValue(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const prefix = buf[offset];
  const crlf = buf.indexOf('\r\n', offset + 1);
  if (crlf === -1) return null;

  // +Simple String
  if (prefix === 43) {
    return { value: buf.subarray(offset + 1, crlf).toString('utf-8'), nextOffset: crlf + 2, isError: false };
  }
  // -Error
  if (prefix === 45) {
    return { value: buf.subarray(offset + 1, crlf).toString('utf-8'), nextOffset: crlf + 2, isError: true };
  }
  // :Integer
  if (prefix === 58) {
    return { value: Number(buf.subarray(offset + 1, crlf).toString('utf-8')), nextOffset: crlf + 2, isError: false };
  }
  // $Bulk String
  if (prefix === 36) {
    const len = Number(buf.subarray(offset + 1, crlf).toString('utf-8'));
    if (!Number.isInteger(len)) throw new Error('Invalid RESP bulk string length.');
    if (len < 0) return { value: null, nextOffset: crlf + 2, isError: false };
    const start = crlf + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    return { value: buf.subarray(start, end).toString('utf-8'), nextOffset: end + 2, isError: false };
  }
  // *Array
  if (prefix === 42) {
    const count = Number(buf.subarray(offset + 1, crlf).toString('utf-8'));
    if (!Number.isInteger(count)) throw new Error('Invalid RESP array length.');
    if (count < 0) return { value: null, nextOffset: crlf + 2, isError: false };
    let cursor = crlf + 2;
    const items = [];
    for (let i = 0; i < count; i++) {
      const parsed = parseRespValue(buf, cursor);
      if (!parsed) return null;
      items.push(parsed.isError ? new Error(parsed.value) : parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: items, nextOffset: cursor, isError: false };
  }

  throw new Error(`Unexpected RESP prefix byte: ${prefix}`);
}

/**
 * Splits a Redis CLI-style command line respecting single/double quotes and backslash escapes.
 */
export function tokenizeRedisCommand(input) {
  const s = String(input || '').trim();
  const tokens = [];
  let cur = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && i + 1 < s.length) {
        const next = s[++i];
        cur += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (quote) throw new Error('Unterminated quote in Redis command.');
  if (hasToken) tokens.push(cur);
  return tokens;
}

export function parseMonitorLine(rawLine) {
  const raw = String(rawLine ?? '');
  const m = raw.match(/^(\d+(?:\.\d+)?)\s+\[([^\s\]]+)\s+([^\]]+)\]\s*(.*)$/);
  if (!m) {
    return { raw, ts: null, timeStr: '', db: '', client: '', cmd: '', args: [] };
  }
  const ts = Number(m[1]);
  let timeStr = '';
  if (Number.isFinite(ts)) {
    const d = new Date(ts * 1000);
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  }
  let tokens = [];
  try {
    tokens = tokenizeRedisCommand(m[4]);
  } catch {
    tokens = m[4] ? [m[4]] : [];
  }
  const cmd = tokens[0] ? String(tokens[0]).toUpperCase() : '';
  const args = tokens.slice(1);
  return { raw, ts: Number.isFinite(ts) ? ts : null, timeStr, db: m[2], client: m[3], cmd, args };
}

export class RedisClient {
  constructor({ host = '127.0.0.1', port = 6379, username = '', password = '', database = '0', tls: useTls = false, rejectUnauthorized = false, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.host = host || '127.0.0.1';
    this.port = Number(port) || 6379;
    this.username = username || '';
    this.password = password || '';
    this.database = Number.parseInt(String(database || '0'), 10) || 0;
    this.useTls = Boolean(useTls);
    this.rejectUnauthorized = Boolean(rejectUnauthorized);
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = [];
    this.closed = false;
    this.onError = null;
    this.onMonitorLine = null;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        try {
          sock.destroy();
        } catch {}
        done(new Error(`Redis connection timed out (${this.host}:${this.port}).`));
      }, this.timeoutMs);

      const sock = this.useTls
        ? tls.connect({
            host: this.host,
            port: this.port,
            servername: this.host,
            rejectUnauthorized: this.rejectUnauthorized,
          })
        : net.createConnection({ host: this.host, port: this.port });

      this.socket = sock;
      sock.once(this.useTls ? 'secureConnect' : 'connect', () => done());
      sock.on('data', (chunk) => this._onData(chunk));
      sock.on('error', (err) => {
        this._failAll(err);
        this.onError?.(err);
        done(err);
      });
      sock.on('close', () => {
        this.closed = true;
        const err = new Error('Redis connection closed.');
        this._failAll(err);
        this.onError?.(err);
        done(err);
      });
    });

    try {
      if (this.password) {
        if (this.username) {
          await this.command('AUTH', this.username, this.password);
        } else {
          await this.command('AUTH', this.password);
        }
      }
      if (this.database > 0) {
        await this.command('SELECT', String(this.database));
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.pending.length > 0 || this.onMonitorLine) {
      let parsed;
      try {
        parsed = parseRespValue(this.buffer, 0);
      } catch (err) {
        this.buffer = Buffer.alloc(0);
        this._failAll(err);
        return;
      }
      if (!parsed) break;
      this.buffer = this.buffer.subarray(parsed.nextOffset);
      if (this.pending.length > 0) {
        const item = this.pending.shift();
        clearTimeout(item.timer);
        if (parsed.isError) item.reject(new Error(parsed.value));
        else item.resolve(parsed.value);
      } else if (this.onMonitorLine) {
        this.onMonitorLine(parsed.isError ? `ERR: ${parsed.value}` : parsed.value);
      }
    }
  }

  _failAll(err) {
    while (this.pending.length > 0) {
      const item = this.pending.shift();
      clearTimeout(item.timer);
      item.reject(err);
    }
  }

  command(...args) {
    if (!this.socket || this.closed) {
      return Promise.reject(new Error('Redis client is not connected.'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pending.indexOf(entry);
        if (idx !== -1) this.pending.splice(idx, 1);
        const err = new Error(`Redis command "${args[0]}" timed out.`);
        // Destroy the socket so a late reply cannot shift all subsequent responses off by one
        this.close();
        this.onError?.(err);
        reject(err);
      }, this.timeoutMs);
      const entry = { resolve, reject, timer };
      this.pending.push(entry);
      this.socket.write(encodeResp(args));
    });
  }

  close() {
    this.closed = true;
    this._failAll(new Error('Redis connection closed.'));
    try {
      this.socket?.destroy();
    } catch {}
    this.socket = null;
  }
}
