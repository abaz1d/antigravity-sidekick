import { esc } from '../highlight.mjs';

const MAX_ITEM_CHARS = 24000;
const MAX_TOTAL_CONTEXT_CHARS = 64000;

export function capText(raw, limit = MAX_ITEM_CHARS) {
  const str = String(raw || '');
  if (str.length <= limit) return { text: str, truncated: false };
  return {
    text: `${str.slice(0, limit)}\n… (truncated to ${limit.toLocaleString()} chars)`,
    truncated: true,
  };
}

export function toFileUri(absPath) {
  if (!absPath || typeof absPath !== 'string') return '';
  const normalized = absPath.replace(/\\/g, '/');
  const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
  const encoded = withLeadingSlash
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://${encoded}`;
}

export function formatRangeSuffix(startLine, endLine) {
  if (!startLine || startLine < 1) return '';
  if (endLine && endLine > startLine) return `#L${startLine}-L${endLine}`;
  return `#L${startLine}`;
}

export function buildContextItemKey(desc) {
  if (!desc) return '';
  if (desc.kind === 'commit') return `commit:${desc.workspace}::${desc.commitHash}`;
  if (desc.kind === 'diff') {
    return `diff:${desc.workspace}::${desc.staged ? 'staged:' : ''}${desc.relPath}`;
  }
  if (desc.kind === 'dir') {
    return `dir:${desc.workspace}::${desc.relPath || ''}`;
  }
  const range =
    desc.startLine && desc.startLine > 0
      ? `:${desc.startLine}-${desc.endLine || desc.startLine}`
      : '';
  return `file:${desc.workspace}::${desc.relPath}${range}`;
}

export function buildContextPillLabel(desc) {
  if (!desc) return '';
  if (desc.kind === 'commit') {
    return `${(desc.commitHash || '').slice(0, 7)}`;
  }
  if (desc.kind === 'dir') {
    return desc.relPath ? `${desc.name}/` : `${desc.name || desc.workspace.split('/').pop()}/`;
  }
  if (desc.kind === 'diff') {
    return `${desc.name} (${desc.staged ? 'Staged' : 'Diff'})`;
  }
  if (desc.startLine && desc.startLine > 0) {
    const end = desc.endLine && desc.endLine > desc.startLine ? `-${desc.endLine}` : '';
    return `${desc.name}:L${desc.startLine}${end}`;
  }
  return desc.name || desc.relPath;
}

export function buildDragDataPayloads(desc) {
  if (!desc) return {};
  const absPath = desc.absPath || (desc.relPath ? `${desc.workspace}/${desc.relPath}` : desc.workspace);
  const fileUri = toFileUri(absPath);
  const rangeSuffix = formatRangeSuffix(desc.startLine, desc.endLine);
  const uriWithRange = `${fileUri}${rangeSuffix}`;
  const label = buildContextPillLabel(desc);
  const mdLink = `[${label}](${uriWithRange})`;

  let plain = absPath;
  if (desc.kind === 'commit') {
    plain = `Commit ${desc.commitHash} (${desc.workspace})`;
  } else if (desc.snippet) {
    plain = `${mdLink}\n\`\`\`${desc.language || ''}\n${desc.snippet}\n\`\`\``;
  } else if (rangeSuffix) {
    plain = `${absPath}${rangeSuffix}`;
  }

  const payloads = {
    'text/uri-list': fileUri,
    'application/vnd.code.uri-list': fileUri,
    ResourceURLs: JSON.stringify([fileUri]),
    codefiles: JSON.stringify([absPath]),
    'text/markdown': mdLink,
    'text/plain': plain,
    'application/x-sidekick-context': JSON.stringify({
      kind: desc.kind,
      workspace: desc.workspace,
      relPath: desc.relPath || '',
      absPath,
      name: desc.name || '',
      startLine: desc.startLine || null,
      endLine: desc.endLine || null,
      staged: Boolean(desc.staged),
      untracked: Boolean(desc.untracked),
      commitHash: desc.commitHash || null,
    }),
  };

  if (desc.kind === 'file' && desc.name) {
    // An http(s) URL lets Chromium save a copy when the file is dropped onto Finder / the desktop
    payloads.DownloadURL = desc.downloadUrl
      ? `application/octet-stream:${desc.name}:${desc.downloadUrl}`
      : `text/plain:${desc.name}:${fileUri}`;
  }

  return payloads;
}

