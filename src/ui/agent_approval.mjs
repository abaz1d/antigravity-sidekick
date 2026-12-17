import { trapDialogTab } from './focus_trap.mjs';

// Approval dialog for terminal input the agent wants to type. One request at a time, oldest first.
export function createAgentApprovalDialog({ decide, doc = document, armMs = 400 }) {
  let queue = [];
  let open = null;
  // Answered here but possibly still listed by a slower poll
  const answered = new Set();

  function close() {
    if (!open) return;
    clearTimeout(open.armTimer);
    doc.removeEventListener('keydown', open.onKey, true);
    open.host.remove();
    open.previousFocus?.focus?.();
    open = null;
  }

  function render(item) {
    const host = doc.createElement('div');
    host.className = 'sk-dialog-backdrop sk-error-backdrop sk-approval-backdrop';
    host.innerHTML = `<div class="sk-dialog sk-error sk-approval" role="alertdialog" aria-modal="true" aria-labelledby="skApprovalTitle">
      <div class="sk-dialog-icon"><span class="codicon codicon-warning" aria-hidden="true"></span></div>
      <div class="sk-dialog-main">
        <div class="sk-dialog-title" id="skApprovalTitle"></div>
        <pre class="sk-approval-command"></pre>
        <div class="sk-dialog-detail sk-approval-where"></div>
        <div class="sk-approval-danger" hidden></div>
        <div class="sk-dialog-detail sk-approval-status" role="status"></div>
      </div>
      <div class="sk-dialog-actions"></div>
    </div>`;
    const q = (sel) => host.querySelector(sel);
    const target = item.kind === 'ssh' ? `SSH session ${item.title}` : 'the terminal';
    q('.sk-dialog-title').textContent = item.heading ? item.heading : item.submit ? `Agent wants to run a command in ${target}` : `Agent wants to type into ${target} without pressing Enter`;
    q('.sk-approval-command').textContent = item.command;
    q('.sk-approval-where').textContent = item.cwd && item.kind !== 'ssh' ? item.cwd : '';
    if (item.destructive) {
      q('.sk-approval-danger').hidden = false;
      q('.sk-approval-danger').textContent = `Potentially destructive: ${item.destructive}`;
    }

    const bar = q('.sk-dialog-actions');
    const buttons = [];
    const button = (label, cls, decision) => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = `btn-sm ${cls}`;
      b.textContent = label;
      b.dataset.decision = decision;
      b.onclick = () => answer(item, decision);
      bar.appendChild(b);
      buttons.push(b);
      return b;
    };
    const reject = button('Reject', 'secondary', 'reject');
    const approvals = [];
    if (item.canRemember) approvals.push(button('Always Allow in This Project', 'secondary', 'always'));
    approvals.push(button('Run Once', item.destructive ? 'danger' : 'primary', 'once'));
    if (!item.submit) approvals.at(-1).textContent = 'Allow Once';

    // The dialog appears on its own: ignore a click that was already on its way to something else
    for (const b of approvals) b.disabled = armMs > 0;
    const armTimer = armMs > 0 ? setTimeout(() => approvals.forEach((b) => (b.disabled = false)), armMs) : null;

    const onKey = (e) => {
      if (e.key === 'Tab') {
        trapDialogTab(host.querySelector('.sk-dialog'), e);
        return;
      }
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      answer(item, 'reject');
    };
    open = { id: item.id, host, onKey, armTimer, buttons, previousFocus: doc.activeElement };
    doc.addEventListener('keydown', onKey, true);
    doc.body.appendChild(host);
    reject.focus();
  }

  async function answer(item, decision) {
    if (open?.id !== item.id || open.busy) return;
    const current = open;
    current.busy = true;
    current.buttons.forEach((b) => (b.disabled = true));
    try {
      await decide(item.id, decision);
      answered.add(item.id);
      if (open === current) close();
      queue = queue.filter((x) => x.id !== item.id);
      showNext();
    } catch (err) {
      if (open !== current) return;
      current.busy = false;
      current.buttons.forEach((b) => (b.disabled = false));
      current.host.querySelector('.sk-approval-status').textContent = `Could not send the answer: ${err?.message || err}`;
    }
  }

  function showNext() {
    if (!open && queue.length) render(queue[0]);
    if (open) {
      const status = open.host.querySelector('.sk-approval-status');
      if (!open.busy) status.textContent = queue.length > 1 ? `${queue.length - 1} more waiting` : '';
    }
  }

  /** Takes the server's full list of waiting requests. */
  function update(list) {
    queue = (Array.isArray(list) ? list : []).filter((x) => x?.id && !answered.has(x.id));
    if (open && !queue.some((x) => x.id === open.id)) close();
    showNext();
  }

  return { update, isOpen: () => Boolean(open), dispose: close };
}
