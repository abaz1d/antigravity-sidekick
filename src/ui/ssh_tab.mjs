import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { esc } from '../highlight.mjs';
import { resolveXtermTheme } from './settings_view.mjs';
import {
  buildTerminalContextMenuItems,
  copyFromTerminal,
  copyTextReliable,
  createTerminalFindController,
  isTerminalCopyShortcut,
  isTerminalFindShortcut,
} from './terminal_copy.mjs';
import { vscodeXtermOptions } from './terminal_drawer.mjs';
import { ci } from './codicons.mjs';

const ANSI_STRIP_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const PASSWORD_PROMPT_RE =
  /(\[sudo\]\s*password\s+for\s+[^:\n]+:|(?:^|\s)password:\s*$|enter passphrase[^:\n]*:\s*$)/i;

const SSH_ICONS = {
  server: ci('server'),
  key: ci('key'),
  plus: ci('add'),
  cmd: ci('terminal'),
  check: ci('check'),
  cross: ci('close'),
  dot: ci('circle-filled'),
};

function currentXtermTheme(themeId) {
  return { ...resolveXtermTheme(themeId, document.documentElement.dataset.theme), overviewRulerBorder: 'rgba(0, 0, 0, 0)' };
}

function hostKeyOf(host) {
  return host?.id || `${host?.username || ''}@${host?.hostname || host?.sshAlias || 'host'}:${host?.port || 22}`;
}

function loadHostHistory(hostKey) {
  try {
    const raw = localStorage.getItem(`sidekick_ssh_hist:${hostKey}`);
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string' && x.trim()) : [];
  } catch {
    return [];
  }
}

function recordHostHistory(hostKey, cmd) {
  const clean = String(cmd || '').trim();
  if (clean.length < 2 || clean.length > 300 || clean.includes('\n')) return;
  try {
    const prev = loadHostHistory(hostKey).filter((x) => x !== clean);
    prev.unshift(clean);
    localStorage.setItem(`sidekick_ssh_hist:${hostKey}`, JSON.stringify(prev.slice(0, 60)));
  } catch {
    // Ignore storage quota errors
  }
}

function stripAnsi(str) {
  return String(str || '').replace(ANSI_STRIP_RE, '');
}

const STREAM_IDLE_MS = 2000;

/** Filters out single-keystroke terminal echoes right after user input so typing does not flicker the tab dot. */
export function isMeaningfulSshOutput(data, { now = Date.now(), lastInputAt = 0 } = {}) {
  if (!data || typeof data !== 'string') return false;
  if (now - (lastInputAt || 0) < 250 && !data.includes('\n')) {
    const visible = stripAnsi(data).trim();
    if (visible.length <= 6) return false;
  }
  return true;
}

/** Tab-level activity/connection indicator for an SSH tab (shared between tab bars and tooltips). */
export function getSshTabIndicator(tab) {
  const panes = tab?.ssh?.panes;
  if (!Array.isArray(panes) || panes.length === 0) return null;
  if (panes.some((p) => p.streaming)) {
    return { state: 'streaming', title: 'Active output in SSH session' };
  }
  if (panes.some((p) => p.sshState === 'connecting')) {
    return { state: 'connecting', title: 'Connecting to SSH host…' };
  }
  if (tab.ssh.unread) {
    return { state: 'unread', title: 'New output in SSH session' };
  }
  if (panes.every((p) => !p.alive || p.sshState === 'failed' || p.sshState === 'disconnected')) {
    if (panes.some((p) => p.sshState === 'failed')) {
      return { state: 'failed', title: 'SSH connection failed' };
    }
    return { state: 'disconnected', title: 'SSH session disconnected' };
  }
  return null;
}

