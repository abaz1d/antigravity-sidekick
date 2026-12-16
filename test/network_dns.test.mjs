import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildRepairScript,
  findStaleVpnDns,
  parseDnsServers,
  parseNetworkServices,
  readDnsBackup,
  readNetworkDns,
  recordVpnActivation,
  repairVpnDns,
} from '../src/network_dns.mjs';
import { TunnelStore } from '../src/vpn.mjs';
import { createVpnController } from '../src/ui/vpn_view.mjs';

// The LAN from the bug report: Wi-Fi on 192.168.18.x while DNS was left at the VPN's 192.168.1.1
const LAN = {
  lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
  en0: [{ address: '192.168.18.126', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
};
const STALE = [
  { service: 'Wi-Fi', servers: ['192.168.1.1'] },
  { service: 'iPhone USB', servers: ['192.168.1.1'] },
  { service: 'Thunderbolt Bridge', servers: ['192.168.1.1'] },
];

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-dns-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Fake networksetup: `dns` maps service -> servers. */
function fakeNetworksetup(dns) {
  return async (_cmd, args) => {
    if (args[0] === '-listallnetworkservices') {
      return { stdout: `An asterisk (*) denotes that a network service is disabled.\n${[...dns.keys()].join('\n')}\n` };
    }
    if (args[0] === '-getdnsservers') {
      if (!dns.has(args[1])) throw new Error(`unknown service ${args[1]}`);
      const servers = dns.get(args[1]);
      return {
        stdout: servers.length ? `${servers.join('\n')}\n` : `There aren't any DNS Servers set on ${args[1]}.\n`,
      };
    }
    throw new Error(`unexpected networksetup ${args.join(' ')}`);
  };
}

/** Fake admin runner that applies the `-setdnsservers` lines of the generated script to `dns`. */
function fakeAdminRunner(dns, calls = []) {
  return async (script) => {
    calls.push(script);
    for (const m of script.matchAll(/-setdnsservers ('(?:[^']|'\\'')*') (.+?) \|\| rc=1/g)) {
      const service = m[1].slice(1, -1).replace(/'\\''/g, "'");
      dns.set(service, m[2] === 'Empty' ? [] : [...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1]));
    }
  };
}

test('networksetup output parsers skip the header, disabled services, and the "no DNS" message', () => {
  assert.deepEqual(
    parseNetworkServices(
      'An asterisk (*) denotes that a network service is disabled.\nThunderbolt Bridge\nWi-Fi\n*Old Dongle\nVPN Naga\n',
    ),
    ['Thunderbolt Bridge', 'Wi-Fi', 'VPN Naga'],
  );
  assert.deepEqual(parseDnsServers("There aren't any DNS Servers set on Wi-Fi.\n"), []);
  assert.deepEqual(parseDnsServers('192.168.1.1\n1.1.1.1\nnot-an-ip\n'), ['192.168.1.1', '1.1.1.1']);
});

test('findStaleVpnDns flags VPN-only private DNS that is unreachable on the attached network', () => {
  assert.deepEqual(
    findStaleVpnDns(STALE, ['192.168.1.1'], { interfaces: LAN }).map((s) => s.service),
    ['Wi-Fi', 'iPhone USB', 'Thunderbolt Bridge'],
  );
});

test('findStaleVpnDns leaves deliberate manual DNS alone', () => {
  const vpn = ['192.168.1.1', '1.1.1.1', '192.168.18.1', 'fd00::1'];
  const flagged = (servers) => findStaleVpnDns([{ service: 'Wi-Fi', servers }], vpn, { interfaces: LAN });
  assert.equal(flagged(['1.1.1.1']).length, 0, 'public resolver still works without the tunnel');
  assert.equal(flagged(['192.168.18.1']).length, 0, 'on-link router DNS is reachable');
  assert.equal(flagged(['192.168.1.1', '9.9.9.9']).length, 0, 'mixed with a non-VPN server');
  assert.equal(flagged(['fd00::1']).length, 0, 'IPv6 is never auto-flagged');
  assert.equal(flagged([]).length, 0, 'automatic DNS');
  assert.equal(findStaleVpnDns(STALE, [], { interfaces: LAN }).length, 0, 'no VPN DNS known');
  assert.equal(findStaleVpnDns(STALE, ['10.9.9.9'], { interfaces: LAN }).length, 0, 'DNS not from any VPN profile');
});

test('findStaleVpnDns does not treat a tunnel interface as proof the DNS is reachable', () => {
  const withTunnelUp = {
    ...LAN,
    utun4: [{ address: '192.168.1.2', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  };
  assert.equal(findStaleVpnDns(STALE, ['192.168.1.1'], { interfaces: withTunnelUp }).length, 3);
});

test('readNetworkDns reads every enabled service and treats a failed lookup as no manual DNS', async () => {
  const dns = new Map([
    ['Wi-Fi', ['192.168.1.1']],
    ['VPN Naga', []],
  ]);
  const exec = fakeNetworksetup(dns);
  const flaky = async (cmd, args) => {
    if (args[1] === 'VPN Naga') throw new Error('boom');
    return exec(cmd, args);
  };
  assert.deepEqual(await readNetworkDns({ execFn: flaky }), [
    { service: 'Wi-Fi', servers: ['192.168.1.1'] },
    { service: 'VPN Naga', servers: [] },
  ]);
  assert.deepEqual(
    await readNetworkDns({
      execFn: async () => {
        throw new Error('no networksetup');
      },
    }),
    [],
  );
});

test('recordVpnActivation snapshots clean DNS privately and never pins leftover VPN DNS as the original', (t) => {
  const dir = tmp(t);
  const clean = [{ service: 'Wi-Fi', servers: ['9.9.9.9'] }];

  const first = recordVpnActivation(dir, clean, ['192.168.1.1'], { interfaces: LAN });
  assert.equal(first.snapshotted, true);
  assert.deepEqual(readDnsBackup(dir), { services: { 'Wi-Fi': ['9.9.9.9'] }, vpnDns: ['192.168.1.1'] });
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, 'wireguard', 'dns-backup.json')).mode & 0o777, 0o600);
  }

  const second = recordVpnActivation(dir, STALE, ['10.8.0.1'], { interfaces: LAN });
  assert.equal(second.snapshotted, false, 'current DNS is the leftover, keep the earlier snapshot');
  assert.deepEqual(readDnsBackup(dir), {
    services: { 'Wi-Fi': ['9.9.9.9'] },
    vpnDns: ['192.168.1.1', '10.8.0.1'],
  });
});

