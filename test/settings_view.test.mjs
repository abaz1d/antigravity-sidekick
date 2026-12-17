import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkspaceStateStore } from '../src/workspace.mjs';
import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  TERMINAL_THEMES,
  UI_THEME_CHOICES,
  WORD_WRAP_STORAGE_KEY,
  computeCodeLineHeight,
  createSettingsController,
  filterSettingsSections,
  isSensitiveFilePath,
  isSensitiveHeaderKey,
  loadSettings,
  resolveXtermTheme,
  sanitizeSettings,
  saveSettings,
} from '../src/ui/settings_view.mjs';

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

test('sanitizeSettings falls back to defaults for invalid or out-of-range values', () => {
  assert.equal(DEFAULT_SETTINGS.privacyMode, true);
  const clean = sanitizeSettings({
    theme: 'neon',
    privacyMode: 'yes',
    editorFontSize: 99,
    tabSize: 3,
    wordWrap: 'yes',
    terminalFontSize: 8,
    terminalCursorBlink: 1,
    dbQueryLimit: 999,
    showReloadPlugin: null,
  });
  assert.deepEqual(clean, DEFAULT_SETTINGS);
  assert.equal(sanitizeSettings({ privacyMode: false }).privacyMode, false);
});

test('explorerDensity accepts only known values and drives the live row height', async () => {
  assert.equal(DEFAULT_SETTINGS.explorerDensity, 'comfortable');
  assert.equal(sanitizeSettings({ explorerDensity: 'compact' }).explorerDensity, 'compact');
  assert.equal(sanitizeSettings({ explorerDensity: 'huge' }).explorerDensity, 'comfortable');
  const model = await import('../src/ui/explorer_model.mjs');
  assert.equal(model.setExplorerDensity('compact'), 22);
  assert.equal(model.ROW_HEIGHT, 22);
  assert.equal(model.setExplorerDensity('bogus'), 26);
  assert.equal(model.ROW_HEIGHT, 26);
});

test('loadSettings and saveSettings persist values and sync legacy wordWrap key', () => {
  const storage = makeMemoryStorage({ [WORD_WRAP_STORAGE_KEY]: '1' });
  const loaded = loadSettings(storage);
  assert.equal(loaded.wordWrap, true);

  const saved = saveSettings({ ...loaded, theme: 'light', tabSize: 4, wordWrap: false }, storage);
  assert.equal(saved.theme, 'light');
  assert.equal(saved.tabSize, 4);
  assert.equal(storage.getItem(WORD_WRAP_STORAGE_KEY), '0');

  const reloaded = loadSettings(storage);
  assert.equal(reloaded.theme, 'light');
  assert.equal(reloaded.tabSize, 4);
  assert.equal(reloaded.wordWrap, false);
  assert.ok(storage.getItem(SETTINGS_STORAGE_KEY));

  assert.equal(resolveXtermTheme('auto', 'light').background, TERMINAL_THEMES.light.theme.background);
  assert.equal(resolveXtermTheme('auto', 'dark').background, TERMINAL_THEMES.dark.theme.background);
  assert.equal(resolveXtermTheme('auto', 'black').background, TERMINAL_THEMES.black.theme.background);
  assert.equal(resolveXtermTheme('auto', 'tokyo-night').background, TERMINAL_THEMES['tokyo-night'].theme.background);
  assert.equal(resolveXtermTheme('auto', 'warm-ivory').background, TERMINAL_THEMES['warm-ivory'].theme.background);
  assert.equal(resolveXtermTheme('black', 'dark').background, '#000000');
  assert.equal(resolveXtermTheme('dracula', 'light').background, TERMINAL_THEMES.dracula.theme.background);
  assert.equal(sanitizeSettings({ theme: 'black' }).theme, 'black');
  assert.equal(sanitizeSettings({ theme: 'tokyo-night' }).theme, 'tokyo-night');
  assert.equal(sanitizeSettings({ theme: 'warm-ivory' }).theme, 'warm-ivory');
  assert.ok(UI_THEME_CHOICES.length >= 12);
  assert.equal(DEFAULT_SETTINGS.workbenchLayout, 'classic');
  assert.equal(sanitizeSettings({ workbenchLayout: 'compact' }).workbenchLayout, 'compact');
  assert.equal(sanitizeSettings({ workbenchLayout: 'focus' }).workbenchLayout, 'focus');
  assert.equal(sanitizeSettings({ workbenchLayout: 'classic' }).workbenchLayout, 'classic');
  assert.equal(sanitizeSettings({ workbenchLayout: 'bogus' }).workbenchLayout, 'classic');
  assert.equal(DEFAULT_SETTINGS.sidebarMode, 'auto');
  assert.equal(sanitizeSettings({ sidebarMode: 'docked' }).sidebarMode, 'docked');
  assert.equal(sanitizeSettings({ sidebarMode: 'overlay' }).sidebarMode, 'overlay');
  assert.equal(sanitizeSettings({ sidebarMode: 'bogus' }).sidebarMode, 'auto');
  assert.equal(sanitizeSettings({ sidebarSide: 'left' }).sidebarSide, 'left');
  assert.equal(sanitizeSettings({ sidebarSide: 'top' }).sidebarSide, 'right');
  assert.equal(sanitizeSettings({ terminalPosition: 'right' }).terminalPosition, 'right');
  assert.equal(sanitizeSettings({ terminalPosition: 'top' }).terminalPosition, 'bottom');
  assert.equal(sanitizeSettings({ terminalTheme: 'invalid-theme' }).terminalTheme, 'auto');
  assert.equal(sanitizeSettings({ terminalTheme: 'tokyo-night' }).terminalTheme, 'tokyo-night');
  assert.equal(sanitizeSettings({ terminalTheme: 'black' }).terminalTheme, 'black');
});

