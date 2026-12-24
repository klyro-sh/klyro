// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/inbox"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityView } from "../../src/web/shared-admin";
import { App } from "./App";
import { api } from "./api";
import { type Identity, IdentityProvider, useIdentity } from "./identity";
import { askIdentity, clearToken, storedToken, storeToken } from "./session";
import { at, type Call, fail, stubFetch } from "./test-fetch";
import { flush, recordSignals, removePasskey, stubPasskey, stubStorage } from "./test-passkey";

configure({ asyncUtilTimeout: 3_000 });

const TOKEN = "fake-test-token";
const OFF: IdentityView = { signIn: false, passkey: true, signedIn: false, recovery: "How to get back in." };
const OUT: IdentityView = { ...OFF, signIn: true };
const IN: IdentityView = { ...OUT, signedIn: true };
const HEADING = { name: "Sign in to Klyro" };

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let signals: Map<string, AbortSignal>;

beforeEach(() => {
  calls = [];
  routes = {};
  stubStorage();
  stubFetch(
    () => routes,
    () => calls,
  );
  signals = recordSignals();
  at("/board");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  removePasskey();
});

const reads = () => calls.filter((c) => c.path === "/api/identity");
/** Holds each `/api/identity` back; the returned list answers them in order. */
function held(): Array<(view: IdentityView) => void> {
  const answers: Array<(view: IdentityView) => void> = [];
  routes["GET /api/identity"] = () => new Promise((done) => answers.push(done));
  return answers;
}
const storage = (key: string | null) => act(() => void dispatchEvent(new StorageEvent("storage", { key })));

describe("the first read of /api/identity", () => {
  it("shows only the logo link until it answers, and is the only request", async () => {
    const answers = held();
    render(<App />);
    await flush();
    expect(within(screen.getByRole("banner")).getByRole("link").querySelector("img")?.alt).toBe("Klyro");
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("main").childNodes).toHaveLength(0);
    expect(calls.map((c) => c.path)).toEqual(["/api/identity"]);
    expect(calls[0]?.headers["X-Klyro"]).toBe("1");

    await act(async () => answers[0]?.(OFF));
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Views" })).toBeTruthy();
  });

  it.each([
    ["signIn false", OFF],
    ["a 404", undefined],
    ["a 500", fail(500, "identity broke")],
    ["a network error", () => Promise.reject(new TypeError("identity broke"))],
  ])("%s shows the Board, with no alert from that read", async (_name, answer) => {
    if (answer !== undefined) routes["GET /api/identity"] = answer;
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
    await flush();
    for (const alert of screen.queryAllByRole("alert")) expect(alert.textContent).not.toMatch(/identity/);
  });

  it("comes first over Tailscale too, and is made again when asked for", async () => {
    routes["GET /api/identity"] = OUT;
    render(<App remote />);
    expect(await screen.findByRole("heading", HEADING)).toBeTruthy();
    expect(calls.map((c) => c.path)).toEqual(["/api/identity"]);
    act(() => askIdentity());
    await flush();
    await storage(null);
    await flush();
    act(() => void dispatchEvent(new Event("focus")));
    await flush();
    expect(calls.map((c) => c.path)).toEqual(Array.from({ length: 4 }, () => "/api/identity"));
  });
});

describe("how often it is read", () => {
  it("is exactly one request in 5 minutes on the sign-in screen", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const answer = async (path: string): Promise<Response> => {
      calls.push({ path, headers: {} });
      return path === "/api/identity" ? new Response(JSON.stringify(OUT)) : new Response(JSON.stringify({ error: "sign in first" }), { status: 401 });
    };
    vi.stubGlobal("fetch", answer);
    render(<App />);
    await flush();
    expect(screen.getByRole("heading", HEADING)).toBeTruthy();
    for (let i = 0; i < 30; i++) {
      act(() => void vi.advanceTimersByTime(10_000));
      await flush();
    }
    expect(calls.map((c) => c.path)).toEqual(["/api/identity"]);
  });

  it.each([undefined, TOKEN])("is once when it answers 401 itself (token: %s)", async (token) => {
    if (token !== undefined) storeToken(token);
    routes["GET /api/identity"] = fail(401, "sign in first");
    render(<App />);
    await screen.findByRole("heading", { name: "Board" });
    await flush();
    expect(reads()).toHaveLength(1);
  });

  it("is at most two for five 401s at once", async () => {
    routes["GET /api/identity"] = OFF;
    render(<App />);
    await screen.findByRole("heading", { name: "Board" });
    await flush();
    const before = reads().length;
    routes["GET /api/refused"] = fail(401, "sign in first");
    await act(async () => void (await Promise.allSettled(Array.from({ length: 5 }, () => api("/api/refused")))));
    await flush();
    const more = reads().length - before;
    expect(more).toBeGreaterThanOrEqual(1);
    expect(more).toBeLessThanOrEqual(2);
  });
});

