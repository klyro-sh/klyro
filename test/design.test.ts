import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { MIN_COLS } from "../web/src/views/terminal/min-cols.js";
import { themeScriptOrderProblem } from "../web/theme-order.js";
import { contrast, CSS_NAMED_COLOURS, cssViolations, dropdownTags, remoteHtmlUrls, remoteUrls, tsxStyleViolations } from "./design-rules.js";

const ROOT = join(import.meta.dirname, "..");
const WEB_SRC = join(ROOT, "web", "src");

async function filesUnder(dir: string, ext: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((e) => e.isFile() && e.name.endsWith(ext)).map((e) => join(e.parentPath, e.name));
}

/** The custom properties a block declares, by the block's selector as written. */
function block(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no ${selector} block in tokens.css`);
  const body = css.slice(start + selector.length + 2, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1] ?? "", (m[2] ?? "").trim()]));
}

describe("design tokens", async () => {
  const tokens = await readFile(join(WEB_SRC, "tokens.css"), "utf8");
  const light = block(tokens, ":root");
  const darkSwitch = block(tokens, ':root[data-theme="dark"]');
  const media = tokens.slice(tokens.indexOf("@media (prefers-color-scheme: dark)"));
  const darkOs = block(media, ':root:not([data-theme="light"])');
  const dark = { ...light, ...darkSwitch };

  it("defines every token the design names", () => {
    const names = [
      ...["--bg", "--panel", "--text", "--muted", "--line", "--control-edge", "--accent", "--accent-text", "--accent-soft"],
      ...["--good", "--good-soft", "--warn", "--warn-soft", "--bad", "--bad-soft", "--knob", "--term-bg", "--term-fg"],
      ...Array.from({ length: 8 }, (_, i) => `--space-${i + 1}`),
      ...["--text-xs", "--text-sm", "--text-md", "--text-lg", "--text-xl", "--font-sans", "--font-mono"],
      ...["--radius-sm", "--radius", "--radius-lg", "--shadow-1", "--shadow-2", "--z-base", "--z-sticky", "--z-dialog", "--z-toast"],
    ];
    expect(names.filter((n) => light[n] === undefined)).toEqual([]);
  });

  // The look klyro-sh/klyro#448 set: each colour's light and dark value.
  const COLOURS: Array<[string, string, string]> = [
    ["--bg", "#ffffff", "#15181b"],
    ["--panel", "#f7f7f4", "#1d2125"],
    ["--text", "#151515", "#eceff1"],
    ["--muted", "#565652", "#a9b1b9"],
    ["--line", "#e3e3df", "#2c3237"],
    ["--control-edge", "#85857f", "#6f7881"],
    ["--accent", "#151515", "#ffd02e"],
    ["--accent-text", "#ffffff", "#151515"],
    ["--accent-soft", "#fff1bd", "#39331a"],
    ["--good", "#1d6b3e", "#7fd6a2"],
    ["--good-soft", "#e6f2ea", "#1a3325"],
    ["--warn", "#8a5a00", "#ffd02e"],
    ["--warn-soft", "#fff6dc", "#39331a"],
    ["--bad", "#a8321a", "#ff9e8c"],
    ["--bad-soft", "#fceae4", "#3a2320"],
    ["--knob", "#ffffff", "#15181b"],
    ["--term-bg", "#f7f7f4", "#1d2125"],
    ["--term-fg", "#151515", "#eceff1"],
    ["--hover", "#f6f6f3", "#1d2125"],
    ["--warn-edge", "#d9a400", "#a9862a"],
    ["--side", "#ffd02e", "#1d2125"],
    ["--side-text", "#151515", "#e8ebed"],
    ["--side-current", "#151515", "#ffd02e"],
    ["--side-current-text", "#ffd02e", "#151515"],
    ["--side-hover", "#ffe07a", "#2a3036"],
    ["--side-line", "#c79d0b", "#343a40"],
  ];
  const SCALES: Record<string, string> = {
    "--space-1": "2px",
    "--space-2": "4px",
    "--space-3": "6px",
    "--space-4": "8px",
    "--space-5": "12px",
    "--space-6": "16px",
    "--space-7": "20px",
    "--space-8": "32px",
    "--text-xs": "13px",
    "--text-sm": "13.5px",
    "--text-md": "14.5px",
    "--text-lead": "16px",
    "--text-lg": "16px",
    "--text-panel": "20px",
    "--text-xl": "24px",
    "--text-decision": "27px",
    "--weight-strong": "600",
    "--weight-section": "700",
    "--weight-heading": "750",
    "--width-heading": "108%",
    "--width-decision": "106%",
    "--leading-body": "1.45",
    "--leading-lead": "1.55",
    "--radius-sm": "8px",
    "--radius-row": "10px",
    "--radius": "12px",
    "--radius-lg": "14px",
    "--radius-full": "999px",
    "--control-height": "40px",
    "--side-width": "208px",
    "--side-link-height": "38px",
    "--read-width": "45rem",
    "--row-width": "80rem",
    "--safe-bottom": "env(safe-area-inset-bottom, 0px)",
    "--safe-left": "env(safe-area-inset-left, 0px)",
    "--safe-right": "env(safe-area-inset-right, 0px)",
  };

  it("holds the exact light and dark value of every colour", () => {
    expect(COLOURS.map(([name]) => [name, light[name], darkSwitch[name]])).toEqual(COLOURS);
  });

  it("holds the exact spacing, type, radius and size values, the same in both themes", () => {
    expect(Object.fromEntries(Object.keys(SCALES).map((name) => [name, light[name]]))).toEqual(SCALES);
    expect(Object.keys(SCALES).filter((name) => darkSwitch[name] !== undefined)).toEqual([]);
    expect(light["--font-sans"]).toBe('"Archivo", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif');
    expect(light["--font-mono"]).toBe('ui-monospace, "SF Mono", Menlo, Consolas, monospace');
  });

  it("makes controls 46px high up to 720px wide, after the light set", () => {
    const at = tokens.indexOf("@media (max-width: 720px)");
    expect(at).toBeGreaterThan(tokens.indexOf("}", tokens.indexOf(":root {")));
    expect(block(tokens.slice(at), "  :root")).toEqual({ "--control-height": "46px" });
  });

  it("gives the dark set the same values on the switch and on the OS", () => {
    expect(darkOs).toEqual(darkSwitch);
  });

  it("sets color-scheme for each theme", () => {
    expect(tokens).toMatch(/:root \{[^}]*color-scheme: light dark;/);
    expect(tokens).toMatch(/:root\[data-theme="light"\] \{\s*color-scheme: light;/);
    expect(tokens).toMatch(/:root\[data-theme="dark"\] \{\s*color-scheme: dark;/);
  });

  const TEXT: Array<[string, string]> = [
    ...["--text", "--muted", "--accent", "--good", "--warn", "--bad"].flatMap((fg): Array<[string, string]> => [
      [fg, "--bg"],
      [fg, "--panel"],
      [fg, "--hover"],
    ]),
    ["--text", "--accent-soft"],
    ["--muted", "--accent-soft"],
    ["--text", "--warn-soft"],
    ["--muted", "--warn-soft"],
    ["--text", "--bad-soft"],
    // A secondary button in a banner.
    ["--accent", "--bad-soft"],
    ["--side-text", "--side"],
    ["--side-text", "--side-hover"],
    ["--side-current-text", "--side-current"],
    ["--accent", "--accent-soft"],
    ["--good", "--good-soft"],
    ["--warn", "--warn-soft"],
    ["--bad", "--bad-soft"],
    // A badge in a chosen row.
    ["--good", "--accent-soft"],
    ["--warn", "--accent-soft"],
    ["--bad", "--accent-soft"],
    ["--term-fg", "--term-bg"],
    ["--accent-text", "--accent"],
  ];
  const CONTROLS: Array<[string, string]> = [
    ["--control-edge", "--panel"],
    ["--control-edge", "--bg"],
    // The toggle's knob on its track, off (--control-edge) and on (--accent).
    ["--knob", "--control-edge"],
    ["--knob", "--accent"],
    // The focus outline.
    ["--accent", "--bg"],
    ["--accent", "--panel"],
  ];

  for (const [name, set] of [
    ["light", light],
    ["dark", dark],
  ] as const) {
    it(`meets WCAG AA in the ${name} theme`, () => {
      const ratio = (a: string, b: string) => contrast(set[a] ?? "", set[b] ?? "");
      const failing = [
        ...TEXT.filter(([a, b]) => ratio(a, b) < 4.5).map(([a, b]) => `${a} on ${b}: ${ratio(a, b).toFixed(2)} < 4.5`),
        ...CONTROLS.filter(([a, b]) => ratio(a, b) < 3).map(([a, b]) => `${a} on ${b}: ${ratio(a, b).toFixed(2)} < 3`),
      ];
      expect(failing).toEqual([]);
    });
  }

  it("computes the WCAG ratio", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });

  it("refuses a colour it cannot read, so no pair passes unchecked", () => {
    for (const unread of ["rgb(200 200 200)", "grey", "#abcd", "#11223344", ""]) expect(() => contrast(unread, "#ffffff")).toThrow(/not a #rgb or #rrggbb colour/);
    expect(contrast("#fff", "#000")).toBeCloseTo(21, 5);
  });
});

describe("the literal rule", () => {
  it("finds no literal in any stylesheet under web/src but tokens.css", async () => {
    const files = (await filesUnder(WEB_SRC, ".css")).filter((f) => !f.endsWith(`${join("web", "src", "tokens.css")}`));
    expect(files.length).toBeGreaterThan(1);
    const found = (await Promise.all(files.map(async (f) => cssViolations(await readFile(f, "utf8"), relative(ROOT, f))))).flat();
    expect(found.map((v) => `${v.file}:${v.line} ${v.property}: ${v.why}`)).toEqual([]);
  });

  it("finds no style attribute that sets a colour or size in a component", async () => {
    const files = await filesUnder(WEB_SRC, ".tsx");
    const found = (await Promise.all(files.map(async (f) => tsxStyleViolations(await readFile(f, "utf8"), relative(ROOT, f))))).flat();
    expect(found).toEqual([]);
  });

  it("reports each kind of violation with its file, line and property", () => {
    const css = [
      ":root { font: 15px/1.5 system-ui; }",
      ".a { color: #fff; }",
      ".b { background: rgba(0, 0, 0, 0.5); }",
      ".c { border-color: hsl(0 0% 50%); }",
      ".d { color: rebeccapurple; }",
      ".e { padding: 4px var(--space-2); }",
      ".f { margin-top: 1rem; }",
      ".g { gap: 0.5rem; }",
      ".h { font-size: 13px; }",
      ".i { border-radius: 8px; }",
      ".j { box-shadow: 0 1px 2px var(--line); }",
      ".k { z-index: 5; }",
      ".l { row-gap: 2px; column-gap: 3px; }",
      ".m { margin: calc(1rem + var(--space-1)); }",
      ".ok { color: var(--text); background: transparent; border-color: currentColor; fill: inherit; padding: 0 auto; margin: calc(var(--space-8) * 1.5); font: var(--text-md)/1.5 var(--font-sans); z-index: var(--z-dialog); }",
    ].join("\n");
    const found = cssViolations(css, "x.css").map((v) => `${v.line} ${v.property}`);
    expect(found).toEqual([
      "1 font",
      "2 color",
      "3 background",
      "4 border-color",
      "5 color",
      "6 padding",
      "7 margin-top",
      "8 gap",
      "9 font-size",
      "10 border-radius",
      "11 box-shadow",
      "12 z-index",
      "13 row-gap",
      "13 column-gap",
      "14 margin",
    ]);
    expect(cssViolations(css, "x.css")[0]?.file).toBe("x.css");
  });

  it("accepts the word inset in box-shadow alone, and no literal length after it", () => {
    const css = [
      ".ok { box-shadow: inset var(--space-2) 0 0 var(--accent); }",
      ".a { margin: inset var(--space-2); }",
      ".b { box-shadow: inset 4px 0 0 var(--accent); }",
    ].join("\n");
    expect(cssViolations(css, "x.css").map((v) => `${v.line} ${v.property}: ${v.why}`)).toEqual(["2 margin: not a token: inset", "3 box-shadow: not a token: 4px"]);
  });

  it("refuses a literal font-weight and font-stretch, except in @font-face and the keywords normal and inherit", () => {
    const css = [
      ".a { font-weight: 600; }",
      ".b { font-weight: bold }",
      ".c { font-stretch: 108%; }",
      ".d { font-stretch: condensed; }",
      ".e { font: bold var(--text-md) var(--font-sans); }",
      ".f { font-weight: none; }",
      '@font-face { font-family: "X"; font-weight: 100 900; font-stretch: 62% 125% }',
      ".g { font-weight: 700; }",
      "@media print { .h { font-stretch: 90%; } }",
      ".ok { font-weight: var(--weight-strong); font-stretch: var(--width-heading); line-height: 1.2; }",
      ".i { font: 600 var(--text-md) var(--font-sans); }",
      ".j { font: italic 700 14px/1.5 Arial; }",
      ".k { font: 14px Arial; }",
      ".ok { font-weight: normal; font-stretch: inherit; }",
    ].join("\n");
    expect(cssViolations(css, "x.css").map((v) => `${v.line} ${v.property}: ${v.why}`)).toEqual([
      "1 font-weight: not a token: 600",
      "2 font-weight: not a token: bold",
      "3 font-stretch: not a token: 108%",
      "4 font-stretch: not a token: condensed",
      "5 font: not a token: bold",
      "6 font-weight: not a token: none",
      "8 font-weight: not a token: 700",
      "9 font-stretch: not a token: 90%",
      "11 font: not a token: 600",
      "12 font: not a token: 700",
      "12 font: font size is not a token",
      "13 font: font size is not a token",
    ]);
  });

  it("refuses a system colour outside @media (forced-colors: active), and allows it inside", () => {
    const css = [
      ".a { color: Highlight; }",
      ".b { border: 1px solid buttontext }",
      "@media (forced-colors: active) { .ok { outline: 2px solid Highlight } .ok { color: CanvasText; } }",
      ".c { background: Canvas; }",
      "@media (forced-colors: none) { .d { color: LinkText; } }",
      "@media (max-width: 720px) { @media (forced-colors: active) { .ok { color: Mark; } } .e { color: Mark; } }",
      ".ok { color: var(--highlight); animation-name: field-in; }",
      ".ok { grid-area: field; animation-name: highlight; view-transition-name: mark; background: url(canvas.png); }",
      ".f { box-shadow: 0 0 0 1px ButtonBorder; }",
    ].join("\n");
    expect(cssViolations(css, "x.css").map((v) => `${v.line} ${v.property}: ${v.why}`)).toEqual([
      "1 color: system colour Highlight outside @media (forced-colors: active)",
      "2 border: system colour buttontext outside @media (forced-colors: active)",
      "4 background: system colour Canvas outside @media (forced-colors: active)",
      "5 color: system colour LinkText outside @media (forced-colors: active)",
      "6 color: system colour Mark outside @media (forced-colors: active)",
      "9 box-shadow: system colour ButtonBorder outside @media (forced-colors: active)",
      "9 box-shadow: not a token: 1px ButtonBorder",
    ]);
  });

  it("knows the named colours but not the allowed keywords", () => {
    expect(CSS_NAMED_COLOURS).toContain("rebeccapurple");
    expect(CSS_NAMED_COLOURS).toHaveLength(148);
    for (const keyword of ["transparent", "currentcolor", "inherit"]) expect(CSS_NAMED_COLOURS).not.toContain(keyword);
  });

  it("reports a style attribute that sets a colour or size", () => {
    const tsx = ['<div style={{ color: "red" }} />', "<p>fine</p>", "<span style={{ fontSize: 13, marginTop: 4 }} />", "<i style={{ display: \"none\" }} />"].join("\n");
    expect(tsxStyleViolations(tsx, "x.tsx").map((v) => `${v.line} ${v.property}`)).toEqual(["1 color", "3 fontSize, marginTop"]);
  });

  it("gives the live terminal's box its font from the tokens", async () => {
    // LiveTerminal reads this box's computed font for xterm; LiveTerminal.theme.test.tsx copies these two lines.
    const css = await readFile(join(WEB_SRC, "views", "terminal", "terminal.css"), "utf8");
    const rule = /^\.terminal-screen \{([^}]*)\}/m.exec(css)?.[1] ?? "";
    expect(rule).toContain("font-family: var(--font-mono);");
    expect(rule).toContain("font-size: var(--text-sm);");
    expect(css).toContain(`min-width: calc(${MIN_COLS + 1}ch + `);
    // The width leaves room for the padding on both sides, so the two take the same token.
    const padding = /^var\(--space-\d+\)$/.exec(declsFor(css, ".terminal-fit > .xterm").padding ?? "")?.[0];
    expect(padding).toBeDefined();
    expect(declsFor(css, ".terminal-fit")["min-width"]).toBe(`calc(${MIN_COLS + 1}ch + 2 * ${padding} + 14px)`);
    const phone = css.slice(css.lastIndexOf("@media (max-width: 720px)"));
    expect(phone).toContain(".terminal-screen, .terminal-plain { font-size: var(--text-xs); }");
  });

  it("leaves no use of the old --mono name", async () => {
    const files = [...(await filesUnder(WEB_SRC, ".css")), ...(await filesUnder(WEB_SRC, ".tsx")), ...(await filesUnder(WEB_SRC, ".ts"))];
    const users = [];
    for (const f of files) if (/var\(--mono\)/.test(await readFile(f, "utf8"))) users.push(relative(ROOT, f));
    expect(users).toEqual([]);
  });
});

describe("a dropdown", () => {
  it("is found by its class k-select, and never by the browser's tag, in the web app and its checks", async () => {
    const files = (await Promise.all([WEB_SRC, join(ROOT, "web", "e2e")].flatMap((dir) => [filesUnder(dir, ".ts"), filesUnder(dir, ".tsx")]))).flat().map((f) => relative(ROOT, f));
    for (const file of ["web/src/components/select.tsx", "web/src/test-select.ts", "web/e2e/select.ts"]) expect(files).toContain(file);
    const found = await Promise.all(files.map(async (f) => dropdownTags(await readFile(join(ROOT, f), "utf8"), f)));
    expect(found.flat()).toEqual([]);
  });

  /** Each line of a text with the browser's own dropdown in it, whatever the file is: a comment or a stylesheet too. */
  const nativeDropdowns = (text: string) => text.split("\n").flatMap((line, i) => (/<select\b/.test(line) ? [i + 1] : []));

  it("is never the browser's own, in any file under web/src", async () => {
    const entries = await readdir(WEB_SRC, { withFileTypes: true, recursive: true });
    const files = entries.filter((e) => e.isFile() && !e.name.endsWith(".woff2")).map((e) => join(e.parentPath, e.name));
    expect(files.length).toBeGreaterThan(100);
    const found = await Promise.all(files.map(async (f) => nativeDropdowns(await readFile(f, "utf8")).map((line) => `${relative(ROOT, f)}:${line}`)));
    expect(found.flat()).toEqual([]);
    expect(nativeDropdowns("<Select />\n<select>\n// a <select value={x} />\n<selection>")).toEqual([2, 3]);
  });

  it("has no rule for the tag in styles.css", async () => {
    const styles = await readFile(join(WEB_SRC, "styles.css"), "utf8");
    expect(rules(styles).flatMap((r) => r.selectors).filter((s) => /(^|[\s>+~(])select\b/.test(s))).toEqual([]);
  });

  it.each([
    'const PICKER = ".now-picker select";',
    'const LIST = ["a[href]", "form.x select"];',
    'find("input, select");',
    'find("select, textarea");',
    'find("dialog :is(button, select)");',
    'find("dialog[open] :is(button, input, select, textarea)");',
    'find("select:not([disabled])");',
    'find("select[name=x] > option");',
    'find("label>select");',
    'find("optgroup + option");',
    'find(".row:has(select)");',
    'find("li:nth-child(2) > select");',
    'find("tr:nth-child(odd) select");',
    'find("li:nth-child(-n+3) select");',
    "find('.row:text-is(Pick) select');",
    'find("li:not(:nth-child(2 of .x:is(p, b))) select");',
    'find("#a\\\\:b select");',
    'find("x-row > select");',
    'find("* select");',
    'find("INPUT, SELECT");',
    'find(".row SELECT");',
    "find('[data-setting=\"a b\"] select');",
    "find('.row:text-is(\"Pick one.\") select');",
    "find(`[data-setting=\"${key}\"] select`);",
    "find(`${ROW} option`);",
    "find(`#${id}\n  select`);",
    'expect(el.tagName).toBe("SELECT");',
    'if (el.tagName === "OPTION") go();',
    "layOut(`<main><select ${box}></select></main>`);",
    "const el = <select />;",
    "const el = <p><option value={1}>One</option></p>;",
  ])("is named by its tag in %s", (source) => {
    expect(dropdownTags(source, "a.tsx")).toHaveLength(1);
  });

  it.each([
    'find(".k-select");',
    'find("input, .k-select, textarea");',
    'find(".inbox-select");',
    'find("[data-option]");',
    'find("button[data-option]");',
    "find('[data-kind=\"select\"] button');",
    "find('button:text-is(\"Choose an option\")');",
    'const field = { kind: "select", name: "option" };',
    'it("shows no runtime select before the roles have loaded", go);',
    'const title = "Choose an option";',
    'const title = "Pick a select, or type.";',
    'const label = "Pick a select";',
    'const label = "Menu option";',
    'const label = "1 option";',
    'const label = "option 2";',
    "const title = `Choose an option in ${name}`;",
    "// find(\"input, select\")",
    "const { options, select } = { options: 1, select: 2 };",
    "const el = <Select options={options} />;",
  ])("is not named by its tag in %s", (source) => {
    expect(dropdownTags(source, "a.tsx")).toEqual([]);
  });

  it("is reported with its file, line and text", () => {
    expect(dropdownTags('const a = 1;\nconst b = "input, select";\nconst c = <select />;', "web/src/a.tsx")).toEqual(["web/src/a.tsx:2 a selector: input, select", "web/src/a.tsx:3 an element: <select"]);
  });

  it("is refused in a file that does not parse, so none passes unread", () => {
    expect(() => dropdownTags("const = ;", "a.ts")).toThrow("a.ts does not parse");
  });
});

