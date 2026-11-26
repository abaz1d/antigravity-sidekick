import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isIP } from 'node:net';
import { join } from 'node:path';
import {
  deleteKeychainSecret,
  getKeychainSecret,
  isKeychainAvailable,
  setKeychainSecret,
  writeJsonAtomic,
} from './shared.mjs';

export const KEYCHAIN_SERVICE = 'sidekick.ssh.password';

// ssh -o keys that Sidekick passes through (lowercased). ProxyCommand and anything that runs local
// commands is deliberately absent.
export const SAFE_SSH_OPTION_KEYS = new Set([
  'serveraliveinterval',
  'serveralivecountmax',
  'forwardagent',
  'compression',
  'identitiesonly',
  'proxyjump',
]);

/** Keeps only safe "Key=value" strings; anything else is dropped. */
export function filterSshOptions(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((opt) => {
    if (typeof opt !== 'string') return false;
    const m = opt.match(/^([A-Za-z]+)=([^\s\0\r\n]+)$/);
    return Boolean(m) && SAFE_SSH_OPTION_KEYS.has(m[1].toLowerCase()) && !m[2].startsWith('-');
  });
}

export function expandTilde(p) {
  if (!p || typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

export const MAX_TAGS = 10;
export const MAX_TAG_LENGTH = 30;

/** Accepts an array or a comma-separated string; trims, drops empties, dedupes case-insensitively. */
export function normalizeTags(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(',');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const tag = String(item ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, MAX_TAG_LENGTH);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Validates a single ProxyJump hop: [user@]host[:port]. Only one hop is supported. */
export function validateJumpSpec(spec) {
  const clean = String(spec || '').trim();
  if (!clean) return '';
  if (/[\s\0\r\n,]/.test(clean) || clean.startsWith('-') || clean.length > 300) {
    throw new Error('Invalid jump host (use [user@]host[:port], one hop only).');
  }
  return clean;
}

export const PROTOCOLS = ['ssh', 'mosh', 'telnet', 'serial'];
export const SERIAL_BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const FORWARD_TYPES = ['local', 'remote', 'dynamic'];
const MAX_FORWARDS = 20;

function cleanPortNumber(value, what) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${what} must be a port between 1 and 65535.`);
  return n;
}

function cleanForwardHost(value, fallback, what, { allowWildcard = false } = {}) {
  const v = String(value ?? '').trim().replace(/^\[|\]$/g, '') || fallback;
  if (!v) throw new Error(`${what} is required.`);
  const ok =
    isIP(v) !== 0 || (allowWildcard && v === '*') || (/^[A-Za-z0-9._-]+$/.test(v) && !v.startsWith('-') && v.length <= 255);
  if (!ok) throw new Error(`Invalid ${what.toLowerCase()} "${v}".`);
  return v;
}

/** Validates port forwarding rules. local/remote need a destination; dynamic (SOCKS) does not. */
export function normalizePortForwards(list) {
  if (!Array.isArray(list)) return [];
  if (list.length > MAX_FORWARDS) throw new Error(`At most ${MAX_FORWARDS} port forwarding rules per host.`);
  return list.map((rule, idx) => {
    const type = String(rule?.type || '').toLowerCase();
    if (!FORWARD_TYPES.includes(type)) throw new Error(`Rule ${idx + 1}: type must be local, remote or dynamic.`);
    const out = {
      type,
      bindAddress: cleanForwardHost(rule.bindAddress, type === 'remote' ? 'localhost' : '127.0.0.1', 'Bind address', {
        allowWildcard: true,
      }),
      bindPort: cleanPortNumber(rule.bindPort, `Rule ${idx + 1}: bind port`),
      label: String(rule.label || '').replace(/[\r\n]/g, ' ').trim().slice(0, 60),
    };
    if (type !== 'dynamic') {
      out.destHost = cleanForwardHost(rule.destHost, '', `Rule ${idx + 1}: destination host`);
      out.destPort = cleanPortNumber(rule.destPort, `Rule ${idx + 1}: destination port`);
    }
    return out;
  });
}

/** ssh argv for one rule: ["-L", "127.0.0.1:8080:db:5432"] */
export function portForwardArgs(rule) {
  const bind = rule.bindAddress.includes(':') ? `[${rule.bindAddress}]` : rule.bindAddress;
  if (rule.type === 'dynamic') return ['-D', `${bind}:${rule.bindPort}`];
  const dest = rule.destHost.includes(':') ? `[${rule.destHost}]` : rule.destHost;
  return [rule.type === 'local' ? '-L' : '-R', `${bind}:${rule.bindPort}:${dest}:${rule.destPort}`];
}

/** Per-host session options (Termius-style). Unknown or invalid values fall back to defaults. */
export function normalizeHostOptions(input = {}) {
  const keepAlive = Number(input.keepAliveInterval ?? 0);
  const startup = String(input.startupCommand || '').replace(/\r\n?/g, '\n');
  if (startup.includes('\n')) throw new Error('Startup command must be a single line.');
  if (startup.length > 1000) throw new Error('Startup command is too long (1000 characters max).');
  return {
    keepAliveInterval: Number.isInteger(keepAlive) && keepAlive > 0 && keepAlive <= 3600 ? keepAlive : 0,
    agentForwarding: Boolean(input.agentForwarding),
    startupCommand: startup.trim(),
    sessionLog: Boolean(input.sessionLog),
    autoReconnect: input.autoReconnect === undefined ? true : Boolean(input.autoReconnect),
  };
}

export function validateHostFields({
  label,
  hostname,
  port,
  username = '',
  identityFile = '',
  group = '',
  tags = [],
  proxyJump = '',
  protocol = 'ssh',
  baudRate = 115200,
  portForwards = [],
  ...rest
}) {
  const proto = PROTOCOLS.includes(String(protocol || 'ssh')) ? String(protocol || 'ssh') : 'ssh';
  const cleanHost = String(hostname || '').trim();
  if (!cleanHost) throw new Error(proto === 'serial' ? 'Serial device is required.' : 'Hostname is required.');
  if (proto === 'serial') {
    if (!/^\/dev\/[A-Za-z0-9._-]+$/.test(cleanHost)) throw new Error('Serial device must look like /dev/tty.usbserial-1410.');
  } else if (cleanHost.length > 255 || /[\s\0\r\n&|<>^%"']/.test(cleanHost) || cleanHost.startsWith('-')) {
    throw new Error('Invalid hostname.');
  }
  const baud = Number(baudRate || 115200);
  if (proto === 'serial' && !SERIAL_BAUD_RATES.includes(baud)) throw new Error('Unsupported baud rate.');

  const cleanUser = String(username || '').trim();
  if (cleanUser && (/[\s\0\r\n&|<>^%"']/.test(cleanUser) || cleanUser.startsWith('-'))) {
    throw new Error('Invalid username.');
  }

  const numPort = Number(port || (proto === 'telnet' ? 23 : 22));
  if (!Number.isInteger(numPort) || numPort < 1 || numPort > 65535) {
    throw new Error('Port must be an integer between 1 and 65535.');
  }

  const cleanKey = String(identityFile || '').trim();
  if (cleanKey && (/[\0\r\n]/.test(cleanKey) || cleanKey.startsWith('-'))) {
    throw new Error('Invalid identity file path.');
  }

  const cleanLabel = String(label || '').trim() || cleanHost;
  const cleanGroup = String(group || '').trim() || 'General';

  return {
    label: cleanLabel.slice(0, 120),
    hostname: cleanHost,
    port: numPort,
    username: cleanUser.slice(0, 120),
    identityFile: cleanKey.slice(0, 500),
    group: cleanGroup.slice(0, 80),
    tags: normalizeTags(tags),
    proxyJump: proto === 'ssh' || proto === 'mosh' ? validateJumpSpec(proxyJump) : '',
    protocol: proto,
    baudRate: proto === 'serial' ? baud : undefined,
    portForwards: proto === 'ssh' ? normalizePortForwards(portForwards) : [],
    ...normalizeHostOptions(rest),
  };
}

/** Extra ssh argv derived from per-host options (keepalive, agent forwarding). */
export function hostOptionArgs(host) {
  const out = [];
  const opts = normalizeHostOptions(host || {});
  if (opts.keepAliveInterval > 0) out.push('-o', `ServerAliveInterval=${opts.keepAliveInterval}`);
  if (opts.agentForwarding) out.push('-A');
  return out;
}

// ---- OS Credential Store via shared helper ----
export function setHostPassword(hostId, password) {
  setKeychainSecret(KEYCHAIN_SERVICE, hostId, password, { throwOnUnsupported: true });
}

export function getHostPassword(hostId) {
  return getKeychainSecret(KEYCHAIN_SERVICE, hostId);
}

export function deleteHostPassword(hostId) {
  deleteKeychainSecret(KEYCHAIN_SERVICE, hostId);
}

// ---- ~/.ssh/config & key discovery ----
function unquote(val) {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseSshConfig(text) {
  const lines = String(text || '').split(/\r?\n/);
  const blocks = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/^\s+/, '').replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;

    const match = line.match(/^([A-Za-z]+)(?:\s*=\s*|\s+)(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const rawVal = match[2].trim();

    if (key === 'host') {
      const patterns = rawVal.split(/\s+/).map(unquote).filter(Boolean);
      current = { patterns, options: {} };
      blocks.push(current);
      continue;
    }
    if (key === 'match') {
      // Match blocks are not applied (their conditions are not evaluated); stop attributing lines to the previous Host.
      current = null;
      continue;
    }
    if (!current) continue;
    if (key === 'identityfile') {
      if (!current.options.identityfile) current.options.identityfile = unquote(rawVal);
    } else if (!current.options[key]) {
      current.options[key] = unquote(rawVal);
    }
  }

  // Options from wildcard blocks (e.g. "Host *") fill in what a specific Host block did not set,
  // the way OpenSSH does for the first value obtained.
  const isWildcardBlock = (b) => b.patterns.length > 0 && b.patterns.every((p) => /[*?]/.test(p));
  const defaults = {};
  for (const b of blocks.filter(isWildcardBlock)) {
    for (const [k, v] of Object.entries(b.options)) if (defaults[k] === undefined) defaults[k] = v;
  }
  const hosts = [];
  const seen = new Set();
  for (const b of blocks) {
    if (isWildcardBlock(b)) continue;
    b.options = { ...defaults, ...b.options };
    for (const alias of b.patterns) {
      if (!alias || /[*?!]/.test(alias) || alias.startsWith('-')) continue;
      if (seen.has(alias)) continue;
      seen.add(alias);
      const hostname = b.options.hostname || alias;
      const port = Number(b.options.port) || 22;
      hosts.push({
        id: `sshcfg_${alias.replace(/[^a-zA-Z0-9._-]/g, '_')}`,
        label: alias,
        sshAlias: alias,
        group: 'SSH Config',
        hostname,
        port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22,
        username: b.options.user || '',
        identityFile: b.options.identityfile || '',
        proxyJump: b.options.proxyjump || '',
        tags: [],
        hasPassword: false,
        source: 'ssh_config',
      });
    }
  }
  return hosts;
}

export function readSystemSshConfig() {
  const cfgPath = join(homedir(), '.ssh', 'config');
  if (!existsSync(cfgPath)) return [];
  try {
    return parseSshConfig(readFileSync(cfgPath, 'utf-8'));
  } catch {
    return [];
  }
}

export function listLocalSshKeys() {
  const sshDir = join(homedir(), '.ssh');
  if (!existsSync(sshDir)) return [];
  const skip = new Set([
    'config',
    'known_hosts',
    'known_hosts.old',
    'authorized_keys',
    'environment',
    'rc',
  ]);
  try {
    const out = [];
    for (const ent of readdirSync(sshDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (skip.has(ent.name) || ent.name.endsWith('.pub') || ent.name.startsWith('.')) continue;
      const full = join(sshDir, ent.name);
      try {
        const st = statSync(full);
        if (st.size > 64 * 1024) continue;
        const head = readFileSync(full, 'utf-8').slice(0, 64);
        if (head.includes('PRIVATE KEY')) {
          out.push(`~/.ssh/${ent.name}`);
        }
      } catch {
        // Skip unreadable entries
      }
    }
    return out.sort();
  } catch {
    return [];
  }
}

// ---- Quick Connect parser (ssh -p 2222 user@host, user@host:2222, alias) ----
export function parseQuickConnect(rawInput, knownHosts = []) {
  const text = String(rawInput || '').trim();
  if (!text) throw new Error('Enter a host, alias, or ssh command.');

  // Exact alias / label match first
  const exact = knownHosts.find(
    (h) =>
      h.label.toLowerCase() === text.toLowerCase() ||
      (h.sshAlias && h.sshAlias.toLowerCase() === text.toLowerCase()),
  );
  if (exact) return { ...exact, matchedHostId: exact.id };

  const tokens = text.split(/\s+/).filter(Boolean);
  let i = 0;
  if (tokens[0]?.toLowerCase() === 'ssh') i = 1;

  let port = 22;
  let identityFile = '';
  let target = '';
  let userFlag = '';
  let proxyJump = '';
  const sshOptions = [];

  // Flags with a value that we support. Anything else is rejected instead of being guessed at,
  // so a flag can never turn into the hostname (e.g. "-L 8080:..." used to become host "8080:...").
  const VALUE_FLAGS = new Set(['-p', '-i', '-l', '-J']);
  const NOOP_FLAGS = new Set(['-4', '-6', '-q', '-v', '-vv', '-vvv', '-T', '-t']);
  const UNSUPPORTED_FORWARD = new Set(['-L', '-R', '-D']);
  // -o options that are safe to pass through to ssh as Key=Value
  const OPTION_ALLOWLIST = SAFE_SSH_OPTION_KEYS;

  const addOption = (raw) => {
    const m = String(raw || '').match(/^([A-Za-z]+)\s*[=\s]\s*(.+)$/);
    if (!m) throw new Error(`Invalid ssh option "${raw}". Use -o Key=value.`);
    const key = m[1];
    const val = m[2].trim();
    if (/[\s\0\r\n]/.test(val) || val.startsWith('-')) throw new Error(`Invalid value for ssh option ${key}.`);
    const lower = key.toLowerCase();
    if (!OPTION_ALLOWLIST.has(lower)) {
      throw new Error(`Quick Connect does not support "-o ${key}" yet.`);
    }
    if (lower === 'proxyjump') proxyJump = validateJumpSpec(val);
    else sshOptions.push(`${key}=${val}`);
  };

  while (i < tokens.length) {
    const tok = tokens[i];
    if (VALUE_FLAGS.has(tok)) {
      const val = tokens[i + 1];
      if (val === undefined || val.startsWith('-')) throw new Error(`Missing value after ${tok}.`);
      if (tok === '-p') port = Number(val);
      else if (tok === '-i') identityFile = val;
      else if (tok === '-l') userFlag = val;
      else if (tok === '-J') proxyJump = validateJumpSpec(val);
      i += 2;
    } else if (tok === '-o') {
      const val = tokens[i + 1];
      if (val === undefined) throw new Error('Missing value after -o.');
      addOption(val);
      i += 2;
    } else if (tok === '-A') {
      sshOptions.push('ForwardAgent=yes');
      i += 1;
    } else if (NOOP_FLAGS.has(tok)) {
      i += 1;
    } else if (UNSUPPORTED_FORWARD.has(tok)) {
      throw new Error('Port forwarding (-L/-R/-D) is not supported in Quick Connect yet.');
    } else if (tok.startsWith('-') && tok.length > 1) {
      throw new Error(`Quick Connect does not support "${tok}" yet.`);
    } else if (!target) {
      target = tok;
      i += 1;
    } else {
      throw new Error(`Unexpected argument "${tok}". Quick Connect takes one host.`);
    }
  }

  if (!target) throw new Error('Could not parse hostname from input.');

  let username = userFlag;
  let hostPart = target;
  const atIdx = target.lastIndexOf('@');
  if (atIdx !== -1) {
    username = target.slice(0, atIdx) || username;
    hostPart = target.slice(atIdx + 1);
  }

  // Handle host:port (avoid splitting bare IPv6 without brackets)
  const colonIdx = hostPart.lastIndexOf(':');
  if (colonIdx !== -1 && !hostPart.includes(']') && hostPart.indexOf(':') === colonIdx) {
    const maybePort = Number(hostPart.slice(colonIdx + 1));
    if (Number.isInteger(maybePort) && maybePort >= 1 && maybePort <= 65535) {
      port = maybePort;
      hostPart = hostPart.slice(0, colonIdx);
    }
  } else if (hostPart.startsWith('[') && hostPart.includes(']')) {
    const closeBracket = hostPart.indexOf(']');
    const rest = hostPart.slice(closeBracket + 1);
    hostPart = hostPart.slice(1, closeBracket);
    if (rest.startsWith(':')) {
      const maybePort = Number(rest.slice(1));
      if (Number.isInteger(maybePort)) port = maybePort;
    }
  }

  const validated = validateHostFields({
    label: username ? `${username}@${hostPart}` : hostPart,
    hostname: hostPart,
    port,
    username,
    identityFile,
    group: 'Quick Connect',
    proxyJump,
  });
  return { id: null, source: 'quick', hasPassword: false, ...validated, sshOptions };
}

// ---- CSV / JSON / SSH Config importer ----
function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

export function parseImportedHosts(format, rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('Paste or provide host data to import.');

  if (format === 'ssh_config') {
    const parsed = parseSshConfig(text);
    if (!parsed.length) throw new Error('No hosts found in SSH config text.');
    return parsed.map((h) => ({ ...h, group: 'Imported' }));
  }

  if (format === 'json') {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('Invalid JSON format.');
    }
    const items = Array.isArray(data)
      ? data
      : Array.isArray(data?.hosts)
        ? data.hosts
        : Array.isArray(data?.data)
          ? data.data
          : [];
    if (!items.length) throw new Error('No host entries found in JSON.');
    const out = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const hostname = item.hostname || item.address || item.host || item.ip || '';
      if (!hostname) continue;
      try {
        out.push(
          validateHostFields({
            label: item.label || item.name || item.title || hostname,
            hostname,
            port: item.port || 22,
            username: item.username || item.user || '',
            identityFile: item.identityFile || item.identity_file || item.key || '',
            group: item.group || item.folder || 'Imported',
            tags: Array.isArray(item.tags) ? item.tags : typeof item.tags === 'string' ? item.tags : [],
            proxyJump: item.proxyJump || item.proxy_jump || item.jump || '',
            protocol: item.protocol || 'ssh',
            ...(Array.isArray(item.portForwards) ? { portForwards: item.portForwards } : {}),
            keepAliveInterval: item.keepAliveInterval,
            agentForwarding: item.agentForwarding,
            startupCommand: item.startupCommand,
          }),
        );
      } catch {
        // Skip malformed rows rather than aborting entire import
      }
    }
    if (!out.length) throw new Error('No valid hosts found in JSON.');
    return out;
  }

  if (format === 'csv') {
    const rows = parseCsvRows(text);
    if (rows.length < 2) throw new Error('CSV must contain a header row and at least one host row.');
    const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
    const col = (aliases) => headers.findIndex((h) => aliases.includes(h));
    const iLabel = col(['label', 'name', 'title', 'alias']);
    const iHost = col(['hostname', 'address', 'host', 'ip', 'server']);
    const iPort = col(['port']);
    const iUser = col(['username', 'user', 'login']);
    const iGroup = col(['group', 'groups', 'folder', 'category']);
    const iTags = col(['tags', 'tag', 'labels']);
    const iJump = col(['proxyjump', 'jump', 'jumphost', 'bastion']);
    const iKey = col(['identityfile', 'key', 'privatekey', 'keypath']);
    if (iHost === -1) throw new Error('CSV header must include a hostname/address/host/ip column.');

    const out = [];
    for (const r of rows.slice(1)) {
      const hostname = r[iHost] || '';
      if (!hostname) continue;
      try {
        out.push(
          validateHostFields({
            label: (iLabel >= 0 ? r[iLabel] : '') || hostname,
            hostname,
            port: (iPort >= 0 ? r[iPort] : '') || 22,
            username: iUser >= 0 ? r[iUser] : '',
            identityFile: iKey >= 0 ? r[iKey] : '',
            group: (iGroup >= 0 ? r[iGroup] : '') || 'Imported',
            tags: iTags >= 0 ? String(r[iTags] || '').split(/[;,]/) : [],
            proxyJump: iJump >= 0 ? r[iJump] : '',
          }),
        );
      } catch {
        // Skip invalid rows
      }
    }
    if (!out.length) throw new Error('No valid hosts found in CSV.');
    return out;
  }

  if (format === 'putty') return parsePuttyReg(text);
  if (format === 'mobaxterm') return parseMobaxtermSessions(text);

  throw new Error(`Unsupported import format: ${format}`);
}

// ---- Persistent Host Store (${dataDir}/hosts.json) ----
export class HostStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = join(dataDir, 'hosts.json');
    this.usagePath = join(dataDir, 'host_usage.json');
  }

  loadUsage() {
    try {
      if (!existsSync(this.usagePath)) return {};
      const parsed = JSON.parse(readFileSync(this.usagePath, 'utf-8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  /** Records a connection time for any host id, including read-only ~/.ssh/config aliases. */
  markUsed(id, when = Date.now()) {
    if (!id || typeof id !== 'string') return;
    const usage = this.loadUsage();
    usage[id] = when;
    // Keep the file small: drop entries for hosts that no longer exist once it grows.
    const keys = Object.keys(usage);
    if (keys.length > 500) {
      const keep = keys.sort((a, b) => usage[b] - usage[a]).slice(0, 300);
      for (const k of keys) if (!keep.includes(k)) delete usage[k];
    }
    writeJsonAtomic(this.usagePath, usage);
  }

  loadSaved() {
    try {
      if (!existsSync(this.filePath)) return [];
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
      return Array.isArray(parsed?.hosts) ? parsed.hosts : [];
    } catch {
      return [];
    }
  }

  writeSaved(hosts) {
    writeJsonAtomic(this.filePath, { hosts });
  }

  listAll() {
    const usage = this.loadUsage();
    const withUsage = (h) => ({ ...h, lastUsedAt: usage[h.id] || null });
    const saved = this.loadSaved().map((h) => withUsage({ ...h, source: 'local' }));
    const savedKeys = new Set(
      saved.map((h) => `${h.label.toLowerCase()}::${h.hostname.toLowerCase()}`),
    );
    const sshCfg = readSystemSshConfig()
      .filter((h) => !savedKeys.has(`${h.label.toLowerCase()}::${h.hostname.toLowerCase()}`))
      .map(withUsage);
    return {
      hosts: [...saved, ...sshCfg],
      sshKeys: listLocalSshKeys(),
      keychainAvailable: isKeychainAvailable(),
    };
  }

  findById(id) {
    if (!id) return null;
    const { hosts } = this.listAll();
    return hosts.find((h) => h.id === id) || null;
  }

  saveHost(input) {
    const validated = validateHostFields(input);
    const saved = this.loadSaved();
    const existingIdx = input.id ? saved.findIndex((h) => h.id === input.id) : -1;
    const id =
      existingIdx >= 0
        ? saved[existingIdx].id
        : `host_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    let hasPassword = existingIdx >= 0 ? Boolean(saved[existingIdx].hasPassword) : false;
    if (input.clearPassword) {
      deleteHostPassword(id);
      hasPassword = false;
    } else if (typeof input.password === 'string' && input.password.length > 0) {
      setHostPassword(id, input.password);
      hasPassword = true;
    }

    const record = {
      id,
      ...validated,
      hasPassword,
      source: 'local',
      updatedAt: new Date().toISOString(),
    };

    if (existingIdx >= 0) saved[existingIdx] = record;
    else saved.push(record);
    this.writeSaved(saved);
    return record;
  }

  deleteHost(id) {
    const saved = this.loadSaved();
    const next = saved.filter((h) => h.id !== id);
    if (next.length === saved.length) {
      throw new Error('Saved host not found (SSH Config entries are read-only from ~/.ssh/config).');
    }
    deleteHostPassword(id);
    this.writeSaved(next);
    return { deleted: id };
  }

  importMany(format, rawText) {
    const incoming = parseImportedHosts(format, rawText);
    const saved = this.loadSaved();
    const existingSig = new Set(
      saved.map((h) => `${h.hostname.toLowerCase()}:${h.port}:${(h.username || '').toLowerCase()}:${h.label.toLowerCase()}`),
    );
    let added = 0;
    for (const h of incoming) {
      const sig = `${h.hostname.toLowerCase()}:${h.port}:${(h.username || '').toLowerCase()}:${h.label.toLowerCase()}`;
      if (existingSig.has(sig)) continue;
      existingSig.add(sig);
      saved.push({
        id: `host_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        label: h.label,
        hostname: h.hostname,
        port: h.port,
        username: h.username,
        identityFile: h.identityFile,
        group: h.group || 'Imported',
        tags: normalizeTags(h.tags),
        proxyJump: h.proxyJump || '',
        protocol: h.protocol || 'ssh',
        ...(h.baudRate ? { baudRate: h.baudRate } : {}),
        portForwards: h.portForwards || [],
        ...normalizeHostOptions(h),
        hasPassword: false,
        source: 'local',
        updatedAt: new Date().toISOString(),
      });
      added++;
    }
    this.writeSaved(saved);
    return { imported: added, skipped: incoming.length - added };
  }
}

export function validateSnippetFields({ title, command, group = '' }) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) throw new Error('Snippet title is required.');
  const cleanCmd = String(command || '').replace(/\r\n/g, '\n').trim();
  if (!cleanCmd) throw new Error('Snippet command is required.');
  if (cleanCmd.length > 16384) throw new Error('Snippet command exceeds 16 KB limit.');
  const cleanGroup = String(group || '').trim() || 'General';
  return {
    title: cleanTitle.slice(0, 120),
    command: cleanCmd,
    group: cleanGroup.slice(0, 80),
  };
}

export class SnippetStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = join(dataDir, 'snippets.json');
  }

  list() {
    try {
      if (!existsSync(this.filePath)) return [];
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
      return Array.isArray(parsed?.snippets) ? parsed.snippets : [];
    } catch {
      return [];
    }
  }

  writeAll(snippets) {
    writeJsonAtomic(this.filePath, { snippets });
  }

  save(input) {
    const validated = validateSnippetFields(input);
    const all = this.list();
    const idx = input.id ? all.findIndex((s) => s.id === input.id) : -1;
    const id = idx >= 0 ? all[idx].id : `snip_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const record = { id, ...validated, updatedAt: new Date().toISOString() };
    if (idx >= 0) all[idx] = record;
    else all.push(record);
    this.writeAll(all);
    return record;
  }

  delete(id) {
    const all = this.list();
    const next = all.filter((s) => s.id !== id);
    if (next.length === all.length) throw new Error('Snippet not found.');
    this.writeAll(next);
    return { deleted: id };
  }
}

// ---- PuTTY (.reg export) and MobaXterm (.mxtsessions) importers ----

/** Parses `reg export HKCU\Software\SimonTatham\PuTTY\Sessions` output. Only SSH/Telnet sessions. */
export function parsePuttyReg(text) {
  const out = [];
  let cur = null;
  const flush = () => {
    if (!cur || !cur.hostname) return;
    const protocol = cur.protocol === 'telnet' ? 'telnet' : cur.protocol === 'ssh' || !cur.protocol ? 'ssh' : null;
    if (!protocol) return;
    try {
      out.push(
        validateHostFields({
          label: cur.label,
          hostname: cur.hostname,
          port: cur.port || (protocol === 'telnet' ? 23 : 22),
          username: cur.username || '',
          group: 'PuTTY',
          protocol,
          portForwards: cur.portForwards || [],
        }),
      );
    } catch {
      // skip malformed session
    }
  };
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    const sec = line.match(/^\[HKEY_[^\]]*\\Sessions\\([^\]\\]+)\]$/i);
    if (sec) {
      flush();
      let label = sec[1];
      try {
        label = decodeURIComponent(label);
      } catch {
        // keep raw
      }
      cur = { label };
      continue;
    }
    if (!cur) continue;
    const kv = line.match(/^"([^"]+)"=(.*)$/);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    const val = rawVal.startsWith('dword:')
      ? parseInt(rawVal.slice(6), 16)
      : rawVal.replace(/^"|"$/g, '').replace(/\\\\/g, '\\');
    if (key === 'HostName') {
      const at = String(val).lastIndexOf('@');
      if (at > 0) {
        cur.username = cur.username || String(val).slice(0, at);
        cur.hostname = String(val).slice(at + 1);
      } else cur.hostname = String(val);
    } else if (key === 'PortNumber') cur.port = val;
    else if (key === 'UserName' && val) cur.username = String(val);
    else if (key === 'Protocol') cur.protocol = String(val).toLowerCase();
    else if (key === 'PortForwardings' && val) {
      // e.g. L8080=localhost:80,R9000=127.0.0.1:22,D1080
      cur.portForwards = String(val)
        .split(',')
        .map((spec) => {
          const m = spec.trim().match(/^(?:4|6)?([LRD])(?:([^:=]+):)?(\d+)(?:=(.+):(\d+))?$/);
          if (!m) return null;
          const type = m[1] === 'L' ? 'local' : m[1] === 'R' ? 'remote' : 'dynamic';
          return { type, bindAddress: m[2] || '', bindPort: Number(m[3]), destHost: m[4], destPort: Number(m[5]) };
        })
        .filter(Boolean);
    }
  }
  flush();
  if (!out.length) throw new Error('No PuTTY SSH or Telnet sessions found in the .reg file.');
  return out;
}

