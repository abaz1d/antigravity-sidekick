import { esc } from '../highlight.mjs';
import { ENV_LABEL, envForHost } from './work_area.mjs';
import { copyTextReliable, formatHostSshConfig } from './terminal_copy.mjs';
import { fileLimits, formatMb } from '../file_limits.mjs';
import { ci } from './codicons.mjs';
import { createSshAdminPanels } from './ssh_admin.mjs';
import { wireSashDrag } from './sash_drag.mjs';
import { formatBytes as formatByteSize } from './system_monitor.mjs';

function splitTags(text) {
  if (Array.isArray(text)) return text.map((t) => String(t || '').trim()).filter(Boolean);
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
  transferSwap: ci('arrow-swap'),
  upDir: ci('arrow-up'),
  sortUp: ci('arrow-up'),
  sortDown: ci('arrow-down'),
  back: ci('chevron-left'),
  forward: ci('chevron-right'),
  eye: ci('eye'),
  eyeClosed: ci('eye-closed'),
  filter: ci('filter'),
  star: ci('star-empty'),
  pinned: ci('pinned'),
  more: ci('ellipsis'),
  archive: ci('export'),
  extract: ci('download'),
  retry: ci('debug-restart'),
  clearAll: ci('clear-all'),
  queue: ci('history'),
  importIcon: ci('sign-in'),
  snippet: ci('code'),
  server: ci('server'),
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

const HOSTS_COLLAPSED_KEY = 'sidekick_hosts_collapsed_v1';
const cmpAlpha = (a, b) =>
  String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });

