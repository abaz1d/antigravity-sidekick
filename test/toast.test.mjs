import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createToastManager, inferToastType } from '../src/ui/toast.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}

function createMiniDom() {
  class MiniClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    add(...names) {
      names.forEach((n) => this.set.add(n));
    }
    remove(...names) {
      names.forEach((n) => this.set.delete(n));
    }
    contains(n) {
      return this.set.has(n);
    }
    setFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    toString() {
      return [...this.set].join(' ');
    }
  }

  class MiniElement {
    constructor(tag, doc) {
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.children = [];
      this.parentNode = null;
      this.dataset = {};
      this.attrs = {};
      this.listeners = new Map();
      this.classList = new MiniClassList(this);
      this.hidden = false;
      this.isConnected = false;
      this._text = '';
    }
    set className(v) {
      this.classList.setFromString(v);
    }
    get className() {
      return this.classList.toString();
    }
    set textContent(v) {
      this._text = String(v ?? '');
    }
    get textContent() {
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    getAttribute(k) {
      return this.attrs[k] ?? null;
    }
    appendChild(child) {
      child.parentNode = this;
      child.isConnected = this.isConnected;
      this.children.push(child);
      const syncConn = (node, val) => {
        node.isConnected = val;
        for (const ch of node.children) syncConn(ch, val);
      };
      syncConn(child, this.isConnected);
      return child;
    }
    append(...nodes) {
      nodes.forEach((n) => this.appendChild(n));
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
      this.isConnected = false;
    }
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains(node));
    }
    querySelector(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      for (const ch of this.children) {
        if (cls && ch.classList.contains(cls)) return ch;
        const hit = ch.querySelector(sel);
        if (hit) return hit;
      }
      return null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      const list = this.listeners.get(ev.type) || [];
      for (const fn of list) fn(ev);
      if (ev.bubbles && !ev._stopped && this.parentNode) this.parentNode.dispatchEvent(ev);
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    matches() {
      return false;
    }
  }

  const doc = {
    activeElement: null,
    defaultView: {
      matchMedia: () => ({ matches: true }),
      requestAnimationFrame: (fn) => fn(),
    },
    createElement: (tag) => new MiniElement(tag, doc),
  };
  const body = new MiniElement('body', doc);
  body.isConnected = true;
  const trigger = new MiniElement('button', doc);
  const region = new MiniElement('div', doc);
  region.hidden = true;
  const politeLive = new MiniElement('div', doc);
  const assertiveLive = new MiniElement('div', doc);
  body.append(trigger, region, politeLive, assertiveLive);

  return {
    doc,
    trigger,
    region,
    politeLive,
    assertiveLive,
    makeKeyEvent: (key) => ({
      type: 'keydown',
      key,
      bubbles: true,
      _stopped: false,
      preventDefault() {},
      stopPropagation() {
        this._stopped = true;
      },
    }),
    makeFocusEvent: (type, relatedTarget) => ({ type, bubbles: true, relatedTarget }),
    close: () => {},
  };
}

function setupToastDom() {
  if (JSDOM) {
    const dom = new JSDOM(
      '<!doctype html><html><body>' +
        '<button id="trigger">Save</button>' +
        '<div id="toastRegion" class="toast-stack" role="region" aria-label="Notifications" popover="manual" hidden></div>' +
        '<div id="toastLivePolite" class="sr-only" aria-live="polite" aria-atomic="true"></div>' +
        '<div id="toastLiveAssertive" class="sr-only" aria-live="assertive" aria-atomic="true"></div>' +
        '</body></html>',
      { pretendToBeVisual: true, url: 'http://localhost/' },
    );
    const { window } = dom;
    const region = window.document.getElementById('toastRegion');
    let popoverOpen = false;
    region.showPopover = () => {
      popoverOpen = true;
    };
    region.hidePopover = () => {
      popoverOpen = false;
    };
    const origMatches = region.matches.bind(region);
    region.matches = (sel) => (sel === ':popover-open' ? popoverOpen : origMatches(sel));
    window.matchMedia = () => ({ matches: true });
    const mgr = createToastManager({
      region,
      politeLive: window.document.getElementById('toastLivePolite'),
      assertiveLive: window.document.getElementById('toastLiveAssertive'),
      doc: window.document,
      maxVisible: 4,
    });
    return {
      doc: window.document,
      trigger: window.document.getElementById('trigger'),
      region,
      isPopoverOpen: () => popoverOpen,
      makeKeyEvent: (key) => new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      makeFocusEvent: (type, relatedTarget) => new window.FocusEvent(type, { bubbles: true, relatedTarget }),
      mgr,
      close: () => window.close(),
    };
  }

  const mini = createMiniDom();
  let popoverOpen = false;
  mini.region.showPopover = () => {
    popoverOpen = true;
  };
  mini.region.hidePopover = () => {
    popoverOpen = false;
  };
  mini.region.matches = (sel) => sel === ':popover-open' && popoverOpen;
  const mgr = createToastManager({
    region: mini.region,
    politeLive: mini.politeLive,
    assertiveLive: mini.assertiveLive,
    doc: mini.doc,
    maxVisible: 4,
  });
  return { ...mini, isPopoverOpen: () => popoverOpen, mgr };
}

