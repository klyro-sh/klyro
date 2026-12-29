// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/inbox"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubOs } from "./test-media";
import { choose, chosen, optionsOf } from "./test-select";
import { App } from "./App";
import { appliedTheme, getTheme, onThemeChange, setTheme } from "./theme";
import { ThemeRow } from "./views/ThemeRow";
import { describedBy } from "./views/settings/test-row";

// xterm.js needs a real browser's layout; the header is what is tested here.
vi.mock("./views/terminal/LiveTerminal", async (original) => ({
  ...(await original<typeof import("./views/terminal/LiveTerminal")>()),
  LiveTerminal: () => <div />,
}));

beforeEach(() => {
  // Node's own localStorage, off without --localstorage-file, hides happy-dom's.
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v) });
  delete document.documentElement.dataset.theme;
  // Every route answers 404: the header is what is tested here.
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "no route" }), { status: 404 }));
  vi.stubGlobal("EventSource", undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const logoSrc = () => screen.getByRole("img", { name: "Klyro" }).getAttribute("src") ?? "";

describe("the Theme setting", () => {
  const theme = () => screen.getByRole("combobox", { name: "Theme" });

  it("applies and keeps Dark, and System removes the attribute", () => {
    stubOs(false);
    render(<ThemeRow />);
    expect(chosen(theme())).toBe("system");

    choose(theme(), "dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("klyro.theme")).toBe("dark");
    expect(chosen(theme())).toBe("dark");

    choose(theme(), "system");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(localStorage.getItem("klyro.theme")).toBe("system");
  });

  it("starts on the choice theme.js applied, and follows a change made elsewhere", () => {
    stubOs(false);
    localStorage.setItem("klyro.theme", "light");
    // What web/public/theme.js does before first paint.
    document.documentElement.dataset.theme = "light";
    render(<ThemeRow />);
    expect(chosen(theme())).toBe("light");
    act(() => setTheme("dark"));
    expect(chosen(theme())).toBe("dark");
  });

  // A junk or unreadable stored value is theme.js's to ignore (test/design.test.ts); here the page only follows data-theme.
  it("keeps a choice for the page while storage is off", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("storage is off");
      },
      setItem: () => {
        throw new Error("storage is off");
      },
    });
    stubOs(false);
    render(<ThemeRow />);
    expect(chosen(theme())).toBe("system");
    choose(theme(), "dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(getTheme()).toBe("dark");
    expect(chosen(theme())).toBe("dark");
  });

  it("offers System, Light and Dark in a row like a setting's, described by the hint", () => {
    const { container } = render(<ThemeRow />);
    expect(optionsOf(theme()).map((o) => o.label)).toEqual(["System", "Light", "Dark"]);
    expect(describedBy(theme())).toEqual(["Applies to this browser only. System follows your device's light or dark setting."]);
    const row = container.querySelector(".setting-row.setting-row-field")!;
    expect(row.querySelector(".setting-name")?.textContent).toBe("Theme");
    expect(row.querySelector("label")?.className).toContain("k-sr-only");
    // No key of the config: no address, no More, no Link.
    expect(row.hasAttribute("data-setting")).toBe(false);
    expect(row.querySelector("details, a")).toBeNull();
    expect([...row.querySelectorAll("button")]).toEqual([theme()]);
  });

  it("the header has no theme control", () => {
    render(<App remote={false} />);
    const header = screen.getByRole("banner");
    expect(within(header).queryByRole("combobox")).toBeNull();
    expect(within(header).queryByRole("radiogroup")).toBeNull();
    expect(within(header).queryByRole("radio")).toBeNull();
  });
});

describe("the header logo", () => {
  it("shows the dark logo on a dark theme and the light one on a light theme, whatever the OS says", () => {
    stubOs(false);
    document.documentElement.dataset.theme = "dark";
    render(<App remote={false} />);
    expect(logoSrc()).toMatch(/logo-dark\.png$/);
    act(() => setTheme("light"));
    expect(logoSrc()).toMatch(/\/logo\.png$/);
    cleanup();

    stubOs(true);
    document.documentElement.dataset.theme = "light";
    render(<App remote={false} />);
    expect(logoSrc()).toMatch(/\/logo\.png$/);
    act(() => setTheme("dark"));
    expect(logoSrc()).toMatch(/logo-dark\.png$/);
  });

  it("follows the OS on System", () => {
    const os = stubOs(false);
    render(<App remote={false} />);
    expect(logoSrc()).toMatch(/\/logo\.png$/);
    act(() => os.set(true));
    expect(logoSrc()).toMatch(/logo-dark\.png$/);
  });
});

describe("onThemeChange", () => {
  it("reports an OS change only on System, and stops after unsubscribe", () => {
    const os = stubOs(false);
    const seen: string[] = [];
    const stop = onThemeChange((t) => seen.push(t));
    os.set(true);
    setTheme("light");
    os.set(false);
    os.set(true);
    stop();
    setTheme("dark");
    expect(seen).toEqual(["dark", "light"]);
    expect(appliedTheme()).toBe("dark");
  });
});
