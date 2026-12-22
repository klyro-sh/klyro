// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/sessions"}
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App";
import { onAskIdentity, storeToken } from "../../session";
import { at, type Call, stubFetch } from "../../test-fetch";
import { LiveTerminal } from "./LiveTerminal";
import { made } from "./test-xterm";

vi.mock("@xterm/xterm", async () => (await import("./test-xterm")).xterm);
vi.mock("@xterm/addon-fit", async () => (await import("./test-xterm")).addonFit);
vi.mock("@xterm/addon-search", async () => (await import("./test-xterm")).addonSearch);
vi.mock("@xterm/addon-web-links", async () => (await import("./test-xterm")).addonWebLinks);

const TOKEN = "fake-test-token";

/** A socket the test opens, answers and closes. */
class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  sent: unknown[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: unknown }) => void;
  onclose?: (event: { code: number }) => void;
  constructor() {
    sockets.push(this);
  }
  send(data: unknown) {
    this.sent.push(typeof data === "string" ? JSON.parse(data) : data);
  }
  close() {
    this.readyState = 3;
  }
  opened() {
    this.readyState = 1;
    this.onopen?.();
  }
  screen() {
    this.onmessage?.({ data: new Uint8Array([65]).buffer });
  }
  closed(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}
let sockets: FakeSocket[] = [];
const socket = (n = 0): FakeSocket => {
  const found = sockets[n];
  if (found === undefined) throw new Error(`no socket ${n}`);
  return found;
};
const term = () => {
  const found = made[0];
  if (found === undefined) throw new Error("no terminal");
  return found;
};

let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  made.length = 0;
  sockets = [];
  calls = [];
  routes = {};
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  vi.stubGlobal("WebSocket", FakeSocket);
  stubFetch(
    () => routes,
    () => calls,
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the live terminal and sign-in", () => {
  it("sends the token in the first message only when one is stored, read as the socket opens", () => {
    render(<LiveTerminal name="klyro-triage" />);
    act(() => socket().opened());
    expect(socket().sent).toEqual([{ cols: 80, rows: 24 }]);
    cleanup();

    render(<LiveTerminal name="klyro-triage" />);
    storeToken(TOKEN);
    act(() => socket(1).opened());
    expect(socket(1).sent).toEqual([{ cols: 80, rows: 24, token: TOKEN }]);
  });

  it("holds a resize back until the first screen, then sends the newest size once, also after a reconnect", () => {
    vi.useFakeTimers();
    render(<LiveTerminal name="klyro-triage" />);
    act(() => socket().opened());
    act(() => {
      term().resize(100, 30);
      term().resize(120, 40);
    });
    expect(socket().sent).toHaveLength(1);
    act(() => socket().screen());
    expect(socket().sent.slice(1)).toEqual([{ cols: 120, rows: 40 }]);
    act(() => socket().screen());
    expect(socket().sent).toHaveLength(2);
    act(() => term().resize(90, 20));
    expect(socket().sent.slice(2)).toEqual([{ cols: 90, rows: 20 }]);

    act(() => socket().closed(1011));
    act(() => void vi.advanceTimersByTime(1_000));
    act(() => socket(1).opened());
    expect(socket(1).sent).toEqual([{ cols: 90, rows: 20 }]);
    act(() => {
      term().resize(70, 10);
      term().resize(60, 9);
    });
    expect(socket(1).sent).toHaveLength(1);
    act(() => socket(1).screen());
    expect(socket(1).sent.slice(1)).toEqual([{ cols: 60, rows: 9 }]);
  });

  it("asks App once when the server closes it with 1008, and not on another close", () => {
    const asked = vi.fn();
    const stop = onAskIdentity(asked);
    render(<LiveTerminal name="klyro-triage" />);
    act(() => socket().closed(1011));
    expect(asked).not.toHaveBeenCalled();
    cleanup();
    render(<LiveTerminal name="klyro-triage" />);
    act(() => socket(1).closed(1008));
    expect(asked).toHaveBeenCalledTimes(1);
    stop();
  });

  it("closes the socket when the sign-in screen replaces the Sessions page", async () => {
    at("/sessions?session=klyro-worker-x");
    const identity = { signIn: false, passkey: true, signedIn: false, recovery: "r" };
    routes["GET /api/identity"] = () => identity;
    routes["GET /api/sessions"] = { sessions: [{ name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" }] };
    render(<App />);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    act(() => socket().opened());
    identity.signIn = true;
    act(() => socket().closed(1008));
    expect(await screen.findByRole("heading", { name: "Sign in to Klyro" })).toBeTruthy();
    expect(document.querySelector(".terminal")).toBeNull();
    expect(sockets).toHaveLength(1);
    expect(socket().readyState).toBe(3);
  });

  it("closes an open socket when another request's 401 brings the screen", async () => {
    at("/sessions?session=klyro-worker-x");
    const identity = { signIn: false, passkey: true, signedIn: false, recovery: "r" };
    routes["GET /api/identity"] = () => identity;
    routes["GET /api/sessions"] = { sessions: [{ name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" }] };
    render(<App />);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    act(() => socket().opened());
    act(() => socket().screen());
    expect(socket().readyState).toBe(1);
    identity.signIn = true;
    act(() => void dispatchEvent(new StorageEvent("storage", { key: null })));
    await screen.findByRole("heading", { name: "Sign in to Klyro" });
    expect(socket().readyState).toBe(3);
  });
});