describe("the font", () => {
  it("is the pinned Archivo file, with its licence beside it", async () => {
    const font = await readFile(join(WEB_SRC, "fonts", "archivo-latin.woff2"));
    expect(createHash("sha256").update(font).digest("hex")).toBe("e3a28eade21a900c7155a247757f4b2834c07bb7ef07ad7efa55cebaac1e8f5e");
    expect(await readFile(join(WEB_SRC, "fonts", "OFL.txt"), "utf8")).toContain("SIL Open Font License, Version 1.1");
    const css = await readFile(join(WEB_SRC, "fonts.css"), "utf8");
    expect(css.match(/@font-face/g)).toHaveLength(1);
    expect(css).toContain('url("./fonts/archivo-latin.woff2")');
  });

  it("comes from Klyro itself: no stylesheet names another origin", async () => {
    const files = await filesUnder(join(ROOT, "web"), ".css");
    expect(files.length).toBeGreaterThan(5);
    const found: string[] = [];
    for (const f of files) for (const url of remoteUrls(await readFile(f, "utf8"))) found.push(`${relative(ROOT, f)}: ${url}`);
    expect(found).toEqual([]);
    const sample = [
      '@import "https://fonts.example/a.css";',
      "@import '//fonts.example/b.css';",
      "@import url(http://fonts.example/c.css);",
      'a { src: url( "//fonts.example/d.woff2" ); }',
      "a { src: url(//fonts.example/e.woff2); }",
      "a { src: url(data:font/woff2;base64,AA==); }",
      "a { src: url('ht\\74ps://fonts.example/f.woff2'); }",
      'a { src: url("./fonts/ok.woff2") format("woff2"); background: url(/ok.png); }',
      "/* url(https://ok.example) */ @import './ok.css';",
    ].join("\n");
    expect(remoteUrls(sample)).toHaveLength(7);
  });

  it("comes from Klyro itself: the page links nothing from another origin", async () => {
    expect(remoteHtmlUrls(await readFile(join(ROOT, "web", "index.html"), "utf8"))).toEqual([]);
    const sample = [
      '<link rel="stylesheet" href="https://fonts.example/a.css">',
      "<link rel=preload as=font href=//fonts.example/b.woff2>",
      "<script src='http://fonts.example/c.js'></script>",
      "<style>a { src: url(//fonts.example/d.woff2); }</style>",
      '<!-- <link href="https://ok.example"> --><link rel="icon" href="/icon.png"><script type="module" src="/src/main.tsx"></script>',
    ].join("\n");
    expect(remoteHtmlUrls(sample)).toHaveLength(4);
    // A comment hides only itself: over lines, and never the link between two of them or one after a comment left open.
    expect(remoteHtmlUrls('<!-- a\n<img src="//no.example/1.png">\n--><img src="//bad.example/2.png"><!-- b --><img src="//bad.example/3.png">')).toEqual(["//bad.example/2.png", "//bad.example/3.png"]);
    expect(remoteHtmlUrls('<!-- open <img src="//bad.example/4.png">')).toEqual(["//bad.example/4.png"]);
  });
});

