import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  detectShellProfiles,
  normalizeProcessTitle,
  shellIntegrationInjection,
  TerminalManager,
} from '../src/terminal.mjs';
import {
  attachShellIntegration,
  bufferLineToHtml,
  bufferRangeText,
  buildPalette,
  decorationKind,
  describeCommandStatus,
  findUrls,
  parseOsc633,
  unescapeOscValue,
} from '../src/ui/terminal_shell_integration.mjs';
import { DEFAULT_SETTINGS, loadSettings, TERMINAL_THEMES } from '../src/ui/settings_view.mjs';

const ROOT = join(import.meta.dirname, '..');

// ---- Server: shell integration injection, process title, profiles ----

test('zsh gets a private ZDOTDIR with VS Code shell integration, like VS Code injects it', () => {
  const inj = shellIntegrationInjection('/bin/zsh', ['-l'], {
    env: { HOME: '/Users/me' },
    platform: 'darwin',
    tmpRoot: '/tmp/x',
    user: 'me',
    existsFn: () => true,
  });
  assert.deepEqual(inj.args, ['-il']);
  assert.equal(inj.env.ZDOTDIR, join('/tmp/x', 'me-sidekick-zsh'));
  assert.equal(inj.env.USER_ZDOTDIR, '/Users/me');
  assert.equal(inj.env.VSCODE_INJECTION, '1');
  assert.ok(inj.env.VSCODE_NONCE);
  assert.deepEqual(Object.keys(inj.files).sort(), ['.zlogin', '.zprofile', '.zshenv', '.zshrc']);
  // A user ZDOTDIR is kept as the place the user's own dotfiles load from
  const own = shellIntegrationInjection('/bin/zsh', [], { env: { ZDOTDIR: '/cfg/zsh', HOME: '/h' }, platform: 'darwin', existsFn: () => true });
  assert.equal(own.env.USER_ZDOTDIR, '/cfg/zsh');
  assert.deepEqual(own.args, ['-i']);
});

test('bash gets --init-file; unknown shells, extra args and Windows get no injection', () => {
  const bash = shellIntegrationInjection('/bin/bash', ['-l'], { platform: 'linux', existsFn: () => true, scriptsDir: '/s' });
  assert.deepEqual(bash.args, ['--init-file', join('/s', 'shellIntegration-bash.sh')]);
  assert.equal(bash.env.VSCODE_SHELL_LOGIN, '1');
  assert.equal(shellIntegrationInjection('/bin/sh', ['-l'], { platform: 'linux', existsFn: () => true }), null);
  assert.equal(shellIntegrationInjection('/bin/zsh', ['-c', 'ls'], { platform: 'darwin', existsFn: () => true }), null);
  assert.equal(shellIntegrationInjection('pwsh.exe', [], { platform: 'win32', existsFn: () => true }), null);
  assert.equal(shellIntegrationInjection('/bin/zsh', [], { platform: 'darwin', existsFn: () => false }), null);
});

test('the vendored shell integration scripts are VS Code\'s and speak OSC 633', () => {
  const dir = join(ROOT, 'vendor/vscode/shell-integration');
  for (const f of ['shellIntegration-rc.zsh', 'shellIntegration-env.zsh', 'shellIntegration-profile.zsh', 'shellIntegration-login.zsh', 'shellIntegration-bash.sh']) {
    assert.ok(existsSync(join(dir, f)), f);
  }
  const rc = readFileSync(join(dir, 'shellIntegration-rc.zsh'), 'utf-8');
  assert.match(rc, /633;A/);
  assert.match(rc, /633;D;%s/);
  assert.match(rc, /USER_ZDOTDIR\/\.zshrc/);
});

test('tab titles are the foreground process name, without path or login dash', () => {
  assert.equal(normalizeProcessTitle('-zsh'), 'zsh');
  assert.equal(normalizeProcessTitle('/usr/local/bin/node'), 'node');
  assert.equal(normalizeProcessTitle(''), '');
  assert.equal(normalizeProcessTitle(undefined), '');
});

