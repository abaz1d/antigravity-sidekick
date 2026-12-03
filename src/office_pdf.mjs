// Converts Microsoft Office files (docx/xlsx/pptx/…) to PDF with a local LibreOffice (headless) so the in-app
// PDF viewer can show them. Fully local: nothing is uploaded anywhere. Results are cached by path+mtime+size.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const OFFICE_CONVERTIBLE_EXTS = new Set([
  '.doc', '.docx', '.docm', '.dot', '.dotx',
  '.xls', '.xlsx', '.xlsm', '.xlsb', '.xlt', '.xltx',
  '.ppt', '.pptx', '.pptm', '.pps', '.ppsx', '.pot', '.potx',
]);

const CONVERT_TIMEOUT_MS = 120_000;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_JOB_MS = 60 * 60 * 1000;

export class OfficeConvertError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OfficeConvertError';
    this.code = code;
  }
}

export function isOfficeConvertible(pathStr) {
  return OFFICE_CONVERTIBLE_EXTS.has(extname(String(pathStr || '')).toLowerCase());
}

/** Locates LibreOffice's soffice binary (SIDEKICK_SOFFICE overrides). Returns null when it isn't installed. */
export function findSoffice({
  env = process.env,
  plat = process.platform,
  exists = existsSync,
  home = homedir(),
} = {}) {
  if (env.SIDEKICK_SOFFICE) return exists(env.SIDEKICK_SOFFICE) ? env.SIDEKICK_SOFFICE : null;
  const candidates =
    plat === 'darwin'
      ? [
          '/Applications/LibreOffice.app/Contents/MacOS/soffice',
          join(home, 'Applications/LibreOffice.app/Contents/MacOS/soffice'),
          '/opt/homebrew/bin/soffice',
          '/usr/local/bin/soffice',
        ]
      : plat === 'win32'
        ? [
            'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
            'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
          ]
        : ['/usr/bin/soffice', '/usr/bin/libreoffice', '/usr/local/bin/soffice', '/usr/local/bin/libreoffice', '/snap/bin/libreoffice'];
  return candidates.find((p) => exists(p)) || null;
}

function pruneCache(cacheDir) {
  const now = Date.now();
  let names = [];
  try {
    names = readdirSync(cacheDir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(cacheDir, name);
    try {
      const age = now - statSync(p).mtimeMs;
      if ((name.endsWith('.pdf') && age > CACHE_TTL_MS) || (name.startsWith('job-') && age > STALE_JOB_MS)) {
        rmSync(p, { recursive: true, force: true });
      }
    } catch {
      // raced with another cleanup; ignore
    }
  }
}

const inflight = new Map();

/**
 * Converts one Office file to PDF and resolves to the cached PDF path.
 * Rejects with OfficeConvertError: NO_SOFFICE (LibreOffice missing) | CONVERT_FAILED | TIMEOUT.
 */
export function convertOfficeToPdf(
  srcPath,
  { cacheDir = join(tmpdir(), 'sidekick-office-pdf'), soffice = findSoffice(), timeoutMs = CONVERT_TIMEOUT_MS } = {},
) {
  const st = statSync(srcPath);
  const key = createHash('sha1').update(`${srcPath}\0${st.mtimeMs}\0${st.size}`).digest('hex').slice(0, 24);
  const out = join(cacheDir, `${key}.pdf`);
  if (existsSync(out)) return Promise.resolve(out);
  if (!soffice) {
    return Promise.reject(
      new OfficeConvertError(
        'NO_SOFFICE',
        'LibreOffice not found. Install it (brew install --cask libreoffice) or set SIDEKICK_SOFFICE to its soffice binary.',
      ),
    );
  }
  if (inflight.has(out)) return inflight.get(out);

  const job = (async () => {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    pruneCache(cacheDir);
    const jobDir = join(cacheDir, `job-${randomUUID().slice(0, 8)}`);
    const profileDir = join(jobDir, 'profile');
    mkdirSync(profileDir, { recursive: true });
    try {
      await new Promise((resolve, reject) => {
        // Isolated profile so a running LibreOffice of the user's never clashes with the conversion
        const child = spawn(
          soffice,
          [
            '--headless',
            '--norestore',
            '--nofirststartwizard',
            `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
            '--convert-to',
            'pdf',
            '--outdir',
            jobDir,
            srcPath,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let stderr = '';
        child.stderr.on('data', (d) => {
          if (stderr.length < 2000) stderr += d;
        });
        child.stdout.on('data', () => {});
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new OfficeConvertError('TIMEOUT', `Conversion took longer than ${Math.round(timeoutMs / 1000)}s.`));
        }, timeoutMs);
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(new OfficeConvertError('CONVERT_FAILED', `Could not start LibreOffice: ${err.message}`));
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new OfficeConvertError('CONVERT_FAILED', `LibreOffice exited with code ${code}. ${stderr.trim()}`.trim()));
        });
      });
      const base = basename(srcPath, extname(srcPath));
      const produced = join(jobDir, `${base}.pdf`);
      if (!existsSync(produced)) throw new OfficeConvertError('CONVERT_FAILED', 'LibreOffice produced no PDF.');
      renameSync(produced, out);
      return out;
    } finally {
      rmSync(jobDir, { recursive: true, force: true });
    }
  })();
  inflight.set(out, job);
  const clear = () => inflight.delete(out);
  job.then(clear, clear);
  return job;
}
