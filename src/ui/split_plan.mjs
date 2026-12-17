import { esc } from '../highlight.mjs';
import { ci } from './codicons.mjs';

// Editable split-commit plan: move files (or single hunks) between commits, add, merge, reorder
// and leave out groups, then send exactly that to `commit_groups`.

const OUT = '__out__';
const NEW = '__new__';
const BATCH_RE = /^Batch: (\S+) \(\d+\/\d+\)$/m;

/** Builds the editable plan from the server's split result. */
export function createPlanState(ws, res) {
  let seq = 0;
  const groups = [];
  const files = [];
  const fileByPath = new Map();
  for (const g of res.groups || []) {
    const key = `g${++seq}`;
    groups.push({ key, scope: g.scope || '', message: g.message || '', included: true, stale: false });
    for (const f of g.files || []) {
      const fullHunks = Array.isArray(f.hunks) && f.hunks.length > 1 ? f.hunks : null;
      const splitIds = Array.isArray(f.hunkIds) && f.hunkIds.length ? f.hunkIds : null;
      const existing = fileByPath.get(f.relPath);
      if (existing) {
        // Each group brings the text of its own hunks
        for (const h of fullHunks || []) {
          const known = h.text && existing.hunks?.find((x) => x.id === h.id);
          if (known) known.text = h.text;
        }
        if (existing.hunkGroups && splitIds) {
          for (const id of splitIds) existing.hunkGroups[id] = key;
          existing.add += f.add || 0;
          existing.del += f.del || 0;
          collapseIfWhole(existing);
        }
        continue;
      }
      const hunkGroups = fullHunks && splitIds
        ? Object.fromEntries(splitIds.map((id) => [id, key]))
        : null;
      const entry = {
        relPath: f.relPath,
        name: f.name || f.relPath.split('/').pop(),
        code: f.code || 'M',
        origPath: f.origPath || null,
        add: f.add || 0,
        del: f.del || 0,
        hunks: fullHunks ? fullHunks.map((h) => ({ ...h })) : null,
        diff: f.diff || '',
        group: hunkGroups ? null : key,
        hunkGroups,
      };
      fileByPath.set(f.relPath, entry);
      files.push(entry);
    }
  }
  return { ws, batchId: res.batchId, target: res.target, source: res.source, groups, files, seq, expanded: new Set() };
}

function markStale(plan, key) {
  const g = plan.groups.find((x) => x.key === key);
  if (g) g.stale = true;
}

function resolveTarget(plan, target) {
  if (target === NEW) return addGroup(plan);
  if (target === OUT) return null;
  return plan.groups.some((g) => g.key === target) ? target : null;
}

export function addGroup(plan) {
  const key = `g${++plan.seq}`;
  plan.groups.push({ key, scope: '', message: '', included: true, stale: true });
  return key;
}

/** Groups (keys) that hold any part of the file. */
export function fileGroupKeys(file) {
  if (!file.hunkGroups) return file.group ? [file.group] : [];
  return [...new Set(Object.values(file.hunkGroups).filter(Boolean))];
}

function collapseIfWhole(file) {
  if (!file.hunkGroups) return;
  const values = Object.values(file.hunkGroups);
  if (values.every((v) => v === values[0])) {
    file.group = values[0];
    file.hunkGroups = null;
  }
}

export function moveFile(plan, relPath, target) {
  const file = plan.files.find((f) => f.relPath === relPath);
  if (!file) return;
  for (const k of fileGroupKeys(file)) markStale(plan, k);
  const key = resolveTarget(plan, target);
  file.group = key;
  file.hunkGroups = null;
  if (key) markStale(plan, key);
}

export function splitFileByHunks(plan, relPath) {
  const file = plan.files.find((f) => f.relPath === relPath);
  if (!file?.hunks || file.hunkGroups) return;
  file.hunkGroups = Object.fromEntries(file.hunks.map((h) => [h.id, file.group]));
}

