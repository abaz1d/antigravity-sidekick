import { ci } from './codicons.mjs';

/**
 * Format an SSH host entry as an OpenSSH ~/.ssh/config Host block.
 */
export function formatHostSshConfig(host) {
  if (!host) return '';
  const clean = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
  const hostname = clean(host.hostname);
  const alias = clean(host.sshAlias || host.label || hostname || 'host').replace(/\s+/g, '-');
  const lines = [`Host ${alias}`];
  if (hostname) lines.push(`  HostName ${hostname}`);
  const user = clean(host.username);
  if (user) lines.push(`  User ${user}`);
  const port = Number(host.port);
  if (Number.isInteger(port) && port > 0 && port !== 22) lines.push(`  Port ${port}`);
  const idFile = clean(host.identityFile);
  if (idFile) lines.push(`  IdentityFile ${idFile}`);
  const jump = clean(host.proxyJump);
  if (jump) lines.push(`  ProxyJump ${jump}`);
  const keepAlive = Number(host.keepAliveInterval);
  if (Number.isInteger(keepAlive) && keepAlive > 0) lines.push(`  ServerAliveInterval ${keepAlive}`);
  if (host.agentForwarding) lines.push('  ForwardAgent yes');
  for (const r of Array.isArray(host.portForwards) ? host.portForwards : []) {
    const bind = `${clean(r.bindAddress) || (r.type === 'remote' ? 'localhost' : '127.0.0.1')}:${Number(r.bindPort)}`;
    if (r.type === 'dynamic') lines.push(`  DynamicForward ${bind}`);
    else if (r.type === 'local' || r.type === 'remote') {
      lines.push(`  ${r.type === 'local' ? 'LocalForward' : 'RemoteForward'} ${bind} ${clean(r.destHost)}:${Number(r.destPort)}`);
    }
  }
  return lines.join('\n');
}

/**
 * Copy text to clipboard with a hidden-textarea fallback for sandboxed WebViews.
 */
export async function copyTextReliable(text) {
  const val = String(text ?? '');
  try {
    if (globalThis.navigator?.clipboard?.writeText) {
      await globalThis.navigator.clipboard.writeText(val);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  const doc = globalThis.document;
  if (!doc?.body || typeof doc.createElement !== 'function') return false;
  const ta = doc.createElement('textarea');
  ta.value = val;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
  doc.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = doc.execCommand?.('copy') === true;
  } catch {
    ok = false;
  } finally {
    ta.remove();
  }
  return ok;
}

/**
 * Makes navigator.clipboard.writeText work inside the host iframe for every caller (Explorer, API
 * Client, Database, VPN, chat context): native API -> OS clipboard through `copyViaServer` -> hidden
 * textarea + execCommand. Rejects only when all three fail.
 */
export function installClipboardBridge({ copyViaServer, nav = globalThis.navigator, doc = globalThis.document } = {}) {
  if (!nav || nav.__sidekickClipboardBridge) return false;
  const native = nav.clipboard?.writeText ? nav.clipboard.writeText.bind(nav.clipboard) : null;
  const viaTextarea = (val) => {
    if (!doc?.body) return false;
    const ta = doc.createElement('textarea');
    ta.value = val;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
    const prevFocus = doc.activeElement;
    doc.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = doc.execCommand?.('copy') === true;
    } catch {
      ok = false;
    } finally {
      ta.remove();
      prevFocus?.focus?.({ preventScroll: true });
    }
    return ok;
  };
  const writeText = async (text) => {
    const val = String(text ?? '');
    if (native) {
      try {
        await native(val);
        return;
      } catch {
        // blocked by the iframe's permissions policy
      }
    }
    // execCommand('copy') can report success inside a sandboxed iframe without copying anything,
    // so the OS clipboard (through the server) comes first and the textarea is the last resort.
    if (copyViaServer) {
      try {
        await copyViaServer(val);
        return;
      } catch {
        // no clipboard tool on this OS
      }
    }
    if (viaTextarea(val)) return;
    throw new Error('Clipboard is not available');
  };
  try {
    if (nav.clipboard) {
      Object.defineProperty(nav.clipboard, 'writeText', { value: writeText, configurable: true, writable: true });
    } else {
      Object.defineProperty(nav, 'clipboard', { value: { writeText }, configurable: true });
    }
    nav.__sidekickClipboardBridge = true;
    return true;
  } catch {
    return false;
  }
}

