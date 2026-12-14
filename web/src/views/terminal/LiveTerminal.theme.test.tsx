// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/sessions"}
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onThemeChange, setTheme } from "../../theme";
import { LiveTerminal } from "./LiveTerminal";

// The real stylesheet: its .terminal-screen rule gives the box its font from the tokens.
const TERMINAL_CSS = readFileSync(join(import.meta.dirname, "terminal.css"), "utf8");

/** The terminals LiveTerminal made, with the options it gave them. */
const made: Array<{ options: Record<string, unknown> }> = [];

// xterm.js needs a real browser's layout: a stand-in keeps the options LiveTerminal sets.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    textarea = undefined;
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      made.push(this);
    }
    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler() {}
    onData() {
      return { dispose() {} };
    }
    onBinary() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    write() {}
    reset() {}
    blur() {}
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class { findNext() {} findPrevious() {} } }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));

const LIGHT = { background: "#fafafa", foreground: "#111111" };
const DARK = { background: "#000000", foreground: "#eeeeee" };

function stubOs(dark: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: dark,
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

let style: HTMLStyleElement;
let stopRestyle: () => void;
const restyle = () => {
  for (const box of document.querySelectorAll(".terminal-screen")) box.classList.toggle("restyle");
};

beforeEach(() => {
  made.length = 0;
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v) });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "no route" }), { status: 404 }));
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 0;
      close() {}
      send() {}
    },
  );
  delete document.documentElement.dataset.theme;
  style = document.createElement("style");
  style.textContent = [
    // happy-dom does not inherit custom properties, so the rules name the terminal's box; a browser inherits them from :root.
    // The font comes from terminal.css itself; --text-sm is in rem here to prove the terminal reads the computed px.
    TERMINAL_CSS,
    `html .terminal-screen { --term-bg: ${LIGHT.background}; --term-fg: ${LIGHT.foreground}; --font-mono: "Test Mono", monospace; --text-sm: 0.8125rem; }`,
    `html[data-theme="dark"] .terminal-screen, html.os-dark .terminal-screen { --term-bg: ${DARK.background}; --term-fg: ${DARK.foreground}; }`,
  ].join("\n");
  document.head.append(style);
  // happy-dom keeps an element's computed style when only an ancestor changes; a change to the element itself clears it.
  // Registered before the terminal's own listener, so it runs first. A browser needs no such help.
  stopRestyle = onThemeChange(restyle);
});

afterEach(() => {
  cleanup();
  stopRestyle();
  style.remove();
  document.documentElement.classList.remove("os-dark");
  vi.unstubAllGlobals();
});

describe("the live terminal's theme", () => {
  it("takes its colours and font from the page's tokens, and recolours on the switch", () => {
    stubOs(false);
    render(<LiveTerminal name="klyro-triage" />);
    const term = made[0];
    expect(term?.options.theme).toEqual(LIGHT);
    expect(term?.options.fontFamily).toBe('"Test Mono", monospace');
    expect(term?.options.fontSize).toBe(13);

    act(() => setTheme("dark"));
    expect(term?.options.theme).toEqual(DARK);
    expect(term?.options.theme).not.toEqual(LIGHT);
    expect(made).toHaveLength(1);
  });

  it("recolours when the OS changes on System", () => {
    const os = stubOs(false);
    render(<LiveTerminal name="klyro-triage" />);
    const term = made[0];
    expect(term?.options.theme).toEqual(LIGHT);
    // happy-dom cannot emulate prefers-color-scheme: a class stands in for the OS's dark set.
    document.documentElement.classList.add("os-dark");
    restyle();
    act(() => os.set(true));
    expect(term?.options.theme).toEqual(DARK);
    expect(made).toHaveLength(1);
  });

  it("stops following the theme once it is gone", () => {
    stubOs(false);
    const view = render(<LiveTerminal name="klyro-triage" />);
    const term = made[0];
    view.unmount();
    act(() => setTheme("dark"));
    expect(term?.options.theme).toEqual(LIGHT);
  });
});
