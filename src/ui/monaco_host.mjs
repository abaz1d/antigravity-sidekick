// Loads the Monaco payload that scripts/build.mjs packs into dist/app.html (gzip + base64 in an inert
// <script type="text/plain">) the first time a file is opened, then hands out one shared editor.
// Nothing here touches Monaco until loadEditorRuntime() is called, so startup stays as light as before.

let runtimePromise = null;
let runtime = null;

/** VS Code's editor defaults on macOS (Menlo 12px, line height 1.5×), Dark/Light Modern. */
export const VSCODE_EDITOR_FONT = "Menlo, Monaco, 'Courier New', monospace";

export const LIGHT_UI_THEMES = new Set(['light', 'solarized-light', 'warm-ivory']);

export function currentThemeKind() {
  const el = typeof document !== 'undefined' ? document.documentElement : null;
  const t = el?.dataset?.theme || '';
  if (t === 'black') return 'black';
  if (LIGHT_UI_THEMES.has(t) || el?.dataset?.themeMode === 'light') return 'light';
  return 'dark';
}

export function currentThemeKey() {
  const el = typeof document !== 'undefined' ? document.documentElement : null;
  return `${currentThemeKind()}:${el?.dataset?.theme || ''}:${el?.dataset?.themeMode || ''}`;
}

function decodeBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function getEditorRuntime() {
  return runtime;
}

export function loadEditorRuntime() {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    const el = document.getElementById('skMonacoPayload');
    if (!el?.textContent) throw new Error('Editor payload missing from bundle');
    if (typeof DecompressionStream === 'undefined') throw new Error('DecompressionStream unsupported');
    const stream = new Blob([decodeBase64(el.textContent.trim())]).stream().pipeThrough(new DecompressionStream('gzip'));
    const text = await new Response(stream).text();
    el.textContent = ''; // release the packed copy
    const marker = '\n/*__SK_ASSETS__*/\n';
    const cut = text.indexOf(marker);
    const code = cut >= 0 ? text.slice(0, cut) : text;
    const assets = cut >= 0 ? JSON.parse(text.slice(cut + marker.length)) : null;
    // No web worker: Monaco runs its small editor worker in-process (diff/links/word suggestions)
    globalThis.MonacoEnvironment = {
      getWorker() {
        throw new Error('Sidekick runs the Monaco editor worker in-process');
      },
    };
    const script = document.createElement('script');
    script.textContent = code;
    document.head.appendChild(script);
    script.remove();
    if (typeof globalThis.__skMonacoBoot !== 'function') throw new Error('Editor runtime failed to start');
    runtime = globalThis.__skMonacoBoot(assets);
    delete globalThis.__skMonacoBoot;
    return runtime;
  })();
  runtimePromise.catch(() => {
    runtimePromise = null;
  });
  return runtimePromise;
}
