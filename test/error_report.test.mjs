import assert from 'node:assert/strict';
import test from 'node:test';
import { buildIssueUrl, redact } from '../src/ui/error_report.mjs';

test('redact removes paths, names, hosts, addresses, secrets and quoted source lines', () => {
  const dirty = [
    'Active tab: diff api/controllers/kegiatan/KegiatanController.go',
    'fatal: could not read /Users/someone/work/acme-portal/.env',
    'ssh deploy@db-prod failed (10.20.30.40:22) remote https://oauth2:abc123@gitlab.example.online/group/acme-portal.git',
    'DB_PASSWORD=hunter2 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload',
    '1:52 PM  Syntax highlighting took 5.0s on a go line (63 chars): SecretField string',
    'open acme-portal on intranet.kantor.go.id',
  ].join('\n');
  const clean = redact(dirty, ['acme-portal']);
  for (const leak of ['KegiatanController', 'kegiatan/', 'someone', 'acme-portal', 'deploy@', '10.20.30.40', 'gitlab.example', 'abc123', 'hunter2', 'eyJhbGci', 'SecretField', 'kantor']) {
    assert.ok(!clean.includes(leak), `leaked ${leak}:\n${clean}`);
  }
  assert.match(clean, /Active tab: diff <file>\.go/);
});

test('redact keeps what makes a report useful', () => {
  const text = "TypeError: Cannot read properties of undefined (reading 'foo')\n    at renderViewer (about:srcdoc:120:14)\n  sidekick_git_info (21s)";
  assert.equal(redact(text, ['Sidekick']), text);
});

test('buildIssueUrl points at a new issue and stays within the URL limit', () => {
  const url = buildIssueUrl({ title: 'Crash', reason: 'boom', details: 'at x ()\n'.repeat(5000), version: '0.4.0' });
  assert.ok(url.startsWith('https://github.com/abaz1d/antigravity-sidekick/issues/new?'));
  assert.ok(url.length <= 7000);
  const body = new URL(url).searchParams.get('body');
  assert.match(body, /Sidekick 0\.4\.0/);
  assert.match(body, /truncated/);
});
