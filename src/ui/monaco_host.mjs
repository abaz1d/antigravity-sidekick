// Loads the Monaco payload that scripts/build.mjs packs into dist/runtime/monaco.gz the first time a file is opened
// (see runtime_payload.mjs), then hands out one shared editor.
// Nothing here touches Monaco until loadEditorRuntime() is called, so startup stays as light as before.

import { loadRuntimeText } from './runtime_payload.mjs';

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

export function getEditorRuntime() {
  return runtime;
}

export function loadEditorRuntime() {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    const text = await loadRuntimeText('skMonacoPayload', 'monaco', 'Editor');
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
