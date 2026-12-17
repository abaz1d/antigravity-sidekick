import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';

function formatApproxRowsShort(n) {
  if (n == null || n < 0) return '';
  if (n >= 1_000_000) return `~${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `~${(n / 1_000).toFixed(1)}K`;
  return `~${n}`;
}

/**
 * Builds an interactive column-anchored ERD layout directly from schema_diagram JSON.
 * Produces an SVG edge layer (preserving `.mmd-svg` + `.erd-edge` selectors) and
 * positioned HTML table card descriptors (`[data-erd-table]`) plus a standalone SVG exporter.
 */
export function buildInteractiveErd(erd, opts = {}) {
  const rawTables = Array.isArray(erd?.tables) ? erd.tables : [];
  const rawRels = Array.isArray(erd?.relations) ? erd.relations : [];
  if (!rawTables.length) return null;

  const selectedSchemas = new Set(rawTables.map((t) => t.schema || ''));
  const nameCounts = new Map();
  for (const t of rawTables) nameCounts.set(t.name, (nameCounts.get(t.name) || 0) + 1);
  const qualify = selectedSchemas.size > 1 || [...nameCounts.values()].some((n) => n > 1);
  const keyOf = (sch, name) => (qualify && sch ? `${sch}.${name}` : name);

  const entities = new Map();
  for (const t of rawTables) {
    const key = keyOf(t.schema, t.name);
    entities.set(key, {
      key,
      schema: t.schema || '',
      name: t.name,
      approxRows: t.approxRows ?? null,
      columns: (t.columns || []).map((c) => ({
        name: String(c.name || ''),
        type: String(c.type || 'text'),
        pk: Boolean(c.pk),
        fk: false,
        fkTargets: [],
      })),
    });
  }

  const allRels = [];
  for (const r of rawRels) {
    const fromKey = keyOf(r.fromSchema, r.from);
    const toKey = keyOf(r.toSchema, r.to);
    if (!entities.has(fromKey) || !entities.has(toKey)) continue;
    const fromCols = Array.isArray(r.fromColumns) && r.fromColumns.length
      ? r.fromColumns
      : String(r.label || '').split(',').map((s) => s.trim()).filter(Boolean);
    const toCols = Array.isArray(r.toColumns) && r.toColumns.length
      ? r.toColumns
      : r.toColumn
        ? [r.toColumn]
        : [];
    const fromCol = fromCols[0] || '';
    const toEnt = entities.get(toKey);
    const toCol = toCols[0] || toEnt.columns.find((c) => c.pk)?.name || toEnt.columns[0]?.name || '';

    const fromEnt = entities.get(fromKey);
    for (const fc of fromCols) {
      const colObj = fromEnt.columns.find((c) => c.name === fc);
      if (colObj) {
        colObj.fk = true;
        colObj.fkTargets.push({ toKey, toCol: toCols[0] || toCol, inferred: Boolean(r.inferred) });
      }
    }

    allRels.push({
      from: fromKey,
      to: toKey,
      fromCol,
      toCol,
      label: r.label || fromCol || 'fk',
      inferred: Boolean(r.inferred),
    });
  }

  // Optional filtering: 1-hop neighborhood around focusTable, or hide isolated tables
  const focusTable = opts.focusTable && entities.has(opts.focusTable) ? opts.focusTable : '';
  const focus1Hop = Boolean(opts.focus1Hop && focusTable);
  const hideIsolated = Boolean(opts.hideIsolated);

  const adjAll = new Map([...entities.keys()].map((k) => [k, new Set()]));
  for (const r of allRels) {
    if (r.from !== r.to) {
      adjAll.get(r.from)?.add(r.to);
      adjAll.get(r.to)?.add(r.from);
    }
  }

  let visibleKeys = [...entities.keys()];
  if (focus1Hop) {
    const keep = new Set([focusTable, ...(adjAll.get(focusTable) || [])]);
    visibleKeys = visibleKeys.filter((k) => keep.has(k));
  } else if (hideIsolated) {
    const withRel = visibleKeys.filter((k) => (adjAll.get(k)?.size || 0) > 0);
    if (withRel.length > 0) visibleKeys = withRel;
  }

  const visibleSet = new Set(visibleKeys);
  const rels = allRels.filter((r) => visibleSet.has(r.from) && visibleSet.has(r.to));

  // Sugiyama-style topological ranking on visible subgraph
  const adj = new Map(visibleKeys.map((k) => [k, new Set()]));
  const childrenOf = new Map(visibleKeys.map((k) => [k, new Set()]));
  const parentsOf = new Map(visibleKeys.map((k) => [k, new Set()]));
  for (const r of rels) {
    if (r.from !== r.to) {
      adj.get(r.from).add(r.to);
      adj.get(r.to).add(r.from);
      childrenOf.get(r.from).add(r.to);
      parentsOf.get(r.to).add(r.from);
    }
  }

  const connectedNames = visibleKeys.filter((k) => adj.get(k).size > 0);
  const isolatedNames = visibleKeys.filter((k) => adj.get(k).size === 0);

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

  const maxCols = Math.max(3, Math.min(5, Math.ceil(Math.sqrt(visibleKeys.length))));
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
  for (let pass = 0; pass < 2; pass++) {
    const idxMap = new Map();
    for (const rk of sortedRanks) layerMap.get(rk).forEach((n, i) => idxMap.set(n, i));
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

  const gridRows = [];
  for (const rk of sortedRanks) {
    const nodes = layerMap.get(rk);
    for (let i = 0; i < nodes.length; i += maxCols) gridRows.push(nodes.slice(i, i + maxCols));
  }
  for (let i = 0; i < isolatedNames.length; i += maxCols) {
    gridRows.push(isolatedNames.slice(i, i + maxCols));
  }

  const colsMode = opts.colsMode === 'keys' ? 'keys' : 'all';
  const expandedTables = opts.expandedTables instanceof Set ? opts.expandedTables : new Set();
  const MAX_ATTRS = 14;
  const boxW = 240;
  const headH = 30;
  const rowH = 22;
  const footH = 24;
  const gapX = 140;
  const pad = 42;

  const visibleColumnsFor = (ent) => {
    const expanded = expandedTables.has(ent.key);
    if (expanded) {
      return {
        shown: ent.columns,
        hiddenCount: 0,
        canExpand: true,
        expanded: true,
      };
    }
    if (colsMode === 'keys') {
      const keys = ent.columns.filter((c) => c.pk || c.fk);
      return {
        shown: keys,
        hiddenCount: Math.max(0, ent.columns.length - keys.length),
        canExpand: ent.columns.length > keys.length,
        expanded: false,
      };
    }
    const shown = ent.columns.slice(0, MAX_ATTRS);
    return {
      shown,
      hiddenCount: Math.max(0, ent.columns.length - shown.length),
      canExpand: ent.columns.length > MAX_ATTRS,
      expanded: false,
    };
  };

  const boxHeight = (ent) => {
    const info = visibleColumnsFor(ent);
    const rowsCount = Math.max(1, info.shown.length);
    const hasFoot = info.hiddenCount > 0 || info.expanded;
    return headH + 4 + rowsCount * rowH + (hasFoot ? footH : 4);
  };

  const rowHeights = gridRows.map((rowNames) =>
    Math.max(...rowNames.map((n) => boxHeight(entities.get(n))), headH + rowH + 8),
  );

  const prelimCell = new Map();
  gridRows.forEach((rowNames, rIdx) => rowNames.forEach((n, cIdx) => prelimCell.set(n, { row: rIdx, col: cIdx })));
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
  const rowGaps = corridorTraffic.map((cnt) => Math.max(64, Math.min(168, 52 + cnt * 12)));

  const rowTops = [];
  const rowBottoms = [];
  let accY = pad;
  for (let r = 0; r < gridRows.length; r++) {
    rowTops.push(accY);
    rowBottoms.push(accY + rowHeights[r]);
    accY += rowHeights[r] + (rowGaps[r] ?? 64);
  }

  const colsUsed = Math.max(1, ...gridRows.map((r) => r.length));
  const pos = new Map();
  const colYByTable = new Map();
  let maxW = pad * 2 + colsUsed * boxW + Math.max(0, colsUsed - 1) * gapX;
  const maxH = (rowBottoms[rowBottoms.length - 1] || pad) + pad;

  gridRows.forEach((rowNames, rIdx) => {
    rowNames.forEach((n, cIdx) => {
      const ent = entities.get(n);
      const x = pad + cIdx * (boxW + gapX);
      const y = rowTops[rIdx];
      const h = boxHeight(ent);
      const colInfo = visibleColumnsFor(ent);
      pos.set(n, { x, y, w: boxW, h, cx: x + boxW / 2, cy: y + h / 2, col: cIdx, row: rIdx, colInfo });

      const yMap = new Map();
      colInfo.shown.forEach((c, idx) => {
        yMap.set(c.name, y + headH + 4 + idx * rowH + rowH / 2);
      });
      colYByTable.set(n, yMap);
    });
  });

  const anchorY = (tableKey, colName) => {
    const p = pos.get(tableKey);
    if (!p) return 0;
    const yMap = colYByTable.get(tableKey);
    if (colName && yMap?.has(colName)) return yMap.get(colName);
    return p.y + p.h - 14;
  };

  let extraRight = 0;
  const sameColSlot = new Map();
  const selfSlot = new Map();
  const edgePaths = [];
  const edgeLabels = [];
  const edgeGeom = [];
  const placedLabels = [];

  const rectsOverlap = (r1, r2, margin = 4) =>
    r1.x - margin < r2.x + r2.w &&
    r1.x + r1.w + margin > r2.x &&
    r1.y - margin < r2.y + r2.h &&
    r1.y + r1.h + margin > r2.y;
  const allBoxes = [...pos.values()];

  const pickLabelSpot = (candidates, text) => {
    if (!text) return null;
    const lblText = text.length > 22 ? `${text.slice(0, 21)}…` : text;
    const w = Math.min(150, lblText.length * 6.4 + 14);
    const h = 18;
    let best = null;
    let bestScore = Infinity;
    for (const c of candidates) {
      for (const dy of [0, -14, 14, -28, 28]) {
        const rect = { x: c.x - w / 2, y: c.y + dy - h / 2, w, h };
        let hits = 0;
        for (const b of allBoxes) if (rectsOverlap(rect, b, 3)) hits += 10;
        for (const l of placedLabels) if (rectsOverlap(rect, l, 3)) hits += 3;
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

  rels.forEach((r, idx) => {
    const a = pos.get(r.from);
    const b = pos.get(r.to);
    if (!a || !b) return;

    const y1 = anchorY(r.from, r.fromCol);
    const y2 = anchorY(r.to, r.toCol);
    const relAttrs = `data-erd-edge="${esc(r.from)}" data-erd-edge-to="${esc(r.to)}" data-erd-from-col="${esc(r.fromCol)}" data-erd-to-col="${esc(r.toCol)}"`;
    const cls = `erd-edge${r.inferred ? ' is-inferred' : ''}`;
    const strokeAttr = r.inferred ? ' stroke-dasharray="5 3"' : '';

    if (r.from === r.to) {
      const sIdx = selfSlot.get(r.from) || 0;
      selfSlot.set(r.from, sIdx + 1);
      const sx = a.x + a.w;
      const loopW = 28 + sIdx * 14;
      if (a.col === colsUsed - 1) extraRight = Math.max(extraRight, loopW + 96);
      const yEnd = y2 === y1 ? Math.min(a.y + a.h - 10, y1 + 16) : y2;
      const d = `M ${sx} ${y1} C ${sx + loopW} ${y1}, ${sx + loopW} ${yEnd}, ${sx} ${yEnd}`;
      edgePaths.push(
        `<g class="${cls}" ${relAttrs}><path d="${d}" fill="none" stroke="var(--sk-text-muted)" stroke-width="1.5"${strokeAttr} marker-start="url(#sk-er-many-start)" marker-end="url(#sk-er-one)" /></g>`,
      );
      edgeGeom.push({ d, r });
      const spot = pickLabelSpot([{ x: sx + loopW + 34, y: (y1 + yEnd) / 2 }], r.label);
      if (spot) {
        edgeLabels.push(
          `<g class="${cls}" ${relAttrs}><rect x="${spot.x - spot.w / 2}" y="${spot.y - spot.h / 2}" width="${spot.w}" height="${spot.h}" rx="4" fill="var(--sk-sidebar-bg)" stroke="var(--sk-border-strong)" /><text x="${spot.x}" y="${spot.y + 3.5}" text-anchor="middle" font-size="10" fill="var(--sk-text-muted)">${esc(spot.lblText)}</text></g>`,
        );
      }
      return;
    }

    let d;
    let labelCands;
    if (a.col !== b.col) {
      const leftToRight = a.col < b.col;
      const x1 = leftToRight ? a.x + a.w : a.x;
      const x2 = leftToRight ? b.x : b.x + b.w;
      const span = Math.abs(x2 - x1);
      const dir = leftToRight ? 1 : -1;
      const pull = Math.max(44, Math.min(140, span * 0.45)) + ((idx % 3) - 1) * 8;
      d = `M ${x1} ${y1} C ${x1 + dir * pull} ${y1}, ${x2 - dir * pull} ${y2}, ${x2} ${y2}`;
      labelCands = [
        { x: (x1 + x2) / 2, y: (y1 + y2) / 2 },
        { x: x1 + (x2 - x1) * 0.35, y: y1 + (y2 - y1) * 0.35 },
        { x: x1 + (x2 - x1) * 0.65, y: y1 + (y2 - y1) * 0.65 },
      ];
    } else {
      // Same column: route smoothly into the column's right gutter
      const sKey = `${a.col}`;
      const slot = sameColSlot.get(sKey) || 0;
      sameColSlot.set(sKey, slot + 1);
      const x1 = a.x + a.w;
      const x2 = b.x + b.w;
      const gutterOffset = 28 + (slot % 5) * 16;
      const gx = x1 + gutterOffset;
      if (a.col === colsUsed - 1) extraRight = Math.max(extraRight, gutterOffset + 86);
      d = `M ${x1} ${y1} C ${gx + 22} ${y1}, ${gx + 22} ${y2}, ${x2} ${y2}`;
      labelCands = [
        { x: gx + 14, y: (y1 + y2) / 2 },
        { x: gx + 14, y: y1 + (y2 - y1) * 0.35 },
      ];
    }

    edgePaths.push(
      `<g class="${cls}" ${relAttrs}><path d="${d}" fill="none" stroke="var(--sk-text-muted)" stroke-width="1.5"${strokeAttr} marker-start="url(#sk-er-many-start)" marker-end="url(#sk-er-one)" /></g>`,
    );
    edgeGeom.push({ d, r });

    if (r.label) {
      const spot = pickLabelSpot(labelCands, r.label);
      if (spot) {
        edgeLabels.push(
          `<g class="${cls}" ${relAttrs}><rect x="${spot.x - spot.w / 2}" y="${spot.y - spot.h / 2}" width="${spot.w}" height="${spot.h}" rx="4" fill="var(--sk-sidebar-bg)" stroke="var(--sk-border-strong)" /><text x="${spot.x}" y="${spot.y + 3.5}" text-anchor="middle" font-size="10" fill="var(--sk-text-muted)">${esc(spot.lblText)}</text></g>`,
        );
      }
    }
  });

  maxW += extraRight;
  const searchQuery = String(opts.searchQuery || '').trim().toLowerCase();

  const svgHtml = `<svg class="mmd-svg db-erd-edges" viewBox="0 0 ${maxW} ${maxH}" width="${maxW}" height="${maxH}" role="img" aria-label="Entity relationship diagram edges">
    <defs>
      <marker id="sk-er-one" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto">
        <path d="M 6 1 L 6 9" stroke="var(--sk-text-muted)" stroke-width="1.6" fill="none" />
      </marker>
      <marker id="sk-er-many-start" viewBox="0 0 12 12" refX="2" refY="6" markerWidth="8" markerHeight="8" orient="auto">
        <path d="M 11 6 L 2 2 M 11 6 L 2 6 M 11 6 L 2 10" stroke="var(--sk-text-muted)" stroke-width="1.5" fill="none" />
      </marker>
    </defs>
    ${edgePaths.join('')}${edgeLabels.join('')}
  </svg>`;

  const nodesHtml = visibleKeys
    .map((key) => {
      const ent = entities.get(key);
      const p = pos.get(key);
      const { shown, hiddenCount, canExpand, expanded } = p.colInfo;
      const isMatch = Boolean(
        searchQuery &&
          (ent.name.toLowerCase().includes(searchQuery) ||
            ent.schema.toLowerCase().includes(searchQuery) ||
            ent.columns.some((c) => c.name.toLowerCase().includes(searchQuery))),
      );
      const rowsHtml = shown.length
        ? shown
            .map((c) => {
              const colHit = searchQuery && c.name.toLowerCase().includes(searchQuery);
              const badge = c.pk
                ? '<span class="db-erd-key is-pk" title="Primary key">PK</span>'
                : c.fk
                  ? '<span class="db-erd-key is-fk" title="Foreign key">FK</span>'
                  : '<span class="db-erd-key is-col" aria-hidden="true"></span>';
              const targetHint = c.fk && c.fkTargets.length
                ? ` → ${c.fkTargets.map((t) => `${t.toKey}${t.toCol ? `.${t.toCol}` : ''}`).join(', ')}`
                : '';
              return `<div class="db-erd-col-row ${c.pk ? 'is-pk' : ''} ${c.fk ? 'is-fk' : ''} ${colHit ? 'is-search-hit' : ''}" data-erd-col="${esc(c.name)}" title="${esc(`${c.name} (${c.type})${targetHint}`)}">
                ${badge}
                <span class="db-erd-col-name">${esc(c.name)}</span>
                <span class="db-erd-col-type">${esc(c.type)}</span>
              </div>`;
            })
            .join('')
        : `<div class="db-erd-col-empty">${colsMode === 'keys' ? 'No PK/FK columns' : '(no columns)'}</div>`;

      const footHtml =
        hiddenCount > 0 || expanded
          ? `<button type="button" class="db-erd-node-more" data-erd-expand="${esc(ent.key)}" title="${expanded ? 'Collapse columns' : 'Show all columns'}">${expanded ? 'Show fewer columns' : `+${hiddenCount} more ${colsMode === 'keys' ? 'columns' : 'columns'}`}</button>`
          : '';
      const countText = formatApproxRowsShort(ent.approxRows);

      return `<div class="db-erd-node${isMatch ? ' is-search-match' : ''}" data-erd-table="${esc(ent.key)}" style="left:${p.x}px;top:${p.y}px;width:${p.w}px">
        <div class="db-erd-node-head">
          <span class="db-erd-node-icon" aria-hidden="true">${ci('table')}</span>
          <span class="db-erd-node-title" title="${esc(ent.key)}">${esc(ent.name)}</span>
          ${qualify && ent.schema ? `<span class="db-erd-node-schema">${esc(ent.schema)}</span>` : ''}
          ${countText ? `<span class="db-erd-node-rows" title="Approximate row count">${esc(countText)}</span>` : ''}
          <button type="button" class="db-erd-node-open" data-erd-open-table="${esc(ent.key)}" data-erd-schema="${esc(ent.schema)}" data-erd-name="${esc(ent.name)}" title="Open ${esc(ent.key)} Data" aria-label="Open ${esc(ent.key)} Data">${ci('link-external')}</button>
        </div>
        <div class="db-erd-node-cols">${rowsHtml}</div>
        ${footHtml}
      </div>`;
    })
    .join('');

  // Standalone SVG builder for Copy SVG export (includes entity boxes + column labels + edges)
  const buildExportSvg = (theme = 'dark') => {
    const isLight = theme === 'light';
    const pal = isLight
      ? {
          bg: '#f4f5f7',
          card: '#ffffff',
          head: '#eceef2',
          stroke: '#c8cfd9',
          title: '#09090b',
          col: '#27272a',
          type: '#525866',
          pk: '#2563eb',
          fk: '#b45309',
        }
      : {
          bg: '#111214',
          card: '#16181c',
          head: '#1b1e24',
          stroke: '#313640',
          title: '#fafafa',
          col: '#d4d4d8',
          type: '#939aa6',
          pk: '#3b82f6',
          fk: '#f59e0b',
        };
    const boxSvgs = visibleKeys
      .map((key) => {
        const ent = entities.get(key);
        const p = pos.get(key);
        const { shown } = p.colInfo;
        const rows = shown
          .map((c, idx) => {
            const ry = p.y + headH + 17 + idx * rowH;
            const prefix = c.pk ? 'PK ' : c.fk ? 'FK ' : '';
            const color = c.pk ? pal.pk : c.fk ? pal.fk : pal.col;
            return `<text x="${p.x + 10}" y="${ry}" font-family="ui-monospace,monospace" font-size="11" fill="${color}">${esc(`${prefix}${c.name}`.slice(0, 24))}</text><text x="${p.x + p.w - 10}" y="${ry}" text-anchor="end" font-family="ui-monospace,monospace" font-size="10" fill="${pal.type}">${esc(c.type.slice(0, 12))}</text>`;
          })
          .join('');
        return `<g data-erd-table="${esc(ent.key)}"><rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="6" fill="${pal.card}" stroke="${pal.stroke}" stroke-width="1.2" /><rect x="${p.x}" y="${p.y}" width="${p.w}" height="${headH}" rx="6" fill="${pal.head}" stroke="${pal.stroke}" stroke-width="1" /><text x="${p.x + 10}" y="${p.y + 19}" font-family="sans-serif" font-size="12" font-weight="600" fill="${pal.title}">${esc(ent.key.slice(0, 28))}</text>${rows}</g>`;
      })
      .join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${maxW} ${maxH}" width="${maxW}" height="${maxH}" style="background:${pal.bg}">${edgePaths.join('')}${boxSvgs}${edgeLabels.join('')}</svg>`;
  };

  return {
    width: maxW,
    height: maxH,
    visibleCount: visibleKeys.length,
    totalVisibleRelations: rels.length,
    entities,
    allRels,
    pos,
    svgHtml,
    nodesHtml,
    buildExportSvg,
  };
}
