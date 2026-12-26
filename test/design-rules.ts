/**
 * The web app's design rules (docs/design.md) as plain functions: the literal
 * rule for stylesheets and components, WCAG contrast, and the order that
 * keeps the theme from flashing. test/design.test.ts runs them over the
 * sources. The theme script's order check is web/theme-order.ts, which the build runs too.
 */

import { parseSync } from "oxc-parser";
import { NAMED_COLOURS } from "../web/src/design-tokens.js";

/** The CSS Color 4 named colours (https://www.w3.org/TR/css-color-4/#named-colors), from the one list the /design page uses too. */
export const CSS_NAMED_COLOURS: readonly string[] = [...NAMED_COLOURS];

/** The properties whose values must come from tokens; the `font` shorthand is checked for its size apart. */
const TOKEN_PROPERTIES = /^(padding(-[a-z-]+)?|margin(-[a-z-]+)?|gap|row-gap|column-gap|font-size|border(-[a-z]+)*-radius|box-shadow|z-index)$/;
const KEYWORDS = new Set(["0", "auto", "inherit", "none"]);
/** The weight and width of text: a token, or one of these two keywords; inside @font-face, the font's own ranges. */
const FONT_PROPERTIES = /^font-(weight|stretch)$/;
const FONT_KEYWORDS = new Set(["normal", "inherit"]);
/** A weight in the font shorthand: a keyword, or a number with no unit. */
const SHORTHAND_WEIGHT = /(?<!\S)(?:bold|bolder|lighter|\d+(?:\.\d+)?)(?!\S)/i;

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
  let inFontFace = false;
  for (let match = segment.exec(text); match !== null; match = segment.exec(text)) {
    const body = match[1] ?? "";
    if (match[2] === "{") {
      inFontFace = /^@font-face$/i.test(body.trim());
      continue;
    }
    // The last declaration of a block may end at its "}", so the block is left only after reading it.
    const fontFace = inFontFace;
    if (match[2] === "}") inFontFace = false;
    if (body.trim() === "") continue;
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
    if (FONT_PROPERTIES.test(property) && !fontFace && !FONT_KEYWORDS.has(value) && !/^var\(--[\w-]+\)$/.test(value)) add(`not a token: ${value}`);
    if (property === "font") {
      // The size, before any /line-height, must be a token; family names and keywords carry no digit.
      const rest = bare(value).replace(/\/\s*\S+/g, " ");
      const weight = SHORTHAND_WEIGHT.exec(rest);
      if (weight !== null) add(`not a token: ${weight[0]}`);
      if (/\d/.test(rest.replace(SHORTHAND_WEIGHT, " "))) add("font size is not a token");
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

/** Each `url(` or `@import` in a stylesheet that names another origin: a scheme (`https:`, `data:`) or `//host`. */
export function remoteUrls(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  const targets = [...text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi)].map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? "").trim());
  return targets.filter(namesOrigin);
}

/** Each `href` or `src` in an HTML page that names another origin, besides what its styles do. */
export function remoteHtmlUrls(html: string): string[] {
  // Written as -{2}: semgrep reads the plain opening of an HTML comment as one, and cannot parse the file.
  const text = html.replace(/<!-{2}[\s\S]*?-{2}>/g, " ");
  const targets = [...text.matchAll(/\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)].map((m) => (m[1] ?? m[2] ?? m[3] ?? "").trim());
  return [...targets.filter(namesOrigin), ...remoteUrls(text)];
}

/** A scheme or `//host`. A backslash may escape a character of the scheme or stand for a slash, so none is let through. */
function namesOrigin(target: string): boolean {
  return /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(target) || target.includes("\\");
}

