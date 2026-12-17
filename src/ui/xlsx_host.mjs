// In-process .xlsx/.xlsm/.xltx viewer (jszip, ~28 KB packed once). Needs no LibreOffice, no network and no
// Microsoft Excel: worksheets are parsed in the UI and rendered with the shared .db-grid table. scripts/build.mjs
// packs jszip into dist/app.html as gzip+base64 inside <script type="text/plain" id="skXlsxPayload">; nothing
// touches it until the first spreadsheet is opened.
import { fileLimits } from '../file_limits.mjs';
import { esc } from '../highlight.mjs';

export const XLSX_MAX_ROWS = 1000;
export const XLSX_MAX_COLS = 100;

let runtimePromise = null;
const liveViewers = new Set();

function pruneDetachedViewers() {
  for (const v of [...liveViewers]) if (!v.host.isConnected) v.destroy();
}

function decodeBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function loadXlsxRuntime() {
  if (globalThis.__skJszip?.loadAsync) return Promise.resolve(globalThis.__skJszip);
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    const el = document.getElementById('skXlsxPayload');
    if (!el?.textContent) throw new Error('Excel viewer payload missing from bundle');
    if (typeof DecompressionStream === 'undefined') throw new Error('DecompressionStream unsupported');
    const stream = new Blob([decodeBase64(el.textContent.trim())]).stream().pipeThrough(new DecompressionStream('gzip'));
    const code = await new Response(stream).text();
    el.textContent = '';
    const script = document.createElement('script');
    script.textContent = code;
    document.head.appendChild(script);
    script.remove();
    const lib = globalThis.__skJszip;
    if (!lib?.loadAsync) throw new Error('Excel viewer failed to start');
    return lib;
  })();
  runtimePromise.catch(() => {
    runtimePromise = null;
  });
  return runtimePromise;
}

export function colIndexToLetters(idx) {
  let n = idx;
  let out = '';
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

export function parseCellRef(ref) {
  const m = /^([A-Za-z]+)(\d+)$/.exec(String(ref || '').trim());
  if (!m) return null;
  const letters = m[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return { col: col - 1, row: Number.parseInt(m[2], 10) - 1 };
}

function parseXml(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('Invalid XML inside spreadsheet');
  }
  return doc;
}

function byLocalName(root, localName) {
  const out = [];
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    if (all[i].localName === localName) out.push(all[i]);
  }
  return out;
}

function firstChildLocal(parent, localName) {
  for (let n = parent.firstElementChild; n; n = n.nextElementSibling) {
    if (n.localName === localName) return n;
  }
  return null;
}

function extractRichText(container) {
  if (!container) return '';
  const parts = [];
  for (let n = container.firstElementChild; n; n = n.nextElementSibling) {
    if (n.localName === 't') parts.push(n.textContent || '');
    else if (n.localName === 'r') {
      const t = firstChildLocal(n, 't');
      if (t) parts.push(t.textContent || '');
    }
  }
  return parts.length > 0 ? parts.join('') : container.textContent || '';
}

function attrLocal(el, name) {
  if (el.hasAttribute(name)) return el.getAttribute(name);
  for (let i = 0; i < el.attributes.length; i++) {
    if (el.attributes[i].localName === name) return el.attributes[i].value;
  }
  return null;
}

function findZipEntry(zip, path) {
  const clean = path.replace(/^\/+/, '');
  const exact = zip.file(clean);
  if (exact) return exact;
  const lower = clean.toLowerCase();
  for (const key of Object.keys(zip.files)) {
    if (!zip.files[key].dir && key.toLowerCase() === lower) return zip.file(key);
  }
  return null;
}

const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const TIME_ONLY_FMT_IDS = new Set([18, 19, 20, 21, 45, 46, 47]);

function isDateFormatCode(code) {
  if (!code) return false;
  // Strip quoted literals, escaped chars, and bracketed locale/color tags before inspecting tokens
  const stripped = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '');
  return /[ymdhis]/i.test(stripped);
}