export function moveHunk(plan, relPath, hunkId, target) {
  const file = plan.files.find((f) => f.relPath === relPath);
  if (!file?.hunks) return;
  splitFileByHunks(plan, relPath);
  const from = file.hunkGroups[hunkId];
  if (from) markStale(plan, from);
  const key = resolveTarget(plan, target);
  file.hunkGroups[hunkId] = key;
  if (key) markStale(plan, key);
  collapseIfWhole(file);
}

export function mergeGroup(plan, fromKey, intoKey) {
  if (fromKey === intoKey) return;
  for (const f of plan.files) {
    if (f.hunkGroups) {
      for (const id of Object.keys(f.hunkGroups)) if (f.hunkGroups[id] === fromKey) f.hunkGroups[id] = intoKey;
      collapseIfWhole(f);
    } else if (f.group === fromKey) f.group = intoKey;
  }
  const into = plan.groups.find((g) => g.key === intoKey);
  const from = plan.groups.find((g) => g.key === fromKey);
  if (into && from && from.message && !into.message) into.message = from.message;
  plan.groups = plan.groups.filter((g) => g.key !== fromKey);
  markStale(plan, intoKey);
}

/** Removes a group; its files are left out of the commit. */
export function removeGroup(plan, key) {
  for (const f of plan.files) {
    if (f.hunkGroups) {
      for (const id of Object.keys(f.hunkGroups)) if (f.hunkGroups[id] === key) f.hunkGroups[id] = null;
      collapseIfWhole(f);
    } else if (f.group === key) f.group = null;
  }
  plan.groups = plan.groups.filter((g) => g.key !== key);
}

export function moveGroup(plan, key, delta) {
  const i = plan.groups.findIndex((g) => g.key === key);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= plan.groups.length) return;
  const [g] = plan.groups.splice(i, 1);
  plan.groups.splice(j, 0, g);
}

/** Whole files and hunk selections that belong to a group. */
export function groupContents(plan, key) {
  const relPaths = [];
  const hunks = [];
  for (const f of plan.files) {
    if (f.hunkGroups) {
      const ids = f.hunks.filter((h) => f.hunkGroups[h.id] === key).map((h) => h.id);
      if (ids.length) hunks.push({ relPath: f.relPath, ids });
    } else if (f.group === key) relPaths.push(f.relPath);
  }
  return { relPaths, hunks };
}

/**
 * The `commit_groups` payload, in display order. Empty and unchecked groups are skipped; Batch
 * trailers are renumbered to match what is actually committed. Throws a user-facing message.
 */
export function buildCommitPayload(plan) {
  const chosen = plan.groups
    .filter((g) => g.included)
    .map((g) => ({ g, ...groupContents(plan, g.key) }))
    .filter((x) => x.relPaths.length || x.hunks.length);
  if (!chosen.length) throw new Error('Select at least one commit group with files');
  return chosen.map(({ g, relPaths, hunks }, i) => {
    let message = (g.message || '').trim();
    if (!message) throw new Error(`Enter a commit message for commit ${i + 1}`);
    message = message.replace(BATCH_RE, (_m, id) => `Batch: ${id} (${i + 1}/${chosen.length})`);
    return { message, relPaths, ...(hunks.length ? { hunks } : {}) };
  });
}

/** The changed lines of a diff, without the git header above the first hunk. */
function diffBody(text) {
  const lines = String(text || '').replace(/\n$/, '').split('\n');
  const first = lines.findIndex((l) => l.startsWith('@@'));
  if (first >= 0) return lines.slice(first);
  return lines.filter((l) => l && !l.startsWith('diff --git'));
}

function diffHtml(lines, key) {
  const rows = lines
    .map((l) => {
      const cls = l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : '';
      return `<span class="${cls}">${esc(l) || ' '}</span>`;
    })
    .join('');
  return `<pre class="scm-plan-diff" data-plan-scroll="${esc(key)}">${rows}</pre>`;
}

