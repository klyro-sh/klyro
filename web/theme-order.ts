// The order that keeps the theme from flashing (docs/design.md). The `ui` build target runs it over
// the built dist/ui/index.html, and test/design.test.ts over web/index.html.

/**
 * Why the theme script would not run before first paint, or undefined when it does:
 * a plain <script src="/theme.js"> in <head>, before every stylesheet and module script.
 */
export function themeScriptOrderProblem(html: string): string | undefined {
  const theme = /<script src="\/theme\.js"><\/script>/.exec(html);
  if (theme === null) return 'no plain <script src="/theme.js"></script>';
  const headEnd = html.indexOf("</head>");
  if (headEnd < 0 || theme.index > headEnd) return "/theme.js is not in <head>";
  const stylesheet = /<link\b[^>]*rel="stylesheet"/.exec(html);
  if (stylesheet !== null && stylesheet.index < theme.index) return "a stylesheet loads before /theme.js";
  const module = /<script\b[^>]*type="module"/.exec(html);
  if (module !== null && module.index < theme.index) return "a module script loads before /theme.js";
  return undefined;
}