export function formatContextBlock(desc, resolved = {}) {
  const ws = desc.workspace || '';
  const rel = desc.relPath || '';
  const absPath = desc.absPath || (rel ? `${ws}/${rel}` : ws);
  const fileUri = toFileUri(absPath);

  if (desc.kind === 'dir') {
    const entries = Array.isArray(resolved.entries) ? resolved.entries : [];
    const lines = entries.slice(0, 200).map((e) => `- [${e.type === 'dir' ? 'dir' : 'file'}] ${e.relPath || e.name}`);
    if (entries.length > 200) {
      lines.push(`- … (${entries.length - 200} more items)`);
    }
    const listing = lines.length > 0 ? lines.join('\n') : '(empty directory)';
    return {
      text: `Directory \`${rel || desc.name || absPath}\` (path: \`${absPath}\`, URI: ${fileUri}):\n${listing}`,
      truncated: entries.length > 200,
    };
  }

  if (desc.kind === 'diff' || desc.kind === 'commit') {
    const capped = capText(resolved.diff || '(No diff output)');
    const heading =
      desc.kind === 'commit'
        ? `Git commit \`${desc.commitHash}\` (workspace: \`${ws}\`)`
        : `Git ${desc.staged ? 'staged ' : ''}diff for \`${rel}\` (path: \`${absPath}\`, URI: ${fileUri})`;
    return {
      text: `${heading}:\n\n\`\`\`diff\n${capped.text}\n\`\`\``,
      truncated: capped.truncated,
    };
  }

  if (resolved.binary) {
    return {
      text: `File \`${rel}\` (path: \`${absPath}\`, URI: ${fileUri}, binary, ${resolved.size || 0} bytes)`,
      truncated: false,
    };
  }

  const content = String(resolved.content ?? '');
  const lang = resolved.language || desc.language || '';
  if (desc.startLine && desc.startLine > 0) {
    const allLines = content.split(/\r?\n/);
    const start = Math.max(1, Math.min(desc.startLine, desc.endLine || desc.startLine));
    const end = Math.max(start, desc.endLine || desc.startLine);
    const slice = allLines.slice(start - 1, end).join('\n');
    const capped = capText(slice);
    const rangeUri = `${fileUri}${formatRangeSuffix(start, end)}`;
    return {
      text: `Excerpt from \`${rel}\` (lines ${start}-${end}, path: \`${absPath}\`, URI: ${rangeUri}):\n\n\`\`\`${lang}\n${capped.text}\n\`\`\``,
      truncated: capped.truncated,
    };
  }

  const capped = capText(content);
  return {
    text: `File \`${rel}\` (path: \`${absPath}\`, URI: ${fileUri}):\n\n\`\`\`${lang}\n${capped.text}\n\`\`\``,
    truncated: capped.truncated,
  };
}

