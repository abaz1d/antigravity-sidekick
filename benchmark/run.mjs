#!/usr/bin/env node
// RAM benchmark: Sidekick vs separate apps (macOS). Usage:
//   node benchmark/run.mjs snapshot <label> [samples=5] [intervalSec=3]
//   node benchmark/run.mjs apps up|down        # launch/quit Postman, Termius, WireGuard, pgAdmin 4
//   node benchmark/run.mjs report [labelA labelB ...]
// shortcut: RSS double-counts shared pages, so we also record system-wide used memory; upgrade to `footprint` if you need exact numbers.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const OUT = join(DIR, 'results');
const APPS = ['Postman', 'Termius', 'WireGuard', 'pgAdmin 4'];

// group name -> matcher on command line. Sidekick also claims all descendants of its server.
const GROUPS = {
  antigravity_desktop: (c) => c.includes('/Applications/Antigravity.app/'),
  antigravity_ide: (c) => c.includes('/Applications/Antigravity IDE.app/'),
  sidekick: (c) => c.includes('plugins/sidekick/') || c.includes('sidekick-vpn-menubar') || c.includes('riset/sidekick/'),
  postman: (c) => c.includes('/Applications/Postman.app/'),
  termius: (c) => c.includes('/Applications/Termius.app/'),
  wireguard: (c) => c.includes('/Applications/WireGuard.app/'),
  pgadmin: (c) => c.includes('/Applications/pgAdmin 4.app/'),
};

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' });
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0;

function usedSystemMB() {
  const t = sh('vm_stat', []);
  const page = Number(/page size of (\d+)/.exec(t)[1]);
  const get = (k) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(t)?.[1] ?? 0);
  return ((get('Pages active') + get('Pages wired down') + get('Pages occupied by compressor')) * page) / 1048576;
}

function sample() {
  const rows = sh('ps', ['-axo', 'pid=,ppid=,rss=,command=']).split('\n').filter(Boolean).map((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    return { pid: +m[1], ppid: +m[2], rssMB: +m[3] / 1024, cmd: m[4] };
  });
  const own = process.pid;
  const sk = new Set(rows.filter((r) => r.pid !== own && GROUPS.sidekick(r.cmd) && !r.cmd.includes('benchmark/run.mjs')).map((r) => r.pid));
  for (let grew = true; grew;) { // add descendants of sidekick processes
    grew = false;
    for (const r of rows) if (!sk.has(r.pid) && sk.has(r.ppid) && r.pid !== own) { sk.add(r.pid); grew = true; }
  }
  const g = Object.fromEntries(Object.keys(GROUPS).map((k) => [k, { mb: 0, procs: 0 }]));
  for (const r of rows) {
    if (r.pid === own || r.cmd.includes('benchmark/run.mjs')) continue;
    const name = sk.has(r.pid) ? 'sidekick' : Object.keys(GROUPS).find((k) => k !== 'sidekick' && GROUPS[k](r.cmd));
    if (name) { g[name].mb += r.rssMB; g[name].procs++; }
  }
  return { groups: g, systemUsedMB: usedSystemMB() };
}

async function snapshot(label, n = 5, interval = 3) {
  const all = [];
  for (let i = 0; i < n; i++) { all.push(sample()); if (i < n - 1) await sleep(interval); }
  const groups = {};
  for (const k of Object.keys(GROUPS)) groups[k] = { mb: +median(all.map((s) => s.groups[k].mb)).toFixed(1), peakMB: +Math.max(...all.map((s) => s.groups[k].mb)).toFixed(1), procs: all.at(-1).groups[k].procs };
  const res = { label, at: new Date().toISOString(), samples: n, groups, systemUsedMB: +median(all.map((s) => s.systemUsedMB)).toFixed(0) };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `${label}.json`), JSON.stringify(res, null, 2));
  console.log(JSON.stringify(res, null, 2));
}

function apps(action) {
  for (const a of APPS) {
    if (action === 'up') sh('open', ['-a', a]);
    else { try { sh('osascript', ['-e', `tell application "${a}" to quit`]); } catch { /* not running */ } }
  }
}

function report(labels) {
  const files = (labels.length ? labels : readdirSync(OUT).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)));
  const rs = files.map((l) => JSON.parse(readFileSync(join(OUT, `${l}.json`), 'utf8')));
  const keys = Object.keys(GROUPS);
  const pad = (s, n) => String(s).padEnd(n);
  console.log(pad('group (MB RSS)', 22) + rs.map((r) => pad(r.label, 18)).join(''));
  for (const k of keys) console.log(pad(k, 22) + rs.map((r) => pad(`${r.groups[k].mb} (${r.groups[k].procs}p)`, 18)).join(''));
  console.log(pad('system used (MB)', 22) + rs.map((r) => pad(r.systemUsedMB, 18)).join(''));
}

const [cmd, a, b, c] = process.argv.slice(2);
if (cmd === 'snapshot') await snapshot(a, Number(b) || 5, Number(c) || 3);
else if (cmd === 'apps') apps(a);
else if (cmd === 'report') report(process.argv.slice(3));
else console.log('usage: snapshot <label> [samples] [interval] | apps up|down | report [labels...]');
