/**
 * Outline for JSON / JSONC like vscode-json-languageservice: one symbol per property and array item.
 * It feeds sticky scroll and breadcrumbs the same scopes the IDE shows (no root `{` line).
 */
export function jsonSymbols(text) {
  const len = text.length;
  let i = 0;
  const ws = () => {
    for (;;) {
      while (i < len && /\s/.test(text[i])) i++;
      if (text[i] === '/' && text[i + 1] === '/') {
        while (i < len && text[i] !== '\n') i++;
      } else if (text[i] === '/' && text[i + 1] === '*') {
        const e = text.indexOf('*/', i + 2);
        i = e < 0 ? len : e + 2;
      } else return;
    }
  };
  const str = () => {
    const start = i++;
    while (i < len && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return text.slice(start + 1, i - 1);
  };
  // kinds: Monaco SymbolKind Module 1 (object), String 14, Number 15, Boolean 16, Array 17, Null 20
  const value = () => {
    ws();
    const start = i;
    const ch = text[i];
    if (ch === '{') {
      i++;
      const children = [];
      for (;;) {
        ws();
        if (i >= len || text[i] === '}') break;
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] !== '"') {
          i++;
          continue;
        }
        const keyStart = i;
        const name = str();
        const keyEnd = i;
        ws();
        if (text[i] === ':') i++;
        const v = value();
        children.push({ name, kind: v.kind, start: keyStart, end: v.end, selStart: keyStart, selEnd: keyEnd, children: v.children });
      }
      i++;
      return { kind: 1, end: i, children };
    }
    if (ch === '[') {
      i++;
      const children = [];
      let idx = 0;
      for (;;) {
        ws();
        if (i >= len || text[i] === ']') break;
        if (text[i] === ',') {
          i++;
          continue;
        }
        const s0 = i;
        const v = value();
        if (v.end <= s0) {
          i++;
          continue;
        }
        children.push({ name: String(idx++), kind: v.kind, start: s0, end: v.end, selStart: s0, selEnd: v.end, children: v.children });
      }
      i++;
      return { kind: 17, end: i, children };
    }
    if (ch === '"') {
      str();
      return { kind: 14, end: i, children: [] };
    }
    while (i < len && !/[,}\]\s]/.test(text[i])) i++;
    const word = text.slice(start, i);
    const kind = word === 'true' || word === 'false' ? 16 : word === 'null' ? 20 : 15;
    return { kind, end: i, children: [] };
  };
  const root = value();
  return root.children || [];
}