/** One patch with exactly what a commit of the plan holds, for reading in the viewer. */
export function groupPatch(plan, key) {
  const { relPaths, hunks } = groupContents(plan, key);
  const wanted = new Map([...relPaths.map((p) => [p, null]), ...hunks.map((h) => [h.relPath, h.ids])]);
  const out = [];
  for (const f of plan.files) {
    if (!wanted.has(f.relPath)) continue;
    const ids = wanted.get(f.relPath);
    out.push(`diff --git a/${f.origPath || f.relPath} b/${f.relPath}`);
    const parts = f.hunks
      ? f.hunks.filter((h) => !ids || ids.includes(h.id)).map((h) => diffBody(h.text || [h.header, ...h.preview].join('\n')))
      : [diffBody(f.diff)];
    const lines = parts.flat();
    out.push(...(lines.length ? lines : [f.code === 'D' ? '(file deleted)' : '(no text preview — click the file name to open it)']));
  }
  return out.join('\n');
}

function groupLabel(plan, g) {
  const idx = plan.groups.indexOf(g) + 1;
  return `${idx} · ${g.scope || 'commit'}`;
}

function moveSelect(plan, currentKey, attrs) {
  const opts = plan.groups
    .map((g) => `<option value="${esc(g.key)}" ${g.key === currentKey ? 'selected' : ''}>Move to ${esc(groupLabel(plan, g))}</option>`)
    .join('');
  return `<span class="scm-plan-move-wrap" title="Move to another commit">${ci('arrow-swap')}<select class="scm-plan-move" ${attrs} aria-label="Move to another commit">
      ${opts}
      <option value="${NEW}">Move to a new commit</option>
      <option value="${OUT}" ${currentKey === null ? 'selected' : ''}>Leave out of these commits</option>
    </select></span>`;
}

function fileRowHtml(plan, f, groupKey) {
  const dir = f.relPath.includes('/') ? f.relPath.slice(0, f.relPath.lastIndexOf('/')) : '';
  const expandKey = `${groupKey}\u0000${f.relPath}`;
  const expanded = plan.expanded.has(expandKey);
  const partHunks = f.hunkGroups ? f.hunks.filter((h) => f.hunkGroups[h.id] === groupKey) : [];
  const hunkNote = f.hunkGroups ? `<span class="scm-plan-hunknote">${partHunks.length}/${f.hunks.length} hunks</span>` : '';
  const toggle = `data-plan-hunks="${esc(f.relPath)}" data-plan-group="${esc(groupKey || OUT)}" aria-expanded="${expanded}"`;
  const hunkBtn = f.hunks
    ? `<button type="button" class="row-action-btn" ${toggle} title="${expanded ? 'Hide changes' : 'Show changes and split this file by hunk'}" aria-label="Hunks of ${esc(f.name)}">${ci('list-tree')}</button>`
    : `<button type="button" class="row-action-btn" ${toggle} title="${expanded ? 'Hide changes' : 'Show changes'}" aria-label="Changes in ${esc(f.name)}">${ci(expanded ? 'chevron-down' : 'chevron-right')}</button>`;
  const head = `
    <div class="scm-plan-file" draggable="true" data-plan-drag="${esc(f.relPath)}">
      <span class="scm-plan-code code-${esc(f.code)}" title="${esc(f.code)}">${esc(f.code)}</span>
      <button type="button" class="scm-plan-name" data-plan-open="${esc(f.relPath)}" title="${esc(f.origPath ? `${f.origPath} → ${f.relPath}` : f.relPath)}">
        <span>${esc(f.name)}</span>${dir ? `<span class="scm-plan-dir">${esc(dir)}</span>` : ''}
      </button>
      ${hunkNote}
      <span class="scm-plan-stat">${f.add ? `<span class="add">+${f.add}</span>` : ''}${f.del ? `<span class="del">−${f.del}</span>` : ''}</span>
      ${hunkBtn}
      ${f.hunkGroups ? '' : moveSelect(plan, f.group, `data-plan-move="${esc(f.relPath)}"`)}
    </div>`;
  if (!expanded) return head;
  if (!f.hunks) {
    const lines = diffBody(f.diff);
    const empty = f.code === 'D' ? 'File deleted' : 'No text preview for this file';
    return `${head}<div class="scm-plan-hunks">${lines.length ? diffHtml(lines, expandKey) : `<div class="scm-plan-empty">${empty}</div>`}</div>`;
  }
  const list = (f.hunkGroups ? partHunks : f.hunks)
    .map(
      (h) => `
      <div class="scm-plan-hunk">
        <div class="scm-plan-hunk-head" draggable="true" data-plan-drag="${esc(f.relPath)}" data-plan-drag-hunk="${esc(h.id)}" title="${esc(h.header)}">
          <code>${esc(h.header.replace(/^(@@[^@]*@@).*/, '$1'))}</code>
          <span class="scm-plan-stat"><span class="add">+${h.add}</span><span class="del">−${h.del}</span></span>
          ${moveSelect(plan, f.hunkGroups ? f.hunkGroups[h.id] : f.group, `data-plan-move-hunk="${esc(h.id)}" data-plan-file="${esc(f.relPath)}"`)}
        </div>
        ${diffHtml(h.text ? diffBody(h.text).filter((l) => !l.startsWith('@@')) : h.preview, `${expandKey}\u0000${h.id}`)}
      </div>`,
    )
    .join('');
  return `${head}<div class="scm-plan-hunks">${list}</div>`;
}