function isTimeOnlyFormatCode(code) {
  if (!code) return false;
  const stripped = code
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '');
  return /[hs]/i.test(stripped) && !/[yd]/i.test(stripped);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatExcelDate(serial, { date1904 = false, timeOnly = false } = {}) {
  if (!Number.isFinite(serial)) return String(serial);
  const whole = Math.trunc(serial);
  const frac = Math.abs(serial - whole);
  const totalSeconds = Math.round(frac * 86400);
  const hh = Math.floor(totalSeconds / 3600) % 24;
  const mm = Math.floor((totalSeconds % 3600) / 60);
  const ss = totalSeconds % 60;
  const timeStr = ss ? `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}` : `${pad2(hh)}:${pad2(mm)}`;
  if (timeOnly || (serial > 0 && serial < 1)) return timeStr;

  let ms;
  if (date1904) {
    ms = Date.UTC(1904, 0, 1) + whole * 86400000;
  } else {
    // Excel's 1900 calendar treats 1900 as a leap year (serial 60 = 1900-02-29)
    const adj = whole > 60 ? whole - 1 : whole;
    ms = Date.UTC(1899, 11, 31) + adj * 86400000;
  }
  const d = new Date(ms);
  const dateStr = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  return totalSeconds > 0 ? `${dateStr} ${timeStr}` : dateStr;
}

function resolveTarget(baseDir, target) {
  const clean = String(target || '').replace(/^\/+/, '');
  if (!clean) return '';
  if (target.startsWith('/')) return clean;
  const parts = [...(baseDir ? baseDir.split('/') : []), ...clean.split('/')];
  const out = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') out.pop();
    else out.push(p);
  }
  return out.join('/');
}

/**
 * Parses an OOXML spreadsheet (.xlsx/.xlsm/.xltx) ArrayBuffer/Uint8Array into lazy per-sheet tables.
 * Resolves to { sheets: [{ name, load() }] } where load() returns { name, rows, colCount, rowCount, truncatedRows, truncatedCols }.
 */
