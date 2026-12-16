import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { AllowRules, ApprovalBroker, evaluateAgentInput, isReadOnlyCommand, visibleCommand } from '../src/agent_policy.mjs';
import { applyReleaseUpdate, expectedChecksum } from '../src/release_update.mjs';
import { createAgentApprovalDialog } from '../src/ui/agent_approval.mjs';

const temp = (p) => realpathSync(mkdtempSync(join(tmpdir(), p)));

test('only a strict list of commands counts as read-only', () => {
  for (const c of ['ls', 'ls -la src/*.js', 'pwd', 'git status', 'git diff --stat HEAD~1', 'git log --oneline -5', 'git branch -a', 'echo "hello there"']) {
    assert.equal(isReadOnlyCommand(c), true, c);
  }
  for (const c of [
    '', 'rm -r src', '/bin/rm -rf ~', 'find . -delete', 'git restore .', 'git push origin +main', 'git branch newname',
    'git diff --output=x', 'git diff --outp=x', 'git diff "--output=x"', 'git diff *', 'git -c core.pager=sh log',
    'ls; rm x', 'ls && rm x', 'ls | sh', 'echo x > f', 'echo $(rm x)', 'echo `rm x`', 'echo !!', 'ls\nrm x', 'ls\trm',
    'bash -c ls', 'cat .env', 'echo "open',
  ]) {
    assert.equal(isReadOnlyCommand(c), false, c);
  }
});

test('modes decide what runs without asking', () => {
  const run = (o) => evaluateAgentInput({ mode: 'smart', command: 'git status', complete: true, clean: true, ...o }).allow;
  assert.equal(run({}), true);
  assert.equal(run({ mode: 'strict' }), false);
  assert.equal(run({ mode: 'strict', remembered: true }), false);
  assert.equal(run({ command: 'rm -r src' }), false);
  assert.equal(run({ command: 'make build', remembered: true }), true);
  assert.equal(run({ clean: false }), false, 'busy or half-typed terminal');
  assert.equal(run({ complete: false }), false, 'text without Enter');
  assert.equal(run({ mode: 'free', command: 'rm -rf x' }), true);
  assert.equal(run({ mode: 'free', kind: 'ssh', command: 'rm -rf x' }), false);
  assert.equal(run({ mode: undefined, command: 'rm x' }), false);
  assert.equal(run({ command: '\x03' }), true);
  assert.equal(visibleCommand('a\x1b[2K\u202eb\r'), 'a\\x1b[2K\\u{202e}b⏎');
});

test('approval broker resolves, rejects, and times out; always needs canRemember', async () => {
  const broker = new ApprovalBroker({ timeoutMs: 80, noViewerMs: 20, hasViewer: () => true });
  const ask = (extra) => broker.request({ command: 'x', ...extra });
  const first = ask({ canRemember: false });
  const { id } = broker.list()[0];
  assert.equal(broker.decide(id, 'always'), false);
  assert.equal(broker.decide(id, 'once'), true);
  assert.equal(await first, 'once');
  const second = ask();
  broker.decide(broker.list()[0].id, 'reject');
  await assert.rejects(second, /rejected/);
  await assert.rejects(ask(), /did not answer/);
  const hidden = new ApprovalBroker({ timeoutMs: 500, noViewerMs: 10, hasViewer: () => false });
  await assert.rejects(hidden.request({ command: 'x' }), /not open/);
  assert.equal(broker.list().length, 0);
});

test('allow rules match an exact command in an exact directory', () => {
  const rules = new AllowRules(join(temp('sk-rules-'), 'rules.json'));
  rules.add('/p', '/p/a', 'make build');
  assert.equal(rules.has('/p', '/p/a', 'make build'), true);
  assert.equal(rules.has('/p', '/p/b', 'make build'), false);
  assert.equal(rules.has('/p', '/p/a', 'make build x'), false);
  assert.equal(rules.count(), 1);
  rules.clear();
  assert.equal(rules.count(), 0);
});

test('approval dialog focuses Reject and reports the choice', async () => {
  const { window } = new JSDOM('<body></body>');
  const calls = [];
  const dialog = createAgentApprovalDialog({ doc: window.document, armMs: 0, decide: async (id, d) => calls.push([id, d]) });
  const item = { id: '1', command: '<img src=x>', submit: true, canRemember: true, kind: 'local', cwd: '/w' };
  dialog.update([item]);
  const doc = window.document;
  assert.equal(doc.querySelector('.sk-approval-command').textContent, '<img src=x>');
  assert.equal(doc.querySelector('.sk-approval img'), null);
  assert.equal(doc.activeElement.textContent, 'Reject');
  doc.querySelector('[data-decision="once"]').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls, [['1', 'once']]);
  dialog.update([item]);
  assert.equal(dialog.isOpen(), false, 'an answered request is not shown again');
});

