import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  cpuUsage,
  parseMeminfo,
  parsePmset,
  parsePs,
  parseProcessList,
  descendantsOf,
  parseSwapUsage,
  parseVmStat,
  systemSnapshot,
} from '../src/sysinfo.mjs';
import { aiTodayTokens, createSystemMonitor, formatBytes, formatReset, formatTokens, quotaLowestPct, formatUptime, severity, summaryText } from '../src/ui/system_monitor.mjs';

test('parseVmStat counts app + wired + compressed pages like Activity Monitor', () => {
  const text = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free: 1000.',
    'Anonymous pages: 200000.',
    'Pages wired down: 100000.',
    'Pages occupied by compressor: 50000.',
  ].join('\n');
  assert.equal(parseVmStat(text, 16 * 1024 ** 3), 350000 * 16384);
  // Without the detailed counters it falls back to total - reclaimable
  const basic = 'Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 100.\nPages inactive: 100.\n';
  assert.equal(parseVmStat(basic, 4096 * 1000), 4096 * 800);
});

test('parseMeminfo / parseSwapUsage / parsePmset', () => {
  const m = parseMeminfo('MemTotal: 1000 kB\nMemAvailable: 400 kB\nSwapTotal: 200 kB\nSwapFree: 50 kB\n');
  assert.deepEqual(m, { total: 1024000, available: 409600, swapTotal: 204800, swapFree: 51200 });
  assert.deepEqual(parseSwapUsage('total = 2048.00M  used = 1024.00M  free = 1024.00M'), { total: 2048 * 1024 ** 2, used: 1024 * 1024 ** 2 });
  assert.equal(parseSwapUsage('nothing'), null);
  const ac = parsePmset("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t82%; charging; 1:23 remaining present: true\n");
  assert.deepEqual(ac, { pct: 82, charging: true, plugged: true, remaining: '1:23' });
  const bat = parsePmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t41%; discharging; 3:10 remaining present: true\n");
  assert.equal(bat.plugged, false);
  assert.equal(bat.charging, false);
  assert.equal(parsePmset('No batteries available'), null);
});

test('parsePs aggregates helper processes per app and skips ps itself', () => {
  const out = parsePs(
    [
      ' 10 1 12.5 204800 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ' 11 10 30.0 102400 /Applications/Google Chrome.app/Contents/Frameworks/Helper (Renderer)',
      ' 12 1 1.0 5000 /usr/sbin/cfprefsd',
      ' 13 1 0.0 100 ps',
    ].join('\n'),
  );
  assert.equal(out.byCpu[0].name, 'Google Chrome');
  assert.equal(out.byCpu[0].count, 2);
  assert.equal(out.byCpu[0].cpu, 42.5);
  assert.equal(out.byCpu[0].rss, (204800 + 102400) * 1024);
  assert.ok(!out.byCpu.some((p) => p.name === 'ps'));
});

test('systemSnapshot returns sane numbers; detail adds disk', async () => {
  await cpuUsage();
  const light = await systemSnapshot({});
  assert.ok(light.cpu.pct >= 0 && light.cpu.pct <= 100);
  assert.ok(light.mem.total > 0 && light.mem.pct >= 0 && light.mem.pct <= 100);
  assert.equal(light.disk, undefined);
  const full = await systemSnapshot({ detail: true, root: process.cwd() });
  assert.ok(full.disk && full.disk.total > 0);
  assert.equal(full.cpu.cores.length, full.cores);
});

test('formatters and severity', () => {
  assert.equal(formatBytes(512 * 1024), '512 KB');
  assert.equal(formatBytes(1.5 * 1024 ** 3), '1.5 GB');
  assert.equal(formatBytes(-1), '–');
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(4_600_000), '4.60M');
  assert.equal(formatTokens(123_456_789), '123M');
  assert.equal(formatTokens(2.5e9), '2.50B');
  assert.equal(formatUptime(90061), '1d 1h');
  assert.equal(formatUptime(300), '5m');
  assert.equal(severity(50), '');
  assert.equal(severity(90), 'warn');
  assert.equal(severity(97), 'danger');
  assert.equal(summaryText({ cpu: { pct: 12 }, mem: { pct: 62 } }), 'CPU 12% · RAM 62%');
  const ai = { ready: true, ranges: { today: { input: 900, output: 300 }, all: { steps: 5 } } };
  assert.equal(aiTodayTokens(ai), 1200);
  assert.equal(aiTodayTokens({ ready: false, ranges: { today: { input: 0, output: 0 }, all: { steps: 0 } } }), null);
  assert.equal(aiTodayTokens(null), null);
  assert.equal(quotaLowestPct(QUOTA()), 0);
  assert.equal(quotaLowestPct({ ok: false, reason: 'not_running' }), null);
  assert.equal(formatReset(Date.now() + 45 * 60000), 'resets in 45m');
  assert.equal(formatReset(Date.now() + 26 * 3600000 + 60000), 'resets in 1d 2h');
  assert.equal(formatReset(Date.now() - 1000), 'resetting');
  assert.equal(summaryText({ cpu: { pct: 1 }, mem: { pct: 2 } }, ai, QUOTA()), 'CPU 1% · RAM 2% · Claude 0%');
  assert.equal(summaryText({ cpu: { pct: 12 }, mem: { pct: 62 } }, ai), 'CPU 12% · RAM 62% · AI 1.2K');
});