export function createSshTabController({
  callTool,
  showToast,
  getSnippets,
  getHostById,
  openEditHost,
  openSftpForHost,
  openSshTabInWorkbench,
  closeWorkbenchTab,
  getAllSshTabs,
  getActiveTab,
  isTabVisible,
  rerenderChrome,
  onHostsUpdated,
  getSettings,
  openContextMenu,
  openTerminalMonitor,
}) {
  let paneSeq = 1;
  let resizeObserver = null;
  let fitFrame = null;

  const findCtrl = createTerminalFindController({
    getContainer: () => {
      const tab = getActiveTab?.();
      return tab?.kind === 'ssh' ? tab.ssh?.rootEl : null;
    },
    getActiveTerm: () => {
      const tab = getActiveTab?.();
      if (tab?.kind !== 'ssh') return null;
      const panes = tab.ssh?.panes || [];
      return (panes.find((p) => p.id === tab.ssh.activePaneId) || panes[0])?.term || null;
    },
    focusActiveTerm: () => {
      const tab = getActiveTab?.();
      if (tab?.kind !== 'ssh') return;
      const panes = tab.ssh?.panes || [];
      (panes.find((p) => p.id === tab.ssh.activePaneId) || panes[0])?.term?.focus();
    },
  });

  function scheduleFit(tab) {
    if (!tab?.ssh) return;
    if (fitFrame) cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(() => {
      fitFrame = null;
      for (const pane of tab.ssh.panes) {
        fitPane(pane);
      }
    });
  }

  function fitPane(pane) {
    if (!pane?.fitAddon || !pane.termHostEl || pane.termHostEl.offsetWidth < 40) return;
    try {
      pane.fitAddon.fit();
      const cols = pane.term.cols;
      const rows = pane.term.rows;
      if (pane.alive && pane.sessionId) {
        if (pane.ws && pane.ws.readyState === WebSocket.OPEN) {
          pane.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
        } else if (pane.transport === 'ipc') {
          callTool('sidekick_term_io', {
            action: 'resize',
            sessionId: pane.sessionId,
            cols,
            rows,
          }).catch(() => {});
        }
      }
    } catch {
      // Ignore fit while hidden
    }
  }

  function writeToPane(pane, data) {
    if (!pane?.alive || !pane.sessionId || !data) return;
    pane.lastInputAt = Date.now();
    if (pane.ws && pane.ws.readyState === WebSocket.OPEN) {
      pane.ws.send(JSON.stringify({ type: 'input', data }));
    } else {
      callTool('sidekick_term_io', {
        action: 'write',
        sessionId: pane.sessionId,
        data,
      }).catch(() => {});
    }
  }

  function syncTabIndicator(tab) {
    if (!tab?.ssh) return;
    const nextKey = getSshTabIndicator(tab)?.state || 'idle';
    if (tab.ssh.lastIndicatorKey === nextKey) return;
    tab.ssh.lastIndicatorKey = nextKey;
    rerenderChrome?.();
  }

  function clearPaneStreaming(pane) {
    if (pane.streamTimer) {
      clearTimeout(pane.streamTimer);
      pane.streamTimer = null;
    }
    pane.streaming = false;
  }

  function notePaneOutput(tab, pane, data) {
    if (!tab?.ssh || !pane?.alive || pane.sshState !== 'connected') return;
    const now = Date.now();
    if (!isMeaningfulSshOutput(data, { now, lastInputAt: pane.lastInputAt })) return;
    pane.streaming = true;
    if (pane.streamTimer) clearTimeout(pane.streamTimer);
    pane.streamTimer = setTimeout(() => {
      pane.streamTimer = null;
      pane.streaming = false;
      syncTabIndicator(tab);
    }, STREAM_IDLE_MS);
    const visible = isTabVisible ? isTabVisible(tab) : getActiveTab?.() === tab;
    if (!visible) tab.ssh.unread = true;
    syncTabIndicator(tab);
  }

  function clearTabUnread(tab) {
    if (!tab?.ssh?.unread) return;
    tab.ssh.unread = false;
    tab.ssh.lastIndicatorKey = getSshTabIndicator(tab)?.state || 'idle';
  }

  function stopPaneTransport(pane) {
    clearPaneStreaming(pane);
    if (pane.wsFallbackTimer) {
      clearTimeout(pane.wsFallbackTimer);
      pane.wsFallbackTimer = null;
    }
    if (pane.pollTimer) {
      clearTimeout(pane.pollTimer);
      pane.pollTimer = null;
    }
    if (pane.ws) {
      try {
        pane.ws.onopen = null;
        pane.ws.onclose = null;
        pane.ws.onerror = null;
        pane.ws.onmessage = null;
        pane.ws.close();
      } catch {
        // Ignore
      }
      pane.ws = null;
    }
  }

  function closePaneBackend(pane) {
    pane.disposed = true;
    stopPaneTransport(pane);
    if (pane.sessionId) {
      const sid = pane.sessionId;
      pane.sessionId = null;
      callTool('sidekick_term_io', { action: 'close', sessionId: sid }).catch(() => {});
    }
  }

  function positionPopupAtCursor(pane) {
    const popup = pane.popupEl;
    const hostEl = pane.termHostEl;
    if (!popup || !hostEl || !pane.term) return;

    const dims = pane.term._core?._renderService?.dimensions?.css?.cell;
    const cellW = dims?.width || hostEl.clientWidth / Math.max(pane.term.cols || 80, 1);
    const cellH = dims?.height || hostEl.clientHeight / Math.max(pane.term.rows || 24, 1);
    const buf = pane.term.buffer?.active;
    const cx = buf ? buf.cursorX : 0;
    const cy = buf ? buf.cursorY : 0;

    const padX = 10;
    const padY = 8;
    let left = Math.round(padX + cx * cellW);
    let top = Math.round(padY + (cy + 1) * cellH + 4);

    const popupW = Math.min(340, Math.max(220, hostEl.clientWidth - 20));
    if (left + popupW > hostEl.clientWidth - 8) {
      left = Math.max(8, hostEl.clientWidth - popupW - 8);
    }
    const maxBottom = hostEl.clientHeight - 16;
    const estH = popup.offsetHeight || 160;
    if (top + estH > maxBottom && cy * cellH > estH + 12) {
      top = Math.max(8, Math.round(padY + cy * cellH - estH - 4));
    }

    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;
    popup.style.maxWidth = `${popupW}px`;
  }

  function hidePopup(pane) {
    pane.popupMode = null;
    pane.popupItems = [];
    pane.popupIndex = 0;
    pane.popupNavigated = false;
    pane.sudoAddOpen = false;
    if (pane.popupEl) {
      pane.popupEl.hidden = true;
      pane.popupEl.innerHTML = '';
    }
  }

  function buildPasswordItems(pane) {
    const latestHost = (pane.host.id && getHostById?.(pane.host.id)) || pane.host;
    pane.host = latestHost;
    const items = [];

    if (latestHost.hasPassword && latestHost.id) {
      items.push({
        kind: 'keychain',
        label: latestHost.label || latestHost.hostname,
        sub: 'Saved password',
        hostId: latestHost.id,
      });
    }

    // Match user's saved snippets that look like single-line credentials or match the host label
    const snippets = getSnippets?.() || [];
    const labelTokens = String(latestHost.label || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 1);

    const matchedSnippets = [];
    for (const sn of snippets) {
      const cmd = String(sn.command || '').trim();
      if (!cmd || cmd.includes('\n') || cmd.includes(' ')) continue;
      const titleLower = String(sn.title || '').toLowerCase();
      const score = labelTokens.some((tok) => titleLower === tok || titleLower.includes(tok)) ? 2 : 1;
      matchedSnippets.push({ sn, score });
    }
    matchedSnippets.sort((a, b) => b.score - a.score);
    for (const { sn } of matchedSnippets.slice(0, 4)) {
      items.push({
        kind: 'snippet_pw',
        label: sn.title,
        sub: 'Snippet credential',
        command: sn.command,
      });
    }

    items.push({
      kind: 'add_sudo',
      label: 'Add password for sudo',
      sub: latestHost.id ? 'Type & optionally save password' : 'Type masked password',
    });
    return items;
  }

  function buildCommandSuggestions(pane) {
    const query = pane.cmdBuf.trim();
    if (query.length < 2) return [];
    const qLower = query.toLowerCase();
    const seen = new Set();
    const candidates = [];

    const pushCandidate = (command, label, source, priority) => {
      const clean = String(command || '').trim();
      if (!clean || clean === query || seen.has(clean)) return;
      seen.add(clean);
      const lower = clean.toLowerCase();
      const titleLower = String(label || '').toLowerCase();
      let rank = 0;
      if (lower.startsWith(qLower)) rank = 30 + priority;
      else if (titleLower.startsWith(qLower)) rank = 20 + priority;
      else if (lower.includes(qLower) || titleLower.includes(qLower)) rank = 10 + priority;
      if (rank > 0) {
        candidates.push({ kind: 'command', command: clean, label: label || '', source, rank });
      }
    };

    for (const sn of getSnippets?.() || []) {
      // Skip single-token password-like snippets (no spaces & contains special password chars)
      const cmd = String(sn.command || '').trim();
      const looksLikeSecret = !cmd.includes(' ') && /[@#!?$%^&*]/.test(cmd) && !cmd.startsWith('/');
      if (looksLikeSecret) continue;
      pushCandidate(cmd, sn.title, 'Snippet', 5);
    }

    for (const histCmd of loadHostHistory(hostKeyOf(pane.host))) {
      pushCandidate(histCmd, '', 'History', 2);
    }

    candidates.sort((a, b) => b.rank - a.rank || a.command.length - b.command.length);
    return candidates.slice(0, 6);
  }

  async function acceptPopupItem(pane, item, { run = true } = {}) {
    if (!item || !pane.alive) return;

    if (item.kind === 'keychain') {
      pane.passwordPromptActive = false;
      pane.dismissedPromptLine = pane.lastPromptLine;
      hidePopup(pane);
      try {
        await callTool('sidekick_term_io', {
          action: 'inject_host_password',
          sessionId: pane.sessionId,
          hostId: item.hostId,
        });
      } catch (err) {
        showToast(err.message, 'error');
      }
      pane.term.focus();
      return;
    }

    if (item.kind === 'snippet_pw') {
      pane.passwordPromptActive = false;
      pane.dismissedPromptLine = pane.lastPromptLine;
      hidePopup(pane);
      writeToPane(pane, `${item.command}\r`);
      pane.term.focus();
      return;
    }

    if (item.kind === 'add_sudo') {
      pane.sudoAddOpen = true;
      renderPopup(pane);
      return;
    }

    if (item.kind === 'command') {
      const typed = pane.cmdBuf;
      let payload = '';
      if (item.command.startsWith(typed)) {
        payload = item.command.slice(typed.length);
      } else {
        // Clear current typed characters cleanly with Backspaces, then insert full command
        payload = '\x7f'.repeat(typed.length) + item.command;
      }
      pane.cmdBuf = run ? '' : item.command;
      hidePopup(pane);
      if (run) {
        recordHostHistory(hostKeyOf(pane.host), item.command);
        writeToPane(pane, `${payload}\r`);
      } else {
        writeToPane(pane, payload);
      }
      pane.term.focus();
    }
  }

  function renderPopup(pane) {
    const el = pane.popupEl;
    if (!el) return;

    if (!pane.popupMode || (!pane.sudoAddOpen && pane.popupItems.length === 0)) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }

    if (pane.sudoAddOpen) {
      const canSave = Boolean(pane.host?.id && pane.host?.source !== 'ssh_config');
      el.innerHTML = `
        <form class="ssh-sudo-form" id="sshSudoForm">
          <div class="ssh-sudo-title">Password for ${esc(pane.host.label || pane.host.hostname)}</div>
          <input type="password" class="ssh-sudo-input" placeholder="Enter sudo password" autocomplete="current-password" required />
          ${
            canSave
              ? '<label class="db-checkbox"><input type="checkbox" class="ssh-sudo-save" checked /> Save password</label>'
              : ''
          }
          <div class="ssh-sudo-actions">
            <button type="submit" class="btn-sm primary">Fill</button>
            <button type="button" class="btn-sm secondary ssh-sudo-cancel">Cancel</button>
          </div>
        </form>`;
      el.hidden = false;
      positionPopupAtCursor(pane);
      const inp = el.querySelector('.ssh-sudo-input');
      if (inp) inp.focus();
      const cancelBtn = el.querySelector('.ssh-sudo-cancel');
      if (cancelBtn) {
        cancelBtn.onclick = () => {
          pane.sudoAddOpen = false;
          hidePopup(pane);
          pane.term.focus();
        };
      }
      const form = el.querySelector('#sshSudoForm');
      if (form) {
        form.onsubmit = async (e) => {
          e.preventDefault();
          const pw = inp?.value || '';
          if (!pw) return;
          const saveChk = el.querySelector('.ssh-sudo-save');
          pane.passwordPromptActive = false;
          pane.dismissedPromptLine = pane.lastPromptLine;
          hidePopup(pane);
          writeToPane(pane, `${pw}\r`);
          if (saveChk?.checked && pane.host?.id) {
            try {
              const latest = getHostById?.(pane.host.id) || pane.host;
              await callTool('sidekick_ssh_hosts', {
                action: 'save',
                id: latest.id,
                label: latest.label,
                hostname: latest.hostname,
                port: latest.port || 22,
                username: latest.username || '',
                identityFile: latest.identityFile || '',
                group: latest.group || '',
                tags: latest.tags,
                proxyJump: latest.proxyJump,
                protocol: latest.protocol,
                baudRate: latest.baudRate,
                portForwards: latest.portForwards,
                keepAliveInterval: latest.keepAliveInterval,
                agentForwarding: latest.agentForwarding,
                startupCommand: latest.startupCommand,
                sessionLog: latest.sessionLog,
                autoReconnect: latest.autoReconnect,
                password: pw,
              });
              pane.host = { ...latest, hasPassword: true };
              onHostsUpdated?.();
              showToast(`Saved password for ${pane.host.label}`, 'success');
            } catch (err) {
              showToast(err.message, 'error');
            }
          }
          pane.term.focus();
        };
      }
      return;
    }

    const isPw = pane.popupMode === 'password';
    el.innerHTML = `
      <div class="ssh-popup-list" role="listbox" aria-label="${isPw ? 'Password autofill' : 'Command autocomplete'}">
        ${pane.popupItems
          .map((item, idx) => {
            const active = idx === pane.popupIndex;
            const icon =
              item.kind === 'add_sudo'
                ? SSH_ICONS.plus
                : isPw
                  ? SSH_ICONS.key
                  : SSH_ICONS.cmd;
            const mainText = isPw ? item.label : item.command;
            const subText = isPw
              ? item.sub
              : item.label && item.label !== item.command
                ? `${item.source} · ${item.label}`
                : item.source;
            const hint = active ? (isPw ? '↵' : 'Tab') : '';
            return `
              <button type="button" class="ssh-popup-item ${active ? 'active' : ''}" role="option" aria-selected="${active}" data-pop-idx="${idx}">
                <span class="ssh-popup-icon">${icon}</span>
                <span class="ssh-popup-text">
                  <span class="ssh-popup-main">${esc(mainText)}</span>
                  ${subText ? `<span class="ssh-popup-sub">${esc(subText)}</span>` : ''}
                </span>
                ${hint ? `<span class="ssh-popup-hint">${hint}</span>` : ''}
              </button>`;
          })
          .join('')}
      </div>`;
    el.hidden = false;
    positionPopupAtCursor(pane);

    el.onmousedown = (e) => {
      // Prevent mousedown from stealing focus before click completes
      e.preventDefault();
    };
    el.onclick = (e) => {
      const btn = e.target.closest('[data-pop-idx]');
      if (!btn) return;
      const item = pane.popupItems[Number(btn.dataset.popIdx)];
      if (item) acceptPopupItem(pane, item, { run: true });
    };
  }

  function updateCommandAutocomplete(pane) {
    if (!pane.alive || pane.sshState !== 'connected' || pane.passwordPromptActive) return;
    if (pane.term?.buffer?.active?.type === 'alternate') {
      hidePopup(pane);
      return;
    }
    const items = buildCommandSuggestions(pane);
    if (items.length === 0) {
      if (pane.popupMode === 'command') hidePopup(pane);
      return;
    }
    pane.popupMode = 'command';
    pane.popupItems = items;
    pane.popupIndex = Math.min(pane.popupIndex, items.length - 1);
    pane.popupNavigated = false;
    renderPopup(pane);
  }

  function inspectOutputForPrompts(pane, rawData) {
    const clean = stripAnsi(rawData);
    pane.tailBuf = (pane.tailBuf + clean).slice(-500);
    const lines = pane.tailBuf.split(/\r?\n/);
    const lastLine = (lines[lines.length - 1] || '').trim();
    if (!lastLine) return;

    if (PASSWORD_PROMPT_RE.test(lastLine)) {
      if (pane.dismissedPromptLine === lastLine) return;
      pane.lastPromptLine = lastLine;
      pane.passwordPromptActive = true;
      pane.cmdBuf = '';
      pane.popupMode = 'password';
      pane.popupItems = buildPasswordItems(pane);
      pane.popupIndex = 0;
      pane.popupNavigated = false;
      pane.sudoAddOpen = false;
      renderPopup(pane);
    } else if (pane.passwordPromptActive && clean.includes('\n')) {
      pane.passwordPromptActive = false;
      pane.dismissedPromptLine = '';
      if (pane.popupMode === 'password') hidePopup(pane);
    }
  }

  // ---- Automatic reconnect after a dropped connection (ssh exit 255) ----
  const RECONNECT_DELAYS_S = [2, 4, 8, 15, 30];

  function clearReconnect(pane) {
    if (!pane.reconnect) return;
    clearTimeout(pane.reconnect.timer);
    clearInterval(pane.reconnect.tick);
    pane.reconnect = null;
  }

  function shouldAutoReconnect(pane) {
    const host = pane.host || {};
    const proto = host.protocol || 'ssh';
    if (proto !== 'ssh' && proto !== 'mosh') return false;
    if (host.autoReconnect === false || pane.reconnectCancelled || !pane.everConnected) return false;
    if (pane.reconnect?.pending) return false;
    const attempt = pane.reconnect?.attempt || 0;
    if (attempt >= RECONNECT_DELAYS_S.length) return false;
    // 255 = ssh lost or could not open the connection; a normal "exit" returns the shell's status
    if (pane.sshState === 'disconnected') return pane.exitCode === 255;
    return pane.sshState === 'failed' && attempt > 0;
  }

  function scheduleReconnect(tab, pane) {
    const attempt = (pane.reconnect?.attempt || 0) + 1;
    clearReconnect(pane);
    const delay = RECONNECT_DELAYS_S[attempt - 1];
    pane.reconnect = { attempt, pending: true, at: Date.now() + delay * 1000 };
    pane.reconnect.timer = setTimeout(() => runReconnect(tab, pane), delay * 1000);
    pane.reconnect.tick = setInterval(() => renderPaneOverlay(tab, pane), 1000);
  }

  async function runReconnect(tab, pane) {
    if (!pane.reconnect) return;
    clearInterval(pane.reconnect.tick);
    clearTimeout(pane.reconnect.timer);
    pane.reconnect.pending = false;
    closePaneBackend(pane);
    try {
      pane.term.write(`\r\n\x1b[2m--- reconnecting (attempt ${pane.reconnect.attempt}) ---\x1b[0m\r\n`);
    } catch {}
    await startPaneSession(tab, pane, { keepReconnect: true });
  }

  function renderPaneOverlay(tab, pane) {
    const overlay = pane.overlayEl;
    const discBar = pane.disconnectBarEl;
    if (!overlay || !discBar) return;

    const host = pane.host;
    const targetAddr = `${host.hostname || host.sshAlias || ''}:${host.port || 22}`;

    if (pane.sshState === 'connected') {
      overlay.hidden = true;
      discBar.hidden = true;
      return;
    }

    if (!pane.alive && shouldAutoReconnect(pane)) scheduleReconnect(tab, pane);
    if (pane.reconnect?.pending) {
      const secs = Math.max(0, Math.ceil((pane.reconnect.at - Date.now()) / 1000));
      overlay.hidden = true;
      discBar.hidden = false;
      discBar.innerHTML = `
        <span>Connection to ${esc(host.label || host.hostname)} lost. Reconnecting in ${secs}s (attempt ${pane.reconnect.attempt} of ${RECONNECT_DELAYS_S.length})</span>
        <div class="ssh-disc-actions">
          <button type="button" class="btn-sm primary" data-ssh-reconnect-now>Reconnect now</button>
          <button type="button" class="btn-sm secondary" data-ssh-reconnect-cancel>Cancel</button>
        </div>`;
      discBar.querySelector('[data-ssh-reconnect-now]').onclick = () => runReconnect(tab, pane);
      discBar.querySelector('[data-ssh-reconnect-cancel]').onclick = () => {
        clearReconnect(pane);
        pane.reconnectCancelled = true;
        renderPaneOverlay(tab, pane);
      };
      return;
    }

    if (pane.sshState === 'disconnected') {
      overlay.hidden = true;
      discBar.hidden = false;
      discBar.innerHTML = `
        <span>Disconnected from ${esc(host.label || host.hostname)} (exit code ${pane.exitCode ?? 0})</span>
        <div class="ssh-disc-actions">
          <button type="button" class="btn-sm primary" data-ssh-restart>Start over</button>
          <button type="button" class="btn-sm secondary" data-ssh-close>Close</button>
        </div>`;
      discBar.querySelector('[data-ssh-restart]').onclick = () => restartPaneSession(tab, pane);
      discBar.querySelector('[data-ssh-close]').onclick = () => closePane(tab, pane.id);
      return;
    }

    // Connecting or Failed overlay (matching Termius Videos 1 & 2)
    discBar.hidden = true;
    overlay.hidden = false;
    const isFailed = pane.sshState === 'failed';
    const logs = pane.connLogs || [];
    const showLogsBox = isFailed || pane.showLogs;
    const canEdit = Boolean(host.id && host.source !== 'ssh_config');

    const logsHtml = showLogsBox
      ? `
      <div class="ssh-log-box" role="log" aria-label="SSH connection log">
        ${logs
          .map((l, idx) => {
            const isActiveLine = !isFailed && idx === logs.length - 1 && l.status === 'info';
            const icon = isActiveLine
              ? '<span class="ssh-log-spinner" aria-hidden="true"></span>'
              : l.status === 'ok'
                ? SSH_ICONS.check
                : l.status === 'error'
                  ? SSH_ICONS.cross
                  : SSH_ICONS.dot;
            return `<div class="ssh-log-line is-${esc(l.status)}"><span class="ssh-log-ico">${icon}</span><span>${esc(l.text)}</span></div>`;
          })
          .join('')}
      </div>`
      : '';

    overlay.innerHTML = `
      <div class="ssh-card">
        <div class="ssh-card-top">
          <div class="ssh-host-id">
            <span class="ssh-host-badge">${SSH_ICONS.server}</span>
            <div class="ssh-host-titles">
              <div class="ssh-host-name">${esc(host.label || host.hostname)}</div>
              <div class="ssh-host-addr">SSH ${esc(targetAddr)}</div>
            </div>
          </div>
          ${
            isFailed
              ? '<button type="button" class="btn-sm secondary" data-ssh-copy-logs>Copy logs</button>'
              : `<button type="button" class="btn-sm secondary" data-ssh-toggle-logs>${pane.showLogs ? 'Hide logs' : 'Show logs'}</button>`
          }
        </div>

        <div class="ssh-stepper" ${isFailed ? '' : 'role="progressbar" aria-label="Connecting to SSH host"'}>
          <span class="ssh-step-node ${isFailed ? 'failed' : 'connecting'}" aria-hidden="true">${isFailed ? SSH_ICONS.cross : SSH_ICONS.server}</span>
          <span class="ssh-step-track ${isFailed ? 'failed' : 'connecting'}" aria-hidden="true"></span>
          <span class="ssh-step-end" aria-hidden="true"></span>
        </div>

        ${
          isFailed
            ? '<div class="ssh-status-label is-error" role="alert">Connection failed with connection log:</div>'
            : `<div class="ssh-status-label">${esc(logs[logs.length - 1]?.text || `Connecting to ${targetAddr}...`)}</div>`
        }

        ${logsHtml}

        <div class="ssh-card-actions">
          <div class="ssh-card-actions-left">
            <button type="button" class="btn-sm secondary" data-ssh-close>Close</button>
            ${isFailed && canEdit ? '<button type="button" class="btn-sm secondary" data-ssh-edit>Edit host</button>' : ''}
            ${
              isFailed && openTerminalMonitor && /maximum of \d+ terminal sessions/i.test(String(pane.sshError || ''))
                ? '<button type="button" class="btn-sm secondary" data-ssh-monitor-terms>Monitor Terminals</button>'
                : ''
            }
          </div>
          ${
            isFailed || pane.showLogs
              ? '<button type="button" class="btn-sm primary" data-ssh-restart>Start over</button>'
              : ''
          }
        </div>
      </div>
    `;

    const toggleBtn = overlay.querySelector('[data-ssh-toggle-logs]');
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        pane.showLogs = !pane.showLogs;
        renderPaneOverlay(tab, pane);
      };
    }
    const copyBtn = overlay.querySelector('[data-ssh-copy-logs]');
    if (copyBtn) {
      copyBtn.onclick = async () => {
        const text = logs.map((l) => l.text).join('\n');
        const ok = await copyTextReliable(text);
        showToast(ok ? 'Copied SSH connection logs' : 'Could not copy logs');
      };
    }
    const closeBtn = overlay.querySelector('[data-ssh-close]');
    if (closeBtn) closeBtn.onclick = () => closePane(tab, pane.id);
    const editBtn = overlay.querySelector('[data-ssh-edit]');
    if (editBtn) editBtn.onclick = () => openEditHost?.(host.id);
    const monBtn = overlay.querySelector('[data-ssh-monitor-terms]');
    if (monBtn) monBtn.onclick = () => openTerminalMonitor?.();
    const restartBtn = overlay.querySelector('[data-ssh-restart]');
    if (restartBtn) restartBtn.onclick = () => restartPaneSession(tab, pane);
  }

  function applySshStateUpdate(tab, pane, msg) {
    const prevState = pane.sshState;
    if (msg.sshState) pane.sshState = msg.sshState;
    if (Array.isArray(msg.connLogs)) pane.connLogs = msg.connLogs;
    if (msg.sshError !== undefined) pane.sshError = msg.sshError;
    renderPaneOverlay(tab, pane);
    if (prevState !== pane.sshState) {
      if (pane.sshState === 'connected') {
        pane.everConnected = true;
        pane.reconnectCancelled = false;
        clearReconnect(pane);
        scheduleFit(tab);
        pane.term.focus();
      }
      if (tab?.ssh) tab.ssh.lastIndicatorKey = getSshTabIndicator(tab)?.state || 'idle';
      rerenderChrome?.();
    }
  }

  function startIpcFallback(tab, pane) {
    pane.transport = 'ipc';
    stopPaneTransport(pane);
    let idleTicks = 0;
    const pollOnce = async () => {
      if (!pane.sessionId || pane.transport !== 'ipc') return;
      try {
        const hadCursor = pane.cursor > 0;
        const res = await callTool('sidekick_term_io', {
          action: 'poll',
          sessionId: pane.sessionId,
          cursor: pane.cursor,
        });
        if (typeof res.cursor === 'number') pane.cursor = res.cursor;
        if (res.data) {
          pane.term.write(res.data);
          inspectOutputForPrompts(pane, res.data);
          idleTicks = 0;
        } else {
          idleTicks = Math.min(idleTicks + 1, 10);
        }
        applySshStateUpdate(tab, pane, res);
        if (res.data && hadCursor) {
          notePaneOutput(tab, pane, res.data);
        }
        if (!res.alive && pane.alive) {
          pane.alive = false;
          pane.exitCode = res.exitCode ?? 0;
          clearPaneStreaming(pane);
          if (tab?.ssh) tab.ssh.lastIndicatorKey = getSshTabIndicator(tab)?.state || 'idle';
          hidePopup(pane);
          stopPaneTransport(pane);
          renderPaneOverlay(tab, pane);
          rerenderChrome?.();
          return;
        }
      } catch {
        stopPaneTransport(pane);
        return;
      }
      if (pane.sessionId && pane.alive && pane.transport === 'ipc') {
        const delay = idleTicks < 3 ? 90 : idleTicks < 6 ? 220 : 450;
        pane.pollTimer = setTimeout(pollOnce, delay);
      }
    };
    pane.pollTimer = setTimeout(pollOnce, 90);
  }

  function attachPaneWs(tab, pane, wsUrl) {
    stopPaneTransport(pane);
    let opened = false;
    try {
      const ws = new WebSocket(wsUrl);
      pane.ws = ws;
      const fallbackTimer = setTimeout(() => {
        if (pane.wsFallbackTimer === fallbackTimer) pane.wsFallbackTimer = null;
        if (!opened && !pane.disposed && pane.ws === ws && pane.transport !== 'ws') {
          try {
            ws.close();
          } catch {}
          startIpcFallback(tab, pane);
        }
      }, 1500);
      pane.wsFallbackTimer = fallbackTimer;

      ws.onopen = () => {
        opened = true;
        clearTimeout(fallbackTimer);
        if (pane.wsFallbackTimer === fallbackTimer) pane.wsFallbackTimer = null;
        if (pane.disposed) {
          ws.close();
          return;
        }
        pane.transport = 'ws';
        fitPane(pane);
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'data' || msg.type === 'replay') {
            if (typeof msg.seq === 'number') pane.cursor = Math.max(pane.cursor, msg.seq);
            if (msg.data) {
              pane.term.write(msg.data);
              inspectOutputForPrompts(pane, msg.data);
              if (msg.type === 'data') notePaneOutput(tab, pane, msg.data);
            }
          } else if (msg.type === 'ssh_state') {
            applySshStateUpdate(tab, pane, msg);
          } else if (msg.type === 'exit') {
            pane.alive = false;
            pane.exitCode = msg.exitCode ?? 0;
            clearPaneStreaming(pane);
            if (tab?.ssh) tab.ssh.lastIndicatorKey = getSshTabIndicator(tab)?.state || 'idle';
            hidePopup(pane);
            renderPaneOverlay(tab, pane);
            rerenderChrome?.();
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onerror = () => {
        clearTimeout(fallbackTimer);
        if (!opened) startIpcFallback(tab, pane);
      };

      ws.onclose = () => {
        if (pane.alive && pane.transport === 'ws') {
          startIpcFallback(tab, pane);
        }
      };
    } catch {
      startIpcFallback(tab, pane);
    }
  }

  async function startPaneSession(tab, pane, { keepReconnect = false } = {}) {
    if (!keepReconnect) {
      clearReconnect(pane);
      pane.reconnectCancelled = false;
    }
    pane.disposed = false;
    pane.sshState = 'connecting';
    pane.sshError = null;
    pane.alive = true;
    pane.exitCode = null;
    clearPaneStreaming(pane);
    pane.lastInputAt = 0;
    pane.cursor = 0;
    pane.cmdBuf = '';
    pane.tailBuf = '';
    pane.passwordPromptActive = false;
    pane.dismissedPromptLine = '';
    pane.connLogs = [
      {
        status: 'info',
        text: `Starting a new connection to "${pane.host.hostname || pane.host.sshAlias || ''}" port "${pane.host.port || 22}"`,
      },
    ];
    hidePopup(pane);
    renderPaneOverlay(tab, pane);
    if (tab?.ssh) tab.ssh.lastIndicatorKey = getSshTabIndicator(tab)?.state || 'idle';
    rerenderChrome?.();

    try {
      const latestHost = (pane.host.id && getHostById?.(pane.host.id)) || pane.host;
      pane.host = latestHost;
      const res = await callTool('sidekick_term_open', {
        kind: 'ssh',
        hostId: latestHost.id || undefined,
        host: !latestHost.id ? latestHost : undefined,
        title: latestHost.label || latestHost.hostname,
        cwd: pane.initialCwd || undefined,
        cols: pane.term.cols || 100,
        rows: pane.term.rows || 24,
      });
      if (pane.disposed) {
        if (res?.sessionId) callTool('sidekick_term_io', { action: 'close', sessionId: res.sessionId }).catch(() => {});
        return;
      }
      pane.sessionId = res.sessionId;
      pane.connLogs = res.connLogs || pane.connLogs;
      pane.sshState = res.sshState || 'connecting';
      pane.sshError = res.sshError || null;
      renderPaneOverlay(tab, pane);
      if (res.wsUrl) {
        attachPaneWs(tab, pane, res.wsUrl);
      } else {
        startIpcFallback(tab, pane);
      }
    } catch (err) {
      pane.alive = false;
      pane.sshState = 'failed';
      pane.sshError = err.message;
      pane.connLogs = [...pane.connLogs, { status: 'error', text: err.message }];
      renderPaneOverlay(tab, pane);
      rerenderChrome?.();
      if (/maximum of \d+ terminal sessions/i.test(String(err?.message || '')) && openTerminalMonitor) {
        showToast?.(`Terminal failed: ${err.message}`, {
          type: 'error',
          duration: 8000,
          action: { label: 'Monitor Terminals', onClick: () => openTerminalMonitor() },
        });
      }
    }
  }

  async function restartPaneSession(tab, pane) {
    closePaneBackend(pane);
    pane.term.reset();
    await startPaneSession(tab, pane);
  }

  function createPane(tab, host) {
    const id = `sshp_${paneSeq++}`;
    const el = document.createElement('div');
    el.className = 'ssh-pane';
    el.dataset.sshPaneId = id;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ssh-pane-close';
    closeBtn.title = 'Close split pane';
    closeBtn.setAttribute('aria-label', 'Close split pane');
    closeBtn.textContent = '×';

    const discBar = document.createElement('div');
    discBar.className = 'ssh-disconnect-bar';
    discBar.hidden = true;

    const termHostEl = document.createElement('div');
    termHostEl.className = 'ssh-term-host';

    const popupEl = document.createElement('div');
    popupEl.className = 'ssh-popup';
    popupEl.hidden = true;

    const overlayEl = document.createElement('div');
    overlayEl.className = 'ssh-overlay';
    overlayEl.hidden = false;

    el.appendChild(closeBtn);
    el.appendChild(discBar);
    el.appendChild(termHostEl);
    el.appendChild(popupEl);
    el.appendChild(overlayEl);

    const termSettings = getSettings?.() || {};
    const term = new Terminal({
      ...vscodeXtermOptions(termSettings),
      scrollback: 5000,
      theme: currentXtermTheme(termSettings.terminalTheme),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(termHostEl);

    const pane = {
      id,
      host: { ...host },
      sessionId: null,
      alive: true,
      exitCode: null,
      transport: null,
      ws: null,
      pollTimer: null,
      cursor: 0,
      streaming: false,
      streamTimer: null,
      lastInputAt: 0,
      sshState: 'connecting',
      sshError: null,
      connLogs: [],
      showLogs: false,
      term,
      fitAddon,
      el,
      termHostEl,
      popupEl,
      overlayEl,
      disconnectBarEl: discBar,
      cmdBuf: '',
      tailBuf: '',
      passwordPromptActive: false,
      dismissedPromptLine: '',
      lastPromptLine: '',
      popupMode: null,
      popupItems: [],
      popupIndex: 0,
      popupNavigated: false,
      sudoAddOpen: false,
    };

    closeBtn.onclick = (e) => {
      e.stopPropagation();
      closePane(tab, pane.id);
    };

    el.addEventListener('mousedown', () => {
      if (tab.ssh.activePaneId !== pane.id) {
        tab.ssh.activePaneId = pane.id;
        updatePaneClasses(tab);
      }
    });

    if (openContextMenu) {
      termHostEl.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (tab.ssh.activePaneId !== pane.id) {
          tab.ssh.activePaneId = pane.id;
          updatePaneClasses(tab);
        }
        openContextMenu(
          e,
          buildTerminalContextMenuItems({
            term,
            onPaste: (txt) => {
              if (pane.alive) writeToPane(pane, txt);
            },
            showToast,
          }),
        );
      };
    }

    // Keyboard interception for clipboard copy + find + Termius-style autocomplete & password autofill popup
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      if (isTerminalFindShortcut(ev)) {
        ev.preventDefault();
        ev.stopPropagation();
        findCtrl.open();
        return false;
      }
      if (isTerminalCopyShortcut(ev) && term.hasSelection()) {
        ev.preventDefault();
        ev.stopPropagation();
        copyFromTerminal(term, showToast, { selectionOnly: true });
        return false;
      }
      if (!pane.popupMode || pane.sudoAddOpen) return true;

      if (ev.key === 'Escape') {
        ev.preventDefault();
        if (pane.popupMode === 'password') {
          pane.dismissedPromptLine = pane.lastPromptLine;
        }
        hidePopup(pane);
        return false;
      }
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        pane.popupIndex = (pane.popupIndex + 1) % pane.popupItems.length;
        pane.popupNavigated = true;
        renderPopup(pane);
        return false;
      }
      if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        pane.popupIndex = (pane.popupIndex - 1 + pane.popupItems.length) % pane.popupItems.length;
        pane.popupNavigated = true;
        renderPopup(pane);
        return false;
      }
      if (ev.key === 'Tab') {
        ev.preventDefault();
        const item = pane.popupItems[pane.popupIndex];
        if (item) acceptPopupItem(pane, item, { run: pane.popupMode === 'password' });
        return false;
      }
      if (ev.key === 'Enter') {
        if (pane.popupMode === 'password' || pane.popupNavigated) {
          ev.preventDefault();
          const item = pane.popupItems[pane.popupIndex];
          if (item) acceptPopupItem(pane, item, { run: true });
          return false;
        }
        hidePopup(pane);
        return true;
      }
      return true;
    });

    term.onData((data) => {
      if (!pane.alive) return;
      writeToPane(pane, data);

      // If user starts typing manually during password prompt, dismiss popup cleanly
      if (pane.passwordPromptActive) {
        if (data === '\r' || data === '\n' || data === '\x03') {
          pane.passwordPromptActive = false;
          pane.dismissedPromptLine = '';
          hidePopup(pane);
        } else if (data.length >= 1 && data !== '\x1b[A' && data !== '\x1b[B') {
          pane.dismissedPromptLine = pane.lastPromptLine;
          hidePopup(pane);
        }
        return;
      }

      // Track typed line for command & snippet autocomplete
      if (data === '\r' || data === '\n') {
        if (pane.cmdBuf.trim()) recordHostHistory(hostKeyOf(pane.host), pane.cmdBuf);
        pane.cmdBuf = '';
        hidePopup(pane);
      } else if (data === '\x03' || data === '\x15' || data === '\x04') {
        pane.cmdBuf = '';
        hidePopup(pane);
      } else if (data === '\x7f' || data === '\b') {
        pane.cmdBuf = pane.cmdBuf.slice(0, -1);
        updateCommandAutocomplete(pane);
      } else if (data.startsWith('\x1b')) {
        // Arrow/escape sequences reset local buffer assumption
        pane.cmdBuf = '';
        hidePopup(pane);
      } else if (/^[\x20-\x7e]+$/.test(data)) {
        pane.cmdBuf += data;
        updateCommandAutocomplete(pane);
      }
    });

    return pane;
  }

  function updatePaneClasses(tab) {
    const ssh = tab.ssh;
    if (!ssh?.rootEl) return;
    ssh.rootEl.classList.toggle('split-h', ssh.splitDir === 'horizontal');
    ssh.rootEl.classList.toggle('split-v', ssh.splitDir !== 'horizontal');
    const multi = ssh.panes.length > 1;
    ssh.rootEl.classList.toggle('is-split', multi);
    for (let i = 0; i < ssh.panes.length; i++) {
      const p = ssh.panes[i];
      p.el.classList.toggle('focused', p.id === ssh.activePaneId);
      p.el.classList.toggle('has-divider', i > 0);
    }
  }

  function closePane(tab, paneId) {
    const ssh = tab?.ssh;
    if (!ssh) return;
    const idx = ssh.panes.findIndex((p) => p.id === paneId);
    if (idx === -1) return;
    const [removed] = ssh.panes.splice(idx, 1);
    clearReconnect(removed);
    closePaneBackend(removed);
    try {
      removed.term.dispose();
    } catch {}
    removed.el.remove();

    if (ssh.panes.length === 0) {
      closeWorkbenchTab?.(tab.key);
      return;
    }
    if (ssh.activePaneId === paneId) {
      ssh.activePaneId = ssh.panes[Math.max(0, idx - 1)].id;
    }
    updatePaneClasses(tab);
    scheduleFit(tab);
    rerenderChrome?.();
  }

  async function openSshTab(host, { customName = null, cwd = '' } = {}) {
    const rootEl = document.createElement('div');
    rootEl.className = 'ssh-panes split-v';
    const sshStateObj = {
      host: { ...host },
      panes: [],
      activePaneId: null,
      splitDir: 'vertical',
      rootEl,
      customName,
      renaming: false,
      unread: false,
      lastIndicatorKey: null,
    };
    const tab = openSshTabInWorkbench(host, sshStateObj);
    const pane = createPane(tab, host);
    pane.initialCwd = cwd || '';
    sshStateObj.panes.push(pane);
    sshStateObj.activePaneId = pane.id;
    rootEl.appendChild(pane.el);
    updatePaneClasses(tab);
    scheduleFit(tab);
    await startPaneSession(tab, pane);
    return tab;
  }

  async function duplicateTab(tab) {
    if (!tab?.ssh?.host) return null;
    return openSshTab(tab.ssh.host);
  }

  async function splitTab(tab, direction = 'horizontal') {
    if (!tab?.ssh) return;
    if (tab.ssh.panes.length >= 4) {
      showToast('Maximum of 4 split panes per SSH tab.');
      return;
    }
    tab.ssh.splitDir = direction === 'vertical' ? 'vertical' : 'horizontal';
    const pane = createPane(tab, tab.ssh.host);
    tab.ssh.panes.push(pane);
    tab.ssh.activePaneId = pane.id;
    tab.ssh.rootEl.appendChild(pane.el);
    updatePaneClasses(tab);
    scheduleFit(tab);
    await startPaneSession(tab, pane);
  }

  function renderSshTabBody(tab, body) {
    clearTabUnread(tab);
    body.classList.add('ssh-mode');
    if (!tab?.ssh?.rootEl) return;
    if (tab.ssh.rootEl.parentElement !== body) {
      body.innerHTML = '';
      body.appendChild(tab.ssh.rootEl);
    }
    updatePaneClasses(tab);

    if (!resizeObserver && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        const active = getActiveTab?.();
        if (active?.kind === 'ssh') scheduleFit(active);
      });
    }
    try {
      resizeObserver?.disconnect();
      resizeObserver?.observe(body);
    } catch {}

    scheduleFit(tab);
    const activePane =
      tab.ssh.panes.find((p) => p.id === tab.ssh.activePaneId) || tab.ssh.panes[0];
    if (activePane && activePane.sshState === 'connected') {
      activePane.term.focus();
    }
  }

  function disposeSshTab(tab) {
    if (!tab?.ssh) return;
    for (const p of tab.ssh.panes) {
      clearReconnect(p);
      closePaneBackend(p);
      try {
        p.term.dispose();
      } catch {}
    }
    tab.ssh.panes = [];
  }

  function sendSnippet(command, { run = true, all = false } = {}) {
    const clean = String(command || '').replace(/\r?\n$/, '');
    if (!clean) return 0;
    const payload = run ? `${clean}\r` : clean;
    const tabs = getAllSshTabs?.() || [];

    if (all) {
      let sent = 0;
      for (const t of tabs) {
        for (const p of t.ssh?.panes || []) {
          if (p.alive && p.sshState === 'connected') {
            writeToPane(p, payload);
            if (run) recordHostHistory(hostKeyOf(p.host), clean);
            sent++;
          }
        }
      }
      return sent;
    }

    const active = getActiveTab?.();
    if (active?.kind === 'ssh' && active.ssh) {
      const pane =
        active.ssh.panes.find((p) => p.id === active.ssh.activePaneId) || active.ssh.panes[0];
      if (pane && pane.alive) {
        writeToPane(pane, payload);
        if (run && !pane.passwordPromptActive) recordHostHistory(hostKeyOf(pane.host), clean);
        pane.term.focus();
        return 1;
      }
    }
    return 0;
  }

  function getLiveSshCount() {
    let count = 0;
    for (const t of getAllSshTabs?.() || []) {
      for (const p of t.ssh?.panes || []) {
        if (p.alive) count++;
      }
    }
    return count;
  }

  function syncTheme() {
    const theme = currentXtermTheme(getSettings?.().terminalTheme);
    for (const t of getAllSshTabs?.() || []) {
      for (const p of t.ssh?.panes || []) {
        if (p.term) p.term.options.theme = theme;
      }
    }
  }

  function applySettings(settings) {
    const fontSize = settings?.terminalFontSize || 12;
    const cursorBlink = Boolean(settings?.terminalCursorBlink);
    const theme = currentXtermTheme(settings?.terminalTheme);
    for (const t of getAllSshTabs?.() || []) {
      for (const p of t.ssh?.panes || []) {
        if (p.term) {
          p.term.options.fontSize = fontSize;
          p.term.options.cursorBlink = cursorBlink;
          p.term.options.theme = theme;
        }
      }
    }
    const active = getActiveTab?.();
    if (active?.kind === 'ssh') scheduleFit(active);
  }

  function getTabStatusSummary(tab) {
    const panes = tab?.ssh?.panes || [];
    const active = panes.find((p) => p.id === tab.ssh.activePaneId) || panes[0];
    if (!active) return 'SSH';
    const addr = `${active.host.username ? `${active.host.username}@` : ''}${active.host.hostname || active.host.sshAlias || ''}`;
    if (active.sshState === 'connecting') return `SSH connecting · ${addr}`;
    if (active.sshState === 'failed') return `SSH failed · ${addr}`;
    if (active.sshState === 'disconnected') return `SSH disconnected · ${addr}`;
    return panes.length > 1 ? `SSH (${panes.length} panes) · ${addr}` : `SSH connected · ${addr}`;
  }

  return {
    openSshTab,
    duplicateTab,
    splitTab,
    renderSshTabBody,
    disposeSshTab,
    sendSnippet,
    getLiveSshCount,
    syncTheme,
    applySettings,
    openFind: () => findCtrl.open(),
    getTabStatusSummary,
    clearTabUnread,
    copyActivePane: (tab) => {
      const panes = tab?.ssh?.panes || [];
      const active = panes.find((p) => p.id === tab.ssh.activePaneId) || panes[0];
      return copyFromTerminal(active?.term, showToast);
    },
    openSftpForTab: (tab) => {
      if (tab?.ssh?.host) openSftpForHost?.(tab.ssh.host);
    },
  };
}
