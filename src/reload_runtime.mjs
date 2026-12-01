import * as nodeModule from 'node:module';
import { MessageChannel } from 'node:worker_threads';

const HOT_RELOAD_KEY = Symbol.for('sidekick.hotReloadState');
const SRC_DIR_URL = new URL('./', import.meta.url).href;
const RUNTIME_URL = import.meta.url;
const LOADER_URL = new URL('./reload_loader.mjs', import.meta.url).href;
const SERVER_ENTRY_URL = new URL('./server.mjs', import.meta.url).href;

function getHotReloadState() {
  if (!globalThis[HOT_RELOAD_KEY]) {
    globalThis[HOT_RELOAD_KEY] = {
      generation: 0,
      hookInstalled: false,
      loaderPort: null,
    };
  }
  return globalThis[HOT_RELOAD_KEY];
}

export function shouldVersionModuleUrl(url, { srcDirUrl = SRC_DIR_URL } = {}) {
  if (!url || !url.startsWith('file://') || !url.startsWith(srcDirUrl)) return false;
  if (url === RUNTIME_URL || url === LOADER_URL) return false;
  if (url.includes('?skgen=') || url.includes('&skgen=')) return false;
  return true;
}

export function appendGenerationToUrl(url, generation) {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}skgen=${generation}`;
}

export function canReloadInProcess() {
  return (
    typeof nodeModule.registerHooks === 'function' ||
    typeof nodeModule.register === 'function'
  );
}

export function ensureReloadHooks() {
  const state = getHotReloadState();
  if (state.hookInstalled) return true;

  if (typeof nodeModule.registerHooks === 'function') {
    nodeModule.registerHooks({
      resolve(specifier, context, nextResolve) {
        const resolved = nextResolve(specifier, context);
        if (state.generation > 0 && shouldVersionModuleUrl(resolved?.url)) {
          return { ...resolved, url: appendGenerationToUrl(resolved.url, state.generation) };
        }
        return resolved;
      },
    });
    state.hookInstalled = true;
    return true;
  }

  if (typeof nodeModule.register === 'function') {
    const channel = new MessageChannel();
    channel.port1.unref?.();
    state.loaderPort = channel.port1;
    nodeModule.register(LOADER_URL, {
      parentURL: import.meta.url,
      data: {
        port: channel.port2,
        srcDirUrl: SRC_DIR_URL,
        runtimeUrl: RUNTIME_URL,
        loaderUrl: LOADER_URL,
      },
      transferList: [channel.port2],
    });
    state.hookInstalled = true;
    return true;
  }

  return false;
}

/**
 * Load a fresh ESM evaluation of src/server.mjs (and all src/*.mjs dependencies) in-process.
 * Restores the previous generation counter if importing the updated files fails.
 */
export async function loadFreshServerModule() {
  if (!ensureReloadHooks()) {
    throw new Error('Node.js module reload hooks are unavailable in this runtime.');
  }
  const state = getHotReloadState();
  const prevGen = state.generation;
  const nextGen = prevGen + 1;
  state.generation = nextGen;
  if (state.loaderPort) {
    state.loaderPort.postMessage({ generation: nextGen });
  }
  try {
    const mod = await import(appendGenerationToUrl(SERVER_ENTRY_URL, nextGen));
    if (typeof mod?.createSidekickServer !== 'function') {
      throw new Error('Reloaded server module did not export createSidekickServer');
    }
    return { mod, generation: nextGen };
  } catch (err) {
    state.generation = prevGen;
    if (state.loaderPort) {
      state.loaderPort.postMessage({ generation: prevGen });
    }
    throw err;
  }
}