const IS_MAC_PLATFORM =
  typeof navigator !== 'undefined' &&
  /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '');

export function isTerminalCopyShortcut(ev) {
  if (!ev || ev.type !== 'keydown') return false;
  const key = String(ev.key || '').toLowerCase();
  if (key !== 'c' && ev.code !== 'KeyC') return false;
  // Cmd+C on macOS or Ctrl+Shift+C (preserve plain Ctrl+C as SIGINT)
  if (ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) return true;
  if (ev.ctrlKey && ev.shiftKey && !ev.metaKey && !ev.altKey) return true;
  return false;
}

export function isTerminalFindShortcut(ev, isMac = IS_MAC_PLATFORM) {
  if (!ev || ev.type !== 'keydown') return false;
  const key = String(ev.key || '').toLowerCase();
  if (key !== 'f' && ev.code !== 'KeyF') return false;
  // Cmd+F on macOS; Ctrl+F on Windows/Linux
  if (isMac) {
    return Boolean(ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey);
  }
  return Boolean(ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey);
}

export function findMatchesInXtermBuffer(term, query, { caseSensitive = false } = {}) {
  const buf = term?.buffer?.active;
  const q = String(query || '');
  if (!buf || !q) return [];
  const needle = caseSensitive ? q : q.toLowerCase();
  const matches = [];
  let row = 0;
  while (row < buf.length) {
    if (!buf.getLine(row)) {
      row++;
      continue;
    }
    const segments = [];
    let fullText = '';
    let curRow = row;
    while (curRow < buf.length) {
      const curLine = buf.getLine(curRow);
      if (!curLine) break;
      const nextLine = curRow + 1 < buf.length ? buf.getLine(curRow + 1) : null;
      const str = curLine.translateToString(!nextLine?.isWrapped);
      segments.push({ row: curRow, start: fullText.length, length: str.length });
      fullText += str;
      curRow++;
      if (!nextLine?.isWrapped) break;
    }
    row = curRow;
    if (!fullText) continue;
    const hay = caseSensitive ? fullText : fullText.toLowerCase();
    let pos = 0;
    while ((pos = hay.indexOf(needle, pos)) !== -1) {
      const seg =
        segments.find((s) => pos >= s.start && pos < s.start + s.length) ||
        segments[segments.length - 1];
      if (seg) {
        matches.push({ row: seg.row, col: pos - seg.start, length: q.length });
      }
      pos += Math.max(1, needle.length);
    }
  }
  return matches;
}

export function clearXtermSearchHighlights(activeDecorations) {
  if (!Array.isArray(activeDecorations)) return;
  for (const entry of activeDecorations) {
    try {
      entry.decoration?.dispose?.();
      entry.marker?.dispose?.();
    } catch {
      // Non-fatal if marker already disposed
    }
  }
  activeDecorations.length = 0;
}

