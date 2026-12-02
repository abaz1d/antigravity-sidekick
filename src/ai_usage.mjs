// AI token usage from Antigravity's local conversation transcripts
// (~/.gemini/antigravity/brain/<conversation>/.system_generated/logs/transcript.jsonl).
// Every model step records input_tokens (new input), cache_read_tokens and output_tokens.
//
// Cheap by design: transcripts are append-only, so each file is read once and afterwards only from the
// last consumed byte. Per-conversation daily sums are persisted in the plugin data dir, which also keeps
// the history if Antigravity later deletes a conversation. Nothing runs unless the UI asks for a snapshot,
// and a scan never blocks: snapshots return the numbers known so far plus scan progress.
import { mkdir, open, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { loadConversationIndex } from './workspace.mjs';

const CACHE_FILE = 'ai_usage_cache.json';
const CACHE_VERSION = 1;
const CHUNK = 8 * 1024 * 1024;
const RESCAN_MS = 8000;
const DEFAULT_BRAIN_DIR = join(homedir(), '.gemini', 'antigravity', 'brain');

const mem = {
  cache: null,
  cachePath: '',
  scanning: null,
  progress: { done: 0, total: 0 },
  lastScanEnd: 0,
  scannedOnce: false,
  skipped: 0,
};

const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

export function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Reads `"key":123` from a JSON line without parsing it. Escaped copies inside strings (`\"key\":`) never match. */
export function readNumber(line, key) {
  const needle = `"${key}":`;
  const at = line.indexOf(needle);
  if (at < 0) return null;
  let j = at + needle.length;
  while (line.charCodeAt(j) === 32) j++;
  let n = 0;
  let any = false;
  for (; j < line.length; j++) {
    const d = line.charCodeAt(j) - 48;
    if (d < 0 || d > 9) break;
    n = n * 10 + d;
    any = true;
  }
  return any ? n : null;
}

function readCreatedAt(line) {
  const needle = '"created_at":"';
  const at = line.indexOf(needle);
  if (at < 0) return null;
  const end = line.indexOf('"', at + needle.length);
  if (end < 0) return null;
  const ms = Date.parse(line.slice(at + needle.length, end));
  return Number.isFinite(ms) ? ms : null;
}

/** → { day, input, cache, output, step } for a transcript line that carries token counts, else null. */
export function parseUsageLine(line, fallbackMs = Date.now()) {
  if (line.length < 20) return null;
  const input = readNumber(line, 'input_tokens');
  if (input === null) return null;
  return {
    day: dayKey(readCreatedAt(line) ?? fallbackMs),
    input,
    cache: readNumber(line, 'cache_read_tokens') ?? 0,
    output: readNumber(line, 'output_tokens') ?? 0,
    step: readNumber(line, 'step_index'),
  };
}

function addUsage(entry, u) {
  // A repeated or older step index means the same step was written again: count it once.
  if (u.step !== null) {
    if (u.step <= entry.maxStep) {
      mem.skipped++;
      return;
    }
    entry.maxStep = u.step;
  }
  const d = (entry.days[u.day] ||= [0, 0, 0, 0]);
  d[0] += u.input;
  d[1] += u.cache;
  d[2] += u.output;
  d[3] += 1;
}

async function scanTranscript(file, prev, st) {
  let entry = prev && st.size >= prev.offset ? { ...prev, days: { ...prev.days } } : { offset: 0, maxStep: -1, days: {} };
  entry.size = st.size;
  entry.mtimeMs = st.mtimeMs;
  if (st.size === entry.offset) return entry;
  const fallbackMs = st.mtimeMs;
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let pos = entry.offset;
    let carry = Buffer.alloc(0);
    while (pos < st.size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, st.size - pos), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : Buffer.from(buf.subarray(0, bytesRead));
      const lastNl = data.lastIndexOf(10);
      if (lastNl < 0) {
        carry = data;
        continue;
      }
      carry = Buffer.from(data.subarray(lastNl + 1));
      for (const line of data.toString('utf8', 0, lastNl).split('\n')) {
        const u = parseUsageLine(line, fallbackMs);
        if (u) addUsage(entry, u);
      }
      await yieldToLoop();
    }
    entry.offset = pos - carry.length;
    if (carry.length) {
      // A final line without trailing newline: consume it only if it is complete JSON.
      const text = carry.toString('utf8');
      try {
        JSON.parse(text);
        const u = parseUsageLine(text, fallbackMs);
        if (u) addUsage(entry, u);
        entry.offset = pos;
      } catch {
        // still being written; picked up next time
      }
    }
  } finally {
    await fh.close();
  }
  return entry;
}

async function loadCache(dataDir) {
  const cachePath = join(dataDir, CACHE_FILE);
  if (mem.cache && mem.cachePath === cachePath) return mem.cache;
  let cache = { version: CACHE_VERSION, convs: {} };
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8'));
    if (parsed?.version === CACHE_VERSION && parsed.convs && typeof parsed.convs === 'object') cache = parsed;
  } catch {
    // first run or unreadable cache: rebuild
  }
  mem.cache = cache;
  mem.cachePath = cachePath;
  return cache;
}

