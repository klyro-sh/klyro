// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/sessions"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRow } from "../../../../src/web/shared";
import { App } from "../../App";
import { at, stubFetch } from "../../test-fetch";
import { flush, stubStorage } from "../../test-passkey";
import { LiveTerminal } from "./LiveTerminal";
import { fits, made } from "./test-xterm";

vi.mock("@xterm/xterm", async () => (await import("./test-xterm")).xterm);
vi.mock("@xterm/addon-fit", async () => (await import("./test-xterm")).addonFit);
vi.mock("@xterm/addon-search", async () => (await import("./test-xterm")).addonSearch);
vi.mock("@xterm/addon-web-links", async () => (await import("./test-xterm")).addonWebLinks);

const row = (name: string, role: string, ref: string, track: string, title?: string): SessionRow => ({
  name,
  role,
  ref,
  track,
  state: "running",
  startedAt: "2026-12-10T10:00:00Z",
  attach: `klyro session attach ${name}`,
  ...(title !== undefined ? { title } : {}),
});

class FakeSocket {
  static OPEN = 1;
  readyState = 1;
  sent: Array<{ cols: number; rows: number }> = [];
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  onclose?: (event: { code: number }) => void;
  constructor() {
    sockets.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as { cols: number; rows: number });
  }
  close() {}
}
let sockets: FakeSocket[] = [];
let resized: Array<() => void> = [];

beforeEach(() => {
  made.length = 0;
  sockets = [];
  resized = [];
  fits.size = undefined;
  stubStorage();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(run: () => void) {
        resized.push(run);
      }
      observe() {}
      disconnect() {}
    },
  );
  const routes = {
    "GET /api/identity": { signIn: false, passkey: true, signedIn: false, recovery: "r" },
    "GET /api/tracks/names": { names: [{ ref: "o/r#1", name: "Portal", set: true }, { ref: "o/r#2", name: "Runtimes", set: true }] },
    "GET /api/sessions": {
      sessions: [
        row("m1", "manager", "o/r#1", "o/r#1"),
        row("m2", "manager", "o/r#2", "o/r#2"),
        row("w5", "worker", "o/r#5", "o/r#1", "Fix it"),
        row("w6", "worker", "o/r#6", "o/r#1", "Fix it"),
      ],
    },
  };
  stubFetch(
    () => routes,
    () => [],
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "clipboard");
});

async function open(name: string) {
  at(`/sessions?session=${name}`);
  render(<App />);
  await flush();
  return within(screen.getByRole("region", { name: "Session" }));
}