export function createDragContextController({
  app,
  state,
  callTool,
  showToast,
  ICONS,
  fileIconSvg,
  openFileTab,
  openDiffTab,
  toggleDirectory,
  downloadUrlFor = null,
}) {
  // Ordered map of key -> { key, desc, label, text, truncated }
  const basket = new Map();
  let activeDragDesc = null;
  let dragFromTab = false; // moving an editor tab: arranging tabs is the point, attaching only by dragging out to chat
  let droppedInsideZone = false;
  let cancelledByEscape = false;
  let leftViewportDuringDrag = false;
  let lastDragX = 0;
  let lastDragY = 0;
  let ghostEl = null;
  let dropZoneEl = null;
  let trayEl = null;

  function ensureDomMounted() {
    const shell = document.getElementById('app');
    const statusbar = shell?.querySelector('.statusbar');
    if (!shell || !statusbar) return;

    if (!dropZoneEl) {
      dropZoneEl = document.createElement('div');
      dropZoneEl.id = 'skContextDropZone';
      dropZoneEl.className = 'sk-context-dropzone';
      dropZoneEl.hidden = true;
      dropZoneEl.setAttribute('role', 'region');
      dropZoneEl.setAttribute('aria-label', 'Drop to attach to Antigravity chat context');
      shell.insertBefore(dropZoneEl, statusbar);

      dropZoneEl.addEventListener('dragenter', (e) => {
        e.preventDefault();
        dropZoneEl.classList.add('drag-over');
      });
      dropZoneEl.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        dropZoneEl.classList.add('drag-over');
      });
      dropZoneEl.addEventListener('dragleave', (e) => {
        if (!dropZoneEl.contains(e.relatedTarget)) {
          dropZoneEl.classList.remove('drag-over');
        }
      });
      dropZoneEl.addEventListener('drop', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        droppedInsideZone = true;
        dropZoneEl.classList.remove('drag-over');
        hideDropZone();
        let desc = activeDragDesc;
        if (!desc && e.dataTransfer) {
          try {
            const raw = e.dataTransfer.getData('application/x-sidekick-context');
            if (raw) desc = JSON.parse(raw);
          } catch {
            // Ignore malformed external payload
          }
        }
        if (desc) {
          await attachDescriptor(desc);
        }
      });
    }

    if (!trayEl) {
      trayEl = document.createElement('div');
      trayEl.id = 'skContextTray';
      trayEl.className = 'sk-context-tray';
      trayEl.hidden = true;
      trayEl.setAttribute('aria-label', 'Attached Antigravity Chat Context');
      shell.insertBefore(trayEl, statusbar);

      trayEl.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        trayEl.classList.add('drag-over');
      });
      trayEl.addEventListener('dragleave', (e) => {
        if (!trayEl.contains(e.relatedTarget)) {
          trayEl.classList.remove('drag-over');
        }
      });
      trayEl.addEventListener('drop', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        droppedInsideZone = true;
        trayEl.classList.remove('drag-over');
        hideDropZone();
        if (activeDragDesc) {
          await attachDescriptor(activeDragDesc);
        }
      });

      trayEl.addEventListener('click', (e) => {
        const rmBtn = e.target.closest('[data-ctx-remove]');
        if (rmBtn) {
          e.stopPropagation();
          removeContextItem(rmBtn.dataset.ctxRemove);
          return;
        }
        const clearBtn = e.target.closest('[data-ctx-clear]');
        if (clearBtn) {
          e.stopPropagation();
          clearContextBasket();
          return;
        }
        const addActiveBtn = e.target.closest('[data-ctx-add-active]');
        if (addActiveBtn) {
          e.stopPropagation();
          attachActiveTab();
          return;
        }
        const pillBtn = e.target.closest('[data-ctx-open]');
        if (pillBtn) {
          const item = basket.get(pillBtn.dataset.ctxOpen);
          if (!item) return;
          const d = item.desc;
          if (d.kind === 'file') {
            openFileTab?.(d.relPath, d.startLine || null, d.workspace);
          } else if (d.kind === 'diff') {
            openDiffTab?.({ relPath: d.relPath, name: d.name, untracked: d.untracked }, d.staged, d.workspace);
          } else if (d.kind === 'dir' && d.relPath) {
            toggleDirectory?.(d.workspace, d.relPath);
          }
        }
      });
    }
  }

  function showDropZone(desc) {
    ensureDomMounted();
    if (!dropZoneEl) return;
    const label = buildContextPillLabel(desc);
    const kindBadge = desc.kind === 'dir' ? 'Folder' : desc.kind === 'diff' ? 'Diff' : desc.startLine ? 'Selection' : 'File';
    dropZoneEl.innerHTML = `
      <span class="sk-dropzone-icon">${ICONS.plus}</span>
      <span>Drop here (or drag into Chat) to attach <strong>${esc(label)}</strong> <span class="sk-dropzone-kind">${esc(kindBadge)}</span> as context</span>
    `;
    dropZoneEl.hidden = false;
  }

  function hideDropZone() {
    if (dropZoneEl) {
      dropZoneEl.hidden = true;
      dropZoneEl.classList.remove('drag-over');
    }
    if (trayEl) {
      trayEl.classList.remove('drag-over');
    }
    if (ghostEl) {
      ghostEl.remove();
      ghostEl = null;
    }
  }

  async function syncModelContext() {
    const blocks = [];
    let totalChars = 0;
    for (const item of basket.values()) {
      if (totalChars + item.text.length > MAX_TOTAL_CONTEXT_CHARS) {
        const remaining = Math.max(1024, MAX_TOTAL_CONTEXT_CHARS - totalChars);
        const capped = capText(item.text, remaining);
        blocks.push({ type: 'text', text: capped.text });
        break;
      }
      blocks.push({ type: 'text', text: item.text });
      totalChars += item.text.length;
    }

    try {
      await app.updateModelContext({ content: blocks });
      return true;
    } catch {
      return false;
    }
  }

  function renderTray() {
    ensureDomMounted();
    if (!trayEl) return;
    if (basket.size === 0) {
      trayEl.hidden = true;
      trayEl.innerHTML = '';
      return;
    }

    const pillsHtml = [];
    for (const item of basket.values()) {
      const d = item.desc;
      const ext = d.name && d.name.includes('.') ? `.${d.name.split('.').pop().toLowerCase()}` : '';
      const icon =
        d.kind === 'dir'
          ? ICONS.folderClosed
          : d.kind === 'commit' || d.kind === 'diff'
            ? ICONS.branch
            : fileIconSvg(d.name || d.relPath, ext);
      pillsHtml.push(`
        <div class="sk-ctx-pill" data-ctx-open="${esc(item.key)}" title="${esc(d.absPath || d.relPath)}">
          <span class="tree-icon">${icon}</span>
          <span class="sk-ctx-pill-label">${esc(item.label)}</span>
          <button type="button" class="sk-ctx-pill-rm" data-ctx-remove="${esc(item.key)}" title="Remove from chat context" aria-label="Remove ${esc(item.label)}">×</button>
        </div>
      `);
    }

    trayEl.hidden = false;
    trayEl.innerHTML = `
      <div class="sk-ctx-header">
        <span class="sk-ctx-title">Context (${basket.size})</span>
        <div class="sk-ctx-pills scroller">${pillsHtml.join('')}</div>
        <button type="button" class="sk-ctx-clear" data-ctx-clear="1" title="Clear all attached chat context">Clear</button>
      </div>
    `;
  }

  async function resolveDescriptorContent(desc) {
    const ws = desc.workspace || state.workspace;
    if (desc.kind === 'dir') {
      const cacheKey = `${ws}::${desc.relPath || ''}`;
      if (state.treeChildren.has(cacheKey)) {
        return { entries: state.treeChildren.get(cacheKey) || [] };
      }
      const res = await callTool('sidekick_list_dir', {
        workspace: ws,
        relPath: desc.relPath || '',
      });
      return { entries: res.entries || [] };
    }

    if (desc.kind === 'commit') {
      const existingTab = state.tabs.find(
        (t) => t.kind === 'commit' && t.workspace === ws && t.commitHash === desc.commitHash && t.data,
      );
      if (existingTab?.data) return existingTab.data;
      return callTool('sidekick_git_info', {
        workspace: ws,
        kind: 'show',
        hash: desc.commitHash,
      });
    }

    if (desc.kind === 'diff') {
      const existingTab = state.tabs.find(
        (t) =>
          t.kind === 'diff' &&
          t.workspace === ws &&
          t.relPath === desc.relPath &&
          Boolean(t.staged) === Boolean(desc.staged) &&
          t.data,
      );
      if (existingTab?.data) return existingTab.data;
      return callTool('sidekick_git_diff', {
        workspace: ws,
        relPath: desc.relPath,
        staged: Boolean(desc.staged),
        untracked: Boolean(desc.untracked),
      });
    }

    // kind === 'file'
    const existingTab = state.tabs.find(
      (t) => t.kind === 'file' && t.workspace === ws && t.relPath === desc.relPath && t.data && !t.stale,
    );
    if (existingTab?.data) return existingTab.data;
    return callTool('sidekick_read_file', {
      workspace: ws,
      relPath: desc.relPath,
    });
  }

  async function attachDescriptor(desc) {
    if (!desc || (!desc.workspace && !state.workspace)) return false;
    const normalized = {
      ...desc,
      workspace: desc.workspace || state.workspace,
    };
    normalized.absPath =
      normalized.absPath ||
      (normalized.relPath ? `${normalized.workspace}/${normalized.relPath}` : normalized.workspace);
    if (!normalized.name) {
      normalized.name = (normalized.relPath || normalized.workspace).split('/').pop() || normalized.workspace;
    }

    try {
      const resolved = await resolveDescriptorContent(normalized);
      const formatted = formatContextBlock(normalized, resolved);
      const key = buildContextItemKey(normalized);
      const label = buildContextPillLabel(normalized);

      basket.set(key, {
        key,
        desc: normalized,
        label,
        text: formatted.text,
        truncated: formatted.truncated,
      });

      renderTray();
      const synced = await syncModelContext();
      if (synced) {
        showToast(
          `Attached ${label} to chat context${basket.size > 1 ? ` (${basket.size} items)` : ''}`,
        );
      } else {
        try {
          await navigator.clipboard.writeText(formatted.text);
          showToast(`Copied ${label} context to clipboard`);
        } catch {
          showToast(`Prepared ${label} context`);
        }
      }
      return true;
    } catch (err) {
      showToast(`Attach failed: ${err.message}`);
      return false;
    }
  }

  async function removeContextItem(key) {
    if (!basket.has(key)) return;
    const removed = basket.get(key);
    basket.delete(key);
    renderTray();
    await syncModelContext();
    showToast(`Removed ${removed.label} from chat context`);
  }

  async function clearContextBasket() {
    basket.clear();
    renderTray();
    await syncModelContext();
    showToast('Cleared chat context');
  }

  function descriptorFromTab(tab) {
    if (!tab || tab.kind === 'sftp') return null;
    const ws = tab.workspace || state.workspace;
    if (tab.kind === 'commit') {
      return {
        kind: 'commit',
        workspace: ws,
        relPath: tab.relPath,
        absPath: ws,
        name: tab.name,
        commitHash: tab.commitHash,
      };
    }
    if (tab.kind === 'diff') {
      return {
        kind: 'diff',
        workspace: ws,
        relPath: tab.relPath,
        absPath: `${ws}/${tab.relPath}`,
        name: tab.relPath.split('/').pop(),
        staged: Boolean(tab.staged),
        untracked: Boolean(tab.untracked),
      };
    }
    const startLine = tab.selStart ? Math.min(tab.selStart, tab.selEnd || tab.selStart) : null;
    const endLine = tab.selStart ? Math.max(tab.selStart, tab.selEnd || tab.selStart) : null;
    let snippet = null;
    let language = tab.data?.language || '';
    if (startLine && tab.data?.content && !tab.data.binary) {
      const lines = tab.data.content.split(/\r?\n/);
      snippet = lines.slice(startLine - 1, endLine).join('\n');
    }
    return {
      kind: 'file',
      workspace: ws,
      relPath: tab.relPath,
      absPath: `${ws}/${tab.relPath}`,
      name: tab.name || tab.relPath.split('/').pop(),
      startLine,
      endLine,
      snippet,
      language,
    };
  }

  async function attachActiveTab() {
    const tab = state.tabs.find((t) => t.key === state.activeTabKey);
    const desc = descriptorFromTab(tab);
    if (!desc) return false;
    return attachDescriptor(desc);
  }

  function resolveDraggableFromTarget(target) {
    if (!target || !(target instanceof Element)) return null;
    if (target.closest('input, textarea, .sash, .sash-h, .sftp-mode, .row-actions, .tab-close, .sk-ctx-pill-rm')) {
      return null;
    }

    // 1. Selected or specific code line inside open file viewer
    const codeLine = target.closest('#viewerBody .code-line[data-line]');
    if (codeLine) {
      const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
      if (!activeTab || activeTab.kind !== 'file') return null;
      const lineNum = Number(codeLine.dataset.line);
      const selLo = activeTab.selStart
        ? Math.min(activeTab.selStart, activeTab.selEnd || activeTab.selStart)
        : lineNum;
      const selHi = activeTab.selStart
        ? Math.max(activeTab.selStart, activeTab.selEnd || activeTab.selStart)
        : lineNum;
      const startLine = lineNum >= selLo && lineNum <= selHi ? selLo : lineNum;
      const endLine = lineNum >= selLo && lineNum <= selHi ? selHi : lineNum;
      const ws = activeTab.workspace || state.workspace;
      const lines = (activeTab.data?.content || '').split(/\r?\n/);
      return {
        kind: 'file',
        workspace: ws,
        relPath: activeTab.relPath,
        absPath: `${ws}/${activeTab.relPath}`,
        name: activeTab.name,
        startLine,
        endLine,
        snippet: lines.slice(startLine - 1, endLine).join('\n'),
        language: activeTab.data?.language || '',
      };
    }

    // 2. Currently open file via Breadcrumb path
    const crumb = target.closest('#breadcrumbPath');
    if (crumb) {
      const activeTab = state.tabs.find((t) => t.key === state.activeTabKey);
      return descriptorFromTab(activeTab);
    }

    // 3. Open Tab in Tabs Bar
    const tabEl = target.closest('.tab-item[data-tab-key]');
    if (tabEl) {
      const tab = state.tabs.find((t) => t.key === tabEl.dataset.tabKey);
      return descriptorFromTab(tab);
    }

    // 4. Explorer File or Folder Row
    const treeRow = target.closest('.tree-row[data-rel]');
    if (treeRow) {
      const ws = treeRow.dataset.ws || state.workspace;
      const relPath = treeRow.dataset.rel;
      const isDir = treeRow.dataset.type === 'dir';
      return {
        kind: isDir ? 'dir' : 'file',
        workspace: ws,
        relPath,
        absPath: relPath ? `${ws}/${relPath}` : ws,
        name: relPath.split('/').pop() || ws.split('/').pop(),
        downloadUrl: !isDir && downloadUrlFor ? downloadUrlFor(ws, relPath) : null,
      };
    }

    // 5. Explorer Root Folder Header
    const rootHeader = target.closest('.section-header[data-toggle-root]');
    if (rootHeader) {
      const ws = rootHeader.dataset.toggleRoot;
      return {
        kind: 'dir',
        workspace: ws,
        relPath: '',
        absPath: ws,
        name: ws.split('/').pop() || ws,
      };
    }

    // 6. Search Match Row
    const matchRow = target.closest('.search-match-row[data-open-file]');
    if (matchRow) {
      const ws = matchRow.dataset.ws || state.workspace;
      const relPath = matchRow.dataset.openFile;
      const line = Number(matchRow.dataset.line) || null;
      return {
        kind: 'file',
        workspace: ws,
        relPath,
        absPath: `${ws}/${relPath}`,
        name: relPath.split('/').pop(),
        startLine: line,
        endLine: line,
      };
    }

    // 7. Search File Group Row
    const searchFileRow = target.closest('.search-file-row[data-toggle-file]');
    if (searchFileRow) {
      const [ws, relPath] = (searchFileRow.dataset.toggleFile || '').split('::');
      if (ws && relPath) {
        return {
          kind: 'file',
          workspace: ws,
          relPath,
          absPath: `${ws}/${relPath}`,
          name: relPath.split('/').pop(),
        };
      }
    }

    // 8. Source Control Changed File Row
    const gitRow = target.closest('.tree-row[data-git-rel]');
    if (gitRow) {
      const ws = gitRow.dataset.gitWs || state.workspace;
      const relPath = gitRow.dataset.gitRel;
      const staged = gitRow.dataset.staged === '1';
      const isDeleted = gitRow.classList.contains('git-D');
      return {
        kind: isDeleted ? 'diff' : 'file',
        workspace: ws,
        relPath,
        absPath: `${ws}/${relPath}`,
        name: relPath.split('/').pop(),
        staged,
      };
    }

    // 9. Source Control Graph Commit Row
    const commitRow = target.closest('.scm-graph-row[data-scm-commit-idx]');
    if (commitRow) {
      const ws = commitRow.dataset.scmCommitWs || state.workspace;
      const logState = state.gitLogByWs?.get(ws);
      const commit = logState?.commits?.[Number(commitRow.dataset.scmCommitIdx)];
      if (commit) {
        return {
          kind: 'commit',
          workspace: ws,
          relPath: commit.shortHash,
          absPath: ws,
          name: commit.shortHash,
          commitHash: commit.hash,
        };
      }
    }

    return null;
  }

  function markDraggableElements(root = document) {
    const selectors = [
      '.tree-row[data-rel]',
      '.section-header[data-toggle-root]',
      '.tab-item[data-tab-key]',
      '#breadcrumbPath',
      '#viewerBody .code-line.selected-line',
      '.search-file-row[data-toggle-file]',
      '.search-match-row[data-open-file]',
      '.tree-row[data-git-rel]',
      '.scm-graph-row[data-scm-commit-idx]',
    ];
    root.querySelectorAll?.(selectors.join(','))?.forEach((el) => {
      if (el.closest('.sftp-mode')) return;
      if (el.getAttribute('draggable') !== 'true') {
        el.setAttribute('draggable', 'true');
      }
    });
  }

  function wireDragEvents() {
    ensureDomMounted();
    markDraggableElements();

    let markFrame = null;
    const scheduleMarkDraggable = () => {
      if (markFrame !== null) return;
      markFrame = requestAnimationFrame(() => {
        markFrame = null;
        markDraggableElements();
      });
    };

    const observer = new MutationObserver((mutations) => {
      // Ignore high-frequency typing/terminal updates that never create draggable rows
      const relevant = mutations.some((m) => {
        const el = m.target instanceof Element ? m.target : m.target?.parentElement;
        if (!el) return true;
        if (el.closest('.sk-monaco-host, #termViewport')) return false;
        return true;
      });
      if (relevant) scheduleMarkDraggable();
    });
    const appEl = document.getElementById('app');
    if (appEl) {
      observer.observe(appEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }

    document.addEventListener('dragstart', (e) => {
      const desc = resolveDraggableFromTarget(e.target);
      if (!desc) return;

      // Hold Alt while dragging a Source Control file row to force attaching its Git Diff
      if (e.altKey && e.target.closest?.('.tree-row[data-git-rel]')) {
        desc.kind = 'diff';
      }

      activeDragDesc = desc;
      dragFromTab = Boolean(e.target.closest?.('.tab-item[data-tab-key]'));
      droppedInsideZone = false;
      cancelledByEscape = false;
      leftViewportDuringDrag = false;
      lastDragX = e.clientX;
      lastDragY = e.clientY;

      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'copyMove';
        const payloads = buildDragDataPayloads(desc);
        for (const [mime, val] of Object.entries(payloads)) {
          try {
            e.dataTransfer.setData(mime, val);
          } catch {
            // Some browsers restrict custom MIME types; standard ones still succeed
          }
        }

        // Render compact drag ghost badge
        ghostEl = document.createElement('div');
        ghostEl.className = 'sk-drag-ghost';
        ghostEl.textContent = `📎 ${buildContextPillLabel(desc)}`;
        document.body.appendChild(ghostEl);
        try {
          e.dataTransfer.setDragImage(ghostEl, 12, 14);
        } catch {}
      }

      // The bar shifts the layout under the pointer, so tabs skip it
      if (!dragFromTab) requestAnimationFrame(() => showDropZone(desc));
    });

    document.addEventListener('dragover', (e) => {
      if (!activeDragDesc) return;
      lastDragX = e.clientX;
      lastDragY = e.clientY;
      leftViewportDuringDrag = false;
    });

    document.addEventListener('dragleave', (e) => {
      if (!activeDragDesc) return;
      const atEdge =
        e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth - 1 ||
        e.clientY >= window.innerHeight - 1;
      // Letting go where nothing accepts the drop also fires a `dragleave` without a target, from
      // inside the pane (or at 0,0). For tabs only really crossing the pane edge counts.
      const crossed = dragFromTab ? atEdge && !(e.clientX === 0 && e.clientY === 0) : !e.relatedTarget || atEdge;
      if (crossed) leftViewportDuringDrag = true;
    });

    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && activeDragDesc) {
          cancelledByEscape = true;
          hideDropZone();
        }
      },
      { capture: true, ...(typeof window !== 'undefined' && window.__skWindowSignal ? { signal: window.__skWindowSignal } : {}) },
    );

    // A drop handled inside the pane (e.g. a tab moved to another group) is not "dragged out to chat".
    // Its source may be re-rendered before `dragend` fires, so clean up here too.
    document.addEventListener(
      'drop',
      () => {
        if (!activeDragDesc) return;
        droppedInsideZone = true;
        setTimeout(() => {
          activeDragDesc = null;
          hideDropZone();
        }, 0);
      },
      true,
    );

    document.addEventListener('dragend', async (e) => {
      const desc = activeDragDesc;
      activeDragDesc = null;
      hideDropZone();
      if (!desc || cancelledByEscape || droppedInsideZone) return;

      // If user dragged the item out of the Sidekick pane and dropped it on the Antigravity Desktop chat area,
      // automatically attach it to the pending model context!
      // A tab only counts when the pointer really left the pane; some browsers report 0,0 for a
      // dragend nobody handled, which must not look like "dropped on the chat".
      const outOfBounds = dragFromTab
        ? leftViewportDuringDrag
        : leftViewportDuringDrag ||
        e.clientX <= 4 ||
        e.clientY <= 4 ||
        e.clientX >= window.innerWidth - 4 ||
        e.clientY >= window.innerHeight - 4 ||
        lastDragX <= 8 ||
        lastDragY <= 8 ||
        lastDragX >= window.innerWidth - 8 ||
        lastDragY >= window.innerHeight - 8;

      if (outOfBounds) {
        await attachDescriptor(desc);
      }
    });
  }

  return {
    mount: wireDragEvents,
    attachDescriptor,
    attachActiveTab,
    removeContextItem,
    clearContextBasket,
    getBasketSize: () => basket.size,
  };
}