const T = (input, output, cache, steps, conversations = 1) => ({ input, output, cache, steps, conversations });
const AI = () => ({
  ready: true,
  scanning: true,
  progress: { done: 3, total: 10 },
  scope: { kind: 'project', root: '/ai-root', name: 'my-app' },
  ranges: { today: T(1200, 300, 500000, 12), week: T(20000, 4000, 9e6, 90), month: T(3e5, 8e4, 1.2e8, 900), all: T(2.5e6, 7e5, 9e8, 8000) },
  global: { today: T(5000, 1000, 1, 20), week: T(9e4, 2e4, 1, 200), month: T(1, 1, 1, 1), all: T(4e6, 1e6, 1, 20000) },
  daily: Array.from({ length: 14 }, (_, i) => ({ day: `2026-11-${10 + i}`, tokens: i === 13 ? 1500 : i * 100, steps: i })),
  top: [{ id: 'c1', title: '<b>evil</b> title', tokens: 90000, steps: 40 }],
  indexAvailable: true,
  stats: { steps: 20000, skipped: 3, conversations: 50 },
});

const QUOTA = () => ({
  ok: true,
  source: 'agy',
  plan: '',
  description: 'Within each group, models share a weekly limit and a 5-hour limit.',
  credits: { prompt: null, flow: null },
  groups: [
    {
      name: 'Gemini Models',
      short: 'Gemini',
      description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
      models: 'Gemini 4 Neon, Gemini 4 Carbon',
      remaining: 0.9,
      buckets: [
        { label: 'Weekly', title: 'Weekly Limit Remaining', description: 'You have used some of your weekly limit, it will fully refresh in 6 days, 7 hours.', disabled: false, remaining: 0.9, resetAt: Date.now() + 150 * 3600000 },
        { label: '5 hours', title: 'Five Hour Limit Remaining', description: 'You have used some of your 5-hour limit, it will fully refresh in 2 hours, 10 minutes.', disabled: false, remaining: 0.97, resetAt: Date.now() + 130 * 60000 },
      ],
    },
    {
      name: 'Claude and GPT models',
      short: 'Claude',
      description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
      models: 'Claude Opus 5.5, Claude Sonnet 5.5',
      remaining: 0,
      buckets: [
        { label: 'Weekly', title: 'Weekly Limit Remaining', description: 'You have hit your weekly limit, it refreshes in 3 days, 15 hours.', disabled: false, remaining: 0, resetAt: Date.now() + 80 * 3600000 },
        { label: '5 hours', title: 'Five Hour Limit Remaining', description: 'You have hit your weekly limit, the 5-hour limit does not currently apply.', disabled: true, remaining: null, resetAt: null },
      ],
    },
  ],
  lowest: { name: 'Claude and GPT models', short: 'Claude', remaining: 0 },
});

const FULL = () => ({
  at: Date.now(),
  cores: 8,
  cpu: { pct: 97, cores: [100, 90, 80, 70, 60, 50, 40, 30] },
  mem: { pct: 50, used: 8 * 1024 ** 3, total: 16 * 1024 ** 3, swap: { used: 1024 ** 3, total: 2 * 1024 ** 3 } },
  load: [1, 2, 3],
  uptime: 3600,
  sidekick: {
    pid: 1,
    cpu: 3.2,
    rss: 80 * 1024 ** 2,
    heapUsed: 30 * 1024 ** 2,
    uptime: 600,
    children: [{ pid: 9, name: '<img src=x onerror=alert(1)>', cpu: 12.5, rss: 50 * 1024 ** 2 }],
    childrenTotal: { count: 1, cpu: 12.5, rss: 50 * 1024 ** 2 },
  },
  disk: { pct: 40, free: 100 * 1024 ** 3, total: 500 * 1024 ** 3 },
  battery: { pct: 15, charging: false, plugged: false, remaining: '1:00' },
  apps: {
    byCpu: [{ name: 'Chrome', cpu: 55, rss: 1024 ** 3, count: 3 }],
    byMem: [{ name: 'Safari', cpu: 1, rss: 2 * 1024 ** 3, count: 1 }],
  },
});

