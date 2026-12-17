// Lightweight in-app PDF viewer. The host's sandboxed WebView can't be relied on to show the native PDF plugin
// (<embed>/<iframe> are blocked by its CSP/sandbox), so pages are drawn to canvases with pdf.js instead.
// scripts/build.mjs packs pdf.js (parser + in-process "fake worker", no Web Worker needed) into dist/app.html as
// gzip+base64 inside an inert <script type="text/plain" id="skPdfPayload">. Nothing here touches it until the first PDF
// is opened, so startup cost stays unchanged (same pattern as the Monaco payload).

import { fileLimits } from '../file_limits.mjs';

export const PDF_ZOOM_MIN = 0.5;
export const PDF_ZOOM_MAX = 4;

let runtimePromise = null;
// Viewers whose DOM was replaced (tab switched/closed) can't tell us; they're reclaimed the next time a PDF is opened.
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

export function loadPdfRuntime() {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    if (globalThis.__skPdfjs) return globalThis.__skPdfjs;
    const el = document.getElementById('skPdfPayload');
    if (!el?.textContent) throw new Error('PDF viewer payload missing from bundle');
    if (typeof DecompressionStream === 'undefined') throw new Error('DecompressionStream unsupported');
    const stream = new Blob([decodeBase64(el.textContent.trim())]).stream().pipeThrough(new DecompressionStream('gzip'));
    const code = await new Response(stream).text();
    el.textContent = ''; // release the packed copy
    const script = document.createElement('script');
    script.textContent = code;
    document.head.appendChild(script);
    script.remove();
    const pdfjs = globalThis.__skPdfjs;
    if (!pdfjs?.getDocument) throw new Error('PDF viewer failed to start');
    return pdfjs;
  })();
  runtimePromise.catch(() => {
    runtimePromise = null;
  });
  return runtimePromise;
}

/**
 * Shows the PDF with the browser's own viewer in an <iframe> (the lightest option, and it has text selection,
 * search and print for free). Rejects when the host blocks it (CSP violation) or it never loads, so callers can
 * fall back to the canvas viewer. A sandbox that silently refuses the PDF plugin can't be detected from here;
 * the toolbar toggle covers that case.
 */
export function mountNativePdf(host, url, { timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    let origin = '';
    try {
      origin = new URL(url).origin;
    } catch {
      // relative or malformed URL: match any blocked frame instead
    }
    const doc = host.ownerDocument;
    const iframe = doc.createElement('iframe');
    iframe.className = 'rich-pdf-frame';
    iframe.title = 'PDF preview';
    let done = false;
    let timer = 0;
    const cleanup = () => {
      clearTimeout(timer);
      doc.removeEventListener('securitypolicyviolation', onViolation);
    };
    const fail = (msg) => {
      if (done) return;
      done = true;
      cleanup();
      iframe.remove();
      reject(new Error(msg));
    };
    function onViolation(e) {
      if (!/^(frame|child|object|default)-src/.test(String(e.effectiveDirective || ''))) return;
      if (origin && !String(e.blockedURI || '').startsWith(origin)) return;
      fail('blocked by the host content security policy');
    }
    timer = setTimeout(() => fail('the browser PDF viewer did not load'), timeoutMs);
    iframe.addEventListener('load', () => {
      // a CSP-blocked frame can fire load too; give the violation event a moment to win
      setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve({
          destroy() {
            iframe.src = 'about:blank';
            iframe.remove();
          },
        });
      }, 250);
    });
    doc.addEventListener('securitypolicyviolation', onViolation);
    host.textContent = '';
    host.appendChild(iframe);
    iframe.src = url;
  });
}

const PDF_MODE_KEY = 'sidekick.pdfViewer';

/**
 * 'canvas' (pdf.js, default) or 'native' (browser viewer). The native plugin renders a blank page inside
 * Antigravity's sandboxed frame without raising any error, so it is opt-in via the toolbar toggle.
 */
export function readPdfMode() {
  try {
    return globalThis.localStorage?.getItem(PDF_MODE_KEY) === 'native' ? 'native' : 'canvas';
  } catch {
    return 'canvas';
  }
}

export function savePdfMode(mode) {
  try {
    globalThis.localStorage?.setItem(PDF_MODE_KEY, mode === 'canvas' ? 'canvas' : 'native');
  } catch {
    // storage unavailable in this WebView; the choice just won't persist
  }
}

export function clampPdfZoom(z) {
  const n = Number(z);
  if (!Number.isFinite(n)) return 1;
  return Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, Math.round(n * 100) / 100));
}

/**
 * Fetches the PDF from `url` and draws it into `host` (a scrollable element). Pages are laid out as placeholders
 * and only rasterized while near the viewport; far-away canvases are released to keep memory low.
 * Resolves to { numPages, setZoom, getZoom, destroy }.
 */