describe("the open session's header and its live terminal", () => {
  it("opens the terminal's find field with Search terminal and moves the focus there, again while it is open", async () => {
    const pane = await open("m1");
    const field = () => pane.queryByRole("searchbox", { name: "Find in the terminal" });
    expect(field()).toBeNull();
    fireEvent.click(pane.getByRole("button", { name: "Search terminal" }));
    expect(field()).toBeTruthy();
    expect(document.activeElement).toBe(field());
    (document.activeElement as HTMLElement).blur();
    fireEvent.click(pane.getByRole("button", { name: "Search terminal" }));
    expect(document.activeElement).toBe(field());
    fireEvent.click(pane.getByRole("button", { name: "Close" }));
    expect(field()).toBeNull();
    fireEvent.click(pane.getByRole("button", { name: "Search terminal" }));
    expect(document.activeElement).toBe(field());
    // Another session's terminal starts without it.
    fireEvent.click(screen.getByRole("button", { name: /^Manager/, pressed: false }));
    expect(field()).toBeNull();
  });

  it("names the title and the track in the terminal's lines, a different one for each session", async () => {
    const lines: string[] = [];
    for (const name of ["m1", "m2", "w5", "w6"]) {
      await open(name);
      const terminal = document.querySelector(".terminal");
      expect(terminal?.querySelector('[role="status"]')?.textContent).toMatch(/^Connecting to /);
      act(() => sockets.at(-1)?.onmessage?.({ data: new Uint8Array([65]).buffer }));
      lines.push(terminal?.querySelector('[role="status"]')?.textContent ?? "");
      cleanup();
    }
    expect(lines).toEqual(
      ["Manager (Portal)", "Manager (Runtimes)", "Fix it o/r#5 (Portal)", "Fix it o/r#6 (Portal)"].map((label) => `Click the terminal to type into ${label}; Cmd/Ctrl+Escape stops. Cmd/Ctrl+F finds text.`),
    );
  });

  it.each([
    ["Copied", "good", async () => {}],
    ["Could not copy", "bad", async () => Promise.reject(new Error("refused"))],
  ] as const)("copies the terminal command and says %s", async (message, tone, write) => {
    const writeText = vi.fn(write);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const pane = await open("w5");
    fireEvent.click(pane.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy terminal command" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("klyro session attach w5");
    expect(screen.getByText(message).closest(".k-toast")?.classList.contains(`k-toast-${tone}`)).toBe(true);
  });
});

describe("the live terminal's frame", () => {
  const typing = () => [".terminal-screen", ".terminal-status"].map((selector) => document.querySelector(selector)?.classList.contains("typing"));
  const live = () => act(() => sockets.at(-1)?.onmessage?.({ data: new Uint8Array([65]).buffer }));

  it("shows that keys go to the session only with the focus and a live stream", () => {
    render(<LiveTerminal name="m1" />);
    const area = made[0]?.textarea;
    act(() => area?.focus());
    // The focus alone: the stream has not come.
    expect(typing()).toEqual([false, false]);
    live();
    expect(typing()).toEqual([true, true]);
    act(() => sockets[0]?.onclose?.({ code: 1011 }));
    expect(document.activeElement).toBe(area);
    expect(document.querySelector(".terminal-status")?.textContent).toMatch(/^Not connected/);
    expect(typing()).toEqual([false, false]);
  });

  it("does not show it while the stream is live without the focus", () => {
    render(<LiveTerminal name="m1" />);
    live();
    expect(typing()).toEqual([false, false]);
    act(() => made[0]?.textarea.focus());
    expect(typing()).toEqual([true, true]);
    act(() => made[0]?.textarea.blur());
    expect(typing()).toEqual([false, false]);
  });
});

describe("the live terminal's size", () => {
  it("never tells the server fewer than 80 columns, at first and after each resize", () => {
    fits.size = { cols: 41, rows: 30 };
    render(<LiveTerminal name="m1" />);
    const socket = sockets[0];
    act(() => socket?.onopen?.());
    act(() => socket?.onmessage?.({ data: new Uint8Array([65]).buffer }));
    fits.size = { cols: 20, rows: 12 };
    act(() => resized[0]?.());
    fits.size = { cols: 132, rows: 40 };
    act(() => resized[0]?.());
    expect(socket?.sent).toEqual([{ cols: 80, rows: 30 }, { cols: 80, rows: 12 }, { cols: 132, rows: 40 }]);
  });

  it("reads the font again and fits again when the window crosses 720px", () => {
    let cross = () => {};
    const asked: string[] = [];
    vi.stubGlobal("matchMedia", (query: string) => {
      asked.push(query);
      return { matches: false, addEventListener: (_: string, run: () => void) => void (cross = run), removeEventListener() {} };
    });
    const style = document.createElement("style");
    style.textContent = ".terminal-screen { font-size: 13.5px; } .terminal-screen.phone { font-size: 13px; }";
    document.head.append(style);
    render(<LiveTerminal name="m1" />);
    expect(asked).toContain("(max-width: 720px)");
    expect(made[0]?.options.fontSize).toBe(13.5);
    // happy-dom evaluates no media query in a stylesheet: a class stands in for terminal.css's.
    document.querySelector(".terminal-screen")?.classList.add("phone");
    fits.size = { cols: 90, rows: 20 };
    act(() => cross());
    expect(made[0]?.options.fontSize).toBe(13);
    expect(made[0]?.cols).toBe(90);
    style.remove();
  });
});
