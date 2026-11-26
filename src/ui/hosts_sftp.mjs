import { esc } from '../highlight.mjs';
import { copyTextReliable, formatHostSshConfig } from './terminal_copy.mjs';
import { ci } from './codicons.mjs';
import { createSshAdminPanels } from './ssh_admin.mjs';

function splitTags(text) {
  return String(text || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

const PROTOCOL_LABELS = { ssh: 'SSH', mosh: 'Mosh', telnet: 'Telnet', serial: 'Serial' };
const BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

function describeForward(rule) {
  const bind = `${rule.bindAddress || (rule.type === 'remote' ? 'localhost' : '127.0.0.1')}:${rule.bindPort}`;
  if (rule.type === 'dynamic') return `SOCKS ${bind}`;
  return `${rule.type === 'local' ? 'L' : 'R'} ${bind} → ${rule.destHost}:${rule.destPort}`;
}

function formatRelativeTime(ms) {
  const diff = Date.now() - Number(ms);
  if (!Number.isFinite(diff) || diff < 0) return 'just now';
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} d ago`;
  return formatShortDate(ms);
}

const HOST_ICONS = {
  terminal: ci('terminal'),
  sftp: ci('remote-explorer'),
  edit: ci('edit'),
  trash: ci('trash'),
  upload: ci('cloud-upload'),
  download: ci('cloud-download'),
  upDir: ci('arrow-up'),
  importIcon: ci('cloud-download'),
  snippet: ci('symbol-snippet'),
  play: ci('play'),
  pasteCmd: ci('clippy'),
  copy: ci('copy'),
  broadcast: ci('broadcast'),
  known: ci('verified'),
  keys: ci('key'),
  exportIcon: ci('export'),
  tunnel: ci('plug'),
  permissions: ci('lock'),
  editFile: ci('go-to-file'),
  stop: ci('debug-stop'),
};

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatShortDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const mon = d.toLocaleString('en-US', { month: 'short' });
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${mon} ${day} ${hh}:${mm}`;
}

function joinPosix(base, name) {
  if (!base || base === '/') return `/${name}`;
  return `${base.replace(/\/+$/, '')}/${name}`;
}

export function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function createHostsAndSftpController({
  callTool,
  ICONS,
  fileIconSvg,
  getWorkspace,
  showToast,
  openSshTerminal,
  sendSnippetToTerminal,
  getLiveTerminalCount,
  openSftpTabInWorkbench,
  openRemoteFile,
  rerenderSidebar,
  rerenderViewer,
}) {
  const adminPanels = createSshAdminPanels({
    callTool,
    showToast,
    rerender: () => rerenderSidebar(),
    onClose: () => closeInlinePanel(),
    closeIcon: ICONS.clear,
  });

  const hostState = {
    loaded: false,
    loading: false,
    error: null,
    hosts: [],
    snippets: [],
    sshKeys: [],
    keychainAvailable: true,
    query: '',
    collapsedGroups: new Set(),
    panelMode: null, // 'add' | 'edit' | 'import' | 'snippet_add' | 'snippet_edit' | 'known' | 'keys' | null
    editingHost: null,
    editingSnippet: null,
    formError: null,
    formBusy: false,
    importFormat: 'ssh_config',
    importText: '',
    confirmDeleteHost: null, // { id, label }
    confirmDeleteSnippet: null, // { id, title }
    tunnels: [],
    expandedTunnels: new Set(),
    tunnelBusy: new Set(),
    formAdvancedOpen: false,
    exportFormat: 'json',
    exportText: '',
  };

  async function loadTunnels() {
    try {
      const res = await callTool('sidekick_port_forward', { action: 'list' });
      hostState.tunnels = res.tunnels || [];
    } catch {
      // Older server without port forwarding: keep the list empty
    }
  }

  // The server records last use; mirror it locally so Recent updates without a reload
  function touchHost(hostId) {
    const h = hostState.hosts.find((x) => x.id === hostId);
    if (h) h.lastUsedAt = Date.now();
  }

  function tunnelFor(hostId, index) {
    return hostState.tunnels.find((t) => t.hostId === hostId && t.index === index) || null;
  }

  async function toggleTunnel(host, index) {
    const key = `${host.id}#${index}`;
    if (hostState.tunnelBusy.has(key)) return;
    const current = tunnelFor(host.id, index);
    const running = current && (current.status === 'active' || current.status === 'starting');
    hostState.tunnelBusy.add(key);
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_port_forward', {
        action: running ? 'stop' : 'start',
        hostId: host.id,
        index,
      });
      hostState.tunnels = res.tunnels || hostState.tunnels;
      if (!running && res.tunnel?.status === 'active') touchHost(host.id);
      if (!running && res.tunnel) {
        showToast(
          res.tunnel.status === 'failed' ? `Tunnel failed: ${res.tunnel.error}` : `Forwarding ${res.tunnel.description}`,
          res.tunnel.status === 'failed' ? 'error' : 'success',
        );
      }
      if (running) setTimeout(() => loadTunnels().then(rerenderSidebar), 600);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      hostState.tunnelBusy.delete(key);
      rerenderSidebar();
    }
  }

  function hostPayload(draft) {
    return {
      label: draft.label || draft.hostname,
      hostname: draft.hostname,
      port: draft.port,
      username: draft.username,
      group: draft.group,
      identityFile: draft.identityFile,
      tags: splitTags(draft.tags),
      proxyJump: draft.proxyJump,
      protocol: draft.protocol,
      baudRate: draft.protocol === 'serial' ? draft.baudRate : undefined,
      portForwards: draft.protocol === 'ssh' ? draft.portForwards : [],
      keepAliveInterval: draft.keepAliveInterval,
      agentForwarding: draft.agentForwarding,
      startupCommand: draft.startupCommand,
      sessionLog: draft.sessionLog,
      autoReconnect: draft.autoReconnect,
    };
  }

  async function loadHosts({ force = false } = {}) {
    if (hostState.loading || (hostState.loaded && !force)) return;
    hostState.loading = true;
    hostState.error = null;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_ssh_hosts', { action: 'list' });
      hostState.hosts = res.hosts || [];
      hostState.snippets = res.snippets || [];
      hostState.sshKeys = res.sshKeys || [];
      hostState.keychainAvailable = res.keychainAvailable !== false;
      hostState.loaded = true;
      await loadTunnels();
    } catch (err) {
      hostState.error = err.message;
    } finally {
      hostState.loading = false;
      rerenderSidebar();
    }
  }

  function openAddHostForm(prefill = null) {
    hostState.panelMode = prefill?.id && prefill.source === 'local' ? 'edit' : 'add';
    hostState.editingHost = prefill
      ? {
          id: prefill.source === 'local' ? prefill.id : null,
          label: prefill.label || '',
          group: prefill.group === 'SSH Config' ? 'General' : prefill.group || 'General',
          hostname: prefill.hostname || '',
          port: prefill.port || 22,
          username: prefill.username || '',
          identityFile: prefill.identityFile || '',
          tags: (prefill.tags || []).join(', '),
          proxyJump: prefill.proxyJump || '',
          protocol: prefill.protocol || 'ssh',
          baudRate: prefill.baudRate || 115200,
          portForwards: (prefill.portForwards || []).map((r) => ({ ...r })),
          keepAliveInterval: prefill.keepAliveInterval || 0,
          agentForwarding: Boolean(prefill.agentForwarding),
          startupCommand: prefill.startupCommand || '',
          sessionLog: Boolean(prefill.sessionLog),
          autoReconnect: prefill.autoReconnect !== false,
          hasPassword: Boolean(prefill.hasPassword),
        }
      : {
          id: null,
          label: '',
          group: 'General',
          hostname: '',
          port: 22,
          username: '',
          identityFile: '',
          tags: '',
          proxyJump: '',
          protocol: 'ssh',
          baudRate: 115200,
          portForwards: [],
          keepAliveInterval: 0,
          agentForwarding: false,
          startupCommand: '',
          sessionLog: false,
          autoReconnect: true,
          hasPassword: false,
        };
    hostState.formError = null;
    hostState.confirmDeleteHost = null;
    rerenderSidebar();
  }

  async function loadExport() {
    try {
      const res = await callTool('sidekick_ssh_hosts', { action: 'export', format: hostState.exportFormat });
      hostState.exportText = res.text || '';
      hostState.formError = null;
    } catch (err) {
      hostState.formError = err.message;
    }
    rerenderSidebar();
  }

  function openExportPanel() {
    hostState.panelMode = hostState.panelMode === 'export' ? null : 'export';
    hostState.formError = null;
    hostState.exportText = '';
    if (hostState.panelMode) loadExport();
    rerenderSidebar();
  }

  function renderExportHtml() {
    return `
      <div class="hosts-form">
        <div class="hosts-form-title">
          <span>Export Saved Hosts</span>
          <button type="button" class="icon-btn" id="hostExportClose" title="Close" aria-label="Close Export">${ICONS.clear}</button>
        </div>
        <div class="hosts-field">
          <label for="heFormat">Format</label>
          <select id="heFormat" class="hosts-select">
            <option value="json" ${hostState.exportFormat === 'json' ? 'selected' : ''}>Sidekick JSON (all options)</option>
            <option value="ssh_config" ${hostState.exportFormat === 'ssh_config' ? 'selected' : ''}>SSH config</option>
            <option value="csv" ${hostState.exportFormat === 'csv' ? 'selected' : ''}>CSV</option>
          </select>
        </div>
        <textarea class="hosts-textarea sk-sensitive" readonly spellcheck="false" aria-label="Exported hosts">${esc(hostState.exportText)}</textarea>
        <div class="hosts-hint">Passwords are never exported. Hosts from ~/.ssh/config are not included.</div>
        ${hostState.formError ? `<div class="hosts-error" role="alert">${esc(hostState.formError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="button" class="btn-sm primary" id="hostExportCopy">Copy</button>
          <button type="button" class="btn-sm secondary" id="hostExportSave">Save to Downloads</button>
        </div>
      </div>`;
  }

  function openAdminPanel(mode) {
    hostState.panelMode = hostState.panelMode === mode ? null : mode;
    hostState.formError = null;
    hostState.confirmDeleteHost = null;
    if (hostState.panelMode) adminPanels.open(mode);
    rerenderSidebar();
  }

  function openImportPanel() {
    hostState.panelMode = hostState.panelMode === 'import' ? null : 'import';
    hostState.formError = null;
    hostState.confirmDeleteHost = null;
    rerenderSidebar();
  }

  function openSnippetForm(snippet = null) {
    hostState.panelMode = snippet?.id ? 'snippet_edit' : 'snippet_add';
    hostState.editingSnippet = snippet
      ? {
          id: snippet.id,
          title: snippet.title || '',
          group: snippet.group || 'General',
          command: snippet.command || '',
        }
      : { id: null, title: '', group: 'General', command: '' };
    hostState.formError = null;
    hostState.confirmDeleteHost = null;
    hostState.confirmDeleteSnippet = null;
    rerenderSidebar();
  }

  function closeInlinePanel() {
    hostState.panelMode = null;
    hostState.editingHost = null;
    hostState.editingSnippet = null;
    hostState.formError = null;
    rerenderSidebar();
  }

  async function quickConnect() {
    const raw = hostState.query.trim();
    if (!raw) {
      showToast('Enter a host alias or ssh user@hostname');
      return;
    }
    try {
      const res = await callTool('sidekick_ssh_hosts', {
        action: 'parse_quick',
        quickInput: raw,
      });
      if (res?.host) {
        await openSshTerminal(res.host);
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function getSidebarHeaderActionsHtml() {
    return `
      <button type="button" class="icon-btn" id="actHostAdd" title="New SSH Host" aria-label="New SSH Host">${ICONS.plus}</button>
      <button type="button" class="icon-btn" id="actSnippetAdd" title="New Command Snippet" aria-label="New Command Snippet">${HOST_ICONS.snippet}</button>
      <button type="button" class="icon-btn" id="actKnownHosts" title="Known Hosts" aria-label="Known Hosts">${HOST_ICONS.known}</button>
      <button type="button" class="icon-btn" id="actSshKeys" title="SSH Keys" aria-label="SSH Keys">${HOST_ICONS.keys}</button>
      <button type="button" class="icon-btn" id="actHostImport" title="Import Hosts (SSH Config, JSON, CSV, PuTTY, MobaXterm)" aria-label="Import Hosts">${HOST_ICONS.importIcon}</button>
      <button type="button" class="icon-btn" id="actHostExport" title="Export Hosts" aria-label="Export Hosts">${HOST_ICONS.exportIcon}</button>
      <button type="button" class="icon-btn" id="actHostRefresh" title="Refresh Hosts and Snippets" aria-label="Refresh Hosts and Snippets">${ICONS.refresh}</button>
    `;
  }

  function bindSidebarHeaderActions() {
    const btnAdd = document.getElementById('actHostAdd');
    if (btnAdd) btnAdd.onclick = () => openAddHostForm(null);
    const btnSnip = document.getElementById('actSnippetAdd');
    if (btnSnip) btnSnip.onclick = () => openSnippetForm(null);
    const btnImp = document.getElementById('actHostImport');
    if (btnImp) btnImp.onclick = () => openImportPanel();
    const btnExport = document.getElementById('actHostExport');
    if (btnExport) btnExport.onclick = () => openExportPanel();
    const btnKnown = document.getElementById('actKnownHosts');
    if (btnKnown) btnKnown.onclick = () => openAdminPanel('known');
    const btnKeys = document.getElementById('actSshKeys');
    if (btnKeys) btnKeys.onclick = () => openAdminPanel('keys');
    const btnRef = document.getElementById('actHostRefresh');
    if (btnRef) btnRef.onclick = () => loadHosts({ force: true });
  }

  function renderSnippetFormHtml() {
    const sn = hostState.editingSnippet;
    const isEdit = hostState.panelMode === 'snippet_edit';
    return `
      <form id="snippetForm" class="hosts-form" novalidate>
        <div class="hosts-form-title">
          <span>${isEdit ? 'Edit Snippet' : 'New Command Snippet'}</span>
          <button type="button" class="icon-btn" id="snippetFormCancelTop" title="Close Form (Esc)" aria-label="Close Form">${ICONS.clear}</button>
        </div>
        <div class="hosts-field-row" style="grid-template-columns:1fr 96px">
          <div class="hosts-field">
            <label for="sfTitle">Title</label>
            <div class="input-wrap"><input id="sfTitle" type="text" placeholder="Tail API Logs" value="${esc(sn.title)}" autocomplete="off" required /></div>
          </div>
          <div class="hosts-field">
            <label for="sfGroup">Group</label>
            <div class="input-wrap"><input id="sfGroup" type="text" placeholder="General" value="${esc(sn.group)}" autocomplete="off" /></div>
          </div>
        </div>
        <div class="hosts-field">
          <label for="sfCommand">Command / Script</label>
          <textarea id="sfCommand" class="hosts-textarea sk-sensitive" placeholder="docker compose logs -f --tail=100" spellcheck="false" required>${esc(sn.command)}</textarea>
        </div>
        ${hostState.formError ? `<div class="hosts-error" role="alert">${esc(hostState.formError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${hostState.formBusy ? 'disabled' : ''}>${hostState.formBusy ? 'Saving…' : 'Save Snippet'}</button>
          <button type="button" class="btn-sm secondary" id="snippetFormCancel">Cancel</button>
        </div>
      </form>
    `;
  }

  function renderHostFormHtml() {
    const h = hostState.editingHost;
    const isEdit = hostState.panelMode === 'edit';
    const keyListOpts = hostState.sshKeys.map((k) => `<option value="${esc(k)}"></option>`).join('');
    return `
      <form id="hostForm" class="hosts-form" novalidate>
        <div class="hosts-form-title">
          <span>${isEdit ? 'Edit SSH Host' : 'New SSH Host'}</span>
          <button type="button" class="icon-btn" id="hostFormCancelTop" title="Close Form (Esc)" aria-label="Close Form">${ICONS.clear}</button>
        </div>
        <div class="hosts-field">
          <label for="hfLabel">Label</label>
          <div class="input-wrap"><input id="hfLabel" type="text" placeholder="prod-api" value="${esc(h.label)}" autocomplete="off" /></div>
        </div>
        <div class="hosts-field-row even">
          <div class="hosts-field">
            <label for="hfProto">Protocol</label>
            <select id="hfProto" class="hosts-select">
              ${['ssh', 'mosh', 'telnet', 'serial']
                .map((p) => `<option value="${p}" ${h.protocol === p ? 'selected' : ''}>${PROTOCOL_LABELS[p]}</option>`)
                .join('')}
            </select>
          </div>
          ${
            h.protocol === 'serial'
              ? `<div class="hosts-field">
            <label for="hfBaud">Baud rate</label>
            <select id="hfBaud" class="hosts-select">
              ${BAUD_RATES.map((b) => `<option value="${b}" ${Number(h.baudRate) === b ? 'selected' : ''}>${b}</option>`).join('')}
            </select>
          </div>`
              : ''
          }
        </div>
        ${
          h.protocol === 'mosh'
            ? '<div class="hosts-hint">Mosh needs <code>mosh</code> on this Mac (<code>brew install mosh</code>) and <code>mosh-server</code> on the host.</div>'
            : h.protocol === 'telnet'
              ? '<div class="hosts-hint">Telnet sends everything, including passwords, unencrypted. It needs <code>brew install telnet</code>.</div>'
              : h.protocol === 'serial'
                ? '<div class="hosts-hint">Put the device path in Hostname, for example <code>/dev/tty.usbserial-1410</code>. Uses GNU screen; press Ctrl-A then K to close.</div>'
                : ''
        }
        <div class="hosts-field-row">
          <div class="hosts-field">
            <label for="hfHost">Hostname / IP</label>
            <div class="input-wrap"><input id="hfHost" class="sk-sensitive" type="text" placeholder="10.0.0.12" value="${esc(h.hostname)}" autocomplete="off" spellcheck="false" required /></div>
          </div>
          <div class="hosts-field">
            <label for="hfPort">Port</label>
            <div class="input-wrap"><input id="hfPort" type="number" min="1" max="65535" value="${esc(String(h.port || 22))}" /></div>
          </div>
        </div>
        <div class="hosts-field-row">
          <div class="hosts-field">
            <label for="hfUser">Username</label>
            <div class="input-wrap"><input id="hfUser" class="sk-sensitive" type="text" placeholder="ubuntu" value="${esc(h.username)}" autocomplete="off" spellcheck="false" /></div>
          </div>
          <div class="hosts-field">
            <label for="hfGroup">Group</label>
            <div class="input-wrap"><input id="hfGroup" type="text" placeholder="General" value="${esc(h.group)}" autocomplete="off" /></div>
          </div>
        </div>
        <div class="hosts-field-row even">
          <div class="hosts-field">
            <label for="hfTags">Tags</label>
            <div class="input-wrap"><input id="hfTags" type="text" placeholder="prod, db" value="${esc(h.tags)}" autocomplete="off" /></div>
          </div>
          <div class="hosts-field">
            <label for="hfJump" title="ProxyJump">Jump host</label>
            <div class="input-wrap"><input id="hfJump" class="sk-sensitive" type="text" placeholder="bastion or user@host:port" value="${esc(h.proxyJump)}" autocomplete="off" spellcheck="false" /></div>
          </div>
        </div>
        <div class="hosts-field">
          <label for="hfKey">Identity File (optional)</label>
          <div class="input-wrap"><input id="hfKey" class="sk-sensitive" type="text" list="skSshKeyList" placeholder="~/.ssh/id_ed25519" value="${esc(h.identityFile)}" autocomplete="off" spellcheck="false" /></div>
          <datalist id="skSshKeyList">${keyListOpts}</datalist>
        </div>
        <details class="hosts-advanced" id="hfAdvanced" ${hostState.formAdvancedOpen ? 'open' : ''}>
          <summary>Advanced options${h.portForwards.length ? ` · ${h.portForwards.length} forwarding rule(s)` : ''}</summary>
          ${
            h.protocol === 'ssh' || h.protocol === 'mosh'
              ? `<div class="hosts-field-row even">
            <div class="hosts-field">
              <label for="hfKeepAlive" title="ServerAliveInterval in seconds; 0 turns it off">Keepalive (sec)</label>
              <div class="input-wrap"><input id="hfKeepAlive" type="number" min="0" max="3600" value="${esc(String(h.keepAliveInterval || 0))}" /></div>
            </div>
            <label class="hosts-check"><input id="hfAgent" type="checkbox" ${h.agentForwarding ? 'checked' : ''} /> Agent forwarding</label>
          </div>`
              : ''
          }
          <div class="hosts-field">
            <label for="hfStartup">Startup command (runs after login)</label>
            <div class="input-wrap"><input id="hfStartup" class="sk-sensitive" type="text" placeholder="cd /srv/app && tmux attach || tmux" value="${esc(h.startupCommand)}" autocomplete="off" spellcheck="false" /></div>
          </div>
          <label class="hosts-check"><input id="hfReconnect" type="checkbox" ${h.autoReconnect ? 'checked' : ''} /> Reconnect automatically when the connection drops</label>
          <label class="hosts-check"><input id="hfLog" type="checkbox" ${h.sessionLog ? 'checked' : ''} /> Record session output to a log file</label>
          ${
            h.protocol === 'ssh'
              ? `<div class="hosts-subtitle">Port forwarding</div>
          ${h.portForwards
            .map(
              (r, i) => `
            <div class="pf-rule" data-pf-row="${i}">
              <select data-pf-field="type" class="hosts-select" aria-label="Rule ${i + 1} type">
                <option value="local" ${r.type === 'local' ? 'selected' : ''}>Local</option>
                <option value="remote" ${r.type === 'remote' ? 'selected' : ''}>Remote</option>
                <option value="dynamic" ${r.type === 'dynamic' ? 'selected' : ''}>Dynamic (SOCKS)</option>
              </select>
              <div class="input-wrap"><input data-pf-field="bindPort" type="number" min="1" max="65535" placeholder="Port" value="${esc(String(r.bindPort || ''))}" aria-label="Rule ${i + 1} ${r.type === 'remote' ? 'server' : 'local'} port" /></div>
              <button type="button" class="row-action-btn" data-pf-remove="${i}" title="Remove rule" aria-label="Remove rule ${i + 1}">${HOST_ICONS.trash}</button>
              ${
                r.type === 'dynamic'
                  ? ''
                  : `<div class="pf-dest"><span class="pf-arrow">→</span>
              <div class="input-wrap"><input data-pf-field="dest" type="text" placeholder="${r.type === 'remote' ? 'host:port on this Mac' : 'host:port seen from the server'}" value="${esc(r.destHost ? `${r.destHost}:${r.destPort || ''}` : '')}" autocomplete="off" spellcheck="false" aria-label="Rule ${i + 1} destination" /></div></div>`
              }
            </div>`,
            )
            .join('')}
          <div class="hosts-hint">Local: a port on this Mac reaches host:port through the server. Remote: a port on the server reaches host:port here. Dynamic: a SOCKS proxy on this Mac.</div>
          <button type="button" class="btn-sm secondary" id="hfAddRule">Add rule</button>`
              : ''
          }
        </details>
        ${
          hostState.keychainAvailable && h.protocol !== 'serial'
            ? `
        <div class="hosts-field">
          <label for="hfPassword">Password (OS Credential Store${h.hasPassword ? ', saved' : ', optional'})</label>
          <div class="input-wrap"><input id="hfPassword" type="password" placeholder="${h.hasPassword ? 'Leave blank to keep saved password' : 'Stored in OS credential store'}" autocomplete="new-password" /></div>
        </div>`
            : `<div class="hosts-hint" role="status">Saved passwords unavailable: install <code>libsecret-tools</code> (<code>secret-tool</code>) on Linux.</div>`
        }
        ${hostState.formError ? `<div class="hosts-error" role="alert">${esc(hostState.formError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${hostState.formBusy ? 'disabled' : ''}>${hostState.formBusy ? 'Saving…' : 'Save Host'}</button>
          <button type="button" class="btn-sm secondary" id="hostFormCancel">Cancel</button>
          ${
            isEdit && h.hasPassword
              ? '<button type="button" class="btn-sm secondary" id="hostClearPw" style="margin-left:auto">Clear Password</button>'
              : ''
          }
        </div>
      </form>
    `;
  }

  function renderImportFormHtml() {
    const ph =
      hostState.importFormat === 'ssh_config'
        ? 'Host prod-api\n  HostName 10.0.0.12\n  User ubuntu\n  Port 22'
        : hostState.importFormat === 'json'
          ? '[{"label":"prod-api","hostname":"10.0.0.12","username":"ubuntu","port":22,"group":"Production"}]'
          : hostState.importFormat === 'putty'
            ? 'reg export HKCU\\Software\\SimonTatham\\PuTTY\\Sessions putty.reg  (run on Windows, then paste or pick the file)'
            : hostState.importFormat === 'mobaxterm'
              ? 'MobaXterm: Settings > Configuration > General > Export sessions, then pick the .mxtsessions file'
              : 'label,hostname,port,username,group,tags\nprod-api,10.0.0.12,22,ubuntu,Production,web;prod';
    return `
      <form id="hostImportForm" class="hosts-form" novalidate>
        <div class="hosts-form-title">
          <span>Import SSH Hosts</span>
          <button type="button" class="icon-btn" id="hostImportCancelTop" title="Close Import (Esc)" aria-label="Close Import">${ICONS.clear}</button>
        </div>
        <div class="hosts-field">
          <label for="hiFormat">Source Format</label>
          <select id="hiFormat" class="hosts-select">
            <option value="ssh_config" ${hostState.importFormat === 'ssh_config' ? 'selected' : ''}>SSH Config (~/.ssh/config)</option>
            <option value="json" ${hostState.importFormat === 'json' ? 'selected' : ''}>Termius / Sidekick JSON</option>
            <option value="csv" ${hostState.importFormat === 'csv' ? 'selected' : ''}>Termius CSV</option>
            <option value="putty" ${hostState.importFormat === 'putty' ? 'selected' : ''}>PuTTY sessions (.reg)</option>
            <option value="mobaxterm" ${hostState.importFormat === 'mobaxterm' ? 'selected' : ''}>MobaXterm sessions (.mxtsessions)</option>
          </select>
        </div>
        <div class="hosts-field">
          <label for="hiText">Paste config or pick a file</label>
          <textarea id="hiText" class="hosts-textarea" placeholder="${esc(ph)}" spellcheck="false">${esc(hostState.importText)}</textarea>
        </div>
        <div class="hosts-field">
          <label for="hiFile">Load from file (optional)</label>
          <input id="hiFile" type="file" accept=".config,.conf,.txt,.json,.csv,.reg,.mxtsessions,.ini" />
        </div>
        ${hostState.formError ? `<div class="hosts-error" role="alert">${esc(hostState.formError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${hostState.formBusy ? 'disabled' : ''}>${hostState.formBusy ? 'Importing…' : 'Import Hosts'}</button>
          <button type="button" class="btn-sm secondary" id="hostImportCancel">Cancel</button>
        </div>
      </form>
    `;
  }

  function renderHostsBody(container) {
    if (!hostState.loaded && !hostState.loading) {
      queueMicrotask(() => loadHosts());
    }

    const q = hostState.query.trim().toLowerCase();
    const filtered = hostState.hosts.filter((h) => {
      if (!q) return true;
      return (
        h.label.toLowerCase().includes(q) ||
        h.hostname.toLowerCase().includes(q) ||
        (h.username || '').toLowerCase().includes(q) ||
        (h.group || '').toLowerCase().includes(q) ||
        (h.tags || []).some((t) => t.toLowerCase().includes(q))
      );
    });

    const cmpAlpha = (a, b) =>
      String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });

    // Group hosts by group name (alphabetical groups and items)
    const groups = new Map();
    for (const h of filtered) {
      const g = h.group || 'General';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(h);
    }
    const sortedGroups = [...groups.entries()]
      .sort(([ga], [gb]) => cmpAlpha(ga, gb))
      .map(([gName, items]) => [
        gName,
        [...items].sort((a, b) => cmpAlpha(a.label || a.hostname, b.label || b.hostname)),
      ]);

    const renderHostCard = (h, { inRecent = false } = {}) => {
      const target =
        h.protocol === 'serial'
          ? `${h.hostname} @ ${h.baudRate || 115200}`
          : `${h.username ? `${h.username}@` : ''}${h.hostname}${h.port && h.port !== 22 ? `:${h.port}` : ''}`;
      const tag = h.hasPassword ? 'Saved' : h.source === 'ssh_config' ? '~/.ssh' : h.identityFile ? 'Key' : '';
      const proto = h.protocol && h.protocol !== 'ssh' ? PROTOCOL_LABELS[h.protocol] : '';
      const rules = h.portForwards || [];
      const activeCount = rules.filter((_, i) => {
        const t = tunnelFor(h.id, i);
        return t && (t.status === 'active' || t.status === 'starting');
      }).length;
      const tunnelsOpen = !inRecent && hostState.expandedTunnels.has(h.id);
      const tunnelRows = tunnelsOpen
        ? rules
            .map((r, i) => {
              const t = tunnelFor(h.id, i);
              const on = t && (t.status === 'active' || t.status === 'starting');
              const busy = hostState.tunnelBusy.has(`${h.id}#${i}`);
              const status = busy ? 'working…' : t ? t.status : 'stopped';
              return `
            <div class="pf-tunnel-row">
              <span class="pf-tunnel-desc sk-sensitive" title="${esc(describeForward(r))}">${esc(describeForward(r))}</span>
              <span class="pf-tunnel-status ${t?.status === 'failed' ? 'is-error' : on ? 'is-on' : ''}" title="${esc(t?.error || '')}">${esc(status)}</span>
              <button type="button" class="btn-sm ${on ? 'secondary' : 'primary'}" data-tunnel-toggle="${esc(h.id)}" data-tunnel-index="${i}" ${busy ? 'disabled' : ''}>${on ? 'Stop' : 'Start'}</button>
            </div>`;
            })
            .join('')
        : '';
      return `
              <div class="host-card${tunnelsOpen ? ' has-tunnels' : ''}" data-host-id="${esc(h.id)}">
                <button type="button" class="host-card-main" data-host-ssh="${esc(h.id)}" title="Open ${esc(PROTOCOL_LABELS[h.protocol || 'ssh'])} Terminal: ${esc(target)}">
                  <span class="host-card-title">
                    <span>${esc(h.label)}</span>
                    ${proto ? `<span class="host-meta-tag">${esc(proto)}</span>` : ''}
                    ${tag ? `<span class="host-meta-tag">${esc(tag)}</span>` : ''}
                    ${(h.tags || []).map((t) => `<span class="host-meta-tag">${esc(t)}</span>`).join('')}
                    ${activeCount ? `<span class="host-meta-tag is-on">${activeCount} tunnel${activeCount > 1 ? 's' : ''}</span>` : ''}
                  </span>
                  <span class="host-card-meta sk-sensitive">${esc(target)}${h.proxyJump ? ` via ${esc(h.proxyJump)}` : ''}${h.lastUsedAt ? ` · last used ${esc(formatRelativeTime(h.lastUsedAt))}` : ''}</span>
                </button>
                <div class="host-card-actions">
                  <button type="button" class="row-action-btn" data-host-ssh="${esc(h.id)}" title="Open Terminal" aria-label="Connect ${esc(h.label)}">${HOST_ICONS.terminal}</button>
                  ${
                    (h.protocol || 'ssh') === 'ssh'
                      ? `<button type="button" class="row-action-btn" data-host-sftp="${esc(h.id)}" title="Open SFTP Dual-Pane" aria-label="SFTP ${esc(h.label)}">${HOST_ICONS.sftp}</button>`
                      : ''
                  }
                  ${
                    rules.length && h.source === 'local' && !inRecent
                      ? `<button type="button" class="row-action-btn" data-host-tunnels="${esc(h.id)}" title="Port Forwarding (${rules.length})" aria-label="Port forwarding for ${esc(h.label)}" aria-expanded="${tunnelsOpen}">${HOST_ICONS.tunnel}</button>`
                      : ''
                  }
                  <button type="button" class="row-action-btn" data-host-copy="${esc(h.id)}" title="Copy SSH Config" aria-label="Copy config ${esc(h.label)}">${HOST_ICONS.copy}</button>
                  <button type="button" class="row-action-btn" data-host-edit="${esc(h.id)}" title="${h.source === 'local' ? 'Edit Host' : 'Save Local Copy'}" aria-label="Edit ${esc(h.label)}">${HOST_ICONS.edit}</button>
                  ${
                    h.source === 'local' && !inRecent
                      ? `<button type="button" class="row-action-btn" data-host-del="${esc(h.id)}" title="Delete Host" aria-label="Delete ${esc(h.label)}">${HOST_ICONS.trash}</button>`
                      : ''
                  }
                </div>
                ${tunnelRows ? `<div class="pf-tunnel-list">${tunnelRows}</div>` : ''}
              </div>`;
    };

    const listParts = [];
    const recent = q
      ? []
      : hostState.hosts
          .filter((h) => h.lastUsedAt)
          .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
          .slice(0, 5);
    if (recent.length && hostState.hosts.length > 3) {
      const recentOpen = !hostState.collapsedGroups.has('__recent__');
      listParts.push(`
          <div class="section-header" role="button" tabindex="0" data-host-group="__recent__">
            <span class="tree-chevron">${recentOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
            <span>Recent</span>
            <span class="section-count">${recent.length}</span>
          </div>`);
      if (recentOpen) for (const h of recent) listParts.push(renderHostCard(h, { inRecent: true }));
    }
    if (hostState.loading && !hostState.loaded) {
      listParts.push('<div class="sidebar-empty">Loading SSH hosts and ~/.ssh/config…</div>');
    } else if (hostState.error) {
      listParts.push(`
        <div class="sidebar-empty">
          <div style="color:var(--sk-git-deleted);margin-bottom:8px">Failed to load hosts: ${esc(hostState.error)}</div>
          <button type="button" class="btn-sm secondary" id="btnRetryHosts">Retry</button>
        </div>
      `);
    } else if (hostState.hosts.length === 0) {
      listParts.push(`
        <div class="sidebar-empty">
          <div style="margin-bottom:8px">No SSH hosts saved and no entries found in ~/.ssh/config.</div>
          <div class="inline-confirm-actions">
            <button type="button" class="btn-sm primary" id="btnEmptyAddHost">Add Host</button>
            <button type="button" class="btn-sm secondary" id="btnEmptyImportHost">Import</button>
          </div>
        </div>
      `);
    } else if (filtered.length === 0) {
      listParts.push(`
        <div class="sidebar-empty">
          <div>No saved host matches "${esc(hostState.query.trim())}". Press Connect to open an ad-hoc SSH session.</div>
        </div>
      `);
    } else {
      for (const [groupName, items] of sortedGroups) {
        const isOpen = !hostState.collapsedGroups.has(groupName);
        listParts.push(`
          <div class="section-header" role="button" tabindex="0" data-host-group="${esc(groupName)}">
            <span class="tree-chevron">${isOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
            <span>${esc(groupName)}</span>
            <span class="section-count">${items.length}</span>
          </div>
        `);
        if (isOpen) {
          for (const h of items) {
            listParts.push(renderHostCard(h));
          }
        }
      }
    }

    // ---- Command Snippets Section (Termius-style, alphabetical by title) ----
    const filteredSnippets = hostState.snippets
      .filter((sn) => {
        if (!q) return true;
        return (
          sn.title.toLowerCase().includes(q) ||
          sn.command.toLowerCase().includes(q) ||
          (sn.group || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => cmpAlpha(a.title, b.title));
    const snipSecKey = '__snippets__';
    const snipSecOpen = !hostState.collapsedGroups.has(snipSecKey);
    const liveCount = getLiveTerminalCount?.() || 0;

    listParts.push(`
      <div class="section-header" role="button" tabindex="0" data-host-group="${snipSecKey}">
        <span class="tree-chevron">${snipSecOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
        <span>Snippets</span>
        <span class="section-count">${filteredSnippets.length}</span>
        <span class="row-actions">
          <button type="button" class="row-action-btn" data-snip-add-inline="1" title="New Command Snippet" aria-label="New Command Snippet">${ICONS.plus}</button>
        </span>
      </div>
    `);

    if (snipSecOpen) {
      if (hostState.snippets.length === 0) {
        listParts.push(`
          <div class="sidebar-empty">
            <div style="margin-bottom:8px">No snippets saved yet. Save frequent commands for one-click run or paste.</div>
            <button type="button" class="btn-sm secondary" id="btnEmptyAddSnippet">Add Snippet</button>
          </div>
        `);
      } else if (filteredSnippets.length === 0) {
        listParts.push('<div class="sidebar-empty">No snippets match the current filter.</div>');
      } else {
        const packages = new Map();
        for (const sn of filteredSnippets) {
          const pkg = sn.group || 'General';
          if (!packages.has(pkg)) packages.set(pkg, []);
          packages.get(pkg).push(sn);
        }
        const showPackages = packages.size > 1;
        const orderedSnippets = [];
        for (const [pkg, items] of [...packages.entries()].sort(([a], [b]) => cmpAlpha(a, b))) {
          const key = `__snippkg__:${pkg}`;
          const open = !hostState.collapsedGroups.has(key);
          if (showPackages) orderedSnippets.push({ header: pkg, key, open, count: items.length });
          if (!showPackages || open) orderedSnippets.push(...items);
        }
        for (const sn of orderedSnippets) {
          if (sn.header) {
            listParts.push(`
          <div class="section-header snippet-package" role="button" tabindex="0" data-host-group="${esc(sn.key)}">
            <span class="tree-chevron">${sn.open ? ICONS.chevronDown : ICONS.chevronRight}</span>
            <span>${esc(sn.header)}</span>
            <span class="section-count">${sn.count}</span>
          </div>`);
            continue;
          }
          const preview = sn.command.split('\n')[0];
          const groupTag = '';
          listParts.push(`
            <div class="snippet-card" data-snip-id="${esc(sn.id)}">
              <button type="button" class="snippet-card-main" data-snip-run="${esc(sn.id)}" title="Run snippet in active terminal">
                <span class="host-card-title">
                  <span>${esc(sn.title)}</span>
                  ${groupTag ? `<span class="host-meta-tag">${esc(groupTag)}</span>` : ''}
                </span>
                <span class="snippet-card-cmd sk-sensitive">${esc(preview)}</span>
              </button>
              <div class="snippet-card-actions">
                <button type="button" class="row-action-btn" data-snip-run="${esc(sn.id)}" title="Run in Active Terminal" aria-label="Run ${esc(sn.title)}">${HOST_ICONS.play}</button>
                <button type="button" class="row-action-btn" data-snip-paste="${esc(sn.id)}" title="Paste Without Enter" aria-label="Paste ${esc(sn.title)}">${HOST_ICONS.pasteCmd}</button>
                <button type="button" class="row-action-btn" data-snip-copy="${esc(sn.id)}" title="Copy Command" aria-label="Copy ${esc(sn.title)}">${HOST_ICONS.copy}</button>
                ${
                  liveCount > 1
                    ? `<button type="button" class="row-action-btn" data-snip-run-all="${esc(sn.id)}" title="Run in All ${liveCount} Live Terminals" aria-label="Run ${esc(sn.title)} in all terminals">${HOST_ICONS.broadcast}</button>`
                    : ''
                }
                <button type="button" class="row-action-btn" data-snip-edit="${esc(sn.id)}" title="Edit Snippet" aria-label="Edit ${esc(sn.title)}">${HOST_ICONS.edit}</button>
                <button type="button" class="row-action-btn" data-snip-del="${esc(sn.id)}" title="Delete Snippet" aria-label="Delete ${esc(sn.title)}">${HOST_ICONS.trash}</button>
              </div>
            </div>
          `);
        }
      }
    }

    const confirmHtml = hostState.confirmDeleteHost
      ? `
      <div class="inline-confirm">
        <div>Delete saved host "${esc(hostState.confirmDeleteHost.label)}" and remove its saved password?</div>
        <div class="inline-confirm-actions">
          <button type="button" class="btn-sm danger" id="hostDelYes">Delete</button>
          <button type="button" class="btn-sm secondary" id="hostDelNo">Cancel</button>
        </div>
      </div>`
      : hostState.confirmDeleteSnippet
        ? `
      <div class="inline-confirm">
        <div>Delete snippet "${esc(hostState.confirmDeleteSnippet.title)}"?</div>
        <div class="inline-confirm-actions">
          <button type="button" class="btn-sm danger" id="snipDelYes">Delete</button>
          <button type="button" class="btn-sm secondary" id="snipDelNo">Cancel</button>
        </div>
      </div>`
        : '';

    const inlinePanelHtml =
      hostState.panelMode === 'add' || hostState.panelMode === 'edit'
        ? renderHostFormHtml()
        : hostState.panelMode === 'snippet_add' || hostState.panelMode === 'snippet_edit'
          ? renderSnippetFormHtml()
          : hostState.panelMode === 'import'
            ? renderImportFormHtml()
            : hostState.panelMode === 'known' || hostState.panelMode === 'keys'
              ? adminPanels.render(hostState.panelMode)
              : hostState.panelMode === 'export'
                ? renderExportHtml()
                : '';

    container.innerHTML = `
      <div class="hosts-controls">
        <div class="hosts-quick-row">
          <div class="input-wrap">
            <input id="hostQuickInput" type="text" placeholder="Filter or ssh user@host..." value="${esc(hostState.query)}" autocomplete="off" spellcheck="false" aria-label="Find a host, snippet, or quick connect" />
          </div>
          <button type="button" id="btnHostQuickConnect" class="btn-sm primary" title="Connect via SSH">Connect</button>
        </div>
      </div>
      ${inlinePanelHtml}
      ${confirmHtml}
      <div id="hostsList" class="hosts-list scroller">${listParts.join('')}</div>
    `;
    if (hostState.panelMode === 'known' || hostState.panelMode === 'keys') {
      adminPanels.bind(container, hostState.panelMode);
    }
    if (hostState.panelMode === 'export') {
      document.getElementById('hostExportClose').onclick = () => closeInlinePanel();
      document.getElementById('heFormat').onchange = (e) => {
        hostState.exportFormat = e.target.value;
        loadExport();
      };
      document.getElementById('hostExportCopy').onclick = async () => {
        const ok = await copyTextReliable(hostState.exportText);
        showToast(ok ? 'Copied exported hosts' : 'Could not copy');
      };
      document.getElementById('hostExportSave').onclick = async () => {
        try {
          const res = await callTool('sidekick_ssh_hosts', {
            action: 'export',
            format: hostState.exportFormat,
            saveToDownloads: true,
          });
          showToast(`Saved ${res.savedPath}`, 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
    }

    // Wire quick connect bar
    const qInput = document.getElementById('hostQuickInput');
    if (qInput) {
      qInput.oninput = () => {
        hostState.query = qInput.value;
        const caret = qInput.selectionStart;
        renderHostsBody(container);
        const refreshed = document.getElementById('hostQuickInput');
        if (refreshed) {
          refreshed.focus();
          refreshed.setSelectionRange(caret, caret);
        }
      };
      qInput.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          quickConnect();
        }
      };
    }
    const btnQuick = document.getElementById('btnHostQuickConnect');
    if (btnQuick) btnQuick.onclick = () => quickConnect();

    // Wire Add/Edit form
    const form = document.getElementById('hostForm');
    if (form) {
      const closeBtn = () => closeInlinePanel();
      document.getElementById('hostFormCancel').onclick = closeBtn;
      document.getElementById('hostFormCancelTop').onclick = closeBtn;

      const readHostFormDraft = () => {
        const draft = {
          label: document.getElementById('hfLabel')?.value.trim() || '',
          hostname: document.getElementById('hfHost')?.value.trim() || '',
          port: Number(document.getElementById('hfPort')?.value) || 22,
          username: document.getElementById('hfUser')?.value.trim() || '',
          group: document.getElementById('hfGroup')?.value.trim() || 'General',
          identityFile: document.getElementById('hfKey')?.value.trim() || '',
          tags: document.getElementById('hfTags')?.value || '',
          proxyJump: document.getElementById('hfJump')?.value.trim() || '',
          password: document.getElementById('hfPassword')?.value || '',
          protocol: document.getElementById('hfProto')?.value || hostState.editingHost?.protocol || 'ssh',
          baudRate: Number(document.getElementById('hfBaud')?.value) || hostState.editingHost?.baudRate || 115200,
          keepAliveInterval: document.getElementById('hfKeepAlive')
            ? Number(document.getElementById('hfKeepAlive').value) || 0
            : hostState.editingHost?.keepAliveInterval || 0,
          agentForwarding: document.getElementById('hfAgent')
            ? document.getElementById('hfAgent').checked
            : Boolean(hostState.editingHost?.agentForwarding),
          startupCommand: document.getElementById('hfStartup')?.value.trim() ?? hostState.editingHost?.startupCommand ?? '',
          sessionLog: document.getElementById('hfLog')?.checked ?? Boolean(hostState.editingHost?.sessionLog),
          autoReconnect: document.getElementById('hfReconnect')?.checked ?? hostState.editingHost?.autoReconnect !== false,
          portForwards: readForwardRows(),
        };
        hostState.formAdvancedOpen = Boolean(document.getElementById('hfAdvanced')?.open);
        if (hostState.editingHost) {
          Object.assign(hostState.editingHost, {
            label: draft.label,
            hostname: draft.hostname,
            port: draft.port,
            username: draft.username,
            group: draft.group,
            identityFile: draft.identityFile,
            tags: draft.tags,
            proxyJump: draft.proxyJump,
            protocol: draft.protocol,
            baudRate: draft.baudRate,
            keepAliveInterval: draft.keepAliveInterval,
            agentForwarding: draft.agentForwarding,
            startupCommand: draft.startupCommand,
            sessionLog: draft.sessionLog,
            autoReconnect: draft.autoReconnect,
            portForwards: draft.portForwards,
          });
        }
        return draft;
      };

      // Rows that are still being typed are kept as-is; the server validates on save.
      function readForwardRows() {
        const rows = [...form.querySelectorAll('[data-pf-row]')];
        if (!rows.length && !document.getElementById('hfAddRule')) return hostState.editingHost?.portForwards || [];
        return rows.map((row) => {
          const type = row.querySelector('[data-pf-field="type"]').value;
          const bindPort = Number(row.querySelector('[data-pf-field="bindPort"]').value) || '';
          const destRaw = row.querySelector('[data-pf-field="dest"]')?.value.trim() || '';
          const m = destRaw.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
          const rule = { type, bindPort };
          if (type !== 'dynamic') {
            rule.destHost = m ? m[1].replace(/^\[|\]$/g, '') : destRaw;
            rule.destPort = m && m[2] ? Number(m[2]) : '';
          }
          return rule;
        });
      }

      const rerenderKeepingDraft = () => {
        readHostFormDraft();
        rerenderSidebar();
      };
      const protoSel = document.getElementById('hfProto');
      if (protoSel) protoSel.onchange = rerenderKeepingDraft;
      form.querySelectorAll('[data-pf-field="type"]').forEach((sel) => {
        sel.onchange = rerenderKeepingDraft;
      });
      const addRule = document.getElementById('hfAddRule');
      if (addRule) {
        addRule.onclick = () => {
          readHostFormDraft();
          hostState.editingHost.portForwards.push({ type: 'local', bindPort: '', destHost: '', destPort: '' });
          hostState.formAdvancedOpen = true;
          rerenderSidebar();
        };
      }
      form.querySelectorAll('[data-pf-remove]').forEach((btn) => {
        btn.onclick = () => {
          readHostFormDraft();
          hostState.editingHost.portForwards.splice(Number(btn.dataset.pfRemove), 1);
          rerenderSidebar();
        };
      });

      const clearPwBtn = document.getElementById('hostClearPw');
      if (clearPwBtn && hostState.editingHost?.id) {
        clearPwBtn.onclick = async () => {
          const draft = readHostFormDraft();
          const id = hostState.editingHost.id;
          hostState.formBusy = true;
          rerenderSidebar();
          try {
            const res = await callTool('sidekick_ssh_hosts', {
              action: 'save',
              id,
              ...hostPayload(draft),
              clearPassword: true,
            });
            hostState.hosts = res.hosts || hostState.hosts;
            hostState.editingHost.hasPassword = false;
            showToast('Removed saved password');
          } catch (err) {
            hostState.formError = err.message;
          } finally {
            hostState.formBusy = false;
            rerenderSidebar();
          }
        };
      }

      form.onsubmit = async (e) => {
        e.preventDefault();
        const draft = readHostFormDraft();
        if (!draft.hostname) {
          hostState.formError = 'Hostname is required.';
          rerenderSidebar();
          return;
        }
        const id = hostState.editingHost?.id || undefined;
        hostState.formBusy = true;
        hostState.formError = null;
        rerenderSidebar();
        try {
          const res = await callTool('sidekick_ssh_hosts', {
            action: 'save',
            id,
            ...hostPayload(draft),
            password: draft.password || undefined,
          });
          hostState.hosts = res.hosts || hostState.hosts;
          hostState.sshKeys = res.sshKeys || hostState.sshKeys;
          hostState.panelMode = null;
          hostState.editingHost = null;
          await loadTunnels();
          showToast(`Saved host ${res.saved?.label || draft.hostname}`);
        } catch (err) {
          hostState.formError = err.message;
        } finally {
          hostState.formBusy = false;
          rerenderSidebar();
        }
      };
    }

    // Wire Import form
    const impForm = document.getElementById('hostImportForm');
    if (impForm) {
      document.getElementById('hostImportCancel').onclick = () => closeInlinePanel();
      document.getElementById('hostImportCancelTop').onclick = () => closeInlinePanel();
      document.getElementById('hiFormat').onchange = (e) => {
        hostState.importFormat = e.target.value;
        rerenderSidebar();
      };
      document.getElementById('hiText').oninput = (e) => {
        hostState.importText = e.target.value;
      };
      document.getElementById('hiFile').onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const txt = await file.text();
        hostState.importText = txt;
        const lower = file.name.toLowerCase();
        if (lower.endsWith('.json')) hostState.importFormat = 'json';
        else if (lower.endsWith('.csv')) hostState.importFormat = 'csv';
        else if (lower.endsWith('.reg')) hostState.importFormat = 'putty';
        else if (lower.endsWith('.mxtsessions') || lower.endsWith('.ini')) hostState.importFormat = 'mobaxterm';
        else hostState.importFormat = 'ssh_config';
        rerenderSidebar();
      };
      impForm.onsubmit = async (e) => {
        e.preventDefault();
        hostState.formBusy = true;
        hostState.formError = null;
        rerenderSidebar();
        try {
          const res = await callTool('sidekick_ssh_hosts', {
            action: 'import',
            format: hostState.importFormat,
            rawText: hostState.importText,
          });
          hostState.hosts = res.hosts || hostState.hosts;
          hostState.importText = '';
          hostState.panelMode = null;
          showToast(`Imported ${res.imported} host(s)${res.skipped ? `, ${res.skipped} duplicate skipped` : ''}`);
        } catch (err) {
          hostState.formError = err.message;
        } finally {
          hostState.formBusy = false;
          rerenderSidebar();
        }
      };
    }

    // Wire Snippet Add/Edit form
    const snipForm = document.getElementById('snippetForm');
    if (snipForm) {
      document.getElementById('snippetFormCancel').onclick = () => closeInlinePanel();
      document.getElementById('snippetFormCancelTop').onclick = () => closeInlinePanel();
      snipForm.onsubmit = async (e) => {
        e.preventDefault();
        const title = document.getElementById('sfTitle')?.value.trim() || '';
        const group = document.getElementById('sfGroup')?.value.trim() || 'General';
        const command = document.getElementById('sfCommand')?.value.trim() || '';
        if (hostState.editingSnippet) {
          Object.assign(hostState.editingSnippet, { title, group, command });
        }
        if (!title) {
          hostState.formError = 'Snippet title is required.';
          rerenderSidebar();
          return;
        }
        if (!command) {
          hostState.formError = 'Snippet command is required.';
          rerenderSidebar();
          return;
        }
        const id = hostState.editingSnippet?.id || undefined;
        hostState.formBusy = true;
        hostState.formError = null;
        rerenderSidebar();
        try {
          const res = await callTool('sidekick_ssh_hosts', {
            action: 'snippet_save',
            id,
            title,
            group,
            command,
          });
          hostState.snippets = res.snippets || hostState.snippets;
          hostState.panelMode = null;
          hostState.editingSnippet = null;
          showToast(`Saved snippet ${res.saved?.title || title}`);
        } catch (err) {
          hostState.formError = err.message;
        } finally {
          hostState.formBusy = false;
          rerenderSidebar();
        }
      };
    }

    // Wire delete confirmations
    const delYes = document.getElementById('hostDelYes');
    if (delYes && hostState.confirmDeleteHost) {
      delYes.onclick = async () => {
        const target = hostState.confirmDeleteHost;
        hostState.confirmDeleteHost = null;
        try {
          const res = await callTool('sidekick_ssh_hosts', { action: 'delete', id: target.id });
          hostState.hosts = res.hosts || hostState.hosts;
          showToast(`Deleted ${target.label}`, 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
        rerenderSidebar();
      };
    }
    const delNo = document.getElementById('hostDelNo');
    if (delNo) {
      delNo.onclick = () => {
        hostState.confirmDeleteHost = null;
        rerenderSidebar();
      };
    }

    const snipDelYes = document.getElementById('snipDelYes');
    if (snipDelYes && hostState.confirmDeleteSnippet) {
      snipDelYes.onclick = async () => {
        const target = hostState.confirmDeleteSnippet;
        hostState.confirmDeleteSnippet = null;
        try {
          const res = await callTool('sidekick_ssh_hosts', {
            action: 'snippet_delete',
            id: target.id,
          });
          hostState.snippets = res.snippets || hostState.snippets;
          showToast(`Deleted snippet ${target.title}`, 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
        rerenderSidebar();
      };
    }
    const snipDelNo = document.getElementById('snipDelNo');
    if (snipDelNo) {
      snipDelNo.onclick = () => {
        hostState.confirmDeleteSnippet = null;
        rerenderSidebar();
      };
    }

    const retryBtn = document.getElementById('btnRetryHosts');
    if (retryBtn) retryBtn.onclick = () => loadHosts({ force: true });
    const emptyAdd = document.getElementById('btnEmptyAddHost');
    if (emptyAdd) emptyAdd.onclick = () => openAddHostForm(null);
    const emptyImp = document.getElementById('btnEmptyImportHost');
    if (emptyImp) emptyImp.onclick = () => openImportPanel();
    const emptyAddSnip = document.getElementById('btnEmptyAddSnippet');
    if (emptyAddSnip) emptyAddSnip.onclick = () => openSnippetForm(null);

    // Wire host & snippet list delegation
    const listEl = document.getElementById('hostsList');
    if (listEl) {
      listEl.onclick = async (e) => {
        const snipInlineAdd = e.target.closest('[data-snip-add-inline]');
        if (snipInlineAdd) {
          e.stopPropagation();
          openSnippetForm(null);
          return;
        }
        const snipCopy = e.target.closest('[data-snip-copy]');
        if (snipCopy) {
          e.stopPropagation();
          const sn = hostState.snippets.find((x) => x.id === snipCopy.dataset.snipCopy);
          if (sn) {
            const ok = await copyTextReliable(sn.command);
            showToast(ok ? `Copied "${sn.title}"` : 'Could not copy snippet');
          }
          return;
        }
        const snipPaste = e.target.closest('[data-snip-paste]');
        if (snipPaste) {
          e.stopPropagation();
          const sn = hostState.snippets.find((x) => x.id === snipPaste.dataset.snipPaste);
          if (sn) {
            await sendSnippetToTerminal?.(sn.command, { run: false, all: false });
            showToast(`Pasted "${sn.title}" to terminal`);
          }
          return;
        }
        const snipRunAll = e.target.closest('[data-snip-run-all]');
        if (snipRunAll) {
          e.stopPropagation();
          const sn = hostState.snippets.find((x) => x.id === snipRunAll.dataset.snipRunAll);
          if (sn) {
            const count = await sendSnippetToTerminal?.(sn.command, { run: true, all: true });
            showToast(`Ran "${sn.title}" in ${count || 0} terminal(s)`);
          }
          return;
        }
        const snipEdit = e.target.closest('[data-snip-edit]');
        if (snipEdit) {
          e.stopPropagation();
          const sn = hostState.snippets.find((x) => x.id === snipEdit.dataset.snipEdit);
          if (sn) openSnippetForm(sn);
          return;
        }
        const snipDel = e.target.closest('[data-snip-del]');
        if (snipDel) {
          e.stopPropagation();
          const sn = hostState.snippets.find((x) => x.id === snipDel.dataset.snipDel);
          if (sn) {
            hostState.confirmDeleteSnippet = { id: sn.id, title: sn.title };
            hostState.confirmDeleteHost = null;
            hostState.panelMode = null;
            renderHostsBody(container);
          }
          return;
        }
        const snipRun = e.target.closest('[data-snip-run]');
        if (snipRun) {
          e.stopPropagation();
          const sn = hostState.snippets.find((x) => x.id === snipRun.dataset.snipRun);
          if (sn) {
            await sendSnippetToTerminal?.(sn.command, { run: true, all: false });
            showToast(`Ran "${sn.title}"`);
          }
          return;
        }
        const groupHdr = e.target.closest('[data-host-group]');
        if (groupHdr) {
          const g = groupHdr.dataset.hostGroup;
          if (hostState.collapsedGroups.has(g)) hostState.collapsedGroups.delete(g);
          else hostState.collapsedGroups.add(g);
          renderHostsBody(container);
          return;
        }
        const sftpBtn = e.target.closest('[data-host-sftp]');
        if (sftpBtn) {
          e.stopPropagation();
          const h = hostState.hosts.find((x) => x.id === sftpBtn.dataset.hostSftp);
          if (h) {
            touchHost(h.id);
            openSftpForHost(h);
          }
          return;
        }
        const tunnelToggle = e.target.closest('[data-tunnel-toggle]');
        if (tunnelToggle) {
          e.stopPropagation();
          const h = hostState.hosts.find((x) => x.id === tunnelToggle.dataset.tunnelToggle);
          if (h) toggleTunnel(h, Number(tunnelToggle.dataset.tunnelIndex));
          return;
        }
        const tunnelsBtn = e.target.closest('[data-host-tunnels]');
        if (tunnelsBtn) {
          e.stopPropagation();
          const id = tunnelsBtn.dataset.hostTunnels;
          if (hostState.expandedTunnels.has(id)) hostState.expandedTunnels.delete(id);
          else {
            hostState.expandedTunnels.add(id);
            loadTunnels().then(() => renderHostsBody(container));
          }
          renderHostsBody(container);
          return;
        }
        const copyHostBtn = e.target.closest('[data-host-copy]');
        if (copyHostBtn) {
          e.stopPropagation();
          const h = hostState.hosts.find((x) => x.id === copyHostBtn.dataset.hostCopy);
          if (h) {
            const ok = await copyTextReliable(formatHostSshConfig(h));
            showToast(ok ? `Copied SSH config for "${h.label}"` : 'Could not copy SSH config');
          }
          return;
        }
        const editBtn = e.target.closest('[data-host-edit]');
        if (editBtn) {
          e.stopPropagation();
          const h = hostState.hosts.find((x) => x.id === editBtn.dataset.hostEdit);
          if (h) openAddHostForm(h);
          return;
        }
        const delBtn = e.target.closest('[data-host-del]');
        if (delBtn) {
          e.stopPropagation();
          const h = hostState.hosts.find((x) => x.id === delBtn.dataset.hostDel);
          if (h) {
            hostState.confirmDeleteHost = { id: h.id, label: h.label };
            hostState.confirmDeleteSnippet = null;
            hostState.panelMode = null;
            renderHostsBody(container);
          }
          return;
        }
        const sshBtn = e.target.closest('[data-host-ssh]');
        if (sshBtn) {
          const h = hostState.hosts.find((x) => x.id === sshBtn.dataset.hostSsh);
          if (h) {
            touchHost(h.id);
            openSshTerminal(h);
          }
        }
      };
      listEl.onkeydown = (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target.getAttribute('role') === 'button') {
          e.preventDefault();
          e.target.click();
        }
      };
    }
  }

  // ---- Dual-Pane SFTP Tab Management ----
  function createSftpTabState(host) {
    return {
      host,
      connId: null,
      connecting: false,
      connectError: null,
      needsAuth: false,
      localPath: getWorkspace() || '',
      localParent: null,
      localEntries: [],
      localLoading: false,
      localError: null,
      remotePath: '/',
      remoteParent: null,
      remoteEntries: [],
      remoteLoading: false,
      remoteError: null,
      inlinePrompt: null, // { side: 'local'|'remote', kind: 'mkdir'|'rename'|'delete', item?, value }
      transfer: null, // { direction, name, transferred, total, percent, status, error }
      pollTimer: null,
    };
  }

  async function openSftpForHost(host) {
    const tab = openSftpTabInWorkbench(host, createSftpTabState(host));
    await refreshLocalPane(tab);
    if (!tab.sftp.connId && !tab.sftp.connecting) {
      await connectSftpTab(tab);
    }
  }

  async function connectSftpTab(tab, { password = '', passphrase = '' } = {}) {
    const s = tab.sftp;
    s.connecting = true;
    s.connectError = null;
    rerenderViewer();
    try {
      const res = await callTool('sidekick_sftp', {
        action: 'connect',
        hostId: s.host.id || undefined,
        host: !s.host.id ? s.host : undefined,
        password: password || undefined,
        passphrase: passphrase || undefined,
      });
      s.connId = res.connId;
      s.via = res.via || null;
      s.remotePath = res.cwd || '/';
      s.needsAuth = false;
      s.connecting = false;
      await refreshRemotePane(tab, s.remotePath);
      showToast(`Connected SFTP to ${s.host.label}`);
    } catch (err) {
      s.connecting = false;
      s.connectError = err.message;
      s.needsAuth = true;
      rerenderViewer();
    }
  }

  async function disconnectSftpTab(tab) {
    const s = tab?.sftp;
    if (!s) return;
    clearTimeout(s.pollTimer);
    if (s.connId) {
      const cid = s.connId;
      s.connId = null;
      callTool('sidekick_sftp', { action: 'disconnect', connId: cid }).catch(() => {});
    }
  }

  async function refreshLocalPane(tab, nextPath = null) {
    const s = tab.sftp;
    s.localLoading = true;
    s.localError = null;
    rerenderViewer();
    try {
      const res = await callTool('sidekick_sftp', {
        action: 'list_local',
        path: nextPath ?? s.localPath ?? getWorkspace() ?? undefined,
      });
      s.localPath = res.path;
      s.localParent = res.parent;
      s.localEntries = res.entries || [];
    } catch (err) {
      s.localError = err.message;
    } finally {
      s.localLoading = false;
      rerenderViewer();
    }
  }

  async function refreshRemotePane(tab, nextPath = null) {
    const s = tab.sftp;
    if (!s.connId) return;
    s.remoteLoading = true;
    s.remoteError = null;
    rerenderViewer();
    try {
      const res = await callTool('sidekick_sftp', {
        action: 'list_remote',
        connId: s.connId,
        path: nextPath ?? s.remotePath ?? '/',
      });
      s.remotePath = res.path;
      s.remoteParent = res.parent;
      s.remoteEntries = res.entries || [];
    } catch (err) {
      s.remoteError = err.message;
    } finally {
      s.remoteLoading = false;
      rerenderViewer();
    }
  }

  async function startSftpTransfer(tab, direction, item) {
    const s = tab.sftp;
    if (!s.connId) {
      showToast('Connect SFTP first');
      return;
    }
    const localPath =
      direction === 'upload' ? item.path : joinPosix(s.localPath, item.name);
    const remotePath =
      direction === 'upload' ? joinPosix(s.remotePath, item.name) : item.path;

    try {
      const res = await callTool('sidekick_sftp', {
        action: 'transfer',
        connId: s.connId,
        direction,
        localPath,
        remotePath,
        isDir: item.type === 'dir',
      });
      s.transfer = res;
      rerenderViewer();
      pollTransfer(tab, res.transferId);
    } catch (err) {
      showToast(`Transfer failed: ${err.message}`);
    }
  }

  function pollTransfer(tab, transferId) {
    const s = tab.sftp;
    clearTimeout(s.pollTimer);
    const tick = async () => {
      try {
        const res = await callTool('sidekick_sftp', { action: 'progress', transferId });
        s.transfer = res;
        rerenderViewer();
        if (res.status === 'running') {
          s.pollTimer = setTimeout(tick, 250);
        } else if (res.status === 'done') {
          showToast(`${res.direction === 'upload' ? 'Uploaded' : 'Downloaded'} ${res.name}`);
          if (res.direction === 'upload') await refreshRemotePane(tab);
          else await refreshLocalPane(tab);
        } else if (res.status === 'error') {
          showToast(`Transfer error: ${res.error}`);
        } else if (res.status === 'cancelled') {
          showToast(`Cancelled ${res.name}`);
          if (res.direction === 'upload') await refreshRemotePane(tab);
          else await refreshLocalPane(tab);
        }
      } catch {
        // Stop polling on transport error
      }
    };
    s.pollTimer = setTimeout(tick, 180);
  }

  async function uploadFinderFiles(tab, fileList) {
    const s = tab.sftp;
    if (!s.connId || !fileList?.length) return;
    const CHUNK_SIZE = 256 * 1024;
    for (const file of fileList) {
      const safeName = file.name.replace(/[/\\]/g, '_');
      const remotePath = joinPosix(s.remotePath, safeName);
      s.transfer = {
        direction: 'upload',
        name: safeName,
        transferred: 0,
        total: file.size,
        percent: 0,
        status: 'running',
        error: null,
      };
      rerenderViewer();
      try {
        const buf = await file.arrayBuffer();
        if (buf.byteLength === 0) {
          await callTool('sidekick_sftp', {
            action: 'upload_chunk',
            connId: s.connId,
            remotePath,
            base64: '',
            append: false,
          });
        } else {
          for (let offset = 0; offset < buf.byteLength; offset += CHUNK_SIZE) {
            const slice = buf.slice(offset, offset + CHUNK_SIZE);
            await callTool('sidekick_sftp', {
              action: 'upload_chunk',
              connId: s.connId,
              remotePath,
              base64: arrayBufferToBase64(slice),
              append: offset > 0,
            });
            const sent = Math.min(buf.byteLength, offset + CHUNK_SIZE);
            s.transfer.transferred = sent;
            s.transfer.percent = Math.round((sent / buf.byteLength) * 100);
            rerenderViewer();
          }
        }
        s.transfer.transferred = file.size;
        s.transfer.percent = 100;
        s.transfer.status = 'done';
        rerenderViewer();
      } catch (err) {
        s.transfer.status = 'error';
        s.transfer.error = err.message;
        rerenderViewer();
        showToast(`Upload failed: ${err.message}`);
        return;
      }
    }
    showToast(`Uploaded ${fileList.length} file(s)`);
    await refreshRemotePane(tab);
  }

  function renderSftpPaneHtml(tab, side) {
    const s = tab.sftp;
    const isLocal = side === 'local';
    const curPath = isLocal ? s.localPath : s.remotePath;
    const parent = isLocal ? s.localParent : s.remoteParent;
    const entries = isLocal ? s.localEntries : s.remoteEntries;
    const loading = isLocal ? s.localLoading : s.remoteLoading;
    const error = isLocal ? s.localError : s.remoteError;
    const prompt = s.inlinePrompt && s.inlinePrompt.side === side ? s.inlinePrompt : null;

    let inlineBarHtml = '';
    if (prompt) {
      if (prompt.kind === 'delete') {
        inlineBarHtml = `
          <div class="sftp-inline-bar">
            <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Delete "${esc(prompt.item.name)}"?</span>
            <button type="button" class="btn-sm danger" data-sftp-prompt-ok="${side}">Delete</button>
            <button type="button" class="btn-sm secondary" data-sftp-prompt-cancel="1">Cancel</button>
          </div>`;
      } else {
        const placeholder =
          prompt.kind === 'mkdir' ? 'New folder name' : prompt.kind === 'chmod' ? 'Octal mode, e.g. 644' : 'New name';
        const btnLabel = prompt.kind === 'mkdir' ? 'Create' : prompt.kind === 'chmod' ? 'Apply' : 'Rename';
        inlineBarHtml = `
          <div class="sftp-inline-bar">
            <div class="input-wrap">
              <input id="sftpPromptInput" type="text" placeholder="${placeholder}" value="${esc(prompt.value || '')}" autocomplete="off" spellcheck="false" aria-label="${placeholder}" />
            </div>
            <button type="button" class="btn-sm primary" data-sftp-prompt-ok="${side}">${btnLabel}</button>
            <button type="button" class="btn-sm secondary" data-sftp-prompt-cancel="1">Cancel</button>
          </div>`;
      }
    }

    let rowsHtml = '';
    if (loading) {
      rowsHtml = `<div class="sidebar-empty">Loading ${isLocal ? 'local' : 'remote'} directory…</div>`;
    } else if (error) {
      rowsHtml = `<div class="sidebar-empty" style="color:var(--sk-git-deleted)">Error: ${esc(error)}</div>`;
    } else if (!isLocal && !s.connId) {
      rowsHtml = '<div class="sidebar-empty">Not connected to remote server.</div>';
    } else if (entries.length === 0) {
      rowsHtml = '<div class="sidebar-empty">Directory is empty. Drop files here to transfer.</div>';
    } else {
      rowsHtml = entries
        .map((ent, idx) => {
          const ext = ent.name.includes('.') ? `.${ent.name.split('.').pop().toLowerCase()}` : '';
          const icon = ent.type === 'dir' ? ICONS.folderClosed : fileIconSvg(ent.name, ext);
          const xferTitle = isLocal ? 'Upload to Remote' : 'Download to Local';
          const xferIcon = isLocal ? HOST_ICONS.upload : HOST_ICONS.download;
          return `
            <div class="sftp-row" draggable="true" data-sftp-side="${side}" data-sftp-idx="${idx}" title="${esc(ent.path)}">
              <button type="button" class="sftp-col-name" data-sftp-open-side="${side}" data-sftp-open-idx="${idx}">
                <span class="tree-icon">${icon}</span>
                <span class="tree-name">${esc(ent.name)}</span>
              </button>
              <span class="sftp-col-size">${ent.type === 'dir' ? 'DIR' : esc(formatBytes(ent.size))}</span>
              <span class="sftp-col-date">${esc(formatShortDate(ent.mtime))}</span>
              <span class="sftp-row-acts">
                <button type="button" class="row-action-btn" data-sftp-xfer-side="${side}" data-sftp-xfer-idx="${idx}" title="${xferTitle}" aria-label="${xferTitle} ${esc(ent.name)}">${xferIcon}</button>
                ${
                  !isLocal && ent.type === 'file'
                    ? `<button type="button" class="row-action-btn" data-sftp-editfile-idx="${idx}" title="Edit File" aria-label="Edit ${esc(ent.name)}">${HOST_ICONS.editFile}</button>`
                    : ''
                }
                <button type="button" class="row-action-btn" data-sftp-ren-side="${side}" data-sftp-ren-idx="${idx}" title="Rename" aria-label="Rename ${esc(ent.name)}">${HOST_ICONS.edit}</button>
                ${
                  !isLocal
                    ? `<button type="button" class="row-action-btn" data-sftp-chmod-idx="${idx}" title="Permissions${ent.mode != null ? ` (${ent.mode.toString(8).padStart(3, '0')})` : ''}" aria-label="Permissions of ${esc(ent.name)}">${HOST_ICONS.permissions}</button>`
                    : ''
                }
                <button type="button" class="row-action-btn" data-sftp-del-side="${side}" data-sftp-del-idx="${idx}" title="Delete" aria-label="Delete ${esc(ent.name)}">${HOST_ICONS.trash}</button>
              </span>
            </div>
          `;
        })
        .join('');
    }

    return `
      <div class="sftp-pane${isLocal ? '' : ' is-remote'}" data-sftp-drop="${side}">
        <div class="sftp-pane-header">
          <span class="sftp-pane-label">${isLocal ? 'Local' : `Remote: ${esc(s.host.label)}${s.via ? ` <span class="status-muted">via ${esc(s.via)}</span>` : ''}`}</span>
          <div class="sidebar-actions">
            ${
              !isLocal
                ? `<button type="button" class="icon-btn" data-sftp-finder-upload="1" title="Upload File" aria-label="Upload File">${HOST_ICONS.upload}</button>`
                : ''
            }
            <button type="button" class="icon-btn" data-sftp-mkdir="${side}" title="New Folder" aria-label="New Folder">${ICONS.folderAdd}</button>
            <button type="button" class="icon-btn" data-sftp-refresh="${side}" title="Refresh Directory" aria-label="Refresh Directory">${ICONS.refresh}</button>
          </div>
        </div>
        <div class="sftp-path-bar">
          <button type="button" class="icon-btn" data-sftp-up="${side}" title="Parent Directory" aria-label="Parent Directory" ${parent ? '' : 'disabled'}>${HOST_ICONS.upDir}</button>
          <div class="input-wrap">
            <input type="text" data-sftp-path-input="${side}" value="${esc(curPath || '')}" autocomplete="off" spellcheck="false" aria-label="${isLocal ? 'Local path' : 'Remote path'}" />
          </div>
        </div>
        ${inlineBarHtml}
        <div class="sftp-list-head">
          <span>Name</span>
          <span style="text-align:right">Size</span>
          <span style="text-align:right">Modified</span>
          <span style="text-align:right">Actions</span>
        </div>
        <div class="sftp-list-body scroller">${rowsHtml}</div>
      </div>
    `;
  }

  function renderSftpTabBody(tab, body) {
    const s = tab.sftp;
    body.classList.add('sftp-mode');

    if (s.connecting) {
      body.innerHTML = `<div class="sidebar-empty">Connecting SFTP to ${esc(s.host.label)} (${esc(s.host.hostname)}:${s.host.port || 22})…</div>`;
      return;
    }

    if (!s.connId && s.needsAuth) {
      const target = `${s.host.username ? `${s.host.username}@` : ''}${s.host.hostname}:${s.host.port || 22}`;
      body.innerHTML = `
        <form id="sftpAuthForm" class="sftp-auth-box" novalidate>
          <div class="sftp-auth-title">Authenticate SFTP: ${esc(s.host.label)}</div>
          <div class="sftp-auth-sub">${esc(target)}</div>
          ${s.connectError ? `<div class="hosts-error" role="alert">${esc(s.connectError)}</div>` : ''}
          <div class="hosts-field">
            <label for="sftpAuthPw">Password (or key passphrase)</label>
            <div class="input-wrap"><input id="sftpAuthPw" type="password" placeholder="Enter password or passphrase" autocomplete="current-password" /></div>
          </div>
          <div class="hosts-form-actions">
            <button type="submit" class="btn-sm primary">Connect SFTP</button>
          </div>
        </form>
      `;
      const authForm = document.getElementById('sftpAuthForm');
      const pwInput = document.getElementById('sftpAuthPw');
      if (pwInput) pwInput.focus();
      if (authForm) {
        authForm.onsubmit = (e) => {
          e.preventDefault();
          const val = pwInput?.value || '';
          connectSftpTab(tab, { password: val, passphrase: val });
        };
      }
      return;
    }

    const t = s.transfer;
    let transferHtml =
      '<div class="sftp-transfer-bar"><span class="sftp-transfer-label status-muted">Drag files between Local and Remote panes, or drop local files onto Remote to upload.</span></div>';
    if (t) {
      const verb = t.direction === 'upload' ? 'Uploading' : 'Downloading';
      const detail =
        t.status === 'done'
          ? `${t.direction === 'upload' ? 'Uploaded' : 'Downloaded'} ${t.name}${t.total ? ` (${formatBytes(t.total)})` : ''}`
          : t.status === 'error'
            ? `Failed ${t.name}: ${t.error}`
            : t.status === 'cancelled'
              ? `Cancelled ${t.name}${t.isDir ? ' (files already copied were kept)' : ''}`
              : `${verb} ${t.name}${t.total ? ` (${formatBytes(t.transferred)} / ${formatBytes(t.total)})` : ''} ${t.percent}%`;
      const fillCls = t.status === 'done' ? 'done' : t.status === 'error' || t.status === 'cancelled' ? 'error' : '';
      transferHtml = `
        <div class="sftp-transfer-bar">
          <span class="sftp-transfer-label">${esc(detail)}</span>
          <div class="sftp-progress-track" role="progressbar" aria-valuenow="${t.percent || 0}" aria-valuemin="0" aria-valuemax="100">
            <div class="sftp-progress-fill ${fillCls}" style="width:${t.percent || 0}%"></div>
          </div>
          ${
            t.status === 'running'
              ? `<button type="button" class="btn-sm secondary" data-sftp-cancel="${esc(t.transferId)}">Cancel</button>`
              : ''
          }
        </div>
      `;
    }

    body.innerHTML = `
      <input type="file" id="sftpFinderInput" multiple hidden />
      <div class="sftp-panes">
        ${renderSftpPaneHtml(tab, 'local')}
        ${renderSftpPaneHtml(tab, 'remote')}
      </div>
      ${transferHtml}
    `;

    // Focus inline prompt input if open
    const promptInput = document.getElementById('sftpPromptInput');
    if (promptInput) {
      promptInput.focus();
      promptInput.select();
      promptInput.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          body.querySelector('[data-sftp-prompt-ok]')?.click();
        } else if (e.key === 'Escape') {
          s.inlinePrompt = null;
          rerenderViewer();
        }
      };
    }

    // Wire path inputs
    body.querySelectorAll('[data-sftp-path-input]').forEach((inp) => {
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') {
          const side = inp.dataset.sftpPathInput;
          const next = inp.value.trim();
          if (side === 'local') refreshLocalPane(tab, next);
          else refreshRemotePane(tab, next);
        }
      };
    });

    // Wire Finder file input
    const finderInput = document.getElementById('sftpFinderInput');
    if (finderInput) {
      finderInput.onchange = () => {
        if (finderInput.files?.length) uploadFinderFiles(tab, finderInput.files);
      };
    }

    // Wire clicks
    body.onclick = async (e) => {
      const finderBtn = e.target.closest('[data-sftp-finder-upload]');
      if (finderBtn) {
        document.getElementById('sftpFinderInput')?.click();
        return;
      }
      const upBtn = e.target.closest('[data-sftp-up]');
      if (upBtn) {
        const side = upBtn.dataset.sftpUp;
        if (side === 'local' && s.localParent) refreshLocalPane(tab, s.localParent);
        else if (side === 'remote' && s.remoteParent) refreshRemotePane(tab, s.remoteParent);
        return;
      }
      const refBtn = e.target.closest('[data-sftp-refresh]');
      if (refBtn) {
        if (refBtn.dataset.sftpRefresh === 'local') refreshLocalPane(tab);
        else refreshRemotePane(tab);
        return;
      }
      const mkBtn = e.target.closest('[data-sftp-mkdir]');
      if (mkBtn) {
        s.inlinePrompt = { side: mkBtn.dataset.sftpMkdir, kind: 'mkdir', value: '' };
        rerenderViewer();
        return;
      }
      const cancelBtn = e.target.closest('[data-sftp-prompt-cancel]');
      if (cancelBtn) {
        s.inlinePrompt = null;
        rerenderViewer();
        return;
      }
      const okBtn = e.target.closest('[data-sftp-prompt-ok]');
      if (okBtn && s.inlinePrompt) {
        const pr = s.inlinePrompt;
        const side = pr.side;
        const val = document.getElementById('sftpPromptInput')?.value.trim() || '';
        s.inlinePrompt = null;
        try {
          if (pr.kind === 'mkdir') {
            if (!val) return;
            const targetPath =
              side === 'local' ? joinPosix(s.localPath, val) : joinPosix(s.remotePath, val);
            await callTool('sidekick_sftp', { action: 'mkdir', side, connId: s.connId, path: targetPath });
            showToast(`Created folder ${val}`);
          } else if (pr.kind === 'rename') {
            if (!val || val === pr.item.name) {
              rerenderViewer();
              return;
            }
            const newPath =
              side === 'local' ? joinPosix(s.localPath, val) : joinPosix(s.remotePath, val);
            await callTool('sidekick_sftp', {
              action: 'rename',
              side,
              connId: s.connId,
              oldPath: pr.item.path,
              newPath,
            });
            showToast(`Renamed to ${val}`);
          } else if (pr.kind === 'chmod') {
            if (!val) {
              rerenderViewer();
              return;
            }
            await callTool('sidekick_sftp', {
              action: 'chmod',
              side,
              connId: s.connId,
              path: pr.item.path,
              mode: val,
            });
            showToast(`Permissions of ${pr.item.name} set to ${val}`);
          } else if (pr.kind === 'delete') {
            await callTool('sidekick_sftp', {
              action: 'delete',
              side,
              connId: s.connId,
              path: pr.item.path,
              isDir: pr.item.type === 'dir',
            });
            showToast(`Deleted ${pr.item.name}`, 'success');
          }
          if (side === 'local') await refreshLocalPane(tab);
          else await refreshRemotePane(tab);
        } catch (err) {
          showToast(err.message, 'error');
          rerenderViewer();
        }
        return;
      }

      const cancelXfer = e.target.closest('[data-sftp-cancel]');
      if (cancelXfer) {
        try {
          s.transfer = await callTool('sidekick_sftp', { action: 'cancel', transferId: cancelXfer.dataset.sftpCancel });
          rerenderViewer();
        } catch (err) {
          showToast(err.message, 'error');
        }
        return;
      }
      const chmodBtn = e.target.closest('[data-sftp-chmod-idx]');
      if (chmodBtn) {
        const item = s.remoteEntries[Number(chmodBtn.dataset.sftpChmodIdx)];
        if (item) {
          s.inlinePrompt = {
            side: 'remote',
            kind: 'chmod',
            item,
            value: item.mode != null ? item.mode.toString(8).padStart(3, '0') : '',
          };
          rerenderViewer();
        }
        return;
      }
      const editFileBtn = e.target.closest('[data-sftp-editfile-idx]');
      if (editFileBtn) {
        const item = s.remoteEntries[Number(editFileBtn.dataset.sftpEditfileIdx)];
        if (item && openRemoteFile) {
          if (item.size > 5 * 1024 * 1024) showToast('File is larger than 5 MB; download it instead.');
          else openRemoteFile({ connId: s.connId, remotePath: item.path, hostLabel: s.host.label });
        }
        return;
      }
      const xferBtn = e.target.closest('[data-sftp-xfer-side]');
      if (xferBtn) {
        const side = xferBtn.dataset.sftpXferSide;
        const idx = Number(xferBtn.dataset.sftpXferIdx);
        const item = (side === 'local' ? s.localEntries : s.remoteEntries)[idx];
        if (item) startSftpTransfer(tab, side === 'local' ? 'upload' : 'download', item);
        return;
      }
      const renBtn = e.target.closest('[data-sftp-ren-side]');
      if (renBtn) {
        const side = renBtn.dataset.sftpRenSide;
        const idx = Number(renBtn.dataset.sftpRenIdx);
        const item = (side === 'local' ? s.localEntries : s.remoteEntries)[idx];
        if (item) {
          s.inlinePrompt = { side, kind: 'rename', item, value: item.name };
          rerenderViewer();
        }
        return;
      }
      const delBtn = e.target.closest('[data-sftp-del-side]');
      if (delBtn) {
        const side = delBtn.dataset.sftpDelSide;
        const idx = Number(delBtn.dataset.sftpDelIdx);
        const item = (side === 'local' ? s.localEntries : s.remoteEntries)[idx];
        if (item) {
          s.inlinePrompt = { side, kind: 'delete', item };
          rerenderViewer();
        }
        return;
      }
      const openBtn = e.target.closest('[data-sftp-open-side]');
      if (openBtn) {
        const side = openBtn.dataset.sftpOpenSide;
        const idx = Number(openBtn.dataset.sftpOpenIdx);
        const item = (side === 'local' ? s.localEntries : s.remoteEntries)[idx];
        if (item && item.type === 'dir') {
          if (side === 'local') refreshLocalPane(tab, item.path);
          else refreshRemotePane(tab, item.path);
        } else if (item && item.type === 'file' && side === 'remote' && openRemoteFile) {
          if (item.size > 5 * 1024 * 1024) showToast('File is larger than 5 MB; download it instead.');
          else openRemoteFile({ connId: s.connId, remotePath: item.path, hostLabel: s.host.label });
        }
      }
    };

    // Wire HTML5 Drag-and-Drop (Local <-> Remote AND Finder -> Remote)
    body.ondragstart = (e) => {
      const row = e.target.closest('.sftp-row[data-sftp-side]');
      if (!row) return;
      const side = row.dataset.sftpSide;
      const idx = Number(row.dataset.sftpIdx);
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('application/x-sidekick-sftp', JSON.stringify({ side, idx }));
    };

    body.querySelectorAll('[data-sftp-drop]').forEach((paneEl) => {
      const targetSide = paneEl.dataset.sftpDrop;
      paneEl.ondragover = (e) => {
        e.preventDefault();
        paneEl.classList.add('drop-active');
      };
      paneEl.ondragleave = (e) => {
        if (!paneEl.contains(e.relatedTarget)) paneEl.classList.remove('drop-active');
      };
      paneEl.ondrop = async (e) => {
        e.preventDefault();
        paneEl.classList.remove('drop-active');

        const internalRaw = e.dataTransfer?.getData('application/x-sidekick-sftp');
        if (internalRaw) {
          try {
            const { side: fromSide, idx } = JSON.parse(internalRaw);
            if (fromSide === targetSide) return;
            const item = (fromSide === 'local' ? s.localEntries : s.remoteEntries)[idx];
            if (!item) return;
            const direction = fromSide === 'local' && targetSide === 'remote' ? 'upload' : 'download';
            await startSftpTransfer(tab, direction, item);
          } catch {
            // Ignore malformed payload
          }
          return;
        }

        // Finder files dropped directly onto Remote pane
        if (targetSide === 'remote' && e.dataTransfer?.files?.length) {
          await uploadFinderFiles(tab, e.dataTransfer.files);
        }
      };
    });
  }

  return {
    loadHosts,
    getHosts: () => hostState.hosts,
    getSnippets: () => hostState.snippets,
    openEditHostById: (hostId) => {
      const h = hostState.hosts.find((x) => x.id === hostId);
      if (h) openAddHostForm(h);
    },
    openSftpForHost,
    getSidebarHeaderActionsHtml,
    bindSidebarHeaderActions,
    renderHostsBody,
    renderSftpTabBody,
    disconnectSftpTab,
    closeInlinePanel,
    hasInlinePanel: () => Boolean(hostState.panelMode),
  };
}