test('shell profiles come from /etc/shells, one per shell name', () => {
  const exists = new Set(['/bin/zsh', '/bin/bash', '/bin/sh', '/opt/homebrew/bin/fish', '/usr/local/bin/bash']);
  const profiles = detectShellProfiles('darwin', (p) => exists.has(p), () => '# comment\n/bin/zsh\n/usr/local/bin/bash\n/opt/homebrew/bin/fish\n/bin/csh\n');
  assert.deepEqual(profiles.map((p) => p.name), ['zsh', 'bash', 'sh', 'fish']);
  assert.equal(profiles.find((p) => p.name === 'bash').path, '/bin/bash');
  assert.deepEqual(detectShellProfiles('win32'), []);
});

let pty = null;
try {
  pty = await import('node-pty');
  pty.spawn('/bin/sh', ['-c', 'true'], {}).kill();
} catch {
  pty = null;
}
const liveShell = ['/bin/zsh', '/usr/bin/zsh', '/bin/bash', '/usr/bin/bash'].find((p) => existsSync(p));

test(
  'a live local terminal emits VS Code command markers and renames its tab to the running process',
  { skip: !pty ? 'node-pty unavailable' : !liveShell ? 'no zsh or bash' : false, timeout: 20000 },
  async () => {
    const prevShell = process.env.SHELL;
    process.env.SHELL = liveShell;
    const cwd = mkdtempSync(join(tmpdir(), 'sidekick-si-'));
    const tm = new TerminalManager();
    try {
      const res = await tm.openSession({ kind: 'local', cwd, forceNew: true });
      assert.equal(res.shellIntegration, true);
      assert.ok(Array.isArray(res.profiles));
      const s = tm.sessions.get(res.sessionId);
      const output = () => s.chunks.map((c) => c.data).join('');
      const waitFor = async (pred, ms = 6000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (pred()) return true;
          await new Promise((r) => setTimeout(r, 50));
        }
        return false;
      };
      assert.ok(await waitFor(() => /\x1b\]633;B\x07/.test(output())), `prompt marker; output=${JSON.stringify(output())}`);
      tm.writeSession(res.sessionId, 'false\r');
      assert.ok(await waitFor(() => /\x1b\]633;D;1\x07/.test(output())), `exit code of a failed command; output=${JSON.stringify(output())}`);
      tm.writeSession(res.sessionId, 'sleep 2\r');
      assert.ok(await waitFor(() => tm.foregroundProcess(s) === 'sleep', 4000), `title while running, got ${s.processTitle}`);
      assert.ok(await waitFor(() => tm.foregroundProcess(s) !== 'sleep', 6000), 'title back to the shell');
    } finally {
      process.env.SHELL = prevShell;
      await tm.disposeAll();
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

// ---- Client: OSC 633 parsing, decorations, sticky scroll, links ----

test('OSC 633 payloads and escaped values decode like VS Code', () => {
  assert.deepEqual(parseOsc633('E;echo hi\\x3b false;nonce'), { code: 'E', args: ['echo hi\\x3b false', 'nonce'] });
  assert.equal(unescapeOscValue('echo hi\\x3b false'), 'echo hi; false');
  assert.equal(unescapeOscValue('C:\\\\Users'), 'C:\\Users');
  assert.deepEqual(parseOsc633('D'), { code: 'D', args: [] });
});

test('command decorations follow VS Code: blue success, red error, hollow without status', () => {
  assert.deepEqual(decorationKind({ finishedAt: 1, exitCode: 0 }), { cls: 'success', icon: 'circle-filled' });
  assert.deepEqual(decorationKind({ finishedAt: 1, exitCode: 2 }), { cls: 'error', icon: 'error-small' });
  assert.deepEqual(decorationKind({ finishedAt: 1 }), { cls: 'default', icon: 'circle-outline' });
  assert.deepEqual(decorationKind({}), { cls: 'default', icon: 'circle-outline' });
  assert.equal(describeCommandStatus({ finishedAt: 1000, exitCode: 1 }, 1000), 'Command executed now and failed (Exit Code 1)');
  assert.equal(describeCommandStatus({ finishedAt: 1, exitCode: 0 }, 120001), 'Command executed 2 minutes ago');
});

test('URLs are detected without trailing punctuation', () => {
  assert.deepEqual(
    findUrls('  ➜  Local:   http://localhost:4160/admin, see (https://example.com/a_(b)).').map((u) => u.url),
    ['http://localhost:4160/admin', 'https://example.com/a_(b)'],
  );
  assert.deepEqual(findUrls('no links here'), []);
});

function fakeCell(ch, { fg = null, fgRgb = null, bold = false } = {}) {
  return {
    getChars: () => ch,
    getWidth: () => 1,
    isBold: () => bold,
    isItalic: () => false,
    isDim: () => false,
    isUnderline: () => false,
    isInverse: () => false,
    isStrikethrough: () => false,
    isFgRGB: () => fgRgb !== null,
    isFgPalette: () => fg !== null,
    isBgRGB: () => false,
    isBgPalette: () => false,
    getFgColor: () => (fgRgb !== null ? fgRgb : fg),
    getBgColor: () => 0,
  };
}

function fakeLine(cells, { wrapped = false } = {}) {
  return {
    length: cells.length,
    isWrapped: wrapped,
    getCell: (x) => cells[x],
    translateToString: () => cells.map((c) => c.getChars()).join('').replace(/\s+$/, ''),
  };
}

test('buffer lines render as colored HTML for sticky scroll (bold → bright, trailing blanks trimmed)', () => {
  const palette = buildPalette(TERMINAL_THEMES.dark.theme);
  assert.equal(palette.length, 256);
  assert.equal(palette[2], '#0dbc79');
  const line = fakeLine([fakeCell('➜', { fg: 2, bold: true }), fakeCell(' '), fakeCell('a', { fgRgb: 0xff0000 }), fakeCell('<'), fakeCell(' '), fakeCell(' ')]);
  assert.equal(
    bufferLineToHtml(line, 6, palette),
    '<span style="color:#23d18b;font-weight:bold">➜</span> <span style="color:#ff0000">a</span>&lt;',
  );
});

test('Copy Output joins wrapped rows and drops trailing blank lines', () => {
  const buf = {
    length: 4,
    getLine: (y) => [fakeLine([fakeCell('a'), fakeCell('b')]), fakeLine([fakeCell('c')], { wrapped: true }), fakeLine([fakeCell('d')]), fakeLine([fakeCell(' ')])][y],
  };
  assert.equal(bufferRangeText(buf, 0, 4), 'abc\nd');
});

/** Minimal xterm stand-in: OSC handler, markers that follow the cursor line, decorations. */
function fakeXterm() {
  const handlers = {};
  const decorations = [];
  const term = {
    cursorLine: 0,
    cols: 80,
    options: { fontFamily: 'Menlo', fontSize: 12, theme: TERMINAL_THEMES.dark.theme },
    buffer: { active: { type: 'normal', viewportY: 0, baseY: 0, length: 1, getLine: () => fakeLine([fakeCell('x')]) } },
    parser: { registerOscHandler: (id, fn) => ((handlers[id] = fn), { dispose() {} }) },
    registerMarker() {
      const line = term.cursorLine;
      return { line, isDisposed: false, dispose() { this.isDisposed = true; } };
    },
    registerDecoration(opts) {
      const d = { opts, disposed: false, render: null, onRender: (fn) => (d.render = fn), dispose() { d.disposed = true; } };
      decorations.push(d);
      return d;
    },
    scrolledTo: null,
    scrollToLine(l) {
      term.scrolledTo = l;
    },
    scrollToTop() {
      term.scrolledTo = 'top';
    },
    scrollToBottom() {
      term.scrolledTo = 'bottom';
    },
    focus() {},
    osc: (data) => handlers[633](data),
  };
  return { term, decorations };
}

test('shell integration tracks commands, decorates them and scrolls between them', () => {
  const { term, decorations } = fakeXterm();
  const pane = { ownerDocument: null, appendChild() {}, querySelector: () => null };
  let cwd = null;
  const runningEvents = [];
  const si = attachShellIntegration(term, pane, {
    onCwd: (c) => (cwd = c),
    onRunningChange: (running, cmd) => runningEvents.push([running, cmd]),
    getTheme: () => term.options.theme,
  });

  // first precmd reports D before any prompt: ignored
  term.osc('D');
  term.osc('P;Cwd=/Users/me/web\\x3bapp');
  assert.equal(cwd, '/Users/me/web;app');

  const run = (line, cmd, code, outLines = 1) => {
    term.cursorLine = line;
    term.osc('A');
    term.osc('B');
    term.osc(`E;${cmd};nonce`);
    term.cursorLine = line + 1;
    term.osc('C');
    term.cursorLine = line + 1 + outLines;
    term.osc(code === undefined ? 'D' : `D;${code}`);
  };
  run(0, 'echo hi\\x3b false', 1);
  run(2, 'ls', 0, 5);
  // An empty Enter is not a command
  run(8, '', undefined, 0);

  assert.deepEqual(si.commands.map((c) => [c.commandLine, c.exitCode, c.promptMarker.line]), [
    ['echo hi; false', 1, 0],
    ['ls', 0, 2],
  ]);
  const live = decorations.filter((d) => !d.disposed);
  assert.equal(live.length, 2);

  // Rendering a decoration gives VS Code's classes and gutter placement
  const el = { className: '', style: {}, dataset: {}, setAttribute() {}, addEventListener() {} };
  live[0].render(el);
  assert.match(el.className, /terminal-command-decoration codicon codicon-error-small error/);
  assert.equal(el.style.marginLeft, '-17px');

  // ⌘↑ from the bottom goes to the previous prompt above the viewport top
  term.buffer.active.viewportY = 5;
  term.buffer.active.baseY = 5;
  term.buffer.active.length = 20;
  assert.equal(si.scrollToCommand(-1), true);
  assert.equal(term.scrolledTo, 2);
  term.buffer.active.viewportY = 2;
  si.scrollToCommand(-1);
  assert.equal(term.scrolledTo, 0);
  term.buffer.active.viewportY = 0;
  si.scrollToCommand(1);
  assert.equal(term.scrolledTo, 2);

  // Command running transitions: C -> running, D -> idle, A interrupting C -> idle
  assert.equal(si.running, false);
  term.cursorLine = 10;
  term.osc('A');
  term.osc('B');
  term.osc('E;npm run dev;nonce');
  assert.equal(si.running, false);
  term.osc('C');
  assert.equal(si.running, true);
  term.osc('A'); // interrupted without D
  assert.equal(si.running, false);
  assert.deepEqual(runningEvents, [
    [true, 'echo hi; false'],
    [false, ''],
    [true, 'ls'],
    [false, ''],
    [true, ''],
    [false, ''],
    [true, 'npm run dev'],
    [false, ''],
  ]);
  si.dispose();
});

// ---- Settings ----

test('terminal defaults match VS Code on macOS and old 12.5px settings move to 12px once', () => {
  assert.equal(DEFAULT_SETTINGS.terminalFontSize, 12);
  assert.equal(DEFAULT_SETTINGS.terminalShellIntegration, true);
  const store = (obj) => ({ getItem: (k) => (k === 'sidekick:settings' ? JSON.stringify(obj) : null) });
  assert.equal(loadSettings(store({ terminalFontSize: 12.5, settingsVersion: 2 })).terminalFontSize, 12);
  assert.equal(loadSettings(store({ terminalFontSize: 12.5, settingsVersion: 3 })).terminalFontSize, 12.5);
  assert.equal(loadSettings(store({ terminalFontSize: 14, settingsVersion: 2 })).terminalFontSize, 14);
  // Dark Modern terminal colors from VS Code's terminalColorRegistry
  const dark = TERMINAL_THEMES.dark.theme;
  assert.equal(dark.background, '#181818');
  assert.equal(dark.green, '#0dbc79');
  assert.equal(dark.brightBlack, '#666666');
});

async function loadUiModule(relPath) {
  const esbuild = (await import('esbuild')).default;
  const out = await esbuild.build({
    entryPoints: [join(ROOT, relPath)],
    bundle: true,
    format: 'esm',
    write: false,
    plugins: [
      {
        name: 'stub-xterm',
        setup(build) {
          build.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, (a) => ({ path: a.path, namespace: 'stub' }));
          build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export class Terminal {}; export class FitAddon {}', loader: 'js' }));
        },
      },
    ],
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('terminal tabs, keybindings and xterm options follow VS Code', async () => {
  const m = await loadUiModule('src/ui/terminal_drawer.mjs');
  assert.deepEqual([0, 1, 2].map((i) => m.splitPrefix(i, 3)), ['┌', '├', '└']);
  assert.equal(m.splitPrefix(0, 1), '');
  assert.equal(m.terminalLabel({ title: 'zsh', processTitle: 'node' }), 'node');
  assert.equal(m.terminalLabel({ title: 'zsh', processTitle: '' }), 'zsh');

  const key = (k, mods = {}) => ({ key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });
  assert.equal(m.terminalKeybindingFor(key('k', { metaKey: true }), true), 'clear');
  assert.equal(m.terminalKeybindingFor(key('ArrowUp', { metaKey: true }), true), 'prevCommand');
  assert.equal(m.terminalKeybindingFor(key('ArrowDown', { metaKey: true }), true), 'nextCommand');
  assert.equal(m.terminalKeybindingFor(key('\\', { metaKey: true }), true), 'split');
  assert.equal(m.terminalKeybindingFor(key('c', { metaKey: true }), true), null);
  assert.equal(m.terminalKeybindingFor(key('ArrowUp', { ctrlKey: true }), true), null);
  assert.equal(m.terminalKeybindingFor(key('ArrowUp', { ctrlKey: true }), false), 'prevCommand');
  assert.equal(m.terminalKeybindingFor({ ...key('%', { ctrlKey: true, shiftKey: true }), code: 'Digit5' }, false), 'split');
  assert.equal(m.terminalKeybindingFor(key('k', { ctrlKey: true }), false), null);

  const opts = m.vscodeXtermOptions({}, { mac: true });
  assert.equal(opts.fontFamily, "Menlo, Monaco, 'Courier New', monospace");
  assert.equal(opts.fontSize, 12);
  assert.equal(opts.lineHeight, 1);
  assert.equal(opts.minimumContrastRatio, 4.5);
  assert.equal(opts.cursorInactiveStyle, 'outline');
  assert.equal(opts.wordSeparator, " ()[]{}',\"`─‘’“”|");
  assert.equal(m.vscodeXtermOptions({ terminalFontSize: 14 }, { mac: true }).fontSize, 14);

  // Local terminal running indicator helpers
  assert.equal(m.isTerminalCommandRunning({ alive: true, processTitle: 'zsh', commandRunning: false }), false);
  assert.equal(m.isTerminalCommandRunning({ alive: true, processTitle: 'node', commandRunning: false }), true);
  assert.equal(m.isTerminalCommandRunning({ alive: true, processTitle: 'zsh', commandRunning: true, runningCommand: 'npm test' }), true);
  assert.equal(m.isTerminalCommandRunning({ alive: false, processTitle: 'node', commandRunning: true }), false);
  assert.equal(m.terminalRunningTitle({ alive: true, processTitle: 'zsh', commandRunning: true, runningCommand: 'npm test' }), 'Running: npm test');
  assert.equal(m.terminalRunningTitle({ alive: true, processTitle: 'vite', commandRunning: false }), 'Running: vite');
});

test('SSH tab activity indicator filters echoes and prioritizes connection/streaming/unread states', async () => {
  const ssh = await loadUiModule('src/ui/ssh_tab.mjs');
  const t0 = 1_000_000;
  // Typing echo shortly after user input is ignored
  assert.equal(ssh.isMeaningfulSshOutput('a', { now: t0 + 50, lastInputAt: t0 }), false);
  assert.equal(ssh.isMeaningfulSshOutput('\x1b[Kls', { now: t0 + 50, lastInputAt: t0 }), false);
  // Output with newline, long chunk, or output long after input is meaningful
  assert.equal(ssh.isMeaningfulSshOutput('a', { now: t0 + 500, lastInputAt: t0 }), true);
  assert.equal(ssh.isMeaningfulSshOutput('[vite-plugin-svelte] building...\n', { now: t0 + 40, lastInputAt: t0 }), true);

  assert.equal(ssh.getSshTabIndicator({ ssh: { unread: false, panes: [{ alive: true, sshState: 'connected', streaming: false }] } }), null);
  assert.equal(ssh.getSshTabIndicator({ ssh: { unread: true, panes: [{ alive: true, sshState: 'connected', streaming: true }] } }).state, 'streaming');
  assert.equal(ssh.getSshTabIndicator({ ssh: { unread: false, panes: [{ alive: true, sshState: 'connecting', streaming: false }] } }).state, 'connecting');
  assert.equal(ssh.getSshTabIndicator({ ssh: { unread: true, panes: [{ alive: true, sshState: 'connected', streaming: false }] } }).state, 'unread');
  assert.equal(ssh.getSshTabIndicator({ ssh: { unread: false, panes: [{ alive: false, sshState: 'disconnected', streaming: false }] } }).state, 'disconnected');
  assert.equal(ssh.getSshTabIndicator({ ssh: { unread: false, panes: [{ alive: false, sshState: 'failed', streaming: false }] } }).state, 'failed');
});