describe("the theme script", async () => {
  const script = await readFile(join(ROOT, "web", "public", "theme.js"), "utf8");

  /** Runs theme.js against a stubbed localStorage and <html>, and answers the data-theme it left. */
  function run(getItem: (key: string) => string | null): string | undefined {
    const attributes = new Map<string, string>();
    const documentElement = { setAttribute: (k: string, v: string) => attributes.set(k, v) };
    runInNewContext(script, { localStorage: { getItem }, document: { documentElement } });
    return attributes.get("data-theme");
  }

  it("applies only light or dark, and follows the OS for anything else", () => {
    const stored = (value: string | null) => (key: string) => (key === "klyro.theme" ? value : null);
    expect(run(stored("light"))).toBe("light");
    expect(run(stored("dark"))).toBe("dark");
    expect(run(stored("system"))).toBeUndefined();
    expect(run(stored('dark" onload="x'))).toBeUndefined();
    expect(run(stored(null))).toBeUndefined();
    expect(
      run(() => {
        throw new Error("storage is off");
      }),
    ).toBeUndefined();
  });

  it("loads from <head> before every stylesheet and module script", async () => {
    const html = await readFile(join(ROOT, "web", "index.html"), "utf8");
    expect(themeScriptOrderProblem(html)).toBeUndefined();
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
  });

  it("tells a page where the theme script comes too late", () => {
    const head = (inner: string) => `<html><head>${inner}</head><body></body></html>`;
    expect(themeScriptOrderProblem(head('<link rel="stylesheet" href="/a.css"><script src="/theme.js"></script>'))).toBe("a stylesheet loads before /theme.js");
    expect(themeScriptOrderProblem(head('<script type="module" src="/a.js"></script><script src="/theme.js"></script>'))).toBe("a module script loads before /theme.js");
    expect(themeScriptOrderProblem(head(""))).toBe('no plain <script src="/theme.js"></script>');
    expect(themeScriptOrderProblem('<html><head></head><body><script src="/theme.js"></script></body></html>')).toBe("/theme.js is not in <head>");
  });
});

