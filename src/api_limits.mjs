// Limits of the API client that can be changed in Settings → API Client.
// One source of truth shared by the Settings schema (UI), the server and the request executor, so a bound
// is never written twice and the UI check can never disagree with the server check.

const KB = 1024;
const MB = 1024 * 1024;

/** Allowed range and default of each numeric API client setting (keys match the persisted settings). */
export const API_LIMIT_SPECS = Object.freeze({
  // File picked in the request editor: sent inline (base64) through the MCP call, so the ceiling stays modest.
  apiInlineUploadMb: Object.freeze({ min: 1, max: 16, def: 4 }),
  // File attached by workspace-relative path: read from disk by the server.
  apiPathUploadMb: Object.freeze({ min: 1, max: 100, def: 20 }),
  apiTimeoutSeconds: Object.freeze({ min: 1, max: 120, def: 30 }),
  // Response bodies travel back through the MCP result, which is capped at 1 MiB in total.
  apiResponsePreviewKb: Object.freeze({ min: 64, max: 512, def: 256 }),
});

export const API_FOLLOW_REDIRECTS_DEFAULT = true;

function clampToSpec(value, spec) {
  if (value === null || value === undefined || value === '') return spec.def;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return spec.def;
  return Math.min(spec.max, Math.max(spec.min, n));
}

/** Clamp one numeric API setting to its range; invalid input falls back to the default. */
export function clampApiLimit(key, value) {
  const spec = API_LIMIT_SPECS[key];
  return spec ? clampToSpec(value, spec) : value;
}

/** Turn persisted settings into the byte / millisecond limits the executor uses. */
export function resolveApiLimits(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  return {
    inlineUploadBytes: clampApiLimit('apiInlineUploadMb', s.apiInlineUploadMb) * MB,
    pathUploadBytes: clampApiLimit('apiPathUploadMb', s.apiPathUploadMb) * MB,
    timeoutMs: clampApiLimit('apiTimeoutSeconds', s.apiTimeoutSeconds) * 1000,
    maxTimeoutMs: API_LIMIT_SPECS.apiTimeoutSeconds.max * 1000,
    responsePreviewBytes: clampApiLimit('apiResponsePreviewKb', s.apiResponsePreviewKb) * KB,
    followRedirects:
      typeof s.apiFollowRedirects === 'boolean' ? s.apiFollowRedirects : API_FOLLOW_REDIRECTS_DEFAULT,
  };
}

export const DEFAULT_API_LIMITS = Object.freeze(resolveApiLimits({}));
