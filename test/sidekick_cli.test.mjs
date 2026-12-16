import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { CLI_EXIT, parseCliArgs, runCli } from '../bin/sidekick-cli.mjs';
import { realPath as realpathSync } from '../src/shared.mjs';
import { TerminalManager } from '../src/terminal.mjs';
import {
  postIpcJson,
  readIpcEndpoints,
  removeIpcEndpoint,
  sendCliIpcRequest,
  writeIpcEndpoint,
} from '../src/terminal_ipc.mjs';

const execFileAsync = promisify(execFile);

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}
const skipDom = !JSDOM && 'jsdom not installed';

async function waitFor(pred, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
}

function runCliSubprocess(args, { env = process.env, cwd = process.cwd() } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'bin/sidekick-cli.mjs', ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf-8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf-8');
    });
    child.on('exit', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
}

function setupDom() {
  const html = `<!doctype html><html><body>
    <div id="workbenchContent">
      <main id="editorPane">
        <div id="termSash" hidden></div>
        <section id="terminalDrawer" hidden>
          <div id="termCompactTabs"></div>
          <button id="btnTermNew"></button>
          <button id="btnTermProfiles"></button>
          <button id="btnTermMore"></button>
          <button id="btnTermMax"></button>
          <button id="btnTermClose"></button>
          <div id="termViewport"></div>
          <aside id="termSidebar"></aside>
        </section>
      </main>
    </div>
  </body></html>`;
  const dom = new JSDOM(html, { pretendToBeVisual: true, url: 'http://localhost/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.HTMLCanvasElement.prototype.getContext = () => ({
    fillRect() {},
    clearRect() {},
    measureText: (t) => ({ width: String(t || '').length * 8 }),
    save() {},
    restore() {},
    scale() {},
    fillText() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    rect() {},
    clip() {},
    setTransform() {},
  });
  const g = globalThis;
  const saved = {};
  const set = (k, v) => {
    saved[k] = Object.getOwnPropertyDescriptor(g, k);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  };
  set('window', window);
  set('document', window.document);
  set('navigator', { platform: 'MacIntel', userAgent: 'Mac', clipboard: { writeText: async () => {} } });
  set('requestAnimationFrame', (fn) => setTimeout(fn, 0));
  set('cancelAnimationFrame', (id) => clearTimeout(id));
  set('ResizeObserver', undefined);
  set('WebSocket', class FakeWs {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => this.onopen?.());
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  });
  return {
    window,
    restore() {
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(g, k, d);
        else delete g[k];
      }
      window.close();
    },
  };
}

test('parseCliArgs parses terminal run/list/close/batch and rejects invalid combinations', () => {
  const runOpts = parseCliArgs([
    'terminal',
    'run',
    '--workspace=/tmp/ws',
    '--cwd',
    'svc-1',
    '--title',
    'auth',
    '--cmd',
    'npm run dev',
    '--replace',
    '--no-focus',
    '--json',
  ]);
  assert.equal(runOpts.action, 'run');
  assert.equal(runOpts.workspace, '/tmp/ws');
  assert.equal(runOpts.cwd, 'svc-1');
  assert.equal(runOpts.title, 'auth');
  assert.equal(runOpts.cmd, 'npm run dev');
  assert.equal(runOpts.replace, true);
  assert.equal(runOpts.focusDrawer, false);
  assert.equal(runOpts.json, true);

  const listOpts = parseCliArgs(['terminal', 'list', '-w', '/tmp/ws', '--json']);
  assert.equal(listOpts.action, 'list');
  assert.equal(listOpts.workspace, '/tmp/ws');
  assert.equal(listOpts.json, true);

  const closeOpts = parseCliArgs(['terminal', 'close', '--all', '--workspace', '/tmp/ws']);
  assert.equal(closeOpts.action, 'close');
  assert.equal(closeOpts.all, true);
  assert.equal(closeOpts.workspace, '/tmp/ws');

  const batchOpts = parseCliArgs(['terminal', 'batch', '-w', '/tmp/ws', '-f', 'tabs.json', '--replace', '--no-focus']);
  assert.equal(batchOpts.action, 'batch');
  assert.equal(batchOpts.file, 'tabs.json');
  assert.equal(batchOpts.replace, true);
  assert.equal(batchOpts.focusDrawer, false);

  assert.equal(parseCliArgs(['--help']).kind, 'help');
  assert.equal(parseCliArgs(['--version']).kind, 'version');

  assert.throws(() => parseCliArgs(['unknown']), /Unknown command/);
  assert.throws(() => parseCliArgs(['terminal', 'nope']), /Unknown terminal subcommand/);
  assert.throws(() => parseCliArgs(['terminal', 'run', '--cmd', 'ls']), /--workspace is required/);
  assert.throws(
    () => parseCliArgs(['terminal', 'run', '--workspace', '/tmp/ws', '--cmd', 'ls', '--task', 'dev']),
    /either --cmd or --task/i,
  );
  assert.throws(
    () => parseCliArgs(['terminal', 'run', '--workspace', '/tmp/ws']),
    /Either --cmd or --task is required/,
  );
  assert.throws(
    () => parseCliArgs(['terminal', 'close', '--session', 's1', '--all']),
    /exactly one/,
  );
  assert.throws(
    () => parseCliArgs(['terminal', 'close']),
    /exactly one/,
  );
  assert.throws(
    () => parseCliArgs(['terminal', 'batch', '--workspace', '/tmp/ws']),
    /--file is required/,
  );
  assert.throws(
    () => parseCliArgs(['terminal', 'run', '--workspace']),
    /Missing value/,
  );
});

