// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CSS_NAMED_COLOURS } from "../../../test/design-rules";
import { App, viewFor } from "../App";
import { type DesignToken, isColour, parseTokens, sampleShape } from "../design-tokens";
import { setTheme } from "../theme";
import tokensCss from "../tokens.css?raw";
import { Design } from "./Design";
import designCss from "./design.css?raw";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setTheme("system");
});

describe("parseTokens", () => {
  it("reads both blocks by heading, in file order, and nothing else", () => {
    const css = [
      ":root {",
      "  /* Colour: the light set. */",
      "  --bg: #ffffff;",
      "  --line:  #dddddd ;",
      "",
      "  /* Spacing. */",
      "  --space-1: 0.125rem;",
      "  color-scheme: light dark;",
      "}",
      ':root[data-theme="light"] { color-scheme: light; }',
      ':root[data-theme="dark"] {',
      "  color-scheme: dark;",
      "  --only-dark-b: 2px;",
      "  --bg: #000000;",
      "  --only-dark-a: red;",
      "}",
      "@media (prefers-color-scheme: dark) {",
      '  :root:not([data-theme="light"]) {',
      "    --bg: #123456;",
      "    --space-1: 9rem;",
      "  }",
      "}",
    ].join("\n");
    expect(parseTokens(css)).toEqual<DesignToken[]>([
      { name: "--bg", group: "Colour", light: "#ffffff", dark: "#000000" },
      { name: "--line", group: "Colour", light: "#dddddd", dark: "#dddddd" },
      { name: "--space-1", group: "Spacing", light: "0.125rem", dark: "0.125rem" },
      { name: "--only-dark-b", group: "Other", light: "", dark: "2px" },
      { name: "--only-dark-a", group: "Other", light: "", dark: "red" },
    ]);
  });

  it("reads past a } inside a comment", () => {
    const css = ":root {\n  /* Colour: not a {block}. */\n  --bg: #fff;\n  --line: #ddd;\n}";
    expect(parseTokens(css).map((t) => `${t.name} ${t.group}`)).toEqual(["--bg Colour", "--line Colour"]);
  });

  it("puts a token before any heading under Other", () => {
    expect(parseTokens(":root {\n  --a: 1px;\n}")).toEqual([{ name: "--a", group: "Other", light: "1px", dark: "1px" }]);
  });

  it("gives no sample to a group named like an object's own key", () => {
    for (const group of ["constructor", "toString", "__proto__"]) expect(sampleShape({ name: "--x", group, light: "1px", dark: "1px" }), group).toBeUndefined();
  });

  it("knows a colour by its form and the named colours", () => {
    for (const c of ["#fff", "#a1b2c3", "rgb(0 0 0 / 0.35)", "rgba(0,0,0,1)", "hsl(0 0% 50%)", "hsla(0, 0%, 0%, 1)", ...CSS_NAMED_COLOURS]) expect(isColour(c), c).toBe(true);
    for (const v of ["0.125rem", "11px", "999px", "10", "-apple-system, sans-serif", "0 1px 2px rgb(0 0 0 / 0.08)", "transparent", "inherit", ""]) expect(isColour(v), v).toBe(false);
  });
});

/** Every `--name: value;` a block of tokens.css declares, read with a regex of its own. */
function declared(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  const body = start < 0 ? "" : css.slice(start, css.indexOf("}", start));
  return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1] ?? "", (m[2] ?? "").trim()]));
}

