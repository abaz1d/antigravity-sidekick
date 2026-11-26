// VS Code codicons (CC BY 4.0, github.com/microsoft/vscode-codicons), rendered from the
// subset icon font that scripts/build.mjs inlines into dist/app.html.
export function ci(name, extraClass = '') {
  return `<span class="codicon codicon-${name}${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true"></span>`;
}
