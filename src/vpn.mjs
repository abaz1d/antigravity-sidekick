import { execFile, execFileSync, spawn } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  DEFAULT_DATA_DIR,
  MACOS_STANDARD_PATH,
  deleteKeychainSecret,
  getKeychainSecret,
  setKeychainSecret,
  writeJsonAtomic,
} from './shared.mjs';
import {
  findStaleVpnDns,
  readDnsBackup,
  readNetworkDns,
  recordVpnActivation,
  repairVpnDns,
} from './network_dns.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const MENUBAR_BIN = join(PROJECT_ROOT, 'bin', 'sidekick-vpn-menubar');
const MENUBAR_SWIFT_SRC = join(PROJECT_ROOT, 'src', 'macos', 'sidekick-vpn-menubar.swift');
const LEGACY_WG_ROOT_HELPER = '/usr/local/libexec/sidekick-wg-root';
const WG_ROOT_HELPER_DIR = '/Library/PrivilegedHelperTools';
const WG_ROOT_HELPER = `${WG_ROOT_HELPER_DIR}/sidekick-wg-root`;
const WG_ROOT_BIN_DIR = `${WG_ROOT_HELPER_DIR}/sidekick-wg-bin`;
const WG_ROOT_HASHES = `${WG_ROOT_HELPER_DIR}/sidekick-wg-root.sha256`;
const WG_SUDOERS_FILE = '/etc/sudoers.d/sidekick-wireguard';
export const WG_ROOT_HELPER_VERSION = 'sidekick-wg-root-v3';
let activeVpnDataDir = DEFAULT_DATA_DIR;

const execFileAsync = promisify(execFile);
const SCUTIL = '/usr/sbin/scutil';
// A tunnel that was just toggled is still writing/restoring DNS: don't call that "stale" until it settles
const STALE_DNS_SETTLE_MS = 20_000;
const STALE_DNS_TTL_MS = 30_000;
const KEYCHAIN_VPN_SERVICE = 'sidekick.wireguard.conf';
const KEYCHAIN_VPN_AUTH_SERVICE = 'sidekick.vpn.auth';
// RFC 8410 PKCS#8 DER prefix for a raw 32-byte X25519 private key
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

// Explicit allowlist of safe OpenVPN client directives (replaces denylist, which could be bypassed
// via quoted/escaped directive names or newly added script/file-read directives).
const OPENVPN_ALLOWED_DIRECTIVES = new Set([
  'client',
  'dev',
  'dev-type',
  'proto',
  'remote',
  'remote-random',
  'remote-random-hostname',
  'port',
  'rport',
  'lport',
  'resolv-retry',
  'nobind',
  'persist-key',
  'persist-tun',
  'persist-local-ip',
  'persist-remote-ip',
  'cipher',
  'data-ciphers',
  'data-ciphers-fallback',
  'ncp-ciphers',
  'ncp-disable',
  'auth',
  'remote-cert-tls',
  'ns-cert-type',
  'verb',
  'mute',
  'mute-replay-warnings',
  'comp-lzo',
  'compress',
  'allow-compression',
  'key-direction',
  'auth-user-pass',
  'auth-nocache',
  'auth-retry',
  'tls-client',
  'tls-version-min',
  'tls-version-max',
  'tls-cipher',
  'tls-ciphersuites',
  'verify-x509-name',
  'reneg-sec',
  'reneg-bytes',
  'reneg-pkts',
  'keepalive',
  'ping',
  'ping-restart',
  'ping-exit',
  'ping-timer-rem',
  'inactive',
  'connect-retry',
  'connect-retry-max',
  'connect-timeout',
  'hand-window',
  'tran-window',
  'tun-mtu',
  'tun-mtu-extra',
  'link-mtu',
  'mssfix',
  'fragment',
  'sndbuf',
  'rcvbuf',
  'txqueuelen',
  'redirect-gateway',
  'redirect-private',
  'route',
  'route-nopull',
  'route-delay',
  'route-metric',
  'route-gateway',
  'route-ipv6',
  'dhcp-option',
  'block-outside-dns',
  'pull',
  'pull-filter',
  'float',
  'explicit-exit-notify',
  'ignore-unknown-option',
  'fast-io',
  'push-peer-info',
  'register-dns',
  'replay-window',
  'topology',
  'ifconfig',
  'ifconfig-ipv6',
  'http-proxy',
  'socks-proxy',
  'http-proxy-retry',
  'socks-proxy-retry',
  'http-proxy-option',
  'http-proxy-timeout',
  'compat-mode',
  'disable-occ',
  'keysize',
  'prng',
  'allow-pull-fqdn',
  'max-routes',
]);

const OPENVPN_ALLOWED_INLINE_TAGS = new Set([
  'ca',
  'cert',
  'key',
  'tls-auth',
  'tls-crypt',
  'tls-crypt-v2',
  'extra-certs',
  'crl-verify',
  'dh',
  'secret',
  'peer-fingerprint',
]);

export const VPN_PROTOCOL_LABELS = {
  wireguard: 'WireGuard',
  openvpn: 'OpenVPN',
  ikev2: 'IKEv2',
  ipsec: 'IPSec',
  l2tp: 'L2TP',
  pptp: 'PPTP',
  tailscale: 'Tailscale',
  system: 'macOS VPN',
};

export function formatVpnProtocolLabel(protocol, fallback = 'VPN') {
  const key = String(protocol || '').toLowerCase();
  return VPN_PROTOCOL_LABELS[key] || fallback;
}

export function detectSystemVpnProtocol(type = '', subtype = '', tag = '') {
  const raw = `${type} ${subtype} ${tag}`.toLowerCase();
  if (raw.includes('wireguard')) return { protocol: 'wireguard', protocolLabel: 'WireGuard' };
  if (raw.includes('openvpn') || raw.includes('tunnelblick')) {
    return { protocol: 'openvpn', protocolLabel: 'OpenVPN' };
  }
  if (raw.includes('tailscale')) return { protocol: 'tailscale', protocolLabel: 'Tailscale' };
  if (raw.includes('ikev2')) return { protocol: 'ikev2', protocolLabel: 'IKEv2' };
  if (raw.includes('l2tp')) return { protocol: 'l2tp', protocolLabel: 'L2TP' };
  if (raw.includes('pptp')) return { protocol: 'pptp', protocolLabel: 'PPTP' };
  if (raw.includes('ipsec') || raw.includes('cisco')) {
    return { protocol: 'ipsec', protocolLabel: 'IPSec' };
  }
  return { protocol: 'system', protocolLabel: 'macOS VPN' };
}

export function detectVpnConfigProtocol(confText, fileName = '') {
  const lowerName = String(fileName || '').toLowerCase();
  if (lowerName.endsWith('.ovpn')) return 'openvpn';
  const text = String(confText || '');
  if (/^\s*\[Interface\]/im.test(text)) return 'wireguard';
  if (/^\s*(client|remote\s+\S+|proto\s+(?:udp|tcp)|dev\s+(?:tun|tap)|<ca>)/im.test(text)) {
    return 'openvpn';
  }
  return 'wireguard';
}

export function parseOpenVpnConf(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const remotes = [];
  const inlineBlocks = [];
  let proto = '';
  let dev = '';
  let cipher = '';
  let auth = '';
  let needsUserPass = false;
  let inInlineTag = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;

    if (inInlineTag) {
      if (trimmed.toLowerCase() === `</${inInlineTag}>`) {
        inInlineTag = null;
      }
      continue;
    }

    if (trimmed.startsWith('#') || trimmed.startsWith(';')) continue;

    const tagMatch = trimmed.match(/^<([a-z0-9_-]+)>$/i);
    if (tagMatch) {
      const tag = tagMatch[1].toLowerCase();
      if (!OPENVPN_ALLOWED_INLINE_TAGS.has(tag)) {
        throw new Error(`Inline block "<${tag}>" at line ${i + 1} is blocked for security reasons.`);
      }
      inInlineTag = tag;
      if (!inlineBlocks.includes(inInlineTag)) inlineBlocks.push(inInlineTag);
      continue;
    }

    const parts = trimmed.split(/\s+/);
    const rawKey = parts[0].toLowerCase();
    // Reject quotes, backslashes, or non-identifier characters (OpenVPN unquotes directive names)
    const strippedKey = rawKey.replace(/^--/, '');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(strippedKey) || !OPENVPN_ALLOWED_DIRECTIVES.has(strippedKey)) {
      throw new Error(`Directive "${rawKey}" at line ${i + 1} is blocked for security reasons.`);
    }
    const key = strippedKey;

    if (key === 'remote') {
      const host = parts[1] || '';
      const port = parts[2] || '';
      if (!host) throw new Error(`Missing host in "remote" directive at line ${i + 1}.`);
      remotes.push(port ? `${host}:${port}` : host);
    } else if (key === 'proto' && parts[1]) {
      proto = parts[1];
    } else if (key === 'dev' && parts[1]) {
      dev = parts[1];
    } else if ((key === 'cipher' || key === 'data-ciphers') && parts[1]) {
      cipher = parts[1];
    } else if (key === 'auth' && parts[1]) {
      auth = parts[1];
    } else if (key === 'auth-user-pass') {
      if (parts[1]) {
        throw new Error(`Directive "auth-user-pass" with file path at line ${i + 1} is blocked for security reasons.`);
      }
      needsUserPass = true;
    }
  }

  if (inInlineTag) {
    throw new Error(`Unclosed inline block <${inInlineTag}> in OpenVPN configuration.`);
  }
  if (remotes.length === 0) {
    throw new Error('OpenVPN configuration requires at least one "remote <host> [port]" directive.');
  }

  return {
    remotes,
    proto,
    dev,
    cipher,
    auth,
    needsUserPass,
    inlineBlocks,
  };
}