function filesInGroup(plan, key) {
  return plan.files.filter((f) => fileGroupKeys(f).includes(key) || (key === null && isLeftOut(f)));
}

function isLeftOut(f) {
  if (!f.hunkGroups) return f.group === null;
  return Object.values(f.hunkGroups).some((v) => v === null);
}

export function renderPlanHtml(plan, { isBusy = false, regenerating = new Set() } = {}) {
  const payloadCount = (() => {
    try {
      return buildCommitPayload({ ...plan, groups: plan.groups.map((g) => ({ ...g, message: g.message || 'x' })) }).length;
    } catch {
      return 0;
    }
  })();
  const cards = plan.groups
    .map((g, idx) => {
      const files = filesInGroup(plan, g.key);
      const busy = regenerating.has(g.key);
      return `
      <div class="scm-plan-group ${g.included ? '' : 'excluded'}" data-plan-drop="${esc(g.key)}">
        <div class="scm-plan-group-head">
          <label class="scm-plan-include">
            <input type="checkbox" class="scm-plan-check" data-plan-include="${esc(g.key)}" ${g.included ? 'checked' : ''} />
            <span class="scm-plan-num">${idx + 1}</span>
            ${g.scope ? `<span class="git-meta-pill">${esc(g.scope)}</span>` : ''}
            <span class="scm-plan-count">${files.length} file${files.length === 1 ? '' : 's'}</span>
          </label>
          <span class="scm-plan-tools">
            <button type="button" class="row-action-btn" data-plan-view="${esc(g.key)}" title="View all changes in this commit" aria-label="View changes of commit ${idx + 1}" ${files.length ? '' : 'disabled'}>${ci('diff')}</button>
            <button type="button" class="row-action-btn" data-plan-regen="${esc(g.key)}" title="Regenerate message from these files" aria-label="Regenerate message for commit ${idx + 1}" ${busy || !files.length ? 'disabled' : ''}>${ci('sparkle', busy ? 'codicon-modifier-spin' : '')}</button>
            <button type="button" class="row-action-btn" data-plan-up="${esc(g.key)}" title="Commit earlier" aria-label="Move commit ${idx + 1} up" ${idx === 0 ? 'disabled' : ''}>${ci('arrow-up')}</button>
            <button type="button" class="row-action-btn" data-plan-down="${esc(g.key)}" title="Commit later" aria-label="Move commit ${idx + 1} down" ${idx === plan.groups.length - 1 ? 'disabled' : ''}>${ci('arrow-down')}</button>
            <button type="button" class="row-action-btn" data-plan-merge="${esc(g.key)}" title="Merge into the commit above" aria-label="Merge commit ${idx + 1} into the one above" ${idx === 0 ? 'disabled' : ''}>${ci('merge')}</button>
            <button type="button" class="row-action-btn" data-plan-remove="${esc(g.key)}" title="Remove this commit (its files are left out)" aria-label="Remove commit ${idx + 1}">${ci('trash')}</button>
          </span>
        </div>
        <textarea class="scm-plan-input" rows="3" data-plan-msg="${esc(g.key)}" spellcheck="true" placeholder="Commit message" aria-label="Commit ${idx + 1} message">${esc(g.message)}</textarea>
        ${
          g.stale && files.length
            ? `<div class="scm-plan-stale">Files changed since this message was written. <a href="#" data-plan-regen="${esc(g.key)}">Regenerate</a></div>`
            : ''
        }
        <div class="scm-plan-filelist">${files.length ? files.map((f) => fileRowHtml(plan, f, g.key)).join('') : '<div class="scm-plan-empty">Drop files here</div>'}</div>
      </div>`;
    })
    .join('');
  const leftOut = filesInGroup(plan, null);
  const outCard = leftOut.length
    ? `
      <div class="scm-plan-group scm-plan-out" data-plan-drop="${OUT}">
        <div class="scm-plan-group-head"><span class="scm-plan-count">Left out · stays uncommitted (${leftOut.length})</span></div>
        <div class="scm-plan-filelist">${leftOut.map((f) => fileRowHtml(plan, f, null)).join('')}</div>
      </div>`
    : '';
  const staleCount = plan.groups.filter((g) => g.stale && filesInGroup(plan, g.key).length).length;
  const staleBtn = staleCount
    ? `<button type="button" class="btn-sm secondary" id="commitPlanRegenStale" title="Regenerate commit messages for all changed groups" ${isBusy || regenerating.size ? 'disabled' : ''}>Regenerate Stale (${staleCount})</button>`
    : '';
  return `
    <div class="inline-confirm scm-plan-card">
      <div class="scm-plan-title">
        <span>Split Plan</span>
        <span class="scm-plan-batch" title="Shared Git trailer for tracing">Batch ${esc(plan.batchId || '')}</span>
      </div>
      <div class="scm-plan-hint">From ${plan.target === 'staged' ? 'staged changes' : 'the working tree'}. Drag files between commits, or split a file by hunk with ${ci('list-tree')}.</div>
      <div class="scm-plan-list">${cards}${outCard}</div>
      <div class="inline-confirm-actions">
        <button type="button" class="btn-sm primary" id="commitPlanRun" ${isBusy || payloadCount === 0 ? 'disabled' : ''}>Commit ${payloadCount} Group${payloadCount === 1 ? '' : 's'}</button>
        ${staleBtn}
        <button type="button" class="btn-sm secondary" id="commitPlanAdd" title="Add an empty commit" aria-label="Add an empty commit">${ci('add')}</button>
        <button type="button" class="btn-sm secondary" id="commitPlanCancel">Cancel</button>
      </div>
    </div>`;
}