test('buildRepairScript quotes service names and resets to automatic DNS with Empty', () => {
  const script = buildRepairScript([
    { service: "Bob's Wi-Fi", servers: [] },
    { service: 'Ethernet', servers: ['9.9.9.9', '1.1.1.1'] },
  ]);
  assert.match(script, /-setdnsservers 'Bob'\\''s Wi-Fi' Empty \|\| rc=1/);
  assert.match(script, /-setdnsservers 'Ethernet' '9\.9\.9\.9' '1\.1\.1\.1' \|\| rc=1/);
  assert.match(script, /exit \$rc$/);
  assert.throws(() => buildRepairScript([{ service: 'Wi-Fi', servers: ['1.1.1.1; rm -rf /'] }]), /Invalid DNS/);
  assert.throws(() => buildRepairScript([{ service: 'Wi-Fi\nrm -rf /', servers: [] }]), /Invalid network service/);
});

test('repairVpnDns fixes the reported case: restores backed-up DNS where known, automatic elsewhere', async (t) => {
  const dir = tmp(t);
  recordVpnActivation(dir, [{ service: 'Wi-Fi', servers: ['9.9.9.9'] }], ['192.168.1.1'], { interfaces: LAN });
  const dns = new Map(STALE.map((s) => [s.service, [...s.servers]]));
  const calls = [];

  const res = await repairVpnDns({
    vpnDns: ['192.168.1.1'],
    dataDir: dir,
    interfaces: LAN,
    execFn: fakeNetworksetup(dns),
    runPrivileged: fakeAdminRunner(dns, calls),
  });

  assert.equal(calls.length, 1, 'one admin prompt for all services');
  assert.deepEqual(dns.get('Wi-Fi'), ['9.9.9.9']);
  assert.deepEqual(dns.get('iPhone USB'), []);
  assert.deepEqual(dns.get('Thunderbolt Bridge'), []);
  assert.deepEqual(res.repaired, [
    { service: 'Wi-Fi', restoredTo: ['9.9.9.9'] },
    { service: 'iPhone USB', restoredTo: [] },
    { service: 'Thunderbolt Bridge', restoredTo: [] },
  ]);
});

test('repairVpnDns does nothing (no admin prompt) when DNS is clean, and fails loudly when the reset did not stick', async (t) => {
  const dir = tmp(t);
  const clean = new Map([['Wi-Fi', []]]);
  const noPrompt = async () => assert.fail('must not ask for the admin password');
  assert.deepEqual(
    await repairVpnDns({
      vpnDns: ['192.168.1.1'],
      dataDir: dir,
      interfaces: LAN,
      execFn: fakeNetworksetup(clean),
      runPrivileged: noPrompt,
    }),
    { repaired: [], remaining: [] },
  );

  const stuck = new Map([['Wi-Fi', ['192.168.1.1']]]);
  await assert.rejects(
    repairVpnDns({
      vpnDns: ['192.168.1.1'],
      dataDir: dir,
      interfaces: LAN,
      execFn: fakeNetworksetup(stuck),
      runPrivileged: async () => {},
    }),
    /Could not reset DNS on: Wi-Fi/,
  );
});

test('TunnelStore gathers VPN DNS from saved profiles and the activation record, and repair is macOS-only', async (t) => {
  const dir = tmp(t);
  const store = new TunnelStore(dir);
  assert.deepEqual(store.collectVpnDns([{ interface: { dns: ['10.0.0.1'] } }, { name: 'macOS-only' }]), ['10.0.0.1']);

  recordVpnActivation(dir, [], ['192.168.1.1'], { interfaces: LAN });
  assert.deepEqual(store.collectVpnDns([{ interface: { dns: ['10.0.0.1'] } }]), ['10.0.0.1', '192.168.1.1']);

  if (process.platform !== 'darwin') {
    await assert.rejects(store.repairNetwork(), /only supported on macOS/);
    assert.deepEqual((await store.getSnapshot()).staleDns, []);
  }
});

test('VPN sidebar offers "Repair network" for leftover VPN DNS and reports success vs failure with the right toast severity', async () => {
  let JSDOM = null;
  try {
    ({ JSDOM } = await import('jsdom'));
  } catch {
    JSDOM = null;
  }
  if (!JSDOM) return;

  const dom = new JSDOM('<!doctype html><html><body><div id="sidebar"></div><div id="viewer"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const g = globalThis;
  const prevWin = Object.getOwnPropertyDescriptor(g, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(g, 'document');
  Object.defineProperty(g, 'window', { value: dom.window, configurable: true, writable: true });
  Object.defineProperty(g, 'document', { value: dom.window.document, configurable: true, writable: true });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  try {
    const doc = dom.window.document;
    const sidebarEl = doc.getElementById('sidebar');
    const tunnels = [{ id: 'wg_1', name: 'alpha', protocol: 'wireguard', hasConf: true, state: 'disconnected', status: 'Inactive' }];
    let snapshot = {
      supported: true,
      tunnels,
      primary: tunnels[0],
      menuBar: { supported: true, visible: false },
      staleDns: [{ service: 'Wi-Fi', servers: ['192.168.1.1'] }],
    };
    let failRepair = true;
    const toasts = [];
    const ctrl = createVpnController({
      callTool: async (_name, args) => {
        if (args.action !== 'repair_network') return snapshot;
        if (failRepair) throw new Error('User canceled.');
        snapshot = { ...snapshot, staleDns: [] };
        return { ...snapshot, repairedNetwork: { repaired: [{ service: 'Wi-Fi', restoredTo: [] }], remaining: [] } };
      },
      ICONS: { plus: '+', refresh: 'r', clear: 'x' },
      showToast: (msg, kind) => toasts.push([msg, kind]),
      openVpnTabInWorkbench: () => {},
      closeVpnTabById: () => {},
      rerenderSidebar: () => ctrl.renderVpnSidebarBody(sidebarEl),
      rerenderViewer: () => {},
      rerenderChrome: () => {},
    });

    await ctrl.refresh({ silent: true });
    ctrl.renderVpnSidebarBody(sidebarEl);
    assert.ok(sidebarEl.innerHTML.includes('Repair network'));
    assert.ok(sidebarEl.innerHTML.includes('192.168.1.1') && sidebarEl.innerHTML.includes('Wi-Fi'));

    doc.getElementById('btnVpnRepairDns').onclick();
    await tick();
    await tick();
    assert.deepEqual(toasts.at(-1), ['Could not repair network: User canceled.', 'error']);
    assert.ok(doc.getElementById('btnVpnRepairDns'), 'banner stays so the user can retry');
    assert.equal(doc.getElementById('btnVpnRepairDns').disabled, false);

    failRepair = false;
    doc.getElementById('btnVpnRepairDns').onclick();
    await tick();
    await tick();
    assert.deepEqual(toasts.at(-1), ['Reset DNS on 1 network service', 'success']);
    assert.equal(doc.getElementById('btnVpnRepairDns'), null, 'banner disappears once DNS is clean');
  } finally {
    if (prevWin) Object.defineProperty(g, 'window', prevWin);
    if (prevDoc) Object.defineProperty(g, 'document', prevDoc);
  }
});

test('healStaleDnsBeforeUp cleans leftover VPN DNS before connecting, and stays quiet when there is nothing to do', async (t) => {
  const dir = tmp(t);
  mkdirSync(join(dir, 'wireguard'), { recursive: true });
  writeFileSync(
    join(dir, 'wireguard', 'tunnels.json'),
    JSON.stringify({ tunnels: [{ id: 'wg_1', name: 'VPN Abaz', interface: { dns: ['192.168.1.1'] } }] }),
  );
  const runDir = join(dir, 'run');
  mkdirSync(runDir);
  const store = new TunnelStore(dir, { wgRunDir: runDir });
  const noPrompt = async () => assert.fail('must not ask for the admin password');

  const dns = new Map(STALE.map((s) => [s.service, [...s.servers]]));
  const res = await store.healStaleDnsBeforeUp({
    interfaces: LAN,
    execFn: fakeNetworksetup(dns),
    runPrivileged: fakeAdminRunner(dns),
  });
  assert.equal(res.repaired.length, 3);
  assert.deepEqual([...dns.values()], [[], [], []]);

  assert.deepEqual(
    await store.healStaleDnsBeforeUp({ interfaces: LAN, execFn: fakeNetworksetup(dns), runPrivileged: noPrompt }),
    { repaired: [], remaining: [] },
    'already clean: no prompt',
  );

  writeFileSync(join(runDir, 'utun9.sock'), '');
  const stale = new Map(STALE.map((s) => [s.service, [...s.servers]]));
  assert.equal(
    await store.healStaleDnsBeforeUp({ interfaces: LAN, execFn: fakeNetworksetup(stale), runPrivileged: noPrompt }),
    null,
    'a tunnel is running: its DNS is not leftover, do not touch it',
  );
});