export function applyXtermSearchHighlights(term, matches, activeIndex, activeDecorations) {
  clearXtermSearchHighlights(activeDecorations);
  if (!term?.registerMarker || !term?.registerDecoration || !term?.buffer?.active) return;
  if (!Array.isArray(matches) || matches.length === 0) return;
  if (term.options && term.options.allowProposedApi !== true) {
    term.options.allowProposedApi = true;
  }

  const buf = term.buffer.active;
  const cursorLine = (buf.baseY || 0) + (buf.cursorY || 0);
  const cols = term.cols || 80;
  const maxHighlights = 500;
  let start = 0;
  let end = matches.length;
  if (matches.length > maxHighlights) {
    const half = Math.floor(maxHighlights / 2);
    start = Math.max(0, Math.min(activeIndex - half, matches.length - maxHighlights));
    end = start + maxHighlights;
  }

  for (let i = start; i < end; i++) {
    const hit = matches[i];
    if (!hit || hit.col < 0 || hit.col >= cols) continue;
    try {
      const marker = term.registerMarker(hit.row - cursorLine);
      if (!marker) continue;
      const isCurrent = i === activeIndex;
      const width = Math.max(1, Math.min(hit.length, cols - hit.col));
      const decoration = term.registerDecoration({
        marker,
        x: hit.col,
        width,
        height: 1,
        backgroundColor: isCurrent ? '#facc15' : '#854d0e',
        foregroundColor: isCurrent ? '#111111' : '#fef08a',
        layer: 'top',
      });
      if (!decoration) {
        marker.dispose?.();
        continue;
      }
      activeDecorations.push({ marker, decoration });
    } catch {
      // Alternate buffer or unsupported renderer; fallback selection still applies
    }
  }
}

