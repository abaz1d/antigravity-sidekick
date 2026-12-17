// Database limits that can be changed in Settings → Database (ranges and defaults live here, shared by the
// Settings schema and the connection code).
import { clampToSpec, createLimitsStore } from './limit_spec.mjs';

export const DB_LIMIT_SPECS = Object.freeze({
  dbStatementTimeoutSeconds: Object.freeze({ min: 1, max: 300, def: 15 }),
  dbConnectTimeoutSeconds: Object.freeze({ min: 1, max: 60, def: 8 }),
  dbIdleDisconnectMinutes: Object.freeze({ min: 1, max: 120, def: 5 }),
  // Results return through a 1 MiB channel (see MAX_PAYLOAD_BYTES in db.mjs), which bounds the useful maximum.
  dbMaxCellChars: Object.freeze({ min: 200, max: 10000, def: 2000 }),
});

export function resolveDbLimits(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const S = DB_LIMIT_SPECS;
  return {
    statementTimeoutMs: clampToSpec(s.dbStatementTimeoutSeconds, S.dbStatementTimeoutSeconds) * 1000,
    connectTimeoutMs: clampToSpec(s.dbConnectTimeoutSeconds, S.dbConnectTimeoutSeconds) * 1000,
    idleDisconnectMs: clampToSpec(s.dbIdleDisconnectMinutes, S.dbIdleDisconnectMinutes) * 60 * 1000,
    maxCellChars: clampToSpec(s.dbMaxCellChars, S.dbMaxCellChars),
  };
}

/** Live limits: the server points this at its settings, the defaults apply until then. */
export const dbLimits = createLimitsStore(resolveDbLimits);