test('computeCodeLineHeight and filterSettingsSections behave deterministically', () => {
  // VS Code: round(1.5 × fontSize) on macOS, round(1.35 × fontSize) elsewhere
  assert.equal(computeCodeLineHeight(12, { mac: true }), 18);
  assert.equal(computeCodeLineHeight(13, { mac: true }), 20);
  assert.equal(computeCodeLineHeight(14, { mac: false }), 19);

  const termMatches = filterSettingsSections('cursor');
  assert.equal(termMatches.length, 1);
  assert.equal(termMatches[0].id, 'terminal');
  assert.equal(termMatches[0].items[0].key, 'terminalCursorBlink');

  assert.equal(filterSettingsSections('nonexistent-xyz').length, 0);
});

test('isSensitiveFilePath and isSensitiveHeaderKey classify secrets accurately', () => {
  assert.equal(isSensitiveFilePath('.env'), true);
  assert.equal(isSensitiveFilePath('config/.env.production'), true);
  assert.equal(isSensitiveFilePath('certs/server.pem'), true);
  assert.equal(isSensitiveFilePath('.ssh/id_ed25519'), true);
  assert.equal(isSensitiveFilePath('src/ui/app.mjs'), false);
  assert.equal(isSensitiveFilePath('package.json'), false);

  assert.equal(isSensitiveHeaderKey('Authorization'), true);
  assert.equal(isSensitiveHeaderKey('X-API-Key'), true);
  assert.equal(isSensitiveHeaderKey('Cookie'), true);
  assert.equal(isSensitiveHeaderKey('Content-Type'), false);
});

test('UI template exposes Settings and Privacy buttons and removes duplicate Explorer Open Folder action', () => {
  const html = readFileSync(new URL('../src/ui/template.html', import.meta.url), 'utf-8');
  const appJs = readFileSync(new URL('../src/ui/app.mjs', import.meta.url), 'utf-8');
  const hostsJs = readFileSync(new URL('../src/ui/hosts_sftp.mjs', import.meta.url), 'utf-8');
  assert.ok(html.includes('id="btnSettings"'));
  assert.ok(html.includes('id="statusUpdate"'));
  assert.ok(html.includes('id="statusPrivacy"'));
  assert.ok(html.includes('id="btnSwitchFolder"'));
  assert.ok(!appJs.includes('id="actSwitchDir"'));
  assert.ok(hostsJs.includes('snippet-card-cmd sk-sensitive'));
  assert.ok(hostsJs.includes('id="sfCommand" class="hosts-textarea sk-sensitive"'));
});