test('inferToastType distinguishes error, warning, success, and info messages', () => {
  assert.equal(inferToastType(new Error('ENOENT: missing')), 'error');
  assert.equal(inferToastType('Save failed: permission denied'), 'error');
  assert.equal(inferToastType('Could not copy to clipboard'), 'error');
  assert.equal(inferToastType('Invalid JSON: unexpected token'), 'error');
  assert.equal(inferToastType('Disk conflict detected — choose Overwrite or Reload'), 'warning');
  assert.equal(inferToastType('SSH terminal session disconnected.'), 'warning');
  assert.equal(inferToastType('Saved app.mjs'), 'success');
  assert.equal(inferToastType('Copied commit hash'), 'success');
  assert.equal(inferToastType('Refreshed'), 'success');
  assert.equal(inferToastType('Nothing to undo'), 'info');
  assert.equal(inferToastType('Privacy Mode: On'), 'info');
});

test('toast manager stacks error & success toasts, deduplicates progress, and dismisses cleanly', () => {
  const { region, trigger, isPopoverOpen, makeKeyEvent, makeFocusEvent, mgr, close } = setupToastDom();
  try {
    const id1 = mgr.showToast('Saved app.mjs', { duration: 0 });
    const id2 = mgr.showToast('ENOENT: file missing', { type: 'error', duration: 0 });
    assert.ok(id1 && id2);
    assert.equal(region.hidden, false);
    assert.equal(isPopoverOpen(), true);
    assert.equal(region.children.length, 2);

    const [t1, t2] = [...region.children];
    assert.equal(t1.dataset.toastType, 'success');
    assert.ok(t1.querySelector('.codicon-check'));
    assert.equal(t1.querySelector('.toast-message').textContent, 'Saved app.mjs');

    assert.equal(t2.dataset.toastType, 'error');
    assert.ok(t2.querySelector('.codicon-error'));
    assert.equal(t2.querySelector('.toast-message').textContent, 'ENOENT: file missing');

    // Progress updates with the same pattern update in place without stacking
    mgr.showToast('Copying… 25%', { duration: 0 });
    mgr.showToast('Copying… 80%', { duration: 0 });
    assert.equal(region.children.length, 3);
    assert.equal(region.children[2].querySelector('.toast-message').textContent, 'Copying… 80%');

    // Focus inside toast + Escape dismisses and returns focus to prior trigger
    trigger.focus();
    const closeBtn = t2.querySelector('.toast-close');
    closeBtn.dispatchEvent(makeFocusEvent('focusin', trigger));
    closeBtn.focus();
    t2.dispatchEvent(makeKeyEvent('Escape'));
    assert.equal(region.children.length, 2);

    // Clear all hides region and closes popover
    mgr.dismissAll();
    assert.equal(region.children.length, 0);
    assert.equal(region.hidden, true);
    assert.equal(isPopoverOpen(), false);
  } finally {
    close();
  }
});

test('toast manager caps visible stack and evicts oldest non-error toast first', () => {
  const { region, mgr, close } = setupToastDom();
  try {
    mgr.showToast('Connection failed', { type: 'error', duration: 0 });
    mgr.showToast('Saved a.js', { duration: 0 });
    mgr.showToast('Saved b.js', { duration: 0 });
    mgr.showToast('Saved c.js', { duration: 0 });
    mgr.showToast('Saved d.js', { duration: 0 });

    assert.equal(region.children.length, 4);
    const texts = [...region.children].map((el) => el.querySelector('.toast-message').textContent);
    assert.deepEqual(texts, ['Connection failed', 'Saved b.js', 'Saved c.js', 'Saved d.js']);
  } finally {
    close();
  }
});

test('built dist/app.html bundles VS Code toast region and severity styles', () => {
  const html = readFileSync(join(ROOT, 'dist', 'app.html'), 'utf-8');
  assert.ok(html.includes('id="toastRegion"'), 'dist/app.html includes #toastRegion');
  assert.ok(html.includes('popover="manual"'), 'dist/app.html includes manual popover');
  assert.ok(html.includes('.toast-error'), 'dist/app.html includes .toast-error CSS');
  assert.ok(html.includes('.toast-success'), 'dist/app.html includes .toast-success CSS');
});
