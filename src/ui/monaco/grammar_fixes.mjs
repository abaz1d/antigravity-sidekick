// Patches for vendored TextMate grammars that are only a problem on the JavaScript regex engine. VS Code runs
// them on Oniguruma, which copes with these patterns; as native JS RegExp they backtrack exponentially and
// freeze the UI thread (tokenizeLine's time limit cannot interrupt a single regex).

const FIXES = {
  // Inline struct `{ a int; b string }`: `(?:[^\s/]+)…)+` may split one token in every possible way. A struct
  // field such as `X interface{} `json:"exclude_personel_ids"`` then took ~25s. Only let a token end at a
  // real boundary (space, `/`, `;`, `}`, end of line).
  'source.go': [['(?:[^\\s/]+)(?:\\;)?))+)', '(?:[^\\s/]+(?![^\\s/;}]))(?:\\;)?))+)']],
};

/** Returns the grammar (object, or its JSON source) with known pathological patterns rewritten. */
export function fixGrammar(scopeName, grammar) {
  const fixes = FIXES[scopeName];
  if (!fixes || !grammar) return grammar;
  let json = typeof grammar === 'string' ? grammar : JSON.stringify(grammar);
  for (const [from, to] of fixes) json = json.replaceAll(JSON.stringify(from).slice(1, -1), () => JSON.stringify(to).slice(1, -1));
  return JSON.parse(json);
}
