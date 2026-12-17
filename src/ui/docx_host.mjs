// In-process .docx viewer (docx-preview + jszip, ~170 KB packed once). Needs no LibreOffice, no network and no
// Microsoft Office: the document is parsed in the UI and drawn as paged HTML. scripts/build.mjs packs the library into
// dist/app.html as gzip+base64 inside an inert <script type="text/plain" id="skDocxPayload">; nothing touches it until
// the first .docx is opened (same pattern as the PDF and Monaco payloads).

import { fileLimits } from '../file_limits.mjs';

export const DOCX_ZOOM_MIN = 0.5;
export const DOCX_ZOOM_MAX = 3;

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

export function clampDocxZoom(z) {
  const n = Number(z);
  if (!Number.isFinite(n)) return 1;
  return Math.min(DOCX_ZOOM_MAX, Math.max(DOCX_ZOOM_MIN, n));
}

export function loadDocxRuntime() {
  if (globalThis.__skDocx?.renderAsync) return Promise.resolve(globalThis.__skDocx);
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    const el = document.getElementById('skDocxPayload');
    if (!el?.textContent) throw new Error('Word viewer payload missing from bundle');
    if (typeof DecompressionStream === 'undefined') throw new Error('DecompressionStream unsupported');
    const stream = new Blob([decodeBase64(el.textContent.trim())]).stream().pipeThrough(new DecompressionStream('gzip'));
    const code = await new Response(stream).text();
    el.textContent = '';
    const script = document.createElement('script');
    script.textContent = code;
    document.head.appendChild(script);
    script.remove();
    const lib = globalThis.__skDocx;
    if (!lib?.renderAsync) throw new Error('Word viewer failed to start');
    return lib;
  })();
  runtimePromise.catch(() => {
    runtimePromise = null;
  });
  return runtimePromise;
}

/**
 * Renders the .docx at `url` into `host`. Resolves to { host, getZoom, setZoom, destroy }.
 * Page breaks, headers/footers, tables, lists, images, footnotes and styles are rendered by docx-preview;
 * macros, comments and tracked-change metadata are ignored.
 */
export async function mountDocxViewer(host, url, { zoom = 1, maxBytes = fileLimits.get().docxMaxBytes } = {}) {
  pruneDetachedViewers();
  const lib = await loadDocxRuntime();
  const res = await fetch(url);
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).trim().slice(0, 300);
    } catch {
      // body unavailable
    }
    throw new Error(detail || `Document request failed (HTTP ${res.status})`);
  }
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new Error('Document is too large to preview inline (limit: Settings → Files & Preview)');
  const data = await res.arrayBuffer();
  if (!host.isConnected) throw new Error('Preview closed');

  const doc = host.ownerDocument;
  const scroller = doc.createElement('div');
  scroller.className = 'rich-docx-scroll';
  const styles = doc.createElement('div');
  const pages = doc.createElement('div');
  pages.className = 'rich-docx-pages';
  scroller.append(styles, pages);
  host.textContent = '';
  host.appendChild(scroller);

  await lib.renderAsync(data, pages, styles, {
    className: 'docx',
    inWrapper: true,
    breakPages: true,
    ignoreWidth: false,
    ignoreHeight: false,
    ignoreFonts: true, // embedded fonts would need blob: fonts, which the host may refuse; fall back to system fonts
    useBase64URL: true, // data: URLs for images (blob: could be blocked by the host CSP)
    renderHeaders: true,
    renderFooters: true,
    renderFootnotes: true,
    renderEndnotes: true,
    experimental: false,
  });

  let current = clampDocxZoom(zoom);
  const apply = () => {
    pages.style.zoom = String(current);
  };
  apply();

  const viewer = {
    host,
    getZoom: () => current,
    setZoom(z) {
      current = clampDocxZoom(z);
      apply();
      return current;
    },
    destroy() {
      liveViewers.delete(viewer);
      scroller.remove();
    },
  };
  liveViewers.add(viewer);
  return viewer;
}
