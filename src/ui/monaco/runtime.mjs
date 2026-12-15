// Lazy half of the code editor: Monaco (the editor inside VS Code / Antigravity IDE) plus the IDE's
// own TextMate grammars, language configurations and Default Dark/Light Modern themes.
// scripts/build.mjs bundles this with Monaco into a gzip payload that monaco_host.mjs only unpacks the
// first time a file is opened, so Sidekick's startup cost does not change.
import { StandaloneServices } from 'monaco-esm/editor/standalone/browser/standaloneServices.js';
import { IStandaloneThemeService } from 'monaco-esm/editor/standalone/common/standaloneTheme.js';
import { ILanguageService } from 'monaco-esm/editor/common/languages/language.js';
import { INITIAL, Registry } from '@shikijs/vscode-textmate';
import { createJavaScriptRegexEngine } from '@shikijs/engine-javascript';
import { jsonSymbols } from './json_outline.mjs';
import { toLanguageConfiguration } from './language_config.mjs';
import { fixGrammar } from './grammar_fixes.mjs';

// Bit layout shared by Monaco (MetadataConsts) and vscode-textmate (EncodedTokenAttributes)
const LANGUAGE_MASK = 0xff;
const TOKEN_TYPE_SHIFT = 8;
const BALANCED_BRACKETS_BIT = 1 << 10;
const FONT_STYLE_SHIFT = 11;
const FOREGROUND_SHIFT = 15;
const MAX_TOKENIZE_LINE = 20000; // editor.maxTokenizationLineLength

function fontStyleSuffix(fs) {
  // vscode-textmate FontStyle: 1 italic, 2 bold, 4 underline, 8 strikethrough
  let s = '';
  if (fs & 1) s += 'i';
  if (fs & 2) s += 'b';
  if (fs & 4) s += 'u';
  if (fs & 8) s += 's';
  return s;
}

/** Workbench colors VS Code derives when a theme leaves them out (scm, merge-conflict). */
function withWorkbenchDefaults(colors, kind) {
  const c = { ...colors };
  const alpha = (hex, a) => {
    const h = String(hex || '').replace('#', '');
    if (h.length !== 6 && h.length !== 8) return undefined;
    return `#${h.slice(0, 6)}${Math.round(a * 255).toString(16).padStart(2, '0')}`;
  };
  const gutter = {
    added: c['editorGutter.addedBackground'] || (kind === 'light' ? '#48985D' : '#2EA043'),
    modified: c['editorGutter.modifiedBackground'] || (kind === 'light' ? '#2090D3' : '#0078D4'),
    deleted: c['editorGutter.deletedBackground'] || (kind === 'light' ? '#E51400' : '#F85149'),
  };
  for (const [k, v] of Object.entries(gutter)) {
    c[`editorGutter.${k}Background`] ??= v;
    c[`editorOverviewRuler.${k}Foreground`] ??= alpha(v, 0.6);
    c[`minimapGutter.${k}Background`] ??= v;
  }
  c['merge.currentHeaderBackground'] ??= '#40C8AE80';
  c['merge.currentContentBackground'] ??= '#40C8AE33';
  c['merge.incomingHeaderBackground'] ??= '#40A6FF80';
  c['merge.incomingContentBackground'] ??= '#40A6FF33';
  c['merge.commonHeaderBackground'] ??= '#60606066';
  c['merge.commonContentBackground'] ??= '#60606029';
  return c;
}

const FONT_STYLE_NAMES = { i: 'italic', b: 'bold', u: 'underline', s: 'strikethrough' };
const STYLE_COMBOS = ['', 'i', 'b', 'u', 's', 'ib', 'iu', 'bu', 'ibu', 'is', 'bs', 'us'];
const TOKEN_TYPE_NAMES = ['', 'comment', 'string', 'regex'];

