import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { themeScriptOrderProblem } from "../web/theme-order.js";
import { contrast, CSS_NAMED_COLOURS, cssViolations, tsxStyleViolations } from "./design-rules.js";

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
    expect(light["--accent"]).toBe("#2f5bea");
    expect(dark["--accent"]).toBe("#6c8dff");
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
    ]),
    ["--accent", "--accent-soft"],
    ["--good", "--good-soft"],
    ["--warn", "--warn-soft"],
    ["--bad", "--bad-soft"],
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
  });

  it("leaves no use of the old --mono name", async () => {
    const files = [...(await filesUnder(WEB_SRC, ".css")), ...(await filesUnder(WEB_SRC, ".tsx")), ...(await filesUnder(WEB_SRC, ".ts"))];
    const users = [];
    for (const f of files) if (/var\(--mono\)/.test(await readFile(f, "utf8"))) users.push(relative(ROOT, f));
    expect(users).toEqual([]);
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
