import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { aggregate, aiUsageSnapshot, dayKey, parseUsageLine, readNumber, resetAiUsageForTests, waitForAiScan } from '../src/ai_usage.mjs';

const step = (i, input, cache, output, at = '2026-11-28T11:57:00Z', extra = '') =>
  `{"step_index":${i},"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"${at}","input_tokens":${input},"cache_read_tokens":${cache},"output_tokens":${output},"thinking":"x","tool_calls":[{"name":"view_file","args":{"AbsolutePath":"/p/a.js"${extra}}}]}`;

test('readNumber / parseUsageLine read tokens without parsing and ignore escaped look-alikes', () => {
  assert.equal(readNumber('{"input_tokens":246615,"x":1}', 'input_tokens'), 246615);
  assert.equal(readNumber('{"input_tokens": 12}', 'input_tokens'), 12);
  assert.equal(readNumber('{"content":"\\"input_tokens\\":999"}', 'input_tokens'), null);
  const u = parseUsageLine(step(7, 3186, 245156, 803));
  assert.deepEqual({ i: u.input, c: u.cache, o: u.output, s: u.step }, { i: 3186, c: 245156, o: 803, s: 7 });
  assert.equal(u.day, dayKey(Date.parse('2026-11-28T11:57:00Z')));
  assert.equal(parseUsageLine('{"step_index":1,"type":"USER_INPUT","content":"hello there, no tokens here"}'), null);
});

test('aggregate splits by range, scope and project', () => {
  const now = new Date(2026, 10, 28, 12, 0, 0);
  const d = (offset) => dayKey(new Date(2026, 10, 28 - offset).getTime());
  const convs = {
    a: { days: { [d(0)]: [100, 1000, 50, 2], [d(3)]: [10, 0, 5, 1], [d(40)]: [1, 1, 1, 1] } },
    b: { days: { [d(1)]: [200, 0, 100, 4] } },
    c: { days: { [d(0)]: [7, 7, 7, 1] } },
  };
  const index = new Map([
    ['a', { title: 'Alpha work', roots: ['/work/alpha'] }],
    ['b', { title: 'Beta', roots: ['/work/beta'] }],
  ]);
  const proj = aggregate(convs, index, { root: '/work/alpha', now });
  assert.deepEqual(proj.scoped.today, { input: 100, cache: 1000, output: 50, steps: 2, conversations: 1 });
  assert.equal(proj.scoped.week.steps, 3);
  assert.equal(proj.scoped.all.steps, 4);
  assert.equal(proj.scoped.month.steps, 3);
  assert.equal(proj.global.today.conversations, 2); // a + c
  assert.equal(proj.global.week.input, 100 + 10 + 200 + 7);
  assert.equal(proj.top[0].title, 'Alpha work');
  assert.equal(proj.daily.length, 14);
  assert.equal(proj.daily.at(-1).tokens, 150);
  const all = aggregate(convs, index, { now });
  assert.equal(all.scoped.today.conversations, 2);
  assert.equal(all.scoped.all.steps, 4 + 4 + 1);
});

test('snapshot scans transcripts incrementally, dedupes repeated steps, keeps history', async () => {
  resetAiUsageForTests();
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sk-ai-')));
  const alpha = join(base, 'work', 'alpha');
  const beta = join(base, 'work', 'beta');
  mkdirSync(alpha, { recursive: true });
  mkdirSync(beta, { recursive: true });
  const brain = join(base, 'brain');
  const dataDir = join(base, 'data');
  const log = (id) => join(brain, id, '.system_generated', 'logs');
  mkdirSync(log('conv-a'), { recursive: true });
  mkdirSync(log('conv-b'), { recursive: true });
  const today = new Date().toISOString();
  writeFileSync(
    join(log('conv-a'), 'transcript.jsonl'),
    [step(0, 1000, 0, 100, today), step(1, 10, 990, 50, today), step(1, 10, 990, 50, today), '{"step_index":2,"type":"USER_INPUT","content":"hi there friend how are you"}'].join('\n') + '\n',
  );
  writeFileSync(join(log('conv-b'), 'transcript.jsonl'), step(0, 5, 5, 5, today) + '\n');

  // project index: conv-a belongs to /work/alpha
  const db = new DatabaseSync(join(base, 'summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id text, title text, project_id text, workspace_uris text, last_modified_time text)');
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run('conv-a', 'Alpha chat', '', JSON.stringify([`file://${alpha}`]), 'now');
  db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?)').run('conv-b', 'Other', '', JSON.stringify([`file://${beta}`]), 'now');
  db.close();
  const indexOptions = { summaryDbPath: join(base, 'summaries.db'), projectsDir: join(base, 'projects') };

  await aiUsageSnapshot({ dataDir, brainDir: brain, indexOptions });
  await waitForAiScan();
  const global = await aiUsageSnapshot({ dataDir, brainDir: brain, indexOptions });
  assert.equal(global.ready, true);
  assert.equal(global.ranges.all.steps, 3); // conv-a: step 0 and 1 (duplicate skipped) + conv-b
  assert.equal(global.ranges.all.input, 1000 + 10 + 5);
  assert.equal(global.stats.skipped, 1);

  const proj = await aiUsageSnapshot({ dataDir, brainDir: brain, root: alpha, indexOptions });
  assert.equal(proj.scope.kind, 'project');
  assert.equal(proj.scope.name, 'alpha');
  assert.equal(proj.ranges.today.steps, 2);
  assert.equal(proj.global.today.steps, 3);
  assert.equal(proj.top[0].title, 'Alpha chat');

  // append: only the new line is read; a half-written line is left for next time
  appendFileSync(join(log('conv-a'), 'transcript.jsonl'), step(3, 1, 1, 1, today) + '\n' + step(4, 2, 2, 2, today).slice(0, 60));
  resetAiUsageForTests();
  await aiUsageSnapshot({ dataDir, brainDir: brain, indexOptions }); // reloads cache from disk
  await waitForAiScan();
  const again = await aiUsageSnapshot({ dataDir, brainDir: brain, root: alpha, indexOptions });
  assert.equal(again.ranges.all.steps, 3);
  assert.equal(again.ranges.all.input, 1000 + 10 + 1);
});
