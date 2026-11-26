import { spawn } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { isKeychainAvailable } from './shared.mjs';
import {
  expandTilde,
  hostOptionArgs,
  KEYCHAIN_SERVICE,
  normalizePortForwards,
  portForwardArgs,
  validateHostFields,
} from './ssh_hosts.mjs';
import { ASKPASS_PATH, ASKPASS_WIN_PATH, resolveSshBinary } from './terminal.mjs';

const STARTUP_GRACE_MS = 2500;
const MAX_TUNNELS = 30;

function ruleKey(hostId, index) {
  return `${hostId}#${index}`;
}

export function describeRule(rule) {
  if (rule.type === 'dynamic') return `SOCKS ${rule.bindAddress}:${rule.bindPort}`;
  const arrow = rule.type === 'local' ? '→' : '←';
  return `${rule.bindAddress}:${rule.bindPort} ${arrow} ${rule.destHost}:${rule.destPort}`;
}

/** argv + env for `ssh -N` carrying one forwarding rule. Exported for tests. */
export function buildTunnelCommand(host, rule, { platform = process.platform } = {}) {
  const [normalized] = normalizePortForwards([rule]);
  const [flag, spec] = portForwardArgs(normalized);
  const env = { ...process.env };
  const args = ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30'];
  let usesAskpass = false;
  if (host.source === 'ssh_config' && host.sshAlias && !host.sshAlias.startsWith('-')) {
    args.push('-o', 'BatchMode=yes', flag, spec, host.sshAlias);
    return { command: resolveSshBinary(platform), args, env };
  }
  const clean = validateHostFields(host);
  args.push('-p', String(clean.port));
  if (clean.identityFile) args.push('-i', expandTilde(clean.identityFile));
  if (clean.proxyJump) args.push('-J', clean.proxyJump);
  args.push(...hostOptionArgs(clean).filter((a) => a !== '-A'));
  if (host.hasPassword && host.id && isKeychainAvailable()) {
    usesAskpass = true;
    if (platform !== 'win32') {
      try {
        chmodSync(ASKPASS_PATH, 0o755);
      } catch {
        // ignore
      }
    }
    env.SSH_ASKPASS = platform === 'win32' ? ASKPASS_WIN_PATH : ASKPASS_PATH;
    env.SSH_ASKPASS_REQUIRE = 'force';
    env.DISPLAY = env.DISPLAY || ':0';
    env.SIDEKICK_KEYCHAIN_SERVICE = KEYCHAIN_SERVICE;
    env.SIDEKICK_KEYCHAIN_ACCOUNT = host.id;
    env.SIDEKICK_ASKPASS_HOST = clean.hostname;
    if (clean.proxyJump) env.SIDEKICK_ASKPASS_REQUIRE_HOST_MATCH = '1';
    if (platform === 'win32') args.push('-o', 'KbdInteractiveAuthentication=no');
    args.push('-o', 'StrictHostKeyChecking=accept-new');
  }
  // No terminal to answer prompts: fail fast instead of hanging
  if (!usesAskpass) args.push('-o', 'BatchMode=yes');
  args.push(flag, spec);
  args.push(clean.username ? `${clean.username}@${clean.hostname}` : clean.hostname);
  return { command: resolveSshBinary(platform), args, env };
}

/** Runs port forwarding rules as background `ssh -N` processes, one per rule. */
export class PortForwardManager {
  constructor({ spawnFn = spawn } = {}) {
    this.spawnFn = spawnFn;
    this.tunnels = new Map();
  }

  list() {
    return [...this.tunnels.values()].map((t) => this._public(t));
  }

  _public(t) {
    return {
      key: t.key,
      hostId: t.hostId,
      hostLabel: t.hostLabel,
      index: t.index,
      rule: t.rule,
      description: describeRule(t.rule),
      status: t.status,
      error: t.error,
      startedAt: t.startedAt,
    };
  }

  async start(host, index) {
    if (!host?.id) throw new Error('Save the host before starting port forwarding.');
    const rules = normalizePortForwards(host.portForwards || []);
    const rule = rules[index];
    if (!rule) throw new Error('Port forwarding rule not found.');
    const key = ruleKey(host.id, index);
    const existing = this.tunnels.get(key);
    if (existing && (existing.status === 'active' || existing.status === 'starting')) return this._public(existing);
    const running = [...this.tunnels.values()].filter((t) => t.status === 'active' || t.status === 'starting');
    if (running.length >= MAX_TUNNELS) throw new Error(`At most ${MAX_TUNNELS} tunnels can run at once.`);

    const { command, args, env } = buildTunnelCommand(host, rule);
    const tunnel = {
      key,
      hostId: host.id,
      hostLabel: host.label || host.hostname,
      index,
      rule,
      status: 'starting',
      error: null,
      startedAt: Date.now(),
      stderr: '',
      proc: null,
    };
    this.tunnels.set(key, tunnel);

    const proc = this.spawnFn(command, args, { env, stdio: ['ignore', 'ignore', 'pipe'], detached: false });
    tunnel.proc = proc;
    proc.stderr?.on('data', (buf) => {
      tunnel.stderr = (tunnel.stderr + String(buf)).slice(-4000);
    });

    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        if (tunnel.status === 'starting') tunnel.status = 'active';
        resolvePromise(this._public(tunnel));
      }, STARTUP_GRACE_MS);
      const onEnd = (code, err) => {
        clearTimeout(timer);
        const wasStopping = tunnel.status === 'stopping';
        tunnel.status = wasStopping ? 'stopped' : 'failed';
        if (!wasStopping) {
          const lines = tunnel.stderr
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !/^warning: permanently added/i.test(l));
          tunnel.error = err?.message || lines.slice(-2).join(' ') || `ssh exited with code ${code}`;
        }
        tunnel.proc = null;
        resolvePromise(this._public(tunnel));
      };
      proc.once('exit', (code) => onEnd(code));
      proc.once('error', (err) => onEnd(null, err));
    });
  }

  stop(hostId, index) {
    const t = this.tunnels.get(ruleKey(hostId, index));
    if (!t) return { stopped: false };
    if (t.proc) {
      t.status = 'stopping';
      try {
        t.proc.kill('SIGTERM');
      } catch {
        // already gone
      }
    } else {
      this.tunnels.delete(t.key);
    }
    return { stopped: true };
  }

  /** Stops tunnels whose rule no longer exists (host edited or deleted). */
  pruneForHost(hostId, ruleCount = 0) {
    for (const t of [...this.tunnels.values()]) {
      if (t.hostId === hostId && t.index >= ruleCount) this.stop(t.hostId, t.index);
    }
  }

  disposeAll() {
    for (const t of this.tunnels.values()) {
      if (t.proc) {
        try {
          t.proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    this.tunnels.clear();
  }
}
