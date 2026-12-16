import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { realPath as realpathSync } from '../src/shared.mjs';
import { TerminalManager, detectDestructiveCommand } from '../src/terminal.mjs';

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}

let pty = null;
try {
  pty = await import('node-pty');
  pty.spawn('/bin/sh', ['-c', 'true'], {}).kill();
} catch {
  pty = null;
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

test('detectDestructiveCommand flags high-risk commands and allows safe ones', () => {
  for (const safe of [
    'npm run dev',
    'npm test',
    'make build',
    'git status',
    'git commit -m "fix: cleanup"',
    'rm -f build.log',
    'docker compose up -d',
    'SELECT * FROM users;',
  ]) {
    assert.equal(detectDestructiveCommand(safe), null, `Expected safe command: ${safe}`);
  }

  for (const risky of [
    'rm -rf /',
    'rm -rf ./dist',
    'sudo rm -r /var/tmp/x',
    'git reset --hard HEAD~1',
    'git push origin main --force',
    'git clean -fdx',
    'DROP DATABASE prod;',
    'TRUNCATE TABLE sessions;',
    'docker system prune -af',
    'kubectl delete pod my-pod',
  ]) {
    const res = detectDestructiveCommand(risky);
    assert.ok(res?.risky, `Expected risky command to be flagged: ${risky}`);
  }
});

test('TerminalManager supports customTitle, local startupCommand, readSessionLogs, and /events WS push', { timeout: 25000 }, async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'sk-term-mgr-')));
  const tm = new TerminalManager();
  const { WebSocket } = await import('ws');
  let controlWs = null;
  try {
    const wsInfo = await tm.ensureWsServer();
    const controlUrl = tm.getControlWsUrl();
    assert.ok(controlUrl && controlUrl.includes('/events?token='));

    const received = [];
    controlWs = new WebSocket(controlUrl);
    await new Promise((resolve, reject) => {
      controlWs.once('open', resolve);
      controlWs.once('error', reject);
    });
    controlWs.on('message', (raw) => {
      received.push(JSON.parse(raw.toString('utf-8')));
    });

    const opened = await tm.openSession({
      kind: 'local',
      cwd,
      projectRoot: cwd,
      projectRoots: [cwd],
      forceNew: true,
      title: 'auth-service',
      customTitle: true,
      startupCommand: 'echo SIDEKICK_STARTUP_OK',
    });
    assert.equal(opened.title, 'auth-service');
    assert.equal(opened.customTitle, true);

    const emitted = tm.emitAgentEvent({
      action: 'open',
      sessionId: opened.sessionId,
      title: opened.title,
      customTitle: true,
      cwd,
      projectRoot: cwd,
      projectRoots: [cwd],
      focusDrawer: true,
      alive: true,
    });
    assert.ok(await waitFor(() => received.some((m) => m.type === 'agent_terminal' && m.event?.seq === emitted.seq), 3000));

    assert.ok(
      await waitFor(() => tm.readSessionLogs(opened.sessionId, 50).output.includes('SIDEKICK_STARTUP_OK'), 15000),
      'Expected startupCommand output in readSessionLogs',
    );
    const logs = tm.readSessionLogs(opened.sessionId, 20);
    assert.equal(logs.sessionId, opened.sessionId);
    assert.equal(logs.title, 'auth-service');
    assert.equal(logs.customTitle, true);
    assert.ok(logs.output.includes('SIDEKICK_STARTUP_OK'));
  } finally {
    try {
      controlWs?.close();
    } catch {}
    await tm.disposeAll();
    await rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('MCP stdio exposes sidekick_terminal with open/run/list/send_input/logs/close, batch 7 services, task resolution, and security guardrails', { timeout: 45000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sk-mcp-term-data-'));
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-mcp-term-ws-')));
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'sk-mcp-term-out-')));

  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'src/server.mjs', '--data-dir', dataDir], {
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

  try {
    await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    });

    const toolsRes = await rpc('tools/list');
    const termTool = (toolsRes.result?.tools || []).find((t) => t.name === 'sidekick_terminal');
    assert.ok(termTool, 'Expected sidekick_terminal to be registered');
    assert.equal(termTool._meta?.ui?.visibility, undefined, 'sidekick_terminal must be model-visible');

    // open_sidekick supports terminal: true and view: "terminal"
    const openFlagRes = await rpc('tools/call', {
      name: 'open_sidekick',
      arguments: { workspace_path: wsDir, terminal: true },
    });
    assert.ok(!openFlagRes.result?.isError);
    assert.equal(openFlagRes.result?.structuredContent?.initialTerminal, true);

    const openViewRes = await rpc('tools/call', {
      name: 'open_sidekick',
      arguments: { workspace_path: wsDir, view: 'terminal' },
    });
    assert.ok(!openViewRes.result?.isError);
    assert.equal(openViewRes.result?.structuredContent?.initialTerminal, true);
    assert.equal(openViewRes.result?.structuredContent?.initialView, null);

    // Prepare workspace with tasks (package.json, Makefile) and 7 microservice folders
    writeFileSync(join(wsDir, 'package.json'), JSON.stringify({ name: 'mono', scripts: { hello: 'echo PKG_TASK_OK' } }));
    writeFileSync(join(wsDir, 'Makefile'), 'ping:\n\t@echo MAKE_TASK_OK\n');
    const svcDirs = [];
    for (let i = 1; i <= 7; i++) {
      const d = join(wsDir, `svc-${i}`);
      mkdirSync(d, { recursive: true });
      svcDirs.push(d);
    }

    // Security guardrail: reject cwd outside workspace or traversal
    const outsideRes = await rpc('tools/call', {
      name: 'sidekick_terminal',
      arguments: { action: 'open', workspace_path: wsDir, cwd: outsideDir },
    });
    assert.equal(outsideRes.result?.isError, true);

    const traversalRes = await rpc('tools/call', {
      name: 'sidekick_terminal',
      arguments: { action: 'open', workspace_path: wsDir, cwd: '../outside' },
    });
    assert.equal(traversalRes.result?.isError, true);

    // Approval flow is covered in agent_policy.test.mjs; the rest of this test exercises the terminal itself
    const freeRes = await rpc('tools/call', {
      name: 'sidekick_settings',
      arguments: { action: 'save', settings: { agentTerminalMode: 'free' } },
    });
    assert.ok(!freeRes.result?.isError);

    // Task execution from package.json
    const taskRes = await rpc('tools/call', {
      name: 'sidekick_terminal',
      arguments: { action: 'run', workspace_path: wsDir, cwd: wsDir, task: 'hello', title: 'pkg-hello' },
    });
    assert.ok(!taskRes.result?.isError, taskRes.result?.structuredContent?.error);
    const taskSid = taskRes.result?.structuredContent?.sessionId;
    assert.ok(taskSid);
    assert.equal(taskRes.result?.structuredContent?.title, 'pkg-hello');

    assert.ok(
      await waitFor(async () => {
        const l = await rpc('tools/call', { name: 'sidekick_terminal', arguments: { action: 'logs', sessionId: taskSid, tail: 50 } });
        return String(l.result?.structuredContent?.output || '').includes('PKG_TASK_OK');
      }, 15000),
      'Expected package.json task output in terminal logs',
    );

    // Safe send_input works
    const sendRes = await rpc('tools/call', {
      name: 'sidekick_terminal',
      arguments: { action: 'send_input', sessionId: taskSid, input: 'echo SENT_INPUT_OK', submit: true },
    });
    assert.ok(!sendRes.result?.isError);
    assert.ok(
      await waitFor(async () => {
        const l = await rpc('tools/call', { name: 'sidekick_terminal', arguments: { action: 'logs', sessionId: taskSid } });
        return String(l.result?.structuredContent?.output || '').includes('SENT_INPUT_OK');
      }, 12000),
    );

    // close without sessionId must fail
    const closeNoIdRes = await rpc('tools/call', {
      name: 'sidekick_terminal',
      arguments: { action: 'close' },
    });
    assert.equal(closeNoIdRes.result?.isError, true);

    // Close taskSid so we have clean capacity for 7 batch microservices
    const closeOkRes = await rpc('tools/call', {
      name: 'sidekick_terminal',
      arguments: { action: 'close', sessionId: taskSid },
    });
    assert.ok(!closeOkRes.result?.isError);
    assert.equal(closeOkRes.result?.structuredContent?.closed, true);

    // Batch run 7 microservices concurrently with distinct title and cwd
    const batchResults = await Promise.all(
      svcDirs.map((cwd, idx) =>
        rpc('tools/call', {
          name: 'sidekick_terminal',
          arguments: {
            action: 'run',
            workspace_path: wsDir,
            cwd,
            title: `svc-${idx + 1}`,
            command: `echo SERVICE_${idx + 1}_READY`,
          },
        }),
      ),
    );
    const batchIds = new Set();
    for (let i = 0; i < 7; i++) {
      const r = batchResults[i];
      assert.ok(!r.result?.isError, `Batch #${i + 1} failed: ${r.result?.structuredContent?.error}`);
      const sc = r.result.structuredContent;
      assert.equal(sc.title, `svc-${i + 1}`);
      assert.equal(sc.cwd, svcDirs[i]);
      batchIds.add(sc.sessionId);
    }
    assert.equal(batchIds.size, 7, 'All 7 microservice calls must produce 7 distinct sessions');

    const listRes = await rpc('tools/call', {
      name: 'sidekick_terminal',
      arguments: { action: 'list' },
    });
    assert.ok(!listRes.result?.isError);
    const listed = listRes.result?.structuredContent?.sessions || [];
    for (const id of batchIds) {
      const match = listed.find((s) => s.id === id);
      assert.ok(match, `Expected session ${id} in list`);
      assert.equal(match.status, 'running');
      assert.ok(match.pid);
    }
  } finally {
    const exited = new Promise((r) => child.once('exit', r));
    try { child.stdin.end(); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(outsideDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('Terminal Drawer UI automatically renders 7 batch agent tabs with custom titles and detaches on close event', { skip: skipDom, timeout: 15000 }, async () => {
  const env = setupDom();
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sk-agent-ui-')));
  const svcDirs = [];
  for (let i = 1; i <= 7; i++) {
    const d = join(base, `svc-${i}`);
    mkdirSync(d, { recursive: true });
    svcDirs.push(d);
  }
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
    const { createTerminalController, terminalLabel } = await import(modUrl);

    assert.equal(terminalLabel({ title: 'auth-service', customTitle: true, processTitle: 'node' }), 'auth-service');
    assert.equal(terminalLabel({ title: 'zsh', customTitle: false, processTitle: 'node' }), 'node');

    const ctrl = createTerminalController({
      callTool: async (name, a) => {
        if (name === 'sidekick_term_io') {
          if (a.action === 'list') {
            return {
              sessions: tm.listSessions(),
              closedSessionIds: tm.recentlyClosed(),
              agentEvents: tm.listAgentEvents(),
            };
          }
          if (a.action === 'close') {
            tm.closeSession(a.sessionId);
            return {};
          }
          return {};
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
    assert.equal(ctrl.isOpen(), false);

    // Spawn 7 backend sessions and emit agent events (simulating batch AI calls while UI is open)
    const events = [];
    for (let i = 0; i < 7; i++) {
      const s = await tm.openSession({
        kind: 'local',
        cwd: svcDirs[i],
        projectRoot: base,
        projectRoots: [base],
        forceNew: true,
        title: `svc-${i + 1}`,
        customTitle: true,
      });
      events.push(
        tm.emitAgentEvent({
          action: 'open',
          sessionId: s.sessionId,
          title: `svc-${i + 1}`,
          customTitle: true,
          cwd: svcDirs[i],
          projectRoot: base,
          projectRoots: [base],
          focusDrawer: true,
          alive: true,
        }),
      );
    }

    await ctrl.applyAgentEvents(events);
    assert.equal(ctrl.isOpen(), true);
    assert.equal(ctrl.getCounts().total, 7);
    assert.equal(ctrl.getCounts().groups, 7);

    const sidebarText = document.getElementById('termSidebar').textContent;
    for (let i = 1; i <= 7; i++) {
      assert.ok(sidebarText.includes(`svc-${i}`), `Expected tab svc-${i} in Terminal Drawer sidebar`);
    }

    // Close one session via agent event -> tab detaches immediately
    const victimId = events[0].sessionId;
    tm.closeSession(victimId);
    const closeEv = tm.emitAgentEvent({ action: 'close', sessionId: victimId });
    await ctrl.applyAgentEvents([closeEv]);
    assert.equal(ctrl.hasSession(victimId), false);
    assert.equal(ctrl.getCounts().total, 6);
  } finally {
    await tm.disposeAll();
    env.restore();
    await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
