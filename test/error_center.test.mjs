import assert from 'node:assert/strict';
import test from 'node:test';
import { createServerWatch, describeCalls, isConnectionError, isIgnorableError } from '../src/ui/error_center.mjs';

function watch(answers, extra = {}) {
  const log = [];
  const w = createServerWatch({
    ping: async () => {
      if (!answers.shift()) throw new Error('Timed out after 8s');
    },
    onDown: (why) => log.push(`down:${why}`),
    onUp: () => log.push('up'),
    wait: async () => {},
    maxPolls: 3,
    ...extra,
  });
  return { w, log };
}

test('a slow call alone does not raise the dialog while the server still answers', async () => {
  const { w, log } = watch([true]);
  assert.equal(await w.suspect('slow push'), false);
  const flaky = watch([false, true]);
  assert.equal(await flaky.w.suspect('one lost probe'), false);
  assert.deepEqual([...log, ...flaky.log], []);
});

test('two failed probes report the server down once, and recovery is announced', async () => {
  const { w, log } = watch([false, false, false, true]);
  assert.equal(await w.suspect('read failed'), true);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(log, ['down:read failed', 'up']);
  assert.equal(w.isDown(), false);
});

test('nothing is probed while paused (reload in progress, hidden panel)', async () => {
  const { w, log } = watch([false, false], { isPaused: () => true });
  assert.equal(await w.suspect('x'), false);
  assert.deepEqual(log, []);
});

test('error classification keeps editor noise quiet and recognises connection failures', () => {
  const canceled = new Error('Canceled');
  canceled.name = 'Canceled';
  for (const e of [canceled, 'ResizeObserver loop limit exceeded', null, new Error('Sidekick server restarted')]) assert.equal(isIgnorableError(e), true);
  assert.equal(isIgnorableError(new TypeError("Cannot read properties of undefined (reading 'x')")), false);
  assert.equal(isConnectionError(new Error('MCP error -32001: Request timed out')), true);
  assert.equal(isConnectionError(new Error('fatal: not a git repository')), false);
  assert.match(describeCalls([{ name: 'sidekick_git_info', startedAt: 0 }], 2, 21000), /sidekick_git_info \(21s\)/);
});
