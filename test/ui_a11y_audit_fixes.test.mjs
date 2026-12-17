import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { trapDialogTab, wireTabBarKeys } from '../src/ui/focus_trap.mjs';
import { buildInteractiveErd } from '../src/ui/db_erd.mjs';
import { createPanelVisibilitySync } from '../src/ui/motion.mjs';

test('trapDialogTab cycles Tab and Shift+Tab within modal focusable elements', () => {
  const dom = new JSDOM(
    '<div id="dlg"><button id="a">Cancel</button><button id="b">Delete</button></div><button id="outside">Outside</button>',
  );
  const { document } = dom.window;
  const dlg = document.getElementById('dlg');
  const a = document.getElementById('a');
  const b = document.getElementById('b');
  // JSDOM leaves offsetParent null unless defined; simulate visible layout
  for (const el of [a, b]) Object.defineProperty(el, 'offsetParent', { value: dlg, configurable: true });

  b.focus();
  let prevented = false;
  trapDialogTab(dlg, { key: 'Tab', shiftKey: false, preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
  assert.equal(document.activeElement, a);

  prevented = false;
  trapDialogTab(dlg, { key: 'Tab', shiftKey: true, preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
  assert.equal(document.activeElement, b);
});

test('wireTabBarKeys supports ArrowRight, ArrowLeft, Enter, and Delete on role="tab" items', () => {
  const dom = new JSDOM(
    '<div role="tablist"><div role="tab" data-tab-key="t1" tabindex="0">One</div><div role="tab" data-tab-key="t2" tabindex="-1">Two</div></div>',
  );
  const bar = dom.window.document.querySelector('[role="tablist"]');
  const [t1, t2] = bar.querySelectorAll('[role="tab"]');
  const activated = [];
  const closed = [];
  wireTabBarKeys(bar, { onActivate: (k) => activated.push(k), onClose: (k) => closed.push(k) });

  t1.focus();
  bar.onkeydown({ key: 'ArrowRight', target: t1, preventDefault() {} });
  assert.equal(dom.window.document.activeElement, t2);

  bar.onkeydown({ key: 'Enter', target: t2, preventDefault() {} });
  bar.onkeydown({ key: 'Delete', target: t2, preventDefault() {} });
  assert.deepEqual(activated, ['t2']);
  assert.deepEqual(closed, ['t2']);
});

test('buildInteractiveErd buildExportSvg respects light and dark themes', () => {
  const layout = buildInteractiveErd({
    tables: [
      { schema: 'public', name: 'users', columns: [{ name: 'id', type: 'bigint', pk: true }] },
      { schema: 'public', name: 'orders', columns: [{ name: 'id', type: 'bigint', pk: true }, { name: 'user_id', type: 'bigint', pk: false }] },
    ],
    relations: [{ fromSchema: 'public', from: 'orders', toSchema: 'public', to: 'users', fromColumns: ['user_id'], toColumns: ['id'] }],
  });
  const darkSvg = layout.buildExportSvg('dark');
  const lightSvg = layout.buildExportSvg('light');
  assert.match(darkSvg, /background:#111214/);
  assert.match(lightSvg, /background:#f4f5f7/);
  assert.match(lightSvg, /fill="#ffffff"/);
});

test('createPanelVisibilitySync animates close cleanly, supports mid-close cancellation, and handles zero-box sync', () => {
  const dom = new JSDOM('<aside id="sb" class="sidebar"></aside>');
  const { window, document } = dom.window;

  const sb = document.getElementById('sb');
  const sync = createPanelVisibilitySync({ hiddenClass: 'collapsed', hideMode: 'class', timeoutMs: 200 });

  // Zero-box (headless / unlaid-out) hides synchronously without waiting on timers
  sync.sync(sb, true);
  assert.equal(sb.classList.contains('is-closing'), false);
  assert.equal(sb.classList.contains('collapsed'), true);
  sync.sync(sb, false);

  Object.defineProperty(sb, 'offsetWidth', { value: 280, configurable: true });
  Object.defineProperty(sb, 'offsetHeight', { value: 600, configurable: true });

  sync.sync(sb, true);
  assert.equal(sb.classList.contains('is-closing'), true);
  assert.equal(sb.classList.contains('collapsed'), false);

  // Mid-close reopen cancels closing immediately
  sync.sync(sb, false);
  assert.equal(sb.classList.contains('is-closing'), false);
  assert.equal(sb.classList.contains('collapsed'), false);

  // Close again and complete via transitionend
  sync.sync(sb, true);
  assert.equal(sb.classList.contains('is-closing'), true);
  sb.dispatchEvent(new window.Event('transitionend'));
  assert.equal(sb.classList.contains('is-closing'), false);
  assert.equal(sb.classList.contains('collapsed'), true);
});
