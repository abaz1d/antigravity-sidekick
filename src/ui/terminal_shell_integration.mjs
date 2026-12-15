// VS Code terminal shell integration on the client side: reads the OSC 633 markers that VS Code's own
// shell scripts emit (vendor/vscode/shell-integration, injected by src/terminal.mjs) and draws what VS
// Code / Antigravity IDE draw from them:
//   - command decorations in the left gutter (blue dot = success, red ⊗ = failed, hollow = no status)
//     with a menu to rerun or copy the command / its output
//   - sticky scroll: the prompt + command line of the command whose output is on screen stays pinned
//     at the top of the terminal, click it to jump back to the command
//   - ⌘↑ / ⌘↓ scroll to the previous / next command
// Plus VS Code's web link detection (⌘-click opens a URL).

const MAX_STICKY_LINES = 5; // terminal.integrated.stickyScroll.maxLineCount
const DECORATION_MARGIN_LEFT = -17; // VS Code DecorationStyles.MarginLeft
const DECORATION_SIZE = 16; // VS Code DecorationStyles.DefaultDimension

/** Splits an OSC 633 payload ("E;cmd;nonce") into its code and arguments. */
export function parseOsc633(data) {
  const text = String(data ?? '');
  const parts = text.split(';');
  return { code: parts[0] || '', args: parts.slice(1) };
}

/** Undoes the escaping VS Code's scripts apply to P / E values: "\\\\" → "\", "\\xHH" → char. */
export function unescapeOscValue(value) {
  return String(value ?? '').replace(/\\(\\|x([0-9a-fA-F]{2}))/g, (_, all, hex) => (hex ? String.fromCharCode(parseInt(hex, 16)) : '\\'));
}

/** "Command executed 2 minutes ago and failed (Exit Code 1)" — VS Code's decoration hover text. */
export function describeCommandStatus(cmd, now = Date.now()) {
  if (!cmd?.finishedAt) return 'Command is running';
  const secs = Math.max(0, Math.round((now - cmd.finishedAt) / 1000));
  const ago =
    secs < 5
      ? 'now'
      : secs < 60
        ? `${secs} seconds ago`
        : secs < 3600
          ? `${Math.round(secs / 60)} minute${Math.round(secs / 60) === 1 ? '' : 's'} ago`
          : `${Math.round(secs / 3600)} hour${Math.round(secs / 3600) === 1 ? '' : 's'} ago`;
  if (typeof cmd.exitCode !== 'number') return `Command executed ${ago}`;
  return cmd.exitCode === 0 ? `Command executed ${ago}` : `Command executed ${ago} and failed (Exit Code ${cmd.exitCode})`;
}

/** Decoration look for a command, as VS Code picks it. */
export function decorationKind(cmd) {
  if (!cmd || !cmd.finishedAt || typeof cmd.exitCode !== 'number') return { cls: 'default', icon: 'circle-outline' };
  return cmd.exitCode === 0 ? { cls: 'success', icon: 'circle-filled' } : { cls: 'error', icon: 'error-small' };
}

// ---- Rendering buffer lines as HTML (for the sticky scroll overlay) ----

const ANSI_KEYS = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
];

/** The 256-color palette xterm uses: the theme's 16 ANSI colors, the 6×6×6 cube and the gray ramp. */
export function buildPalette(theme = {}) {
  const out = ANSI_KEYS.map((k) => theme[k] || '#808080');
  const steps = [0, 95, 135, 175, 215, 255];
  const hex = (n) => n.toString(16).padStart(2, '0');
  for (let i = 0; i < 216; i++) {
    out.push(`#${hex(steps[Math.floor(i / 36) % 6])}${hex(steps[Math.floor(i / 6) % 6])}${hex(steps[i % 6])}`);
  }
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10;
    out.push(`#${hex(v)}${hex(v)}${hex(v)}`);
  }
  return out;
}