/** A stylesheet's rules: each selector as written, with its declarations by property. */
function rules(css: string): Array<{ selectors: string[]; decls: Record<string, string> }> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...text.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({
    selectors: (m[1] ?? "").split(",").map((s) => s.trim()),
    decls: Object.fromEntries(
      (m[2] ?? "")
        .split(";")
        .map((d) => d.trim())
        .filter((d) => d.includes(":"))
        .map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]),
    ),
  }));
}

/** The declarations of every rule that names `selector`, merged in order. */
function declsFor(css: string, selector: string): Record<string, string> {
  return Object.assign({}, ...rules(css).filter((r) => r.selectors.includes(selector)).map((r) => r.decls)) as Record<string, string>;
}

/** Docs/design.md "Components", rule 10: no width, min-width or flex-basis over 20rem or 300px, and no unit but rem, px and %. */
function widthViolations(css: string): string[] {
  const found: string[] = [];
  for (const rule of rules(css)) {
    for (const [property, value] of Object.entries(rule.decls)) {
      if (!["width", "min-width", "flex-basis"].includes(property)) continue;
      for (const [, n, unit] of value.matchAll(/(-?\d*\.?\d+)([a-z%]*)/gi)) {
        const amount = Number(n);
        const u = (unit ?? "").toLowerCase();
        if (u === "%" || (u === "" && amount === 0)) continue;
        if (u === "rem" && amount <= 20) continue;
        if (u === "px" && amount <= 300) continue;
        found.push(`${rule.selectors.join(", ")} ${property}: ${value}`);
        break;
      }
    }
  }
  return found;
}

/**
 * What the other rules here cannot read: a hover, focus or width set inside an @media block, whose
 * first rule `rules` takes for the block's own declarations. As "@media <query>: <what>".
 */
