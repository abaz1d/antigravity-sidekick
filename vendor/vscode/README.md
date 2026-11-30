# vendor/vscode

`assets.json.gz` holds the editor assets Antigravity IDE (a VS Code fork) ships, so Sidekick's Monaco
editor colors and indents code exactly like the IDE:

- TextMate grammars and `language-configuration.json` of the IDE's built-in language extensions, plus
  the installed extensions that contribute grammars (Svelte, Vue, Dart, Go …)
- the Default Dark Modern / Light Modern color themes (resolved through their `include` chain)

`shell-integration/` holds VS Code's terminal shell integration scripts (MIT, Microsoft) for zsh and
bash. Sidekick's local terminal loads them the way VS Code does (a temporary `ZDOTDIR` for zsh,
`--init-file` for bash) so the terminal can mark each command, show its exit status in the gutter and
pin the running command at the top (sticky scroll). Your own `~/.zshrc` / `~/.bashrc` still load first.

Regenerate after an IDE or extension update:

```sh
node scripts/sync-vscode-assets.mjs "/Applications/Antigravity IDE.app" ~/.antigravity-ide/extensions
```

The grammars, configurations and themes come from VS Code's built-in extensions (MIT, Microsoft) and
from the listed marketplace extensions under their own licenses (Svelte: MIT, Vue: MIT, Dart: MIT,
Go: MIT). `scripts/build.mjs` packs this file together with Monaco into the editor payload of
`dist/app.html`.
