// Usage: a compact readout in the status bar (CPU, RAM, remaining AI quota); clicking it opens a "Usage" tab with the details
// (AI quota, AI token usage, Sidekick's own usage + child processes, and the whole device).
// Light by design: one poll in flight at a time, adaptive interval (3 s with the tab on screen,
// 10 s for the status bar only), nothing while the page is hidden. Updates patch the DOM in place,
// so the poller never re-renders the viewer.

const DETAIL_MS = 3000;
const PILL_MS = 10000;
const WARN_PCT = 85;
const DANGER_PCT = 95;

export function formatBytes(n, { empty = '–', mbDecimals = null, startKb = true } = {}) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return empty;
  if (!startKb && v < 1024) return `${v} B`;
  if (v < 1024 ** 2) return startKb ? `${Math.max(0, Math.round(v / 1024))} KB` : `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${mbDecimals === null ? Math.round(v / 1024 ** 2) : (v / 1024 ** 2).toFixed(mbDecimals)} MB`;
  if (v < 1024 ** 4) return `${(v / 1024 ** 3).toFixed(mbDecimals !== null ? 2 : v < 10 * 1024 ** 3 ? 1 : 0)} GB`;
  return `${(v / 1024 ** 4).toFixed(1)} TB`;
}

export function formatUptime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

export function formatTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '–';
  if (v < 1000) return String(Math.round(v));
  if (v < 1e6) return `${(v / 1e3).toFixed(v < 1e4 ? 1 : 0)}K`;
  if (v < 1e9) return `${(v / 1e6).toFixed(v < 1e7 ? 2 : v < 1e8 ? 1 : 0)}M`;
  return `${(v / 1e9).toFixed(2)}B`;
}

const AI_RANGES = [
  ['today', 'Today'],
  ['week', '7 days'],
  ['month', '30 days'],
  ['all', 'All time'],
];
const AI_COLS = [
  ['input', 'Input'],
  ['output', 'Output'],
  ['cache', 'Cache read'],
  ['steps', 'Steps'],
];

export function severity(pct) {
  return pct >= DANGER_PCT ? 'danger' : pct >= WARN_PCT ? 'warn' : '';
}

/** Today's AI tokens (input + output) for the current scope, or null while nothing is known. */
export function aiTodayTokens(ai) {
  if (!ai?.ranges || (!ai.ready && !ai.ranges.all.steps)) return null;
  return ai.ranges.today.input + ai.ranges.today.output;
}

/** Remaining quota of the group closest to its limit, as a whole percent, or null when unknown. */
export function quotaLowestPct(quota) {
  if (!quota?.ok || !quota.lowest) return null;
  return Math.round(quota.lowest.remaining * 100);
}

export function quotaSeverity(remainingPct) {
  return remainingPct <= 10 ? 'danger' : remainingPct <= 25 ? 'warn' : '';
}

