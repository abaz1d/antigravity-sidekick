// App-level error handling: one error dialog (cause + copyable details + recovery actions) for unexpected
// exceptions, an unresponsive server and UI freezes. Ordinary operation failures stay as toasts.

const IGNORED = /ResizeObserver loop|^Script error\.?$|^Canceled(: Canceled)?$|Sidekick server restarted|The user aborted a request/i;
const CONNECTION = /Failed to fetch|NetworkError|not connected|connection (closed|lost|refused)|transport (closed|error)|request timed out|^Timed out after|-3200[01]|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up/i;
const MAX_STACK = 4000;

const messageOf = (err) => (err instanceof Error ? err.message : String(err?.message ?? err ?? '')).trim();

export function isIgnorableError(err) {
  if (err == null) return true;
  if (err?.name === 'AbortError' || err?.name === 'Canceled') return true;
  const msg = messageOf(err);
  return !msg || IGNORED.test(msg);
}

export function isConnectionError(err) {
  return CONNECTION.test(messageOf(err));
}

export function describeError(err) {
  if (err instanceof Error) return (err.stack?.includes(err.message) ? err.stack : `${err.name}: ${err.message}\n${err.stack || ''}`).slice(0, MAX_STACK);
  try {
    return (typeof err === 'object' ? JSON.stringify(err) : String(err)).slice(0, MAX_STACK);
  } catch {
    return String(err);
  }
}

export function describeCalls(calls, queued = 0, now = Date.now()) {
  const list = calls.map((c) => `  ${c.name} (${Math.round((now - c.startedAt) / 1000)}s)`);
  return [`Pending server calls: ${calls.length} running, ${queued} queued`, ...list].join('\n');
}

/**
 * Decides whether the server is really unresponsive: a slow or failed call only triggers a cheap probe, and
 * only two failed probes in a row open the dialog. While it is open it keeps probing and closes by itself.
 */
export function createServerWatch({ ping, onDown, onUp, isPaused = () => false, wait = (ms) => new Promise((r) => setTimeout(r, ms)), retryMs = 2000, pollMs = 5000, maxPolls = Infinity }) {
  let checking = false;
  let down = false;

  async function probe() {
    try {
      await ping();
      return null;
    } catch (err) {
      return err;
    }
  }

  async function recover() {
    for (let i = 0; down && i < maxPolls; i++) {
      await wait(pollMs);
      if (down && !(await probe())) {
        down = false;
        onUp?.();
      }
    }
  }

  async function suspect(why) {
    if (checking || down || isPaused()) return false;
    checking = true;
    try {
      if (!(await probe())) return false;
      await wait(retryMs);
      const err = await probe();
      if (!err || isPaused()) return false;
      down = true;
      onDown?.(why, err);
      recover();
      return true;
    } finally {
      checking = false;
    }
  }

  /** Manual "Try Again": true when the server answers. */
  async function retry() {
    const ok = !(await probe());
    if (ok && down) {
      down = false;
      onUp?.();
    }
    return ok;
  }

  return { suspect, retry, isDown: () => down };
}

