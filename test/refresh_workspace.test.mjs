import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createRefreshGuard } from '../src/ui/refresh_guard.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('createRefreshGuard coalesces concurrent spam clicks into a single run', async () => {
  let runs = 0;
  let cleared = 0;
  const skipped = [];
  let release;
  const refresh = createRefreshGuard({
    cooldownMs: 600,
    timeoutMs: 2000,
    run: () =>
      new Promise((resolveRun) => {
        runs++;
        release = resolveRun;
      }),
    onSkipped: (reason) => skipped.push(reason),
  });

  const calls = Array.from({ length: 15 }, () =>
    refresh({ force: false, clearGitLog: () => cleared++ }),
  );
  assert.equal(runs, 1);
  assert.equal(cleared, 1);
  assert.equal(skipped.filter((r) => r === 'in-flight').length, 14);

  release();
  const results = await Promise.all(calls);
  assert.ok(results.every((r) => r === true));
});

test('createRefreshGuard throttles rapid manual clicks via cooldown while allowing force', async () => {
  let nowMs = 1000;
  let runs = 0;
  const skipped = [];
  const refresh = createRefreshGuard({
    cooldownMs: 600,
    timeoutMs: 2000,
    now: () => nowMs,
    run: async () => {
      runs++;
    },
    onSkipped: (reason) => skipped.push(reason),
  });

  assert.equal(await refresh({ force: false }), true);
  assert.equal(runs, 1);

  nowMs += 200;
  assert.equal(await refresh({ force: false }), false);
  assert.equal(runs, 1);
  assert.deepEqual(skipped, ['cooldown']);

  // Programmatic force refresh still runs during cooldown
  assert.equal(await refresh({ force: true }), true);
  assert.equal(runs, 2);

  // Manual refresh succeeds again after cooldown expires
  nowMs += 650;
  assert.equal(await refresh({ force: false }), true);
  assert.equal(runs, 3);
});

test('createRefreshGuard recovers cleanly from hangs and errors without blocking retries', async () => {
  let attempt = 0;
  const errors = [];
  const refresh = createRefreshGuard({
    cooldownMs: 600,
    timeoutMs: 40,
    run: async () => {
      attempt++;
      if (attempt === 1) {
        // Simulate a hung call that exceeds timeoutMs and later rejects
        await new Promise((_, reject) => setTimeout(() => reject(new Error('late error')), 80));
      }
      if (attempt === 2) {
        throw new Error('network failed');
      }
    },
    onError: (err) => errors.push(err.message),
  });

  // 1st attempt times out cleanly at 40ms
  assert.equal(await refresh({ force: false }), false);
  assert.match(errors[0], /timed out/i);

  // Immediate retry is not blocked by cooldown after error
  assert.equal(await refresh({ force: false }), false);
  assert.equal(errors[1], 'network failed');

  // 3rd attempt succeeds
  assert.equal(await refresh({ force: false }), true);
  assert.equal(attempt, 3);

  // Wait past the late rejection from attempt 1 to ensure no unhandledrejection escapes
  await new Promise((r) => setTimeout(r, 60));
});

test('built dist/app.html includes statusRefresh button and refresh guard bundle', () => {
  const html = readFileSync(join(ROOT, 'dist', 'app.html'), 'utf-8');
  assert.ok(html.includes('id="statusRefresh"'), 'dist/app.html contains #statusRefresh');
  assert.ok(html.includes('Workspace refresh timed out'), 'dist/app.html bundles refresh guard');
});