export async function mountPdfViewer(host, url, { zoom = 1, onPage, maxBytes = fileLimits.get().pdfMaxBytes } = {}) {
  pruneDetachedViewers();
  const pdfjs = await loadPdfRuntime();
  const res = await fetch(url);
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).trim().slice(0, 300);
    } catch {
      // body unavailable
    }
    throw new Error(detail || `PDF request failed (HTTP ${res.status})`);
  }
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new Error('PDF is too large to preview inline (limit: Settings → Files & Preview)');
  const data = new Uint8Array(await res.arrayBuffer());
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  if (!host.isConnected) {
    doc.destroy();
    throw new Error('Preview closed');
  }

  const numPages = doc.numPages;
  const first = await doc.getPage(1);
  const v1 = first.getViewport({ scale: 1 });
  const sizes = Array.from({ length: numPages }, () => ({ w: v1.width, h: v1.height }));
  const pages = [];
  let curZoom = clampPdfZoom(zoom);
  let scale = 1;
  let gen = 0;
  let raf = 0;
  let destroyed = false;

  host.textContent = '';
  const list = document.createElement('div');
  list.className = 'rich-pdf-pages';
  host.appendChild(list);
  for (let i = 0; i < numPages; i++) {
    const el = document.createElement('div');
    el.className = 'rich-pdf-page';
    el.dataset.page = String(i + 1);
    list.appendChild(el);
    pages.push({ el, canvas: null, task: null, rendering: false });
  }

  const computeScale = () => {
    const avail = Math.max(120, (host.clientWidth || 600) - 24);
    return (avail / sizes[0].w) * curZoom;
  };

  const layout = () => {
    scale = computeScale();
    for (let i = 0; i < numPages; i++) {
      pages[i].el.style.width = `${Math.floor(sizes[i].w * scale)}px`;
      pages[i].el.style.height = `${Math.floor(sizes[i].h * scale)}px`;
    }
  };

  const release = (p) => {
    try {
      p.task?.cancel();
    } catch {
      // already finished
    }
    p.task = null;
    if (p.canvas) {
      p.canvas.width = 0;
      p.canvas.height = 0;
      p.canvas.remove();
      p.canvas = null;
    }
  };

  const renderPage = async (i) => {
    const p = pages[i];
    if (p.canvas || p.rendering) return;
    p.rendering = true;
    const myGen = gen;
    try {
      const page = await doc.getPage(i + 1);
      if (destroyed || myGen !== gen) return;
      const base = page.getViewport({ scale: 1 });
      if (Math.abs(base.width - sizes[i].w) > 0.5 || Math.abs(base.height - sizes[i].h) > 0.5) {
        sizes[i] = { w: base.width, h: base.height };
        p.el.style.width = `${Math.floor(base.width * scale)}px`;
        p.el.style.height = `${Math.floor(base.height * scale)}px`;
      }
      const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale: scale * dpr });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      const task = page.render({ canvas, viewport });
      p.task = task;
      await task.promise;
      if (destroyed || myGen !== gen) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }
      p.el.appendChild(canvas);
      p.canvas = canvas;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException' && !destroyed && myGen === gen) {
        p.el.classList.add('is-error');
        p.el.textContent = 'Failed to render this page';
      }
    } finally {
      p.rendering = false;
      p.task = null;
    }
  };

  const update = () => {
    raf = 0;
    if (destroyed) return;
    const hr = host.getBoundingClientRect();
    const near = hr.height * 0.75 + 200;
    const far = hr.height * 2.5 + 600;
    let current = 1;
    for (let i = 0; i < numPages; i++) {
      const r = pages[i].el.getBoundingClientRect();
      if (r.bottom < hr.top - far || r.top > hr.bottom + far) {
        if (pages[i].canvas || pages[i].task) release(pages[i]);
        continue;
      }
      if (r.bottom >= hr.top + 40 && current === 1 && r.top <= hr.top + hr.height * 0.4) current = i + 1;
      if (r.bottom >= hr.top - near && r.top <= hr.bottom + near) renderPage(i);
    }
    onPage?.(current, numPages);
  };
  const schedule = () => {
    if (!raf && !destroyed) raf = requestAnimationFrame(update);
  };

  const relayout = () => {
    gen++;
    for (const p of pages) {
      release(p);
      p.rendering = false;
      p.el.classList.remove('is-error');
      p.el.textContent = '';
    }
    layout();
    schedule();
  };

  layout();
  host.addEventListener('scroll', schedule, { passive: true });
  let lastWidth = host.clientWidth;
  const ro =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          const w = host.clientWidth;
          if (Math.abs(w - lastWidth) < 8) return;
          lastWidth = w;
          const ratio = host.scrollHeight ? host.scrollTop / host.scrollHeight : 0;
          relayout();
          host.scrollTop = ratio * host.scrollHeight;
        })
      : null;
  ro?.observe(host);
  schedule();

  const viewer = {
    host,
    numPages,
    getZoom: () => curZoom,
    setZoom(z) {
      const next = clampPdfZoom(z);
      if (next === curZoom) return curZoom;
      const ratio = host.scrollHeight ? host.scrollTop / host.scrollHeight : 0;
      curZoom = next;
      relayout();
      host.scrollTop = ratio * host.scrollHeight;
      return curZoom;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      liveViewers.delete(viewer);
      if (raf) cancelAnimationFrame(raf);
      host.removeEventListener('scroll', schedule);
      ro?.disconnect();
      for (const p of pages) release(p);
      try {
        doc.destroy();
      } catch {
        // already destroyed
      }
    },
  };
  liveViewers.add(viewer);
  return viewer;
}