export async function parseXlsxBuffer(data, { JSZip = globalThis.__skJszip, maxRows = XLSX_MAX_ROWS, maxCols = XLSX_MAX_COLS } = {}) {
  if (!JSZip?.loadAsync) throw new Error('Excel parser runtime not loaded');
  const zip = await JSZip.loadAsync(data);

  const wbEntry = findZipEntry(zip, 'xl/workbook.xml');
  if (!wbEntry) throw new Error('Invalid workbook (missing xl/workbook.xml)');
  const wbDoc = parseXml(await wbEntry.async('string'));
  const wbPr = byLocalName(wbDoc, 'workbookPr')[0];
  const date1904 = wbPr ? ['1', 'true'].includes((wbPr.getAttribute('date1904') || '').toLowerCase()) : false;

  const relsEntry = findZipEntry(zip, 'xl/_rels/workbook.xml.rels');
  const relTargets = new Map();
  if (relsEntry) {
    const relsDoc = parseXml(await relsEntry.async('string'));
    for (const rel of byLocalName(relsDoc, 'Relationship')) {
      const id = rel.getAttribute('Id');
      const target = rel.getAttribute('Target');
      const type = rel.getAttribute('Type') || '';
      if (id && target && (!type || type.endsWith('/worksheet'))) {
        relTargets.set(id, resolveTarget('xl', target));
      }
    }
  }

  const sheetSpecs = [];
  const wbSheets = byLocalName(wbDoc, 'sheet');
  for (let i = 0; i < wbSheets.length; i++) {
    const el = wbSheets[i];
    const name = el.getAttribute('name') || `Sheet ${i + 1}`;
    const rid = attrLocal(el, 'id');
    const path = (rid && relTargets.get(rid)) || `xl/worksheets/sheet${i + 1}.xml`;
    if (findZipEntry(zip, path)) sheetSpecs.push({ name, path });
  }
  if (sheetSpecs.length === 0) {
    const fallbackPaths = Object.keys(zip.files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort();
    for (let i = 0; i < fallbackPaths.length; i++) {
      sheetSpecs.push({ name: `Sheet ${i + 1}`, path: fallbackPaths[i] });
    }
  }
  if (sheetSpecs.length === 0) throw new Error('Workbook has no readable worksheets');

  const sharedStrings = [];
  const sstEntry = findZipEntry(zip, 'xl/sharedStrings.xml');
  if (sstEntry) {
    const sstDoc = parseXml(await sstEntry.async('string'));
    for (const si of byLocalName(sstDoc, 'si')) {
      sharedStrings.push(extractRichText(si));
    }
  }

  const customNumFmts = new Map();
  const cellXfFmtIds = [];
  const stylesEntry = findZipEntry(zip, 'xl/styles.xml');
  if (stylesEntry) {
    const stylesDoc = parseXml(await stylesEntry.async('string'));
    for (const nf of byLocalName(stylesDoc, 'numFmt')) {
      const id = Number.parseInt(nf.getAttribute('numFmtId') || '', 10);
      const code = nf.getAttribute('formatCode') || '';
      if (Number.isFinite(id)) customNumFmts.set(id, code);
    }
    const cellXfs = byLocalName(stylesDoc, 'cellXfs')[0];
    if (cellXfs) {
      for (let n = cellXfs.firstElementChild; n; n = n.nextElementSibling) {
        if (n.localName === 'xf') {
          const id = Number.parseInt(n.getAttribute('numFmtId') || '0', 10);
          cellXfFmtIds.push(Number.isFinite(id) ? id : 0);
        }
      }
    }
  }

  const formatCellValue = (cellEl) => {
    const t = cellEl.getAttribute('t') || '';
    if (t === 'inlineStr') return extractRichText(firstChildLocal(cellEl, 'is'));
    const vEl = firstChildLocal(cellEl, 'v');
    const vText = vEl ? vEl.textContent || '' : '';
    if (t === 's') {
      const idx = Number.parseInt(vText, 10);
      return Number.isFinite(idx) ? (sharedStrings[idx] ?? '') : '';
    }
    if (t === 'b') return vText === '1' || vText.toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
    if (t === 'str' || t === 'e') return vText;
    if (vText === '') return '';

    const sAttr = cellEl.getAttribute('s');
    if (sAttr !== null) {
      const xfIdx = Number.parseInt(sAttr, 10);
      const fmtId = Number.isFinite(xfIdx) ? cellXfFmtIds[xfIdx] : undefined;
      if (fmtId !== undefined) {
        const customCode = customNumFmts.get(fmtId);
        const isDate = BUILTIN_DATE_FMT_IDS.has(fmtId) || isDateFormatCode(customCode);
        if (isDate) {
          const num = Number(vText);
          if (Number.isFinite(num)) {
            const timeOnly = TIME_ONLY_FMT_IDS.has(fmtId) || isTimeOnlyFormatCode(customCode);
            return formatExcelDate(num, { date1904, timeOnly });
          }
        }
      }
    }
    return vText;
  };

  const cache = new Map();
  const sheets = sheetSpecs.map((spec, sheetIdx) => ({
    name: spec.name,
    async load() {
      if (cache.has(sheetIdx)) return cache.get(sheetIdx);
      const entry = findZipEntry(zip, spec.path);
      if (!entry) throw new Error(`Missing worksheet ${spec.name}`);
      const sheetDoc = parseXml(await entry.async('string'));
      const sheetData = byLocalName(sheetDoc, 'sheetData')[0];
      const rows = [];
      let maxColSeen = -1;
      let truncatedRows = false;
      let truncatedCols = false;

      if (sheetData) {
        let nextRow = 0;
        for (let rEl = sheetData.firstElementChild; rEl; rEl = rEl.nextElementSibling) {
          if (rEl.localName !== 'row') continue;
          const rAttr = Number.parseInt(rEl.getAttribute('r') || '', 10);
          const rowIdx = Number.isFinite(rAttr) && rAttr > 0 ? rAttr - 1 : nextRow;
          nextRow = rowIdx + 1;
          if (rowIdx >= maxRows) {
            truncatedRows = true;
            break;
          }
          while (rows.length <= rowIdx) rows.push([]);
          const rowArr = rows[rowIdx];

          let nextCol = 0;
          for (let cEl = rEl.firstElementChild; cEl; cEl = cEl.nextElementSibling) {
            if (cEl.localName !== 'c') continue;
            const parsedRef = parseCellRef(cEl.getAttribute('r'));
            const colIdx = parsedRef ? parsedRef.col : nextCol;
            nextCol = colIdx + 1;
            if (colIdx >= maxCols) {
              truncatedCols = true;
              continue;
            }
            const val = formatCellValue(cEl);
            if (val !== '') {
              rowArr[colIdx] = val;
              if (colIdx > maxColSeen) maxColSeen = colIdx;
            }
          }
        }
      }

      // Trim trailing completely empty rows so empty trailing formatting doesn't inflate the grid
      while (rows.length > 0 && rows[rows.length - 1].length === 0) rows.pop();

      const colCount = maxColSeen + 1;
      const result = {
        name: spec.name,
        rows,
        colCount,
        rowCount: rows.length,
        truncatedRows,
        truncatedCols,
      };
      cache.set(sheetIdx, result);
      return result;
    },
  }));

  return { sheets };
}

function renderSheetTable(stage, sheet, { maxRows, maxCols }) {
  const notice =
    sheet.truncatedRows || sheet.truncatedCols
      ? `<div class="notice-banner">Showing first ${sheet.truncatedRows ? `${maxRows} rows` : 'rows'}${sheet.truncatedRows && sheet.truncatedCols ? ' and ' : ''}${sheet.truncatedCols ? `${maxCols} columns` : ''} for fast preview.</div>`
      : '';
  if (sheet.colCount === 0 && sheet.rowCount === 0) {
    stage.innerHTML = `${notice}<div class="sidebar-empty">Empty worksheet.</div>`;
    return;
  }
  const headCells = Array.from({ length: sheet.colCount }, (_, ci) => `<th>${colIndexToLetters(ci)}</th>`).join('');
  const bodyRows = sheet.rows
    .map(
      (r, ri) =>
        `<tr><td class="db-rownum-col">${ri + 1}</td>${Array.from({ length: sheet.colCount }, (_, ci) => `<td class="db-cell">${esc(r[ci] ?? '')}</td>`).join('')}</tr>`,
    )
    .join('');
  stage.innerHTML = `${notice}<div class="db-grid-wrap rich-csv-wrap scroller"><table class="db-grid"><thead><tr><th class="db-rownum-col">#</th>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`;
}

/**
 * Fetches and renders an OOXML spreadsheet at `url` into `host`.
 * Resolves to { host, getSheetCount, getActiveSheet, setSheet, destroy }.
 */
export async function mountXlsxViewer(
  host,
  url,
  { maxBytes = fileLimits.get().xlsxMaxBytes, maxRows = XLSX_MAX_ROWS, maxCols = XLSX_MAX_COLS, initialSheet = 0, onSheetChange } = {},
) {
  pruneDetachedViewers();
  const JSZip = await loadXlsxRuntime();
  const res = await fetch(url);
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).trim().slice(0, 300);
    } catch {
      // body unavailable
    }
    throw new Error(detail || `Spreadsheet request failed (HTTP ${res.status})`);
  }
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new Error('Spreadsheet is too large to preview inline (limit: Settings → Files & Preview)');
  const data = await res.arrayBuffer();
  if (data.byteLength > maxBytes) throw new Error('Spreadsheet is too large to preview inline (limit: Settings → Files & Preview)');
  if (!host.isConnected) throw new Error('Preview closed');

  const workbook = await parseXlsxBuffer(data, { JSZip, maxRows, maxCols });
  if (!host.isConnected) throw new Error('Preview closed');

  const doc = host.ownerDocument;
  const wrap = doc.createElement('div');
  wrap.className = 'rich-xlsx-wrap';
  const gridStage = doc.createElement('div');
  gridStage.className = 'rich-xlsx-grid';

  let sheetBar = null;
  if (workbook.sheets.length > 1) {
    sheetBar = doc.createElement('div');
    sheetBar.className = 'rich-xlsx-sheets scroller';
    sheetBar.setAttribute('role', 'tablist');
    sheetBar.setAttribute('aria-label', 'Worksheets');
    workbook.sheets.forEach((s, idx) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'action-chip';
      btn.dataset.sheetIdx = String(idx);
      btn.setAttribute('role', 'tab');
      btn.textContent = s.name;
      btn.onclick = () => {
        void selectSheet(idx);
      };
      sheetBar.appendChild(btn);
    });
  }

  wrap.append(gridStage);
  if (sheetBar) wrap.append(sheetBar);
  host.textContent = '';
  host.appendChild(wrap);

  let activeIdx = Math.max(0, Math.min(workbook.sheets.length - 1, initialSheet | 0));
  let destroyed = false;

  const updateTabButtons = () => {
    if (!sheetBar) return;
    const btns = sheetBar.querySelectorAll('[data-sheet-idx]');
    for (const btn of btns) {
      const isCur = Number(btn.dataset.sheetIdx) === activeIdx;
      btn.classList.toggle('primary', isCur);
      btn.setAttribute('aria-selected', isCur ? 'true' : 'false');
    }
  };

  async function selectSheet(idx) {
    if (destroyed) return;
    const clamped = Math.max(0, Math.min(workbook.sheets.length - 1, idx | 0));
    activeIdx = clamped;
    updateTabButtons();
    const parsed = await workbook.sheets[clamped].load();
    if (destroyed || !host.isConnected || activeIdx !== clamped) return;
    renderSheetTable(gridStage, parsed, { maxRows, maxCols });
    onSheetChange?.({
      index: clamped,
      name: parsed.name,
      sheetCount: workbook.sheets.length,
      rowCount: parsed.rowCount,
      colCount: parsed.colCount,
      truncatedRows: parsed.truncatedRows,
      truncatedCols: parsed.truncatedCols,
    });
  }

  await selectSheet(activeIdx);

  const viewer = {
    host,
    getSheetCount: () => workbook.sheets.length,
    getActiveSheet: () => activeIdx,
    setSheet: (idx) => selectSheet(idx),
    destroy() {
      destroyed = true;
      liveViewers.delete(viewer);
      wrap.remove();
    },
  };
  liveViewers.add(viewer);
  return viewer;
}
