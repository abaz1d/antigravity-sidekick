import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import esbuild from 'esbuild';
import { generateEmptyWavesHtml } from '../src/ui/empty_waves.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const distDir = join(root, 'dist');
mkdirSync(distDir, { recursive: true });

// zod's classic and core entries re-export every locale (`z.locales`, ~260 KB minified) although only
// English is ever used (schemas.js imports locales/en.js directly). Swap the locale barrel for an English-only one.
const zodEnglishOnly = {
  name: 'zod-english-only',
  setup(build) {
    build.onResolve({ filter: /locales[\\/]index\.js$/ }, (args) => {
      if (!/[\\/]zod[\\/]v4[\\/](?:classic|core)[\\/]/.test(args.importer)) return undefined;
      return { path: resolve(dirname(args.importer), '..', 'locales', 'en.js'), namespace: 'zod-locales' };
    });
    // Re-imports en.js through normal (file) resolution, so the English locale itself is bundled as usual
    build.onLoad({ filter: /.*/, namespace: 'zod-locales' }, (args) => ({
      contents: `export { default as en } from ${JSON.stringify(args.path)};`,
      loader: 'js',
      resolveDir: dirname(args.path),
    }));
  },
};

const jsBuild = await esbuild.build({
  entryPoints: [join(root, 'src/ui/app.mjs')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['es2022'],
  write: false,
  plugins: [zodEnglishOnly],
});

const bundledJs = jsBuild.outputFiles[0].text;
const xtermCss = readFileSync(join(root, 'node_modules/@xterm/xterm/css/xterm.css'), 'utf-8');
const cssParts = ['src/ui/icon_fonts.css', 'src/ui/file_icons.css', 'src/ui/styles.css', 'src/ui/vscode_parity.css', 'src/ui/explorer.css', 'src/ui/search.css', 'src/ui/git.css', 'src/ui/editor.css', 'src/ui/terminal.css'].map((f) =>
  readFileSync(join(root, f), 'utf-8'),
);
const css = [xtermCss, ...cssParts].join('\n');
const template = readFileSync(join(root, 'src/ui/template.html'), 'utf-8');

// Avoid accidentally closing <script> or <style> tags if literal strings ever appear in bundle
const safeJs = bundledJs.replace(/<\/script/gi, '<\\/script');
const safeCss = css.replace(/<\/style/gi, '<\\/style');

const wavesHtml = generateEmptyWavesHtml();

const html = template
  .replace('/*__INLINE_CSS__*/', () => safeCss)
  .replace('<!--__EMPTY_WAVES__-->', () => wavesHtml)
  .replace('/*__INLINE_JS__*/', () => safeJs);

// ---- Code editor payload (Monaco + the IDE's grammars/themes), unpacked on first file open ----
// Monaco's editor.main minus the language services (TS/CSS/JSON/HTML workers) and LSP client: the
// IDE's TextMate grammars do the coloring, exactly as in VS Code.
async function buildEditorPayload() {
  const monacoDir = join(root, 'node_modules/monaco-editor/esm/vs');
  const assetsPath = join(root, 'vendor/vscode/assets.json.gz');
  const assets = existsSync(assetsPath) ? gunzipSync(readFileSync(assetsPath)).toString('utf-8') : '{"themes":null}';
  let parsedAssets = null;
  try {
    parsedAssets = JSON.parse(assets);
  } catch {}
  const tmLangs = new Set(['coffee', 'pug', 'shell', 'apex']);
  for (const s of parsedAssets?.scopes || []) {
    if (s.language && parsedAssets?.grammars?.[s.scopeName]) tmLangs.add(s.language);
  }
  const defsDir = join(monacoDir, 'languages/definitions');
  const extraLangImports = existsSync(defsDir)
    ? readdirSync(defsDir)
        .filter((d) => !tmLangs.has(d) && existsSync(join(defsDir, d, 'register.js')))
        .sort()
        .map((d) => `import 'monaco-esm/languages/definitions/${d}/register.js';`)
    : [];

  const mainSrc = readFileSync(join(monacoDir, 'editor/editor.main.js'), 'utf-8');
  const skip = /monaco-lsp-client|languages\/features\/|languages\/definitions\/|gpu\/browser|^export /;
  const imports = mainSrc
    .split('\n')
    .filter((l) => /^import /.test(l) && !skip.test(l))
    .map((l) => l.replace(/'\.\.\//, "'monaco-esm/").replace(/'\.\//, "'monaco-esm/editor/"));
  const entry = [
    ...imports,
    "import * as api from 'monaco-esm/editor/editor.api.js';",
    ...extraLangImports,
    `import { boot } from ${JSON.stringify(join(root, 'src/ui/monaco/runtime.mjs'))};`,
    'globalThis.__skMonacoBoot = (assets) => boot(api, assets);',
  ].join('\n');
  const res = await esbuild.build({
    stdin: { contents: entry, resolveDir: root, sourcefile: 'monaco-entry.js', loader: 'js' },
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2022'],
    write: false,
    outdir: join(distDir, '.monaco'),
    alias: { 'monaco-esm': monacoDir },
    loader: { '.ttf': 'dataurl' },
    logLevel: 'error',
    legalComments: 'none',
  });
  const js = res.outputFiles.find((f) => f.path.endsWith('.js')).text;
  let editorCss = res.outputFiles.find((f) => f.path.endsWith('.css'))?.text || '';
  // Monaco's full codicon font gets its own family name so Sidekick's subset font keeps its glyph sizes
  editorCss = editorCss
    .replace(/font-family:\s*"?codicon"?\s*;/g, 'font-family:"sk-monaco-codicon";')
    .replace(/\.codicon\[class\*=(['"]?)codicon-\1\]/g, ".sk-monaco-host .codicon[class*='codicon-']")
    .replace(/(16px\/1\s+)codicon\b/g, '$1"sk-monaco-codicon"');
  const code = `(()=>{const s=document.createElement('style');s.id='skMonacoCss';s.textContent=${JSON.stringify(editorCss)};document.head.appendChild(s)})();\n${js}`;
  const payload = `${code}\n/*__SK_ASSETS__*/\n${assets}`;
  return { b64: gzipSync(payload, { level: 9 }).toString('base64'), rawKb: payload.length / 1024 };
}

// ---- PDF viewer payload (pdf.js parser + in-process worker), unpacked on first PDF open ----
// No Web Worker: pdf.js falls back to a "fake worker" when globalThis.pdfjsWorker is present, which keeps
// the viewer independent of the host's worker/blob CSP. Legacy build for the widest WebView support.
async function buildPdfPayload() {
  const entry = [
    "import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.min.mjs';",
    "import { WorkerMessageHandler } from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';",
    'globalThis.pdfjsWorker = { WorkerMessageHandler };',
    'globalThis.__skPdfjs = pdfjs;',
  ].join('\n');
  const res = await esbuild.build({
    stdin: { contents: entry, resolveDir: root, sourcefile: 'pdf-entry.js', loader: 'js' },
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2022'],
    write: false,
    logLevel: 'error',
    legalComments: 'none',
  });
  const js = res.outputFiles[0].text;
  return { b64: gzipSync(js, { level: 9 }).toString('base64'), rawKb: js.length / 1024 };
}

async function buildBrowserPayload(entry, sourcefile) {
  const res = await esbuild.build({
    stdin: { contents: entry, resolveDir: root, sourcefile, loader: 'js' },
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    write: false,
    logLevel: 'error',
    legalComments: 'none',
  });
  const js = res.outputFiles[0].text;
  return { b64: gzipSync(js, { level: 9 }).toString('base64'), rawKb: js.length / 1024 };
}

const editorPayload = await buildEditorPayload();
const pdfPayload = await buildPdfPayload();
const docxPayload = await buildBrowserPayload(
  ["import * as docx from 'docx-preview';", 'globalThis.__skDocx = docx;'].join('\n'),
  'docx-entry.js',
);
const xlsxPayload = await buildBrowserPayload(
  ["import JSZip from 'jszip';", 'globalThis.__skJszip = JSZip;'].join('\n'),
  'xlsx-entry.js',
);
const htmlWithEditor = html.replace(
  '<!--__MONACO_PAYLOAD__-->',
  () =>
    `<script type="text/plain" id="skMonacoPayload">${editorPayload.b64}</script>\n<script type="text/plain" id="skPdfPayload">${pdfPayload.b64}</script>\n<script type="text/plain" id="skDocxPayload">${docxPayload.b64}</script>\n<script type="text/plain" id="skXlsxPayload">${xlsxPayload.b64}</script>`,
);

const outFile = join(distDir, 'app.html');
writeFileSync(outFile, htmlWithEditor, 'utf-8');
const kb = (Buffer.byteLength(htmlWithEditor, 'utf-8') / 1024).toFixed(1);
console.log(`Built ${outFile} (${kb} KB; editor payload ${(editorPayload.b64.length / 1024).toFixed(0)} KB packed, ${editorPayload.rawKb.toFixed(0)} KB unpacked on first file open; PDF payload ${(pdfPayload.b64.length / 1024).toFixed(0)} KB packed, ${pdfPayload.rawKb.toFixed(0)} KB unpacked on first PDF open; Word payload ${(docxPayload.b64.length / 1024).toFixed(0)} KB packed, ${docxPayload.rawKb.toFixed(0)} KB unpacked on first .docx open; Excel payload ${(xlsxPayload.b64.length / 1024).toFixed(0)} KB packed, ${xlsxPayload.rawKb.toFixed(0)} KB unpacked on first .xlsx open)`);
