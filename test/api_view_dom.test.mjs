// DOM smoke tests for the API client view (src/ui/api_view.mjs) using jsdom:
// vars / assert tabs, the Tests result tab, runtime vars panel, and the request row menu (rename / duplicate / move).
import assert from 'node:assert/strict';
import test from 'node:test';

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  JSDOM = null;
}

const skip = !JSDOM && 'jsdom not installed (npm install)';
const WS = '/proj';
const tick = (n = 3) => new Promise((resolve) => setTimeout(resolve, n));

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="side"></div><div id="view"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const { window } = dom;
  const g = globalThis;
  const saved = {};
  const set = (k, v) => {
    saved[k] = Object.getOwnPropertyDescriptor(g, k);
    Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  };
  set('window', window);
  set('document', window.document);
  set('navigator', { platform: 'MacIntel', userAgent: 'Mac', clipboard: { writeText: async () => {} } });
  set('CSS', { escape: (s) => String(s).replace(/["\\]/g, '\\$&') });
  set('localStorage', window.localStorage);
  set('HTMLElement', window.HTMLElement);
  return {
    window,
    restore() {
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(g, k, d);
        else delete g[k];
      }
      window.close();
    },
  };
}

const LIST_ITEMS = [
  { relPath: '.sidekick/api/Core/Alpha.bru', group: 'Core', name: 'Alpha', method: 'GET', url: 'http://a', seq: 1, format: 'bru' },
  { relPath: '.sidekick/api/Core/Beta.yml', group: 'Core', name: 'Beta', method: 'GET', url: 'http://b', seq: 2, format: 'yml' },
];

async function harness(createApiController, { tabDirty = false } = {}) {
  const side = document.getElementById('side');
  const view = document.getElementById('view');
  const calls = [];
  const toasts = [];
  const menus = [];
  const tabs = new Map();
  const closed = [];
  let controller;
  const responses = {
    list: () => ({ requests: LIST_ITEMS, folders: ['Core', 'Empty'], collections: [], environments: [], runtimeVars: [{ key: 'api_token', value: '••••', secret: true }], history: [] }),
    send: () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      durationMs: 12,
      sizeBytes: 20,
      isJson: true,
      isBinary: false,
      contentType: 'application/json',
      headers: [],
      bodyText: '{"a":1}',
      assertions: [
        { key: 'res.status', op: 'eq', expected: '200', actual: '200', passed: true },
        { key: 'res.body.a', op: 'eq', expected: '2', actual: '1', passed: false },
      ],
      varsSet: [{ key: 'session_token', value: '••••' }],
      varErrors: [{ key: 'missing', error: 'No value at res.body.nope' }],
      scriptSkipped: ['require("fs").readFileSync(x)'],
    }),
    history_add: () => ({}),
    rename: (args) => ({
      relPath: '.sidekick/api/Core/Gamma.bru',
      name: args.newName,
      requests: [{ ...LIST_ITEMS[0], name: args.newName, relPath: '.sidekick/api/Core/Gamma.bru' }, LIST_ITEMS[1]],
    }),
    duplicate: () => ({ relPath: '.sidekick/api/Core/Alpha Copy.bru', name: 'Alpha Copy', requests: LIST_ITEMS }),
    move: () => ({ moved: true, requests: [LIST_ITEMS[1], LIST_ITEMS[0]] }),
    runtime_vars_clear: () => ({ runtimeVars: [] }),
    run: () => ({
      results: [
        { relPath: LIST_ITEMS[0].relPath, name: 'Alpha', status: 200, durationMs: 5, passed: true, assertTotal: 1, assertPassed: 1 },
        {
          relPath: LIST_ITEMS[1].relPath,
          name: 'Beta',
          status: 500,
          durationMs: 7,
          passed: false,
          assertTotal: 1,
          assertPassed: 0,
          failures: [{ key: 'res.status', op: 'eq', expected: '200', actual: '500', error: '' }],
        },
      ],
      summary: { total: 2, ran: 2, passed: 1, failed: 1, skipped: 0, notRun: 0, stopped: false, durationMs: 1200 },
      runtimeVars: [],
    }),
    new_folder: (args) => ({ folder: args.folderPath, requests: LIST_ITEMS, folders: ['Core', args.folderPath] }),
  };
  const callTool = async (_tool, args) => {
    calls.push(args);
    const fn = responses[args.action];
    if (!fn) throw new Error(`unexpected action ${args.action}`);
    return fn(args);
  };
  const ICONS = new Proxy({}, { get: () => '<i></i>' });
  controller = createApiController({
    callTool,
    ICONS,
    getWorkspace: () => WS,
    showToast: (m) => toasts.push(String(m)),
    openContextMenu: (_anchor, items) => menus.push(items),
    openApiTabInWorkbench: (key, req, api) => {
      const tab = { key, kind: 'api', name: req.name, relPath: req.relPath || req.name, api };
      tabs.set(key, tab);
      return tab;
    },
    closeApiTabByKey: (key) => closed.push(key),
    getApiTabState: (key) => (tabs.has(key) || tabDirty ? { dirty: tabDirty } : null),
    rerenderSidebar: () => controller.renderApiSidebarBody(side),
    rerenderViewer: () => {
      const tab = [...tabs.values()].at(-1);
      if (tab) controller.renderApiTabBody(tab, view);
    },
    pickFolder: async () => ({ cancelled: true }),
    revealSidebar: () => {},
  });
  return { controller, side, view, calls, toasts, menus, tabs, closed };
}