export function createTerminalFindController({ getContainer, getActiveTerm, focusActiveTerm }) {
  let openState = false;
  let query = '';
  let caseSensitive = false;
  let matches = [];
  let activeIndex = -1;
  let activeDecorations = [];
  let widgetEl = null;
  let inputEl = null;
  let caseBtnEl = null;
  let countEl = null;

  function ensureWidget() {
    const container = getContainer?.();
    if (!container) return false;
    if (widgetEl && widgetEl.parentElement === container) return true;
    widgetEl?.remove();
    const el = document.createElement('div');
    el.className = 'sk-ed-find-widget';
    el.hidden = !openState;
    el.innerHTML = `
      <div class="sk-ed-find-col">
        <div class="sk-ed-find-row">
          <div class="input-wrap" style="flex:1">
            <input type="text" placeholder="Find in terminal" autocomplete="off" spellcheck="false" aria-label="Find in terminal" />
            <button type="button" class="toggle-pill" title="Match Case" aria-label="Match Case">${ci('case-sensitive')}</button>
          </div>
          <span class="sk-ed-find-count">No results</span>
          <button type="button" class="icon-btn" data-tf-prev="1" title="Previous Match (⇧Enter)" aria-label="Previous Match">${ci('arrow-up')}</button>
          <button type="button" class="icon-btn" data-tf-next="1" title="Next Match (Enter)" aria-label="Next Match">${ci('arrow-down')}</button>
          <button type="button" class="icon-btn" data-tf-close="1" title="Close (Esc)" aria-label="Close">${ci('close')}</button>
        </div>
      </div>
    `;
    inputEl = el.querySelector('input');
    caseBtnEl = el.querySelector('.toggle-pill');
    countEl = el.querySelector('.sk-ed-find-count');

    inputEl.value = query;
    caseBtnEl.classList.toggle('active', caseSensitive);

    inputEl.oninput = () => {
      query = inputEl.value;
      recompute({ jump: true, jumpToLast: true });
    };
    inputEl.onkeydown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        step(e.shiftKey ? -1 : 1);
      } else if (isTerminalFindShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        inputEl.select();
      }
    };
    caseBtnEl.onclick = () => {
      caseSensitive = !caseSensitive;
      caseBtnEl.classList.toggle('active', caseSensitive);
      recompute({ jump: true, jumpToLast: true });
      inputEl.focus();
    };
    el.querySelector('[data-tf-prev]').onclick = () => step(-1);
    el.querySelector('[data-tf-next]').onclick = () => step(1);
    el.querySelector('[data-tf-close]').onclick = () => close();

    // Prevent clicks inside widget from stealing/blurring weirdly
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    container.appendChild(el);
    widgetEl = el;
    return true;
  }

  function applySelection(idx) {
    const term = getActiveTerm?.();
    if (!matches.length || idx < 0 || idx >= matches.length) {
      if (countEl) countEl.textContent = 'No results';
      clearXtermSearchHighlights(activeDecorations);
      term?.clearSelection?.();
      return;
    }
    activeIndex = idx;
    if (countEl) countEl.textContent = `${activeIndex + 1} of ${matches.length}`;
    const hit = matches[activeIndex];
    if (term && hit) {
      applyXtermSearchHighlights(term, matches, activeIndex, activeDecorations);
      term.select?.(hit.col, hit.row, hit.length);
      const halfRows = Math.floor((term.rows || 24) / 2);
      term.scrollToLine?.(Math.max(0, hit.row - halfRows));
    }
  }

  function recompute({ jump = true, jumpToLast = false } = {}) {
    const term = getActiveTerm?.();
    if (!query || !term) {
      matches = [];
      activeIndex = -1;
      if (countEl) countEl.textContent = 'No results';
      clearXtermSearchHighlights(activeDecorations);
      if (!query) term?.clearSelection?.();
      return;
    }
    matches = findMatchesInXtermBuffer(term, query, { caseSensitive });
    if (matches.length === 0) {
      activeIndex = -1;
      if (countEl) countEl.textContent = 'No results';
      clearXtermSearchHighlights(activeDecorations);
      term.clearSelection?.();
      return;
    }
    if (jump) {
      const targetIdx = jumpToLast ? matches.length - 1 : Math.min(Math.max(activeIndex, 0), matches.length - 1);
      applySelection(targetIdx);
    } else {
      if (activeIndex < 0 || activeIndex >= matches.length) activeIndex = matches.length - 1;
      if (countEl) countEl.textContent = `${activeIndex + 1} of ${matches.length}`;
      applyXtermSearchHighlights(term, matches, activeIndex, activeDecorations);
    }
  }

  function step(delta) {
    if (!matches.length) {
      recompute({ jump: true, jumpToLast: delta < 0 });
      return;
    }
    const nextIdx = (activeIndex + delta + matches.length) % matches.length;
    applySelection(nextIdx);
  }

  function open() {
    if (!ensureWidget()) return;
    const term = getActiveTerm?.();
    if (term?.hasSelection?.()) {
      const sel = String(term.getSelection() || '');
      if (sel && !sel.includes('\n') && sel.length <= 120) {
        query = sel;
        inputEl.value = query;
      }
    }
    openState = true;
    widgetEl.hidden = false;
    recompute({ jump: true, jumpToLast: true });
    requestAnimationFrame(() => {
      inputEl?.focus();
      inputEl?.select();
    });
  }

  function close() {
    openState = false;
    if (widgetEl) widgetEl.hidden = true;
    clearXtermSearchHighlights(activeDecorations);
    getActiveTerm?.()?.clearSelection?.();
    focusActiveTerm?.();
  }

  function refreshIfOpen() {
    if (!openState) return;
    recompute({ jump: false });
  }

  return {
    open,
    close,
    step,
    refreshIfOpen,
    isOpen: () => openState,
  };
}

