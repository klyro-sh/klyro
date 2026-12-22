import { parseSync } from "oxc-parser";

/**
 * The text with comments blanked out (newlines kept), so a comment that names
 * a call is not a call. A real parser finds the comments, so a regex literal
 * or a string that holds `//` or a quote cannot confuse it.
 */
export function stripComments(text: string, file = "scan.ts"): string {
  const { comments } = parseSync(file, text, { lang: file.endsWith(".tsx") ? "tsx" : "ts" });
  let out = text;
  for (const { start, end } of comments) out = out.slice(0, start) + text.slice(start, end).replace(/[^\n]/g, " ") + out.slice(end);
  return out;
}
