import { esc } from '../highlight.mjs';
import { arrayBufferToBase64 } from './hosts_sftp.mjs';
import { ci } from './codicons.mjs';
import { targetsBehindRoutes } from './work_area.mjs';

const VPN_ICONS = {
  importFile: ci('sign-in'),
  importMac: ci('device-desktop'),
  settings: ci('settings-gear'),
  play: ci('play'),
  stop: ci('debug-stop'),
  copy: ci('copy'),
  edit: ci('edit'),
  export: ci('export'),
  trash: ci('trash'),
  chevronDown: ci('chevron-down'),
  chevronRight: ci('chevron-right'),
  shield: ci('shield'),
  warning: ci('warning'),
  guard: ci('shield'),
};

export function createVpnController({
  callTool,
  ICONS,
  showToast,
  openContextMenu,
  openVpnTabInWorkbench,
  closeVpnTabById,
  getNetworkTargets = () => [],
  openView,
  rerenderSidebar,
  rerenderViewer,
  rerenderChrome,
}) {
  const vpnState = {
    supported: true,
    loaded: false,
    loading: false,
    busyId: null,
    menuBarBusy: false,
    error: null,
    tunnels: [],
    primary: null,
    menuBar: { supported: true, visible: false },
    wgQuickAvailable: false,
    selectedTunnelId: null,
    collapsedGroups: new Set(), // 'active' | 'rest'
    filter: '',

    // Workbench navigation & inspector state
    activeTabMode: 'overview', // 'overview' | 'routes' | 'config'
    inspectorOpen: true,
    selectedPeerByTunnel: {},
    peekIds: new Set(),
    confPreviewCache: {}, // tunnelId -> { confText, loading, error }

    // Sidebar inline panels: 'import_file' | 'import_macos' | null
    sidebarPanel: null,
    systemServices: [],
    systemLoading: false,
    importName: '',
    importConf: '',
    importProtocol: 'auto', // 'auto' | 'wireguard' | 'openvpn'
    importOverwrite: false,
    importError: null,
    importBusy: false,

    // Editor state inside the main VPN tab
    editorMode: null, // 'new' | 'edit' | null
    editorTabId: null, // '__new__' | tunnelId | null
    editorDraft: null, // { id, name, protocol, publicKey, confText, username, password, hasPassword, clearAuth, hasConf, scutilService }
    editorError: null,
    editorBusy: false,
    confirmDeleteId: null,

    // VPN DNS left on network services while no tunnel is active (see network_dns.mjs)
    staleDns: [],
    repairBusy: false,
  };

  /** Address(es) of a tunnel as text. `interface` is an object for WireGuard ({ addresses: [...] }), a string for others. */
  function tunnelAddressText(t) {
    if (typeof t?.address === 'string' && t.address) return t.address;
    const iface = t?.interface;
    if (iface && typeof iface === 'object') return Array.isArray(iface.addresses) ? iface.addresses.join(', ') : '';
    return typeof iface === 'string' ? iface : '';
  }

  function protocolShortTag(t) {
    const p = String(t?.protocol || '').toLowerCase();
    if (p === 'wireguard') return 'WG';
    if (p === 'openvpn') return 'OVPN';
    if (p === 'ikev2') return 'IKEv2';
    if (p === 'l2tp') return 'L2TP';
    if (p === 'ipsec') return 'IPSec';
    if (p === 'pptp') return 'PPTP';
    if (p === 'tailscale') return 'Tailscale';
    return t?.engine === 'scutil' ? 'macOS' : 'VPN';
  }

  function engineDisplayLabel(t) {
    if (t?.engine === 'wg-quick') return 'wg-quick';
    if (t?.engine === 'openvpn') return 'openvpn';
    if (t?.engine === 'scutil') return 'macOS scutil';
    if (t?.engine === 'unlinked') return 'Unlinked (no wg-quick)';
    if (t?.engine === 'unlinked_openvpn') return 'Unlinked (no openvpn)';
    if (t?.engine === 'needs_conf') return 'Missing config';
    return t?.engine || 'VPN';
  }

  function classifyRouting(t) {
    if (!t) return { mode: 'none', label: 'NONE', cidrs: [] };
    if (t.protocol === 'wireguard' && Array.isArray(t.peers)) {
      const cidrs = [];
      t.peers.forEach((peer, idx) => {
        for (const cidr of peer.allowedIPs || []) {
          const clean = String(cidr || '').trim();
          if (clean) cidrs.push({ cidr: clean, peerIdx: idx, endpoint: peer.endpoint || '' });
        }
      });
      const isFull = cidrs.some((c) => c.cidr === '0.0.0.0/0' || c.cidr === '::/0');
      if (cidrs.length === 0) return { mode: 'none', label: 'NO ROUTES', cidrs };
      return { mode: isFull ? 'full' : 'split', label: isFull ? 'FULL' : 'SPLIT', cidrs };
    }
    if (t.protocol === 'openvpn' && t.openvpn) {
      const remotes = Array.isArray(t.openvpn.remotes) ? t.openvpn.remotes : [];
      return {
        mode: 'ovpn',
        label: t.openvpn.dev ? String(t.openvpn.dev).toUpperCase() : 'TUN',
        cidrs: remotes.map((r) => ({ cidr: r, peerIdx: 0, endpoint: r })),
      };
    }
    return { mode: 'system', label: 'SYSTEM', cidrs: [] };
  }

  function tunnelEndpointText(t) {
    if (t?.protocol === 'wireguard' && Array.isArray(t.peers) && t.peers.length > 0) {
      const first = t.peers[0]?.endpoint || '';
      if (!first) return '';
      return t.peers.length > 1 ? `${first} (+${t.peers.length - 1})` : first;
    }
    if (t?.protocol === 'openvpn' && Array.isArray(t.openvpn?.remotes) && t.openvpn.remotes.length > 0) {
      return t.openvpn.remotes[0];
    }
    return t?.scutilSubtype || '';
  }

  function tunnelDnsList(t) {
    if (Array.isArray(t?.interface?.dns)) return t.interface.dns.filter(Boolean);
    return [];
  }

  function isDefaultRouteCidr(cidr) {
    return cidr === '0.0.0.0/0' || cidr === '::/0';
  }

  let followupTimers = [];
  let pendingSelectTimer = null;
  let lastRowClick = null;
  let lastDblToggle = null;

  function applySnapshot(snap) {
    if (!snap) return;
    vpnState.supported = snap.supported !== false;
    vpnState.tunnels = Array.isArray(snap.tunnels) ? snap.tunnels : [];
    vpnState.primary = snap.primary || null;
    if (snap.menuBar) vpnState.menuBar = snap.menuBar;
    vpnState.wgQuickAvailable = Boolean(snap.wgQuickAvailable);
    vpnState.rootHelperInstalled = Boolean(snap.rootHelperInstalled);
    vpnState.rootHelperPaths = snap.rootHelperPaths || null;
    vpnState.staleDns = Array.isArray(snap.staleDns) ? snap.staleDns : [];
    vpnState.error = null;
    vpnState.loaded = true;
    if (
      vpnState.selectedTunnelId &&
      !vpnState.tunnels.some((t) => t.id === vpnState.selectedTunnelId)
    ) {
      vpnState.selectedTunnelId = vpnState.tunnels[0]?.id || null;
    }
  }

  async function refresh({ silent = true, ensureMenuBar = false } = {}) {
    if (vpnState.loading && silent) return;
    vpnState.loading = true;
    if (!silent) rerenderSidebar();
    try {
      const res = await callTool('sidekick_vpn', {
        action: 'status',
        ...(ensureMenuBar ? { ensureMenuBar: true } : {}),
      });
      applySnapshot(res);
    } catch (err) {
      vpnState.error = err.message;
      vpnState.loaded = true;
      if (!silent) showToast(err.message, 'error');
    } finally {
      vpnState.loading = false;
      rerenderChrome();
      if (!silent || vpnState.sidebarPanel !== 'import_file') {
        rerenderSidebar();
      }
      if (!silent || !vpnState.editorMode) {
        rerenderViewer();
      }
    }
  }

  async function loadConfPreview(tunnelId) {
    const cur = vpnState.confPreviewCache[tunnelId];
    if (cur?.loading) return;
    vpnState.confPreviewCache[tunnelId] = { confText: cur?.confText || '', loading: true, error: null };
    rerenderViewer();
    try {
      const data = await callTool('sidekick_vpn', { action: 'get_conf', id: tunnelId });
      vpnState.confPreviewCache[tunnelId] = {
        confText: data.confText || '',
        hasConf: Boolean(data.hasConf),
        loading: false,
        error: null,
      };
    } catch (err) {
      vpnState.confPreviewCache[tunnelId] = {
        confText: '',
        loading: false,
        error: err.message,
      };
    }
    rerenderViewer();
  }

  async function toggleMenuBarIcon() {
    if (vpnState.menuBarBusy) return;
    vpnState.menuBarBusy = true;
    rerenderSidebar();
    try {
      const next = !vpnState.menuBar.visible;
      const res = await callTool('sidekick_vpn', {
        action: 'menubar_toggle',
        visible: next,
      });
      applySnapshot(res);
      showToast(
        vpnState.menuBar.visible
          ? 'macOS Menu Bar VPN icon enabled'
          : 'macOS Menu Bar VPN icon hidden',
        vpnState.menuBar.visible ? 'success' : 'info',
      );
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      vpnState.menuBarBusy = false;
      rerenderChrome();
      rerenderSidebar();
    }
  }

  async function repairNetwork() {
    if (vpnState.repairBusy) return;
    vpnState.repairBusy = true;
    rerenderSidebar();
    rerenderViewer();
    try {
      const res = await callTool('sidekick_vpn', { action: 'repair_network' });
      applySnapshot(res);
      const n = res.repairedNetwork?.repaired?.length || 0;
      showToast(
        n ? `Reset DNS on ${n} network service${n === 1 ? '' : 's'}` : 'No leftover VPN DNS found',
        n ? 'success' : 'info',
      );
    } catch (err) {
      showToast(`Could not repair network: ${err.message}`, 'error');
    } finally {
      vpnState.repairBusy = false;
      rerenderSidebar();
      rerenderViewer();
    }
  }

  async function openMacOsSettings() {
    try {
      await callTool('sidekick_vpn', { action: 'open_settings' });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function openNewTunnelEditor(protocol = 'wireguard') {
    try {
      const draft = await callTool('sidekick_vpn', { action: 'new_draft', protocol });
      vpnState.sidebarPanel = null;
      vpnState.confirmDeleteId = null;
      vpnState.editorMode = 'new';
      vpnState.editorTabId = '__new__';
      vpnState.editorDraft = {
        id: null,
        name: draft.name || '',
        protocol: draft.protocol || protocol,
        publicKey: draft.publicKey || '',
        confText: draft.confText || '',
        username: '',
        password: '',
        hasPassword: false,
        clearAuth: false,
        hasConf: true,
        scutilService: null,
      };
      vpnState.editorError = null;
      openVpnTabInWorkbench({ id: '__new__', name: 'New VPN' });
      rerenderSidebar();
      rerenderViewer();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function openEditTunnelEditor(tunnelId) {
    try {
      const data = await callTool('sidekick_vpn', { action: 'get_conf', id: tunnelId });
      const proto = data.protocol === 'openvpn' ? 'openvpn' : 'wireguard';
      vpnState.editorMode = 'edit';
      vpnState.editorTabId = data.id;
      vpnState.confirmDeleteId = null;
      vpnState.editorDraft = {
        id: data.id,
        name: data.name,
        protocol: proto,
        publicKey: data.publicKey || '',
        confText: data.confText || '',
        username: data.username || '',
        password: '',
        hasPassword: Boolean(data.hasPassword),
        clearAuth: false,
        hasConf: Boolean(data.hasConf),
        scutilService: data.scutilService || null,
      };
      vpnState.editorError = null;
      if (!data.hasConf) {
        const fresh = await callTool('sidekick_vpn', { action: 'new_draft', protocol: proto });
        vpnState.editorDraft.publicKey = fresh.publicKey || '';
        vpnState.editorDraft.confText = fresh.confText || '';
      }
      rerenderViewer();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function openSystemImportPanel() {
    if (vpnState.sidebarPanel === 'import_macos') {
      vpnState.sidebarPanel = null;
      rerenderSidebar();
      return;
    }
    vpnState.sidebarPanel = 'import_macos';
    vpnState.systemLoading = true;
    vpnState.importError = null;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_vpn', { action: 'list_system' });
      vpnState.systemServices = res.services || [];
    } catch (err) {
      vpnState.importError = err.message;
    } finally {
      vpnState.systemLoading = false;
      rerenderSidebar();
    }
  }

  function openFileImportPanel() {
    vpnState.sidebarPanel = vpnState.sidebarPanel === 'import_file' ? null : 'import_file';
    vpnState.importError = null;
    rerenderSidebar();
  }

  async function importFromSystem(serviceName) {
    vpnState.importBusy = true;
    vpnState.importError = null;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_vpn', {
        action: 'import_system',
        name: serviceName,
      });
      applySnapshot(res);
      vpnState.sidebarPanel = null;
      if (res.saved) {
        selectTunnel(res.saved);
        showToast(`Imported "${res.saved.name}" from macOS`);
      }
    } catch (err) {
      vpnState.importError = err.message;
    } finally {
      vpnState.importBusy = false;
      rerenderChrome();
      rerenderSidebar();
    }
  }

  async function importUploadedFiles(fileList) {
    if (!fileList?.length) return;
    vpnState.importBusy = true;
    vpnState.importError = null;
    rerenderSidebar();
    try {
      const payload = [];
      for (const file of fileList) {
        const isZip = file.name.toLowerCase().endsWith('.zip');
        if (isZip) {
          const buf = await file.arrayBuffer();
          payload.push({ name: file.name, base64: arrayBufferToBase64(buf), isZip: true });
        } else {
          payload.push({ name: file.name, content: await file.text(), isZip: false });
        }
      }
      const res = await callTool('sidekick_vpn', {
        action: 'import_files',
        files: payload,
        overwrite: Boolean(vpnState.importOverwrite),
      });
      applySnapshot(res);
      if (res.failed > 0 && res.errors?.length) {
        vpnState.importError = `Imported ${res.imported}, failed ${res.failed}: ${res.errors.join(' · ')}`;
        showToast(`Imported ${res.imported} tunnel(s) (${res.failed} failed)`, 'warning');
      } else {
        vpnState.sidebarPanel = null;
        showToast(`Imported ${res.imported} tunnel(s)`, 'success');
      }
      const targetTunnel =
        (res.lastSaved && vpnState.tunnels.find((t) => t.id === res.lastSaved.id)) ||
        res.lastSaved ||
        vpnState.tunnels[vpnState.tunnels.length - 1];
      if (targetTunnel) {
        selectTunnel(targetTunnel);
      }
    } catch (err) {
      vpnState.importError = err.message;
    } finally {
      vpnState.importBusy = false;
      rerenderChrome();
      rerenderSidebar();
    }
  }

  async function toggleTunnel(tunnelId = null, mode = 'toggle') {
    const target = tunnelId
      ? vpnState.tunnels.find((t) => t.id === tunnelId)
      : vpnState.primary;
    if (!target) {
      showToast('No tunnel configured. Import or add a tunnel first.');
      return;
    }
    if (vpnState.busyId) return;
    for (const tm of followupTimers) clearTimeout(tm);
    followupTimers = [];

    vpnState.busyId = target.id;
    rerenderChrome();
    rerenderSidebar();
    rerenderViewer();
    try {
      const res = await callTool('sidekick_vpn', {
        action: mode,
        id: target.id,
      });
      applySnapshot(res);
      showToast(
        res.action === 'start'
          ? `Activating ${res.targetName}...`
          : `Deactivating ${res.targetName}...`,
      );
      if (res.warning) showToast(res.warning, 'error');
      followupTimers.push(
        setTimeout(() => refresh({ silent: true }), 650),
        setTimeout(() => refresh({ silent: true }), 1600),
        setTimeout(() => refresh({ silent: true }), 3000),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '');
      if (/Failed to fetch|NetworkError|ERR_NETWORK_CHANGED/i.test(msg)) {
        const wasConnected = target.state === 'connected';
        showToast(
          wasConnected ? `Deactivating ${target.name}...` : `Activating ${target.name}...`,
        );
        followupTimers.push(
          setTimeout(() => refresh({ silent: true }), 550),
          setTimeout(() => refresh({ silent: true }), 1500),
          setTimeout(() => refresh({ silent: true }), 2800),
        );
      } else {
        showToast(msg, 'error');
      }
    } finally {
      vpnState.busyId = null;
      rerenderChrome();
      rerenderSidebar();
      rerenderViewer();
    }
  }

  async function exportTunnel(tunnelId) {
    try {
      const data = await callTool('sidekick_vpn', { action: 'get_conf', id: tunnelId });
      if (!data.confText) {
        showToast('No local config stored for this macOS-linked VPN');
        return;
      }
      const ext = data.protocol === 'openvpn' ? 'ovpn' : 'conf';
      const blob = new Blob([data.confText], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${data.name}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`Exported ${data.name}.${ext}`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function deleteTunnel(tunnelId) {
    try {
      const res = await callTool('sidekick_vpn', { action: 'delete', id: tunnelId });
      applySnapshot(res);
      vpnState.confirmDeleteId = null;
      delete vpnState.confPreviewCache[tunnelId];
      closeVpnTabById(tunnelId);
      showToast('Deleted VPN profile', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      rerenderChrome();
      rerenderSidebar();
      rerenderViewer();
    }
  }

  function selectTunnel(tunnel) {
    if (!tunnel) return;
    const hadNewEditor = vpnState.editorMode === 'new' || vpnState.editorTabId === '__new__';
    vpnState.selectedTunnelId = tunnel.id;
    vpnState.editorMode = null;
    vpnState.editorTabId = null;
    vpnState.editorDraft = null;
    vpnState.editorError = null;
    vpnState.confirmDeleteId = null;
    if (hadNewEditor && tunnel.id !== '__new__') {
      closeVpnTabById('__new__');
    }
    openVpnTabInWorkbench(tunnel);
    rerenderSidebar();
    rerenderViewer();
  }

  function getSidebarHeaderActionsHtml() {
    return `
      <button type="button" class="icon-btn" id="actVpnAdd" title="Add VPN Profile" aria-label="Add VPN Profile">${ICONS.plus}</button>
      <button type="button" class="icon-btn" id="actVpnRefresh" title="Refresh VPN Status" aria-label="Refresh VPN Status">${ICONS.refresh}</button>
      <button type="button" class="icon-btn" id="actVpnMore" title="VPN Import &amp; Options..." aria-label="VPN Import and Options">${ICONS.ellipsis}</button>
    `;
  }

  function bindSidebarHeaderActions() {
    const btnAdd = document.getElementById('actVpnAdd');
    if (btnAdd) btnAdd.onclick = () => openNewTunnelEditor();
    const btnRef = document.getElementById('actVpnRefresh');
    if (btnRef) btnRef.onclick = () => refresh({ silent: false });
    const btnMore = document.getElementById('actVpnMore');
    if (btnMore) {
      btnMore.onclick = (e) => {
        e.stopPropagation();
        if (!openContextMenu) {
          openFileImportPanel();
          return;
        }
        const items = [
          { label: 'Import .conf / .ovpn / .zip…', onClick: () => openFileImportPanel() },
          { label: 'Import from macOS VPN…', onClick: () => openSystemImportPanel() },
        ];
        if (vpnState.menuBar?.supported) {
          items.push({ sep: true });
          items.push({
            label: vpnState.menuBar.visible ? '✓ macOS Menu Bar Icon' : '   macOS Menu Bar Icon',
            onClick: () => toggleMenuBarIcon(),
          });
          items.push({ label: 'Open macOS VPN Settings…', onClick: () => openMacOsSettings() });
        }
        openContextMenu(btnMore, items);
      };
    }
  }

  function renderSidebarImportFileHtml() {
    return `
      <form id="vpnImportFileForm" class="hosts-form" novalidate>
        <div class="hosts-form-title">
          <span>Import VPN Profile</span>
          <button type="button" class="icon-btn" id="vpnImportCancelTop" title="Close (Esc)" aria-label="Close Import">${ICONS.clear}</button>
        </div>
        <div class="hosts-field">
          <label for="vpnFileInput">Choose .conf, .ovpn, or .zip file(s)</label>
          <input id="vpnFileInput" type="file" accept=".conf,.ovpn,.zip" multiple />
        </div>
        <div class="hosts-field">
          <label for="vpnImportProto">VPN Type (when pasting config)</label>
          <div class="input-wrap">
            <select id="vpnImportProto">
              <option value="auto" ${vpnState.importProtocol === 'auto' ? 'selected' : ''}>Auto-detect (WireGuard / OpenVPN)</option>
              <option value="wireguard" ${vpnState.importProtocol === 'wireguard' ? 'selected' : ''}>WireGuard (.conf)</option>
              <option value="openvpn" ${vpnState.importProtocol === 'openvpn' ? 'selected' : ''}>OpenVPN (.ovpn)</option>
            </select>
          </div>
        </div>
        <div class="hosts-field">
          <label for="vpnPasteName">Or paste config: Profile Name</label>
          <div class="input-wrap"><input id="vpnPasteName" type="text" placeholder="office-vpn" value="${esc(vpnState.importName)}" autocomplete="off" /></div>
        </div>
        <div class="hosts-field">
          <label for="vpnPasteConf">Configuration (.conf / .ovpn)</label>
          <textarea id="vpnPasteConf" class="hosts-textarea sk-sensitive" placeholder="[Interface] (WireGuard) or client / remote ... (OpenVPN)" spellcheck="false">${esc(vpnState.importConf)}</textarea>
        </div>
        <div class="hosts-field">
          <label class="hosts-check">
            <input id="vpnImportOverwrite" type="checkbox" ${vpnState.importOverwrite ? 'checked' : ''} />
            <span>Overwrite existing profile with same name</span>
          </label>
        </div>
        ${vpnState.importError ? `<div class="hosts-error" role="alert">${esc(vpnState.importError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${vpnState.importBusy ? 'disabled' : ''}>${vpnState.importBusy ? 'Importing…' : 'Save VPN'}</button>
          <button type="button" class="btn-sm secondary" id="vpnImportCancel">Cancel</button>
        </div>
      </form>
    `;
  }

  function renderSidebarImportMacHtml() {
    const existingNames = new Set(
      vpnState.tunnels.flatMap((t) => [t.name, t.scutilService].filter(Boolean)),
    );
    let body = '';
    if (vpnState.systemLoading) {
      body = '<div class="sidebar-empty" style="padding:6px 0">Scanning macOS Network Settings…</div>';
    } else if (vpnState.systemServices.length === 0) {
      body = '<div class="sidebar-empty" style="padding:6px 0">No VPN profiles found in macOS Network Settings.</div>';
    } else {
      body = vpnState.systemServices
        .map((svc) => {
          const already = existingNames.has(svc.name);
          const tag = svc.protocolLabel || svc.type || 'VPN';
          return `
            <div class="vpn-sys-row">
              <span class="vpn-dot ${esc(svc.state)}" aria-hidden="true"></span>
              <span class="tree-name" title="${esc(svc.subtype)}">${esc(svc.name)}</span>
              <span class="host-meta-tag">${esc(tag)}</span>
              <button type="button" class="btn-sm ${already ? 'secondary' : 'primary'}" data-vpn-imp-sys="${esc(svc.name)}" ${already || vpnState.importBusy ? 'disabled' : ''}>${already ? 'Added' : 'Import'}</button>
            </div>
          `;
        })
        .join('');
    }

    return `
      <div class="hosts-form">
        <div class="hosts-form-title">
          <span>Import from macOS VPN</span>
          <button type="button" class="icon-btn" id="vpnSysCancel" title="Close (Esc)" aria-label="Close System Import">${ICONS.clear}</button>
        </div>
        ${vpnState.importError ? `<div class="hosts-error" role="alert">${esc(vpnState.importError)}</div>` : ''}
        <div class="vpn-sys-list">${body}</div>
      </div>
    `;
  }

  function renderTunnelRowHtml(t) {
    const isSelected = t.id === vpnState.selectedTunnelId;
    const isConnected = t.state === 'connected';
    const isConnecting = vpnState.busyId === t.id || t.state === 'connecting';
    const failed = vpnState.busyId !== t.id && t.state === 'disconnected' && Boolean(t.lastError);
    const st = vpnState.busyId === t.id ? 'connecting' : failed ? 'failed' : t.state;
    const tag = protocolShortTag(t);
    const routeInfo = classifyRouting(t);
    const addr = tunnelAddressText(t);
    const ep = tunnelEndpointText(t);
    const dnsList = tunnelDnsList(t);
    const peekOpen = vpnState.peekIds.has(t.id);
    const subParts = [
      addr || (failed ? 'Failed' : isConnecting ? 'Activating…' : t.protocolLabel || ''),
      addr && failed ? 'Failed' : addr && isConnecting ? 'Activating…' : '',
    ].filter(Boolean);
    const sub = subParts.join(' · ');
    const toggleHint = vpnState.supported
      ? ` · Double-click to ${isConnected ? 'disconnect' : 'connect'}`
      : '';
    const hasPeekData = Boolean(addr || ep || dnsList.length > 0 || routeInfo.cidrs.length > 0);
    const routeBadge =
      t.protocol === 'wireguard' && routeInfo.mode !== 'none'
        ? `<span class="vpn-route-tag is-${routeInfo.mode}">${routeInfo.label}</span>`
        : '';

    const peekHtml =
      peekOpen && hasPeekData
        ? `
        <div class="vpn-peek-drawer">
          ${ep ? `<div class="vpn-peek-line"><span class="vpn-peek-k">Endpoint</span><span class="vpn-peek-v sk-sensitive">${esc(ep)}</span></div>` : ''}
          ${addr ? `<div class="vpn-peek-line"><span class="vpn-peek-k">Address</span><span class="vpn-peek-v sk-sensitive">${esc(addr)}</span></div>` : ''}
          ${dnsList.length ? `<div class="vpn-peek-line"><span class="vpn-peek-k">DNS</span><span class="vpn-peek-v sk-sensitive">${esc(dnsList.join(', '))}</span></div>` : ''}
          ${routeInfo.cidrs.length ? `<div class="vpn-peek-line"><span class="vpn-peek-k">Routes</span><span class="vpn-peek-v">${routeInfo.mode === 'full' ? 'Full tunnel (0.0.0.0/0)' : `${routeInfo.cidrs.length} CIDR${routeInfo.cidrs.length === 1 ? '' : 's'}`}</span></div>` : ''}
          ${failed ? `<div class="vpn-peek-line is-err"><span class="vpn-peek-k">Error</span><span class="vpn-peek-v">${esc(t.lastError)}</span></div>` : ''}
        </div>`
        : '';

    return `
      <div class="vpn-tunnel-wrap">
        <div class="vpn-tunnel-row sk-row is-leaf is-tall has-icon ${isSelected ? 'selected' : ''} ${isConnected ? 'is-connected' : ''} ${failed ? 'is-failed' : ''}" data-vpn-select="${esc(t.id)}" title="${esc(t.name)} · ${esc(t.protocolLabel || tag)} (${esc(t.status)})${esc(toggleHint)}">
          <span class="sk-slot vpn-dot ${esc(st)}" aria-hidden="true"></span>
          <span class="sk-row-icon" aria-hidden="true">${ci('shield')}</span>
          <button type="button" class="vpn-tunnel-main">
            <span class="tree-name">${esc(t.name)}</span>
            ${
              routeBadge || sub
                ? `<span class="vpn-tunnel-sub-line">${routeBadge}${sub ? `<span class="vpn-tunnel-sub sk-sensitive">${esc(sub)}</span>` : ''}</span>`
                : ''
            }
          </button>
          <span class="host-meta-tag${isConnected ? ' is-on' : ''}">${esc(tag)}</span>
          <span class="row-actions${isConnected ? ' is-pinned-action' : ''}">
            ${
              hasPeekData
                ? `<button type="button" class="row-action-btn" data-vpn-peek-row="${esc(t.id)}" title="${peekOpen ? 'Hide details' : 'Quick peek endpoint &amp; DNS'}" aria-label="Peek ${esc(t.name)}" aria-expanded="${peekOpen ? 'true' : 'false'}">${peekOpen ? VPN_ICONS.chevronDown : VPN_ICONS.chevronRight}</button>`
                : ''
            }
            ${
              vpnState.supported
                ? `<button type="button" class="row-action-btn${isConnected ? ' danger' : ''}" data-vpn-toggle-row="${esc(t.id)}" title="${isConnected ? 'Disconnect' : 'Connect'}" aria-label="${isConnected ? 'Disconnect' : 'Connect'} ${esc(t.name)}" ${vpnState.busyId === t.id ? 'disabled' : ''}>${isConnected ? VPN_ICONS.stop : VPN_ICONS.play}</button>`
                : ''
            }
          </span>
        </div>
        ${peekHtml}
      </div>
    `;
  }

  function renderVpnSidebarBody(container) {
    if (!vpnState.loaded && !vpnState.loading) {
      queueMicrotask(() => refresh({ silent: false, ensureMenuBar: true }));
    }

    const menuBarHtml =
      vpnState.menuBar?.supported && vpnState.tunnels.length > 0
        ? `
      <div class="ops-sub-footer">
        <span class="ops-sub-footer-title" title="Show or hide the VPN status icon in the top-right macOS Menu Bar">macOS Menu Bar</span>
        <div class="vpn-menubar-controls">
          <button type="button" id="btnVpnMenuBarToggle" class="btn-sm ${vpnState.menuBar.visible ? 'primary' : 'secondary'}" ${vpnState.menuBarBusy ? 'disabled' : ''} aria-pressed="${vpnState.menuBar.visible ? 'true' : 'false'}" title="Toggle VPN icon in top-right macOS Menu Bar">
            ${vpnState.menuBarBusy ? '…' : vpnState.menuBar.visible ? 'On' : 'Off'}
          </button>
          <button type="button" id="btnVpnMacSettings" class="icon-btn" title="Open macOS VPN Settings" aria-label="Open macOS VPN Settings">${VPN_ICONS.settings}</button>
        </div>
      </div>`
        : '';

    const inlinePanelHtml =
      vpnState.sidebarPanel === 'import_file'
        ? renderSidebarImportFileHtml()
        : vpnState.sidebarPanel === 'import_macos'
          ? renderSidebarImportMacHtml()
          : '';

    const q = vpnState.filter.trim().toLowerCase();
    const shownTunnels = q
      ? vpnState.tunnels.filter(
          (t) =>
            String(t.name || '').toLowerCase().includes(q) ||
            String(t.protocolLabel || protocolShortTag(t)).toLowerCase().includes(q) ||
            tunnelAddressText(t).toLowerCase().includes(q) ||
            tunnelEndpointText(t).toLowerCase().includes(q),
        )
      : vpnState.tunnels;

    const filterHtml =
      vpnState.tunnels.length > 4
        ? `
      <div class="ops-filter-bar">
        <div class="input-wrap"><input id="vpnFilterInput" type="text" placeholder="Filter tunnels…" value="${esc(vpnState.filter)}" autocomplete="off" spellcheck="false" aria-label="Filter VPN tunnels" /></div>
      </div>`
        : '';

    let listHtml = '';
    if (vpnState.loading && !vpnState.loaded) {
      listHtml = '<div class="sidebar-empty">Loading VPN profiles…</div>';
    } else if (vpnState.error) {
      listHtml = `
        <div class="ops-empty-card">
          <div style="color:var(--sk-git-deleted)">${esc(vpnState.error)}</div>
          <div class="ops-empty-actions"><button type="button" class="btn-sm secondary" id="btnVpnRetry">Retry</button></div>
        </div>`;
    } else if (vpnState.tunnels.length === 0) {
      listHtml = `
        <div class="ops-empty-card">
          <div class="ops-empty-title">No VPN profiles</div>
          <div>Import WireGuard (.conf) or OpenVPN (.ovpn) files, or link an existing macOS VPN.</div>
          <div class="ops-empty-actions">
            <button type="button" class="btn-sm primary" id="btnVpnEmptyImportFile">Import Profile</button>
            <button type="button" class="btn-sm secondary" id="btnVpnEmptyAdd">New</button>
            <button type="button" class="btn-sm secondary" id="btnVpnEmptyImportMac">macOS VPN</button>
          </div>
        </div>`;
    } else if (shownTunnels.length === 0) {
      listHtml = '<div class="sidebar-empty">No VPN profiles match this filter.</div>';
    } else {
      const isHighlighted = (t) =>
        t.state === 'connected' ||
        t.state === 'connecting' ||
        vpnState.busyId === t.id ||
        (t.state === 'disconnected' && Boolean(t.lastError));
      const activeGroup = shownTunnels.filter(isHighlighted);
      const restGroup = shownTunnels.filter((t) => !isHighlighted(t));

      const groupHeader = (id, label, count) => {
        const folded = vpnState.collapsedGroups.has(id);
        return `<button type="button" class="section-header" data-vpn-group="${id}" aria-expanded="${!folded}">
            <span class="tree-chevron">${folded ? VPN_ICONS.chevronRight : VPN_ICONS.chevronDown}</span>
            <span>${label}</span>
            <span class="section-count">${count}</span>
          </button>`;
      };
      if (activeGroup.length > 0 && restGroup.length > 0) {
        listHtml = `
          ${groupHeader('active', 'Active &amp; Alerts', activeGroup.length)}
          ${vpnState.collapsedGroups.has('active') ? '' : activeGroup.map(renderTunnelRowHtml).join('')}
          ${groupHeader('rest', 'Profiles', restGroup.length)}
          ${vpnState.collapsedGroups.has('rest') ? '' : restGroup.map(renderTunnelRowHtml).join('')}
        `;
      } else {
        listHtml = shownTunnels.map(renderTunnelRowHtml).join('');
      }
    }

    const unsupportedHtml =
      vpnState.loaded && !vpnState.supported
        ? '<div class="vpn-stale-banner is-info">VPN tunnel activation and Menu Bar integration are only supported on macOS.</div>'
        : '';

    const staleDnsHtml = vpnState.staleDns?.length
      ? `<div class="vpn-stale-banner" role="alert">
          <div class="vpn-stale-head">
            ${VPN_ICONS.warning}
            <span>Stale VPN DNS on ${esc(vpnState.staleDns.map((s) => s.service).join(', '))}</span>
          </div>
          <div class="vpn-stale-sub">
            DNS (<code>${esc([...new Set(vpnState.staleDns.flatMap((s) => s.servers))].join(', '))}</code>) remains while no tunnel is active.
          </div>
          <div class="vpn-stale-actions">
            <button type="button" class="btn-sm primary" id="btnVpnRepairDns" ${vpnState.repairBusy ? 'disabled' : ''}>${vpnState.repairBusy ? 'Repairing…' : 'Repair network'}</button>
          </div>
        </div>`
      : '';

    container.innerHTML = `
      ${unsupportedHtml}
      ${staleDnsHtml}
      ${filterHtml}
      ${inlinePanelHtml}
      <div id="vpnTunnelList" class="tree-list scroller">${listHtml}</div>
      ${menuBarHtml}
    `;

    const vpnFilter = document.getElementById('vpnFilterInput');
    if (vpnFilter) {
      vpnFilter.oninput = () => {
        vpnState.filter = vpnFilter.value;
        const caret = vpnFilter.selectionStart;
        rerenderSidebar();
        const refreshed = document.getElementById('vpnFilterInput');
        if (refreshed) {
          refreshed.focus();
          refreshed.setSelectionRange(caret, caret);
        }
      };
    }

    const mbBtn = document.getElementById('btnVpnMenuBarToggle');
    if (mbBtn) mbBtn.onclick = () => toggleMenuBarIcon();
    const macSetBtn = document.getElementById('btnVpnMacSettings');
    if (macSetBtn) macSetBtn.onclick = () => openMacOsSettings();
    const repairDnsBtn = document.getElementById('btnVpnRepairDns');
    if (repairDnsBtn) repairDnsBtn.onclick = () => repairNetwork();

    const retryBtn = document.getElementById('btnVpnRetry');
    if (retryBtn) retryBtn.onclick = () => refresh({ silent: false });
    const empImp = document.getElementById('btnVpnEmptyImportFile');
    if (empImp) empImp.onclick = () => openFileImportPanel();
    const empAdd = document.getElementById('btnVpnEmptyAdd');
    if (empAdd) empAdd.onclick = () => openNewTunnelEditor();
    const empMac = document.getElementById('btnVpnEmptyImportMac');
    if (empMac) empMac.onclick = () => openSystemImportPanel();

    const impForm = document.getElementById('vpnImportFileForm');
    if (impForm) {
      const closeImp = () => {
        vpnState.sidebarPanel = null;
        vpnState.importError = null;
        rerenderSidebar();
      };
      document.getElementById('vpnImportCancel').onclick = closeImp;
      document.getElementById('vpnImportCancelTop').onclick = closeImp;
      document.getElementById('vpnFileInput').onchange = (e) => {
        if (e.target.files?.length) importUploadedFiles(e.target.files);
      };
      const protoSel = document.getElementById('vpnImportProto');
      if (protoSel) {
        protoSel.onchange = () => {
          vpnState.importProtocol = protoSel.value;
        };
      }
      const pasteNameEl = document.getElementById('vpnPasteName');
      if (pasteNameEl) {
        pasteNameEl.oninput = () => {
          vpnState.importName = pasteNameEl.value;
        };
      }
      const pasteConfEl = document.getElementById('vpnPasteConf');
      if (pasteConfEl) {
        pasteConfEl.oninput = () => {
          vpnState.importConf = pasteConfEl.value;
        };
      }
      const ovwEl = document.getElementById('vpnImportOverwrite');
      if (ovwEl) {
        ovwEl.onchange = () => {
          vpnState.importOverwrite = Boolean(ovwEl.checked);
        };
      }
      impForm.onsubmit = async (e) => {
        e.preventDefault();
        const name = document.getElementById('vpnPasteName')?.value.trim() || '';
        const conf = document.getElementById('vpnPasteConf')?.value || '';
        const protoChoice = document.getElementById('vpnImportProto')?.value || 'auto';
        vpnState.importName = name;
        vpnState.importConf = conf;
        vpnState.importProtocol = protoChoice;
        if (!name || !conf.trim()) {
          vpnState.importError = 'Enter both a VPN name and configuration (.conf / .ovpn), or choose a file above.';
          rerenderSidebar();
          return;
        }
        vpnState.importBusy = true;
        vpnState.importError = null;
        rerenderSidebar();
        try {
          const res = await callTool('sidekick_vpn', {
            action: 'save',
            name,
            protocol: protoChoice === 'auto' ? undefined : protoChoice,
            confText: conf,
          });
          applySnapshot(res);
          vpnState.importName = '';
          vpnState.importConf = '';
          vpnState.importProtocol = 'auto';
          vpnState.sidebarPanel = null;
          if (res.saved) selectTunnel(res.saved);
          showToast(`Saved VPN "${name}"`);
        } catch (err) {
          vpnState.importError = err.message;
        } finally {
          vpnState.importBusy = false;
          rerenderChrome();
          rerenderSidebar();
        }
      };
    }

    const sysCancel = document.getElementById('vpnSysCancel');
    if (sysCancel) {
      sysCancel.onclick = () => {
        vpnState.sidebarPanel = null;
        rerenderSidebar();
      };
    }
    container.querySelectorAll('[data-vpn-imp-sys]').forEach((btn) => {
      btn.onclick = () => importFromSystem(btn.dataset.vpnImpSys);
    });

    const listEl = document.getElementById('vpnTunnelList');
    if (listEl) {
      const clearPendingSelect = () => {
        if (pendingSelectTimer) {
          clearTimeout(pendingSelectTimer);
          pendingSelectTimer = null;
        }
      };
      const triggerDoubleToggle = (id) => {
        clearPendingSelect();
        lastRowClick = null;
        lastDblToggle = { id, t: Date.now() };
        if (vpnState.supported) toggleTunnel(id, 'toggle');
      };
      listEl.onclick = (e) => {
        const groupBtn = e.target.closest('[data-vpn-group]');
        if (groupBtn) {
          const id = groupBtn.dataset.vpnGroup;
          if (!vpnState.collapsedGroups.delete(id)) vpnState.collapsedGroups.add(id);
          rerenderSidebar();
          return;
        }
        const peekBtn = e.target.closest('[data-vpn-peek-row]');
        if (peekBtn) {
          e.stopPropagation();
          clearPendingSelect();
          const pid = peekBtn.dataset.vpnPeekRow;
          if (vpnState.peekIds.has(pid)) vpnState.peekIds.delete(pid);
          else vpnState.peekIds.add(pid);
          rerenderSidebar();
          return;
        }
        const toggleBtn = e.target.closest('[data-vpn-toggle-row]');
        if (toggleBtn) {
          e.stopPropagation();
          clearPendingSelect();
          if (vpnState.supported) toggleTunnel(toggleBtn.dataset.vpnToggleRow, 'toggle');
          return;
        }
        const row = e.target.closest('[data-vpn-select]');
        if (!row) return;
        const id = row.dataset.vpnSelect;
        const t = vpnState.tunnels.find((x) => x.id === id);
        if (!t) return;
        if (e.detail === 0) {
          clearPendingSelect();
          lastRowClick = null;
          selectTunnel(t);
          return;
        }
        const now = Date.now();
        if (lastRowClick && lastRowClick.id === id && now - lastRowClick.t < 400) {
          triggerDoubleToggle(id);
          return;
        }
        clearPendingSelect();
        lastRowClick = { id, t: now };
        pendingSelectTimer = setTimeout(() => {
          pendingSelectTimer = null;
          lastRowClick = null;
          const cur = vpnState.tunnels.find((x) => x.id === id);
          if (cur) selectTunnel(cur);
        }, 240);
      };
      listEl.ondblclick = (e) => {
        if (e.target.closest('[data-vpn-peek-row]') || e.target.closest('[data-vpn-toggle-row]')) {
          return;
        }
        const row = e.target.closest('[data-vpn-select]');
        if (!row) return;
        const id = row.dataset.vpnSelect;
        if (lastDblToggle && lastDblToggle.id === id && Date.now() - lastDblToggle.t < 250) return;
        triggerDoubleToggle(id);
      };
    }
  }

  // ---- Main Workbench Pane: 2-Tier Studio + Route-Guard Rail ----
  function specRow(label, value, { mono = false, copy = false, sensitive = false } = {}) {
    if (value === null || value === undefined || value === '') return '';
    return `
      <div class="vpn-spec-row">
        <span class="vpn-spec-key">${esc(label)}</span>
        <span class="vpn-spec-val ${mono ? 'mono' : ''} ${sensitive ? 'sk-sensitive' : ''}">${esc(String(value))}</span>
        ${
          copy
            ? `<button type="button" class="icon-btn vpn-copy-btn" data-wg-copy="${esc(String(value))}" data-wg-copy-label="${esc(label)}" title="Copy ${esc(label)}" aria-label="Copy ${esc(label)}">${VPN_ICONS.copy}</button>`
            : ''
        }
      </div>
    `;
  }

  function renderEditorWorkbench(d, isNew) {
    const isOpenVpn = d.protocol === 'openvpn';
    const detachSysNotice =
      !isNew && !d.hasConf && d.scutilService
        ? `<div class="vpn-notice-strip is-warn">Saving a local configuration will switch "${esc(d.name)}" from macOS Network Settings (<code>scutil</code>) to standalone Sidekick management.</div>`
        : '';

    const formHtml = `
      <form id="wgEditorForm" class="vpn-editor-panel" novalidate>
        <div class="vpn-panel">
          <div class="vpn-panel-head">
            <span>${isNew ? 'Create New VPN Profile' : !d.hasConf && d.scutilService ? `Attach Config: ${esc(d.name)}` : `Edit Configuration: ${esc(d.name)}`}</span>
            <span class="host-meta-tag">${isOpenVpn ? '.ovpn' : '.conf'}</span>
          </div>
          ${detachSysNotice}
          <div class="wg-editor-fields">
            <div class="vpn-editor-meta-grid">
              <div class="hosts-field">
                <label for="wgEditProtocol">VPN Type</label>
                <div class="input-wrap">
                  <select id="wgEditProtocol" ${!isNew && d.id ? 'disabled' : ''}>
                    <option value="wireguard" ${!isOpenVpn ? 'selected' : ''}>WireGuard (.conf)</option>
                    <option value="openvpn" ${isOpenVpn ? 'selected' : ''}>OpenVPN (.ovpn)</option>
                  </select>
                </div>
              </div>
              <div class="hosts-field">
                <label for="wgEditName">Name</label>
                <div class="input-wrap">
                  <input id="wgEditName" type="text" placeholder="${isOpenVpn ? 'office-ovpn' : 'office-wg'}" value="${esc(d.name)}" autocomplete="off" spellcheck="false" required />
                </div>
              </div>
            </div>
            ${
              !isOpenVpn && d.publicKey
                ? `
            <div class="hosts-field">
              <label for="wgEditPub">Public key</label>
              <div class="input-wrap">
                <input id="wgEditPub" class="sk-sensitive" type="text" value="${esc(d.publicKey)}" readonly />
              </div>
            </div>`
                : ''
            }
            ${
              isOpenVpn
                ? `
            <div class="vpn-editor-meta-grid">
              <div class="hosts-field">
                <label for="wgEditUser">Username (optional, auth-user-pass)</label>
                <div class="input-wrap">
                  <input id="wgEditUser" class="sk-sensitive" type="text" placeholder="vpn-user" value="${esc(d.username || '')}" autocomplete="off" spellcheck="false" />
                </div>
              </div>
              <div class="hosts-field">
                <label for="wgEditPass">Password (macOS Keychain)</label>
                <div class="input-wrap">
                  <input id="wgEditPass" type="password" placeholder="${d.hasPassword && !d.clearAuth ? '•••••••• (saved in Keychain — leave blank to keep)' : 'Password'}" value="${esc(d.password || '')}" autocomplete="new-password" />
                </div>
                ${
                  d.hasPassword
                    ? `<label class="hosts-check" style="margin-top:4px"><input id="wgEditClearPass" type="checkbox" ${d.clearAuth ? 'checked' : ''} /><span>Remove saved credentials from Keychain</span></label>`
                    : ''
                }
              </div>
            </div>`
                : ''
            }
            <div class="hosts-field">
              <label for="wgEditConf">Configuration (${isOpenVpn ? '.ovpn' : '.conf'})</label>
              <textarea id="wgEditConf" class="wg-conf-editor sk-sensitive" spellcheck="false" required>${esc(d.confText)}</textarea>
            </div>
            ${vpnState.editorError ? `<div class="hosts-error" role="alert">${esc(vpnState.editorError)}</div>` : ''}
            <div class="hosts-form-actions">
              <button type="submit" class="btn-sm primary" ${vpnState.editorBusy ? 'disabled' : ''}>${vpnState.editorBusy ? 'Saving…' : 'Save'}</button>
              <button type="button" class="btn-sm secondary" id="wgEditCancel">Cancel</button>
            </div>
          </div>
        </div>
      </form>
    `;

    const guardHtml = `
      <aside class="vpn-guard-rail">
        <div class="vpn-guard-head">
          <span>Security &amp; Storage</span>
          <span class="host-meta-tag is-on">KEYCHAIN</span>
        </div>
        <div class="vpn-guard-box">
          <div class="vpn-guard-label">Credential Handling</div>
          <div class="vpn-guard-note">
            ${
              isOpenVpn
                ? 'Configuration and optional auth-user-pass secrets are stored encrypted in macOS Keychain. Unsafe script directives are blocked on save.'
                : 'Private keys and full .conf payloads are stored in macOS Keychain rather than plaintext JSON.'
            }
          </div>
        </div>
        <div class="vpn-guard-box">
          <div class="vpn-guard-label">Tunnel Engine</div>
          <div class="vpn-guard-kv">
            <span>Mode</span>
            <span class="mono">${isOpenVpn ? 'openvpn' : 'wg-quick'}</span>
          </div>
          <div class="vpn-guard-kv">
            <span>Stale DNS</span>
            <span class="${vpnState.staleDns?.length ? 'is-warn' : 'is-ok'}">${vpnState.staleDns?.length ? `${vpnState.staleDns.length} service(s)` : 'Clean'}</span>
          </div>
        </div>
      </aside>
    `;

    return `
      <div class="vpn-workbench">
        <div class="vpn-wb-tier1">
          <div class="vpn-segmented" role="tablist" aria-label="VPN editor mode">
            <button type="button" class="vpn-tab" disabled>Overview</button>
            <button type="button" class="vpn-tab" disabled>Routing &amp; DNS</button>
            <button type="button" class="vpn-tab is-active" aria-selected="true">Config (${isOpenVpn ? '.ovpn' : '.conf'})</button>
          </div>
          <div class="vpn-wb-actions">
            <span class="host-meta-tag">${isNew ? 'New Profile' : 'Editing'}</span>
          </div>
        </div>
        <div class="vpn-wb-grid${vpnState.inspectorOpen ? '' : ' is-rail-collapsed'}">
          <div class="vpn-wb-main scroller">${formHtml}</div>
          ${vpnState.inspectorOpen ? guardHtml : ''}
        </div>
      </div>
    `;
  }

  /** Saved servers and databases whose address is inside this tunnel's routes. */
  function renderNeedsPanelHtml(tunnel) {
    if (tunnel.protocol !== 'wireguard') return '';
    const found = targetsBehindRoutes(getNetworkTargets(), classifyRouting(tunnel).cidrs.map((c) => c.cidr));
    if (!found.length) return '';
    return `
      <section class="vpn-panel">
        <div class="vpn-panel-head"><span>Needs This VPN <span class="sk-count">${found.length}</span></span></div>
        ${found
          .map(
            (t) => `<button type="button" class="vpn-need-row" data-vpn-need="${esc(t.view)}">
              ${ci(t.icon)}<span class="vpn-need-name">${esc(t.name)}</span><span class="vpn-need-addr sk-sensitive">${esc(t.address)}</span>
            </button>`,
          )
          .join('')}
      </section>`;
  }

  function renderOverviewMainHtml(tunnel, selectedPeerIdx) {
    let ifacePanelHtml = '';
    if (tunnel.hasConf && tunnel.protocol === 'openvpn' && tunnel.openvpn) {
      const ov = tunnel.openvpn;
      ifacePanelHtml = `
        <section class="vpn-panel">
          <div class="vpn-panel-head">
            <span>OpenVPN Interface &amp; Profile</span>
            <span class="host-meta-tag mono">${esc((ov.proto || 'udp').toUpperCase())} · ${esc(ov.dev || 'tun')}</span>
          </div>
          <div class="vpn-spec-list">
            ${specRow('Protocol', 'OpenVPN (.ovpn)')}
            ${specRow('Remote(s)', (ov.remotes || []).join(', '), { mono: true, copy: true, sensitive: true })}
            ${specRow('Transport', ov.proto || 'udp', { mono: true })}
            ${specRow('Device', ov.dev || 'tun', { mono: true })}
            ${specRow('Cipher', ov.cipher, { mono: true })}
            ${specRow('Auth digest', ov.auth, { mono: true })}
            ${ov.inlineBlocks?.length ? specRow('Embedded blocks', ov.inlineBlocks.join(', '), { mono: true }) : ''}
            ${ov.needsUserPass ? specRow('Credentials', ov.hasAuth ? `Saved in Keychain (${ov.username || 'user'})` : 'Required (click Edit to set)', { sensitive: true }) : ''}
          </div>
        </section>
      `;
    } else if (tunnel.hasConf && tunnel.interface) {
      const iface = tunnel.interface;
      ifacePanelHtml = `
        <section class="vpn-panel">
          <div class="vpn-panel-head">
            <span>Interface · Local Identity</span>
            ${iface.mtu ? `<span class="host-meta-tag mono">MTU ${esc(String(iface.mtu))}</span>` : ''}
          </div>
          <div class="vpn-spec-list">
            ${specRow('Public key', iface.publicKey, { mono: true, copy: true, sensitive: true })}
            ${specRow('Addresses', (iface.addresses || []).join(', '), { mono: true, copy: true, sensitive: true })}
            ${specRow('DNS servers', (iface.dns || []).join(', '), { mono: true, copy: true, sensitive: true })}
            ${specRow('Listen port', iface.listenPort, { mono: true })}
          </div>
        </section>
      `;
    } else {
      const protoLabel = tunnel.protocolLabel || protocolShortTag(tunnel);
      ifacePanelHtml = `
        <section class="vpn-panel">
          <div class="vpn-panel-head">
            <span>macOS System VPN</span>
            <span class="host-meta-tag">${esc(protoLabel)}</span>
          </div>
          <div class="vpn-spec-list">
            ${specRow('Protocol', protoLabel)}
            ${specRow('Engine', `macOS scutil (${tunnel.scutilSubtype || 'NetworkExtension'})`)}
            ${specRow('Service name', tunnel.scutilService || tunnel.name, { mono: true, copy: true })}
            ${specRow('Service UUID', tunnel.scutilUuid || '', { mono: true, sensitive: true })}
            ${specRow('Last change', tunnel.lastStatusChange || '')}
          </div>
          <div class="vpn-panel-note">Credentials and routing are managed by macOS Network Settings. Toggle directly from Sidekick or the macOS Menu Bar.</div>
        </section>
      `;
    }

    const peers = Array.isArray(tunnel.peers) ? tunnel.peers : [];
    const peersPanelHtml =
      peers.length > 0
        ? `
        <section class="vpn-panel">
          <div class="vpn-panel-head">
            <span>Peers <span class="sk-count">${peers.length}</span></span>
            <span class="vpn-panel-hint">Select peer to inspect routes &amp; keys</span>
          </div>
          <div class="vpn-peer-list">
            ${peers
              .map((peer, idx) => {
                const isSel = idx === selectedPeerIdx;
                const cidrs = Array.isArray(peer.allowedIPs) ? peer.allowedIPs : [];
                const isFull = cidrs.some(isDefaultRouteCidr);
                return `
                  <button type="button" class="vpn-peer-row${isSel ? ' selected' : ''}" data-vpn-peer-idx="${idx}">
                    <div class="vpn-peer-top">
                      <span class="vpn-peer-title">Peer${peers.length > 1 ? ` #${idx + 1}` : ''}</span>
                      <span class="vpn-peer-badges">
                        ${peer.hasPresharedKey ? '<span class="host-meta-tag">PSK</span>' : ''}
                        <span class="vpn-route-tag is-${isFull ? 'full' : 'split'}">${isFull ? 'FULL' : `${cidrs.length} CIDR${cidrs.length === 1 ? '' : 's'}`}</span>
                      </span>
                    </div>
                    <div class="vpn-peer-sub sk-sensitive">
                      ${esc(peer.endpoint || 'No endpoint')}${peer.persistentKeepalive ? ` · keepalive ${esc(String(peer.persistentKeepalive))}s` : ''}
                    </div>
                  </button>
                `;
              })
              .join('')}
          </div>
        </section>
      `
        : '';

    return `${ifacePanelHtml}${renderNeedsPanelHtml(tunnel)}${peersPanelHtml}`;
  }

  function renderRoutesMainHtml(tunnel) {
    const routeInfo = classifyRouting(tunnel);
    const dnsList = tunnelDnsList(tunnel);
    const routesRowsHtml =
      routeInfo.cidrs.length > 0
        ? routeInfo.cidrs
            .map((r) => {
              const isAll = isDefaultRouteCidr(r.cidr);
              return `
              <div class="vpn-route-row">
                <span class="vpn-route-cidr sk-sensitive">${esc(r.cidr)}</span>
                <span class="vpn-route-target sk-sensitive">${esc(r.endpoint || `Peer #${r.peerIdx + 1}`)}</span>
                <span class="vpn-route-scope ${isAll ? 'is-full' : 'is-split'}">${isAll ? 'All Traffic' : 'Subnet / VPC'}</span>
                <button type="button" class="icon-btn vpn-copy-btn" data-wg-copy="${esc(r.cidr)}" data-wg-copy-label="CIDR" title="Copy CIDR" aria-label="Copy CIDR">${VPN_ICONS.copy}</button>
              </div>
            `;
            })
            .join('')
        : `<div class="vpn-panel-note">${tunnel.engine === 'scutil' ? 'Routes are managed by macOS Network Settings.' : 'No AllowedIPs or remote routes configured yet.'}</div>`;

    const staleBlockHtml = vpnState.staleDns?.length
      ? `
        <div class="vpn-notice-strip is-warn">
          <span>Stale VPN DNS detected on <strong>${esc(vpnState.staleDns.map((s) => s.service).join(', '))}</strong> (<code>${esc([...new Set(vpnState.staleDns.flatMap((s) => s.servers))].join(', '))}</code>).</span>
          <button type="button" class="btn-sm primary" id="wgBtnTabRepairDns" ${vpnState.repairBusy ? 'disabled' : ''}>${vpnState.repairBusy ? 'Repairing…' : 'Repair network'}</button>
        </div>`
      : '';

    return `
      <section class="vpn-panel">
        <div class="vpn-panel-head">
          <span>${tunnel.protocol === 'openvpn' ? 'Remote Gateways' : 'Allowed IPs &amp; Split-Tunnel Routes'} <span class="sk-count">${routeInfo.cidrs.length}</span></span>
          <span class="vpn-route-tag is-${routeInfo.mode}">${routeInfo.label}</span>
        </div>
        <div class="vpn-route-table">
          ${routeInfo.cidrs.length ? '<div class="vpn-route-row is-head"><span>CIDR / Remote</span><span>Target</span><span>Scope</span><span></span></div>' : ''}
          ${routesRowsHtml}
        </div>
      </section>
      <section class="vpn-panel">
        <div class="vpn-panel-head">
          <span>DNS &amp; Privilege Posture</span>
          <span class="host-meta-tag${vpnState.staleDns?.length ? ' is-warn' : ' is-on'}">${vpnState.staleDns?.length ? 'STALE DNS' : 'CLEAN'}</span>
        </div>
        ${staleBlockHtml}
        <div class="vpn-spec-list">
          ${specRow('VPN DNS', dnsList.length ? dnsList.join(', ') : 'System default', { mono: dnsList.length > 0, copy: dnsList.length > 0, sensitive: dnsList.length > 0 })}
          ${specRow('Engine', engineDisplayLabel(tunnel), { mono: true })}
          ${
            tunnel.protocol !== 'openvpn'
              ? specRow(
                  'Root helper',
                  vpnState.rootHelperInstalled
                    ? `Installed (${vpnState.rootHelperPaths?.helper || 'sidekick-wg-root'})`
                    : 'Not installed (password prompt on WireGuard up)',
                  { mono: vpnState.rootHelperInstalled },
                )
              : ''
          }
        </div>
        ${
          vpnState.rootHelperInstalled && tunnel.protocol !== 'openvpn'
            ? `<div class="vpn-panel-note">
                Any admin-user process can invoke the root helper (<code>${esc(vpnState.rootHelperPaths?.helper || '')}</code>) via sudoers (<code>${esc(vpnState.rootHelperPaths?.sudoers || '')}</code>) with a validated WireGuard config.
                <button type="button" class="btn-sm secondary" id="wgBtnRemoveHelper" style="margin-left:8px">Remove helper</button>
              </div>`
            : ''
        }
      </section>
    `;
  }

  function renderConfigPreviewMainHtml(tunnel) {
    const canEdit = tunnel.hasConf || tunnel.protocol === 'wireguard' || tunnel.protocol === 'openvpn';
    const cached = vpnState.confPreviewCache[tunnel.id];
    if (tunnel.hasConf && !cached) {
      queueMicrotask(() => loadConfPreview(tunnel.id));
    }

    let bodyHtml = '';
    if (!tunnel.hasConf) {
      bodyHtml = `
        <div class="vpn-panel-note">
          This profile is linked to macOS Network Settings (<code>scutil</code>) and does not store a local <code>.conf</code> / <code>.ovpn</code> file in Sidekick.
          ${canEdit ? `<div style="margin-top:10px"><button type="button" class="btn-sm primary" id="wgBtnConfStartEdit">Attach Local Config</button></div>` : ''}
        </div>
      `;
    } else if (cached?.loading) {
      bodyHtml = '<div class="vpn-panel-note">Loading configuration from macOS Keychain…</div>';
    } else if (cached?.error) {
      bodyHtml = `<div class="vpn-notice-strip is-err">${esc(cached.error)}</div>`;
    } else {
      const text = cached?.confText || '';
      bodyHtml = `<pre class="vpn-conf-preview sk-sensitive scroller">${esc(text || '(Empty configuration)')}</pre>`;
    }

    return `
      <section class="vpn-panel">
        <div class="vpn-panel-head">
          <span>Stored Configuration (${tunnel.protocol === 'openvpn' ? '.ovpn' : '.conf'})</span>
          <div style="display:flex;gap:6px">
            ${tunnel.hasConf && cached?.confText ? `<button type="button" class="btn-sm secondary" data-wg-copy="${esc(cached.confText)}" data-wg-copy-label="config">Copy</button>` : ''}
            ${canEdit ? `<button type="button" class="btn-sm primary" id="wgBtnConfEdit">${!tunnel.hasConf && tunnel.scutilService ? 'Attach Config' : 'Edit Config'}</button>` : ''}
          </div>
        </div>
        ${bodyHtml}
      </section>
    `;
  }

  function renderGuardRailHtml(tunnel, selectedPeerIdx) {
    const routeInfo = classifyRouting(tunnel);
    const peers = Array.isArray(tunnel.peers) ? tunnel.peers : [];
    const peer = peers[selectedPeerIdx] || peers[0] || null;
    const dnsList = tunnelDnsList(tunnel);

    let focusBoxHtml = '';
    if (peer) {
      const cidrs = Array.isArray(peer.allowedIPs) ? peer.allowedIPs : [];
      focusBoxHtml = `
        <div class="vpn-guard-box">
          <div class="vpn-guard-head-inline">
            <span class="vpn-guard-label">Peer${peers.length > 1 ? ` #${selectedPeerIdx + 1}` : ''} Key &amp; Routes</span>
            <button type="button" class="icon-btn vpn-copy-btn" data-wg-copy="${esc(peer.publicKey || '')}" data-wg-copy-label="Peer public key" title="Copy peer public key" aria-label="Copy peer public key">${VPN_ICONS.copy}</button>
          </div>
          <div class="vpn-guard-mono sk-sensitive">${esc(peer.publicKey || '—')}</div>
          <div class="vpn-guard-kv"><span>Endpoint</span><span class="mono sk-sensitive">${esc(peer.endpoint || '—')}</span></div>
          <div class="vpn-guard-kv"><span>Keepalive</span><span class="mono">${peer.persistentKeepalive ? `${esc(String(peer.persistentKeepalive))}s` : 'Off'}</span></div>
          <div class="vpn-guard-kv"><span>Preshared key</span><span class="${peer.hasPresharedKey ? 'is-ok' : ''}">${peer.hasPresharedKey ? 'Enabled' : 'None'}</span></div>
          ${
            cidrs.length
              ? `<div class="vpn-guard-cidrs">
                  ${cidrs
                    .map((c) => {
                      const isAll = isDefaultRouteCidr(c);
                      return `<div class="vpn-guard-cidr-row"><span class="mono sk-sensitive">${esc(c)}</span><span class="vpn-route-scope ${isAll ? 'is-full' : 'is-split'}">${isAll ? 'All' : 'Subnet'}</span></div>`;
                    })
                    .join('')}
                </div>`
              : ''
          }
        </div>
      `;
    } else if (tunnel.protocol === 'openvpn' && tunnel.openvpn) {
      const ov = tunnel.openvpn;
      focusBoxHtml = `
        <div class="vpn-guard-box">
          <div class="vpn-guard-label">OpenVPN Security</div>
          <div class="vpn-guard-kv"><span>Cipher</span><span class="mono">${esc(ov.cipher || 'default')}</span></div>
          <div class="vpn-guard-kv"><span>Auth</span><span class="mono">${esc(ov.auth || 'default')}</span></div>
          <div class="vpn-guard-kv"><span>Keychain auth</span><span class="${ov.hasAuth ? 'is-ok' : ''}">${ov.needsUserPass ? (ov.hasAuth ? 'Saved' : 'Missing') : 'Not required'}</span></div>
        </div>
      `;
    } else {
      focusBoxHtml = `
        <div class="vpn-guard-box">
          <div class="vpn-guard-label">System Profile</div>
          <div class="vpn-guard-note">Managed via macOS <code>scutil</code>. Routing and credentials live in macOS Network Settings.</div>
        </div>
      `;
    }

    const badgeClass = vpnState.staleDns?.length
      ? 'is-warn'
      : routeInfo.mode === 'full'
        ? 'is-warn'
        : 'is-on';
    const badgeText = vpnState.staleDns?.length ? 'DNS ALERT' : routeInfo.label;

    return `
      <aside class="vpn-guard-rail">
        <div class="vpn-guard-head">
          <span>Route &amp; Security Guard</span>
          <span class="host-meta-tag ${badgeClass}">${esc(badgeText)}</span>
        </div>
        ${focusBoxHtml}
        <div class="vpn-guard-box">
          <div class="vpn-guard-label">DNS &amp; System Helper</div>
          <div class="vpn-guard-kv"><span>DNS override</span><span class="mono sk-sensitive">${esc(dnsList.length ? dnsList.join(', ') : 'System')}</span></div>
          <div class="vpn-guard-kv"><span>Stale DNS</span><span class="${vpnState.staleDns?.length ? 'is-warn' : 'is-ok'}">${vpnState.staleDns?.length ? `${vpnState.staleDns.length} service(s)` : 'Clean'}</span></div>
          ${
            tunnel.protocol !== 'openvpn'
              ? `<div class="vpn-guard-kv"><span>Root helper</span><span class="${vpnState.rootHelperInstalled ? 'is-ok' : ''}">${vpnState.rootHelperInstalled ? 'Active' : 'Prompt'}</span></div>`
              : ''
          }
          ${
            vpnState.staleDns?.length
              ? `<button type="button" class="btn-sm primary" id="wgBtnRailRepairDns" style="width:100%;margin-top:6px" ${vpnState.repairBusy ? 'disabled' : ''}>${vpnState.repairBusy ? 'Repairing…' : 'Repair DNS'}</button>`
              : ''
          }
          ${
            vpnState.rootHelperInstalled && tunnel.protocol !== 'openvpn'
              ? `<button type="button" class="btn-sm secondary" id="wgBtnRailRemoveHelper" style="width:100%;margin-top:6px">Remove root helper</button>`
              : ''
          }
        </div>
      </aside>
    `;
  }

  function renderVpnTabBody(tab, body) {
    body.classList.add('vpn-mode');

    const isEditingThisTab =
      vpnState.editorDraft &&
      ((vpnState.editorMode === 'new' && tab.vpnId === '__new__') ||
        (vpnState.editorMode === 'edit' &&
          (tab.vpnId === vpnState.editorDraft.id || tab.vpnId === vpnState.editorTabId)));

    // Edit / New VPN Profile Mode
    if (isEditingThisTab) {
      const d = vpnState.editorDraft;
      const isNew = vpnState.editorMode === 'new';
      body.innerHTML = renderEditorWorkbench(d, isNew);

      const editNameEl = document.getElementById('wgEditName');
      if (editNameEl) {
        editNameEl.oninput = () => {
          vpnState.editorDraft.name = editNameEl.value;
        };
      }
      const editConfEl = document.getElementById('wgEditConf');
      if (editConfEl) {
        editConfEl.oninput = () => {
          vpnState.editorDraft.confText = editConfEl.value;
        };
      }
      const editUserEl = document.getElementById('wgEditUser');
      if (editUserEl) {
        editUserEl.oninput = () => {
          vpnState.editorDraft.username = editUserEl.value;
        };
      }
      const editPassEl = document.getElementById('wgEditPass');
      if (editPassEl) {
        editPassEl.oninput = () => {
          vpnState.editorDraft.password = editPassEl.value;
        };
      }
      const editClearPassEl = document.getElementById('wgEditClearPass');
      if (editClearPassEl) {
        editClearPassEl.onchange = () => {
          vpnState.editorDraft.clearAuth = Boolean(editClearPassEl.checked);
        };
      }

      const editProtoEl = document.getElementById('wgEditProtocol');
      if (editProtoEl && isNew) {
        editProtoEl.onchange = async () => {
          const nextProto = editProtoEl.value;
          const prevName = document.getElementById('wgEditName')?.value || '';
          try {
            const draft = await callTool('sidekick_vpn', {
              action: 'new_draft',
              protocol: nextProto,
            });
            vpnState.editorDraft = {
              id: null,
              name: prevName,
              protocol: draft.protocol || nextProto,
              publicKey: draft.publicKey || '',
              confText: draft.confText || '',
              username: '',
              password: '',
              hasPassword: false,
              clearAuth: false,
              hasConf: true,
              scutilService: null,
            };
            vpnState.editorError = null;
            rerenderViewer();
          } catch (err) {
            showToast(err.message, 'error');
          }
        };
      }

      document.getElementById('wgEditCancel').onclick = () => {
        const wasNew = vpnState.editorMode === 'new';
        vpnState.editorMode = null;
        vpnState.editorTabId = null;
        vpnState.editorDraft = null;
        vpnState.editorError = null;
        if (wasNew) closeVpnTabById('__new__');
        else rerenderViewer();
      };

      document.getElementById('wgEditorForm').onsubmit = async (e) => {
        e.preventDefault();
        const name = document.getElementById('wgEditName')?.value.trim() || '';
        const confText = document.getElementById('wgEditConf')?.value || '';
        const protocol = document.getElementById('wgEditProtocol')?.value || d.protocol || 'wireguard';
        const username = document.getElementById('wgEditUser')?.value.trim() || '';
        const password = document.getElementById('wgEditPass')?.value || '';
        const clearAuth = Boolean(document.getElementById('wgEditClearPass')?.checked);
        vpnState.editorDraft.name = name;
        vpnState.editorDraft.confText = confText;
        vpnState.editorDraft.protocol = protocol;
        vpnState.editorDraft.username = username;
        vpnState.editorDraft.password = password;
        vpnState.editorDraft.clearAuth = clearAuth;
        if (!name) {
          vpnState.editorError = 'VPN profile name is required.';
          rerenderViewer();
          return;
        }
        const editId = vpnState.editorDraft.id || null;
        vpnState.editorBusy = true;
        vpnState.editorError = null;
        rerenderViewer();
        try {
          const res = await callTool('sidekick_vpn', {
            action: 'save',
            id: editId || undefined,
            name,
            protocol,
            confText,
            username: protocol === 'openvpn' ? username : undefined,
            password: protocol === 'openvpn' && password ? password : undefined,
            clearAuth: protocol === 'openvpn' && clearAuth ? true : undefined,
          });
          applySnapshot(res);
          const wasNew = !editId;
          vpnState.editorMode = null;
          vpnState.editorTabId = null;
          vpnState.editorDraft = null;
          if (editId) delete vpnState.confPreviewCache[editId];
          if (wasNew) closeVpnTabById('__new__');
          if (res.saved) selectTunnel(res.saved);
          showToast(`Saved VPN "${name}"`);
        } catch (err) {
          vpnState.editorError = err.message;
        } finally {
          vpnState.editorBusy = false;
          rerenderChrome();
          rerenderSidebar();
          rerenderViewer();
        }
      };
      return;
    }

    // VPN Profile Detail Workbench View
    const tunnel = vpnState.tunnels.find((t) => t.id === tab.vpnId) || null;
    if (!tunnel) {
      body.innerHTML = '<div class="sidebar-empty">VPN profile not found. Select a profile from the VPN sidebar.</div>';
      return;
    }

    const isBusy = vpnState.busyId === tunnel.id;
    const st = isBusy ? 'connecting' : tunnel.state;
    const failed = !isBusy && st === 'disconnected' && Boolean(tunnel.lastError);
    const statusLabel = isBusy
      ? 'Switching…'
      : st === 'connected'
        ? 'Active'
        : st === 'connecting'
          ? 'Activating'
          : failed
            ? 'Failed'
            : 'Inactive';
    const toggleBtnLabel = st === 'connected' || st === 'connecting' ? 'Deactivate' : 'Activate';
    const protoLabel = tunnel.protocolLabel || protocolShortTag(tunnel);
    const routeInfo = classifyRouting(tunnel);
    const addrText = tunnelAddressText(tunnel);

    const peers = Array.isArray(tunnel.peers) ? tunnel.peers : [];
    const rawPeerIdx = vpnState.selectedPeerByTunnel[tunnel.id] ?? 0;
    const selectedPeerIdx = rawPeerIdx >= 0 && rawPeerIdx < peers.length ? rawPeerIdx : 0;

    const confirmDelHtml =
      vpnState.confirmDeleteId === tunnel.id
        ? `
      <div class="inline-confirm" style="margin:0">
        <div>Delete VPN "${esc(tunnel.name)}" from Sidekick and remove its stored Keychain configuration?</div>
        <div class="inline-confirm-actions">
          <button type="button" class="btn-sm danger" id="wgConfirmDelYes">Delete VPN</button>
          <button type="button" class="btn-sm secondary" id="wgConfirmDelNo">Cancel</button>
        </div>
      </div>`
        : '';

    const engineNoticeHtml =
      tunnel.engine === 'needs_conf'
        ? `<div class="vpn-notice-strip is-warn">This profile has no local config saved in Sidekick and is not currently linked to an active macOS VPN service. Click <strong>Edit</strong> or <strong>Import</strong> to attach a <code>.conf</code> / <code>.ovpn</code> file.</div>`
        : tunnel.engine === 'unlinked'
          ? `<div class="vpn-notice-strip is-warn">Standalone WireGuard config saved in macOS Keychain. Install Homebrew (<code>brew install wireguard-tools</code>) to activate it directly from Sidekick.</div>`
          : tunnel.engine === 'unlinked_openvpn'
            ? `<div class="vpn-notice-strip is-warn">OpenVPN profile saved in macOS Keychain. Install OpenVPN CLI (<code>brew install openvpn</code>) to activate standalone <code>.ovpn</code> profiles directly from Sidekick.</div>`
            : '';

    const errorStripHtml = failed
      ? `<div class="vpn-notice-strip is-err" role="alert"><strong>Last error:</strong> ${esc(tunnel.lastError)}</div>`
      : '';

    const exportExt = tunnel.protocol === 'openvpn' ? '.ovpn' : '.conf';
    const canEdit = tunnel.hasConf || tunnel.protocol === 'wireguard' || tunnel.protocol === 'openvpn';
    const editBtnLabel = !tunnel.hasConf && tunnel.scutilService ? 'Attach Config' : 'Edit';

    const mode = vpnState.activeTabMode || 'overview';
    const mainBodyHtml =
      mode === 'routes'
        ? renderRoutesMainHtml(tunnel)
        : mode === 'config'
          ? renderConfigPreviewMainHtml(tunnel)
          : renderOverviewMainHtml(tunnel, selectedPeerIdx);

    const routeTagHtml =
      tunnel.protocol === 'wireguard' && routeInfo.mode !== 'none'
        ? `<span class="vpn-route-tag is-${routeInfo.mode}">${routeInfo.label}</span>`
        : '';

    body.innerHTML = `
      <div class="vpn-workbench">
        <div class="vpn-wb-tier1">
          <div class="vpn-segmented" role="tablist" aria-label="VPN view mode">
            <button type="button" class="vpn-tab ${mode === 'overview' ? 'is-active' : ''}" data-vpn-tab-mode="overview" role="tab" aria-selected="${mode === 'overview'}">Overview</button>
            <button type="button" class="vpn-tab ${mode === 'routes' ? 'is-active' : ''}" data-vpn-tab-mode="routes" role="tab" aria-selected="${mode === 'routes'}">Routing &amp; DNS</button>
            <button type="button" class="vpn-tab ${mode === 'config' ? 'is-active' : ''}" data-vpn-tab-mode="config" role="tab" aria-selected="${mode === 'config'}">Config (${exportExt})</button>
          </div>
          <div class="vpn-wb-actions">
            <button type="button" class="btn-sm ${st === 'connected' ? 'danger' : 'primary'}" id="wgBtnToggle" ${isBusy || !vpnState.supported ? 'disabled' : ''}>${esc(toggleBtnLabel)}</button>
            ${canEdit ? `<button type="button" class="btn-sm secondary" id="wgBtnEdit">${esc(editBtnLabel)}</button>` : ''}
            ${tunnel.hasConf ? `<button type="button" class="btn-sm secondary" id="wgBtnExport">Export ${exportExt}</button>` : ''}
            <button type="button" class="btn-sm secondary" id="wgBtnDelete">Delete</button>
            <button type="button" class="icon-btn${vpnState.inspectorOpen ? ' is-active' : ''}" id="wgBtnInspector" title="${vpnState.inspectorOpen ? 'Hide Route &amp; Security Guard' : 'Show Route &amp; Security Guard'}" aria-label="Toggle Route &amp; Security Guard" aria-pressed="${vpnState.inspectorOpen ? 'true' : 'false'}">${VPN_ICONS.guard}</button>
          </div>
        </div>
        <div class="vpn-ctx-bar is-${esc(failed ? 'failed' : st)}">
          <span class="vpn-dot ${esc(failed ? 'failed' : st)}" aria-hidden="true"></span>
          <span class="wg-status-text ${esc(failed ? 'failed' : st)}">${esc(statusLabel)}</span>
          <span class="vpn-ctx-name">${esc(tunnel.name)}</span>
          <span class="host-meta-tag">${esc(protoLabel)} · ${esc(engineDisplayLabel(tunnel))}</span>
          ${routeTagHtml}
          <span class="vpn-ctx-meta">
            ${addrText ? `<span class="sk-sensitive">${esc(addrText)}</span>` : ''}${addrText && tunnel.lastStatusChange ? ' · ' : ''}${tunnel.lastStatusChange ? esc(tunnel.lastStatusChange) : ''}
          </span>
        </div>
        ${confirmDelHtml || errorStripHtml || engineNoticeHtml ? `<div class="vpn-wb-banners">${confirmDelHtml}${errorStripHtml}${engineNoticeHtml}</div>` : ''}
        <div class="vpn-wb-grid${vpnState.inspectorOpen ? '' : ' is-rail-collapsed'}">
          <div class="vpn-wb-main scroller">${mainBodyHtml}</div>
          ${vpnState.inspectorOpen ? renderGuardRailHtml(tunnel, selectedPeerIdx) : ''}
        </div>
      </div>
    `;

    document.getElementById('wgBtnToggle').onclick = () => toggleTunnel(tunnel.id, 'toggle');
    body.querySelectorAll?.('[data-vpn-need]').forEach((btn) => {
      btn.onclick = () => openView?.(btn.dataset.vpnNeed);
    });
    const editBtn = document.getElementById('wgBtnEdit');
    if (editBtn) editBtn.onclick = () => openEditTunnelEditor(tunnel.id);
    const confEditBtn = document.getElementById('wgBtnConfEdit') || document.getElementById('wgBtnConfStartEdit');
    if (confEditBtn) confEditBtn.onclick = () => openEditTunnelEditor(tunnel.id);
    const expBtn = document.getElementById('wgBtnExport');
    if (expBtn) expBtn.onclick = () => exportTunnel(tunnel.id);
    const inspBtn = document.getElementById('wgBtnInspector');
    if (inspBtn) {
      inspBtn.onclick = () => {
        vpnState.inspectorOpen = !vpnState.inspectorOpen;
        rerenderViewer();
      };
    }

    const repairBtns = [
      document.getElementById('wgBtnTabRepairDns'),
      document.getElementById('wgBtnRailRepairDns'),
    ].filter(Boolean);
    for (const btn of repairBtns) btn.onclick = () => repairNetwork();

    const removeHelperBtns = [
      document.getElementById('wgBtnRemoveHelper'),
      document.getElementById('wgBtnRailRemoveHelper'),
    ].filter(Boolean);
    for (const removeHelperBtn of removeHelperBtns) {
      removeHelperBtn.onclick = async () => {
        removeHelperBtn.disabled = true;
        try {
          const res = await callTool('sidekick_vpn', { action: 'remove_root_helper' });
          applySnapshot(res);
          showToast(
            res.removedRootHelper
              ? 'Removed root helper. Next WireGuard activation will ask for your password.'
              : 'Root helper was not installed.',
            res.removedRootHelper ? 'warning' : 'info',
          );
        } catch (err) {
          showToast(`Could not remove helper: ${err.message}`);
        } finally {
          rerenderViewer();
        }
      };
    }

    document.getElementById('wgBtnDelete').onclick = () => {
      vpnState.confirmDeleteId = tunnel.id;
      rerenderViewer();
    };

    const delYes = document.getElementById('wgConfirmDelYes');
    if (delYes) delYes.onclick = () => deleteTunnel(tunnel.id);
    const delNo = document.getElementById('wgConfirmDelNo');
    if (delNo) {
      delNo.onclick = () => {
        vpnState.confirmDeleteId = null;
        rerenderViewer();
      };
    }

    body.querySelectorAll('[data-vpn-tab-mode]').forEach((btn) => {
      btn.onclick = () => {
        vpnState.activeTabMode = btn.dataset.vpnTabMode;
        rerenderViewer();
      };
    });

    body.querySelectorAll('[data-vpn-peer-idx]').forEach((btn) => {
      btn.onclick = () => {
        vpnState.selectedPeerByTunnel[tunnel.id] = Number(btn.dataset.vpnPeerIdx) || 0;
        vpnState.inspectorOpen = true;
        rerenderViewer();
      };
    });

    body.onclick = async (e) => {
      const cp = e.target.closest('[data-wg-copy]');
      if (!cp) return;
      const label = cp.dataset.wgCopyLabel || 'value';
      try {
        await navigator.clipboard.writeText(cp.dataset.wgCopy);
        showToast(`Copied ${label} to clipboard`);
      } catch {
        showToast(cp.dataset.wgCopy);
      }
    };
  }

  return {
    getState: () => vpnState,
    needsStatusPolling: () => !vpnState.loaded || Boolean(vpnState.error) || vpnState.tunnels.length > 0,
    refresh,
    toggleTunnel,
    toggleMenuBarIcon,
    openNewTunnelEditor,
    getSidebarHeaderActionsHtml,
    bindSidebarHeaderActions,
    renderVpnSidebarBody,
    renderVpnTabBody,
    hasInlinePanel: () => Boolean(vpnState.sidebarPanel),
    closeInlinePanel: () => {
      vpnState.sidebarPanel = null;
      vpnState.importError = null;
      rerenderSidebar();
    },
  };
}
