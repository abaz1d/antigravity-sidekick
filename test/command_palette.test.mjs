import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCommandPaletteItems,
  filterCommandItems,
  isCommandPaletteShortcut,
} from '../src/ui/command_palette.mjs';

test('isCommandPaletteShortcut matches Cmd/Ctrl+Shift+P anywhere and F1 outside terminal', () => {
  assert.equal(
    isCommandPaletteShortcut({ metaKey: true, shiftKey: true, altKey: false, key: 'p', code: 'KeyP' }, { inTerminal: true }),
    true,
  );
  assert.equal(
    isCommandPaletteShortcut({ ctrlKey: true, shiftKey: true, altKey: false, key: 'P', code: 'KeyP' }, { inTerminal: false }),
    true,
  );
  assert.equal(
    isCommandPaletteShortcut({ metaKey: true, shiftKey: false, altKey: false, key: 'p', code: 'KeyP' }, { inTerminal: false }),
    false,
  );
  assert.equal(
    isCommandPaletteShortcut({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: 'F1' }, { inTerminal: false }),
    true,
  );
  assert.equal(
    isCommandPaletteShortcut({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: 'F1' }, { inTerminal: true }),
    false,
  );
});

test('filterCommandItems excludes gated commands, strips leading >, and matches multi-word queries', () => {
  const items = [
    { id: '1', category: 'View', label: 'Toggle Word Wrap', when: true },
    { id: '2', category: 'View', label: 'Show VPN', when: false },
    { id: '3', category: 'Database', label: 'Refresh Database Connections', keywords: 'db', when: true },
    { id: '4', category: 'Editor', label: 'Word Count', when: true },
  ];

  assert.deepEqual(
    filterCommandItems(items, '').map((x) => x.id),
    ['1', '3', '4'],
  );
  assert.deepEqual(
    filterCommandItems(items, '> word wrap').map((x) => x.id),
    ['1'],
  );
  assert.deepEqual(
    filterCommandItems(items, 'db refresh').map((x) => x.id),
    ['3'],
  );
});

test('buildCommandPaletteItems gates contextual commands and dispatches actions', () => {
  const calls = [];
  const baseActions = {
    showView: (v) => calls.push(['view', v]),
    toggleWordWrap: () => calls.push(['wrap']),
    goToLine: () => calls.push(['goto']),
    openSettings: () => calls.push(['settings']),
    openUsage: () => calls.push(['usage']),
    setTheme: (t) => calls.push(['theme', t]),
  };

  const withoutEditor = filterCommandItems(
    buildCommandPaletteItems({
      isMac: true,
      hasWorkspaces: false,
      hasTabs: false,
      tabCount: 0,
      activeTab: null,
      vpnSupported: false,
      isTextEditorTab: false,
      actions: baseActions,
    }),
  );
  assert.ok(!withoutEditor.some((c) => c.id === 'view.vpn'));
  assert.ok(!withoutEditor.some((c) => c.id === 'editor.wordWrap'));
  assert.ok(!withoutEditor.some((c) => c.id === 'file.quickOpen'));

  const withEditor = filterCommandItems(
    buildCommandPaletteItems({
      isMac: false,
      hasWorkspaces: true,
      hasTabs: true,
      tabCount: 2,
      activeTab: { key: 'f1' },
      vpnSupported: true,
      isTextEditorTab: true,
      actions: baseActions,
    }),
  );
  const wrapCmd = withEditor.find((c) => c.id === 'editor.wordWrap');
  assert.ok(wrapCmd);
  assert.equal(wrapCmd.shortcut, 'Alt+Z');
  wrapCmd.run();

  const dbViewCmd = withEditor.find((c) => c.id === 'view.db');
  assert.equal(dbViewCmd.shortcut, 'Ctrl+Shift+D');
  dbViewCmd.run();

  const usageCmd = withEditor.find((c) => c.id === 'services.usage');
  assert.ok(usageCmd);
  usageCmd.run();

  const blackCmd = withEditor.find((c) => c.id === 'prefs.themeBlack');
  assert.ok(blackCmd);
  blackCmd.run();

  assert.deepEqual(calls, [['wrap'], ['view', 'db'], ['usage'], ['theme', 'black']]);
});