test('sidekick_settings persists settings across MCP server restarts', async () => {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-settings-data-'));

  const runSession = async (fn) => {
    const child = spawn(process.execPath, [join(projectRoot, 'src/server.mjs'), '--data-dir', dataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let nextId = 1;
    let buf = '';
    const pending = new Map();
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const resolver = pending.get(msg.id);
        if (resolver) {
          pending.delete(msg.id);
          resolver(msg);
        }
      }
    });
    const rpc = (method, params) =>
      new Promise((res) => {
        const id = nextId++;
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return await fn(rpc);
    } finally {
      const exited = new Promise((r) => child.once('exit', r));
      try { child.stdin.end(); } catch {}
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
    }
  };

  try {
    const store = new WorkspaceStateStore(dataDir);
    store.saveSettings({ terminalTheme: 'black', privacyMode: false });
    assert.deepEqual(new WorkspaceStateStore(dataDir).getSettings(), {
      terminalTheme: 'black',
      privacyMode: false,
    });

    await runSession(async (rpc) => {
      const saveRes = await rpc('tools/call', {
        name: 'sidekick_settings',
        arguments: {
          action: 'save',
          settings: { terminalTheme: 'black', privacyMode: false, tabSize: 4 },
        },
      });
      assert.equal(saveRes.result.structuredContent.settings.terminalTheme, 'black');
      assert.equal(saveRes.result.structuredContent.settings.privacyMode, false);
      assert.equal(saveRes.result.structuredContent.settings.tabSize, 4);
    });

    await runSession(async (rpc) => {
      const openRes = await rpc('tools/call', { name: 'open_sidekick', arguments: {} });
      const loaded = openRes.result.structuredContent.settings;
      assert.equal(loaded.terminalTheme, 'black');
      assert.equal(loaded.privacyMode, false);
      assert.equal(loaded.tabSize, 4);
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('createSettingsController uses draft/Cancel/Save workflow and WorkspaceStateStore reloads updated disk settings', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sidekick-settings-sync-'));
  try {
    const storeA = new WorkspaceStateStore(dataDir);
    const storeB = new WorkspaceStateStore(dataDir);
    storeA.saveSettings({ theme: 'dark' });
    assert.equal(storeB.getSettings().theme, 'dark');

    // External writer modifies settings.json on disk with a newer mtime
    storeA.saveSettings({ theme: 'light', tabSize: 4 });
    assert.equal(storeB.getSettings().theme, 'light');
    assert.equal(storeB.getSettings().tabSize, 4);

    const applied = [];
    const persisted = [];
    const ctrl = createSettingsController({
      state: { tabs: [], activeTabKey: null },
      onSettingsChange: (s) => applied.push(s),
      persistSettings: (s) => persisted.push(s),
      renderAll: () => {},
      showToast: () => {},
    });

    const initialTheme = ctrl.getSettings().theme;
    ctrl.setDraftSetting('theme', initialTheme === 'light' ? 'dark' : 'light');
    assert.equal(ctrl.isDirty(), true);
    assert.equal(applied.length, 0);
    assert.equal(persisted.length, 0);
    assert.equal(ctrl.getSettings().theme, initialTheme);

    // Hydrate should not overwrite active unsaved draft
    assert.equal(ctrl.hydrateSettings({ tabSize: 4 }), false);

    // Cancel discards draft
    ctrl.discardDraft();
    assert.equal(ctrl.isDirty(), false);
    assert.equal(ctrl.getDraft().theme, initialTheme);

    // Edit draft then Save commits and persists
    ctrl.setDraftSetting('theme', 'light');
    ctrl.saveDraft();
    assert.equal(ctrl.isDirty(), false);
    assert.equal(ctrl.getSettings().theme, 'light');
    assert.equal(applied.length, 1);
    assert.equal(persisted.length, 1);

    // Hydrate updates when clean
    assert.equal(ctrl.hydrateSettings({ terminalTheme: 'nord' }), true);
    assert.equal(ctrl.getSettings().terminalTheme, 'nord');
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('Settings Reload Plugin requires two-step inline confirmation before calling onReloadPlugin', () => {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="body"></div></body></html>');
  const prevDocument = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    let reloadCalls = 0;
    let reloading = false;
    const body = dom.window.document.getElementById('body');
    const ctrl = createSettingsController({
      state: { tabs: [], activeTabKey: 'settings' },
      onSettingsChange: () => {},
      persistSettings: () => {},
      onReloadPlugin: () => {
        reloadCalls++;
        reloading = true;
      },
      isReloading: () => reloading,
      getUpdateState: () => ({}),
      renderAll: () => {},
      showToast: () => {},
    });

    ctrl.renderSettingsTabBody({ key: 'settings' }, body);
    // Settings lists one category at a time: open Developer, where the reload controls live
    dom.window.document.querySelector('[data-settings-nav="developer"]').click();

    const initialBtn = dom.window.document.getElementById('btnSettingsReloadPlugin');
    assert.ok(initialBtn);
    assert.equal(dom.window.document.getElementById('btnSettingsReloadConfirm'), null);

    // First click reveals Cancel + Confirm Reload without triggering reload yet
    initialBtn.onclick();
    assert.equal(reloadCalls, 0);
    const cancelBtn = dom.window.document.getElementById('btnSettingsReloadCancel');
    const confirmBtn = dom.window.document.getElementById('btnSettingsReloadConfirm');
    assert.ok(cancelBtn);
    assert.ok(confirmBtn);

    // Cancel returns to single Reload Plugin button
    cancelBtn.onclick();
    assert.equal(reloadCalls, 0);
    assert.ok(dom.window.document.getElementById('btnSettingsReloadPlugin'));
    assert.equal(dom.window.document.getElementById('btnSettingsReloadConfirm'), null);

    // Confirm triggers onReloadPlugin and shows disabled Reloading… state
    dom.window.document.getElementById('btnSettingsReloadPlugin').onclick();
    dom.window.document.getElementById('btnSettingsReloadConfirm').onclick();
    assert.equal(reloadCalls, 1);
    const busyBtn = dom.window.document.getElementById('btnSettingsReloadPlugin');
    assert.ok(busyBtn);
    assert.equal(busyBtn.disabled, true);
    assert.equal(busyBtn.textContent, 'Reloading…');
  } finally {
    globalThis.document = prevDocument;
  }
});
