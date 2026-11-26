export const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const KW_SET = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'defer', 'delete', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'fn', 'for', 'from', 'func', 'function', 'go', 'if', 'impl', 'import', 'in', 'interface',
  'let', 'match', 'mut', 'new', 'nil', 'None', 'null', 'package', 'private', 'pub', 'public',
  'range', 'return', 'select', 'self', 'static', 'struct', 'super', 'switch', 'this', 'throw',
  'true', 'True', 'False', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with',
  'yield',
]);

export function highlightLine(raw, language) {
  if (!raw) return '';
  if (language === 'plaintext' || language === 'markdown' || raw.length > 600) {
    return esc(raw);
  }

  if (language === 'json') {
    const jsonRx =
      /(\/\/.*$|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = jsonRx.exec(raw)) !== null) {
      if (m.index > last) out += esc(raw.slice(last, m.index));
      const [full, comment, str, colon, bool, num] = m;
      if (comment) {
        out += `<span class="tok-com">${esc(comment)}</span>`;
      } else if (str) {
        out += colon
          ? `<span class="tok-key">${esc(str)}</span>${esc(colon)}`
          : `<span class="tok-str">${esc(str)}</span>`;
      } else if (bool) {
        out += `<span class="tok-kw">${esc(bool)}</span>`;
      } else if (num) {
        out += `<span class="tok-num">${esc(num)}</span>`;
      } else {
        out += esc(full);
      }
      last = jsonRx.lastIndex;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out;
  }

  const tokenRx =
    /(\/\/.*$|#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(<\/?[A-Za-z][A-Za-z0-9-]*\b|\/>|>)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;

  let out = '';
  let last = 0;
  let m;
  while ((m = tokenRx.exec(raw)) !== null) {
    if (m.index > last) out += esc(raw.slice(last, m.index));
    const [full, comment, str, tag, num, word] = m;
    if (comment) {
      const isHashLang =
        language === 'python' || language === 'bash' || language === 'yaml' || language === 'ruby';
      if (comment.startsWith('#') && !isHashLang) {
        out += esc(comment);
      } else {
        out += `<span class="tok-com">${esc(comment)}</span>`;
      }
    } else if (str) {
      out += `<span class="tok-str">${esc(str)}</span>`;
    } else if (tag && (language === 'html' || language === 'svelte')) {
      out += `<span class="tok-tag">${esc(tag)}</span>`;
    } else if (num) {
      out += `<span class="tok-num">${esc(num)}</span>`;
    } else if (word && KW_SET.has(word)) {
      out += `<span class="tok-kw">${esc(word)}</span>`;
    } else {
      out += esc(full);
    }
    last = tokenRx.lastIndex;
  }
  if (last < raw.length) out += esc(raw.slice(last));
  return out;
}

export function applyPreserveCase(matched, replacement) {
  if (!matched || !replacement) return replacement;
  if (!/[a-zA-Z]/.test(matched)) return replacement;
  if (matched === matched.toUpperCase()) return replacement.toUpperCase();
  if (matched === matched.toLowerCase()) return replacement.toLowerCase();
  if (
    matched[0] === matched[0].toUpperCase() &&
    matched.slice(1) === matched.slice(1).toLowerCase()
  ) {
    return replacement[0].toUpperCase() + replacement.slice(1).toLowerCase();
  }
  if (matched[0] === matched[0].toUpperCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  if (matched[0] === matched[0].toLowerCase()) {
    return replacement[0].toLowerCase() + replacement.slice(1);
  }
  return replacement;
}
