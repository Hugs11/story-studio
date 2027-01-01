/**
 * Attributes of every search field: the system must not rewrite a query.
 * In WebKit, `autocorrect` stops the correction applied on blur and `spellcheck`
 * stops the other text replacements. WebKit ignores `autocapitalize` on macOS.
 */
export const SEARCH_INPUT_PROPS = Object.freeze({
  autoComplete: 'off',
  autoCorrect: 'off',
  spellCheck: false,
});
