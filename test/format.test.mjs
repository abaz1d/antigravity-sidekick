import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatContent } from '../src/format.mjs';

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'sk-format-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('JSON is formatted without any project tooling', async (t) => {
  const root = await project(t);
  const res = await formatContent({ root, file: join(root, 'a.json'), content: '{"a":1}' });
  assert.equal(res.formatted, '{\n  "a": 1\n}');
});

test('a web file without prettier in the project explains what is missing', async (t) => {
  const root = await project(t);
  const res = await formatContent({ root, file: join(root, 'a.js'), content: 'const a=1' });
  assert.equal(res.formatted, null);
  assert.match(res.reason, /prettier/i);
});

test("the project's own prettier is used when it is installed", async (t) => {
  const root = await project(t);
  const bin = join(root, 'node_modules', 'prettier', 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(root, 'node_modules', 'prettier', 'package.json'), '{"name":"prettier","bin":"./bin/prettier.cjs"}');
  const fake = "let s='';process.stdin.on('data',(c)=>(s+=c));process.stdin.on('end',()=>process.stdout.write(s.toUpperCase()));";
  await writeFile(join(bin, 'prettier.cjs'), fake);
  await writeFile(join(bin, 'prettier.js'), fake);
  await writeFile(join(root, 'node_modules', 'prettier', 'index.js'), '');
  const res = await formatContent({ root, file: join(root, 'a.js'), content: 'abc' });
  assert.equal(res.formatted, 'ABC');
});
