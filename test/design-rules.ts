/**
 * The web app's design rules (docs/design.md) as plain functions: the literal
 * rule for stylesheets and components, WCAG contrast, and the order that
 * keeps the theme from flashing. test/design.test.ts runs them over the
 * sources; build.ts runs the order check over the built dist/ui/index.html.
 */

/** The CSS Color 4 named colours (https://www.w3.org/TR/css-color-4/#named-colors). */
export const CSS_NAMED_COLOURS: readonly string[] = [
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "black", "blanchedalmond", "blue",
  "blueviolet", "brown", "burlywood", "cadetblue", "chartreuse", "chocolate", "coral", "cornflowerblue", "cornsilk",
  "crimson", "cyan", "darkblue", "darkcyan", "darkgoldenrod", "darkgray", "darkgreen", "darkgrey", "darkkhaki",
  "darkmagenta", "darkolivegreen", "darkorange", "darkorchid", "darkred", "darksalmon", "darkseagreen",
  "darkslateblue", "darkslategray", "darkslategrey", "darkturquoise", "darkviolet", "deeppink", "deepskyblue",
  "dimgray", "dimgrey", "dodgerblue", "firebrick", "floralwhite", "forestgreen", "fuchsia", "gainsboro",
  "ghostwhite", "gold", "goldenrod", "gray", "green", "greenyellow", "grey", "honeydew", "hotpink", "indianred",
  "indigo", "ivory", "khaki", "lavender", "lavenderblush", "lawngreen", "lemonchiffon", "lightblue", "lightcoral",
  "lightcyan", "lightgoldenrodyellow", "lightgray", "lightgreen", "lightgrey", "lightpink", "lightsalmon",
  "lightseagreen", "lightskyblue", "lightslategray", "lightslategrey", "lightsteelblue", "lightyellow", "lime",
  "limegreen", "linen", "magenta", "maroon", "mediumaquamarine", "mediumblue", "mediumorchid", "mediumpurple",
  "mediumseagreen", "mediumslateblue", "mediumspringgreen", "mediumturquoise", "mediumvioletred", "midnightblue",
  "mintcream", "mistyrose", "moccasin", "navajowhite", "navy", "oldlace", "olive", "olivedrab", "orange",
  "orangered", "orchid", "palegoldenrod", "palegreen", "paleturquoise", "palevioletred", "papayawhip",
  "peachpuff", "peru", "pink", "plum", "powderblue", "purple", "rebeccapurple", "red", "rosybrown", "royalblue",
  "saddlebrown", "salmon", "sandybrown", "seagreen", "seashell", "sienna", "silver", "skyblue", "slateblue",
  "slategray", "slategrey", "snow", "springgreen", "steelblue", "tan", "teal", "thistle", "tomato", "turquoise",
  "violet", "wheat", "white", "whitesmoke", "yellow", "yellowgreen",
];

/** The properties whose values must come from tokens; the `font` shorthand is checked for its size apart. */
const TOKEN_PROPERTIES = /^(padding(-[a-z-]+)?|margin(-[a-z-]+)?|gap|row-gap|column-gap|font-size|border(-[a-z]+)*-radius|box-shadow|z-index)$/;
const KEYWORDS = new Set(["0", "auto", "inherit", "none"]);

export interface Violation {
  readonly file: string;
  readonly line: number;
  readonly property: string;
  readonly value: string;
  readonly why: string;
}

/** Drops var(...) and quoted strings, which may hold any name. */
function bare(value: string): string {
  return value.replace(/"[^"]*"|'[^']*'/g, " ").replace(/var\(--[\w-]+\)/g, " ");
}

function colourLiteral(value: string): string | undefined {
  const plain = bare(value);
  const hex = /#[0-9a-f]{3,8}\b/i.exec(plain);
  if (hex !== null) return hex[0];
  const fn = /\b(rgba?|hsla?)\(/i.exec(plain);
  if (fn !== null) return `${fn[1]}(`;
  for (const word of plain.toLowerCase().match(/[a-z]+/g) ?? []) if (CSS_NAMED_COLOURS.includes(word)) return word;
  return undefined;
}

/** Splits a value on top-level spaces and commas, keeping calc(...) and var(...) whole. */
function parts(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth === 0 && (ch === " " || ch === ",")) {
      if (current !== "") out.push(current);
      current = "";
    } else current += ch;
  }
  if (current !== "") out.push(current);
  return out;
}

function tokenPart(part: string): boolean {
  if (KEYWORDS.has(part)) return true;
  if (/^var\(--[\w-]+\)$/.test(part)) return true;
  // calc() of tokens: only var(), unitless numbers and operators inside.
  if (/^calc\(.*\)$/.test(part)) return /^[\s\d.+\-*/()]*$/.test(bare(part.slice(5, -1)));
  return false;
}

/** The literal rule (docs/design.md, rule 6) over one stylesheet. */
export function cssViolations(css: string, file: string): Violation[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const found: Violation[] = [];
  const segment = /([^{};]*)([{};])/g;
  for (let match = segment.exec(text); match !== null; match = segment.exec(text)) {
    const body = match[1] ?? "";
    if (match[2] === "{" || body.trim() === "") continue;
    const colon = body.indexOf(":");
    if (colon < 0) continue;
    const property = body.slice(0, colon).trim().toLowerCase();
    const value = body.slice(colon + 1).trim().replace(/\s*!important$/, "");
    const lead = body.length - body.trimStart().length;
    const line = text.slice(0, match.index + lead).split("\n").length;
    const add = (why: string) => found.push({ file, line, property, value, why });
    if (property.startsWith("--")) {
      add("custom properties are defined only in tokens.css");
      continue;
    }
    const colour = colourLiteral(value);
    if (colour !== undefined) add(`colour literal ${colour}`);
    if (TOKEN_PROPERTIES.test(property)) {
      const bad = parts(value).filter((p) => !tokenPart(p));
      if (bad.length > 0) add(`not a token: ${bad.join(" ")}`);
    }
    if (property === "font") {
      // The size, before any /line-height, must be a token; family names and keywords carry no digit.
      const rest = bare(value).replace(/\/\s*\S+/g, " ");
      if (/\d/.test(rest)) add("font size is not a token");
    }
  }
  return found;
}

/** A style={{ ... }} in a component that sets a colour or a size. */
export function tsxStyleViolations(source: string, file: string): Violation[] {
  const found: Violation[] = [];
  const style = /style=\{\{([\s\S]*?)\}\}/g;
  for (let match = style.exec(source); match !== null; match = style.exec(source)) {
    const body = match[1] ?? "";
    const keys = [...body.matchAll(/([A-Za-z]+)\s*:/g)].map((k) => k[1] ?? "");
    const bad = keys.filter((k) => /colou?r|background|border|fill|stroke|shadow|width|height|size|margin|padding|gap|radius|top|left|right|bottom|inset|font/i.test(k));
    if (bad.length > 0) {
      const line = source.slice(0, match.index).split("\n").length;
      found.push({ file, line, property: bad.join(", "), value: body.trim(), why: "a style attribute sets a colour or size" });
    }
  }
  return found;
}

function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = Number.parseInt(full.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

/** WCAG 2 contrast ratio of two #rgb or #rrggbb colours; throws on any other form, so a check never passes on a value it cannot read. */
export function contrast(a: string, b: string): number {
  for (const colour of [a, b]) if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(colour)) throw new Error(`not a #rgb or #rrggbb colour: "${colour}"`);
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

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