/** Wires the rendered plan. handlers: { rerender, submit, cancel, regenerate(key), openDiff(relPath), openGroupDiff(key) } */
export function bindPlan(container, plan, handlers) {
  const card = container.querySelector('.scm-plan-card');
  if (!card) return;
  const rerender = () => {
    const list = card.querySelector('.scm-plan-list');
    const scroll = list ? list.scrollTop : 0;
    const open = new Map(
      [...card.querySelectorAll('[data-plan-scroll]')].map((el) => [el.dataset.planScroll, [el.scrollTop, el.scrollLeft]]),
    );
    handlers.rerender();
    const next = container.querySelector('.scm-plan-card .scm-plan-list');
    if (next) next.scrollTop = scroll;
    container.querySelectorAll('.scm-plan-card [data-plan-scroll]').forEach((el) => {
      [el.scrollTop, el.scrollLeft] = open.get(el.dataset.planScroll) || [0, 0];
    });
  };

  card.querySelectorAll('[data-plan-msg]').forEach((ta) => {
    ta.oninput = () => {
      const g = plan.groups.find((x) => x.key === ta.dataset.planMsg);
      if (g) g.message = ta.value;
    };
  });
  card.querySelectorAll('[data-plan-include]').forEach((cb) => {
    cb.onchange = () => {
      const g = plan.groups.find((x) => x.key === cb.dataset.planInclude);
      if (g) g.included = cb.checked;
      rerender();
    };
  });
  card.querySelectorAll('[data-plan-move]').forEach((sel) => {
    sel.onchange = () => {
      moveFile(plan, sel.dataset.planMove, sel.value);
      rerender();
    };
  });
  card.querySelectorAll('[data-plan-move-hunk]').forEach((sel) => {
    sel.onchange = () => {
      moveHunk(plan, sel.dataset.planFile, sel.dataset.planMoveHunk, sel.value);
      rerender();
    };
  });

  card.onclick = (e) => {
    const btn = e.target.closest('[data-plan-hunks],[data-plan-up],[data-plan-down],[data-plan-merge],[data-plan-remove],[data-plan-regen],[data-plan-open],[data-plan-view]');
    if (!btn || btn.disabled) return;
    e.preventDefault();
    const d = btn.dataset;
    if (d.planHunks) {
      const key = `${d.planGroup === OUT ? null : d.planGroup}\u0000${d.planHunks}`;
      if (plan.expanded.has(key)) plan.expanded.delete(key);
      else plan.expanded.add(key);
    } else if (d.planUp) moveGroup(plan, d.planUp, -1);
    else if (d.planDown) moveGroup(plan, d.planDown, 1);
    else if (d.planMerge) {
      const i = plan.groups.findIndex((g) => g.key === d.planMerge);
      if (i > 0) mergeGroup(plan, d.planMerge, plan.groups[i - 1].key);
    } else if (d.planRemove) removeGroup(plan, d.planRemove);
    else if (d.planRegen) return handlers.regenerate(d.planRegen);
    else if (d.planOpen) return handlers.openDiff(d.planOpen);
    else if (d.planView) return handlers.openGroupDiff?.(d.planView);
    rerender();
  };

  // Drag a file or hunk onto another commit (or onto "Left out")
  card.ondragstart = (e) => {
    const row = e.target.closest('[data-plan-drag]');
    if (!row) return;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(
      'application/x-sidekick-plan',
      JSON.stringify({ relPath: row.dataset.planDrag, hunk: row.dataset.planDragHunk || null }),
    );
  };
  card.querySelectorAll('[data-plan-drop]').forEach((zone) => {
    zone.ondragover = (e) => {
      if (!e.dataTransfer.types.includes('application/x-sidekick-plan')) return;
      e.preventDefault();
      zone.classList.add('drop-active');
    };
    zone.ondragleave = (e) => {
      if (!zone.contains(e.relatedTarget)) zone.classList.remove('drop-active');
    };
    zone.ondrop = (e) => {
      e.preventDefault();
      zone.classList.remove('drop-active');
      let data = null;
      try {
        data = JSON.parse(e.dataTransfer.getData('application/x-sidekick-plan'));
      } catch {
        return;
      }
      if (!data?.relPath) return;
      const target = zone.dataset.planDrop;
      if (data.hunk) moveHunk(plan, data.relPath, data.hunk, target);
      else moveFile(plan, data.relPath, target);
      rerender();
    };
  });

  const run = container.querySelector('#commitPlanRun');
  if (run) run.onclick = () => handlers.submit();
  const regenStale = container.querySelector('#commitPlanRegenStale');
  if (regenStale) regenStale.onclick = () => handlers.regenerateStale?.();
  const add = container.querySelector('#commitPlanAdd');
  if (add) {
    add.onclick = () => {
      addGroup(plan);
      rerender();
    };
  }
  const cancel = container.querySelector('#commitPlanCancel');
  if (cancel) cancel.onclick = () => handlers.cancel();
}