test('tab body renders Sidekick + device details; process names stay text', async () => {
  const dom = new JSDOM('<button id="statusSys" hidden><span id="statusSysLabel"></span></button><div id="host"></div>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  const calls = [];
  const mon = createSystemMonitor({
    doc,
    callTool: async (_n, args) => {
      calls.push(args);
      return args.action === 'ai_usage' ? AI() : args.action === 'ai_quota' ? QUOTA() : FULL();
    },
    getRoot: () => '/ws',
    getAiRoot: () => '/ai-root',
  });
  mon.renderTabBody({}, doc.getElementById('host'));
  await new Promise((r) => setTimeout(r, 20));
  const sys = calls.find((c) => c.action === 'system');
  assert.equal(sys.detail, true);
  assert.equal(sys.root, '/ws');
  assert.equal(calls.find((c) => c.action === 'ai_usage').root, '/ai-root');
  assert.equal(doc.getElementById('statusSys').getAttribute('aria-label'), 'CPU 97% · RAM 50% · Claude 0%');
  assert.equal(doc.getElementById('statusSysLabel').textContent, '');
  const pillRings = [...doc.querySelectorAll('#statusSysLabel .status-sys-ring')];
  assert.equal(pillRings.length, 4);
  assert.match(pillRings[0].title, /^CPU: 97%/);
  assert.match(pillRings[1].title, /^RAM: 8\.0 GB \/ 16 GB \(50%\)/);
  assert.match(pillRings[2].title, /^Gemini Models/);
  assert.match(pillRings[3].title, /^Claude and GPT models/);
  assert.ok(pillRings[0].querySelector('.sys-qring-fill'));
  assert.equal(pillRings[3].querySelector('.sys-qring-fill'), null);
  assert.match(doc.getElementById('statusSys').title, /AI today: 1\.2K in \/ 300 out \(my-app\)/);
  assert.match(doc.getElementById('statusSys').title, /Gemini 5 hours: 97% left \(resets in 2h 1\dm\)/);
  assert.match(doc.getElementById('statusSys').title, /Claude 5 hours: off/);
  // quota section (Antigravity Models layout)
  assert.deepEqual([...doc.querySelectorAll('[data-q-models] .sys-qgroup')].map((h) => h.textContent), ['Gemini Models', 'Claude and GPT models']);
  assert.match(doc.querySelectorAll('[data-q-models] .sys-qinfo')[1].title, /Claude Opus 5\.5, Claude Sonnet 5\.5/);
  const qrows = [...doc.querySelectorAll('[data-q-models] .sys-qrow')];
  assert.equal(qrows.length, 4);
  assert.equal(qrows[0].querySelector('.settings-row-label').textContent, 'Weekly Limit Remaining');
  assert.match(qrows[0].querySelector('.settings-row-desc').textContent, /fully refresh in 6 days/);
  assert.equal(qrows[0].querySelector('.sys-qpct').textContent, '90%');
  assert.ok(qrows[0].querySelector('.sys-qring-fill'));
  assert.equal(qrows[2].querySelector('.sys-qpct').textContent, '0%');
  assert.equal(qrows[2].querySelector('.sys-qring-fill'), null);
  assert.equal(qrows[3].querySelector('.settings-row-label').textContent, 'Five Hour Limit Remaining');
  assert.match(qrows[3].querySelector('.settings-row-desc').textContent, /5-hour limit does not currently apply/);
  assert.equal(qrows[3].querySelector('.sys-qmeter'), null);
  assert.equal(doc.querySelector('[data-q-fallback]').hidden, true);
  assert.equal(doc.getElementById('statusSys').classList.contains('sys-danger'), false);
  assert.equal(doc.getElementById('statusSys').classList.contains('sys-warn'), false);
  assert.equal(doc.querySelector('[data-sys-bar="cpu"]').className, 'sys-danger');
  assert.equal(doc.querySelector('[data-sys-bar="battery"]').className, 'sys-warn');
  assert.equal(doc.querySelector('[data-sys-val="mem"]').textContent, '8.0 GB / 16 GB');
  assert.equal(doc.querySelector('[data-sys-val="skcpu"]').textContent, '15.7% of one core');
  assert.match(doc.querySelector('[data-sys-sub="skmem"]').textContent, /1 child process /);
  assert.equal(doc.querySelector('[data-sys-kids] .sys-app-name').textContent, '<img src=x onerror=alert(1)>');
  assert.equal(doc.querySelector('[data-sys-kids] img'), null);
  assert.match(doc.querySelector('[data-sys-sub="cpu"]').textContent, /Per core 100/);
  // AI usage
  assert.equal(doc.querySelector('[data-ai-scope]').textContent, '· my-app');
  assert.equal(doc.querySelector('[data-ai="today.input"]').textContent, '1.2K');
  assert.equal(doc.querySelector('[data-ai="all.cache"]').textContent, '900M');
  assert.equal(doc.querySelector('[data-ai="month.steps"]').textContent, '900');
  assert.equal(doc.querySelector('[data-ai-scan]').hidden, false);
  assert.match(doc.querySelector('[data-ai-scan]').textContent, /3 \/ 10/);
  assert.equal(doc.querySelectorAll('[data-ai-chart] i').length, 14);
  assert.equal(doc.querySelector('[data-ai-top] .sys-app-name').textContent, '<b>evil</b> title');
  assert.equal(doc.querySelector('[data-ai-top] b'), null);
  assert.match(doc.querySelector('[data-ai-global]').textContent, /All projects · today 6\.0K/);
  mon.stop();
});

test('status bar polls light (no detail) when no System tab is open, and can be disabled', async () => {
  const dom = new JSDOM('<button id="statusSys" hidden><span id="statusSysLabel"></span></button>', { pretendToBeVisual: true });
  const calls = [];
  const mon = createSystemMonitor({
    doc: dom.window.document,
    callTool: async (_n, args) => {
      calls.push(args);
      return { at: Date.now(), cores: 4, cpu: { pct: 5 }, mem: { pct: 20, used: 1, total: 5 }, load: [0, 0, 0], uptime: 1, sidekick: { rss: 1 } };
    },
  });
  mon.setPillEnabled(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls[0].detail, false);
  assert.equal(dom.window.document.getElementById('statusSys').hidden, false);
  mon.setPillEnabled(false);
  assert.equal(dom.window.document.getElementById('statusSys').hidden, true);
  mon.stop();
});

test('openTab creates a singleton system tab', () => {
  const dom = new JSDOM('<div></div>', { pretendToBeVisual: true });
  const state = { tabs: [], activeTabKey: null, isNarrow: false };
  let renders = 0;
  const mon = createSystemMonitor({ doc: dom.window.document, state, renderAll: () => renders++, callTool: async () => FULL() });
  mon.openTab();
  mon.openTab();
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].kind, 'system');
  assert.equal(state.activeTabKey, 'system');
  assert.equal(renders, 2);
  mon.stop();
});

