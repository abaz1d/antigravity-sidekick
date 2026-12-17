import { esc } from '../highlight.mjs';

/**
 * Panels for the SSH sidebar: known host keys (list/remove) and SSH keys (list, generate, import).
 * Pure HTML + tool calls; the host sidebar owns layout and calls render()/bind().
 */
export function createSshAdminPanels({ callTool, showToast, rerender, onClose, closeIcon = '✕' }) {
  const state = {
    known: null,
    knownError: null,
    keys: null,
    keysError: null,
    generated: null,
    busy: false,
    formError: null,
  };

  async function loadKnown() {
    try {
      state.known = await callTool('sidekick_ssh_hosts', { action: 'known_list' });
      state.knownError = null;
    } catch (err) {
      state.knownError = err.message;
    }
    rerender();
  }

  async function loadKeys() {
    try {
      const res = await callTool('sidekick_ssh_hosts', { action: 'key_list' });
      state.keys = res.keys || [];
      state.keysError = null;
    } catch (err) {
      state.keysError = err.message;
    }
    rerender();
  }

  function open(mode) {
    state.formError = null;
    state.generated = null;
    if (mode === 'known') loadKnown();
    if (mode === 'keys') loadKeys();
  }

  function renderKnown() {
    const data = state.known;
    const head = `
      <div class="hosts-form-title"><span>Known Hosts</span><button type="button" class="icon-btn" data-admin-close title="Close" aria-label="Close Known Hosts">${closeIcon}</button></div>
      <div class="hosts-hint">Host keys OpenSSH trusts. Removing one makes the next connection ask again. ${
        data?.file ? `File: <code>${esc(data.file)}</code>` : ''
      }</div>`;
    if (state.knownError) return `${head}<div class="hosts-error" role="alert">${esc(state.knownError)}</div>`;
    if (!data) return `${head}<div class="sidebar-empty">Loading…</div>`;
    if (data.entries.length === 0) return `${head}<div class="sidebar-empty">No known host keys yet.</div>`;
    const rows = data.entries
      .map(
        (e) => `
        <div class="host-card" data-known-line="${e.lineNo}">
          <div class="host-card-main" style="cursor:default">
            <span class="host-card-title"><span>${esc(e.hosts)}</span>${e.marker ? `<span class="host-meta-tag">${esc(e.marker)}</span>` : ''}</span>
            <span class="host-card-meta sk-sensitive">${esc(e.keyType)} · ${esc(e.fingerprint)} · line ${e.lineNo}</span>
          </div>
          <div class="host-card-actions">
            <button type="button" class="row-action-btn" data-known-remove="${e.lineNo}" data-known-text="${esc(e.line)}" title="Remove this host key" aria-label="Remove key for ${esc(e.hosts)}">✕</button>
          </div>
        </div>`,
      )
      .join('');
    return `${head}<div class="hosts-list-inner">${rows}</div>`;
  }

  function renderKeys() {
    const keys = state.keys || [];
    const names = keys.map((k) => `<div class="host-card"><div class="host-card-main" style="cursor:default"><span class="host-card-title"><span class="sk-sensitive">${esc(k)}</span></span></div></div>`).join('');
    const generated = state.generated
      ? `<div class="hosts-hint">Public key for <code>${esc(state.generated.path)}</code> (add it to the server's authorized_keys):</div>
         <textarea id="skPubKey" class="sk-sensitive" aria-label="Generated SSH public key" readonly rows="3" style="width:100%">${esc(state.generated.publicKey)}</textarea>
         <div class="hosts-form-actions"><button type="button" class="btn-sm secondary" id="skCopyPub">Copy public key</button></div>`
      : '';
    return `
      <div class="hosts-form-title"><span>SSH Keys</span><button type="button" class="icon-btn" data-admin-close title="Close" aria-label="Close SSH Keys">${closeIcon}</button></div>
      ${state.keysError ? `<div class="hosts-error" role="alert">${esc(state.keysError)}</div>` : ''}
      <div class="hosts-list-inner">${names || '<div class="sidebar-empty">No private keys in ~/.ssh yet.</div>'}</div>
      ${generated}
      <form id="skGenKeyForm" class="hosts-form db-conn-form" novalidate>
        <div class="hosts-field"><label for="skGenName">Generate new key (name in ~/.ssh)</label>
          <div class="input-wrap"><input id="skGenName" type="text" placeholder="id_work" autocomplete="off" spellcheck="false" /></div></div>
        <div class="hosts-field-row even">
          <div class="hosts-field"><label for="skGenType">Type</label>
            <select id="skGenType" class="hosts-select"><option value="ed25519">ed25519</option><option value="rsa">RSA 4096</option></select></div>
          <div class="hosts-field"><label for="skGenComment">Comment</label>
            <div class="input-wrap"><input id="skGenComment" type="text" placeholder="you@laptop" autocomplete="off" /></div></div>
        </div>
        <div class="hosts-hint">Generated keys have no passphrase. To add one later, run <code>ssh-keygen -p -f ~/.ssh/NAME</code> in a terminal.</div>
        <div class="hosts-form-actions"><button type="submit" class="btn-sm primary" ${state.busy ? 'disabled' : ''}>Generate</button></div>
      </form>
      <form id="skImportKeyForm" class="hosts-form db-conn-form" novalidate>
        <div class="hosts-field"><label for="skImpName">Import existing key (name in ~/.ssh)</label>
          <div class="input-wrap"><input id="skImpName" type="text" placeholder="id_old" autocomplete="off" spellcheck="false" /></div></div>
        <div class="hosts-field"><label for="skImpText">Private key (paste, or choose a file)</label>
          <textarea id="skImpText" class="sk-sensitive" rows="5" spellcheck="false" style="width:100%"></textarea>
          <input id="skImpFile" type="file" accept="*" aria-label="Choose private key file" /></div>
        <div class="hosts-hint">Only unencrypted keys can be imported. The file is written with mode 0600.</div>
        <div class="hosts-form-actions"><button type="submit" class="btn-sm primary" ${state.busy ? 'disabled' : ''}>Import</button></div>
      </form>`;
  }

  function render(mode) {
    const inner = mode === 'known' ? renderKnown() : mode === 'keys' ? renderKeys() : '';
    return inner ? `<div class="hosts-form db-conn-form ssh-admin-panel">${inner}</div>` : '';
  }

  function bind(container, mode) {
    container.querySelectorAll('[data-admin-close]').forEach((btn) => {
      btn.onclick = () => onClose?.();
    });
    if (mode === 'known') {
      container.querySelectorAll('[data-known-remove]').forEach((btn) => {
        btn.onclick = async () => {
          try {
            await callTool('sidekick_ssh_hosts', {
              action: 'known_remove',
              lineNo: Number(btn.dataset.knownRemove),
              line: btn.dataset.knownText,
            });
            showToast('Removed host key (backup saved as known_hosts.sidekick.bak)', 'success');
            await loadKnown();
          } catch (err) {
            showToast(err.message, 'error');
            await loadKnown();
          }
        };
      });
      return;
    }
    if (mode !== 'keys') return;

    const gen = container.querySelector('#skGenKeyForm');
    if (gen) {
      gen.onsubmit = async (e) => {
        e.preventDefault();
        // Read the inputs before re-rendering, which replaces them
        const payload = {
          action: 'key_generate',
          keyName: container.querySelector('#skGenName').value.trim(),
          keyType: container.querySelector('#skGenType').value,
          comment: container.querySelector('#skGenComment').value.trim(),
        };
        state.busy = true;
        state.formError = null;
        rerender();
        try {
          state.generated = await callTool('sidekick_ssh_hosts', payload);
          showToast(`Generated ${state.generated.path}`, 'success');
          await loadKeys();
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          state.busy = false;
          rerender();
        }
      };
    }
    const copyBtn = container.querySelector('#skCopyPub');
    if (copyBtn) {
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(state.generated.publicKey);
          showToast('Public key copied');
        } catch {
          showToast('Could not copy; select the text and copy it manually.');
        }
      };
    }

    const fileInput = container.querySelector('#skImpFile');
    if (fileInput) {
      fileInput.onchange = async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        container.querySelector('#skImpText').value = await file.text();
        if (!container.querySelector('#skImpName').value) {
          container.querySelector('#skImpName').value = file.name.replace(/\.pub$/, '');
        }
      };
    }
    const imp = container.querySelector('#skImportKeyForm');
    if (imp) {
      imp.onsubmit = async (e) => {
        e.preventDefault();
        const payload = {
          action: 'key_import',
          keyName: container.querySelector('#skImpName').value.trim(),
          privateKeyText: container.querySelector('#skImpText').value,
        };
        state.busy = true;
        rerender();
        try {
          const res = await callTool('sidekick_ssh_hosts', payload);
          state.generated = res;
          showToast(`Imported ${res.path}`, 'success');
          await loadKeys();
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          state.busy = false;
          rerender();
        }
      };
    }
  }

  return { open, render, bind };
}
