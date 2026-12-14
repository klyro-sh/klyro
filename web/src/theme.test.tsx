// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/decisions"}
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { appliedTheme, getTheme, onThemeChange, setTheme } from "./theme";

// xterm.js needs a real browser's layout; the header is what is tested here.
vi.mock("./views/terminal/LiveTerminal", async (original) => ({
  ...(await original<typeof import("./views/terminal/LiveTerminal")>()),
  LiveTerminal: () => <div />,
}));

/** A stubbed matchMedia for the OS's dark mode, which a test can flip. */
function stubOs(dark: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: dark,
    media: "(prefers-color-scheme: dark)",
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  };
  vi.stubGlobal("matchMedia", () => query);
  return {
    set(next: boolean) {
      query.matches = next;
      for (const l of listeners) l();
    },
  };
}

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

describe("the theme switch", () => {
  it("applies and keeps Dark, and System removes the attribute", () => {
    stubOs(false);
    render(<App remote={false} />);
    const theme = screen.getByRole("combobox", { name: "Theme" });
    expect((theme as HTMLSelectElement).value).toBe("system");

    fireEvent.change(theme, { target: { value: "dark" } });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("klyro.theme")).toBe("dark");

    fireEvent.change(theme, { target: { value: "system" } });
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(localStorage.getItem("klyro.theme")).toBe("system");
  });

  it("starts on the choice theme.js applied, and follows a change made elsewhere", () => {
    stubOs(false);
    localStorage.setItem("klyro.theme", "light");
    // What web/public/theme.js does before first paint.
    document.documentElement.dataset.theme = "light";
    render(<App remote={false} />);
    const theme = screen.getByRole("combobox", { name: "Theme" }) as HTMLSelectElement;
    expect(theme.value).toBe("light");
    act(() => setTheme("dark"));
    expect(theme.value).toBe("dark");
  });

  it("reads a junk or unreadable choice as System, and keeps a choice for the page while storage is off", () => {
    localStorage.setItem("klyro.theme", "purple");
    expect(getTheme()).toBe("system");
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("storage is off");
      },
      setItem: () => {
        throw new Error("storage is off");
      },
    });
    expect(getTheme()).toBe("system");
    // The switch still applies for the page's lifetime.
    stubOs(false);
    render(<App remote={false} />);
    const theme = screen.getByRole("combobox", { name: "Theme" }) as HTMLSelectElement;
    fireEvent.change(theme, { target: { value: "dark" } });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(getTheme()).toBe("dark");
    expect(theme.value).toBe("dark");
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