describe("a later read", () => {
  it.each<[string, string | undefined, () => void, IdentityView, IdentityView]>([
    ["stored", undefined, () => void storeToken(TOKEN), OUT, IN],
    [
      "cleared",
      TOKEN,
      () => {
        clearToken();
        askIdentity();
      },
      IN,
      OUT,
    ],
  ])("has its answer dropped when a token is %s meanwhile, and one more follows", async (_name, before, change, stale, fresh) => {
    if (before !== undefined) storeToken(before);
    const answers = held();
    render(<App />);
    await flush();
    act(change);
    await flush();
    expect(reads()).toHaveLength(1);
    await act(async () => answers[0]?.(stale));
    await flush();
    expect(reads()).toHaveLength(2);
    expect(screen.getByRole("main").childNodes).toHaveLength(0);
    await act(async () => answers[1]?.(fresh));
    await flush();
    expect(screen.queryByRole("heading", HEADING) !== null).toBe(fresh === OUT);
    expect(reads()).toHaveLength(2);
  });

  it("keeps a draft in the view when the answer is equal, and the page when it fails", async () => {
    at("/memory");
    routes["GET /api/memory"] = { repos: [{ repo: "o/r", live: 0, retired: 0 }], repo: "o/r", facts: [] };
    routes["GET /api/identity"] = OFF;
    render(<App />);
    const field = await waitFor(() => {
      const found = screen.getByRole("main").querySelector<HTMLInputElement>("input:not([type=checkbox])");
      if (found === null) throw new Error("no field yet");
      return found;
    });
    fireEvent.change(field, { target: { value: "a draft" } });
    act(() => askIdentity());
    await flush();
    expect(reads()).toHaveLength(2);
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("a draft");

    routes["GET /api/identity"] = fail(500, "identity broke");
    act(() => askIdentity());
    await flush();
    expect(reads()).toHaveLength(3);
    expect(field.isConnected).toBe(true);
    expect(screen.queryByText(/identity broke/)).toBeNull();
  });

  it("clears a token the server does not know, with no second read", async () => {
    storeToken(TOKEN);
    routes["GET /api/identity"] = OUT;
    render(<App />);
    expect(await screen.findByRole("heading", HEADING)).toBeTruthy();
    await flush();
    expect(reads()).toHaveLength(1);
    expect(reads()[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(storedToken()).toBeUndefined();
  });
});

describe("the screen in place of the page", () => {
  /** What the header of a signed-in page holds, by role and name. */
  const parts = () => [
    screen.queryByRole("navigation", { name: "Views" }),
    screen.queryByRole("button", { name: "Turn on", hidden: true }),
    within(screen.getByRole("banner")).queryByRole("status", { name: "Connection" }),
  ].map((part) => part !== null);

  /** The page with the Board, the chip, the stream and an open dialog. */
  async function open(view: IdentityView): Promise<void> {
    routes["GET /api/identity"] = view;
    routes["GET /api/away"] = { away: false, hours: null, timeZone: "UTC" };
    routes["GET /api/events"] = () => new Promise(() => {});
    render(<App />);
    const turnOn = await screen.findByRole("button", { name: "Turn on" });
    expect(parts()).toEqual([true, true, true]);
    fireEvent.click(turnOn);
    expect(document.querySelector("dialog")).not.toBeNull();
    await flush();
    expect(signals.get("/api/events")?.aborted).toBe(false);
  }
  async function replaced(): Promise<void> {
    const heading = await screen.findByRole("heading", HEADING);
    await flush();
    expect(screen.queryByRole("heading", { name: "Board" })).toBeNull();
    expect(parts()).toEqual([false, false, false]);
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(document.querySelector("dialog")).toBeNull();
    expect(signals.get("/api/events")?.aborted).toBe(true);
    expect(document.title).toBe("Sign in · Klyro");
    expect(document.activeElement).toBe(heading);
  }

  it("comes after a 401 from a view with no token stored", async () => {
    await open(OFF);
    routes["GET /api/identity"] = OUT;
    routes["GET /api/now"] = fail(401, "sign in first");
    await act(async () => void (await api("/api/now").catch(() => {})));
    await replaced();
  });

  it.each(["klyro.signin", null])("comes after another tab signed out (storage event with key %s)", async (key) => {
    storeToken(TOKEN);
    await open(IN);
    clearToken();
    routes["GET /api/identity"] = OUT;
    await storage(key);
    await replaced();
  });

  it("does not come for another key", async () => {
    await open(OFF);
    routes["GET /api/identity"] = OUT;
    await storage("klyro.theme");
    await flush();
    expect(reads()).toHaveLength(1);
  });

  it("does not take the focus on a page load", async () => {
    routes["GET /api/identity"] = OUT;
    render(<App />);
    const heading = await screen.findByRole("heading", HEADING);
    await flush();
    expect(document.activeElement).not.toBe(heading);
  });
});

describe("while the screen shows", () => {
  const visible = () => act(() => void document.dispatchEvent(new Event("visibilitychange")));
  const focus = () => act(() => void dispatchEvent(new Event("focus")));

  it("a visible tab and a window focus each ask again, and signIn false opens the page", async () => {
    routes["GET /api/identity"] = OUT;
    render(<App />);
    await screen.findByRole("heading", HEADING);
    await flush();
    visible();
    await flush();
    expect(reads()).toHaveLength(2);
    focus();
    await flush();
    expect(reads()).toHaveLength(3);
    routes["GET /api/identity"] = OFF;
    focus();
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
    const open = reads().length;
    focus();
    visible();
    await flush();
    expect(reads()).toHaveLength(open);
  });

  it("neither asks during an attempt, and one read follows it", async () => {
    const { get } = stubPasskey();
    let cancel: (e: Error) => void = () => {};
    get.mockImplementation(() => new Promise((_done, reject) => (cancel = reject)));
    routes["GET /api/identity"] = OUT;
    routes["POST /api/signin/options"] = { challenge: "abc" };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with your passkey" }));
    await waitFor(() => expect(get).toHaveBeenCalled());
    focus();
    visible();
    await flush();
    expect(reads()).toHaveLength(1);
    await act(async () => cancel(new Error("closed")));
    await flush();
    expect(reads()).toHaveLength(2);
  });
});

describe("reread", () => {
  let identity: Identity | undefined;
  const Probe = () => {
    identity = useIdentity();
    return null;
  };
  const provider = () => render(<IdentityProvider><Probe /></IdentityProvider>);

  it("starts a read when none is open, joins one that is, and waits for its answer", async () => {
    const answers = held();
    provider();
    await flush();
    await act(async () => answers[0]?.(OFF));
    const released = vi.fn();
    void identity?.reread().then(released);
    void identity?.reread().then(released);
    await flush();
    expect(reads()).toHaveLength(2);
    expect(released).not.toHaveBeenCalled();
    await act(async () => answers[1]?.(OFF));
    await flush();
    expect(released).toHaveBeenCalledTimes(2);
    expect(reads()).toHaveLength(2);
  });

  it("releases who waits when the provider goes away with a read open", async () => {
    held();
    const { unmount } = provider();
    await flush();
    const released = vi.fn();
    void identity?.reread().then(released);
    await flush();
    expect(released).not.toHaveBeenCalled();
    unmount();
    await flush();
    expect(released).toHaveBeenCalledTimes(1);
  });
});
