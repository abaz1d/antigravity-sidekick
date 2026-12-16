// Settings categories (nav), schema-driven validation, number fields and the user-configurable API client limits.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { executeApiRequest } from '../src/api_client.mjs';
import { API_LIMIT_SPECS, DEFAULT_API_LIMITS, clampApiLimit, resolveApiLimits } from '../src/api_limits.mjs';
import {
  DEFAULT_SETTINGS,
  SETTINGS_SCHEMA,
  createSettingsController,
  filterSettingsSections,
  sanitizeSettings,
} from '../src/ui/settings_view.mjs';

const MB = 1024 * 1024;

function schemaItems() {
  return SETTINGS_SCHEMA.flatMap((sec) => sec.items).filter((it) => it.key);
}

test('every persisted setting has exactly one schema item (the schema drives validation)', () => {
  const keys = schemaItems().map((it) => it.key);
  assert.equal(new Set(keys).size, keys.length, 'duplicate schema keys');
  const defaults = Object.keys(DEFAULT_SETTINGS).filter((k) => k !== 'settingsVersion');
  assert.deepEqual([...keys].sort(), [...defaults].sort());
  // a default must itself survive sanitizing unchanged
  assert.deepEqual(sanitizeSettings(DEFAULT_SETTINGS), DEFAULT_SETTINGS);
});

test('number settings clamp to their range, fall back when unusable; toggles and selects stay strict', () => {
  const spec = API_LIMIT_SPECS.apiInlineUploadMb;
  assert.equal(sanitizeSettings({ apiInlineUploadMb: 8 }).apiInlineUploadMb, 8);
  assert.equal(sanitizeSettings({ apiInlineUploadMb: 9999 }).apiInlineUploadMb, spec.max);
  assert.equal(sanitizeSettings({ apiInlineUploadMb: -3 }).apiInlineUploadMb, spec.min);
  assert.equal(sanitizeSettings({ apiInlineUploadMb: '6' }).apiInlineUploadMb, 6);
  for (const bad of ['abc', null, undefined, '', NaN]) {
    assert.equal(sanitizeSettings({ apiInlineUploadMb: bad }).apiInlineUploadMb, spec.def);
  }
  assert.equal(sanitizeSettings({ apiFollowRedirects: 'yes' }).apiFollowRedirects, true);
  assert.equal(sanitizeSettings({ apiFollowRedirects: false }).apiFollowRedirects, false);
  assert.equal(sanitizeSettings({ tabSize: 3 }).tabSize, DEFAULT_SETTINGS.tabSize);
  assert.equal(sanitizeSettings({ tabSize: 2 }).tabSize, 2);
  assert.equal(sanitizeSettings({ theme: 'neon' }).theme, DEFAULT_SETTINGS.theme);
  assert.equal(sanitizeSettings({ filesExclude: 'x'.repeat(5000) }).filesExclude.length, 2000);
});

test('resolveApiLimits turns settings into bytes / ms and keeps the old hardcoded values as defaults', () => {
  assert.equal(DEFAULT_API_LIMITS.inlineUploadBytes, 4 * MB);
  assert.equal(DEFAULT_API_LIMITS.pathUploadBytes, 20 * MB);
  assert.equal(DEFAULT_API_LIMITS.timeoutMs, 30000);
  assert.equal(DEFAULT_API_LIMITS.responsePreviewBytes, 256 * 1024);
  assert.equal(DEFAULT_API_LIMITS.followRedirects, true);

  const custom = resolveApiLimits({ apiInlineUploadMb: 10, apiTimeoutSeconds: 90, apiFollowRedirects: false });
  assert.equal(custom.inlineUploadBytes, 10 * MB);
  assert.equal(custom.timeoutMs, 90000);
  assert.equal(custom.followRedirects, false);

  assert.equal(resolveApiLimits({ apiInlineUploadMb: 1e6 }).inlineUploadBytes, API_LIMIT_SPECS.apiInlineUploadMb.max * MB);
  assert.equal(resolveApiLimits(null).inlineUploadBytes, 4 * MB);
  assert.equal(clampApiLimit('apiTimeoutSeconds', 0), API_LIMIT_SPECS.apiTimeoutSeconds.min);
});

test('the API Client category exists and search finds its settings', () => {
  const api = SETTINGS_SCHEMA.find((s) => s.id === 'api');
  assert.ok(api);
  assert.equal(api.title, 'API Client');
  for (const it of api.items.filter((i) => i.type === 'number')) {
    assert.ok(Number.isFinite(it.min) && Number.isFinite(it.max) && it.unit, `${it.key} needs min, max and unit`);
    assert.equal(DEFAULT_SETTINGS[it.key] >= it.min && DEFAULT_SETTINGS[it.key] <= it.max, true);
  }
  const hits = filterSettingsSections('upload');
  assert.deepEqual(
    hits.map((s) => s.id),
    ['api'],
  );
  assert.equal(hits[0].items.length, 2);
});