/** Parses MobaXterm "Export sessions" (.mxtsessions, INI). SSH (#109#) and Telnet (#98#) only. */
export function parseMobaxtermSessions(text) {
  const out = [];
  let folder = 'MobaXterm';
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      folder = 'MobaXterm';
      continue;
    }
    const sub = line.match(/^SubRep=(.*)$/i);
    if (sub) {
      folder = sub[1].replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'MobaXterm';
      continue;
    }
    const m = line.match(/^([^=]+)=#(\d+)#\d+%(.*)$/);
    if (!m) continue;
    const [, name, typeCode, rest] = m;
    const parts = rest.split('%');
    const protocol = typeCode === '109' ? 'ssh' : typeCode === '98' ? 'telnet' : null;
    if (!protocol) continue;
    const [hostname, port, username] = parts;
    try {
      out.push(
        validateHostFields({
          label: name.trim(),
          hostname,
          port: Number(port) || (protocol === 'telnet' ? 23 : 22),
          username: protocol === 'ssh' ? username || '' : '',
          group: folder,
          protocol,
        }),
      );
    } catch {
      // skip malformed session
    }
  }
  if (!out.length) throw new Error('No MobaXterm SSH or Telnet sessions found.');
  return out;
}

// ---- Export ----

function sshConfigQuote(v) {
  const str = String(v ?? '');
  return /\s/.test(str) ? `"${str.replace(/"/g, '')}"` : str;
}

