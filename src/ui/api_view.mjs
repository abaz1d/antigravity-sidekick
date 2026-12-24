import { esc, highlightLine } from '../highlight.mjs';
import { isSensitiveHeaderKey } from './settings_view.mjs';
import { ci } from './codicons.mjs';
import { resolveApiLimits } from '../api_limits.mjs';
import { wireSashDrag } from './sash_drag.mjs';

const API_ICONS = {
  importIcon: ci('cloud-download'),
  wsIcon: ci('plug'),
  trash: ci('trash'),
  folder: ci('folder'),
  folderOpen: ci('folder-opened'),
  unlink: ci('close'),
  run: ci('play'),
  runAll: ci('run-all'),
  eye: ci('eye'),
  eyeClosed: ci('eye-closed'),
  lock: ci('lock'),
  pin: ci('pinned'),
  splitV: ci('split-vertical'),
  splitH: ci('split-horizontal'),
  code: ci('code'),
  search: ci('search'),
  copy: ci('copy'),
  check: ci('check'),
  warning: ci('warning'),
  edit: ci('edit'),
  preview: ci('open-preview'),
  tree: ci('list-tree'),
  close: ci('close'),
  chevronRight: ci('chevron-right'),
  chevronDown: ci('chevron-down'),
  up: ci('chevron-up'),
  down: ci('chevron-down'),
  vars: ci('symbol-variable'),
  shield: ci('shield'),
};

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'WS'];

function shortMethod(m) {
  const up = String(m || 'GET').toUpperCase();
  return up === 'DELETE' ? 'DEL' : up === 'OPTIONS' ? 'OPT' : up;
}

function methodClass(m) {
  const up = String(m || 'GET').toUpperCase();
  if (up === 'WS') return 'm-ws';
  if (up === 'GET' || up === 'HEAD') return 'm-get';
  if (up === 'POST') return 'm-post';
  if (up === 'PUT' || up === 'PATCH') return 'm-put';
  if (up === 'DELETE') return 'm-del';
  return 'm-other';
}

function formatWsTime(ts) {
  const d = new Date(ts || Date.now());
  const p2 = (n) => String(n).padStart(2, '0');
  const p3 = (n) => String(n).padStart(3, '0');
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}`;
}

function formatResponseBody(r, pretty) {
  if (!r) return '';
  if (!r.isJson || !pretty) return r.bodyText || '';
  if (r._prettyCache !== undefined) return r._prettyCache;
  try {
    r._prettyCache = JSON.stringify(JSON.parse(r.bodyText), null, 2);
  } catch {
    r._prettyCache = r.bodyText || '';
  }
  return r._prettyCache;
}

function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function cloneRequest(req) {
  return {
    name: req?.name || 'New Request',
    method: req?.method || 'GET',
    url: req?.url || '',
    params: (req?.params || []).map((p) => ({ ...p })),
    headers: (req?.headers || []).map((h) => ({ ...h })),
    auth: {
      type: req?.auth?.type || 'none',
      token: req?.auth?.token || '',
      username: req?.auth?.username || '',
      password: req?.auth?.password || '',
      key: req?.auth?.key || '',
      value: req?.auth?.value || '',
      in: req?.auth?.in === 'query' ? 'query' : 'header',
    },
    body: {
      mode: req?.body?.mode || 'none',
      raw: req?.body?.raw || '',
      form: (req?.body?.form || []).map((f) => ({ ...f })),
    },
    relPath: req?.relPath || null,
    seq: req?.seq || 1,
    vars: {
      pre: (req?.vars?.pre || []).map((r) => ({ ...r })),
      post: (req?.vars?.post || []).map((r) => ({ ...r })),
    },
    assertions: (req?.assertions || []).map((r) => ({ ...r })),
    inherited: req?.inherited || null,
    authNotice: req?.authNotice || '',
    docs: req?.docs || '',
    effectiveAuth: req?.effectiveAuth || null,
    inheritedFrom: req?.inheritedFrom || '',
  };
}

function validateJsonBody(raw) {
  const src = String(raw || '');
  if (!src.trim()) return { empty: true, valid: true, templated: false, message: 'Empty JSON body' };
  try {
    JSON.parse(src);
    return { empty: false, valid: true, templated: false, message: 'Valid JSON' };
  } catch (err) {
    // Allow unquoted {{VAR}} placeholders in .bru JSON templates when checking structure
    const patched = src.replace(/:\s*\{\{\s*[A-Za-z0-9_.-]+\s*\}\}/g, ': 0');
    if (patched !== src) {
      try {
        JSON.parse(patched);
        return { empty: false, valid: true, templated: true, message: 'Valid JSON (with {{var}})' };
      } catch {
        // Fall through to report original parse error
      }
    }
    return { empty: false, valid: false, templated: false, message: err?.message || 'Invalid JSON' };
  }
}

function renderPasswordWrapHtml(inputHtml, shown, toggleId, label = 'Toggle visibility') {
  return `
    <div class="db-password-wrap api-secret-wrap">
      ${inputHtml}
      <button type="button" class="db-password-toggle" id="${esc(toggleId)}" title="${esc(shown ? 'Hide value' : 'Show value')}" aria-label="${esc(label)}" aria-pressed="${shown}">${shown ? API_ICONS.eyeClosed : API_ICONS.eye}</button>
    </div>
  `;
}

function renderSafeMarkdownHtml(md) {
  const lines = String(md || '').split(/\r?\n/);
  if (!lines.some((l) => l.trim())) {
    return '<div class="sidebar-empty">No endpoint documentation yet. Switch to Edit to add Markdown notes.</div>';
  }
  const out = [];
  let inCode = false;
  let inList = false;
  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };
  const inlineFmt = (txt) =>
    esc(txt)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      closeList();
      if (!inCode) {
        out.push('<pre class="api-docs-code">');
        inCode = true;
      } else {
        out.push('</pre>');
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      out.push(`${esc(line)}\n`);
      continue;
    }
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      closeList();
      const lvl = h[1].length + 2;
      out.push(`<h${lvl} class="api-docs-h">${inlineFmt(h[2])}</h${lvl}>`);
      continue;
    }
    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) {
      if (!inList) {
        out.push('<ul class="api-docs-list">');
        inList = true;
      }
      out.push(`<li>${inlineFmt(li[1])}</li>`);
      continue;
    }
    closeList();
    if (!line.trim()) out.push('<div class="api-docs-gap"></div>');
    else out.push(`<p>${inlineFmt(line)}</p>`);
  }
  closeList();
  if (inCode) out.push('</pre>');
  return `<div class="api-docs-preview">${out.join('')}</div>`;
}

function renderNumberedCodeHtml(text, { isJson = false, searchQuery = '', activeMatchIdx = 0 } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const q = String(searchQuery || '').trim().toLowerCase();
  let matchLineNums = [];
  if (q) {
    lines.forEach((l, i) => {
      if (l.toLowerCase().includes(q)) matchLineNums.push(i);
    });
  }
  const activeLine = matchLineNums.length ? matchLineNums[((activeMatchIdx % matchLineNums.length) + matchLineNums.length) % matchLineNums.length] : -1;
  const rows = lines
    .map((line, i) => {
      const isMatch = q ? line.toLowerCase().includes(q) : false;
      const isActive = i === activeLine;
      const content = isJson ? highlightLine(line, 'json') : esc(line);
      return `<div class="api-code-line${isMatch ? ' is-match' : ''}${isActive ? ' is-active-match' : ''}" data-line="${i + 1}"><span class="api-ln">${i + 1}</span><span class="api-lc">${content || ' '}</span></div>`;
    })
    .join('');
  return {
    html: `<div class="api-code-lines">${rows}</div>`,
    matchCount: matchLineNums.length,
    activeMatchPos: matchLineNums.length ? (((activeMatchIdx % matchLineNums.length) + matchLineNums.length) % matchLineNums.length) + 1 : 0,
  };
}

function renderJsonTreeHtml(parsed, collapsedPaths) {
  let nodeCount = 0;
  const MAX_NODES = 600;
  let truncated = false;

  const formatLeaf = (v) => {
    if (v === null) return '<span class="tok-kw">null</span>';
    if (typeof v === 'boolean') return `<span class="tok-kw">${v}</span>`;
    if (typeof v === 'number') return `<span class="tok-num">${v}</span>`;
    const s = String(v);
    const short = s.length > 140 ? `${s.slice(0, 140)}…` : s;
    return `<span class="tok-str">"${esc(short)}"</span>`;
  };

  const renderNode = (keyLabel, val, path, depth, leafName) => {
    if (nodeCount >= MAX_NODES) {
      truncated = true;
      return '';
    }
    nodeCount++;
    const isObj = val !== null && typeof val === 'object';
    const isArr = Array.isArray(val);
    const pad = 8 + depth * 14;
    if (!isObj) {
      const suggestKey = String(leafName || 'val').replace(/[^A-Za-z0-9_]/g, '_') || 'val';
      const assertVal = val === null ? 'isNull' : `eq ${typeof val === 'string' ? val : JSON.stringify(val)}`;
      return `
        <div class="api-jtree-row" style="padding-left:${pad}px">
          <span class="api-jtree-spacer"></span>
          ${keyLabel !== null ? `<span class="api-jtree-key">${esc(keyLabel)}</span><span class="api-jtree-colon">:</span>` : ''}
          <span class="api-jtree-val">${formatLeaf(val)}</span>
          <span class="api-jtree-actions">
            <button type="button" class="action-chip" data-json-capture="${esc(path)}" data-json-key="${esc(suggestKey)}" title="Capture into vars:post-response">+ Var</button>
            <button type="button" class="action-chip" data-json-assert="${esc(path)}" data-json-val="${esc(assertVal)}" title="Add assertion for this value">+ Assert</button>
          </span>
        </div>`;
    }
    const entries = isArr ? val.map((v, idx) => [String(idx), v, `${path}[${idx}]`, `${leafName}_${idx}`]) : Object.entries(val).map(([k, v]) => [k, v, /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? `${path}.${k}` : `${path}['${k}']`, k]);
    const isCollapsed = collapsedPaths.has(path);
    const summary = isArr ? `[${entries.length}]` : `{${entries.length}}`;
    const childrenHtml = isCollapsed
      ? ''
      : entries.map(([k, v, childPath, lName]) => renderNode(isArr ? `[${k}]` : k, v, childPath, depth + 1, lName)).join('');
    return `
      <div class="api-jtree-branch">
        <div class="api-jtree-row is-branch" style="padding-left:${pad}px">
          <button type="button" class="api-jtree-toggle" data-jtree-toggle="${esc(path)}" aria-expanded="${!isCollapsed}">${isCollapsed ? API_ICONS.chevronRight : API_ICONS.chevronDown}</button>
          ${keyLabel !== null ? `<span class="api-jtree-key">${esc(keyLabel)}</span><span class="api-jtree-colon">:</span>` : ''}
          <span class="api-jtree-summary">${esc(summary)}</span>
          <span class="api-jtree-actions">
            ${isArr ? `<button type="button" class="action-chip" data-json-assert="${esc(path)}" data-json-val="length ${entries.length}" title="Assert array length">+ Length</button>` : ''}
            <button type="button" class="action-chip" data-json-copy="${esc(path)}" title="Copy JSON path">Path</button>
          </span>
        </div>
        ${childrenHtml}
      </div>`;
  };

  const treeHtml = renderNode('res.body', parsed, 'res.body', 0, 'body');
  return `${treeHtml}${truncated ? '<div class="notice-banner">Tree view capped at 600 nodes — switch to Pretty or Raw for the full payload.</div>' : ''}`;
}

function generateCodeSnippet(lang, req, varsMap) {
  const resolveSafe = (str) =>
    String(str || '').replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (m, k) => {
      const entry = varsMap?.get(k);
      if (!entry || entry.value === '••••' || entry.scope === 'inherited') return m;
      return entry.value;
    });

  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'WS') {
    const wsUrl = resolveSafe(req.url) || 'wss://echo.websocket.org';
    if (lang === 'python') return `import asyncio, websockets\n\nasync def main():\n    async with websockets.connect(${JSON.stringify(wsUrl)}) as ws:\n        await ws.send(${JSON.stringify(req.body?.raw || 'ping')})\n        print(await ws.recv())\n\nasyncio.run(main())`;
    if (lang === 'go') return `// Install: go get github.com/gorilla/websocket\nconn, _, err := websocket.DefaultDialer.Dial(${JSON.stringify(wsUrl)}, nil)`;
    return `const ws = new WebSocket(${JSON.stringify(wsUrl)});\nws.onopen = () => ws.send(${JSON.stringify(req.body?.raw || 'ping')});\nws.onmessage = (e) => console.log(e.data);`;
  }

  let url = resolveSafe(req.url) || 'https://api.example.com';
  const queryPairs = (req.params || []).filter((p) => p.enabled !== false && p.key.trim() && p.in !== 'path');
  if (queryPairs.length) {
    const qs = queryPairs.map((p) => `${encodeURIComponent(p.key.trim())}=${encodeURIComponent(resolveSafe(p.value))}`).join('&');
    url += (url.includes('?') ? '&' : '?') + qs;
  }
  const headers = {};
  for (const h of req.headers || []) {
    if (h.enabled !== false && h.key.trim()) headers[h.key.trim()] = resolveSafe(h.value);
  }
  if (req.auth?.type === 'bearer' && req.auth.token) headers.Authorization = `Bearer ${resolveSafe(req.auth.token)}`;
  else if (req.auth?.type === 'basic') headers.Authorization = `Basic <base64(${req.auth.username || 'user'}:${req.auth.password ? '***' : ''})>`;
  else if (req.auth?.type === 'apikey' && req.auth.key && req.auth.in !== 'query') headers[req.auth.key] = resolveSafe(req.auth.value);

  const hasBody = method !== 'GET' && method !== 'HEAD' && req.body?.mode && req.body.mode !== 'none';
  if (hasBody && req.body.mode === 'json' && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }
  const bodyStr = hasBody && (req.body.mode === 'json' || req.body.mode === 'text') ? resolveSafe(req.body.raw) : '';

  if (lang === 'fetch') {
    const opts = { method };
    if (Object.keys(headers).length) opts.headers = headers;
    if (bodyStr) opts.body = bodyStr;
    return `const res = await fetch(${JSON.stringify(url)}, ${JSON.stringify(opts, null, 2)});\nconst data = await res.json();\nconsole.log(res.status, data);`;
  }
  if (lang === 'axios') {
    const cfg = { method: method.toLowerCase(), url };
    if (Object.keys(headers).length) cfg.headers = headers;
    if (bodyStr) {
      try { cfg.data = JSON.parse(bodyStr); } catch { cfg.data = bodyStr; }
    }
    return `import axios from 'axios';\n\nconst { status, data } = await axios(${JSON.stringify(cfg, null, 2)});\nconsole.log(status, data);`;
  }
  if (lang === 'python') {
    const hLine = Object.keys(headers).length ? `headers = ${JSON.stringify(headers, null, 2)}\n` : '';
    const dLine = bodyStr ? `data = ${JSON.stringify(bodyStr)}\n` : '';
    const args = [JSON.stringify(method), JSON.stringify(url)];
    if (hLine) args.push('headers=headers');
    if (dLine) args.push('data=data');
    return `import requests\n\n${hLine}${dLine}res = requests.request(${args.join(', ')})\nprint(res.status_code, res.text)`;
  }
  if (lang === 'go') {
    const bodyArg = bodyStr ? `strings.NewReader(${JSON.stringify(bodyStr)})` : 'nil';
    const hdrLines = Object.entries(headers).map(([k, v]) => `req.Header.Set(${JSON.stringify(k)}, ${JSON.stringify(v)})`).join('\n');
    return `req, err := http.NewRequest(${JSON.stringify(method)}, ${JSON.stringify(url)}, ${bodyArg})\n${hdrLines ? `${hdrLines}\n` : ''}resp, err := http.DefaultClient.Do(req)`;
  }
  // curl
  const parts = [`curl -X ${method} '${url.replace(/'/g, "'\\''")}'`];
  for (const [k, v] of Object.entries(headers)) parts.push(`  -H '${k}: ${String(v).replace(/'/g, "'\\''")}'`);
  if (bodyStr) parts.push(`  -d '${bodyStr.replace(/'/g, "'\\''")}'`);
  return parts.join(' \\\n');
}

let draftSeq = 1;