test('IPC endpoint files enforce 0700/0600 permissions, ignore symlinks/loose modes, and return exit code 2 when inactive', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sk-ipc-perm-'));
  const ipcDir = join(root, 'ipc');
  try {
    const filePath = writeIpcEndpoint(
      { pid: process.pid, port: 41234, token: 'secret-token', dataDir: root, workspaces: [root] },
      { ipcDir },
    );
    assert.equal(statSync(ipcDir).mode & 0o777, 0o700);
    assert.equal(statSync(filePath).mode & 0o777, 0o600);
    assert.equal(readIpcEndpoints({ ipcDir }).length, 1);

    // Reject loose file permissions (e.g. 0644)
    chmodSync(filePath, 0o644);
    assert.equal(readIpcEndpoints({ ipcDir }).length, 0);
    chmodSync(filePath, 0o600);
    assert.equal(readIpcEndpoints({ ipcDir }).length, 1);

    // Reject symlinked IPC file
    const linkFile = join(ipcDir, '999999.json');
    symlinkSync(filePath, linkFile);
    assert.equal(lstatSync(linkFile).isSymbolicLink(), true);
    assert.equal(readIpcEndpoints({ ipcDir }).length, 1);
    rmSync(linkFile);

    // Stale dead PID file is cleaned up and triggers unavailable exit code 2
    removeIpcEndpoint({ pid: process.pid, ipcDir });
    writeIpcEndpoint(
      { pid: 999998, port: 41235, token: 'dead', dataDir: root },
      { ipcDir },
    );
    let errText = '';
    const code = await runCli(
      ['terminal', 'list'],
      {
        ipcDir,
        stdout: { write() {} },
        stderr: {
          write(s) {
            errText += s;
          },
        },
      },
    );
    assert.equal(code, CLI_EXIT.UNAVAILABLE);
    assert.match(errText, /Sidekick is not running/i);
    assert.equal(existsSync(join(ipcDir, '999998.json')), false);

    // Live PID pointing to closed port -> ECONNREFUSED -> exit code 2
    writeIpcEndpoint(
      { pid: process.pid, port: 65431, token: 'stale', dataDir: root },
      { ipcDir },
    );
    await assert.rejects(
      () => sendCliIpcRequest({ action: 'list' }, { ipcDir, timeoutMs: 2000 }),
      (err) => err?.exitCode === CLI_EXIT.UNAVAILABLE,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sidekick CLI end-to-end: run, task, cwd boundary, --replace, --no-focus, list, close, batch, and concurrent 7-service calls', { timeout: 45000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-cli-data-'));
  const ipcDir = join(dataDir, 'ipc');
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-cli-ws-')));
  const otherWsDir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-cli-other-')));
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-cli-out-')));

  writeFileSync(join(wsDir, 'package.json'), JSON.stringify({ name: 'cli-test', scripts: { hello: 'echo CLI_TASK_OK' } }));
  const svcDirs = [];
  for (let i = 1; i <= 7; i++) {
    const d = join(wsDir, `svc-${i}`);
    mkdirSync(d, { recursive: true });
    svcDirs.push(d);
  }

  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'src/server.mjs', '--data-dir', dataDir], {
    env: { ...process.env, SIDEKICK_IPC_DIR: ipcDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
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
    buf += chunk.toString('utf-8');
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
  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 15000);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const cliEnv = { ...process.env, SIDEKICK_IPC_DIR: ipcDir };

  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'cli-test', version: '1.0' },
    });

    // Wait for server IPC file to be published
    assert.ok(await waitFor(() => readIpcEndpoints({ ipcDir }).length === 1, 5000), 'Expected server IPC file');
    const [ep] = readIpcEndpoints({ ipcDir });

    // Reject unauthenticated HTTP request to /cli/terminal
    const unauth = await postIpcJson({ port: ep.port, token: 'wrong-token' }, { action: 'list' });
    assert.equal(unauth.status, 401);

    // Run real CLI subprocess with --cmd, relative --cwd, --no-focus, --json
    const run1 = await runCliSubprocess(
      [
        'terminal',
        'run',
        '--workspace',
        wsDir,
        '--cwd',
        'svc-1',
        '--title',
        'auth-service',
        '--cmd',
        'echo CLI_CMD_OK',
        '--no-focus',
        '--json',
      ],
      { env: cliEnv },
    );
    assert.equal(run1.code, 0, run1.stderr);
    const run1Json = JSON.parse(run1.stdout);
    assert.equal(run1Json.ok, true);
    assert.equal(run1Json.title, 'auth-service');
    assert.equal(run1Json.cwd, svcDirs[0]);
    assert.equal(run1Json.focusDrawer, false);
    const firstId = run1Json.sessionId;

    // Verify startup command actually ran (without waiting for AI approval dialog)
    await rpc('tools/call', {
      name: 'sidekick_settings',
      arguments: { action: 'save', settings: { agentTerminalMode: 'strict' } },
    });
    assert.ok(
      await waitFor(async () => {
        const l = await rpc('tools/call', { name: 'sidekick_terminal', arguments: { action: 'logs', sessionId: firstId } });
        return String(l.result?.structuredContent?.output || '').includes('CLI_CMD_OK');
      }, 15000),
      'CLI command must execute immediately without waiting for AI approval',
    );

    // Security boundary: --cwd outside workspace or traversal must fail with exit 1
    const badOutside = await runCliSubprocess(
      ['terminal', 'run', '--workspace', wsDir, '--cwd', outsideDir, '--cmd', 'pwd'],
      { env: cliEnv },
    );
    assert.equal(badOutside.code, 1);
    assert.match(badOutside.stderr, /inside the active workspace/i);

    const badTraversal = await runCliSubprocess(
      ['terminal', 'run', '--workspace', wsDir, '--cwd', '../outside', '--cmd', 'pwd'],
      { env: cliEnv },
    );
    assert.equal(badTraversal.code, 1);

    // Open same title in another workspace so we verify --replace is workspace-scoped
    const otherRun = await runCliSubprocess(
      ['terminal', 'run', '--workspace', otherWsDir, '--title', 'auth-service', '--cmd', 'echo OTHER_WS', '--json'],
      { env: cliEnv },
    );
    assert.equal(otherRun.code, 0, otherRun.stderr);
    const otherId = JSON.parse(otherRun.stdout).sessionId;

    // --replace closes old auth-service in wsDir, opens new one, leaves otherWsDir untouched
    const replaceRun = await runCliSubprocess(
      ['terminal', 'run', '--workspace', wsDir, '--title', 'auth-service', '--cmd', 'echo REPLACED_OK', '--replace', '--json'],
      { env: cliEnv },
    );
    assert.equal(replaceRun.code, 0, replaceRun.stderr);
    const replaceJson = JSON.parse(replaceRun.stdout);
    assert.deepEqual(replaceJson.replacedSessionIds, [firstId]);
    assert.notEqual(replaceJson.sessionId, firstId);

    // List scoped to wsDir should only show the replacement session, not firstId or otherId
    const listWs = await runCliSubprocess(['terminal', 'list', '--workspace', wsDir, '--json'], { env: cliEnv });
    assert.equal(listWs.code, 0, listWs.stderr);
    const listWsJson = JSON.parse(listWs.stdout);
    assert.equal(listWsJson.sessions.length, 1);
    assert.equal(listWsJson.sessions[0].sessionId, replaceJson.sessionId);
    assert.equal(listWsJson.sessions[0].status, 'running');
    assert.ok(listWsJson.sessions[0].pid);

    // Task execution via --task
    const taskRun = await runCliSubprocess(
      ['terminal', 'run', '--workspace', wsDir, '--task', 'hello', '--replace', '--json'],
      { env: cliEnv },
    );
    assert.equal(taskRun.code, 0, taskRun.stderr);
    const taskJson = JSON.parse(taskRun.stdout);
    assert.equal(taskJson.title, 'hello');
    assert.equal(taskJson.task, 'hello');

    // Close all in wsDir, leave otherId alive
    const closeWs = await runCliSubprocess(['terminal', 'close', '--all', '--workspace', wsDir, '--json'], { env: cliEnv });
    assert.equal(closeWs.code, 0, closeWs.stderr);
    assert.equal(JSON.parse(closeWs.stdout).closedCount, 2);

    // Idempotent close --all when 0 sessions match
    const closeEmpty = await runCliSubprocess(['terminal', 'close', '--all', '--workspace', wsDir, '--json'], { env: cliEnv });
    assert.equal(closeEmpty.code, 0);
    assert.equal(JSON.parse(closeEmpty.stdout).closedCount, 0);

    // Concurrent rapid 7-service CLI calls must succeed without race conditions
    const concurrentRuns = await Promise.all(
      svcDirs.map((cwd, idx) =>
        runCliSubprocess(
          [
            'terminal',
            'run',
            '--workspace',
            wsDir,
            '--cwd',
            cwd,
            '--title',
            `svc-${idx + 1}`,
            '--cmd',
            `echo CONCURRENT_${idx + 1}`,
            '--replace',
            '--json',
          ],
          { env: cliEnv },
        ),
      ),
    );
    const concurrentIds = new Set();
    for (let i = 0; i < 7; i++) {
      assert.equal(concurrentRuns[i].code, 0, concurrentRuns[i].stderr);
      const parsed = JSON.parse(concurrentRuns[i].stdout);
      assert.equal(parsed.title, `svc-${i + 1}`);
      concurrentIds.add(parsed.sessionId);
    }
    assert.equal(concurrentIds.size, 7);

    // Batch JSON call with --replace replaces all 7 tabs cleanly in one IPC call without hitting maxSessions (12)
    const batchFile = join(dataDir, 'services.json');
    writeFileSync(
      batchFile,
      JSON.stringify({
        replace: true,
        focusDrawer: false,
        tabs: svcDirs.map((cwd, idx) => ({
          title: `svc-${idx + 1}`,
          cwd,
          cmd: `echo BATCH_${idx + 1}`,
        })),
      }),
    );
    const batchRes = await runCliSubprocess(
      ['terminal', 'batch', '--workspace', wsDir, '--file', batchFile, '--json'],
      { env: cliEnv },
    );
    assert.equal(batchRes.code, 0, batchRes.stderr);
    const batchJson = JSON.parse(batchRes.stdout);
    assert.equal(batchJson.count, 7);
    for (let i = 0; i < 7; i++) {
      assert.equal(batchJson.tabs[i].replacedSessionIds.length, 1);
      assert.equal(batchJson.tabs[i].focusDrawer, false);
    }

    // Close by --title and --session
    const closeTitle = await runCliSubprocess(
      ['terminal', 'close', '--workspace', wsDir, '--title', 'svc-1', '--json'],
      { env: cliEnv },
    );
    assert.equal(closeTitle.code, 0, closeTitle.stderr);
    assert.equal(JSON.parse(closeTitle.stdout).closedCount, 1);

    const closeSession = await runCliSubprocess(
      ['terminal', 'close', '--session', otherId, '--json'],
      { env: cliEnv },
    );
    assert.equal(closeSession.code, 0, closeSession.stderr);
    assert.deepEqual(JSON.parse(closeSession.stdout).closedSessionIds, [otherId]);

    // Missing IPC dir returns exit code 2 on real subprocess too
    const noServer = await runCliSubprocess(
      ['terminal', 'list'],
      { env: { ...process.env, SIDEKICK_IPC_DIR: join(dataDir, 'missing-ipc') } },
    );
    assert.equal(noServer.code, CLI_EXIT.UNAVAILABLE);
    assert.match(noServer.stderr, /Sidekick is not running/i);

    // Ensure package.json bin entry points to an existing executable script
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8'));
    assert.equal(pkg.bin?.sidekick, './bin/sidekick-cli.mjs');
    const helpRes = await execFileAsync(process.execPath, ['bin/sidekick-cli.mjs', '--help']);
    assert.match(helpRes.stdout, /terminal run/);
  } finally {
    await runCliSubprocess(['terminal', 'close', '--all', '--workspace', wsDir, '--json'], { env: cliEnv }).catch(() => {});
    const exited = new Promise((r) => child.once('exit', r));
    try { child.stdin.end(); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(otherWsDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(outsideDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('Terminal Drawer UI handles --replace (close+open) and --no-focus events without racing syncWithServer', { skip: skipDom, timeout: 15000 }, async () => {
  const env = setupDom();
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sk-cli-ui-')));
  const tm = new TerminalManager();
  try {
    const esbuild = (await import('esbuild')).default;
    const bundled = await esbuild.build({
      entryPoints: [join(process.cwd(), 'src/ui/terminal_drawer.mjs')],
      bundle: true,
      format: 'esm',
      write: false,
      plugins: [
        {
          name: 'stub-xterm',
          setup(build) {
            build.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, (args) => ({
              path: args.path,
              namespace: 'stub-xterm',
            }));
            build.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, (args) => ({
              contents:
                args.path === '@xterm/xterm'
                  ? `export class Terminal {
                      constructor() { this.cols = 80; this.rows = 24; this.options = {}; }
                      loadAddon() {}
                      open(el) { el.innerHTML = '<div class="xterm"></div>'; }
                      write() {}
                      focus() {}
                      reset() {}
                      dispose() {}
                      hasSelection() { return false; }
                      attachCustomKeyEventHandler() {}
                      onData() {}
                    }`
                  : `export class FitAddon { fit() {} }`,
              loader: 'js',
            }));
          },
        },
      ],
    });
    const modUrl = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text, 'utf8').toString('base64')}`;
    const { createTerminalController } = await import(modUrl);

    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io' && a.action === 'list') {
          return {
            sessions: tm.listSessions(),
            closedSessionIds: tm.recentlyClosed(),
            agentEvents: tm.listAgentEvents(),
          };
        }
        if (name === 'sidekick_term_open') {
          const { wsUrl, ...rest } = await tm.openSession(a);
          return { ...rest, wsUrl: 'ws://x' };
        }
        return {};
      },
      getWorkspace: () => base,
      getWorkspaces: () => [base],
      getDefaultTerminalCwd: () => base,
      getSettings: () => ({}),
      showToast: () => {},
      onStateChange: () => {},
    });
    ctrl.mount();

    // Open initial tab with --no-focus -> drawer stays closed while tab is mounted
    const s1 = await tm.openSession({ kind: 'local', cwd: base, projectRoot: base, projectRoots: [base], forceNew: true, title: 'api', customTitle: true });
    const ev1 = tm.emitAgentEvent({ action: 'open', sessionId: s1.sessionId, title: 'api', customTitle: true, cwd: base, projectRoot: base, projectRoots: [base], focusDrawer: false, alive: true });
    await ctrl.applyAgentEvents([ev1]);
    assert.equal(ctrl.isOpen(), false);
    assert.equal(ctrl.hasSession(s1.sessionId), true);

    // Replace tab -> close s1 + open s2 in quick succession while syncWithServer runs concurrently
    tm.closeSession(s1.sessionId);
    const evClose = tm.emitAgentEvent({ action: 'close', sessionId: s1.sessionId });
    const s2 = await tm.openSession({ kind: 'local', cwd: base, projectRoot: base, projectRoots: [base], forceNew: true, title: 'api', customTitle: true });
    const ev2 = tm.emitAgentEvent({ action: 'open', sessionId: s2.sessionId, title: 'api', customTitle: true, cwd: base, projectRoot: base, projectRoots: [base], focusDrawer: true, alive: true });

    await Promise.all([
      ctrl.syncWithServer({ workspaces: [base] }),
      ctrl.applyAgentEvents([evClose, ev2]),
    ]);
    assert.equal(ctrl.hasSession(s1.sessionId), false);
    assert.equal(ctrl.hasSession(s2.sessionId), true);
    assert.equal(ctrl.getCounts().total, 1);
    assert.equal(ctrl.isOpen(), true);
  } finally {
    await tm.disposeAll();
    env.restore();
    await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
