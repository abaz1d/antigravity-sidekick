// Line diff (Myers O(ND) with prefix/suffix trimming) shared by the side-by-side diff editor, the
// editor's quick-diff gutter and hunk staging. Pure functions, no DOM.

const MAX_D = 4000; // beyond this, the middle is treated as one replaced block (stays fast on huge rewrites)

/** Splits text into lines; `noEol` is true when the last line has no trailing newline. */
export function splitLines(text) {
  const t = String(text ?? '');
  if (t === '') return { lines: [], noEol: false };
  const lines = t.split('\n');
  const noEol = !t.endsWith('\n');
  if (!noEol) lines.pop();
  return { lines, noEol };
}

/**
 * Changed regions between a and b: [{ aStart, aEnd, bStart, bEnd }] (0-based, end exclusive).
 * Lines are compared exactly; `aNoEol`/`bNoEol` make a missing final newline count as a change.
 */
export function diffLines(a, b, { aNoEol = false, bNoEol = false } = {}) {
  const ids = new Map();
  const key = (s) => {
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    return id;
  };
  const A = a.map((l, i) => key(i === a.length - 1 && aNoEol ? `${l}\u0000` : l));
  const B = b.map((l, i) => key(i === b.length - 1 && bNoEol ? `${l}\u0000` : l));
  let start = 0;
  while (start < A.length && start < B.length && A[start] === B[start]) start++;
  let endA = A.length;
  let endB = B.length;
  while (endA > start && endB > start && A[endA - 1] === B[endB - 1]) {
    endA--;
    endB--;
  }
  if (start === endA && start === endB) return [];
  if (start === endA || start === endB) return [{ aStart: start, aEnd: endA, bStart: start, bEnd: endB }];

  const edits = myers(A, B, start, endA, start, endB);
  if (!edits) return [{ aStart: start, aEnd: endA, bStart: start, bEnd: endB }];
  return mergeEdits(edits);
}

// Returns a list of [aIndex, bIndex, kind] where kind is 'eq' | 'del' | 'ins', or null when too different.
function myers(A, B, a0, a1, b0, b1) {
  const N = a1 - a0;
  const M = b1 - b0;
  const max = Math.min(N + M, MAX_D);
  const off = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[a0 + x] === B[b0 + y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= N && y >= M) return backtrack(trace, v, d, N, M, off, a0, b0);
    }
  }
  return null;
}

function backtrack(trace, vLast, dEnd, N, M, off, a0, b0) {
  const ops = [];
  let x = N;
  let y = M;
  for (let d = dEnd; d > 0; d--) {
    const v = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) prevK = k + 1;
    else prevK = k - 1;
    const prevX = v[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      ops.push([a0 + x, b0 + y, 'eq']);
    }
    if (x === prevX) {
      y--;
      ops.push([a0 + x, b0 + y, 'ins']);
    } else {
      x--;
      ops.push([a0 + x, b0 + y, 'del']);
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    ops.push([a0 + x, b0 + y, 'eq']);
  }
  ops.reverse();
  return ops;
}

function mergeEdits(ops) {
  const changes = [];
  let cur = null;
  for (const [ai, bi, kind] of ops) {
    if (kind === 'eq') {
      if (cur) {
        changes.push(cur);
        cur = null;
      }
      continue;
    }
    if (!cur) cur = { aStart: ai, aEnd: ai, bStart: bi, bEnd: bi };
    if (kind === 'del') cur.aEnd = ai + 1;
    else cur.bEnd = bi + 1;
  }
  if (cur) changes.push(cur);
  // Normalize: a pure delete/insert block keeps its start aligned on the other side
  for (const c of changes) {
    if (c.aEnd < c.aStart) c.aEnd = c.aStart;
    if (c.bEnd < c.bStart) c.bEnd = c.bStart;
  }
  return changes;
}

