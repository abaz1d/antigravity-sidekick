// Explorer context menu items, clipboard fallbacks and Find in Folder.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildPathMenuItems } from '../src/ui/path_menu.mjs';
import { installClipboardBridge } from '../src/ui/terminal_copy.mjs';
import { writeSystemClipboard } from '../src/server.mjs';
import { searchWorkspace } from '../src/workspace.mjs';

function recorder() {
  const calls = [];
  const actions = new Proxy(
    {},
    {
      get: (_t, name) => (...args) => {
        calls.push([name, ...args]);
      },
    },
  );
  return { calls, actions };
}

const run = (items, label) => {
  const item = items.find((i) => i.label === label);
  assert.ok(item, `menu has "${label}"`);
  item.onClick();
};

test('folder menu: VS Code order, hints and every action gets the right target', () => {
  const { calls, actions } = recorder();
  const items = buildPathMenuItems({ ws: '/w', relPath: 'src/lib', isDir: true, platform: 'mac' }, actions);
  assert.deepEqual(
    items.map((i) => (i.sep ? '---' : `${i.label}${i.hint ? ` [${i.hint}]` : ''}`)),
    [
      'New File…',
      'New Folder…',
      '---',
      'Reveal in Finder [⌥⌘R]',
      'Open in Integrated Terminal',
      'Attach to Chat Context',
      '---',
      'Copy Path [⌥⌘C]',
      'Copy Relative Path [⌥⇧⌘C]',
      '---',
      'Rename… [F2]',
      'Delete… [⌘⌫]',
    ],
  );
  for (const label of ['New File…', 'New Folder…', 'Reveal in Finder', 'Open in Integrated Terminal', 'Attach to Chat Context', 'Copy Path', 'Copy Relative Path', 'Rename…', 'Delete…']) {
    run(items, label);
  }
  assert.deepEqual(calls, [
    ['newEntry', 'newFile', { ws: '/w', parentRel: 'src/lib' }],
    ['newEntry', 'newDir', { ws: '/w', parentRel: 'src/lib' }],
    ['reveal', '/w/src/lib'],
    ['openTerminal', '/w/src/lib'],
    ['attach', { kind: 'dir', workspace: '/w', relPath: 'src/lib', absPath: '/w/src/lib', name: 'lib' }],
    ['copyText', '/w/src/lib', 'Copied path'],
    ['copyText', 'src/lib', 'Copied relative path'],
    ['rename', '/w', 'src/lib'],
    ['trash', '/w', 'src/lib'],
  ]);
});

test('file menu targets the parent folder for New / terminal and offers open + duplicate', () => {
  const { calls, actions } = recorder();
  const items = buildPathMenuItems({ ws: '/w', relPath: 'src/a.ts', isDir: false, platform: 'mac' }, actions);
  for (const label of ['New File…', 'Open to the Side', 'Open With...', 'Open in Integrated Terminal', 'Copy Path', 'Duplicate File']) {
    run(items, label);
  }
  assert.deepEqual(calls, [
    ['newEntry', 'newFile', { ws: '/w', parentRel: 'src' }],
    ['openToSide', '/w', 'src/a.ts', '/w/src/a.ts'],
    ['openWith', '/w/src/a.ts'],
    ['openTerminal', '/w/src'],
    ['copyText', '/w/src/a.ts', 'Copied path'],
    ['duplicate', '/w', 'src/a.ts'],
  ]);
  const top = buildPathMenuItems({ ws: '/w', relPath: 'a.ts', platform: 'mac' }, recorder().actions);
  assert.ok(top.some((i) => i.label === 'Open to the Side'));
});

test('root menu: no rename/delete; close vs remove folder; platform reveal label', () => {
  const single = recorder();
  const items = buildPathMenuItems({ ws: '/w/proj', isDir: true, isRoot: true, platform: 'mac' }, single.actions);
  assert.ok(!items.some((i) => i.label === 'Rename…' || i.label === 'Delete…'));
  run(items, 'Copy Relative Path');
  run(items, 'Close Folder');
  assert.deepEqual(single.calls, [['copyText', 'proj', 'Copied relative path'], ['closeFolder']]);

  const multi = recorder();
  run(buildPathMenuItems({ ws: '/w/a', isDir: true, isRoot: true, multiRoot: true, platform: 'mac' }, multi.actions), 'Remove Folder from Workspace');
  assert.deepEqual(multi.calls, [['removeFolder', '/w/a']]);

  assert.ok(buildPathMenuItems({ ws: '/w', relPath: 'x', isDir: true, platform: 'win' }, recorder().actions).some((i) => i.label === 'Reveal in File Explorer'));
  assert.ok(buildPathMenuItems({ ws: '/w', relPath: 'x', isDir: true, platform: 'linux' }, recorder().actions).some((i) => i.label === 'Open Containing Folder'));
});