export function createApiController({
  callTool,
  ICONS,
  getWorkspace,
  showToast,
  openContextMenu,
  openApiTabInWorkbench,
  closeApiTabByKey,
  getApiTabState,
  rerenderSidebar,
  rerenderViewer,
  pickFolder,
  revealSidebar,
  getSettings,
}) {
  const readPref = (k, fallback) => {
    try {
      const v = localStorage.getItem(k);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  };
  const writePref = (k, v) => {
    try {
      localStorage.setItem(k, String(v));
    } catch {
      // Ignore storage failures in sandboxed webviews
    }
  };

  const apiState = {
    workspace: '',
    loaded: false,
    loading: false,
    error: null,
    requests: [],
    collections: [],
    environments: [],
    activeEnvId: '',
    showEnvVars: false,
    filter: '',
    expandedPaths: new Set(),
    autoExpandedForWs: '',
    pinnedPaths: new Set(),
    history: [], // [{ id, name, method, url, status, durationMs, request }]

    // Workbench layout & inspector preferences
    splitLayout: readPref('sidekick.apiSplitLayout', 'vertical') === 'horizontal' ? 'horizontal' : 'vertical',
    splitRatio: Math.max(0.22, Math.min(0.78, Number(readPref('sidekick.apiSplitRatio', '0.44')) || 0.44)),
    inspectorOpen: readPref('sidekick.apiInspectorOpen', '0') === '1',
    inspectorTab: 'vars', // 'vars' | 'code' | 'trace' | 'frame'
    codeLang: 'curl', // 'curl' | 'fetch' | 'axios' | 'python' | 'go'

    // Sidebar inline import/delete state
    importOpen: false,
    importFormat: 'folder',
    importFolderMode: 'link',
    importFolderPath: '',
    importText: '',
    importFileName: '',
    importError: null,
    importBusy: false,
    confirmDeleteRel: null,
    renameRel: null,
    renameValue: '',
    renameError: null,
    renameBusy: false,
    folders: [], // every folder under the collections, including empty ones
    newFolderOpen: false,
    newFolderValue: '',
    newFolderError: null,
    newFolderBusy: false,
    runBusy: '', // folder path being run
    runReport: null,
    runnerFilter: 'all', // 'all' | 'failed'
    runtimeVars: [], // values captured by vars:post-response (names plus masked values)
    envEditor: null, // { scope: 'project' | 'global', id, name, rows: [{ key, value, secret }], error, busy }
    envSecretReveal: new Set(),
    globalEnv: { varCount: 0, preview: [] },
  };

  const pinsStorageKey = (ws) => `sidekick.apiPins:${ws}`;
  function loadPinnedPaths(ws) {
    try {
      const raw = localStorage.getItem(pinsStorageKey(ws));
      const arr = raw ? JSON.parse(raw) : [];
      apiState.pinnedPaths = new Set(Array.isArray(arr) ? arr : []);
    } catch {
      apiState.pinnedPaths = new Set();
    }
  }
  function togglePinnedPath(relPath) {
    if (!relPath) return;
    if (apiState.pinnedPaths.has(relPath)) apiState.pinnedPaths.delete(relPath);
    else apiState.pinnedPaths.add(relPath);
    try {
      localStorage.setItem(pinsStorageKey(apiState.workspace || getWorkspace()), JSON.stringify([...apiState.pinnedPaths]));
    } catch {
      // Ignore storage errors
    }
  }
  function lastStatusForRequest(item) {
    const h = apiState.history.find((x) => (item.relPath && x.request?.relPath === item.relPath) || (x.method === item.method && x.url === item.url));
    return h ? h.status : null;
  }

  // The chosen environment is a per-project setting: remember it across reloads
  const envStorageKey = (ws) => `sidekick.apiEnv:${ws}`;
  function recallEnv(ws) {
    try {
      return localStorage.getItem(envStorageKey(ws));
    } catch {
      return null;
    }
  }
  function setActiveEnv(id) {
    apiState.activeEnvId = id;
    try {
      localStorage.setItem(envStorageKey(apiState.workspace || getWorkspace()), id);
    } catch {
      // Storage can be unavailable in the sandboxed view; the choice then lasts for this session
    }
  }

  const activeEnvironment = () => apiState.environments.find((e) => e.id === apiState.activeEnvId) || null;
  const isEditableEnv = (env) => env?.source === 'bru' || env?.source === 'opencollection';

  function envOptionsHtml() {
    return [
      `<option value="" ${!apiState.activeEnvId ? 'selected' : ''}>No Environment</option>`,
      ...apiState.environments.map((e) => {
        const prefix = e.collection ? `${e.collection} — ` : '';
        const countTxt = typeof e.varCount === 'number' ? ` (${e.varCount})` : '';
        return `<option value="${esc(e.id)}" ${e.id === apiState.activeEnvId ? 'selected' : ''}>${esc(prefix + e.name)}${countTxt}</option>`;
      }),
    ].join('');
  }

  // Same layering as the server: global first, then the chosen environment (.env when none is chosen)
  function variableMap(req = null) {
    const map = new Map();
    for (const v of apiState.globalEnv.preview) map.set(v.key, { ...v, from: 'global', scope: 'global' });
    const env = activeEnvironment() || apiState.environments.find((e) => e.id === 'dotenv');
    for (const v of env?.preview || []) {
      map.set(v.key, { ...v, from: env.name, scope: isEditableEnv(env) ? 'project' : 'dotenv' });
    }
    // Above the environment: folder / collection vars, this request's vars, then captured response values
    for (const v of req?.inherited?.vars || []) {
      map.set(v.key, { key: v.key, value: `(${v.from})`, from: v.from, scope: 'inherited' });
    }
    for (const row of req?.vars?.pre || []) {
      const key = String(row.key || '').trim();
      if (row.enabled !== false && key) map.set(key, { key, value: row.value, from: 'this request', scope: 'request' });
    }
    for (const v of apiState.runtimeVars) {
      map.set(v.key, { key: v.key, value: v.value, from: 'last response', scope: 'runtime' });
    }
    return map;
  }

  function usedVariables(req) {
    const texts = [req.url];
    for (const row of [...(req.params || []), ...(req.headers || [])]) {
      if (row.enabled !== false) texts.push(row.key, row.value);
    }
    const auth = req.auth || {};
    if (auth.type === 'bearer') texts.push(auth.token);
    if (auth.type === 'basic') texts.push(auth.username, auth.password);
    if (auth.type === 'apikey') texts.push(auth.key, auth.value);
    if (req.body && req.body.mode !== 'none') {
      texts.push(req.body.raw);
      for (const f of req.body.form || []) if (f.enabled !== false) texts.push(f.key, f.value);
    }
    const keys = new Set();
    for (const m of texts.filter((t) => typeof t === 'string').join('\n').matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)) {
      keys.add(m[1]);
    }
    return [...keys];
  }

  let envStripReq = null;
  function paintEnvStrip() {
    const el = document.getElementById('apiEnvStrip');
    if (!el || !envStripReq) return;
    if (!apiState.loaded) {
      el.innerHTML = '<span class="status-muted">Loading environments…</span>';
      if (!apiState.loading && !apiState.error) queueMicrotask(() => loadCollections());
      return;
    }
    const env = activeEnvironment();
    const vars = variableMap(envStripReq);
    const chips = usedVariables(envStripReq)
      .map((key) => {
        const v = vars.get(key);
        const title = v ? `{{${key}}} from ${v.from}. Click to edit.` : `{{${key}}} is not set. Click to add it.`;
        return `<button type="button" class="api-var-chip${v ? '' : ' missing'}" data-var="${esc(key)}" title="${esc(title)}">
          <span class="api-env-key">${esc(key)}</span>
          <span class="api-env-val sk-sensitive">${v ? esc(v.value) : 'not set'}</span>
          ${v ? `<span class="api-var-from">${esc(v.from)}</span>` : ''}
        </button>`;
      })
      .join('');
    el.innerHTML = chips
      ? `<span class="api-env-strip-label">${API_ICONS.vars} Vars</span>${chips}`
      : '';
    el.hidden = !chips;
    el.querySelectorAll('[data-var]').forEach((chip) => {
      chip.onclick = () => {
        const key = chip.dataset.var;
        const found = vars.get(key);
        if (found?.scope === 'dotenv') showToast(`${key} comes from .env. Edit that file to change it.`);
        else if (found?.scope === 'runtime') showToast(`${key} was captured from a response. Clear it from the Vars panel.`);
        else if (found?.scope === 'request') showToast(`${key} is set in this request's Vars tab.`);
        else if (found?.scope === 'inherited') showToast(`${key} comes from the ${found.from} folder or collection vars.`);
        else if (found) openEnvEditor(found.scope);
        else openEnvEditor(isEditableEnv(env) ? 'project' : 'global', key);
      };
    });
    const urlInput = document.getElementById('apiUrlInput');
    if (urlInput) {
      urlInput.title = String(envStripReq.url || '').replace(
        /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g,
        (match, key) => vars.get(key)?.value ?? match,
      );
    }
    const envBadge = document.getElementById('apiToolbarEnvSel');
    if (envBadge) envBadge.innerHTML = envOptionsHtml();
  }

  async function openEnvEditor(scope, newKey = '') {
    try {
      const data = await callTool('sidekick_api', {
        action: scope === 'global' ? 'global_env_get' : 'env_get',
        workspace: getWorkspace(),
        envId: scope === 'global' ? undefined : apiState.activeEnvId,
      });
      const secSet = new Set(data.secretKeys || []);
      const rows = Object.entries(data.vars || {}).map(([k, v]) => ({ key: k, value: v, secret: secSet.has(k) }));
      if (newKey && !rows.some((r) => r.key === newKey)) rows.push({ key: newKey, value: '', secret: false });
      if (!rows.length) rows.push({ key: '', value: '', secret: false });
      apiState.envSecretReveal.clear();
      apiState.envEditor = { scope, id: data.id || '', name: data.name || '', rows, error: null, busy: false };
      apiState.importOpen = false;
      revealSidebar();
      rerenderSidebar();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function syncDefaultExpanded(ws) {
    if (apiState.autoExpandedForWs === ws) return;
    apiState.autoExpandedForWs = ws;
    apiState.expandedPaths.clear();
    if (apiState.requests.length <= 80) {
      for (const r of apiState.requests) {
        const top = String(r.group || 'Requests').split('/')[0];
        if (top) apiState.expandedPaths.add(top);
      }
    }
  }

  async function loadCollections({ force = false } = {}) {
    const ws = getWorkspace();
    if (!ws) return;
    if (apiState.workspace !== ws) {
      apiState.workspace = ws;
      apiState.loaded = false;
      apiState.activeEnvId = '';
      apiState.confirmDeleteRel = null;
      apiState.renameRel = null;
      apiState.runReport = null;
      apiState.folders = [];
      apiState.runtimeVars = [];
      apiState.envEditor = null;
      apiState.envSecretReveal.clear();
      apiState.autoExpandedForWs = '';
      loadPinnedPaths(ws);
    }
    if (apiState.loading || (apiState.loaded && !force)) return;
    apiState.loading = true;
    apiState.error = null;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_api', { action: 'list', workspace: ws });
      apiState.requests = res.requests || [];
      apiState.collections = res.collections || [];
      apiState.environments = res.environments || [];
      apiState.globalEnv = res.globalEnv || { varCount: 0, preview: [] };
      apiState.runtimeVars = res.runtimeVars || [];
      apiState.folders = Array.isArray(res.folders) ? res.folders : [];
      if (Array.isArray(res.history)) apiState.history = res.history;
      syncDefaultExpanded(ws);
      const known = (id) => apiState.environments.some((e) => e.id === id);
      const remembered = recallEnv(ws);
      if (remembered === '' || known(remembered)) apiState.activeEnvId = remembered;
      else if (!known(apiState.activeEnvId)) apiState.activeEnvId = apiState.environments[0]?.id || '';
      apiState.loaded = true;
    } catch (err) {
      apiState.error = err.message;
    } finally {
      apiState.loading = false;
      rerenderSidebar();
      paintEnvStrip();
    }
  }

  function createTabApiState(req) {
    const isWs = String(req?.method || '').toUpperCase() === 'WS';
    const cloned = cloneRequest(req);
    if (isWs && cloned.body.mode !== 'json' && cloned.body.mode !== 'text') {
      cloned.body.mode = 'json';
    }
    return {
      request: cloned,
      dirty: !req?.relPath,
      reqSubTab: isWs ? 'message' : 'params', // 'message' | 'params' | 'auth' | 'headers' | 'body' | 'vars' | 'assert' | 'docs'
      resSubTab: 'body', // 'body' | 'headers' | 'tests'
      resPretty: true,
      resViewMode: 'pretty', // 'pretty' | 'tree' | 'raw' | 'preview'
      resSearch: '',
      resMatchIdx: 0,
      collapsedJsonPaths: new Set(),
      docsMode: 'edit', // 'edit' | 'preview'
      showAuthSecret: false,
      runnerMode: false,
      sending: false,
      response: null,
      error: null,
      savePromptOpen: false,
      saveFolder: '',
      saveError: null,
      ws: {
        sessionId: null,
        status: 'closed', // 'closed' | 'connecting' | 'open'
        bridge: null,
        pollTimer: null,
        cursor: 0,
        events: [],
        filterDir: 'all',
        filterText: '',
        expandedSeq: null,
        autoScroll: true,
        error: null,
      },
    };
  }

  function openRunnerReportTab(rep) {
    if (!rep) return;
    const ws = getWorkspace();
    const key = `api-runner:${ws}::${rep.folder}`;
    const stateObj = createTabApiState({ name: `Run: ${rep.folder}`, method: 'RUN', url: '' });
    stateObj.dirty = false;
    stateObj.runnerMode = true;
    openApiTabInWorkbench(key, { name: `Run: ${rep.folder}`, relPath: key }, stateObj);
  }

  function openNewRequestTab(prefill = null) {
    const req = cloneRequest(
      prefill || {
        name: `Request ${draftSeq++}`,
        method: 'GET',
        url: '',
      },
    );
    const key = req.relPath ? `api:${getWorkspace()}::${req.relPath}` : `api:draft:${Date.now()}_${draftSeq++}`;
    openApiTabInWorkbench(key, req, createTabApiState(req));
  }

  function openNewWsTab() {
    openNewRequestTab({
      name: `WebSocket ${draftSeq++}`,
      method: 'WS',
      url: '',
      body: { mode: 'json', raw: '', form: [] },
    });
  }

  async function openSavedRequest(item) {
    const ws = getWorkspace();
    const key = `api:${ws}::${item.relPath}`;
    if (item.request) {
      openApiTabInWorkbench(key, item.request, createTabApiState(item.request));
      return;
    }
    try {
      const res = await callTool('sidekick_api', {
        action: 'get',
        workspace: ws,
        relPath: item.relPath,
      });
      if (res?.request) {
        item.request = res.request;
        openApiTabInWorkbench(key, res.request, createTabApiState(res.request));
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function getSidebarHeaderActionsHtml() {
    return `
      <button type="button" class="icon-btn" id="actApiNew" title="New HTTP Request" aria-label="New HTTP Request">${ICONS.plus}</button>
      <button type="button" class="icon-btn" id="actApiRefresh" title="Refresh API Collections" aria-label="Refresh API Collections">${ICONS.refresh}</button>
      <button type="button" class="icon-btn" id="actApiMore" title="WebSocket, Import &amp; Collection Actions..." aria-label="API Client More Actions">${ICONS.ellipsis}</button>
    `;
  }

  function bindSidebarHeaderActions() {
    const btnNew = document.getElementById('actApiNew');
    if (btnNew) btnNew.onclick = () => openNewRequestTab();
    const btnRef = document.getElementById('actApiRefresh');
    if (btnRef) btnRef.onclick = () => loadCollections({ force: true });
    const btnMore = document.getElementById('actApiMore');
    if (btnMore) {
      btnMore.onclick = (e) => {
        e.stopPropagation();
        if (!openContextMenu) {
          apiState.importOpen = !apiState.importOpen;
          apiState.importError = null;
          rerenderSidebar();
          return;
        }
        const items = [
          { label: 'New WebSocket Request', onClick: () => openNewWsTab() },
          {
            label: 'New Folder…',
            onClick: () => {
              apiState.newFolderOpen = true;
              apiState.newFolderValue = '';
              apiState.newFolderError = null;
              apiState.importOpen = false;
              rerenderSidebar();
            },
          },
          {
            label: apiState.importOpen ? 'Hide Import Panel' : 'Open / Import Collection…',
            onClick: () => {
              apiState.importOpen = !apiState.importOpen;
              apiState.importError = null;
              rerenderSidebar();
            },
          },
        ];
        if (apiState.history.length > 0) {
          items.push({ sep: true });
          items.push({
            label: 'Clear Request History',
            onClick: async () => {
              try {
                await callTool('sidekick_api', { action: 'history_clear', workspace: getWorkspace() });
                apiState.history = [];
                rerenderSidebar();
              } catch (err) {
                showToast(err.message, 'error');
              }
            },
          });
        }
        openContextMenu(btnMore, items);
      };
    }
  }

  function renderImportPanelHtml() {
    const isFolder = apiState.importFormat === 'folder';
    const ph =
      apiState.importFormat === 'curl'
        ? "curl -X POST 'https://api.example.com/v1/items' -H 'Content-Type: application/json' -d '{\"name\":\"demo\"}'"
        : apiState.importFormat === 'bru'
          ? 'meta {\n  name: Get Users\n  type: http\n}\n\nget {\n  url: {{BASE_URL}}/users\n}'
          : apiState.importFormat === 'opencollection'
            ? 'info:\n  name: Get Users\n  type: http\nhttp:\n  method: GET\n  url: "{{BASE_URL}}/users"'
            : '{"info":{"name":"My API","schema":"https://schema.getpostman.com/json/collection/v2.1.0/collection.json"},"item":[...]}';
    return `
      <form id="apiImportForm" class="hosts-form" novalidate>
        <div class="hosts-form-title">
          <span>Open / Import API Collection</span>
          <button type="button" class="icon-btn" id="apiImportCancelTop" title="Close Import (Esc)" aria-label="Close Import">${ICONS.clear}</button>
        </div>
        <div class="hosts-field">
          <label for="aiFormat">Source Format</label>
          <select id="aiFormat" class="hosts-select">
            <option value="folder" ${apiState.importFormat === 'folder' ? 'selected' : ''}>Local Collection Folder (Bruno / OpenCollection)</option>
            <option value="postman" ${apiState.importFormat === 'postman' ? 'selected' : ''}>Postman Collection v2.1 / Environment (.json)</option>
            <option value="opencollection" ${apiState.importFormat === 'opencollection' ? 'selected' : ''}>OpenCollection Request / Env (.yml)</option>
            <option value="bru" ${apiState.importFormat === 'bru' ? 'selected' : ''}>Bruno Request (.bru)</option>
            <option value="curl" ${apiState.importFormat === 'curl' ? 'selected' : ''}>cURL Command</option>
          </select>
        </div>
        ${
          isFolder
            ? `
        <div class="hosts-field">
          <label for="aiFolderPath">Collection / Repo Folder Path</label>
          <div class="api-folder-row">
            <div class="input-wrap"><input id="aiFolderPath" type="text" placeholder="/path/to/bruno-or-opencollection-repo" value="${esc(apiState.importFolderPath)}" autocomplete="off" spellcheck="false" /></div>
            <button type="button" class="btn-sm secondary" id="aiFolderBrowse" title="Choose a folder with the system dialog">Browse…</button>
          </div>
        </div>
        <div class="hosts-field">
          <label for="aiFolderMode">Mode</label>
          <select id="aiFolderMode" class="hosts-select">
            <option value="link" ${apiState.importFolderMode === 'link' ? 'selected' : ''}>Open in place (Bruno style — no copy)</option>
            <option value="copy" ${apiState.importFolderMode === 'copy' ? 'selected' : ''}>Copy into .sidekick/api/ (.bru)</option>
          </select>
        </div>`
            : `
        <div class="hosts-field">
          <label for="aiFile">Choose file (optional)</label>
          <input id="aiFile" type="file" accept=".json,.bru,.yml,.yaml,.txt" />
        </div>
        <div class="hosts-field">
          <label for="aiText">Or paste JSON / .bru / .yml / cURL</label>
          <textarea id="aiText" class="hosts-textarea" placeholder="${esc(ph)}" spellcheck="false">${esc(apiState.importText)}</textarea>
        </div>`
        }
        ${apiState.importError ? `<div class="hosts-error" role="alert">${esc(apiState.importError)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${apiState.importBusy ? 'disabled' : ''}>${apiState.importBusy ? 'Importing…' : isFolder && apiState.importFolderMode === 'link' ? 'Open Collection' : 'Import'}</button>
          <button type="button" class="btn-sm secondary" id="apiImportCancel">Cancel</button>
        </div>
      </form>
    `;
  }

  function renderApiSidebarBody(container) {
    const ws = getWorkspace();
    if (ws && (!apiState.loaded || apiState.workspace !== ws) && !apiState.loading) {
      queueMicrotask(() => loadCollections());
    }

    const activeEnv = activeEnvironment();
    const envOptions = envOptionsHtml();

    const runtimeVarsHtml =
      apiState.runtimeVars.length > 0
        ? `
        <div class="api-params-label" style="display:flex;align-items:center;gap:6px;margin-top:6px">
          <span>Captured from responses</span>
          <button type="button" class="action-chip" id="btnApiRuntimeClear" title="Forget the variables captured by vars:post-response">Clear</button>
        </div>
        ${apiState.runtimeVars
          .map(
            (v) =>
              `<div class="api-env-var-row"><span class="api-env-key">{{${esc(v.key)}}}</span><span class="api-env-val sk-sensitive">${esc(v.value)}</span></div>`,
          )
          .join('')}`
        : '';
    const envVarsHtml =
      apiState.showEnvVars && (activeEnv || apiState.runtimeVars.length > 0)
        ? `
      <div class="api-env-preview">
        ${
          !activeEnv
            ? ''
            : activeEnv.preview.length === 0
              ? '<div class="status-muted">No variables in this environment.</div>'
              : activeEnv.preview
                  .slice(0, 30)
                  .map(
                    (v) =>
                      `<div class="api-env-var-row"><span class="api-env-key">{{${esc(v.key)}}}</span><span class="api-env-val sk-sensitive">${esc(v.value)}</span></div>`,
                  )
                  .join('')
        }
        ${runtimeVarsHtml}
      </div>`
        : '';

    const renameHtml = apiState.renameRel
      ? `
      <form id="apiRenameForm" class="inline-confirm" novalidate>
        <div>Rename request</div>
        <div class="input-wrap"><input id="apiRenameInput" type="text" value="${esc(apiState.renameValue)}" autocomplete="off" spellcheck="false" aria-label="New request name" /></div>
        ${apiState.renameError ? `<div class="hosts-error">${esc(apiState.renameError)}</div>` : ''}
        <div class="inline-confirm-actions">
          <button type="submit" class="btn-sm primary" ${apiState.renameBusy ? 'disabled' : ''}>Rename</button>
          <button type="button" class="btn-sm secondary" id="apiRenameCancel">Cancel</button>
        </div>
      </form>`
      : '';

    const folderFormHtml = apiState.newFolderOpen
      ? `
      <form id="apiFolderForm" class="inline-confirm" novalidate>
        <div>New folder</div>
        <div class="input-wrap"><input id="apiFolderInput" type="text" value="${esc(apiState.newFolderValue)}" placeholder="Auth or Auth/Login" autocomplete="off" spellcheck="false" aria-label="Folder name" /></div>
        ${apiState.newFolderError ? `<div class="hosts-error">${esc(apiState.newFolderError)}</div>` : ''}
        <div class="inline-confirm-actions">
          <button type="submit" class="btn-sm primary" ${apiState.newFolderBusy ? 'disabled' : ''}>Create</button>
          <button type="button" class="btn-sm secondary" id="apiFolderCancel">Cancel</button>
        </div>
      </form>`
      : '';

    const runReportHtml = (() => {
      const rep = apiState.runReport;
      if (apiState.runBusy) {
        return `<div class="inline-confirm api-run-card"><div>Running ${esc(apiState.runBusy)}…</div></div>`;
      }
      if (!rep) return '';
      const sum = rep.summary;
      const pctPass = sum.ran ? Math.round((sum.passed / sum.ran) * 100) : 0;
      const visibleResults = rep.results.filter((r) => apiState.runnerFilter !== 'failed' || (!r.passed && !r.skipped));
      const rows = visibleResults
        .map((r) => {
          const mark = r.skipped ? '–' : r.passed ? '✓' : '✕';
          const color = r.skipped ? '' : r.passed ? 'style="color:var(--sk-git-added)"' : 'style="color:var(--sk-git-deleted)"';
          const detail = r.error
            ? esc(r.error)
            : `${r.status} · ${r.durationMs} ms${r.assertTotal ? ` · ${r.assertPassed}/${r.assertTotal} checks` : ''}`;
          const fails = (r.failures || [])
            .map((f) => `<div class="api-run-fail-detail">${esc(f.key)} ${esc(f.op)} ${esc(f.expected)}${f.error ? ` (${esc(f.error)})` : `, got ${esc(f.actual)}`}</div>`)
            .join('');
          return `<button type="button" class="api-run-row" ${r.relPath ? `data-run-open="${esc(r.relPath)}"` : ''}><span class="api-env-key" ${color}>${mark} ${esc(r.name)}</span><span class="api-env-val">${detail}</span></button>${fails}`;
        })
        .join('');
      return `
      <div class="inline-confirm api-run-card" id="apiRunReport">
        <div class="api-run-summary">
          <strong>${esc(rep.folder)}</strong>: ${sum.passed}/${sum.ran} passed${sum.failed ? `, ${sum.failed} failed` : ''}${sum.skipped ? `, ${sum.skipped} skipped` : ''}${sum.stopped ? ` (stopped, ${sum.notRun} not run)` : ''} · ${(sum.durationMs / 1000).toFixed(1)}s
        </div>
        <div class="api-run-bar" aria-hidden="true"><span class="api-run-bar-pass" style="width:${pctPass}%"></span></div>
        <div class="api-env-preview">${rows || '<div class="status-muted">No failed requests.</div>'}</div>
        <div class="inline-confirm-actions">
          ${sum.failed ? `<button type="button" class="action-chip ${apiState.runnerFilter === 'failed' ? 'active' : ''}" id="btnApiRunFilterFail">Failed (${sum.failed})</button>` : ''}
          <button type="button" class="btn-sm secondary" id="btnApiRunOpenTab">Full Report</button>
          <button type="button" class="btn-sm secondary" id="apiRunReportClose">Close</button>
        </div>
      </div>`;
    })();

    const confirmDelHtml = apiState.confirmDeleteRel
      ? `
      <div class="inline-confirm">
        <div>Delete "${esc(apiState.confirmDeleteRel)}" from disk?</div>
        <div class="inline-confirm-actions">
          <button type="button" class="btn-sm danger" id="apiDelYes">Delete</button>
          <button type="button" class="btn-sm secondary" id="apiDelNo">Cancel</button>
        </div>
      </div>`
      : '';

    const q = apiState.filter.trim().toLowerCase();
    const filtered = apiState.requests.filter((r) => {
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.method.toLowerCase().includes(q) ||
        r.url.toLowerCase().includes(q) ||
        r.group.toLowerCase().includes(q)
      );
    });

    const parts = [];
    if (apiState.loading && !apiState.loaded) {
      parts.push('<div class="sidebar-empty">Scanning .sidekick/api, Bruno & OpenCollection…</div>');
    } else if (apiState.error) {
      parts.push(`
        <div class="sidebar-empty">
          <div style="color:var(--sk-git-deleted);margin-bottom:8px">${esc(apiState.error)}</div>
          <button type="button" class="btn-sm secondary" id="btnApiRetry">Retry</button>
        </div>
      `);
    } else if (apiState.requests.length === 0 && apiState.folders.length === 0) {
      parts.push(`
        <div class="ops-empty-card">
          <div class="ops-empty-title">No API collections</div>
          <div>Open a local Bruno / OpenCollection folder or save requests inside .sidekick/api/.</div>
          <div class="ops-empty-actions">
            <button type="button" class="btn-sm primary" id="btnApiEmptyNew">New Request</button>
            <button type="button" class="btn-sm secondary" id="btnApiEmptyNewWs">WebSocket</button>
            <button type="button" class="btn-sm secondary" id="btnApiEmptyImport">Import</button>
          </div>
        </div>
      `);
    } else if (filtered.length === 0 && (q || apiState.folders.length === 0)) {
      parts.push('<div class="sidebar-empty">No saved requests match your filter.</div>');
    } else {
      const linkedByRootName = new Map();
      for (const col of apiState.collections || []) {
        if (!col.linked) continue;
        const rootName = String(col.label || '').split('/')[0];
        const rootId = String(col.id || '').split('/')[0];
        if (rootName && rootId && !linkedByRootName.has(rootName)) {
          linkedByRootName.set(rootName, rootId);
        }
      }

      const rootTree = { name: '', path: '', children: new Map(), items: [], count: 0 };
      for (const r of filtered) {
        const segs = String(r.group || 'Requests').split('/').filter(Boolean);
        let node = rootTree;
        let curPath = '';
        for (const seg of segs) {
          curPath = curPath ? `${curPath}/${seg}` : seg;
          if (!node.children.has(seg)) {
            node.children.set(seg, { name: seg, path: curPath, children: new Map(), items: [], count: 0 });
          }
          node = node.children.get(seg);
          node.count++;
        }
        node.items.push(r);
      }
      if (!q) {
        for (const folderPath of apiState.folders) {
          let node = rootTree;
          let curPath = '';
          for (const seg of String(folderPath).split('/').filter(Boolean)) {
            curPath = curPath ? `${curPath}/${seg}` : seg;
            if (!node.children.has(seg)) {
              node.children.set(seg, { name: seg, path: curPath, children: new Map(), items: [], count: 0 });
            }
            node = node.children.get(seg);
          }
        }
      }

      let renderedReqs = 0;
      const MAX_FILTER_ROWS = 200;
      // Indent guides like the SSH host tree: one line per ancestor level, under that folder's chevron
      // (folder rows indent 12px per level and start 8px in; the chevron is ~16px wide)
      const apiGuidesHtml = (count) => {
        let html = '';
        for (let i = 0; i < count; i++) {
          html += `<span class="tree-guide" style="left:${16 + i * 12}px" aria-hidden="true"></span>`;
        }
        return html;
      };
      const renderReqRow = (item, padPx, guideDepth, { showPinSection = false } = {}) => {
        const isPinned = apiState.pinnedPaths.has(item.relPath);
        const lastSt = lastStatusForRequest(item);
        const stDotCls =
          lastSt === 'WS'
            ? 'ws'
            : lastSt >= 200 && lastSt < 300
              ? 'ok'
              : lastSt >= 400
                ? 'err'
                : lastSt
                  ? 'warn'
                  : '';
        return `
          <div class="api-req-row${isPinned && !showPinSection ? ' is-pinned' : ''}" role="button" tabindex="0" data-api-open="${esc(item.relPath)}" style="padding-left:${padPx}px" title="${esc(item.method)} ${esc(item.url)} (${esc(item.relPath)})">
            ${guideDepth > 0 ? apiGuidesHtml(guideDepth) : ''}
            <span class="api-method-tag ${methodClass(item.method)}">${esc(shortMethod(item.method))}</span>
            <span class="tree-name">${esc(item.name)}</span>
            ${stDotCls ? `<span class="api-req-dot ${stDotCls}" title="Last status: ${esc(String(lastSt))}"></span>` : ''}
            <span class="row-actions">
              <button type="button" class="row-action-btn${isPinned ? ' active' : ''}" data-api-pin="${esc(item.relPath)}" title="${isPinned ? 'Unpin request' : 'Pin request'}" aria-label="${isPinned ? 'Unpin' : 'Pin'} ${esc(item.name)}">${API_ICONS.pin}</button>
              ${item.format === 'bru' ? `<button type="button" class="row-action-btn" data-api-more="${esc(item.relPath)}" title="Rename, duplicate, reorder" aria-label="More actions for ${esc(item.name)}">${ICONS.ellipsis}</button>` : ''}
              <button type="button" class="row-action-btn" data-api-del="${esc(item.relPath)}" title="Delete Request File" aria-label="Delete ${esc(item.name)}">${API_ICONS.trash}</button>
            </span>
          </div>`;
      };

      const pinnedItems = filtered.filter((r) => apiState.pinnedPaths.has(r.relPath));
      if (pinnedItems.length > 0) {
        const pKey = '__pinned__';
        const pOpen = q ? true : apiState.expandedPaths.has(pKey) || !apiState.expandedPaths.has('__pinned_collapsed__');
        parts.push(`
          <div class="section-header" role="button" tabindex="0" data-api-group="${pKey}">
            <span class="tree-chevron">${pOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
            <span>Pinned</span>
            <span class="section-count">${pinnedItems.length}</span>
          </div>
        `);
        if (pOpen) {
          for (const item of pinnedItems) {
            parts.push(renderReqRow(item, 12, 0, { showPinSection: true }));
          }
        }
      }

      const renderTreeNode = (node, depth) => {
        for (const child of node.children.values()) {
          const isOpen = q ? true : apiState.expandedPaths.has(child.path);
          const pad = 8 + depth * 12;
          const linkedId = depth === 0 ? linkedByRootName.get(child.name) || '' : '';
          parts.push(`
            <div class="api-folder-row${depth === 0 ? ' is-root' : ''}" role="button" tabindex="0" data-api-group="${esc(child.path)}" style="padding-left:${pad}px" title="${esc(child.path)}">
              ${apiGuidesHtml(depth)}
              <span class="tree-chevron">${isOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
              <span class="api-folder-icon">${isOpen ? API_ICONS.folderOpen : API_ICONS.folder}</span>
              <span class="tree-name">${esc(child.name)}</span>
              <span class="sk-count-badge">${child.count}</span>
              ${(() => {
                const btns =
                  (child.count > 0
                    ? `<button type="button" class="row-action-btn" data-api-run="${esc(child.path)}" title="Run all requests in this folder" aria-label="Run ${esc(child.name)}"${apiState.runBusy ? ' disabled' : ''}>${API_ICONS.run}</button>`
                    : '') +
                  (linkedId
                    ? `<button type="button" class="row-action-btn" data-api-unlink="${esc(linkedId)}" title="Unlink collection folder (keeps files on disk)" aria-label="Unlink ${esc(child.name)}">${API_ICONS.unlink}</button>`
                    : '');
                return btns ? `<span class="row-actions">${btns}</span>` : '';
              })()}
            </div>
          `);
          if (isOpen) {
            renderTreeNode(child, depth + 1);
            for (const item of child.items) {
              if (q && renderedReqs >= MAX_FILTER_ROWS) break;
              renderedReqs++;
              parts.push(renderReqRow(item, pad + 14, depth + 1));
            }
          }
          if (q && renderedReqs >= MAX_FILTER_ROWS) break;
        }
      };

      renderTreeNode(rootTree, 0);
      if (q && filtered.length > MAX_FILTER_ROWS) {
        parts.push(`<div class="sidebar-empty">Showing ${MAX_FILTER_ROWS} of ${filtered.length} matches — refine filter.</div>`);
      }
    }

    // Recent History section
    if (apiState.history.length > 0) {
      const hKey = '__history__';
      const hOpen = apiState.expandedPaths.has(hKey);
      parts.push(`
        <div class="section-header" role="button" tabindex="0" data-api-group="${hKey}">
          <span class="tree-chevron">${hOpen ? ICONS.chevronDown : ICONS.chevronRight}</span>
          <span>History</span>
          <span class="section-count">${apiState.history.length}</span>
          <button type="button" class="row-action-btn" id="btnApiHistClear" title="Clear History" aria-label="Clear History" style="margin-left:auto">${API_ICONS.trash}</button>
        </div>
      `);
      if (hOpen) {
        for (let i = 0; i < apiState.history.length; i++) {
          const h = apiState.history[i];
          const stCls =
            h.status === 'WS'
              ? 'm-ws'
              : h.status >= 200 && h.status < 300
                ? 'ok'
                : h.status >= 400
                  ? 'err'
                  : 'warn';
          parts.push(`
            <button type="button" class="api-req-row" data-api-hist="${i}" title="${esc(h.method)} ${esc(h.url)}">
              <span class="api-method-tag ${methodClass(h.method)}">${esc(shortMethod(h.method))}</span>
              <span class="tree-name">${esc(h.name || h.url)}</span>
              <span class="api-hist-status ${stCls}">${h.status || 'ERR'}</span>
            </button>
          `);
        }
      }
    }

    const envEditorHtml = apiState.envEditor
      ? `
      <form id="apiEnvForm" class="hosts-form db-conn-form api-env-form" novalidate>
        <div class="hosts-form-title">
          <span>${apiState.envEditor.scope === 'global' ? 'Global Env (all projects)' : apiState.envEditor.id ? `Edit Env: ${esc(apiState.envEditor.name)}` : 'New .bru Environment'}</span>
          <button type="button" class="icon-btn" id="apiEnvCancelTop" title="Close" aria-label="Close">${ICONS.clear}</button>
        </div>
        ${apiState.envEditor.scope === 'global' ? '<div class="status-muted" style="font-size:12px">Used in every project. A project environment with the same key wins.</div>' : ''}
        ${
          apiState.envEditor.id || apiState.envEditor.scope === 'global'
            ? ''
            : `<div class="hosts-field">
                <label for="apiEnvName">Environment Name</label>
                <div class="input-wrap"><input id="apiEnvName" type="text" placeholder="staging" value="${esc(apiState.envEditor.name)}" autocomplete="off" spellcheck="false" /></div>
              </div>`
        }
        <div class="hosts-field">
          <label>Variables (toggle lock to mark as secret)</label>
          ${apiState.envEditor.rows
            .map((r, i) => {
              const revealed = apiState.envSecretReveal.has(i);
              const valType = r.secret && !revealed ? 'password' : 'text';
              const valInput = `<input type="${valType}" data-env-val="${i}" placeholder="Value" aria-label="Variable value ${i + 1}" value="${esc(r.value)}" autocomplete="off" spellcheck="false" />`;
              return `
            <div class="api-kv-row env" data-env-row="${i}">
              <div class="input-wrap"><input type="text" data-env-key="${i}" placeholder="KEY" aria-label="Variable name ${i + 1}" value="${esc(r.key)}" autocomplete="off" spellcheck="false" /></div>
              ${
                r.secret
                  ? `<div class="db-password-wrap api-secret-wrap">
                       ${valInput}
                       <button type="button" class="db-password-toggle" data-env-eye="${i}" title="${revealed ? 'Hide secret' : 'Show secret'}" aria-label="Toggle secret visibility" aria-pressed="${revealed}">${revealed ? API_ICONS.eyeClosed : API_ICONS.eye}</button>
                     </div>`
                  : `<div class="input-wrap">${valInput}</div>`
              }
              <label class="api-env-sec-toggle${r.secret ? ' is-secret' : ''}" title="Mark as vars:secret">
                <input type="checkbox" data-env-sec="${i}" ${r.secret ? 'checked' : ''} />
                ${API_ICONS.lock}
              </label>
              <button type="button" class="icon-btn" data-env-del="${i}" title="Remove variable">${API_ICONS.trash}</button>
            </div>`;
            })
            .join('')}
          <button type="button" class="btn-sm secondary" id="btnApiEnvAddRow" style="margin-top:4px">+ Add Variable</button>
        </div>
        ${apiState.envEditor.error ? `<div class="hosts-error" role="alert">${esc(apiState.envEditor.error)}</div>` : ''}
        <div class="hosts-form-actions">
          <button type="submit" class="btn-sm primary" ${apiState.envEditor.busy ? 'disabled' : ''}>${apiState.envEditor.busy ? 'Saving…' : 'Save Env'}</button>
          ${apiState.envEditor.id ? '<button type="button" class="btn-sm danger" id="btnApiEnvDelete">Delete</button>' : ''}
          <button type="button" class="btn-sm secondary" id="apiEnvCancel">Cancel</button>
        </div>
      </form>`
      : '';

    container.innerHTML = `
      <div class="api-env-bar">
        <label for="apiEnvSelect" class="sr-only">Active Environment</label>
        <select id="apiEnvSelect" class="hosts-select" aria-label="Active Environment">${envOptions}</select>
        ${
          activeEnv || apiState.runtimeVars.length > 0
            ? `<button type="button" id="btnApiToggleVars" class="btn-sm ${apiState.showEnvVars ? 'primary' : 'secondary'}" title="Inspect environment variables and values captured from responses">Vars</button>`
            : ''
        }
        <button type="button" id="btnApiEnvMore" class="icon-btn api-env-more-btn" title="Environment Options (Edit, + Env, Global)" aria-label="Environment Options">${ICONS.ellipsis}</button>
      </div>
      ${envVarsHtml}
      ${envEditorHtml}
      ${
        apiState.requests.length > 0
          ? `
      <div class="ops-filter-bar">
        <div class="input-wrap">
          <input id="apiFilterInput" type="text" placeholder="Filter requests…" value="${esc(apiState.filter)}" autocomplete="off" spellcheck="false" aria-label="Filter saved requests" />
        </div>
      </div>`
          : ''
      }
      ${apiState.importOpen ? renderImportPanelHtml() : ''}
      ${confirmDelHtml}
      ${renameHtml}
      ${folderFormHtml}
      ${runReportHtml}
      <div id="apiList" class="tree-list scroller">${parts.join('')}</div>
    `;

    // Wire Environment selector
    const envSel = document.getElementById('apiEnvSelect');
    if (envSel) {
      envSel.onchange = () => {
        setActiveEnv(envSel.value);
        rerenderSidebar();
        paintEnvStrip();
      };
    }
    const varsBtn = document.getElementById('btnApiToggleVars');
    if (varsBtn) {
      varsBtn.onclick = () => {
        apiState.showEnvVars = !apiState.showEnvVars;
        rerenderSidebar();
      };
    }
    const rtClear = document.getElementById('btnApiRuntimeClear');
    if (rtClear) {
      rtClear.onclick = async () => {
        try {
          await callTool('sidekick_api', { action: 'runtime_vars_clear', workspace: getWorkspace() });
          apiState.runtimeVars = [];
          showToast('Cleared captured variables');
        } catch (err) {
          showToast(err.message, 'error');
        }
        rerenderSidebar();
        paintEnvStrip();
      };
    }
    const envMoreBtn = document.getElementById('btnApiEnvMore');
    if (envMoreBtn) {
      envMoreBtn.onclick = (e) => {
        e.stopPropagation();
        const openNew = () => {
          apiState.envEditor = { scope: 'project', id: '', name: '', rows: [{ key: 'BASE_URL', value: '', secret: false }], error: null, busy: false };
          apiState.importOpen = false;
          rerenderSidebar();
        };
        if (!openContextMenu) {
          openNew();
          return;
        }
        const items = [];
        if (activeEnv?.source === 'bru' || activeEnv?.source === 'opencollection') {
          items.push({ label: `Edit Env: ${activeEnv.name}…`, onClick: () => openEnvEditor('project') });
        }
        items.push({ label: 'New .bru Environment…', onClick: openNew });
        items.push({
          label: `Global Env (${apiState.globalEnv?.varCount || 0})…`,
          onClick: () => openEnvEditor('global'),
        });
        openContextMenu(envMoreBtn, items);
      };
    }

    const envForm = document.getElementById('apiEnvForm');
    if (envForm && apiState.envEditor) {
      const ed = apiState.envEditor;
      const closeEnv = () => {
        apiState.envEditor = null;
        rerenderSidebar();
      };
      document.getElementById('apiEnvCancel').onclick = closeEnv;
      document.getElementById('apiEnvCancelTop').onclick = closeEnv;
      const nameInp = document.getElementById('apiEnvName');
      if (nameInp) nameInp.oninput = () => { ed.name = nameInp.value; };
      document.getElementById('btnApiEnvAddRow').onclick = () => {
        ed.rows.push({ key: '', value: '', secret: false });
        rerenderSidebar();
      };
      envForm.querySelectorAll('[data-env-row]').forEach((row) => {
        const idx = Number(row.dataset.envRow);
        const k = row.querySelector('[data-env-key]');
        const v = row.querySelector('[data-env-val]');
        const s = row.querySelector('[data-env-sec]');
        const eye = row.querySelector('[data-env-eye]');
        const d = row.querySelector('[data-env-del]');
        if (k) k.oninput = () => { ed.rows[idx].key = k.value; };
        if (v) v.oninput = () => { ed.rows[idx].value = v.value; };
        if (s) s.onchange = () => { ed.rows[idx].secret = s.checked; if (!s.checked) apiState.envSecretReveal.delete(idx); rerenderSidebar(); };
        if (eye) {
          eye.onclick = () => {
            if (apiState.envSecretReveal.has(idx)) apiState.envSecretReveal.delete(idx);
            else apiState.envSecretReveal.add(idx);
            rerenderSidebar();
          };
        }
        if (d) d.onclick = () => { apiState.envSecretReveal.delete(idx); ed.rows.splice(idx, 1); rerenderSidebar(); };
      });
      const delEnvBtn = document.getElementById('btnApiEnvDelete');
      if (delEnvBtn && ed.id) {
        delEnvBtn.onclick = async () => {
          ed.busy = true;
          rerenderSidebar();
          try {
            const res = await callTool('sidekick_api', {
              action: 'env_delete',
              workspace: getWorkspace(),
              envId: ed.id,
            });
            apiState.environments = res.environments || [];
            if (apiState.activeEnvId === ed.id) setActiveEnv(apiState.environments[0]?.id || '');
            apiState.envEditor = null;
            showToast('Deleted environment');
            paintEnvStrip();
          } catch (err) {
            ed.error = err.message;
            ed.busy = false;
          }
          rerenderSidebar();
        };
      }
      envForm.onsubmit = async (e) => {
        e.preventDefault();
        if (ed.busy) return;
        ed.busy = true;
        ed.error = null;
        rerenderSidebar();
        try {
          const vars = {};
          const secretKeys = [];
          for (const r of ed.rows) {
            const key = r.key.trim();
            if (!key) continue;
            vars[key] = r.value;
            if (r.secret) secretKeys.push(key);
          }
          if (ed.scope === 'global') {
            const saved = await callTool('sidekick_api', {
              action: 'global_env_save',
              workspace: getWorkspace(),
              vars,
              secretKeys,
            });
            apiState.globalEnv = saved.globalEnv;
            apiState.envEditor = null;
            showToast('Saved global environment');
            rerenderSidebar();
            paintEnvStrip();
            return;
          }
          const res = await callTool('sidekick_api', {
            action: 'env_save',
            workspace: getWorkspace(),
            envId: ed.id || undefined,
            envName: ed.name.trim(),
            vars,
            secretKeys,
          });
          apiState.environments = res.environments || [];
          if (res.saved?.id) setActiveEnv(res.saved.id);
          apiState.envEditor = null;
          showToast(`Saved environment ${res.saved?.name || ''}`.trim());
          paintEnvStrip();
        } catch (err) {
          ed.error = err.message;
          ed.busy = false;
        }
        rerenderSidebar();
      };
    }

    const histClearBtn = document.getElementById('btnApiHistClear');
    if (histClearBtn) {
      histClearBtn.onclick = async (e) => {
        e.stopPropagation();
        apiState.history = [];
        rerenderSidebar();
        callTool('sidekick_api', { action: 'history_clear', workspace: getWorkspace() }).catch(() => {});
      };
    }

    const filterInp = document.getElementById('apiFilterInput');
    if (filterInp) {
      filterInp.oninput = () => {
        apiState.filter = filterInp.value;
        const caret = filterInp.selectionStart;
        renderApiSidebarBody(container);
        const ref = document.getElementById('apiFilterInput');
        if (ref) {
          ref.focus();
          ref.setSelectionRange(caret, caret);
        }
      };
    }

    const retryBtn = document.getElementById('btnApiRetry');
    if (retryBtn) retryBtn.onclick = () => loadCollections({ force: true });
    const empNew = document.getElementById('btnApiEmptyNew');
    if (empNew) empNew.onclick = () => openNewRequestTab();
    const empNewWs = document.getElementById('btnApiEmptyNewWs');
    if (empNewWs) empNewWs.onclick = () => openNewWsTab();
    const empImp = document.getElementById('btnApiEmptyImport');
    if (empImp) {
      empImp.onclick = () => {
        apiState.importOpen = true;
        rerenderSidebar();
      };
    }

    // Wire Import form
    const impForm = document.getElementById('apiImportForm');
    if (impForm) {
      const closeImp = () => {
        apiState.importOpen = false;
        apiState.importError = null;
        rerenderSidebar();
      };
      document.getElementById('apiImportCancel').onclick = closeImp;
      document.getElementById('apiImportCancelTop').onclick = closeImp;
      document.getElementById('aiFormat').onchange = (e) => {
        apiState.importFormat = e.target.value;
        rerenderSidebar();
      };
      const fPathInp = document.getElementById('aiFolderPath');
      if (fPathInp) {
        fPathInp.oninput = (e) => {
          apiState.importFolderPath = e.target.value;
        };
      }
      const fBrowseBtn = document.getElementById('aiFolderBrowse');
      if (fBrowseBtn) {
        fBrowseBtn.onclick = async () => {
          const res = await pickFolder({
            defaultPath: apiState.importFolderPath.trim() || getWorkspace(),
            prompt: 'Open Bruno / OpenCollection Folder',
          });
          // The form may have been closed while the system dialog was open
          if (res.cancelled || !apiState.importOpen) return;
          if (!res.path) {
            apiState.importError = res.reason || 'Folder dialog is not available. Type the path instead.';
            rerenderSidebar();
            return;
          }
          apiState.importFolderPath = res.path;
          apiState.importError = null;
          rerenderSidebar();
          // "Open in place" copies nothing, so open right away; "Copy" still waits for Import
          if (apiState.importFolderMode === 'link') document.getElementById('apiImportForm')?.requestSubmit();
        };
      }
      const fModeSel = document.getElementById('aiFolderMode');
      if (fModeSel) {
        fModeSel.onchange = (e) => {
          apiState.importFolderMode = e.target.value;
          rerenderSidebar();
        };
      }
      const aiTextEl = document.getElementById('aiText');
      if (aiTextEl) {
        aiTextEl.oninput = (e) => {
          apiState.importText = e.target.value;
        };
      }
      const aiFileEl = document.getElementById('aiFile');
      if (aiFileEl) {
        aiFileEl.onchange = async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          apiState.importFileName = file.name;
          apiState.importText = await file.text();
          const low = file.name.toLowerCase();
          if (low.endsWith('.bru')) apiState.importFormat = 'bru';
          else if (low.endsWith('.yml') || low.endsWith('.yaml')) apiState.importFormat = 'opencollection';
          else if (low.endsWith('.json')) apiState.importFormat = 'postman';
          rerenderSidebar();
        };
      }
      impForm.onsubmit = async (e) => {
        e.preventDefault();
        let fmt = apiState.importFormat;
        const folderPath = document.getElementById('aiFolderPath')?.value?.trim() || apiState.importFolderPath.trim();
        const rawText = document.getElementById('aiText')?.value || apiState.importText;
        if (fmt === 'folder') {
          apiState.importFolderPath = folderPath;
          if (!folderPath) {
            apiState.importError = 'Enter an absolute path to a Bruno or OpenCollection folder.';
            rerenderSidebar();
            return;
          }
        } else {
          apiState.importText = rawText;
          if (rawText.trim().toLowerCase().startsWith('curl ')) fmt = 'curl';
          if (!rawText.trim()) {
            apiState.importError = 'Paste JSON, .bru, .yml, or cURL text, or choose a file above.';
            rerenderSidebar();
            return;
          }
        }
        apiState.importBusy = true;
        apiState.importError = null;
        rerenderSidebar();
        try {
          const res = await callTool('sidekick_api', {
            action: 'import',
            workspace: getWorkspace(),
            format: fmt,
            folderPath: fmt === 'folder' ? folderPath : undefined,
            importMode: fmt === 'folder' ? apiState.importFolderMode : undefined,
            rawText: fmt === 'folder' ? undefined : rawText,
            fileName: apiState.importFileName || undefined,
          });
          apiState.requests = res.requests || apiState.requests;
          apiState.collections = res.collections || apiState.collections;
          apiState.environments = res.environments || apiState.environments;
          if (fmt === 'folder' && res.linked?.name) {
            apiState.expandedPaths.add(res.linked.name);
          }
          apiState.importText = '';
          apiState.importFileName = '';
          apiState.importFolderPath = '';
          apiState.importOpen = false;
          showToast(
            fmt === 'folder' && apiState.importFolderMode === 'link'
              ? `Opened ${res.linked?.name || 'collection'} (${res.imported} request(s))`
              : `Imported ${res.imported} item(s)`,
          );
          if (res.savedRelPath) {
            const found = apiState.requests.find((r) => r.relPath === res.savedRelPath);
            if (found) openSavedRequest(found);
          }
        } catch (err) {
          apiState.importError = err.message;
        } finally {
          apiState.importBusy = false;
          rerenderSidebar();
        }
      };
    }

    // Wire delete confirm
    const delYes = document.getElementById('apiDelYes');
    if (delYes && apiState.confirmDeleteRel) {
      delYes.onclick = async () => {
        const rel = apiState.confirmDeleteRel;
        apiState.confirmDeleteRel = null;
        try {
          const res = await callTool('sidekick_api', {
            action: 'delete',
            workspace: getWorkspace(),
            relPath: rel,
          });
          apiState.requests = res.requests || [];
          closeApiTabByKey(`api:${getWorkspace()}::${rel}`);
          showToast(`Deleted ${rel}`, 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
        rerenderSidebar();
      };
    }
    const delNo = document.getElementById('apiDelNo');
    if (delNo) {
      delNo.onclick = () => {
        apiState.confirmDeleteRel = null;
        rerenderSidebar();
      };
    }

    const renForm = document.getElementById('apiRenameForm');
    if (renForm) {
      const inp = document.getElementById('apiRenameInput');
      if (inp) {
        inp.focus();
        inp.select();
        inp.oninput = () => {
          apiState.renameValue = inp.value;
        };
      }
      document.getElementById('apiRenameCancel').onclick = () => {
        apiState.renameRel = null;
        apiState.renameError = null;
        rerenderSidebar();
      };
      renForm.onsubmit = (e) => {
        e.preventDefault();
        submitRename();
      };
    }

    const folderForm = document.getElementById('apiFolderForm');
    if (folderForm) {
      const inp = document.getElementById('apiFolderInput');
      if (inp) {
        inp.focus();
        inp.oninput = () => {
          apiState.newFolderValue = inp.value;
        };
      }
      document.getElementById('apiFolderCancel').onclick = () => {
        apiState.newFolderOpen = false;
        apiState.newFolderError = null;
        rerenderSidebar();
      };
      folderForm.onsubmit = (e) => {
        e.preventDefault();
        submitNewFolder();
      };
    }
    const runClose = document.getElementById('apiRunReportClose');
    if (runClose) {
      runClose.onclick = () => {
        apiState.runReport = null;
        rerenderSidebar();
      };
    }
    const runFilterFail = document.getElementById('btnApiRunFilterFail');
    if (runFilterFail) {
      runFilterFail.onclick = () => {
        apiState.runnerFilter = apiState.runnerFilter === 'failed' ? 'all' : 'failed';
        rerenderSidebar();
      };
    }
    const runOpenTab = document.getElementById('btnApiRunOpenTab');
    if (runOpenTab && apiState.runReport) {
      runOpenTab.onclick = () => openRunnerReportTab(apiState.runReport);
    }
    document.querySelectorAll('#apiRunReport [data-run-open]').forEach((btn) => {
      btn.onclick = () => {
        const found = apiState.requests.find((r) => r.relPath === btn.dataset.runOpen);
        if (found) openSavedRequest(found);
      };
    });

    // Wire collection tree & history clicks
    const listEl = document.getElementById('apiList');
    if (listEl) {
      listEl.onclick = async (e) => {
        const pinBtn = e.target.closest('[data-api-pin]');
        if (pinBtn) {
          e.stopPropagation();
          togglePinnedPath(pinBtn.dataset.apiPin);
          rerenderSidebar();
          return;
        }
        const unlinkBtn = e.target.closest('[data-api-unlink]');
        if (unlinkBtn) {
          e.stopPropagation();
          const colId = unlinkBtn.dataset.apiUnlink;
          try {
            const res = await callTool('sidekick_api', {
              action: 'unlink_collection',
              workspace: getWorkspace(),
              collectionId: colId,
            });
            apiState.requests = res.requests || [];
            apiState.collections = res.collections || [];
            apiState.environments = res.environments || [];
            showToast('Unlinked collection folder');
            rerenderSidebar();
          } catch (err) {
            showToast(err.message, 'error');
          }
          return;
        }
        const moreBtn = e.target.closest('[data-api-more]');
        if (moreBtn) {
          e.stopPropagation();
          openRowMenu(moreBtn, moreBtn.dataset.apiMore);
          return;
        }
        const runBtn = e.target.closest('[data-api-run]');
        if (runBtn) {
          e.stopPropagation();
          runGroup(runBtn.dataset.apiRun);
          return;
        }
        const delBtn = e.target.closest('[data-api-del]');
        if (delBtn) {
          e.stopPropagation();
          apiState.confirmDeleteRel = delBtn.dataset.apiDel;
          apiState.importOpen = false;
          rerenderSidebar();
          return;
        }
        const grp = e.target.closest('[data-api-group]');
        if (grp) {
          const k = grp.dataset.apiGroup;
          if (k === '__pinned__') {
            if (apiState.expandedPaths.has('__pinned_collapsed__')) apiState.expandedPaths.delete('__pinned_collapsed__');
            else apiState.expandedPaths.add('__pinned_collapsed__');
          } else {
            if (apiState.expandedPaths.has(k)) apiState.expandedPaths.delete(k);
            else apiState.expandedPaths.add(k);
          }
          renderApiSidebarBody(container);
          return;
        }
        const histBtn = e.target.closest('[data-api-hist]');
        if (histBtn) {
          const h = apiState.history[Number(histBtn.dataset.apiHist)];
          if (h) openNewRequestTab(h.request);
          return;
        }
        const row = e.target.closest('[data-api-open]');
        if (row) {
          const item = apiState.requests.find((r) => r.relPath === row.dataset.apiOpen);
          if (item) openSavedRequest(item);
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

  // ---- Main Left Pane: Postman-Style Request Builder + Response Viewer ----
  function renderKvRowHtml(kind, r, i, isMultipart) {
    const keyPh = kind === 'assertions' ? 'res.status' : kind === 'vars_pre' || kind === 'vars_post' ? 'Variable' : 'Key';
    const valPh = kind === 'assertions' ? 'eq 200' : kind === 'vars_post' ? 'res.body.token' : kind === 'vars_pre' ? 'value or {{other}}' : 'Value';
    return `
      <div class="api-kv-row${isMultipart ? ' multipart' : ''}" data-kv-kind="${kind}" data-kv-idx="${i}">
        <input type="checkbox" data-kv-enabled="${i}" ${r.enabled !== false ? 'checked' : ''} aria-label="Enable row ${i + 1}" />
        <div class="input-wrap"><input type="text" data-kv-key="${i}" placeholder="${keyPh}" value="${esc(r.key)}" autocomplete="off" spellcheck="false" aria-label="Key ${i + 1}" /></div>
        ${
          isMultipart
            ? `<select class="hosts-select" style="width:74px" data-kv-ftype="${i}" aria-label="Field type ${i + 1}">
                 <option value="text" ${r.type !== 'file' ? 'selected' : ''}>Text</option>
                 <option value="file" ${r.type === 'file' ? 'selected' : ''}>File</option>
               </select>`
            : ''
        }
        ${
          isMultipart && r.type === 'file'
            ? `<div class="input-wrap">
                 <input type="text" data-kv-val="${i}" placeholder="Workspace path or pick a file" value="${esc(r.fileName || r.value)}" autocomplete="off" spellcheck="false" aria-label="File ${i + 1}" />
                 <button type="button" class="api-file-pick" data-kv-pick="${i}" title="Choose a file from your computer">Browse…</button>
                 <input type="file" data-kv-file="${i}" hidden tabindex="-1" aria-label="Choose file ${i + 1}" />
               </div>`
            : `<div class="input-wrap"><input type="text" class="${kind === 'headers' && isSensitiveHeaderKey(r.key) ? 'sk-sensitive' : ''}" data-kv-val="${i}" placeholder="${valPh}" value="${esc(r.value)}" autocomplete="off" spellcheck="false" aria-label="Value ${i + 1}" /></div>`
        }
        <button type="button" class="icon-btn" data-kv-del="${i}" title="Remove row" aria-label="Remove row ${i + 1}">${API_ICONS.trash}</button>
      </div>
    `;
  }

  function renderKvTableHtml(kind, rows) {
    if (kind === 'params') {
      const indexed = rows.map((r, i) => ({ r, i }));
      const queryRows = indexed.filter(({ r }) => r.in !== 'path');
      const pathRows = indexed.filter(({ r }) => r.in === 'path');
      return `
        <div class="api-kv-wrap">
          <div class="api-params-label">Query Parameters</div>
          ${queryRows.length === 0 ? '<div class="status-muted" style="font-size:12px">No query params.</div>' : queryRows.map(({ r, i }) => renderKvRowHtml('params', r, i, false)).join('')}
          <div><button type="button" class="btn-sm secondary" data-kv-add="params">+ Add Query Param</button></div>
          <div class="api-params-label" style="margin-top:8px">Path Variables (e.g. :id in URL)</div>
          ${pathRows.length === 0 ? '<div class="status-muted" style="font-size:12px">No path variables.</div>' : pathRows.map(({ r, i }) => renderKvRowHtml('params', r, i, false)).join('')}
          <div><button type="button" class="btn-sm secondary" data-kv-add="path_params">+ Add Path Variable</button></div>
        </div>
      `;
    }
    const isMultipart = kind === 'multipart';
    const rowsHtml = rows.map((r, i) => renderKvRowHtml(kind, r, i, isMultipart)).join('');

    return `
      <div class="api-kv-wrap">
        ${rows.length === 0 ? `<div class="status-muted" style="font-size:12px">No ${kind} added.</div>` : rowsHtml}
        <div><button type="button" class="btn-sm secondary" data-kv-add="${kind}">+ Add ${kind === 'headers' ? 'Header' : 'Field'}</button></div>
      </div>
    `;
  }

  function stopWsTransport(wsState) {
    if (!wsState) return;
    if (wsState.pollTimer) {
      clearInterval(wsState.pollTimer);
      wsState.pollTimer = null;
    }
    if (wsState.bridge) {
      try {
        wsState.bridge.onopen = null;
        wsState.bridge.onmessage = null;
        wsState.bridge.onerror = null;
        wsState.bridge.onclose = null;
        wsState.bridge.close();
      } catch {
        // Ignore already closed bridge
      }
      wsState.bridge = null;
    }
  }

  let wsEventUid = 1;

  function appendWsEvents(wsState, incoming) {
    if (!Array.isArray(incoming) || incoming.length === 0) return false;
    let added = false;
    for (const ev of incoming) {
      if (!ev || (typeof ev.seq === 'number' && ev.seq <= wsState.cursor)) continue;
      if (typeof ev.seq === 'number') wsState.cursor = ev.seq;
      wsState.events.push({ ...ev, _uid: wsEventUid++ });
      added = true;
    }
    if (wsState.events.length > 400) {
      wsState.events.splice(0, wsState.events.length - 400);
    }
    return added;
  }

  function renderWsEventsHtml(wsState) {
    const q = wsState.filterText.trim().toLowerCase();
    const list = wsState.events.filter((ev) => {
      if (wsState.filterDir !== 'all' && ev.dir !== wsState.filterDir) return false;
      if (q && !String(ev.data || '').toLowerCase().includes(q)) return false;
      return true;
    });

    if (wsState.error && list.length === 0) {
      return `<div class="sidebar-empty" style="color:var(--sk-git-deleted)">${esc(wsState.error)}</div>`;
    }
    if (list.length === 0) {
      return `<div class="sidebar-empty">${
        wsState.events.length === 0
          ? 'Click Connect to open a WebSocket session (custom headers, auth & {{ENV}} supported).'
          : 'No messages match the current filter.'
      }</div>`;
    }

    return `
      ${wsState.error ? `<div class="notice-banner" style="color:var(--sk-git-deleted)">${esc(wsState.error)}</div>` : ''}
      <div class="ws-events-list">
        ${list
          .map((ev) => {
            const arrow = ev.dir === 'in' ? '↓' : ev.dir === 'out' ? '↑' : '•';
            const dirCls = ev.dir === 'in' ? 'ws-in' : ev.dir === 'out' ? 'ws-out' : ev.kind === 'error' ? 'ws-err' : 'ws-sys';
            const raw = String(ev.data ?? '');
            const preview = raw.replace(/\s+/g, ' ').slice(0, 160);
            const isOpen = wsState.expandedSeq === ev._uid;
            let detailHtml = '';
            if (isOpen) {
              let display = raw;
              if (ev.isJson) {
                try {
                  display = JSON.stringify(JSON.parse(raw), null, 2);
                } catch {
                  display = raw;
                }
              }
              const formatted = ev.isJson
                ? display.split(/\r?\n/).map((l) => highlightLine(l, 'json')).join('\n')
                : esc(display);
              detailHtml = `
                <div class="ws-event-detail">
                  <div class="ws-event-detail-bar">
                    <span>${ev.dir === 'in' ? 'Received' : ev.dir === 'out' ? 'Sent' : 'System'}${ev.bytes != null ? ` · ${esc(formatBytes(ev.bytes))}` : ''}${ev.truncated ? ' (truncated to 256 KB)' : ''}</span>
                    <button type="button" class="action-chip" data-ws-copy="${ev._uid}">Copy</button>
                  </div>
                  <pre class="api-res-code">${formatted}</pre>
                </div>`;
            }
            return `
              <div class="ws-event-item ${dirCls} ${isOpen ? 'expanded' : ''}">
                <button type="button" class="ws-event-row" data-ws-toggle="${ev._uid}" aria-expanded="${isOpen}">
                  <span class="ws-dir-badge ${dirCls}">${arrow}</span>
                  <span class="ws-event-time">${esc(formatWsTime(ev.ts))}</span>
                  <span class="ws-event-preview">${esc(preview || '(empty)')}</span>
                  ${ev.bytes != null ? `<span class="ws-event-bytes">${esc(formatBytes(ev.bytes))}</span>` : ''}
                </button>
                ${detailHtml}
              </div>`;
          })
          .join('')}
      </div>
    `;
  }

  function bindWsLogInteractions(logEl, tab) {
    if (!logEl) return;
    const wsState = tab.api.ws;
    logEl.onclick = async (e) => {
      const copyBtn = e.target.closest('[data-ws-copy]');
      if (copyBtn) {
        e.stopPropagation();
        const uid = Number(copyBtn.dataset.wsCopy);
        const ev = wsState.events.find((x) => x._uid === uid);
        if (ev) {
          await navigator.clipboard.writeText(String(ev.data ?? '')).catch(() => {});
          showToast('Copied message');
        }
        return;
      }
      const row = e.target.closest('[data-ws-toggle]');
      if (row) {
        const uid = Number(row.dataset.wsToggle);
        wsState.expandedSeq = wsState.expandedSeq === uid ? null : uid;
        patchWsUi(tab, { scrollBottom: false });
      }
    };
  }

  function patchWsUi(tab, { scrollBottom = true } = {}) {
    const wb = document.querySelector(`.api-workbench[data-ws-tab-key="${CSS.escape(tab.key)}"]`);
    if (!wb) return;
    const wsState = tab.api.ws;

    const pill = wb.querySelector('#apiWsStatusPill');
    if (pill) {
      const cls = wsState.status === 'open' ? 'ok' : wsState.status === 'connecting' ? 'warn' : '';
      pill.className = `api-status-pill ${cls}`;
      pill.textContent =
        wsState.status === 'open'
          ? 'Connected'
          : wsState.status === 'connecting'
            ? 'Connecting…'
            : 'Disconnected';
    }
    const connBtn = wb.querySelector('#btnApiConnect');
    if (connBtn) {
      const active = wsState.status === 'open' || wsState.status === 'connecting';
      connBtn.className = `btn-sm ${active ? 'danger' : 'primary'}`;
      connBtn.textContent = active ? 'Disconnect' : 'Connect';
    }
    const sendBtn = wb.querySelector('#btnApiWsSend');
    if (sendBtn) sendBtn.disabled = wsState.status !== 'open';
    const countEl = wb.querySelector('#apiWsCount');
    if (countEl) countEl.textContent = `${wsState.events.length} msg`;

    const logEl = wb.querySelector('#apiWsLogBody');
    if (logEl) {
      const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 48;
      logEl.innerHTML = renderWsEventsHtml(wsState);
      bindWsLogInteractions(logEl, tab);
      if (scrollBottom && wsState.autoScroll !== false && nearBottom) {
        logEl.scrollTop = logEl.scrollHeight;
      }
    }
  }

  function startWsPollFallback(tab) {
    const wsState = tab.api.ws;
    if (wsState.pollTimer || !wsState.sessionId) return;
    wsState.pollTimer = setInterval(async () => {
      if (!wsState.sessionId) {
        stopWsTransport(wsState);
        return;
      }
      try {
        const res = await callTool('sidekick_api', {
          action: 'ws_poll',
          sessionId: wsState.sessionId,
          since: wsState.cursor,
        });
        const prevStatus = wsState.status;
        wsState.status = res.status || 'closed';
        const added = appendWsEvents(wsState, res.events);
        if (added || prevStatus !== wsState.status) patchWsUi(tab);
        if (wsState.status === 'closed') {
          stopWsTransport(wsState);
          wsState.sessionId = null;
        }
      } catch {
        stopWsTransport(wsState);
      }
    }, 1200);
  }

  async function disconnectWs(tab, { silent = false } = {}) {
    const wsState = tab?.api?.ws;
    if (!wsState) return;
    const sid = wsState.sessionId;
    stopWsTransport(wsState);
    wsState.sessionId = null;
    wsState.status = 'closed';
    if (sid) {
      try {
        await callTool('sidekick_api', { action: 'ws_disconnect', sessionId: sid });
      } catch {
        // Ignore disconnect error on already closed session
      }
      if (!silent) {
        wsState.events.push({
          seq: ++wsState.cursor,
          _uid: wsEventUid++,
          ts: Date.now(),
          dir: 'sys',
          kind: 'close',
          data: 'Disconnected',
        });
        patchWsUi(tab);
      }
    }
  }

  async function connectWs(tab) {
    const a = tab.api;
    const wsState = a.ws;
    if (wsState.status === 'open' || wsState.status === 'connecting') {
      await disconnectWs(tab);
      return;
    }
    if (!a.request.url.trim()) {
      wsState.error = 'Enter a WebSocket URL first (e.g. wss://echo.websocket.org).';
      rerenderViewer();
      return;
    }
    stopWsTransport(wsState);
    wsState.error = null;
    wsState.status = 'connecting';
    wsState.disposed = false;
    wsState.cursor = 0;
    patchWsUi(tab);

    try {
      const res = await callTool('sidekick_api', {
        action: 'ws_connect',
        workspace: getWorkspace() || undefined,
        envId: apiState.activeEnvId || undefined,
        request: a.request,
      });
      if (wsState.disposed || a.request.method !== 'WS') {
        callTool('sidekick_api', { action: 'ws_disconnect', sessionId: res.sessionId }).catch(() => {});
        return;
      }
      wsState.sessionId = res.sessionId;
      wsState.status = res.status || 'connecting';
      appendWsEvents(wsState, res.events);

      const histEntry = {
        name: a.request.name,
        method: 'WS',
        url: a.request.url,
        status: 'WS',
        durationMs: 0,
        request: cloneRequest(a.request),
      };
      apiState.history.unshift(histEntry);
      if (apiState.history.length > 30) apiState.history.length = 30;
      callTool('sidekick_api', {
        action: 'history_add',
        workspace: getWorkspace() || undefined,
        request: histEntry.request,
        status: 'WS',
        durationMs: 0,
      }).catch(() => {});
      rerenderSidebar();
      patchWsUi(tab);

      if (res.wsUrl && typeof WebSocket !== 'undefined') {
        const bridge = new WebSocket(res.wsUrl);
        wsState.bridge = bridge;
        bridge.onmessage = (e) => {
          try {
            const msg = JSON.parse(String(e.data || '{}'));
            if (msg.status) wsState.status = msg.status;
            if (msg.type === 'snapshot') appendWsEvents(wsState, msg.events);
            else if (msg.type === 'event' && msg.event) appendWsEvents(wsState, [msg.event]);
            if (wsState.status === 'closed') {
              wsState.sessionId = null;
              stopWsTransport(wsState);
            }
            patchWsUi(tab);
          } catch {
            // Ignore malformed frame
          }
        };
        bridge.onerror = () => {
          if (wsState.sessionId && wsState.status !== 'closed') {
            stopWsTransport(wsState);
            startWsPollFallback(tab);
          }
        };
        bridge.onclose = () => {
          if (wsState.bridge === bridge) wsState.bridge = null;
          if (wsState.sessionId && wsState.status !== 'closed') {
            startWsPollFallback(tab);
          }
        };
      } else {
        startWsPollFallback(tab);
      }
    } catch (err) {
      wsState.status = 'closed';
      wsState.sessionId = null;
      wsState.error = err.message;
      patchWsUi(tab);
    }
  }

  async function sendWsMessage(tab) {
    const a = tab.api;
    const wsState = a.ws;
    if (!wsState.sessionId || wsState.status !== 'open') {
      showToast('Connect to a WebSocket server first');
      return;
    }
    try {
      const res = await callTool('sidekick_api', {
        action: 'ws_send',
        sessionId: wsState.sessionId,
        payload: a.request.body.raw || '',
      });
      if (res?.event) {
        appendWsEvents(wsState, [res.event]);
        patchWsUi(tab);
      }
    } catch (err) {
      wsState.error = err.message;
      patchWsUi(tab);
    }
  }

  function disposeApiTab(tab) {
    if (tab?.api?.ws) tab.api.ws.disposed = true;
    if (tab?.api?.ws?.sessionId || tab?.api?.ws?.bridge || tab?.api?.ws?.pollTimer) {
      disconnectWs(tab, { silent: true });
    }
  }

  async function sendRequest(tab) {
    const a = tab.api;
    if (a.sending) return;
    if (!a.request.url.trim()) {
      a.error = 'Enter a request URL first (e.g. https://httpbin.org/get).';
      rerenderViewer();
      return;
    }
    a.sending = true;
    a.error = null;
    rerenderViewer();
    try {
      const res = await callTool('sidekick_api', {
        action: 'send',
        workspace: getWorkspace() || undefined,
        envId: apiState.activeEnvId || undefined,
        request: a.request,
      });
      a.response = res;
      if (!res.assertions && !res.varsSet && !res.varErrors && a.resSubTab === 'tests') a.resSubTab = 'body';
      if (Array.isArray(res.varsSet) && res.varsSet.length > 0) {
        for (const v of res.varsSet) {
          const next = { key: v.key, value: v.value, secret: v.value === '••••' };
          const at = apiState.runtimeVars.findIndex((x) => x.key === v.key);
          if (at >= 0) apiState.runtimeVars[at] = next;
          else apiState.runtimeVars.push(next);
        }
        showToast(`Saved ${res.varsSet.length} variable(s): ${res.varsSet.map((v) => v.key).join(', ')}`);
      }
      const histEntry = {
        name: a.request.name,
        method: a.request.method,
        url: a.request.url,
        status: res.status,
        durationMs: res.durationMs,
        request: cloneRequest(a.request),
      };
      apiState.history.unshift(histEntry);
      if (apiState.history.length > 30) apiState.history.length = 30;
      callTool('sidekick_api', {
        action: 'history_add',
        workspace: getWorkspace() || undefined,
        request: histEntry.request,
        status: res.status,
        durationMs: res.durationMs,
      }).catch(() => {});
    } catch (err) {
      a.error = err.message;
      a.response = null;
    } finally {
      a.sending = false;
      rerenderViewer();
      rerenderSidebar();
    }
  }

  async function submitNewFolder() {
    const name = apiState.newFolderValue.trim();
    if (!name || apiState.newFolderBusy) {
      if (!name) {
        apiState.newFolderError = 'Enter a folder name.';
        rerenderSidebar();
      }
      return;
    }
    apiState.newFolderBusy = true;
    apiState.newFolderError = null;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_api', { action: 'new_folder', workspace: getWorkspace(), folderPath: name });
      apiState.requests = res.requests || apiState.requests;
      apiState.folders = Array.isArray(res.folders) ? res.folders : apiState.folders;
      apiState.newFolderOpen = false;
      const top = String(res.folder || '').split('/');
      let acc = '';
      for (const seg of top) {
        acc = acc ? `${acc}/${seg}` : seg;
        apiState.expandedPaths.add(acc);
      }
      showToast(`Created folder ${res.folder}`);
    } catch (err) {
      apiState.newFolderError = err.message;
    } finally {
      apiState.newFolderBusy = false;
      rerenderSidebar();
    }
  }

  async function runGroup(path) {
    if (apiState.runBusy) return;
    const relPaths = apiState.requests
      .filter((r) => r.group === path || String(r.group).startsWith(`${path}/`))
      .filter((r) => String(r.method).toUpperCase() !== 'WS')
      .map((r) => r.relPath)
      .slice(0, 100);
    if (relPaths.length === 0) {
      showToast('No HTTP requests to run in this folder.');
      return;
    }
    apiState.runBusy = path;
    apiState.runReport = null;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_api', {
        action: 'run',
        workspace: getWorkspace(),
        envId: apiState.activeEnvId || undefined,
        relPaths,
      });
      apiState.runReport = { folder: path, results: res.results || [], summary: res.summary };
      apiState.runtimeVars = res.runtimeVars || apiState.runtimeVars;
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      apiState.runBusy = '';
      rerenderSidebar();
      paintEnvStrip();
    }
  }

  function openRowMenu(anchor, relPath) {
    const item = apiState.requests.find((r) => r.relPath === relPath);
    if (!item || !openContextMenu) return;
    const run = async (action, extra = {}) => {
      try {
        const res = await callTool('sidekick_api', { action, workspace: getWorkspace(), relPath, ...extra });
        apiState.requests = res.requests || apiState.requests;
        rerenderSidebar();
        return res;
      } catch (err) {
        showToast(err.message, 'error');
        return null;
      }
    };
    openContextMenu(anchor, [
      {
        label: 'Rename…',
        onClick: () => {
          apiState.renameRel = relPath;
          apiState.renameValue = item.name;
          apiState.renameError = null;
          apiState.confirmDeleteRel = null;
          apiState.importOpen = false;
          rerenderSidebar();
        },
      },
      {
        label: 'Duplicate',
        onClick: async () => {
          const res = await run('duplicate');
          if (res) showToast(`Duplicated as ${res.name}`);
        },
      },
      { sep: true },
      { label: 'Move Up', onClick: () => run('move', { direction: 'up' }) },
      { label: 'Move Down', onClick: () => run('move', { direction: 'down' }) },
      { sep: true },
      {
        label: 'Delete…',
        onClick: () => {
          apiState.confirmDeleteRel = relPath;
          apiState.renameRel = null;
          apiState.importOpen = false;
          rerenderSidebar();
        },
      },
    ]);
  }

  async function submitRename() {
    const rel = apiState.renameRel;
    const name = apiState.renameValue.trim();
    if (!rel || apiState.renameBusy) return;
    if (!name) {
      apiState.renameError = 'Enter a request name.';
      rerenderSidebar();
      return;
    }
    // An open tab keeps the old path: only swap it when nothing unsaved would be lost
    const oldKey = `api:${getWorkspace()}::${rel}`;
    const openTab = getApiTabState ? getApiTabState(oldKey) : null;
    if (openTab?.dirty) {
      apiState.renameError = 'This request has unsaved changes in an open tab. Save or close it first.';
      rerenderSidebar();
      return;
    }
    apiState.renameBusy = true;
    apiState.renameError = null;
    rerenderSidebar();
    try {
      const res = await callTool('sidekick_api', {
        action: 'rename',
        workspace: getWorkspace(),
        relPath: rel,
        newName: name,
      });
      apiState.requests = res.requests || apiState.requests;
      apiState.renameRel = null;
      if (openTab) {
        closeApiTabByKey(oldKey);
        const found = apiState.requests.find((r) => r.relPath === res.relPath);
        if (found) openSavedRequest(found);
      }
      showToast(`Renamed to ${res.name}`);
    } catch (err) {
      apiState.renameError = err.message;
    } finally {
      apiState.renameBusy = false;
      rerenderSidebar();
    }
  }

  async function saveTabRequest(tab, { name, folder } = {}) {
    const a = tab.api;
    if (name) a.request.name = name;
    try {
      const res = await callTool('sidekick_api', {
        action: 'save',
        workspace: getWorkspace(),
        request: a.request,
        folder: folder || '',
        targetRelPath: a.request.relPath || undefined,
      });
      a.request.relPath = res.relPath;
      a.dirty = false;
      a.savePromptOpen = false;
      a.saveError = null;
      tab.name = a.request.name;
      tab.relPath = res.relPath;
      apiState.requests = res.requests || apiState.requests;
      showToast(`Saved ${res.relPath}`);
      rerenderSidebar();
      rerenderViewer();
    } catch (err) {
      a.saveError = err.message;
      rerenderViewer();
    }
  }

  function renderApiTabBody(tab, body) {
    const a = tab.api;
    if (!a) {
      body.classList.add('api-mode');
      body.innerHTML = `<div class="sidebar-empty">${tab.error ? esc(tab.error) : `Loading ${esc(tab.name)}…`}</div>`;
      return;
    }
    body.classList.add('api-mode');

    // Full-pane Collection Runner Report view
    if (a.runnerMode) {
      const rep = apiState.runReport;
      if (!rep) {
        body.innerHTML = '<div class="sidebar-empty">No collection run report available. Run a folder from the sidebar.</div>';
        return;
      }
      const sum = rep.summary;
      const pctPass = sum.ran ? Math.round((sum.passed / sum.ran) * 100) : 0;
      const visible = rep.results.filter((r) => apiState.runnerFilter !== 'failed' || (!r.passed && !r.skipped));
      body.innerHTML = `
        <div class="api-workbench api-runner-workbench">
          <div class="api-toolbar">
            <div class="api-breadcrumb">
              <span class="api-crumb-root">Runner</span>
              <span class="api-crumb-sep">/</span>
              <strong class="api-crumb-title">${esc(rep.folder)}</strong>
            </div>
            <div class="api-toolbar-spacer"></div>
            <span class="api-status-pill ${sum.failed ? 'err' : 'ok'}">${sum.passed}/${sum.ran} passed</span>
            <span class="api-toolbar-meta">${(sum.durationMs / 1000).toFixed(2)}s</span>
            <div class="api-seg-group" role="group" aria-label="Filter results">
              <button type="button" class="api-seg-btn ${apiState.runnerFilter === 'all' ? 'active' : ''}" data-runner-filter="all">All (${rep.results.length})</button>
              <button type="button" class="api-seg-btn ${apiState.runnerFilter === 'failed' ? 'active' : ''}" data-runner-filter="failed">Failed (${sum.failed || 0})</button>
            </div>
            <button type="button" class="btn-sm primary" id="btnApiRunnerRerun" ${apiState.runBusy ? 'disabled' : ''}>${apiState.runBusy ? 'Running…' : 'Re-run'}</button>
          </div>
          <div class="api-run-bar is-wide" aria-hidden="true"><span class="api-run-bar-pass" style="width:${pctPass}%"></span></div>
          <div class="api-runner-list scroller">
            ${
              visible.length === 0
                ? '<div class="sidebar-empty">No requests match this filter.</div>'
                : visible
                    .map((r) => {
                      const cls = r.skipped ? 'skip' : r.passed ? 'ok' : 'err';
                      const mark = r.skipped ? '–' : r.passed ? '✓' : '✕';
                      const fails = (r.failures || [])
                        .map(
                          (f) =>
                            `<div class="api-runner-fail">${esc(f.key)} ${esc(f.op)} ${esc(f.expected)}${f.error ? ` (${esc(f.error)})` : `, got ${esc(f.actual)}`}</div>`,
                        )
                        .join('');
                      return `
                        <div class="api-runner-item is-${cls}">
                          <button type="button" class="api-runner-item-head" ${r.relPath ? `data-runner-open="${esc(r.relPath)}"` : ''}>
                            <span class="api-runner-mark is-${cls}">${mark}</span>
                            <span class="api-runner-name">${esc(r.name)}</span>
                            <span class="api-runner-meta">
                              ${r.error ? `<span class="api-status-pill err">${esc(r.error)}</span>` : `<span class="api-status-pill ${r.status >= 200 && r.status < 300 ? 'ok' : r.status >= 400 ? 'err' : 'warn'}">${r.status}</span>`}
                              <span>${r.durationMs ?? 0} ms</span>
                              ${r.assertTotal ? `<span>${r.assertPassed}/${r.assertTotal} checks</span>` : ''}
                            </span>
                          </button>
                          ${fails ? `<div class="api-runner-fails">${fails}</div>` : ''}
                        </div>`;
                    })
                    .join('')
            }
          </div>
        </div>
      `;
      body.querySelectorAll('[data-runner-filter]').forEach((btn) => {
        btn.onclick = () => {
          apiState.runnerFilter = btn.dataset.runnerFilter;
          rerenderViewer();
        };
      });
      body.querySelectorAll('[data-runner-open]').forEach((btn) => {
        btn.onclick = () => {
          const found = apiState.requests.find((r) => r.relPath === btn.dataset.runnerOpen);
          if (found) openSavedRequest(found);
        };
      });
      const rerun = document.getElementById('btnApiRunnerRerun');
      if (rerun) {
        rerun.onclick = async () => {
          await runGroup(rep.folder);
          rerenderViewer();
        };
      }
      return;
    }

    const req = a.request;
    const isWs = req.method === 'WS';
    const wsState = a.ws;

    const activeParams = req.params.filter((p) => p.enabled && p.key.trim()).length;
    const activeHeaders = req.headers.filter((h) => h.enabled && h.key.trim()).length;
    const hasAuth = req.auth.type !== 'none';
    const hasBody = req.body.mode !== 'none';
    const hasDocs = Boolean(req.docs && req.docs.trim());
    const liveRows = (rows) => (rows || []).filter((r) => r.enabled !== false && String(r.key || '').trim()).length;
    const activeVars = liveRows(req.vars?.pre) + liveRows(req.vars?.post);
    const activeAsserts = liveRows(req.assertions);

    const varsMap = variableMap(req);
    const usedVars = usedVariables(req);
    const missingVarsCount = usedVars.filter((k) => !varsMap.has(k)).length;

    const breadcrumbGroup = req.relPath
      ? req.relPath
          .replace(/^\.sidekick\/api\//, '')
          .replace(/^@ext\/[^/]+\//, '')
          .split('/')
          .slice(0, -1)
          .join(' / ')
      : 'Draft';

    const saveStripHtml = a.savePromptOpen
      ? `
      <form id="apiSaveForm" class="sftp-inline-bar" novalidate>
        <div class="input-wrap" style="max-width:190px">
          <input id="apiSaveName" type="text" placeholder="Request name" value="${esc(req.name)}" autocomplete="off" aria-label="Request name" />
        </div>
        <div class="input-wrap" style="max-width:160px">
          <input id="apiSaveFolder" type="text" placeholder="Folder (optional)" value="${esc(a.saveFolder)}" autocomplete="off" aria-label="Folder inside .sidekick/api" />
        </div>
        <button type="submit" class="btn-sm primary">Save .bru</button>
        <button type="button" class="btn-sm secondary" id="apiSaveCancel">Cancel</button>
        ${a.saveError ? `<span class="hosts-error">${esc(a.saveError)}</span>` : ''}
      </form>`
      : '';

    const renderBodyEditor = (mode, rawVal, { isWsMsg = false } = {}) => {
      const lines = String(rawVal || '').split(/\r?\n/);
      const gutter = lines.map((_, i) => `<span>${i + 1}</span>`).join('');
      const jsonCheck = mode === 'json' ? validateJsonBody(rawVal) : null;
      return `
        <div class="api-body-panel">
          <div class="api-body-toolbar">
            <label for="apiBodyMode" class="status-muted" style="font-size:12px">${isWsMsg ? 'Format' : 'Mode'}</label>
            <select id="apiBodyMode" class="hosts-select api-body-mode-sel">
              ${
                isWsMsg
                  ? `<option value="json" ${mode === 'json' ? 'selected' : ''}>JSON</option>
                     <option value="text" ${mode === 'text' ? 'selected' : ''}>Raw Text</option>`
                  : `<option value="none" ${mode === 'none' ? 'selected' : ''}>None</option>
                     <option value="json" ${mode === 'json' ? 'selected' : ''}>JSON</option>
                     <option value="form" ${mode === 'form' ? 'selected' : ''}>Form URL-Encoded</option>
                     <option value="multipart" ${mode === 'multipart' ? 'selected' : ''}>Multipart Form-Data</option>
                     <option value="text" ${mode === 'text' ? 'selected' : ''}>Raw Text</option>`
              }
            </select>
            ${
              mode === 'json'
                ? `<button type="button" id="btnApiFormatJson" class="btn-sm secondary">Format</button>
                   <button type="button" id="btnApiMinifyJson" class="btn-sm secondary">Minify</button>
                   <span id="apiBodyJsonStatus" class="api-json-lint ${jsonCheck.valid ? 'ok' : 'err'}" title="${esc(jsonCheck.message)}">${jsonCheck.empty ? 'Empty' : jsonCheck.valid ? (jsonCheck.templated ? 'Valid JSON · {{var}}' : 'Valid JSON') : 'Invalid JSON'}</span>`
                : ''
            }
            ${
              isWsMsg
                ? `<button type="button" id="btnApiWsSend" class="btn-sm primary" style="margin-left:auto" ${wsState.status !== 'open' ? 'disabled' : ''} title="Send message (⌘Enter)">Send</button>`
                : ''
            }
          </div>
          <div class="api-body-editor-wrap">
            <div id="apiBodyGutter" class="api-body-gutter" aria-hidden="true">${gutter}</div>
            <textarea id="apiBodyRaw" class="api-body-textarea" placeholder="${mode === 'json' ? '{\n  "key": "value"\n}' : isWsMsg ? 'Message payload...' : 'Request body text...'}" spellcheck="false" aria-label="${isWsMsg ? 'WebSocket Message' : 'Request Body'}">${esc(rawVal)}</textarea>
          </div>
        </div>
      `;
    };

    let reqTabBodyHtml = '';
    if (isWs && a.reqSubTab === 'message') {
      const msgMode = req.body.mode === 'text' ? 'text' : 'json';
      reqTabBodyHtml = renderBodyEditor(msgMode, req.body.raw, { isWsMsg: true });
    } else if (a.reqSubTab === 'params') {
      reqTabBodyHtml = renderKvTableHtml('params', req.params);
    } else if (a.reqSubTab === 'headers') {
      const inheritedHeaders = req.inherited?.headers || [];
      reqTabBodyHtml =
        renderKvTableHtml('headers', req.headers) +
        (inheritedHeaders.length > 0
          ? `<div class="api-inherited-note">Also sent from folder / collection: ${inheritedHeaders
              .map((h) => `<code>${esc(h.key)}</code> <span class="api-var-from">${esc(h.from)}</span>`)
              .join(', ')}. Add a header with the same name to override.</div>`
          : '');
    } else if (a.reqSubTab === 'auth') {
      const inheritedDesc =
        req.auth.type === 'inherit'
          ? req.effectiveAuth && req.effectiveAuth.type && req.effectiveAuth.type !== 'none'
            ? `Inherited from ${esc(req.inheritedFrom || 'collection')}: ${esc(req.effectiveAuth.type.toUpperCase())}`
            : `Inherited from ${esc(req.inheritedFrom || 'collection')}: No Auth`
          : '';
      const secretType = a.showAuthSecret ? 'text' : 'password';
      reqTabBodyHtml = `
        <div class="api-auth-panel">
          ${req.authNotice ? `<div class="notice-banner">This request uses <b>${esc(req.authNotice)}</b> auth in its .bru file. Sidekick keeps it when you save but does not send it yet: add the Authorization header or token yourself.</div>` : ''}
          <div class="hosts-field" style="max-width:260px">
            <label for="apiAuthType">Authorization Type</label>
            <select id="apiAuthType" class="hosts-select">
              <option value="none" ${req.auth.type === 'none' ? 'selected' : ''}>No Auth</option>
              <option value="inherit" ${req.auth.type === 'inherit' ? 'selected' : ''}>Inherit (from folder / collection)</option>
              <option value="bearer" ${req.auth.type === 'bearer' ? 'selected' : ''}>Bearer Token</option>
              <option value="basic" ${req.auth.type === 'basic' ? 'selected' : ''}>Basic Auth</option>
              <option value="apikey" ${req.auth.type === 'apikey' ? 'selected' : ''}>API Key</option>
            </select>
          </div>
          ${
            req.auth.type === 'inherit'
              ? `<div class="api-auth-inherit-card">
                   ${API_ICONS.shield}
                   <div>
                     <div class="api-auth-inherit-title">${inheritedDesc || 'Inherits auth configuration from parent folder or collection.'}</div>
                     <div class="status-muted" style="font-size:11.5px">Resolved automatically when executing this request.</div>
                   </div>
                 </div>`
              : req.auth.type === 'bearer'
              ? `
          <div class="hosts-field">
            <label for="apiAuthToken">Token (use {{VAR}} from .env to keep secrets out of Git)</label>
            ${renderPasswordWrapHtml(
              `<input id="apiAuthToken" class="sk-sensitive" type="${secretType}" placeholder="{{API_TOKEN}}" value="${esc(req.auth.token)}" autocomplete="off" spellcheck="false" />`,
              a.showAuthSecret,
              'btnApiToggleAuthSecret',
              'Show or hide token',
            )}
          </div>`
              : req.auth.type === 'basic'
                ? `
          <div class="hosts-field-row even">
            <div class="hosts-field">
              <label for="apiAuthUser">Username</label>
              <div class="input-wrap"><input id="apiAuthUser" type="text" placeholder="{{API_USER}}" value="${esc(req.auth.username)}" autocomplete="off" spellcheck="false" /></div>
            </div>
            <div class="hosts-field">
              <label for="apiAuthPass">Password</label>
              ${renderPasswordWrapHtml(
                `<input id="apiAuthPass" type="${secretType}" placeholder="{{API_PASS}}" value="${esc(req.auth.password)}" autocomplete="new-password" />`,
                a.showAuthSecret,
                'btnApiToggleAuthSecret',
                'Show or hide password',
              )}
            </div>
          </div>`
                : req.auth.type === 'apikey'
                  ? `
          <div class="hosts-field-row" style="grid-template-columns:1fr 1fr 110px">
            <div class="hosts-field">
              <label for="apiAuthApiKey">Key</label>
              <div class="input-wrap"><input id="apiAuthApiKey" type="text" placeholder="X-API-Key" value="${esc(req.auth.key || '')}" autocomplete="off" spellcheck="false" /></div>
            </div>
            <div class="hosts-field">
              <label for="apiAuthApiVal">Value</label>
              ${renderPasswordWrapHtml(
                `<input id="apiAuthApiVal" class="sk-sensitive" type="${secretType}" placeholder="{{API_KEY}}" value="${esc(req.auth.value || '')}" autocomplete="off" spellcheck="false" />`,
                a.showAuthSecret,
                'btnApiToggleAuthSecret',
                'Show or hide API key value',
              )}
            </div>
            <div class="hosts-field">
              <label for="apiAuthApiIn">Add to</label>
              <select id="apiAuthApiIn" class="hosts-select">
                <option value="header" ${req.auth.in !== 'query' ? 'selected' : ''}>Header</option>
                <option value="query" ${req.auth.in === 'query' ? 'selected' : ''}>Query</option>
              </select>
            </div>
          </div>`
                  : '<div class="status-muted" style="font-size:12px">This request does not send an Authorization header unless added manually under Headers.</div>'
          }
        </div>
      `;
    } else if (a.reqSubTab === 'body') {
      if (req.body.mode === 'json' || req.body.mode === 'text') {
        reqTabBodyHtml = renderBodyEditor(req.body.mode, req.body.raw, { isWsMsg: false });
      } else {
        reqTabBodyHtml = `
          <div class="api-body-panel">
            <div class="api-body-toolbar">
              <label for="apiBodyMode" class="status-muted" style="font-size:12px">Mode</label>
              <select id="apiBodyMode" class="hosts-select api-body-mode-sel">
                <option value="none" ${req.body.mode === 'none' ? 'selected' : ''}>None</option>
                <option value="json" ${req.body.mode === 'json' ? 'selected' : ''}>JSON</option>
                <option value="form" ${req.body.mode === 'form' ? 'selected' : ''}>Form URL-Encoded</option>
                <option value="multipart" ${req.body.mode === 'multipart' ? 'selected' : ''}>Multipart Form-Data</option>
                <option value="text" ${req.body.mode === 'text' ? 'selected' : ''}>Raw Text</option>
              </select>
            </div>
            ${
              req.body.mode === 'none'
                ? '<div class="status-muted" style="font-size:12px">This request has no body.</div>'
                : req.body.mode === 'form'
                  ? renderKvTableHtml('form', req.body.form)
                  : renderKvTableHtml('multipart', req.body.form)
            }
          </div>
        `;
      }
    } else if (a.reqSubTab === 'vars') {
      const kvRows = (kind, rows, emptyText) =>
        rows.length === 0
          ? `<div class="status-muted" style="font-size:12px">${emptyText}</div>`
          : rows.map((r, i) => renderKvRowHtml(kind, r, i, false)).join('');
      reqTabBodyHtml = `
        <div class="api-kv-wrap">
          <div class="api-params-label">Pre-request variables</div>
          ${kvRows('vars_pre', req.vars.pre, 'None. Variables set here override the environment for this request.')}
          <div><button type="button" class="btn-sm secondary" data-kv-add="vars_pre">+ Add Variable</button></div>
          <div class="api-params-label" style="margin-top:8px">Post-response variables</div>
          ${kvRows('vars_post', req.vars.post, 'None. Capture a value from each response, e.g. token = res.body.token.')}
          <div><button type="button" class="btn-sm secondary" data-kv-add="vars_post">+ Add Variable</button></div>
          <div class="status-muted" style="font-size:12px;margin-top:6px">Tip: switch a JSON response to <b>Tree</b> view and click <b>+ Var</b> on any field to populate this automatically.</div>
        </div>`;
    } else if (a.reqSubTab === 'assert') {
      reqTabBodyHtml = `
        <div class="api-kv-wrap">
          ${
            req.assertions.length === 0
              ? '<div class="status-muted" style="font-size:12px">No assertions. They run after the response arrives.</div>'
              : req.assertions.map((r, i) => renderKvRowHtml('assertions', r, i, false)).join('')
          }
          <div class="api-assert-actions">
            <button type="button" class="btn-sm secondary" data-kv-add="assertions">+ Add Assertion</button>
            <button type="button" class="action-chip" data-assert-preset="status200">+ Status 200</button>
            <button type="button" class="action-chip" data-assert-preset="fast">+ Time &lt; 500ms</button>
            <button type="button" class="action-chip" data-assert-preset="json">+ Content-Type JSON</button>
          </div>
          <div class="status-muted" style="font-size:12px;margin-top:4px">Left: <code>res.status</code>, <code>res.body.items[0].id</code>, <code>res.responseTime</code>. Right: <code>eq 200</code>, <code>neq 0</code>, <code>lt 500</code>, <code>contains ok</code>, <code>length 3</code>, <code>isDefined</code>.</div>
        </div>`;
    } else if (a.reqSubTab === 'docs') {
      reqTabBodyHtml = `
        <div class="api-body-panel">
          <div class="api-body-toolbar">
            <div class="api-seg-group" role="group" aria-label="Docs mode">
              <button type="button" class="api-seg-btn ${a.docsMode === 'edit' ? 'active' : ''}" data-docs-mode="edit">${API_ICONS.edit} Edit</button>
              <button type="button" class="api-seg-btn ${a.docsMode === 'preview' ? 'active' : ''}" data-docs-mode="preview">${API_ICONS.preview} Preview</button>
            </div>
          </div>
          ${
            a.docsMode === 'preview'
              ? `<div class="api-docs-wrap scroller">${renderSafeMarkdownHtml(req.docs)}</div>`
              : `<textarea id="apiDocsRaw" class="api-body-textarea" placeholder="Write Markdown documentation for this endpoint..." spellcheck="false" aria-label="Request Docs">${esc(req.docs || '')}</textarea>`
          }
        </div>
      `;
    }

    // Response / Live Stream Pane HTML
    const renderBodyContent = (r) => {
      if (r.isBinary) {
        return `<div class="sidebar-empty">Binary response (${esc(r.contentType || 'application/octet-stream')}, ${esc(formatBytes(r.sizeBytes))}).</div>`;
      }
      const ctype = String(r.contentType || '').toLowerCase();
      if (a.resViewMode === 'tree' && r.isJson) {
        try {
          const parsed = JSON.parse(r.bodyText);
          return `<div class="api-jtree scroller">${renderJsonTreeHtml(parsed, a.collapsedJsonPaths)}</div>`;
        } catch {
          // Fall back to code view if JSON parse fails
        }
      }
      if (a.resViewMode === 'preview') {
        if (ctype.includes('html')) {
          return `<iframe class="api-html-preview" sandbox="" srcdoc="${esc(r.bodyText)}" title="HTML Response Preview"></iframe>`;
        }
        if (ctype.includes('markdown')) {
          return `<div class="api-docs-wrap scroller">${renderSafeMarkdownHtml(r.bodyText)}</div>`;
        }
      }
      const usePretty = a.resViewMode !== 'raw' && a.resPretty;
      const display = formatResponseBody(r, usePretty);
      if (!display) return '<div class="sidebar-empty">(empty response body)</div>';
      const { html, matchCount, activeMatchPos } = renderNumberedCodeHtml(display, {
        isJson: r.isJson,
        searchQuery: a.resSearch,
        activeMatchIdx: a.resMatchIdx,
      });
      a._resMatchCount = matchCount;
      a._resMatchPos = activeMatchPos;
      return `
        ${r.truncated ? `<div class="notice-banner">Response truncated to 256 KB preview (total ${esc(formatBytes(r.sizeBytes))}).</div>` : ''}
        ${html}
      `;
    };

    let responseHtml = '';
    if (isWs) {
      const stCls = wsState.status === 'open' ? 'ok' : wsState.status === 'connecting' ? 'warn' : '';
      const stLabel =
        wsState.status === 'open'
          ? 'Connected'
          : wsState.status === 'connecting'
            ? 'Connecting…'
            : 'Disconnected';
      responseHtml = `
        <div class="api-res-head">
          <div class="api-subtabs" role="tablist">
            <button type="button" class="api-subtab ${wsState.filterDir === 'all' ? 'active' : ''}" data-ws-dir="all" role="tab" aria-selected="${wsState.filterDir === 'all'}">All</button>
            <button type="button" class="api-subtab ${wsState.filterDir === 'in' ? 'active' : ''}" data-ws-dir="in" role="tab" aria-selected="${wsState.filterDir === 'in'}">Received</button>
            <button type="button" class="api-subtab ${wsState.filterDir === 'out' ? 'active' : ''}" data-ws-dir="out" role="tab" aria-selected="${wsState.filterDir === 'out'}">Sent</button>
          </div>
          <div class="api-res-meta">
            <span id="apiWsStatusPill" class="api-status-pill ${stCls}">${stLabel}</span>
            <span id="apiWsCount">${wsState.events.length} msg</span>
            <div class="input-wrap ws-filter-wrap">
              <input id="apiWsFilter" type="text" placeholder="Filter…" value="${esc(wsState.filterText)}" autocomplete="off" spellcheck="false" aria-label="Filter WebSocket messages" />
            </div>
            <button type="button" id="btnApiWsAutoScroll" class="action-chip ${wsState.autoScroll ? 'active' : ''}" title="Toggle auto-scroll">${wsState.autoScroll ? 'Follow' : 'Paused'}</button>
            <button type="button" id="btnApiWsClear" class="action-chip">Clear</button>
          </div>
        </div>
        <div id="apiWsLogBody" class="api-res-body scroller">${renderWsEventsHtml(wsState)}</div>
      `;
    } else if (a.sending) {
      responseHtml = `<div class="sidebar-empty">Sending ${esc(req.method)} ${esc(req.url)}…</div>`;
    } else if (a.error) {
      responseHtml = `<div class="sidebar-empty" style="color:var(--sk-git-deleted)">${esc(a.error)}</div>`;
    } else if (!a.response) {
      responseHtml =
        '<div class="sidebar-empty">Click Send or press ⌘Enter to execute this request via Node fetch (no CORS limit).</div>';
    } else {
      const r = a.response;
      const stCls = r.status >= 200 && r.status < 300 ? 'ok' : r.status >= 400 ? 'err' : 'warn';
      const checkRows = r.assertions || [];
      const checksPassed = checkRows.filter((t) => t.passed).length;
      const hasChecks =
        checkRows.length > 0 ||
        (r.varsSet || []).length > 0 ||
        (r.varErrors || []).length > 0 ||
        (r.scriptSkipped || []).length > 0;
      const ctype = String(r.contentType || '').toLowerCase();
      const canPreview = !r.isBinary && (ctype.includes('html') || ctype.includes('markdown'));
      let resContent = '';
      if (a.resSubTab === 'headers') {
        resContent = `
          <div class="api-res-headers">
            ${r.headers
              .map(
                (h) =>
                  `<div class="api-res-hrow"><span class="api-res-hkey">${esc(h.key)}</span><span class="api-res-hval">${esc(h.value)}</span></div>`,
              )
              .join('')}
          </div>`;
      } else if (a.resSubTab === 'tests' && hasChecks) {
        const bad = 'style="color:var(--sk-git-deleted)"';
        const good = 'style="color:var(--sk-git-added)"';
        resContent = `
          <div class="api-res-headers">
            ${checkRows
              .map(
                (t) =>
                  `<div class="api-res-hrow"><span class="api-res-hkey" ${t.passed ? good : bad}>${t.passed ? '✓' : '✕'} ${esc(t.key)}</span><span class="api-res-hval">${esc(t.op)} ${esc(t.expected)}${t.passed ? '' : ` — got ${esc(t.actual)}`}${t.error ? ` (${esc(t.error)})` : ''}</span></div>`,
              )
              .join('')}
            ${(r.varsSet || [])
              .map(
                (v) =>
                  `<div class="api-res-hrow"><span class="api-res-hkey">→ {{${esc(v.key)}}}</span><span class="api-res-hval sk-sensitive">${esc(v.value)}</span></div>`,
              )
              .join('')}
            ${(r.scriptSkipped || []).length > 0
              ? `<div class="status-muted" style="font-size:12px;margin-top:6px">Not run (scripts are never executed; only simple bru.setVar and expect(res…) lines are read): ${(r.scriptSkipped || []).map((l) => `<code>${esc(String(l).slice(0, 80))}</code>`).join(' ')}</div>`
              : ''}
            ${(r.varErrors || [])
              .map(
                (v) =>
                  `<div class="api-res-hrow"><span class="api-res-hkey" ${bad}>✕ {{${esc(v.key)}}}</span><span class="api-res-hval">${esc(v.error)}</span></div>`,
              )
              .join('')}
          </div>`;
      } else {
        resContent = renderBodyContent(r);
      }

      const showSearch = a.resSubTab === 'body' && !r.isBinary && a.resViewMode !== 'tree' && a.resViewMode !== 'preview';
      const matchBadge = a.resSearch.trim() ? `${a._resMatchPos || 0}/${a._resMatchCount || 0}` : '';

      responseHtml = `
        <div class="api-res-head">
          <div class="api-subtabs" role="tablist">
            <button type="button" class="api-subtab ${a.resSubTab === 'body' ? 'active' : ''}" data-res-tab="body" role="tab" aria-selected="${a.resSubTab === 'body'}">Body</button>
            <button type="button" class="api-subtab ${a.resSubTab === 'headers' ? 'active' : ''}" data-res-tab="headers" role="tab" aria-selected="${a.resSubTab === 'headers'}">Headers (${r.headers.length})</button>
            ${
              hasChecks
                ? `<button type="button" class="api-subtab ${a.resSubTab === 'tests' ? 'active' : ''}" data-res-tab="tests" role="tab" aria-selected="${a.resSubTab === 'tests'}">Tests${checkRows.length ? ` (${checksPassed}/${checkRows.length})` : ''}</button>`
                : ''
            }
          </div>
          <div class="api-res-meta">
            <span class="api-status-pill ${stCls}">${r.status} ${esc(r.statusText)}</span>
            ${checkRows.length ? `<button type="button" class="api-status-pill ${checksPassed === checkRows.length ? 'ok' : 'err'}" id="btnApiJumpTests" title="Open Tests tab">${checksPassed}/${checkRows.length} passed</button>` : ''}
            <span>${r.durationMs} ms</span>
            <span>${esc(formatBytes(r.sizeBytes))}</span>
            ${
              r.isJson && a.resSubTab === 'body'
                ? `<div class="api-seg-group">
                     <button type="button" id="btnApiPrettyToggle" class="api-seg-btn ${a.resViewMode !== 'tree' ? 'active' : ''}" title="Toggle Pretty / Raw">${a.resPretty && a.resViewMode !== 'raw' ? 'Raw' : 'Pretty'}</button>
                     <button type="button" id="btnApiTreeToggle" class="api-seg-btn ${a.resViewMode === 'tree' ? 'active' : ''}" title="Interactive JSON tree (+ Var / + Assert)">Tree</button>
                   </div>`
                : canPreview && a.resSubTab === 'body'
                  ? `<button type="button" id="btnApiPreviewToggle" class="action-chip ${a.resViewMode === 'preview' ? 'active' : ''}">${a.resViewMode === 'preview' ? 'Source' : 'Preview'}</button>`
                  : ''
            }
            ${
              showSearch
                ? `<div class="api-res-search-wrap">
                     <input id="apiResSearch" type="text" placeholder="Find…" value="${esc(a.resSearch)}" autocomplete="off" spellcheck="false" aria-label="Search response body" />
                     <span id="apiResMatchCount" class="api-res-match-count" ${matchBadge ? '' : 'hidden'}>${matchBadge}</span>
                     <button type="button" id="btnApiSearchPrev" class="icon-btn" title="Previous match" ${matchBadge ? '' : 'hidden'}>${API_ICONS.up}</button>
                     <button type="button" id="btnApiSearchNext" class="icon-btn" title="Next match" ${matchBadge ? '' : 'hidden'}>${API_ICONS.down}</button>
                   </div>`
                : ''
            }
            ${
              !r.isBinary && a.resSubTab === 'body'
                ? `<button type="button" id="btnApiCopyRes" class="action-chip">${API_ICONS.copy} Copy</button>`
                : ''
            }
          </div>
        </div>
        <div id="apiResBodyWrap" class="api-res-body scroller">${resContent}</div>
      `;
    }

    // Right Inspector Rail HTML
    const inspectorHtml = (() => {
      if (!apiState.inspectorOpen) return '';
      const iTab = apiState.inspectorTab === 'frame' && !isWs ? 'vars' : apiState.inspectorTab;
      let inspBody = '';
      if (iTab === 'code') {
        const snippet = generateCodeSnippet(apiState.codeLang, req, varsMap);
        inspBody = `
          <div class="api-insp-sec">
            <div class="api-seg-group api-code-langs" role="group" aria-label="Code language">
              ${['curl', 'fetch', 'axios', 'python', 'go']
                .map((lang) => `<button type="button" class="api-seg-btn ${apiState.codeLang === lang ? 'active' : ''}" data-code-lang="${lang}">${lang === 'curl' ? 'cURL' : lang === 'fetch' ? 'fetch' : lang === 'axios' ? 'Axios' : lang === 'python' ? 'Python' : 'Go'}</button>`)
                .join('')}
            </div>
          </div>
          <div class="api-insp-code-wrap scroller">
            <pre class="api-insp-code">${esc(snippet)}</pre>
          </div>
          <div class="api-insp-actions">
            <button type="button" class="btn-sm primary" id="btnApiCopySnippet">${API_ICONS.copy} Copy Snippet</button>
          </div>`;
      } else if (iTab === 'trace') {
        const resolvedUrl = String(req.url || '').replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (m, k) => varsMap.get(k)?.value ?? m);
        const inheritedHeaders = req.inherited?.headers || [];
        const effAuth = req.auth.type === 'inherit' ? `${req.effectiveAuth?.type || 'none'} (from ${req.inheritedFrom || 'collection'})` : req.auth.type;
        inspBody = `
          <div class="api-insp-sec">
            <div class="db-erd-insp-sec-title">Resolved URL</div>
            <code class="api-insp-mono">${esc(resolvedUrl || '(empty URL)')}</code>
          </div>
          ${
            a.response?.finalUrl && a.response.finalUrl !== resolvedUrl
              ? `<div class="api-insp-sec">
                   <div class="db-erd-insp-sec-title">Final URL (after redirects)</div>
                   <code class="api-insp-mono">${esc(a.response.finalUrl)}</code>
                 </div>`
              : ''
          }
          <div class="api-insp-sec">
            <div class="db-erd-insp-sec-title">Effective Auth</div>
            <div class="status-muted" style="font-size:12px">${esc(effAuth)}</div>
          </div>
          <div class="api-insp-sec">
            <div class="db-erd-insp-sec-title">Inherited Headers <span class="sk-count">${inheritedHeaders.length}</span></div>
            ${
              inheritedHeaders.length === 0
                ? '<div class="db-erd-insp-empty">None from parent collection or folder.</div>'
                : inheritedHeaders.map((h) => `<div class="api-env-var-row"><span class="api-env-key">${esc(h.key)}</span><span class="api-env-val">${esc(h.from)}</span></div>`).join('')
            }
          </div>`;
      } else if (iTab === 'frame' && isWs) {
        const selEv = wsState.events.find((ev) => ev._uid === wsState.expandedSeq) || wsState.events.at(-1) || null;
        if (!selEv) {
          inspBody = '<div class="api-insp-sec"><div class="db-erd-insp-empty">Select a WebSocket frame in the log to inspect its payload.</div></div>';
        } else {
          let formatted = String(selEv.data ?? '');
          if (selEv.isJson) {
            try {
              formatted = JSON.stringify(JSON.parse(formatted), null, 2);
            } catch {
              // keep raw
            }
          }
          inspBody = `
            <div class="api-insp-sec">
              <div class="db-erd-insp-sec-title">${selEv.dir === 'in' ? 'Received' : selEv.dir === 'out' ? 'Sent' : 'System'} · ${esc(formatWsTime(selEv.ts))}</div>
              ${selEv.bytes != null ? `<div class="status-muted" style="font-size:11.5px">${esc(formatBytes(selEv.bytes))}</div>` : ''}
            </div>
            <div class="api-insp-code-wrap scroller"><pre class="api-insp-code">${esc(formatted)}</pre></div>`;
        }
      } else {
        // vars tab
        const env = activeEnvironment();
        const usedRows = usedVars.map((key) => {
          const v = varsMap.get(key);
          return `
            <button type="button" class="api-insp-var-row${v ? '' : ' is-missing'}" data-insp-var="${esc(key)}">
              <span class="api-env-key">{{${esc(key)}}}</span>
              <span class="api-env-val sk-sensitive">${v ? esc(v.value) : 'not set'}</span>
              <span class="api-var-from">${v ? esc(v.from) : 'missing'}</span>
            </button>`;
        });
        inspBody = `
          <div class="api-insp-sec">
            <div class="db-erd-insp-sec-title">Used in Request <span class="sk-count">${usedVars.length}</span></div>
            ${usedRows.length ? usedRows.join('') : '<div class="db-erd-insp-empty">No {{VAR}} placeholders referenced in this request.</div>'}
          </div>
          <div class="api-insp-sec">
            <div class="db-erd-insp-sec-title">Active Env: ${esc(env ? env.name : 'None')}</div>
            <div class="api-insp-actions-inline">
              ${isEditableEnv(env) ? '<button type="button" class="btn-sm secondary" id="btnApiInspEnvEdit">Edit Env</button>' : ''}
              <button type="button" class="btn-sm secondary" id="btnApiInspGlobalEdit">Global (${apiState.globalEnv.varCount})</button>
            </div>
          </div>
          ${
            apiState.runtimeVars.length > 0
              ? `<div class="api-insp-sec">
                   <div class="db-erd-insp-sec-title" style="display:flex;align-items:center;justify-content:space-between">
                     <span>Captured <span class="sk-count">${apiState.runtimeVars.length}</span></span>
                     <button type="button" class="action-chip" id="btnApiInspRuntimeClear">Clear</button>
                   </div>
                   ${apiState.runtimeVars.map((v) => `<div class="api-env-var-row"><span class="api-env-key">{{${esc(v.key)}}}</span><span class="api-env-val sk-sensitive">${esc(v.value)}</span></div>`).join('')}
                 </div>`
              : ''
          }`;
      }

      return `
        <aside class="api-inspector" aria-label="Request Inspector">
          <div class="api-inspector-head">
            <div class="api-subtabs" role="tablist">
              <button type="button" class="api-subtab ${iTab === 'vars' ? 'active' : ''}" data-insp-tab="vars">Vars${missingVarsCount ? ` (${missingVarsCount}!)` : ''}</button>
              <button type="button" class="api-subtab ${iTab === 'code' ? 'active' : ''}" data-insp-tab="code">Code</button>
              <button type="button" class="api-subtab ${iTab === 'trace' ? 'active' : ''}" data-insp-tab="trace">Trace</button>
              ${isWs ? `<button type="button" class="api-subtab ${iTab === 'frame' ? 'active' : ''}" data-insp-tab="frame">Frame</button>` : ''}
            </div>
            <button type="button" class="icon-btn" id="btnApiInspectorClose" title="Close Inspector" aria-label="Close Inspector">${API_ICONS.close}</button>
          </div>
          <div class="api-inspector-body scroller">${inspBody}</div>
        </aside>
      `;
    })();

    const wsActive = wsState.status === 'open' || wsState.status === 'connecting';
    const splitPct = Math.round(apiState.splitRatio * 100);
    body.innerHTML = `
      <div class="api-workbench" ${isWs ? `data-ws-tab-key="${esc(tab.key)}"` : ''}>
        <div class="api-toolbar">
          <div class="api-breadcrumb">
            <span class="api-crumb-root">API</span>
            <span class="api-crumb-sep">/</span>
            <span class="api-crumb-group">${esc(breadcrumbGroup || 'Root')}</span>
            <span class="api-crumb-sep">/</span>
            <strong class="api-crumb-title">${esc(req.name)}</strong>
          </div>
          <div class="api-toolbar-spacer"></div>
          <select id="apiTabEnvSel" class="hosts-select api-toolbar-env" aria-label="Project environment" title="Project environment">${envOptionsHtml()}</select>
          <button type="button" id="btnApiLayoutToggle" class="icon-btn" title="Switch Request/Response Split (${apiState.splitLayout === 'horizontal' ? 'Horizontal' : 'Vertical'})" aria-label="Toggle Split Layout">${apiState.splitLayout === 'horizontal' ? API_ICONS.splitV : API_ICONS.splitH}</button>
          <button type="button" id="btnApiInspectorToggle" class="btn-sm ${apiState.inspectorOpen ? 'primary' : 'secondary'}" title="Toggle Right Inspector (Vars, Code, Trace)">${API_ICONS.code} Inspector${missingVarsCount ? ` · ${missingVarsCount}!` : ''}</button>
          <button type="button" id="btnApiSave" class="btn-sm secondary" title="Save request file">${a.dirty ? 'Save*' : 'Save'}</button>
          ${isWs ? '' : '<button type="button" id="btnApiCopyCurl" class="btn-sm secondary" title="Copy request as cURL">cURL</button>'}
        </div>

        <div class="api-url-bar">
          <div class="api-omnibar">
            <div class="api-method-wrap">
              <select id="apiMethodSel" class="hosts-select api-method-sel ${methodClass(req.method)}" aria-label="Request Protocol or Method">
                ${METHODS.map((m) => `<option class="${methodClass(m)}" value="${m}" ${m === req.method ? 'selected' : ''}>${m}</option>`).join('')}
              </select>
            </div>
            <div class="input-wrap api-url-input-wrap">
              <input id="apiUrlInput" type="text" placeholder="${isWs ? 'wss://echo.websocket.org  (or ws://localhost:8080/ws)' : 'https://api.example.com/v1/users  (or paste cURL)'}" value="${esc(req.url)}" autocomplete="off" spellcheck="false" aria-label="${isWs ? 'WebSocket URL' : 'Request URL or paste cURL'}" />
            </div>
            ${missingVarsCount ? `<button type="button" id="btnApiMissingVarsBadge" class="api-omnibar-warn" title="Unresolved {{VAR}} in request">${missingVarsCount} unset</button>` : ''}
          </div>
          ${
            isWs
              ? `<button type="button" id="btnApiConnect" class="btn-sm ${wsActive ? 'danger' : 'primary'}">${wsActive ? 'Disconnect' : 'Connect'}</button>`
              : `<button type="button" id="btnApiSend" class="btn-sm primary" ${a.sending ? 'disabled' : ''}>${a.sending ? 'Sending…' : 'Send'}</button>`
          }
        </div>
        ${saveStripHtml}
        <div id="apiEnvStrip" class="api-env-strip" hidden></div>

        <div class="api-main-grid${apiState.inspectorOpen ? ' is-inspector-open' : ''}">
          <div class="api-split is-${apiState.splitLayout}" style="--api-split-pct:${splitPct}%">
            <div class="api-req-section">
              <div class="api-subtabs" role="tablist">
                ${
                  isWs
                    ? `<button type="button" class="api-subtab ${a.reqSubTab === 'message' ? 'active' : ''}" data-req-tab="message" role="tab" aria-selected="${a.reqSubTab === 'message'}">Message</button>`
                    : ''
                }
                <button type="button" class="api-subtab ${a.reqSubTab === 'params' ? 'active' : ''}" data-req-tab="params" role="tab" aria-selected="${a.reqSubTab === 'params'}">Params${activeParams ? ` (${activeParams})` : ''}</button>
                <button type="button" class="api-subtab ${a.reqSubTab === 'auth' ? 'active' : ''}" data-req-tab="auth" role="tab" aria-selected="${a.reqSubTab === 'auth'}">Auth${hasAuth ? ' ·' : ''}</button>
                <button type="button" class="api-subtab ${a.reqSubTab === 'headers' ? 'active' : ''}" data-req-tab="headers" role="tab" aria-selected="${a.reqSubTab === 'headers'}">Headers${activeHeaders ? ` (${activeHeaders})` : ''}</button>
                ${
                  isWs
                    ? ''
                    : `<button type="button" class="api-subtab ${a.reqSubTab === 'body' ? 'active' : ''}" data-req-tab="body" role="tab" aria-selected="${a.reqSubTab === 'body'}">Body${hasBody ? ' ·' : ''}</button>`
                }
                ${
                  isWs
                    ? ''
                    : `<button type="button" class="api-subtab ${a.reqSubTab === 'vars' ? 'active' : ''}" data-req-tab="vars" role="tab" aria-selected="${a.reqSubTab === 'vars'}">Vars${activeVars ? ` (${activeVars})` : ''}</button>
                <button type="button" class="api-subtab ${a.reqSubTab === 'assert' ? 'active' : ''}" data-req-tab="assert" role="tab" aria-selected="${a.reqSubTab === 'assert'}">Assert${activeAsserts ? ` (${activeAsserts})` : ''}</button>`
                }
                <button type="button" class="api-subtab ${a.reqSubTab === 'docs' ? 'active' : ''}" data-req-tab="docs" role="tab" aria-selected="${a.reqSubTab === 'docs'}">Docs${hasDocs ? ' ·' : ''}</button>
              </div>
              <div class="api-req-pane scroller">${reqTabBodyHtml}</div>
            </div>

            <div class="api-split-sash" id="apiSplitSash" role="separator" aria-orientation="${apiState.splitLayout === 'horizontal' ? 'vertical' : 'horizontal'}" title="Drag to resize · Double-click to reset"></div>

            <div class="api-res-section">${responseHtml}</div>
          </div>
          ${inspectorHtml}
        </div>
      </div>
    `;

    envStripReq = req;
    paintEnvStrip();
    const workbench = body.querySelector('.api-workbench');
    workbench.addEventListener('input', paintEnvStrip);
    workbench.addEventListener('change', paintEnvStrip);

    // Wire Header Env selector, Layout & Inspector toggles
    const tabEnvSel = document.getElementById('apiTabEnvSel');
    if (tabEnvSel) {
      tabEnvSel.onchange = (e) => {
        setActiveEnv(e.target.value);
        rerenderSidebar();
        rerenderViewer();
      };
    }
    const layoutBtn = document.getElementById('btnApiLayoutToggle');
    if (layoutBtn) {
      layoutBtn.onclick = () => {
        apiState.splitLayout = apiState.splitLayout === 'horizontal' ? 'vertical' : 'horizontal';
        writePref('sidekick.apiSplitLayout', apiState.splitLayout);
        rerenderViewer();
      };
    }
    const inspToggle = document.getElementById('btnApiInspectorToggle');
    if (inspToggle) {
      inspToggle.onclick = () => {
        apiState.inspectorOpen = !apiState.inspectorOpen;
        writePref('sidekick.apiInspectorOpen', apiState.inspectorOpen ? '1' : '0');
        rerenderViewer();
      };
    }
    const inspClose = document.getElementById('btnApiInspectorClose');
    if (inspClose) {
      inspClose.onclick = () => {
        apiState.inspectorOpen = false;
        writePref('sidekick.apiInspectorOpen', '0');
        rerenderViewer();
      };
    }
    const missingBadge = document.getElementById('btnApiMissingVarsBadge');
    if (missingBadge) {
      missingBadge.onclick = () => {
        apiState.inspectorOpen = true;
        apiState.inspectorTab = 'vars';
        writePref('sidekick.apiInspectorOpen', '1');
        rerenderViewer();
      };
    }

    // Wire Draggable Split Sash
    const sashEl = document.getElementById('apiSplitSash');
    const splitEl = body.querySelector('.api-split');
    if (sashEl && splitEl) {
      sashEl.ondblclick = () => {
        apiState.splitRatio = 0.44;
        writePref('sidekick.apiSplitRatio', '0.44');
        splitEl.style.setProperty('--api-split-pct', '44%');
      };
      let dragMeta = null;
      wireSashDrag(sashEl, {
        start: () => {
          const isHoriz = getComputedStyle(splitEl).flexDirection === 'row';
          const rect = splitEl.getBoundingClientRect();
          const total = isHoriz ? rect.width : rect.height;
          dragMeta = total ? { isHoriz, rect, total } : null;
          if (dragMeta) sashEl.classList.add('is-dragging');
        },
        move: (ev) => {
          if (!dragMeta) return;
          const offset = dragMeta.isHoriz ? ev.clientX - dragMeta.rect.left : ev.clientY - dragMeta.rect.top;
          const next = Math.max(0.22, Math.min(0.78, offset / dragMeta.total));
          apiState.splitRatio = next;
          splitEl.style.setProperty('--api-split-pct', `${Math.round(next * 100)}%`);
        },
        end: () => {
          sashEl.classList.remove('is-dragging');
          dragMeta = null;
          writePref('sidekick.apiSplitRatio', apiState.splitRatio.toFixed(3));
        },
      });
    }

    // Wire Inspector controls
    body.querySelectorAll('[data-insp-tab]').forEach((btn) => {
      btn.onclick = () => {
        apiState.inspectorTab = btn.dataset.inspTab;
        rerenderViewer();
      };
    });
    body.querySelectorAll('[data-code-lang]').forEach((btn) => {
      btn.onclick = () => {
        apiState.codeLang = btn.dataset.codeLang;
        rerenderViewer();
      };
    });
    const copySnip = document.getElementById('btnApiCopySnippet');
    if (copySnip) {
      copySnip.onclick = async () => {
        const txt = generateCodeSnippet(apiState.codeLang, req, varsMap);
        await navigator.clipboard.writeText(txt).catch(() => {});
        showToast(`Copied ${apiState.codeLang} snippet`);
      };
    }
    body.querySelectorAll('[data-insp-var]').forEach((btn) => {
      btn.onclick = () => {
        const key = btn.dataset.inspVar;
        const found = varsMap.get(key);
        const env = activeEnvironment();
        if (found?.scope === 'dotenv') showToast(`${key} comes from .env.`);
        else if (found?.scope === 'runtime') showToast(`${key} was captured from a response.`);
        else if (found?.scope === 'request') {
          a.reqSubTab = 'vars';
          rerenderViewer();
        } else if (found) openEnvEditor(found.scope);
        else openEnvEditor(isEditableEnv(env) ? 'project' : 'global', key);
      };
    });
    const inspEnvEdit = document.getElementById('btnApiInspEnvEdit');
    if (inspEnvEdit) inspEnvEdit.onclick = () => openEnvEditor('project');
    const inspGlobalEdit = document.getElementById('btnApiInspGlobalEdit');
    if (inspGlobalEdit) inspGlobalEdit.onclick = () => openEnvEditor('global');
    const inspRtClear = document.getElementById('btnApiInspRuntimeClear');
    if (inspRtClear) {
      inspRtClear.onclick = async () => {
        try {
          await callTool('sidekick_api', { action: 'runtime_vars_clear', workspace: getWorkspace() });
          apiState.runtimeVars = [];
          showToast('Cleared captured variables');
        } catch (err) {
          showToast(err.message, 'error');
        }
        rerenderSidebar();
        rerenderViewer();
      };
    }

    // Wire Method & URL (with auto Paste cURL detection!)
    const methodSel = document.getElementById('apiMethodSel');
    if (methodSel) {
      methodSel.onchange = () => {
        const prev = req.method;
        req.method = methodSel.value;
        a.dirty = true;
        if (prev === 'WS' && req.method !== 'WS') {
          disposeApiTab(tab);
          if (a.reqSubTab === 'message') a.reqSubTab = 'params';
        } else if (prev !== 'WS' && req.method === 'WS') {
          a.reqSubTab = 'message';
          if (req.body.mode !== 'json' && req.body.mode !== 'text') req.body.mode = 'json';
        }
        rerenderViewer();
      };
    }

    const urlInput = document.getElementById('apiUrlInput');
    if (urlInput) {
      urlInput.oninput = () => {
        req.url = urlInput.value;
        a.dirty = true;
      };
      urlInput.onpaste = async (e) => {
        const pasted = e.clipboardData?.getData('text') || '';
        if (/^\s*curl\s+/i.test(pasted)) {
          e.preventDefault();
          try {
            const res = await callTool('sidekick_api', { action: 'parse_curl', rawText: pasted });
            if (res?.request) {
              if (req.method === 'WS') disposeApiTab(tab);
              const prevRel = req.relPath;
              Object.assign(a.request, cloneRequest(res.request), { relPath: prevRel });
              if (a.reqSubTab === 'message') a.reqSubTab = 'params';
              a.dirty = true;
              tab.name = a.request.name;
              showToast('Parsed pasted cURL command');
              rerenderViewer();
            }
          } catch (err) {
            showToast(`cURL parse failed: ${err.message}`);
          }
        }
      };
      urlInput.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey || !e.shiftKey) && e.key === 'Enter') {
          e.preventDefault();
          if (isWs) connectWs(tab);
          else sendRequest(tab);
        }
      };
    }

    const btnSend = document.getElementById('btnApiSend');
    if (btnSend) btnSend.onclick = () => sendRequest(tab);
    const btnConnect = document.getElementById('btnApiConnect');
    if (btnConnect) btnConnect.onclick = () => connectWs(tab);
    const btnWsSend = document.getElementById('btnApiWsSend');
    if (btnWsSend) btnWsSend.onclick = () => sendWsMessage(tab);
    document.getElementById('btnApiSave').onclick = () => {
      if (req.relPath) {
        saveTabRequest(tab);
      } else {
        a.savePromptOpen = !a.savePromptOpen;
        a.saveError = null;
        rerenderViewer();
        requestAnimationFrame(() => document.getElementById('apiSaveName')?.focus());
      }
    };
    const btnCopyCurl = document.getElementById('btnApiCopyCurl');
    if (btnCopyCurl) {
      btnCopyCurl.onclick = async () => {
        try {
          const res = await callTool('sidekick_api', { action: 'to_curl', request: req });
          if (res?.curl) {
            await navigator.clipboard.writeText(res.curl).catch(() => {});
            showToast('Copied cURL command');
          }
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
    }

    if (isWs) {
      bindWsLogInteractions(document.getElementById('apiWsLogBody'), tab);
      body.querySelectorAll('[data-ws-dir]').forEach((btn) => {
        btn.onclick = () => {
          wsState.filterDir = btn.dataset.wsDir;
          body.querySelectorAll('[data-ws-dir]').forEach((b) => {
            const act = b.dataset.wsDir === wsState.filterDir;
            b.classList.toggle('active', act);
            b.setAttribute('aria-selected', String(act));
          });
          patchWsUi(tab, { scrollBottom: false });
        };
      });
      const wsFilter = document.getElementById('apiWsFilter');
      if (wsFilter) {
        wsFilter.oninput = () => {
          wsState.filterText = wsFilter.value;
          patchWsUi(tab, { scrollBottom: false });
        };
      }
      const wsAuto = document.getElementById('btnApiWsAutoScroll');
      if (wsAuto) {
        wsAuto.onclick = () => {
          wsState.autoScroll = !wsState.autoScroll;
          wsAuto.classList.toggle('active', wsState.autoScroll);
          wsAuto.textContent = wsState.autoScroll ? 'Follow' : 'Paused';
        };
      }
      const wsClear = document.getElementById('btnApiWsClear');
      if (wsClear) {
        wsClear.onclick = () => {
          wsState.events = [];
          wsState.expandedSeq = null;
          wsState.error = null;
          patchWsUi(tab, { scrollBottom: false });
        };
      }
    }

    const saveForm = document.getElementById('apiSaveForm');
    if (saveForm) {
      document.getElementById('apiSaveCancel').onclick = () => {
        a.savePromptOpen = false;
        rerenderViewer();
      };
      saveForm.onsubmit = (e) => {
        e.preventDefault();
        const name = document.getElementById('apiSaveName')?.value.trim() || req.name;
        const folder = document.getElementById('apiSaveFolder')?.value.trim() || '';
        a.saveFolder = folder;
        saveTabRequest(tab, { name, folder });
      };
    }

    // Wire Request & Response sub-tabs
    body.querySelectorAll('[data-req-tab]').forEach((btn) => {
      btn.onclick = () => {
        a.reqSubTab = btn.dataset.reqTab;
        rerenderViewer();
      };
    });
    body.querySelectorAll('[data-res-tab]').forEach((btn) => {
      btn.onclick = () => {
        a.resSubTab = btn.dataset.resTab;
        rerenderViewer();
      };
    });
    const jumpTestsBtn = document.getElementById('btnApiJumpTests');
    if (jumpTestsBtn) {
      jumpTestsBtn.onclick = () => {
        a.resSubTab = 'tests';
        rerenderViewer();
      };
    }

    // Wire Auth controls + eye toggle
    const authEye = document.getElementById('btnApiToggleAuthSecret');
    if (authEye) {
      authEye.onclick = () => {
        a.showAuthSecret = !a.showAuthSecret;
        rerenderViewer();
      };
    }
    const authTypeSel = document.getElementById('apiAuthType');
    if (authTypeSel) {
      authTypeSel.onchange = () => {
        req.auth.type = authTypeSel.value;
        a.dirty = true;
        rerenderViewer();
      };
    }
    const authTok = document.getElementById('apiAuthToken');
    if (authTok) authTok.oninput = () => { req.auth.token = authTok.value; a.dirty = true; };
    const authUser = document.getElementById('apiAuthUser');
    if (authUser) authUser.oninput = () => { req.auth.username = authUser.value; a.dirty = true; };
    const authPass = document.getElementById('apiAuthPass');
    if (authPass) authPass.oninput = () => { req.auth.password = authPass.value; a.dirty = true; };
    const authApiKey = document.getElementById('apiAuthApiKey');
    if (authApiKey) authApiKey.oninput = () => { req.auth.key = authApiKey.value; a.dirty = true; };
    const authApiVal = document.getElementById('apiAuthApiVal');
    if (authApiVal) authApiVal.oninput = () => { req.auth.value = authApiVal.value; a.dirty = true; };
    const authApiIn = document.getElementById('apiAuthApiIn');
    if (authApiIn) authApiIn.onchange = () => { req.auth.in = authApiIn.value; a.dirty = true; };

    // Wire Body controls (live gutter + JSON lint without losing textarea focus)
    const bodyModeSel = document.getElementById('apiBodyMode');
    if (bodyModeSel) {
      bodyModeSel.onchange = () => {
        req.body.mode = bodyModeSel.value;
        a.dirty = true;
        rerenderViewer();
      };
    }
    const bodyRaw = document.getElementById('apiBodyRaw');
    const bodyGutter = document.getElementById('apiBodyGutter');
    if (bodyRaw) {
      bodyRaw.onscroll = () => {
        if (bodyGutter) bodyGutter.scrollTop = bodyRaw.scrollTop;
      };
      bodyRaw.oninput = () => {
        req.body.raw = bodyRaw.value;
        a.dirty = true;
        if (bodyGutter) {
          const lineCount = bodyRaw.value.split(/\r?\n/).length;
          let gHtml = '';
          for (let i = 1; i <= lineCount; i++) gHtml += `<span>${i}</span>`;
          bodyGutter.innerHTML = gHtml;
        }
        const lintEl = document.getElementById('apiBodyJsonStatus');
        if (lintEl) {
          const check = validateJsonBody(bodyRaw.value);
          lintEl.className = `api-json-lint ${check.valid ? 'ok' : 'err'}`;
          lintEl.title = check.message;
          lintEl.textContent = check.empty ? 'Empty' : check.valid ? (check.templated ? 'Valid JSON · {{var}}' : 'Valid JSON') : 'Invalid JSON';
        }
      };
      bodyRaw.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          if (isWs) sendWsMessage(tab);
          else sendRequest(tab);
        }
      };
    }
    const fmtBtn = document.getElementById('btnApiFormatJson');
    if (fmtBtn) {
      fmtBtn.onclick = () => {
        try {
          req.body.raw = JSON.stringify(JSON.parse(req.body.raw), null, 2);
          a.dirty = true;
          rerenderViewer();
        } catch (err) {
          showToast(`Invalid JSON: ${err.message}`);
        }
      };
    }
    const minBtn = document.getElementById('btnApiMinifyJson');
    if (minBtn) {
      minBtn.onclick = () => {
        try {
          req.body.raw = JSON.stringify(JSON.parse(req.body.raw));
          a.dirty = true;
          rerenderViewer();
        } catch (err) {
          showToast(`Invalid JSON: ${err.message}`);
        }
      };
    }

    // Wire Docs mode + editor
    body.querySelectorAll('[data-docs-mode]').forEach((btn) => {
      btn.onclick = () => {
        a.docsMode = btn.dataset.docsMode;
        rerenderViewer();
      };
    });
    const docsRaw = document.getElementById('apiDocsRaw');
    if (docsRaw) {
      docsRaw.oninput = () => {
        req.docs = docsRaw.value;
        a.dirty = true;
      };
    }

    // Wire Assert preset chips
    body.querySelectorAll('[data-assert-preset]').forEach((btn) => {
      btn.onclick = () => {
        const p = btn.dataset.assertPreset;
        if (p === 'status200') req.assertions.push({ key: 'res.status', value: 'eq 200', enabled: true });
        else if (p === 'fast') req.assertions.push({ key: 'res.responseTime', value: 'lt 500', enabled: true });
        else if (p === 'json') req.assertions.push({ key: "res.headers['content-type']", value: 'contains application/json', enabled: true });
        a.dirty = true;
        rerenderViewer();
      };
    });

    // Wire KV tables (Params / Headers / Form / Vars / Assertions)
    const getListForKind = (kind) =>
      kind === 'params' || kind === 'path_params'
        ? req.params
        : kind === 'headers'
          ? req.headers
          : kind === 'vars_pre'
            ? req.vars.pre
            : kind === 'vars_post'
              ? req.vars.post
              : kind === 'assertions'
                ? req.assertions
                : req.body.form;

    body.querySelectorAll('[data-kv-add]').forEach((btn) => {
      btn.onclick = () => {
        const k = btn.dataset.kvAdd;
        const item = k === 'path_params' ? { key: '', value: '', enabled: true, in: 'path' } : { key: '', value: '', enabled: true };
        getListForKind(k).push(item);
        a.dirty = true;
        rerenderViewer();
      };
    });
    body.querySelectorAll('.api-kv-row').forEach((row) => {
      const kind = row.dataset.kvKind;
      const idx = Number(row.dataset.kvIdx);
      const list = getListForKind(kind);
      const chk = row.querySelector('[data-kv-enabled]');
      const ftype = row.querySelector('[data-kv-ftype]');
      const fpick = row.querySelector('[data-kv-file]');
      const fbtn = row.querySelector('[data-kv-pick]');
      if (fbtn && fpick) fbtn.onclick = () => fpick.click();
      const kInp = row.querySelector('[data-kv-key]');
      const vInp = row.querySelector('[data-kv-val]');
      const del = row.querySelector('[data-kv-del]');
      if (chk) {
        chk.onchange = () => {
          list[idx].enabled = chk.checked;
          a.dirty = true;
        };
      }
      if (ftype) {
        ftype.onchange = () => {
          list[idx].type = ftype.value === 'file' ? 'file' : 'text';
          delete list[idx].fileBase64;
          delete list[idx].fileName;
          a.dirty = true;
          rerenderViewer();
        };
      }
      if (fpick) {
        fpick.onchange = async () => {
          const f = fpick.files?.[0];
          if (!f) return;
          const inlineLimit = resolveApiLimits(getSettings?.()).inlineUploadBytes;
          if (f.size > inlineLimit) {
            const limitMb = Number((inlineLimit / (1024 * 1024)).toFixed(1));
            showToast(
              `File exceeds the ${limitMb} MB inline upload limit — enter a workspace-relative path instead, or raise the limit in Settings → API Client.`,
              'error',
            );
            return;
          }
          const buf = new Uint8Array(await f.arrayBuffer());
          list[idx].type = 'file';
          list[idx].fileName = f.name;
          list[idx].mimeType = f.type || 'application/octet-stream';
          list[idx].fileBase64 = bytesToBase64(buf);
          list[idx].value = f.name;
          a.dirty = true;
          rerenderViewer();
        };
      }
      if (kInp) {
        kInp.oninput = () => {
          list[idx].key = kInp.value;
          if (kind === 'headers' && vInp) {
            vInp.classList.toggle('sk-sensitive', isSensitiveHeaderKey(kInp.value));
          }
          a.dirty = true;
        };
      }
      if (vInp) {
        vInp.oninput = () => {
          list[idx].value = vInp.value;
          a.dirty = true;
        };
      }
      if (del) {
        del.onclick = () => {
          list.splice(idx, 1);
          a.dirty = true;
          rerenderViewer();
        };
      }
    });

    // Wire Response actions (Pretty/Raw, Tree, Preview, Search, JSON Tree click-to-Capture/Assert)
    const prettyBtn = document.getElementById('btnApiPrettyToggle');
    if (prettyBtn) {
      prettyBtn.onclick = () => {
        if (a.resViewMode === 'tree' || a.resViewMode === 'preview') {
          a.resViewMode = a.resPretty ? 'pretty' : 'raw';
        } else {
          a.resPretty = !a.resPretty;
          a.resViewMode = a.resPretty ? 'pretty' : 'raw';
        }
        rerenderViewer();
      };
    }
    const treeBtn = document.getElementById('btnApiTreeToggle');
    if (treeBtn) {
      treeBtn.onclick = () => {
        a.resViewMode = a.resViewMode === 'tree' ? (a.resPretty ? 'pretty' : 'raw') : 'tree';
        rerenderViewer();
      };
    }
    const prevBtn = document.getElementById('btnApiPreviewToggle');
    if (prevBtn) {
      prevBtn.onclick = () => {
        a.resViewMode = a.resViewMode === 'preview' ? 'pretty' : 'preview';
        rerenderViewer();
      };
    }

    const resBodyWrap = document.getElementById('apiResBodyWrap');
    const bindJsonTreeActions = () => {
      if (!resBodyWrap) return;
      resBodyWrap.onclick = async (e) => {
        const tog = e.target.closest('[data-jtree-toggle]');
        if (tog) {
          const p = tog.dataset.jtreeToggle;
          if (a.collapsedJsonPaths.has(p)) a.collapsedJsonPaths.delete(p);
          else a.collapsedJsonPaths.add(p);
          if (a.response) resBodyWrap.innerHTML = renderBodyContent(a.response);
          return;
        }
        const cap = e.target.closest('[data-json-capture]');
        if (cap) {
          const path = cap.dataset.jsonCapture;
          const baseKey = cap.dataset.jsonKey || 'captured_var';
          let key = baseKey;
          let n = 2;
          while (req.vars.post.some((v) => v.key === key)) key = `${baseKey}_${n++}`;
          req.vars.post.push({ key, value: path, enabled: true });
          a.dirty = true;
          showToast(`Added post-var {{${key}}} ← ${path}`);
          rerenderViewer();
          return;
        }
        const asrt = e.target.closest('[data-json-assert]');
        if (asrt) {
          const path = asrt.dataset.jsonAssert;
          const val = asrt.dataset.jsonVal;
          req.assertions.push({ key: path, value: val, enabled: true });
          a.dirty = true;
          showToast(`Added assertion: ${path} ${val}`);
          rerenderViewer();
          return;
        }
        const cp = e.target.closest('[data-json-copy]');
        if (cp) {
          await navigator.clipboard.writeText(cp.dataset.jsonCopy).catch(() => {});
          showToast(`Copied ${cp.dataset.jsonCopy}`);
        }
      };
    };
    if (a.resViewMode === 'tree') bindJsonTreeActions();

    const scrollToActiveMatch = () => {
      const activeLine = resBodyWrap?.querySelector('.api-code-line.is-active-match');
      if (activeLine?.scrollIntoView) activeLine.scrollIntoView({ block: 'center' });
    };
    const updateSearchControls = () => {
      const hasQ = Boolean(a.resSearch.trim());
      const cntEl = document.getElementById('apiResMatchCount');
      const prevBtnEl = document.getElementById('btnApiSearchPrev');
      const nextBtnEl = document.getElementById('btnApiSearchNext');
      if (cntEl) {
        cntEl.textContent = hasQ ? `${a._resMatchPos || 0}/${a._resMatchCount || 0}` : '';
        cntEl.hidden = !hasQ;
      }
      if (prevBtnEl) prevBtnEl.hidden = !hasQ;
      if (nextBtnEl) nextBtnEl.hidden = !hasQ;
    };
    const resSearchInp = document.getElementById('apiResSearch');
    if (resSearchInp && a.response) {
      resSearchInp.oninput = () => {
        a.resSearch = resSearchInp.value;
        a.resMatchIdx = 0;
        if (resBodyWrap) resBodyWrap.innerHTML = renderBodyContent(a.response);
        updateSearchControls();
        scrollToActiveMatch();
      };
    }
    const prevMatch = document.getElementById('btnApiSearchPrev');
    if (prevMatch && a.response) {
      prevMatch.onclick = () => {
        a.resMatchIdx--;
        if (resBodyWrap) resBodyWrap.innerHTML = renderBodyContent(a.response);
        updateSearchControls();
        scrollToActiveMatch();
      };
    }
    const nextMatch = document.getElementById('btnApiSearchNext');
    if (nextMatch && a.response) {
      nextMatch.onclick = () => {
        a.resMatchIdx++;
        if (resBodyWrap) resBodyWrap.innerHTML = renderBodyContent(a.response);
        updateSearchControls();
        scrollToActiveMatch();
      };
    }

    const copyResBtn = document.getElementById('btnApiCopyRes');
    if (copyResBtn && a.response) {
      copyResBtn.onclick = async () => {
        const txt = formatResponseBody(a.response, a.resPretty);
        await navigator.clipboard.writeText(txt).catch(() => {});
        showToast('Copied response body');
      };
    }
  }

  async function hydrateApiTab(tab) {
    if (!tab?.relPath) throw new Error('API request path missing');
    const ws = tab.workspace || getWorkspace();
    if (!ws) throw new Error('Workspace unavailable');
    const res = await callTool('sidekick_api', {
      action: 'get',
      workspace: ws,
      relPath: tab.relPath,
    });
    if (!res?.request) {
      throw new Error(`Saved request not found: ${tab.relPath}`);
    }
    tab.api = createTabApiState(res.request);
    tab.name = res.request.name || tab.name;
    tab.stale = false;
  }

  return {
    loadCollections,
    hydrateApiTab,
    openNewRequestTab,
    openNewWsTab,
    disposeApiTab,
    getSidebarHeaderActionsHtml,
    bindSidebarHeaderActions,
    renderApiSidebarBody,
    renderApiTabBody,
    hasInlinePanel: () => Boolean(apiState.importOpen || apiState.envEditor),
    closeInlinePanel: () => {
      apiState.importOpen = false;
      apiState.importError = null;
      apiState.envEditor = null;
      rerenderSidebar();
    },
    onWorkspaceChanged: () => {
      apiState.loaded = false;
      apiState.requests = [];
      apiState.environments = [];
      apiState.activeEnvId = '';
    },
  };
}
