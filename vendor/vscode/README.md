# vendor/vscode

`assets.json.gz` holds the editor assets Antigravity IDE (a VS Code fork) ships, so Sidekick's Monaco
editor colors and indents code exactly like the IDE:

- TextMate grammars and `language-configuration.json` of the IDE's built-in language extensions, plus
  the installed extensions that contribute grammars (Svelte, Vue, Dart, Go …)
- the Default Dark Modern / Light Modern color themes (resolved through their `include` chain)

Regenerate after an IDE or extension update:

```sh
node scripts/sync-vscode-assets.mjs "/Applications/Antigravity IDE.app" ~/.antigravity-ide/extensions
```

The grammars, configurations and themes come from VS Code's built-in extensions (MIT, Microsoft) and
from the listed marketplace extensions under their own licenses (Svelte: MIT, Vue: MIT, Dart: MIT,
Go: MIT). `scripts/build.mjs` packs this file together with Monaco into the editor payload of
`dist/app.html`.