function fakeDoc({ execOk }) {
  const body = { appendChild() {}, };
  return {
    body,
    activeElement: null,
    createElement: () => ({ value: '', setAttribute() {}, style: {}, select() {}, remove() {} }),
    execCommand: () => execOk,
  };
}

test('clipboard bridge: native API, then the OS clipboard via the server, then execCommand', async () => {
  // 1. Native works
  let nativeGot = null;
  const nav1 = { clipboard: { writeText: async (t) => (nativeGot = t) } };
  installClipboardBridge({ nav: nav1, doc: fakeDoc({ execOk: false }), copyViaServer: async () => assert.fail('not needed') });
  await nav1.clipboard.writeText('/w/a.ts');
  assert.equal(nativeGot, '/w/a.ts');

  // 2. Native blocked (iframe permissions policy): the server writes the OS clipboard, even if
  //    execCommand would claim success
  const nav3 = { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } };
  let serverGot = null;
  installClipboardBridge({ nav: nav3, doc: fakeDoc({ execOk: true }), copyViaServer: async (t) => (serverGot = t) });
  await nav3.clipboard.writeText('/w/src/lib');
  assert.equal(serverGot, '/w/src/lib');

  // 3. Native blocked and no OS clipboard tool: textarea + execCommand
  const nav2 = { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } };
  installClipboardBridge({ nav: nav2, doc: fakeDoc({ execOk: true }), copyViaServer: async () => { throw new Error('no tool'); } });
  await nav2.clipboard.writeText('x');

  // 4. No navigator.clipboard at all
  const nav4 = {};
  let got4 = null;
  installClipboardBridge({ nav: nav4, doc: fakeDoc({ execOk: false }), copyViaServer: async (t) => (got4 = t) });
  await nav4.clipboard.writeText('y');
  assert.equal(got4, 'y');

  // 5. Everything fails -> rejects (the caller shows "Could not copy")
  const nav5 = { clipboard: { writeText: async () => { throw new Error('no'); } } };
  installClipboardBridge({ nav: nav5, doc: fakeDoc({ execOk: false }), copyViaServer: async () => { throw new Error('no tool'); } });
  await assert.rejects(nav5.clipboard.writeText('z'));

  // Installing twice keeps the first bridge
  assert.equal(installClipboardBridge({ nav: nav3, doc: fakeDoc({ execOk: false }), copyViaServer: async () => {} }), false);
});

test('OS clipboard: pbcopy on macOS, Set-Clipboard on Windows, wl-copy/xclip/xsel on Linux', async () => {
  const runs = [];
  const run = async (cmd, args, input) => {
    runs.push([cmd, args, input]);
    if (cmd === 'wl-copy') throw new Error('ENOENT');
  };
  assert.equal(await writeSystemClipboard('/w/a.ts', { platform: 'darwin', run }), 'pbcopy');
  assert.deepEqual(runs.pop(), ['/usr/bin/pbcopy', [], '/w/a.ts']);
  assert.equal(await writeSystemClipboard('C:\\w', { platform: 'win32', run }), 'Set-Clipboard');
  assert.equal(runs.pop()[2], 'C:\\w', 'text goes through stdin, never the command line');
  assert.equal(await writeSystemClipboard('x', { platform: 'linux', run }), 'xclip');
  await assert.rejects(
    writeSystemClipboard('x', { platform: 'linux', run: async () => { throw new Error('ENOENT'); } }),
    /No clipboard tool/,
  );
});

test('Find in Folder: "./folder" include patterns match workspace-relative paths', () => {
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-fif-'));
  try {
    mkdirSync(join(ws, 'src', 'lib'), { recursive: true });
    mkdirSync(join(ws, 'docs'));
    writeFileSync(join(ws, 'src', 'lib', 'a.ts'), 'needle\n');
    writeFileSync(join(ws, 'docs', 'b.md'), 'needle\n');
    const files = (glob) => searchWorkspace(ws, { query: 'needle', includeGlob: glob, useIgnoreFiles: false }).files.map((f) => f.relPath).sort();
    assert.deepEqual(files('./src/lib'), ['src/lib/a.ts']);
    assert.deepEqual(files('./docs'), ['docs/b.md']);
    assert.deepEqual(files(''), ['docs/b.md', 'src/lib/a.ts']);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
