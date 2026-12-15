import { esc, highlightLine } from '../highlight.mjs';
import { clampDocxZoom, mountDocxViewer } from './docx_host.mjs';
import { mountMicrosoftViewer } from './office_viewer.mjs';
import { clampPdfZoom, mountNativePdf, mountPdfViewer, readPdfMode } from './pdf_host.mjs';
import { mountXlsxViewer } from './xlsx_host.mjs';

const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);
const MERMAID_EXTS = new Set(['.mmd', '.mermaid']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.avif', '.bmp']);
const CSV_EXTS = new Set(['.csv', '.tsv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.aac', '.flac']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v']);

// Microsoft Office files: no inline renderer, they open in Microsoft's own apps (Word / Excel / PowerPoint).
const OFFICE_APP_BY_EXT = {
  '.doc': 'Word',
  '.docx': 'Word',
  '.docm': 'Word',
  '.dot': 'Word',
  '.dotx': 'Word',
  '.xls': 'Excel',
  '.xlsx': 'Excel',
  '.xlsm': 'Excel',
  '.xlsb': 'Excel',
  '.xlt': 'Excel',
  '.xltx': 'Excel',
  '.ppt': 'PowerPoint',
  '.pptx': 'PowerPoint',
  '.pptm': 'PowerPoint',
  '.pps': 'PowerPoint',
  '.ppsx': 'PowerPoint',
  '.pot': 'PowerPoint',
  '.potx': 'PowerPoint',
};
const OFFICE_KIND_LABEL = { Word: 'Word document', Excel: 'Excel workbook', PowerPoint: 'PowerPoint presentation' };

/** Microsoft app name ('Word' | 'Excel' | 'PowerPoint') for an Office file path, or null. */
export function getOfficeApp(relPath) {
  return OFFICE_APP_BY_EXT[extOf(relPath)] || null;
}

/** Preview kinds that render a standalone surface (no source/preview toggle, no split view). */
export function isMediaOnlyPreviewKind(kind) {
  return kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'pdf' || kind === 'office';
}

function extOf(pathStr) {
  const s = String(pathStr || '').toLowerCase();
  const dot = s.lastIndexOf('.');
  return dot === -1 ? '' : s.slice(dot);
}

export function getPreviewKind(relPath, data = null) {
  const ext = extOf(relPath);
  if (IMAGE_EXTS.has(ext) || data?.language === 'image' || data?.imageDataUrl) return 'image';
  if (AUDIO_EXTS.has(ext) || data?.language === 'audio') return 'audio';
  if (VIDEO_EXTS.has(ext) || data?.language === 'video') return 'video';
  if (ext === '.pdf' || data?.language === 'pdf') return 'pdf';
  if (OFFICE_APP_BY_EXT[ext]) return 'office';
  if (ext === '.svg') return 'svg';
  if (MERMAID_EXTS.has(ext)) return 'mermaid';
  if (CSV_EXTS.has(ext)) return 'csv';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  return null;
}

export function shouldDefaultToPreview(kind) {
  return (
    kind === 'image' ||
    kind === 'audio' ||
    kind === 'video' ||
    kind === 'pdf' ||
    kind === 'office' ||
    kind === 'svg' ||
    kind === 'mermaid' ||
    kind === 'csv'
  );
}

export function parseDelimitedTable(text, relPath = '', maxRows = 500) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const ext = extOf(relPath);
  const firstLine = raw.split(/\r?\n/, 1)[0] || '';
  const delim =
    ext === '.tsv'
      ? '\t'
      : !firstLine.includes(',') && firstLine.includes(';')
        ? ';'
        : ',';

  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && raw[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      if (rows.length > maxRows + 1) break;
    } else {
      cell += ch;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  const truncated = rows.length > maxRows + 1;
  const limited = truncated ? rows.slice(0, maxRows + 1) : rows;
  const headers = limited[0] || [];
  const bodyRows = limited.slice(1);
  const colCount = Math.max(headers.length, ...bodyRows.map((r) => r.length), 0);
  return { delim, headers, rows: bodyRows, colCount, truncated };
}

// ---- SVG Sanitizer (defense in depth; previews are rendered via <img>, which never runs SVG scripts) ----

function decodeAttrEntities(v) {
  return String(v)
    .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&colon;/gi, ':')
    .replace(/&tab;|&newline;/gi, '')
    .replace(/[\s\u0000-\u001f]+/g, '');
}

export function sanitizeSvg(svgRaw) {
  let s = String(svgRaw || '').trim();
  if (!s) return '';
  // Drop dangerous elements, including unclosed ones (everything after an unclosed tag is removed)
  for (const tag of ['script', 'foreignObject', 'iframe', 'object', 'embed']) {
    s = s.replace(new RegExp(`<${tag}\\b[\\s\\S]*?(?:<\\/${tag}\\s*>|$)`, 'gi'), '');
  }
  // Event handlers: attribute may follow whitespace, a slash, or a quote
  s = s.replace(/([\s/"'])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '$1');
  // URL-bearing attributes (also SMIL to/from/values) whose decoded value is a script/HTML URL
  s = s.replace(
    /([\s/"'])((?:xlink:)?href|src|to|from|values|by)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi,
    (m, pre, _name, rawVal) => {
      const val = decodeAttrEntities(rawVal.replace(/^["']|["']$/g, '')).toLowerCase();
      return /(?:javascript|vbscript|data:text\/html|data:application)/.test(val) ? pre : m;
    },
  );
  return s;
}

/** Renders SVG markup as an image URL so the browser treats it as an inert picture. */
export function svgToImageUrl(svgRaw) {
  const clean = sanitizeSvg(svgRaw);
  if (!clean) return '';
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(clean)}`;
}

// ---- Offline Mermaid SVG Renderer (flowchart/graph, sequenceDiagram, erDiagram) ----
// shortcut: renders flowchart/graph, sequenceDiagram, and erDiagram natively offline without bundling multi-MB mermaid.js; swap in mermaid if gantt/class/state diagrams are needed

function parseNodeToken(raw) {
  const t = String(raw || '').trim();
  const patterns = [
    { re: /^([A-Za-z0-9_.-]+)\s*\(\(\s*([\s\S]*?)\s*\)\)$/, shape: 'circle' },
    { re: /^([A-Za-z0-9_.-]+)\s*\{\s*([\s\S]*?)\s*\}$/, shape: 'diamond' },
    { re: /^([A-Za-z0-9_.-]+)\s*\(\s*([\s\S]*?)\s*\)$/, shape: 'round' },
    { re: /^([A-Za-z0-9_.-]+)\s*\[\s*([\s\S]*?)\s*\]$/, shape: 'rect' },
  ];
  for (const p of patterns) {
    const m = t.match(p.re);
    if (m) {
      const label = m[2].replace(/^["']|["']$/g, '').trim() || m[1];
      return { id: m[1], label, shape: p.shape };
    }
  }
  const bare = t.match(/^([A-Za-z0-9_.-]+)$/);
  if (bare) return { id: bare[1], label: bare[1], shape: 'rect' };
  return null;
}

function renderFlowchartSvg(lines, direction) {
  const isHorizontal = direction === 'LR' || direction === 'RL';
  const nodes = new Map();
  const edges = [];

  const ensureNode = (tok) => {
    const parsed = parseNodeToken(tok);
    if (!parsed) return null;
    const existing = nodes.get(parsed.id);
    if (!existing) {
      nodes.set(parsed.id, parsed);
    } else if (parsed.label !== parsed.id || parsed.shape !== 'rect') {
      existing.label = parsed.label;
      existing.shape = parsed.shape;
    }
    return parsed.id;
  };

  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, '').trim();
    if (!line || /^(?:subgraph|end|classDef|class|style|linkStyle)\b/i.test(line)) continue;

    // Edge forms: A --> B, A -->|label| B, A -.-> B, A ==> B, A --- B
    const edgeMatch = line.match(
      /^(.+?)\s*(-->|-\.->|==>|---)\s*(?:\|([^|]+)\|\s*)?(.+)$/,
    );
    if (edgeMatch) {
      const fromId = ensureNode(edgeMatch[1]);
      const toId = ensureNode(edgeMatch[4]);
      if (fromId && toId) {
        edges.push({
          from: fromId,
          to: toId,
          style: edgeMatch[2],
          label: (edgeMatch[3] || '').trim(),
        });
      }
      continue;
    }
    ensureNode(line);
  }

  if (nodes.size === 0) return null;

  // Assign topological levels via BFS
  const inDegree = new Map();
  const adj = new Map();
  for (const id of nodes.keys()) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const e of edges) {
    adj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) || 0) + 1);
  }

  const level = new Map();
  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      level.set(id, 0);
      queue.push(id);
    }
  }
  if (queue.length === 0) {
    const first = nodes.keys().next().value;
    level.set(first, 0);
    queue.push(first);
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    const curLvl = level.get(cur) || 0;
    for (const nxt of adj.get(cur) || []) {
      if (!level.has(nxt) || level.get(nxt) < curLvl + 1) {
        if ((level.get(nxt) || 0) < nodes.size) {
          level.set(nxt, curLvl + 1);
          queue.push(nxt);
        }
      }
    }
  }
  for (const id of nodes.keys()) {
    if (!level.has(id)) level.set(id, 0);
  }

  const layers = new Map();
  for (const [id, lvl] of level.entries()) {
    if (!layers.has(lvl)) layers.set(lvl, []);
    layers.get(lvl).push(nodes.get(id));
  }
  const sortedLevels = [...layers.keys()].sort((a, b) => a - b);
  if (direction === 'RL' || direction === 'BT') sortedLevels.reverse();

  const nodeW = 152;
  const nodeH = 42;
  const gapX = isHorizontal ? 76 : 40;
  const gapY = isHorizontal ? 32 : 62;
  const pad = 24;

  const pos = new Map();
  let maxW = 0;
  let maxH = 0;
  sortedLevels.forEach((lvl, li) => {
    const list = layers.get(lvl);
    list.forEach((n, idx) => {
      const x = isHorizontal ? pad + li * (nodeW + gapX) : pad + idx * (nodeW + gapX);
      const y = isHorizontal ? pad + idx * (nodeH + gapY) : pad + li * (nodeH + gapY);
      pos.set(n.id, { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2 });
      maxW = Math.max(maxW, x + nodeW + pad);
      maxH = Math.max(maxH, y + nodeH + pad);
    });
  });

  const edgeSvg = edges
    .map((e) => {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      if (!a || !b) return '';
      const x1 = isHorizontal ? a.x + nodeW : a.cx;
      const y1 = isHorizontal ? a.cy : a.y + nodeH;
      const x2 = isHorizontal ? b.x : b.cx;
      const y2 = isHorizontal ? b.cy : b.y;
      const midX = (x1 + x2) / 2;
      const midY = (y1 + y2) / 2;
      const dash = e.style === '-.->' ? ' stroke-dasharray="5 4"' : '';
      const sw = e.style === '==>' ? '2.4' : '1.5';
      const marker = e.style === '---' ? '' : ' marker-end="url(#sk-mmd-arrow)"';
      const pathD = isHorizontal
        ? `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
      const labelEl = e.label
        ? `<g><rect x="${midX - Math.min(72, e.label.length * 4 + 8)}" y="${midY - 10}" width="${Math.min(144, e.label.length * 8 + 16)}" height="20" rx="4" fill="var(--sk-sidebar-bg)" stroke="var(--sk-border-strong)" /><text x="${midX}" y="${midY + 4}" text-anchor="middle" font-size="11" fill="var(--sk-text-muted)">${esc(e.label)}</text></g>`
        : '';
      return `<path d="${pathD}" fill="none" stroke="var(--sk-text-muted)" stroke-width="${sw}"${dash}${marker} />${labelEl}`;
    })
    .join('');

  const nodeSvg = [...nodes.values()]
    .map((n) => {
      const p = pos.get(n.id);
      const label = n.label.length > 22 ? `${n.label.slice(0, 21)}…` : n.label;
      let shapeEl;
      if (n.shape === 'diamond') {
        shapeEl = `<polygon points="${p.cx},${p.y - 4} ${p.x + nodeW},${p.cy} ${p.cx},${p.y + nodeH + 4} ${p.x},${p.cy}" fill="var(--sk-sidebar-bg)" stroke="var(--sk-focus)" stroke-width="1.5" />`;
      } else if (n.shape === 'circle') {
        shapeEl = `<rect x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="21" fill="var(--sk-sidebar-bg)" stroke="var(--sk-focus)" stroke-width="1.5" />`;
      } else {
        const rx = n.shape === 'round' ? 10 : 4;
        shapeEl = `<rect x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="${rx}" fill="var(--sk-sidebar-bg)" stroke="var(--sk-border-strong)" stroke-width="1.5" />`;
      }
      return `<g>${shapeEl}<text x="${p.cx}" y="${p.cy + 4}" text-anchor="middle" font-size="12" fill="var(--sk-text-bright)">${esc(label)}</text></g>`;
    })
    .join('');

  return `<svg class="mmd-svg" viewBox="0 0 ${maxW} ${maxH}" width="${maxW}" height="${maxH}" role="img" aria-label="Mermaid flowchart diagram">
    <defs><marker id="sk-mmd-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="var(--sk-text-muted)" /></marker></defs>
    ${edgeSvg}${nodeSvg}
  </svg>`;
}

function renderSequenceSvg(lines) {
  const participants = [];
  const labelMap = new Map();
  const messages = [];

  const ensureP = (id, label = null) => {
    if (!labelMap.has(id)) {
      participants.push(id);
      labelMap.set(id, label || id);
    } else if (label) {
      labelMap.set(id, label);
    }
  };

  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, '').trim();
    if (!line) continue;
    const pMatch = line.match(/^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i);
    if (pMatch) {
      ensureP(pMatch[1], (pMatch[2] || pMatch[1]).trim());
      continue;
    }
    const mMatch = line.match(/^([A-Za-z0-9_.-]+)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (mMatch) {
      ensureP(mMatch[1]);
      ensureP(mMatch[3]);
      messages.push({ from: mMatch[1], arrow: mMatch[2], to: mMatch[3], text: mMatch[4].trim() });
    }
  }

  if (participants.length === 0) return null;

  const colW = 160;
  const pad = 24;
  const boxH = 34;
  const rowH = 44;
  const width = pad * 2 + participants.length * colW;
  const height = pad * 2 + boxH + Math.max(1, messages.length) * rowH + 24;

  const xOf = (id) => pad + participants.indexOf(id) * colW + colW / 2;

  const actorsSvg = participants
    .map((id) => {
      const cx = xOf(id);
      const lbl = labelMap.get(id) || id;
      return `
        <line x1="${cx}" y1="${pad + boxH}" x2="${cx}" y2="${height - pad}" stroke="var(--sk-border-strong)" stroke-dasharray="4 4" />
        <rect x="${cx - 60}" y="${pad}" width="120" height="${boxH}" rx="4" fill="var(--sk-sidebar-bg)" stroke="var(--sk-border-strong)" stroke-width="1.5" />
        <text x="${cx}" y="${pad + 21}" text-anchor="middle" font-size="12" fill="var(--sk-text-bright)">${esc(lbl)}</text>
      `;
    })
    .join('');

  const msgsSvg = messages
    .map((m, i) => {
      const y = pad + boxH + 28 + i * rowH;
      const x1 = xOf(m.from);
      const x2 = xOf(m.to);
      const dashed = m.arrow.startsWith('--') ? ' stroke-dasharray="5 3"' : '';
      const midX = (x1 + x2) / 2;
      if (x1 === x2) {
        return `<path d="M ${x1} ${y} h 36 v 18 h -36" fill="none" stroke="var(--sk-focus)" stroke-width="1.5"${dashed} marker-end="url(#sk-seq-arrow)" /><text x="${x1 + 42}" y="${y + 12}" font-size="11" fill="var(--sk-text)">${esc(m.text)}</text>`;
      }
      return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="var(--sk-focus)" stroke-width="1.5"${dashed} marker-end="url(#sk-seq-arrow)" /><text x="${midX}" y="${y - 6}" text-anchor="middle" font-size="11" fill="var(--sk-text)">${esc(m.text)}</text>`;
    })
    .join('');

  return `<svg class="mmd-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Mermaid sequence diagram">
    <defs><marker id="sk-seq-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="var(--sk-focus)" /></marker></defs>
    ${actorsSvg}${msgsSvg}
  </svg>`;
}

function renderErDiagramSvg(lines) {
  const entities = new Map();
  const rels = [];
  let curEntity = null;

  const ensureEntity = (name) => {
    const clean = String(name || '').trim().replace(/^["']|["']$/g, '');
    if (!clean) return null;
    if (!entities.has(clean)) entities.set(clean, { name: clean, attrs: [] });
    return entities.get(clean);
  };

  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, '').trim();
    if (!line) continue;
    if (curEntity) {
      if (line === '}') {
        curEntity = null;
        continue;
      }
      const attrMatch = line.match(/^([^\s]+)\s+([^\s]+)(?:\s+(PK|FK|UK)(?:,\s*(?:PK|FK|UK))*)?(?:\s+"([^"]*)")?/i);
      if (attrMatch) {
        curEntity.attrs.push({
          type: attrMatch[1],
          name: attrMatch[2],
          key: attrMatch[3] ? attrMatch[3].toUpperCase() : '',
          comment: attrMatch[4] || '',
        });
      }
      continue;
    }

    const openMatch = line.match(/^([A-Za-z0-9_.-]+)(?:\s*\["[^"]*"\])?\s*\{$/);
    if (openMatch) {
      curEntity = ensureEntity(openMatch[1]);
      continue;
    }

    const relMatch = line.match(
      /^([A-Za-z0-9_.-]+)\s+([|o}{]{1,2})(--|\.\.)([|o}{]{1,2})\s+([A-Za-z0-9_.-]+)\s*:\s*(?:"([^"]*)"|(.*))$/i,
    );
    if (relMatch) {
      ensureEntity(relMatch[1]);
      ensureEntity(relMatch[5]);
      rels.push({
        from: relMatch[1],
        leftCard: relMatch[2],
        dashed: relMatch[3] === '..',
        rightCard: relMatch[4],
        to: relMatch[5],
        label: (relMatch[6] ?? relMatch[7] ?? '').trim(),
      });
    }
  }

  if (entities.size === 0) return null;

  // Build unique adjacency + directed parent->child links for layered Sugiyama-style placement
  const adj = new Map();
  const childrenOf = new Map();
  const parentsOf = new Map();
  for (const name of entities.keys()) {
    adj.set(name, new Set());
    childrenOf.set(name, new Set());
    parentsOf.set(name, new Set());
  }
  for (const r of rels) {
    if (r.from !== r.to && adj.has(r.from) && adj.has(r.to)) {
      adj.get(r.from).add(r.to);
      adj.get(r.to).add(r.from);
      childrenOf.get(r.from).add(r.to);
      parentsOf.get(r.to).add(r.from);
    }
  }

  const connectedNames = [...entities.keys()].filter((n) => adj.get(n).size > 0);
  const isolatedNames = [...entities.keys()].filter((n) => adj.get(n).size === 0);

  // Assign topological ranks within connected components (roots = parents with 0 incoming or highest out-degree)
  const rankOf = new Map();
  const rankedDone = new Set();
  const compOrder = [...connectedNames].sort(
    (a, b) =>
      parentsOf.get(a).size - parentsOf.get(b).size ||
      childrenOf.get(b).size - childrenOf.get(a).size ||
      adj.get(b).size - adj.get(a).size,
  );
  for (const seed of compOrder) {
    if (rankedDone.has(seed)) continue;
    // Collect connected component
    const comp = [];
    const q = [seed];
    rankedDone.add(seed);
    while (q.length > 0) {
      const cur = q.shift();
      comp.push(cur);
      for (const nb of adj.get(cur)) {
        if (!rankedDone.has(nb)) {
          rankedDone.add(nb);
          q.push(nb);
        }
      }
    }
    const roots = comp
      .filter((n) => parentsOf.get(n).size === 0)
      .sort((a, b) => childrenOf.get(b).size - childrenOf.get(a).size);
    const startNodes = roots.length
      ? roots
      : [comp.slice().sort((a, b) => childrenOf.get(b).size - childrenOf.get(a).size)[0]];
    const bfs = [];
    const compVisited = new Set();
    for (const r of startNodes) {
      rankOf.set(r, 0);
      compVisited.add(r);
      bfs.push(r);
    }
    while (bfs.length > 0) {
      const cur = bfs.shift();
      const curRank = rankOf.get(cur) || 0;
      for (const ch of childrenOf.get(cur)) {
        if (!compVisited.has(ch)) {
          compVisited.add(ch);
          rankOf.set(ch, curRank + 1);
          bfs.push(ch);
        }
      }
      for (const pr of parentsOf.get(cur)) {
        if (!compVisited.has(pr)) {
          compVisited.add(pr);
          rankOf.set(pr, Math.max(0, curRank - 1));
          bfs.push(pr);
        }
      }
    }
  }

  // Group connected nodes by layer, order by barycenter to minimize crossings, and wrap wide layers
  const totalCount = entities.size;
  const maxCols = Math.max(3, Math.min(5, Math.ceil(Math.sqrt(totalCount))));
  const layerMap = new Map();
  for (const n of connectedNames) {
    const rk = rankOf.get(n) || 0;
    if (!layerMap.has(rk)) layerMap.set(rk, []);
    layerMap.get(rk).push(n);
  }
  const sortedRanks = [...layerMap.keys()].sort((a, b) => a - b);
  for (const rk of sortedRanks) {
    layerMap.get(rk).sort((a, b) => adj.get(b).size - adj.get(a).size || a.localeCompare(b));
  }
  // 2-pass barycenter ordering across layers
  for (let pass = 0; pass < 2; pass++) {
    const idxMap = new Map();
    for (const rk of sortedRanks) {
      layerMap.get(rk).forEach((n, i) => idxMap.set(n, i));
    }
    for (let i = 1; i < sortedRanks.length; i++) {
      const prevRk = sortedRanks[i - 1];
      const rk = sortedRanks[i];
      layerMap.get(rk).sort((a, b) => {
        const avg = (node) => {
          const nbs = [...adj.get(node)].filter((nb) => rankOf.get(nb) === prevRk);
          if (!nbs.length) return idxMap.get(node) ?? 0;
          return nbs.reduce((s, nb) => s + (idxMap.get(nb) ?? 0), 0) / nbs.length;
        };
        return avg(a) - avg(b);
      });
    }
  }

  // Build explicit grid rows: connected layers first (wrapped to maxCols), then isolated tables below
  const gridRows = [];
  for (const rk of sortedRanks) {
    const nodes = layerMap.get(rk);
    for (let i = 0; i < nodes.length; i += maxCols) {
      gridRows.push(nodes.slice(i, i + maxCols));
    }
  }
  for (let i = 0; i < isolatedNames.length; i += maxCols) {
    gridRows.push(isolatedNames.slice(i, i + maxCols));
  }

  const MAX_ATTRS = 14;
  const boxW = 228;
  const headH = 28;
  const rowH = 20;
  const gapX = 136;
  const pad = 44;

  const boxHeight = (ent) => {
    const shownCount = Math.max(1, Math.min(ent.attrs.length, MAX_ATTRS));
    const extraRow = ent.attrs.length > MAX_ATTRS ? 1 : 0;
    return headH + (shownCount + extraRow) * rowH + 8;
  };

  const rowHeights = gridRows.map((rowNames) =>
    Math.max(...rowNames.map((n) => boxHeight(entities.get(n))), headH + rowH + 8),
  );

  // Preliminary row/col index per entity so we can size each horizontal corridor by traffic
  const prelimCell = new Map();
  gridRows.forEach((rowNames, rIdx) => {
    rowNames.forEach((n, cIdx) => prelimCell.set(n, { row: rIdx, col: cIdx }));
  });
  const corridorTraffic = new Array(Math.max(0, gridRows.length - 1)).fill(0);
  for (const r of rels) {
    const ca = prelimCell.get(r.from);
    const cb = prelimCell.get(r.to);
    if (!ca || !cb || ca.row === cb.row) continue;
    const minR = Math.min(ca.row, cb.row);
    const maxR = Math.max(ca.row, cb.row);
    if (maxR - minR === 1) corridorTraffic[minR] += 1;
    else {
      corridorTraffic[minR] += 1;
      corridorTraffic[maxR - 1] += 1;
    }
  }
  const rowGaps = corridorTraffic.map((cnt) => Math.max(84, Math.min(200, 60 + cnt * 14)));

  const rowTops = [];
  const rowBottoms = [];
  let accY = pad;
  for (let r = 0; r < gridRows.length; r++) {
    rowTops.push(accY);
    rowBottoms.push(accY + rowHeights[r]);
    accY += rowHeights[r] + (rowGaps[r] ?? 84);
  }

  const colsUsed = Math.max(1, ...gridRows.map((r) => r.length));
  const pos = new Map();
  let maxW = pad * 2 + colsUsed * boxW + Math.max(0, colsUsed - 1) * gapX;
  const maxH = (rowBottoms[rowBottoms.length - 1] || pad) + pad;
  gridRows.forEach((rowNames, rIdx) => {
    rowNames.forEach((n, cIdx) => {
      const ent = entities.get(n);
      const x = pad + cIdx * (boxW + gapX);
      const y = rowTops[rIdx];
      const h = boxHeight(ent);
      pos.set(n, { x, y, w: boxW, h, cx: x + boxW / 2, cy: y + h / 2, col: cIdx, row: rIdx });
    });
  });

  // Allocate evenly spaced ports per box side & distinct routing lanes per corridor/gutter
  const portAssignments = new Map(); // `${name}:${side}` -> array of rel indices
  const addPort = (name, side, relIdx) => {
    const k = `${name}:${side}`;
    if (!portAssignments.has(k)) portAssignments.set(k, []);
    portAssignments.get(k).push(relIdx);
  };
  const edgeMeta = rels.map((r, idx) => {
    const a = pos.get(r.from);
    const b = pos.get(r.to);
    if (!a || !b || a === b) return { kind: a === b ? 'self' : 'none' };
    if (a.row === b.row && Math.abs(a.col - b.col) === 1) {
      const aLeft = a.col < b.col;
      addPort(r.from, aLeft ? 'right' : 'left', idx);
      addPort(r.to, aLeft ? 'left' : 'right', idx);
      return { kind: 'horiz-adj', aSide: aLeft ? 'right' : 'left', bSide: aLeft ? 'left' : 'right' };
    }
    if (a.row === b.row) {
      addPort(r.from, 'top', idx);
      addPort(r.to, 'top', idx);
      return { kind: 'horiz-skip', row: a.row };
    }
    const aAbove = a.row < b.row;
    addPort(r.from, aAbove ? 'bottom' : 'top', idx);
    addPort(r.to, aAbove ? 'top' : 'bottom', idx);
    return {
      kind: Math.abs(a.row - b.row) === 1 ? 'vert-adj' : 'vert-skip',
      topNode: aAbove ? r.from : r.to,
      botNode: aAbove ? r.to : r.from,
      aSide: aAbove ? 'bottom' : 'top',
      bSide: aAbove ? 'top' : 'bottom',
    };
  });

  // Sort ports on top/bottom by partner X, and left/right by partner Y to avoid crossings at box edges
  for (const [k, listIdx] of portAssignments.entries()) {
    const [owner, side] = k.split(':');
    listIdx.sort((i1, i2) => {
      const r1 = rels[i1];
      const r2 = rels[i2];
      const other1 = pos.get(r1.from === owner ? r1.to : r1.from);
      const other2 = pos.get(r2.from === owner ? r2.to : r2.from);
      if (!other1 || !other2) return i1 - i2;
      return side === 'top' || side === 'bottom' ? other1.cx - other2.cx : other1.cy - other2.cy;
    });
  }

  const getPortCoord = (name, side, relIdx) => {
    const p = pos.get(name);
    const listIdx = portAssignments.get(`${name}:${side}`) || [relIdx];
    const slot = Math.max(0, listIdx.indexOf(relIdx));
    const count = listIdx.length;
    const ratio = (slot + 1) / (count + 1);
    if (side === 'top') return { x: p.x + 18 + (p.w - 36) * ratio, y: p.y };
    if (side === 'bottom') return { x: p.x + 18 + (p.w - 36) * ratio, y: p.y + p.h };
    if (side === 'left') return { x: p.x, y: p.y + headH + 14 + Math.max(20, p.h - headH - 28) * ratio };
    return { x: p.x + p.w, y: p.y + headH + 14 + Math.max(20, p.h - headH - 28) * ratio };
  };

  // Lane counters so parallel segments in the same corridor or gutter stay separated
  const horizLaneUsed = new Map();
  const skipAboveUsed = new Map();
  const gutterLaneUsed = new Map();
  const selfBuckets = new Map();
  for (const r of rels) {
    if (r.from === r.to) {
      if (!selfBuckets.has(r.from)) selfBuckets.set(r.from, []);
      selfBuckets.get(r.from).push(r);
    }
  }

  const markerFor = (card, isEnd) => {
    const s = String(card || '');
    if (s.includes('{') || s.includes('}')) return isEnd ? 'url(#sk-er-many)' : 'url(#sk-er-many-start)';
    return 'url(#sk-er-one)';
  };

  const orthRounded = (pts, rad = 8) => {
    if (pts.length < 2) return '';
    let d = `M ${pts[0].x} ${pts[0].y}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const prev = pts[i - 1];
      const cur = pts[i];
      const next = pts[i + 1];
      const dx1 = cur.x - prev.x;
      const dy1 = cur.y - prev.y;
      const dx2 = next.x - cur.x;
      const dy2 = next.y - cur.y;
      const len1 = Math.hypot(dx1, dy1);
      const len2 = Math.hypot(dx2, dy2);
      const r = Math.min(rad, len1 / 2, len2 / 2);
      if (r < 1) {
        d += ` L ${cur.x} ${cur.y}`;
        continue;
      }
      const ax = cur.x - (dx1 / len1) * r;
      const ay = cur.y - (dy1 / len1) * r;
      const bx = cur.x + (dx2 / len2) * r;
      const by = cur.y + (dy2 / len2) * r;
      d += ` L ${ax} ${ay} Q ${cur.x} ${cur.y}, ${bx} ${by}`;
    }
    const last = pts[pts.length - 1];
    d += ` L ${last.x} ${last.y}`;
    return d;
  };

  const allBoxes = [...pos.values()];
  const placedLabels = [];
  const rectsOverlap = (r1, r2, margin = 4) =>
    r1.x - margin < r2.x + r2.w &&
    r1.x + r1.w + margin > r2.x &&
    r1.y - margin < r2.y + r2.h &&
    r1.y + r1.h + margin > r2.y;

  const pickLabelSpot = (candidates, text) => {
    if (!text) return null;
    const lblText = text.length > 22 ? `${text.slice(0, 21)}…` : text;
    const w = Math.min(148, lblText.length * 6.5 + 14);
    const h = 18;
    let best = null;
    let bestScore = Infinity;
    for (const c of candidates) {
      for (const dy of [0, -16, 16, -32, 32]) {
        const rect = { x: c.x - w / 2, y: c.y + dy - h / 2, w, h };
        let hits = 0;
        for (const b of allBoxes) if (rectsOverlap(rect, b, 4)) hits += 10;
        for (const l of placedLabels) if (rectsOverlap(rect, l, 4)) hits += 3;
        if (hits === 0) {
          placedLabels.push(rect);
          return { x: c.x, y: c.y + dy, w, h, lblText };
        }
        if (hits < bestScore) {
          bestScore = hits;
          best = { x: c.x, y: c.y + dy, w, h, lblText, rect };
        }
      }
    }
    if (best?.rect) placedLabels.push(best.rect);
    return best;
  };

  let extraRight = 0;
  let minYShift = 0;
  const edgePaths = [];
  const edgeLabels = [];

  rels.forEach((r, idx) => {
    const a = pos.get(r.from);
    const b = pos.get(r.to);
    if (!a || !b) return;
    const meta = edgeMeta[idx];

    if (meta.kind === 'self') {
      const siblings = selfBuckets.get(r.from) || [r];
      const sIdx = siblings.indexOf(r);
      const sx = a.x + a.w;
      const sy = Math.min(a.y + a.h - 24, a.y + headH + 10 + sIdx * 24);
      const loopW = 28 + sIdx * 12;
      if (a.col === colsUsed - 1) extraRight = Math.max(extraRight, loopW + 100);
      edgePaths.push(
        `<g class="erd-edge" data-erd-edge="${esc(r.from)}" data-erd-edge-to="${esc(r.to)}"><path d="M ${sx} ${sy} h ${loopW} v 20 h -${loopW}" fill="none" stroke="var(--sk-text-muted)" stroke-width="1.4"${r.dashed ? ' stroke-dasharray="4 3"' : ''} marker-end="${markerFor(r.rightCard, true)}" /></g>`,
      );
      if (r.label) {
        const spot = pickLabelSpot([{ x: sx + loopW + 46, y: sy + 10 }], r.label);
        if (spot) {
          edgeLabels.push(
            `<g class="erd-edge" data-erd-edge="${esc(r.from)}" data-erd-edge-to="${esc(r.to)}"><rect x="${spot.x - spot.w / 2}" y="${spot.y - spot.h / 2}" width="${spot.w}" height="${spot.h}" rx="4" fill="var(--sk-sidebar-bg)" stroke="var(--sk-border-strong)" /><text x="${spot.x}" y="${spot.y + 3.5}" text-anchor="middle" font-size="10" fill="var(--sk-text-muted)">${esc(spot.lblText)}</text></g>`,
          );
        }
      }
      return;
    }

    const p1 = getPortCoord(r.from, meta.aSide, idx);
    const p2 = getPortCoord(r.to, meta.bSide, idx);
    let pts;
    let labelCands = [];

    if (meta.kind === 'horiz-adj') {
      const midX = (p1.x + p2.x) / 2;
      pts = [p1, { x: midX, y: p1.y }, { x: midX, y: p2.y }, p2];
      labelCands = [
        { x: midX, y: (p1.y + p2.y) / 2 },
        { x: (p1.x + midX) / 2, y: p1.y },
        { x: (midX + p2.x) / 2, y: p2.y },
      ];
    } else if (meta.kind === 'horiz-skip') {
      const slot = skipAboveUsed.get(meta.row) || 0;
      skipAboveUsed.set(meta.row, slot + 1);
      const laneY = a.y - 22 - slot * 20;
      if (laneY < 16) minYShift = Math.max(minYShift, 20 - laneY);
      pts = [p1, { x: p1.x, y: laneY }, { x: p2.x, y: laneY }, p2];
      labelCands = [
        { x: (p1.x + p2.x) / 2, y: laneY },
        { x: p1.x + (p2.x - p1.x) * 0.35, y: laneY },
        { x: p1.x + (p2.x - p1.x) * 0.65, y: laneY },
      ];
    } else if (meta.kind === 'vert-adj') {
      const topRow = Math.min(a.row, b.row);
      const corrTop = rowBottoms[topRow];
      const corrBot = rowTops[topRow + 1];
      const laneIdx = horizLaneUsed.get(topRow) || 0;
      horizLaneUsed.set(topRow, laneIdx + 1);
      const totalInCorr = Math.max(1, corridorTraffic[topRow] || 1);
      const laneY = corrTop + 18 + ((corrBot - corrTop - 36) * (laneIdx + 0.5)) / totalInCorr;
      pts = [p1, { x: p1.x, y: laneY }, { x: p2.x, y: laneY }, p2];
      labelCands = [
        { x: (p1.x + p2.x) / 2, y: laneY },
        { x: p1.x + (p2.x - p1.x) * 0.3, y: laneY },
        { x: p1.x + (p2.x - p1.x) * 0.7, y: laneY },
        { x: p1.x, y: (p1.y + laneY) / 2 },
      ];
    } else {
      // vert-skip: route cleanly through a vertical column gutter between intermediate rows
      const topPos = pos.get(meta.topNode);
      const botPos = pos.get(meta.botNode);
      const topRow = topPos.row;
      const botRow = botPos.row;
      const topSlot = horizLaneUsed.get(topRow) || 0;
      horizLaneUsed.set(topRow, topSlot + 1);
      const botSlot = horizLaneUsed.get(botRow - 1) || 0;
      horizLaneUsed.set(botRow - 1, botSlot + 1);
      const corrTop = rowBottoms[topRow];
      const corrBot = rowTops[topRow + 1];
      const topTotal = Math.max(1, corridorTraffic[topRow] || 1);
      const yOut = corrTop + 18 + ((corrBot - corrTop - 36) * ((topSlot % topTotal) + 0.5)) / topTotal;

      const botCorrTop = rowBottoms[botRow - 1];
      const botCorrBot = rowTops[botRow];
      const botTotal = Math.max(1, corridorTraffic[botRow - 1] || 1);
      const yIn = botCorrTop + 18 + ((botCorrBot - botCorrTop - 36) * ((botSlot % botTotal) + 0.5)) / botTotal;

      let gutterX;
      if (colsUsed <= 1) {
        gutterX = pad + boxW + 32 + (gutterLaneUsed.get(0) || 0) * 16;
        gutterLaneUsed.set(0, (gutterLaneUsed.get(0) || 0) + 1);
        extraRight = Math.max(extraRight, gutterX - (pad + boxW) + 84);
      } else {
        const avgCol = (topPos.col + botPos.col) / 2;
        const gutterCol = Math.max(0, Math.min(colsUsed - 2, Math.floor(avgCol)));
        const gSlot = gutterLaneUsed.get(gutterCol) || 0;
        gutterLaneUsed.set(gutterCol, gSlot + 1);
        const gutterCenter = pad + (gutterCol + 1) * boxW + gutterCol * gapX + gapX / 2;
        const gutterOffset = ((gSlot % 5) - 2) * 18;
        gutterX = gutterCenter + gutterOffset;
      }

      pts = [
        p1,
        { x: p1.x, y: yOut },
        { x: gutterX, y: yOut },
        { x: gutterX, y: yIn },
        { x: p2.x, y: yIn },
        p2,
      ];
      labelCands = [
        { x: gutterX, y: (yOut + yIn) / 2 },
        { x: gutterX, y: yOut + (yIn - yOut) * 0.3 },
        { x: gutterX, y: yOut + (yIn - yOut) * 0.7 },
        { x: (p1.x + gutterX) / 2, y: yOut },
      ];
    }

    const d = orthRounded(pts, 8);
    edgePaths.push(
      `<g class="erd-edge" data-erd-edge="${esc(r.from)}" data-erd-edge-to="${esc(r.to)}"><path d="${d}" fill="none" stroke="var(--sk-text-muted)" stroke-width="1.4"${r.dashed ? ' stroke-dasharray="5 3"' : ''} marker-start="${markerFor(r.leftCard, false)}" marker-end="${markerFor(r.rightCard, true)}" /></g>`,
    );
    if (r.label) {
      const spot = pickLabelSpot(labelCands, r.label);
      if (spot) {
        edgeLabels.push(
          `<g class="erd-edge" data-erd-edge="${esc(r.from)}" data-erd-edge-to="${esc(r.to)}"><rect x="${spot.x - spot.w / 2}" y="${spot.y - spot.h / 2}" width="${spot.w}" height="${spot.h}" rx="4" fill="var(--sk-sidebar-bg)" stroke="var(--sk-border-strong)" /><text x="${spot.x}" y="${spot.y + 3.5}" text-anchor="middle" font-size="10" fill="var(--sk-text-muted)">${esc(spot.lblText)}</text></g>`,
        );
      }
    }
  });

  const edgePathsSvg = edgePaths.join('');
  const edgeLabelsSvg = edgeLabels.join('');

  maxW += extraRight;
  const vbY = -minYShift;
  const vbH = maxH + minYShift;

  const list = [...pos.keys()].map((n) => entities.get(n));
  const boxSvg = list
    .map((ent) => {
      const p = pos.get(ent.name);
      const shown = ent.attrs.slice(0, MAX_ATTRS);
      const rows = shown.length
        ? shown
            .map((a, idx) => {
              const ry = p.y + headH + 17 + idx * rowH;
              const badge = a.key ? `${a.key} ` : '';
              const label = `${badge}${a.name}`;
              const trimmed = label.length > 21 ? `${label.slice(0, 20)}…` : label;
              const typeTrim = a.type.length > 12 ? `${a.type.slice(0, 11)}…` : a.type;
              const color = a.key === 'PK' ? 'var(--sk-focus)' : a.key === 'FK' ? 'var(--sk-diff-hunk-fg, var(--sk-text-bright))' : 'var(--sk-text)';
              return `<text x="${p.x + 10}" y="${ry}" font-size="11" fill="${color}">${esc(trimmed)}</text><text x="${p.x + p.w - 10}" y="${ry}" text-anchor="end" font-size="10.5" fill="var(--sk-text-muted)">${esc(typeTrim)}</text>`;
            })
            .join('')
        : `<text x="${p.x + 10}" y="${p.y + headH + 17}" font-size="10.5" fill="var(--sk-text-muted)">(no columns)</text>`;
      const moreRow =
        ent.attrs.length > MAX_ATTRS
          ? `<text x="${p.cx}" y="${p.y + headH + 17 + MAX_ATTRS * rowH}" text-anchor="middle" font-size="10" fill="var(--sk-text-muted)">+${ent.attrs.length - MAX_ATTRS} more columns</text>`
          : '';
      return `<g data-erd-table="${esc(ent.name)}">
        <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="5" fill="var(--sk-sidebar-bg)" stroke="var(--sk-border-strong)" stroke-width="1.4" />
        <rect x="${p.x}" y="${p.y}" width="${p.w}" height="${headH}" rx="5" fill="var(--sk-editor-bg)" stroke="var(--sk-border-strong)" stroke-width="1" />
        <text x="${p.cx}" y="${p.y + 18}" text-anchor="middle" font-size="12" font-weight="600" fill="var(--sk-text-bright)">${esc(ent.name.slice(0, 28))}</text>
        ${rows}${moreRow}
      </g>`;
    })
    .join('');

  return `<svg class="mmd-svg" viewBox="0 ${vbY} ${maxW} ${vbH}" width="${maxW}" height="${vbH}" role="img" aria-label="Mermaid entity relationship diagram">
    <defs>
      <marker id="sk-er-one" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="7" markerHeight="7" orient="auto">
        <path d="M 6 1 L 6 9" stroke="var(--sk-text-muted)" stroke-width="1.5" fill="none" />
      </marker>
      <marker id="sk-er-many" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="8" markerHeight="8" orient="auto">
        <path d="M 1 6 L 10 2 M 1 6 L 10 6 M 1 6 L 10 10" stroke="var(--sk-text-muted)" stroke-width="1.4" fill="none" />
      </marker>
      <marker id="sk-er-many-start" viewBox="0 0 12 12" refX="2" refY="6" markerWidth="8" markerHeight="8" orient="auto">
        <path d="M 11 6 L 2 2 M 11 6 L 2 6 M 11 6 L 2 10" stroke="var(--sk-text-muted)" stroke-width="1.4" fill="none" />
      </marker>
    </defs>
    ${edgePathsSvg}${boxSvg}${edgeLabelsSvg}
  </svg>`;
}

export function renderMermaidSvg(code) {
  const lines = String(code || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('%%'));
  if (lines.length === 0) return { supported: false, html: '<div class="preview-note">Empty Mermaid diagram.</div>' };

  const head = lines[0];
  const flowMatch = head.match(/^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/i);
  if (flowMatch) {
    const svg = renderFlowchartSvg(lines.slice(1), flowMatch[1].toUpperCase());
    if (svg) return { supported: true, html: `<div class="mmd-stage">${svg}</div>` };
  }
  if (/^sequenceDiagram\b/i.test(head)) {
    const svg = renderSequenceSvg(lines.slice(1));
    if (svg) return { supported: true, html: `<div class="mmd-stage">${svg}</div>` };
  }
  if (/^erDiagram\b/i.test(head)) {
    const svg = renderErDiagramSvg(lines.slice(1));
    if (svg) return { supported: true, html: `<div class="mmd-stage">${svg}</div>` };
  }

  return {
    supported: false,
    html: `<div class="preview-fallback"><div class="preview-note">Offline Mermaid preview supports <code>flowchart</code> / <code>graph</code>, <code>sequenceDiagram</code>, and <code>erDiagram</code>. Showing source:</div><pre class="md-pre"><code>${esc(code)}</code></pre></div>`,
  };
}

// ---- Safe Markdown Renderer ----

function renderInlineMarkdown(raw) {
  let text = esc(raw);
  // Inline code first so formatting inside backticks stays literal
  const codeSlots = [];
  text = text.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Safe images ![alt](https://...)
  text = text.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_, alt, url) => {
    return `<img class="md-img" src="${url}" alt="${alt}" loading="lazy" />`;
  });

  // Safe links [label](https://...) and relative file links [label](path)
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return `<a href="${url}" data-md-link="${url}" rel="noopener noreferrer">${label}</a>`;
  });
  text = text.replace(/\[([^\]]+)\]\(([^)\s:#]+(?:#[^)\s]+)?)\)/g, (m, label, rel) => {
    if (/^(?:javascript|vbscript|data):/i.test(rel)) return m;
    return `<a href="#" data-md-rel="${rel}">${label}</a>`;
  });

  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  return text.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || '');
}

export function renderMarkdownHtml(mdText, { sourceLines = false } = {}) {
  const lines = String(mdText || '').split(/\r?\n/);
  const out = [];
  let i = 0;
  const lineAttr = (ln) => (sourceLines ? ` data-md-line="${ln}"` : '');

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fence = line.match(/^(`{3,}|~{3,})\s*([a-zA-Z0-9_-]*)/);
    if (fence) {
      const startLine = i + 1;
      const marker = fence[1];
      const lang = (fence[2] || '').toLowerCase();
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].startsWith(marker)) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const codeStr = buf.join('\n');
      if (lang === 'mermaid') {
        const mmdHtml = renderMermaidSvg(codeStr).html;
        out.push(sourceLines ? mmdHtml.replace(/^(<[a-z]+)/i, `$1 data-md-line="${startLine}"`) : mmdHtml);
      } else {
        const highlighted = buf.map((l) => highlightLine(l, lang || 'text')).join('\n');
        out.push(`<pre class="md-pre"${lineAttr(startLine)} data-lang="${esc(lang || 'text')}"><code>${highlighted}</code></pre>`);
      }
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Heading
    const h = line.match(/^(#{1,6})\s+(.+)$/);
    if (h) {
      const lvl = h[1].length;
      out.push(`<h${lvl}${lineAttr(i + 1)}>${renderInlineMarkdown(h[2].trim())}</h${lvl}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      out.push(`<hr${lineAttr(i + 1)} />`);
      i++;
      continue;
    }

    // GFM Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/.test(lines[i + 1])
    ) {
      const startLine = i + 1;
      const splitRow = (r) =>
        r
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        bodyRows.push(splitRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((c) => `<th>${renderInlineMarkdown(c)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${bodyRows
        .map((r, ri) => `<tr${lineAttr(startLine + 2 + ri)}>${headers.map((_, ci) => `<td>${renderInlineMarkdown(r[ci] || '')}</td>`).join('')}</tr>`)
        .join('')}</tbody>`;
      out.push(`<div class="md-table-wrap"${lineAttr(startLine)}><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const startLine = i + 1;
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote${lineAttr(startLine)}>${qLines.map(renderInlineMarkdown).join('<br />')}</blockquote>`);
      continue;
    }

    // Unordered / Task List
    if (/^\s*[-*+]\s+/.test(line)) {
      const startLine = i + 1;
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const itemLine = i + 1;
        const content = lines[i].replace(/^\s*[-*+]\s+/, '');
        const task = content.match(/^\[([ xX])\]\s+(.*)$/);
        if (task) {
          const checked = task[1].toLowerCase() === 'x';
          items.push(
            `<li class="md-task"${lineAttr(itemLine)}><input type="checkbox" disabled ${checked ? 'checked' : ''} aria-label="Task item" /> ${renderInlineMarkdown(task[2])}</li>`,
          );
        } else {
          items.push(`<li${lineAttr(itemLine)}>${renderInlineMarkdown(content)}</li>`);
        }
        i++;
      }
      out.push(`<ul${lineAttr(startLine)}>${items.join('')}</ul>`);
      continue;
    }

    // Ordered List
    if (/^\s*\d+\.\s+/.test(line)) {
      const startLine = i + 1;
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li${lineAttr(i + 1)}>${renderInlineMarkdown(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol${lineAttr(startLine)}>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph
    const startLine = i + 1;
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6}\s+|`{3,}|~{3,}|\s*[-*+]\s+|\s*\d+\.\s+|\s*>\s?|(?:---|\*\*\*|___)\s*$)/.test(lines[i])
    ) {
      pLines.push(lines[i]);
      i++;
    }
    out.push(`<p${lineAttr(startLine)}>${pLines.map(renderInlineMarkdown).join(' ')}</p>`);
  }

  return out.join('\n');
}

// ---- Interactive Preview Surface Renderer ----

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function renderPdfPreview(activeTab, body, ps, { openExternalUrl, openWithSystemApp, openRelativeLink }, variant = null) {
    const mediaUrl = activeTab.data?.mediaUrl || '';
    const absPath =
      activeTab.workspace && activeTab.relPath ? `${activeTab.workspace}/${activeTab.relPath}` : '';
    const sizeText = formatBytes(activeTab.data?.size);
    if (!ps.pdfMode) ps.pdfMode = readPdfMode();
    const isOffice = Boolean(variant?.office);
    // Converted Office files are always shown with the built-in viewer (the browser viewer is only for real PDFs)
    const canvasMode = isOffice || ps.pdfMode === 'canvas';
    body.innerHTML = `
      <div class="rich-preview-shell">
        <div class="rich-preview-toolbar rich-preview-toolbar--compact">
          <div class="rich-preview-meta">${esc([sizeText, isOffice ? variant.label : 'PDF'].filter(Boolean).join(' · '))}<span id="richPdfPageInfo"></span>${ps.pdfFallbackNote ? ` · <span class="rich-pdf-note">${esc(ps.pdfFallbackNote)}</span>` : ''}</div>
          <div class="rich-preview-controls">
            ${mediaUrl && canvasMode ? `<button type="button" class="action-chip" id="btnPdfZoomOut" title="Zoom Out" aria-label="Zoom Out">−</button><span class="rich-pdf-zoom" id="richPdfZoom" title="Click to reset zoom">100%</span><button type="button" class="action-chip" id="btnPdfZoomIn" title="Zoom In" aria-label="Zoom In">+</button>` : ''}
            ${absPath ? `<button type="button" class="action-chip" id="btnPreviewOpenApp">${isOffice ? `Open in ${esc(variant.app)}` : 'Open in Default App'}</button>` : ''}
          </div>
        </div>
        <div class="rich-pdf-stage" id="richPdfStage">
          ${
            mediaUrl
              ? `<div class="rich-media-fallback" id="richPdfLoading">${isOffice ? 'Converting to PDF… (the first open of a large file can take a while)' : 'Loading PDF…'}</div>`
              : `<div class="rich-media-fallback">${activeTab.remote ? 'PDF stream unavailable (download it from the SFTP pane).' : `Inline PDF stream unavailable.${absPath ? ' Use Open in Default App above.' : ''}`}</div>`
          }
        </div>
      </div>
    `;
    const openAppBtn = body.querySelector('#btnPreviewOpenApp');
    if (openAppBtn && absPath) openAppBtn.onclick = () => openWithSystemApp?.(absPath);
    // A re-render of this tab replaces the DOM; drop the previous viewer so its frame/canvases/doc are released.
    activeTab.pdfViewer?.destroy?.();
    activeTab.pdfViewer = null;
    if (!mediaUrl) return;

    const stage = body.querySelector('#richPdfStage');
    const token = Symbol('pdf');
    activeTab.pdfViewToken = token;
    const current = () => activeTab.pdfViewToken === token && stage.isConnected;
    const rerender = () => renderRichPreviewBody(activeTab, body, { openExternalUrl, openWithSystemApp, openRelativeLink });
    const goMicrosoft = () => {
      ps.officeMs = 'consent';
      rerender();
    };

    if (!canvasMode) {
      mountNativePdf(stage, mediaUrl)
        .then((viewer) => {
          if (!current()) viewer.destroy();
          else activeTab.pdfViewer = viewer;
        })
        .catch((err) => {
          if (!current()) return;
          // The host refused the browser viewer: switch to the built-in renderer for this session
          ps.pdfMode = 'canvas';
          ps.pdfFallbackNote = `browser viewer unavailable (${err?.message || 'blocked'})`;
          rerender();
        });
      return;
    }

    const pageInfo = body.querySelector('#richPdfPageInfo');
    const zoomLabel = body.querySelector('#richPdfZoom');
    const showZoom = (z) => {
      if (zoomLabel) zoomLabel.textContent = `${Math.round(z * 100)}%`;
    };
    showZoom(ps.pdfZoom ?? 1);
    mountPdfViewer(stage, mediaUrl, {
      zoom: ps.pdfZoom ?? 1,
      onPage: (cur, total) => {
        if (pageInfo) pageInfo.textContent = ` · ${cur} / ${total}`;
      },
    })
      .then((viewer) => {
        if (!current()) {
          viewer.destroy();
          return;
        }
        activeTab.pdfViewer = viewer;
        const applyZoom = (z) => {
          ps.pdfZoom = viewer.setZoom(clampPdfZoom(z));
          showZoom(ps.pdfZoom);
        };
        const zin = body.querySelector('#btnPdfZoomIn');
        const zout = body.querySelector('#btnPdfZoomOut');
        const zfit = body.querySelector('#richPdfZoom');
        if (zin) zin.onclick = () => applyZoom(viewer.getZoom() * 1.25);
        if (zout) zout.onclick = () => applyZoom(viewer.getZoom() / 1.25);
        if (zfit) zfit.onclick = () => applyZoom(1);
      })
      .catch((err) => {
        if (!current()) return;
        const msg = err?.message || 'Unknown error';
        stage.innerHTML = `<div class="rich-media-fallback">${isOffice ? 'Could not preview this document' : 'Could not display this PDF'} (${esc(msg)}).${absPath ? (isOffice ? ` Use Open in ${esc(variant.app)} above.` : ' Use Open in Default App above.') : ''}${isOffice && activeTab.data?.officeShareUrl ? `<div><button type="button" class="action-chip rich-office-open" id="btnMsFromError">Preview with Microsoft Online</button></div>` : ''}</div>`;
        const msErr = stage.querySelector('#btnMsFromError');
        if (msErr) msErr.onclick = goMicrosoft;
      });
    return;
}

function renderDocxPreview(activeTab, body, ps, { openExternalUrl, openWithSystemApp, openRelativeLink }, app) {
  const absPath = activeTab.workspace && activeTab.relPath ? `${activeTab.workspace}/${activeTab.relPath}` : '';
  const sizeText = formatBytes(activeTab.data?.size);
  body.innerHTML = `
    <div class="rich-preview-shell">
      <div class="rich-preview-toolbar rich-preview-toolbar--compact">
        <div class="rich-preview-meta">${esc([sizeText, 'Word document'].filter(Boolean).join(' · '))}</div>
        <div class="rich-preview-controls">
          <button type="button" class="action-chip" id="btnDocxZoomOut" title="Zoom Out" aria-label="Zoom Out">−</button><span class="rich-pdf-zoom" id="richDocxZoom" title="Click to reset zoom">100%</span><button type="button" class="action-chip" id="btnDocxZoomIn" title="Zoom In" aria-label="Zoom In">+</button>
          ${absPath ? `<button type="button" class="action-chip" id="btnPreviewOpenApp">Open in ${esc(app)}</button>` : ''}
        </div>
      </div>
      <div class="rich-pdf-stage" id="richDocxStage"><div class="rich-media-fallback">Rendering document…</div></div>
    </div>
  `;
  const openAppBtn = body.querySelector('#btnPreviewOpenApp');
  if (openAppBtn && absPath) openAppBtn.onclick = () => openWithSystemApp?.(absPath);
  const goMicrosoft = () => {
    ps.officeMs = 'consent';
    renderRichPreviewBody(activeTab, body, { openExternalUrl, openWithSystemApp, openRelativeLink });
  };

  activeTab.pdfViewer?.destroy?.();
  activeTab.pdfViewer = null;
  const stage = body.querySelector('#richDocxStage');
  const token = Symbol('docx');
  activeTab.pdfViewToken = token;
  const current = () => activeTab.pdfViewToken === token && stage.isConnected;
  const zoomLabel = body.querySelector('#richDocxZoom');
  const showZoom = (z) => {
    if (zoomLabel) zoomLabel.textContent = `${Math.round(z * 100)}%`;
  };
  showZoom(ps.docxZoom ?? 1);
  mountDocxViewer(stage, activeTab.data.officeRawUrl, { zoom: ps.docxZoom ?? 1 })
    .then((viewer) => {
      if (!current()) {
        viewer.destroy();
        return;
      }
      activeTab.pdfViewer = viewer;
      const apply = (z) => {
        ps.docxZoom = viewer.setZoom(clampDocxZoom(z));
        showZoom(ps.docxZoom);
      };
      const zin = body.querySelector('#btnDocxZoomIn');
      const zout = body.querySelector('#btnDocxZoomOut');
      const zfit = body.querySelector('#richDocxZoom');
      if (zin) zin.onclick = () => apply(viewer.getZoom() * 1.25);
      if (zout) zout.onclick = () => apply(viewer.getZoom() / 1.25);
      if (zfit) zfit.onclick = () => apply(1);
    })
    .catch((err) => {
      if (!current()) return;
      const msg = err?.message || 'Unknown error';
      stage.innerHTML = `<div class="rich-media-fallback">Could not render this document (${esc(msg)}).${absPath ? ` Use Open in ${esc(app)} above.` : ''}${activeTab.data?.officeShareUrl ? `<div><button type="button" class="action-chip rich-office-open" id="btnMsFromError">Preview with Microsoft Online</button></div>` : ''}</div>`;
      const msErr = stage.querySelector('#btnMsFromError');
      if (msErr) msErr.onclick = goMicrosoft;
    });
}

function renderXlsxPreview(activeTab, body, ps, { openExternalUrl, openWithSystemApp, openRelativeLink }, app) {
  const absPath = activeTab.workspace && activeTab.relPath ? `${activeTab.workspace}/${activeTab.relPath}` : '';
  const sizeText = formatBytes(activeTab.data?.size);
  const baseMeta = [sizeText, 'Excel workbook'].filter(Boolean).join(' · ');
  body.innerHTML = `
    <div class="rich-preview-shell">
      <div class="rich-preview-toolbar rich-preview-toolbar--compact">
        <div class="rich-preview-meta" id="richXlsxMeta">${esc(baseMeta)}</div>
        <div class="rich-preview-controls">
          ${absPath ? `<button type="button" class="action-chip" id="btnPreviewOpenApp">Open in ${esc(app)}</button>` : ''}
        </div>
      </div>
      <div class="rich-xlsx-stage" id="richXlsxStage"><div class="rich-media-fallback">Loading spreadsheet…</div></div>
    </div>
  `;
  const openAppBtn = body.querySelector('#btnPreviewOpenApp');
  if (openAppBtn && absPath) openAppBtn.onclick = () => openWithSystemApp?.(absPath);
  const goMicrosoft = () => {
    ps.officeMs = 'consent';
    renderRichPreviewBody(activeTab, body, { openExternalUrl, openWithSystemApp, openRelativeLink });
  };

  activeTab.pdfViewer?.destroy?.();
  activeTab.pdfViewer = null;
  const stage = body.querySelector('#richXlsxStage');
  const metaEl = body.querySelector('#richXlsxMeta');
  const token = Symbol('xlsx');
  activeTab.pdfViewToken = token;
  const current = () => activeTab.pdfViewToken === token && stage.isConnected;

  mountXlsxViewer(stage, activeTab.data.officeRawUrl, {
    initialSheet: ps.xlsxSheet ?? 0,
    onSheetChange(info) {
      if (!current()) return;
      ps.xlsxSheet = info.index;
      if (metaEl) {
        const sheetPart = info.sheetCount > 1 ? `Sheet ${info.index + 1}/${info.sheetCount}` : '';
        const dimPart = `${info.rowCount}${info.truncatedRows ? '+' : ''} × ${info.colCount}${info.truncatedCols ? '+' : ''}`;
        metaEl.textContent = [baseMeta, sheetPart, dimPart].filter(Boolean).join(' · ');
      }
    },
  })
    .then((viewer) => {
      if (!current()) {
        viewer.destroy();
        return;
      }
      activeTab.pdfViewer = viewer;
    })
    .catch((err) => {
      if (!current()) return;
      const msg = err?.message || 'Unknown error';
      stage.innerHTML = `<div class="rich-media-fallback">Could not render this spreadsheet (${esc(msg)}).${absPath ? ` Use Open in ${esc(app)} above.` : ''}${activeTab.data?.officeShareUrl ? `<div><button type="button" class="action-chip rich-office-open" id="btnMsFromError">Preview with Microsoft Online</button></div>` : ''}</div>`;
      const msErr = stage.querySelector('#btnMsFromError');
      if (msErr) msErr.onclick = goMicrosoft;
    });
}

function renderOfficeMicrosoft(activeTab, body, ps, { openExternalUrl, openWithSystemApp, openRelativeLink }, variant) {
  const absPath = activeTab.workspace && activeTab.relPath ? `${activeTab.workspace}/${activeTab.relPath}` : '';
  const sizeText = formatBytes(activeTab.data?.size);
  const on = ps.officeMs === 'on';
  activeTab.pdfViewer?.destroy?.();
  activeTab.pdfViewer = null;
  body.innerHTML = `
    <div class="rich-preview-shell">
      <div class="rich-preview-toolbar">
        <div class="rich-preview-meta">${esc(activeTab.name)}${sizeText ? ` · ${esc(sizeText)}` : ''} · Microsoft Online viewer</div>
        <div class="rich-preview-controls">
          <button type="button" class="action-chip" id="btnOfficeLocal" title="Back to the local preview">Local preview</button>
          ${absPath ? `<button type="button" class="action-chip" id="btnPreviewOpenApp">Open in ${esc(variant.app)}</button>` : ''}
        </div>
      </div>
      <div class="rich-pdf-stage" id="richPdfStage">
        ${
          on
            ? `<div class="rich-media-fallback">Creating a temporary link and loading Microsoft’s viewer…</div>`
            : `<div class="rich-office-card">
                <div class="rich-office-title">Preview with Microsoft Online?</div>
                <div class="rich-media-fallback">This makes <b>${esc(activeTab.name)}</b> available through a temporary public link (Cloudflare tunnel, about 10 minutes) so Microsoft’s server can download and render it. Microsoft may keep a cached copy for a while, and its viewer can refuse files over roughly 10 MB. Use it only for documents you are fine sharing.</div>
                <div><button type="button" class="action-chip rich-office-open" id="btnMsGo">Continue</button> <button type="button" class="action-chip" id="btnMsCancel">Cancel</button></div>
              </div>`
        }
      </div>
    </div>
  `;
  const rerender = () => renderRichPreviewBody(activeTab, body, { openExternalUrl, openWithSystemApp, openRelativeLink });
  const openAppBtn = body.querySelector('#btnPreviewOpenApp');
  if (openAppBtn && absPath) openAppBtn.onclick = () => openWithSystemApp?.(absPath);
  const back = () => {
    ps.officeMs = '';
    rerender();
  };
  body.querySelector('#btnOfficeLocal').onclick = back;
  const cancel = body.querySelector('#btnMsCancel');
  if (cancel) cancel.onclick = back;
  const go = body.querySelector('#btnMsGo');
  if (go) {
    go.onclick = () => {
      ps.officeMs = 'on';
      rerender();
    };
  }
  if (!on) return;

  const stage = body.querySelector('#richPdfStage');
  const token = Symbol('ms');
  activeTab.pdfViewToken = token;
  mountMicrosoftViewer(stage, activeTab.data?.officeShareUrl || '')
    .then((viewer) => {
      if (activeTab.pdfViewToken !== token || !stage.isConnected) viewer.destroy();
      else activeTab.pdfViewer = viewer;
    })
    .catch((err) => {
      if (activeTab.pdfViewToken !== token || !stage.isConnected) return;
      stage.innerHTML = `<div class="rich-media-fallback">Microsoft preview unavailable (${esc(err?.message || 'unknown error')}).${absPath ? ` Use Open in ${esc(variant.app)} above.` : ''}</div>`;
    });
}

export function renderRichPreviewBody(activeTab, body, { openExternalUrl, openWithSystemApp, openRelativeLink } = {}) {
  const kind = getPreviewKind(activeTab.relPath, activeTab.data);
  const content = activeTab.editContent ?? activeTab.editorText ?? activeTab.data?.content ?? '';
  if (!activeTab.previewState) {
    activeTab.previewState = { zoom: 1, bg: 'checker' };
  }
  const ps = activeTab.previewState;

  if (kind === 'pdf') {
    renderPdfPreview(activeTab, body, ps, { openExternalUrl, openWithSystemApp, openRelativeLink });
    return;
  }

  if (kind === 'office') {
    const app = getOfficeApp(activeTab.relPath) || 'Office';
    if (activeTab.data?.officeShareUrl && (ps.officeMs === 'consent' || ps.officeMs === 'on')) {
      renderOfficeMicrosoft(
        activeTab,
        body,
        ps,
        { openExternalUrl, openWithSystemApp, openRelativeLink },
        { app },
      );
      return;
    }
    if (activeTab.data?.officeRawUrl) {
      if (app === 'Excel') {
        // .xlsx/.xlsm/.xltx: rendered in-process (no LibreOffice or network needed)
        renderXlsxPreview(activeTab, body, ps, { openExternalUrl, openWithSystemApp, openRelativeLink }, app);
        return;
      }
      // .docx/.docm: rendered in-process (no LibreOffice or network needed)
      renderDocxPreview(activeTab, body, ps, { openExternalUrl, openWithSystemApp, openRelativeLink }, app);
      return;
    }
    if (activeTab.data?.mediaUrl) {
      renderPdfPreview(
        activeTab,
        body,
        ps,
        { openExternalUrl, openWithSystemApp, openRelativeLink },
        { office: true, app, label: `${OFFICE_KIND_LABEL[app] || 'Office file'} · converted to PDF` },
      );
      return;
    }
    const absPath =
      activeTab.workspace && activeTab.relPath ? `${activeTab.workspace}/${activeTab.relPath}` : '';
    const sizeText = formatBytes(activeTab.data?.size);
    const label = OFFICE_KIND_LABEL[app] || 'Microsoft Office file';
    body.innerHTML = `
      <div class="rich-preview-shell">
        <div class="rich-preview-toolbar">
          <div class="rich-preview-meta">${esc(activeTab.name)}${sizeText ? ` · ${esc(sizeText)}` : ''} · ${esc(label)}</div>
          <div class="rich-preview-controls">
            ${absPath ? `<button type="button" class="action-chip" id="btnPreviewOpenApp">Open in ${esc(app)}</button>` : ''}
          </div>
        </div>
        <div class="rich-media-stage bg-dark">
          <div class="rich-office-card">
            <div class="rich-office-title">${esc(activeTab.name)}</div>
            <div class="rich-office-sub">${esc(label)}${sizeText ? ` · ${esc(sizeText)}` : ''}</div>
            ${
              absPath
                ? `<button type="button" class="action-chip rich-office-open" id="btnOfficeOpen">Open in ${esc(app)}</button><div class="rich-media-fallback">Opens in your installed Microsoft ${esc(app)} (or the default app for this file type).</div>`
                : `<div class="rich-media-fallback">${activeTab.remote ? 'Download this file from the SFTP pane to open it in Microsoft ' + esc(app) + '.' : 'Preview unavailable for this file.'}</div>`
            }
          </div>
        </div>
      </div>
    `;
    const openAppBtn = body.querySelector('#btnPreviewOpenApp');
    if (openAppBtn && absPath) openAppBtn.onclick = () => openWithSystemApp?.(absPath);
    const openBig = body.querySelector('#btnOfficeOpen');
    if (openBig && absPath) openBig.onclick = () => openWithSystemApp?.(absPath);
    return;
  }

  if (kind === 'audio' || kind === 'video') {
    const mediaUrl = activeTab.data?.mediaUrl || '';
    const absPath =
      activeTab.workspace && activeTab.relPath ? `${activeTab.workspace}/${activeTab.relPath}` : '';
    const sizeText = formatBytes(activeTab.data?.size);
    const mimeText = activeTab.data?.mimeType || kind;
    body.innerHTML = `
      <div class="rich-preview-shell">
        <div class="rich-preview-toolbar">
          <div class="rich-preview-meta">${esc(activeTab.name)}${sizeText ? ` · ${esc(sizeText)}` : ''} · ${esc(mimeText)}</div>
          <div class="rich-preview-controls">
            ${absPath ? `<button type="button" class="action-chip" id="btnPreviewOpenApp">Open in Default App</button>` : ''}
          </div>
        </div>
        <div class="rich-media-stage bg-dark scroller">
          ${
            mediaUrl
              ? kind === 'video'
                ? `<video id="richMediaPlayer" class="rich-video-player" controls preload="metadata" playsinline src="${esc(mediaUrl)}"></video>`
                : `<audio id="richMediaPlayer" class="rich-audio-player" controls preload="metadata" src="${esc(mediaUrl)}"></audio>`
              : `<div class="rich-media-fallback">${activeTab.remote ? 'Media stream unavailable (download it from the SFTP pane).' : `Local media stream unavailable.${absPath ? ' Use Open in Default App above.' : ''}`}</div>`
          }
          <div id="richMediaErr" class="rich-media-fallback" hidden>Codec or sandbox playback unsupported in this WebView. Use Open in Default App above.</div>
        </div>
      </div>
    `;
    const openAppBtn = body.querySelector('#btnPreviewOpenApp');
    if (openAppBtn && absPath) openAppBtn.onclick = () => openWithSystemApp?.(absPath);
    const player = body.querySelector('#richMediaPlayer');
    const errBox = body.querySelector('#richMediaErr');
    if (player && errBox) {
      player.onerror = () => {
        player.hidden = true;
        errBox.hidden = false;
      };
    }
    return;
  }

  if (kind === 'csv') {
    const parsed = parseDelimitedTable(content, activeTab.relPath);
    const absPath =
      activeTab.workspace && activeTab.relPath ? `${activeTab.workspace}/${activeTab.relPath}` : '';
    body.innerHTML = `
      <div class="rich-preview-shell">
        <div class="rich-preview-toolbar">
          <div class="rich-preview-meta">${esc(activeTab.name)} · ${parsed.rows.length}${parsed.truncated ? '+' : ''} rows × ${parsed.colCount} cols</div>
          <div class="rich-preview-controls">
            ${absPath ? `<button type="button" class="action-chip" id="btnPreviewOpenApp">Open in Default App</button>` : ''}
          </div>
        </div>
        ${parsed.truncated ? '<div class="notice-banner">Showing first 500 rows for fast preview.</div>' : ''}
        ${
          parsed.colCount === 0
            ? '<div class="sidebar-empty">Empty table file.</div>'
            : `<div class="db-grid-wrap rich-csv-wrap scroller">
                <table class="db-grid">
                  <thead>
                    <tr>
                      <th class="db-rownum-col">#</th>
                      ${Array.from({ length: parsed.colCount }, (_, ci) => `<th>${esc(parsed.headers[ci] ?? `Col ${ci + 1}`)}</th>`).join('')}
                    </tr>
                  </thead>
                  <tbody>
                    ${parsed.rows
                      .map(
                        (r, ri) => `
                      <tr>
                        <td class="db-rownum-col">${ri + 1}</td>
                        ${Array.from({ length: parsed.colCount }, (_, ci) => `<td class="db-cell">${esc(r[ci] ?? '')}</td>`).join('')}
                      </tr>`,
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>`
        }
      </div>
    `;
    const openAppBtn = body.querySelector('#btnPreviewOpenApp');
    if (openAppBtn && absPath) openAppBtn.onclick = () => openWithSystemApp?.(absPath);
    return;
  }

  if (kind === 'image') {
    const imgSrc = activeTab.data?.imageDataUrl || activeTab.data?.mediaUrl || '';
    if (activeTab.data?.imageTooLarge || !imgSrc) {
      const hint = activeTab.remote
        ? 'Download it from the SFTP pane to view the full image locally.'
        : 'Use "Open Tab" above to view the full image natively.';
      body.innerHTML = `
        <div class="sidebar-empty">
          <div>Image preview skipped (${formatBytes(activeTab.data?.size)} exceeds preview cap).</div>
          <div style="margin-top:6px;color:var(--sk-text-muted)">${hint}</div>
        </div>`;
      return;
    }
    body.innerHTML = `
      <div class="rich-preview-shell">
        <div class="rich-preview-toolbar">
          <div class="rich-preview-meta" id="imgMeta">${esc(activeTab.name)} · ${formatBytes(activeTab.data.size)}</div>
          <div class="rich-preview-controls">
            <button type="button" class="action-chip" data-prev-zoom="out" aria-label="Zoom out">-</button>
            <button type="button" class="action-chip" data-prev-zoom="fit">${Math.round(ps.zoom * 100)}%</button>
            <button type="button" class="action-chip" data-prev-zoom="in" aria-label="Zoom in">+</button>
            <button type="button" class="action-chip ${ps.bg === 'checker' ? 'primary' : ''}" data-prev-bg="checker">Grid</button>
            <button type="button" class="action-chip ${ps.bg === 'dark' ? 'primary' : ''}" data-prev-bg="dark">Dark</button>
            <button type="button" class="action-chip ${ps.bg === 'light' ? 'primary' : ''}" data-prev-bg="light">Light</button>
          </div>
        </div>
        <div class="rich-media-stage bg-${esc(ps.bg)} scroller">
          <img id="richPreviewImg" draggable="false" src="${esc(imgSrc)}" alt="${esc(activeTab.name)}" style="transform:scale(${ps.zoom});transform-origin:center center" />
          <div id="richImgErr" class="rich-media-fallback" hidden>Unable to load image preview${activeTab.remote ? ' (SFTP connection may have closed).' : '.'}</div>
        </div>
      </div>
    `;
    const img = body.querySelector('#richPreviewImg');
    const meta = body.querySelector('#imgMeta');
    const errBox = body.querySelector('#richImgErr');
    if (img && meta) {
      img.onload = () => {
        meta.textContent = `${activeTab.name} · ${img.naturalWidth} × ${img.naturalHeight} · ${formatBytes(activeTab.data.size)}`;
      };
    }
    if (img && errBox) {
      img.onerror = () => {
        img.hidden = true;
        errBox.hidden = false;
      };
    }
    bindMediaToolbar(body, activeTab, () => renderRichPreviewBody(activeTab, body, { openExternalUrl }));
    return;
  }

  if (kind === 'svg') {
    const svgUrl = svgToImageUrl(content);
    body.innerHTML = `
      <div class="rich-preview-shell">
        <div class="rich-preview-toolbar">
          <div class="rich-preview-meta">${esc(activeTab.name)} · SVG Preview</div>
          <div class="rich-preview-controls">
            <button type="button" class="action-chip" data-prev-zoom="out" aria-label="Zoom out">-</button>
            <button type="button" class="action-chip" data-prev-zoom="fit">${Math.round(ps.zoom * 100)}%</button>
            <button type="button" class="action-chip" data-prev-zoom="in" aria-label="Zoom in">+</button>
            <button type="button" class="action-chip ${ps.bg === 'checker' ? 'primary' : ''}" data-prev-bg="checker">Grid</button>
            <button type="button" class="action-chip ${ps.bg === 'dark' ? 'primary' : ''}" data-prev-bg="dark">Dark</button>
            <button type="button" class="action-chip ${ps.bg === 'light' ? 'primary' : ''}" data-prev-bg="light">Light</button>
          </div>
        </div>
        <div class="rich-media-stage bg-${esc(ps.bg)} scroller">
          <div class="rich-svg-box" style="transform:scale(${ps.zoom});transform-origin:center center">${svgUrl ? `<img class="rich-svg-img" src="${svgUrl}" alt="${esc(activeTab.name)}" />` : '<span class="preview-note">Empty SVG file.</span>'}</div>
        </div>
      </div>
    `;
    bindMediaToolbar(body, activeTab, () => renderRichPreviewBody(activeTab, body, { openExternalUrl }));
    return;
  }

  if (kind === 'mermaid') {
    const rendered = renderMermaidSvg(content);
    body.innerHTML = `<div class="rich-doc-shell scroller"><div class="md-doc">${rendered.html}</div></div>`;
    return;
  }

  if (kind === 'markdown') {
    body.innerHTML = `<article class="rich-doc-shell scroller"><div class="md-doc">${renderMarkdownHtml(content, { sourceLines: true })}</div></article>`;
    body.onclick = (e) => {
      const link = e.target.closest('a[data-md-link]');
      if (link) {
        e.preventDefault();
        openExternalUrl?.(link.dataset.mdLink);
        return;
      }
      const rel = e.target.closest('a[data-md-rel]');
      if (rel) {
        e.preventDefault();
        openRelativeLink?.(rel.dataset.mdRel);
      }
    };
  }
}

// ---- Split Preview Scroll Mapping ----

export function collectPreviewLineMarkers(scroller) {
  if (!scroller) return [];
  const scrollerRect = scroller.getBoundingClientRect();
  const baseTop = scroller.scrollTop - scrollerRect.top;
  const markers = [];
  let lastLine = 0;
  let lastTop = 0;
  for (const el of scroller.querySelectorAll('[data-md-line]')) {
    const line = Number(el.dataset.mdLine);
    if (!Number.isFinite(line) || line <= lastLine) continue;
    const top = Math.max(lastTop, el.getBoundingClientRect().top + baseTop);
    markers.push({ line, top });
    lastLine = line;
    lastTop = top;
  }
  return markers;
}

function buildScrollAnchors(markers, maxPreviewScroll, lineCount) {
  const anchors = [{ line: 1, top: 0 }];
  for (const m of markers) {
    if (m.line <= 1) continue;
    anchors.push(m);
  }
  const last = anchors[anchors.length - 1];
  anchors.push({
    line: Math.max((lineCount || 1) + 1, last.line + 1),
    top: Math.max(last.top, maxPreviewScroll),
  });
  return anchors;
}

/** Maps editor scroll state to preview scrollTop using source-line markers when available. */
export function computePreviewScrollTop({
  scrollTop = 0,
  maxScrollTop = 0,
  exactLine = 1,
  lineCount = 1,
  markers = [],
  maxPreviewScroll = 0,
}) {
  if (maxPreviewScroll <= 0 || scrollTop <= 0) return 0;
  if (maxScrollTop > 0 && scrollTop >= maxScrollTop - 1) return maxPreviewScroll;
  if (!markers.length) {
    const ratio = maxScrollTop > 0 ? scrollTop / maxScrollTop : 0;
    return Math.max(0, Math.min(maxPreviewScroll, ratio * maxPreviewScroll));
  }
  const anchors = buildScrollAnchors(markers, maxPreviewScroll, lineCount);
  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i];
    const b = anchors[i + 1];
    if (exactLine <= b.line || i === anchors.length - 2) {
      const t = b.line > a.line ? Math.max(0, Math.min(1, (exactLine - a.line) / (b.line - a.line))) : 0;
      return Math.max(0, Math.min(maxPreviewScroll, a.top + t * (b.top - a.top)));
    }
  }
  return maxPreviewScroll;
}

/** Inverse mapping: maps preview scrollTop back to an editor fractional line and ratio. */
export function computeEditorScrollTarget({
  previewScrollTop = 0,
  maxPreviewScroll = 0,
  lineCount = 1,
  markers = [],
}) {
  if (previewScrollTop <= 0) return { exactLine: markers.length ? 1 : null, ratio: 0 };
  const ratio = maxPreviewScroll > 0 ? Math.max(0, Math.min(1, previewScrollTop / maxPreviewScroll)) : 0;
  if (!markers.length) return { exactLine: null, ratio };
  const anchors = buildScrollAnchors(markers, maxPreviewScroll, lineCount);
  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i];
    const b = anchors[i + 1];
    if (previewScrollTop <= b.top || i === anchors.length - 2) {
      const t = b.top > a.top ? Math.max(0, Math.min(1, (previewScrollTop - a.top) / (b.top - a.top))) : 0;
      return { exactLine: a.line + t * (b.line - a.line), ratio };
    }
  }
  return { exactLine: lineCount, ratio };
}

function bindMediaToolbar(body, activeTab, rerender) {
  body.onclick = (e) => {
    const zBtn = e.target.closest('[data-prev-zoom]');
    if (zBtn) {
      const mode = zBtn.dataset.prevZoom;
      if (mode === 'in') activeTab.previewState.zoom = Math.min(4, +(activeTab.previewState.zoom + 0.25).toFixed(2));
      else if (mode === 'out') activeTab.previewState.zoom = Math.max(0.25, +(activeTab.previewState.zoom - 0.25).toFixed(2));
      else activeTab.previewState.zoom = 1;
      rerender();
      return;
    }
    const bgBtn = e.target.closest('[data-prev-bg]');
    if (bgBtn) {
      activeTab.previewState.bg = bgBtn.dataset.prevBg;
      rerender();
    }
  };
}
