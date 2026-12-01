import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TerminalManager } from '../src/terminal.mjs';

// Several Sidekick views of one project (one per conversation) restore or recover the same terminals.
// A slotKey makes those requests resolve to the same PTY; explicit user actions (no key) still add one.
test('slotKey makes concurrent forceNew opens share one session, per slot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidekick-slots-'));
  const tm = new TerminalManager();
  const open = (extra = {}) =>
    tm.openSession({ kind: 'local', cwd: dir, projectRoot: dir, projectRoots: [dir], forceNew: true, ...extra });
  try {
    // three views restore slot "a" at the same moment
    const [a1, a2, a3] = await Promise.all([
      open({ slotKey: 'restore:a' }),
      open({ slotKey: 'restore:a' }),
      open({ slotKey: 'restore:a' }),
    ]);
    assert.equal(a1.sessionId, a2.sessionId);
    assert.equal(a1.sessionId, a3.sessionId);
    assert.equal(tm.sessions.size, 1);
    assert.equal([a1, a2, a3].filter((r) => r.reused).length, 2, 'only the first request spawns');

    // a different slot is a different terminal (the split pane next to it)
    const [b1, b2] = await Promise.all([open({ slotKey: 'restore:b' }), open({ slotKey: 'restore:b' })]);
    assert.notEqual(b1.sessionId, a1.sessionId);
    assert.equal(b1.sessionId, b2.sessionId);
    assert.equal(tm.sessions.size, 2);

    // explicit "new terminal" actions carry no key and still create one each
    const n1 = await open();
    const n2 = await open();
    assert.notEqual(n1.sessionId, n2.sessionId);
    assert.equal(tm.sessions.size, 4);

    // once the slotted session is closed, the slot spawns a fresh one
    tm.closeSession(a1.sessionId);
    const a4 = await open({ slotKey: 'restore:a' });
    assert.notEqual(a4.sessionId, a1.sessionId);
    assert.equal(a4.reused, false);
  } finally {
    await tm.disposeAll();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
