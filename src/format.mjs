// Format Document: runs a formatter the project or the machine already has. Nothing is bundled.
//   prettier : the workspace's own node_modules (JS/TS/Svelte/CSS/HTML/JSON/Markdown/YAML)
//   gofmt    : Go
//   dart     : Dart
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, extname, join } from 'node:path';

const MAX_CHARS = 2_000_000;
const TIMEOUT_MS = 15_000;
const PRETTIER_EXT = new Set(
  'js jsx mjs cjs ts tsx mts cts svelte vue css scss less html htm json jsonc json5 md markdown yaml yml graphql'.split(' '),
);

function run(cmd, args, { cwd, input } = {}) {
  // MCP servers often start with a short PATH: add the usual Go / Dart / Homebrew locations
  const extra = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/local/go/bin',
    join(homedir(), 'go', 'bin'),
    join(homedir(), 'development', 'flutter', 'bin'),
    join(homedir(), 'flutter', 'bin'),
  ];
  const env = { ...process.env, PATH: [process.env.PATH, ...extra].filter(Boolean).join(delimiter) };
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { cwd, env, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.code === 'ENOENT') return reject(Object.assign(new Error(`${cmd} not found`), { code: 'ENOENT' }));
      reject(new Error(String(stderr || err.message).trim().split('\n').slice(0, 6).join('\n')));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

function findPrettier(root, fileDir) {
  for (let dir = fileDir; ; dir = dirname(dir)) {
    const pkg = join(dir, 'node_modules', 'prettier', 'package.json');
    if (existsSync(pkg)) {
      const bin = JSON.parse(readFileSync(pkg, 'utf-8')).bin;
      const rel = typeof bin === 'string' ? bin : bin?.prettier;
      return rel ? join(dirname(pkg), rel) : null;
    }
    if (dir === root || dirname(dir) === dir) return null;
  }
}

/**
 * @param {{ root: string, file: string, content: string }} args `file` is already resolved inside `root`.
 * @returns {Promise<{ formatted: string|null, formatter: string|null, reason?: string }>}
 */
export async function formatContent({ root, file, content }) {
  const none = (reason) => ({ formatted: null, formatter: null, reason });
  if (typeof content !== 'string' || content.length > MAX_CHARS) return none('File is too large to format');
  const ext = extname(file).slice(1).toLowerCase();

  if (ext === 'go') {
    try {
      return { formatted: await run('gofmt', [], { cwd: root, input: content }), formatter: 'gofmt' };
    } catch (err) {
      if (err.code === 'ENOENT') return none('gofmt not found on PATH');
      throw err;
    }
  }

  if (ext === 'dart') {
    const tmp = mkdtempSync(join(tmpdir(), 'sk-fmt-'));
    try {
      const copy = join(tmp, 'input.dart');
      writeFileSync(copy, content);
      await run('dart', ['format', copy], { cwd: tmp });
      return { formatted: readFileSync(copy, 'utf-8'), formatter: 'dart format' };
    } catch (err) {
      if (err.code === 'ENOENT') return none('dart not found on PATH');
      throw err;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  if (PRETTIER_EXT.has(ext)) {
    const bin = findPrettier(root, dirname(file));
    if (bin) {
      const out = await run(process.execPath, [bin, '--stdin-filepath', file], { cwd: root, input: content });
      return { formatted: out, formatter: 'prettier' };
    }
    if (ext === 'json') {
      // Strict JSON only: JSON with comments would lose them
      try {
        const indent = /^(\t+| +)\S/m.exec(content)?.[1] || '  ';
        const eol = content.includes('\r\n') ? '\r\n' : '\n';
        const text = JSON.stringify(JSON.parse(content), null, indent).replace(/\n/g, eol);
        return { formatted: content.endsWith('\n') ? text + eol : text, formatter: 'json' };
      } catch {
        return none('Not valid JSON; install prettier in the project to format it');
      }
    }
    return none('Install prettier in this project to format this file');
  }

  return none(`No formatter for .${ext || 'this'} files`);
}
