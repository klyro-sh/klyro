/**
 * Reads the design tokens out of web/src/tokens.css's text, so the /design page
 * lists exactly what the file declares. Only the `:root {` block (the light set
 * and the scales) and the `:root[data-theme="dark"] {` block are read; the
 * `@media` dark block is kept equal to the latter by test/design.test.ts.
 */
export interface DesignToken {
  name: string;
  /** The heading comment the token sits under in `:root`, such as `Colour`; `Other` without one. */
  group: string;
  /** The value in `:root`, trimmed; `""` for a token declared only in the dark block. */
  light: string;
  /** The value in the dark block, or the light value where the dark block has none. */
  dark: string;
}

const DARK_SELECTOR = ':root[data-theme="dark"]';

/** The body of the first block whose selector is exactly `selector`, or "" when there is none. */
function blockBody(css: string, selector: string): string {
  const open = `${selector} {`;
  const start = css.indexOf(open);
  if (start < 0) return "";
  const end = css.indexOf("}", start);
  return css.slice(start + open.length, end < 0 ? undefined : end);
}

/** Each custom property declared in a block body, in order, with the last comment before it. */
function declarations(body: string): Array<{ name: string; value: string; comment: string | undefined }> {
  const found: Array<{ name: string; value: string; comment: string | undefined }> = [];
  let comment: string | undefined;
  for (const m of body.matchAll(/\/\*([\s\S]*?)\*\/|([\w-]+)\s*:\s*([^;]*);/g)) {
    if (m[1] !== undefined) {
      comment = m[1];
      continue;
    }
    const name = m[2] ?? "";
    if (name.startsWith("--")) found.push({ name, value: (m[3] ?? "").trim(), comment });
  }
  return found;
}

/** A heading comment's group: its text up to the first `:` or `.`, as in `Colour: the light set.` */
function groupOf(comment: string | undefined): string {
  if (comment === undefined) return "Other";
  const text = comment.trim().split(/[:.]/)[0]?.trim() ?? "";
  return text === "" ? "Other" : text;
}

/** Every token in tokens.css, in file order: the `:root` ones, then any only the dark block declares. */
export function parseTokens(css: string): DesignToken[] {
  const dark = new Map(declarations(blockBody(css, DARK_SELECTOR)).map((d) => [d.name, d.value]));
  const tokens: DesignToken[] = declarations(blockBody(css, ":root")).map((d) => ({
    name: d.name,
    group: groupOf(d.comment),
    light: d.value,
    dark: dark.get(d.name) ?? d.value,
  }));
  const known = new Set(tokens.map((t) => t.name));
  for (const [name, value] of dark) if (!known.has(name)) tokens.push({ name, group: "Other", light: "", dark: value });
  return tokens;
}

/** The CSS Color 4 named colours; test/design-rules.ts keeps the same list for the literal rule. */
const NAMED_COLOURS = new Set(
  (
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue " +
    "chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey " +
    "darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray " +
    "darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen " +
    "fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki " +
    "lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen " +
    "lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime " +
    "limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue " +
    "mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive " +
    "olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum " +
    "powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue " +
    "slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke " +
    "yellow yellowgreen"
  ).split(" "),
);

/** Whether a value is a colour: `#hex`, `rgb(`, `rgba(`, `hsl(`, `hsla(` or a named colour. */
export function isColour(value: string): boolean {
  const v = value.trim().toLowerCase();
  return /^#[0-9a-f]{3,8}$/.test(v) || /^(rgba?|hsla?)\(/.test(v) || NAMED_COLOURS.has(v);
}

/** The groups whose every token has a sample; Layers has none, and Other only for a colour. */
const SAMPLED_GROUPS = new Set(["Colour", "Spacing", "Type", "Radius", "Elevation"]);

/** Whether the page shows a sample for this token, through its `.sample--<name>` class in views/design.css. */
export function hasSample(token: DesignToken): boolean {
  if (SAMPLED_GROUPS.has(token.group)) return true;
  return token.group === "Other" && isColour(token.light);
}

/** The class of a token's sample: `.sample` and the token's name, as in `sample--bg`. */
export function sampleClass(token: DesignToken): string {
  return `sample${token.name}`;
}
