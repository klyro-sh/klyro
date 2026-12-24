// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/inbox"}
// Signing in, registering a device and signing out on the Tailscale page, and what it shows until it knows which views it has.
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type IdentityView, NEEDS_CODE } from "../../src/web/shared-admin";
import { App, screenOf } from "./App";
import { api } from "./api";
import { clearToken, storedToken, storeToken } from "./session";
import { at, type Call, fail, stubFetch } from "./test-fetch";
import { dismissed, flush, recordSignals, removePasskey, stubPasskey, stubStorage } from "./test-passkey";
import { made } from "./views/terminal/test-xterm";

vi.mock("@xterm/xterm", async () => (await import("./views/terminal/test-xterm")).xterm);
vi.mock("@xterm/addon-fit", async () => (await import("./views/terminal/test-xterm")).addonFit);
vi.mock("@xterm/addon-search", async () => (await import("./views/terminal/test-xterm")).addonSearch);
vi.mock("@xterm/addon-web-links", async () => (await import("./views/terminal/test-xterm")).addonWebLinks);

configure({ asyncUtilTimeout: 3_000 });

const TOKEN = "fake-test-token";
const CODE = "FAKE1-CODE1";
const ENROLL_CODE = "FAKE2-CODE2";
const HEADING = { name: "Sign in to Klyro" };
const network = () => Promise.reject(new TypeError("Failed to fetch"));

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let signals: Map<string, AbortSignal>;
let passkey: ReturnType<typeof stubPasskey>;
/** What the server knows; the stand-in routes answer from it and from each request's token, as the real ones do. */
let server: { signIn: boolean; passkey: boolean; full: boolean; live: boolean };

const signed = () => server.live && calls.at(-1)?.headers.Authorization === `Bearer ${TOKEN}`;