/** Quick-diff gutter markers for the b side: Map(lineIndex → 'add' | 'mod' | 'del-above' | 'del-below'). */
export function quickDiffMarkers(changes, bLength) {
  const marks = new Map();
  for (const c of changes) {
    const aLen = c.aEnd - c.aStart;
    const bLen = c.bEnd - c.bStart;
    if (bLen === 0) {
      if (c.bStart < bLength) marks.set(c.bStart, marks.get(c.bStart) || 'del-above');
      else if (bLength > 0) marks.set(bLength - 1, marks.get(bLength - 1) || 'del-below');
      continue;
    }
    const kind = aLen === 0 ? 'add' : 'mod';
    for (let i = c.bStart; i < c.bEnd; i++) marks.set(i, kind);
  }
  return marks;
}

/** Index of the change containing (or nearest after) b-line `line` (0-based). */
export function changeAtLine(changes, line) {
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const end = Math.max(c.bEnd, c.bStart + 1);
    if (line >= c.bStart && line < end) return i;
  }
  return -1;
}

/**
 * Side-by-side rows. Each row: { kind: 'same'|'change', left: { n, text } | null, right: { n, text } | null, change }
 * where n is the 1-based line number and change is the index into `changes`.
 */
export function sideBySideRows(a, b, changes) {
  const rows = [];
  let ai = 0;
  let bi = 0;
  const pushSame = (untilA) => {
    while (ai < untilA) {
      rows.push({ kind: 'same', left: { n: ai + 1, text: a[ai] }, right: { n: bi + 1, text: b[bi] }, change: -1 });
      ai++;
      bi++;
    }
  };
  changes.forEach((c, idx) => {
    pushSame(c.aStart);
    const len = Math.max(c.aEnd - c.aStart, c.bEnd - c.bStart);
    for (let i = 0; i < len; i++) {
      const l = c.aStart + i < c.aEnd ? { n: c.aStart + i + 1, text: a[c.aStart + i] } : null;
      const r = c.bStart + i < c.bEnd ? { n: c.bStart + i + 1, text: b[c.bStart + i] } : null;
      rows.push({ kind: 'change', left: l, right: r, change: idx });
    }
    ai = c.aEnd;
    bi = c.bEnd;
  });
  pushSame(a.length);
  return rows;
}

/** Inline (unified) rows: { kind: 'same'|'del'|'add', left, right, change } */
export function inlineRows(a, b, changes) {
  const rows = [];
  let ai = 0;
  let bi = 0;
  const pushSame = (untilA) => {
    while (ai < untilA) {
      rows.push({ kind: 'same', left: { n: ai + 1, text: a[ai] }, right: { n: bi + 1, text: b[bi] }, change: -1 });
      ai++;
      bi++;
    }
  };
  changes.forEach((c, idx) => {
    pushSame(c.aStart);
    for (let i = c.aStart; i < c.aEnd; i++) rows.push({ kind: 'del', left: { n: i + 1, text: a[i] }, right: null, change: idx });
    for (let i = c.bStart; i < c.bEnd; i++) rows.push({ kind: 'add', left: null, right: { n: i + 1, text: b[i] }, change: idx });
    ai = c.aEnd;
    bi = c.bEnd;
  });
  pushSame(a.length);
  return rows;
}

/** Character range that differs between two paired lines (common prefix / suffix trimmed). */
export function intraLineRange(x, y) {
  let s = 0;
  const n = Math.min(x.length, y.length);
  while (s < n && x[s] === y[s]) s++;
  let ex = x.length;
  let ey = y.length;
  while (ex > s && ey > s && x[ex - 1] === y[ey - 1]) {
    ex--;
    ey--;
  }
  return { left: [s, ex], right: [s, ey] };
}

/** Rebuilds b-side text from a with only the selected changes applied. */
function applySelected(a, b, changes, selected) {
  const out = [];
  let ai = 0;
  changes.forEach((c, idx) => {
    while (ai < c.aStart) out.push(a[ai++]);
    if (selected.has(idx)) for (let i = c.bStart; i < c.bEnd; i++) out.push(b[i]);
    else for (let i = c.aStart; i < c.aEnd; i++) out.push(a[i]);
    ai = c.aEnd;
  });
  while (ai < a.length) out.push(a[ai++]);
  return out;
}