export function createErrorCenter({ doc = document, copyText, reportIssue, getContext = () => '', now = () => new Date() } = {}) {
  let open = null; // { key, host, close }
  const queue = [];
  const dismissed = new Set();
  const notes = [];

  /** Short breadcrumb (for example "highlighting took 12s on …") included in later reports. */
  function note(text) {
    notes.push(`${now().toLocaleTimeString()}  ${text}`);
    if (notes.length > 8) notes.shift();
  }

  function fullDetails(detail) {
    let context = '';
    try {
      context = getContext() || '';
    } catch {
      // context is best effort: reporting an error must not fail
    }
    return [detail, context, notes.length ? `Recent events:\n${notes.map((n) => `  ${n}`).join('\n')}` : '', `Time: ${now().toISOString()}`].filter(Boolean).join('\n\n');
  }

  function render(item) {
    const host = doc.createElement('div');
    host.className = 'sk-dialog-backdrop sk-error-backdrop';
    host.innerHTML = `<div class="sk-dialog sk-error" role="alertdialog" aria-modal="true" aria-labelledby="skErrorTitle" aria-describedby="skErrorReason">
      <div class="sk-dialog-icon"><span class="codicon codicon-${item.severity === 'warning' ? 'warning' : 'error'}" aria-hidden="true"></span></div>
      <div class="sk-dialog-main">
        <div class="sk-dialog-title" id="skErrorTitle"></div>
        <div class="sk-dialog-detail" id="skErrorReason"></div>
        <details class="sk-error-details"><summary>Error details</summary><pre></pre></details>
      </div>
      <div class="sk-dialog-actions"><button type="button" class="btn-sm secondary sk-error-copy">Copy Details</button><span class="sk-error-spacer"></span></div>
    </div>`;
    host.querySelector('#skErrorTitle').textContent = item.title;
    host.querySelector('#skErrorReason').textContent = item.reason;
    host.querySelector('pre').textContent = item.details;
    const bar = host.querySelector('.sk-dialog-actions');
    const previousFocus = doc.activeElement;

    function close({ byUser = false } = {}) {
      if (open?.host !== host) return;
      if (byUser) dismissed.add(item.key);
      doc.removeEventListener('keydown', onKey, true);
      host.remove();
      open = null;
      previousFocus?.focus?.();
      const next = queue.shift();
      if (next) render(next);
    }
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close({ byUser: true });
    };
    const button = (label, primary, onClick) => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = `btn-sm ${primary ? 'primary' : 'secondary'}`;
      b.textContent = label;
      b.onclick = onClick;
      bar.appendChild(b);
      return b;
    };
    if (reportIssue) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'btn-sm secondary sk-error-report';
      b.textContent = 'Report on GitHub';
      b.title = 'Opens a prefilled issue; nothing is sent until you submit it';
      b.onclick = () => reportIssue({ title: item.title, reason: item.reason, details: item.details });
      bar.insertBefore(b, bar.querySelector('.sk-error-spacer'));
    }
    button('Close', !item.actions.length, () => close({ byUser: true }));
    item.actions.forEach((a, i) => {
      const b = button(a.label, i === item.actions.length - 1, async () => {
        b.disabled = true;
        try {
          if ((await a.run()) !== false) close();
        } finally {
          b.disabled = false;
        }
      });
    });
    const copy = host.querySelector('.sk-error-copy');
    copy.onclick = async () => {
      const text = `${item.title}\n${item.reason}\n\n${item.details}`;
      try {
        await copyText(text);
        copy.textContent = 'Copied';
      } catch {
        // clipboard blocked by the host: show the text selected so ⌘C works
        host.querySelector('details').open = true;
        doc.defaultView?.getSelection?.()?.selectAllChildren(host.querySelector('pre'));
        copy.textContent = 'Press ⌘C';
      }
    };
    open = { key: item.key, host, close };
    doc.addEventListener('keydown', onKey, true);
    doc.body.appendChild(host);
    bar.lastElementChild.focus();
  }

  /** Shows the dialog. The same key is not stacked, and stays quiet once the user has dismissed it. */
  function report({ key, title, reason = '', detail = '', severity = 'error', actions = [], force = false }) {
    const id = key || `${title}|${reason}`;
    if (force) dismissed.delete(id);
    if (dismissed.has(id) || open?.key === id || queue.some((q) => q.key === id) || queue.length >= 3) return false;
    const item = { key: id, title, reason, severity, actions, details: fullDetails(detail) };
    if (open) queue.push(item);
    else render(item);
    return true;
  }

  function resolve(key) {
    const i = queue.findIndex((q) => q.key === key);
    if (i >= 0) queue.splice(i, 1);
    if (open?.key === key) open.close();
  }

  /** Uncaught exceptions / rejections, and main-thread freezes (reported once the UI is responsive again). */
  function install({ win = window, signal, actions = [], onConnectionError, freezeMs = 4000 } = {}) {
    const crash = (err) => {
      if (isIgnorableError(err)) return;
      if (isConnectionError(err) && onConnectionError) return onConnectionError(err);
      report({
        key: `crash|${messageOf(err)}`,
        title: 'Sidekick ran into an unexpected error',
        reason: messageOf(err).slice(0, 400),
        detail: describeError(err),
        actions,
      });
    };
    win.addEventListener('error', (e) => crash(e.error || e.message), { signal });
    win.addEventListener('unhandledrejection', (e) => crash(e.reason), { signal });

    const Observer = win.PerformanceObserver;
    if (!Observer?.supportedEntryTypes?.includes('longtask')) return;
    // Long tasks measure real main-thread blocking, so sleep or background throttling never counts
    const observer = new Observer((list) => {
      const worst = Math.max(0, ...list.getEntries().filter((x) => x.name === 'self').map((x) => x.duration));
      if (worst < freezeMs) return;
      const seconds = (worst / 1000).toFixed(1);
      note(`UI blocked for ${seconds}s`);
      // After the observer callback, so breadcrumbs posted by the blocking work are already in
      setTimeout(() => {
        report({
          key: 'freeze',
          force: true,
          severity: 'warning',
          title: `Sidekick was not responding for ${seconds}s`,
          reason: 'The interface was busy and could not react to input. The details show what was open at the time.',
          detail: `Main thread blocked: ${seconds}s`,
          actions,
        });
      }, 0);
    });
    observer.observe({ entryTypes: ['longtask'] });
    signal?.addEventListener('abort', () => observer.disconnect(), { once: true });
  }

  return { report, resolve, note, install, isOpen: () => Boolean(open) };
}