const NC_LINE_RE =
  /^([*\s])\s+\(([^)]+)\)\s+([0-9A-Fa-f-]+)\s+(\S+)\s+\(([^)]+)\)\s+"([^"]+)"(?:\s+\[([^\]]+)\])?/;

// ---- Curve25519 X25519 Key Helpers (native node:crypto, 0 dependencies) ----
export function generateWireGuardKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const privDer = privateKey.export({ type: 'pkcs8', format: 'der' });
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  return {
    privateKey: privDer.subarray(privDer.length - 32).toString('base64'),
    publicKey: pubDer.subarray(pubDer.length - 32).toString('base64'),
  };
}

export function isValidWireGuardKey(b64) {
  if (typeof b64 !== 'string') return false;
  const trimmed = b64.trim();
  if (!/^[A-Za-z0-9+/]{42,44}={0,2}$/.test(trimmed)) return false;
  try {
    return Buffer.from(trimmed, 'base64').length === 32;
  } catch {
    return false;
  }
}

export function deriveWireGuardPublicKey(privateKeyB64) {
  if (!isValidWireGuardKey(privateKeyB64)) {
    throw new Error('Interface PrivateKey must be a valid 32-byte Base64 Curve25519 key.');
  }
  const raw = Buffer.from(privateKeyB64.trim(), 'base64');
  const privObj = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubDer = createPublicKey(privObj).export({ type: 'spki', format: 'der' });
  return pubDer.subarray(pubDer.length - 32).toString('base64');
}

// ---- WireGuard wg-quick .conf Parser & Validator ----
function splitCsvList(val) {
  return String(val || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseWireGuardConf(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  let section = null;
  let iface = null;
  const peers = [];
  let currentPeer = null;

  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].replace(/#.*$/, '').trim();
    if (!clean) continue;

    if (clean.startsWith('[') && clean.endsWith(']')) {
      const secName = clean.slice(1, -1).trim().toLowerCase();
      if (secName === 'interface') {
        if (iface) throw new Error(`Duplicate [Interface] section at line ${i + 1}.`);
        iface = {
          privateKey: '',
          addresses: [],
          dns: [],
          listenPort: null,
          mtu: null,
        };
        section = 'interface';
        currentPeer = null;
      } else if (secName === 'peer') {
        currentPeer = {
          publicKey: '',
          hasPresharedKey: false,
          allowedIPs: [],
          endpoint: '',
          persistentKeepalive: null,
        };
        peers.push(currentPeer);
        section = 'peer';
      } else {
        throw new Error(`Unknown section [${secName}] at line ${i + 1}.`);
      }
      continue;
    }

    const eqIdx = clean.indexOf('=');
    if (eqIdx === -1) {
      throw new Error(`Invalid syntax at line ${i + 1} (expected Key = Value).`);
    }
    const key = clean.slice(0, eqIdx).trim().toLowerCase();
    const val = clean.slice(eqIdx + 1).trim();

    if (['preup', 'postup', 'predown', 'postdown', 'saveconfig'].includes(key)) {
      throw new Error(`Directive "${key}" at line ${i + 1} is blocked for security reasons.`);
    }
    if (!val || !/^[\]a-zA-Z0-9._:/,+=[ -]+$/.test(val)) {
      throw new Error(`Invalid or unsafe value for "${key}" at line ${i + 1}.`);
    }

    if (section === 'interface' && iface) {
      if (key === 'privatekey') iface.privateKey = val;
      else if (key === 'address') iface.addresses.push(...splitCsvList(val));
      else if (key === 'dns') iface.dns.push(...splitCsvList(val));
      else if (key === 'listenport') {
        const p = Number(val);
        if (!Number.isInteger(p) || p < 1 || p > 65535) {
          throw new Error(`Invalid ListenPort "${val}" at line ${i + 1}.`);
        }
        iface.listenPort = p;
      } else if (key === 'mtu') {
        const m = Number(val);
        if (!Number.isInteger(m) || m < 576 || m > 65535) {
          throw new Error(`Invalid MTU "${val}" at line ${i + 1}.`);
        }
        iface.mtu = m;
      } else if (key === 'table' || key === 'fwmark') {
        // Allowed by sidekick-wg-root
      } else {
        throw new Error(`Unsupported [Interface] directive "${key}" at line ${i + 1}.`);
      }
    } else if (section === 'peer' && currentPeer) {
      if (key === 'publickey') currentPeer.publicKey = val;
      else if (key === 'presharedkey') {
        if (!isValidWireGuardKey(val)) {
          throw new Error(`Invalid PresharedKey at line ${i + 1}.`);
        }
        currentPeer.hasPresharedKey = true;
      } else if (key === 'allowedips') currentPeer.allowedIPs.push(...splitCsvList(val));
      else if (key === 'endpoint') currentPeer.endpoint = val;
      else if (key === 'persistentkeepalive') {
        const k = Number(val);
        if (!Number.isInteger(k) || k < 0 || k > 65535) {
          throw new Error(`Invalid PersistentKeepalive "${val}" at line ${i + 1}.`);
        }
        currentPeer.persistentKeepalive = k;
      } else {
        throw new Error(`Unsupported [Peer] directive "${key}" at line ${i + 1}.`);
      }
    } else {
      throw new Error(`Key "${key}" outside [Interface] or [Peer] at line ${i + 1}.`);
    }
  }

  if (!iface) throw new Error('Missing [Interface] section in WireGuard configuration.');
  const publicKey = deriveWireGuardPublicKey(iface.privateKey);

  for (let i = 0; i < peers.length; i++) {
    if (!isValidWireGuardKey(peers[i].publicKey)) {
      throw new Error(`Peer #${i + 1} requires a valid 32-byte Base64 PublicKey.`);
    }
  }

  return {
    interface: {
      publicKey,
      addresses: iface.addresses,
      dns: iface.dns,
      listenPort: iface.listenPort,
      mtu: iface.mtu,
    },
    peers,
  };
}

// ---- Keychain Storage for Sensitive WireGuard .conf ----
export function setTunnelConfSecret(tunnelId, confText) {
  setKeychainSecret(KEYCHAIN_VPN_SERVICE, tunnelId, confText, { throwOnUnsupported: true });
}

export function getTunnelConfSecret(tunnelId) {
  return getKeychainSecret(KEYCHAIN_VPN_SERVICE, tunnelId);
}

export function deleteTunnelConfSecret(tunnelId) {
  deleteKeychainSecret(KEYCHAIN_VPN_SERVICE, tunnelId);
}

export function setTunnelAuthSecret(tunnelId, { username = '', password = '' } = {}) {
  const payload = JSON.stringify({ username: String(username || ''), password: String(password || '') });
  setKeychainSecret(KEYCHAIN_VPN_AUTH_SERVICE, tunnelId, payload, { throwOnUnsupported: true });
}

export function getTunnelAuthSecret(tunnelId) {
  const raw = getKeychainSecret(KEYCHAIN_VPN_AUTH_SERVICE, tunnelId);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return { username: String(parsed?.username || ''), password: String(parsed?.password || '') };
  } catch {
    return null;
  }
}

export function deleteTunnelAuthSecret(tunnelId) {
  deleteKeychainSecret(KEYCHAIN_VPN_AUTH_SERVICE, tunnelId);
}

// ---- macOS scutil --nc & Control Center Menu Bar Helpers ----
export function normalizeVpnState(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'connected') return 'connected';
  if (s === 'connecting' || s === 'disconnecting' || s === 'reasserting') return 'connecting';
  return 'disconnected';
}

export function parseScutilList(rawOutput) {
  const services = [];
  for (const rawLine of String(rawOutput || '').split(/\r?\n/)) {
    const m = rawLine.match(NC_LINE_RE);
    if (!m) continue;
    const [, flag, status, uuid, type, subtype, name, tag] = m;
    const lowerSub = `${subtype} ${tag || ''}`.toLowerCase();
    const detected = detectSystemVpnProtocol(type, subtype, tag);
    services.push({
      enabled: flag === '*',
      status: status.trim(),
      state: normalizeVpnState(status),
      uuid,
      type,
      subtype,
      name,
      protocol: detected.protocol,
      protocolLabel: detected.protocolLabel,
      isWireGuard: lowerSub.includes('wireguard'),
    });
  }
  services.sort((a, b) => Number(b.isWireGuard) - Number(a.isWireGuard));
  return services;
}

export async function listSystemScutilServices() {
  if (process.platform !== 'darwin') return [];
  try {
    const { stdout } = await execFileAsync(SCUTIL, ['--nc', 'list'], {
      timeout: 4000,
      maxBuffer: 256 * 1024,
    });
    return parseScutilList(stdout);
  } catch {
    return [];
  }
}