test('release self-update installs only a verified bundle and keeps local files', async () => {
  const build = temp('sk-bundle-');
  mkdirSync(join(build, 'dist'));
  writeFileSync(join(build, 'dist', 'app.html'), 'new');
  writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'sidekick', version: '9.0.0' }));
  writeFileSync(join(build, 'mcp_config.json'), 'from-release');
  const archive = join(temp('sk-arch-'), 'a.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', build, '.']);
  const bytes = readFileSync(archive);
  const asset = 'sidekick-linux-x64.tar.gz';
  const good = createHash('sha256').update(bytes).digest('hex');
  assert.equal(expectedChecksum(`${good}  ${asset}\n`, asset), good);

  const install = temp('sk-install-');
  mkdirSync(join(install, 'dist'));
  writeFileSync(join(install, 'dist', 'app.html'), 'old');
  writeFileSync(join(install, 'mcp_config.json'), 'local');
  const serve = (hash) => async (url) => new Response(url.endsWith('SHA256SUMS') ? `${hash}  ${asset}\n` : bytes);
  const options = { repoSlug: 'a/b', currentVersion: '1.0.0', isNewer: () => true, platform: 'linux', arch: 'x64' };

  await assert.rejects(applyReleaseUpdate(install, { ...options, fetchFn: serve('0'.repeat(64)) }), /Checksum mismatch/);
  assert.equal(readFileSync(join(install, 'dist', 'app.html'), 'utf-8'), 'old');

  const res = await applyReleaseUpdate(install, { ...options, fetchFn: serve(good) });
  assert.equal(res.updated, true);
  assert.equal(readFileSync(join(install, 'dist', 'app.html'), 'utf-8'), 'new');
  assert.equal(readFileSync(join(install, 'mcp_config.json'), 'utf-8'), 'local');
});

test('MCP: the agent cannot approve itself, split input is caught, and download needs a ticket', { timeout: 30000 }, async () => {
  const dataDir = temp('sk-ap-data-');
  const ws = temp('sk-ap-ws-');
  writeFileSync(join(ws, 'a.txt'), 'file-body');
  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'src/server.mjs', '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, SIDEKICK_APPROVAL_TIMEOUT_MS: '4000' },
  });
  let buf = '';
  let nextId = 1;
  const pending = new Map();
  const rejectAll = (reason) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    pending.clear();
  };
  child.on('exit', (code, signal) => rejectAll(new Error(`Server exited (${code ?? signal})`)));
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 10000);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  const waiting = async () => {
    for (let i = 0; i < 100; i++) {
      const list = (await call('sidekick_term_approval', { action: 'list' })).structuredContent.approvals;
      if (list.length) return list[0];
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('no approval request appeared');
  };
  const answerNext = async (decision) => call('sidekick_term_approval', { action: 'decide', id: (await waiting()).id, decision });

  try {
    await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const tools = (await rpc('tools/list')).result.tools;
    assert.deepEqual(tools.find((t) => t.name === 'sidekick_term_approval')._meta.ui.visibility, ['app']);
    assert.equal(tools.find((t) => t.name === 'sidekick_terminal').inputSchema.properties.confirmed, undefined);

    const runArgs = { action: 'run', workspace_path: ws, cwd: ws, command: 'touch made', confirmed: true };
    const rejected = call('sidekick_terminal', runArgs);
    await answerNext('reject');
    assert.match((await rejected).structuredContent.error, /rejected/);

    const opened = await call('sidekick_terminal', { action: 'open', workspace_path: ws, cwd: ws, forceNew: true });
    const sessionId = opened.structuredContent.sessionId;
    // half 1: text without Enter asks; half 2: a bare Enter asks too
    for (const input of ['rm a.txt', '\r']) {
      const sent = call('sidekick_terminal', { action: 'send_input', sessionId, input });
      assert.equal((await waiting()).command.length > 0, true);
      await answerNext('reject');
      assert.equal((await sent).isError, true);
    }

    const always = call('sidekick_terminal', { ...runArgs, command: 'node -e 1' });
    await answerNext('always');
    assert.ok(!(await always).isError);
    assert.ok(!(await call('sidekick_terminal', { ...runArgs, command: 'node -e 1' })).isError, 'remembered command runs directly');

    const server = (await call('sidekick_explorer', { action: 'file_server' })).structuredContent;
    assert.equal(server.token, undefined);
    const ticket = 'a'.repeat(32);
    assert.equal((await fetch(`${server.origin}/download?ticket=${ticket}`)).status, 401);
    await call('sidekick_explorer', { action: 'download_ticket', workspace: ws, relPaths: ['a.txt'], ticket });
    const res = await fetch(`${server.origin}/download?ticket=${ticket}`);
    assert.equal(await res.text(), 'file-body');
    assert.equal((await fetch(`${server.origin}/media?ticket=${ticket}`)).status, 401, 'a ticket opens nothing else');

    // Service actions use the same dialog; confirmed: true from the model changes nothing
    const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = new Promise((r) => victim.once('exit', r));
    try {
      assert.equal(tools.find((t) => t.name === 'sidekick_services_action').inputSchema.properties.confirmed, undefined);
      const killArgs = { action: 'kill_port', pid: victim.pid, confirmed: true };
      const refused = call('sidekick_services_action', killArgs);
      const asked = await waiting();
      assert.equal(asked.command, `kill -TERM ${victim.pid}`);
      assert.equal(asked.canRemember, false);
      await answerNext('reject');
      assert.match((await refused).structuredContent.error, /rejected/);
      assert.equal(victim.exitCode ?? victim.signalCode, null, 'still running after Reject');
      const allowed = call('sidekick_services_action', killArgs);
      await answerNext('once');
      assert.ok(!(await allowed).isError);
      await exited;
    } finally {
      victim.kill('SIGKILL');
    }
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    try { child.stdin.end(); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(ws, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
