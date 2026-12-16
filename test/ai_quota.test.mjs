import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { finalizeGroups, hasTokenlessLanguageServer, parseAgyUsage, parseLanguageServers, parseListeningPorts, parseUserStatus, quotaSnapshot, redactShape, resetQuotaForTests } from '../src/ai_quota.mjs';

const SAMPLE = {
  userStatus: {
    name: 'Abdul Aziz',
    email: 'abdul@example.com',
    planStatus: { planInfo: { planName: 'Pro', monthlyPromptCredits: 50000 }, availablePromptCredits: 32000, availableFlowCredits: 100 },
    cascadeModelConfigData: {
      clientModelConfigs: [
        { label: 'Claude Sonnet 4.5', modelOrAlias: { model: 'MODEL_X' }, quotaInfo: { remainingFraction: 0.62, resetTime: '2026-12-02T12:00:00Z' } },
        { label: 'Gemini 3 Pro (High)', quotaInfo: { remainingFraction: 1, resetTime: '2026-12-02T13:00:00Z' } },
        { label: 'Exhausted model', quotaInfo: { resetTime: '2026-12-03T00:00:00Z' } },
        { label: 'No quota info here' },
      ],
    },
  },
};

test('parseLanguageServers finds Antigravity language servers and their tokens only', () => {
  const ps = [
    '  100 /Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm --enable_lsp --extension_server_port 51373 --csrf_token abc-123 --app_data_dir antigravity',
    '  200 /usr/bin/language_server_other --csrf_token zzz',
    '  300 /Applications/Antigravity.app/Contents/MacOS/Electron',
    '  400 /x/antigravity/language_server_macos_arm --no-token-here',
  ].join('\n');
  assert.deepEqual(parseLanguageServers(ps), [{ pid: 100, token: 'abc-123', extPort: 51373 }]);
  assert.deepEqual(parseListeningPorts('language_ 100 u 10u IPv4 TCP 127.0.0.1:51385 (LISTEN)\nlanguage_ 100 u 11u IPv6 TCP [::1]:51386 (LISTEN)').sort(), [51385, 51386]);
});

test('parseUserStatus extracts models, treats a missing fraction with a reset time as 0, and reads plan + credits', () => {
  const r = parseUserStatus(SAMPLE);
  assert.equal(r.plan, 'Pro');
  assert.deepEqual(r.credits.prompt, { available: 32000, monthly: 50000 });
  assert.deepEqual(r.models.map((m) => [m.label, m.remaining]), [['Claude Sonnet 4.5', 0.62], ['Gemini 3 Pro (High)', 1], ['Exhausted model', 0]]);
  assert.equal(r.models[0].resetAt, Date.parse('2026-12-02T12:00:00Z'));
  assert.equal(parseUserStatus({ userStatus: { something: 'else' } }), null);
});

test('redactShape hides identity but keeps labels, plan names and numbers', () => {
  const s = redactShape({ userStatus: { name: 'Abdul', email: 'a@b.c', userId: 'u1', apiKey: 'k', planName: 'Pro', quotaInfo: { remainingFraction: 0.5, resetTime: '2026-12-02T12:00:00Z' }, long: 'x'.repeat(80) } });
  assert.equal(s.userStatus.name, '<redacted>');
  assert.equal(s.userStatus.email, '<redacted>');
  assert.equal(s.userStatus.userId, '<redacted>');
  assert.equal(s.userStatus.apiKey, '<redacted>');
  assert.equal(s.userStatus.planName, 'Pro');
  assert.equal(s.userStatus.quotaInfo.remainingFraction, 0.5);
  assert.equal(s.userStatus.long, 'str(80)');
});

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test('quotaSnapshot probes the local server with the CSRF header and reports a clean result', async () => {
  resetQuotaForTests();
  let seen = null;
  const srv = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen = { url: req.url, token: req.headers['x-codeium-csrf-token'], proto: req.headers['connect-protocol-version'], body };
      if (seen.token !== 'tok-1') {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(SAMPLE));
    });
  });
  const port = srv.address().port;
  try {
    const snap = await quotaSnapshot({
      force: true,
      deps: {
        findAgy: async () => null,
        ps: async () => `  42 /x/antigravity/language_server_macos_arm --extension_server_port ${port} --csrf_token tok-1 --app_data_dir antigravity`,
        listPorts: async () => [port],
      },
    });
    assert.equal(snap.ok, true);
    assert.equal(snap.source, 'language_server');
    assert.equal(snap.lowest.short, 'Exhausted');
    assert.equal(snap.lowest.remaining, 0);
    assert.equal(snap.groups[0].buckets.length, 3);
    assert.ok(!JSON.stringify(snap).includes('tok-1'), 'token must never be returned');
    assert.ok(!JSON.stringify(snap).includes('abdul@example.com'));
    assert.equal(seen.url, '/exa.language_server_pb.LanguageServerService/GetUserStatus');
    assert.equal(seen.proto, '1');
    assert.match(seen.body, /"ideName":"antigravity"/);
  } finally {
    srv.close();
  }
});