export function extractXtermBufferText(term) {
  const buf = term?.buffer?.active;
  if (!buf) return '';
  const lines = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

export async function copyFromTerminal(term, showToast, { selectionOnly = false } = {}) {
  if (!term) return false;
  const hasSel = Boolean(term.hasSelection?.());
  const text = hasSel ? term.getSelection() : selectionOnly ? '' : extractXtermBufferText(term);
  if (!text) {
    if (!selectionOnly) showToast?.('Nothing to copy');
    return false;
  }
  const ok = await copyTextReliable(text);
  showToast?.(
    ok
      ? hasSel
        ? 'Copied selection'
        : 'Copied terminal output'
      : 'Could not copy to clipboard',
  );
  return ok;
}

export function buildTerminalContextMenuItems({ term, onPaste, showToast }) {
  const hasSel = Boolean(term?.hasSelection?.());
  return [
    {
      label: 'Copy',
      hint: '⌘C',
      disabled: !hasSel,
      onClick: () => copyFromTerminal(term, showToast, { selectionOnly: true }),
    },
    {
      label: 'Paste',
      hint: '⌘V',
      onClick: async () => {
        try {
          const txt = await globalThis.navigator?.clipboard?.readText?.();
          if (txt) onPaste?.(txt);
        } catch {
          showToast?.('Use ⌘V to paste');
        }
      },
    },
    { sep: true },
    {
      label: 'Select All',
      onClick: () => {
        term?.selectAll?.();
        term?.focus?.();
      },
    },
    {
      label: 'Copy All Output',
      onClick: async () => {
        const text = extractXtermBufferText(term);
        if (!text) {
          showToast?.('Nothing to copy');
          return;
        }
        const ok = await copyTextReliable(text);
        showToast?.(ok ? 'Copied terminal output' : 'Could not copy to clipboard');
      },
    },
    { sep: true },
    {
      label: 'Clear',
      onClick: () => term?.clear?.(),
    },
  ];
}

const SHELL_CHAIN_RE = /[;|&\n`]|(\$\()/;

function tokenizeSimpleShell(raw) {
  const out = [];
  let cur = '';
  let quote = null;
  let inTok = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
        cur += raw[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inTok = true;
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      cur += raw[++i];
      inTok = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inTok) {
        out.push(cur);
        cur = '';
        inTok = false;
      }
      continue;
    }
    if (SHELL_CHAIN_RE.test(ch) || (ch === '$' && raw[i + 1] === '(')) return null;
    cur += ch;
    inTok = true;
  }
  if (quote) return null;
  if (inTok) out.push(cur);
  return out;
}

function parseEditorCommand(raw, cmdName) {
  const text = String(raw || '').trim();
  if (!text || text.includes('\n')) return null;
  const tokens = tokenizeSimpleShell(text);
  if (!tokens || tokens.length < 2) return null;
  let idx = 0;
  let isSudo = false;
  if (tokens[0] === 'sudo') {
    isSudo = true;
    idx = 1;
    while (idx < tokens.length && tokens[idx].startsWith('-')) {
      const f = tokens[idx++];
      if ((f === '-u' || f === '-g' || f === '-C' || f === '-p') && idx < tokens.length) idx++;
    }
  }
  if (tokens[idx] !== cmdName) return null;
  let line = null;
  let target = '';
  for (let i = idx + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    if (/^\+(\d+)$/.test(t)) {
      line = Number(t.slice(1)) || null;
      continue;
    }
    if (t === '--') {
      if (i + 1 < tokens.length) target = tokens[i + 1];
      break;
    }
    if (t.startsWith('-') && t.length > 1) continue;
    target = t;
    break;
  }
  if (!target || target === '-') return null;
  return { target, line, isSudo };
}

/** Extracts target file & optional +line from a typed `nano <file>` command. */
export function parseNanoFileCommand(raw) {
  return parseEditorCommand(raw, 'nano');
}

/** Extracts target file & optional +line from a typed `skedit <file>` command. */
export function parseSkeditCommand(raw) {
  return parseEditorCommand(raw, 'skedit');
}

/** Builds a POSIX one-liner that validates `target` on the remote shell and emits OSC 777. */
export function buildOscOpenCommand(target, { line = null } = {}) {
  const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  let expr;
  if (target === '~') expr = '"$HOME"';
  else if (target.startsWith('~/')) expr = `"$HOME/"${sq(target.slice(2))}`;
  else expr = sq(target);
  const linePart = Number.isInteger(line) && line > 0 ? `${line};` : '';
  const resolveReal = '$(realpath "$__skp" 2>/dev/null || readlink -f "$__skp" 2>/dev/null || printf \'%s\' "$__skp")';
  const resolveDir = '$(realpath "$__skd" 2>/dev/null || readlink -f "$__skd" 2>/dev/null || printf \'%s\' "$__skd")';
  return [
    `__skp=${expr};`,
    `case "$__skp" in /*) ;; *) __skp="$PWD/$__skp";; esac;`,
    `if [ -L "$__skp" ] && [ ! -e "$__skp" ]; then printf 'skedit: %s: broken symlink\\n' "$__skp";`,
    `elif [ -d "$__skp" ]; then printf 'skedit: %s: is a directory\\n' "$__skp";`,
    `elif [ -e "$__skp" ] && [ ! -f "$__skp" ]; then printf 'skedit: %s: not a regular file\\n' "$__skp";`,
    `elif [ ! -e "$__skp" ]; then`,
    `__skd="$(dirname "$__skp")";`,
    `if [ ! -d "$__skd" ]; then printf 'skedit: %s: parent directory does not exist\\n' "$__skp";`,
    `elif [ ! -w "$__skd" ]; then printf 'skedit: %s: permission denied (try sudo nano)\\n' "$__skp";`,
    `else __skr="${resolveDir}"; printf '\\033]777;skedit;missing;${linePart}%s/%s\\007' "\${__skr%/}" "$(basename "$__skp")"; fi;`,
    `elif [ ! -r "$__skp" ]; then printf 'skedit: %s: permission denied (try sudo nano)\\n' "$__skp";`,
    `else __skr="${resolveReal}";`,
    `if [ ! -w "$__skr" ]; then printf '\\033]777;skedit;ro;${linePart}%s\\007' "$__skr";`,
    `else printf '\\033]777;skedit;${linePart}%s\\007' "$__skr"; fi;`,
    `fi`,
  ].join(' ');
}

/**
 * Parses an OSC 777 payload:
 * - "skedit;/abs/path" or "skedit;42;/abs/path"
 * - "skedit;ro;/abs/path" or "skedit;ro;42;/abs/path"
 * - "skedit;missing;/abs/path" or "skedit;missing;42;/abs/path"
 */
export function parseSkeditOsc(data) {
  const text = String(data ?? '');
  if (!text.startsWith('skedit;') || /[\x00-\x1f\x7f]/.test(text)) return null;
  const parts = text.split(';');
  let idx = 1;
  let mode = 'edit';
  if (parts[idx] === 'ro' || parts[idx] === 'missing') {
    mode = parts[idx++];
  }
  let line = null;
  if (parts.length > idx + 1 && /^\d+$/.test(parts[idx])) {
    const n = Number(parts[idx++]);
    line = n > 0 ? n : null;
  }
  const remotePath = parts.slice(idx).join(';');
  if (!remotePath || !remotePath.startsWith('/')) return null;
  return { remotePath, line, mode };
}

/** Maps an SFTP read/write error into a clear, actionable message. */
export function formatRemoteOpenError(remotePath, err) {
  const name = String(remotePath || '').split('/').filter(Boolean).pop() || remotePath || 'file';
  const msg = String(err?.message || err || 'Unknown error');
  if (/permission denied|eacces|eperm/i.test(msg)) {
    return `Cannot open ${name}: permission denied via SFTP (try sudo nano in terminal)`;
  }
  if (/no such file|enoent/i.test(msg)) {
    return `File not found: ${name}`;
  }
  if (/only regular files|is a directory|eisdir/i.test(msg)) {
    return `${name} is not a regular file`;
  }
  if (/larger than/i.test(msg)) {
    return msg;
  }
  return `Could not open ${name}: ${msg}`;
}

/** True when an error indicates the underlying SFTP session dropped or closed. */
export function isSftpConnError(err) {
  const msg = String(err?.message || err || '');
  return /not connected|unknown connection|connection (?:lost|closed)|sftp.*closed|no such connection|end called|econnreset/i.test(
    msg,
  );
}