/** The HTML elements a selector may name; a word that is none of them makes a text a sentence. */
const HTML_TAGS = new Set(
  (
    "a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed " +
    "fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol " +
    "optgroup option output p picture pre progress q rp rt ruby s samp script search section select slot small source span strong style sub summary sup svg table tbody td template textarea " +
    "tfoot th thead time title tr track u ul var video wbr"
  ).split(" "),
);
const DROPDOWN_TAGS = new Set(["select", "option"]);
/** Stands for a `${...}` of a template literal, as a name that may be any part of a selector. */
const HOLE = "x-hole";
/** The parts of a selector: an attribute, a pseudo-class or -element, a class, an id, a tag, a combinator or comma, a space. */
const SELECTOR_PART = /\[[^\]]*\]|(::?[\w-]+)(\()?|[.#][\w-]+|([a-z][\w-]*)|[*&]|\s*[>+~,]+\s*|\s+|\)/iy;
/** The pseudo-classes whose argument is a selector; that of any other, such as `:text-is("...")`, is not read. */
const TAKES_SELECTOR = new Set([":is", ":not", ":where", ":has"]);

/** Whether `text` reads as a CSS selector, by its form and the tags it names, and one of them is `select` or `option`. A tag by itself is a word, so it is none. */
function selectsDropdownTag(text: string): boolean {
  // A quoted part may hold any text; two quotes with none inside keep its place.
  const selector = text.replace(/"[^"]*"|'[^']*'/g, '""').trim();
  if (/^[a-z]+$/i.test(selector)) return false;
  // "a select" is an article and a noun: a link holds no control.
  if (/(^|\s)a\s+[a-z]/i.test(selector)) return false;
  const tags: string[] = [];
  let depth = 0;
  // A tag stands only where a compound selector starts.
  let start = true;
  for (let at = 0; at < selector.length; at = SELECTOR_PART.lastIndex) {
    SELECTOR_PART.lastIndex = at;
    const match = SELECTOR_PART.exec(selector);
    if (match === null) return false;
    const [part, pseudo, open, tag] = match;
    if (open !== undefined) {
      if (TAKES_SELECTOR.has((pseudo ?? "").toLowerCase())) {
        depth++;
        start = true;
      } else {
        const close = selector.indexOf(")", SELECTOR_PART.lastIndex);
        if (close < 0) return false;
        SELECTOR_PART.lastIndex = close + 1;
        start = false;
      }
    } else if (tag !== undefined) {
      if (!start) return false;
      // A selector's tags are in one case; "Menu option" is a label.
      const name = tag === tag.toUpperCase() ? tag.toLowerCase() : tag;
      if (tag !== HOLE && !HTML_TAGS.has(name)) return false;
      tags.push(name);
      start = false;
    } else if (part === ")") {
      if (--depth < 0) return false;
      start = false;
    } else start = /^\s|[>+~,]/.test(part) && !part.startsWith("[");
  }
  return depth === 0 && tags.some((tag) => DROPDOWN_TAGS.has(tag));
}

/** Why a string finds or builds a dropdown by its tag, or undefined. */
function dropdownTagIn(text: string): string | undefined {
  if (text === "SELECT" || text === "OPTION") return "a tag name";
  if (/<(select|option)\b/i.test(text)) return "an element";
  return selectsDropdownTag(text) ? "a selector" : undefined;
}

/**
 * Each place in a source of the web app that names a dropdown by its tag, `select` or `option`, as "<file>:<line> <why>: <text>":
 * a JSX element, `"SELECT"` or `"OPTION"`, or a string or template literal that reads as a selector. The class `k-select`
 * finds a dropdown (docs/design.md). A selector put together from several strings is not seen.
 */
export function dropdownTags(source: string, file: string): string[] {
  const { program, errors } = parseSync(file, source, { lang: file.endsWith(".tsx") ? "tsx" : "ts" });
  if (errors.length > 0) throw new Error(`${file} does not parse: ${errors[0]?.message}`);
  const found: string[] = [];
  const add = (at: number, why: string, text: string) => found.push(`${file}:${source.slice(0, at).split("\n").length} ${why}: ${text}`);
  const check = (at: number, text: string) => {
    const why = dropdownTagIn(text);
    if (why !== undefined) add(at, why, text);
  };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== "object" || node === null) return;
    const { type, start, value, name, quasis } = node as { type?: string; start: number; value?: unknown; name?: { name?: unknown }; quasis?: Array<{ value: { cooked: string | null; raw: string } }> };
    if (type === "Literal" && typeof value === "string") check(start, value);
    if (type === "TemplateLiteral" && quasis !== undefined) check(start, quasis.map((q) => q.value.cooked ?? q.value.raw).join(HOLE));
    if (type === "JSXOpeningElement" && typeof name?.name === "string" && DROPDOWN_TAGS.has(name.name)) add(start, "an element", `<${name.name}`);
    Object.values(node).forEach(walk);
  };
  walk(program);
  return found;
}