function withDom(fn) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="body"></div></body></html>');
  const prevDocument = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const body = dom.window.document.getElementById('body');
    const persisted = [];
    const ctrl = createSettingsController({
      state: { tabs: [], activeTabKey: 'settings' },
      onSettingsChange: () => {},
      persistSettings: (s) => persisted.push(s),
      getUpdateState: () => ({}),
      renderAll: () => {},
      showToast: () => {},
    });
    return fn({ dom, doc: dom.window.document, body, ctrl, persisted });
  } finally {
    globalThis.document = prevDocument;
  }
}

test('Settings shows one category at a time from a left nav', () => {
  withDom(({ doc, body, ctrl }) => {
    ctrl.renderSettingsTabBody({ key: 'settings' }, body);
    const navItems = [...doc.querySelectorAll('[data-settings-nav]')];
    assert.deepEqual(
      navItems.map((b) => b.dataset.settingsNav),
      SETTINGS_SCHEMA.map((s) => s.id),
    );
    assert.equal(doc.querySelectorAll('.settings-nav-item.active').length, 1);
    assert.equal(navItems[0].classList.contains('active'), true);
    assert.deepEqual(
      [...doc.querySelectorAll('.settings-section')].map((s) => s.dataset.section),
      [SETTINGS_SCHEMA[0].id],
    );
    // no counts outside a search
    assert.equal(doc.querySelectorAll('.settings-nav-count').length, 0);

    doc.querySelector('[data-settings-nav="api"]').click();
    assert.deepEqual(
      [...doc.querySelectorAll('.settings-section')].map((s) => s.dataset.section),
      ['api'],
    );
    assert.equal(doc.querySelector('[data-settings-nav="api"]').classList.contains('active'), true);
    assert.ok(doc.querySelector('[data-setting-key="apiInlineUploadMb"]'));
    assert.equal(doc.querySelector('[data-setting-key="theme"]'), null);
  });
});

test('Settings search lists every matching category with a count and keeps the draft', () => {
  withDom(({ doc, body, ctrl }) => {
    ctrl.renderSettingsTabBody({ key: 'settings' }, body);
    const input = doc.getElementById('settingsSearchInput');
    input.value = 'font size';
    input.oninput();
    const sections = [...doc.querySelectorAll('.settings-section')].map((s) => s.dataset.section);
    assert.ok(sections.includes('editor') && sections.includes('terminal'));
    const counts = [...doc.querySelectorAll('.settings-nav-item')].map((b) => b.dataset.settingsNav);
    assert.deepEqual(counts, sections, 'nav only lists matching categories');
    assert.ok(doc.querySelectorAll('.settings-nav-count').length >= 2);

    // the search box is rebuilt on every render: pick up the live element
    const live = doc.getElementById('settingsSearchInput');
    live.value = 'zzz-no-such-setting';
    live.oninput();
    assert.match(doc.querySelector('.settings-content').textContent, /No settings match/);
  });
});

test('number field: valid values reach the draft and persist on Save, invalid ones show an error and do not', () => {
  withDom(({ doc, body, ctrl, persisted }) => {
    ctrl.renderSettingsTabBody({ key: 'settings' }, body);
    doc.querySelector('[data-settings-nav="api"]').click();

    const input = () => doc.querySelector('[data-setting-key="apiInlineUploadMb"]');
    assert.equal(input().value, '4');
    assert.match(doc.querySelector('.settings-row-hint').textContent, /Default 4 MB/);
    assert.equal(ctrl.isDirty(), false);

    input().value = '12';
    input().oninput();
    assert.equal(ctrl.getDraft().apiInlineUploadMb, 12);
    assert.equal(ctrl.isDirty(), true);

    // out of range: error under the field, draft keeps the last valid value
    input().value = '999';
    input().oninput();
    const box = input().closest('.settings-number');
    assert.equal(box.classList.contains('invalid'), true);
    assert.equal(input().getAttribute('aria-invalid'), 'true');
    const err = input().closest('.settings-row-control').querySelector('.settings-row-error');
    assert.equal(err.hidden, false);
    assert.match(err.textContent, /1 to 16/);
    assert.equal(ctrl.getDraft().apiInlineUploadMb, 12);

    // leaving the field restores the last valid value and clears the error
    input().onchange();
    assert.equal(input().value, '12');
    assert.equal(box.classList.contains('invalid'), false);
    assert.equal(err.hidden, true);

    ctrl.saveDraft();
    assert.equal(ctrl.getSettings().apiInlineUploadMb, 12);
    assert.equal(persisted.at(-1).apiInlineUploadMb, 12);
  });
});

