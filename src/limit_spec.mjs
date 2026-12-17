// Shared helpers for the user-configurable limits (API client, database, files): range clamping and a small cached
// store, so a limit is read from the persisted settings at use time without re-reading the settings file per call.

/** Clamp a numeric setting to { min, max }; missing or unusable input falls back to spec.def. */
export function clampToSpec(value, spec) {
  if (value === null || value === undefined || value === '') return spec.def;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return spec.def;
  return Math.min(spec.max, Math.max(spec.min, n));
}

/**
 * Resolved limits that follow the persisted settings. `resolve(settings)` maps settings to the limits; the owner
 * points the store at its settings with setSource(() => settings). Until then (and in tests) the defaults apply.
 * Results are cached for ttlMs because callers sit in hot paths (one lookup per database cell, say).
 */
export function createLimitsStore(resolve, { ttlMs = 1000 } = {}) {
  const defaults = resolve({});
  let source = null;
  let cached = defaults;
  let at = 0;
  return {
    setSource(fn) {
      source = typeof fn === 'function' ? fn : null;
      cached = defaults;
      at = 0;
    },
    get() {
      if (!source) return defaults;
      const now = Date.now();
      if (now - at > ttlMs) {
        try {
          cached = resolve(source());
        } catch {
          cached = defaults;
        }
        at = now;
      }
      return cached;
    },
  };
}