const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Converts one xterm buffer line to HTML spans with the same colors and weights. */
export function bufferLineToHtml(line, cols, palette, { boldBright = true } = {}) {
  if (!line) return '';
  let cell;
  const runs = [];
  let lastNonSpace = -1;
  const width = Math.min(cols, line.length ?? cols);
  for (let x = 0; x < width; x++) {
    cell = line.getCell(x, cell);
    if (!cell) break;
    if (cell.getWidth() === 0) continue; // second half of a wide char
    const ch = cell.getChars() || ' ';
    let fg = null;
    let bg = null;
    const bold = Boolean(cell.isBold());
    if (cell.isFgRGB()) fg = `#${cell.getFgColor().toString(16).padStart(6, '0')}`;
    else if (cell.isFgPalette()) {
      let idx = cell.getFgColor();
      if (bold && boldBright && idx < 8) idx += 8;
      fg = palette[idx] || null;
    }
    if (cell.isBgRGB()) bg = `#${cell.getBgColor().toString(16).padStart(6, '0')}`;
    else if (cell.isBgPalette()) bg = palette[cell.getBgColor()] || null;
    if (cell.isInverse()) [fg, bg] = [bg || 'var(--sk-term-bg-color)', fg || 'var(--sk-term-fg-color)'];
    const style = [
      fg ? `color:${fg}` : '',
      bg ? `background:${bg}` : '',
      bold ? 'font-weight:bold' : '',
      cell.isItalic() ? 'font-style:italic' : '',
      cell.isDim() ? 'opacity:0.5' : '',
      cell.isUnderline() ? 'text-decoration:underline' : '',
      cell.isStrikethrough?.() ? 'text-decoration:line-through' : '',
    ]
      .filter(Boolean)
      .join(';');
    const prev = runs[runs.length - 1];
    if (prev && prev.style === style) prev.text += ch;
    else runs.push({ style, text: ch });
    if (ch.trim() || bg) lastNonSpace = runs.length - 1;
  }
  return runs
    .slice(0, lastNonSpace + 1)
    .map((r, i) => {
      const text = i === lastNonSpace ? r.text.replace(/\s+$/, '') : r.text;
      return r.style ? `<span style="${r.style}">${escHtml(text)}</span>` : escHtml(text);
    })
    .join('');
}

/** Text of buffer lines [from, to), wrapped rows joined like VS Code's "Copy Output". */
export function bufferRangeText(buffer, from, to) {
  const out = [];
  for (let y = Math.max(0, from); y < Math.min(to, buffer.length); y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && out.length) out[out.length - 1] += text;
    else out.push(text);
  }
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join('\n');
}

// ---- Links ----