test('API view: request tabs, assertions, captured vars, tests result and row menu', { skip }, async () => {
  const dom = setupDom();
  try {
    const { createApiController } = await import('../src/ui/api_view.mjs');

    // ---- Request editor ----
    {
      const h = await harness(createApiController);
      h.controller.openNewRequestTab({
        name: 'Login',
        method: 'POST',
        url: 'http://127.0.0.1/login',
        vars: { pre: [], post: [{ key: 'session_token', value: 'res.body.token', enabled: true }] },
        assertions: [{ key: 'res.status', value: 'eq 200', enabled: true }],
        inherited: { headers: [{ key: 'X-Tenant', from: 'Root' }], vars: [{ key: 'who', from: 'Core' }] },
      });
      const tab = [...h.tabs.values()][0];
      h.controller.renderApiTabBody(tab, h.view);
      const labels = [...h.view.querySelectorAll('[data-req-tab]')].map((b) => b.textContent.trim());
      assert.ok(labels.includes('Vars (1)') && labels.includes('Assert (1)'), labels.join('|'));

      h.view.querySelector('[data-req-tab="headers"]').click();
      assert.match(h.view.textContent, /Also sent from folder \/ collection: X-Tenant/);

      h.view.querySelector('[data-req-tab="vars"]').click();
      assert.equal(h.view.querySelector('[data-kv-kind="vars_post"] [data-kv-val]').getAttribute('placeholder'), 'res.body.token');
      h.view.querySelector('[data-kv-add="vars_pre"]').click();
      const preKey = h.view.querySelector('[data-kv-kind="vars_pre"] [data-kv-key]');
      preKey.value = 'tenant';
      preKey.dispatchEvent(new window.Event('input'));
      assert.deepEqual(tab.api.request.vars.pre.map((r) => r.key), ['tenant']);
      assert.equal(tab.api.dirty, true);

      h.view.querySelector('[data-req-tab="assert"]').click();
      h.view.querySelector('[data-kv-add="assertions"]').click();
      assert.equal(h.view.querySelectorAll('[data-kv-kind="assertions"]').length, 2);
      assert.equal(h.view.querySelector('[data-kv-kind="assertions"] [data-kv-key]').getAttribute('placeholder'), 'res.status');

      // ---- Send: Tests tab, pass pill, captured variables ----
      document.getElementById('btnApiSend').click();
      await tick(10);
      assert.ok(h.toasts.some((t) => /Saved 1 variable\(s\): session_token/.test(t)), h.toasts.join('|'));
      assert.match(h.view.textContent, /1\/2 passed/);
      const testsBtn = h.view.querySelector('[data-res-tab="tests"]');
      assert.match(testsBtn.textContent, /Tests \(1\/2\)/);
      testsBtn.click();
      const text = h.view.querySelector('.api-res-body').textContent;
      assert.match(text, /✓ res\.status/);
      assert.match(text, /✕ res\.body\.a.*got 1/s);
      assert.match(text, /\{\{session_token\}\}/);
      assert.match(text, /No value at res\.body\.nope/);
      assert.match(text, /Not run \(scripts are never executed/);
      assert.match(text, /readFileSync/);
    }

    // ---- Sidebar: runtime vars panel and row menu ----
    {
      const h = await harness(createApiController);
      await h.controller.loadCollections();
      h.controller.renderApiSidebarBody(h.side);
      if (!h.side.querySelector('[data-api-more]')) h.side.querySelector('[data-api-group="Core"]').click();
      const more = [...h.side.querySelectorAll('[data-api-more]')];
      assert.equal(more.length, 1, 'only .bru requests get the actions menu');

      document.getElementById('btnApiToggleVars').click();
      assert.match(h.side.textContent, /Captured from responses/);
      assert.match(h.side.textContent, /\{\{api_token\}\}/);
      document.getElementById('btnApiRuntimeClear').click();
      await tick(10);
      assert.ok(h.calls.some((c) => c.action === 'runtime_vars_clear'));
      assert.doesNotMatch(h.side.textContent, /Captured from responses/);

      h.side.querySelector('[data-api-more]').click();
      const items = h.menus.at(-1);
      assert.deepEqual(items.filter((i) => i.label).map((i) => i.label), ['Rename…', 'Duplicate', 'Move Up', 'Move Down', 'Delete…']);

      items.find((i) => i.label === 'Move Down').onClick();
      await tick(10);
      assert.equal(h.calls.at(-1).direction, 'down');
      assert.equal(h.calls.at(-1).relPath, '.sidekick/api/Core/Alpha.bru');

      items.find((i) => i.label === 'Duplicate').onClick();
      await tick(10);
      assert.ok(h.toasts.some((t) => /Duplicated as Alpha Copy/.test(t)));

      items.find((i) => i.label === 'Rename…').onClick();
      const input = document.getElementById('apiRenameInput');
      assert.equal(input.value, 'Alpha');
      input.value = 'Gamma';
      input.dispatchEvent(new window.Event('input'));
      document.getElementById('apiRenameForm').requestSubmit();
      await tick(10);
      const renameCall = h.calls.find((c) => c.action === 'rename');
      assert.deepEqual([renameCall.relPath, renameCall.newName], ['.sidekick/api/Core/Alpha.bru', 'Gamma']);
      assert.equal(document.getElementById('apiRenameForm'), null, 'form closes after a successful rename');
      assert.ok(h.toasts.some((t) => /Renamed to Gamma/.test(t)));
    }

    // ---- Folder run, report, empty folders and New Folder ----
    {
      const h = await harness(createApiController);
      await h.controller.loadCollections();
      h.controller.renderApiSidebarBody(h.side);
      assert.match(h.side.textContent, /Empty/, 'empty folders are listed');
      assert.equal(h.side.querySelectorAll('[data-api-run]').length, 1, 'only folders that hold requests get Run');

      h.side.querySelector('[data-api-run]').click();
      await tick(10);
      const runCall = h.calls.find((c) => c.action === 'run');
      assert.deepEqual(runCall.relPaths, ['.sidekick/api/Core/Alpha.bru', '.sidekick/api/Core/Beta.yml']);
      const report = document.getElementById('apiRunReport');
      assert.match(report.textContent, /Core: 1\/2 passed, 1 failed/);
      assert.match(report.textContent, /✕ Beta/);
      assert.match(report.textContent, /res\.status eq 200, got 500/);
      document.getElementById('apiRunReportClose').click();
      assert.equal(document.getElementById('apiRunReport'), null);

      // New folder through the sidebar menu
      const head = document.createElement('div');
      head.innerHTML = h.controller.getSidebarHeaderActionsHtml();
      document.body.appendChild(head);
      h.controller.bindSidebarHeaderActions();
      document.getElementById('actApiMore').click();
      h.menus.at(-1).find((i) => i.label === 'New Folder…').onClick();
      const folderInput = document.getElementById('apiFolderInput');
      folderInput.value = 'Fresh/Inner';
      folderInput.dispatchEvent(new window.Event('input'));
      document.getElementById('apiFolderForm').requestSubmit();
      await tick(10);
      const folderCall = h.calls.find((c) => c.action === 'new_folder');
      assert.equal(folderCall.folderPath, 'Fresh/Inner');
      assert.equal(document.getElementById('apiFolderForm'), null);
      assert.match(h.side.textContent, /Fresh/);
      head.remove();
    }

    // ---- Auth the editor cannot send, and scripts that were skipped ----
    {
      const h = await harness(createApiController);
      h.controller.openNewRequestTab({ name: 'Secure', method: 'GET', url: 'http://127.0.0.1/x', authNotice: 'oauth2' });
      const tab = [...h.tabs.values()][0];
      h.controller.renderApiTabBody(tab, h.view);
      h.view.querySelector('[data-req-tab="auth"]').click();
      assert.match(h.view.textContent, /uses oauth2 auth in its \.bru file/);
    }

    // ---- Rename is refused while the open tab has unsaved edits ----
    {
      const h = await harness(createApiController, { tabDirty: true });
      await h.controller.loadCollections();
      h.controller.renderApiSidebarBody(h.side);
      if (!h.side.querySelector('[data-api-more]')) h.side.querySelector('[data-api-group="Core"]').click();
      h.side.querySelector('[data-api-more]').click();
      h.menus.at(-1).find((i) => i.label === 'Rename…').onClick();
      document.getElementById('apiRenameForm').requestSubmit();
      await tick(10);
      assert.equal(h.calls.some((c) => c.action === 'rename'), false);
      assert.match(h.side.textContent, /unsaved changes in an open tab/);
    }

    // ---- Studio Workbench: Inspector, Split toggle, JSON Tree Capture/Assert, Auth eye, Search, Pins & Runner tab ----
    {
      const h = await harness(createApiController);
      await h.controller.loadCollections();
      h.controller.renderApiSidebarBody(h.side);

      // Pin a request
      const pinBtn = h.side.querySelector('[data-api-pin=".sidekick/api/Core/Alpha.bru"]');
      assert.ok(pinBtn, 'pin button should exist on request row');
      pinBtn.click();
      assert.match(h.side.textContent, /Pinned/);

      // Full runner report tab
      h.side.querySelector('[data-api-run]').click();
      await tick(10);
      document.getElementById('btnApiRunOpenTab').click();
      const runnerTab = [...h.tabs.values()].at(-1);
      h.controller.renderApiTabBody(runnerTab, h.view);
      assert.ok(h.view.querySelector('.api-runner-workbench'));
      assert.match(h.view.textContent, /1\/2 passed/);

      // Open request with Bearer auth + JSON response
      h.controller.openNewRequestTab({
        name: 'CreateOrder',
        method: 'POST',
        url: 'http://127.0.0.1/orders?env={{TARGET_ENV}}',
        auth: { type: 'bearer', token: 'secret-token' },
        body: { mode: 'json', raw: '{"a":1}' },
      });
      const tab = [...h.tabs.values()].at(-1);
      h.controller.renderApiTabBody(tab, h.view);

      // Auth eye toggle
      h.view.querySelector('[data-req-tab="auth"]').click();
      const tokInput = document.getElementById('apiAuthToken');
      assert.equal(tokInput.getAttribute('type'), 'password');
      document.getElementById('btnApiToggleAuthSecret').click();
      assert.equal(document.getElementById('apiAuthToken').getAttribute('type'), 'text');

      // Split layout toggle & Inspector Code tab
      document.getElementById('btnApiLayoutToggle').click();
      assert.ok(h.view.querySelector('.api-split.is-horizontal'));
      document.getElementById('btnApiInspectorToggle').click();
      assert.ok(h.view.querySelector('.api-inspector'));
      h.view.querySelector('[data-insp-tab="code"]').click();
      h.view.querySelector('[data-code-lang="fetch"]').click();
      assert.match(h.view.querySelector('.api-insp-code').textContent, /await fetch\(/);

      // Send, search response, then Tree view + Capture/Assert
      document.getElementById('btnApiSend').click();
      await tick(10);
      const searchInp = document.getElementById('apiResSearch');
      searchInp.value = '"a"';
      searchInp.dispatchEvent(new window.Event('input'));
      assert.equal(document.getElementById('apiResMatchCount').textContent, '1/1');

      document.getElementById('btnApiTreeToggle').click();
      const capBtn = h.view.querySelector('[data-json-capture="res.body.a"]');
      assert.ok(capBtn, 'JSON tree should expose + Var button');
      capBtn.click();
      assert.ok(tab.api.request.vars.post.some((v) => v.value === 'res.body.a'));

      const asrtBtn = h.view.querySelector('[data-json-assert="res.body.a"]');
      assert.ok(asrtBtn, 'JSON tree should expose + Assert button');
      asrtBtn.click();
      assert.ok(tab.api.request.assertions.some((x) => x.key === 'res.body.a' && x.value === 'eq 1'));
    }
  } finally {
    dom.restore();
  }
});