test('quotaSnapshot reports why it has nothing: not running, unreachable, unrecognized (with redacted shape)', async () => {
  resetQuotaForTests();
  assert.deepEqual(await quotaSnapshot({ force: true, deps: { findAgy: async () => null, ps: async () => '  1 /bin/zsh' } }), { ok: false, reason: 'not_running' });

  const unreachable = await quotaSnapshot({
    force: true,
    deps: { findAgy: async () => null, ps: async () => '  42 /x/antigravity/language_server --csrf_token t --extension_server_port 1', listPorts: async () => [1] },
  });
  assert.equal(unreachable.reason, 'unreachable');

  const srv = await listen((_req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ userStatus: { name: 'Secret Name', plan: 'x', newField: { a: 1 } } })));
  try {
    const port = srv.address().port;
    const un = await quotaSnapshot({
      force: true,
      deps: { findAgy: async () => null, ps: async () => `  42 /x/antigravity/language_server --csrf_token t`, listPorts: async () => [port] },
    });
    assert.equal(un.ok, false);
    assert.equal(un.reason, 'unrecognized');
    assert.equal(un.shape.userStatus.name, '<redacted>');
    assert.deepEqual(un.shape.userStatus.newField, { a: 1 });
  } finally {
    srv.close();
  }
});

test('a tokenless Antigravity 2.x language server is reported as token_unavailable, not as not running', async () => {
  resetQuotaForTests();
  const ps = [
    '62829 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --override_ide_name antigravity --subclient_type hub --https_server_port 0 --app_data_dir antigravity --host_bridge_url=http://127.0.0.1:51975 --read_host_bridge_token_from_stdin',
    '62856 /Applications/Antigravity.app/Contents/Resources/bin/language_server multicall schedule 0 12 * * * agentapi new-conversation -- run backup',
  ].join('\n');
  assert.equal(hasTokenlessLanguageServer(ps), true);
  assert.equal(hasTokenlessLanguageServer('62856 /Applications/Antigravity.app/Contents/Resources/bin/language_server multicall schedule 0 12 * * * x'), false);
  assert.equal(hasTokenlessLanguageServer('1 /bin/zsh'), false);
  assert.deepEqual(await quotaSnapshot({ force: true, deps: { findAgy: async () => null, ps: async () => ps } }), { ok: false, reason: 'token_unavailable' });
});