test('descendantsOf walks the whole process subtree of Sidekick', () => {
  const rows = parseProcessList(
    [' 100 1 0.5 1000 /usr/bin/node', ' 101 100 2.0 2000 /bin/zsh', ' 102 101 10.0 4000 /usr/bin/npm', ' 103 102 5.0 8000 /usr/bin/node', ' 200 1 50.0 9000 /Applications/Safari.app/Contents/MacOS/Safari'].join('\n'),
  );
  const kids = descendantsOf(rows, 100);
  assert.deepEqual(kids.map((k) => k.pid).sort(), [101, 102, 103]);
  assert.ok(!kids.some((k) => k.name === 'Safari'));
});

test('snapshot detail exposes Sidekick own usage', async () => {
  await systemSnapshot({ detail: true });
  const snap = await systemSnapshot({ detail: true });
  assert.equal(snap.sidekick.pid, process.pid);
  assert.ok(snap.sidekick.rss > 0 && snap.sidekick.heapUsed > 0);
  assert.ok(Array.isArray(snap.sidekick.children));
  assert.ok(snap.sidekick.cpu >= 0);
});

// Real output captured from the maintainer's Mac (macOS, 16 KB pages)
const REAL_VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    41452.
Pages active:                                 334009.
Pages inactive:                               330144.
Pages speculative:                              3791.
Pages throttled:                                   0.
Pages wired down:                             152870.
Pages purgeable:                               23068.
"Translation faults":                       29004627.
File-backed pages:                            218489.
Anonymous pages:                              449455.
Pages stored in compressor:                   304856.
Pages occupied by compressor:                 145838.
`;

test('real macOS vm_stat / swap / pmset / ps output parses', () => {
  const total = 16 * 1024 ** 3;
  // (449455 − 23068 purgeable) + 152870 wired + 145838 compressed pages
  assert.equal(parseVmStat(REAL_VM_STAT, total), (426387 + 152870 + 145838) * 16384);
  const swap = parseSwapUsage('total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)');
  assert.deepEqual(swap, { total: 0, used: 0 });
  const bat = parsePmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=22806627)\t78%; discharging; 9:16 remaining present: true\n");
  assert.deepEqual(bat, { pct: 78, charging: false, plugged: false, remaining: '9:16' });
  const rows = parseProcessList(
    '    1     0   0.0  21120 /sbin/launchd\n  332     1   0.2  36512 /usr/libexec/logd\n  337     1   0.0   5056 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd\n',
  );
  assert.deepEqual(rows.map((r) => r.name), ['launchd', 'logd', 'fseventsd']);
  assert.equal(rows[0].rss, 21120 * 1024);
});

test('status bar falls back to today tokens when quota is unavailable; tab sections go Quota → Usage → Sidekick → Device', async () => {
  const dom = new JSDOM('<button id="statusSys" hidden><span id="statusSysLabel"></span></button><div id="host"></div>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  const mon = createSystemMonitor({
    doc,
    callTool: async (_n, args) => (args.action === 'ai_usage' ? AI() : { at: Date.now(), cores: 4, cpu: { pct: 5 }, mem: { pct: 20, used: 1, total: 5 }, load: [0, 0, 0], uptime: 1, sidekick: { rss: 1 } }),
  });
  mon.setPillEnabled(true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(doc.getElementById('statusSys').getAttribute('aria-label'), 'CPU 5% · RAM 20% · AI 1.5K');
  assert.equal(doc.querySelectorAll('#statusSysLabel .status-sys-ring').length, 2);
  mon.renderTabBody({}, doc.getElementById('host'));
  const titles = [...doc.querySelectorAll('.settings-section-title')].map((h) => h.textContent.trim().split(' ')[0]);
  assert.deepEqual(titles, ['AI', 'AI', 'Sidekick', 'Device']);
  assert.equal(doc.querySelector('.settings-title').textContent, 'Usage');
  mon.stop();
});

test('quota shows in the pill alone, and explains itself (with a redacted shape) when it cannot', async () => {
  const dom = new JSDOM('<button id="statusSys" hidden><span id="statusSysLabel"></span></button><div id="host"></div>', { pretendToBeVisual: true });
  const doc = dom.window.document;
  let quota = { ok: true, plan: '', credits: {}, groups: [{ name: 'Gemini Models', short: 'Gemini', models: '', remaining: 0.41, buckets: [{ label: 'Weekly', remaining: 0.41, resetAt: null }] }], lowest: { name: 'Gemini Models', short: 'Gemini', remaining: 0.41 } };
  const mon = createSystemMonitor({
    doc,
    callTool: async (_n, args) => (args.action === 'ai_quota' ? quota : args.action === 'ai_usage' ? AI() : { at: Date.now(), cores: 4, cpu: { pct: 5 }, mem: { pct: 20, used: 1, total: 5 }, load: [0, 0, 0], uptime: 1, sidekick: { rss: 1 } }),
  });
  mon.setPillEnabled(true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(doc.getElementById('statusSys').getAttribute('aria-label'), 'CPU 5% · RAM 20% · Gemini 41%');
  assert.equal(doc.querySelectorAll('#statusSysLabel .status-sys-ring').length, 3);
  mon.stop();

  quota = { ok: false, reason: 'unrecognized', shape: { userStatus: { name: '<redacted>', newField: 1 } } };
  const mon2 = createSystemMonitor({ doc, callTool: async (_n, args) => (args.action === 'ai_quota' ? quota : args.action === 'ai_usage' ? AI() : FULL()) });
  mon2.renderTabBody({}, doc.getElementById('host'));
  await new Promise((r) => setTimeout(r, 30));
  assert.match(doc.querySelector('[data-q-note]').textContent, /format this version does not understand/);
  assert.equal(doc.querySelector('[data-q-raw]').hidden, false);
  assert.match(doc.querySelector('[data-q-pre]').textContent, /newField/);
  mon2.stop();

  const mon3 = createSystemMonitor({ doc, callTool: async (_n, args) => { if (args.action === 'ai_quota') throw new Error('invalid action'); return args.action === 'ai_usage' ? AI() : FULL(); } });
  mon3.renderTabBody({}, doc.getElementById('host'));
  await new Promise((r) => setTimeout(r, 30));
  assert.match(doc.querySelector('[data-q-note]').textContent, /restarted/);
  mon3.stop();
});
