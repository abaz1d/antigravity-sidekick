// MongoDB views for the Database panel (Compass-style): database/collection tree, documents (list / table / JSON),
// document editor, aggregation pipeline builder, sampled schema, indexes, import/export and a mongosh-style shell.
// Values travel as relaxed Extended JSON and are shown/edited in mongosh syntax (ObjectId("…"), ISODate("…")).

const STAGE_OPS = [
  '$match',
  '$project',
  '$addFields',
  '$set',
  '$unset',
  '$group',
  '$sort',
  '$limit',
  '$skip',
  '$unwind',
  '$lookup',
  '$count',
  '$facet',
  '$bucket',
  '$sortByCount',
  '$replaceRoot',
  '$sample',
  '$out',
  '$merge',
];
const STAGE_TEMPLATES = {
  $match: '{ }',
  $project: '{ _id: 1 }',
  $addFields: '{ newField: "$field" }',
  $set: '{ field: "value" }',
  $unset: '"field"',
  $group: '{ _id: "$field", count: { $sum: 1 } }',
  $sort: '{ _id: 1 }',
  $limit: '20',
  $skip: '0',
  $unwind: '"$arrayField"',
  $lookup: '{ from: "other", localField: "field", foreignField: "_id", as: "joined" }',
  $count: '"total"',
  $facet: '{ byField: [ { $sortByCount: "$field" } ] }',
  $bucket: '{ groupBy: "$field", boundaries: [0, 10, 100], default: "other" }',
  $sortByCount: '"$field"',
  $replaceRoot: '{ newRoot: "$field" }',
  $sample: '{ size: 20 }',
  $out: '"outputCollection"',
  $merge: '{ into: "outputCollection" }',
};

const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

export function ejsonKind(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v !== 'object') return typeof v;
  const ks = Object.keys(v);
  if (ks.length === 1) {
    const map = {
      $oid: 'objectId',
      $date: 'date',
      $numberLong: 'long',
      $numberDecimal: 'decimal',
      $numberDouble: 'double',
      $numberInt: 'int',
      $binary: 'binary',
      $regularExpression: 'regex',
      $timestamp: 'timestamp',
      $minKey: 'minKey',
      $maxKey: 'maxKey',
      $uuid: 'uuid',
      $symbol: 'symbol',
      $code: 'code',
    };
    if (map[ks[0]]) return map[ks[0]];
  }
  if (ks.length === 2 && '$code' in v && '$scope' in v) return 'code';
  return 'object';
}

function dateIso(v) {
  const d = v.$date;
  if (typeof d === 'string') return d;
  if (d && typeof d === 'object' && d.$numberLong) return new Date(Number(d.$numberLong)).toISOString();
  if (typeof d === 'number') return new Date(d).toISOString();
  return String(d);
}

function keyText(k) {
  return IDENT_RE.test(k) ? k : JSON.stringify(k);
}

