// One scrollbar size (px) shared by CSS (--sk-scrollbar-size in vscode_parity.css), Monaco and xterm.
export const SK_SCROLLBAR_SIZE = 10;

/** Monaco `scrollbar` option: same thickness on both axes. */
export const MONACO_SCROLLBAR = Object.freeze({
  verticalScrollbarSize: SK_SCROLLBAR_SIZE,
  horizontalScrollbarSize: SK_SCROLLBAR_SIZE,
});