/** Rebuilds a-side text from b with only the selected changes reverted. */
function revertSelected(a, b, changes, selected) {
  const out = [];
  let bi = 0;
  changes.forEach((c, idx) => {
    while (bi < c.bStart) out.push(b[bi++]);
    if (selected.has(idx)) for (let i = c.aStart; i < c.aEnd; i++) out.push(a[i]);
    else for (let i = c.bStart; i < c.bEnd; i++) out.push(b[i]);
    bi = c.bEnd;
  });
  while (bi < b.length) out.push(b[bi++]);
  return out;
}

const touchesEnd = (c, aLen, bLen) => c.aEnd === aLen || c.bEnd === bLen;

/** Standard unified diff text (with context) between x and y. */
export function unifiedPatch(x, y, { oldPath, newPath, xNoEol = false, yNoEol = false, context = 3 } = {}) {
  const changes = diffLines(x, y, { aNoEol: xNoEol, bNoEol: yNoEol });
  if (!changes.length) return '';
  const out = [`diff --git a/${oldPath} b/${newPath}`, `--- a/${oldPath}`, `+++ b/${newPath}`];
  // Group changes whose context windows overlap into hunks
  const hunks = [];
  for (const c of changes) {
    const last = hunks[hunks.length - 1];
    if (last && c.aStart - last[last.length - 1].aEnd <= context * 2) last.push(c);
    else hunks.push([c]);
  }
  const noEolMark = '\\ No newline at end of file';
  for (const h of hunks) {
    const first = h[0];
    const lastC = h[h.length - 1];
    const aFrom = Math.max(0, first.aStart - context);
    const aTo = Math.min(x.length, lastC.aEnd + context);
    const bFrom = first.bStart - (first.aStart - aFrom);
    const lines = [];
    let ai = aFrom;
    let bi = bFrom;
    let aCount = 0;
    let bCount = 0;
    const ctx = (until) => {
      while (ai < until) {
        lines.push(` ${x[ai]}`);
        if (ai === x.length - 1 && xNoEol) lines.push(noEolMark);
        ai++;
        bi++;
        aCount++;
        bCount++;
      }
    };
    for (const c of h) {
      ctx(c.aStart);
      for (let i = c.aStart; i < c.aEnd; i++) {
        lines.push(`-${x[i]}`);
        if (i === x.length - 1 && xNoEol) lines.push(noEolMark);
        aCount++;
      }
      for (let i = c.bStart; i < c.bEnd; i++) {
        lines.push(`+${y[i]}`);
        if (i === y.length - 1 && yNoEol) lines.push(noEolMark);
        bCount++;
      }
      ai = c.aEnd;
      bi = c.bEnd;
    }
    ctx(aTo);
    const aStartNum = aCount ? aFrom + 1 : aFrom;
    const bStartNum = bCount ? bFrom + 1 : bFrom;
    out.push(`@@ -${aStartNum},${aCount} +${bStartNum},${bCount} @@`, ...lines);
  }
  return `${out.join('\n')}\n`;
}

/**
 * Patch for staging / unstaging / reverting only the selected changes (VS Code "Stage Block").
 * forward: patch applies to the a-state (git apply --cached).
 * reverse: patch is reverse-applied to the b-state (git apply -R / --cached -R).
 */
export function selectedChangesPatch({ a, b, aNoEol = false, bNoEol = false, changes, selected, oldPath, newPath, direction = 'forward' }) {
  const sel = selected instanceof Set ? selected : new Set(selected);
  if (direction === 'forward') {
    const y = applySelected(a, b, changes, sel);
    const yNoEol = [...sel].some((i) => touchesEnd(changes[i], a.length, b.length)) ? bNoEol : aNoEol;
    return unifiedPatch(a, y, { oldPath, newPath, xNoEol: aNoEol, yNoEol });
  }
  const x = revertSelected(a, b, changes, sel);
  const xNoEol = [...sel].some((i) => touchesEnd(changes[i], a.length, b.length)) ? aNoEol : bNoEol;
  return unifiedPatch(x, b, { oldPath, newPath, xNoEol, yNoEol: bNoEol });
}
