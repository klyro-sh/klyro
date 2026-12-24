// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/inbox"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type IdentityView, NEEDS_CODE } from "../../../src/web/shared-admin";
import { App } from "../App";
import { storedToken } from "../session";
import { at, type Call, fail, stubFetch } from "../test-fetch";
import { dismissed, flush, removePasskey, stubPasskey, stubStorage } from "../test-passkey";
import { SETTINGS_VIEW } from "./settings/test-defaults";
import { wording } from "./SignIn";

configure({ asyncUtilTimeout: 3_000 });

const TOKEN = "fake-test-token";
const CODE = "ABCDE-FGHJK";
const HEADING = { name: "Sign in to Klyro" };

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let passkey: ReturnType<typeof stubPasskey>;
/** What the server knows; `/api/identity` answers from it and the request's token, as the real one does. */
let server: { signIn: boolean; passkey: boolean; recovery: string; live: boolean };

beforeEach(() => {
  calls = [];
  server = { signIn: true, passkey: true, recovery: "How to get back in.", live: true };
  const identity = (): IdentityView => {
    const { live, ...view } = server;
    return { ...view, signedIn: live && calls.at(-1)?.headers.Authorization === `Bearer ${TOKEN}` };
  };
  routes = {
    "GET /api/identity": identity,
    "GET /api/settings": SETTINGS_VIEW,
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
  passkey = stubPasskey();
  at("/board");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
});

const sent = (path: string) => calls.filter((c) => c.path === path);
/** What the page sent to sign in or register, in order. */
const attempts = () => calls.filter((c) => c.path.startsWith("/api/signin") || c.path.startsWith("/api/passkey"));
const signInButton = () => screen.findByRole("button", { name: "Sign in with your passkey" }) as Promise<HTMLButtonElement>;
const registerButton = () => screen.findByRole("button", { name: "Register a passkey" }) as Promise<HTMLButtonElement>;
const codeField = () => screen.queryByLabelText("One-time code") as HTMLInputElement | null;
const type = (text: string) => {
  const field = codeField();
  if (field === null) throw new Error("no code field");
  fireEvent.change(field, { target: { value: text } });
};
const press = async (button: HTMLElement) => {
  fireEvent.click(button);
  await flush();
};
const alertText = () => screen.queryByRole("alert")?.textContent ?? "";

describe("signing in with the passkey", () => {
  it("opens the address's section with no reload, and keeps the token out of the page", async () => {
    at("/settings?section=access");
    render(<App />);
    const button = await signInButton();
    const root = screen.getByRole("main").ownerDocument.body.firstElementChild;
    expect(location.search).toBe("?section=access");
    await press(button);
    expect(await screen.findByRole("heading", { name: "Passkey" })).toBeTruthy();
    expect(screen.queryByRole("heading", HEADING)).toBeNull();
    expect(attempts()).toMatchObject([
      { path: "/api/signin/options", body: {} },
      { path: "/api/signin", body: { assertion: { id: "fake-assertion" } } },
    ]);
    expect(Object.keys(attempts()[1]?.body as object)).toEqual(["assertion"]);
    expect(location.pathname + location.search).toBe("/settings?section=access");
    expect(document.title).toBe("Settings · Klyro");
    // The same root: nothing was loaded again.
    expect(document.body.firstElementChild).toBe(root);
    expect(storedToken()).toBe(TOKEN);
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
    expect(location.href).not.toContain(TOKEN);
  });

  it("sends one options request for a double click", async () => {
    render(<App />);
    const button = await signInButton();
    act(() => {
      button.click();
      button.click();
    });
    await flush();
    expect(sent("/api/signin/options")).toHaveLength(1);
  });

  it("shows a 403's text and the code field, and the retry sends the code with new options", async () => {
    routes["POST /api/signin"] = fail(403, NEEDS_CODE);
    render(<App />);
    expect(codeField()).toBeNull();
    await press(await signInButton());
    expect(alertText()).toContain(NEEDS_CODE.replaceAll("`", ""));
    expect(codeField()).not.toBeNull();
    // In the error, and beside the field.
    expect(screen.getAllByText("klyro identity code", { selector: "code" })).toHaveLength(2);

    type(CODE);
    routes["POST /api/signin"] = fail(403, "that code is wrong");
    await press(await signInButton());
    expect(sent("/api/signin/options")).toHaveLength(2);
    expect(passkey.get).toHaveBeenCalledTimes(2);
    expect(sent("/api/signin").at(-1)?.body).toEqual({ assertion: { id: "fake-assertion" }, code: CODE });
    expect(alertText()).toContain("that code is wrong");
    expect(codeField()?.value).toBe(CODE);
    expect(storedToken()).toBeUndefined();
  });

  it("shows a 500's text and opens no code field", async () => {
    routes["POST /api/signin"] = fail(500, "sessions.json cannot be read");
    render(<App />);
    await press(await signInButton());
    expect(alertText()).toContain("sessions.json cannot be read");
    expect(codeField()).toBeNull();
    expect((await signInButton()).disabled).toBe(false);
  });

  it.each(["passkeys work only at http://localhost:6767", "busy; try again"])("shows a 403 that asks for no code (%s), and opens no code field", async (text) => {
    routes["POST /api/signin"] = fail(403, text);
    render(<App />);
    await press(await signInButton());
    expect(alertText()).toContain(text);
    expect(codeField()).toBeNull();
    expect((await signInButton()).disabled).toBe(false);
  });

  it("sends a code typed before the first attempt", async () => {
    render(<App />);
    await signInButton();
    fireEvent.click(screen.getByRole("button", { name: "Enter a code" }));
    expect(document.activeElement).toBe(codeField());
    type(` ${CODE} `);
    await press(await signInButton());
    expect(sent("/api/signin")[0]?.body).toEqual({ assertion: { id: "fake-assertion" }, code: CODE });
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
  });

  it("opens the page when sign-in was turned off meanwhile", async () => {
    render(<App />);
    const button = await signInButton();
    routes["POST /api/signin/options"] = fail(409, "sign-in is off (`identity.signIn`)");
    server.signIn = false;
    await press(button);
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
    expect(screen.queryByRole("heading", HEADING)).toBeNull();
  });

  it("says to try again after a cancelled prompt, and stores and sends nothing", async () => {
    passkey.get.mockRejectedValue(dismissed());
    render(<App />);
    await press(await signInButton());
    expect(sent("/api/signin")).toHaveLength(0);
    expect(storedToken()).toBeUndefined();
    expect(codeField()).toBeNull();
    expect(alertText()).toContain("Try again");
    expect((await signInButton()).disabled).toBe(false);
    expect(sent("/api/identity")).toHaveLength(2);
  });

  it("says that the server cannot be reached after a network error, and opens no code field", async () => {
    routes["POST /api/signin/options"] = () => Promise.reject(new TypeError("Failed to fetch"));
    render(<App />);
    await press(await signInButton());
    expect(alertText()).toContain("Klyro's server cannot be reached");
    expect(codeField()).toBeNull();
    expect((await signInButton()).disabled).toBe(false);
  });
});

describe("registering a passkey with a code", () => {
  beforeEach(() => {
    server.passkey = false;
  });

  it("sends the code for the options, then the passkey, and signs in with the token", async () => {
    render(<App />);
    const button = await registerButton();
    expect(document.body.textContent).not.toMatch(/no passkey (is )?registered/i);
    type(CODE);
    await press(button);
    expect(attempts()).toMatchObject([
      { path: "/api/passkey/options", body: { code: CODE } },
      { path: "/api/passkey/register", body: { response: { id: "fake-registration" } } },
    ]);
    expect(storedToken()).toBe(TOKEN);
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
  });

  it("keeps the code after a 403 from the options", async () => {
    routes["POST /api/passkey/options"] = fail(403, "that code is wrong");
    render(<App />);
    const button = await registerButton();
    type(CODE);
    await press(button);
    expect(alertText()).toContain("that code is wrong");
    expect(codeField()?.value).toBe(CODE);
    expect(passkey.create).not.toHaveBeenCalled();
    expect(screen.queryByText(/used up/)).toBeNull();
  });

  it("empties the field and asks for a new code after a cancelled prompt", async () => {
    passkey.create.mockRejectedValue(dismissed());
    render(<App />);
    const button = await registerButton();
    type(CODE);
    await press(button);
    expect(alertText()).toContain("cancelled or timed out");
    expect(codeField()?.value).toBe("");
    expect(screen.getByText(/That code is used up. Get a new one/)).toBeTruthy();
    expect(sent("/api/passkey/register")).toHaveLength(0);
  });

  it("shows the sign-in form with the code field when the register failed after the passkey was saved", async () => {
    render(<App />);
    const button = await registerButton();
    type(CODE);
    routes["POST /api/passkey/register"] = fail(500, "devices.json cannot be written");
    server.passkey = true;
    await press(button);
    expect(await signInButton()).toBeTruthy();
    expect(alertText()).toContain("devices.json cannot be written");
    expect(codeField()?.value).toBe("");
    expect(screen.queryByText(/used up|new one/)).toBeNull();
    expect(screen.getByText(/Sign in with it/)).toBeTruthy();
  });

  it("stores nothing for an answer without a token, and asks /api/identity", async () => {
    routes["POST /api/passkey/register"] = () => {
      server.passkey = true;
      return { registered: true };
    };
    render(<App />);
    const button = await registerButton();
    type(CODE);
    const before = sent("/api/identity").length;
    await press(button);
    expect(storedToken()).toBeUndefined();
    expect(sent("/api/identity")).toHaveLength(before + 1);
    expect(await signInButton()).toBeTruthy();
  });
});

describe("a browser that cannot sign in", () => {
  it.each([true, false])("sends nothing without passkey support (passkey: %s)", async (registered) => {
    server.passkey = registered;
    vi.stubGlobal("PublicKeyCredential", undefined);
    render(<App />);
    await press(registered ? await signInButton() : await registerButton());
    expect(attempts()).toHaveLength(0);
    expect(alertText()).toContain("this browser cannot use passkeys");
  });

  it.each([true, false])("sends nothing while storage throws (passkey: %s)", async (registered) => {
    server.passkey = registered;
    const denied = () => {
      throw new Error("denied");
    };
    vi.stubGlobal("localStorage", { getItem: denied, setItem: denied, removeItem: denied });
    render(<App />);
    await press(registered ? await signInButton() : await registerButton());
    expect(attempts()).toHaveLength(0);
    expect(alertText()).toContain("a sign-in cannot be kept");
  });
});

describe("after the token is stored", () => {
  it("says that sign-in worked when the page's state cannot be read, and the retry asks only for it", async () => {
    render(<App />);
    const button = await signInButton();
    const identity = routes["GET /api/identity"];
    routes["GET /api/identity"] = fail(500, "config.json is locked");
    await press(button);
    expect(alertText()).toContain("The sign-in worked");
    expect(alertText()).toContain("config.json is locked");
    expect(storedToken()).toBe(TOKEN);

    const before = calls.length;
    await press(screen.getByRole("button", { name: "Try again" }));
    expect(calls.slice(before).map((c) => c.path)).toEqual(["/api/identity"]);
    expect(alertText()).toContain("The sign-in worked");

    routes["GET /api/identity"] = identity;
    const again = calls.length;
    await press(screen.getByRole("button", { name: "Try again" }));
    expect(calls[again]?.path).toBe("/api/identity");
    expect(attempts()).toHaveLength(2);
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
  });

  it("says to try again when the server does not know the session", async () => {
    server.live = false;
    render(<App />);
    await press(await signInButton());
    expect(alertText()).toContain("The sign-in did not hold. Try again.");
    expect(storedToken()).toBeUndefined();
    expect((await signInButton()).disabled).toBe(false);
    server.live = true;
    await press(await signInButton());
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
  });
});

describe.each([
  ["localhost", false],
  ["the Tailscale page", true],
])("the server's text on %s", (_name, remote) => {
  const RECOVERY = "Locked out: `klyro identity reset`, or `klyro config set identity.signIn false`.";
  const codesIn = (element: Element | null | undefined) => [...(element?.querySelectorAll("code") ?? [])].map((c) => c.textContent);

  it("shows its commands as code, with no backtick", async () => {
    server.recovery = RECOVERY;
    routes["POST /api/signin"] = fail(403, NEEDS_CODE);
    render(<App remote={remote} />);
    await press(await signInButton());
    expect(codesIn(screen.getByRole("alert"))).toEqual(["klyro identity code"]);
    expect(codesIn(screen.getByText(/^Locked out:/))).toEqual(["klyro identity reset", "klyro config set identity.signIn false"]);
    expect(screen.getByText(/^Locked out:/).textContent).toBe(RECOVERY.replaceAll("`", ""));
    expect(document.body.textContent).not.toContain("`");
  });

  it("is shown as text, never as markup, and keeps a single backtick", async () => {
    const markup = "<img src=x>";
    server.recovery = `recovery ${markup} and one ` + "` alone";
    routes["POST /api/signin"] = fail(403, `error ${markup} with ` + "`" + markup + "`");
    render(<App remote={remote} />);
    await press(await signInButton());
    await waitFor(() => expect(alertText()).toContain(`error ${markup} with ${markup}`));
    expect(codesIn(screen.getByRole("alert"))).toEqual([markup]);
    expect(codesIn(screen.getByText(server.recovery))).toEqual([]);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("wording", () => {
  it.each([
    ["sign-in", "held", "Use your passkey", "Not signed in"],
    ["first", "register", "Register a passkey", "Not registered"],
    ["enroll", undefined, "Register this device", "Not registered"],
    ["enroll", "prompt", "Register this device", "Not registered"],
    ["enroll", "held", "Register this device", "Already registered"],
    ["enroll", "register", "Register this device", "The registration did not finish"],
  ] as const)("titles %s after %s", (purpose, stopped, card, errorTitle) => {
    expect(wording(purpose, purpose !== "first", true, stopped)).toMatchObject({ card, errorTitle });
  });

  it("names a new enrollment code only where one helps, and never on the localhost page", () => {
    const names = (remote: boolean, passkey: boolean, stopped: "prompt" | "held" | "register" | "registered") => wording(remote ? "enroll" : "first", remote, passkey, stopped).status?.includes("klyro remote enroll");
    for (const passkey of [true, false]) {
      expect((["prompt", "held", "register", "registered"] as const).map((stopped) => names(true, passkey, stopped))).toEqual([true, false, true, false]);
      expect((["prompt", "held", "register", "registered"] as const).map((stopped) => names(false, passkey, stopped))).toEqual([false, false, false, false]);
    }
    expect(wording("sign-in", true, true, undefined).status).toBeUndefined();
  });
});
