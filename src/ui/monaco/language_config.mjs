// VS Code language-configuration.json → Monaco LanguageConfiguration (pure, unit-tested).

function toRegExp(v) {
  if (!v) return undefined;
  try {
    if (typeof v === 'string') return new RegExp(v);
    if (typeof v.pattern === 'string') return new RegExp(v.pattern, v.flags || undefined);
  } catch {
    // Patterns written for Oniguruma that JS cannot compile are skipped, like VS Code does
  }
  return undefined;
}

const pair = (p) => (Array.isArray(p) ? { open: p[0], close: p[1] } : { open: p.open, close: p.close });

/** language-configuration.json → Monaco LanguageConfiguration (mirrors VS Code's extension point). */
export function toLanguageConfiguration(c = {}) {
  const out = {};
  if (c.comments) {
    const lc = c.comments.lineComment;
    out.comments = {
      lineComment: typeof lc === 'string' ? lc : lc?.comment || undefined,
      blockComment: Array.isArray(c.comments.blockComment) ? c.comments.blockComment : undefined,
    };
  }
  if (Array.isArray(c.brackets)) out.brackets = c.brackets.filter((b) => Array.isArray(b) && b.length === 2);
  if (Array.isArray(c.colorizedBracketPairs)) out.colorizedBracketPairs = c.colorizedBracketPairs;
  if (Array.isArray(c.autoClosingPairs)) {
    out.autoClosingPairs = c.autoClosingPairs.map((p) => {
      const base = pair(p);
      if (!Array.isArray(p) && p.notIn) base.notIn = Array.isArray(p.notIn) ? p.notIn : [p.notIn];
      return base;
    });
  }
  if (typeof c.autoCloseBefore === 'string') out.autoCloseBefore = c.autoCloseBefore;
  if (Array.isArray(c.surroundingPairs)) out.surroundingPairs = c.surroundingPairs.map(pair);
  const wp = toRegExp(c.wordPattern);
  if (wp) out.wordPattern = wp;
  if (c.indentationRules) {
    const r = c.indentationRules;
    const inc = toRegExp(r.increaseIndentPattern);
    const dec = toRegExp(r.decreaseIndentPattern);
    if (inc && dec) {
      out.indentationRules = {
        increaseIndentPattern: inc,
        decreaseIndentPattern: dec,
        indentNextLinePattern: toRegExp(r.indentNextLinePattern),
        unIndentedLinePattern: toRegExp(r.unIndentedLinePattern),
      };
    }
  }
  if (c.folding) {
    out.folding = { offSide: Boolean(c.folding.offSide) };
    const start = toRegExp(c.folding.markers?.start);
    const end = toRegExp(c.folding.markers?.end);
    if (start && end) out.folding.markers = { start, end };
  }
  if (Array.isArray(c.onEnterRules)) {
    const INDENT = { none: 0, indent: 1, indentOutdent: 2, outdent: 3 };
    out.onEnterRules = c.onEnterRules
      .map((r) => {
        const beforeText = toRegExp(r.beforeText);
        if (!beforeText || !r.action) return null;
        return {
          beforeText,
          afterText: toRegExp(r.afterText),
          previousLineText: toRegExp(r.previousLineText),
          action: {
            indentAction: INDENT[r.action.indent] ?? 0,
            appendText: r.action.appendText,
            removeText: r.action.removeText,
          },
        };
      })
      .filter(Boolean);
  }
  return out;
}
