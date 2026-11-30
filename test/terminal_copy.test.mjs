import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  applyXtermSearchHighlights,
  buildTerminalContextMenuItems,
  clearXtermSearchHighlights,
  extractXtermBufferText,
  findMatchesInXtermBuffer,
  formatHostSshConfig,
  isTerminalCopyShortcut,
  isTerminalFindShortcut,
} from '../src/ui/terminal_copy.mjs';

test('isTerminalCopyShortcut matches Cmd+C and Ctrl+Shift+C without hijacking Ctrl+C SIGINT', () => {
  assert.equal(isTerminalCopyShortcut({ type: 'keydown', key: 'c', metaKey: true }), true);
  assert.equal(
    isTerminalCopyShortcut({ type: 'keydown', key: 'C', ctrlKey: true, shiftKey: true }),
    true,
  );
  // Plain Ctrl+C must remain SIGINT
  assert.equal(isTerminalCopyShortcut({ type: 'keydown', key: 'c', ctrlKey: true }), false);
  assert.equal(isTerminalCopyShortcut({ type: 'keyup', key: 'c', metaKey: true }), false);
});

test('extractXtermBufferText reads buffer lines and trims trailing blank rows', () => {
  const lines = ['echo hi', 'hi', '', ''];
  const fakeTerm = {
    buffer: {
      active: {
        length: lines.length,
        getLine: (i) => ({ translateToString: () => lines[i] }),
      },
    },
  };
  assert.equal(extractXtermBufferText(fakeTerm), 'echo hi\nhi');
});

test('buildTerminalContextMenuItems disables Copy when nothing is selected and exposes Clear/Select All', () => {
  let cleared = false;
  let selectedAll = false;
  const itemsNoSel = buildTerminalContextMenuItems({
    term: {
      hasSelection: () => false,
      selectAll: () => {
        selectedAll = true;
      },
      clear: () => {
        cleared = true;
      },
    },
  });
  const copyItem = itemsNoSel.find((i) => i.label === 'Copy');
  assert.equal(copyItem.disabled, true);
  itemsNoSel.find((i) => i.label === 'Select All').onClick();
  itemsNoSel.find((i) => i.label === 'Clear').onClick();
  assert.equal(selectedAll, true);
  assert.equal(cleared, true);

  const itemsWithSel = buildTerminalContextMenuItems({
    term: { hasSelection: () => true },
  });
  assert.equal(itemsWithSel.find((i) => i.label === 'Copy').disabled, false);
});

test('formatHostSshConfig outputs OpenSSH Host block and omits default port 22', () => {
  assert.equal(
    formatHostSshConfig({
      label: 'Prod API',
      hostname: '10.0.0.12',
      username: 'ubuntu',
      port: 22,
      identityFile: '~/.ssh/id_ed25519',
    }),
    'Host Prod-API\n  HostName 10.0.0.12\n  User ubuntu\n  IdentityFile ~/.ssh/id_ed25519',
  );
  assert.equal(
    formatHostSshConfig({
      sshAlias: 'bastion',
      hostname: '1.2.3.4',
      port: 2222,
    }),
    'Host bastion\n  HostName 1.2.3.4\n  Port 2222',
  );
});

test('SSH, Terminal, and Snippets templates expose Copy buttons', () => {
  const html = readFileSync(new URL('../src/ui/template.html', import.meta.url), 'utf-8');
  const appJs = readFileSync(new URL('../src/ui/app.mjs', import.meta.url), 'utf-8');
  const hostsJs = readFileSync(new URL('../src/ui/hosts_sftp.mjs', import.meta.url), 'utf-8');
  const drawerJs = readFileSync(new URL('../src/ui/terminal_drawer.mjs', import.meta.url), 'utf-8');
  // Terminal copy lives in the panel's "Views and More Actions..." menu, as in VS Code
  assert.ok(html.includes('id="btnTermMore"'));
  assert.ok(drawerJs.includes("label: 'Copy All Output'"));
  assert.ok(appJs.includes('id="btnSshCopy"'));
  assert.ok(hostsJs.includes('data-snip-copy='));
  assert.ok(hostsJs.includes('data-host-copy='));
});

test('isTerminalFindShortcut triggers Cmd+F on macOS and Ctrl+F on Windows/Linux', () => {
  assert.equal(isTerminalFindShortcut({ type: 'keydown', key: 'f', metaKey: true }, true), true);
  assert.equal(isTerminalFindShortcut({ type: 'keydown', key: 'f', ctrlKey: true }, true), false);
  assert.equal(isTerminalFindShortcut({ type: 'keydown', key: 'f', ctrlKey: true }, false), true);
  assert.equal(isTerminalFindShortcut({ type: 'keydown', key: 'f', metaKey: true }, false), false);
  assert.equal(
    isTerminalFindShortcut({ type: 'keydown', key: 'F', metaKey: true, shiftKey: true }, true),
    false,
  );
  assert.equal(isTerminalFindShortcut({ type: 'keyup', key: 'f', metaKey: true }, true), false);
});

test('findMatchesInXtermBuffer finds matches across normal and wrapped lines with case sensitivity', () => {
  const rows = [
    { text: 'Error: connection refused', isWrapped: false },
    { text: 'retry in 5s ', isWrapped: false },
    { text: 'for ERROR_TIMEOUT', isWrapped: true },
  ];
  const fakeTerm = {
    buffer: {
      active: {
        length: rows.length,
        getLine: (i) => ({
          isWrapped: rows[i].isWrapped,
          translateToString: (trim) => (trim ? rows[i].text.trimEnd() : rows[i].text),
        }),
      },
    },
  };
  const ci = findMatchesInXtermBuffer(fakeTerm, 'error', { caseSensitive: false });
  assert.equal(ci.length, 2);
  assert.deepEqual(ci[0], { row: 0, col: 0, length: 5 });
  assert.deepEqual(ci[1], { row: 2, col: 4, length: 5 });

  const cs = findMatchesInXtermBuffer(fakeTerm, 'Error', { caseSensitive: true });
  assert.equal(cs.length, 1);
  assert.deepEqual(cs[0], { row: 0, col: 0, length: 5 });
});

test('applyXtermSearchHighlights highlights matches in yellow and disposes cleanly', () => {
  const created = [];
  let disposedCount = 0;
  const fakeTerm = {
    cols: 80,
    options: {},
    buffer: { active: { baseY: 10, cursorY: 5 } },
    registerMarker: (offset) => ({
      offset,
      dispose: () => {
        disposedCount++;
      },
    }),
    registerDecoration: (opts) => {
      const dec = {
        opts,
        dispose: () => {
          disposedCount++;
        },
      };
      created.push(dec);
      return dec;
    },
  };
  const store = [];
  applyXtermSearchHighlights(
    fakeTerm,
    [
      { row: 12, col: 3, length: 3 },
      { row: 15, col: 8, length: 3 },
    ],
    1,
    store,
  );
  assert.equal(fakeTerm.options.allowProposedApi, true);
  assert.equal(created.length, 2);
  assert.equal(created[0].opts.backgroundColor, '#854d0e');
  assert.equal(created[1].opts.backgroundColor, '#facc15');
  assert.equal(created[1].opts.foregroundColor, '#111111');
  assert.equal(created[0].opts.marker.offset, -3);
  assert.equal(created[1].opts.marker.offset, 0);

  clearXtermSearchHighlights(store);
  assert.equal(store.length, 0);
  assert.equal(disposedCount, 4);
});
