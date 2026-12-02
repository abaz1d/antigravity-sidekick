// Detects and repairs DNS servers that a VPN (wg-quick) left behind on macOS network services.
//
// wg-quick writes the profile's `DNS =` servers onto every network service and restores them on
// `down`. If the tunnel dies without a clean `down` (sleep, crash, reboot wipes /var/run), those
// servers stay and are unreachable without the tunnel, so the internet looks dead.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const NETWORKSETUP = '/usr/sbin/networksetup';
// Interfaces that only exist while a tunnel is up: never count them as "reachable without the VPN"
const TUNNEL_IFACE = /^(utun|ppp|ipsec|tun|tap|wg|gif|stf)/i;

function normalizeServer(raw) {
  const v = String(raw ?? '')
    .trim()
    .toLowerCase();
  return isIP(v.split('%')[0]) ? v : '';
}

function shQuote(val) {
  return `'${String(val).replace(/'/g, `'\\''`)}'`;
}

function ipv4ToInt(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inSubnet(ipInt, baseInt, maskInt) {
  return ((ipInt & maskInt) >>> 0) === ((baseInt & maskInt) >>> 0);
}

function isPrivateIPv4(ip) {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  const net = (base, bits) => inSubnet(n, ipv4ToInt(base), (~0 << (32 - bits)) >>> 0);
  return net('10.0.0.0', 8) || net('172.16.0.0', 12) || net('192.168.0.0', 16) || net('100.64.0.0', 10);
}

function isOnLink(ip, interfaces) {
  const n = ipv4ToInt(ip);
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    if (TUNNEL_IFACE.test(name)) continue;
    for (const a of addrs || []) {
      if (a.internal || (a.family !== 'IPv4' && a.family !== 4)) continue;
      const addr = ipv4ToInt(a.address);
      const mask = ipv4ToInt(a.netmask);
      if (addr === null || mask === null) continue;
      if (inSubnet(n, addr, mask)) return true;
    }
  }
  return false;
}

/** `networksetup -listallnetworkservices` → enabled service names (drops header and `*` disabled ones). */
export function parseNetworkServices(stdout) {
  return String(stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('*') && !/^An asterisk/i.test(l));
}

/** `networksetup -getdnsservers <service>` → manual DNS servers ([] for "There aren't any DNS Servers set"). */
export function parseDnsServers(stdout) {
  return String(stdout || '')
    .split('\n')
    .map(normalizeServer)
    .filter(Boolean);
}

/** Manual DNS servers per enabled network service. Never throws: a failed lookup counts as "no manual DNS". */
export async function readNetworkDns({ execFn = execFileAsync } = {}) {
  let services = [];
  try {
    const { stdout } = await execFn(NETWORKSETUP, ['-listallnetworkservices'], { timeout: 4000 });
    services = parseNetworkServices(stdout);
  } catch {
    return [];
  }
  return Promise.all(
    services.map(async (service) => {
      try {
        const { stdout } = await execFn(NETWORKSETUP, ['-getdnsservers', service], { timeout: 4000 });
        return { service, servers: parseDnsServers(stdout) };
      } catch {
        return { service, servers: [] };
      }
    }),
  );
}

/**
 * Services whose manual DNS consists only of servers that belong to a VPN profile, are private
 * addresses, and are not on any currently attached physical network. Those servers can only be
 * reached through the tunnel. Public resolvers (1.1.1.1, 8.8.8.8) and on-link DNS (your router)
 * are never reported, so a deliberate manual DNS is left alone.
 */
export function findStaleVpnDns(state, vpnDns, { interfaces = networkInterfaces() } = {}) {
  const vpn = new Set((vpnDns || []).map(normalizeServer).filter(Boolean));
  if (vpn.size === 0) return [];
  return (state || []).filter(
    (s) =>
      s.servers.length > 0 &&
      s.servers.every((x) => vpn.has(x) && isPrivateIPv4(x) && !isOnLink(x, interfaces)),
  );
}

// ---- Backup of the DNS that was in place before a tunnel started ----

function backupPath(dataDir) {
  return join(dataDir, 'wireguard', 'dns-backup.json');
}

/** `{ services: { [service]: string[] }, vpnDns: string[] }`; empty shape when missing or unreadable. */
export function readDnsBackup(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(backupPath(dataDir), 'utf-8'));
    return {
      services: parsed && typeof parsed.services === 'object' && parsed.services ? parsed.services : {},
      vpnDns: Array.isArray(parsed?.vpnDns) ? parsed.vpnDns.map(normalizeServer).filter(Boolean) : [],
    };
  } catch {
    return { services: {}, vpnDns: [] };
  }
}

/**
 * Call right before `wg-quick up` for a profile that has DNS servers. Remembers those servers
 * (so a later deleted or edited profile is still recognised) and snapshots the current DNS, unless
 * the current DNS already looks VPN-owned, which would pin the leftover as the "original".
 */
export function recordVpnActivation(dataDir, state, tunnelDns, { interfaces } = {}) {
  const existing = readDnsBackup(dataDir);
  const vpnDns = [...new Set([...existing.vpnDns, ...tunnelDns.map(normalizeServer).filter(Boolean)])];
  const clean = findStaleVpnDns(state, vpnDns, { interfaces }).length === 0;
  const services = clean
    ? Object.fromEntries((state || []).map((s) => [s.service, s.servers]))
    : existing.services;
  const file = backupPath(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), services, vpnDns }, null, 2), {
    mode: 0o600,
  });
  renameSync(tmp, file);
  return { services, vpnDns, snapshotted: clean };
}

// ---- Repair ----

/** Shell script (run as root) that resets DNS on the given plan, `servers: []` meaning automatic (DHCP). */
export function buildRepairScript(plan) {
  const lines = ['rc=0'];
  for (const { service, servers } of plan) {
    if (!service || /[\u0000-\u001f]/.test(service)) throw new Error('Invalid network service name.');
    const clean = (servers || []).map(normalizeServer);
    if (clean.some((s) => !s)) throw new Error('Invalid DNS server address.');
    const target = clean.length ? clean.map(shQuote).join(' ') : 'Empty';
    lines.push(`${NETWORKSETUP} -setdnsservers ${shQuote(service)} ${target} || rc=1`);
  }
  lines.push('/usr/bin/dscacheutil -flushcache || true', '/usr/bin/killall -HUP mDNSResponder || true', 'exit $rc');
  return lines.join('\n');
}

async function runWithAdminPrompt(script) {
  await execFileAsync(
    '/usr/bin/osascript',
    ['-e', `do shell script ${JSON.stringify(script)} with administrator privileges`],
    { timeout: 60000 },
  );
}

/**
 * Resets stale VPN DNS: restores the pre-VPN servers from the backup when there is a usable one,
 * otherwise switches the service back to automatic DNS. Asks for the admin password (macOS dialog).
 * Throws if anything is still stale afterwards.
 */
export async function repairVpnDns({
  vpnDns,
  dataDir,
  interfaces,
  execFn = execFileAsync,
  runPrivileged = runWithAdminPrompt,
} = {}) {
  const state = await readNetworkDns({ execFn });
  const stale = findStaleVpnDns(state, vpnDns, { interfaces });
  if (stale.length === 0) return { repaired: [], remaining: [] };

  const backup = readDnsBackup(dataDir);
  const vpn = new Set((vpnDns || []).map(normalizeServer).filter(Boolean));
  const plan = stale.map(({ service }) => {
    const orig = backup.services[service];
    const usable =
      Array.isArray(orig) &&
      orig.length > 0 &&
      orig.every((x) => {
        const n = normalizeServer(x);
        return n && !vpn.has(n);
      });
    return { service, servers: usable ? orig.map(normalizeServer) : [] };
  });

  await runPrivileged(buildRepairScript(plan));

  const remaining = findStaleVpnDns(await readNetworkDns({ execFn }), vpnDns, { interfaces });
  if (remaining.length > 0) {
    throw new Error(`Could not reset DNS on: ${remaining.map((r) => r.service).join(', ')}`);
  }
  return { repaired: plan.map((p) => ({ service: p.service, restoredTo: p.servers })), remaining: [] };
}