/** Monaco theme whose token rules are keyed by color, so TextMate colors pass through unchanged. */
function toMonacoTheme(theme, colorMap) {
  const fg = (theme.colors['editor.foreground'] || (theme.type === 'light' ? '#000000' : '#D4D4D4')).replace('#', '');
  const rules = [{ token: '', foreground: fg, background: (theme.colors['editor.background'] || '').replace('#', '') || undefined }];
  for (const color of colorMap) {
    if (!color) continue;
    const hex = color.replace('#', '').toLowerCase();
    for (const combo of STYLE_COMBOS) {
      rules.push({
        token: `tm.${hex}${combo ? `.${combo}` : ''}`,
        foreground: hex,
        fontStyle: combo
          .split('')
          .map((c) => FONT_STYLE_NAMES[c])
          .join(' '),
      });
    }
  }
  return { base: theme.type === 'light' ? 'vs' : 'vs-dark', inherit: true, rules, colors: theme.colors };
}

export function boot(monaco, assets) {
  const engine = createJavaScriptRegexEngine({ forgiving: true });
  const grammarSource = assets.grammars;
  const injections = new Map(); // target scope -> [injector scope]
  const scopeInfo = new Map(assets.scopes.map((s) => [s.scopeName, s]));
  for (const s of assets.scopes) {
    for (const target of s.injectTo || []) {
      if (!injections.has(target)) injections.set(target, []);
      injections.get(target).push(s.scopeName);
    }
  }

  const registry = new Registry({
    onigLib: { createOnigScanner: (patterns) => engine.createScanner(patterns), createOnigString: (str) => engine.createString(str) },
    loadGrammar: (scopeName) => {
      const src = fixGrammar(scopeName, grammarSource[scopeName]);
      if (!src) return null;
      return typeof src === 'string' ? JSON.parse(src) : src;
    },
    getInjections: (scopeName) => injections.get(scopeName),
  });

  const themeService = StandaloneServices.get(IStandaloneThemeService);
  const languageService = StandaloneServices.get(ILanguageService);
  const encodeLang = (id) => languageService.languageIdCodec.encodeLanguageId(id);

  // ---- Languages ---------------------------------------------------------------------------------
  const knownLanguages = new Set(monaco.languages.getLanguages().map((l) => l.id));
  for (const l of assets.languages) {
    if (!knownLanguages.has(l.id)) {
      monaco.languages.register({
        id: l.id,
        aliases: l.aliases.length ? l.aliases : undefined,
        extensions: l.extensions,
        filenames: l.filenames,
        filenamePatterns: l.filenamePatterns,
        mimetypes: l.mimetypes,
        firstLine: l.firstLine,
      });
      knownLanguages.add(l.id);
    }
    if (l.configuration) {
      try {
        monaco.languages.setLanguageConfiguration(l.id, toLanguageConfiguration(l.configuration));
      } catch {
        // A configuration Monaco rejects only loses smart indent / comments for that language
      }
    }
  }

  // JSON outline (VS Code gets it from the JSON language server)
  for (const id of ['json', 'jsonc', 'jsonl', 'snippets']) {
    if (!knownLanguages.has(id)) continue;
    monaco.languages.registerDocumentSymbolProvider(id, {
      displayName: 'JSON',
      provideDocumentSymbols(model) {
        if (model.getValueLength() > 2_000_000) return [];
        const toRange = (a, b) => {
          const p = model.getPositionAt(a);
          const q = model.getPositionAt(Math.max(a, b));
          return { startLineNumber: p.lineNumber, startColumn: p.column, endLineNumber: q.lineNumber, endColumn: q.column };
        };
        const conv = (n) => ({
          name: n.name,
          detail: '',
          kind: n.kind,
          tags: [],
          range: toRange(n.start, n.end),
          selectionRange: toRange(n.selStart, n.selEnd),
          children: (n.children || []).map(conv),
        });
        try {
          return jsonSymbols(model.getValue()).map(conv);
        } catch {
          return [];
        }
      },
    });
  }

  // ---- Themes ------------------------------------------------------------------------------------
  const THEME_KINDS = ['dark', 'light', 'black'];
  assets.themes.black = {
    ...assets.themes.dark,
    name: 'Sidekick Black (OLED)',
    colors: {
      ...assets.themes.dark.colors,
      'editor.background': '#000000',
      'editorWidget.background': '#0a0a0a',
      'peekViewEditor.background': '#0a0a0a',
      'peekViewResult.background': '#0a0a0a',
      'menu.background': '#0a0a0a',
      'dropdown.listBackground': '#0a0a0a',
      'quickInput.background': '#0a0a0a',
      'widget.border': '#262626',
    },
  };
  for (const kind of THEME_KINDS) assets.themes[kind].colors = withWorkbenchDefaults(assets.themes[kind].colors, kind);
  // Colors Monaco does not register itself still reach CSS (dirty diff bars, merge conflicts)
  const varsStyle = document.createElement('style');
  varsStyle.id = 'skMonacoThemeVars';
  document.head.appendChild(varsStyle);
  function writeThemeVars(kind) {
    const colors = assets.themes[kind].colors;
    varsStyle.textContent = `.sk-monaco-host{${Object.entries(colors)
      .map(([k, v]) => `--vscode-${k.replace(/\./g, '-')}:${v};`)
      .join('')}}`;
  }
  let currentKind = 'dark';
  const customThemes = new Set();
  const grammarCache = new Map();
  const tmThemes = {};
  for (const kind of THEME_KINDS) {
    const t = assets.themes[kind];
    tmThemes[kind] = {
      name: t.name,
      settings: [
        { settings: { foreground: t.colors['editor.foreground'], background: t.colors['editor.background'] } },
        ...t.tokenColors,
      ],
    };
  }

  function defineThemes() {
    for (const kind of THEME_KINDS) {
      registry.setTheme(tmThemes[kind]);
      monaco.editor.defineTheme(`sk-${kind}`, toMonacoTheme(assets.themes[kind], registry.getColorMap()));
    }
    registry.setTheme(tmThemes[currentKind]);
  }
  defineThemes();

  // ---- TextMate tokenization (VS Code's own path) -------------------------------------------------
  const metaCache = new Map();
  let colorMap = registry.getColorMap();

  function monacoMetadata(tmMeta) {
    const key = tmMeta & ~LANGUAGE_MASK;
    let m = metaCache.get(key);
    if (m === undefined) {
      const fgIdx = (tmMeta >>> FOREGROUND_SHIFT) & 0x1ff;
      const fs = (tmMeta >>> FONT_STYLE_SHIFT) & 0xf;
      const type = (tmMeta >>> TOKEN_TYPE_SHIFT) & 0x3;
      const hex = (colorMap[fgIdx] || colorMap[1] || '#000000').replace('#', '').toLowerCase();
      const style = fontStyleSuffix(fs);
      const name = `tm.${hex}${style ? `.${style}` : ''}${TOKEN_TYPE_NAMES[type] ? `.${TOKEN_TYPE_NAMES[type]}` : ''}`;
      m = (themeService.getColorTheme().tokenTheme.match(0, name) & ~LANGUAGE_MASK) | (tmMeta & BALANCED_BRACKETS_BIT);
      metaCache.set(key, m);
    }
    return (m | (tmMeta & LANGUAGE_MASK)) >>> 0;
  }

  class TmState {
    constructor(stack) {
      this.stack = stack;
    }
    clone() {
      return new TmState(this.stack);
    }
    equals(other) {
      return other instanceof TmState && (other.stack === this.stack || Boolean(other.stack?.equals?.(this.stack)));
    }
  }

  function loadGrammarFor(languageId) {
    if (grammarCache.has(languageId)) return grammarCache.get(languageId);
    const scope = assets.scopes.find((s) => s.language === languageId);
    const p = (() => {
      if (!scope) return null;
      const embedded = {};
      for (const [sc, lang] of Object.entries(scope.embeddedLanguages || {})) {
        if (knownLanguages.has(lang)) embedded[sc] = encodeLang(lang);
      }
      const tokenTypes = {};
      const TT = { other: 0, comment: 1, string: 2, regex: 3 };
      for (const [sc, t] of Object.entries(scope.tokenTypes || {})) tokenTypes[sc] = TT[t] ?? 0;
      try {
        return registry.loadGrammarWithConfiguration(scope.scopeName, encodeLang(languageId), {
          embeddedLanguages: embedded,
          tokenTypes,
          balancedBracketSelectors: scope.balancedBracketScopes || ['*'],
          unbalancedBracketSelectors: scope.unbalancedBracketScopes || [],
        });
      } catch (err) {
        console.warn(`Sidekick: grammar ${scope.scopeName} failed`, err);
        return null;
      }
    })();
    grammarCache.set(languageId, p);
    return p;
  }

  const providers = new Map();
  function registerProvider(languageId, grammar) {
    providers.get(languageId)?.dispose();
    const lang = encodeLang(languageId);
    providers.set(
      languageId,
      monaco.languages.setTokensProvider(languageId, {
        getInitialState: () => new TmState(INITIAL),
        tokenizeEncoded(line, state) {
          if (line.length >= MAX_TOKENIZE_LINE) {
            return { tokens: new Uint32Array([0, monacoMetadata(lang)]), endState: state };
          }
          const startedAt = performance.now();
          const r = grammar.tokenizeLine2(line, state.stack, 500);
          const took = performance.now() - startedAt;
          if (took > 1000) {
            // Names the culprit in the "not responding" dialog: one regex cannot be interrupted by the time limit
            globalThis.dispatchEvent(new CustomEvent('sidekick:slow', { detail: `Syntax highlighting took ${(took / 1000).toFixed(1)}s on a ${languageId} line (${line.length} chars): ${line.trim().slice(0, 80)}` }));
          }
          if (r.stoppedEarly) {
            return { tokens: new Uint32Array([0, monacoMetadata(lang)]), endState: state };
          }
          const t = r.tokens;
          for (let i = 1; i < t.length; i += 2) t[i] = monacoMetadata(t[i]);
          return { tokens: t, endState: new TmState(r.ruleStack) };
        },
        tokenize(line, state) {
          const r = grammar.tokenizeLine(line, state.stack, 500);
          return { tokens: r.tokens.map((x) => ({ startIndex: x.startIndex, scopes: x.scopes[x.scopes.length - 1] })), endState: new TmState(r.ruleStack) };
        },
      }),
    );
  }

  const loading = new Map();
  /** Loads the grammar for a language (embedded grammars load through the registry on demand). */
  function ensureLanguage(languageId) {
    if (!languageId || providers.has(languageId)) return Boolean(languageId);
    if (loading.has(languageId)) return loading.get(languageId);
    const g = loadGrammarFor(languageId);
    if (g) registerProvider(languageId, g);
    loading.set(languageId, Boolean(g));
    return Boolean(g);
  }

  function setThemeKind(kind) {
    const next = kind === 'light' || kind === 'black' ? kind : 'dark';
    if (next !== currentKind) {
      currentKind = next;
      registry.setTheme(tmThemes[currentKind]);
      colorMap = registry.getColorMap();
    }
    let monacoTheme = `sk-${currentKind}`;
    const skBg =
      typeof document !== 'undefined'
        ? getComputedStyle(document.documentElement).getPropertyValue('--sk-editor-bg').trim()
        : '';
    const baseBg = assets.themes[currentKind]?.colors?.['editor.background'] || '';
    if (/^#[0-9a-fA-F]{6}$/.test(skBg) && skBg.toLowerCase() !== baseBg.toLowerCase()) {
      monacoTheme = `sk-${currentKind}-${skBg.slice(1).toLowerCase()}`;
      if (!customThemes.has(monacoTheme)) {
        const patchedTheme = {
          ...assets.themes[currentKind],
          colors: {
            ...assets.themes[currentKind].colors,
            'editor.background': skBg,
            'minimap.background': skBg,
            'editorGutter.background': skBg,
          },
        };
        monaco.editor.defineTheme(monacoTheme, toMonacoTheme(patchedTheme, colorMap));
        customThemes.add(monacoTheme);
      }
    }
    monaco.editor.setTheme(monacoTheme);
    writeThemeVars(currentKind);
    metaCache.clear();
    // Re-register so open models re-tokenize with the new colors
    for (const [id, ok] of [...loading.entries()]) {
      if (ok) registerProvider(id, loadGrammarFor(id));
    }
  }

  const languageInfo = new Map(assets.languages.map((l) => [l.id, l]));
  function languageName(id) {
    const l = languageInfo.get(id);
    if (l?.aliases?.[0]) return l.aliases[0];
    const ml = monaco.languages.getLanguages().find((x) => x.id === id);
    return ml?.aliases?.[0] || (id === 'plaintext' ? 'Plain Text' : id);
  }

  return {
    monaco,
    ensureLanguage,
    setThemeKind,
    languageName,
    themeColors: (kind) => assets.themes[kind === 'light' || kind === 'black' ? kind : 'dark'].colors,
    themeColor: (id) => assets.themes[currentKind].colors[id],
    scopeInfo,
  };
}
