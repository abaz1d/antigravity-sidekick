import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  executeApiRequest,
  getWorkspaceEnvironment,
  listWorkspaceCollections,
  saveWorkspaceEnvironment,
} from '../src/api_client.mjs';
import { GlobalEnvStore, mergeBruEnv, mergeOpenCollectionEnv } from '../src/env_store.mjs';
import { parseOpenCollectionEnv } from '../src/opencollection.mjs';

const YML = `name: local
color: "#22c55e"
variables:
  - name: BASE_URL
    value: http://app.test/api
    description: Main gateway
  - name: OLD
    value: gone
  - name: PAUSED
    value: keep-me
    disabled: true
  # signing server
  - name: SIGN_PASS
    value: abc
    description: ""
    secret: true
`;

test('saving a .yml env keeps descriptions, disabled variables, color and comments', () => {
  const vars = { BASE_URL: 'http://other.test/api', SIGN_PASS: 'abc', NEW: 'x: y' };
  const out = mergeOpenCollectionEnv(YML, { name: 'local', vars, secretKeys: ['SIGN_PASS'] });
  for (const kept of ['color: "#22c55e"', 'description: Main gateway', 'name: PAUSED', 'disabled: true', '# signing server']) {
    assert.ok(out.includes(kept), kept);
  }
  assert.ok(!out.includes('name: OLD'));
  const parsed = parseOpenCollectionEnv(out);
  assert.deepEqual(parsed.vars, vars);
  assert.deepEqual(parsed.secretKeys, ['SIGN_PASS']);
});

test('saving a .yml env without changes leaves the file byte for byte', () => {
  const { vars, secretKeys } = parseOpenCollectionEnv(YML);
  assert.equal(mergeOpenCollectionEnv(YML, { name: 'local', vars, secretKeys }), YML);
});

test('saving a .bru env keeps disabled variables and secrets the editor never saw', () => {
  const bru = `vars {\n  BASE_URL: http://app.test\n  ~PAUSED: keep\n}\n\nvars:secret [\n  HIDDEN,\n  OTHER\n]\n`;
  const out = mergeBruEnv(bru, { vars: { BASE_URL: 'http://b.test', ADDED: '1' }, secretKeys: [] }, ['BASE_URL']);
  assert.match(out, /BASE_URL: http:\/\/b\.test/);
  assert.match(out, /~PAUSED: keep/);
  assert.match(out, /ADDED: 1/);
  assert.match(out, /HIDDEN,\n\s+OTHER/);
});

test('saveWorkspaceEnvironment edits the file in place', () => {
  const ws = mkdtempSync(join(tmpdir(), 'sk-env-'));
  try {
    mkdirSync(join(ws, 'environments'), { recursive: true });
    writeFileSync(join(ws, 'opencollection.yml'), 'opencollection: 1.0.0\ninfo:\n  name: T\n');
    writeFileSync(join(ws, 'environments', 'local.yml'), YML);
    const id = 'bru:environments/local.yml';
    const env = getWorkspaceEnvironment(ws, id);
    saveWorkspaceEnvironment(ws, { id, name: env.name, vars: { ...env.vars, BASE_URL: 'http://z.test' }, secretKeys: env.secretKeys });
    const text = readFileSync(join(ws, 'environments', 'local.yml'), 'utf-8');
    assert.equal(text, YML.replace('http://app.test/api', '"http://z.test"'));
    assert.ok(listWorkspaceCollections(ws).environments.length === 1);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('global env is overridden by the project env and its secrets stay out of agent requests', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'sk-glob-'));
  const data = mkdtempSync(join(tmpdir(), 'sk-data-'));
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: new Headers(init.headers).get('x-token') });
    return new Response('ok');
  };
  try {
    const store = new GlobalEnvStore(data);
    store.save({ vars: { HOST: 'http://global.test', PATH_A: 'a', TOKEN: 's3cret' }, secretKeys: ['TOKEN'] });
    assert.equal(store.preview().preview.find((v) => v.key === 'TOKEN').value, '••••');
    writeFileSync(join(ws, '.env'), 'HOST=http://project.test\n');
    const req = { method: 'GET', url: '{{HOST}}/{{PATH_A}}', headers: [{ key: 'x-token', value: '{{TOKEN}}', enabled: true }] };
    await executeApiRequest(req, { workspace: ws, globalEnv: store.get() });
    assert.deepEqual(seen[0], { url: 'http://project.test/a', auth: 's3cret' });
    await assert.rejects(
      executeApiRequest(req, { workspace: ws, globalEnv: store.get(), restrictSecretsToKnownHosts: true }),
      /global secret/,
    );
    assert.equal(seen.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    rmSync(ws, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});