/** Split a group path like "Termius/BKPM" into trimmed non-empty folder segments. */
export function parseGroupSegments(groupName, defaultGroup = 'General') {
  const parts = String(groupName || '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts : [defaultGroup];
}

/** Build an alphabetically sorted folder tree from items grouped by "/"-separated paths. */
export function buildGroupTree(items, { defaultGroup = 'General', getGroup, getLabel } = {}) {
  const root = { name: '', path: '', children: new Map(), items: [], totalCount: 0 };
  for (const item of items || []) {
    const segments = parseGroupSegments(getGroup ? getGroup(item) : item?.group, defaultGroup);
    let node = root;
    let curPath = '';
    for (const seg of segments) {
      curPath = curPath ? `${curPath}/${seg}` : seg;
      if (!node.children.has(seg)) {
        node.children.set(seg, { name: seg, path: curPath, children: new Map(), items: [], totalCount: 0 });
      }
      node = node.children.get(seg);
    }
    node.items.push(item);
  }
  const finalize = (node) => {
    const children = [...node.children.values()].sort((a, b) => cmpAlpha(a.name, b.name)).map(finalize);
    const sortedItems = [...node.items].sort((a, b) =>
      cmpAlpha(getLabel ? getLabel(a) : a?.label || a?.title, getLabel ? getLabel(b) : b?.label || b?.title),
    );
    const totalCount = sortedItems.length + children.reduce((sum, c) => sum + c.totalCount, 0);
    return { name: node.name, path: node.path, children, items: sortedItems, totalCount };
  };
  return finalize(root);
}

/** Collect unique group paths (including parent prefixes) for form datalist suggestions. */
export function collectGroupPaths(items, defaultGroup = 'General') {
  const paths = new Set();
  for (const item of items || []) {
    let cur = '';
    for (const seg of parseGroupSegments(item?.group, defaultGroup)) {
      cur = cur ? `${cur}/${seg}` : seg;
      paths.add(cur);
    }
  }
  return [...paths].sort(cmpAlpha);
}

function getSafeStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadCollapsedGroups(storage) {
  try {
    const raw = getSafeStorage(storage)?.getItem(HOSTS_COLLAPSED_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

export function saveCollapsedGroups(set, storage) {
  try {
    getSafeStorage(storage)?.setItem(HOSTS_COLLAPSED_KEY, JSON.stringify([...set]));
  } catch {
    // Ignore quota or sandboxed iframe storage failures
  }
}

export const SFTP_ARCHIVE_RE = /\.(tar\.(?:gz|bz2|xz)|tgz|tar|zip)$/i;
const SFTP_STREAMABLE_RE = /\.(png|jpe?g|gif|webp|svg|ico|bmp|avif|mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|aac)$/i;
const sftpCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const formatBytes = (bytes) => formatByteSize(Number(bytes) || 0, { startKb: false, mbDecimals: 1, empty: '0 B' });

export function formatSpeed(bps) {
  const n = Number(bps) || 0;
  if (n <= 0) return '';
  return `${formatBytes(n)}/s`;
}

export function formatEta(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (!s) return '';
  if (s < 60) return `${s}s left`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s left`;
  return `${Math.floor(m / 60)}h ${m % 60}m left`;
}

export function modeToSymbolic(mode) {
  if (mode == null || !Number.isFinite(Number(mode))) return '';
  const m = Number(mode) & 0o7777;
  const u = `${m & 0o400 ? 'r' : '-'}${m & 0o200 ? 'w' : '-'}${m & 0o4000 ? (m & 0o100 ? 's' : 'S') : m & 0o100 ? 'x' : '-'}`;
  const g = `${m & 0o040 ? 'r' : '-'}${m & 0o020 ? 'w' : '-'}${m & 0o2000 ? (m & 0o010 ? 's' : 'S') : m & 0o010 ? 'x' : '-'}`;
  const o = `${m & 0o004 ? 'r' : '-'}${m & 0o002 ? 'w' : '-'}${m & 0o1000 ? (m & 0o001 ? 't' : 'T') : m & 0o001 ? 'x' : '-'}`;
  return `${u}${g}${o}`;
}

export function modeBitsToObject(mode) {
  const m = Number.isFinite(Number(mode)) ? Number(mode) & 0o7777 : 0o644;
  return {
    ur: Boolean(m & 0o400),
    uw: Boolean(m & 0o200),
    ux: Boolean(m & 0o100),
    gr: Boolean(m & 0o040),
    gw: Boolean(m & 0o020),
    gx: Boolean(m & 0o010),
    or: Boolean(m & 0o004),
    ow: Boolean(m & 0o002),
    ox: Boolean(m & 0o001),
    suid: Boolean(m & 0o4000),
    sgid: Boolean(m & 0o2000),
    sticky: Boolean(m & 0o1000),
  };
}

export function objectToModeOctal(bits = {}) {
  const m =
    (bits.suid ? 0o4000 : 0) |
    (bits.sgid ? 0o2000 : 0) |
    (bits.sticky ? 0o1000 : 0) |
    (bits.ur ? 0o400 : 0) |
    (bits.uw ? 0o200 : 0) |
    (bits.ux ? 0o100 : 0) |
    (bits.gr ? 0o040 : 0) |
    (bits.gw ? 0o020 : 0) |
    (bits.gx ? 0o010 : 0) |
    (bits.or ? 0o004 : 0) |
    (bits.ow ? 0o002 : 0) |
    (bits.ox ? 0o001 : 0);
  return m > 0o777 ? m.toString(8).padStart(4, '0') : m.toString(8).padStart(3, '0');
}

export function filterSftpEntries(entries, { showHidden = true, filterQuery = '' } = {}) {
  const q = String(filterQuery || '').trim().toLowerCase();
  return (entries || []).filter((ent) => {
    if (!showHidden && ent.name.startsWith('.')) return false;
    if (q && !ent.name.toLowerCase().includes(q)) return false;
    return true;
  });
}

export function sortSftpEntries(entries, sortCol = 'name', sortDir = 'ascending') {
  const dirFactor = sortDir === 'descending' ? -1 : 1;
  return [...(entries || [])].sort((a, b) => {
    const aDir = a.type === 'dir' ? 0 : 1;
    const bDir = b.type === 'dir' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    let cmp = 0;
    if (sortCol === 'size') cmp = (Number(a.size) || 0) - (Number(b.size) || 0);
    else if (sortCol === 'mtime') cmp = (Number(a.mtime) || 0) - (Number(b.mtime) || 0);
    if (cmp === 0) cmp = sftpCollator.compare(a.name || '', b.name || '');
    return cmp * dirFactor;
  });
}

export function splitBreadcrumbSegments(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) return [{ label: '/', path: '/' }];
  const isWin = /^[A-Za-z]:/.test(clean) || clean.includes('\\');
  if (isWin) {
    const parts = clean.replace(/\\+$/, '').split('\\').filter(Boolean);
    const out = [];
    let acc = '';
    parts.forEach((p, idx) => {
      acc = idx === 0 ? `${p}\\` : `${acc.replace(/\\+$/, '')}\\${p}`;
      out.push({ label: p, path: acc });
    });
    return out.length ? out : [{ label: clean, path: clean }];
  }
  const parts = clean.split('/').filter(Boolean);
  const out = [{ label: '/', path: '/' }];
  let acc = '';
  for (const p of parts) {
    acc += `/${p}`;
    out.push({ label: p, path: acc });
  }
  return out;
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

function joinPanePath(pane, name) {
  const base = pane?.path || '/';
  if (pane?.mode === 'local' && (/^[A-Za-z]:/.test(base) || base.includes('\\'))) {
    return `${base.replace(/\\+$/, '')}\\${name}`;
  }
  return joinPosix(base, name);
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
  openLocalTerminal,
  openContextMenu,
  openLocalFile,
  revealLocalPath,
  sendSnippetToTerminal,
  getLiveTerminalCount,
  openSftpTabInWorkbench,
  openRemoteFile,
  getHostSessionStates,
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
    sidebarTab: 'all', // 'all' | 'hosts' | 'tunnels' | 'snippets'
    collapsedGroups: loadCollapsedGroups(),
    panelMode: null, // 'add' | 'edit' | 'import' | 'snippet_add' | 'snippet_edit' | 'known' | 'keys' | null
    editingHost: null,
    editingSnippet: null,
    formError: null,
    formBusy: false,
    formTesting: false,
    formTestResult: null, // { ok: boolean, message: string } | null
    showFormPassword: false,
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

  async function loadHosts({ force = false, silent = false } = {}) {
    if (hostState.loading || (hostState.loaded && !force)) return;
    if (!silent) {
      hostState.loading = true;
      hostState.error = null;
      rerenderSidebar();
    }
    try {
      const res = await callTool('sidekick_ssh_hosts', { action: 'list' });
      hostState.hosts = res.hosts || [];
      hostState.snippets = res.snippets || [];
      hostState.sshKeys = res.sshKeys || [];
      hostState.keychainAvailable = res.keychainAvailable !== false;
      hostState.loaded = true;
      await loadTunnels();
    } catch (err) {
      if (!silent) hostState.error = err.message;
    } finally {
      hostState.loading = false;
      if (!silent || hostState.panelMode === null) rerenderSidebar();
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
          password: '',
          clearPassword: false,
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
          password: '',
          clearPassword: false,
        };
    hostState.formError = null;
    hostState.formTesting = false;
    hostState.formTestResult = null;
    hostState.showFormPassword = false;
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
      <div class="hosts-form db-conn-form">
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
    hostState.formTesting = false;
    hostState.formTestResult = null;
    hostState.showFormPassword = false;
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
    hostState.formTesting = false;
    hostState.formTestResult = null;
    hostState.showFormPassword = false;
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
      <button type="button" class="icon-btn" id="actHostRefresh" title="Refresh Hosts and Snippets" aria-label="Refresh Hosts and Snippets">${ICONS.refresh}</button>
      <button type="button" class="icon-btn" id="actHostMore" title="Snippets, Keys &amp; Import Options..." aria-label="SSH Hosts More Actions">${ICONS.ellipsis}</button>
    `;
  }

  function bindSidebarHeaderActions() {
    const btnAdd = document.getElementById('actHostAdd');
    if (btnAdd) btnAdd.onclick = () => openAddHostForm(null);
    const btnRef = document.getElementById('actHostRefresh');
    if (btnRef) btnRef.onclick = () => loadHosts({ force: true });
    const btnMore = document.getElementById('actHostMore');
    if (btnMore) {
      btnMore.onclick = (e) => {
        e.stopPropagation();
        if (!openContextMenu) {
          openSnippetForm(null);
          return;
        }
        openContextMenu(btnMore, [
          { label: 'New Command Snippet…', onClick: () => openSnippetForm(null) },
          { sep: true },
          { label: 'Import Hosts…', onClick: () => openImportPanel() },
          { label: 'Export Hosts…', onClick: () => openExportPanel() },
          { sep: true },
          { label: 'SSH Keys…', onClick: () => openAdminPanel('keys') },
          { label: 'Known Hosts…', onClick: () => openAdminPanel('known') },
        ]);
      };
    }
  }

  function renderSnippetFormHtml() {
    const sn = hostState.editingSnippet;
    const isEdit = hostState.panelMode === 'snippet_edit';
    const groupOpts = collectGroupPaths(hostState.snippets)
      .map((g) => `<option value="${esc(g)}"></option>`)
      .join('');
    return `
      <form id="snippetForm" class="hosts-form db-conn-form" novalidate>
        <div class="hosts-form-title">
          <span>${isEdit ? 'Edit Snippet' : 'New Command Snippet'}</span>
          <button type="button" class="icon-btn" id="snippetFormCancelTop" title="Close Form (Esc)" aria-label="Close Form">${ICONS.clear}</button>
        </div>
        <div class="hosts-field-row" style="grid-template-columns:1fr 136px">
          <div class="hosts-field">
            <label for="sfTitle">Title</label>
            <div class="input-wrap"><input id="sfTitle" type="text" placeholder="Tail API Logs" value="${esc(sn.title)}" autocomplete="off" required /></div>
          </div>
          <div class="hosts-field">
            <label for="sfGroup" title="Use / for nested folders, e.g. Termius/BKPM">Group</label>
            <div class="input-wrap"><input id="sfGroup" type="text" list="skSnippetGroupList" placeholder="General or A/B" value="${esc(sn.group)}" autocomplete="off" /></div>
            <datalist id="skSnippetGroupList">${groupOpts}</datalist>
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
    const hostGroupOpts = collectGroupPaths(hostState.hosts)
      .map((g) => `<option value="${esc(g)}"></option>`)
      .join('');
    const busy = hostState.formBusy || hostState.formTesting;
    return `
      <form id="hostForm" class="hosts-form db-conn-form" novalidate>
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
        <div class="hosts-field-row even">
          <div class="hosts-field">
            <label for="hfUser">Username</label>
            <div class="input-wrap"><input id="hfUser" class="sk-sensitive" type="text" placeholder="ubuntu" value="${esc(h.username)}" autocomplete="off" spellcheck="false" /></div>
          </div>
          <div class="hosts-field">
            <label for="hfGroup" title="Use / for nested folders, e.g. TRASPAC/Prod">Group</label>
            <div class="input-wrap"><input id="hfGroup" type="text" list="skHostGroupList" placeholder="General or A/B" value="${esc(h.group)}" autocomplete="off" /></div>
            <datalist id="skHostGroupList">${hostGroupOpts}</datalist>
          </div>
        </div>
        <div class="hosts-field-row even">
          <div class="hosts-field">
            <label for="hfTags">Tags</label>
            <div class="input-wrap"><input id="hfTags" type="text" placeholder="prod, db" value="${esc(h.tags)}" autocomplete="off" /></div>
          </div>
          <div class="hosts-field">
            <label for="hfJump" title="ProxyJump">Jump host</label>
            <div class="input-wrap"><input id="hfJump" class="sk-sensitive" type="text" placeholder="bastion / user@host" value="${esc(h.proxyJump)}" autocomplete="off" spellcheck="false" /></div>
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
              ? `<div class="hosts-field">
              <label for="hfKeepAlive" title="ServerAliveInterval in seconds; 0 turns it off">Keepalive (sec)</label>
              <div class="input-wrap"><input id="hfKeepAlive" type="number" min="0" max="3600" value="${esc(String(h.keepAliveInterval || 0))}" /></div>
            </div>`
              : ''
          }
          <div class="hosts-field">
            <label for="hfStartup">Startup command (runs after login)</label>
            <div class="input-wrap"><input id="hfStartup" class="sk-sensitive" type="text" placeholder="cd /srv/app && tmux attach || tmux" value="${esc(h.startupCommand)}" autocomplete="off" spellcheck="false" /></div>
          </div>
          <div class="db-check-row">
            ${
              h.protocol === 'ssh' || h.protocol === 'mosh'
                ? `<label class="db-checkbox"><input id="hfAgent" type="checkbox" ${h.agentForwarding ? 'checked' : ''} /> Agent forwarding</label>`
                : ''
            }
            <label class="db-checkbox"><input id="hfReconnect" type="checkbox" ${h.autoReconnect ? 'checked' : ''} /> Auto-reconnect</label>
            <label class="db-checkbox"><input id="hfLog" type="checkbox" ${h.sessionLog ? 'checked' : ''} /> Session log</label>
          </div>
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
          <div class="db-password-wrap">
            <input id="hfPassword" type="${hostState.showFormPassword ? 'text' : 'password'}" value="${esc(h.password || '')}" placeholder="${h.hasPassword ? 'Leave blank to keep saved password' : 'Stored in OS credential store'}" autocomplete="new-password" />
            <button type="button" class="db-password-toggle" id="btnHostTogglePassword" title="${hostState.showFormPassword ? 'Hide password' : 'Show password'}" aria-label="${hostState.showFormPassword ? 'Hide password' : 'Show password'}" aria-pressed="${hostState.showFormPassword ? 'true' : 'false'}">${hostState.showFormPassword ? HOST_ICONS.eyeClosed : HOST_ICONS.eye}</button>
          </div>
          ${
            isEdit && h.hasPassword
              ? `<div class="db-check-row" style="padding-top:4px"><label class="db-checkbox"><input id="hfClearPassword" type="checkbox" ${h.clearPassword ? 'checked' : ''} /> Clear saved password</label></div>`
              : ''
          }
        </div>`
            : `<div class="hosts-hint" role="status">Saved passwords unavailable: install <code>libsecret-tools</code> (<code>secret-tool</code>) on Linux.</div>`
        }
        ${
          hostState.formTestResult
            ? `<div class="db-form-test-status ${hostState.formTestResult.ok ? 'is-ok' : 'is-error'}" role="status">${esc(hostState.formTestResult.message)}</div>`
            : ''
        }
        ${hostState.formError ? `<div class="hosts-error" role="alert">${esc(hostState.formError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${busy ? 'disabled' : ''}>${hostState.formBusy ? 'Saving…' : 'Save Host'}</button>
          <button type="button" class="btn-sm secondary" id="btnHostTestForm" ${busy ? 'disabled' : ''}>${hostState.formTesting ? 'Testing…' : 'Test Connection'}</button>
          <button type="button" class="btn-sm secondary" id="hostFormCancel" ${busy ? 'disabled' : ''}>Cancel</button>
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
      <form id="hostImportForm" class="hosts-form db-conn-form" novalidate>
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

    const hostTree = buildGroupTree(filtered, {
      getGroup: (h) => h.group,
      getLabel: (h) => h.label || h.hostname,
    });

    const renderGroupTree = (node, { depth, keyPrefix, forceOpen, renderItem, addAttr }) => {
      const out = [];
      for (const child of node.children) {
        const key = `${keyPrefix}:${child.path}`;
        const isOpen = forceOpen || !hostState.collapsedGroups.has(key);
        out.push(`
          <div class="section-header hosts-subgroup sk-row" style="--depth:${depth}" role="button" tabindex="0" data-host-group="${esc(key)}" aria-expanded="${isOpen}">
            <span class="tree-chevron">${isOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
            <i class="hosts-group-icon" aria-hidden="true">${ICONS.folderClosed}</i>
            <div class="hosts-group-label">${esc(child.name)}</div>
            <span class="section-count sk-row-count">${child.totalCount}</span>
            <span class="row-actions">
              <button type="button" class="row-action-btn" ${addAttr}="${esc(child.path)}" title="New in ${esc(child.path)}" aria-label="New in ${esc(child.path)}">${ICONS.plus}</button>
            </span>
          </div>`);
        if (isOpen) {
          out.push(...renderGroupTree(child, { depth: depth + 1, keyPrefix, forceOpen, renderItem, addAttr }));
          for (const item of child.items) out.push(renderItem(item, depth + 1));
        }
      }
      return out;
    };

    const renderHostCard = (h, { inRecent = false, depth = 1 } = {}) => {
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
      const sess = getHostSessionStates?.()?.get(h.id) || null;
      const isLiveSess = sess?.state === 'connected';
      const isErrSess = sess?.state === 'failed';
      const isConnSess = sess?.state === 'connecting';
      const dotCls =
        isLiveSess || activeCount > 0 ? 'is-live' : isErrSess ? 'is-error' : isConnSess ? 'is-connecting' : '';
      const rowCls = [
        'host-card',
        'hosts-nested-card sk-row is-leaf is-tall has-icon',
        tunnelsOpen ? 'has-tunnels' : '',
        activeCount > 0 ? 'has-live-tunnel' : '',
        isLiveSess ? 'is-live' : '',
        isErrSess ? 'is-error' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const hostEnv = envForHost(h);
      const tagsTitle = (h.tags || []).length ? ` · tags: ${(h.tags || []).join(', ')}` : '';
      return `
              <div class="${rowCls}" style="--depth:${depth}" data-host-id="${esc(h.id)}">
                <span class="hosts-dot sk-slot ${dotCls}" aria-hidden="true"></span>
                <span class="sk-row-icon" aria-hidden="true">${HOST_ICONS.server}</span>
                <button type="button" class="host-card-main" data-host-ssh="${esc(h.id)}" title="Open ${esc(PROTOCOL_LABELS[h.protocol || 'ssh'])} Terminal: ${esc(target)}${esc(tagsTitle)}">
                  <span class="host-card-text">
                    <span class="host-card-title">
                      <span class="host-card-name">${esc(h.label)}</span>
                      ${hostEnv ? `<span class="env-chip is-${hostEnv}">${ENV_LABEL[hostEnv]}</span>` : ''}
                      ${proto ? `<span class="host-meta-tag">${esc(proto)}</span>` : ''}
                      ${activeCount ? `<span class="host-meta-tag is-on">${activeCount} tunnel${activeCount > 1 ? 's' : ''}</span>` : tag && !(hostEnv && envForHost({ tags: [tag] })) ? `<span class="host-meta-tag">${esc(tag)}</span>` : ''}
                      ${!activeCount && rules.length && !inRecent ? `<span class="host-meta-tag" title="${rules.length} port forwarding rule(s)">${rules.length} fwd</span>` : ''}
                    </span>
                    <span class="host-card-meta sk-sensitive">${esc(target)}${h.proxyJump ? ` via ${esc(h.proxyJump)}` : ''}${h.lastUsedAt ? ` · ${esc(formatRelativeTime(h.lastUsedAt))}` : ''}</span>
                  </span>
                </button>
                <div class="host-card-actions">
                  ${
                    (h.protocol || 'ssh') === 'ssh'
                      ? `<button type="button" class="row-action-btn" data-host-sftp="${esc(h.id)}" title="Open SFTP Dual-Pane" aria-label="SFTP ${esc(h.label)}">${HOST_ICONS.sftp}</button>`
                      : ''
                  }
                  <button type="button" class="row-action-btn" data-host-copy="${esc(h.id)}" title="Copy SSH Config" aria-label="Copy config ${esc(h.label)}">${HOST_ICONS.copy}</button>
                  <button type="button" class="row-action-btn" data-host-more="${esc(h.id)}" data-host-recent="${inRecent ? '1' : '0'}" title="More Host Actions" aria-label="More actions for ${esc(h.label)}">${ICONS.ellipsis}</button>
                </div>
                ${tunnelRows ? `<div class="pf-tunnel-list">${tunnelRows}</div>` : ''}
              </div>`;
    };

    const listParts = [];
    const activeSubtab = q ? 'all' : hostState.sidebarTab || 'all';
    const showHostsSection = activeSubtab === 'all' || activeSubtab === 'hosts';
    const showSnippetsSection = activeSubtab === 'all' || activeSubtab === 'snippets';
    const showTunnelsSection = activeSubtab === 'tunnels';
    const totalTunnelRules = hostState.hosts.reduce((sum, h) => sum + (h.portForwards?.length || 0), 0);

    if (showTunnelsSection) {
      const tunnelHosts = hostState.hosts.filter((h) => (h.portForwards?.length || 0) > 0);
      if (tunnelHosts.length === 0) {
        listParts.push(`
          <div class="sidebar-empty">
            <div>No port forwarding rules configured yet. Edit a host and add rules under Advanced options.</div>
          </div>
        `);
      } else {
        for (const h of tunnelHosts) {
          const rules = h.portForwards || [];
          const rowsHtml = rules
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
            .join('');
          listParts.push(`
            <div class="hosts-tunnel-group">
              <div class="hosts-tunnel-host">
                <span>${esc(h.label)}</span>
                <span class="mono muted" style="font-size:11px">${rules.length} rule${rules.length > 1 ? 's' : ''}</span>
              </div>
              <div class="pf-tunnel-list">${rowsHtml}</div>
            </div>`);
        }
      }
    }

    const hostsSecKey = '__hosts__';
    const hostsSecOpen = Boolean(q) || !hostState.collapsedGroups.has(hostsSecKey);
    if (showHostsSection) {
      listParts.push(`
      <div class="section-header hosts-root-header" role="button" tabindex="0" data-host-group="${hostsSecKey}" aria-expanded="${hostsSecOpen}">
        <span class="tree-chevron">${hostsSecOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
        <span>Hosts</span>
        <span class="section-count">${filtered.length}</span>
        <span class="row-actions">
          <button type="button" class="row-action-btn" data-host-add-inline="1" title="New SSH Host" aria-label="New SSH Host">${ICONS.plus}</button>
        </span>
      </div>
    `);
    }

    if (showHostsSection && hostsSecOpen) {
      const recent = q
        ? []
        : hostState.hosts
            .filter((h) => h.lastUsedAt)
            .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
            .slice(0, 5);
      if (recent.length && hostState.hosts.length > 3) {
        const recentOpen = !hostState.collapsedGroups.has('__recent__');
        listParts.push(`
          <div class="section-header hosts-subgroup sk-row" style="--depth:0" role="button" tabindex="0" data-host-group="__recent__" aria-expanded="${recentOpen}">
            <span class="tree-chevron">${recentOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
            <i class="hosts-group-icon" aria-hidden="true">${HOST_ICONS.queue}</i>
            <div class="hosts-group-label">Recent</div>
            <span class="section-count sk-row-count">${recent.length}</span>
          </div>`);
        if (recentOpen) for (const h of recent) listParts.push(renderHostCard(h, { inRecent: true, depth: 1 }));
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
        listParts.push(
          ...renderGroupTree(hostTree, {
            depth: 0,
            keyPrefix: '__hostgrp__',
            forceOpen: Boolean(q),
            renderItem: (h, depth) => renderHostCard(h, { depth }),
            addAttr: 'data-host-add-group',
          }),
        );
      }
    }

    // ---- Command Snippets Section (Termius-style, nested folders via "/") ----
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
    const snipSecOpen = Boolean(q) || !hostState.collapsedGroups.has(snipSecKey);
    const liveCount = getLiveTerminalCount?.() || 0;

    if (showSnippetsSection) {
      listParts.push(`
      <div class="section-header hosts-root-header" role="button" tabindex="0" data-host-group="${snipSecKey}" aria-expanded="${snipSecOpen}">
        <span class="tree-chevron">${snipSecOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
        <span>Snippets</span>
        <span class="section-count">${filteredSnippets.length}</span>
        <span class="row-actions">
          <button type="button" class="row-action-btn" data-snip-add-inline="1" title="New Command Snippet" aria-label="New Command Snippet">${ICONS.plus}</button>
        </span>
      </div>
    `);
    }

    const renderSnippetCard = (sn, depth = 0) => {
      const preview = sn.command.split('\n')[0];
      return `
            <div class="snippet-card hosts-nested-card sk-row is-leaf is-tall has-icon" style="--depth:${depth}" data-snip-id="${esc(sn.id)}">
              <span class="sk-row-icon" aria-hidden="true">${HOST_ICONS.snippet}</span>
              <button type="button" class="snippet-card-main" data-snip-run="${esc(sn.id)}" title="Run snippet in active terminal">
                <span class="host-card-title">
                  <span>${esc(sn.title)}</span>
                </span>
                <span class="snippet-card-cmd sk-sensitive">${esc(preview)}</span>
              </button>
              <div class="snippet-card-actions">
                <button type="button" class="row-action-btn" data-snip-run="${esc(sn.id)}" title="Run in Active Terminal" aria-label="Run ${esc(sn.title)}">${HOST_ICONS.play}</button>
                <button type="button" class="row-action-btn" data-snip-copy="${esc(sn.id)}" title="Copy Command" aria-label="Copy ${esc(sn.title)}">${HOST_ICONS.copy}</button>
                <button type="button" class="row-action-btn" data-snip-more="${esc(sn.id)}" title="More Snippet Actions" aria-label="More actions for ${esc(sn.title)}">${ICONS.ellipsis}</button>
              </div>
            </div>
          `;
    };

    if (showSnippetsSection && snipSecOpen) {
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
        const snipTree = buildGroupTree(filteredSnippets, {
          getGroup: (sn) => sn.group,
          getLabel: (sn) => sn.title,
        });
        const onlyFlatGeneral =
          snipTree.children.length === 1 &&
          snipTree.children[0].name === 'General' &&
          snipTree.children[0].children.length === 0;
        if (onlyFlatGeneral) {
          for (const sn of snipTree.children[0].items) listParts.push(renderSnippetCard(sn, 0));
        } else {
          listParts.push(
            ...renderGroupTree(snipTree, {
              depth: 0,
              keyPrefix: '__snippkg__',
              forceOpen: Boolean(q),
              renderItem: (sn, depth) => renderSnippetCard(sn, depth),
              addAttr: 'data-snip-add-group',
            }),
          );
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

    const looksLikeSshTarget = /[@:]|\./.test(hostState.query.trim());
    const subtabsHtml =
      hostState.hosts.length > 0 || hostState.snippets.length > 0
        ? `
      <div class="hosts-subtabs" role="tablist" aria-label="Filter SSH view">
        <button type="button" role="tab" aria-selected="${activeSubtab === 'all'}" class="${activeSubtab === 'all' ? 'is-active' : ''}" data-hosts-subtab="all">All</button>
        <button type="button" role="tab" aria-selected="${activeSubtab === 'hosts'}" class="${activeSubtab === 'hosts' ? 'is-active' : ''}" data-hosts-subtab="hosts">Hosts <span class="sk-count">${hostState.hosts.length}</span></button>
        <button type="button" role="tab" aria-selected="${activeSubtab === 'tunnels'}" class="${activeSubtab === 'tunnels' ? 'is-active' : ''}" data-hosts-subtab="tunnels" title="${totalTunnelRules} port forwarding rule(s)">Tunnels${totalTunnelRules ? ` <span class="sk-count">${totalTunnelRules}</span>` : ''}</button>
        <button type="button" role="tab" aria-selected="${activeSubtab === 'snippets'}" class="${activeSubtab === 'snippets' ? 'is-active' : ''}" data-hosts-subtab="snippets">Snippets</button>
      </div>`
        : '';
    container.innerHTML = `
      <div class="hosts-controls">
        <div class="hosts-quick-row">
          <div class="input-wrap">
            <input id="hostQuickInput" type="text" placeholder="Filter or ssh user@host…" value="${esc(hostState.query)}" autocomplete="off" spellcheck="false" aria-label="Find a host, snippet, or quick connect" />
          </div>
          <button type="button" id="btnHostQuickConnect" class="btn-sm ${looksLikeSshTarget ? 'primary' : 'secondary'}" title="Connect via SSH">Connect</button>
        </div>
        ${subtabsHtml}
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

    container.querySelectorAll('[data-hosts-subtab]').forEach((btn) => {
      btn.onclick = () => {
        hostState.sidebarTab = btn.dataset.hostsSubtab;
        if (hostState.sidebarTab === 'tunnels') loadTunnels().then(() => renderHostsBody(container));
        renderHostsBody(container);
      };
    });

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
          clearPassword: Boolean(document.getElementById('hfClearPassword')?.checked),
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
            password: draft.password,
            clearPassword: draft.clearPassword,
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

      const hfPwInput = document.getElementById('hfPassword');
      if (hfPwInput) {
        hfPwInput.oninput = () => {
          if (hostState.editingHost) hostState.editingHost.password = hfPwInput.value;
        };
      }
      const pwToggleBtn = document.getElementById('btnHostTogglePassword');
      if (pwToggleBtn) {
        pwToggleBtn.onclick = () => {
          readHostFormDraft();
          hostState.showFormPassword = !hostState.showFormPassword;
          rerenderSidebar();
        };
      }

      const testFormBtn = document.getElementById('btnHostTestForm');
      if (testFormBtn) {
        testFormBtn.onclick = async () => {
          const draft = readHostFormDraft();
          if (!draft.hostname) {
            hostState.formTestResult = { ok: false, message: 'Hostname / IP is required.' };
            rerenderSidebar();
            return;
          }
          hostState.formTesting = true;
          hostState.formError = null;
          hostState.formTestResult = null;
          rerenderSidebar();
          try {
            const res = await callTool('sidekick_ssh_hosts', {
              action: 'test_connection',
              id: hostState.editingHost?.id || undefined,
              ...hostPayload(draft),
              password: draft.password || undefined,
            });
            const msg = res?.via
              ? `Handshake OK via ${res.via} (${res.durationMs} ms)`
              : `Handshake OK (${res?.durationMs ?? 0} ms)`;
            hostState.formTestResult = { ok: true, message: msg };
          } catch (err) {
            hostState.formTestResult = { ok: false, message: err.message };
          } finally {
            hostState.formTesting = false;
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
            clearPassword: draft.clearPassword && !draft.password ? true : undefined,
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
        const hostMoreBtn = e.target.closest('[data-host-more]');
        if (hostMoreBtn && openContextMenu) {
          e.stopPropagation();
          const h = hostState.hosts.find((x) => x.id === hostMoreBtn.dataset.hostMore);
          if (!h) return;
          const inRec = hostMoreBtn.dataset.hostRecent === '1';
          const rules = h.portForwards || [];
          const items = [
            { label: `Open ${PROTOCOL_LABELS[h.protocol || 'ssh']} Terminal`, onClick: () => openSshTerminal(h) },
          ];
          if (rules.length && h.source === 'local' && !inRec) {
            items.push({
              label: hostState.expandedTunnels.has(h.id) ? `Hide Port Forwarding (${rules.length})` : `Port Forwarding (${rules.length})`,
              onClick: () => {
                if (hostState.expandedTunnels.has(h.id)) hostState.expandedTunnels.delete(h.id);
                else hostState.expandedTunnels.add(h.id);
                renderHostsBody(container);
              },
            });
          }
          items.push({
            label: h.source === 'local' ? 'Edit Host…' : 'Save Local Copy…',
            onClick: () => openAddHostForm(h),
          });
          if (h.source === 'local' && !inRec) {
            items.push({ sep: true });
            items.push({
              label: 'Delete Host',
              onClick: () => {
                hostState.confirmDeleteHost = { id: h.id, label: h.label };
                hostState.confirmDeleteSnippet = null;
                hostState.panelMode = null;
                renderHostsBody(container);
              },
            });
          }
          openContextMenu(hostMoreBtn, items);
          return;
        }
        const snipMoreBtn = e.target.closest('[data-snip-more]');
        if (snipMoreBtn && openContextMenu) {
          e.stopPropagation();
          const sn = hostState.snippets.find((x) => x.id === snipMoreBtn.dataset.snipMore);
          if (!sn) return;
          const lc = getLiveTerminalCount?.() || 0;
          const items = [
            {
              label: 'Paste Without Enter',
              onClick: async () => {
                await sendSnippetToTerminal?.(sn.command, { run: false, all: false });
                showToast(`Pasted "${sn.title}" to terminal`);
              },
            },
          ];
          if (lc > 1) {
            items.push({
              label: `Run in All ${lc} Terminals`,
              onClick: async () => {
                const count = await sendSnippetToTerminal?.(sn.command, { run: true, all: true });
                showToast(`Ran "${sn.title}" in ${count || 0} terminal(s)`);
              },
            });
          }
          items.push({ label: 'Edit Snippet…', onClick: () => openSnippetForm(sn) });
          items.push({ sep: true });
          items.push({
            label: 'Delete Snippet',
            onClick: () => {
              hostState.confirmDeleteSnippet = { id: sn.id, title: sn.title };
              hostState.confirmDeleteHost = null;
              hostState.panelMode = null;
              renderHostsBody(container);
            },
          });
          openContextMenu(snipMoreBtn, items);
          return;
        }
        const hostInlineAdd = e.target.closest('[data-host-add-inline]');
        if (hostInlineAdd) {
          e.stopPropagation();
          openAddHostForm(null);
          return;
        }
        const hostGroupAdd = e.target.closest('[data-host-add-group]');
        if (hostGroupAdd) {
          e.stopPropagation();
          openAddHostForm({ group: hostGroupAdd.dataset.hostAddGroup });
          return;
        }
        const snipInlineAdd = e.target.closest('[data-snip-add-inline]');
        if (snipInlineAdd) {
          e.stopPropagation();
          openSnippetForm(null);
          return;
        }
        const snipGroupAdd = e.target.closest('[data-snip-add-group]');
        if (snipGroupAdd) {
          e.stopPropagation();
          openSnippetForm({ group: snipGroupAdd.dataset.snipAddGroup });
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
          saveCollapsedGroups(hostState.collapsedGroups);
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

  // ---- Dual-Pane SFTP Tab Management (Termius-Parity) ----
  function createPaneState(slot, mode, host = null) {
    const isRemote = mode === 'remote' && Boolean(host);
    const initialPath = isRemote ? '/' : getWorkspace() || '';
    return {
      slot,
      endpoint: isRemote ? hostEndpointKey(host) : 'local',
      mode: isRemote ? 'remote' : 'local',
      host: isRemote ? { ...host } : null,
      connId: null,
      via: null,
      connecting: false,
      connectError: null,
      needsAuth: false,
      showPassword: false,
      savePassword: true,
      path: initialPath,
      parent: null,
      entries: [],
      loading: false,
      error: null,
      history: initialPath ? [initialPath] : [],
      historyIdx: initialPath ? 0 : -1,
      editingPath: false,
      showHidden: true,
      filterOpen: false,
      filterQuery: '',
      sortCol: 'name',
      sortDir: 'ascending',
      selectedPaths: new Set(),
      lastClickedPath: null,
      inlinePrompt: null,
      sortAnnouncement: '',
    };
  }

  function hostEndpointKey(h) {
    if (!h) return 'local';
    return h.id || `adhoc:${h.username || ''}@${h.hostname}:${h.port || 22}`;
  }

  function bookmarkScope(pane) {
    if (!pane || pane.mode === 'local') return 'local';
    return hostEndpointKey(pane.host);
  }

  function loadBookmarks(pane) {
    try {
      const raw = localStorage.getItem(`sidekick_sftp_bm:${bookmarkScope(pane)}`);
      const arr = JSON.parse(raw || '[]');
      return Array.isArray(arr) ? arr.filter((p) => typeof p === 'string' && p.trim()) : [];
    } catch {
      return [];
    }
  }

  function toggleBookmark(pane, targetPath) {
    const clean = String(targetPath || '').trim();
    if (!clean) return false;
    const list = loadBookmarks(pane);
    const idx = list.indexOf(clean);
    const added = idx < 0;
    if (added) list.unshift(clean);
    else list.splice(idx, 1);
    try {
      localStorage.setItem(`sidekick_sftp_bm:${bookmarkScope(pane)}`, JSON.stringify(list.slice(0, 30)));
    } catch {}
    return added;
  }

  function availableSftpHosts(tab) {
    const sshHosts = hostState.hosts.filter((h) => !h.protocol || h.protocol === 'ssh');
    const seen = new Set(sshHosts.map(hostEndpointKey));
    const out = [...sshHosts];
    for (const slot of ['left', 'right']) {
      const ph = tab?.sftp?.panes?.[slot]?.host;
      if (ph && !seen.has(hostEndpointKey(ph))) {
        seen.add(hostEndpointKey(ph));
        out.push(ph);
      }
    }
    return out;
  }

  function syncTabSummary(tab) {
    const s = tab?.sftp;
    if (!s) return;
    const primary =
      s.panes.right.mode === 'remote'
        ? s.panes.right
        : s.panes.left.mode === 'remote'
          ? s.panes.left
          : null;
    if (primary) {
      s.host = primary.host;
      s.connId = primary.connId;
      s.remotePath = primary.path || '/';
    } else {
      s.connId = null;
    }
  }

  function loadSavedSplitPct() {
    try {
      const n = Number(localStorage.getItem('sidekick_sftp_split_pct'));
      if (Number.isFinite(n) && n >= 15 && n <= 85) return n;
    } catch {}
    return 50;
  }

  function saveSplitPct(pct) {
    try {
      localStorage.setItem('sidekick_sftp_split_pct', String(Math.round(pct * 10) / 10));
    } catch {}
  }

  function createSftpTabState(host) {
    const panes = {
      left: createPaneState('left', 'local', null),
      right: createPaneState('right', 'remote', host),
    };
    return {
      host,
      connId: null,
      remotePath: '/',
      panes,
      splitPct: loadSavedSplitPct(),
      activeSlot: 'right',
      transfers: [],
      transfer: null,
      queueOpen: false,
      seenDoneIds: new Set(),
      pollTimer: null,
      uploadTargetSlot: 'right',
    };
  }

  async function openSftpForHost(host) {
    if (!hostState.loaded && !hostState.loading) loadHosts().catch(() => {});
    const tab = openSftpTabInWorkbench(host, createSftpTabState(host));
    await refreshPane(tab, 'left');
    const rp = tab.sftp.panes.right;
    if (rp.mode === 'remote' && !rp.connId && !rp.connecting) {
      await connectPane(tab, 'right');
    }
  }

  async function connectPane(tab, slot, { password = '', passphrase = '', savePassword = false } = {}) {
    const pane = tab.sftp.panes[slot];
    if (!pane || pane.mode !== 'remote' || !pane.host) return;
    pane.connecting = true;
    pane.connectError = null;
    rerenderViewer();
    try {
      const res = await callTool('sidekick_sftp', {
        action: 'connect',
        hostId: pane.host.id || undefined,
        host: !pane.host.id ? pane.host : undefined,
        password: password || undefined,
        passphrase: passphrase || undefined,
      });
      pane.connId = res.connId;
      pane.via = res.via || null;
      pane.path = res.cwd || '/';
      pane.history = [pane.path];
      pane.historyIdx = 0;
      pane.needsAuth = false;
      pane.connecting = false;
      let savedPw = false;
      if (
        savePassword &&
        password &&
        pane.host?.id &&
        pane.host?.source !== 'ssh_config' &&
        hostState.keychainAvailable
      ) {
        try {
          const latestHost = hostState.hosts.find((h) => h.id === pane.host.id) || pane.host;
          const saveRes = await callTool('sidekick_ssh_hosts', {
            action: 'save',
            id: pane.host.id,
            ...hostPayload(latestHost),
            password,
          });
          if (saveRes?.hosts) hostState.hosts = saveRes.hosts;
          const refreshed = saveRes?.saved || { ...latestHost, hasPassword: true };
          pane.host = refreshed;
          if (tab.host?.id === refreshed.id) tab.host = refreshed;
          savedPw = true;
          rerenderSidebar();
        } catch (saveErr) {
          showToast(`Connected SFTP, but could not save password: ${saveErr.message}`, 'error');
        }
      }
      syncTabSummary(tab);
      await refreshPane(tab, slot, pane.path, { pushHistory: false });
      showToast(
        savedPw
          ? `Connected SFTP & saved password for ${pane.host.label}`
          : `Connected SFTP to ${pane.host.label}`,
      );
    } catch (err) {
      pane.connecting = false;
      pane.connectError = err.message;
      pane.needsAuth = true;
      syncTabSummary(tab);
      rerenderViewer();
    }
  }

  async function disconnectPane(pane) {
    if (!pane?.connId) return;
    const cid = pane.connId;
    pane.connId = null;
    callTool('sidekick_sftp', { action: 'disconnect', connId: cid }).catch(() => {});
  }

  async function disconnectSftpTab(tab) {
    const s = tab?.sftp;
    if (!s) return;
    clearTimeout(s.pollTimer);
    await Promise.all([disconnectPane(s.panes?.left), disconnectPane(s.panes?.right)]);
    syncTabSummary(tab);
  }

  async function switchPaneEndpoint(tab, slot, endpointVal) {
    const s = tab.sftp;
    const pane = s.panes[slot];
    if (!pane || pane.endpoint === endpointVal) return;
    await disconnectPane(pane);
    if (endpointVal === 'local') {
      s.panes[slot] = createPaneState(slot, 'local', null);
      syncTabSummary(tab);
      await refreshPane(tab, slot);
      return;
    }
    const host = availableSftpHosts(tab).find((h) => hostEndpointKey(h) === endpointVal);
    if (!host) return;
    s.panes[slot] = createPaneState(slot, 'remote', host);
    syncTabSummary(tab);
    await connectPane(tab, slot);
  }

  async function refreshPane(tab, slot, nextPath = null, { pushHistory = true } = {}) {
    const pane = tab.sftp.panes[slot];
    if (!pane) return;
    if (pane.mode === 'remote' && !pane.connId) return;
    const targetPath = nextPath ?? pane.path ?? (pane.mode === 'local' ? getWorkspace() || undefined : '/');
    const pathChanged = nextPath !== null && nextPath !== pane.path;
    pane.loading = true;
    pane.error = null;
    if (pathChanged) {
      pane.selectedPaths.clear();
      pane.lastClickedPath = null;
      pane.inlinePrompt = null;
      pane.editingPath = false;
    }
    rerenderViewer();
    try {
      const res =
        pane.mode === 'local'
          ? await callTool('sidekick_sftp', { action: 'list_local', path: targetPath })
          : await callTool('sidekick_sftp', { action: 'list_remote', connId: pane.connId, path: targetPath || '/' });
      pane.path = res.path;
      pane.parent = res.parent;
      pane.entries = res.entries || [];
      const existingSet = new Set(pane.entries.map((e) => e.path));
      for (const sel of [...pane.selectedPaths]) {
        if (!existingSet.has(sel)) pane.selectedPaths.delete(sel);
      }
      if (pushHistory && res.path) {
        if (pane.history[pane.historyIdx] !== res.path) {
          pane.history = pane.history.slice(0, pane.historyIdx + 1);
          pane.history.push(res.path);
          if (pane.history.length > 50) pane.history.shift();
          pane.historyIdx = pane.history.length - 1;
        }
      }
      syncTabSummary(tab);
    } catch (err) {
      pane.error = err.message;
    } finally {
      pane.loading = false;
      rerenderViewer();
    }
  }

  function visibleEntriesFor(pane) {
    const filtered = filterSftpEntries(pane.entries, {
      showHidden: pane.showHidden,
      filterQuery: pane.filterQuery,
    });
    return sortSftpEntries(filtered, pane.sortCol, pane.sortDir);
  }

  function selectedItemsFor(pane) {
    if (!pane.selectedPaths.size) return [];
    return pane.entries.filter((e) => pane.selectedPaths.has(e.path));
  }

  function otherSlotOf(slot) {
    return slot === 'left' ? 'right' : 'left';
  }

  function paneDisplayLabel(pane) {
    return pane.mode === 'local' ? 'Local' : pane.host?.label || pane.host?.hostname || 'Remote';
  }

  async function queueTransferBatch(
    tab,
    fromSlot,
    toSlot,
    items,
    { destDirOverride = null, skipConflictCheck = false, decisions = null } = {},
  ) {
    const s = tab.sftp;
    const srcPane = s.panes[fromSlot];
    const dstPane = s.panes[toSlot];
    if (!items?.length) return;
    if (srcPane.mode === 'remote' && !srcPane.connId) {
      showToast(`Connect ${paneDisplayLabel(srcPane)} first`);
      return;
    }
    if (dstPane.mode === 'remote' && !dstPane.connId) {
      showToast(`Connect ${paneDisplayLabel(dstPane)} first`);
      return;
    }
    if (srcPane.mode === 'remote' && dstPane.mode === 'remote' && srcPane.connId === dstPane.connId && !destDirOverride && srcPane.path === dstPane.path) {
      showToast('Source and destination folders are identical.');
      return;
    }

    const destDir = destDirOverride || dstPane.path;
    const destJoin = (name) => {
      if (dstPane.mode === 'local' && (/^[A-Za-z]:/.test(destDir) || destDir.includes('\\'))) {
        return `${destDir.replace(/\\+$/, '')}\\${name}`;
      }
      return joinPosix(destDir, name);
    };

    if (!skipConflictCheck) {
      try {
        const chk = await callTool('sidekick_sftp', {
          action: 'check_conflicts',
          side: dstPane.mode,
          connId: dstPane.connId || undefined,
          path: destDir,
          names: items.map((i) => i.name),
        });
        if (chk?.conflicts?.length > 0) {
          dstPane.inlinePrompt = {
            kind: 'conflict',
            conflicts: chk.conflicts,
            idx: 0,
            applyAll: chk.conflicts.length > 1,
            decisions: {},
            fromSlot,
            toSlot,
            items,
            destDir,
          };
          rerenderViewer();
          return;
        }
      } catch {
        // Proceed with transfer if conflict check is unavailable
      }
    }

    let started = 0;
    for (const item of items) {
      const policy = decisions?.[item.name] || 'overwrite';
      if (policy === 'skip') continue;
      const dstTarget = destJoin(item.name);
      let payload;
      if (srcPane.mode === 'local' && dstPane.mode === 'remote') {
        payload = {
          action: 'transfer',
          connId: dstPane.connId,
          direction: 'upload',
          localPath: item.path,
          remotePath: dstTarget,
          isDir: item.type === 'dir',
          conflictPolicy: policy,
        };
      } else if (srcPane.mode === 'remote' && dstPane.mode === 'local') {
        payload = {
          action: 'transfer',
          connId: srcPane.connId,
          direction: 'download',
          localPath: dstTarget,
          remotePath: item.path,
          isDir: item.type === 'dir',
          conflictPolicy: policy,
        };
      } else if (srcPane.mode === 'remote' && dstPane.mode === 'remote') {
        payload = {
          action: 'transfer',
          srcConnId: srcPane.connId,
          dstConnId: dstPane.connId,
          direction: 'remote_to_remote',
          srcPath: item.path,
          dstPath: dstTarget,
          isDir: item.type === 'dir',
          conflictPolicy: policy,
        };
      } else {
        payload = {
          action: 'transfer',
          direction: 'local_copy',
          srcPath: item.path,
          dstPath: dstTarget,
          isDir: item.type === 'dir',
          conflictPolicy: policy,
        };
      }
      try {
        const res = await callTool('sidekick_sftp', payload);
        s.transfer = res;
        started++;
      } catch (err) {
        showToast(`Transfer failed (${item.name}): ${err.message}`, 'error');
      }
    }
    if (started > 0) pollTransfers(tab);
    else rerenderViewer();
  }

  function pollTransfers(tab) {
    const s = tab.sftp;
    clearTimeout(s.pollTimer);
    const tick = async () => {
      try {
        const res = await callTool('sidekick_sftp', { action: 'progress' });
        const list = res.transfers || [];
        s.transfers = list;
        s.transfer = list.find((t) => t.status === 'running') || list.find((t) => t.status === 'queued') || list[0] || null;

        let refreshLeft = false;
        let refreshRight = false;
        for (const t of list) {
          if (t.status === 'done' && !s.seenDoneIds.has(t.transferId)) {
            s.seenDoneIds.add(t.transferId);
            if (t.direction === 'download' || t.direction === 'local_copy') {
              if (s.panes.left.mode === 'local') refreshLeft = true;
              if (s.panes.right.mode === 'local') refreshRight = true;
            }
            if (t.direction === 'upload' || t.direction === 'remote_to_remote') {
              const targetConn = t.direction === 'remote_to_remote' ? t.dstConnId : t.connId;
              if (s.panes.left.connId === targetConn) refreshLeft = true;
              if (s.panes.right.connId === targetConn) refreshRight = true;
            }
          }
        }
        if (refreshLeft) await refreshPane(tab, 'left', null, { pushHistory: false });
        if (refreshRight) await refreshPane(tab, 'right', null, { pushHistory: false });
        rerenderViewer();

        if (list.some((t) => t.status === 'running' || t.status === 'queued')) {
          s.pollTimer = setTimeout(tick, 250);
        }
      } catch {
        // Stop polling on transport error
      }
    };
    s.pollTimer = setTimeout(tick, 140);
  }

  async function uploadFinderFiles(tab, slot, fileList) {
    const s = tab.sftp;
    const pane = s.panes[slot];
    if (!pane || pane.mode !== 'remote' || !pane.connId || !fileList?.length) return;
    const CHUNK_SIZE = 256 * 1024;
    for (const file of fileList) {
      const safeName = file.name.replace(/[/\\]/g, '_');
      const remotePath = joinPosix(pane.path, safeName);
      const startedAt = Date.now();
      s.transfer = {
        transferId: `local_${startedAt}`,
        direction: 'upload',
        name: safeName,
        transferred: 0,
        total: file.size,
        percent: 0,
        speedBps: 0,
        etaSec: 0,
        status: 'running',
        error: null,
      };
      rerenderViewer();
      try {
        const buf = await file.arrayBuffer();
        if (buf.byteLength === 0) {
          await callTool('sidekick_sftp', {
            action: 'upload_chunk',
            connId: pane.connId,
            remotePath,
            base64: '',
            append: false,
          });
        } else {
          for (let offset = 0; offset < buf.byteLength; offset += CHUNK_SIZE) {
            const slice = buf.slice(offset, offset + CHUNK_SIZE);
            await callTool('sidekick_sftp', {
              action: 'upload_chunk',
              connId: pane.connId,
              remotePath,
              base64: arrayBufferToBase64(slice),
              append: offset > 0,
            });
            const sent = Math.min(buf.byteLength, offset + CHUNK_SIZE);
            const elapsed = Math.max(0.1, (Date.now() - startedAt) / 1000);
            s.transfer.transferred = sent;
            s.transfer.percent = Math.round((sent / buf.byteLength) * 100);
            s.transfer.speedBps = Math.round(sent / elapsed);
            s.transfer.etaSec =
              s.transfer.speedBps > 0 ? Math.ceil((buf.byteLength - sent) / s.transfer.speedBps) : 0;
            rerenderViewer();
          }
        }
        s.transfer.transferred = file.size;
        s.transfer.percent = 100;
        s.transfer.etaSec = 0;
        s.transfer.status = 'done';
        rerenderViewer();
      } catch (err) {
        s.transfer.status = 'error';
        s.transfer.error = err.message;
        rerenderViewer();
        showToast(`Upload failed: ${err.message}`, 'error');
        return;
      }
    }
    showToast(`Uploaded ${fileList.length} file(s)`, 'success');
    await refreshPane(tab, slot, null, { pushHistory: false });
  }

  function openTerminalInPaneDir(pane, dirPath) {
    const targetDir = dirPath || pane.path;
    if (pane.mode === 'local') {
      openLocalTerminal?.(targetDir);
    } else if (pane.host) {
      openSshTerminal?.(pane.host, { cwd: targetDir });
    }
  }

  function openPaneItem(tab, slot, item) {
    const pane = tab.sftp.panes[slot];
    if (!pane || !item) return;
    if (item.type === 'dir') {
      refreshPane(tab, slot, item.path);
      return;
    }
    if (pane.mode === 'remote') {
      const editLimit = fileLimits.get().sftpEditBytes;
      if (!SFTP_STREAMABLE_RE.test(item.name) && item.size > editLimit) {
        showToast(`File is larger than ${formatMb(editLimit)} MB; download it instead, or raise the limit in Settings → Files & Preview.`);
        return;
      }
      openRemoteFile?.({ connId: pane.connId, remotePath: item.path, hostLabel: pane.host?.label });
    } else {
      openLocalFile?.(item.path);
    }
  }

  function openChmodPrompt(pane, items) {
    if (!items?.length) return;
    const firstMode = items[0].mode != null ? items[0].mode : items[0].type === 'dir' ? 0o755 : 0o644;
    const bits = modeBitsToObject(firstMode);
    pane.inlinePrompt = {
      kind: 'chmod',
      items,
      bits,
      octal: objectToModeOctal(bits),
      recursive: false,
      hasDir: items.some((i) => i.type === 'dir'),
    };
    rerenderViewer();
  }

  function openCompressPrompt(pane, items) {
    if (!items?.length) return;
    const base = items.length === 1 ? items[0].name.replace(/\.[^.]+$/, '') || items[0].name : 'archive';
    pane.inlinePrompt = {
      kind: 'compress',
      items,
      value: `${base}.tar.gz`,
    };
    rerenderViewer();
  }

  async function extractArchiveItem(tab, slot, item) {
    const pane = tab.sftp.panes[slot];
    if (!pane || !item) return;
    try {
      await callTool('sidekick_sftp', {
        action: 'extract',
        side: pane.mode,
        connId: pane.connId || undefined,
        path: item.path,
        destDir: pane.path,
      });
      showToast(`Extracted ${item.name}`, 'success');
      await refreshPane(tab, slot, null, { pushHistory: false });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function duplicatePaneItem(tab, slot, item) {
    const pane = tab.sftp.panes[slot];
    if (!pane || !item) return;
    try {
      const res = await callTool('sidekick_sftp', {
        action: 'copy',
        side: pane.mode,
        connId: pane.connId || undefined,
        srcPath: item.path,
        dstPath: item.path,
      });
      showToast(`Duplicated as ${res.path.split(/[/\\]/).pop()}`, 'success');
      await refreshPane(tab, slot, null, { pushHistory: false });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function buildSftpContextMenu(tab, slot, rowItem) {
    const s = tab.sftp;
    const pane = s.panes[slot];
    const otherSlot = otherSlotOf(slot);
    const otherPane = s.panes[otherSlot];
    const otherLabel = paneDisplayLabel(otherPane);

    if (rowItem && !pane.selectedPaths.has(rowItem.path)) {
      pane.selectedPaths.clear();
      pane.selectedPaths.add(rowItem.path);
      pane.lastClickedPath = rowItem.path;
      rerenderViewer();
    }
    const batch = rowItem ? selectedItemsFor(pane) : [];
    const targets = batch.length ? batch : rowItem ? [rowItem] : [];
    const single = targets.length === 1 ? targets[0] : null;
    const items = [];

    if (targets.length > 0) {
      items.push({
        label:
          targets.length > 1
            ? `Transfer ${targets.length} Items to ${otherLabel}`
            : `Transfer to ${otherLabel}`,
        onClick: () => queueTransferBatch(tab, slot, otherSlot, targets),
      });
      if (single && single.type !== 'dir') {
        items.push({
          label: pane.mode === 'remote' ? 'Edit / Preview File' : 'Open File',
          onClick: () => openPaneItem(tab, slot, single),
        });
      }
      if (single && pane.mode === 'local' && revealLocalPath) {
        items.push({
          label: 'Reveal in File Manager',
          onClick: () => revealLocalPath(single.path),
        });
      }
    }

    const termDir = single && single.type === 'dir' ? single.path : pane.path;
    items.push({
      label: 'Open in Terminal Here',
      onClick: () => openTerminalInPaneDir(pane, termDir),
    });

    items.push({ sep: true });
    items.push({
      label: 'New Folder…',
      onClick: () => {
        pane.inlinePrompt = { kind: 'mkdir', value: '' };
        rerenderViewer();
      },
    });

    if (single) {
      items.push(
        { label: 'Duplicate', onClick: () => duplicatePaneItem(tab, slot, single) },
        {
          label: 'Rename…',
          hint: 'F2',
          onClick: () => {
            pane.inlinePrompt = { kind: 'rename', item: single, value: single.name };
            rerenderViewer();
          },
        },
      );
    }

    if (targets.length > 0) {
      items.push(
        {
          label: targets.length > 1 ? `Permissions (${targets.length} items)…` : 'Permissions (Chmod)…',
          onClick: () => openChmodPrompt(pane, targets),
        },
        {
          label: targets.length > 1 ? `Compress ${targets.length} Items…` : 'Compress to Archive…',
          onClick: () => openCompressPrompt(pane, targets),
        },
      );
      if (single && single.type !== 'dir' && SFTP_ARCHIVE_RE.test(single.name)) {
        items.push({
          label: 'Extract Archive Here',
          onClick: () => extractArchiveItem(tab, slot, single),
        });
      }
      items.push({ sep: true });
      if (single) {
        items.push(
          {
            label: 'Copy Path',
            onClick: async () => {
              await copyTextReliable(single.path);
              showToast('Copied path');
            },
          },
          {
            label: 'Copy Name',
            onClick: async () => {
              await copyTextReliable(single.name);
              showToast('Copied name');
            },
          },
          {
            label: 'Properties',
            onClick: () => {
              pane.inlinePrompt = { kind: 'properties', item: single };
              rerenderViewer();
            },
          },
        );
      }
      items.push(
        { sep: true },
        {
          label: targets.length > 1 ? `Delete ${targets.length} Items…` : 'Delete…',
          danger: true,
          onClick: () => {
            pane.inlinePrompt = { kind: 'delete', items: targets };
            rerenderViewer();
          },
        },
      );
    } else {
      items.push(
        {
          label: pane.showHidden ? 'Hide Hidden Files (.*)' : 'Show Hidden Files (.*)',
          onClick: () => {
            pane.showHidden = !pane.showHidden;
            rerenderViewer();
          },
        },
        {
          label: 'Refresh Directory',
          onClick: () => refreshPane(tab, slot, null, { pushHistory: false }),
        },
      );
    }
    return items;
  }

  function renderInlineBarHtml(tab, slot) {
    const pane = tab.sftp.panes[slot];
    const prompt = pane.inlinePrompt;
    if (!prompt) {
      const selected = selectedItemsFor(pane);
      if (selected.length === 0) return '';
      const otherLabel = paneDisplayLabel(tab.sftp.panes[otherSlotOf(slot)]);
      return `
        <div class="sftp-inline-bar">
          <span style="font-weight:600">${selected.length} selected</span>
          <button type="button" class="btn-sm primary" data-sftp-batch-xfer="${slot}">Transfer → ${esc(otherLabel)}</button>
          <button type="button" class="btn-sm secondary" data-sftp-batch-chmod="${slot}" title="Permissions">${HOST_ICONS.permissions} Chmod</button>
          <button type="button" class="btn-sm secondary" data-sftp-batch-compress="${slot}" title="Compress">${HOST_ICONS.archive} Archive</button>
          <button type="button" class="btn-sm danger" data-sftp-batch-del="${slot}">Delete</button>
          <button type="button" class="btn-sm secondary" data-sftp-sel-clear="${slot}" style="margin-left:auto">Clear</button>
        </div>`;
    }

    if (prompt.kind === 'delete') {
      const items = prompt.items || (prompt.item ? [prompt.item] : []);
      const label = items.length === 1 ? `"${items[0].name}"` : `${items.length} selected items`;
      return `
        <div class="sftp-inline-bar">
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Delete ${esc(label)}?</span>
          <button type="button" class="btn-sm danger" data-sftp-prompt-ok="${slot}">Delete</button>
          <button type="button" class="btn-sm secondary" data-sftp-prompt-cancel="${slot}">Cancel</button>
        </div>`;
    }

    if (prompt.kind === 'conflict') {
      const curName = prompt.conflicts[prompt.idx] || prompt.conflicts[0];
      const rem = prompt.conflicts.length - prompt.idx - 1;
      return `
        <div class="sftp-inline-bar">
          <span style="flex:1;min-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
            Conflict: <strong>${esc(curName)}</strong> already exists${rem > 0 ? ` (+${rem} more)` : ''}
          </span>
          ${
            prompt.conflicts.length > 1
              ? `<label class="sftp-inline-check"><input type="checkbox" data-sftp-conflict-all="${slot}" ${prompt.applyAll ? 'checked' : ''} /> Apply to all</label>`
              : ''
          }
          <button type="button" class="btn-sm primary" data-sftp-conflict-act="overwrite" data-sftp-slot="${slot}">Overwrite</button>
          <button type="button" class="btn-sm secondary" data-sftp-conflict-act="rename" data-sftp-slot="${slot}">Keep Both</button>
          <button type="button" class="btn-sm secondary" data-sftp-conflict-act="skip" data-sftp-slot="${slot}">Skip</button>
          <button type="button" class="btn-sm secondary" data-sftp-prompt-cancel="${slot}">Cancel</button>
        </div>`;
    }

    if (prompt.kind === 'chmod') {
      const b = prompt.bits;
      const label = prompt.items.length === 1 ? prompt.items[0].name : `${prompt.items.length} items`;
      const chk = (k, txt) =>
        `<label><input type="checkbox" data-sftp-chmod-bit="${k}" data-sftp-slot="${slot}" ${b[k] ? 'checked' : ''} />${txt}</label>`;
      return `
        <div class="sftp-inline-bar">
          <span style="font-weight:600;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(label)}">${esc(label)}</span>
          <span class="sftp-chmod-group">Owner ${chk('ur', 'r')}${chk('uw', 'w')}${chk('ux', 'x')}</span>
          <span class="sftp-chmod-group">Group ${chk('gr', 'r')}${chk('gw', 'w')}${chk('gx', 'x')}</span>
          <span class="sftp-chmod-group">Other ${chk('or', 'r')}${chk('ow', 'w')}${chk('ox', 'x')}</span>
          <span class="sftp-chmod-group">Spec ${chk('suid', 'suid')}${chk('sgid', 'sgid')}${chk('sticky', 't')}</span>
          <div class="input-wrap" style="flex:0 0 68px;min-width:68px">
            <input id="sftpPromptInput" type="text" data-sftp-chmod-octal="${slot}" value="${esc(prompt.octal)}" maxlength="4" aria-label="Octal mode" />
          </div>
          ${
            prompt.hasDir
              ? `<label class="sftp-inline-check"><input type="checkbox" data-sftp-chmod-rec="${slot}" ${prompt.recursive ? 'checked' : ''} /> Recursive</label>`
              : ''
          }
          <button type="button" class="btn-sm primary" data-sftp-prompt-ok="${slot}">Apply</button>
          <button type="button" class="btn-sm secondary" data-sftp-prompt-cancel="${slot}">Cancel</button>
        </div>`;
    }

    if (prompt.kind === 'properties') {
      const it = prompt.item;
      const modeStr =
        it.mode != null ? `${it.mode.toString(8).padStart(3, '0')} (${modeToSymbolic(it.mode)})` : '—';
      const dateStr = it.mtime ? new Date(it.mtime).toLocaleString() : '—';
      return `
        <div class="sftp-inline-bar">
          <span style="flex:1;min-width:0;font-family:var(--sk-font-mono);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(it.path)}">
            <strong>${esc(it.name)}</strong> · ${esc(it.type.toUpperCase())}${it.linkTarget ? ` → ${esc(it.linkTarget)}` : ''} · ${Number(it.size || 0).toLocaleString()} B · Mode ${esc(modeStr)} · ${esc(dateStr)}
          </span>
          <button type="button" class="btn-sm secondary" data-sftp-prop-copy="${slot}">Copy Path</button>
          <button type="button" class="btn-sm secondary" data-sftp-prompt-cancel="${slot}">Close</button>
        </div>`;
    }

    const placeholder =
      prompt.kind === 'mkdir'
        ? 'New folder name'
        : prompt.kind === 'compress'
          ? 'Archive name (.tar.gz, .tgz, .tar, .zip)'
          : 'New name';
    const btnLabel = prompt.kind === 'mkdir' ? 'Create' : prompt.kind === 'compress' ? 'Compress' : 'Rename';
    return `
      <div class="sftp-inline-bar">
        <div class="input-wrap">
          <input id="sftpPromptInput" type="text" placeholder="${placeholder}" value="${esc(prompt.value || '')}" autocomplete="off" spellcheck="false" aria-label="${placeholder}" />
        </div>
        <button type="button" class="btn-sm primary" data-sftp-prompt-ok="${slot}">${btnLabel}</button>
        <button type="button" class="btn-sm secondary" data-sftp-prompt-cancel="${slot}">Cancel</button>
      </div>`;
  }

  function renderPaneRowsHtml(tab, slot, visible) {
    const pane = tab.sftp.panes[slot];
    const otherPane = tab.sftp.panes[otherSlotOf(slot)];
    const xferTitle = `Transfer to ${paneDisplayLabel(otherPane)}`;
    const xferIcon =
      pane.mode === 'local' && otherPane.mode === 'remote'
        ? HOST_ICONS.upload
        : pane.mode === 'remote' && otherPane.mode === 'local'
          ? HOST_ICONS.download
          : HOST_ICONS.transferSwap;

    return visible
      .map((ent) => {
        const ext = ent.name.includes('.') ? `.${ent.name.split('.').pop().toLowerCase()}` : '';
        const icon = ent.type === 'dir' ? ICONS.folderClosed : fileIconSvg(ent.name, ext);
        const checked = pane.selectedPaths.has(ent.path);
        return `
          <tr class="sftp-row${checked ? ' is-selected' : ''}" draggable="true" data-sftp-slot="${slot}" data-sftp-path="${esc(ent.path)}" data-is-dir="${ent.type === 'dir' ? '1' : '0'}" data-sort-name="${esc(ent.name)}" data-sort-size="${Number(ent.size) || 0}" data-sort-mtime="${Number(ent.mtime) || 0}" title="${esc(ent.path)}">
            <td class="sftp-col-check">
              <input type="checkbox" data-sftp-row-check="${slot}" data-sftp-path="${esc(ent.path)}" ${checked ? 'checked' : ''} aria-label="Select ${esc(ent.name)}" />
            </td>
            <td>
              <button type="button" class="sftp-col-name" data-sftp-open-slot="${slot}" data-sftp-path="${esc(ent.path)}">
                <span class="tree-icon">${icon}</span>
                <span class="tree-name">${esc(ent.name)}</span>
                ${ent.linkTarget ? `<span class="sftp-link-badge">→ ${esc(ent.linkTarget)}</span>` : ''}
              </button>
            </td>
            <td class="sftp-col-size">${ent.type === 'dir' ? 'DIR' : esc(formatBytes(ent.size))}</td>
            <td class="sftp-col-date">${esc(formatShortDate(ent.mtime))}</td>
            <td>
              <span class="sftp-row-acts">
                <button type="button" class="row-action-btn" data-sftp-xfer-slot="${slot}" data-sftp-path="${esc(ent.path)}" title="${esc(xferTitle)}" aria-label="${esc(xferTitle)} ${esc(ent.name)}">${xferIcon}</button>
                ${
                  ent.type !== 'dir'
                    ? `<button type="button" class="row-action-btn" data-sftp-editfile-slot="${slot}" data-sftp-path="${esc(ent.path)}" title="${pane.mode === 'remote' ? 'Edit / Preview' : 'Open File'}" aria-label="Open ${esc(ent.name)}">${HOST_ICONS.editFile}</button>`
                    : ''
                }
                <button type="button" class="row-action-btn" data-sftp-more-slot="${slot}" data-sftp-path="${esc(ent.path)}" title="More Actions" aria-label="Actions for ${esc(ent.name)}">${HOST_ICONS.more}</button>
              </span>
            </td>
          </tr>`;
      })
      .join('');
  }

  function renderSftpPaneHtml(tab, slot) {
    const pane = tab.sftp.panes[slot];
    const isRemote = pane.mode === 'remote';
    const sshHosts = availableSftpHosts(tab);
    const bookmarks = loadBookmarks(pane);
    const isBookmarked = bookmarks.includes(pane.path);
    const canBack = pane.historyIdx > 0;
    const canFwd = pane.historyIdx >= 0 && pane.historyIdx < pane.history.length - 1;
    const visible = visibleEntriesFor(pane);
    const allVisibleSelected = visible.length > 0 && visible.every((e) => pane.selectedPaths.has(e.path));

    const endpointOptionsHtml = [
      `<option value="local" ${pane.endpoint === 'local' ? 'selected' : ''}>Local Filesystem</option>`,
      ...sshHosts.map((h) => {
        const key = hostEndpointKey(h);
        const lbl = `Remote: ${h.label || h.hostname} (${h.hostname})`;
        return `<option value="${esc(key)}" ${pane.endpoint === key ? 'selected' : ''}>${esc(lbl)}</option>`;
      }),
    ].join('');

    const crumbs = splitBreadcrumbSegments(pane.path);
    const sepChar = pane.mode === 'local' && pane.path?.includes('\\') ? '\\' : '/';
    const editableVal =
      pane.path && pane.path !== '/' && !pane.path.endsWith('/') && !pane.path.endsWith('\\')
        ? `${pane.path}${sepChar}`
        : pane.path || '/';
    const pathControlHtml = pane.editingPath
      ? `<div class="input-wrap">
           <input type="text" data-sftp-path-input="${slot}" value="${esc(editableVal)}" autocomplete="off" spellcheck="false" aria-label="${isRemote ? 'Remote path' : 'Local path'}" />
         </div>`
      : `<div class="sftp-crumbs" data-sftp-edit-path="${slot}" title="Click folder to jump, or click empty space to edit path">
           ${crumbs
             .map((c, i) => {
               const isPosixRoot = i === 0 && c.label === '/';
               if (isPosixRoot && crumbs.length > 1) {
                 return `<button type="button" class="sftp-crumb-btn" data-sftp-crumb-slot="${slot}" data-sftp-crumb-path="/" title="Root (/)" aria-label="Root directory">${HOST_ICONS.forward}</button>`;
               }
               const iconHtml = isPosixRoot ? `<span class="tree-icon">${ICONS.folderClosed}</span>` : `<span class="tree-icon">${ICONS.folderClosed}</span>`;
               return `${i > 0 && !(i === 1 && crumbs[0].label === '/') ? `<span class="sftp-crumb-sep">${HOST_ICONS.forward}</span>` : ''}<button type="button" class="sftp-crumb-btn" data-sftp-crumb-slot="${slot}" data-sftp-crumb-path="${esc(c.path)}">${iconHtml}<span>${esc(c.label)}</span></button>`;
             })
             .join('')}
         </div>`;

    const filterBarHtml = pane.filterOpen
      ? `<div class="sftp-inline-bar">
           <div class="input-wrap">
             <input type="text" data-sftp-filter-input="${slot}" placeholder="Filter current folder by name…" value="${esc(pane.filterQuery)}" autocomplete="off" spellcheck="false" aria-label="Filter files" />
           </div>
           ${pane.filterQuery ? `<button type="button" class="btn-sm secondary" data-sftp-filter-clear="${slot}">Clear</button>` : ''}
         </div>`
      : '';

    let contentHtml = '';
    if (pane.connecting) {
      contentHtml = `<div class="sidebar-empty">Connecting SFTP to ${esc(pane.host?.label || '')} (${esc(pane.host?.hostname || '')}:${pane.host?.port || 22})…</div>`;
    } else if (isRemote && !pane.connId && pane.needsAuth) {
      const target = `${pane.host?.username ? `${pane.host.username}@` : ''}${pane.host?.hostname || ''}:${pane.host?.port || 22}`;
      const canSavePw = Boolean(pane.host?.id && pane.host?.source !== 'ssh_config' && hostState.keychainAvailable);
      contentHtml = `
        <form class="sftp-auth-box hosts-form db-conn-form" data-sftp-auth-form="${slot}" novalidate>
          <div class="sftp-auth-title">Authenticate SFTP: ${esc(pane.host?.label || '')}</div>
          <div class="sftp-auth-sub sk-sensitive">${esc(target)}</div>
          ${pane.connectError ? `<div class="hosts-error" role="alert">${esc(pane.connectError)}</div>` : ''}
          <div class="hosts-field">
            <label for="sftpAuthPw_${slot}">Password (or key passphrase)</label>
            <div class="db-password-wrap">
              <input id="sftpAuthPw_${slot}" type="${pane.showPassword ? 'text' : 'password'}" placeholder="Enter password or passphrase" autocomplete="current-password" />
              <button type="button" class="db-password-toggle" data-sftp-pw-toggle="${slot}" title="${pane.showPassword ? 'Hide password' : 'Show password'}" aria-label="${pane.showPassword ? 'Hide password' : 'Show password'}" aria-pressed="${pane.showPassword ? 'true' : 'false'}">${pane.showPassword ? HOST_ICONS.eyeClosed : HOST_ICONS.eye}</button>
            </div>
          </div>
          ${canSavePw
            ? `<div class="db-check-row">
                 <input id="sftpSavePw_${slot}" type="checkbox" class="db-checkbox" ${pane.savePassword !== false ? 'checked' : ''} />
                 <label for="sftpSavePw_${slot}">Save password to OS Credential Store</label>
               </div>`
            : ''}
          <div class="hosts-form-actions">
            <button type="submit" class="btn-sm primary">Connect SFTP</button>
          </div>
        </form>`;
    } else if (pane.loading) {
      contentHtml = `<div class="sidebar-empty">Loading ${isRemote ? 'remote' : 'local'} directory…</div>`;
    } else if (pane.error) {
      contentHtml = `<div class="sidebar-empty" style="color:var(--sk-git-deleted)">Error: ${esc(pane.error)}</div>`;
    } else if (isRemote && !pane.connId) {
      contentHtml = '<div class="sidebar-empty">Not connected to remote server.</div>';
    } else {
      const sortAttr = (col) => (pane.sortCol === col ? ` aria-sort="${pane.sortDir}"` : '');
      const sortIcon = `<span class="sftp-sort-ind" aria-hidden="true">${HOST_ICONS.sortUp}${HOST_ICONS.sortDown}</span>`;
      const parentRowHtml = pane.parent
        ? `<tr class="sftp-row sftp-parent-row" data-sftp-parent-slot="${slot}" title="Parent Directory (${esc(pane.parent)})">
             <td class="sftp-col-check"></td>
             <td>
               <button type="button" class="sftp-col-name" data-sftp-up="${slot}">
                 <span class="tree-icon">${ICONS.folderClosed}</span>
                 <span class="tree-name">..</span>
               </button>
             </td>
             <td class="sftp-col-size">--</td>
             <td class="sftp-col-date"></td>
             <td></td>
           </tr>`
        : '';
      const tbodyHtml =
        visible.length === 0
          ? `${parentRowHtml}<tr><td colspan="5"><div class="sidebar-empty">${pane.entries.length > 0 ? 'No matching files in filter.' : 'Directory is empty. Drop files here to transfer.'}</div></td></tr>`
          : `${parentRowHtml}${renderPaneRowsHtml(tab, slot, visible)}`;
      contentHtml = `
        <div role="status" class="sftp-sr-status" data-sftp-sr="${slot}">${esc(pane.sortAnnouncement)}</div>
        <table class="sftp-table">
          <caption>${esc(paneDisplayLabel(pane))} files at ${esc(pane.path || '/')}</caption>
          <thead>
            <tr>
              <th scope="col" class="sftp-col-check">
                <input type="checkbox" data-sftp-all-check="${slot}" ${allVisibleSelected ? 'checked' : ''} aria-label="Select all files in ${esc(paneDisplayLabel(pane))}" />
              </th>
              <th scope="col"${sortAttr('name')}>
                <button type="button" data-sftp-sort-slot="${slot}" data-sftp-sort-col="name">Name ${sortIcon}</button>
              </th>
              <th scope="col" class="sftp-th-size is-num"${sortAttr('size')}>
                <button type="button" data-sftp-sort-slot="${slot}" data-sftp-sort-col="size">${sortIcon} Size</button>
              </th>
              <th scope="col" class="sftp-th-date is-num"${sortAttr('mtime')}>
                <button type="button" data-sftp-sort-slot="${slot}" data-sftp-sort-col="mtime">${sortIcon} Modified</button>
              </th>
              <th scope="col" class="sftp-th-acts">Actions</th>
            </tr>
          </thead>
          <tbody data-sftp-tbody="${slot}">${tbodyHtml}</tbody>
        </table>`;
    }

    return `
      <div class="sftp-pane${isRemote ? ' is-remote' : ''}" data-sftp-drop="${slot}" data-sftp-pane="${slot}" tabindex="-1">
        <div class="sftp-pane-header">
          <select class="sftp-endpoint-select" data-sftp-endpoint="${slot}" aria-label="${slot === 'left' ? 'Left' : 'Right'} SFTP endpoint">
            ${endpointOptionsHtml}
          </select>
          ${pane.via ? `<span class="status-muted" style="font-size:11px;white-space:nowrap">via ${esc(pane.via)}</span>` : ''}
          <div class="sidebar-actions">
            ${
              slot === 'left'
                ? `<button type="button" class="icon-btn" data-sftp-swap-panes="1" title="Swap Left & Right Panes" aria-label="Swap Panes">${HOST_ICONS.transferSwap}</button>`
                : ''
            }
            ${
              isRemote
                ? `<button type="button" class="icon-btn" data-sftp-finder-upload="${slot}" title="Upload Local File…" aria-label="Upload File">${HOST_ICONS.upload}</button>`
                : ''
            }
            <button type="button" class="icon-btn${pane.filterOpen || pane.filterQuery ? ' is-active' : ''}" data-sftp-filter-toggle="${slot}" title="Filter Files" aria-label="Filter Files">${HOST_ICONS.filter}</button>
            <button type="button" class="icon-btn${!pane.showHidden ? ' is-active' : ''}" data-sftp-hidden-toggle="${slot}" title="${pane.showHidden ? 'Hide Dotfiles (.*)' : 'Show Dotfiles (.*)'}" aria-label="Toggle Hidden Files">${pane.showHidden ? HOST_ICONS.eye : HOST_ICONS.eyeClosed}</button>
            <button type="button" class="icon-btn" data-sftp-open-term="${slot}" title="Open in Terminal Here" aria-label="Open in Terminal Here">${HOST_ICONS.terminal}</button>
            <button type="button" class="icon-btn" data-sftp-mkdir="${slot}" title="New Folder" aria-label="New Folder">${ICONS.folderAdd}</button>
            <button type="button" class="icon-btn" data-sftp-refresh="${slot}" title="Refresh Directory" aria-label="Refresh Directory">${ICONS.refresh}</button>
          </div>
        </div>
        <div class="sftp-path-bar">
          <button type="button" class="icon-btn" data-sftp-back="${slot}" title="Back" aria-label="Back" ${canBack ? '' : 'disabled'}>${HOST_ICONS.back}</button>
          <button type="button" class="icon-btn" data-sftp-fwd="${slot}" title="Forward" aria-label="Forward" ${canFwd ? '' : 'disabled'}>${HOST_ICONS.forward}</button>
          ${pathControlHtml}
          <button type="button" class="icon-btn${isBookmarked ? ' is-active' : ''}" data-sftp-bookmarks="${slot}" title="Bookmarks" aria-label="Bookmarks">${isBookmarked ? HOST_ICONS.pinned : HOST_ICONS.star}</button>
        </div>
        ${filterBarHtml}
        ${renderInlineBarHtml(tab, slot)}
        <div class="sftp-list-body scroller">${contentHtml}</div>
      </div>`;
  }

  function formatTransferStatusLine(t) {
    const dirVerb =
      t.direction === 'upload'
        ? 'Uploading'
        : t.direction === 'download'
          ? 'Downloading'
          : t.direction === 'remote_to_remote'
            ? 'Relaying'
            : 'Copying';
    const doneVerb =
      t.direction === 'upload'
        ? 'Uploaded'
        : t.direction === 'download'
          ? 'Downloaded'
          : t.direction === 'remote_to_remote'
            ? 'Relayed'
            : 'Copied';
    if (t.status === 'done') return `${doneVerb} ${t.name}${t.total ? ` (${formatBytes(t.total)})` : ''}`;
    if (t.status === 'error') return `Failed ${t.name}: ${t.error || 'Error'}`;
    if (t.status === 'cancelled') return `Cancelled ${t.name}`;
    if (t.status === 'queued') return `Queued: ${t.name}`;
    if (t.status === 'paused') {
      return `Paused ${t.name}${t.total ? ` (${formatBytes(t.transferred)} / ${formatBytes(t.total)})` : ''} ${t.percent || 0}%`;
    }
    const speed = formatSpeed(t.speedBps);
    const eta = formatEta(t.etaSec);
    const telemetry = [speed, eta].filter(Boolean).join(' · ');
    return `${dirVerb} ${t.name}${t.total ? ` (${formatBytes(t.transferred)} / ${formatBytes(t.total)})` : ''} ${t.percent || 0}%${telemetry ? ` · ${telemetry}` : ''}`;
  }

  function renderTransferFooterHtml(tab) {
    const s = tab.sftp;
    const list = s.transfers.length ? s.transfers : s.transfer ? [s.transfer] : [];
    const active = s.transfer || list[0] || null;

    const queueDrawerHtml =
      s.queueOpen && list.length > 0
        ? `
        <div class="sftp-queue-drawer scroller">
          <div class="sftp-queue-head">
            <span>Transfer Queue & History <span class="sk-count">${list.length}</span></span>
            <button type="button" class="btn-sm secondary" data-sftp-clear-xfers="1">${HOST_ICONS.clearAll} Clear Finished</button>
          </div>
          ${list
            .map((item) => {
              const speed = item.status === 'running' ? formatSpeed(item.speedBps) : '';
              const eta = item.status === 'running' ? formatEta(item.etaSec) : '';
              return `
                <div class="sftp-queue-row">
                  <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(formatTransferStatusLine(item))}</span>
                  ${speed || eta ? `<span class="sftp-queue-meta">${esc([speed, eta].filter(Boolean).join(' · '))}</span>` : ''}
                  ${
                    item.status === 'running' || item.status === 'queued'
                      ? `<button type="button" class="btn-sm secondary" data-sftp-pause="${esc(item.transferId)}">Pause</button>`
                      : ''
                  }
                  ${
                    item.status === 'paused'
                      ? `<button type="button" class="btn-sm primary" data-sftp-resume="${esc(item.transferId)}">Resume</button>`
                      : ''
                  }
                  ${
                    ['running', 'queued', 'paused'].includes(item.status)
                      ? `<button type="button" class="btn-sm secondary" data-sftp-cancel="${esc(item.transferId)}">Cancel</button>`
                      : ''
                  }
                  ${
                    ['error', 'cancelled'].includes(item.status) && !String(item.transferId).startsWith('local_')
                      ? `<button type="button" class="btn-sm secondary" data-sftp-retry="${esc(item.transferId)}">${HOST_ICONS.retry} Retry</button>`
                      : ''
                  }
                </div>`;
            })
            .join('')}
        </div>`
        : '';

    if (!active) {
      return `
        ${queueDrawerHtml}
        <div class="sftp-transfer-bar">
          <span class="sftp-transfer-label status-muted">Drag files between panes (Local ↔ Remote or Remote ↔ Remote), right-click for actions, or drop OS files onto Remote.</span>
        </div>`;
    }

    const fillCls =
      active.status === 'done'
        ? 'done'
        : active.status === 'error' || active.status === 'cancelled'
          ? 'error'
          : '';
    const activeCount = list.filter((x) => ['running', 'queued', 'paused'].includes(x.status)).length;

    return `
      ${queueDrawerHtml}
      <div class="sftp-transfer-bar">
        <span class="sftp-transfer-label">${esc(formatTransferStatusLine(active))}</span>
        <div class="sftp-progress-track" role="progressbar" aria-valuenow="${active.percent || 0}" aria-valuemin="0" aria-valuemax="100">
          <div class="sftp-progress-fill ${fillCls}" style="width:${active.percent || 0}%"></div>
        </div>
        ${
          active.status === 'running' && !String(active.transferId).startsWith('local_')
            ? `<button type="button" class="btn-sm secondary" data-sftp-pause="${esc(active.transferId)}">Pause</button>`
            : ''
        }
        ${
          active.status === 'paused'
            ? `<button type="button" class="btn-sm primary" data-sftp-resume="${esc(active.transferId)}">Resume</button>`
            : ''
        }
        ${
          ['running', 'queued', 'paused'].includes(active.status) && !String(active.transferId).startsWith('local_')
            ? `<button type="button" class="btn-sm secondary" data-sftp-cancel="${esc(active.transferId)}">Cancel</button>`
            : ''
        }
        ${
          ['error', 'cancelled'].includes(active.status) && !String(active.transferId).startsWith('local_')
            ? `<button type="button" class="btn-sm secondary" data-sftp-retry="${esc(active.transferId)}">${HOST_ICONS.retry} Retry</button>`
            : ''
        }
        ${
          list.length > 0
            ? `<button type="button" class="btn-sm secondary" data-sftp-queue-toggle="1">${HOST_ICONS.queue} Queue (${activeCount || list.length})</button>`
            : ''
        }
      </div>`;
  }

  function sortPaneDomInPlace(paneEl, pane, nextCol, buttonEl) {
    const nextDir = pane.sortCol === nextCol && pane.sortDir === 'ascending' ? 'descending' : 'ascending';
    pane.sortCol = nextCol;
    pane.sortDir = nextDir;

    const thead = paneEl.querySelector('thead');
    const tbody = paneEl.querySelector('tbody');
    if (!thead || !tbody) return;

    thead.querySelectorAll('th[scope="col"]').forEach((th) => th.removeAttribute('aria-sort'));
    buttonEl.closest('th')?.setAttribute('aria-sort', nextDir);

    const rows = [...tbody.querySelectorAll('tr.sftp-row:not(.sftp-parent-row)')];
    const factor = nextDir === 'descending' ? -1 : 1;
    rows.sort((ra, rb) => {
      const aDir = ra.dataset.isDir === '1' ? 0 : 1;
      const bDir = rb.dataset.isDir === '1' ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      let cmp = 0;
      if (nextCol === 'size') cmp = Number(ra.dataset.sortSize || 0) - Number(rb.dataset.sortSize || 0);
      else if (nextCol === 'mtime') cmp = Number(ra.dataset.sortMtime || 0) - Number(rb.dataset.sortMtime || 0);
      if (cmp === 0) cmp = sftpCollator.compare(ra.dataset.sortName || '', rb.dataset.sortName || '');
      return cmp * factor;
    });
    for (const row of rows) {
      if (typeof tbody.moveBefore === 'function') tbody.moveBefore(row, null);
      else tbody.appendChild(row);
    }
    const label = nextCol === 'mtime' ? 'Modified' : nextCol === 'size' ? 'Size' : 'Name';
    pane.sortAnnouncement = `Sorted by ${label}, ${nextDir}, ${rows.length} items`;
    const sr = paneEl.querySelector('[data-sftp-sr]');
    if (sr) sr.textContent = pane.sortAnnouncement;
    buttonEl.focus();
  }

  function renderSftpTabBody(tab, body) {
    const s = tab.sftp;
    body.classList.add('sftp-mode');

    const prevActive = document.activeElement;
    const prevFilterSlot = prevActive?.dataset?.sftpFilterInput || null;
    const prevCursor = prevFilterSlot ? prevActive.selectionStart : null;

    const splitPct = Number.isFinite(s.splitPct) ? s.splitPct : 50;
    body.innerHTML = `
      <input type="file" id="sftpFinderInput" multiple hidden />
      <div class="sftp-panes" style="--sftp-split:${splitPct}%">
        ${renderSftpPaneHtml(tab, 'left')}
        <div class="sftp-sash" data-sftp-sash="1" role="separator" aria-label="Resize SFTP panes" aria-valuenow="${Math.round(splitPct)}" aria-valuemin="15" aria-valuemax="85" tabindex="0" title="Drag to resize panels (double-click to reset 50/50)"></div>
        ${renderSftpPaneHtml(tab, 'right')}
      </div>
      ${renderTransferFooterHtml(tab)}
    `;

    // Wire resizable sash between Left & Right SFTP panes
    const sashEl = body.querySelector('[data-sftp-sash]');
    const panesEl = body.querySelector('.sftp-panes');
    if (sashEl && panesEl) {
      const applySplit = (rawPct) => {
        const clamped = Math.max(15, Math.min(85, rawPct));
        s.splitPct = Math.round(clamped * 10) / 10;
        panesEl.style.setProperty('--sftp-split', `${s.splitPct}%`);
        sashEl.setAttribute('aria-valuenow', String(Math.round(s.splitPct)));
        saveSplitPct(s.splitPct);
      };
      wireSashDrag(sashEl, {
        move: (e) => {
          const rect = panesEl.getBoundingClientRect();
          const isStacked = window.getComputedStyle?.(panesEl)?.flexDirection === 'column';
          const span = isStacked ? rect.height : rect.width;
          if (span <= 0) return;
          const pos = isStacked ? e.clientY - rect.top : e.clientX - rect.left;
          applySplit((pos / span) * 100);
        },
      });
      sashEl.ondblclick = () => applySplit(50);
      sashEl.onkeydown = (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          e.preventDefault();
          e.stopPropagation();
          applySplit((s.splitPct ?? 50) - 3);
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          e.preventDefault();
          e.stopPropagation();
          applySplit((s.splitPct ?? 50) + 3);
        } else if (e.key === 'Enter' || e.key === 'Home') {
          e.preventDefault();
          e.stopPropagation();
          applySplit(50);
        }
      };
    }

    if (prevFilterSlot) {
      const fInp = body.querySelector(`[data-sftp-filter-input="${prevFilterSlot}"]`);
      if (fInp) {
        fInp.focus();
        if (prevCursor != null) fInp.setSelectionRange(prevCursor, prevCursor);
      }
    }

    // Focus auth password if a pane is awaiting credentials
    body.querySelectorAll('[data-sftp-auth-form]').forEach((authForm) => {
      const slot = authForm.dataset.sftpAuthForm;
      const pwInput = authForm.querySelector(`#sftpAuthPw_${slot}`);
      const savePwChk = authForm.querySelector(`#sftpSavePw_${slot}`);
      if (pwInput && !prevFilterSlot) pwInput.focus();
      if (savePwChk) {
        savePwChk.onchange = () => {
          s.panes[slot].savePassword = savePwChk.checked;
        };
      }
      const pwToggle = authForm.querySelector(`[data-sftp-pw-toggle="${slot}"]`);
      if (pwToggle) {
        pwToggle.onclick = () => {
          const curVal = pwInput?.value || '';
          const curSave = savePwChk ? savePwChk.checked : s.panes[slot].savePassword;
          s.panes[slot].showPassword = !s.panes[slot].showPassword;
          s.panes[slot].savePassword = curSave;
          renderSftpTabBody(tab, body);
          const refreshedInp = body.querySelector(`#sftpAuthPw_${slot}`);
          if (refreshedInp) {
            refreshedInp.value = curVal;
            refreshedInp.focus();
          }
        };
      }
      authForm.onsubmit = (e) => {
        e.preventDefault();
        const val = pwInput?.value || '';
        connectPane(tab, slot, { password: val, passphrase: val, savePassword: Boolean(savePwChk?.checked) });
      };
    });

    // Focus inline prompt input if open
    const promptInput = body.querySelector('#sftpPromptInput');
    if (promptInput && !prevFilterSlot) {
      promptInput.focus();
      if (!promptInput.dataset.sftpChmodOctal) promptInput.select();
      promptInput.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          promptInput.closest('.sftp-inline-bar')?.querySelector('[data-sftp-prompt-ok]')?.click();
        } else if (e.key === 'Escape') {
          const slot = promptInput.closest('[data-sftp-pane]')?.dataset.sftpPane;
          if (slot && s.panes[slot]) {
            s.panes[slot].inlinePrompt = null;
            rerenderViewer();
          }
        }
      };
    }

    // Live bidirectional sync for Chmod checkboxes <-> octal input
    body.querySelectorAll('[data-sftp-chmod-bit]').forEach((cb) => {
      cb.onchange = () => {
        const slot = cb.dataset.sftpSlot;
        const pr = s.panes[slot]?.inlinePrompt;
        if (!pr || pr.kind !== 'chmod') return;
        pr.bits[cb.dataset.sftpChmodBit] = cb.checked;
        pr.octal = objectToModeOctal(pr.bits);
        const octInp = body.querySelector(`[data-sftp-chmod-octal="${slot}"]`);
        if (octInp) octInp.value = pr.octal;
      };
    });
    body.querySelectorAll('[data-sftp-chmod-octal]').forEach((inp) => {
      inp.oninput = () => {
        const slot = inp.dataset.sftpChmodOctal;
        const pr = s.panes[slot]?.inlinePrompt;
        if (!pr || pr.kind !== 'chmod') return;
        pr.octal = inp.value.trim();
        if (/^[0-7]{3,4}$/.test(pr.octal)) {
          pr.bits = modeBitsToObject(parseInt(pr.octal, 8));
          inp
            .closest('.sftp-inline-bar')
            ?.querySelectorAll('[data-sftp-chmod-bit]')
            .forEach((box) => {
              box.checked = Boolean(pr.bits[box.dataset.sftpChmodBit]);
            });
        }
      };
    });
    body.querySelectorAll('[data-sftp-chmod-rec]').forEach((cb) => {
      cb.onchange = () => {
        const pr = s.panes[cb.dataset.sftpChmodRec]?.inlinePrompt;
        if (pr) pr.recursive = cb.checked;
      };
    });
    body.querySelectorAll('[data-sftp-conflict-all]').forEach((cb) => {
      cb.onchange = () => {
        const pr = s.panes[cb.dataset.sftpConflictAll]?.inlinePrompt;
        if (pr) pr.applyAll = cb.checked;
      };
    });

    // Endpoint switcher (<select>)
    body.querySelectorAll('[data-sftp-endpoint]').forEach((sel) => {
      sel.onchange = () => switchPaneEndpoint(tab, sel.dataset.sftpEndpoint, sel.value);
    });

    // Path inputs (cursor at end like Termius; deferred blur so clicks outside aren't swallowed)
    body.querySelectorAll('[data-sftp-path-input]').forEach((inp) => {
      const slot = inp.dataset.sftpPathInput;
      inp.focus();
      const end = inp.value.length;
      inp.setSelectionRange(end, end);
      inp.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const raw = inp.value.trim();
          const next = raw.length > 1 ? raw.replace(/[/\\]+$/, '') : raw;
          s.panes[slot].editingPath = false;
          if (next) refreshPane(tab, slot, next);
          else rerenderViewer();
        } else if (e.key === 'Escape') {
          s.panes[slot].editingPath = false;
          rerenderViewer();
        }
      };
      inp.onblur = () => {
        const t = setTimeout(() => {
          if (s.panes[slot]?.editingPath && typeof document !== 'undefined' && document.activeElement !== inp) {
            s.panes[slot].editingPath = false;
            rerenderViewer();
          }
        }, 80);
        t.unref?.();
      };
    });

    // Live filter input (updates tbody directly so typing stays smooth)
    body.querySelectorAll('[data-sftp-filter-input]').forEach((inp) => {
      const slot = inp.dataset.sftpFilterInput;
      if (!prevFilterSlot && !promptInput) inp.focus();
      inp.oninput = () => {
        const pane = s.panes[slot];
        pane.filterQuery = inp.value;
        const tbody = body.querySelector(`[data-sftp-tbody="${slot}"]`);
        if (tbody) {
          const vis = visibleEntriesFor(pane);
          const parentRow = pane.parent
            ? `<tr class="sftp-row sftp-parent-row" data-sftp-parent-slot="${slot}" title="Parent Directory (${esc(pane.parent)})"><td class="sftp-col-check"></td><td><button type="button" class="sftp-col-name" data-sftp-up="${slot}"><span class="tree-icon">${ICONS.folderClosed}</span><span class="tree-name">..</span></button></td><td class="sftp-col-size">--</td><td class="sftp-col-date"></td><td></td></tr>`
            : '';
          tbody.innerHTML =
            vis.length === 0
              ? `${parentRow}<tr><td colspan="5"><div class="sidebar-empty">${pane.entries.length > 0 ? 'No matching files in filter.' : 'Directory is empty.'}</div></td></tr>`
              : `${parentRow}${renderPaneRowsHtml(tab, slot, vis)}`;
        }
      };
      inp.onkeydown = (e) => {
        if (e.key === 'Escape') {
          s.panes[slot].filterOpen = false;
          s.panes[slot].filterQuery = '';
          rerenderViewer();
        }
      };
    });

    // Finder file input
    const finderInput = body.querySelector('#sftpFinderInput');
    if (finderInput) {
      finderInput.onchange = () => {
        if (finderInput.files?.length) uploadFinderFiles(tab, s.uploadTargetSlot || 'right', finderInput.files);
      };
    }

    // Header select-all checkboxes
    body.querySelectorAll('[data-sftp-all-check]').forEach((cb) => {
      cb.onchange = () => {
        const slot = cb.dataset.sftpAllCheck;
        const pane = s.panes[slot];
        const vis = visibleEntriesFor(pane);
        if (cb.checked) vis.forEach((e) => pane.selectedPaths.add(e.path));
        else vis.forEach((e) => pane.selectedPaths.delete(e.path));
        rerenderViewer();
      };
    });

    // Keyboard shortcuts per pane (Cmd/Ctrl+H dotfiles, Cmd/Ctrl+A select all, F2 rename, Delete)
    body.onkeydown = (e) => {
      if (e.target.matches('input, select, textarea')) return;
      const paneEl = e.target.closest('[data-sftp-pane]');
      const slot = paneEl?.dataset.sftpPane || s.activeSlot || 'right';
      const pane = s.panes[slot];
      if (!pane) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        pane.editingPath = true;
        rerenderViewer();
      } else if (mod && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        pane.showHidden = !pane.showHidden;
        rerenderViewer();
      } else if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        visibleEntriesFor(pane).forEach((ent) => pane.selectedPaths.add(ent.path));
        rerenderViewer();
      } else if (e.key === 'F2') {
        const sel = selectedItemsFor(pane);
        if (sel.length === 1) {
          e.preventDefault();
          pane.inlinePrompt = { kind: 'rename', item: sel[0], value: sel[0].name };
          rerenderViewer();
        }
      } else if (e.key === 'Delete' || (e.metaKey && e.key === 'Backspace')) {
        const sel = selectedItemsFor(pane);
        if (sel.length > 0) {
          e.preventDefault();
          pane.inlinePrompt = { kind: 'delete', items: sel };
          rerenderViewer();
        }
      } else if (e.key === 'Escape') {
        if (pane.inlinePrompt) pane.inlinePrompt = null;
        else pane.selectedPaths.clear();
        rerenderViewer();
      }
    };

    // Right-click context menu
    body.oncontextmenu = (e) => {
      const paneEl = e.target.closest('[data-sftp-pane]');
      if (!paneEl || !openContextMenu) return;
      e.preventDefault();
      const slot = paneEl.dataset.sftpPane;
      s.activeSlot = slot;
      const pane = s.panes[slot];
      const rowEl = e.target.closest('tr.sftp-row[data-sftp-path]');
      const rowItem = rowEl ? pane.entries.find((x) => x.path === rowEl.dataset.sftpPath) : null;
      openContextMenu(e, buildSftpContextMenu(tab, slot, rowItem));
    };

    // Click handler
    body.onclick = async (e) => {
      const paneHost = e.target.closest('[data-sftp-pane]');
      if (paneHost) s.activeSlot = paneHost.dataset.sftpPane;

      // Sort column button (in-place DOM reorder without losing focus)
      const sortBtn = e.target.closest('[data-sftp-sort-col]');
      if (sortBtn) {
        const slot = sortBtn.dataset.sftpSortSlot;
        const paneEl = sortBtn.closest('[data-sftp-pane]');
        if (paneEl && s.panes[slot]) sortPaneDomInPlace(paneEl, s.panes[slot], sortBtn.dataset.sftpSortCol, sortBtn);
        return;
      }

      // Row checkbox or Shift/Cmd/Ctrl row selection
      const rowCheck = e.target.closest('[data-sftp-row-check]');
      if (rowCheck) {
        const slot = rowCheck.dataset.sftpRowCheck;
        const pane = s.panes[slot];
        const p = rowCheck.dataset.sftpPath;
        const vis = visibleEntriesFor(pane);
        if (e.shiftKey && pane.lastClickedPath) {
          const a = vis.findIndex((x) => x.path === pane.lastClickedPath);
          const b = vis.findIndex((x) => x.path === p);
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a < b ? [a, b] : [b, a];
            for (let i = lo; i <= hi; i++) pane.selectedPaths.add(vis[i].path);
          }
        } else if (rowCheck.checked) {
          pane.selectedPaths.add(p);
        } else {
          pane.selectedPaths.delete(p);
        }
        pane.lastClickedPath = p;
        rerenderViewer();
        return;
      }

      const swapBtn = e.target.closest('[data-sftp-swap-panes]');
      if (swapBtn) {
        const tmp = s.panes.left;
        s.panes.left = s.panes.right;
        s.panes.left.slot = 'left';
        s.panes.right = tmp;
        s.panes.right.slot = 'right';
        syncTabSummary(tab);
        rerenderViewer();
        return;
      }

      const finderBtn = e.target.closest('[data-sftp-finder-upload]');
      if (finderBtn) {
        s.uploadTargetSlot = finderBtn.dataset.sftpFinderUpload;
        body.querySelector('#sftpFinderInput')?.click();
        return;
      }

      const filterToggle = e.target.closest('[data-sftp-filter-toggle]');
      if (filterToggle) {
        const pane = s.panes[filterToggle.dataset.sftpFilterToggle];
        pane.filterOpen = !pane.filterOpen;
        if (!pane.filterOpen) pane.filterQuery = '';
        rerenderViewer();
        return;
      }

      const filterClear = e.target.closest('[data-sftp-filter-clear]');
      if (filterClear) {
        s.panes[filterClear.dataset.sftpFilterClear].filterQuery = '';
        rerenderViewer();
        return;
      }

      const hiddenToggle = e.target.closest('[data-sftp-hidden-toggle]');
      if (hiddenToggle) {
        const pane = s.panes[hiddenToggle.dataset.sftpHiddenToggle];
        pane.showHidden = !pane.showHidden;
        rerenderViewer();
        return;
      }

      const termBtn = e.target.closest('[data-sftp-open-term]');
      if (termBtn) {
        const pane = s.panes[termBtn.dataset.sftpOpenTerm];
        openTerminalInPaneDir(pane, pane.path);
        return;
      }

      const backBtn = e.target.closest('[data-sftp-back]');
      if (backBtn) {
        const slot = backBtn.dataset.sftpBack;
        const pane = s.panes[slot];
        if (pane.historyIdx > 0) {
          pane.historyIdx--;
          refreshPane(tab, slot, pane.history[pane.historyIdx], { pushHistory: false });
        }
        return;
      }

      const fwdBtn = e.target.closest('[data-sftp-fwd]');
      if (fwdBtn) {
        const slot = fwdBtn.dataset.sftpFwd;
        const pane = s.panes[slot];
        if (pane.historyIdx < pane.history.length - 1) {
          pane.historyIdx++;
          refreshPane(tab, slot, pane.history[pane.historyIdx], { pushHistory: false });
        }
        return;
      }

      const upBtn = e.target.closest('[data-sftp-up]');
      if (upBtn) {
        const slot = upBtn.dataset.sftpUp;
        const pane = s.panes[slot];
        if (pane.parent) refreshPane(tab, slot, pane.parent);
        return;
      }

      const crumbBtn = e.target.closest('[data-sftp-crumb-slot]');
      if (crumbBtn) {
        refreshPane(tab, crumbBtn.dataset.sftpCrumbSlot, crumbBtn.dataset.sftpCrumbPath);
        return;
      }

      const editPathArea = e.target.closest('[data-sftp-edit-path], [data-sftp-path-toggle]');
      if (editPathArea && !e.target.closest('[data-sftp-crumb-slot]')) {
        const slot = editPathArea.dataset.sftpEditPath || editPathArea.dataset.sftpPathToggle;
        s.panes[slot].editingPath = !s.panes[slot].editingPath;
        rerenderViewer();
        return;
      }

      const bmBtn = e.target.closest('[data-sftp-bookmarks]');
      if (bmBtn) {
        const slot = bmBtn.dataset.sftpBookmarks;
        const pane = s.panes[slot];
        const list = loadBookmarks(pane);
        const curPinned = list.includes(pane.path);
        if (openContextMenu) {
          const menuItems = [
            {
              label: curPinned ? `Remove Bookmark (${pane.path})` : `Bookmark "${pane.path}"`,
              onClick: () => {
                const added = toggleBookmark(pane, pane.path);
                showToast(added ? `Bookmarked ${pane.path}` : 'Removed bookmark');
                rerenderViewer();
              },
            },
          ];
          if (list.length > 0) {
            menuItems.push({ sep: true });
            for (const bp of list) {
              menuItems.push({
                label: bp,
                hint: bp === pane.path ? 'current' : '',
                onClick: () => refreshPane(tab, slot, bp),
              });
            }
          }
          openContextMenu(bmBtn, menuItems);
        } else {
          toggleBookmark(pane, pane.path);
          rerenderViewer();
        }
        return;
      }

      const refBtn = e.target.closest('[data-sftp-refresh]');
      if (refBtn) {
        refreshPane(tab, refBtn.dataset.sftpRefresh, null, { pushHistory: false });
        return;
      }

      const mkBtn = e.target.closest('[data-sftp-mkdir]');
      if (mkBtn) {
        s.panes[mkBtn.dataset.sftpMkdir].inlinePrompt = { kind: 'mkdir', value: '' };
        rerenderViewer();
        return;
      }

      // Batch selection toolbar actions
      const batchXfer = e.target.closest('[data-sftp-batch-xfer]');
      if (batchXfer) {
        const slot = batchXfer.dataset.sftpBatchXfer;
        await queueTransferBatch(tab, slot, otherSlotOf(slot), selectedItemsFor(s.panes[slot]));
        return;
      }
      const batchChmod = e.target.closest('[data-sftp-batch-chmod]');
      if (batchChmod) {
        const pane = s.panes[batchChmod.dataset.sftpBatchChmod];
        openChmodPrompt(pane, selectedItemsFor(pane));
        return;
      }
      const batchComp = e.target.closest('[data-sftp-batch-compress]');
      if (batchComp) {
        const pane = s.panes[batchComp.dataset.sftpBatchCompress];
        openCompressPrompt(pane, selectedItemsFor(pane));
        return;
      }
      const batchDel = e.target.closest('[data-sftp-batch-del]');
      if (batchDel) {
        const pane = s.panes[batchDel.dataset.sftpBatchDel];
        pane.inlinePrompt = { kind: 'delete', items: selectedItemsFor(pane) };
        rerenderViewer();
        return;
      }
      const selClear = e.target.closest('[data-sftp-sel-clear]');
      if (selClear) {
        s.panes[selClear.dataset.sftpSelClear].selectedPaths.clear();
        rerenderViewer();
        return;
      }

      // Conflict resolution buttons
      const conflictBtn = e.target.closest('[data-sftp-conflict-act]');
      if (conflictBtn) {
        const slot = conflictBtn.dataset.sftpSlot;
        const pane = s.panes[slot];
        const pr = pane.inlinePrompt;
        if (pr?.kind === 'conflict') {
          const policy = conflictBtn.dataset.sftpConflictAct;
          if (pr.applyAll) {
            for (let i = pr.idx; i < pr.conflicts.length; i++) pr.decisions[pr.conflicts[i]] = policy;
            pr.idx = pr.conflicts.length;
          } else {
            pr.decisions[pr.conflicts[pr.idx]] = policy;
            pr.idx++;
          }
          if (pr.idx >= pr.conflicts.length) {
            pane.inlinePrompt = null;
            await queueTransferBatch(tab, pr.fromSlot, pr.toSlot, pr.items, {
              destDirOverride: pr.destDir,
              skipConflictCheck: true,
              decisions: pr.decisions,
            });
          } else {
            rerenderViewer();
          }
        }
        return;
      }

      const propCopy = e.target.closest('[data-sftp-prop-copy]');
      if (propCopy) {
        const it = s.panes[propCopy.dataset.sftpPropCopy]?.inlinePrompt?.item;
        if (it) {
          await copyTextReliable(it.path);
          showToast('Copied path');
        }
        return;
      }

      const cancelBtn = e.target.closest('[data-sftp-prompt-cancel]');
      if (cancelBtn) {
        const slot = cancelBtn.dataset.sftpPromptCancel;
        if (s.panes[slot]) s.panes[slot].inlinePrompt = null;
        rerenderViewer();
        return;
      }

      const okBtn = e.target.closest('[data-sftp-prompt-ok]');
      if (okBtn) {
        const slot = okBtn.dataset.sftpPromptOk;
        const pane = s.panes[slot];
        const pr = pane?.inlinePrompt;
        if (!pr) return;
        const val = body.querySelector('#sftpPromptInput')?.value.trim() || '';
        pane.inlinePrompt = null;
        try {
          if (pr.kind === 'mkdir') {
            if (!val) return;
            await callTool('sidekick_sftp', {
              action: 'mkdir',
              side: pane.mode,
              connId: pane.connId || undefined,
              path: joinPanePath(pane, val),
            });
            showToast(`Created folder ${val}`, 'success');
          } else if (pr.kind === 'rename') {
            if (!val || val === pr.item.name) {
              rerenderViewer();
              return;
            }
            await callTool('sidekick_sftp', {
              action: 'rename',
              side: pane.mode,
              connId: pane.connId || undefined,
              oldPath: pr.item.path,
              newPath: joinPanePath(pane, val),
            });
            showToast(`Renamed to ${val}`, 'success');
          } else if (pr.kind === 'chmod') {
            const modeVal = val || pr.octal;
            if (!modeVal) {
              rerenderViewer();
              return;
            }
            for (const targetItem of pr.items) {
              await callTool('sidekick_sftp', {
                action: 'chmod',
                side: pane.mode,
                connId: pane.connId || undefined,
                path: targetItem.path,
                mode: modeVal,
                recursive: Boolean(pr.recursive && targetItem.type === 'dir'),
              });
            }
            showToast(`Updated permissions (${modeVal})`, 'success');
          } else if (pr.kind === 'compress') {
            if (!val) return;
            await callTool('sidekick_sftp', {
              action: 'compress',
              side: pane.mode,
              connId: pane.connId || undefined,
              path: pane.path,
              names: pr.items.map((i) => i.name),
              archiveName: val,
            });
            showToast(`Created archive ${val}`, 'success');
          } else if (pr.kind === 'delete') {
            for (const targetItem of pr.items) {
              await callTool('sidekick_sftp', {
                action: 'delete',
                side: pane.mode,
                connId: pane.connId || undefined,
                path: targetItem.path,
                isDir: targetItem.type === 'dir',
              });
              pane.selectedPaths.delete(targetItem.path);
            }
            showToast(
              pr.items.length === 1 ? `Deleted ${pr.items[0].name}` : `Deleted ${pr.items.length} items`,
              'success',
            );
          }
          await refreshPane(tab, slot, null, { pushHistory: false });
        } catch (err) {
          showToast(err.message, 'error');
          rerenderViewer();
        }
        return;
      }

      // Queue & Transfer controls (Pause, Resume, Cancel, Retry, Clear, Toggle Drawer)
      const queueTog = e.target.closest('[data-sftp-queue-toggle]');
      if (queueTog) {
        s.queueOpen = !s.queueOpen;
        rerenderViewer();
        return;
      }
      const clearXfers = e.target.closest('[data-sftp-clear-xfers]');
      if (clearXfers) {
        const res = await callTool('sidekick_sftp', { action: 'clear_transfers' });
        s.transfers = res.transfers || [];
        s.transfer = s.transfers[0] || null;
        rerenderViewer();
        return;
      }
      for (const [attr, act] of [
        ['data-sftp-pause', 'pause'],
        ['data-sftp-resume', 'resume'],
        ['data-sftp-cancel', 'cancel'],
        ['data-sftp-retry', 'retry'],
      ]) {
        const btn = e.target.closest(`[${attr}]`);
        if (btn) {
          const tid = btn.getAttribute(attr);
          try {
            const updated = await callTool('sidekick_sftp', { action: act, transferId: tid });
            s.transfer = updated;
            pollTransfers(tab);
          } catch (err) {
            showToast(err.message, 'error');
          }
          return;
        }
      }

      // Row actions
      const xferBtn = e.target.closest('[data-sftp-xfer-slot]');
      if (xferBtn) {
        const slot = xferBtn.dataset.sftpXferSlot;
        const item = s.panes[slot].entries.find((x) => x.path === xferBtn.dataset.sftpPath);
        if (item) await queueTransferBatch(tab, slot, otherSlotOf(slot), [item]);
        return;
      }
      const editBtn = e.target.closest('[data-sftp-editfile-slot]');
      if (editBtn) {
        const slot = editBtn.dataset.sftpEditfileSlot;
        const item = s.panes[slot].entries.find((x) => x.path === editBtn.dataset.sftpPath);
        if (item) openPaneItem(tab, slot, item);
        return;
      }
      const moreBtn = e.target.closest('[data-sftp-more-slot]');
      if (moreBtn && openContextMenu) {
        const slot = moreBtn.dataset.sftpMoreSlot;
        const item = s.panes[slot].entries.find((x) => x.path === moreBtn.dataset.sftpPath);
        if (item) openContextMenu(moreBtn, buildSftpContextMenu(tab, slot, item));
        return;
      }

      const openBtn = e.target.closest('[data-sftp-open-slot]');
      if (openBtn) {
        const slot = openBtn.dataset.sftpOpenSlot;
        const pane = s.panes[slot];
        const p = openBtn.dataset.sftpPath;
        const item = pane.entries.find((x) => x.path === p);
        if (!item) return;
        if (e.metaKey || e.ctrlKey) {
          if (pane.selectedPaths.has(p)) pane.selectedPaths.delete(p);
          else pane.selectedPaths.add(p);
          pane.lastClickedPath = p;
          rerenderViewer();
          return;
        }
        if (e.shiftKey && pane.lastClickedPath) {
          const vis = visibleEntriesFor(pane);
          const a = vis.findIndex((x) => x.path === pane.lastClickedPath);
          const b = vis.findIndex((x) => x.path === p);
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a < b ? [a, b] : [b, a];
            for (let i = lo; i <= hi; i++) pane.selectedPaths.add(vis[i].path);
            rerenderViewer();
            return;
          }
        }
        openPaneItem(tab, slot, item);
      }
    };

    // Drag-and-Drop (Multi-select aware, cross-pane transfer, drop onto folder, and OS Finder -> Remote)
    body.ondragstart = (e) => {
      const row = e.target.closest('tr.sftp-row[data-sftp-slot]');
      if (!row) return;
      const slot = row.dataset.sftpSlot;
      const pane = s.panes[slot];
      const p = row.dataset.sftpPath;
      const paths = pane.selectedPaths.has(p) ? [...pane.selectedPaths] : [p];
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData('application/x-sidekick-sftp', JSON.stringify({ slot, paths }));
    };

    body.querySelectorAll('[data-sftp-drop]').forEach((paneEl) => {
      const targetSlot = paneEl.dataset.sftpDrop;
      paneEl.ondragover = (e) => {
        e.preventDefault();
        paneEl.classList.add('drop-active');
        paneEl.querySelectorAll('.drop-folder-target').forEach((el) => el.classList.remove('drop-folder-target'));
        const folderRow = e.target.closest('tr.sftp-row[data-is-dir="1"]');
        if (folderRow) folderRow.classList.add('drop-folder-target');
      };
      paneEl.ondragleave = (e) => {
        if (!paneEl.contains(e.relatedTarget)) {
          paneEl.classList.remove('drop-active');
          paneEl.querySelectorAll('.drop-folder-target').forEach((el) => el.classList.remove('drop-folder-target'));
        }
      };
      paneEl.ondrop = async (e) => {
        e.preventDefault();
        paneEl.classList.remove('drop-active');
        paneEl.querySelectorAll('.drop-folder-target').forEach((el) => el.classList.remove('drop-folder-target'));

        const folderRow = e.target.closest('tr.sftp-row[data-is-dir="1"]');
        const targetFolderPath = folderRow?.dataset.sftpPath || null;

        const internalRaw = e.dataTransfer?.getData('application/x-sidekick-sftp');
        if (internalRaw) {
          try {
            const { slot: fromSlot, paths } = JSON.parse(internalRaw);
            const srcPane = s.panes[fromSlot];
            const items = (paths || []).map((p) => srcPane.entries.find((x) => x.path === p)).filter(Boolean);
            if (!items.length) return;
            // Same-pane drop onto a subfolder moves items into that folder
            if (fromSlot === targetSlot) {
              if (!targetFolderPath) return;
              const targetFolder = s.panes[targetSlot].entries.find((x) => x.path === targetFolderPath);
              if (!targetFolder) return;
              for (const it of items) {
                if (it.path === targetFolderPath) continue;
                const nextDst =
                  srcPane.mode === 'local' && (/^[A-Za-z]:/.test(targetFolderPath) || targetFolderPath.includes('\\'))
                    ? `${targetFolderPath.replace(/\\+$/, '')}\\${it.name}`
                    : joinPosix(targetFolderPath, it.name);
                await callTool('sidekick_sftp', {
                  action: 'rename',
                  side: srcPane.mode,
                  connId: srcPane.connId || undefined,
                  oldPath: it.path,
                  newPath: nextDst,
                });
              }
              showToast(`Moved ${items.length} item(s) to ${targetFolder.name}`, 'success');
              await refreshPane(tab, targetSlot, null, { pushHistory: false });
              return;
            }
            await queueTransferBatch(tab, fromSlot, targetSlot, items, {
              destDirOverride: targetFolderPath || null,
            });
          } catch {
            // Ignore malformed payload
          }
          return;
        }

        // External OS files dropped onto a Remote pane
        if (s.panes[targetSlot]?.mode === 'remote' && e.dataTransfer?.files?.length) {
          await uploadFinderFiles(tab, targetSlot, e.dataTransfer.files);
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
    createEmbeddedSftpTab: (host) => ({ kind: 'sftp', host, sftp: createSftpTabState(host) }),
    connectEmbeddedSftpTab: async (embTab) => {
      if (!embTab?.sftp) return;
      if (!hostState.loaded && !hostState.loading) loadHosts().catch(() => {});
      await refreshPane(embTab, 'left');
      const rp = embTab.sftp.panes.right;
      if (rp.mode === 'remote' && !rp.connId && !rp.connecting) {
        await connectPane(embTab, 'right');
      }
    },
    getHostTunnels: (hostId) => {
      const h = hostState.hosts.find((x) => x.id === hostId);
      const rules = h?.portForwards || [];
      return rules.map((rule, index) => ({
        rule,
        index,
        runtime: tunnelFor(hostId, index),
        busy: hostState.tunnelBusy.has(`${hostId}#${index}`),
      }));
    },
    toggleHostTunnel: (host, index) => toggleTunnel(host, index),
    refreshTunnels: () => loadTunnels(),
    testHostConnection: async (host) => {
      if (!host?.hostname) throw new Error('Hostname / IP is required.');
      return callTool('sidekick_ssh_hosts', {
        action: 'test_connection',
        id: host.id || undefined,
        label: host.label || host.hostname,
        hostname: host.hostname,
        port: host.port || 22,
        username: host.username || '',
        identityFile: host.identityFile || '',
        proxyJump: host.proxyJump || '',
        protocol: host.protocol || 'ssh',
        baudRate: host.baudRate || undefined,
      });
    },
    openAdminPanel,
    getSidebarHeaderActionsHtml,
    bindSidebarHeaderActions,
    renderHostsBody,
    renderSftpTabBody,
    disconnectSftpTab,
    closeInlinePanel,
    hasInlinePanel: () => Boolean(hostState.panelMode),
  };
}