// Shape of `agy -p /usage --output-format json` as printed by Antigravity CLI 1.4.4
const AGY_USAGE = () => ({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-08T07:19:34Z\nGemini Models\tFive Hour Limit Remaining\t97%\t2026-12-02T03:24:11Z\nClaude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-05T16:00:42Z\nClaude and GPT models\tFive Hour Limit Remaining\tdisabled\t\n',
  usage: { input_tokens: 0, total_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', description: 'You have used some of your weekly limit, it will fully refresh in 6 days, 6 hours.', window: 'weekly', remaining_fraction: 0.8977816104888916, reset_time: '2026-12-08T07:19:34Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', description: 'You have used some of your 5-hour limit, it will fully refresh in 3 hours, 4 minutes.', window: '5h', remaining_fraction: 0.9683195352554321, reset_time: '2026-12-02T03:24:11Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', description: 'You have hit your weekly limit, it refreshes in 3 days, 15 hours.', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-05T16:00:42Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', description: 'You have hit your weekly limit, the 5-hour limit does not currently apply.', window: '5h', disabled: true, remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

test('parseAgyUsage reads the real agy output: groups, windows, a 0% bucket and a disabled bucket', () => {
  const groups = parseAgyUsage(AGY_USAGE());
  assert.deepEqual(groups.map((g) => g.name), ['Gemini Models', 'Claude and GPT models']);
  assert.equal(groups[0].models, 'Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen');
  assert.deepEqual(groups[0].buckets.map((b) => b.label), ['Weekly', '5 hours']);
  assert.deepEqual(groups[0].buckets.map((b) => b.title), ['Weekly Limit Remaining', 'Five Hour Limit Remaining']);
  assert.match(groups[0].buckets[0].description, /fully refresh in 6 days/);
  assert.ok(Math.abs(groups[0].buckets[0].remaining - 0.8978) < 0.001);
  assert.equal(groups[0].buckets[0].resetAt, Date.parse('2026-12-08T07:19:34Z'));
  assert.equal(groups[1].buckets[0].remaining, 0); // exhausted, not "unknown"
  assert.equal(groups[1].buckets[1].disabled, true);
  assert.equal(groups[1].buckets[1].remaining, null); // disabled ignores remaining_fraction: 1
  assert.equal(groups[1].buckets[1].resetAt, null);

  const fin = finalizeGroups(groups);
  assert.deepEqual(fin.groups.map((g) => [g.short, g.remaining]), [['Gemini', groups[0].buckets[0].remaining], ['Claude', 0]]);
  assert.deepEqual(fin.lowest, { name: 'Claude and GPT models', short: 'Claude', remaining: 0 });
});

test('parseAgyUsage falls back to the text table when the structured data is missing', () => {
  const j = AGY_USAGE();
  delete j.command;
  const groups = parseAgyUsage(j);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].buckets[0].remaining, 0.9);
  assert.equal(groups[0].buckets[1].label, '5 hours');
  assert.equal(groups[1].buckets[1].remaining, null);
  assert.equal(parseAgyUsage({ response: 'nothing useful' }), null);
});

test('quotaSnapshot uses the agy CLI first, never touches the language server, and explains failures', async () => {
  resetQuotaForTests();
  let psCalls = 0;
  const deps = { ps: async () => ((psCalls += 1), ''), findAgy: async () => '/x/agy', runAgy: async () => AGY_USAGE() };
  const ok = await quotaSnapshot({ force: true, deps });
  assert.equal(ok.ok, true);
  assert.equal(ok.source, 'agy');
  assert.equal(ok.lowest.short, 'Claude');
  assert.equal(psCalls, 0);

  const failed = await quotaSnapshot({ force: true, deps: { ps: async () => '', findAgy: async () => '/x/agy', runAgy: async () => { throw new Error('boom'); } } });
  assert.deepEqual(failed, { ok: false, reason: 'cli_failed' });

  const odd = await quotaSnapshot({ force: true, deps: { ps: async () => '', findAgy: async () => '/x/agy', runAgy: async () => ({ status: 'SUCCESS', email: 'a@b.c', response: 'hello' }) } });
  assert.equal(odd.reason, 'unrecognized');
  assert.equal(odd.shape.email, '<redacted>');

  // second call inside the cache window does not spawn again
  resetQuotaForTests();
  let runs = 0;
  const counting = { ps: async () => '', findAgy: async () => '/x/agy', runAgy: async () => ((runs += 1), AGY_USAGE()) };
  await quotaSnapshot({ deps: counting });
  await quotaSnapshot({ deps: counting });
  assert.equal(runs, 1);
});

test('real spawn: runs the agy binary with the /usage arguments, and degrades cleanly when it is missing or broken', async () => {
  const { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const isWin = process.platform === 'win32';
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-agy-')));
  const fake = join(dir, isWin ? 'agy.cmd' : 'agy');
  const broken = join(dir, isWin ? 'agy-broken.cmd' : 'agy-broken');
  if (isWin) {
    writeFileSync(join(dir, 'agy-usage.json'), JSON.stringify(AGY_USAGE()));
    writeFileSync(
      fake,
      '@echo off\r\nif not "%~1"=="-p" exit /b 2\r\nif not "%~2"=="/usage" exit /b 2\r\nif not "%~3"=="--output-format" exit /b 2\r\nif not "%~4"=="json" exit /b 2\r\ntype "%~dp0agy-usage.json"\r\n',
    );
    writeFileSync(broken, '@echo off\r\nexit /b 1\r\n');
  } else {
    // prints the usage JSON only when called exactly like the real CLI; otherwise exits non-zero
    writeFileSync(fake, `#!/bin/sh\n[ "$1" = "-p" ] && [ "$2" = "/usage" ] && [ "$3" = "--output-format" ] && [ "$4" = "json" ] || exit 2\ncat <<'JSON'\n${JSON.stringify(AGY_USAGE())}\nJSON\n`);
    chmodSync(fake, 0o755);
    writeFileSync(broken, '#!/bin/sh\nexit 1\n');
    chmodSync(broken, 0o755);
  }
  const savedAgy = process.env.SIDEKICK_AGY;
  const savedPath = process.env.PATH;
  try {
    process.env.SIDEKICK_AGY = fake;
    resetQuotaForTests();
    const ok = await quotaSnapshot({ force: true, deps: { ps: async () => '' } });
    assert.equal(ok.ok, true);
    assert.equal(ok.source, 'agy');
    assert.equal(ok.lowest.short, 'Claude');

    // binary that fails → cli_failed (and the language server fallback has nothing to offer)
    process.env.SIDEKICK_AGY = broken;
    resetQuotaForTests();
    assert.deepEqual(await quotaSnapshot({ force: true, deps: { ps: async () => '' } }), { ok: false, reason: 'cli_failed' });

    // no agy anywhere → quota is simply unavailable, with a reason the UI can explain
    delete process.env.SIDEKICK_AGY;
    process.env.PATH = join(dir, 'nonexistent-bin');
    resetQuotaForTests();
    const none = await quotaSnapshot({ force: true, deps: { ps: async () => '  1 /bin/zsh', findAgy: async () => null } });
    assert.deepEqual(none, { ok: false, reason: 'not_running' });
  } finally {
    if (savedAgy === undefined) delete process.env.SIDEKICK_AGY;
    else process.env.SIDEKICK_AGY = savedAgy;
    process.env.PATH = savedPath;
    resetQuotaForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});
