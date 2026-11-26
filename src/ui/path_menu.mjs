// Context menu for a file, folder or workspace root in the Explorer (VS Code order and labels).
// Pure: every effect goes through `actions`, so the menu can be unit tested.

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const IS_WIN = typeof navigator !== 'undefined' && /Win/.test(navigator.platform || '');

export function revealLabel(platform) {
  if (platform === 'mac') return 'Reveal in Finder';
  if (platform === 'win') return 'Reveal in File Explorer';
  return 'Open Containing Folder';
}

/**
 * @param {{ ws: string, relPath?: string, isDir?: boolean, isRoot?: boolean, multiRoot?: boolean, platform?: 'mac'|'win'|'linux' }} target
 * @param {Record<string, Function>} actions newEntry, openToSide, openWith, reveal, openTerminal, attach,
 *   copyText, duplicate, rename, trash, addFolder, removeFolder, closeFolder
 */
export function buildPathMenuItems(target, actions) {
  const { ws, relPath = '', isDir = false, isRoot = false, multiRoot = false } = target;
  const platform = target.platform || (IS_MAC ? 'mac' : IS_WIN ? 'win' : 'linux');
  const isMac = platform === 'mac';
  const absPath = relPath ? `${ws}/${relPath}` : ws;
  const relLabel = relPath || ws.split('/').pop() || ws;
  const parentOfRel = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
  const termCwd = isDir ? absPath : parentOfRel ? `${ws}/${parentOfRel}` : ws;
  const parentRelForNew = isDir ? relPath : parentOfRel;
  const items = [
    { label: 'New File…', onClick: () => actions.newEntry('newFile', { ws, parentRel: parentRelForNew }) },
    { label: 'New Folder…', onClick: () => actions.newEntry('newDir', { ws, parentRel: parentRelForNew }) },
    { sep: true },
  ];

  if (!isDir) {
    items.push(
      { label: 'Open to the Side', hint: isMac ? '⌃↩' : 'Ctrl+Enter', onClick: () => actions.openToSide(ws, relPath, absPath) },
      { label: 'Open With...', onClick: () => actions.openWith(absPath) },
    );
  }

  items.push(
    { label: revealLabel(platform), hint: isMac ? '⌥⌘R' : 'Shift+Alt+R', onClick: () => actions.reveal(absPath) },
    { label: 'Open in Integrated Terminal', onClick: () => actions.openTerminal(termCwd) },
    {
      label: 'Attach to Chat Context',
      onClick: () =>
        actions.attach({
          kind: isDir ? 'dir' : 'file',
          workspace: ws,
          relPath,
          absPath,
          name: relLabel.split('/').pop() || relLabel,
        }),
    },
    { sep: true },
    { label: 'Copy Path', hint: isMac ? '⌥⌘C' : 'Shift+Alt+C', onClick: () => actions.copyText(absPath, 'Copied path') },
    { label: 'Copy Relative Path', hint: isMac ? '⌥⇧⌘C' : 'Ctrl+K Ctrl+Shift+C', onClick: () => actions.copyText(relLabel, 'Copied relative path') },
  );

  if (!isRoot && relPath) {
    items.push({ sep: true });
    if (!isDir) items.push({ label: 'Duplicate File', onClick: () => actions.duplicate(ws, relPath) });
    items.push(
      { label: 'Rename…', hint: 'F2', onClick: () => actions.rename(ws, relPath) },
      { label: 'Delete…', hint: isMac ? '⌘⌫' : 'Del', danger: true, onClick: () => actions.trash(ws, relPath) },
    );
  }

  if (isRoot) {
    items.push({ sep: true }, { label: 'Add Folder to Workspace…', onClick: () => actions.addFolder() });
    if (multiRoot) {
      items.push({ label: 'Remove Folder from Workspace', danger: true, onClick: () => actions.removeFolder(ws) });
    } else {
      items.push({ label: 'Close Folder', onClick: () => actions.closeFolder() });
    }
  }

  return items;
}