export function formatReset(resetAt, now = Date.now()) {
  if (!Number.isFinite(resetAt)) return '';
  const mins = Math.round((resetAt - now) / 60000);
  if (mins <= 0) return 'resetting';
  if (mins < 60) return `resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `resets in ${hours}h ${mins % 60}m`;
  return `resets in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/**
 * Status bar text: CPU · RAM · the AI group closest to its limit (e.g. "Claude 0%"). Falls back to
 * today's AI tokens while the quota is unavailable, so the pill still says something useful.
 */
export function summaryText(snap, ai = null, quota = null) {
  if (!snap) return '';
  const base = `CPU ${snap.cpu.pct}% · RAM ${snap.mem.pct}%`;
  const q = quotaLowestPct(quota);
  if (q !== null) return `${base} · ${quota.lowest.short || 'Quota'} ${q}%`;
  const tokens = aiTodayTokens(ai);
  return tokens === null ? base : `${base} · AI ${formatTokens(tokens)}`;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const RING_R = 9;

const PAGE_HTML = `
  <div class="settings-page sys-page" data-sys-body>
    <div class="settings-header">
      <div class="settings-header-top">
        <div>
          <h2 class="settings-title">Usage</h2>
          <p class="settings-subtitle" data-sys-meta>Loading…</p>
        </div>
      </div>
    </div>
    <div class="settings-content">
      <section class="settings-section">
        <h3 class="settings-section-title">AI Quota <span class="sys-scope" data-q-plan></span></h3>
        <div class="sys-qgroups" data-q-models hidden></div>
        <div class="wg-card sys-card" data-q-fallback>
          <div class="sys-sub ai-note" data-q-note>Loading…</div>
          <details class="sys-raw" data-q-raw hidden><summary>Response format not recognized (identity removed)</summary><pre data-q-pre></pre></details>
        </div>
      </section>
      <section class="settings-section">
        <h3 class="settings-section-title">AI Usage <span class="sys-scope" data-ai-scope></span></h3>
        <div class="wg-card sys-card">
          <div class="sys-sub ai-scan" data-ai-scan hidden></div>
          <div class="ai-table">
            <span class="ai-cell ai-head"></span>${AI_COLS.map(([, label]) => `<span class="ai-cell ai-head">${label}</span>`).join('')}
            ${AI_RANGES.map(
              ([range, label]) =>
                `<span class="ai-cell ai-rowlabel">${label}</span>${AI_COLS.map(([col]) => `<span class="ai-cell" data-ai="${range}.${col}">–</span>`).join('')}`,
            ).join('')}
          </div>
          <div class="sys-apps-title">Last 14 days <span class="sys-faint">(input + output)</span></div>
          <div class="ai-chart" data-ai-chart></div>
          <div class="sys-apps-title">Top conversations · 30 days</div>
          <div class="sys-list" data-ai-top></div>
          <div class="sys-sub ai-global" data-ai-global></div>
          <div class="sys-sub ai-note" data-ai-note></div>
        </div>
      </section>
      <section class="settings-section">
        <h3 class="settings-section-title">Sidekick</h3>
        <div class="wg-card sys-card">
          <div class="sys-row"><span class="sys-label">CPU</span><span class="sys-bar"><i data-sys-bar="skcpu"></i></span><span class="sys-value" data-sys-val="skcpu">…</span></div>
          <div class="sys-row"><span class="sys-label">Memory</span><span class="sys-bar"><i data-sys-bar="skmem"></i></span><span class="sys-value" data-sys-val="skmem">…</span></div>
          <div class="sys-sub" data-sys-sub="skmem"></div>
          <div class="sys-sub" data-sys-sub="ui"></div>
          <div class="sys-apps-title">Child processes <span data-sys-kidtotal></span></div>
          <div class="sys-list" data-sys-kids></div>
        </div>
      </section>
      <section class="settings-section">
        <h3 class="settings-section-title">Device</h3>
        <div class="wg-card sys-card">
          <div class="sys-row"><span class="sys-label">CPU</span><span class="sys-bar"><i data-sys-bar="cpu"></i></span><span class="sys-value" data-sys-val="cpu">…</span></div>
          <div class="sys-sub" data-sys-sub="cpu"></div>
          <div class="sys-row"><span class="sys-label">Memory</span><span class="sys-bar"><i data-sys-bar="mem"></i></span><span class="sys-value" data-sys-val="mem">…</span></div>
          <div class="sys-sub" data-sys-sub="mem"></div>
          <div class="sys-row" data-sys-row="disk" hidden><span class="sys-label">Disk</span><span class="sys-bar"><i data-sys-bar="disk"></i></span><span class="sys-value" data-sys-val="disk"></span></div>
          <div class="sys-row" data-sys-row="battery" hidden><span class="sys-label">Battery</span><span class="sys-bar"><i data-sys-bar="battery"></i></span><span class="sys-value" data-sys-val="battery"></span></div>
          <div class="sys-apps" data-sys-apps hidden></div>
        </div>
      </section>
    </div>
  </div>`;

export function createSystemMonitor({
  callTool,
  state = null,
  renderAll = () => {},
  getRoot = () => '',
  getAiRoot = null,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  let last = null;
  let timer = null;
  let busy = false;
  let pillEnabled = true;
  let stopped = false;
  let aiTimer = null;
  let aiBusy = false;
  let aiLast = null;
  let quotaTimer = null;
  let quotaBusy = false;
  let quotaLast = null;
  let quotaFailed = false;

  const q = (sel) => doc?.querySelector(sel);
  const detailVisible = () => Boolean(q('[data-sys-body]'));
  const interval = () => (detailVisible() ? DETAIL_MS : pillEnabled ? PILL_MS : 0);

  function setBar(key, pct, level = severity(pct)) {
    const bar = q(`[data-sys-bar="${key}"]`);
    if (!bar) return;
    bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    bar.className = level ? `sys-${level}` : '';
  }

  function setText(sel, text) {
    const el = q(sel);
    if (el && el.textContent !== text) el.textContent = text;
  }

  function fillList(box, rows) {
    // rows: [{ name, right }]; names are untrusted process names → textContent only
    box.textContent = '';
    for (const r of rows) {
      const row = doc.createElement('div');
      row.className = 'sys-app';
      const name = doc.createElement('span');
      name.className = 'sys-app-name';
      name.textContent = r.name;
      name.title = r.title || r.name;
      const val = doc.createElement('span');
      val.className = 'sys-app-val';
      val.textContent = r.right;
      row.append(name, val);
      box.appendChild(row);
    }
  }

  function renderApps(apps) {
    const box = q('[data-sys-apps]');
    if (!box) return;
    if (!apps || (!apps.byCpu.length && !apps.byMem.length)) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.textContent = '';
    const block = (title, list, fmt) => {
      const wrap = doc.createElement('div');
      wrap.className = 'sys-apps-col';
      const h = doc.createElement('div');
      h.className = 'sys-apps-title';
      h.textContent = title;
      const items = doc.createElement('div');
      fillList(
        items,
        list.map((p) => ({ name: p.count > 1 ? `${p.name} ×${p.count}` : p.name, right: fmt(p) })),
      );
      wrap.append(h, items);
      return wrap;
    };
    box.append(
      block('Top CPU', apps.byCpu, (p) => `${p.cpu}%`),
      block('Top memory', apps.byMem, (p) => formatBytes(p.rss)),
    );
  }

  function pillRingItem(pct, title) {
    const wrap = doc.createElement('span');
    wrap.className = 'status-sys-ring';
    wrap.title = title;
    wrap.appendChild(makeRing(pct, { cls: 'status-sys-svg', vb: 16, r: 5.8, level: '' }));
    return wrap;
  }

  function applyPill(s) {
    const pill = q('#statusSys');
    if (!pill) return;
    pill.hidden = !pillEnabled;
    if (!pillEnabled) return;
    pill.classList.remove('sys-warn', 'sys-danger');
    const host = q('#statusSysLabel');
    if (host) {
      host.className = 'status-sys-rings';
      host.textContent = '';
      host.append(
        pillRingItem(s.cpu.pct, `CPU: ${s.cpu.pct}% of ${s.cores} cores`),
        pillRingItem(s.mem.pct, `RAM: ${formatBytes(s.mem.used)} / ${formatBytes(s.mem.total)} (${s.mem.pct}%)`),
      );
      if (quotaLast?.ok) {
        for (const g of quotaLast.groups) {
          const pct = g.remaining === null ? 0 : Math.round(g.remaining * 100);
          const lines = g.buckets.map((b) => `${b.label}: ${b.remaining === null ? 'off' : `${Math.round(b.remaining * 100)}% left${b.resetAt ? ` (${formatReset(b.resetAt)})` : ''}`}`);
          host.appendChild(pillRingItem(pct, [g.name, ...lines].join('\n')));
        }
      }
    }
    pill.setAttribute('aria-label', summaryText(s, aiLast, quotaLast) || 'Usage');
    const qPct = quotaLowestPct(quotaLast);
    const tokens = aiTodayTokens(aiLast);
    const aiLine = tokens === null ? '' : `\nAI today: ${formatTokens(aiLast.ranges.today.input)} in / ${formatTokens(aiLast.ranges.today.output)} out (${aiLast.scope.name})`;
    const quotaLines =
      qPct === null
        ? ''
        : `\n${quotaLast.groups
            .flatMap((g) => g.buckets.map((b) => `${g.short} ${b.label}: ${b.remaining === null ? 'off' : `${Math.round(b.remaining * 100)}% left${b.resetAt ? ` (${formatReset(b.resetAt)})` : ''}`}`))
            .slice(0, 8)
            .join('\n')}`;
    pill.title = `CPU ${s.cpu.pct}% of ${s.cores} cores\nMemory ${formatBytes(s.mem.used)} / ${formatBytes(s.mem.total)} (${s.mem.pct}%)\nSidekick ${formatBytes(s.sidekick.rss)}${aiLine}${quotaLines}\nClick for details`;
  }

  function applyDetail(s) {
    const sk = s.sidekick;
    const kidsTotal = sk.childrenTotal || { count: 0, cpu: 0, rss: 0 };
    setText('[data-sys-meta]', `${s.cores} cores · load ${s.load.join(' ')} · device up ${formatUptime(s.uptime)} · Sidekick up ${formatUptime(sk.uptime || 0)}`);

    // Sidekick (server + everything it spawned)
    const skCpu = Math.round(((sk.cpu || 0) + kidsTotal.cpu) * 10) / 10;
    setBar('skcpu', Math.min(100, skCpu), severity(Math.min(100, skCpu) * 0.8));
    setText('[data-sys-val="skcpu"]', `${skCpu}% of one core`);
    const skRss = (sk.rss || 0) + kidsTotal.rss;
    setBar('skmem', s.mem.total ? (skRss / s.mem.total) * 100 : 0, '');
    setText('[data-sys-val="skmem"]', formatBytes(skRss));
    setText('[data-sys-sub="skmem"]', `Server ${formatBytes(sk.rss)} (heap ${formatBytes(sk.heapUsed || 0)}) · ${kidsTotal.count} child process${kidsTotal.count === 1 ? '' : 'es'} ${formatBytes(kidsTotal.rss)}`);
    const heap = doc.defaultView?.performance?.memory?.usedJSHeapSize;
    const nodes = doc.getElementsByTagName('*').length;
    setText('[data-sys-sub="ui"]', `Panel UI · ${heap ? `JS heap ${formatBytes(heap)} · ` : ''}${nodes.toLocaleString('en-US')} DOM nodes`);
    setText('[data-sys-kidtotal]', kidsTotal.count ? `· ${kidsTotal.count}` : '');
    const kids = q('[data-sys-kids]');
    if (kids) {
      if (!sk.children?.length) {
        kids.textContent = 'None running (terminals, tasks and log tails appear here).';
        kids.className = 'sys-list sys-empty';
      } else {
        kids.className = 'sys-list';
        fillList(
          kids,
          sk.children.map((c) => ({ name: c.name, title: `${c.name} (pid ${c.pid})`, right: `${c.cpu}% · ${formatBytes(c.rss)}` })),
        );
      }
    }

    // Device
    setBar('cpu', s.cpu.pct);
    setText('[data-sys-val="cpu"]', `${s.cpu.pct}%`);
    const cores = s.cpu.cores;
    setText('[data-sys-sub="cpu"]', Array.isArray(cores) && cores.length ? `Per core ${cores.join(' · ')}` : '');
    setBar('mem', s.mem.pct);
    setText('[data-sys-val="mem"]', `${formatBytes(s.mem.used)} / ${formatBytes(s.mem.total)}`);
    setText('[data-sys-sub="mem"]', s.mem.swap ? `Swap ${formatBytes(s.mem.swap.used)} / ${formatBytes(s.mem.swap.total)}` : '');
    const diskRow = q('[data-sys-row="disk"]');
    if (diskRow) {
      diskRow.hidden = !s.disk;
      if (s.disk) {
        setBar('disk', s.disk.pct);
        setText('[data-sys-val="disk"]', `${formatBytes(s.disk.free)} free of ${formatBytes(s.disk.total)}`);
      }
    }
    const batRow = q('[data-sys-row="battery"]');
    if (batRow) {
      batRow.hidden = !s.battery;
      if (s.battery) {
        // A full battery is good, a low one on battery power is the warning
        const low = s.battery.plugged ? '' : s.battery.pct <= 10 ? 'danger' : s.battery.pct <= 20 ? 'warn' : '';
        setBar('battery', s.battery.pct, low);
        const st = s.battery.charging ? 'charging' : s.battery.plugged ? 'plugged in' : s.battery.remaining ? `${s.battery.remaining} left` : 'on battery';
        setText('[data-sys-val="battery"]', `${s.battery.pct}% · ${st}`);
      }
    }
    renderApps(s.apps);
  }

  function svgEl(tag, attrs) {
    const el = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  function quotaInfoIcon(tooltip) {
    const wrap = doc.createElement('span');
    wrap.className = 'sys-qinfo';
    wrap.title = tooltip;
    const svg = svgEl('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' });
    svg.append(
      svgEl('circle', { cx: 8, cy: 8, r: 6.25 }),
      svgEl('line', { x1: 8, y1: 7.5, x2: 8, y2: 11.2 }),
      svgEl('circle', { cx: 8, cy: 5, r: 0.75, class: 'sys-qinfo-dot' }),
    );
    wrap.appendChild(svg);
    return wrap;
  }

  function makeRing(pct, { cls = 'sys-qring', vb = 24, r = RING_R, level = quotaSeverity(pct) } = {}) {
    const c = 2 * Math.PI * r;
    const center = vb / 2;
    const svg = svgEl('svg', { class: cls, viewBox: `0 0 ${vb} ${vb}`, 'aria-hidden': 'true' });
    svg.appendChild(svgEl('circle', { class: 'sys-qring-track', cx: center, cy: center, r }));
    if (pct > 0) {
      svg.appendChild(
        svgEl('circle', {
          class: level ? `sys-qring-fill sys-${level}` : 'sys-qring-fill',
          cx: center,
          cy: center,
          r,
          'stroke-dasharray': c.toFixed(2),
          'stroke-dashoffset': (c * (1 - pct / 100)).toFixed(2),
        }),
      );
    }
    return svg;
  }

  function applyQuota() {
    if (!detailVisible()) return;
    const models = q('[data-q-models]');
    const fallback = q('[data-q-fallback]');
    const note = q('[data-q-note]');
    const raw = q('[data-q-raw]');
    if (!models || !note) return;
    const quota = quotaLast;
    if (raw) raw.hidden = !(quota && !quota.ok && quota.reason === 'unrecognized');
    if (!quota) {
      models.textContent = '';
      models.hidden = true;
      if (fallback) fallback.hidden = false;
      setText('[data-q-plan]', '');
      note.textContent = quotaFailed ? 'Quota needs the Sidekick MCP server restarted (or updated).' : 'Loading…';
      return;
    }
    if (!quota.ok) {
      models.textContent = '';
      models.hidden = true;
      if (fallback) fallback.hidden = false;
      setText('[data-q-plan]', '');
      const why = {
        not_running: 'Quota needs the Antigravity CLI (agy), which was not found. Token usage below still works.',
        token_unavailable: 'Quota needs the Antigravity CLI (agy) on this machine: the IDE keeps its own auth token private. Token usage below still works.',
        cli_failed: 'The Antigravity CLI (agy) did not return usage. Try `agy -p /usage` in a terminal.',
        unreachable: 'Found the Antigravity language server, but it is not answering.',
        unsupported: 'Quota is not available on this platform.',
        unrecognized: 'The quota response has a format this version does not understand yet.',
      };
      note.textContent = why[quota.reason] || 'Quota unavailable.';
      const pre = q('[data-q-pre]');
      if (pre) pre.textContent = quota.shape ? JSON.stringify(quota.shape, null, 1) : '';
      return;
    }
    setText('[data-q-plan]', quota.plan ? `· ${quota.plan}` : '');
    models.textContent = '';
    models.hidden = !quota.groups.length;
    const now = Date.now();
    for (const g of quota.groups) {
      const wrap = doc.createElement('div');
      wrap.className = 'sys-qgroup-wrap';
      const head = doc.createElement('div');
      head.className = 'sys-qgroup-head';
      const title = doc.createElement('span');
      title.className = 'sys-qgroup';
      title.textContent = g.name;
      head.appendChild(title);
      const tooltip = [g.description || (g.models ? `Models within this group: ${g.models}` : ''), quota.description].filter(Boolean).join('\n\n');
      if (tooltip) head.appendChild(quotaInfoIcon(tooltip));
      wrap.appendChild(head);

      const card = doc.createElement('div');
      card.className = 'settings-rows sys-qcard';
      for (const b of g.buckets) {
        const row = doc.createElement('div');
        row.className = 'settings-row sys-qrow';
        const info = doc.createElement('div');
        info.className = 'settings-row-info';
        const label = doc.createElement('div');
        label.className = 'settings-row-label';
        label.textContent = b.title || b.label;
        const desc = doc.createElement('div');
        desc.className = 'settings-row-desc';
        const disabled = Boolean(b.disabled) || b.remaining === null;
        const descText = b.description || (disabled ? 'Not currently available.' : b.resetAt ? formatReset(b.resetAt, now) : '');
        desc.textContent = descText;
        info.append(label);
        if (descText) info.append(desc);
        row.appendChild(info);

        if (!disabled) {
          const pct = Math.round(b.remaining * 100);
          const ctrl = doc.createElement('div');
          ctrl.className = 'settings-row-control sys-qmeter';
          const val = doc.createElement('span');
          val.className = 'sys-qpct';
          val.textContent = `${pct}%`;
          ctrl.append(val, makeRing(pct));
          row.appendChild(ctrl);
        }
        card.appendChild(row);
      }
      wrap.appendChild(card);
      models.appendChild(wrap);
    }
    const c = quota.credits || {};
    const fmt = (x) => (x ? `${x.available.toLocaleString('en-US')}${x.monthly ? ` / ${x.monthly.toLocaleString('en-US')}` : ''}` : '');
    const parts = [c.prompt ? `Prompt credits ${fmt(c.prompt)}` : '', c.flow ? `Flow credits ${fmt(c.flow)}` : ''].filter(Boolean);
    const noteText = [!quota.groups.length ? 'No quota reported.' : '', parts.join(' · ')].filter(Boolean).join(' ');
    note.textContent = noteText;
    if (fallback) fallback.hidden = !noteText;
  }

  async function quotaTick() {
    if (quotaBusy || stopped || !doc || doc.hidden || (!detailVisible() && !pillEnabled)) return;
    quotaBusy = true;
    try {
      quotaLast = await callTool('sidekick_services', { action: 'ai_quota' });
      quotaFailed = false;
    } catch {
      quotaFailed = true; // older server without the ai_quota action, or restarting
    } finally {
      quotaBusy = false;
    }
    applyQuota();
    if (last) applyPill(last);
  }

  function scheduleQuota() {
    clearTimeout(quotaTimer);
    quotaTimer = null;
    const open = detailVisible();
    if (stopped || doc.hidden || (!open && !pillEnabled)) return;
    // Quota moves slowly and each read spawns the agy CLI: 60 s with the tab open, 5 min for the status bar
    // (and for retries after a failure).
    const ms = open && quotaLast?.ok ? 60000 : 300000;
    quotaTimer = setTimeout(async () => {
      await quotaTick();
      scheduleQuota();
    }, ms);
  }

  function applyAi(a) {
    if (!a || !detailVisible()) return;
    setText('[data-ai-scope]', a.scope.kind === 'project' ? `· ${a.scope.name}` : '· All projects');
    const scan = q('[data-ai-scan]');
    if (scan) {
      scan.hidden = !a.scanning;
      if (a.scanning) scan.textContent = a.progress.total ? `Scanning conversations… ${a.progress.done} / ${a.progress.total} (numbers grow as it goes)` : 'Scanning conversations…';
    }
    for (const [range] of AI_RANGES) {
      const t = a.ranges[range];
      for (const [col] of AI_COLS) {
        setText(`[data-ai="${range}.${col}"]`, col === 'steps' ? t.steps.toLocaleString('en-US') : formatTokens(t[col]));
      }
    }
    const chart = q('[data-ai-chart]');
    if (chart) {
      const max = Math.max(1, ...a.daily.map((d) => d.tokens));
      chart.textContent = '';
      for (const d of a.daily) {
        const bar = doc.createElement('i');
        bar.style.height = `${d.tokens ? Math.max(6, Math.round((d.tokens / max) * 100)) : 2}%`;
        bar.title = `${d.day}: ${formatTokens(d.tokens)} tokens · ${d.steps} steps`;
        if (d.tokens) bar.className = 'on';
        chart.appendChild(bar);
      }
    }
    const top = q('[data-ai-top]');
    if (top) {
      if (!a.top.length) {
        top.className = 'sys-list sys-empty';
        top.textContent = a.scope.kind === 'project' && a.indexAvailable ? 'No AI usage recorded for this project in the last 30 days.' : 'No usage in the last 30 days.';
      } else {
        top.className = 'sys-list';
        fillList(
          top,
          a.top.map((c) => ({ name: c.title, title: `${c.title} (${c.steps} steps)`, right: `${formatTokens(c.tokens)} · ${c.steps} steps` })),
        );
      }
    }
    const g = a.global;
    setText(
      '[data-ai-global]',
      g ? `All projects · today ${formatTokens(g.today.input + g.today.output)} · 7 days ${formatTokens(g.week.input + g.week.output)} · all time ${formatTokens(g.all.input + g.all.output)} (input + output)` : '',
    );
    const mapNote = a.scope.kind === 'project' && !a.indexAvailable ? 'Project mapping unavailable (Antigravity summaries DB not readable), so project numbers are empty. ' : '';
    setText(
      '[data-ai-note]',
      `${mapNote}Input = new tokens, cache read = context re-read from cache each step. Cost is not shown: transcripts do not record the model. ${a.stats.steps.toLocaleString('en-US')} steps counted, ${a.stats.skipped} repeated skipped.`,
    );
  }

  async function aiTick() {
    if (aiBusy || stopped || !doc || doc.hidden || (!detailVisible() && !pillEnabled)) return;
    aiBusy = true;
    try {
      aiLast = await callTool('sidekick_services', { action: 'ai_usage', root: (getAiRoot || getRoot)() || '' });
      applyAi(aiLast);
      if (last) applyPill(last);
    } catch {
      // older server without the ai_usage action, or restarting: show nothing
    } finally {
      aiBusy = false;
    }
  }

  function scheduleAi() {
    clearTimeout(aiTimer);
    aiTimer = null;
    const open = detailVisible();
    if (stopped || doc.hidden || (!open && !pillEnabled)) return;
    // Tab open: fast while scanning, else 15 s. Status bar only: 3 s while scanning, else 30 s (reads are incremental).
    const ms = aiLast?.scanning || !aiLast ? (open ? 1500 : 3000) : open ? 15000 : 30000;
    aiTimer = setTimeout(async () => {
      await aiTick();
      scheduleAi();
    }, ms);
  }

  function apply() {
    if (!last || !doc) return;
    applyPill(last);
    if (detailVisible() && last.cpu.cores) applyDetail(last);
  }

  async function tick() {
    if (busy || stopped || !doc || doc.hidden) return;
    busy = true;
    try {
      last = await callTool('sidekick_services', { action: 'system', detail: detailVisible(), root: getRoot() || '' });
      apply();
    } catch {
      // transient (server restarting): the next tick retries
    } finally {
      busy = false;
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = null;
    const ms = interval();
    if (!ms || stopped) return;
    timer = setTimeout(async () => {
      await tick();
      schedule();
    }, ms);
  }

  const onVisibility = () => {
    if (doc.hidden) {
      clearTimeout(timer);
      clearTimeout(aiTimer);
      clearTimeout(quotaTimer);
      timer = null;
      aiTimer = null;
      quotaTimer = null;
    } else {
      tick().then(schedule);
      aiTick().then(scheduleAi);
      quotaTick().then(scheduleQuota);
    }
  };
  doc?.addEventListener?.('visibilitychange', onVisibility);

  return {
    /** Viewer renderer for the `system` tab. */
    renderTabBody(_tab, body) {
      body.classList.add('settings-mode');
      body.innerHTML = PAGE_HTML;
      // Fill from the last sample right away, then fetch a detailed one.
      if (last?.cpu?.cores) applyDetail(last);
      if (aiLast) applyAi(aiLast);
      applyQuota();
      clearTimeout(timer);
      tick().then(schedule);
      aiTick().then(scheduleAi);
      quotaTick().then(scheduleQuota);
    },
    /** Status bar click: open (or focus) the System tab. */
    openTab() {
      if (!state) return null;
      const key = 'system';
      let tab = state.tabs.find((t) => t.key === key);
      if (!tab) {
        tab = { key, kind: 'system', workspace: null, workspaceName: 'Sidekick', relPath: 'Usage', name: 'Usage', loading: false, error: null };
        state.tabs.push(tab);
      }
      state.activeTabKey = key;
      if (state.isNarrow) state.narrowMode = 'viewer';
      renderAll();
      return tab;
    },
    setPillEnabled(on) {
      pillEnabled = Boolean(on);
      const pill = q('#statusSys');
      if (pill) pill.hidden = !pillEnabled || !last;
      if (pillEnabled && !last) tick().then(schedule);
      else schedule();
      if (pillEnabled) {
        aiTick().then(scheduleAi);
        quotaTick().then(scheduleQuota);
      } else {
        scheduleAi();
        scheduleQuota();
      }
    },
    start() {
      stopped = false;
      tick().then(schedule);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(aiTimer);
      clearTimeout(quotaTimer);
      doc?.removeEventListener?.('visibilitychange', onVisibility);
    },
    getLast: () => last,
  };
}