describe("the Design page", () => {
  // The files' text as written: the web app's tsconfig has no node types, so Vite's ?raw stands in for readFile.
  const light = declared(tokensCss, ":root");
  const dark = declared(tokensCss, ':root[data-theme="dark"]');
  const names = [...new Set([...light.keys(), ...dark.keys()])];
  const tokens = parseTokens(tokensCss);

  /** The Tokens section: the gallery's Table demos sit outside it. */
  const tokensRegion = () => within(screen.getByRole("region", { name: "Tokens" }));

  function rowFor(name: string): HTMLElement {
    const code = tokensRegion().getAllByText(name, { selector: "code" }).find((c) => c.closest("td")?.cellIndex === 0);
    return code?.closest("tr") as HTMLElement;
  }

  it("lists every token tokens.css declares, once, with its light and dark values", () => {
    expect(names.length).toBeGreaterThan(40);
    render(<Design />);
    const rows = tokensRegion().getAllByRole("row").filter((r) => r.querySelector("td") !== null);
    expect(rows).toHaveLength(names.length);
    for (const name of names) {
      const cells = within(rowFor(name)).getAllByRole("cell");
      expect(cells[0]?.textContent, name).toBe(name);
      expect(cells[2]?.textContent, name).toBe(light.get(name) ?? "");
      expect(cells[3]?.textContent, name).toBe(dark.get(name) ?? light.get(name));
    }
  });

  it("gives each token that should have one its sample class, and the rule behind it", () => {
    render(<Design />);
    const sampled = new Set(["Colour", "Spacing", "Type", "Radius", "Size", "Elevation"]);
    const missing: string[] = [];
    for (const token of tokens) {
      const sample = within(rowFor(token.name)).getAllByRole("cell")[1]?.querySelector(".sample");
      const rule = new RegExp(`\\.sample${token.name}\\s*\\{[^}]*var\\(${token.name}\\)`).test(designCss);
      // Any selector naming the class, however it is followed (`{`, `,`, `:hover`, a space).
      const named = new RegExp(`\\.sample${token.name}(?![\\w-])`).test(designCss);
      if (sampled.has(token.group) || (token.group === "Other" && isColour(token.light))) {
        if (!rule) missing.push(`${token.name}: no .sample${token.name} rule using var(${token.name}) in web/src/views/design.css`);
        expect(sample?.classList.contains(`sample${token.name}`), token.name).toBe(true);
        expect(sample?.classList.contains(sampleShape(token) ?? ""), token.name).toBe(true);
        expect(new RegExp(`\\.${sampleShape(token)}\\s*\\{`).test(designCss), `${token.name} shape`).toBe(true);
      } else {
        expect(sample ?? null, token.name).toBeNull();
        expect(named, token.name).toBe(false);
      }
    }
    expect(missing).toEqual([]);
    expect(tokens.some((t) => t.group === "Layers")).toBe(true);
  });

  it("marks the column of the theme the page shows", () => {
    render(<Design />);
    const header = (name: RegExp) => tokensRegion().getAllByRole("columnheader", { name })[0]?.textContent;
    act(() => setTheme("dark"));
    expect(header(/^Dark/)).toBe("Dark (shown)");
    expect(header(/^Light/)).toBe("Light");
    act(() => setTheme("light"));
    expect(header(/^Dark/)).toBe("Dark");
    expect(header(/^Light/)).toBe("Light (shown)");
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-color-scheme: dark)", addEventListener() {}, removeEventListener() {} }));
    act(() => setTheme("system"));
    expect(header(/^Dark/)).toBe("Dark (shown)");
    expect(header(/^Light/)).toBe("Light");
  });

  it("shows the components after the tokens, and says how to see both themes", () => {
    render(<Design />);
    const components = within(screen.getByRole("region", { name: "Components" }));
    expect(components.getByText(/Switch the theme in Settings, under Appearance, to see each component in light and dark\./)).toBeDefined();
    expect(components.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toContain("Button");
  });
});

describe("the /design address", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "no route" }), { status: 404 }));
  });

  it("shows the page on localhost, titled, and not in the header", async () => {
    history.replaceState(null, "", "/design");
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Design" })).toBeDefined();
    expect(document.title).toBe("Design · Klyro");
    const nav = screen.getByRole("navigation", { name: "Views" });
    expect(nav.querySelector('a[href="/design"]')).toBeNull();
    expect(nav.querySelector("[aria-current]")).toBeNull();
  });

  it("is a view on localhost and with remote.full, and Decisions over Tailscale without it", () => {
    expect(viewFor("/design")).toBe("/design");
    expect(viewFor("/design", true, true)).toBe("/design");
    expect(viewFor("/design", true, false)).toBe("/decisions");
  });
});
