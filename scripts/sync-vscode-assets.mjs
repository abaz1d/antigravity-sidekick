// Copies the editor assets Antigravity IDE (a VS Code fork) ships — TextMate grammars, language
// configurations and the Default Dark/Light Modern themes — into vendor/vscode/assets.json.gz, so the
// Monaco editor in Sidekick tokenizes and colors code exactly like the IDE. It also copies VS Code's
// terminal shell integration scripts into vendor/vscode/shell-integration/.
//
//   node scripts/sync-vscode-assets.mjs ["/Applications/Antigravity IDE.app"] [~/.antigravity-ide/extensions]
//
// Grammars from installed extensions (Svelte, Vue, Dart, Go …) in the second folder override the
// built-in ones, as they do in the IDE.
//
// The build only reads the vendored file; the IDE does not need to be installed to build Sidekick.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const appArg = process.argv[2] || '/Applications/Antigravity IDE.app';
const appDir = [join(appArg, 'Contents/Resources/app'), appArg].find((p) => existsSync(join(p, 'extensions')));
if (!appDir) {
  console.error(`No VS Code-style app found at ${appArg}`);
  process.exit(1);
}
const extDir = join(appDir, 'extensions');
const userExtDir = process.argv[3] || join(process.env.HOME || '', '.antigravity-ide/extensions');

/** Built-in extensions first, then the newest installed version of each user extension. */
function extensionDirs() {
  const dirs = readdirSync(extDir).sort().map((e) => join(extDir, e));
  if (!existsSync(userExtDir)) return dirs;
  const newest = new Map();
  const ver = (s) => (s.match(/-(\d+(?:\.\d+)*)(?:-[a-z0-9]+)?$/i)?.[1] || '0').split('.').map(Number);
  const cmp = (a, b) => {
    const x = ver(a);
    const y = ver(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
    return 0;
  };
  for (const e of readdirSync(userExtDir)) {
    const id = e.replace(/-\d+(?:\.\d+)*(?:-[a-z0-9]+)?$/i, '');
    if (id === e) continue;
    if (!newest.has(id) || cmp(e, newest.get(id)) > 0) newest.set(id, e);
  }
  return [...dirs, ...[...newest.values()].sort().map((e) => join(userExtDir, e))];
}

/** JSON with comments and trailing commas (language-configuration.json, themes). */
export function parseJsonc(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (ch === '\\') out += text[++i] ?? '';
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

const readJsonc = (p) => parseJsonc(readFileSync(p, 'utf-8'));

function resolveTheme(file) {
  const theme = readJsonc(file);
  let colors = {};
  let tokenColors = [];
  let semanticTokenColors = {};
  if (theme.include) {
    const base = resolveTheme(join(dirname(file), theme.include));
    colors = base.colors;
    tokenColors = base.tokenColors;
    semanticTokenColors = base.semanticTokenColors;
  }
  const own = typeof theme.tokenColors === 'string' ? readJsonc(join(dirname(file), theme.tokenColors)) : theme.tokenColors || [];
  return {
    name: theme.name,
    type: theme.type || (/light/i.test(file) ? 'light' : 'dark'),
    colors: { ...colors, ...(theme.colors || {}) },
    tokenColors: [...tokenColors, ...(Array.isArray(own) ? own : own.settings || [])],
    semanticTokenColors: { ...semanticTokenColors, ...(theme.semanticTokenColors || {}) },
  };
}

const languages = new Map();
const grammars = {};
const scopes = [];

for (const extPath of extensionDirs()) {
  const pkgPath = join(extPath, 'package.json');
  if (!existsSync(pkgPath)) continue;
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
  } catch {
    continue;
  }
  const c = pkg.contributes || {};
  for (const l of c.languages || []) {
    if (!l.id) continue;
    const cur = languages.get(l.id) || { id: l.id, aliases: [], extensions: [], filenames: [], filenamePatterns: [], mimetypes: [] };
    for (const k of ['aliases', 'extensions', 'filenames', 'filenamePatterns', 'mimetypes']) {
      for (const v of l[k] || []) if (typeof v === 'string' && !v.startsWith('%') && !cur[k].includes(v)) cur[k].push(v);
    }
    if (l.firstLine && !cur.firstLine) cur.firstLine = l.firstLine;
    if (l.configuration && (!cur.configuration || extPath.startsWith(userExtDir))) {
      try {
        cur.configuration = readJsonc(join(extPath, l.configuration));
      } catch (err) {
        console.warn(`skip config ${extPath}/${l.configuration}: ${err.message}`);
      }
    }
    languages.set(l.id, cur);
  }
  for (const g of c.grammars || []) {
    if (!g.scopeName || !g.path || !/\.json$/i.test(g.path)) continue;
    const file = join(extPath, g.path);
    if (!existsSync(file)) continue;
    grammars[g.scopeName] = JSON.stringify(JSON.parse(readFileSync(file, 'utf-8')));
    const prev = scopes.findIndex(
      (s) => s.scopeName === g.scopeName && s.language === (g.language || undefined),
    );
    if (prev >= 0) scopes.splice(prev, 1);
    scopes.push({
      scopeName: g.scopeName,
      language: g.language || undefined,
      embeddedLanguages: g.embeddedLanguages || undefined,
      tokenTypes: g.tokenTypes || undefined,
      injectTo: g.injectTo || undefined,
      balancedBracketScopes: g.balancedBracketScopes || undefined,
      unbalancedBracketScopes: g.unbalancedBracketScopes || undefined,
    });
  }
}

const themeDir = join(extDir, 'theme-defaults/themes');
const assets = {
  extensions: extensionDirs().filter((d) => d.startsWith(userExtDir)).map((d) => d.split('/').pop()),
  source: { product: JSON.parse(readFileSync(join(appDir, 'product.json'), 'utf-8')).nameLong, version: JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf-8')).version },
  themes: { dark: resolveTheme(join(themeDir, 'dark_modern.json')), light: resolveTheme(join(themeDir, 'light_modern.json')) },
  languages: [...languages.values()].filter((l) => l.extensions.length || l.filenames.length || l.filenamePatterns.length || scopes.some((s) => s.language === l.id)),
  scopes,
  grammars,
};

const outDir = join(root, 'vendor/vscode');
mkdirSync(outDir, { recursive: true });
const json = JSON.stringify(assets);
writeFileSync(join(outDir, 'assets.json.gz'), gzipSync(json, { level: 9 }));
console.log(
  `vendor/vscode/assets.json.gz: ${assets.languages.length} languages, ${Object.keys(grammars).length} grammars, ` +
    `${(json.length / 1024).toFixed(0)} KB raw from ${assets.source.product} ${assets.source.version}`,
);

// VS Code's shell integration scripts (prompt / command / exit code markers for the terminal)
const siSrc = join(appDir, 'out/vs/workbench/contrib/terminal/common/scripts');
const siOut = join(outDir, 'shell-integration');
const siFiles = ['shellIntegration-rc.zsh', 'shellIntegration-env.zsh', 'shellIntegration-profile.zsh', 'shellIntegration-login.zsh', 'shellIntegration-bash.sh'];
if (siFiles.every((f) => existsSync(join(siSrc, f)))) {
  mkdirSync(siOut, { recursive: true });
  for (const f of siFiles) copyFileSync(join(siSrc, f), join(siOut, f));
  console.log(`vendor/vscode/shell-integration: ${siFiles.length} scripts`);
}