test('re-rendering Settings keeps the scroll position; switching category starts at the top', () => {
  withDom(({ doc, body, ctrl }) => {
    ctrl.renderSettingsTabBody({ key: 'settings' }, body);
    body.scrollTop = 140;
    ctrl.renderSettingsTabBody({ key: 'settings' }, body);
    assert.equal(body.scrollTop, 140);
    doc.querySelector('[data-settings-nav="editor"]').click();
    assert.equal(body.scrollTop, 0);
  });
});

// ---- API client limits are honoured by the request executor ----

async function startServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/final' });
      res.end();
      return;
    }
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('x'.repeat(300 * 1024));
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200);
        res.end('late');
      }, 3000).unref();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ bytes: Buffer.concat(chunks).length }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function uploadRequest(url, file) {
  return {
    name: 'Upload',
    method: 'POST',
    url,
    body: { mode: 'multipart', form: [{ key: 'f', enabled: true, type: 'file', value: 'a.bin', ...file }] },
  };
}

test('inline upload limit follows the setting (and the error says which limit was hit)', async () => {
  const srv = await startServer();
  try {
    const fileBase64 = Buffer.alloc(2 * MB, 1).toString('base64');
    const req = uploadRequest(`${srv.url}/up`, { fileBase64, fileName: 'a.bin' });

    // default 4 MB: a 2 MB file goes through
    const ok = await executeApiRequest(req);
    assert.equal(ok.status, 200);

    // lowered to 1 MB: rejected, naming the limit and where to change it
    await assert.rejects(
      () => executeApiRequest(req, { limits: resolveApiLimits({ apiInlineUploadMb: 1 }) }),
      /exceeds the 1 MB inline limit \(Settings → API Client\)/,
    );

    // a 5 MB file fails by default but passes once the limit is raised
    const big = uploadRequest(`${srv.url}/up`, { fileBase64: Buffer.alloc(5 * MB, 2).toString('base64'), fileName: 'b.bin' });
    await assert.rejects(() => executeApiRequest(big), /4 MB inline limit/);
    const raised = await executeApiRequest(big, { limits: resolveApiLimits({ apiInlineUploadMb: 8 }) });
    assert.equal(raised.status, 200);
  } finally {
    await srv.close();
  }
});

test('workspace path upload limit follows the setting', async () => {
  const srv = await startServer();
  const ws = mkdtempSync(join(tmpdir(), 'sidekick-api-limit-'));
  try {
    writeFileSync(join(ws, 'a.bin'), Buffer.alloc(2 * MB, 3));
    const req = uploadRequest(`${srv.url}/up`, { value: 'a.bin' });
    const ok = await executeApiRequest(req, { workspace: ws });
    assert.equal(ok.status, 200);
    await assert.rejects(
      () => executeApiRequest(req, { workspace: ws, limits: resolveApiLimits({ apiPathUploadMb: 1 }) }),
      /exceeds the 1 MB limit/,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
    await srv.close();
  }
});

test('redirect, preview size and timeout follow the settings', async () => {
  const srv = await startServer();
  try {
    const followed = await executeApiRequest({ method: 'GET', url: `${srv.url}/redirect` });
    assert.equal(followed.status, 200);
    const held = await executeApiRequest(
      { method: 'GET', url: `${srv.url}/redirect` },
      { limits: resolveApiLimits({ apiFollowRedirects: false }) },
    );
    assert.equal(held.status, 302);

    const cut = await executeApiRequest({ method: 'GET', url: `${srv.url}/big` });
    assert.equal(cut.truncated, true);
    assert.ok(Buffer.byteLength(cut.bodyText, 'utf8') <= 256 * 1024);
    const whole = await executeApiRequest(
      { method: 'GET', url: `${srv.url}/big` },
      { limits: resolveApiLimits({ apiResponsePreviewKb: 512 }) },
    );
    assert.equal(whole.truncated, false);
    assert.equal(Buffer.byteLength(whole.bodyText, 'utf8'), 300 * 1024);

    await assert.rejects(
      () => executeApiRequest({ method: 'GET', url: `${srv.url}/slow` }, { limits: resolveApiLimits({ apiTimeoutSeconds: 1 }) }),
      /timed out after 1s/,
    );
  } finally {
    await srv.close();
  }
});
