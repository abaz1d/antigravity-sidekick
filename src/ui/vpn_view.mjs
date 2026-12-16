import { esc } from '../highlight.mjs';
import { arrayBufferToBase64 } from './hosts_sftp.mjs';
import { ci } from './codicons.mjs';

const VPN_ICONS = {
  importFile: ci('cloud-download'),
  importMac: ci('device-desktop'),
  settings: ci('settings-gear'),
  play: ci('play'),
  stop: ci('debug-stop'),
};

export function createVpnController({
  callTool,
  ICONS,
  showToast,
  openContextMenu,
  openVpnTabInWorkbench,
  closeVpnTabById,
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
    filter: '',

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
      followupTimers.push(
        setTimeout(() => refresh({ silent: true }), 650),
        setTimeout(() => refresh({ silent: true }), 1600),
        setTimeout(() => refresh({ silent: true }), 3000),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '');
      if (/Failed to fetch|NetworkError|ERR_NETWORK_CHANGED/i.test(msg)) {
        // The VPN interface route change reset Chromium's in-flight fetch right as the tunnel switched.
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
          <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--sk-text-muted);cursor:pointer">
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
            tunnelAddressText(t).toLowerCase().includes(q),
        )
      : vpnState.tunnels;

    const filterHtml =
      vpnState.tunnels.length > 5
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
      listHtml = shownTunnels
        .map((t) => {
          const isSelected = t.id === vpnState.selectedTunnelId;
          const isConnected = t.state === 'connected';
          const failed = vpnState.busyId !== t.id && t.state === 'disconnected' && Boolean(t.lastError);
          const st = vpnState.busyId === t.id ? 'connecting' : failed ? 'failed' : t.state;
          const tag = protocolShortTag(t);
          const sub = [tunnelAddressText(t) || t.protocolLabel || '', t.status && t.status !== 'disconnected' ? t.status : ''].filter(Boolean).join(' · ');
          const toggleHint = vpnState.supported
            ? ` · Double-click to ${isConnected ? 'disconnect' : 'connect'}`
            : '';
          return `
            <div class="vpn-tunnel-row ${isSelected ? 'selected' : ''} ${isConnected ? 'is-connected' : ''} ${failed ? 'is-failed' : ''}" data-vpn-select="${esc(t.id)}" title="${esc(t.name)} · ${esc(t.protocolLabel || tag)} (${esc(t.status)})${esc(toggleHint)}">
              <span class="vpn-dot ${esc(st)}" aria-hidden="true"></span>
              <button type="button" class="vpn-tunnel-main">
                <span class="tree-name">${esc(t.name)}</span>
                ${sub ? `<span class="vpn-tunnel-sub sk-sensitive">${esc(sub)}</span>` : ''}
              </button>
              <span class="host-meta-tag${isConnected ? ' is-on' : ''}">${esc(tag)}</span>
              ${
                vpnState.supported
                  ? `<span class="row-actions">
                      <button type="button" class="row-action-btn${isConnected ? ' danger' : ''}" data-vpn-toggle-row="${esc(t.id)}" title="${isConnected ? 'Disconnect' : 'Connect'}" aria-label="${isConnected ? 'Disconnect' : 'Connect'} ${esc(t.name)}" ${vpnState.busyId === t.id ? 'disabled' : ''}>${isConnected ? VPN_ICONS.stop : VPN_ICONS.play}</button>
                    </span>`
                  : ''
              }
            </div>
          `;
        })
        .join('');
    }

    const unsupportedHtml =
      vpnState.loaded && !vpnState.supported
        ? '<div class="wg-card-note wg-warn-box">VPN tunnel activation and Menu Bar integration are only supported on macOS.</div>'
        : '';

    const staleDnsHtml = vpnState.staleDns?.length
      ? `<div class="wg-card-note wg-warn-box" role="alert">
          DNS on ${esc(vpnState.staleDns.map((s) => s.service).join(', '))} is still set to your VPN's DNS
          (<code>${esc([...new Set(vpnState.staleDns.flatMap((s) => s.servers))].join(', '))}</code>)
          but no tunnel is active, so websites may not load without the VPN.
          <button type="button" class="btn-sm primary" id="btnVpnRepairDns" ${vpnState.repairBusy ? 'disabled' : ''}>${vpnState.repairBusy ? 'Repairing…' : 'Repair network'}</button>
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

    // Wire file/paste import form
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

    // Wire macOS system import panel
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

    // Wire tunnel list selection (single click) and direct toggle (double click)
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
        const row = e.target.closest('[data-vpn-select]');
        if (!row) return;
        const id = row.dataset.vpnSelect;
        if (lastDblToggle && lastDblToggle.id === id && Date.now() - lastDblToggle.t < 250) return;
        triggerDoubleToggle(id);
      };
    }
  }

  // ---- Main Left Pane: VPN Detail & Config Editor ----
  function kvRow(label, value, { mono = false, copy = false, sensitive = false } = {}) {
    if (value === null || value === undefined || value === '') return '';
    return `
      <div class="wg-kv-row">
        <span class="wg-kv-key">${esc(label)}</span>
        <span class="wg-kv-val ${mono ? 'mono' : ''} ${sensitive ? 'sk-sensitive' : ''}">${esc(String(value))}</span>
        ${
          copy
            ? `<button type="button" class="action-chip" data-wg-copy="${esc(String(value))}" data-wg-copy-label="${esc(label)}" title="Copy ${esc(label)}">Copy</button>`
            : ''
        }
      </div>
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
      const isOpenVpn = d.protocol === 'openvpn';
      const detachSysNotice =
        !isNew && !d.hasConf && d.scutilService
          ? `<div class="wg-card-note wg-warn-box">Saving a local configuration will switch "${esc(d.name)}" from macOS Network Settings (<code>scutil</code>) to standalone Sidekick management.</div>`
          : '';
      body.innerHTML = `
        <form id="wgEditorForm" class="wg-detail-wrap" novalidate>
          <div class="wg-card">
            <div class="wg-card-head">
              <span>${isNew ? 'Create New VPN Profile' : !d.hasConf && d.scutilService ? `Attach Config: ${esc(d.name)}` : `Edit VPN: ${esc(d.name)}`}</span>
            </div>
            ${detachSysNotice}
            <div class="wg-editor-fields">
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
              <div class="hosts-field">
                <label for="wgEditUser">Username (optional, for auth-user-pass)</label>
                <div class="input-wrap">
                  <input id="wgEditUser" class="sk-sensitive" type="text" placeholder="vpn-user" value="${esc(d.username || '')}" autocomplete="off" spellcheck="false" />
                </div>
              </div>
              <div class="hosts-field">
                <label for="wgEditPass">Password (optional, stored in macOS Keychain)</label>
                <div class="input-wrap">
                  <input id="wgEditPass" type="password" placeholder="${d.hasPassword && !d.clearAuth ? '•••••••• (saved in Keychain — leave blank to keep)' : 'Password'}" value="${esc(d.password || '')}" autocomplete="new-password" />
                </div>
                ${
                  d.hasPassword
                    ? `<label style="display:flex;align-items:center;gap:6px;margin-top:4px;font-size:11.5px;color:var(--sk-text-muted);cursor:pointer"><input id="wgEditClearPass" type="checkbox" ${d.clearAuth ? 'checked' : ''} /><span>Remove saved credentials from Keychain</span></label>`
                    : ''
                }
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

    // VPN Profile Detail View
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
    const toggleBtnLabel =
      st === 'connected' || st === 'connecting' ? 'Deactivate' : 'Activate';
    const protoLabel = tunnel.protocolLabel || protocolShortTag(tunnel);

    const confirmDelHtml =
      vpnState.confirmDeleteId === tunnel.id
        ? `
      <div class="inline-confirm" style="margin:0 0 12px">
        <div>Delete VPN "${esc(tunnel.name)}" from Sidekick and remove its stored Keychain configuration?</div>
        <div class="inline-confirm-actions">
          <button type="button" class="btn-sm danger" id="wgConfirmDelYes">Delete VPN</button>
          <button type="button" class="btn-sm secondary" id="wgConfirmDelNo">Cancel</button>
        </div>
      </div>`
        : '';

    let ifaceCardHtml = '';
    if (tunnel.hasConf && tunnel.protocol === 'openvpn' && tunnel.openvpn) {
      const ov = tunnel.openvpn;
      ifaceCardHtml = `
        <div class="wg-card">
          <div class="wg-card-head">OpenVPN Profile: ${esc(tunnel.name)}</div>
          <div class="wg-kv-list">
            ${kvRow('Protocol', 'OpenVPN (.ovpn)')}
            ${kvRow('Remote(s)', (ov.remotes || []).join(', '), { mono: true, copy: true, sensitive: true })}
            ${kvRow('Transport', ov.proto || 'udp', { mono: true })}
            ${kvRow('Device', ov.dev || 'tun', { mono: true })}
            ${kvRow('Cipher', ov.cipher, { mono: true })}
            ${kvRow('Auth digest', ov.auth, { mono: true })}
            ${ov.inlineBlocks?.length ? kvRow('Embedded blocks', ov.inlineBlocks.join(', '), { mono: true }) : ''}
            ${ov.needsUserPass ? kvRow('Credentials', ov.hasAuth ? `Saved in Keychain (${ov.username || 'user'})` : 'Required (click Edit to set)', { sensitive: true }) : ''}
          </div>
        </div>
      `;
    } else if (tunnel.hasConf && tunnel.interface) {
      const iface = tunnel.interface;
      ifaceCardHtml = `
        <div class="wg-card">
          <div class="wg-card-head">WireGuard Interface: ${esc(tunnel.name)}</div>
          <div class="wg-kv-list">
            ${kvRow('Public key', iface.publicKey, { mono: true, copy: true, sensitive: true })}
            ${kvRow('Addresses', (iface.addresses || []).join(', '), { mono: true, sensitive: true })}
            ${kvRow('Listen port', iface.listenPort, { mono: true })}
            ${kvRow('DNS servers', (iface.dns || []).join(', '), { mono: true, sensitive: true })}
            ${kvRow('MTU', iface.mtu, { mono: true })}
          </div>
        </div>
      `;
    } else {
      ifaceCardHtml = `
        <div class="wg-card">
          <div class="wg-card-head">${esc(protoLabel)}: ${esc(tunnel.name)} (macOS System VPN)</div>
          <div class="wg-kv-list">
            ${kvRow('Protocol', protoLabel)}
            ${kvRow('Engine', `macOS scutil (${tunnel.scutilSubtype || 'NetworkExtension'})`)}
            ${kvRow('Service name', tunnel.scutilService || tunnel.name, { mono: true })}
            ${kvRow('Service UUID', tunnel.scutilUuid || '', { mono: true, sensitive: true })}
            ${kvRow('Last change', tunnel.lastStatusChange || '')}
          </div>
          <div class="wg-card-note">Credentials and routing are managed by macOS Network Settings. You can toggle this VPN directly from Sidekick or the macOS Menu Bar icon.</div>
        </div>
      `;
    }

    const peersHtml = (tunnel.peers || [])
      .map(
        (peer, idx) => `
      <div class="wg-card">
        <div class="wg-card-head">Peer${tunnel.peers.length > 1 ? ` #${idx + 1}` : ''}</div>
        <div class="wg-kv-list">
          ${kvRow('Public key', peer.publicKey, { mono: true, copy: true, sensitive: true })}
          ${peer.hasPresharedKey ? kvRow('Preshared key', 'enabled') : ''}
          ${kvRow('Allowed IPs', (peer.allowedIPs || []).join(', '), { mono: true, sensitive: true })}
          ${kvRow('Endpoint', peer.endpoint, { mono: true, sensitive: true })}
          ${peer.persistentKeepalive ? kvRow('Persistent keepalive', `every ${peer.persistentKeepalive} seconds`) : ''}
        </div>
      </div>`,
      )
      .join('');

    const engineNoticeHtml =
      tunnel.engine === 'needs_conf'
        ? `
      <div class="wg-card-note wg-warn-box">
        This profile has no local config saved in Sidekick and is not currently linked to an active macOS VPN service. Click <strong>Edit</strong> or <strong>Import</strong> to attach a <code>.conf</code> / <code>.ovpn</code> file.
      </div>`
        : tunnel.engine === 'unlinked'
          ? `
      <div class="wg-card-note wg-warn-box">
        Standalone WireGuard config saved in macOS Keychain. Install Homebrew (<code>brew install wireguard-tools</code>) to activate it directly from Sidekick.
      </div>`
          : tunnel.engine === 'unlinked_openvpn'
            ? `
      <div class="wg-card-note wg-warn-box">
        OpenVPN profile saved in macOS Keychain. Install OpenVPN CLI (<code>brew install openvpn</code>) to activate standalone <code>.ovpn</code> profiles directly from Sidekick.
      </div>`
            : '';

    const rootHelperHtml =
      vpnState.rootHelperInstalled && tunnel.protocol !== 'openvpn'
        ? `
      <div class="wg-card-note">
        Sidekick installed a root helper (<code>${esc(vpnState.rootHelperPaths?.helper || '')}</code>) and a sudoers rule
        (<code>${esc(vpnState.rootHelperPaths?.sudoers || '')}</code>) so WireGuard tunnels toggle without a password prompt.
        Any process running as an admin user can use it to bring up a validated WireGuard config.
        <button type="button" class="btn-sm secondary" id="wgBtnRemoveHelper" style="margin-left:6px">Remove helper</button>
      </div>`
        : '';

    const exportExt = tunnel.protocol === 'openvpn' ? '.ovpn' : '.conf';
    const canEdit = tunnel.hasConf || tunnel.protocol === 'wireguard' || tunnel.protocol === 'openvpn';
    const editBtnLabel = !tunnel.hasConf && tunnel.scutilService ? 'Attach Config' : 'Edit';

    body.innerHTML = `
      <div class="wg-detail-wrap">
        ${confirmDelHtml}
        <div class="wg-card wg-status-card">
          <div class="wg-status-top">
            <div class="wg-status-title-col">
              <div class="wg-tunnel-name">${esc(tunnel.name)} <span class="host-meta-tag" style="vertical-align:middle;margin-left:4px">${esc(protoLabel)}</span></div>
              <div class="wg-status-row">
                <span class="vpn-dot ${esc(failed ? 'failed' : st)}" aria-hidden="true"></span>
                <span class="wg-status-text ${esc(failed ? 'failed' : st)}">${esc(statusLabel)}</span>
                ${tunnel.lastStatusChange ? `<span class="status-muted">· ${esc(tunnel.lastStatusChange)}</span>` : ''}
              </div>
              ${failed ? `<div class="wg-status-error" role="alert">${esc(tunnel.lastError)}</div>` : ''}
            </div>
            <div class="wg-status-actions">
              <button type="button" class="btn-sm ${st === 'connected' ? 'secondary' : 'primary'}" id="wgBtnToggle" ${isBusy || !vpnState.supported ? 'disabled' : ''}>${esc(toggleBtnLabel)}</button>
              ${canEdit ? `<button type="button" class="btn-sm secondary" id="wgBtnEdit">${esc(editBtnLabel)}</button>` : ''}
              ${tunnel.hasConf ? `<button type="button" class="btn-sm secondary" id="wgBtnExport">Export ${exportExt}</button>` : ''}
              <button type="button" class="btn-sm secondary" id="wgBtnDelete">Delete</button>
            </div>
          </div>
          ${engineNoticeHtml}
          ${rootHelperHtml}
        </div>
        ${ifaceCardHtml}
        ${peersHtml}
      </div>
    `;

    document.getElementById('wgBtnToggle').onclick = () => toggleTunnel(tunnel.id, 'toggle');
    const editBtn = document.getElementById('wgBtnEdit');
    if (editBtn) editBtn.onclick = () => openEditTunnelEditor(tunnel.id);
    const expBtn = document.getElementById('wgBtnExport');
    if (expBtn) expBtn.onclick = () => exportTunnel(tunnel.id);
    const removeHelperBtn = document.getElementById('wgBtnRemoveHelper');
    if (removeHelperBtn) {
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
