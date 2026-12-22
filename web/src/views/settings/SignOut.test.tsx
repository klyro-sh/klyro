// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/settings?section=access"}
import { act, cleanup, configure, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsView } from "../../../../src/web/shared";
import type { IdentityView, RemoteView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { askIdentity, storedToken, storeToken } from "../../session";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { removePasskey, stubPasskey } from "../../test-passkey";
import { CHOICES, SETTINGS_DEFAULTS } from "./test-defaults";

configure({ asyncUtilTimeout: 3_000 });

const TOKEN = "fake-test-token";
const OUT: IdentityView = { signIn: true, passkey: true, signedIn: false, recovery: "How to get back in." };
const IN: IdentityView = { ...OUT, signedIn: true };
const SETTINGS: SettingsView = {
  settings: {
    maxWorkingSessions: 3,
    timeZone: "UTC",
    awayHours: null,
    manager: { runtime: null, model: null, effort: null, autoCompactPercent: 50, remoteControl: "owner", choices: CHOICES },
    worker: { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES, small: { model: null, effort: null } },
    triage: { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES },
    runtimes: { ids: ["claude-code"], default: "claude-code", blindPick: null },
  },
  tracks: [],
  log: [],
  defaults: SETTINGS_DEFAULTS,
};
const REMOTE: RemoteView = { enabled: false, login: "owner@example.com", localUrl: "http://localhost:6767/now", httpsPort: 8443, keys: [], passkey: { registered: true }, full: false };

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let signals: Map<string, AbortSignal>;

beforeEach(() => {
  calls = [];
  signals = new Map();
  routes = {
    "GET /api/identity": IN,
    "GET /api/settings": SETTINGS,
    "GET /api/admin/remote": REMOTE,
    "GET /api/events": () => new Promise(() => {}),
    "POST /api/signout": { signedOut: true },
  };
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  stubFetch(
    () => routes,
    () => calls,
  );
  const answer = fetch;
  vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => {
    if (init.signal) signals.set(path, init.signal);
    return answer(path, init);
  });
  at("/settings?section=access");
  storeToken(TOKEN);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await act(async () => {});
}
const signOut = () => screen.findByRole("button", { name: "Sign out" });
const noView = () => {
  expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull();
  expect(screen.queryByRole("navigation")).toBeNull();
  expect(document.querySelector(".away-chip, .live, .settings-body")).toBeNull();
};

describe("Sign out", () => {
  it("shows at the top of Access while signed in, and not with sign-in off", async () => {
    render(<App />);
    const button = await signOut();
    const access = button.closest(".settings-body > div");
    expect(access?.firstElementChild?.contains(button)).toBe(true);
    expect((access as HTMLElement).hidden).toBe(false);
    cleanup();

    routes["GET /api/identity"] = { ...IN, signIn: false, signedIn: false };
    render(<App />);
    await screen.findByRole("heading", { name: "Passkey" });
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("ends the session with the token and shows the screen", async () => {
    render(<App />);
    const button = await signOut();
    routes["GET /api/identity"] = OUT;
    fireEvent.click(button);
    const heading = await screen.findByRole("heading", { name: "Sign in to Klyro" });
    const sent = calls.filter((c) => c.path === "/api/signout");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ body: {}, headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(storedToken()).toBeUndefined();
    expect(calls.at(-1)?.path).toBe("/api/identity");
    expect(calls.at(-1)?.headers).not.toHaveProperty("Authorization");
    await flush();
    expect(document.activeElement).toBe(heading);
    noView();
  });

  it("leaves no view while both answers are held back", async () => {
    render(<App />);
    const button = await signOut();
    routes["GET /api/identity"] = () => new Promise(() => {});
    routes["POST /api/signout"] = () => new Promise(() => {});
    fireEvent.click(button);
    noView();
    await flush();
    noView();
    expect(storedToken()).toBeUndefined();
    expect(signals.get("/api/events")?.aborted).toBe(true);
  });

  it("leaves no view when both requests fail, and a retry asks again", async () => {
    render(<App />);
    const button = await signOut();
    routes["GET /api/identity"] = fail(500, "config.json is locked");
    routes["POST /api/signout"] = () => Promise.reject(new TypeError("Failed to fetch"));
    fireEvent.click(button);
    await flush();
    noView();
    expect(storedToken()).toBeUndefined();
    expect(signals.get("/api/events")?.aborted).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("config.json is locked");

    routes["GET /api/identity"] = OUT;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Sign in to Klyro" })).toBeTruthy();
  });

  it("drops a read that was open and then answers signedIn true", async () => {
    render(<App />);
    const button = await signOut();
    let late: (view: IdentityView) => void = () => {};
    routes["GET /api/identity"] = () => new Promise((done) => (late = done));
    act(() => askIdentity());
    await flush();
    const open = signals.get("/api/identity");
    routes["GET /api/identity"] = fail(500, "config.json is locked");
    fireEvent.click(button);
    expect(open?.aborted).toBe(true);
    await act(async () => late(IN));
    await flush();
    noView();
    expect(screen.getByRole("alert").textContent).toContain("config.json is locked");
  });
});

describe("Replace while signed in", () => {
  it("sends its three requests with the token, which stays stored", async () => {
    stubPasskey();
    vi.stubGlobal("confirm", () => true);
    routes["POST /api/admin/sign"] = { challenge: "abc" };
    routes["POST /api/admin/passkey/replace"] = { options: { challenge: "def" } };
    routes["POST /api/passkey/register"] = { registered: true };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Replace" }));
    expect(await screen.findByText("Replaced the passkey.")).toBeTruthy();
    const posts = calls.filter((c) => c.body !== undefined);
    expect(posts.map((c) => c.path)).toEqual(["/api/admin/sign", "/api/admin/passkey/replace", "/api/passkey/register"]);
    for (const c of posts) expect(c.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(storedToken()).toBe(TOKEN);
  });
});