async function persistCache(dataDir) {
  try {
    await mkdir(dataDir, { recursive: true });
    const tmp = `${mem.cachePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(mem.cache));
    await rename(tmp, mem.cachePath);
  } catch {
    // best effort
  }
}

async function transcriptPathFor(dir) {
  const logDir = join(dir, '.system_generated', 'logs');
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    try {
      const st = await stat(join(logDir, name));
      if (st.isFile()) return { file: join(logDir, name), st };
    } catch {
      // try the next name
    }
  }
  return null;
}

async function runScan(dataDir, brainDir) {
  const cache = await loadCache(dataDir);
  let names = [];
  try {
    names = (await readdir(brainDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    names = [];
  }
  const todo = [];
  for (const id of names) {
    const found = await transcriptPathFor(join(brainDir, id));
    if (!found) continue;
    const prev = cache.convs[id];
    if (prev && prev.size === found.st.size && prev.mtimeMs === found.st.mtimeMs) continue;
    todo.push({ id, ...found });
  }
  mem.progress = { done: 0, total: todo.length };
  let sincePersist = 0;
  for (const item of todo) {
    try {
      cache.convs[item.id] = await scanTranscript(item.file, cache.convs[item.id], item.st);
    } catch {
      // unreadable transcript: skip it this round
    }
    mem.progress.done++;
    if (++sincePersist >= 25) {
      sincePersist = 0;
      await persistCache(dataDir);
    }
    await yieldToLoop();
  }
  if (todo.length) await persistCache(dataDir);
}

function startScan(dataDir, brainDir) {
  if (mem.scanning) return mem.scanning;
  mem.scanning = runScan(dataDir, brainDir)
    .catch(() => {})
    .finally(() => {
      mem.scanning = null;
      mem.lastScanEnd = Date.now();
      mem.scannedOnce = true;
    });
  return mem.scanning;
}

// ---- aggregation ----------------------------------------------------------------------------
const emptyTotals = () => ({ input: 0, cache: 0, output: 0, steps: 0, conversations: 0 });

function normPath(p) {
  return String(p || '').replace(/[\\/]+$/, '');
}

function convMatchesRoot(roots, root) {
  const r = normPath(root);
  return (roots || []).some((c) => {
    const cc = normPath(c);
    return cc === r || cc.startsWith(r + sep) || cc.startsWith(`${r}/`);
  });
}

function daysAgoKey(n, now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - n);
  return dayKey(d.getTime());
}

export function aggregate(convs, index, { root = '', now = new Date() } = {}) {
  const starts = { today: daysAgoKey(0, now), week: daysAgoKey(6, now), month: daysAgoKey(29, now), all: '' };
  const make = () => ({ today: emptyTotals(), week: emptyTotals(), month: emptyTotals(), all: emptyTotals() });
  const scoped = make();
  const global = make();
  const dailyKeys = Array.from({ length: 14 }, (_, i) => daysAgoKey(13 - i, now));
  const daily = new Map(dailyKeys.map((k) => [k, { day: k, tokens: 0, steps: 0 }]));
  const top = [];
  for (const [id, entry] of Object.entries(convs)) {
    const meta = index.get(id);
    const inScope = !root || (meta && convMatchesRoot(meta.roots, root));
    const seen = { today: false, week: false, month: false, all: false };
    let monthFresh = 0;
    let monthSteps = 0;
    for (const [day, v] of Object.entries(entry.days || {})) {
      for (const range of Object.keys(starts)) {
        if (starts[range] && day < starts[range]) continue;
        for (const [bucket, on] of [[global, true], [scoped, inScope]]) {
          if (!on) continue;
          const t = bucket[range];
          t.input += v[0];
          t.cache += v[1];
          t.output += v[2];
          t.steps += v[3];
        }
        seen[range] = true;
      }
      if (inScope) {
        const slot = daily.get(day);
        if (slot) {
          slot.tokens += v[0] + v[2];
          slot.steps += v[3];
        }
        if (day >= starts.month) {
          monthFresh += v[0] + v[2];
          monthSteps += v[3];
        }
      }
    }
    for (const range of Object.keys(starts)) {
      if (!seen[range]) continue;
      global[range].conversations++;
      if (inScope) scoped[range].conversations++;
    }
    if (inScope && monthSteps > 0) {
      top.push({ id, title: (meta?.title || '').trim() || id.slice(0, 8), tokens: monthFresh, steps: monthSteps });
    }
  }
  top.sort((a, b) => b.tokens - a.tokens);
  return { scoped, global, daily: [...daily.values()], top: top.slice(0, 5) };
}

/**
 * root '' → all conversations. With a workspace root → only conversations of that project
 * (plus the global numbers for context).
 */
export async function aiUsageSnapshot({ dataDir, root = '', brainDir = DEFAULT_BRAIN_DIR, indexOptions } = {}) {
  const cache = await loadCache(dataDir);
  if (!mem.scanning && Date.now() - mem.lastScanEnd > RESCAN_MS) startScan(dataDir, brainDir);
  const index = await loadConversationIndex(indexOptions);
  // Conversation folders are stored as real paths (symlinks resolved), so compare against the real workspace path.
  const realRoot = root ? await realpath(root).catch(() => root) : '';
  const agg = aggregate(cache.convs, index, { root: realRoot });
  const steps = agg.global.all.steps;
  return {
    at: Date.now(),
    ready: mem.scannedOnce,
    scanning: Boolean(mem.scanning),
    progress: { ...mem.progress },
    scope: root ? { kind: 'project', root, name: basename(normPath(root)) || root } : { kind: 'global', root: '', name: 'All projects' },
    ranges: agg.scoped,
    ...(root ? { global: agg.global } : {}),
    daily: agg.daily,
    top: agg.top,
    indexAvailable: index.size > 0,
    stats: { steps, skipped: mem.skipped, conversations: Object.keys(cache.convs).length },
  };
}

/** Test helper: forget in-memory state (the on-disk cache is separate). */
export function resetAiUsageForTests() {
  mem.cache = null;
  mem.cachePath = '';
  mem.scanning = null;
  mem.progress = { done: 0, total: 0 };
  mem.lastScanEnd = 0;
  mem.scannedOnce = false;
  mem.skipped = 0;
}

export async function waitForAiScan() {
  await mem.scanning;
}