async function readScutilDetailedStatus(serviceName) {
  if (process.platform !== 'darwin' || !serviceName) return null;
  try {
    const { stdout } = await execFileAsync(SCUTIL, ['--nc', 'status', serviceName], {
      timeout: 3000,
      maxBuffer: 128 * 1024,
    });
    const firstLine = stdout.split(/\r?\n/)[0]?.trim() || 'Disconnected';
    const lastChange = stdout.match(/LastStatusChangeTime\s*:\s*(.+)/)?.[1]?.trim() || '';
    return {
      status: firstLine,
      state: normalizeVpnState(firstLine),
      lastStatusChange: lastChange,
    };
  } catch {
    return null;
  }
}

export function findWgQuickBin() {
  for (const candidate of ['/opt/homebrew/bin/wg-quick', '/usr/local/bin/wg-quick']) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function findOpenVpnBin() {
  for (const candidate of [
    '/opt/homebrew/sbin/openvpn',
    '/usr/local/sbin/openvpn',
    '/opt/homebrew/bin/openvpn',
    '/usr/local/bin/openvpn',
    '/usr/sbin/openvpn',
    '/usr/bin/openvpn',
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function openVpnPidPath(tunnelId, dataDir = activeVpnDataDir) {
  const safeId = String(tunnelId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return join(dataDir, 'wireguard', `ovpn-${safeId}.pid`);
}

export function isOpenVpnPid(
  pid,
  pidFile = '',
  {
    psFn = (p) => execFileSync('/bin/ps', ['-p', String(p), '-o', 'command='], { encoding: 'utf-8', timeout: 2000 }),
  } = {},
) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err?.code !== 'EPERM') return false;
  }
  try {
    const cmd = String(psFn(pid) || '').trim();
    if (!cmd) return false;
    const first = cmd.split(/\s+/)[0] || '';
    if (!/(?:^|\/)openvpn$/.test(first)) return false;
    if (pidFile && !cmd.includes(basename(pidFile))) return false;
    return true;
  } catch {
    return false;
  }
}

function isOpenVpnTunnelActive(tunnelId, dataDir = activeVpnDataDir) {
  try {
    const pidFile = openVpnPidPath(tunnelId, dataDir);
    if (!existsSync(pidFile)) return false;
    const pid = Number(readFileSync(pidFile, 'utf-8').trim());
    return isOpenVpnPid(pid, pidFile);
  } catch {
    return false;
  }
}

export function findBash4Bin() {
  for (const candidate of ['/opt/homebrew/bin/bash', '/usr/local/bin/bash']) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function findBrewBin() {
  for (const candidate of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function isWireGuardAppInstalled() {
  return existsSync('/Applications/WireGuard.app');
}

export async function ensureWgQuickInstalled() {
  let wgQuickBin = findWgQuickBin();
  let bashBin = findBash4Bin();
  if (wgQuickBin && bashBin) return { wgQuickBin, bashBin };

  const brewBin = findBrewBin();
  if (!brewBin) {
    throw new Error(
      'wireguard-tools (wg-quick + bash 4+) is not installed and Homebrew was not found. Install Homebrew and run "brew install wireguard-tools".',
    );
  }

  await execFileAsync(brewBin, ['install', 'wireguard-tools'], {
    timeout: 180000,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      HOMEBREW_ASK: '0',
      HOMEBREW_NO_AUTO_UPDATE: '1',
      HOMEBREW_NO_INSTALL_CLEANUP: '1',
    },
  });

  wgQuickBin = findWgQuickBin();
  bashBin = findBash4Bin();
  if (!wgQuickBin || !bashBin) {
    throw new Error('Failed to auto-install wireguard-tools via Homebrew.');
  }
  return { wgQuickBin, bashBin };
}

export function hasPasswordlessWgRoot(
  helperPath = WG_ROOT_HELPER,
  sudoersPath = WG_SUDOERS_FILE,
) {
  if (!existsSync(helperPath) || !existsSync(sudoersPath)) return false;
  try {
    return readFileSync(helperPath, 'utf-8').includes(WG_ROOT_HELPER_VERSION);
  } catch {
    return false;
  }
}

/** Shell script (run as root) that removes the passwordless WireGuard helper and its sudoers rule. */
export function buildWgRootHelperRemovalScript() {
  return [
    'set -e',
    `/bin/rm -f ${WG_SUDOERS_FILE} ${WG_SUDOERS_FILE}.tmp ${WG_ROOT_HELPER} ${WG_ROOT_HELPER}.tmp ${WG_ROOT_HASHES} ${WG_ROOT_HASHES}.tmp ${LEGACY_WG_ROOT_HELPER} ${LEGACY_WG_ROOT_HELPER}.tmp`,
    `/bin/rm -rf ${WG_ROOT_BIN_DIR} /var/run/sidekick-wg`,
  ].join('\n');
}

/** Removes the root helper + sudoers rule (asks for an administrator password). */
export async function removeWgRootHelper({ execFn = execFileAsync } = {}) {
  if (process.platform !== 'darwin') return { removed: false, installed: false };
  if (!existsSync(WG_ROOT_HELPER) && !existsSync(LEGACY_WG_ROOT_HELPER) && !existsSync(WG_SUDOERS_FILE)) {
    return { removed: false, installed: false };
  }
  const script = buildWgRootHelperRemovalScript();
  await execFn('/usr/bin/osascript', ['-e', `do shell script ${JSON.stringify(script)} with administrator privileges`], {
    timeout: 60000,
  });
  return { removed: true, installed: hasPasswordlessWgRoot() };
}

export function buildWgRootHelperScript() {
  return [
    '#!/bin/sh',
    `# ${WG_ROOT_HELPER_VERSION}`,
    'set -eu',
    'umask 077',
    // Root-owned PATH only: never execute user-writable Homebrew binaries without hash verification
    `export PATH="${WG_ROOT_BIN_DIR}:/usr/bin:/bin:/usr/sbin:/sbin"`,
    'VERB="${1:-}"',
    'CONF="${2:-}"',
    'if [ "$VERB" != "up" ] && [ "$VERB" != "down" ]; then exit 2; fi',
    'if [ -z "$CONF" ] || [ -L "$CONF" ] || [ ! -f "$CONF" ]; then echo "Invalid config file" >&2; exit 3; fi',
    'BASE="$(/usr/bin/basename -- "$CONF")"',
    'if ! printf \'%s\' "$BASE" | /usr/bin/grep -Eq \'^[a-zA-Z0-9_-]{1,15}\\.conf$\'; then echo "Invalid config filename" >&2; exit 3; fi',
    'if [ -L /var/run/sidekick-wg ]; then echo "Invalid run dir" >&2; exit 3; fi',
    '/bin/mkdir -p -m 0700 /var/run/sidekick-wg',
    '/usr/sbin/chown root:wheel /var/run/sidekick-wg',
    '/bin/chmod 0700 /var/run/sidekick-wg',
    'SAFE_DIR="$(/usr/bin/mktemp -d /var/run/sidekick-wg/run.XXXXXX)"',
    'trap \'/bin/rm -rf "$SAFE_DIR"\' EXIT HUP INT TERM',
    'SAFE_CONF="$SAFE_DIR/$BASE"',
    '/usr/bin/head -c 65537 "$CONF" > "$SAFE_CONF"',
    '/bin/chmod 0600 "$SAFE_CONF"',
    'SIZE="$(/usr/bin/wc -c < "$SAFE_CONF" | /usr/bin/tr -d \'[:space:]\')"',
    'if [ -z "$SIZE" ] || [ "$SIZE" -le 0 ] || [ "$SIZE" -gt 65536 ]; then echo "Config size out of bounds" >&2; exit 3; fi',
    '/usr/bin/awk \'{ sub(/\\r$/, ""); line=$0; sub(/^[[:space:]]+/, "", line); if (line == "" || substr(line, 1, 1) == "#") next; sub(/#.*$/, "", line); sub(/[[:space:]]+$/, "", line); low=tolower(line); if (low == "[interface]" || low == "[peer]") next; if (low ~ /^(preup|postup|predown|postdown|saveconfig)[[:space:]]*=/) exit 10; if (low !~ /^(privatekey|address|listenport|dns|mtu|table|fwmark|publickey|presharedkey|allowedips|endpoint|persistentkeepalive)[[:space:]]*=[[:space:]]*[]a-z0-9._:\\/,+=[ -]+$/) exit 11; }\' "$SAFE_CONF" || { echo "Rejected unsafe WireGuard directive" >&2; exit 4; }',
    `WGQ_BIN="${WG_ROOT_BIN_DIR}/wg-quick"`,
    `if [ ! -x "$WGQ_BIN" ] || [ -L "$WGQ_BIN" ] || [ ! -f "${WG_ROOT_HASHES}" ]; then echo "wireguard-tools not pinned; re-authorize in Sidekick" >&2; exit 5; fi`,
    `if ! /usr/bin/shasum -a 256 -c "${WG_ROOT_HASHES}" >/dev/null 2>&1; then echo "Pinned WireGuard binary checksum mismatch; re-authorize in Sidekick" >&2; exit 5; fi`,
    `BASH_BIN="$(/usr/bin/awk 'NR==1 { print $2 }' "${WG_ROOT_HASHES}")"`,
    'if [ -z "$BASH_BIN" ] || [ ! -x "$BASH_BIN" ]; then echo "bash 4+ not found" >&2; exit 5; fi',
    '/usr/bin/env "BASH_FUNC_launchctl%%=() { return 1; }" "$BASH_BIN" "$WGQ_BIN" "$VERB" "$SAFE_CONF" </dev/null',
    '/bin/chmod 755 /var/run/wireguard 2>/dev/null || true',
    '/bin/chmod 644 /var/run/wireguard/*.name 2>/dev/null || true',
  ].join('\n');
}

export function buildStandaloneWgSetupAndRunScript(wgVerb, confPath) {
  const escConf = shQuote(confPath);
  const escVerb = wgVerb === 'down' ? 'down' : 'up';
  const helperScript = buildWgRootHelperScript();
  return [
    'set -e',
    `export PATH="${MACOS_STANDARD_PATH}"`,
    `/bin/mkdir -p -m 0755 ${WG_ROOT_HELPER_DIR} ${WG_ROOT_BIN_DIR} /etc/sudoers.d`,
    `/usr/sbin/chown root:wheel ${WG_ROOT_HELPER_DIR} ${WG_ROOT_BIN_DIR}`,
    `/bin/chmod 0755 ${WG_ROOT_HELPER_DIR} ${WG_ROOT_BIN_DIR}`,
    // Pin root-owned copies of wg-quick, wg, and wireguard-go so user-writable Homebrew bins cannot escalate
    'SRC_WGQ=""; for w in /opt/homebrew/bin/wg-quick /usr/local/bin/wg-quick; do if [ -x "$w" ]; then SRC_WGQ="$w"; break; fi; done',
    'SRC_WG=""; for w in /opt/homebrew/bin/wg /usr/local/bin/wg; do if [ -x "$w" ]; then SRC_WG="$w"; break; fi; done',
    'SRC_WGGO=""; for w in /opt/homebrew/bin/wireguard-go /usr/local/bin/wireguard-go; do if [ -x "$w" ]; then SRC_WGGO="$w"; break; fi; done',
    'SRC_BASH=""; for b in /opt/homebrew/bin/bash /usr/local/bin/bash; do if [ -x "$b" ]; then SRC_BASH="$b"; break; fi; done',
    'if [ -z "$SRC_WGQ" ] || [ -z "$SRC_WG" ] || [ -z "$SRC_BASH" ]; then echo "wireguard-tools not found" >&2; exit 5; fi',
    `for item in "wg-quick:$SRC_WGQ" "wg:$SRC_WG"; do NAME="\${item%%:*}"; SRC="\${item#*:}"; /bin/rm -f "${WG_ROOT_BIN_DIR}/$NAME.tmp"; /bin/cp -L "$SRC" "${WG_ROOT_BIN_DIR}/$NAME.tmp"; /usr/sbin/chown root:wheel "${WG_ROOT_BIN_DIR}/$NAME.tmp"; /bin/chmod 0755 "${WG_ROOT_BIN_DIR}/$NAME.tmp"; /bin/mv -f "${WG_ROOT_BIN_DIR}/$NAME.tmp" "${WG_ROOT_BIN_DIR}/$NAME"; done`,
    `if [ -n "$SRC_WGGO" ]; then /bin/rm -f "${WG_ROOT_BIN_DIR}/wireguard-go.tmp"; /bin/cp -L "$SRC_WGGO" "${WG_ROOT_BIN_DIR}/wireguard-go.tmp"; /usr/sbin/chown root:wheel "${WG_ROOT_BIN_DIR}/wireguard-go.tmp"; /bin/chmod 0755 "${WG_ROOT_BIN_DIR}/wireguard-go.tmp"; /bin/mv -f "${WG_ROOT_BIN_DIR}/wireguard-go.tmp" "${WG_ROOT_BIN_DIR}/wireguard-go"; fi`,
    // Pin SHA-256 of bash and any non-system dylibs it links (first line is bash itself)
    `/bin/rm -f ${WG_ROOT_HASHES}.tmp`,
    `REAL_BASH="$(/bin/realpath "$SRC_BASH" 2>/dev/null || printf '%s' "$SRC_BASH")"`,
    `/usr/bin/shasum -a 256 "$REAL_BASH" > ${WG_ROOT_HASHES}.tmp`,
    `for dylib in $(/usr/bin/otool -L "$REAL_BASH" 2>/dev/null | /usr/bin/awk 'NR>1 { print $1 }' | /usr/bin/grep -E '^/(opt/homebrew|usr/local)/'); do if [ -f "$dylib" ]; then /usr/bin/shasum -a 256 "$dylib" >> ${WG_ROOT_HASHES}.tmp; fi; done`,
    `/usr/sbin/chown root:wheel ${WG_ROOT_HASHES}.tmp`,
    `/bin/chmod 0644 ${WG_ROOT_HASHES}.tmp`,
    `/bin/mv -f ${WG_ROOT_HASHES}.tmp ${WG_ROOT_HASHES}`,
    `/bin/rm -f ${WG_ROOT_HELPER}.tmp ${LEGACY_WG_ROOT_HELPER} ${LEGACY_WG_ROOT_HELPER}.tmp`,
    `/bin/cat <<'SIDEKICK_WG_HELPER_EOF' > ${WG_ROOT_HELPER}.tmp\n${helperScript}\nSIDEKICK_WG_HELPER_EOF`,
    `/usr/sbin/chown root:wheel ${WG_ROOT_HELPER}.tmp`,
    `/bin/chmod 0755 ${WG_ROOT_HELPER}.tmp`,
    `/bin/mv -f ${WG_ROOT_HELPER}.tmp ${WG_ROOT_HELPER}`,
    `/bin/rm -f ${WG_SUDOERS_FILE}.tmp`,
    `/usr/bin/printf '%s\\n' '%admin ALL=(root) NOPASSWD: ${WG_ROOT_HELPER}' > ${WG_SUDOERS_FILE}.tmp`,
    `/usr/sbin/chown root:wheel ${WG_SUDOERS_FILE}.tmp`,
    `/bin/chmod 0440 ${WG_SUDOERS_FILE}.tmp`,
    `/usr/sbin/visudo -cf ${WG_SUDOERS_FILE}.tmp >/dev/null`,
    `/bin/mv -f ${WG_SUDOERS_FILE}.tmp ${WG_SUDOERS_FILE}`,
    `${WG_ROOT_HELPER} '${escVerb}' ${escConf}`,
  ].join('\n');
}

export function wgQuickConfigStem(name) {
  const raw = String(name || '');
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!clean) return 'wg0';
  if (clean.length <= 15) return clean;
  // Deterministic 16-bit FNV-1a suffix so >15-char names with shared prefixes never collide
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const suffix = ((h ^ (h >>> 16)) & 0xffff).toString(16).padStart(4, '0');
  return `${clean.slice(0, 10)}_${suffix}`;
}

export function isWgQuickTunnelActive(name, wgRunDir = '/var/run/wireguard') {
  const stem = wgQuickConfigStem(name);
  const nameFile = join(wgRunDir, `${stem}.name`);
  if (!existsSync(nameFile)) return false;
  try {
    const iface = readFileSync(nameFile, 'utf-8').trim();
    if (!iface) return false;
    const sockFile = join(wgRunDir, `${iface}.sock`);
    return existsSync(sockFile);
  } catch {
    return false;
  }
}

// ---- Standalone Native macOS Menu Bar Helper (sidekick-vpn-menubar) ----
function menuBarPrefPath(dataDir = activeVpnDataDir) {
  return join(dataDir, 'wireguard', 'menubar.json');
}

function menuBarPidPath(dataDir = activeVpnDataDir) {
  return join(dataDir, 'wireguard', 'menubar.pid');
}

function readMenuBarPref(dataDir = activeVpnDataDir) {
  try {
    const fp = menuBarPrefPath(dataDir);
    if (!existsSync(fp)) return { visible: false };
    const parsed = JSON.parse(readFileSync(fp, 'utf-8'));
    return { visible: Boolean(parsed?.visible) };
  } catch {
    return { visible: false };
  }
}

/** True only if `pid` is alive AND is our menu bar binary (guards against PID reuse after a reboot/crash). */
export function isMenuBarHelperPid(pid, { binPath = MENUBAR_BIN, psFn } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmd = psFn
      ? psFn(pid)
      : execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf-8', timeout: 2000 });
    const line = String(cmd || '').trim();
    return line === binPath || line.startsWith(`${binPath} `);
  } catch {
    return false;
  }
}

function readMenuBarPid(dataDir) {
  try {
    const pidFile = menuBarPidPath(dataDir);
    if (!existsSync(pidFile)) return null;
    const pid = Number(readFileSync(pidFile, 'utf-8').trim());
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

function isMenuBarHelperRunning(dataDir = activeVpnDataDir) {
  if (process.platform !== 'darwin') return false;
  return isMenuBarHelperPid(readMenuBarPid(dataDir));
}

async function ensureMenuBarBinary() {
  const hasBin = existsSync(MENUBAR_BIN);
  const hasSrc = existsSync(MENUBAR_SWIFT_SRC);
  let needsBuild = !hasBin;
  if (hasBin && hasSrc && existsSync('/usr/bin/swiftc')) {
    try {
      needsBuild = statSync(MENUBAR_SWIFT_SRC).mtimeMs > statSync(MENUBAR_BIN).mtimeMs;
    } catch {
      needsBuild = false;
    }
  }
  if (!needsBuild && hasBin) {
    try {
      chmodSync(MENUBAR_BIN, 0o755);
    } catch {
      // Ignore chmod error
    }
    return { binPath: MENUBAR_BIN, rebuilt: false };
  }
  if (!hasSrc || !existsSync('/usr/bin/swiftc')) {
    throw new Error('Sidekick macOS Menu Bar helper binary is missing and /usr/bin/swiftc is not available.');
  }
  mkdirSync(dirname(MENUBAR_BIN), { recursive: true });
  await execFileAsync('/usr/bin/swiftc', ['-O', MENUBAR_SWIFT_SRC, '-o', MENUBAR_BIN], {
    timeout: 45000,
  });
  chmodSync(MENUBAR_BIN, 0o755);
  return { binPath: MENUBAR_BIN, rebuilt: true };
}

async function startMenuBarHelper(dataDir = activeVpnDataDir) {
  if (process.platform !== 'darwin') return false;
  const { binPath, rebuilt } = await ensureMenuBarBinary();
  if (rebuilt) {
    await stopMenuBarHelper(dataDir);
  } else if (isMenuBarHelperRunning(dataDir)) {
    return true;
  }
  mkdirSync(join(dataDir, 'wireguard'), { recursive: true });
  const child = spawn(
    binPath,
    [
      '--data-dir',
      dataDir,
      '--plugin-root',
      PROJECT_ROOT,
      '--node-bin',
      process.execPath,
      '--parent-pid',
      String(process.pid),
    ],
    {
      detached: true,
      stdio: 'ignore',
    },
  );
  child.unref();
  if (child.pid) {
    try {
      writeFileSync(menuBarPidPath(dataDir), `${child.pid}\n`, { mode: 0o600 });
    } catch {
      // Non-fatal
    }
  }
  return true;
}

export function stopMenuBarHelperSync(dataDir = activeVpnDataDir) {
  if (process.platform !== 'darwin') return;
  try {
    const pid = readMenuBarPid(dataDir);
    if (isMenuBarHelperPid(pid)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already exited
      }
    }
    rmSync(menuBarPidPath(dataDir), { force: true });
  } catch {
    // Ignore
  }
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function stopMenuBarHelper(dataDir = activeVpnDataDir) {
  if (process.platform !== 'darwin') return;
  stopMenuBarHelperSync(dataDir);
  // Orphans (e.g. after a crash lost the pid file): only this user's processes started from this exact binary
  try {
    await execFileAsync(
      '/usr/bin/pkill',
      ['-U', String(process.getuid?.() ?? ''), '-f', `^${escapeRegExp(MENUBAR_BIN)}( |$)`],
      { timeout: 2000 },
    );
  } catch {
    // Not running
  }
}

export async function getMenuBarVpnStatus(dataDir = activeVpnDataDir, { autoStart = false } = {}) {
  if (process.platform !== 'darwin') return { supported: false, visible: false };
  const pref = readMenuBarPref(dataDir);
  let running = isMenuBarHelperRunning(dataDir);
  if (pref.visible && !running && autoStart) {
    try {
      await startMenuBarHelper(dataDir);
      running = true;
    } catch {
      running = false;
    }
  }
  // Defer spawning the Swift menu bar helper until VPN view is opened or a tunnel is active
  return { supported: true, visible: Boolean(pref.visible && (autoStart ? running : true)) };
}

export async function setMenuBarVpnVisible(visible, dataDir = activeVpnDataDir) {
  if (process.platform !== 'darwin') {
    throw new Error('macOS Menu Bar VPN toggle is only supported on macOS.');
  }
  const wantVisible = Boolean(visible);
  writeJsonAtomic(menuBarPrefPath(dataDir), { visible: wantVisible });
  if (wantVisible) {
    await startMenuBarHelper(dataDir);
  } else {
    await stopMenuBarHelper(dataDir);
  }
  return { supported: true, visible: wantVisible };
}

export async function openMacOsControlCenterSettings() {
  if (process.platform !== 'darwin') return { ok: false };
  try {
    await execFileAsync(
      '/usr/bin/open',
      ['x-apple.systempreferences:com.apple.Network-Settings.extension?VPN'],
      { timeout: 4000 },
    );
  } catch {
    await execFileAsync(
      '/usr/bin/open',
      ['x-apple.systempreferences:com.apple.ControlCenter-Settings.extension'],
      { timeout: 4000 },
    );
  }
  return { ok: true };
}

function sanitizeTunnelName(raw) {
  const clean = String(raw || '')
    .replace(/\.(conf|ovpn)$/i, '')
    .trim();
  if (!clean) throw new Error('VPN profile name is required.');
  if (clean.length > 64 || /[/\\\0\r\n]/.test(clean) || clean.startsWith('-')) {
    throw new Error('Invalid VPN profile name.');
  }
  return clean;
}

function shQuote(val) {
  return `'${String(val).replace(/'/g, "'\\''")}'`;
}

export function extractConfFilesFromZipBase64(zipBase64) {
  const buf = Buffer.from(String(zipBase64 || ''), 'base64');
  if (buf.length === 0 || buf.length > 2 * 1024 * 1024) {
    throw new Error('ZIP file is empty or exceeds 2 MB limit.');
  }
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-wgzip-'));
  try {
    const zipPath = join(dir, 'tunnels.zip');
    const outDir = join(dir, 'out');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(zipPath, buf, { mode: 0o600 });
    const unzipBin = existsSync('/usr/bin/unzip') ? '/usr/bin/unzip' : 'unzip';
    execFileSync(unzipBin, ['-qq', '-o', '-j', zipPath, '-d', outDir], { timeout: 6000 });
    const files = [];
    for (const name of readdirSync(outDir)) {
      const lower = name.toLowerCase();
      if ((!lower.endsWith('.conf') && !lower.endsWith('.ovpn')) || name.startsWith('._')) continue;
      const full = join(outDir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 128 * 1024) continue;
      const content = readFileSync(full, 'utf-8');
      const protocol = detectVpnConfigProtocol(content, name);
      files.push({
        name: name.replace(/\.(conf|ovpn)$/i, ''),
        content,
        protocol,
      });
    }
    if (!files.length) throw new Error('No .conf or .ovpn files found inside the ZIP archive.');
    return files;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- Sidekick-Owned Multi-Protocol VPN Store (Starts Empty, Never Auto-Populates System VPNs) ----
// Failures from background (non-blocking) toggles, so the next snapshot can report them instead of
// silently falling back to "Inactive". Keyed by tunnel id; expires after TOGGLE_ERROR_TTL_MS.
const TOGGLE_ERROR_TTL_MS = 5 * 60 * 1000;
const toggleErrors = new Map();

export function recordVpnToggleError(tunnelId, err) {
  if (!tunnelId) return;
  if (!err) {
    toggleErrors.delete(tunnelId);
    return;
  }
  const raw = String(err?.stderr || err?.message || err).trim();
  const message = raw.split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 400) || 'VPN command failed.';
  toggleErrors.set(tunnelId, { message, at: Date.now() });
}

export function getVpnToggleError(tunnelId, now = Date.now()) {
  const e = toggleErrors.get(tunnelId);
  if (!e) return null;
  if (now - e.at > TOGGLE_ERROR_TTL_MS) {
    toggleErrors.delete(tunnelId);
    return null;
  }
  return e.message;
}

export class TunnelStore {
  constructor(
    dataDir,
    {
      wgRunDir = '/var/run/wireguard',
      listSystemServices = listSystemScutilServices,
      wgAppInstalled = isWireGuardAppInstalled,
    } = {},
  ) {
    this.dataDir = dataDir;
    this.dir = join(dataDir, 'wireguard');
    this.filePath = join(this.dir, 'tunnels.json');
    this.wgRunDir = wgRunDir;
    this._listSystemServices = listSystemServices;
    this._wgAppInstalled = wgAppInstalled;
    this._lastToggleAt = 0;
    this._staleDnsCache = null;
    activeVpnDataDir = dataDir;
  }

  /** DNS servers Sidekick-managed WireGuard profiles write via wg-quick, including since-deleted profiles. */
  collectVpnDns(saved = this.loadSaved()) {
    const fromProfiles = saved.flatMap((t) => (Array.isArray(t.interface?.dns) ? t.interface.dns : []));
    return [...fromProfiles, ...readDnsBackup(this.dataDir).vpnDns];
  }

  /** True while any wireguard-go is running, including tunnels Sidekick did not start. */
  hasRunningWgQuickTunnel() {
    try {
      return readdirSync(this.wgRunDir).some((f) => f.endsWith('.sock'));
    } catch {
      return false;
    }
  }

  /** VPN DNS left on network services while no tunnel is up (see network_dns.mjs). Cached, macOS only. */
  async detectStaleDns(tunnels) {
    if (process.platform !== 'darwin') return [];
    if (Date.now() - this._lastToggleAt < STALE_DNS_SETTLE_MS) return [];
    if (tunnels.some((t) => t.state === 'connected' || t.state === 'connecting')) return [];
    if (this.hasRunningWgQuickTunnel()) return [];
    const vpnDns = this.collectVpnDns();
    if (vpnDns.length === 0) return [];
    const now = Date.now();
    if (this._staleDnsCache && now - this._staleDnsCache.at < STALE_DNS_TTL_MS) {
      return this._staleDnsCache.value;
    }
    const value = findStaleVpnDns(await readNetworkDns(), vpnDns);
    this._staleDnsCache = { at: now, value };
    return value;
  }

  /**
   * wg-quick records whatever DNS is set at `up` as the "original" and restores it on `down`, so DNS
   * left behind by an earlier unclean exit would be restored forever. Clean it first. Callers must not
   * let a failure or a cancelled password prompt block connecting.
   */
  async healStaleDnsBeforeUp({ execFn, runPrivileged, interfaces } = {}) {
    if (this.hasRunningWgQuickTunnel()) return null;
    const vpnDns = this.collectVpnDns();
    if (vpnDns.length === 0) return null;
    return repairVpnDns({ vpnDns, dataDir: this.dataDir, execFn, runPrivileged, interfaces });
  }

  /** Remember the pre-VPN DNS right before wg-quick up, so a failed `down` can be undone later. */
  async rememberDnsBeforeUp(target) {
    if (process.platform !== 'darwin') return;
    const dns = Array.isArray(target.interface?.dns) ? target.interface.dns : [];
    if (dns.length === 0) return; // no DNS line: wg-quick leaves system DNS alone
    recordVpnActivation(this.dataDir, await readNetworkDns(), dns);
  }

  /** Resets DNS left behind by a VPN (asks for the admin password). Refuses while any tunnel is up. */
  async repairNetwork({ execFn, runPrivileged } = {}) {
    if (process.platform !== 'darwin') {
      throw new Error('Network repair is only supported on macOS.');
    }
    const snap = await this.getSnapshot();
    const busy = snap.tunnels.some((t) => t.state === 'connected' || t.state === 'connecting');
    if (busy || this.hasRunningWgQuickTunnel()) {
      throw new Error('Disconnect the VPN first, then repair the network.');
    }
    const res = await repairVpnDns({
      vpnDns: this.collectVpnDns(),
      dataDir: this.dataDir,
      execFn,
      runPrivileged,
    });
    this._staleDnsCache = null;
    return res;
  }

  loadSaved() {
    try {
      if (!existsSync(this.filePath)) return [];
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf-8'));
      return Array.isArray(parsed?.tunnels) ? parsed.tunnels : [];
    } catch {
      return [];
    }
  }

  writeSaved(tunnels) {
    writeJsonAtomic(this.filePath, { tunnels });
  }

  async getSnapshot({ ensureMenuBar = false } = {}) {
    const saved = this.loadSaved();
    const systemServices = saved.length > 0 ? await this._listSystemServices() : [];
    const wgQuickBin = findWgQuickBin();
    const openVpnBin = findOpenVpnBin();
    const brewBin = findBrewBin();
    const wgAppInstalled = this._wgAppInstalled();
    const sysByName = new Map(systemServices.map((s) => [s.name, s]));

    const tunnels = [];
    for (const t of saved) {
      const protocol =
        t.protocol ||
        (t.hasConf
          ? 'wireguard'
          : detectSystemVpnProtocol('', t.scutilSubtype || '', '').protocol);
      const protocolLabel = t.protocolLabel || formatVpnProtocolLabel(protocol);
      const wgActive = protocol === 'wireguard' && isWgQuickTunnelActive(t.name, this.wgRunDir);
      const ovpnActive = protocol === 'openvpn' && isOpenVpnTunnelActive(t.id, this.dataDir);
      const linkedName = t.scutilService || (!t.hasConf && sysByName.has(t.name) ? t.name : null);
      const rawSysMatch = linkedName ? sysByName.get(linkedName) : null;
      // If a scutil service belongs to WireGuard.app and WireGuard.app has been uninstalled, ignore the broken scutil service
      const sysMatch =
        rawSysMatch && (!rawSysMatch.isWireGuard || wgAppInstalled) ? rawSysMatch : null;

      let status = 'Inactive';
      let state = 'disconnected';
      let lastStatusChange = '';
      let engine = protocol === 'openvpn' ? 'openvpn' : 'wg-quick';
      let activeScutilName = null;

      if (wgActive) {
        status = 'Active';
        state = 'connected';
        engine = 'wg-quick';
      } else if (ovpnActive) {
        status = 'Active';
        state = 'connected';
        engine = 'openvpn';
      } else if (t.hasConf && protocol === 'openvpn') {
        engine = openVpnBin ? 'openvpn' : 'unlinked_openvpn';
      } else if (t.hasConf) {
        if (sysMatch && (sysMatch.state === 'connected' || sysMatch.state === 'connecting')) {
          status = sysMatch.state === 'connected' ? 'Active' : 'Activating';
          state = sysMatch.state;
          engine = 'scutil';
          activeScutilName = sysMatch.name;
          if (state === 'connected') {
            const detail = await readScutilDetailedStatus(sysMatch.name);
            if (detail) lastStatusChange = detail.lastStatusChange;
          }
        } else {
          engine = wgQuickBin || brewBin ? 'wg-quick' : 'unlinked';
        }
      } else if (sysMatch) {
        status =
          sysMatch.state === 'connected'
            ? 'Active'
            : sysMatch.state === 'connecting'
              ? 'Activating'
              : 'Inactive';
        state = sysMatch.state;
        engine = 'scutil';
        activeScutilName = sysMatch.name;
        if (state === 'connected') {
          const detail = await readScutilDetailedStatus(sysMatch.name);
          if (detail) lastStatusChange = detail.lastStatusChange;
        }
      } else {
        engine = 'needs_conf';
      }

      let lastError = null;
      if (state === 'connected') {
        recordVpnToggleError(t.id, null);
      } else {
        lastError = getVpnToggleError(t.id);
        if (lastError && state === 'disconnected') status = 'Failed';
      }

      tunnels.push({
        ...t,
        protocol,
        protocolLabel,
        engine,
        linkedScutilName: activeScutilName,
        status,
        state,
        lastStatusChange,
        lastError,
      });
    }

    const primary =
      tunnels.find((t) => t.state === 'connected') ||
      tunnels.find((t) => t.state === 'connecting') ||
      tunnels[0] ||
      null;
    const anyActive = tunnels.some((t) => t.state === 'connected' || t.state === 'connecting');
    const staleDns = await this.detectStaleDns(tunnels).catch(() => []);
    const menuBar = await getMenuBarVpnStatus(this.dataDir, {
      autoStart: Boolean(ensureMenuBar || anyActive),
    });

    return {
      supported: process.platform === 'darwin',
      tunnels,
      primary,
      menuBar,
      wgQuickAvailable: Boolean(wgQuickBin || brewBin),
      openVpnAvailable: Boolean(openVpnBin),
      // Installed on first WireGuard activation: lets admin users run wg-quick via sudo without a password
      rootHelperInstalled: process.platform === 'darwin' && hasPasswordlessWgRoot(),
      rootHelperPaths: { helper: WG_ROOT_HELPER, sudoers: WG_SUDOERS_FILE },
      staleDns,
    };
  }

  newEmptyDraft(protocol = 'wireguard') {
    const cleanProto = String(protocol || 'wireguard').toLowerCase();
    if (cleanProto === 'openvpn') {
      return {
        name: '',
        protocol: 'openvpn',
        publicKey: '',
        confText: 'client\ndev tun\nproto udp\nremote vpn.example.com 1194\nresolv-retry infinite\nnobind\npersist-key\npersist-tun\n',
      };
    }
    const { privateKey, publicKey } = generateWireGuardKeyPair();
    return {
      name: '',
      protocol: 'wireguard',
      publicKey,
      confText: `[Interface]\nPrivateKey = ${privateKey}\n`,
    };
  }

  saveTunnel({
    id = null,
    name,
    confText,
    protocol = null,
    username = undefined,
    password = '',
    clearAuth = false,
  }) {
    const cleanName = sanitizeTunnelName(name);
    const resolvedProtocol =
      protocol === 'openvpn' || protocol === 'wireguard'
        ? protocol
        : detectVpnConfigProtocol(confText, name);
    const saved = this.loadSaved();
    let existingIdx = id ? saved.findIndex((t) => t.id === id) : -1;
    if (existingIdx < 0) {
      // If a scutil-only tunnel with the same name exists, upgrade it in-place to a standalone config tunnel
      const scutilOnlyIdx = saved.findIndex(
        (t) => !t.hasConf && t.name.toLowerCase() === cleanName.toLowerCase(),
      );
      if (scutilOnlyIdx >= 0) existingIdx = scutilOnlyIdx;
    }

    if (
      saved.some(
        (t, idx) => idx !== existingIdx && t.name.toLowerCase() === cleanName.toLowerCase(),
      )
    ) {
      throw new Error(`A VPN profile named "${cleanName}" already exists.`);
    }

    if (resolvedProtocol === 'wireguard') {
      const targetStem = wgQuickConfigStem(cleanName).toLowerCase();
      const stemConflict = saved.find(
        (t, idx) =>
          idx !== existingIdx &&
          (t.protocol || 'wireguard') === 'wireguard' &&
          t.hasConf &&
          wgQuickConfigStem(t.name).toLowerCase() === targetStem,
      );
      if (stemConflict) {
        throw new Error(
          `VPN profile name "${cleanName}" conflicts with WireGuard interface name of "${stemConflict.name}".`,
        );
      }
    }

    const prefix = resolvedProtocol === 'openvpn' ? 'ovpn' : 'wg';
    const tunnelId =
      existingIdx >= 0
        ? saved[existingIdx].id
        : `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    let record;
    if (resolvedProtocol === 'openvpn') {
      const parsed = parseOpenVpnConf(confText);
      setTunnelConfSecret(tunnelId, String(confText).replace(/\r\n/g, '\n').trim() + '\n');
      const prevAuth = existingIdx >= 0 && !clearAuth ? getTunnelAuthSecret(tunnelId) : null;
      const hasExplicitUser = username !== undefined && username !== null;
      const cleanUser = hasExplicitUser ? String(username).trim() : prevAuth?.username || '';
      const nextPass = clearAuth ? '' : password ? String(password) : prevAuth?.password || '';
      let hasAuth = false;
      if (
        clearAuth ||
        (!cleanUser && !nextPass) ||
        (existingIdx >= 0 && !parsed.needsUserPass && !cleanUser && !password)
      ) {
        deleteTunnelAuthSecret(tunnelId);
      } else if (cleanUser || nextPass) {
        setTunnelAuthSecret(tunnelId, { username: cleanUser, password: nextPass });
        hasAuth = true;
      }

      record = {
        id: tunnelId,
        name: cleanName,
        protocol: 'openvpn',
        protocolLabel: 'OpenVPN',
        hasConf: true,
        scutilService: null,
        openvpn: {
          ...parsed,
          hasAuth,
          username: hasAuth ? cleanUser : '',
        },
        interface: null,
        peers: [],
        updatedAt: new Date().toISOString(),
      };
    } else {
      const parsed = parseWireGuardConf(confText);
      setTunnelConfSecret(tunnelId, String(confText).replace(/\r\n/g, '\n').trim() + '\n');
      record = {
        id: tunnelId,
        name: cleanName,
        protocol: 'wireguard',
        protocolLabel: 'WireGuard',
        hasConf: true,
        scutilService: null,
        interface: parsed.interface,
        peers: parsed.peers,
        updatedAt: new Date().toISOString(),
      };
    }

    if (existingIdx >= 0) saved[existingIdx] = record;
    else saved.push(record);
    this.writeSaved(saved);
    return record;
  }

  async importFromSystem(serviceName) {
    const sys = await listSystemScutilServices();
    const match = sys.find((s) => s.name === serviceName);
    if (!match) throw new Error(`macOS VPN service "${serviceName}" not found.`);

    const saved = this.loadSaved();
    if (saved.some((t) => t.scutilService === match.name || t.name === match.name)) {
      throw new Error(`VPN "${match.name}" is already in Sidekick.`);
    }

    const record = {
      id: `sys_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      name: match.name,
      protocol: match.protocol || 'system',
      protocolLabel: match.protocolLabel || 'macOS VPN',
      hasConf: false,
      scutilService: match.name,
      scutilUuid: match.uuid,
      scutilSubtype: match.subtype,
      interface: { publicKey: '', addresses: [], dns: [], listenPort: null, mtu: null },
      peers: [],
      updatedAt: new Date().toISOString(),
    };
    saved.push(record);
    this.writeSaved(saved);
    return record;
  }

  importFiles(files, { overwrite = false } = {}) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error('Provide at least one .conf, .ovpn, or .zip file to import.');
    }
    const expanded = [];
    for (const f of files) {
      if (f.isZip || String(f.name || '').toLowerCase().endsWith('.zip')) {
        expanded.push(...extractConfFilesFromZipBase64(f.base64 || f.content || ''));
      } else {
        expanded.push({
          name: f.name || 'tunnel',
          content: f.content || '',
          protocol: f.protocol || detectVpnConfigProtocol(f.content || '', f.name || ''),
        });
      }
    }

    let imported = 0;
    let lastSaved = null;
    const errors = [];
    for (const item of expanded) {
      try {
        const cleanName = sanitizeTunnelName(item.name);
        const existing = this.loadSaved().find(
          (t) => t.name.toLowerCase() === cleanName.toLowerCase(),
        );
        if (existing && existing.hasConf && !overwrite) {
          throw new Error(`A VPN profile named "${cleanName}" already exists.`);
        }
        lastSaved = this.saveTunnel({
          id: existing ? existing.id : null,
          name: cleanName,
          protocol: item.protocol || detectVpnConfigProtocol(item.content, item.name),
          confText: item.content,
        });
        imported++;
      } catch (err) {
        errors.push(`${item.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (imported === 0 && errors.length > 0) {
      throw new Error(errors[0]);
    }
    return { imported, failed: errors.length, errors, lastSaved };
  }

  getTunnelConf(id) {
    const saved = this.loadSaved();
    const found = saved.find((t) => t.id === id);
    if (!found) throw new Error('VPN profile not found.');
    const confText = found.hasConf ? getTunnelConfSecret(found.id) || '' : '';
    const auth = found.protocol === 'openvpn' ? getTunnelAuthSecret(found.id) : null;
    return {
      id: found.id,
      name: found.name,
      protocol: found.protocol || (found.hasConf ? 'wireguard' : 'system'),
      protocolLabel: found.protocolLabel || formatVpnProtocolLabel(found.protocol || 'wireguard'),
      hasConf: found.hasConf,
      scutilService: found.scutilService || null,
      publicKey: found.interface?.publicKey || '',
      username: auth?.username || found.openvpn?.username || '',
      hasPassword: Boolean(auth?.password),
      confText,
    };
  }

  stopTunnelSyncBestEffort(found) {
    if (!found || process.platform !== 'darwin') return;
    try {
      if (found.protocol === 'openvpn' && isOpenVpnTunnelActive(found.id, this.dataDir)) {
        const pidFile = openVpnPidPath(found.id, this.dataDir);
        const pid = Number(readFileSync(pidFile, 'utf-8').trim());
        if (isOpenVpnPid(pid, pidFile)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch (err) {
            if (err?.code === 'EPERM') {
              const killCmd = `/bin/kill -TERM ${pid} || true; /bin/rm -f ${shQuote(pidFile)}`;
              execFileSync(
                '/usr/bin/osascript',
                ['-e', `do shell script ${JSON.stringify(killCmd)} with administrator privileges`],
                { timeout: 15000 },
              );
            }
          }
        }
      } else if (
        (found.protocol || 'wireguard') === 'wireguard' &&
        found.hasConf &&
        isWgQuickTunnelActive(found.name, this.wgRunDir) &&
        hasPasswordlessWgRoot()
      ) {
        const confText = getTunnelConfSecret(found.id);
        if (confText) {
          const tmpDir = mkdtempSync(join(tmpdir(), 'sidekick-wg-del-'));
          try {
            const confPath = join(tmpDir, `${wgQuickConfigStem(found.name)}.conf`);
            writeFileSync(confPath, confText, { mode: 0o600 });
            execFileSync('/usr/bin/sudo', ['-n', WG_ROOT_HELPER, 'down', confPath], {
              timeout: 15000,
            });
          } finally {
            rmSync(tmpDir, { recursive: true, force: true });
          }
        }
      }
      if (found.scutilService) {
        execFileSync(SCUTIL, ['--nc', 'stop', found.scutilService], { timeout: 4000 });
      }
    } catch {
      // Best-effort cleanup before deletion
    }
  }

  deleteTunnel(id) {
    const saved = this.loadSaved();
    const found = saved.find((t) => t.id === id);
    if (!found) throw new Error('VPN profile not found.');
    const next = saved.filter((t) => t.id !== id);
    this.stopTunnelSyncBestEffort(found);
    recordVpnToggleError(id, null);
    deleteTunnelConfSecret(id);
    deleteTunnelAuthSecret(id);
    try {
      rmSync(openVpnPidPath(id, this.dataDir), { force: true });
    } catch {
      // Ignore
    }
    this.writeSaved(next);
    return { deleted: id };
  }

  async controlTunnel({ id = '', mode = 'toggle', synchronous = false } = {}) {
    if (process.platform !== 'darwin') {
      throw new Error('VPN activation is currently only supported on macOS.');
    }
    const before = await this.getSnapshot();
    const target = id ? before.tunnels.find((t) => t.id === id) : before.primary;
    if (!target) {
      throw new Error('No VPN profile selected. Import or add a VPN profile first.');
    }

    const verb =
      mode === 'start'
        ? 'start'
        : mode === 'stop'
          ? 'stop'
          : target.state === 'disconnected'
            ? 'start'
            : 'stop';

    recordVpnToggleError(target.id, null);
    this._lastToggleAt = Date.now();
    this._staleDnsCache = null;

    // wg-quick "up" succeeds without a peer or address, which would show a bogus "connected" timer
    if (
      verb === 'start' &&
      target.hasConf &&
      target.protocol === 'wireguard' &&
      !target.linkedScutilName &&
      (!target.peers?.length || !target.interface?.addresses?.length)
    ) {
      throw new Error(
        `"${target.name}" has no [Peer] or Address in its configuration, so it cannot connect. Edit it and paste the full .conf first.`,
      );
    }

    if (verb === 'start') {
      getMenuBarVpnStatus(this.dataDir, { autoStart: true }).catch(() => {});
    }

    if (target.linkedScutilName && (!target.hasConf || target.engine === 'scutil')) {
      const nextState = verb === 'start' ? 'connecting' : 'disconnected';
      const nextStatus = verb === 'start' ? 'Activating' : 'Inactive';
      if (synchronous) {
        try {
          await execFileAsync(SCUTIL, ['--nc', verb, target.linkedScutilName], {
            timeout: 6000,
            maxBuffer: 128 * 1024,
          });
        } catch (err) {
          recordVpnToggleError(target.id, err);
          throw err;
        }
      } else {
        // Defer scutil --nc by 75ms so the MCP JSON-RPC HTTP fetch() response completes
        // BEFORE macOS brings utun up/down and resets Chromium's network socket pool (ERR_NETWORK_CHANGED -> Failed to fetch).
        const timer = setTimeout(() => {
          execFile(
            SCUTIL,
            ['--nc', verb, target.linkedScutilName],
            { timeout: 6000, maxBuffer: 128 * 1024 },
            (err, _stdout, stderr) => {
              if (err) {
                if (stderr && !err.stderr) err.stderr = stderr;
                recordVpnToggleError(target.id, err);
              }
            },
          );
        }, 75);
        timer.unref?.();
      }

      const optimisticTunnels = before.tunnels.map((t) =>
        t.id === target.id ? { ...t, state: nextState, status: nextStatus } : t,
      );
      const optimisticPrimary =
        optimisticTunnels.find((t) => t.state === 'connected') ||
        optimisticTunnels.find((t) => t.state === 'connecting') ||
        optimisticTunnels[0] ||
        null;

      return {
        ...before,
        tunnels: optimisticTunnels,
        primary: optimisticPrimary,
        action: verb,
        targetId: target.id,
        targetName: target.name,
        targetState: nextState,
      };
    }

    if (target.protocol === 'openvpn') {
      const openVpnBin = findOpenVpnBin();
      if (!openVpnBin) {
        throw new Error(
          'OpenVPN CLI is not installed. Run "brew install openvpn" or import an existing OpenVPN Connect / Tunnelblick profile from macOS VPN.',
        );
      }
      const pidFile = openVpnPidPath(target.id, this.dataDir);
      mkdirSync(dirname(pidFile), { recursive: true });

      if (verb === 'stop') {
        let pid = null;
        try {
          pid = Number(readFileSync(pidFile, 'utf-8').trim());
        } catch {
          // Ignore
        }
        if (isOpenVpnPid(pid, pidFile)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch (err) {
            if (err?.code === 'EPERM') {
              const killCmd = `/bin/kill -TERM ${pid} || true; /bin/rm -f ${shQuote(pidFile)}`;
              await execFileAsync(
                '/usr/bin/osascript',
                ['-e', `do shell script ${JSON.stringify(killCmd)} with administrator privileges`],
                { timeout: 30000 },
              );
            }
          }
        }
        rmSync(pidFile, { force: true });
        const afterStop = await this.getSnapshot();
        return {
          ...afterStop,
          action: 'stop',
          targetId: target.id,
          targetName: target.name,
          targetState: 'disconnected',
        };
      }

      const confText = getTunnelConfSecret(target.id);
      if (!confText) {
        throw new Error(`OpenVPN configuration for "${target.name}" was not found in Keychain.`);
      }
      // Re-validate stored OpenVPN config right before launching as root
      parseOpenVpnConf(confText);
      try {
        if (lstatSync(pidFile).isSymbolicLink()) rmSync(pidFile, { force: true });
      } catch {
        // pidFile does not exist yet
      }
      const tmpDir = mkdtempSync(join(tmpdir(), 'sidekick-ovpn-'));
      const confPath = join(tmpDir, 'profile.ovpn');
      const logPath = join(tmpDir, 'openvpn.log');
      writeFileSync(confPath, confText, { mode: 0o600 });
      const auth = getTunnelAuthSecret(target.id);
      let authArg = '';
      if (auth?.username || auth?.password) {
        const authPath = join(tmpDir, 'auth.txt');
        writeFileSync(authPath, `${auth.username}\n${auth.password}\n`, { mode: 0o600 });
        authArg = ` --auth-user-pass ${shQuote(authPath)}`;
      }
      // OpenVPN reads config/auth before daemonizing; group chmod fallback so openvpn errors still fail
      const startCmd = `${shQuote(openVpnBin)} --config ${shQuote(confPath)}${authArg} --writepid ${shQuote(pidFile)} --log ${shQuote(logPath)} --daemon && (/bin/chmod 644 ${shQuote(pidFile)} ${shQuote(logPath)} 2>/dev/null || true)`;
      try {
        await execFileAsync(
          '/usr/bin/osascript',
          ['-e', `do shell script ${JSON.stringify(startCmd)} with administrator privileges`],
          { timeout: 60000 },
        );
      } catch (err) {
        rmSync(tmpDir, { recursive: true, force: true });
        recordVpnToggleError(target.id, err);
        throw err;
      }
      const checkDaemonHealth = () => {
        if (!isOpenVpnTunnelActive(target.id, this.dataDir)) {
          let logTail = '';
          try {
            logTail = readFileSync(logPath, 'utf-8').trim();
          } catch {
            // Ignore
          }
          recordVpnToggleError(
            target.id,
            new Error(logTail || 'OpenVPN daemon exited before establishing a tunnel.'),
          );
          return false;
        }
        return true;
      };
      if (synchronous) {
        try {
          const deadline = Date.now() + 2500;
          while (Date.now() < deadline && !isOpenVpnTunnelActive(target.id, this.dataDir)) {
            await new Promise((r) => setTimeout(r, 250));
          }
          checkDaemonHealth();
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      } else {
        const healthTimer = setTimeout(() => {
          checkDaemonHealth();
          rmSync(tmpDir, { recursive: true, force: true });
        }, 2500);
        healthTimer.unref?.();
        checkDaemonHealth();
      }
      const afterStart = await this.getSnapshot();
      return {
        ...afterStart,
        action: 'start',
        targetId: target.id,
        targetName: target.name,
        targetState: afterStart.tunnels.find((t) => t.id === target.id)?.state || 'disconnected',
      };
    }

    if (!target.hasConf) {
      throw new Error(
        `VPN "${target.name}" does not have a local configuration stored in Sidekick. Click Edit or Import to attach a .conf / .ovpn file, or link an active macOS VPN service.`,
      );
    }

    await ensureWgQuickInstalled();

    const confText = getTunnelConfSecret(target.id);
    if (!confText) {
      throw new Error(`Configuration for "${target.name}" was not found in Keychain.`);
    }
    const tmpDir = mkdtempSync(join(tmpdir(), 'sidekick-wg-'));
    const safeFile = `${wgQuickConfigStem(target.name)}.conf`;
    const confPath = join(tmpDir, safeFile);
    writeFileSync(confPath, confText, { mode: 0o600 });
    const wgVerb = verb === 'start' ? 'up' : 'down';
    recordVpnToggleError(target.id, null);
    let warning;
    if (wgVerb === 'up') {
      await this.healStaleDnsBeforeUp().catch(() => {});
      await this.rememberDnsBeforeUp(target).catch((err) => {
        warning = `Could not record the current DNS, so it may not be restorable after disconnecting: ${err?.message || err}`;
      });
    }

    if (hasPasswordlessWgRoot()) {
      if (synchronous) {
        try {
          await execFileAsync('/usr/bin/sudo', ['-n', WG_ROOT_HELPER, wgVerb, confPath], {
            timeout: 20000,
          });
        } catch (err) {
          recordVpnToggleError(target.id, err);
          throw err;
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      } else {
        const nextState = verb === 'start' ? 'connecting' : 'disconnected';
        const nextStatus = verb === 'start' ? 'Activating' : 'Inactive';
        const timer = setTimeout(() => {
          execFile(
            '/usr/bin/sudo',
            ['-n', WG_ROOT_HELPER, wgVerb, confPath],
            { timeout: 20000 },
            (err, _stdout, stderr) => {
              rmSync(tmpDir, { recursive: true, force: true });
              if (err) {
                if (stderr && !err.stderr) err.stderr = stderr;
                recordVpnToggleError(target.id, err);
              }
            },
          );
        }, 75);
        timer.unref?.();

        const optimisticTunnels = before.tunnels.map((t) =>
          t.id === target.id ? { ...t, state: nextState, status: nextStatus } : t,
        );
        const optimisticPrimary =
          optimisticTunnels.find((t) => t.state === 'connected') ||
          optimisticTunnels.find((t) => t.state === 'connecting') ||
          optimisticTunnels[0] ||
          null;

        return {
          ...before,
          tunnels: optimisticTunnels,
          primary: optimisticPrimary,
          action: verb,
          targetId: target.id,
          targetName: target.name,
          targetState: nextState,
          warning,
        };
      }
    } else {
      try {
        const shellCmd = buildStandaloneWgSetupAndRunScript(wgVerb, confPath);
        const appleScript = `do shell script ${JSON.stringify(shellCmd)} with administrator privileges`;
        await execFileAsync('/usr/bin/osascript', ['-e', appleScript], { timeout: 60000 });
      } catch (err) {
        recordVpnToggleError(target.id, err);
        throw err;
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    const after = await this.getSnapshot();
    return {
      ...after,
      action: verb,
      targetId: target.id,
      targetName: target.name,
      targetState: verb === 'start' ? 'connected' : 'disconnected',
      warning,
    };
  }
}