/** One-line mongosh rendering (used for cells, filters and chips). */
export function inlineShell(v, max = Infinity) {
  const out = shellAtom(v, (x) => inlineShell(x));
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

function shellAtom(v, recur) {
  const k = ejsonKind(v);
  switch (k) {
    case 'null':
      return 'null';
    case 'string':
      return JSON.stringify(v);
    case 'number':
    case 'boolean':
      return String(v);
    case 'objectId':
      return `ObjectId("${v.$oid}")`;
    case 'date':
      return `ISODate("${dateIso(v)}")`;
    case 'long':
      return `NumberLong("${v.$numberLong}")`;
    case 'decimal':
      return `NumberDecimal("${v.$numberDecimal}")`;
    case 'double':
      return v.$numberDouble === 'Infinity' || v.$numberDouble === '-Infinity' || v.$numberDouble === 'NaN' ? v.$numberDouble : `Double(${v.$numberDouble})`;
    case 'int':
      return `NumberInt(${v.$numberInt})`;
    case 'binary':
      return v.$binary?.subType === '04' ? `UUID("${b64ToUuid(v.$binary.base64)}")` : `BinData(${parseInt(v.$binary?.subType || '0', 16)}, "${v.$binary?.base64 || ''}")`;
    case 'uuid':
      return `UUID("${v.$uuid}")`;
    case 'regex':
      return `/${v.$regularExpression.pattern}/${v.$regularExpression.options || ''}`;
    case 'timestamp':
      return `Timestamp({ t: ${v.$timestamp.t}, i: ${v.$timestamp.i} })`;
    case 'minKey':
      return 'MinKey()';
    case 'maxKey':
      return 'MaxKey()';
    case 'array':
      return `[${v.map(recur).join(', ')}]`;
    default: {
      const entries = Object.entries(v);
      return entries.length ? `{ ${entries.map(([kk, vv]) => `${keyText(kk)}: ${recur(vv)}`).join(', ')} }` : '{}';
    }
  }
}

function b64ToUuid(b64) {
  try {
    const bin = atob(b64);
    const hex = [...bin].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  } catch {
    return b64;
  }
}

/** Pretty multi-line mongosh rendering (document editor, JSON view). */
export function toShell(v, indent = 0) {
  const k = ejsonKind(v);
  const pad = '  '.repeat(indent + 1);
  const end = '  '.repeat(indent);
  if (k === 'array') {
    if (!v.length) return '[]';
    const simple = v.every((x) => !['object', 'array'].includes(ejsonKind(x)));
    const inline = `[${v.map((x) => toShell(x, indent + 1)).join(', ')}]`;
    if (simple && inline.length < 80) return inline;
    return `[\n${v.map((x) => `${pad}${toShell(x, indent + 1)}`).join(',\n')}\n${end}]`;
  }
  if (k === 'object') {
    const entries = Object.entries(v);
    if (!entries.length) return '{}';
    return `{\n${entries.map(([kk, vv]) => `${pad}${keyText(kk)}: ${toShell(vv, indent + 1)}`).join(',\n')}\n${end}}`;
  }
  return shellAtom(v, (x) => toShell(x, indent + 1));
}

function idKey(id) {
  return inlineShell(id);
}

export function createMongoView(deps) {
  const {
    callTool,
    esc,
    codicon,
    actionBtn,
    showToast,
    openMenu,
    copyText,
    getWorkspaceList,
    findConnection,
    rerenderViewer,
    rerenderSidebar,
    onSessionChange,
    openDbTableTabInWorkbench,
    openDbQueryTabInWorkbench,
    dbState,
    loadTablesForConnection,
    triggerDownloadOrCopy,
    mountQueryEditor,
    runQueryTab,
    renderConfirmRunHtml,
    runConfirmed,
    renderHistoryPanelHtml,
    wireHistoryPanel,
    toggleHistoryPanel,
    wireEditorResizer,
    setQueryText,
    DB_ICONS,
    ICONS,
    formatApproxRows,
    formatBytes,
    ENV_TAG_LABEL,
  } = deps;
  const ms = dbState.mongo;

  const call = (args) => callTool('sidekick_db', { ...args, workspaces: getWorkspaceList() });

  // ---------------------------------------------------------------------------------------------------------
  // Sidebar
  // ---------------------------------------------------------------------------------------------------------

  function dbKey(connId, name) {
    return `${connId}:${name}`;
  }

  function renderSidebarChildrenHtml(c, tState) {
    if (tState?.loading && !tState.databases) return '<div class="db-tree-msg">Connecting to MongoDB…</div>';
    if (tState?.error) {
      return `
        <div class="db-tree-error" role="alert">
          <div>${esc(tState.error)}</div>
          <button type="button" class="btn-sm secondary" data-db-retry-conn="${esc(c.id)}">Retry</button>
        </div>`;
    }
    if (!tState) return '';
    const dbs = tState.databases || [];
    if (!ms.initialized?.has(c.id)) {
      ms.initialized = ms.initialized || new Set();
      ms.initialized.add(c.id);
      const def = dbs.find((d) => d.name === c.database) || (dbs.length === 1 ? dbs[0] : null);
      if (def) ms.expandedDbs.add(dbKey(c.id, def.name));
    }
    const filterRaw = ms.collFilter.get(c.id) || '';
    const filter = filterRaw.trim().toLowerCase();
    const tables = tState.tables || [];
    const filterBox =
      tables.length > 8 || filter
        ? `<div class="db-table-filter-wrap"><input type="text" class="db-table-filter" data-mongo-filter="${esc(c.id)}" value="${esc(filterRaw)}" placeholder="Filter ${tables.length} collections…" aria-label="Filter collections in ${esc(c.label)}" /></div>`
        : '';
    const rows = dbs
      .map((d) => {
        const open = ms.expandedDbs.has(dbKey(c.id, d.name)) || Boolean(filter);
        const colls = tables.filter((t) => t.schema === d.name && (!filter || t.name.toLowerCase().includes(filter)));
        if (filter && !colls.length && !d.name.toLowerCase().includes(filter)) return '';
        const count = d.loaded === false ? '' : `${tables.filter((t) => t.schema === d.name).length}`;
        const inline = renderInlineHtml(c, d.name, null);
        let children = '';
        if (open) {
          if (d.loading) children = '<div class="db-tree-msg db-tree-indent">Loading collections…</div>';
          else if (d.error) children = `<div class="db-tree-msg db-tree-indent db-err-text">${esc(d.error)}</div>`;
          else if (!colls.length) children = `<div class="db-tree-msg db-tree-indent">${filter ? 'No match.' : 'No collections.'} <button type="button" class="db-link-btn" data-mongo-add-coll="${esc(c.id)}" data-mongo-dbname="${esc(d.name)}">Create one</button></div>`;
          else {
            children = colls
              .map((t) => {
                const key = `${c.id}:${t.schema}:${t.name}`;
                const sel = dbState.selectedTableKey === key ? 'selected' : '';
                const icon = t.type === 'view' ? DB_ICONS.view : DB_ICONS.table;
                return `
                  <button type="button" class="tree-row db-table-row db-tree-indent ${sel}" data-db-open-table="${esc(c.id)}" data-db-schema="${esc(t.schema)}" data-db-table="${esc(t.name)}" data-db-kind="${esc(t.type)}" title="${esc(t.schema)}.${esc(t.name)}${t.type !== 'collection' ? ` (${esc(t.type)})` : ''}">
                    <span class="tree-icon">${icon}</span>
                    <span class="tree-name">${esc(t.name)}</span>
                    ${t.type === 'view' ? '<span class="host-meta-tag">VIEW</span>' : t.type === 'timeseries' ? '<span class="host-meta-tag">TS</span>' : t.approxRows != null ? `<span class="db-row-hint">${esc(formatApproxRows(t.approxRows))}</span>` : ''}
                  </button>
                  ${renderInlineHtml(c, d.name, t.name)}`;
              })
              .join('');
          }
        }
        return `
          <div class="db-mongo-db">
            <div class="tree-row db-mongo-db-row" data-mongo-db="${esc(d.name)}" data-mongo-conn="${esc(c.id)}" title="${esc(d.name)}${d.sizeOnDisk ? ` · ${esc(formatBytes(d.sizeOnDisk))}` : ''}">
              <button type="button" class="db-mongo-db-main" data-mongo-db-toggle="${esc(c.id)}" data-mongo-dbname="${esc(d.name)}" aria-expanded="${open}">
                <span class="tree-chevron">${open ? ICONS.chevronDown : ICONS.chevronRight}</span>
                <span class="tree-icon">${DB_ICONS.database}</span>
                <span class="tree-name">${esc(d.name)}</span>
                ${count !== '' ? `<span class="db-row-hint">${esc(count)}</span>` : ''}
              </button>
              <span class="db-mongo-db-actions">
                <button type="button" class="row-action-btn" data-mongo-add-coll="${esc(c.id)}" data-mongo-dbname="${esc(d.name)}" title="Create Collection" aria-label="Create collection in ${esc(d.name)}">${DB_ICONS.add}</button>
                <button type="button" class="row-action-btn" data-mongo-shell="${esc(c.id)}" data-mongo-dbname="${esc(d.name)}" title="Open Shell (use ${esc(d.name)})" aria-label="Open shell for ${esc(d.name)}">${DB_ICONS.sql}</button>
              </span>
            </div>
            ${inline}
            ${children}
          </div>`;
      })
      .join('');
    return `${filterBox}<div class="db-table-list db-mongo-tree">${rows || '<div class="db-tree-msg">No databases visible to this user.</div>'}</div>`;
  }

  function renderInlineHtml(c, dbName, coll) {
    const it = ms.inline;
    if (!it || it.connId !== c.id || it.db !== dbName || (it.coll || null) !== (coll || null)) return '';
    const labels = {
      create: ['Create collection in', 'collection name', 'Create'],
      rename: [`Rename ${coll} to`, 'new name', 'Rename'],
      'drop-coll': [`Drop collection ${coll}? Type its name to confirm`, coll, 'Drop'],
      'drop-db': [`Drop database ${dbName}? Type its name to confirm`, dbName, 'Drop'],
    };
    const [title, ph, okLabel] = labels[it.mode] || labels.create;
    const danger = it.mode.startsWith('drop');
    return `
      <form class="db-mongo-inline ${danger ? 'is-danger' : ''}" id="dbMongoInlineForm">
        <div class="db-mongo-inline-title">${esc(title)}${it.mode === 'create' ? ` <code>${esc(dbName)}</code>` : ''}</div>
        <input type="text" id="inpMongoInline" value="${esc(it.value || '')}" placeholder="${esc(ph)}" autocomplete="off" spellcheck="false" aria-label="${esc(title)}" />
        ${it.error ? `<div class="hosts-error">${esc(it.error)}</div>` : ''}
        <div class="inline-confirm-actions">
          <button type="submit" class="btn-sm ${danger ? 'danger' : 'primary'}" ${it.busy ? 'disabled' : ''}>${it.busy ? '…' : okLabel}</button>
          <button type="button" class="btn-sm secondary" id="btnMongoInlineCancel">Cancel</button>
        </div>
      </form>`;
  }

  function startInline(conn, dbName, mode, coll = null) {
    ms.inline = { connId: conn.id, db: dbName, coll, mode, value: mode === 'rename' ? coll || '' : '', busy: false, error: null };
    ms.expandedDbs.add(dbKey(conn.id, dbName));
    dbState.expandedConns.add(conn.id);
    rerenderSidebar();
    queueMicrotask(() => document.getElementById('inpMongoInline')?.focus());
  }

  async function submitInline() {
    const it = ms.inline;
    if (!it || it.busy) return;
    const v = String(it.value || '').trim();
    if (!v) {
      it.error = 'Enter a name.';
      rerenderSidebar();
      return;
    }
    if (it.mode === 'drop-coll' && v !== it.coll) {
      it.error = `Type "${it.coll}" to confirm.`;
      rerenderSidebar();
      return;
    }
    it.busy = true;
    it.error = null;
    rerenderSidebar();
    try {
      if (it.mode === 'create') await call({ action: 'mongo_action', mongoOp: 'create_collection', connId: it.connId, schema: it.db, table: v });
      else if (it.mode === 'rename') await call({ action: 'mongo_action', mongoOp: 'rename_collection', connId: it.connId, schema: it.db, table: it.coll, newKey: v });
      else if (it.mode === 'drop-coll') await call({ action: 'mongo_action', mongoOp: 'drop_collection', connId: it.connId, schema: it.db, table: it.coll });
      else if (it.mode === 'drop-db') await call({ action: 'mongo_action', mongoOp: 'drop_database', connId: it.connId, schema: it.db, confirm: v });
      const msg = { create: `Created ${v}`, rename: `Renamed to ${v}`, 'drop-coll': `Dropped ${it.coll}`, 'drop-db': `Dropped database ${it.db}` }[it.mode];
      ms.inline = null;
      showToast(msg, 'success');
      await loadTablesForConnection(it.connId, { force: true });
    } catch (err) {
      it.busy = false;
      it.error = err.message;
      rerenderSidebar();
    }
  }

  async function toggleDb(connId, dbName) {
    const k = dbKey(connId, dbName);
    if (ms.expandedDbs.has(k)) {
      ms.expandedDbs.delete(k);
      rerenderSidebar();
      return;
    }
    ms.expandedDbs.add(k);
    const tState = dbState.tablesByConn.get(connId);
    const d = tState?.databases?.find((x) => x.name === dbName);
    if (d && d.loaded === false && !d.loading) {
      d.loading = true;
      rerenderSidebar();
      try {
        const res = await call({ action: 'list_tables', connId, mongoDb: dbName });
        tState.tables = [...(tState.tables || []).filter((t) => t.schema !== dbName), ...(res.tables || [])];
        d.loaded = true;
      } catch (err) {
        d.error = err.message;
      } finally {
        d.loading = false;
      }
    }
    rerenderSidebar();
  }

  function handleSidebarClick(e) {
    const tg = e.target.closest('[data-mongo-db-toggle]');
    if (tg) {
      toggleDb(tg.dataset.mongoDbToggle, tg.dataset.mongoDbname);
      return true;
    }
    const add = e.target.closest('[data-mongo-add-coll]');
    if (add) {
      const conn = findConnection(add.dataset.mongoAddColl);
      if (conn) startInline(conn, add.dataset.mongoDbname, 'create');
      return true;
    }
    const sh = e.target.closest('[data-mongo-shell]');
    if (sh) {
      const conn = findConnection(sh.dataset.mongoShell);
      if (conn) openShell(conn, sh.dataset.mongoDbname, '');
      return true;
    }
    if (e.target.closest('#btnMongoInlineCancel')) {
      ms.inline = null;
      rerenderSidebar();
      return true;
    }
    return false;
  }

  function wireSidebar(container) {
    const form = container.querySelector('#dbMongoInlineForm');
    if (form && ms.inline) {
      const inp = form.querySelector('#inpMongoInline');
      inp.oninput = () => {
        ms.inline.value = inp.value;
      };
      inp.onkeydown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          ms.inline = null;
          rerenderSidebar();
        }
      };
      form.onsubmit = (e) => {
        e.preventDefault();
        submitInline();
      };
    }
    container.querySelectorAll('[data-mongo-filter]').forEach((inp) => {
      inp.oninput = () => {
        const id = inp.dataset.mongoFilter;
        const pos = inp.selectionStart;
        ms.collFilter.set(id, inp.value);
        rerenderSidebar();
        const next = document.querySelector(`[data-mongo-filter="${CSS.escape(id)}"]`);
        if (next) {
          next.focus({ preventScroll: true });
          try {
            next.setSelectionRange(pos, pos);
          } catch {}
        }
      };
    });
  }

  function openCollection(conn, dbName, coll, view = 'documents') {
    dbState.selectedTableKey = `${conn.id}:${dbName}:${coll}`;
    const tab = openDbTableTabInWorkbench(conn, { schema: dbName, name: coll });
    if (tab?.db) {
      tab.db.mgView = view;
      if (!tab.db.data && !tab.loading) loadCollection(tab);
      else rerenderViewer();
    }
    rerenderSidebar();
    return tab;
  }

  function openShell(conn, dbName, text = '') {
    const tab = openDbQueryTabInWorkbench(conn, text, {});
    if (tab?.dbQuery) {
      tab.dbQuery.mongoDb = dbName || conn.database || '';
      rerenderViewer();
    }
    return tab;
  }

  function collRef(name) {
    return IDENT_RE.test(name) && !['getCollection', 'stats', 'runCommand', 'getSiblingDB'].includes(name) ? `db.${name}` : `db.getCollection(${JSON.stringify(name)})`;
  }

  function openCollectionMenu(anchor, conn, dbName, coll, kind) {
    const ro = conn.readOnly;
    openMenu(anchor, [
      { label: 'Open Documents', onClick: () => openCollection(conn, dbName, coll, 'documents') },
      { label: 'Aggregations', onClick: () => openCollection(conn, dbName, coll, 'aggregations') },
      { label: 'Schema', onClick: () => openCollection(conn, dbName, coll, 'schema') },
      { label: 'Indexes', disabled: kind === 'view', onClick: () => openCollection(conn, dbName, coll, 'indexes') },
      { sep: true },
      { label: 'Open in Shell', onClick: () => openShell(conn, dbName, `${collRef(coll)}.find({ }).limit(20)`) },
      {
        label: 'Count Documents',
        onClick: async () => {
          try {
            const r = await call({ action: 'run_query', connId: conn.id, mongoDb: dbName, sql: `${collRef(coll)}.countDocuments({})`, limit: 1 });
            showToast(`${coll}: ${Number(r.value).toLocaleString()} document(s)`, 'info');
          } catch (err) {
            showToast(err.message, 'error');
          }
        },
      },
      { label: 'Copy Name', onClick: () => copyText(coll, 'Copied collection name') },
      { sep: true },
      { label: 'Rename Collection…', disabled: ro || kind === 'view', onClick: () => startInline(conn, dbName, 'rename', coll) },
      { label: kind === 'view' ? 'Drop View…' : 'Drop Collection…', danger: true, disabled: ro, onClick: () => startInline(conn, dbName, 'drop-coll', coll) },
    ]);
  }

  function openDatabaseMenu(anchor, conn, dbName) {
    openMenu(anchor, [
      { label: 'Create Collection…', disabled: conn.readOnly, onClick: () => startInline(conn, dbName, 'create') },
      { label: 'Open Shell', onClick: () => openShell(conn, dbName, 'db.stats()') },
      { label: 'Refresh', onClick: () => loadTablesForConnection(conn.id, { force: true }) },
      { label: 'Copy Name', onClick: () => copyText(dbName, 'Copied database name') },
      { sep: true },
      { label: 'Drop Database…', danger: true, disabled: conn.readOnly, onClick: () => startInline(conn, dbName, 'drop-db') },
    ]);
  }

  // ---------------------------------------------------------------------------------------------------------
  // Documents rendering (shared by collection view & shell results)
  // ---------------------------------------------------------------------------------------------------------

  function valueHtml(v) {
    const k = ejsonKind(v);
    const cls = `mg-v mg-t-${k}`;
    if (k === 'string') {
      const s = v.length > 400 ? `${v.slice(0, 400)}…` : v;
      return `<span class="${cls}" title="${esc(v.slice(0, 1000))}">"${esc(s)}"</span>`;
    }
    if (k === 'object') return `<span class="${cls}">Object <span class="mg-dim">(${Object.keys(v).length} field${Object.keys(v).length === 1 ? '' : 's'})</span></span>`;
    if (k === 'array') return `<span class="${cls}">Array <span class="mg-dim">(${v.length})</span></span>`;
    return `<span class="${cls}">${esc(inlineShell(v, 300))}</span>`;
  }

  function fieldsHtml(obj, docIdx, prefix, depth, expanded, limit) {
    const entries = Array.isArray(obj) ? obj.map((v, i) => [String(i), v]) : Object.entries(obj);
    const shown = limit ? entries.slice(0, limit) : entries;
    let html = shown
      .map(([k, v]) => {
        const path = prefix ? `${prefix}.${k}` : k;
        const kind = ejsonKind(v);
        const nest = kind === 'object' || kind === 'array';
        const key = `${docIdx}:${path}`;
        const open = nest && expanded.has(key);
        const isEmpty = nest && (kind === 'array' ? !v.length : !Object.keys(v).length);
        return `
          <div class="mg-field" style="--mg-depth:${depth}">
            ${nest && !isEmpty ? `<button type="button" class="mg-toggle" data-mg-toggle="${esc(key)}" aria-expanded="${open}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(k)}">${open ? '▾' : '▸'}</button>` : '<span class="mg-toggle-sp"></span>'}
            <span class="mg-k ${Array.isArray(obj) ? 'mg-idx' : ''}">${esc(k)}</span><span class="mg-colon">:</span>
            ${isEmpty ? `<span class="mg-v mg-t-${kind}">${kind === 'array' ? '[]' : '{}'}</span>` : valueHtml(v)}
          </div>
          ${open ? fieldsHtml(v, docIdx, path, depth + 1, expanded, 200) : ''}`;
      })
      .join('');
    if (limit && entries.length > limit) {
      html += `<button type="button" class="db-link-btn mg-more" data-mg-more="${docIdx}" style="--mg-depth:${depth}">Show ${entries.length - limit} more field${entries.length - limit === 1 ? '' : 's'}</button>`;
    }
    return html;
  }

  function renderDocsHtml(docs, { view = 'list', selected = null, expanded = new Set(), moreDocs = new Set(), editable = false, columns = [], editingCell = null } = {}) {
    if (!docs.length) return '<div class="sidebar-empty">No documents.</div>';
    if (view === 'json') {
      return `<div class="mg-docs mg-docs-json scroller">${docs
        .map(
          (d, i) =>
            `<div class="mg-doc ${selected?.has(i) ? 'is-selected' : ''}" data-mg-doc="${i}">${docActionsHtml(i, editable, d, selected)}<pre class="mg-json">${esc(toShell(d))}</pre></div>`,
        )
        .join('')}</div>`;
    }
    if (view === 'table') {
      const cols = columns.length ? columns : [...new Set(docs.flatMap((d) => Object.keys(d || {})))].filter((c) => c !== '__sidekickTruncated');
      return `
        <div class="db-grid-wrap scroller mg-table-wrap" tabindex="-1">
          <table class="db-grid">
            <thead><tr>
              <th class="db-rownum-col">${editable ? `<button type="button" class="db-rowsel-all" data-mg-select-all title="Select all">#</button>` : '#'}</th>
              ${cols.map((c) => `<th><span class="db-th-text">${esc(c)}${c === '_id' ? '<span class="db-th-pk">ID</span>' : ''}</span></th>`).join('')}
            </tr></thead>
            <tbody>
              ${docs
                .map((d, i) => {
                  const sel = selected?.has(i);
                  return `<tr class="${sel ? 'is-row-selected' : ''}">
                    <td class="db-rownum-col db-rowsel ${sel ? 'is-selected' : ''}" data-mg-row="${i}" title="Select · double-click to edit">${i + 1}</td>
                    ${cols
                      .map((c) => {
                        const has = d && Object.prototype.hasOwnProperty.call(d, c);
                        const v = has ? d[c] : undefined;
                        if (editingCell && editingCell.row === i && editingCell.col === c) {
                          return `<td class="db-cell is-editing selected"><input type="text" class="db-cell-inline-input mg-cell-input" id="mgInlineCellInput" value="${esc(editingCell.value)}" ${editingCell.saving ? 'disabled' : ''} autocomplete="off" spellcheck="false" aria-label="Edit ${esc(c)}" /></td>`;
                        }
                        if (!has) return `<td class="db-cell db-null mg-missing" data-mg-cell="${i}" data-mg-col="${esc(c)}">—</td>`;
                        const k = ejsonKind(v);
                        const text = inlineShell(v, 160);
                        return `<td class="db-cell mg-t-${k} ${k === 'null' ? 'db-null' : ''}" data-mg-cell="${i}" data-mg-col="${esc(c)}" title="${esc(inlineShell(v, 600))}">${esc(k === 'string' ? v.slice(0, 160) : text)}</td>`;
                      })
                      .join('')}
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </div>`;
    }
    return `<div class="mg-docs scroller">${docs
      .map((d, i) => {
        const truncated = d && d.__sidekickTruncated;
        return `<div class="mg-doc ${selected?.has(i) ? 'is-selected' : ''}" data-mg-doc="${i}">
          ${docActionsHtml(i, editable && !truncated, d, selected)}
          <div class="mg-doc-body">
            ${truncated ? `<div class="mg-field"><span class="mg-k">_id</span><span class="mg-colon">:</span>${valueHtml(d._id)}</div><div class="notice-banner">Document is ${esc(String(d.__sidekickTruncated))} KB — too large to show here. Open it in the shell with a projection.</div>` : fieldsHtml(d && typeof d === 'object' ? d : { value: d }, i, '', 0, expanded, moreDocs.has(i) ? 0 : 25)}
          </div>
        </div>`;
      })
      .join('')}</div>`;
  }

  function docActionsHtml(i, editable, d, selected) {
    return `<div class="mg-doc-actions">
      ${editable ? `<label class="mg-doc-check" title="Select"><input type="checkbox" data-mg-check="${i}" ${selected?.has(i) ? 'checked' : ''} aria-label="Select document ${i + 1}" /></label>` : ''}
      ${editable ? `<button type="button" class="db-action" data-mg-edit="${i}" title="Edit Document">${codicon('edit')}</button>` : ''}
      <button type="button" class="db-action" data-mg-copy="${i}" title="Copy Document">${codicon('copy')}</button>
      ${editable ? `<button type="button" class="db-action" data-mg-clone="${i}" title="Clone Document">${codicon('files')}</button>` : ''}
      ${editable ? `<button type="button" class="db-action" data-mg-del="${i}" title="Delete Document">${codicon('trash')}</button>` : ''}
    </div>`;
  }

  function docsViewToggleHtml(view, idPrefix = 'mg') {
    return `<div class="db-segmented" role="group" aria-label="Document view">
      ${[
        ['list', 'list-tree', 'List'],
        ['table', 'table', 'Table'],
        ['json', 'json', 'JSON'],
      ]
        .map(
          ([v, icon, label]) =>
            `<button type="button" class="db-action ${view === v ? 'is-active' : ''}" data-${idPrefix}-view="${v}" title="${label} view" aria-pressed="${view === v}">${codicon(icon)}</button>`,
        )
        .join('')}
    </div>`;
  }

  // ---------------------------------------------------------------------------------------------------------
  // Collection tab
  // ---------------------------------------------------------------------------------------------------------

  function ensureState(db) {
    if (!db.mgView) db.mgView = db.viewMode === 'schema' ? 'schema' : 'documents';
    if (!db.docView) db.docView = 'list';
    if (!(db.selected instanceof Set)) db.selected = new Set();
    if (!(db.expanded instanceof Set)) db.expanded = new Set();
    if (!(db.moreDocs instanceof Set)) db.moreDocs = new Set();
    if (db.query === undefined) db.query = '';
    if (db.projection === undefined) db.projection = '';
    if (db.sort === undefined) db.sort = '';
    if (!db.limit || db.limit > 500) db.limit = 20;
    if (!db.agg) db.agg = { stages: [{ op: '$match', body: '{ }', on: true }], result: null, running: false, error: null, upTo: null };
  }

  async function loadCollection(tab) {
    const db = tab.db;
    if (!db) return;
    ensureState(db);
    tab.loading = true;
    tab.error = null;
    rerenderViewer();
    try {
      const res = await call({
        action: 'preview_table',
        connId: db.connId,
        schema: db.schema,
        table: db.table,
        limit: db.limit,
        offset: db.offset || 0,
        query: db.query || '',
        projection: db.projection || '',
        sort: db.sort || '',
      });
      db.data = res;
      db.selected = new Set();
      db.moreDocs = new Set();
      db.confirmDelete = null;
      db.editingCell = null;
      if (db.editor && db.editor.mode !== 'insert') db.editor = null;
      if (db.query?.trim()) {
        db.queryHistory = [db.query, ...(db.queryHistory || []).filter((x) => x !== db.query)].slice(0, 12);
      }
      tab.loading = false;
      tab.error = null;
    } catch (err) {
      tab.loading = false;
      tab.error = err.message;
    } finally {
      rerenderViewer();
    }
  }

  async function loadSchemaInfo(tab, { force = false } = {}) {
    const db = tab.db;
    if (db.schemaInfo?.loading || (db.schemaInfo?.data && !force)) return;
    db.schemaInfo = { loading: true, error: null, data: db.schemaInfo?.data || null };
    rerenderViewer();
    try {
      const data = await call({ action: 'table_structure', connId: db.connId, schema: db.schema, table: db.table });
      db.schemaInfo = { loading: false, error: null, data };
    } catch (err) {
      db.schemaInfo = { loading: false, error: err.message, data: null };
    }
    rerenderViewer();
  }

  function openEditor(tab, mode, idx = null) {
    const db = tab.db;
    const doc = idx != null ? db.data?.docs?.[idx] : null;
    let text = '{\n  \n}';
    if (doc && mode === 'edit') text = toShell(doc);
    if (doc && mode === 'clone') {
      const { _id, ...rest } = doc;
      text = toShell(rest);
    }
    db.editor = { mode: mode === 'clone' ? 'insert' : mode, idx, docId: mode === 'edit' ? doc?._id : undefined, text, saving: false, error: null, cloneOf: mode === 'clone' ? idx : null };
    rerenderViewer();
    queueMicrotask(() => {
      const ta = document.getElementById('mgDocEditor');
      if (ta) {
        ta.focus();
        if (mode === 'insert') ta.setSelectionRange(4, 4);
      }
    });
  }

  async function saveEditor(tab) {
    const db = tab.db;
    const ed = db.editor;
    if (!ed || ed.saving) return;
    ed.saving = true;
    ed.error = null;
    rerenderViewer();
    try {
      if (ed.mode === 'edit') {
        await call({ action: 'mongo_action', mongoOp: 'replace', connId: db.connId, schema: db.schema, table: db.table, docId: ed.docId, doc: ed.text });
        showToast('Document updated', 'success');
      } else {
        const r = await call({ action: 'mongo_action', mongoOp: 'insert', connId: db.connId, schema: db.schema, table: db.table, doc: ed.text });
        showToast(`Inserted ${r.affected} document${r.affected === 1 ? '' : 's'}`, 'success');
      }
      db.editor = null;
      await loadCollection(tab);
    } catch (err) {
      ed.saving = false;
      ed.error = err.message;
      rerenderViewer();
    }
  }

  async function performDelete(tab) {
    const db = tab.db;
    const c = db.confirmDelete;
    if (!c || c.busy) return;
    c.busy = true;
    rerenderViewer();
    try {
      const r = await call({ action: 'mongo_action', mongoOp: 'delete', connId: db.connId, schema: db.schema, table: db.table, ids: c.ids });
      db.confirmDelete = null;
      showToast(`Deleted ${r.affected} document${r.affected === 1 ? '' : 's'}`, 'success');
      await loadCollection(tab);
    } catch (err) {
      c.busy = false;
      showToast(err.message, 'error');
      rerenderViewer();
    }
  }

  async function saveCell(tab) {
    const db = tab.db;
    const ec = db.editingCell;
    if (!ec || ec.saving) return;
    const doc = db.data?.docs?.[ec.row];
    if (!doc) return;
    if (ec.value === ec.original) {
      db.editingCell = null;
      rerenderViewer();
      return;
    }
    ec.saving = true;
    rerenderViewer();
    try {
      await call({ action: 'mongo_action', mongoOp: 'set_field', connId: db.connId, schema: db.schema, table: db.table, docId: doc._id, field: ec.col, value: ec.value });
      db.editingCell = null;
      showToast(`Updated ${ec.col}`, 'success');
      await loadCollection(tab);
    } catch (err) {
      ec.saving = false;
      showToast(err.message, 'error');
      rerenderViewer();
    }
  }

  async function runExplain(tab) {
    const db = tab.db;
    db.explain = { loading: true };
    rerenderViewer();
    try {
      const r = await call({ action: 'mongo_action', mongoOp: 'explain', connId: db.connId, schema: db.schema, table: db.table, query: db.query || '', sort: db.sort || '' });
      db.explain = { loading: false, summary: r.summary, raw: r.explain };
    } catch (err) {
      db.explain = { loading: false, error: err.message };
    }
    rerenderViewer();
  }

  function pipelineText(agg, upTo = null) {
    const stages = agg.stages.filter((s) => s.on);
    const cut = upTo == null ? stages : stages.slice(0, upTo + 1);
    return `[\n${cut.map((s) => `  { ${s.op}: ${String(s.body || '').trim() || '{}'} }`).join(',\n')}\n]`;
  }

  async function runAggregation(tab, upTo = null) {
    const db = tab.db;
    const agg = db.agg;
    agg.running = true;
    agg.error = null;
    agg.upTo = upTo;
    rerenderViewer();
    try {
      const r = await call({ action: 'mongo_action', mongoOp: 'aggregate', connId: db.connId, schema: db.schema, table: db.table, pipeline: pipelineText(agg, upTo), limit: agg.limit || 50 });
      agg.result = r;
    } catch (err) {
      agg.error = err.message;
      agg.result = null;
    } finally {
      agg.running = false;
      rerenderViewer();
    }
  }

  async function exportCollection(tab, format) {
    const db = tab.db;
    try {
      const r = await call({ action: 'mongo_action', mongoOp: 'export', connId: db.connId, schema: db.schema, table: db.table, query: db.query || '', sort: db.sort || '', limit: 10000, format: format === 'ndjson' ? 'ndjson' : 'json' });
      triggerDownloadOrCopy(r.content, `${db.table}.${format === 'ndjson' ? 'ndjson' : 'json'}`, 'application/json;charset=utf-8', showToast);
      if (r.truncated) showToast(`Exported first ${r.count} documents (payload limit). Narrow the filter to export the rest.`, 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function runImport(tab) {
    const db = tab.db;
    const imp = db.importPanel;
    if (!imp || imp.busy) return;
    imp.busy = true;
    imp.error = null;
    rerenderViewer();
    try {
      const r = await call({ action: 'mongo_action', mongoOp: 'import', connId: db.connId, schema: db.schema, table: db.table, text: imp.text });
      db.importPanel = null;
      showToast(`Imported ${r.affected} of ${r.total} document(s)${r.errors?.length ? ` · ${r.errors[0]}` : ''}`, r.errors?.length ? 'error' : 'success');
      await loadCollection(tab);
    } catch (err) {
      imp.busy = false;
      imp.error = err.message;
      rerenderViewer();
    }
  }

  function renderCollectionTab(tab, body) {
    const db = tab.db;
    ensureState(db);
    const res = db.data;
    const conn = findConnection(db.connId);
    const ro = Boolean(conn?.readOnly);
    const isView = res && false;
    const view = db.mgView;
    if (!res && !tab.loading && !tab.error) queueMicrotask(() => loadCollection(tab));
    if ((view === 'schema' || view === 'indexes') && !db.schemaInfo) queueMicrotask(() => loadSchemaInfo(tab));

    const viewTabs = [
      ['documents', 'Documents', res?.totalCount != null ? (res.countExact ? res.totalCount.toLocaleString() : `~${res.totalCount.toLocaleString()}`) : ''],
      ['aggregations', 'Aggregations', ''],
      ['schema', 'Schema', ''],
      ['indexes', 'Indexes', db.schemaInfo?.data?.indexes ? db.schemaInfo.data.indexes.length : ''],
    ]
      .map(
        ([id, label, n]) =>
          `<button type="button" role="tab" aria-selected="${view === id}" class="db-viewtab ${view === id ? 'is-active' : ''}" data-mg-tab="${id}">${label}${n !== '' ? `<span class="db-count">${esc(String(n))}</span>` : ''}</button>`,
      )
      .join('');

    const toolbar = `
      <div class="db-toolbar">
        <div class="db-viewtabs" role="tablist" aria-label="Collection view">${viewTabs}</div>
        <div class="db-toolbar-spacer"></div>
        <span class="db-page-meta mg-ns" title="Namespace">${esc(db.schema)}.${esc(db.table)}</span>
        ${conn?.envTag ? `<span class="host-meta-tag db-env-tag is-${esc(conn.envTag)}">${esc(ENV_TAG_LABEL[conn.envTag] || conn.envTag)}</span>` : ''}
        ${ro ? `<span class="db-ro-badge" title="Read-only connection">${DB_ICONS.lock}</span>` : ''}
        <div class="db-actionbar" role="toolbar" aria-label="Collection actions">
          ${actionBtn({ id: 'btnMgRefresh', icon: 'refresh', title: tab.loading ? 'Loading…' : 'Refresh', disabled: tab.loading, extraClass: tab.loading ? 'is-spinning' : '' })}
          ${actionBtn({ id: 'btnMgShell', icon: 'terminal', title: 'Open in Shell' })}
          ${actionBtn({ id: 'btnMgExport', icon: 'export', title: 'Export…' })}
          ${actionBtn({ id: 'btnMgImport', icon: 'cloud-upload', title: 'Import Documents…', disabled: ro })}
        </div>
      </div>
      ${tab.error ? `<div class="db-banner-error" role="alert">${esc(tab.error)}</div>` : ''}`;

    let main = '';
    if (db.importPanel) {
      main += `
        <div class="mg-panel mg-import">
          <div class="mg-panel-head"><strong>Import into ${esc(db.table)}</strong><span class="db-toolbar-spacer"></span>
            <button type="button" class="btn-sm secondary" id="btnMgImportFile">Choose File…</button><input type="file" id="mgImportFileInput" accept=".json,.ndjson,.jsonl,application/json" hidden />
          </div>
          <textarea id="mgImportText" class="db-sql-input mg-editor-ta" rows="8" spellcheck="false" placeholder='[ { "name": "Ada" }, { "name": "Linus" } ]  — JSON array, NDJSON (one document per line) or mongosh syntax'>${esc(db.importPanel.text || '')}</textarea>
          ${db.importPanel.error ? `<div class="hosts-error">${esc(db.importPanel.error)}</div>` : ''}
          <div class="mg-panel-actions"><button type="button" class="btn-sm primary" id="btnMgImportRun" ${db.importPanel.busy ? 'disabled' : ''}>${db.importPanel.busy ? 'Importing…' : 'Import'}</button><button type="button" class="btn-sm secondary" id="btnMgImportCancel">Cancel</button></div>
        </div>`;
    }

    if (view === 'documents') main += renderDocumentsView(tab, db, res, ro, isView);
    else if (view === 'aggregations') main += renderAggregationsView(db, ro);
    else if (view === 'schema') main += renderSchemaView(db);
    else if (view === 'indexes') main += renderIndexesView(db, ro);

    // Keep scroll position of the document list across re-renders
    const prevScroll = body.querySelector('.mg-docs, .mg-table-wrap');
    const keep = body.dataset.mgSig === `${tab.key}:${view}:${db.docView}:${db.offset}` && prevScroll ? { top: prevScroll.scrollTop, left: prevScroll.scrollLeft } : null;
    body.innerHTML = `${toolbar}${main}`;
    body.dataset.mgSig = `${tab.key}:${view}:${db.docView}:${db.offset}`;
    const nextScroll = body.querySelector('.mg-docs, .mg-table-wrap');
    if (keep && nextScroll) {
      nextScroll.scrollTop = keep.top;
      nextScroll.scrollLeft = keep.left;
    }
    wireCollectionTab(tab, body, db, res, ro);
  }

  function renderDocumentsView(tab, db, res, ro) {
    const docs = res?.docs || [];
    const showOpts = db.showOptions || db.projection || db.sort;
    const total = res?.totalCount;
    const start = docs.length ? (db.offset || 0) + 1 : 0;
    const end = (db.offset || 0) + docs.length;
    const canPrev = (db.offset || 0) > 0;
    const canNext = total != null ? end < total : docs.length >= db.limit;
    const selected = db.selected;
    const queryBar = `
      <form class="mg-querybar" id="mgQueryForm" autocomplete="off">
        <div class="mg-q-row">
          <label class="mg-q-label" for="mgQFilter">Filter</label>
          <input type="text" class="mg-q-input" id="mgQFilter" value="${esc(db.query || '')}" placeholder="{ field: 'value' }  ·  { age: { $gt: 18 } }  ·  { _id: ObjectId('…') }" spellcheck="false" aria-label="Filter" />
          ${(db.queryHistory || []).length ? actionBtn({ id: 'btnMgQHist', icon: 'history', title: 'Recent filters' }) : ''}
          <button type="button" class="db-link-btn" id="btnMgOptions">${showOpts ? 'Fewer options' : 'Options'}</button>
          <button type="submit" class="btn-sm primary" id="btnMgFind" ${tab.loading ? 'disabled' : ''}>Find</button>
          <button type="button" class="btn-sm secondary" id="btnMgReset">Reset</button>
          ${actionBtn({ id: 'btnMgExplain', icon: 'debug-alt', title: 'Explain this query' })}
        </div>
        ${
          showOpts
            ? `<div class="mg-q-row">
          <label class="mg-q-label" for="mgQProject">Project</label>
          <input type="text" class="mg-q-input" id="mgQProject" value="${esc(db.projection || '')}" placeholder="{ name: 1, email: 1 }" spellcheck="false" aria-label="Projection" />
          <label class="mg-q-label" for="mgQSort">Sort</label>
          <input type="text" class="mg-q-input" id="mgQSort" value="${esc(db.sort || '')}" placeholder="{ createdAt: -1 }" spellcheck="false" aria-label="Sort" />
        </div>`
            : ''
        }
      </form>`;

    const actionbar = `
      <div class="db-toolbar mg-docbar">
        <div class="db-actionbar" role="toolbar" aria-label="Document actions">
          ${actionBtn({ id: 'btnMgAdd', icon: 'add', title: 'Add Document', disabled: ro })}
          ${actionBtn({ id: 'btnMgEditSel', icon: 'edit', title: 'Edit Document', disabled: ro || selected.size !== 1 })}
          ${actionBtn({ id: 'btnMgCloneSel', icon: 'files', title: 'Clone Document', disabled: ro || selected.size !== 1 })}
          ${actionBtn({ id: 'btnMgDelSel', icon: 'trash', title: 'Delete Selected', disabled: ro || !selected.size, badge: selected.size > 1 ? selected.size : '' })}
        </div>
        <span class="db-action-sep" aria-hidden="true"></span>
        ${docsViewToggleHtml(db.docView)}
        ${db.docView === 'list' ? `<div class="db-actionbar">${actionBtn({ id: 'btnMgExpandAll', icon: 'expand-all', title: 'Expand all fields' })}${actionBtn({ id: 'btnMgCollapseAll', icon: 'collapse-all', title: 'Collapse all fields' })}</div>` : ''}
        <div class="db-toolbar-spacer"></div>
        <div class="db-pager">
          <span class="db-page-meta" title="${res?.durationMs != null ? `Loaded in ${res.durationMs} ms` : ''}">${docs.length ? `${start}–${end}` : '0'}${total != null ? ` of ${res.countExact ? '' : '~'}${total.toLocaleString()}` : ''}</span>
          ${actionBtn({ id: 'btnMgPrev', icon: 'chevronLeft', title: 'Previous Page', disabled: !(canPrev && !tab.loading) })}
          ${actionBtn({ id: 'btnMgNext', icon: 'chevronRight', title: 'Next Page', disabled: !(canNext && !tab.loading) })}
          <select id="selMgLimit" class="db-select" aria-label="Documents per page">
            ${[10, 20, 50, 100, 200].map((n) => `<option value="${n}" ${db.limit === n ? 'selected' : ''}>${n} / page</option>`).join('')}
          </select>
        </div>
      </div>`;

    let confirm = '';
    if (db.confirmDelete) {
      const n = db.confirmDelete.ids.length;
      confirm = `
        <div class="db-confirm-bar" role="alertdialog">
          <span class="db-confirm-icon">${codicon('warning')}</span>
          <span class="db-confirm-text">Delete ${n} document${n === 1 ? '' : 's'} from <code>${esc(db.table)}</code>?<span class="db-confirm-sub">${esc(db.confirmDelete.ids.slice(0, 3).map(idKey).join(', '))}${n > 3 ? ` and ${n - 3} more` : ''}. This cannot be undone.</span></span>
          <span class="db-confirm-actions">
            <button type="button" class="btn-sm primary" id="btnMgConfirmDel" ${db.confirmDelete.busy ? 'disabled' : ''}>${db.confirmDelete.busy ? 'Deleting…' : 'Delete'}</button>
            <button type="button" class="btn-sm secondary" id="btnMgCancelDel">Cancel</button>
          </span>
        </div>`;
    }

    let explainHtml = '';
    if (db.explain) {
      const e = db.explain;
      const s = e.summary;
      explainHtml = `<div class="mg-panel mg-explain">
        <div class="mg-panel-head"><strong>Explain plan</strong><span class="db-toolbar-spacer"></span>${e.raw ? '<button type="button" class="db-link-btn" id="btnMgExplainRaw">Copy raw</button>' : ''}<button type="button" class="db-action" id="btnMgExplainClose" title="Close">${codicon('close')}</button></div>
        ${
          e.loading
            ? '<div class="db-tree-msg">Explaining…</div>'
            : e.error
              ? `<div class="db-err-text">${esc(e.error)}</div>`
              : `<div class="mg-explain-grid">
            <div><span class="mg-dim">Plan</span> ${s.stages.map((x) => `<span class="mg-stage-chip ${/COLLSCAN/.test(x) ? 'is-warn' : ''}">${esc(x)}</span>`).join(' → ')}</div>
            <div><span class="mg-dim">Index used</span> ${s.usesIndex ? '<span class="mg-ok">yes</span>' : '<span class="mg-warn">no (collection scan)</span>'}</div>
            <div><span class="mg-dim">Returned</span> ${s.nReturned ?? '—'} · <span class="mg-dim">docs examined</span> ${s.totalDocsExamined ?? '—'} · <span class="mg-dim">keys examined</span> ${s.totalKeysExamined ?? '—'} · <span class="mg-dim">time</span> ${s.executionTimeMillis ?? '—'} ms</div>
          </div>`
        }
      </div>`;
    }

    let editorHtml = '';
    if (db.editor) {
      const ed = db.editor;
      editorHtml = `
        <aside class="db-row-form mg-doc-editor" aria-label="Document editor">
          <div class="db-row-form-head"><strong>${ed.mode === 'edit' ? 'Edit Document' : ed.cloneOf != null ? 'Clone Document' : 'Insert Document'}</strong><span class="db-toolbar-spacer"></span><button type="button" class="db-action" id="btnMgEdClose" title="Close">${codicon('close')}</button></div>
          <div class="mg-editor-hint">${ed.mode === 'edit' ? 'Edit fields in mongosh syntax. _id cannot change.' : 'One document, or an array of documents. ObjectId("…"), ISODate("…"), NumberLong("…") are supported.'}</div>
          <textarea id="mgDocEditor" class="db-sql-input mg-editor-ta" spellcheck="false" aria-label="Document text">${esc(ed.text)}</textarea>
          ${ed.error ? `<div class="hosts-error" role="alert">${esc(ed.error)}</div>` : ''}
          <div class="db-row-form-actions"><button type="button" class="btn-sm primary" id="btnMgEdSave" ${ed.saving ? 'disabled' : ''}>${ed.saving ? 'Saving…' : ed.mode === 'edit' ? 'Update' : 'Insert'}</button><button type="button" class="btn-sm secondary" id="btnMgEdCancel">Cancel</button><span class="db-inspector-hint">⌘↵ to save · Esc to cancel</span></div>
        </aside>`;
    }

    const docsHtml = tab.loading && !res
      ? '<div class="sidebar-empty">Loading documents…</div>'
      : renderDocsHtml(docs, {
          view: db.docView,
          selected,
          expanded: db.expanded,
          moreDocs: db.moreDocs,
          editable: !ro,
          columns: res?.columns || [],
          editingCell: db.editingCell,
        });
    const truncated = res?.truncatedReason ? `<div class="notice-banner">${esc(res.truncatedReason)}</div>` : '';
    return `${queryBar}${actionbar}${confirm}${explainHtml}${truncated}${editorHtml ? `<div class="db-split"><div class="db-split-main">${docsHtml}</div>${editorHtml}</div>` : docsHtml}`;
  }

  function renderAggregationsView(db, ro) {
    const agg = db.agg;
    const stagesHtml = agg.stages
      .map(
        (st, i) => `
        <div class="mg-stage ${st.on ? '' : 'is-off'}" data-mg-stage="${i}">
          <div class="mg-stage-head">
            <span class="mg-stage-num">${i + 1}</span>
            <select class="db-select mg-stage-op" data-mg-stage-op="${i}" aria-label="Stage ${i + 1} operator">
              ${STAGE_OPS.map((op) => `<option value="${op}" ${st.op === op ? 'selected' : ''}>${op}</option>`).join('')}
            </select>
            <label class="db-checkbox" title="Include this stage"><input type="checkbox" data-mg-stage-on="${i}" ${st.on ? 'checked' : ''} /> on</label>
            <span class="db-toolbar-spacer"></span>
            <button type="button" class="db-action" data-mg-stage-run="${i}" title="Preview output up to this stage">${codicon('play')}</button>
            <button type="button" class="db-action" data-mg-stage-up="${i}" title="Move up" ${i === 0 ? 'disabled' : ''}>${codicon('arrow-up')}</button>
            <button type="button" class="db-action" data-mg-stage-down="${i}" title="Move down" ${i === agg.stages.length - 1 ? 'disabled' : ''}>${codicon('arrow-down')}</button>
            <button type="button" class="db-action" data-mg-stage-del="${i}" title="Remove stage">${codicon('trash')}</button>
          </div>
          <textarea class="db-sql-input mg-stage-body" data-mg-stage-body="${i}" rows="${Math.min(10, Math.max(2, String(st.body || '').split('\n').length))}" spellcheck="false" aria-label="Stage ${i + 1} body">${esc(st.body || '')}</textarea>
        </div>`,
      )
      .join('');
    const r = agg.result;
    return `
      <div class="mg-agg">
        <div class="mg-agg-stages scroller">
          ${stagesHtml}
          <div class="mg-agg-actions">
            <button type="button" class="btn-sm secondary" id="btnMgAddStage">${codicon('add')} Add Stage</button>
            <span class="db-toolbar-spacer"></span>
            <button type="button" class="db-link-btn" id="btnMgAggCopy">Copy pipeline</button>
            <button type="button" class="db-link-btn" id="btnMgAggShell">Open in shell</button>
            <button type="button" class="btn-sm primary" id="btnMgAggRun" ${agg.running ? 'disabled' : ''}>${codicon('play')} ${agg.running ? 'Running…' : 'Run Pipeline'}</button>
          </div>
          ${agg.stages.some((s) => s.on && (s.op === '$out' || s.op === '$merge')) ? `<div class="notice-banner">${ro ? 'This connection is read-only: $out / $merge will be refused.' : '$out / $merge write their output when the pipeline runs.'}</div>` : ''}
        </div>
        <div class="mg-agg-output">
          <div class="db-toolbar mg-docbar">
            <strong class="db-toolbar-title">${agg.upTo != null ? `Output of stage ${agg.upTo + 1}` : 'Output'}</strong>
            <span class="db-page-meta">${r ? `${r.docs?.length ?? 0} document(s) · ${r.durationMs ?? 0} ms` : ''}</span>
            <div class="db-toolbar-spacer"></div>
            ${docsViewToggleHtml(db.aggView || 'list', 'mga')}
          </div>
          ${agg.error ? `<div class="db-banner-error" role="alert">${esc(agg.error)}</div>` : ''}
          ${r?.truncatedReason ? `<div class="notice-banner">${esc(r.truncatedReason)}</div>` : ''}
          ${r ? (r.docs?.length ? renderDocsHtml(r.docs, { view: db.aggView || 'list', expanded: db.aggExpanded || (db.aggExpanded = new Set()), moreDocs: new Set(), editable: false, columns: r.columns || [] }) : r.value !== undefined ? `<pre class="mg-json">${esc(toShell(r.value))}</pre>` : '<div class="sidebar-empty">Pipeline returned no documents.</div>') : '<div class="sidebar-empty">Run the pipeline (or ▶ on a stage) to preview its output.</div>'}
        </div>
      </div>`;
  }

  function renderSchemaView(db) {
    const si = db.schemaInfo;
    if (!si || (si.loading && !si.data)) return '<div class="sidebar-empty">Sampling documents…</div>';
    if (si.error) return `<div class="sidebar-empty"><div class="db-err-text">${esc(si.error)}</div><button type="button" class="btn-sm secondary" id="btnMgSchemaRetry">Retry</button></div>`;
    const d = si.data;
    const st = d.stats || {};
    const stat = (label, value) => `<div class="db-stat-card"><div class="db-stat-label">${esc(label)}</div><div class="db-stat-value">${esc(value == null || value === '' ? '—' : String(value))}</div></div>`;
    return `
      <div class="db-info-scroll scroller">
        <div class="db-stat-grid">
          ${stat('Documents', st.count != null ? Number(st.count).toLocaleString() : '')}
          ${stat('Avg. size', st.avgObjSize != null ? formatBytes(st.avgObjSize) : '')}
          ${stat('Data size', st.size != null ? formatBytes(st.size) : '')}
          ${stat('Storage', st.storageSize != null ? formatBytes(st.storageSize) : '')}
          ${stat('Indexes', `${(d.indexes || []).length}${st.totalIndexSize != null ? ` · ${formatBytes(st.totalIndexSize)}` : ''}`)}
        </div>
        <div class="db-section-title">Fields <span class="mg-dim">sampled from ${d.sampleSize} document(s)</span><span class="db-toolbar-spacer"></span><button type="button" class="db-link-btn" id="btnMgResample">${si.loading ? 'Sampling…' : 'Resample'}</button></div>
        ${
          d.fields?.length
            ? `<table class="db-grid db-schema-grid mg-schema"><thead><tr><th>Field</th><th>Types</th><th>Presence</th><th>Sample</th><th></th></tr></thead><tbody>
          ${d.fields
            .map(
              (f) => `<tr>
              <td class="db-cell db-mono" style="padding-left:${8 + (f.path.split('.').length - 1) * 14}px">${esc(f.path.split('.').pop())}${f.path.includes('.') ? `<span class="mg-dim"> · ${esc(f.path)}</span>` : ''}</td>
              <td class="db-cell">${f.types.map((t) => `<span class="mg-type-chip mg-t-${esc(t)}">${esc(t)}</span>`).join(' ')}</td>
              <td class="db-cell"><span class="mg-presence" title="${f.presence}% of sampled documents"><span style="width:${Math.max(2, f.presence)}%"></span></span> ${f.presence}%</td>
              <td class="db-cell mg-dim">${f.sample != null ? esc(f.sample) : ''}</td>
              <td class="db-cell"><button type="button" class="db-link-btn" data-mg-filter-field="${esc(f.path)}" title="Find documents where this field exists">exists</button></td>
            </tr>`,
            )
            .join('')}
          </tbody></table>`
            : '<div class="db-tree-msg">No fields found (empty collection).</div>'
        }
      </div>`;
  }

  function renderIndexesView(db, ro) {
    const si = db.schemaInfo;
    if (!si || (si.loading && !si.data)) return '<div class="sidebar-empty">Loading indexes…</div>';
    if (si.error) return `<div class="sidebar-empty"><div class="db-err-text">${esc(si.error)}</div><button type="button" class="btn-sm secondary" id="btnMgSchemaRetry">Retry</button></div>`;
    const indexes = si.data.indexes || [];
    const sizes = si.data.stats?.indexSizes || {};
    const f = db.indexForm;
    const drop = db.confirmDropIndex;
    return `
      <div class="db-info-scroll scroller">
        <div class="db-section-title">Indexes <span class="db-count">${indexes.length}</span><span class="db-toolbar-spacer"></span>${ro ? '' : `<button type="button" class="btn-sm secondary" id="btnMgNewIndex">${codicon('add')} Create Index</button>`}</div>
        ${
          f
            ? `<form class="mg-panel mg-index-form" id="mgIndexForm">
          <div class="mg-q-row"><label class="mg-q-label" for="mgIdxKeys">Keys</label><input type="text" class="mg-q-input" id="mgIdxKeys" value="${esc(f.keys)}" placeholder="{ email: 1 }  ·  { name: 'text' }  ·  { loc: '2dsphere' }" spellcheck="false" /></div>
          <div class="mg-q-row"><label class="mg-q-label" for="mgIdxName">Name</label><input type="text" class="mg-q-input" id="mgIdxName" value="${esc(f.name || '')}" placeholder="optional" spellcheck="false" />
            <label class="mg-q-label" for="mgIdxTtl">TTL (s)</label><input type="number" min="0" class="mg-q-input mg-q-small" id="mgIdxTtl" value="${esc(f.ttl || '')}" placeholder="—" /></div>
          <div class="mg-q-row"><label class="mg-q-label" for="mgIdxPartial">Partial</label><input type="text" class="mg-q-input" id="mgIdxPartial" value="${esc(f.partial || '')}" placeholder="{ status: 'active' } (optional)" spellcheck="false" /></div>
          <div class="mg-q-row"><label class="db-checkbox"><input type="checkbox" id="mgIdxUnique" ${f.unique ? 'checked' : ''} /> Unique</label><label class="db-checkbox"><input type="checkbox" id="mgIdxSparse" ${f.sparse ? 'checked' : ''} /> Sparse</label><label class="db-checkbox"><input type="checkbox" id="mgIdxHidden" ${f.hidden ? 'checked' : ''} /> Hidden</label>
            <span class="db-toolbar-spacer"></span><button type="submit" class="btn-sm primary" ${f.busy ? 'disabled' : ''}>${f.busy ? 'Creating…' : 'Create'}</button><button type="button" class="btn-sm secondary" id="btnMgIdxCancel">Cancel</button></div>
          ${f.error ? `<div class="hosts-error">${esc(f.error)}</div>` : ''}
        </form>`
            : ''
        }
        ${drop ? `<div class="db-confirm-bar"><span class="db-confirm-icon">${codicon('warning')}</span><span class="db-confirm-text">Drop index <code>${esc(drop.name)}</code>? Queries relying on it get slower immediately.</span><span class="db-confirm-actions"><button type="button" class="btn-sm primary" id="btnMgDropIdxYes" ${drop.busy ? 'disabled' : ''}>${drop.busy ? 'Dropping…' : 'Drop'}</button><button type="button" class="btn-sm secondary" id="btnMgDropIdxNo">Cancel</button></span></div>` : ''}
        <table class="db-grid db-schema-grid"><thead><tr><th>Name</th><th>Keys</th><th>Properties</th><th>Size</th><th></th></tr></thead><tbody>
          ${indexes
            .map((ix) => {
              const props = [ix.unique ? 'UNIQUE' : '', ix.sparse ? 'SPARSE' : '', ix.expireAfterSeconds != null ? `TTL ${ix.expireAfterSeconds}s` : '', ix.partialFilterExpression ? 'PARTIAL' : '', ix.hidden ? 'HIDDEN' : '', ix.textIndexVersion ? 'TEXT' : '']
                .filter(Boolean)
                .map((p) => `<span class="db-pk-tag">${p}</span>`)
                .join(' ');
              return `<tr><td class="db-cell"><strong>${esc(ix.name)}</strong></td><td class="db-cell db-mono">${esc(inlineShell(ix.key))}</td><td class="db-cell">${props}</td><td class="db-cell">${sizes[ix.name] != null ? esc(formatBytes(sizes[ix.name])) : ''}</td>
                <td class="db-cell">${ix.name !== '_id_' && !ro ? `<button type="button" class="db-action" data-mg-drop-idx="${esc(ix.name)}" title="Drop index">${codicon('trash')}</button>` : ''}</td></tr>`;
            })
            .join('')}
        </tbody></table>
      </div>`;
  }

  function wireCollectionTab(tab, body, db, res, ro) {
    const docs = res?.docs || [];
    body.querySelectorAll('[data-mg-tab]').forEach((b) => {
      b.onclick = () => {
        db.mgView = b.dataset.mgTab;
        db.viewMode = db.mgView === 'schema' ? 'schema' : 'data';
        onSessionChange?.();
        rerenderViewer();
      };
    });
    const q = (sel) => body.querySelector(sel);
    const on = (sel, fn) => {
      const el = q(sel);
      if (el) el.onclick = fn;
    };
    on('#btnMgRefresh', () => {
      if (db.mgView === 'schema' || db.mgView === 'indexes') loadSchemaInfo(tab, { force: true });
      else if (db.mgView === 'aggregations') runAggregation(tab, db.agg.upTo);
      else loadCollection(tab);
    });
    on('#btnMgShell', () => {
      const conn = findConnection(db.connId);
      if (conn) openShell(conn, db.schema, `${collRef(db.table)}.find(${db.query?.trim() || '{ }'}${db.projection?.trim() ? `, ${db.projection.trim()}` : ''})${db.sort?.trim() ? `.sort(${db.sort.trim()})` : ''}.limit(${db.limit})`);
    });
    const exp = q('#btnMgExport');
    if (exp) {
      exp.onclick = () =>
        openMenu(exp, [
          { label: 'Export as JSON array', hint: db.query ? 'current filter' : 'all', onClick: () => exportCollection(tab, 'json') },
          { label: 'Export as NDJSON', hint: db.query ? 'current filter' : 'all', onClick: () => exportCollection(tab, 'ndjson') },
          { sep: true },
          { label: 'Copy this page as JSON', disabled: !docs.length, onClick: () => copyText(`[\n${docs.map((d) => toShell(d)).join(',\n')}\n]`, 'Copied documents') },
        ]);
    }
    on('#btnMgImport', () => {
      db.importPanel = db.importPanel ? null : { text: '', busy: false, error: null };
      rerenderViewer();
    });
    // Import panel
    const impTa = q('#mgImportText');
    if (impTa) impTa.oninput = () => (db.importPanel.text = impTa.value);
    on('#btnMgImportRun', () => runImport(tab));
    on('#btnMgImportCancel', () => {
      db.importPanel = null;
      rerenderViewer();
    });
    const fileBtn = q('#btnMgImportFile');
    const fileInp = q('#mgImportFileInput');
    if (fileBtn && fileInp) {
      fileBtn.onclick = () => fileInp.click();
      fileInp.onchange = async () => {
        const f = fileInp.files?.[0];
        if (!f) return;
        db.importPanel.text = await f.text();
        rerenderViewer();
      };
    }

    if (db.mgView === 'documents') wireDocuments(tab, body, db, docs, ro);
    else if (db.mgView === 'aggregations') wireAggregations(tab, body, db);
    else wireSchemaIndexes(tab, body, db);
  }

  function wireDocuments(tab, body, db, docs, ro) {
    const q = (sel) => body.querySelector(sel);
    const syncQuery = () => {
      const f = q('#mgQFilter');
      const p = q('#mgQProject');
      const s = q('#mgQSort');
      if (f) db.query = f.value;
      if (p) db.projection = p.value;
      if (s) db.sort = s.value;
    };
    const form = q('#mgQueryForm');
    if (form) {
      form.onsubmit = (e) => {
        e.preventDefault();
        syncQuery();
        db.offset = 0;
        db.explain = null;
        onSessionChange?.();
        loadCollection(tab);
      };
      form.oninput = syncQuery;
    }
    const histBtn = q('#btnMgQHist');
    if (histBtn) {
      histBtn.onclick = () =>
        openMenu(
          histBtn,
          (db.queryHistory || []).map((h) => ({
            label: h.length > 70 ? `${h.slice(0, 70)}…` : h,
            onClick: () => {
              db.query = h;
              db.offset = 0;
              loadCollection(tab);
            },
          })),
        );
    }
    const onc = (sel, fn) => {
      const el = q(sel);
      if (el) el.onclick = fn;
    };
    onc('#btnMgOptions', () => {
      syncQuery();
      db.showOptions = !(db.showOptions || db.projection || db.sort);
      if (!db.showOptions) {
        db.projection = '';
        db.sort = '';
      }
      rerenderViewer();
    });
    onc('#btnMgReset', () => {
      db.query = '';
      db.projection = '';
      db.sort = '';
      db.offset = 0;
      db.explain = null;
      loadCollection(tab);
    });
    onc('#btnMgExplain', () => {
      syncQuery();
      runExplain(tab);
    });
    onc('#btnMgExplainClose', () => {
      db.explain = null;
      rerenderViewer();
    });
    onc('#btnMgExplainRaw', () => copyText(JSON.stringify(db.explain?.raw || {}, null, 2), 'Copied explain output'));
    onc('#btnMgPrev', () => {
      db.offset = Math.max(0, (db.offset || 0) - db.limit);
      loadCollection(tab);
    });
    onc('#btnMgNext', () => {
      db.offset = (db.offset || 0) + db.limit;
      loadCollection(tab);
    });
    const lim = q('#selMgLimit');
    if (lim) {
      lim.onchange = () => {
        db.limit = Number(lim.value) || 20;
        db.offset = 0;
        onSessionChange?.();
        loadCollection(tab);
      };
    }
    body.querySelectorAll('[data-mg-view]').forEach((b) => {
      b.onclick = () => {
        db.docView = b.dataset.mgView;
        db.editingCell = null;
        rerenderViewer();
      };
    });
    onc('#btnMgExpandAll', () => {
      docs.forEach((d, i) => {
        const walk = (o, prefix) => {
          for (const [k, v] of Array.isArray(o) ? o.map((x, j) => [String(j), x]) : Object.entries(o || {})) {
            const kind = ejsonKind(v);
            if (kind === 'object' || kind === 'array') {
              const path = prefix ? `${prefix}.${k}` : k;
              db.expanded.add(`${i}:${path}`);
              if (db.expanded.size < 5000) walk(v, path);
            }
          }
        };
        walk(d, '');
      });
      rerenderViewer();
    });
    onc('#btnMgCollapseAll', () => {
      db.expanded.clear();
      rerenderViewer();
    });
    onc('#btnMgAdd', () => openEditor(tab, 'insert'));
    onc('#btnMgEditSel', () => db.selected.size === 1 && openEditor(tab, 'edit', [...db.selected][0]));
    onc('#btnMgCloneSel', () => db.selected.size === 1 && openEditor(tab, 'clone', [...db.selected][0]));
    const requestDelete = (idxs) => {
      const ids = idxs.map((i) => docs[i]?._id).filter((x) => x !== undefined);
      if (!ids.length) {
        showToast('These documents have no _id to delete by.', 'error');
        return;
      }
      db.confirmDelete = { ids, busy: false };
      rerenderViewer();
    };
    onc('#btnMgDelSel', () => requestDelete([...db.selected]));
    onc('#btnMgConfirmDel', () => performDelete(tab));
    onc('#btnMgCancelDel', () => {
      db.confirmDelete = null;
      rerenderViewer();
    });
    // Editor
    const ta = q('#mgDocEditor');
    if (ta && db.editor) {
      ta.oninput = () => (db.editor.text = ta.value);
      ta.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          db.editor.text = ta.value;
          saveEditor(tab);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          db.editor = null;
          rerenderViewer();
        } else if (e.key === 'Tab' && !e.shiftKey) {
          e.preventDefault();
          const s = ta.selectionStart;
          ta.setRangeText('  ', s, ta.selectionEnd, 'end');
          db.editor.text = ta.value;
        }
      };
    }
    onc('#btnMgEdSave', () => saveEditor(tab));
    const closeEd = () => {
      db.editor = null;
      rerenderViewer();
    };
    onc('#btnMgEdCancel', closeEd);
    onc('#btnMgEdClose', closeEd);

    // Inline table cell editor
    const cellInp = q('#mgInlineCellInput');
    if (cellInp && db.editingCell) {
      cellInp.oninput = () => (db.editingCell.value = cellInp.value);
      cellInp.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveCell(tab);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          db.editingCell = null;
          rerenderViewer();
        }
      };
      if (document.activeElement !== cellInp) {
        cellInp.focus();
        cellInp.select();
      }
    }

    const dbl = (key) => {
      const now = Date.now();
      const prev = db.lastClick;
      db.lastClick = { key, t: now };
      if (prev && prev.key === key && now - prev.t < 450) {
        db.lastClick = null;
        return true;
      }
      return false;
    };

    body.onclick = (e) => {
      if (e.target.closest('.mg-doc-editor') || e.target.closest('.mg-querybar') || e.target.closest('.db-toolbar') || e.target.closest('.db-confirm-bar') || e.target.closest('.mg-panel')) return;
      const tg = e.target.closest('[data-mg-toggle]');
      if (tg) {
        const k = tg.dataset.mgToggle;
        if (db.expanded.has(k)) db.expanded.delete(k);
        else db.expanded.add(k);
        rerenderViewer();
        return;
      }
      const more = e.target.closest('[data-mg-more]');
      if (more) {
        db.moreDocs.add(Number(more.dataset.mgMore));
        rerenderViewer();
        return;
      }
      const chk = e.target.closest('[data-mg-check]');
      if (chk) {
        const i = Number(chk.dataset.mgCheck);
        if (chk.checked) db.selected.add(i);
        else db.selected.delete(i);
        rerenderViewer();
        return;
      }
      const act = (attr) => e.target.closest(`[${attr}]`);
      const ed = act('data-mg-edit');
      if (ed) return openEditor(tab, 'edit', Number(ed.dataset.mgEdit));
      const cl = act('data-mg-clone');
      if (cl) return openEditor(tab, 'clone', Number(cl.dataset.mgClone));
      const cp = act('data-mg-copy');
      if (cp) return copyText(toShell(docs[Number(cp.dataset.mgCopy)]), 'Copied document');
      const del = act('data-mg-del');
      if (del) return requestDelete([Number(del.dataset.mgDel)]);
      if (e.target.closest('[data-mg-select-all]')) {
        if (db.selected.size === docs.length) db.selected.clear();
        else db.selected = new Set(docs.map((_, i) => i));
        rerenderViewer();
        return;
      }
      const row = act('data-mg-row');
      if (row) {
        const i = Number(row.dataset.mgRow);
        if (dbl(`r:${i}`) && !ro) return openEditor(tab, 'edit', i);
        if (e.metaKey || e.ctrlKey) {
          if (db.selected.has(i)) db.selected.delete(i);
          else db.selected.add(i);
        } else if (e.shiftKey && db.anchor != null) {
          const [a, b] = db.anchor < i ? [db.anchor, i] : [i, db.anchor];
          for (let j = a; j <= b; j++) db.selected.add(j);
        } else {
          db.selected = db.selected.size === 1 && db.selected.has(i) ? new Set() : new Set([i]);
        }
        db.anchor = i;
        rerenderViewer();
        return;
      }
      const cell = act('data-mg-cell');
      if (cell) {
        const i = Number(cell.dataset.mgCell);
        const col = cell.dataset.mgCol;
        if (dbl(`c:${i}:${col}`) && !ro && col !== '_id' && !docs[i]?.__sidekickTruncated) {
          const d = docs[i];
          const v = d && Object.prototype.hasOwnProperty.call(d, col) ? inlineShell(d[col]) : '';
          db.editingCell = { row: i, col, value: v, original: v, saving: false };
          rerenderViewer();
        }
        return;
      }
      const card = e.target.closest('[data-mg-doc]');
      if (card && !e.target.closest('.mg-doc-actions')) {
        const i = Number(card.dataset.mgDoc);
        if (dbl(`d:${i}`) && !ro && !docs[i]?.__sidekickTruncated) openEditor(tab, 'edit', i);
      }
    };

    body.oncontextmenu = (e) => {
      const target = e.target.closest('[data-mg-doc], [data-mg-row], [data-mg-cell]');
      if (!target) return;
      e.preventDefault();
      const i = Number(target.dataset.mgDoc ?? target.dataset.mgRow ?? target.dataset.mgCell);
      const d = docs[i];
      if (!d) return;
      const col = target.dataset.mgCol;
      const items = [
        { label: 'Edit Document…', disabled: ro, onClick: () => openEditor(tab, 'edit', i) },
        { label: 'Clone Document…', disabled: ro, onClick: () => openEditor(tab, 'clone', i) },
        { sep: true },
        { label: 'Copy Document', onClick: () => copyText(toShell(d), 'Copied document') },
        { label: 'Copy as JSON (Extended)', onClick: () => copyText(JSON.stringify(d, null, 2), 'Copied Extended JSON') },
        { label: 'Copy _id', onClick: () => copyText(inlineShell(d._id), 'Copied _id') },
      ];
      if (col) {
        const has = Object.prototype.hasOwnProperty.call(d, col);
        items.push(
          { label: `Copy ${col}`, disabled: !has, onClick: () => copyText(ejsonKind(d[col]) === 'string' ? d[col] : inlineShell(d[col]), 'Copied value') },
          {
            label: `Filter by ${col}`,
            disabled: !has || ['object', 'array'].includes(ejsonKind(d[col])),
            onClick: () => {
              db.query = `{ ${keyTextSafe(col)}: ${inlineShell(d[col])} }`;
              db.offset = 0;
              loadCollection(tab);
            },
          },
          { label: `Unset ${col}`, disabled: ro || !has || col === '_id', onClick: () => unsetField(tab, d, col) },
        );
      }
      items.push(
        { label: 'Filter by _id', onClick: () => {
          db.query = `{ _id: ${inlineShell(d._id)} }`;
          db.offset = 0;
          loadCollection(tab);
        } },
        { sep: true },
        { label: db.selected.size > 1 && db.selected.has(i) ? `Delete ${db.selected.size} Documents` : 'Delete Document', danger: true, disabled: ro, onClick: () => requestDelete(db.selected.size > 1 && db.selected.has(i) ? [...db.selected] : [i]) },
      );
      openMenu({ clientX: e.clientX, clientY: e.clientY }, items);
    };
  }

  function keyTextSafe(k) {
    return IDENT_RE.test(k) ? k : JSON.stringify(k);
  }

  async function unsetField(tab, doc, col) {
    const db = tab.db;
    try {
      await call({ action: 'mongo_action', mongoOp: 'unset_field', connId: db.connId, schema: db.schema, table: db.table, docId: doc._id, field: col });
      showToast(`Removed ${col}`, 'success');
      loadCollection(tab);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function wireAggregations(tab, body, db) {
    const agg = db.agg;
    body.querySelectorAll('[data-mg-stage-op]').forEach((sel) => {
      sel.onchange = () => {
        const st = agg.stages[Number(sel.dataset.mgStageOp)];
        const wasTemplate = !st.body?.trim() || st.body.trim() === STAGE_TEMPLATES[st.op];
        st.op = sel.value;
        if (wasTemplate) st.body = STAGE_TEMPLATES[st.op] || '{ }';
        rerenderViewer();
      };
    });
    body.querySelectorAll('[data-mg-stage-body]').forEach((ta) => {
      ta.oninput = () => {
        agg.stages[Number(ta.dataset.mgStageBody)].body = ta.value;
      };
      ta.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          runAggregation(tab, e.shiftKey ? Number(ta.dataset.mgStageBody) : null);
        }
      };
    });
    body.querySelectorAll('[data-mg-stage-on]').forEach((c) => {
      c.onchange = () => {
        agg.stages[Number(c.dataset.mgStageOn)].on = c.checked;
        rerenderViewer();
      };
    });
    body.onclick = (e) => {
      const btn = (attr) => e.target.closest(`[${attr}]`);
      const run = btn('data-mg-stage-run');
      if (run) {
        const idx = Number(run.dataset.mgStageRun);
        const enabledBefore = agg.stages.slice(0, idx + 1).filter((s) => s.on).length - 1;
        return runAggregation(tab, Math.max(0, enabledBefore));
      }
      const up = btn('data-mg-stage-up');
      if (up) {
        const i = Number(up.dataset.mgStageUp);
        [agg.stages[i - 1], agg.stages[i]] = [agg.stages[i], agg.stages[i - 1]];
        return rerenderViewer();
      }
      const down = btn('data-mg-stage-down');
      if (down) {
        const i = Number(down.dataset.mgStageDown);
        [agg.stages[i + 1], agg.stages[i]] = [agg.stages[i], agg.stages[i + 1]];
        return rerenderViewer();
      }
      const del = btn('data-mg-stage-del');
      if (del) {
        agg.stages.splice(Number(del.dataset.mgStageDel), 1);
        if (!agg.stages.length) agg.stages.push({ op: '$match', body: '{ }', on: true });
        return rerenderViewer();
      }
      const v = btn('data-mga-view');
      if (v) {
        db.aggView = v.dataset.mgaView;
        return rerenderViewer();
      }
      const tg = btn('data-mg-toggle');
      if (tg) {
        const set = db.aggExpanded || (db.aggExpanded = new Set());
        if (set.has(tg.dataset.mgToggle)) set.delete(tg.dataset.mgToggle);
        else set.add(tg.dataset.mgToggle);
        return rerenderViewer();
      }
      const cp = btn('data-mg-copy');
      if (cp) return copyText(toShell(agg.result?.docs?.[Number(cp.dataset.mgCopy)]), 'Copied document');
      if (e.target.closest('#btnMgAddStage')) {
        agg.stages.push({ op: '$project', body: STAGE_TEMPLATES.$project, on: true });
        rerenderViewer();
        queueMicrotask(() => body.querySelector(`[data-mg-stage-body="${agg.stages.length - 1}"]`)?.focus());
        return;
      }
      if (e.target.closest('#btnMgAggRun')) return runAggregation(tab, null);
      if (e.target.closest('#btnMgAggCopy')) return copyText(pipelineText(agg), 'Copied pipeline');
      if (e.target.closest('#btnMgAggShell')) {
        const conn = findConnection(db.connId);
        if (conn) openShell(conn, db.schema, `${collRef(db.table)}.aggregate(${pipelineText(agg)})`);
      }
    };
  }

  function wireSchemaIndexes(tab, body, db) {
    const q = (sel) => body.querySelector(sel);
    const on = (sel, fn) => {
      const el = q(sel);
      if (el) el.onclick = fn;
    };
    on('#btnMgSchemaRetry', () => loadSchemaInfo(tab, { force: true }));
    on('#btnMgResample', () => loadSchemaInfo(tab, { force: true }));
    body.querySelectorAll('[data-mg-filter-field]').forEach((b) => {
      b.onclick = () => {
        db.query = `{ ${JSON.stringify(b.dataset.mgFilterField)}: { $exists: true } }`;
        db.mgView = 'documents';
        db.offset = 0;
        loadCollection(tab);
      };
    });
    on('#btnMgNewIndex', () => {
      db.indexForm = { keys: '{ field: 1 }', name: '', ttl: '', partial: '', unique: false, sparse: false, hidden: false, busy: false, error: null };
      rerenderViewer();
      queueMicrotask(() => body.querySelector('#mgIdxKeys')?.select());
    });
    const form = q('#mgIndexForm');
    if (form && db.indexForm) {
      const f = db.indexForm;
      const sync = () => {
        f.keys = q('#mgIdxKeys').value;
        f.name = q('#mgIdxName').value;
        f.ttl = q('#mgIdxTtl').value;
        f.partial = q('#mgIdxPartial').value;
        f.unique = q('#mgIdxUnique').checked;
        f.sparse = q('#mgIdxSparse').checked;
        f.hidden = q('#mgIdxHidden').checked;
      };
      form.oninput = sync;
      form.onchange = sync;
      on('#btnMgIdxCancel', () => {
        db.indexForm = null;
        rerenderViewer();
      });
      form.onsubmit = async (e) => {
        e.preventDefault();
        sync();
        f.busy = true;
        f.error = null;
        rerenderViewer();
        try {
          const r = await call({
            action: 'mongo_action',
            mongoOp: 'create_index',
            connId: db.connId,
            schema: db.schema,
            table: db.table,
            keys: f.keys,
            options: { name: f.name || undefined, unique: f.unique, sparse: f.sparse, hidden: f.hidden, expireAfterSeconds: f.ttl === '' ? undefined : Number(f.ttl), partialFilterExpression: f.partial.trim() || undefined },
          });
          db.indexForm = null;
          showToast(`Created index ${r.name}`, 'success');
          loadSchemaInfo(tab, { force: true });
        } catch (err) {
          f.busy = false;
          f.error = err.message;
          rerenderViewer();
        }
      };
    }
    body.querySelectorAll('[data-mg-drop-idx]').forEach((b) => {
      b.onclick = () => {
        db.confirmDropIndex = { name: b.dataset.mgDropIdx, busy: false };
        rerenderViewer();
      };
    });
    on('#btnMgDropIdxNo', () => {
      db.confirmDropIndex = null;
      rerenderViewer();
    });
    on('#btnMgDropIdxYes', async () => {
      const c = db.confirmDropIndex;
      if (!c || c.busy) return;
      c.busy = true;
      rerenderViewer();
      try {
        await call({ action: 'mongo_action', mongoOp: 'drop_index', connId: db.connId, schema: db.schema, table: db.table, name: c.name });
        db.confirmDropIndex = null;
        showToast(`Dropped index ${c.name}`, 'success');
        loadSchemaInfo(tab, { force: true });
      } catch (err) {
        c.busy = false;
        showToast(err.message, 'error');
        rerenderViewer();
      }
    });
  }

  // ---------------------------------------------------------------------------------------------------------
  // Shell tab
  // ---------------------------------------------------------------------------------------------------------

  function renderShellTab(tab, body) {
    const q = tab.dbQuery;
    const conn = findConnection(q.connId);
    if (q.mongoDb === undefined) q.mongoDb = conn?.database || '';
    const tState = dbState.tablesByConn.get(q.connId);
    if (!tState && conn) queueMicrotask(() => loadTablesForConnection(q.connId));
    const dbNames = (tState?.databases || []).map((d) => d.name);
    const curDb = q.mongoDb || conn?.database || 'test';
    if (!dbNames.includes(curDb)) dbNames.unshift(curDb);
    const results = q.results;
    const res = q.result;
    const view = q.resultView && q.resultView !== 'grid' ? q.resultView : 'list';
    if (!(q.expanded instanceof Set)) q.expanded = new Set();
    const resultTabs =
      results?.length > 1
        ? `<div class="db-result-tabs" role="tablist">${results
            .map(
              (r, i) =>
                `<button type="button" class="db-subtab ${i === q.activeResult ? 'is-active' : ''} ${r.error ? 'is-error' : ''}" data-mg-result="${i}" title="${esc((r.statement || '').slice(0, 300))}">${i + 1}. ${esc(r.error ? 'Error' : r.command || 'result')}</button>`,
            )
            .join('')}</div>`
        : '';
    const status = q.running
      ? 'Running…'
      : q.error
        ? ''
        : res
          ? `${res.command || 'result'} · ${res.docs?.length ? `${res.docs.length} document(s)` : res.affected != null ? `${res.affected} affected` : 'done'} · ${res.durationMs ?? 0} ms`
          : '⌘↵ runs the command at the cursor (or the selection) · ⇧⌘↵ runs all · try: db.users.find({ active: true }).sort({ _id: -1 }).limit(20)';
    let out = '';
    if (res) {
      if (res.docs?.length) out = renderDocsHtml(res.docs, { view, expanded: q.expanded, moreDocs: q.moreDocs || (q.moreDocs = new Set()), editable: false, columns: res.columns || [] });
      else if (res.value !== undefined) out = `<pre class="mg-json mg-value">${esc(typeof res.value === 'string' ? res.value : toShell(res.value))}</pre>`;
      else out = '<div class="sidebar-empty">No documents.</div>';
    } else if (results?.[q.activeResult]?.error) {
      out = `<div class="sidebar-empty"><div class="db-err-text">${esc(results[q.activeResult].error)}</div><pre class="db-err-stmt">${esc(results[q.activeResult].statement || '')}</pre></div>`;
    } else {
      out = `<div class="mg-shell-help">
        <div class="db-section-title">Examples</div>
        ${[
          'show collections',
          'db.stats()',
          `db.${(tState?.tables || []).find((t) => t.schema === curDb)?.name || 'users'}.find({ }).limit(20)`,
          `db.${(tState?.tables || []).find((t) => t.schema === curDb)?.name || 'users'}.aggregate([\n  { $group: { _id: "$status", n: { $sum: 1 } } }\n])`,
          `db.${(tState?.tables || []).find((t) => t.schema === curDb)?.name || 'users'}.countDocuments({ })`,
        ]
          .map((ex) => `<button type="button" class="mg-example" data-mg-example="${esc(ex)}"><code>${esc(ex)}</code></button>`)
          .join('')}
      </div>`;
    }
    const edHeight = q.editorHeight || 150;
    const prev = body.querySelector('.mg-docs, .mg-table-wrap');
    const keep = body.__mgShellRes === res && prev ? { top: prev.scrollTop, left: prev.scrollLeft } : null;
    body.innerHTML = `
      <div class="db-toolbar">
        <div class="db-toolbar-group">
          <button type="button" class="btn-sm primary db-run-btn" id="btnDbRunSql" title="Run command at cursor / selection (⌘↵)" ${q.running ? 'disabled' : ''}>${codicon('play')}<span>${q.running ? 'Running…' : 'Run'}</span></button>
          <div class="db-actionbar">${actionBtn({ id: 'btnDbRunAll', icon: 'run-all', title: 'Run All (⇧⌘↵)', disabled: q.running })}</div>
          <label class="mg-db-select"><span class="mg-dim">use</span>
            <select id="selMgShellDb" class="db-select" aria-label="Database">${dbNames.map((n) => `<option value="${esc(n)}" ${n === curDb ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>
          </label>
          <select id="selDbQueryLimit" class="db-select" aria-label="Max documents">
            ${[20, 50, 100, 250, 500].map((n) => `<option value="${n}" ${q.limit === n ? 'selected' : ''}>Max ${n}</option>`).join('')}
          </select>
          <div class="db-actionbar">
            ${actionBtn({ id: 'btnDbHistory', icon: 'history', title: 'History & Saved Commands', active: q.sidePanel === 'history' })}
            ${actionBtn({ id: 'btnDbSaveQuery', icon: 'star-empty', title: 'Save Command…' })}
            ${actionBtn({ id: 'btnDbClearSql', icon: 'clear', title: 'Clear' })}
          </div>
        </div>
        <div class="db-toolbar-spacer"></div>
        ${conn?.readOnly ? `<span class="db-ro-badge" title="Read-only connection">${DB_ICONS.lock}</span>` : ''}
        ${conn?.envTag ? `<span class="host-meta-tag db-env-tag is-${esc(conn.envTag)}">${esc(ENV_TAG_LABEL[conn.envTag] || conn.envTag)}</span>` : ''}
        ${res?.docs?.length ? docsViewToggleHtml(view, 'mgs') : ''}
        <div class="db-actionbar">${res?.docs?.length ? actionBtn({ id: 'btnMgShellExport', icon: 'export', title: 'Export results…' }) : ''}</div>
      </div>
      ${renderConfirmRunHtml(q)}
      <div class="db-query-layout ${q.sidePanel ? 'has-side' : ''}">
        <div class="db-query-main">
          <div class="db-sql-editor-wrap" style="height:${edHeight}px"><div class="db-sql-editor-slot" id="dbSqlEditorSlot"></div></div>
          <div class="db-sql-resizer" role="separator" aria-orientation="horizontal" aria-label="Resize editor"></div>
          <div class="db-query-status ${q.error ? 'is-error' : ''}" role="${q.error ? 'alert' : 'status'}">${q.error ? esc(q.error) : esc(status)}</div>
          ${resultTabs}
          ${res?.truncatedReason ? `<div class="notice-banner">${esc(res.truncatedReason)}</div>` : ''}
          <div class="db-query-result-pane mg-shell-out">${out}</div>
        </div>
        ${q.sidePanel === 'history' ? renderHistoryPanelHtml(q) : ''}
      </div>`;
    body.__mgShellRes = res;
    const next = body.querySelector('.mg-docs, .mg-table-wrap');
    if (keep && next) {
      next.scrollTop = keep.top;
      next.scrollLeft = keep.left;
    }
    mountQueryEditor(tab, body.querySelector('#dbSqlEditorSlot'), {
      placeholder: 'db.collection.find({ field: "value" }).limit(20)',
      onRun: () => runQueryTab(tab, { mode: 'statement' }),
      onRunAll: () => runQueryTab(tab, { mode: 'all' }),
    });
    wireEditorResizer(body, q);
    wireHistoryPanel(tab, body);
    const on = (sel, fn) => {
      const el = body.querySelector(sel);
      if (el) el.onclick = fn;
    };
    on('#btnDbRunSql', () => runQueryTab(tab, { mode: 'statement' }));
    on('#btnDbRunAll', () => runQueryTab(tab, { mode: 'all' }));
    on('#btnDbHistory', () => toggleHistoryPanel(q));
    on('#btnDbSaveQuery', () => {
      if (!String(q.sql || '').trim()) return showToast('Write a command first.', 'info');
      toggleHistoryPanel(q, { save: true });
    });
    on('#btnDbClearSql', () => {
      setQueryText(q, '');
      q.result = null;
      q.results = null;
      q.error = null;
      rerenderViewer();
    });
    on('#btnDbConfirmRun', () => {
      const c = q.confirmRun;
      q.confirmRun = null;
      if (c) runConfirmed(tab, c);
    });
    on('#btnDbCancelRun', () => {
      q.confirmRun = null;
      rerenderViewer();
    });
    const dbSel = body.querySelector('#selMgShellDb');
    if (dbSel) {
      dbSel.onchange = () => {
        q.mongoDb = dbSel.value;
        onSessionChange?.();
      };
    }
    const lim = body.querySelector('#selDbQueryLimit');
    if (lim) {
      lim.onchange = () => {
        q.limit = Number(lim.value) || 50;
        onSessionChange?.();
      };
    }
    const exp = body.querySelector('#btnMgShellExport');
    if (exp && res?.docs) {
      exp.onclick = () =>
        openMenu(exp, [
          { label: 'Copy as mongosh', onClick: () => copyText(`[\n${res.docs.map((d) => toShell(d)).join(',\n')}\n]`, 'Copied documents') },
          { label: 'Copy as Extended JSON', onClick: () => copyText(JSON.stringify(res.docs, null, 2), 'Copied Extended JSON') },
          { label: 'Download JSON', onClick: () => triggerDownloadOrCopy(JSON.stringify(res.docs, null, 2), 'mongo-result.json', 'application/json;charset=utf-8', showToast) },
        ]);
    }
    body.onclick = (e) => {
      const r = e.target.closest('[data-mg-result]');
      if (r) {
        const i = Number(r.dataset.mgResult);
        q.activeResult = i;
        const cur = q.results?.[i];
        q.result = cur && !cur.error ? cur : null;
        q.error = cur?.error ? `Command ${i + 1}: ${cur.error}` : null;
        rerenderViewer();
        return;
      }
      const v = e.target.closest('[data-mgs-view]');
      if (v) {
        q.resultView = v.dataset.mgsView;
        rerenderViewer();
        return;
      }
      const ex = e.target.closest('[data-mg-example]');
      if (ex) {
        setQueryText(q, ex.dataset.mgExample);
        if (!q.__ed) rerenderViewer();
        q.__ed?.focus();
        return;
      }
      const tg = e.target.closest('[data-mg-toggle]');
      if (tg) {
        if (q.expanded.has(tg.dataset.mgToggle)) q.expanded.delete(tg.dataset.mgToggle);
        else q.expanded.add(tg.dataset.mgToggle);
        rerenderViewer();
        return;
      }
      const more = e.target.closest('[data-mg-more]');
      if (more) {
        q.moreDocs.add(Number(more.dataset.mgMore));
        rerenderViewer();
        return;
      }
      const cp = e.target.closest('[data-mg-copy]');
      if (cp && res?.docs) copyText(toShell(res.docs[Number(cp.dataset.mgCopy)]), 'Copied document');
    };
  }

  return {
    renderSidebarChildrenHtml,
    wireSidebar,
    handleSidebarClick,
    openCollectionMenu,
    openDatabaseMenu,
    startInline,
    loadCollection,
    renderCollectionTab,
    renderShellTab,
    openCollection,
    openShell,
  };
}
