import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { esc } from '../highlight.mjs';
import { resolveXtermTheme } from './settings_view.mjs';
import { formatHostSshConfig } from './terminal_copy.mjs';
import {
  buildOscOpenCommand,
  buildTerminalContextMenuItems,
  copyFromTerminal,
  copyTextReliable,
  createTerminalFindController,
  formatRemoteOpenError,
  isSftpConnError,
  isTerminalCopyShortcut,
  isTerminalFindShortcut,
  parseNanoFileCommand,
  parseSkeditCommand,
  parseSkeditOsc,
} from './terminal_copy.mjs';
import { vscodeXtermOptions } from './terminal_drawer.mjs';
import { ci } from './codicons.mjs';
import { wireSashDrag } from './sash_drag.mjs';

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
  play: ci('play'),
  paste: ci('clippy'),
  plug: ci('plug'),
  sftp: ci('remote-explorer'),
  edit: ci('edit'),
  copy: ci('copy'),
  railToggle:
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.5"/><line x1="10.5" y1="2.25" x2="10.5" y2="13.75"/></svg>',
  sftpBelowToggle:
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.5"/><line x1="1.75" y1="9.25" x2="14.25" y2="9.25"/></svg>',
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
  openRemoteFile,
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
  createEmbeddedSftpTab,
  connectEmbeddedSftpTab,
  renderSftpTabBody,
  disconnectSftpTab,
  getHostTunnels,
  toggleHostTunnel,
  testHostConnection,
  openAdminPanel,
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
      }).then(
        () => {
          pane.inputFailed = false;
        },
        () => {
          // Say it once per outage, not once per keystroke.
          if (pane.inputFailed || pane.disposed) return;
          pane.inputFailed = true;
          pane.term.write('\r\n\x1b[2m--- input not sent ---\x1b[0m\r\n');
        },
      );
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
      return callTool('sidekick_term_io', { action: 'close', sessionId: sid }).catch(() => {});
    }
    return Promise.resolve();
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

    const isLoginSave = Boolean(
      latestHost.id && latestHost.source !== 'ssh_config' && !latestHost.hasPassword && !/\bsudo\b/i.test(pane.lastPromptLine || ''),
    );
    items.push({
      kind: 'add_sudo',
      label: isLoginSave ? 'Enter & save SSH password' : 'Add password for sudo',
      sub: isLoginSave
        ? 'Saves to OS Credential Store for auto-login'
        : latestHost.id
          ? 'Type & optionally save password'
          : 'Type masked password',
    });
    return items;
  }

  function buildCommandSuggestions(pane) {
    const query = pane.cmdBuf.trim();
    if (query.length < 2) return [];
    const qLower = query.toLowerCase();
    const seen = new Set();
    const candidates = [];

    const nanoCmd = parseNanoFileCommand(pane.cmdBuf);
    if (nanoCmd && !nanoCmd.isSudo) {
      const base = nanoCmd.target.split('/').filter(Boolean).pop() || nanoCmd.target;
      candidates.push({
        kind: 'open_editor',
        target: nanoCmd.target,
        line: nanoCmd.line,
        label: `Open ${base} in Sidekick Editor`,
        sub: nanoCmd.line ? `Edit via SFTP · line ${nanoCmd.line}` : 'Edit via SFTP in Monaco',
        rank: 100,
      });
    }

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

    if (item.kind === 'open_editor') {
      if (pane.cmdBuf.trim()) recordHostHistory(hostKeyOf(pane.host), pane.cmdBuf);
      pane.cmdBuf = '';
      hidePopup(pane);
      writeToPane(pane, `\x15${buildOscOpenCommand(item.target, { line: item.line })}\r`);
      pane.term.focus();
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
      const isLoginSave = Boolean(canSave && !pane.host?.hasPassword && !/\bsudo\b/i.test(pane.lastPromptLine || ''));
      el.innerHTML = `
        <form class="ssh-sudo-form" id="sshSudoForm">
          <div class="ssh-sudo-title">${isLoginSave ? 'SSH password for' : 'Password for'} ${esc(pane.host.label || pane.host.hostname)}</div>
          <input type="password" class="ssh-sudo-input" placeholder="${isLoginSave ? 'Enter SSH password' : 'Enter sudo password'}" aria-label="${isLoginSave ? 'SSH password' : 'Sudo password'}" autocomplete="current-password" required />
          ${
            canSave
              ? `<label class="db-checkbox"><input type="checkbox" class="ssh-sudo-save" checked /> ${isLoginSave ? 'Save password for auto-login' : 'Save password'}</label>`
              : ''
          }
          <div class="ssh-sudo-actions">
            <button type="submit" class="btn-sm primary">${isLoginSave ? 'Login & Save' : 'Fill'}</button>
            <button type="button" class="btn-sm secondary ssh-sudo-cancel">Cancel</button>
          </div>
        </form>`;
      el.hidden = false;
      positionPopupAtCursor(pane);
      const inp = el.querySelector('.ssh-sudo-input');
      if (inp) {
        inp.focus();
        inp.onkeydown = (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            pane.sudoAddOpen = false;
            hidePopup(pane);
            pane.term.focus();
          }
        };
      }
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
            const isEd = item.kind === 'open_editor';
            const icon =
              item.kind === 'add_sudo'
                ? SSH_ICONS.plus
                : isPw
                  ? SSH_ICONS.key
                  : isEd
                    ? SSH_ICONS.edit
                    : SSH_ICONS.cmd;
            const mainText = isPw || isEd ? item.label : item.command;
            const subText = isPw || isEd
              ? item.sub
              : item.label && item.label !== item.command
                ? `${item.source} · ${item.label}`
                : item.source;
            const hint = active ? (isPw ? '↵' : isEd ? (pane.popupNavigated ? '↵' : '↓ ↵') : 'Tab') : '';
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
      updateWorkbenchCtx(tab);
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
          if (!hadCursor) pane.replayingCount = (pane.replayingCount || 0) + 1;
          pane.term.write(res.data, !hadCursor ? () => { pane.replayingCount = Math.max(0, (pane.replayingCount || 1) - 1); } : undefined);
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
      } catch (err) {
        stopPaneTransport(pane);
        if (/was closed|not found/i.test(String(err?.message || ''))) {
          pane.sessionId = null;
          closePane(tab, pane.id);
        }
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
              const isReplay = msg.type === 'replay';
              if (isReplay) pane.replayingCount = (pane.replayingCount || 0) + 1;
              pane.term.write(
                msg.data,
                isReplay ? () => { pane.replayingCount = Math.max(0, (pane.replayingCount || 1) - 1); } : undefined,
              );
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

  async function startPaneSession(tab, pane, { keepReconnect = false, existingSessionId = '' } = {}) {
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
    pane.connLogs = existingSessionId
      ? [{ status: 'info', text: `Attaching to existing SSH session ${existingSessionId}…` }]
      : [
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
      const res = existingSessionId
        ? await callTool('sidekick_term_open', {
            kind: 'ssh',
            sessionId: existingSessionId,
            attachOnly: true,
            cols: pane.term.cols || 100,
            rows: pane.term.rows || 24,
          })
        : await callTool('sidekick_term_open', {
            kind: 'ssh',
            hostId: latestHost.id || undefined,
            host: !latestHost.id ? latestHost : undefined,
            title: latestHost.label || latestHost.hostname,
            cwd: pane.initialCwd || undefined,
            cols: pane.term.cols || 100,
            rows: pane.term.rows || 24,
          });
      if (pane.disposed) {
        if (!existingSessionId && res?.sessionId) {
          callTool('sidekick_term_io', { action: 'close', sessionId: res.sessionId }).catch(() => {});
        }
        return;
      }
      pane.sessionId = res.sessionId;
      pane.alive = res.alive !== false;
      pane.exitCode = res.exitCode ?? null;
      pane.connLogs = res.connLogs || pane.connLogs;
      pane.sshState = res.sshState || 'connecting';
      pane.sshError = res.sshError || null;
      renderPaneOverlay(tab, pane);
      rerenderChrome?.();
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

    if (term.parser?.registerOscHandler) {
      term.parser.registerOscHandler(777, (data) => {
        if (!pane.alive || pane.replayingCount > 0 || pane.sshState !== 'connected') return false;
        const req = parseSkeditOsc(data);
        if (!req) return false;
        openRemotePathFromTerminal(tab, pane, req);
        return true;
      });
    }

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
      replayingCount: 0,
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
        openContextMenu(e, [
          ...buildTerminalContextMenuItems({
            term,
            onPaste: (txt) => {
              if (pane.alive) writeToPane(pane, txt);
            },
            showToast,
          }),
          ...(pane.sessionId
            ? [
                { sep: true },
                {
                  label: 'Copy Sidekick ID',
                  onClick: async () => {
                    const ok = await copyTextReliable(pane.sessionId);
                    showToast(
                      ok ? `Copied Sidekick ID: ${pane.sessionId}` : 'Could not copy to clipboard',
                      ok ? 'success' : 'error',
                    );
                  },
                },
              ]
            : []),
        ]);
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
      if (!pane.popupMode || pane.sudoAddOpen) {
        if (
          ev.key === 'Enter' &&
          !pane.passwordPromptActive &&
          pane.sshState === 'connected' &&
          pane.term?.buffer?.active?.type !== 'alternate'
        ) {
          const sk = parseSkeditCommand(pane.cmdBuf);
          if (sk && !sk.isSudo) {
            ev.preventDefault();
            recordHostHistory(hostKeyOf(pane.host), pane.cmdBuf);
            pane.cmdBuf = '';
            hidePopup(pane);
            writeToPane(pane, `\x15${buildOscOpenCommand(sk.target, { line: sk.line })}\r`);
            return false;
          }
        }
        return true;
      }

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
        const item = pane.popupItems[pane.popupIndex];
        // Let Tab pass through for native remote filename completion when showing the nano editor suggestion
        if (item?.kind === 'open_editor' && !pane.popupNavigated) return true;
        ev.preventDefault();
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
        const sk =
          !pane.passwordPromptActive &&
          pane.sshState === 'connected' &&
          pane.term?.buffer?.active?.type !== 'alternate'
            ? parseSkeditCommand(pane.cmdBuf)
            : null;
        if (sk && !sk.isSudo) {
          ev.preventDefault();
          recordHostHistory(hostKeyOf(pane.host), pane.cmdBuf);
          pane.cmdBuf = '';
          hidePopup(pane);
          writeToPane(pane, `\x15${buildOscOpenCommand(sk.target, { line: sk.line })}\r`);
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
    if (!ssh) return Promise.resolve();
    const idx = ssh.panes.findIndex((p) => p.id === paneId);
    if (idx === -1) return Promise.resolve();
    const [removed] = ssh.panes.splice(idx, 1);
    clearReconnect(removed);
    try {
      removed.term.dispose();
    } catch {}
    removed.el.remove();

    if (ssh.panes.length === 0) {
      closeWorkbenchTab?.(tab.key);
    } else {
      if (ssh.activePaneId === paneId) {
        ssh.activePaneId = ssh.panes[Math.max(0, idx - 1)].id;
      }
      updatePaneClasses(tab);
      scheduleFit(tab);
      rerenderChrome?.();
    }
    return closePaneBackend(removed);
  }

  function closeSshSession(tab, sessionId) {
    const pane = tab?.ssh?.panes?.find((p) => p.sessionId === sessionId);
    if (!pane) return Promise.resolve(false);
    return closePane(tab, pane.id).then(() => true);
  }

  async function openSshTab(host, { customName = null, cwd = '', existingSessionId = '' } = {}) {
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
      wbMode: 'terminal',
      railOpen: false,
      sftpBelowOpen: false,
      sftpBelowPct: 48,
      embeddedSftp: null,
      probeResult: null,
      wbShellEl: null,
    };
    const tab = openSshTabInWorkbench(host, sshStateObj);
    const pane = createPane(tab, host);
    pane.initialCwd = cwd || '';
    sshStateObj.panes.push(pane);
    sshStateObj.activePaneId = pane.id;
    rootEl.appendChild(pane.el);
    updatePaneClasses(tab);
    scheduleFit(tab);
    await startPaneSession(tab, pane, { existingSessionId });
    return tab;
  }

  async function attachSshSession(sessionMeta) {
    if (!sessionMeta?.sessionId) return null;
    const rawTarget = String(sessionMeta.sshTarget || '').replace(/:\d+$/, '');
    const atIdx = rawTarget.indexOf('@');
    const parsedUser = atIdx > 0 ? rawTarget.slice(0, atIdx) : '';
    const parsedHost = atIdx > 0 ? rawTarget.slice(atIdx + 1) : rawTarget;
    const host =
      (sessionMeta.hostId && getHostById?.(sessionMeta.hostId)) || {
        id: sessionMeta.hostId || null,
        label: sessionMeta.title || parsedHost || 'SSH',
        hostname: parsedHost || sessionMeta.title || 'SSH',
        username: parsedUser,
        port: 22,
      };
    return openSshTab(host, {
      customName: sessionMeta.title || null,
      existingSessionId: sessionMeta.sessionId,
    });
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
    if (tab.ssh.wbMode !== 'terminal') {
      tab.ssh.wbMode = 'terminal';
    }
    const pane = createPane(tab, tab.ssh.host);
    tab.ssh.panes.push(pane);
    tab.ssh.activePaneId = pane.id;
    tab.ssh.rootEl.appendChild(pane.el);
    updatePaneClasses(tab);
    if (tab.ssh.wbShellEl) renderWorkbench(tab);
    scheduleFit(tab);
    await startPaneSession(tab, pane);
  }

  function currentHost(tab) {
    const h = tab?.ssh?.host;
    if (!h) return null;
    return (h.id && getHostById?.(h.id)) || h;
  }

  function ensureEmbeddedSftp(tab) {
    const ssh = tab?.ssh;
    if (!ssh || !createEmbeddedSftpTab) return null;
    if (!ssh.embeddedSftp) {
      const host = currentHost(tab) || ssh.host;
      ssh.embeddedSftp = createEmbeddedSftpTab(host);
      const p = Promise.resolve(connectEmbeddedSftpTab?.(ssh.embeddedSftp))
        .catch(() => {})
        .finally(() => {
          if (ssh.embeddedSftpPromise === p) ssh.embeddedSftpPromise = null;
        });
      ssh.embeddedSftpPromise = p;
    }
    return ssh.embeddedSftp;
  }

  async function connectEmbeddedSftpWithTracking(tab, emb) {
    if (!tab.ssh.embeddedSftpPromise && !emb.sftp.panes?.right?.connecting) {
      const p = Promise.resolve(connectEmbeddedSftpTab?.(emb))
        .catch(() => {})
        .finally(() => {
          if (tab.ssh.embeddedSftpPromise === p) tab.ssh.embeddedSftpPromise = null;
        });
      tab.ssh.embeddedSftpPromise = p;
    }
    await tab.ssh.embeddedSftpPromise;
    return emb.sftp.panes?.right?.connId || null;
  }

  async function openRemotePathFromTerminal(tab, pane, { remotePath, line = null, mode = 'edit' }) {
    if (!openRemoteFile || !remotePath) return;
    const host = currentHost(tab) || pane?.host || {};
    const hostLabel = host.label || host.hostname || 'SFTP';
    const fileName = remotePath.split('/').filter(Boolean).pop() || remotePath;
    const emb = ensureEmbeddedSftp(tab);
    if (!emb?.sftp) {
      showToast?.('SFTP is unavailable for this host', 'error');
      return;
    }
    let connId = emb.sftp.panes?.right?.connId || null;
    if (!connId) {
      showToast?.(`Connecting SFTP to open ${fileName}…`, 'info');
      connId = await connectEmbeddedSftpWithTracking(tab, emb);
    }
    if (!connId) {
      // No saved credentials or MFA required — surface the embedded SFTP pane so the user can authenticate
      tab.ssh.wbMode = 'sftp';
      renderWorkbench(tab);
      showToast?.('Authenticate SFTP to edit remote files in Sidekick Editor', 'error');
      return;
    }

    const openWithRetry = async (fn) => {
      let res = await fn(connId);
      if (!res?.ok && isSftpConnError(res?.error)) {
        // SFTP session dropped while SSH stayed open — reconnect once and retry
        emb.sftp.panes.right.connId = null;
        connId = await connectEmbeddedSftpWithTracking(tab, emb);
        if (!connId) {
          tab.ssh.wbMode = 'sftp';
          renderWorkbench(tab);
          showToast?.('SFTP connection lost — authenticate again to edit remote files', 'error');
          return null;
        }
        res = await fn(connId);
      }
      return res;
    };

    if (mode === 'missing') {
      showToast?.(`File not found: ${fileName}`, {
        type: 'warning',
        duration: 8000,
        action: {
          label: 'Create & Open',
          onClick: async () => {
            const createRes = await openWithRetry(async (cid) => {
              // Re-check first so we never wipe a file created after the terminal check
              const existing = await openRemoteFile({
                connId: cid,
                remotePath,
                hostLabel,
                line,
                dropTabOnError: true,
              });
              if (existing?.ok) return { ok: true, alreadyOpened: true };
              if (!/no such file|enoent/i.test(String(existing?.error || ''))) return existing;
              try {
                await callTool('sidekick_sftp', {
                  action: 'write_file',
                  connId: cid,
                  remotePath,
                  content: '',
                });
                return { ok: true, alreadyOpened: false };
              } catch (err) {
                return { ok: false, error: err?.message || String(err) };
              }
            });
            if (!createRes) return;
            if (!createRes.ok) {
              showToast?.(formatRemoteOpenError(remotePath, createRes.error), 'error');
              return;
            }
            if (createRes.alreadyOpened) return;
            const opened = await openRemoteFile({
              connId,
              remotePath,
              hostLabel,
              line,
              dropTabOnError: true,
            });
            if (!opened?.ok) {
              showToast?.(formatRemoteOpenError(remotePath, opened?.error), 'error');
            }
          },
        },
      });
      return;
    }

    const res = await openWithRetry((cid) =>
      openRemoteFile({ connId: cid, remotePath, hostLabel, line, dropTabOnError: true }),
    );
    if (!res) return;
    if (!res.ok) {
      showToast?.(formatRemoteOpenError(remotePath, res.error), 'error');
      return;
    }
    if (mode === 'ro') {
      showToast?.(`Opened ${fileName} (read-only: no write permission — save may require sudo nano)`, {
        type: 'warning',
        duration: 5000,
      });
    }
  }

  function updateWorkbenchCtx(tab) {
    const statusEl = tab?.ssh?.wbShellEl?.querySelector('[data-ssh-wb-status]');
    if (!statusEl) return;
    const ssh = tab.ssh;
    const host = currentHost(tab) || ssh.host || {};
    const activePane = ssh.panes.find((p) => p.id === ssh.activePaneId) || ssh.panes[0];
    const st = activePane?.sshState || 'connecting';
    const dotCls = st === 'connected' ? 'is-live' : st === 'failed' ? 'is-error' : st === 'connecting' ? 'is-connecting' : '';
    const stateLabel =
      st === 'connected'
        ? host.proxyJump
          ? `Connected via ${host.proxyJump}`
          : `Connected · ${host.label || host.hostname || 'SSH'}`
        : st === 'failed'
          ? 'Connection failed'
          : st === 'disconnected'
            ? 'Disconnected'
            : `Connecting to ${host.hostname || host.sshAlias || 'host'}…`;
    const tunnels = host.id && getHostTunnels ? getHostTunnels(host.id) : [];
    const activeCount = tunnels.filter((t) => t.runtime && (t.runtime.status === 'active' || t.runtime.status === 'starting')).length;
    const probe = ssh.probeResult;
    const probeHtml = probe
      ? `<span class="ssh-wb-probe ${probe.busy ? '' : probe.ok ? 'is-ok' : 'is-err'}" title="${esc(probe.message)}">${esc(probe.busy ? 'Testing…' : probe.message)}</span>`
      : '';
    statusEl.innerHTML = `
      <span class="hosts-dot ${dotCls}" title="${esc(stateLabel)}" aria-label="${esc(stateLabel)}"></span>
      ${host.proxyJump ? `<span class="ssh-wb-jump sk-sensitive" title="${esc(stateLabel)}">via ${esc(host.proxyJump)}</span>` : ''}
      ${activeCount ? `<span class="host-meta-tag is-on">${activeCount} live</span>` : ''}
      ${probeHtml}
      <button type="button" class="btn-sm secondary ssh-wb-probe-btn" data-ssh-wb-probe title="Test SSH connection" ${probe?.busy ? 'disabled' : ''}>${probe?.busy ? 'Testing…' : 'Test'}</button>
    `;
    const probeBtn = statusEl.querySelector('[data-ssh-wb-probe]');
    if (probeBtn) probeBtn.onclick = () => runHostProbe(tab);
  }

  async function runHostProbe(tab) {
    const ssh = tab?.ssh;
    if (!ssh || !testHostConnection || ssh.probeResult?.busy) return;
    const host = currentHost(tab) || ssh.host;
    ssh.probeResult = { busy: true, ok: true, message: 'Testing…' };
    updateWorkbenchCtx(tab);
    try {
      const res = await testHostConnection(host);
      const msg = res?.via
        ? `Handshake OK via ${res.via} (${res.durationMs} ms)`
        : `Handshake OK (${res?.durationMs ?? 0} ms)`;
      ssh.probeResult = { busy: false, ok: true, message: msg };
    } catch (err) {
      ssh.probeResult = { busy: false, ok: false, message: err.message };
    }
    updateWorkbenchCtx(tab);
    if (ssh.wbMode === 'config') renderWorkbenchAlt(tab);
  }

  function renderTunnelsAndTopologyHtml(host, tunnels) {
    const hasJump = Boolean(host.proxyJump);
    const t0 = tunnels[0];
    const t1 = tunnels[1];
    const isTunnelOn = (t) => Boolean(t?.runtime && (t.runtime.status === 'active' || t.runtime.status === 'starting'));
    const rulesHtml = tunnels.length
      ? tunnels
          .map(({ rule, index, runtime, busy }) => {
            const on = isTunnelOn({ runtime });
            const status = busy ? 'working…' : runtime ? runtime.status : 'stopped';
            const desc =
              rule.type === 'dynamic'
                ? `SOCKS ${rule.bindAddress || '127.0.0.1'}:${rule.bindPort}`
                : `${rule.type === 'local' ? 'L' : 'R'} ${rule.bindAddress || '127.0.0.1'}:${rule.bindPort} → ${rule.destHost}:${rule.destPort}`;
            return `
              <div class="ssh-tun-card">
                <div class="ssh-tun-info">
                  <div class="ssh-tun-title">${esc(rule.label || rule.type.toUpperCase())}</div>
                  <div class="ssh-tun-desc sk-sensitive">${esc(desc)}</div>
                </div>
                <span class="pf-tunnel-status ${runtime?.status === 'failed' ? 'is-error' : on ? 'is-on' : ''}">${esc(status)}</span>
                <button type="button" class="btn-sm ${on ? 'secondary' : 'primary'}" data-wb-tunnel-toggle="${index}" ${busy ? 'disabled' : ''}>${on ? 'Stop' : 'Start'}</button>
              </div>`;
          })
          .join('')
      : `<div class="sidebar-empty" style="padding:10px 0">No port forwarding rules configured on this host.${host.id && host.source === 'local' ? ' Add rules via Edit Host.' : ''}</div>`;

    return `
      <div class="ssh-wb-tunnels-wrap">
        <div class="ssh-wb-tunnels-list">
          <div class="ssh-wb-section-hdr">
            <span>Port Forwarding Rules <span class="sk-count">${tunnels.length}</span></span>
            ${host.id && host.source === 'local' ? `<button type="button" class="btn-sm secondary" data-wb-edit-host>Edit Rules…</button>` : ''}
          </div>
          ${rulesHtml}
        </div>
        <div class="ssh-topo-canvas" aria-label="SSH connection topology">
          <div class="ssh-topo-stage">
            <svg class="ssh-topo-svg" viewBox="0 0 740 340" aria-hidden="true">
              <path d="M 210 88 C 235 88, 235 88, 260 88" fill="none" stroke="var(--sk-git-added)" stroke-width="2" />
              ${
                hasJump
                  ? `<path d="M 450 88 C 475 88, 475 88, 500 88" fill="none" stroke="var(--sk-focus)" stroke-width="2" />`
                  : `<path d="M 210 88 C 350 88, 360 88, 500 88" fill="none" stroke="var(--sk-focus)" stroke-width="2" />`
              }
              ${
                t0
                  ? `<path d="M 600 144 C 600 185, 360 185, 340 218" fill="none" stroke="${isTunnelOn(t0) ? 'var(--sk-git-added)' : 'var(--sk-warning-fg)'}" stroke-width="2" ${isTunnelOn(t0) ? '' : 'stroke-dasharray="5 3"'} />`
                  : ''
              }
              ${
                t1
                  ? `<path d="M 600 144 C 600 185, 600 185, 600 218" fill="none" stroke="${isTunnelOn(t1) ? 'var(--sk-git-added)' : 'var(--sk-warning-fg)'}" stroke-width="1.8" ${isTunnelOn(t1) ? '' : 'stroke-dasharray="5 3"'} />`
                  : ''
              }
            </svg>
            <div class="ssh-topo-node" style="left:16px;top:36px">
              <div class="ssh-topo-nh"><span>This Mac</span><span class="host-meta-tag is-on">Local</span></div>
              <div class="ssh-topo-nr"><span>Client</span><span>Sidekick SSH</span></div>
              <div class="ssh-topo-nr"><span>Agent</span><span>${host.agentForwarding ? 'Forwarding On' : 'Off'}</span></div>
            </div>
            ${
              hasJump
                ? `<div class="ssh-topo-node" style="left:260px;top:36px">
                    <div class="ssh-topo-nh"><span class="sk-sensitive">${esc(host.proxyJump)}</span><span class="host-meta-tag">Jump</span></div>
                    <div class="ssh-topo-nr"><span>Role</span><span>ProxyJump</span></div>
                    <div class="ssh-topo-nr"><span>Auth</span><span>${esc(host.identityFile ? 'Key' : 'Agent/Pw')}</span></div>
                  </div>`
                : ''
            }
            <div class="ssh-topo-node is-target" style="left:500px;top:36px">
              <div class="ssh-topo-nh"><span>${esc(host.label || host.hostname)}</span><span class="host-meta-tag">${esc((host.protocol || 'ssh').toUpperCase())}</span></div>
              <div class="ssh-topo-nr sk-sensitive"><span>Host</span><span>${esc(host.username ? `${host.username}@` : '')}${esc(host.hostname || '')}:${host.port || 22}</span></div>
              <div class="ssh-topo-nr sk-sensitive"><span>Key</span><span>${esc(host.identityFile || 'Default / Pw')}</span></div>
            </div>
            ${
              t0
                ? `<div class="ssh-topo-node" style="left:250px;top:218px">
                    <div class="ssh-topo-nh"><span>${esc(t0.rule.label || t0.rule.type)}</span><span class="host-meta-tag ${isTunnelOn(t0) ? 'is-on' : ''}">${isTunnelOn(t0) ? 'Active' : 'Stopped'}</span></div>
                    <div class="ssh-topo-nr sk-sensitive"><span>Bind</span><span>${esc(t0.rule.bindAddress || '127.0.0.1')}:${t0.rule.bindPort}</span></div>
                    <div class="ssh-topo-nr sk-sensitive"><span>Target</span><span>${t0.rule.type === 'dynamic' ? 'SOCKS5' : `${esc(t0.rule.destHost)}:${t0.rule.destPort}`}</span></div>
                  </div>`
                : ''
            }
            ${
              t1
                ? `<div class="ssh-topo-node" style="left:500px;top:218px">
                    <div class="ssh-topo-nh"><span>${esc(t1.rule.label || t1.rule.type)}</span><span class="host-meta-tag ${isTunnelOn(t1) ? 'is-on' : ''}">${isTunnelOn(t1) ? 'Active' : 'Stopped'}</span></div>
                    <div class="ssh-topo-nr sk-sensitive"><span>Bind</span><span>${esc(t1.rule.bindAddress || '127.0.0.1')}:${t1.rule.bindPort}</span></div>
                    <div class="ssh-topo-nr sk-sensitive"><span>Target</span><span>${t1.rule.type === 'dynamic' ? 'SOCKS5' : `${esc(t1.rule.destHost)}:${t1.rule.destPort}`}</span></div>
                  </div>`
                : ''
            }
          </div>
        </div>
      </div>`;
  }

  function renderWorkbenchAlt(tab) {
    const ssh = tab?.ssh;
    const altSlot = ssh?.wbShellEl?.querySelector('[data-ssh-wb-alt]');
    if (!altSlot) return;
    const host = currentHost(tab) || ssh.host || {};
    if (ssh.wbMode === 'sftp') {
      const emb = ensureEmbeddedSftp(tab);
      if (emb && renderSftpTabBody) {
        renderSftpTabBody(emb, altSlot);
      } else {
        altSlot.innerHTML = '<div class="sidebar-empty">SFTP is unavailable.</div>';
      }
      return;
    }
    altSlot.classList.remove('sftp-mode');
    if (ssh.wbMode === 'tunnels') {
      const tunnels = host.id && getHostTunnels ? getHostTunnels(host.id) : [];
      altSlot.innerHTML = renderTunnelsAndTopologyHtml(host, tunnels);
      const canvas = altSlot.querySelector('.ssh-topo-canvas');
      const stage = altSlot.querySelector('.ssh-topo-stage');
      const fitTopo = () => {
        if (!canvas || !stage) return;
        const cw = canvas.clientWidth || 0;
        if (cw > 120 && cw < 764) {
          const scale = Math.max(0.62, Math.min(1, (cw - 24) / 740));
          stage.style.transform = `scale(${scale.toFixed(3)})`;
          stage.style.transformOrigin = 'top left';
          stage.style.width = `${Math.round(740 * scale)}px`;
          stage.style.height = `${Math.round(340 * scale)}px`;
        } else {
          stage.style.transform = '';
          stage.style.transformOrigin = '';
          stage.style.width = '';
          stage.style.height = '';
        }
      };
      requestAnimationFrame(fitTopo);
      altSlot.querySelectorAll('[data-wb-tunnel-toggle]').forEach((btn) => {
        btn.onclick = async () => {
          await toggleHostTunnel?.(host, Number(btn.dataset.wbTunnelToggle));
          renderWorkbench(tab);
        };
      });
      const editBtn = altSlot.querySelector('[data-wb-edit-host]');
      if (editBtn && host.id) editBtn.onclick = () => openEditHost?.(host.id);
      return;
    }
    if (ssh.wbMode === 'config') {
      const target = `${host.username ? `${host.username}@` : ''}${host.hostname || host.sshAlias || ''}:${host.port || 22}`;
      const probe = ssh.probeResult;
      altSlot.innerHTML = `
        <div class="ssh-wb-config-wrap scroller">
          <div class="ssh-wb-config-card">
            <div class="ssh-wb-section-hdr">
              <span>Host Configuration · ${esc(host.label || host.hostname)}</span>
              <span class="host-meta-tag">${esc((host.protocol || 'ssh').toUpperCase())}</span>
            </div>
            <div class="ssh-wb-kv-grid">
              <div><span class="muted">Target</span><div class="sk-sensitive mono">${esc(target)}</div></div>
              <div><span class="muted">Jump Host</span><div class="sk-sensitive mono">${esc(host.proxyJump || 'Direct')}</div></div>
              <div><span class="muted">Identity File</span><div class="sk-sensitive mono">${esc(host.identityFile || 'Default / Password')}</div></div>
              <div><span class="muted">Group</span><div>${esc(host.group || 'General')}</div></div>
              <div><span class="muted">Keepalive</span><div class="mono">${host.keepAliveInterval ? `${host.keepAliveInterval}s` : 'Off'}</div></div>
              <div><span class="muted">Options</span><div>${host.agentForwarding ? 'Agent Fwd · ' : ''}${host.autoReconnect !== false ? 'Auto-Reconnect' : 'Manual Reconnect'}</div></div>
            </div>
            ${probe && !probe.busy ? `<div class="db-form-test-status ${probe.ok ? 'is-ok' : 'is-error'}">${esc(probe.message)}</div>` : ''}
            <div class="hosts-form-actions" style="flex-wrap:wrap">
              ${host.id && host.source !== 'ssh_config' ? `<button type="button" class="btn-sm primary" data-wb-cfg-edit>Edit Host in Sidebar</button>` : ''}
              <button type="button" class="btn-sm secondary" data-wb-cfg-probe>${probe?.busy ? 'Testing…' : 'Test Connection'}</button>
              <button type="button" class="btn-sm secondary" data-wb-cfg-copy>${SSH_ICONS.copy} Copy SSH Config</button>
              ${openAdminPanel ? `<button type="button" class="btn-sm secondary" data-wb-cfg-keys>${SSH_ICONS.key} SSH Keys…</button>` : ''}
              ${openAdminPanel ? `<button type="button" class="btn-sm secondary" data-wb-cfg-known>Known Hosts…</button>` : ''}
            </div>
          </div>
        </div>`;
      altSlot.querySelector('[data-wb-cfg-edit]')?.addEventListener('click', () => openEditHost?.(host.id));
      altSlot.querySelector('[data-wb-cfg-probe]')?.addEventListener('click', () => runHostProbe(tab));
      altSlot.querySelector('[data-wb-cfg-copy]')?.addEventListener('click', async () => {
        const ok = await copyTextReliable(formatHostSshConfig(host));
        showToast?.(ok ? `Copied SSH config for "${host.label || host.hostname}"` : 'Could not copy SSH config');
      });
      altSlot.querySelector('[data-wb-cfg-keys]')?.addEventListener('click', () => openAdminPanel?.('keys'));
      altSlot.querySelector('[data-wb-cfg-known]')?.addEventListener('click', () => openAdminPanel?.('known'));
    }
  }

  function renderWorkbenchRail(tab) {
    const ssh = tab?.ssh;
    const railEl = ssh?.wbShellEl?.querySelector('[data-ssh-wb-rail-pane]');
    if (!railEl) return;
    railEl.hidden = !ssh.railOpen;
    if (!ssh.railOpen) return;
    const host = currentHost(tab) || ssh.host || {};
    const snippets = getSnippets?.() || [];
    const tunnels = host.id && getHostTunnels ? getHostTunnels(host.id) : [];
    const activeCount = tunnels.filter((t) => t.runtime && (t.runtime.status === 'active' || t.runtime.status === 'starting')).length;
    const snippetsHtml = snippets.length
      ? snippets
          .slice(0, 8)
          .map(
            (sn) => `
          <div class="ssh-rail-snip" data-rail-snip-run="${esc(sn.id)}" role="button" tabindex="0" title="Click to run in active terminal">
            <div class="ssh-rail-snip-main">
              <strong>${esc(sn.title)}</strong>
              <code class="sk-sensitive">${esc(String(sn.command || '').split('\n')[0])}</code>
            </div>
            <button type="button" class="row-action-btn" data-rail-snip-paste="${esc(sn.id)}" title="Paste without Enter" aria-label="Paste ${esc(sn.title)}">${SSH_ICONS.paste}</button>
          </div>`,
          )
          .join('')
      : '<div class="muted" style="font-size:11px">No snippets saved yet.</div>';

    const tunnelsHtml = tunnels.length
      ? tunnels
          .map(({ rule, index, runtime, busy }) => {
            const on = runtime && (runtime.status === 'active' || runtime.status === 'starting');
            const label = rule.type === 'dynamic' ? `D :${rule.bindPort}` : `${rule.type === 'local' ? 'L' : 'R'} :${rule.bindPort}`;
            return `
              <div class="ssh-rail-tun">
                <span class="mono sk-sensitive" title="${esc(rule.destHost ? `${rule.destHost}:${rule.destPort}` : 'SOCKS5')}">${esc(label)}</span>
                <button type="button" class="btn-sm ${on ? 'secondary' : 'primary'}" data-rail-tun-toggle="${index}" ${busy ? 'disabled' : ''}>${busy ? '…' : on ? 'Stop' : 'Start'}</button>
              </div>`;
          })
          .join('')
      : '<div class="muted" style="font-size:11px">No port forward rules.</div>';

    railEl.innerHTML = `
      <div class="ssh-rail-head">
        <span>Host Context Rail</span>
        <span class="mono" style="color:var(--sk-link)">${esc(host.label || host.hostname)}</span>
      </div>
      <div class="ssh-rail-sec">
        <div class="ssh-rail-sec-title"><span>Quick Snippets</span><span class="muted">${snippets.length}</span></div>
        ${snippetsHtml}
      </div>
      <div class="ssh-rail-sec">
        <div class="ssh-rail-sec-title"><span>Port Forwarding</span><span>${activeCount} live</span></div>
        ${tunnelsHtml}
      </div>
      <div class="ssh-rail-sec" style="border-bottom:none">
        <div class="ssh-rail-sec-title"><span>Route &amp; Identity</span></div>
        <div class="ssh-rail-meta sk-sensitive">
          Target: ${esc(host.username ? `${host.username}@` : '')}${esc(host.hostname || host.sshAlias || '')}:${host.port || 22}<br/>
          Jump: ${esc(host.proxyJump || 'Direct')}<br/>
          Key: ${esc(host.identityFile || 'Default / Password')}
        </div>
      </div>
    `;

    railEl.querySelectorAll('[data-rail-snip-run]').forEach((card) => {
      card.onclick = (e) => {
        if (e.target.closest('[data-rail-snip-paste]')) return;
        const sn = snippets.find((x) => x.id === card.dataset.railSnipRun);
        if (sn) {
          if (ssh.wbMode !== 'terminal') {
            ssh.wbMode = 'terminal';
            renderWorkbench(tab);
          }
          sendSnippet(sn.command, { run: true });
          showToast?.(`Ran "${sn.title}"`);
        }
      };
    });
    railEl.querySelectorAll('[data-rail-snip-paste]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const sn = snippets.find((x) => x.id === btn.dataset.railSnipPaste);
        if (sn) {
          if (ssh.wbMode !== 'terminal') {
            ssh.wbMode = 'terminal';
            renderWorkbench(tab);
          }
          sendSnippet(sn.command, { run: false });
          showToast?.(`Pasted "${sn.title}"`);
        }
      };
    });
    railEl.querySelectorAll('[data-rail-tun-toggle]').forEach((btn) => {
      btn.onclick = async () => {
        await toggleHostTunnel?.(host, Number(btn.dataset.railTunToggle));
        renderWorkbench(tab);
      };
    });
  }

  function renderWorkbench(tab) {
    const ssh = tab?.ssh;
    if (!ssh) return;
    if (!ssh.wbShellEl) {
      const shell = document.createElement('div');
      shell.className = 'ssh-wb-shell';
      shell.innerHTML = `
        <div class="ssh-wb-hdr" data-ssh-wb-hdr></div>
        <div class="ssh-wb-work">
          <div class="ssh-wb-center">
            <div class="ssh-wb-term-slot" data-ssh-wb-term-slot></div>
            <div class="ssh-wb-sftp-sash" data-ssh-wb-sftp-sash role="separator" aria-orientation="horizontal" title="Drag to resize Terminal / SFTP (double-click to reset)" hidden></div>
            <div class="ssh-wb-sftp-below" data-ssh-wb-sftp-below-box hidden>
              <div class="ssh-wb-sftp-below-hdr">
                <span>Dual-Pane SFTP</span>
                <button type="button" class="icon-btn" data-ssh-wb-sftp-below-close title="Close SFTP Panel" aria-label="Close SFTP Panel">${SSH_ICONS.cross}</button>
              </div>
              <div class="ssh-wb-sftp-below-body" data-ssh-wb-sftp-below-body></div>
            </div>
            <div class="ssh-wb-alt-slot" data-ssh-wb-alt hidden></div>
          </div>
          <aside class="ssh-wb-rail scroller" data-ssh-wb-rail-pane aria-label="Host Context Rail"></aside>
        </div>
      `;
      shell.querySelector('[data-ssh-wb-term-slot]').appendChild(ssh.rootEl);
      shell.querySelector('[data-ssh-wb-sftp-below-close]').onclick = () => {
        ssh.sftpBelowOpen = false;
        renderWorkbench(tab);
      };
      const belowSash = shell.querySelector('[data-ssh-wb-sftp-sash]');
      const centerEl = shell.querySelector('.ssh-wb-center');
      if (belowSash && centerEl) {
        const applyPct = (pct) => {
          const clamped = Math.max(20, Math.min(78, Math.round(pct * 10) / 10));
          ssh.sftpBelowPct = clamped;
          centerEl.style.setProperty('--ssh-sftp-below', `${clamped}%`);
          scheduleFit(tab);
        };
        wireSashDrag(belowSash, {
          move: (e) => {
            const rect = centerEl.getBoundingClientRect();
            if (rect.height <= 0) return;
            const fromBottom = rect.bottom - e.clientY;
            applyPct((fromBottom / rect.height) * 100);
          },
        });
        belowSash.ondblclick = () => applyPct(48);
      }
      ssh.wbShellEl = shell;
    }

    const host = currentHost(tab) || ssh.host || {};
    const tunnels = host.id && getHostTunnels ? getHostTunnels(host.id) : [];
    const targetAddr = `${host.username ? `${host.username}@` : ''}${host.hostname || host.sshAlias || ''}:${host.port || 22}`;
    const canSftp = (host.protocol || 'ssh') === 'ssh' && Boolean(createEmbeddedSftpTab);
    const hdrEl = ssh.wbShellEl.querySelector('[data-ssh-wb-hdr]');
    hdrEl.innerHTML = `
      <div class="ssh-wb-seg" role="tablist" aria-label="SSH Workbench Mode">
        <button type="button" role="tab" aria-selected="${ssh.wbMode === 'terminal'}" class="${ssh.wbMode === 'terminal' ? 'is-active' : ''}" data-ssh-wb-mode="terminal">Terminal</button>
        ${canSftp ? `<button type="button" role="tab" aria-selected="${ssh.wbMode === 'sftp'}" class="${ssh.wbMode === 'sftp' ? 'is-active' : ''}" data-ssh-wb-mode="sftp">SFTP</button>` : ''}
        <button type="button" role="tab" aria-selected="${ssh.wbMode === 'tunnels'}" class="${ssh.wbMode === 'tunnels' ? 'is-active' : ''}" data-ssh-wb-mode="tunnels">Tunnels <span class="sk-count">${tunnels.length}</span></button>
        <button type="button" role="tab" aria-selected="${ssh.wbMode === 'config'}" class="${ssh.wbMode === 'config' ? 'is-active' : ''}" data-ssh-wb-mode="config">Config</button>
      </div>
      <div class="ssh-wb-hdr-right">
        <div class="ssh-wb-status" data-ssh-wb-status></div>
        ${
          ssh.wbMode === 'terminal' && canSftp
            ? `<button type="button" class="icon-btn ${ssh.sftpBelowOpen ? 'is-active' : ''}" data-ssh-wb-sftp-below title="${ssh.sftpBelowOpen ? 'Hide SFTP Below Terminal' : 'Show SFTP Below Terminal'}" aria-label="Toggle SFTP Below Terminal" aria-pressed="${ssh.sftpBelowOpen ? 'true' : 'false'}">${SSH_ICONS.sftpBelowToggle}</button>`
            : ''
        }
        <button type="button" class="icon-btn ${ssh.railOpen ? 'is-active' : ''}" data-ssh-wb-rail title="${ssh.railOpen ? 'Hide Host Context Rail' : 'Show Host Context Rail'}" aria-label="Toggle Host Context Rail" aria-pressed="${ssh.railOpen ? 'true' : 'false'}">${SSH_ICONS.railToggle}</button>
      </div>
    `;
    hdrEl.querySelectorAll('[data-ssh-wb-mode]').forEach((btn) => {
      btn.onclick = () => {
        ssh.wbMode = btn.dataset.sshWbMode;
        renderWorkbench(tab);
      };
    });
    const belowBtn = hdrEl.querySelector('[data-ssh-wb-sftp-below]');
    if (belowBtn) {
      belowBtn.onclick = () => {
        ssh.sftpBelowOpen = !ssh.sftpBelowOpen;
        renderWorkbench(tab);
      };
    }
    const railBtn = hdrEl.querySelector('[data-ssh-wb-rail]');
    if (railBtn) {
      railBtn.onclick = () => {
        ssh.railOpen = !ssh.railOpen;
        renderWorkbench(tab);
      };
    }

    const centerEl = ssh.wbShellEl.querySelector('.ssh-wb-center');
    const termSlot = ssh.wbShellEl.querySelector('[data-ssh-wb-term-slot]');
    const belowSash = ssh.wbShellEl.querySelector('[data-ssh-wb-sftp-sash]');
    const belowBox = ssh.wbShellEl.querySelector('[data-ssh-wb-sftp-below-box]');
    const belowBody = ssh.wbShellEl.querySelector('[data-ssh-wb-sftp-below-body]');
    const altSlot = ssh.wbShellEl.querySelector('[data-ssh-wb-alt]');

    const isTermMode = ssh.wbMode === 'terminal';
    const showBelow = isTermMode && ssh.sftpBelowOpen && canSftp;
    centerEl?.classList.toggle('has-sftp-below', showBelow);
    centerEl?.style.setProperty('--ssh-sftp-below', `${ssh.sftpBelowPct || 48}%`);
    termSlot.hidden = !isTermMode;
    if (belowSash) belowSash.hidden = !showBelow;
    belowBox.hidden = !showBelow;
    altSlot.hidden = isTermMode;

    if (showBelow) {
      const emb = ensureEmbeddedSftp(tab);
      if (emb && renderSftpTabBody) renderSftpTabBody(emb, belowBody);
    } else if (!isTermMode) {
      renderWorkbenchAlt(tab);
    }

    updateWorkbenchCtx(tab);
    renderWorkbenchRail(tab);
    if (isTermMode) scheduleFit(tab);
  }

  function refreshEmbeddedSftp(tab) {
    const ssh = tab?.ssh;
    if (!ssh?.wbShellEl || !ssh.embeddedSftp || !renderSftpTabBody) return;
    if (ssh.wbMode === 'sftp') {
      const altSlot = ssh.wbShellEl.querySelector('[data-ssh-wb-alt]');
      if (altSlot && !altSlot.hidden) renderSftpTabBody(ssh.embeddedSftp, altSlot);
    } else if (ssh.wbMode === 'terminal' && ssh.sftpBelowOpen) {
      const belowBody = ssh.wbShellEl.querySelector('[data-ssh-wb-sftp-below-body]');
      if (belowBody) renderSftpTabBody(ssh.embeddedSftp, belowBody);
    }
  }

  function renderSshTabBody(tab, body) {
    clearTabUnread(tab);
    body.classList.add('ssh-mode');
    if (!tab?.ssh?.rootEl) return;
    renderWorkbench(tab);
    if (tab.ssh.wbShellEl.parentElement !== body) {
      body.innerHTML = '';
      body.appendChild(tab.ssh.wbShellEl);
    }
    updatePaneClasses(tab);

    if (!resizeObserver && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        const active = getActiveTab?.();
        if (active?.kind === 'ssh' && active.ssh?.wbMode === 'terminal') scheduleFit(active);
      });
    }
    try {
      resizeObserver?.disconnect();
      resizeObserver?.observe(body);
    } catch {}

    if (tab.ssh.wbMode === 'terminal') {
      scheduleFit(tab);
      const activePane =
        tab.ssh.panes.find((p) => p.id === tab.ssh.activePaneId) || tab.ssh.panes[0];
      if (activePane && activePane.sshState === 'connected') {
        activePane.term.focus();
      }
    }
  }

  function disposeSshTab(tab) {
    if (!tab?.ssh) return;
    if (tab.ssh.embeddedSftp) {
      disconnectSftpTab?.(tab.ssh.embeddedSftp).catch?.(() => {});
      tab.ssh.embeddedSftp = null;
    }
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
    attachSshSession,
    closeSshSession,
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
    refreshEmbeddedSftp,
    refreshWorkbench: (tab) => {
      if (tab?.kind === 'ssh') renderWorkbench(tab);
    },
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
