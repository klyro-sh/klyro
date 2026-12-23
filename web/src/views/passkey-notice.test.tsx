// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/settings?section=access"}
import { cleanup, configure, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityView, RemoteView } from "../../../src/web/shared-admin";
import { App } from "../App";
import { storeToken } from "../session";
import { at, type Call, stubFetch } from "../test-fetch";
import { flush, removePasskey, stubPasskey, stubStorage } from "../test-passkey";
import { SETTINGS_VIEW } from "./settings/test-defaults";

configure({ asyncUtilTimeout: 3_000 });

const CODE = "ABCDE-FGHJK";
const SIGNED_IN: IdentityView = { signIn: true, passkey: false, signedIn: true, recovery: "How to get back in." };
const SIGN_IN_OFF: IdentityView = { ...SIGNED_IN, signIn: false, signedIn: false };
const REMOTE: RemoteView = { enabled: false, login: "owner@example.com", localUrl: "http://localhost:6767/now", httpsPort: 8443, keys: [], passkey: { registered: false }, full: false };
const NOTICE = /you register one on the sign-in screen, with a code from klyro identity code\. Sign out.* leads there\./;

let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  calls = [];
  routes = {
    "GET /api/identity": SIGNED_IN,
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/admin/remote": REMOTE,
    "GET /api/decisions": { decisions: [], passkey: false },
    "GET /api/events": () => new Promise(() => {}),
    "POST /api/passkey/options": { challenge: "register" },
    "POST /api/passkey/register": { registered: true },
  };
  stubStorage();
  stubFetch(
    () => routes,
    () => calls,
  );
  stubPasskey();
  storeToken("fake-test-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
});

const notices = () => [...document.querySelectorAll(".notice")].filter((n) => NOTICE.test(n.textContent ?? ""));
const registerButton = () => screen.queryByRole("button", { name: "Register a passkey" }) as HTMLButtonElement | null;
/** What the page sent to register a passkey, in order. */
const registration = () => calls.filter((c) => c.path.startsWith("/api/passkey")).map(({ path, body }) => ({ path, body }));
const open = async (path: string, remote = false) => {
  at(path);
  render(<App remote={remote} />);
  await flush();
};

const PAGES = [
  ["Settings, Access", "/settings?section=access"],
  ["Decisions", "/decisions"],
] as const;

describe("with sign-in on and no passkey", () => {
  it.each(PAGES)("%s says where to register one, and offers no button the server refuses", async (_, path) => {
    await open(path);
    expect(notices()).toHaveLength(1);
    expect(registerButton()).toBeNull();
    // The notice replaces the sentence that went with the button.
    expect(screen.queryByText(/need one\./)).toBeNull();
  });

  it("links from Decisions to Settings, Access, where Sign out is", async () => {
    await open("/decisions");
    expect(notices()[0]?.querySelector("a")?.getAttribute("href")).toBe("/settings?section=access");
    cleanup();
    await open("/settings?section=access");
    expect(notices()[0]?.querySelector("a")).toBeNull();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });
});

describe("with sign-in off and no passkey", () => {
  it.each(PAGES)("%s registers one with no code, and shows no notice", async (_, path) => {
    routes["GET /api/identity"] = SIGN_IN_OFF;
    await open(path);
    expect(notices()).toEqual([]);
    const button = registerButton();
    if (button === null) throw new Error("no register button");
    fireEvent.click(button);
    await flush();
    expect(registration()).toEqual([
      { path: "/api/passkey/options", body: {} },
      { path: "/api/passkey/register", body: { response: { id: "fake-registration" } } },
    ]);
    expect(screen.getByText("Passkey registered.")).toBeTruthy();
  });
});

describe("over Tailscale", () => {
  it("Decisions sends the typed enrollment code, and shows no notice", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true };
    await open("/decisions", true);
    expect(notices()).toEqual([]);
    fireEvent.change(screen.getByRole("textbox", { name: "Enrollment code" }), { target: { value: CODE } });
    const button = registerButton();
    if (button === null) throw new Error("no register button");
    fireEvent.click(button);
    await flush();
    expect(registration()).toEqual([
      { path: "/api/passkey/options", body: { code: CODE } },
      { path: "/api/passkey/register", body: { response: { id: "fake-registration" } } },
    ]);
  });
});