const URL_RE = /\b(?:https?|ftp|file):\/\/[^\s"'`<>[\]{}|\\^]+/g;

/** URLs in a logical (unwrapped) line with their string offsets; trailing punctuation is dropped. */
export function findUrls(text) {
  const out = [];
  for (const m of String(text).matchAll(URL_RE)) {
    let url = m[0];
    // Keep a closing paren only when the URL opened one (Wikipedia style links)
    while (/[.,;:!?'")\]]$/.test(url)) {
      if (url.endsWith(')') && (url.match(/\(/g) || []).length >= (url.match(/\)/g) || []).length) break;
      url = url.slice(0, -1);
    }
    if (url.length > 8) out.push({ url, start: m.index, end: m.index + url.length });
  }
  return out;
}

/**
 * Wires shell integration, sticky scroll and links into one xterm instance.
 * `paneEl` is the element the xterm lives in; overlays are added there.
 */
export function attachShellIntegration(xterm, paneEl, {
  isMac = true,
  getTheme = () => ({}),
  getCellSize = null,
  onCwd = null,
  onCommandFinished = null,
  onRunningChange = null,
  openMenu = null,
  writeInput = null,
  copyText = null,
  openUrl = null,
} = {}) {
  const disposables = [];
  const commands = []; // finished commands, oldest first
  let current = null; // the prompt / command being typed or running
  let rich = false;
  let lastRunning = false;
  let lastRunningCmd = '';
  let stickyEl = null;
  let stickyKey = '';
  let stickyCmd = null;
  let frame = null;
  let disposed = false;
  const doc = () => paneEl.ownerDocument || globalThis.document;

  const buffer = () => xterm.buffer.active;
  const alive = (m) => Boolean(m && !m.isDisposed && m.line >= 0);

  function addDecoration(cmd) {
    if (!alive(cmd.promptMarker) || typeof xterm.registerDecoration !== 'function') return;
    cmd.decoration?.dispose();
    const deco = xterm.registerDecoration({ marker: cmd.promptMarker, layer: 'top' });
    if (!deco) return;
    cmd.decoration = deco;
    deco.onRender((el) => {
      const kind = decorationKind(cmd);
      el.className = `xterm-decoration xterm-decoration-top-layer terminal-command-decoration codicon codicon-${kind.icon}${kind.cls === 'success' ? '' : ` ${kind.cls}`}`;
      el.style.width = `${DECORATION_SIZE}px`;
      el.style.fontSize = `${DECORATION_SIZE}px`;
      el.style.marginLeft = `${DECORATION_MARGIN_LEFT}px`;
      const cellH = getCellSize?.()?.height;
      if (cellH) el.style.lineHeight = `${cellH}px`;
      el.setAttribute('role', kind.cls === 'default' ? 'presentation' : 'button');
      if (!el.dataset.skBound) {
        el.dataset.skBound = '1';
        el.addEventListener('mouseenter', () => {
          if (decorationKind(cmd).cls !== 'default') el.title = `${describeCommandStatus(cmd)}\nClick to show command actions`;
        });
        el.addEventListener('mousedown', (e) => e.stopPropagation());
        el.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (decorationKind(cmd).cls === 'default' || !openMenu) return;
          openMenu(e, commandMenuItems(cmd));
        });
      }
    });
  }

  function commandOutput(cmd) {
    if (!alive(cmd.executedMarker)) return '';
    const end = alive(cmd.endMarker) ? cmd.endMarker.line : buffer().length;
    return bufferRangeText(buffer(), cmd.executedMarker.line, end);
  }

  function commandMenuItems(cmd) {
    const items = [];
    if (cmd.commandLine && writeInput) items.push({ label: 'Rerun Command', onClick: () => writeInput(`${cmd.commandLine}\r`) });
    if (cmd.commandLine && copyText) items.push({ label: 'Copy Command', onClick: () => copyText(cmd.commandLine) });
    if (copyText) items.push({ label: 'Copy Output', onClick: () => copyText(commandOutput(cmd)) });
    return items;
  }

  function discard(cmd) {
    if (!cmd) return;
    cmd.decoration?.dispose();
    for (const m of [cmd.promptMarker, cmd.commandMarker, cmd.executedMarker, cmd.endMarker]) m?.dispose?.();
  }

  function notifyRunning() {
    const isRunning = Boolean(current?.executedMarker && !current?.finishedAt);
    const cmdLine = isRunning ? (current.commandLine || '') : '';
    if (isRunning === lastRunning && (!isRunning || cmdLine === lastRunningCmd)) return;
    lastRunning = isRunning;
    lastRunningCmd = cmdLine;
    onRunningChange?.(isRunning, cmdLine);
  }

  function handle(data) {
    const { code, args } = parseOsc633(data);
    switch (code) {
      case 'A': {
        if (current && !current.executedMarker) discard(current);
        else if (current) {
          // A prompt without a finish marker (the shell was interrupted): keep it, status unknown
          current.finishedAt = Date.now();
          current.endMarker = xterm.registerMarker(0);
          if (current.commandLine.trim()) {
            commands.push(current);
            addDecoration(current);
          } else discard(current);
        }
        current = { promptMarker: xterm.registerMarker(0), commandLine: '' };
        addDecoration(current); // hollow placeholder at the live prompt, as in VS Code
        break;
      }
      case 'B':
        if (current) current.commandMarker = xterm.registerMarker(0);
        break;
      case 'E':
        if (current) current.commandLine = unescapeOscValue(args[0] || '');
        break;
      case 'C':
        if (current) {
          current.executedMarker = xterm.registerMarker(0);
          current.startedAt = Date.now();
        }
        break;
      case 'D': {
        if (!current) break; // the first precmd of a shell reports before any prompt
        const cmd = current;
        current = null;
        cmd.endMarker = xterm.registerMarker(0);
        cmd.finishedAt = Date.now();
        const code2 = args[0] === undefined || args[0] === '' ? undefined : Number(args[0]);
        cmd.exitCode = Number.isFinite(code2) ? code2 : undefined;
        if (!cmd.commandLine.trim()) {
          discard(cmd); // an empty Enter is not a command
          break;
        }
        commands.push(cmd);
        while (commands.length > 500) discard(commands.shift());
        addDecoration(cmd);
        onCommandFinished?.(cmd);
        break;
      }
      case 'P': {
        const [key, ...rest] = (args.join(';') || '').split('=');
        const value = unescapeOscValue(rest.join('='));
        if (key === 'Cwd' && value) onCwd?.(value);
        if (key === 'HasRichCommandDetection') rich = /true/i.test(value);
        break;
      }
      default:
        break;
    }
    notifyRunning();
    scheduleSticky();
    return true;
  }

  if (xterm.parser?.registerOscHandler) disposables.push(xterm.parser.registerOscHandler(633, handle));

  // ---- Sticky scroll ----

  function liveCommands() {
    const list = commands.filter((c) => alive(c.promptMarker));
    if (current && alive(current.promptMarker) && current.executedMarker) list.push(current);
    return list;
  }

  /** The command whose output fills the top of the viewport while its own prompt is scrolled away. */
  function stickyCommand() {
    const buf = buffer();
    if (buf.type !== 'normal') return null;
    const top = buf.viewportY;
    const list = liveCommands();
    for (let i = list.length - 1; i >= 0; i--) {
      const cmd = list[i];
      const promptLine = cmd.promptMarker.line;
      if (promptLine >= top) continue;
      const endLine = alive(cmd.endMarker) ? cmd.endMarker.line : buf.length;
      if (endLine <= top) return null;
      const lines = stickyLineRange(cmd);
      // Do not cover the next prompt
      if (endLine - top <= lines.count) return null;
      return cmd;
    }
    return null;
  }

  function stickyLineRange(cmd) {
    const start = cmd.promptMarker.line;
    const lastCmdLine = alive(cmd.executedMarker)
      ? Math.max(start, cmd.executedMarker.line - 1)
      : alive(cmd.commandMarker)
        ? cmd.commandMarker.line
        : start;
    const from = Math.max(start, lastCmdLine - MAX_STICKY_LINES + 1);
    return { from, to: lastCmdLine, count: lastCmdLine - from + 1 };
  }

  function ensureStickyEl() {
    if (stickyEl) return stickyEl;
    stickyEl = doc().createElement('div');
    stickyEl.className = 'terminal-sticky-scroll';
    stickyEl.setAttribute('role', 'button');
    stickyEl.title = 'Navigate to command';
    stickyEl.innerHTML = '<div class="terminal-sticky-lines"></div><div class="hover-overlay"></div>';
    stickyEl.addEventListener('mousedown', (e) => e.preventDefault());
    stickyEl.addEventListener('click', () => {
      if (stickyCmd && alive(stickyCmd.promptMarker)) {
        xterm.scrollToLine(stickyCmd.promptMarker.line);
        xterm.focus();
      }
    });
    stickyEl.addEventListener('wheel', (e) => {
      // Let the wheel scroll the terminal underneath
      const viewport = paneEl.querySelector('.xterm-viewport');
      if (viewport) viewport.scrollTop += e.deltaY;
    }, { passive: true });
    paneEl.appendChild(stickyEl);
    return stickyEl;
  }

  function renderSticky() {
    frame = null;
    if (disposed) return;
    const cmd = stickyCommand();
    if (!cmd) {
      stickyCmd = null;
      stickyKey = '';
      if (stickyEl) stickyEl.classList.remove('visible');
      return;
    }
    const range = stickyLineRange(cmd);
    const buf = buffer();
    const key = `${range.from}:${range.to}:${xterm.cols}`;
    const el = ensureStickyEl();
    if (key !== stickyKey || stickyCmd !== cmd) {
      const palette = buildPalette(getTheme());
      const html = [];
      for (let y = range.from; y <= range.to; y++) {
        html.push(`<div class="terminal-sticky-line">${bufferLineToHtml(buf.getLine(y), xterm.cols, palette) || '&nbsp;'}</div>`);
      }
      el.querySelector('.terminal-sticky-lines').innerHTML = html.join('');
      stickyKey = key;
      stickyCmd = cmd;
    }
    const cell = getCellSize?.();
    const opts = xterm.options;
    el.style.fontFamily = opts.fontFamily;
    el.style.fontSize = `${opts.fontSize}px`;
    if (cell?.height) el.style.setProperty('--sk-term-cell-h', `${cell.height}px`);
    const theme = getTheme();
    el.style.setProperty('--sk-term-bg-color', theme.background || '');
    el.style.setProperty('--sk-term-fg-color', theme.foreground || '');
    el.style.top = `${xterm.element?.offsetTop || 0}px`;
    el.classList.add('visible');
  }

  function scheduleSticky() {
    if (frame || disposed) return;
    frame = (globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 16)))(renderSticky);
  }

  for (const ev of ['onScroll', 'onResize', 'onWriteParsed']) {
    if (typeof xterm[ev] === 'function') disposables.push(xterm[ev](() => scheduleSticky()));
  }
  if (xterm.buffer?.onBufferChange) disposables.push(xterm.buffer.onBufferChange(() => scheduleSticky()));

  // ---- ⌘↑ / ⌘↓ : scroll to previous / next command ----

  function promptLines() {
    const lines = liveCommands().map((c) => c.promptMarker.line);
    if (current && alive(current.promptMarker) && !current.executedMarker) lines.push(current.promptMarker.line);
    return [...new Set(lines)].sort((a, b) => a - b);
  }

  function scrollToCommand(dir) {
    const buf = buffer();
    const top = buf.viewportY;
    const lines = promptLines();
    if (!lines.length) return false;
    if (dir < 0) {
      const prev = [...lines].reverse().find((l) => l < top);
      if (prev === undefined) xterm.scrollToTop();
      else xterm.scrollToLine(prev);
    } else {
      const next = lines.find((l) => l > top);
      if (next === undefined || next > buf.baseY) xterm.scrollToBottom();
      else xterm.scrollToLine(next);
    }
    return true;
  }

  // ---- Web links (⌘-click), VS Code's TerminalUriLinkDetector ----

  let hoverEl = null;
  function showLinkHover(ev) {
    if (!hoverEl) {
      hoverEl = doc().createElement('div');
      hoverEl.className = 'term-link-hover';
      paneEl.appendChild(hoverEl);
    }
    hoverEl.textContent = `Follow link (${isMac ? 'cmd' : 'ctrl'} + click)`;
    const rect = paneEl.getBoundingClientRect();
    hoverEl.style.left = `${Math.max(4, ev.clientX - rect.left - 20)}px`;
    hoverEl.style.top = `${Math.max(4, ev.clientY - rect.top - 34)}px`;
    hoverEl.hidden = false;
  }
  function hideLinkHover() {
    if (hoverEl) hoverEl.hidden = true;
  }

  function logicalLine(y) {
    const buf = buffer();
    let start = y;
    while (start > 0 && buf.getLine(start)?.isWrapped) start--;
    let end = y;
    while (end + 1 < buf.length && buf.getLine(end + 1)?.isWrapped) end++;
    let text = '';
    for (let i = start; i <= end; i++) text += buf.getLine(i)?.translateToString(i === end) ?? '';
    return { start, end, text };
  }

  if (openUrl && typeof xterm.registerLinkProvider === 'function') {
    disposables.push(
      xterm.registerLinkProvider({
        provideLinks(bufferLineNumber, callback) {
          const y = bufferLineNumber - 1;
          const { start, text } = logicalLine(y);
          const cols = xterm.cols;
          const links = [];
          for (const m of findUrls(text)) {
            const sy = start + Math.floor(m.start / cols);
            const ey = start + Math.floor((m.end - 1) / cols);
            if (y < sy || y > ey) continue;
            links.push({
              range: { start: { x: (m.start % cols) + 1, y: sy + 1 }, end: { x: ((m.end - 1) % cols) + 1, y: ey + 1 } },
              text: m.url,
              decorations: { pointerCursor: false, underline: true },
              activate: (ev, url) => {
                if (isMac ? ev.metaKey : ev.ctrlKey) {
                  hideLinkHover();
                  openUrl(url);
                }
              },
              hover: (ev) => showLinkHover(ev),
              leave: () => hideLinkHover(),
            });
          }
          callback(links.length ? links : undefined);
        },
      }),
    );
  }

  return {
    get commands() {
      return commands;
    },
    get current() {
      return current;
    },
    get running() {
      return Boolean(current?.executedMarker && !current?.finishedAt);
    },
    get hasRichCommandDetection() {
      return rich;
    },
    scrollToCommand,
    refresh: scheduleSticky,
    clear() {
      for (const c of commands) discard(c);
      commands.length = 0;
      scheduleSticky();
    },
    dispose() {
      disposed = true;
      for (const d of disposables) {
        try {
          d?.dispose?.();
        } catch {}
      }
      for (const c of commands) discard(c);
      discard(current);
      stickyEl?.remove();
      hoverEl?.remove();
    },
  };
}