function mediaViolations(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: string[] = [];
  for (let at = text.search(/@media\b/i); at >= 0; ) {
    const open = text.indexOf("{", at);
    let end = open + 1;
    for (let depth = 1; depth > 0 && end < text.length; end++) depth += text[end] === "{" ? 1 : text[end] === "}" ? -1 : 0;
    const query = text.slice(at, open).trim();
    for (const m of text.slice(open + 1, end).matchAll(/:(?:hover|focus-visible|focus)(?![\w-])|(?<![\w(-])(?:min-width|width|flex-basis)(?=\s*:)/gi)) found.push(`${query}: ${m[0]}`);
    const next = text.slice(end).search(/@media\b/i);
    at = next < 0 ? -1 : end + next;
  }
  return found;
}

/** The opening tag that starts at `start`, up to the `>` outside any `{...}`, so an arrow's `=>` inside a prop does not end it. */
function openingTag(source: string, start: number): string {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === ">" && depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

/** Docs/design.md "Components", rules 9 and 11, over one component source. */
function componentSafetyViolations(source: string, file: string): string[] {
  const found: string[] = [];
  const line = (index: number) => source.slice(0, index).split("\n").length;
  for (const m of source.matchAll(/<(div|span)\b/g)) {
    if (/\bonClick=/.test(openingTag(source, m.index))) found.push(`${file}:${line(m.index)} onClick on a div or span`);
  }
  const checks: Array<[RegExp, string]> = [
    [/\btabIndex=(\{\s*-|"-)/g, "a negative tabIndex"],
    [/style=\{\{/g, "a style attribute"],
    [/setAttribute\(\s*["'`]style["'`]/g, "a style attribute"],
    [/dangerouslySetInnerHTML/g, "dangerouslySetInnerHTML"],
    [/\b(href|src)=/g, "an href or src attribute"],
  ];
  for (const [pattern, why] of checks) {
    for (const m of source.matchAll(pattern)) {
      // The one link of LinkRow and of LinkButton, whose address linkTarget checked.
      if ((file === "link-row.tsx" || file === "button.tsx") && source.startsWith("href={target.href}", m.index)) continue;
      found.push(`${file}:${line(m.index)} ${why}`);
    }
  }
  // Tabs' roving tabindex computes -1; only tabs.tsx may, and never as a literal.
  if (file !== "tabs.tsx") {
    for (const m of source.matchAll(/\btabIndex=\{(?!\s*-)[^}]*-\s*\d/g)) found.push(`${file}:${line(m.index)} a negative tabIndex`);
  }
  // Only menu.tsx and select.tsx write a style, and only the top and left placePopover computes, and in select.tsx the min-width, in px. Tests render nothing, so they may read a style.
  for (const m of file.endsWith(".test.tsx") ? [] : source.matchAll(/\.style\./g)) {
    const rest = source.slice(m.index);
    if (file === "menu.tsx" && /^\.style\.setProperty\("(top|left)", /.test(rest)) continue;
    if (file === "select.tsx" && /^\.style\.setProperty\("(top|left|min-width)", `\$\{[^`]*\}px`\);/.test(rest)) continue;
    found.push(`${file}:${line(m.index)} a style write other than top or left`);
  }
  return found;
}

/**
 * Docs/design.md "Components", rule 7: each selector with :hover, :focus-visible or :focus,
 * whose rule does not also name its .k-demo-hover or .k-demo-focus twin (the selector
 * without the pseudo-class), as "<selector>: no <twin>".
 */
function missingDemoTwins(css: string): string[] {
  const found: string[] = [];
  for (const rule of rules(css)) {
    for (const selector of rule.selectors) {
      if (selector.startsWith(".k-demo-")) continue;
      const twins: string[] = [];
      if (selector.includes(":hover")) twins.push(`.k-demo-hover ${selector.replaceAll(":hover", "")}`);
      // :focus-visible first, so stripping :focus does not leave "-visible" behind.
      const unfocused = selector.replaceAll(":focus-visible", "").replace(/:focus(?![\w-])/g, "");
      if (unfocused !== selector) twins.push(`.k-demo-focus ${unfocused}`);
      for (const twin of twins) if (!rule.selectors.includes(twin)) found.push(`${selector}: no ${twin}`);
    }
  }
  return found;
}

/** The body of the first @media block for `query` in a stylesheet. */
function mediaBody(css: string, query: string): string {
  const start = css.indexOf(`@media (${query}) {`);
  if (start < 0) throw new Error(`no @media (${query})`);
  const open = css.indexOf("{", start) + 1;
  let end = open;
  for (let depth = 1; depth > 0 && end < css.length; end++) depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
  return css.slice(open, end - 1);
}

/** Every block of `query`, each with where it stands in the file. */
function mediaBlocks(css: string, query: string): Array<{ at: number; body: string }> {
  const blocks: Array<{ at: number; body: string }> = [];
  for (let at = css.indexOf(`@media (${query}) {`); at >= 0; at = css.indexOf(`@media (${query}) {`, at + 1)) blocks.push({ at, body: mediaBody(css.slice(at), query) });
  return blocks;
}

describe("what a thumb hits and what iOS does not zoom into, up to 720px", () => {
  const HIGH = { "min-height": "var(--control-height)" };
  const LEAD = { "font-size": "var(--text-lead)" };
  /** File, selector, what it must get, and the start of the rule it changes, which must stand before the block. */
  const FIXES: Array<[file: string, selector: string, wanted: Record<string, string>, after: string]> = [
    ["components/components.css", ".k-tab", HIGH, ".k-tab {"],
    ["components/components.css", ".k-label:has(> .k-checkbox)", HIGH, ".k-label {"],
    ["components/components.css", ".k-label:has(> .k-toggle)", HIGH, ".k-label {"],
    ["components/components.css", ".k-input", LEAD, ".k-input {"],
    ["components/components.css", ".k-select-option", { ...HIGH, ...LEAD }, ".k-select-option {"],
    ["styles.css", ".toggle", HIGH, ".toggle {"],
    ["styles.css", "input", LEAD, "input, textarea {"],
    ["styles.css", "textarea", LEAD, "input, textarea {"],
    ["styles.css", ".view .k-card > details > summary", HIGH, ".view .k-card > details > summary {"],
    ["related.css", ".related-bar a", HIGH, ".related-bar {"],
    ["views/memory.css", ".memory-details > summary", HIGH, ".memory-details"],
    ["views/health.css", ".health-list .pending > a", HIGH, ".health-list"],
    ["views/updates.css", ".updates-entry > .small > a", HIGH, ".updates-entry"],
    ["views/terminal/terminal.css", ".terminal-find input", LEAD, ".terminal-find input {"],
    ["views/terminal/terminal.css", ".terminal-find .k-button", HIGH, ".terminal-find {"],
  ];

  it.each(FIXES)("%s: %s", async (file, selector, wanted, after) => {
    const css = await readFile(join(WEB_SRC, file), "utf8");
    const block = mediaBlocks(css, "max-width: 720px").find(({ body }) => Object.entries(wanted).every(([property, value]) => declsFor(body, selector)[property] === value));
    expect(block, `${selector} in a 720px block`).toBeDefined();
    const rule = css.indexOf(after);
    expect(rule).toBeGreaterThanOrEqual(0);
    expect(block?.at).toBeGreaterThan(rule);
  });

  it("gives the label above a text field no height", async () => {
    for (const file of ["components/components.css", "styles.css"]) {
      const css = await readFile(join(WEB_SRC, file), "utf8");
      for (const selector of [".k-label", "label"]) expect(declsFor(css, selector)["min-height"], `${file} ${selector}`).toBeUndefined();
    }
  });
});

describe("a button without the page's own rules", () => {
  it("has no rule for a bare button in styles.css, so a ticket's card and a tab set what they need", async () => {
    const styles = await readFile(join(WEB_SRC, "styles.css"), "utf8");
    expect(rules(styles).flatMap((r) => r.selectors).filter((s) => /^button\b/.test(s))).toEqual([]);
    const now = await readFile(join(WEB_SRC, "views", "now", "now.css"), "utf8");
    expect(declsFor(now, ".now-ticket")).toMatchObject({ font: "inherit", cursor: "pointer", "min-height": "var(--control-height)" });
    expect(declsFor(now, ".now-ticket:focus-visible")).toEqual({ outline: "2px solid var(--accent)", "outline-offset": "2px" });
    expect(declsFor(await readFile(join(WEB_SRC, "components", "components.css"), "utf8"), ".k-tab")["border-radius"]).toBe("var(--radius-sm)");
  });

  /** Where the text from `from` first has one of `ends` outside every pair of braces, or its end. */
  const endOf = (text: string, from: number, ends: string): number => {
    let depth = 0;
    for (let i = from; i < text.length; i++) {
      const c = text[i] ?? "";
      if (depth === 0 && ends.includes(c)) return i;
      depth += c === "{" ? 1 : c === "}" ? -1 : 0;
    }
    return text.length;
  };
  /** The class lists each className in `text` can give, one per string in it; of a template, its text outside ${}. */
  const classLists = (text: string): string[][] =>
    [...text.matchAll(/\bclassName=/g)].flatMap((m) => {
      const from = m.index + m[0].length;
      const value = text[from] === "{" ? text.slice(from, endOf(text, from, " \n>/")) : (/^"[^"]*"/.exec(text.slice(from))?.[0] ?? "");
      const plain = value.replace(/`([^`]*)`/g, (_, inner: string) => `"${inner.replace(/\$\{[^}]*\}/g, " ")}"`);
      return [...plain.matchAll(/"([^"]*)"/g)].map((s) => (s[1] ?? "").split(/\s+/).filter((c) => c !== ""));
    });
  /** Each raw button's opening tag in a source where some class list, or no class, leaves the font, the cursor, the least height or the focus outline unset in `css`. */
  const bareButtons = (source: string, css: string): string[] => {
    const styled = (c: string) => {
      const own = declsFor(css, `.${c}`);
      return [own.font, own.cursor, own["min-height"], declsFor(css, `.${c}:focus-visible`).outline].every((value) => value !== undefined);
    };
    return [...source.matchAll(/<button\b/g)]
      .map((m) => source.slice(m.index, endOf(source, m.index, ">") + 1))
      .filter((tag) => {
        const lists = classLists(tag);
        return lists.length === 0 || !lists.every((list) => list.some(styled));
      });
  };
  const REMOVED = ["dialog", "dialog-buttons", "secondary", "small-button", "narrow", "attach", "table"];
  /** The classes styles.css had for the old dialog, buttons and tables, where a source still gives one to an element. */
  const removedClasses = (source: string): string[] => classLists(source).flat().filter((c) => REMOVED.includes(c));

  it("finds no raw button in a view without its own font, cursor, height and focus outline, and no class that is gone", async () => {
    const css = (await Promise.all((await filesUnder(WEB_SRC, ".css")).map((f) => readFile(f, "utf8")))).join("\n");
    const sources = (await filesUnder(WEB_SRC, ".tsx")).filter((f) => !f.endsWith(".test.tsx"));
    let raw = 0;
    for (const file of sources) {
      const source = await readFile(file, "utf8");
      expect(removedClasses(source), file).toEqual([]);
      // The components' own buttons take their classes from code; rule 7 of docs/design.md covers those.
      if (file.includes(join("web", "src", "components"))) continue;
      raw += source.split("<button").length - 1;
      expect(bareButtons(source, css), file).toEqual([]);
    }
    // The Board's cards: with none found, the check above proves nothing.
    expect(raw).toBeGreaterThan(0);
  });

  it("names a raw button with no class or one that sets too little, and a class that is gone", () => {
    const outline = "{ outline: 2px solid var(--accent); }";
    const css = `.a { font: inherit; cursor: pointer; min-height: 1px; }\n.a:focus-visible ${outline}\n.b { font: inherit; cursor: pointer; }\n.b:focus-visible ${outline}\n.c { font: inherit; cursor: pointer; min-height: 1px; }`;
    const bare = [
      '<button type="button">',
      '<button className="b">',
      '<button className="c">',
      // Only one of its two looks is styled.
      '<button className={x ? "a" : "b"}>',
      '<button onClick={() => { if (n > 1) go(); }}>',
      '<button className={`b ${x ? "y" : "z"} d`}>',
    ];
    for (const tag of bare) expect(bareButtons(`${tag}<span className="a">1</span></button>`, css)).toEqual([tag]);
    for (const tag of ['<button className="a b">', '<button className={x ? "a" : "a b"}>', '<button onClick={() => n > 1} className={`b ${x ? "y" : "z"} a`}>']) expect(bareButtons(`${tag}1</button>`, css)).toEqual([]);
    expect(removedClasses('<p className="small attach"><i className={y ? "narrow" : "wide"} /><b className={`${n} table`} /><b className="action-dialog k-table" /></p>')).toEqual(["attach", "narrow", "table"]);
  });

  it("wraps a dialog's long words, its title's too", async () => {
    const css = await readFile(join(WEB_SRC, "components", "components.css"), "utf8");
    expect(declsFor(css, ".k-dialog")["overflow-wrap"]).toBe("anywhere");
  });
});

describe("a block of Settings", () => {
  const SECTION = '.setting-access > section:not([aria-labelledby="access-settings"])';

  it("looks as a track's, with its padding, width and heading in settings.css and nothing set in both", async () => {
    const styles = await readFile(join(WEB_SRC, "styles.css"), "utf8");
    const settings = await readFile(join(WEB_SRC, "views", "settings", "settings.css"), "utf8");
    for (const block of [".setting-block", SECTION]) {
      expect(declsFor(styles, block), block).toEqual(declsFor(styles, ".track-block"));
      const own = rules(settings).filter((r) => r.selectors.includes(block)).flatMap((r) => Object.keys(r.decls));
      expect(own.filter((p) => /^(background|border|margin)/.test(p)), block).toEqual([]);
      const wide = declsFor(settings.slice(0, settings.indexOf("@media")), block);
      expect([wide.padding, wide["max-width"]], block).toEqual(["var(--space-6)", "calc(var(--row-width) + 2 * var(--space-6))"]);
      expect(declsFor(mediaBody(settings, "max-width: 720px"), block), block).toEqual({ padding: "var(--space-5)" });
    }
    for (const next of [".setting-block + .setting-block", ".setting-access > section ~ section"]) expect(declsFor(styles, next), next).toEqual({ "margin-top": "var(--space-7)" });
    for (const heading of [".setting-block-head > h3", `${SECTION} > h2`, ".setting-track > summary > strong", ".setting-config > summary"]) {
      expect(declsFor(settings, heading), heading).toMatchObject({ "font-size": "var(--text-lead)", "font-weight": "var(--weight-section)" });
    }
    // A part of a block that has a line of its own would draw a second edge.
    for (const part of [".setting-track", ".setting-config"]) expect(Object.keys(declsFor(settings, part)).filter((p) => /^(border|margin)/.test(p)), part).toEqual([]);
  });

  it("says what is changed in the text's colour, since yellow is for a looser gate", async () => {
    const settings = await readFile(join(WEB_SRC, "views", "settings", "settings.css"), "utf8");
    expect(declsFor(settings, ".setting-text > .setting-changed")).toEqual({ color: "var(--text)", "font-weight": "var(--weight-strong)" });
  });
});

describe("a track's block", () => {
  it("has one look in styles.css, its padding in the view's own file, and nothing set in both", async () => {
    const styles = await readFile(join(WEB_SRC, "styles.css"), "utf8");
    const now = await readFile(join(WEB_SRC, "views", "now", "now.css"), "utf8");
    const terminal = await readFile(join(WEB_SRC, "views", "terminal", "terminal.css"), "utf8");
    const look = declsFor(styles, ".track-block");
    expect(look).toEqual({ background: "var(--panel)", border: "1px solid var(--line)", "border-radius": "var(--radius)" });
    expect(declsFor(styles, ".track-block + .track-block")).toEqual({ "margin-top": "var(--space-7)" });
    // styles.css loads after a view's own file, so what both set would be the class's.
    const both = (css: string, block: string) => rules(css).filter((r) => r.selectors.includes(block)).flatMap((r) => Object.keys(r.decls)).filter((p) => /^(background|border|margin)/.test(p));
    expect(both(now, ".now-board")).toEqual([]);
    expect(both(terminal, ".session-group")).toEqual([]);
    // The list, not the block, keeps the first block off the page's head; the Board's space is the next test's.
    expect(declsFor(terminal, ".session-groups")["margin-top"]).toBe("var(--space-6)");
  });

  it("has its space above it under the jobs' strip, or under a wide window's head without one, so that the open ticket has it too", async () => {
    const now = await readFile(join(WEB_SRC, "views", "now", "now.css"), "utf8");
    const HEAD = ".now > .view-head:not(:has(+ .now-jobs))";
    const wide = now.slice(0, now.indexOf("@media (max-width: 720px) {"));
    expect(Object.keys(declsFor(now, ".now-tracks")).filter((p) => p.startsWith("margin"))).toEqual([]);
    expect(declsFor(wide, ".now > .now-jobs").margin).toBe("var(--space-5) 0 var(--space-6)");
    expect(declsFor(wide, HEAD)).toEqual({ "margin-bottom": "var(--space-6)" });
    expect(declsFor(mediaBody(now, "max-width: 720px"), HEAD)).toEqual({ "margin-bottom": "0" });
  });

  it("underlines its name's link under the pointer and on focus alone", async () => {
    const now = await readFile(join(WEB_SRC, "views", "now", "now.css"), "utf8");
    expect(declsFor(now, ".now-track > h2 > a")["text-decoration"]).toBe("none");
    for (const state of [":hover", ":focus-visible"]) expect(declsFor(now, `.now-track > h2 > a${state}`), state).toEqual({ "text-decoration": "underline" });
  });
});

describe("the navigation", async () => {
  const styles = await readFile(join(WEB_SRC, "styles.css"), "utf8");
  const wide = styles.slice(0, styles.indexOf("@media"));
  const phone = mediaBody(styles, "max-width: 720px");
  /** The value of each side of a padding, the parentheses of calc() kept whole: top, right, bottom, left. */
  const sides = (padding: string | undefined) => (padding ?? "").match(/calc\((?:[^()]|\([^()]*\))*\)|\S+/g) ?? [];

  it("keeps clear of the phone's edges, which the browser check has none of", async () => {
    expect(await readFile(join(ROOT, "web", "index.html"), "utf8")).toMatch(/<meta name="viewport" content="[^"]*viewport-fit=cover[^"]*"/);
    const bar = sides(declsFor(phone, ".side").padding);
    expect(bar).toHaveLength(4);
    expect(bar[2]).toContain("var(--safe-bottom)");
    const sidebar = declsFor(wide, ".side");
    expect(sides(sidebar.padding)[3]).toContain("var(--safe-left)");
    expect(sidebar.width).toBe("calc(var(--side-width) + var(--safe-left))");
    expect(sides(declsFor(wide, ".app > main").padding)[1]).toContain("var(--safe-right)");
    // On a phone the view keeps its right inset and adds the left one.
    const view = declsFor(phone, ".app > main");
    expect(view["padding-left"]).toContain("var(--safe-left)");
    expect([view.padding, view["padding-right"]]).toEqual([undefined, undefined]);
    const signIn = sides(declsFor(wide, ".shell").padding);
    expect([signIn[1], signIn[2], signIn[3]].map((side) => /var\(--safe-(\w+)\)/.exec(side ?? "")?.[1])).toEqual(["right", "bottom", "left"]);
  });

  it("keeps the bar's height free for a control that takes the focus, from the values the bar itself uses", () => {
    const bar = sides(declsFor(phone, ".side").padding);
    const line = { ...declsFor(wide, ".side .live-lost"), ...declsFor(phone, ".side .live-lost") };
    // The height of what stands in the bar, top to bottom, and 4px for the outline.
    const height = [
      declsFor(phone, ".side nav a")["min-height"],
      bar[0],
      ...(/^calc\((.*)\)$/.exec(bar[2] ?? "")?.[1]?.split(" + ") ?? []),
      `${line["font-size"]} * ${line["line-height"]}`,
      /^0 0 (\S+)$/.exec(line.margin ?? "")?.[1],
      "var(--space-2)",
    ];
    expect(declsFor(phone, ":root")["scroll-padding-bottom"]).toBe(`calc(${height.join(" + ")})`);
  });

  it("moves the first link of the foot, and the ones after it, to the bottom of the sidebar", () => {
    expect(declsFor(wide, ".side nav")).toMatchObject({ "flex-grow": "1", "flex-direction": "column" });
    expect(declsFor(wide, ".side nav a:not(.side-foot) + .side-foot")).toEqual({ "margin-top": "auto" });
  });

  it("caps the sign-in screen's width, and never the view's", () => {
    expect(declsFor(wide, ".shell")["max-width"]).toBe("1200px");
    expect(styles.match(/1200px/g)).toHaveLength(1);
    for (const css of [wide, phone]) expect(["none", undefined]).toContain(declsFor(css, ".app > main")["max-width"]);
  });

  it("changes a link under the pointer, but never the current place", () => {
    const hovers = rules(styles).flatMap((r) => r.selectors).filter((s) => s.startsWith(".side") && s.includes(":hover"));
    expect(hovers).toEqual([".side nav a:not([aria-current]):hover", ".side .k-button:hover:enabled"]);
    expect(declsFor(wide, hovers[0] ?? "")).toEqual({ background: "var(--side-hover)" });
    expect(declsFor(wide, ".side nav a[aria-current]")).toMatchObject({ background: "var(--side-current)", color: "var(--side-current-text)" });
  });

  it("sets the away line's state in the strong weight, not the browser's bold", () => {
    expect(declsFor(styles, ".away-line strong")).toEqual({ "font-weight": "var(--weight-strong)" });
  });

  it("takes every colour from the --side tokens", () => {
    const used = rules(styles).filter((r) => r.selectors.some((s) => s.startsWith(".side"))).flatMap((r) => ["color", "background", "border-color", "border-top", "outline"].map((p) => r.decls[p])).filter((v) => v !== undefined);
    expect(used.length).toBeGreaterThan(8);
    expect(used.filter((v) => v !== "transparent" && !/var\(--side[\w-]*\)$/.test(v))).toEqual([]);
  });
});

describe("the width tokens", () => {
  /** Each selector a token holds, by the file under web/src/views/ that sets it. */
  const ROWS: Record<string, readonly string[]> = {
    "settings/settings.css": [".setting-row", ".setting-bar", "form.setting-form", ".setting-prompt", ".setting-history", ".setting-note", ".setting-runtime-status"],
    "health.css": [".health-row", ".health-group > summary", ".health-fix summary", ".health-needs .k-banner"],
    "improve.css": [".improve-row", ".improve-bar"],
    "memory.css": [".memory-item", ".memory-filters"],
    "environments.css": [".environments-row", ".environments-head", ".environments-said"],
    "updates.css": [".updates-list"],
  };
  const ITEMS = [".inbox-decision", ".inbox-need"];
  const APPROVAL = ".studio-approve";

  it.each(Object.entries(ROWS))("hold the rows, forms and long texts of %s to --row-width", async (file, selectors) => {
    const css = await readFile(join(WEB_SRC, "views", file), "utf8");
    for (const selector of selectors) expect(declsFor(css, selector)["max-width"], selector).toBe("var(--row-width)");
  });

  it("leave a field in Settings its own width, where a longer value shows that it is cut", async () => {
    const css = await readFile(join(WEB_SRC, "views", "settings", "settings.css"), "utf8");
    expect(declsFor(css, ".settings-body input")).toEqual({ "text-overflow": "ellipsis" });
  });

  it("outline a row in Settings that a link led to, and never one for the focus in it", async () => {
    const css = await readFile(join(WEB_SRC, "views", "settings", "settings.css"), "utf8");
    expect(declsFor(css, ".setting-row[data-found]").outline).toBe("var(--space-1) solid var(--accent)");
    expect(css).not.toMatch(/\.setting-row[^{},]*:focus/);
  });

  it("hold an open item in the Inbox to --read-width, but not on a phone", async () => {
    const css = await readFile(join(WEB_SRC, "views", "inbox.css"), "utf8");
    const wide = mediaBody(css, "min-width: 721px");
    for (const selector of ITEMS) {
      expect(declsFor(wide, selector)["max-width"], selector).toBe("var(--read-width)");
      expect(declsFor(css.replace(wide, ""), selector)["max-width"], selector).toBeUndefined();
    }
  });

  it("hold the approval of a draft to --read-width", async () => {
    const css = await readFile(join(WEB_SRC, "views", "studio", "studio.css"), "utf8");
    expect(declsFor(css, APPROVAL)["max-width"]).toBe("var(--read-width)");
  });

  it("hold what the browser check measures", async () => {
    // Loaded as test/webcheck.test.ts loads it: its siblings' .ts suffixes are not for the root tsconfig.
    const { HELD } = (await import("../web/e2e/page-checks" + ".ts")) as { HELD: Readonly<Record<string, readonly string[]>> };
    expect(Object.keys(HELD).sort()).toEqual(["--read-width", "--row-width"]);
    expect([...(HELD["--read-width"] ?? [])].sort()).toEqual([...ITEMS, APPROVAL].sort());
    expect([...(HELD["--row-width"] ?? [])].sort()).toEqual(Object.values(ROWS).flat().sort());
  });
});

describe("the approval of a draft", () => {
  /** The properties that cut, clamp or scroll a text; the owner signs what the page shows, so its stylesheet has none. */
  const HIDES = /(?:^|[;{\s])((?:max-(?:height|block-size))|(?:-webkit-)?line-clamp|text-overflow|overflow(?:-[xy]|-block|-inline)?)\s*:/g;
  const hiding = (css: string) => [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(HIDES)].map((m) => m[1]);

  it("has no style that hides a part of a text", async () => {
    const css = await readFile(join(WEB_SRC, "views", "studio", "studio.css"), "utf8");
    expect(hiding(css)).toEqual([]);
    expect(css).toContain("overflow-wrap: anywhere");
    for (const property of ["max-height", "line-clamp", "-webkit-line-clamp", "text-overflow", "overflow", "overflow-y"]) expect(hiding(`.a { color: red; ${property}: 1; }`), property).toEqual([property]);
  });

  it("starts each class of its own with studio-, and uses none that scrolls", async () => {
    const dir = join(WEB_SRC, "views", "studio");
    const css = await readFile(join(dir, "studio.css"), "utf8");
    expect([...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\.([a-z][\w-]*)/g)].map((m) => m[1]).filter((c) => !/^(?:studio-|k-)/.test(c ?? ""))).toEqual([]);
    for (const file of ["Approval.tsx", "Revision.tsx"]) expect(await readFile(join(dir, file), "utf8"), file).not.toMatch(/className="[^"]*\b(?:prompt|log|screen)\b/);
  });
});

describe("the components", async () => {
  const COMPONENTS = join(WEB_SRC, "components");
  const css = await readFile(join(COMPONENTS, "components.css"), "utf8");

  it("give every focusable class its own focus outline", () => {
    for (const cls of ["k-button", "k-icon-button", "k-input", "k-checkbox", "k-toggle", "k-table-wrap", "k-tab", "k-tabpanel", "k-menu-item", "k-link-row", "k-row"]) {
      const decls = declsFor(css, `.${cls}:focus-visible`);
      expect(decls.outline, cls).toBe("2px solid var(--accent)");
      expect(decls["outline-offset"], cls).toBe("2px");
    }
  });

  it("keep badges side by side apart, and only a row with a wide enough gap of its own turns that off", async () => {
    expect(declsFor(css, ":where(.k-badge) + .k-badge")["margin-left"]).toBe("var(--space-4)");
    const off: string[] = [];
    for (const file of await filesUnder(WEB_SRC, ".css")) {
      const text = (await readFile(file, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, selector = "", body = ""] of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/\.k-badge(?![\w-])[^,]*$/.test(selector.trim()) || !/margin/.test(body) || selector.includes(":where(.k-badge)")) continue;
        const row = selector.trim().replace(/ > \.k-badge$/, "");
        expect(body.trim(), selector).toBe("margin-left: 0;");
        const decls = declsFor(text, row);
        expect(decls.display, row).toBe("flex");
        // The last value of gap is the one between neighbours on a line.
        expect(["var(--space-4)", "var(--space-5)"], row).toContain((decls.gap ?? "").split(" ").at(-1));
        off.push(row);
      }
    }
    expect(off).toEqual([]);
  });

  it("mark the selected tab with an outline where forced colours take its fill away, before the focus rule, which wins", () => {
    const query = "forced-colors: active";
    const body = mediaBody(css, query);
    expect(rules(body)).toEqual([{ selectors: ['.k-tab[aria-selected="true"]'], decls: { outline: "2px solid Highlight", "outline-offset": "-2px" } }]);
    const focus = css.search(/\.k-tab:focus-visible[^{}]*\{/);
    expect(focus, "the focus rule of .k-tab").toBeGreaterThan(-1);
    expect(focus, "the focus rule stands after the forced-colours block").toBeGreaterThan(css.indexOf(`@media (${query}) {`) + body.length);
  });

  it("mark a dropdown's active option by an outline too, its chosen one by its weight, and keep the list on one side of its field", () => {
    expect(declsFor(css, ".k-select-option-active")).toEqual({ background: "var(--bg)", outline: "2px solid var(--accent)", "outline-offset": "-2px" });
    expect(declsFor(css, '.k-select-option[aria-selected="true"]')).toEqual({ "font-weight": "var(--weight-strong)" });
    expect(declsFor(css, '.k-select-option[aria-disabled="true"]').opacity).toBe("0.5");
    const list = declsFor(css, ".k-select-list");
    expect(list).toMatchObject({ "max-height": "min(20rem, calc(50dvh - 36px))", "overflow-y": "auto", "overscroll-behavior": "contain", background: "var(--panel)", border: "1px solid var(--line)", "border-radius": "var(--radius-sm)", "box-shadow": "var(--shadow-1)" });
    // A display of its own would show the list while it is closed.
    for (const selector of [".k-select-list", ".k-select-list[popover]"]) expect(declsFor(css, selector).display, selector).toBeUndefined();
  });

  it("name each hover and focus rule's .k-demo-* twin in the same rule", () => {
    expect(missingDemoTwins(css)).toEqual([]);
    const sample = [
      ".a:hover { color: var(--text); }",
      ".b:focus-visible, .k-demo-focus .b { outline: none; }",
      ".c:hover:enabled, .k-demo-hover .c { color: var(--text); }",
      ".d:focus { color: var(--text); }",
      ".k-demo-focus .e { color: var(--text); }",
      ".f:focus-within { color: var(--text); }",
      ".g:hover, .g:focus, .k-demo-hover .g { color: var(--text); }",
    ].join("\n");
    expect(missingDemoTwins(sample)).toEqual([
      ".a:hover: no .k-demo-hover .a",
      ".c:hover:enabled: no .k-demo-hover .c:enabled",
      ".d:focus: no .k-demo-focus .d",
      ".g:focus: no .k-demo-focus .g",
    ]);
  });

  it("set every state themselves, not through styles.css", async () => {
    for (const selector of [".k-button:disabled", '.k-button[aria-busy="true"]']) {
      expect(declsFor(css, selector), selector).toMatchObject({ opacity: "0.5", cursor: "default" });
    }
    const icon = declsFor(css, ".k-icon-button");
    expect(icon.background).toBe("transparent");
    expect(icon.border).toMatch(/\btransparent\b/);
    expect(declsFor(css, "textarea.k-input").margin).toBe("0");
    for (const selector of [".k-input", ".k-toggle", ".k-toggle::after", ".k-button", ".k-card", ".k-table-wrap"]) expect(declsFor(css, selector)["box-sizing"], selector).toBe("border-box");
    const styles = await readFile(join(WEB_SRC, "styles.css"), "utf8");
    expect(declsFor(css, ".k-sr-only")).toEqual(declsFor(styles, ".sr-only"));
  });

  it("keep every width within a 360px screen", () => {
    expect(widthViolations(css)).toEqual([]);
    const sample = [
      ".a { width: 100%; min-width: 20rem; flex-basis: 300px; }",
      ".b { width: 21rem; }",
      ".c { min-width: 301px; }",
      ".d { flex-basis: 30em; }",
      ".e { width: 50vw; }",
      ".f { width: calc(1rem + 400px); }",
    ].join("\n");
    expect(widthViolations(sample)).toEqual([".b width: 21rem", ".c min-width: 301px", ".d flex-basis: 30em", ".e width: 50vw", ".f width: calc(1rem + 400px)"]);
  });

  it("set no hover, focus or width inside an @media block, where the rules above do not read it", () => {
    expect(mediaViolations(css)).toEqual([]);
    const sample = [
      ".ok:hover, .k-demo-hover .ok { width: 1px; }",
      "@media (min-width: 40rem) { .a:hover { color: var(--text); } .b { max-width: 1px; } }",
      "@media print { .c { color: var(--text); } .d { min-width: 400px; } .e:focus-visible { color: var(--text); } }",
      ".ok { width: 1px; }",
      "@media (max-width: 720px) { @media print { .f:focus { flex-basis : 1px; width: 2px } } .g:focus-within { color: var(--text); } }",
      ".ok { width: 1px; }",
    ].join("\n");
    expect(mediaViolations(sample)).toEqual([
      "@media (min-width: 40rem): :hover",
      "@media print: min-width",
      "@media print: :focus-visible",
      "@media (max-width: 720px): :focus",
      "@media (max-width: 720px): flex-basis",
      "@media (max-width: 720px): width",
    ]);
  });

  it("keep a text button 44px wide and --control-height high, small or not, with no change under the pointer", () => {
    // Each selector is one class, so the later rule wins.
    const look = (...names: string[]) => Object.assign({}, ...rules(css).filter((r) => r.selectors.some((s) => names.includes(s))).map((r) => r.decls)) as Record<string, string>;
    for (const [variant, colour] of [
      [".k-button-text", "var(--text)"],
      [".k-button-text-danger", "var(--bad)"],
    ] as const) {
      const normal = look(".k-button", variant);
      expect(normal, variant).toMatchObject({ "min-width": "44px", "min-height": "var(--control-height)", padding: "var(--space-3) 0", color: colour, background: "transparent", "text-align": "left", "text-decoration": "underline" });
      expect(normal.border, variant).toBe("1px solid transparent");
      expect(look(".k-button", variant, ".k-button-sm"), variant).toEqual({ ...normal, "font-size": "var(--text-sm)" });
      expect(rules(css).flatMap((r) => r.selectors).filter((s) => s.includes(variant) && s.includes(":hover"))).toEqual([]);
    }
    expect(declsFor(css, ".k-link-row")["min-height"]).toBe("var(--control-height)");
  });

  it("render only native controls and text, never markup or links from props", async () => {
    const files = (await readdir(COMPONENTS)).filter((f) => f.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(4);
    const found = (await Promise.all(files.map(async (f) => componentSafetyViolations(await readFile(join(COMPONENTS, f), "utf8"), f)))).flat();
    expect(found).toEqual([]);
    // The /design gallery renders components, not markup, so it keeps the same rules.
    const gallery = join(WEB_SRC, "views", "design-components.tsx");
    expect(componentSafetyViolations(await readFile(gallery, "utf8"), "design-components.tsx")).toEqual([]);
    const sample = [
      "<div onClick={go} />",
      '<span className="x" onClick={go} />',
      "<button tabIndex={-1} />",
      '<a tabIndex="-1" />',
      "<p style={{ display: 'none' }} />",
      "<div dangerouslySetInnerHTML={html} />",
      "<a href={url} />",
      "<img src={url} />",
      "<button onClick={go} tabIndex={0} />",
      "<div onKeyDown={(e) => f(e)} onClick={go} />",
      "<span title={a > b ? \"x\" : \"y\"}>{(e) => e}</span>",
      'el.style.color = "red";',
      'el.style.setProperty("width", w);',
      'el.setAttribute("style", s);',
      "<button tabIndex={a ? 0 : -1} />",
      'el.style.setProperty("top", t);',
      "<a href={target.href} />",
    ].join("\n");
    expect(componentSafetyViolations(sample, "x.tsx").sort()).toEqual(
      [
        "x.tsx:1 onClick on a div or span",
        "x.tsx:2 onClick on a div or span",
        "x.tsx:3 a negative tabIndex",
        "x.tsx:4 a negative tabIndex",
        "x.tsx:5 a style attribute",
        "x.tsx:6 dangerouslySetInnerHTML",
        "x.tsx:7 an href or src attribute",
        "x.tsx:8 an href or src attribute",
        "x.tsx:10 onClick on a div or span",
        "x.tsx:12 a style write other than top or left",
        "x.tsx:13 a style write other than top or left",
        "x.tsx:14 a style attribute",
        "x.tsx:15 a negative tabIndex",
        "x.tsx:16 a style write other than top or left",
        "x.tsx:17 an href or src attribute",
      ].sort(),
    );
    // menu.tsx may set top and left, and tabs.tsx may compute a -1 tabIndex; nothing else changes for them.
    const menu = componentSafetyViolations(sample, "menu.tsx");
    expect(menu).toContain("menu.tsx:13 a style write other than top or left");
    expect(menu).toContain("menu.tsx:15 a negative tabIndex");
    expect(menu).not.toContain("menu.tsx:16 a style write other than top or left");
    const writes = ['e.style.setProperty("top", `${p.top}px`);', 'e.style.setProperty("min-width", `${Math.min(a, b)}px`);', 'e.style.setProperty("width", `${w}px`);', 'e.style.setProperty("min-width", `${w}rem`);', 'e.style.setProperty("left", x);', 'e.style.minWidth = "1px";'].join("\n");
    const refused = (file: string) => componentSafetyViolations(writes, file).map((f) => Number(/:(\d+) a style write/.exec(f)?.[1]));
    expect(refused("select.tsx")).toEqual([3, 4, 5, 6]);
    expect(refused("menu.tsx")).toEqual([2, 3, 4, 6]);
    expect(refused("fields.tsx")).toEqual([1, 2, 3, 4, 5, 6]);
    const tabs = componentSafetyViolations(sample, "tabs.tsx");
    expect(tabs).toContain("tabs.tsx:3 a negative tabIndex");
    expect(tabs).toContain("tabs.tsx:16 a style write other than top or left");
    expect(tabs).not.toContain("tabs.tsx:15 a negative tabIndex");
    // link-row.tsx and button.tsx may link to the address linkTarget checked, in that one form; their tests may not.
    for (const name of ["link-row", "button"]) {
      const links = componentSafetyViolations(sample, `${name}.tsx`);
      expect(links).not.toContain(`${name}.tsx:17 an href or src attribute`);
      expect(links).toContain(`${name}.tsx:7 an href or src attribute`);
      expect(links).toContain(`${name}.tsx:8 an href or src attribute`);
      expect(componentSafetyViolations(sample, `${name}.test.tsx`)).toContain(`${name}.test.tsx:17 an href or src attribute`);
    }
    // A test may read an inline style; every other rule still holds for it.
    const test = componentSafetyViolations(sample, "x.test.tsx");
    expect(test.filter((f) => f.includes("style write"))).toEqual([]);
    expect(test).toContain("x.test.tsx:14 a style attribute");
    expect(test).toContain("x.test.tsx:7 an href or src attribute");
  });
});
