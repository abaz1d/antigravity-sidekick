import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCommitHistory } from '../src/ui/git_ui.mjs';

// Antigravity renders Sidekick in a srcdoc iframe without allow-same-origin, where merely reading
// window.localStorage throws a SecurityError. Startup code must survive that.
test('loadCommitHistory survives a localStorage getter that throws (sandboxed iframe)', () => {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('SecurityError: The document is sandboxed and lacks the allow-same-origin flag.');
    },
  });
  try {
    assert.deepEqual(loadCommitHistory(), []);
  } finally {
    if (desc) Object.defineProperty(globalThis, 'localStorage', desc);
    else delete globalThis.localStorage;
  }
});

test('loadCommitHistory still reads an explicit storage', () => {
  const storage = { getItem: () => JSON.stringify(['fix: a', 42, 'feat: b']) };
  assert.deepEqual(loadCommitHistory(storage), ['fix: a', 'feat: b']);
});