beforeEach(() => {
  calls = [];
  made.length = 0;
  server = { signIn: true, passkey: true, full: false, live: true };
  routes = {
    "GET /api/identity": (): IdentityView => ({ signIn: server.signIn, passkey: server.passkey, signedIn: signed(), recovery: "How to get back in." }),
    "GET /api/decisions": { decisions: [], passkey: true, remote: true },
    "GET /api/away": { away: false, hours: null, timeZone: "UTC" },
    "GET /api/sessions": { sessions: [{ name: "klyro-worker-x", role: "worker", ref: "o/r#2", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" }] },
    "GET /api/memory": { repos: [{ repo: "o/r", live: 0, retired: 0 }], repo: "o/r", facts: [] },
    "GET /api/events": () => new Promise(() => {}),
    "POST /api/signin/options": { challenge: "sign-in" },
    "POST /api/signin": { token: TOKEN, expiresAt: "2026-12-23T00:00:00Z" },
    "POST /api/passkey/options": { challenge: "register" },
    "POST /api/passkey/register": () => {
      server.passkey = true;
      return { registered: true, token: TOKEN, expiresAt: "2026-12-23T00:00:00Z" };
    },
  };
  stubStorage();
  stubFetch(
    () => routes,
    () => calls,
  );
  // The server's own check before any route: a request with no live token is refused while sign-in is on.
  const answer = fetch;
  vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => {
    const headers = init.headers as Record<string, string>;
    const open = path === "/api/identity" || path.startsWith("/api/signin") || path.startsWith("/api/passkey");
    if (open || !server.signIn || (server.live && headers.Authorization === `Bearer ${TOKEN}`)) return answer(path, init);
    calls.push({ path, headers });
    return Promise.resolve(new Response(JSON.stringify({ error: "sign in first" }), { status: 401 }));
  });
  signals = recordSignals();
  passkey = stubPasskey();
  at("/inbox?decision=d1");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
});

const paths = () => calls.map((c) => c.path);
const sent = (path: string) => calls.filter((c) => c.path === path);
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const signInButton = () => screen.findByRole("button", { name: "Sign in with your passkey" }) as Promise<HTMLButtonElement>;
const codeField = () => screen.queryByLabelText("One-time code") as HTMLInputElement | null;
const enrollField = () => screen.queryByLabelText("Enrollment code") as HTMLInputElement | null;
const press = async (element: HTMLElement) => {
  fireEvent.click(element);
  await flush();
};
const type = (field: HTMLInputElement | null, text: string) => {
  if (field === null) throw new Error("no field");
  fireEvent.change(field, { target: { value: text } });
};
const alertText = () => screen.queryByRole("alert")?.textContent ?? "";
const statusText = () => screen.queryAllByRole("status").map((s) => s.textContent).join(" ");
const nav = () => screen.queryByRole("navigation", { name: "Views" });
const links = () => within(nav() as HTMLElement).getAllByRole("link");
const primaries = () => screen.getAllByRole("button").filter((b) => !/k-button-(secondary|danger|text)/.test(b.className)).map((b) => b.textContent);
const inbox = () => screen.findByRole("heading", { level: 1, name: /decision waits for you$|^Inbox$/ });

/** The page with the sign-in screen up. */
async function signedOut(): Promise<void> {
  render(<App remote />);
  await screen.findByRole("heading", HEADING);
  await flush();
}
/** The page signed in, with a view open. */
async function signedIn(): Promise<void> {
  storeToken(TOKEN);
  render(<App remote />);
  await flush();
}
/** The form that registers this device, with a code typed. */
async function enrolling(): Promise<void> {
  await signedOut();
  if (server.passkey) await press(button("Register this device"));
  type(enrollField(), ENROLL_CODE);
}

describe("screenOf", () => {
  const view = { signIn: true, passkey: true, signedIn: true, recovery: "" };
  const signedIn = { settled: true, view, leaving: undefined };
  const signInOff = { ...signedIn, view: { ...view, signIn: false, signedIn: false } };
  const unknown = { ...signedIn, view: undefined };
  const failed = { error: "No answer." };

  it.each([
    ["before the first answer", { ...unknown, settled: false }, "logo"],
    ["while a sign-in is needed", { ...signedIn, view: { ...view, signedIn: false } }, "signin"],
    ["while signing out", { ...signedIn, leaving: {} }, "leaving"],
    ["after a sign-out whose read failed", { ...signedIn, leaving: failed }, "left"],
  ])("shows no view %s, whatever is known of remote.full", (_when, identity, kind) => {
    for (const full of ["reading", "on", "off", "asking", "refused", failed] as const)
      for (const remote of [true, false]) expect(screenOf(remote, identity, full).kind).toBe(kind);
  });

  it.each([
    ["signed in", signedIn, "loading", "error"],
    ["with sign-in off", signInOff, "frame", "smaller"],
    ["with an unknown sign-in", unknown, "frame", "smaller"],
  ])("follows remote.full %s", (_when, identity, reading, afterFailure) => {
    const shown = (full: Parameters<typeof screenOf>[2]) => {
      const now = screenOf(true, identity, full);
      if (now.kind !== "views") return now.kind;
      return !now.known ? "frame" : now.full ? "full" : "smaller";
    };
    expect([shown("on"), shown("off"), shown("asking"), shown("refused")]).toEqual(["full", "smaller", "loading", "error"]);
    expect([shown("reading"), shown(failed)]).toEqual([reading, afterFailure]);
  });

  it("shows the views on the localhost page without knowing remote.full", () => {
    for (const identity of [signedIn, signInOff, unknown]) expect(screenOf(false, identity, "reading")).toEqual({ kind: "views", known: true, full: false });
  });
});

describe("signed out", () => {
  it("shows only the logo until /api/identity answers", async () => {
    routes["GET /api/identity"] = () => new Promise(() => {});
    render(<App remote />);
    await flush();
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByAltText("Klyro")).toBeTruthy();
    expect(screen.getByRole("main").childNodes).toHaveLength(0);
    expect(paths()).toEqual(["/api/identity"]);
  });

  it("shows the screen with no navigation, keeps the address, and asks for nothing else", async () => {
    await signedOut();
    expect(nav()).toBeNull();
    expect(paths()).toEqual(["/api/identity"]);
    expect(location.pathname + location.search).toBe("/inbox?decision=d1");
    expect(document.title).toBe("Sign in · Klyro");
  });
});

describe("signing in", () => {
  it("sends no code with a passkey the server knows, then opens the address's view with no reload", async () => {
    await signedOut();
    const root = document.body.firstElementChild;
    await press(button("Sign in with your passkey"));
    expect(await inbox()).toBeTruthy();
    expect(sent("/api/signin").map((c) => c.body)).toEqual([{ assertion: { id: "fake-assertion" } }]);
    expect(paths().indexOf("/api/decisions")).toBeGreaterThan(paths().indexOf("/api/signin"));
    expect(document.body.firstElementChild).toBe(root);
    expect(location.pathname + location.search).toBe("/inbox?decision=d1");
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("opens the code field when the server asks for a code, and sends it with new options", async () => {
    routes["POST /api/signin"] = fail(403, NEEDS_CODE);
    await signedOut();
    expect(codeField()).toBeNull();
    await press(button("Sign in with your passkey"));
    expect(codeField()).not.toBeNull();
    expect(screen.getAllByText("klyro identity code", { selector: "p.muted code" })).toHaveLength(1);
    expect(enrollField()).toBeNull();
    type(codeField(), CODE);
    routes["POST /api/signin"] = { token: TOKEN };
    await press(button("Sign in with your passkey"));
    expect(sent("/api/signin/options")).toHaveLength(2);
    expect(sent("/api/signin").at(-1)?.body).toEqual({ assertion: { id: "fake-assertion" }, code: CODE });
    expect(await inbox()).toBeTruthy();
  });

  it("opens a view that only the full portal has, also after a second sign-in", async () => {
    at("/memory");
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: true };
    await signedOut();
    await press(button("Sign in with your passkey"));
    expect(await screen.findByRole("heading", { level: 1, name: "Memory" })).toBeTruthy();
    // The session ends on the server; the next request brings the screen back.
    server.live = false;
    await act(async () => void (await api("/api/memory").catch(() => {})));
    await signInButton();
    server.live = true;
    const before = calls.length;
    await press(await signInButton());
    expect(await screen.findByRole("heading", { level: 1, name: "Memory" })).toBeTruthy();
    expect(paths().slice(before)).toContain("/api/decisions");
    expect(location.pathname).toBe("/memory");
  });

  it("mounts no view and no navigation while remote.full is read", async () => {
    let answer: (v: unknown) => void = () => {};
    routes["GET /api/decisions"] = () => new Promise((done) => (answer = done));
    await signedIn();
    expect(nav()).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(paths()).toEqual(["/api/identity", "/api/decisions"]);
    await act(async () => answer({ decisions: [], passkey: true, remote: true }));
    expect(await inbox()).toBeTruthy();
  });

  it.each(["this device is not let in: only the owner's Tailscale login, on an untagged device", "busy; try again"])("shows a 403 that asks for no code (%s), and opens no code field", async (text) => {
    routes["POST /api/signin"] = fail(403, text);
    await signedOut();
    await press(button("Sign in with your passkey"));
    expect(alertText()).toContain(text);
    expect(codeField()).toBeNull();
  });

  it("sends nothing after a cancelled prompt, keeps the button, and points to registering this device", async () => {
    passkey.get.mockRejectedValue(dismissed());
    await signedOut();
    await press(button("Sign in with your passkey"));
    expect(sent("/api/signin")).toHaveLength(0);
    expect(alertText()).toMatch(/cancelled or timed out.*register this device/);
    expect(button("Sign in with your passkey").disabled).toBe(false);
    expect(button("Register this device")).toBeTruthy();
  });

  it.each([
    ["no answer", network],
    ["an answer that is not Klyro's", () => ({ login: "a hotel's page" })],
  ])("names this device's connection and Klyro's machine after %s", async (_name, answer) => {
    routes["POST /api/signin/options"] = answer;
    await signedOut();
    await press(button("Sign in with your passkey"));
    expect(alertText()).toContain("this device's connection");
    expect(alertText()).toContain("Klyro's machine");
    expect(passkey.get).not.toHaveBeenCalled();
  });

  it("has one primary button: signing in, then the submit of the form that registers, and back", async () => {
    await signedOut();
    expect(primaries()).toEqual(["Sign in with your passkey"]);
    await press(button("Register this device"));
    expect(primaries()).toEqual(["Register a passkey"]);
    expect(document.activeElement).toBe(enrollField());
    await press(button("Back to sign in"));
    expect(primaries()).toEqual(["Sign in with your passkey"]);
    expect(document.activeElement).toBe(screen.getByRole("heading", HEADING));
  });
});

describe("registering this device", () => {
  it.each([true, false])("sends the enrollment code only for the options, and opens the page with the token (passkey: %s)", async (registered) => {
    server.passkey = registered;
    await enrolling();
    expect(screen.getByText("klyro remote enroll", { selector: "code" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back to sign in" }) !== null).toBe(registered);
    await press(button("Register a passkey"));
    expect(calls.filter((c) => c.body !== undefined).map((c) => [c.path, c.body])).toEqual([
      ["/api/passkey/options", { code: ENROLL_CODE }],
      ["/api/passkey/register", { response: { id: "fake-registration" } }],
    ]);
    expect(storedToken()).toBe(TOKEN);
    expect(await inbox()).toBeTruthy();
  });

  it("never sends one form's code as the other's", async () => {
    await signedOut();
    await press(button("Enter a code"));
    type(codeField(), CODE);
    await press(button("Register this device"));
    expect(enrollField()?.value).toBe("");
    type(enrollField(), ENROLL_CODE);
    routes["POST /api/passkey/options"] = fail(403, "that code is wrong");
    await press(button("Register a passkey"));
    expect(enrollField()?.value).toBe(ENROLL_CODE);
    await press(button("Back to sign in"));
    expect(codeField()?.value).toBe(CODE);
    await press(button("Sign in with your passkey"));
    for (const { path, body } of calls) {
      const text = JSON.stringify(body ?? {});
      expect(text.includes(CODE), path).toBe(path === "/api/signin");
      expect(text.includes(ENROLL_CODE), path).toBe(path === "/api/passkey/options");
    }
  });

  it("says that the device is not registered after a cancelled prompt, and asks for a new code", async () => {
    passkey.create.mockRejectedValue(dismissed());
    await enrolling();
    await press(button("Register a passkey"));
    expect(statusText()).toContain("This device is not registered");
    expect(statusText()).toMatch(/get a new enrollment code with klyro remote enroll/);
    expect(document.body.textContent).not.toMatch(/passkey is registered|may be registered/);
    expect(enrollField()?.value).toBe("");
    expect(sent("/api/passkey/register")).toHaveLength(0);
  });

  it.each([
    ["a 500", fail(500, "devices.json cannot be written")],
    ["no answer", network],
  ])("names both ways on when the registration ends with %s", async (_name, answer) => {
    routes["POST /api/passkey/register"] = answer;
    await enrolling();
    await press(button("Register a passkey"));
    expect(alertText()).toContain("The registration did not finish");
    expect(statusText()).toContain("This device may be registered");
    expect(statusText()).toContain("klyro identity code");
    expect(statusText()).toContain("klyro remote enroll");
    await press(button("Back to sign in"));
    expect(codeField()?.value).toBe("");
  });

  it("names both ways on when neither the registration nor the read after it is answered, on a page with no passkey before", async () => {
    server.passkey = false;
    routes["POST /api/passkey/register"] = network;
    await enrolling();
    routes["GET /api/identity"] = network;
    await press(button("Register a passkey"));
    expect(statusText()).toContain("This device may be registered");
    expect(statusText()).toContain("klyro identity code");
    expect(statusText()).toContain("klyro remote enroll");
    expect(statusText()).not.toContain("no passkey");
  });

  it("keeps the focus on the heading when the owner goes back after an attempt, with the code field open", async () => {
    passkey.create.mockRejectedValue(new DOMException("The authenticator was previously registered.", "InvalidStateError"));
    await signedOut();
    await press(button("Enter a code"));
    await press(button("Register this device"));
    type(enrollField(), ENROLL_CODE);
    await press(button("Register a passkey"));
    await press(button("Back to sign in"));
    expect(codeField()).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", HEADING));
  });

  it("opens no sign-in code field after a registration whose session is refused", async () => {
    await enrolling();
    routes["GET /api/identity"] = { signIn: true, passkey: true, signedIn: false, recovery: "" };
    await press(button("Register a passkey"));
    expect(sent("/api/passkey/register")).toHaveLength(1);
    expect(alertText()).toContain("The sign-in did not hold. Try again.");
    expect(button("Sign in with your passkey")).toBeTruthy();
    expect(codeField()).toBeNull();
  });

  it("points a device that already has a passkey to signing in, and asks for no new enrollment code", async () => {
    passkey.create.mockRejectedValue(new DOMException("The authenticator was previously registered.", "InvalidStateError"));
    await enrolling();
    await press(button("Register a passkey"));
    expect(alertText()).toContain("Already registeredThis device already has a passkey for this page.");
    expect(statusText()).toContain("Go back and sign in");
    expect(statusText()).toContain("klyro identity code");
    expect(statusText()).not.toMatch(/not registered|klyro remote enroll/);
    expect(sent("/api/passkey/register")).toHaveLength(0);
  });
});

describe("with sign-in off or unknown", () => {
  it("shows the views and the navigation, with More on a narrow screen only and no Sign out", async () => {
    server.signIn = false;
    at("/more");
    render(<App remote />);
    expect(await screen.findByRole("heading", { level: 1, name: "More" })).toBeTruthy();
    expect(links().map((a) => a.textContent?.replace(/ .*/, ""))).toEqual(["Inbox", "Sessions", "More"]);
    expect(links()[2]?.classList.contains("side-phone")).toBe(true);
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it.each([
    ["a network error", network],
    ["a 500", fail(500, "identity broke")],
  ])("goes on after a first read that ends with %s, until a 401 brings the screen", async (_name, answer) => {
    const identity = routes["GET /api/identity"];
    routes["GET /api/identity"] = answer;
    server.signIn = false;
    render(<App remote />);
    expect(await inbox()).toBeTruthy();
    routes["GET /api/identity"] = identity;
    server.signIn = true;
    await act(async () => void (await api("/api/decisions").catch(() => {})));
    expect(await screen.findByRole("heading", HEADING)).toBeTruthy();
    expect(nav()).toBeNull();
  });
});

describe("when remote.full cannot be read", () => {
  const OUT: IdentityView = { signIn: true, passkey: true, signedIn: false, recovery: "r" };
  const IN: IdentityView = { ...OUT, signedIn: true };
  const OFF: IdentityView = { ...OUT, signIn: false };
  /** `/api/identity` answers `first` once, a failure when undefined, and that a sign-in is needed from then on. */
  const identityThenOut = (first: IdentityView | undefined) => {
    let asked = 0;
    return () => {
      if (asked++ > 0) return OUT;
      if (first === undefined) throw new TypeError("Failed to fetch");
      return first;
    };
  };
  const noViews = () => {
    expect(nav()).toBeNull();
    expect(screen.queryByRole("heading", { level: 1, name: /decision waits for you$|^Inbox$/ })).toBeNull();
  };

  it.each<[string, IdentityView | undefined]>([
    ["known", IN],
    ["off", OFF],
    ["unknown", undefined],
  ])("a 401 with sign-in %s brings the screen, and no view", async (_name, first) => {
    storeToken(TOKEN);
    routes["GET /api/identity"] = identityThenOut(first);
    routes["GET /api/decisions"] = fail(401, "sign in first");
    render(<App remote />);
    expect(await screen.findByRole("heading", HEADING)).toBeTruthy();
    await flush();
    noViews();
  });

  it.each([
    ["fails", fail(500, "identity broke")],
    ["still says signed in", IN],
    ["says that sign-in is off", OFF],
  ])("a 401 after which /api/identity %s shows an error, and asks again only on Try again", async (_name, then) => {
    routes["GET /api/decisions"] = fail(401, "sign in first");
    routes["GET /api/identity"] = () => {
      routes["GET /api/identity"] = then;
      return IN;
    };
    storeToken(TOKEN);
    render(<App remote />);
    const retry = await screen.findByRole("button", { name: "Try again" });
    noViews();
    const before = calls.length;
    await flush();
    expect(calls).toHaveLength(before);

    routes["GET /api/identity"] = IN;
    // The refused token is gone, so the stand-in's check is off for what follows.
    server.signIn = false;
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true };
    const click = calls.length;
    fireEvent.click(retry);
    expect(await inbox()).toBeTruthy();
    expect(paths().slice(click, click + 2)).toEqual(["/api/identity", "/api/decisions"]);
    expect(paths().slice(click).filter((p) => p === "/api/identity")).toHaveLength(1);
  });

  it.each([
    ["a 500", fail(500, "decisions cannot be read"), "decisions cannot be read"],
    ["a network error", network, "this device's connection"],
    ["an answer that is not Klyro's", () => ({}), "this device's connection"],
  ])("signed in, %s shows an error in place of every view, and Try again opens the view", async (_name, answer, text) => {
    const decisions = routes["GET /api/decisions"];
    routes["GET /api/decisions"] = answer;
    await signedIn();
    expect(alertText()).toContain(text);
    noViews();
    const before = calls.length;
    await flush();
    expect(calls).toHaveLength(before);
    routes["GET /api/decisions"] = decisions;
    await press(button("Try again"));
    expect(paths()[before]).toBe("/api/decisions");
    expect(await inbox()).toBeTruthy();
  });

  it.each(["off", "unknown"])("with sign-in %s, a 500 opens the views as with remote.full off", async (state) => {
    server.signIn = false;
    if (state === "unknown") routes["GET /api/identity"] = fail(500, "identity broke");
    routes["GET /api/decisions"] = fail(500, "decisions cannot be read");
    render(<App remote />);
    expect(await inbox()).toBeTruthy();
    expect(links()).toHaveLength(3);
  });
});

describe("a session that ends", () => {
  /** A refused request took the views away: nothing of theirs is left, and the stream has ended. */
  async function gone(): Promise<void> {
    expect(await screen.findByRole("heading", HEADING)).toBeTruthy();
    await flush();
    expect(screen.queryByRole("button", { name: "o/r#2 Running" })).toBeNull();
    expect(nav()).toBeNull();
    expect(signals.get("/api/events")?.aborted).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("heading", HEADING));
  }
  const refusedRead = () => act(async () => void (await api("/api/sessions").catch(() => {})));

  it("removes the view after sign-in was turned on", async () => {
    server.signIn = false;
    at("/sessions");
    render(<App remote />);
    expect(await screen.findByRole("button", { name: "o/r#2 Running" })).toBeTruthy();
    expect(signals.get("/api/events")?.aborted).toBe(false);
    server.signIn = true;
    await refusedRead();
    await gone();
  });

  it("removes the view of a session that no longer counts, and forgets its token", async () => {
    at("/sessions");
    await signedIn();
    expect(await screen.findByRole("button", { name: "o/r#2 Running" })).toBeTruthy();
    expect(sent("/api/events")[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    server.live = false;
    await refusedRead();
    await gone();
    expect(storedToken()).toBeUndefined();
  });

  it("comes when another tab signs out", async () => {
    await signedIn();
    await inbox();
    clearToken();
    act(() => void dispatchEvent(new StorageEvent("storage", { key: "klyro.signin" })));
    expect(await screen.findByRole("heading", HEADING)).toBeTruthy();
  });
});

describe("the terminal", () => {
  it("sends the token in its first message with remote.full on", async () => {
    const sockets: Array<{ onopen?: () => void; sent: string[] }> = [];
    class FakeSocket {
      static OPEN = 1;
      readyState = 1;
      sent: string[] = [];
      constructor() {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {}
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: true };
    at("/sessions?session=klyro-worker-x");
    await signedIn();
    await waitFor(() => expect(sockets).toHaveLength(1));
    act(() => sockets[0]?.onopen?.());
    expect(JSON.parse(sockets[0]?.sent[0] ?? "{}")).toMatchObject({ token: TOKEN });
  });
});

describe("Sign out with remote.full off", () => {
  it("is on More, whose link shows at every width, and works though the server does not answer", async () => {
    at("/more");
    await signedIn();
    const more = links().find((a) => a.getAttribute("href") === "/more");
    expect(more?.className).toBe("");
    routes["POST /api/signout"] = () => new Promise(() => {});
    await press(button("Sign out"));
    expect(storedToken()).toBeUndefined();
    expect(await screen.findByRole("heading", HEADING)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "More" })).toBeNull();
    expect(sent("/api/signout")[0]?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("is not on More with remote.full on, where Settings has it", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: true };
    at("/more");
    await signedIn();
    expect(screen.getByRole("heading", { level: 1, name: "More" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(links().find((a) => a.getAttribute("href") === "/more")?.className).toBe("side-phone");
  });
});
