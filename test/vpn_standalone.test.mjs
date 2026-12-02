import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TunnelStore, wgQuickConfigStem } from '../src/vpn.mjs';

const svc = (over = {}) => ({
  enabled: true,
  status: 'Disconnected',
  state: 'disconnected',
  uuid: 'U1',
  type: 'VPN',
  subtype: 'com.wireguard.macos',
  name: 'VPN Naga',
  protocol: 'wireguard',
  protocolLabel: 'WireGuard',
  isWireGuard: true,
  ...over,
});

const conf = (over = {}) => ({
  id: 'wg_1',
  name: 'VPN Naga',
  protocol: 'wireguard',
  protocolLabel: 'WireGuard',
  hasConf: true,
  scutilService: null,
  interface: { publicKey: 'k', addresses: ['10.0.0.2/32'], dns: ['192.168.1.1'], listenPort: null, mtu: null },
  peers: [],
  ...over,
});

function setup(t, tunnels, { services = [], wgApp = true, running = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-wgapp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'wireguard'), { recursive: true });
  writeFileSync(join(dir, 'wireguard', 'tunnels.json'), JSON.stringify({ tunnels }));
  const runDir = join(dir, 'run');
  mkdirSync(runDir);
  for (const name of running) {
    writeFileSync(join(runDir, `${wgQuickConfigStem(name)}.name`), 'utun9\n');
    writeFileSync(join(runDir, 'utun9.sock'), '');
  }
  const store = new TunnelStore(dir, {
    wgRunDir: runDir,
    listSystemServices: async () => services,
    wgAppInstalled: () => wgApp,
  });
  return { dir, store };
}

const first = async (store) => (await store.getSnapshot()).tunnels[0];

test('a saved WireGuard .conf never hands control to WireGuard.app, even with a same-named tunnel there', async (t) => {
  for (const over of [{}, { state: 'connected', status: 'Connected' }]) {
    const tunnel = await first(setup(t, [conf()], { services: [svc(over)] }).store);
    assert.notEqual(tunnel.engine, 'scutil', 'Sidekick runs its own wg-quick engine for saved configs');
    assert.equal(tunnel.linkedScutilName, null);
    assert.equal(tunnel.state, 'disconnected', 'WireGuard.app state is not mistaken for this profile');
  }
});

test('a wg-quick tunnel that is already running keeps wg-quick control so it can still be stopped', async (t) => {
  const tunnel = await first(setup(t, [conf()], { services: [svc()], running: ['VPN Naga'] }).store);
  assert.equal(tunnel.engine, 'wg-quick');
  assert.equal(tunnel.state, 'connected');
  assert.equal(tunnel.linkedScutilName, null);
});

test('a VPN imported from macOS Network Settings still follows its system service', async (t) => {
  const imported = conf({ id: 'sys_1', hasConf: false, scutilService: 'VPN Naga', interface: { dns: [] } });
  const idle = await first(setup(t, [imported], { services: [svc()] }).store);
  assert.equal(idle.engine, 'scutil');
  assert.equal(idle.linkedScutilName, 'VPN Naga');
  assert.equal(idle.state, 'disconnected');

  const up = await first(setup(t, [imported], { services: [svc({ state: 'connected', status: 'Connected' })] }).store);
  assert.equal(up.state, 'connected');
});