/** Exports saved hosts. Passwords are never exported. */
export function exportHosts(hosts, format = 'json') {
  const list = (hosts || []).filter((h) => h && h.hostname);
  if (format === 'json') {
    return JSON.stringify(
      {
        exportedBy: 'Sidekick',
        hosts: list.map((h) => ({
          label: h.label,
          hostname: h.hostname,
          port: h.port,
          username: h.username,
          identityFile: h.identityFile,
          group: h.group,
          tags: h.tags || [],
          proxyJump: h.proxyJump || '',
          protocol: h.protocol || 'ssh',
          portForwards: h.portForwards || [],
          keepAliveInterval: h.keepAliveInterval || 0,
          agentForwarding: Boolean(h.agentForwarding),
          startupCommand: h.startupCommand || '',
        })),
      },
      null,
      2,
    );
  }
  if (format === 'csv') {
    const cell = (v) => {
      const str = String(v ?? '');
      return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
    };
    const rows = [['label', 'hostname', 'port', 'username', 'identityFile', 'group', 'tags', 'proxyJump']];
    for (const h of list) {
      rows.push([h.label, h.hostname, h.port, h.username, h.identityFile, h.group, (h.tags || []).join(';'), h.proxyJump]);
    }
    return rows.map((r) => r.map(cell).join(',')).join('\n') + '\n';
  }
  if (format === 'ssh_config') {
    const blocks = [];
    for (const h of list) {
      if ((h.protocol || 'ssh') !== 'ssh') continue;
      const alias = String(h.label || h.hostname).replace(/\s+/g, '-');
      const lines = [`Host ${alias}`, `  HostName ${h.hostname}`];
      if (h.username) lines.push(`  User ${h.username}`);
      if (h.port && h.port !== 22) lines.push(`  Port ${h.port}`);
      if (h.identityFile) lines.push(`  IdentityFile ${sshConfigQuote(h.identityFile)}`);
      if (h.proxyJump) lines.push(`  ProxyJump ${h.proxyJump}`);
      if (h.keepAliveInterval) lines.push(`  ServerAliveInterval ${h.keepAliveInterval}`);
      if (h.agentForwarding) lines.push('  ForwardAgent yes');
      for (const r of h.portForwards || []) {
        const [flag, spec] = portForwardArgs(r);
        const key = flag === '-L' ? 'LocalForward' : flag === '-R' ? 'RemoteForward' : 'DynamicForward';
        const parts = spec.split(':');
        lines.push(
          flag === '-D' ? `  ${key} ${spec}` : `  ${key} ${parts.slice(0, 2).join(':')} ${parts.slice(2).join(':')}`,
        );
      }
      blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n') + '\n';
  }
  throw new Error(`Unsupported export format: ${format}`);
}
