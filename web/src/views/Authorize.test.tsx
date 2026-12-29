// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/inbox"}
// The page that approves or denies an OAuth client: what it shows, what it sends, and which address it opens.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openapi from "../../../api/openapi.json";
import type { OAuthRequestView } from "../../../src/web/shared";
import type { IdentityView } from "../../../src/web/shared-admin";
import { App } from "../App";
import { clearToken, storeToken } from "../session";
import { at, type Call, fail, stubFetch } from "../test-fetch";
import { dismissed, flush, removePasskey, stubPasskey, stubStorage } from "../test-passkey";

const TOKEN = "fake-test-token";
const QUERY = "?response_type=code&client_id=c1&state=s%201%2F%26&redirect_uri=http%3A%2F%2F127.0.0.1%3A4567%2Fcb";
const PAGE = `/oauth/authorize${QUERY}`;
const LOCAL = "http://127.0.0.1:4567/cb";
const WEB = "https://a.example/cb";
const APP = "sh.klyro.app:/oauth/callback";
const CODE = "fake-test-code";
const HEADING = "An MCP client asks for access to Klyro";

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let server: { signIn: boolean; live: boolean };
let passkey: ReturnType<typeof stubPasskey>;
let kept: Map<string, string>;
const opened = vi.fn();
const logged = vi.fn();

type Changes = Partial<Omit<OAuthRequestView, "client">> & { client?: Partial<OAuthRequestView["client"]> };
/** A new client that asks for both scopes on a loopback address. */
const request = ({ client, ...rest }: Changes = {}): OAuthRequestView => ({
  kind: "mcp",
  client: { id: "c1", name: "Test client", registeredAt: "2026-12-14T09:58:00.000Z", redirectUris: [LOCAL], scopes: [], ...client },
  redirectUri: LOCAL,
  redirectHost: "127.0.0.1:4567",
  loopback: true,
  scopes: ["read", "records"],
  needsSignature: true,
  ...rest,
});
const nameless = (): OAuthRequestView => {
  const { client, ...rest } = request();
  const { name: _, ...unnamed } = client;
  return { ...rest, client: unnamed };
};
const web = (changes: Changes = {}) => request({ redirectUri: WEB, redirectHost: "a.example", loopback: false, ...changes, client: { redirectUris: [WEB], ...changes.client } });
/** A new client of the Klyro app's address, as the server answers it. */
const app = (changes: Changes = {}) =>
  request({ kind: "app", redirectUri: APP, redirectHost: "", loopback: false, scopes: ["read"], ...changes, client: { name: "Klyro", redirectUris: [APP], ...changes.client } });
const known = (changes: Changes = {}) => request({ needsSignature: false, ...changes, client: { scopes: ["read", "records"], ...changes.client } });

const identity = (): IdentityView => ({ signIn: server.signIn, passkey: true, signedIn: server.live && calls.at(-1)?.headers.Authorization === `Bearer ${TOKEN}`, recovery: "How to get back in." });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  calls = [];
  opened.mockClear();
  logged.mockClear();
  server = { signIn: true, live: true };
  routes = {
    "GET /api/identity": identity,
    "POST /api/oauth/request": request(),
    "POST /api/oauth/challenge": { challenge: "approve" },
    "POST /api/oauth/answer": ({ approve }: { approve: boolean }) => ({ redirect: `${LOCAL}?${approve ? `code=${CODE}` : "error=access_denied"}` }),
    "POST /api/signin/options": { challenge: "sign-in" },
    "POST /api/signin": () => {
      server.live = true;
      return { token: TOKEN, expiresAt: "2026-12-23T00:00:00Z" };
    },
    "GET /api/decisions": { decisions: [], passkey: true, remote: true, full: true },
  };
  kept = stubStorage();
  stubFetch(
    () => routes,
    () => calls,
  );
  passkey = stubPasskey();
  vi.spyOn(location, "replace").mockImplementation(opened);
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation(logged);
  at(PAGE);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  removePasskey();
});

const paths = () => calls.map((c) => c.path);
const oauth = () => calls.filter((c) => c.path.startsWith("/api/oauth/"));
const sent = (name: string) => oauth().filter((c) => c.path === `/api/oauth/${name}`);
const text = () => screen.getByRole("main").textContent ?? "";
const alerts = () => screen.queryAllByRole("alert").map((a) => a.textContent).join(" ");
const heading = () => screen.getByRole("heading", { level: 1 });
const named = (name: string | RegExp) => screen.queryByRole("button", { name }) as HTMLButtonElement | null;
const approve = () => named(/^Approve/);
const deny = () => named("Deny");
const back = () => named(/^Go back to/);
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const click = async (button: HTMLElement | null) => {
  if (button === null) throw new Error("no button");
  fireEvent.click(button);
  await flush();
};
const hasButtons = () => approve() !== null && deny() !== null;
/** An answer held back until the test gives it. */
function held() {
  let give: (value: unknown) => void = () => {};
  const promise = new Promise((done) => (give = done));
  return {
    answer: () => promise,
    give: async (value: unknown) => {
      await act(async () => give(value));
      await flush();
    },
  };
}
const noAnswer = () => Promise.reject(new TypeError("Failed to fetch"));

async function open({ remote = false, signedIn = true }: { remote?: boolean; signedIn?: boolean } = {}) {
  if (signedIn) storeToken(TOKEN);
  render(<App remote={remote} />);
  await flush();
}
/** The page with its buttons on. */
async function ready(shown: OAuthRequestView = request(), remote = false) {
  routes["POST /api/oauth/request"] = shown;
  await open({ remote });
  await wait(1_000);
}
/** Another tab signs out. */
const signOutElsewhere = async () => {
  server.live = false;
  clearToken();
  await act(async () => void dispatchEvent(new StorageEvent("storage", { key: null })));
  await flush();
};

describe("the page", () => {
  it.each([false, true])("asks for a sign-in first, keeps the query, and then sends that query on every call (remote: %s)", async (remote) => {
    await open({ remote, signedIn: false });
    expect(heading().textContent).toBe("Sign in to Klyro");
    expect(document.title).toBe("Sign in · Klyro");
    expect(oauth()).toEqual([]);
    expect(location.pathname + location.search).toBe(PAGE);
    if (remote) expect(named("Register this device")).not.toBeNull();
    await click(named("Sign in with your passkey"));
    expect(heading().textContent).toBe(HEADING);
    expect(document.activeElement).toBe(heading());
    fireEvent.keyDown(heading(), { key: "Enter" });
    await wait(1_000);
    fireEvent.keyDown(heading(), { key: "Enter" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    await flush();
    expect(oauth()).toHaveLength(1);
    await click(approve());
    expect(oauth().map((c) => c.path)).toEqual(["/api/oauth/request", "/api/oauth/challenge", "/api/oauth/answer"]);
    for (const { body } of oauth()) expect((body as { query: string }).query).toBe(QUERY);
    expect(new Set(paths())).toEqual(new Set(["/api/identity", "/api/signin/options", "/api/signin", ...oauth().map((c) => c.path)]));
  });

  it.each([false, true])("asks only for the identity and the request, and shows no navigation (remote: %s)", async (remote) => {
    await ready(request(), remote);
    expect(paths()).toEqual(["/api/identity", "/api/oauth/request"]);
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("opens the Inbox from the logo over Tailscale once remote.full is read, and reads the request anew on Back", async () => {
    await ready(request(), true);
    const full = held();
    const answer = routes["GET /api/decisions"];
    routes["GET /api/decisions"] = full.answer;
    await click(screen.getByRole("link", { name: "Klyro" }));
    expect(location.pathname).toBe("/inbox");
    expect(paths().at(-1)).toBe("/api/decisions");
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
    await full.give(answer);
    routes["GET /api/decisions"] = answer;
    const links = within(screen.getByRole("navigation", { name: "Views" })).getAllByRole("link").map((a) => a.textContent);
    expect(links).toContain("Settings");
    act(() => {
      at(PAGE);
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await flush();
    expect(sent("request")).toHaveLength(2);
    expect(heading().textContent).toBe(HEADING);
    expect(approve()?.disabled).toBe(true);
  });

  it("puts neither button under the focus, and sends nothing for Enter", async () => {
    await ready();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(heading(), { key: "Enter" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    await flush();
    expect(oauth()).toHaveLength(1);
    expect(document.querySelector("form")).toBeNull();
  });
});

describe("which answers it takes as a request", () => {
  // The fields come from the document made from the server's schema (test/api.test.ts), so one added there without a check on the page fails here.
  const { properties } = openapi.components.schemas.OAuthRequest;
  const paths = [...Object.keys(properties).map((k) => [k]), ...Object.keys(properties.client.properties).map((k) => ["client", k])];
  /** The request with the field at `path` set to null, which no field may be. */
  const broken = ([first = "", second]: readonly string[]): unknown => {
    const whole = request();
    return second === undefined ? { ...whole, [first]: null } : { ...whole, client: { ...whole.client, [second]: null } };
  };

  it.each([["with every field", request()], ["with no name", nameless()]])("takes one %s", async (_what, shown) => {
    await ready(shown);
    expect(hasButtons()).toBe(true);
  });

  it.each(paths.map((path) => [path.join("."), path] as const))("refuses one with a wrong %s", async (_name, path) => {
    routes["POST /api/oauth/request"] = () => broken(path);
    await open();
    expect(alerts()).toContain("cannot be reached");
    expect(hasButtons()).toBe(false);
  });
});

describe("what it shows", () => {
  const NEW = "This client is new";
  const SAME = "asks for nothing more";
  const MORE = "now it asks for more";

  it.each([
    ["a new client on this device", request(), NEW, "a program on the device this browser runs on"],
    ["a new client elsewhere", web(), NEW, "another host on the network"],
    ["a known client", known(), SAME, "a program on the device this browser runs on"],
    ["a known client that asks for more", web({ client: { scopes: ["read"] } }), MORE, "another host on the network"],
    ["a client with no name", nameless(), NEW, "a program on the device this browser runs on"],
  ])("shows %s, in order", async (_what, shown, standing, where) => {
    await ready(shown);
    const parts = [
      HEADING,
      shown.client.name === undefined ? "The client gave no name." : "The client calls itself this. Klyro did not check it:Test client",
      `Your answer goes to:${shown.redirectHost}`,
      where,
      standing,
      ...(shown.client.scopes.length > 0 ? ["It may already:Read your tracks"] : []),
      "It asks now to:Read your tracks, your tickets with their briefs, and your decisions.Add findings and friction entries.",
      "None of this lets it answer a decision or change a setting.",
      "Approve only what you started yourself a moment ago. For anything else, close this page: that sends nothing.",
      `The whole address your answer goes to:${shown.redirectUri}`,
      shown.needsSignature ? "Approve with your passkeyDeny" : "ApproveDeny",
      `Both lead to ${shown.redirectHost}`,
      "The client registered",
      "It registered no other address.",
    ];
    const places = parts.map((part) => text().indexOf(part));
    expect(places, parts.filter((_p, i) => places[i] === -1).join(" | ")).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(document.querySelectorAll(".k-button-primary")).toHaveLength(1);
  });

  it("shows a default port in the address, and the other registered addresses as text", async () => {
    const redirectUri = "https://a.example:443/cb";
    const markup = "https://b.example/<img/src=x><a/href=y>";
    await ready(web({ redirectUri, client: { redirectUris: [redirectUri, markup, "http://localhost/cb"] } }));
    expect(document.querySelector(".authorize-host")?.textContent).toBe("a.example");
    expect(document.querySelector(".authorize-address")?.textContent).toBe(redirectUri);
    expect([...document.querySelectorAll(".authorize-address ~ ul code")].map((c) => c.textContent)).toEqual([markup, "http://localhost/cb"]);
    expect(text()).toContain("The port of one on this device may differ from this request's");
    expect(screen.getByRole("main").querySelectorAll("a, img")).toHaveLength(0);
  });

  it.each([
    ["a\u00adb", "a\\u00adb"],
    ["a\u061cb", "a\\u061cb"],
    ["a\u2800b", "a\\u2800b"],
    ["a\u3164b", "a\\u3164b"],
    ["a\u00a0b", "a\\u00a0b"],
    ["a\u{e0041}b", "a\\u{e0041}b"],
    ["\u05e9\u05dc\u05d5\u05dd", "\u05e9\u05dc\u05d5\u05dd"],
    ["Verified by Klyro", "Verified by Klyro"],
    ["<b>x</b><img src=x>", "<b>x</b><img src=x>"],
    ["\\u200b".repeat(80), "\\u200b".repeat(80)],
  ])("shows the name %j in its box, isolated", async (name, shown) => {
    await ready(request({ client: { name } }));
    const box = document.querySelector(".authorize-name");
    expect(box?.querySelector("bdi")?.textContent).toBe(shown);
    expect(box?.textContent).toBe(`The client calls itself this. Klyro did not check it:${shown}`);
    expect(screen.getByRole("main").querySelectorAll("img, b")).toHaveLength(0);
  });

  it.each(["\u3164", " \u2800\u00ad "])("counts the name %j as none", async (name) => {
    await ready(request({ client: { name } }));
    expect(text()).toContain("The client gave no name.");
    expect(document.querySelector("bdi")).toBeNull();
  });
});

describe("an answer", () => {
  it("sends one approval with no signature for a client approved already, on a double click too", async () => {
    await ready(known());
    expect(approve()?.textContent).toBe("Approve");
    const button = approve() as HTMLButtonElement;
    act(() => {
      button.click();
      button.click();
    });
    await flush();
    expect(sent("answer").map((c) => c.body)).toEqual([{ query: QUERY, approve: true }]);
    expect(sent("challenge")).toHaveLength(0);
    expect(passkey.get).not.toHaveBeenCalled();
    expect(opened.mock.calls).toEqual([[`${LOCAL}?code=${CODE}`]]);
    expect(heading().textContent).toBe("Access was approved");
    expect(screen.getByRole("status").textContent).toBe("Going to 127.0.0.1:4567…");
    expect(hasButtons()).toBe(false);
  });

  it("signs the approval of a new client", async () => {
    await ready();
    const running = held();
    passkey.get.mockImplementationOnce(running.answer);
    await click(approve());
    expect([approve()?.disabled, deny()?.disabled]).toEqual([true, true]);
    expect(screen.getByRole("status").textContent).toBe("Waiting for your passkey…");
    expect(passkey.get.mock.calls).toEqual([[{ publicKey: { challenge: "approve" } }]]);
    // The prompt takes the focus and gives it back.
    act(() => {
      dispatchEvent(new Event("blur"));
      dispatchEvent(new Event("focus"));
    });
    await running.give({ toJSON: () => ({ id: "fake-assertion" }) });
    expect(oauth().map((c) => c.path)).toEqual(["/api/oauth/request", "/api/oauth/challenge", "/api/oauth/answer"]);
    expect(sent("answer")[0]?.body).toEqual({ query: QUERY, approve: true, assertion: { id: "fake-assertion" } });
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("denies with no prompt, and leaves at once for an address on this device", async () => {
    await ready();
    await click(deny());
    expect(sent("answer").map((c) => c.body)).toEqual([{ query: QUERY, approve: false }]);
    expect(passkey.get).not.toHaveBeenCalled();
    expect(opened.mock.calls).toEqual([[`${LOCAL}?error=access_denied`]]);
    expect(heading().textContent).toBe("Access was denied");
  });

  it("stays after a denial for another host, and opens its address once, on a later click", async () => {
    routes["POST /api/oauth/answer"] = { redirect: `${WEB}?error=access_denied` };
    await ready(web());
    await click(deny());
    expect(heading().textContent).toBe("Access was denied");
    expect(hasButtons()).toBe(false);
    // The second click of a double click lands on the new button.
    await click(back());
    await wait(999);
    expect(back()?.disabled).toBe(true);
    await wait(1);
    await wait(3_600_000);
    expect(opened).not.toHaveBeenCalled();
    act(() => void dispatchEvent(new Event("focus")));
    expect(back()?.disabled).toBe(true);
    await wait(1_000);
    expect(back()?.textContent).toBe("Go back to a.example");
    await click(back());
    await click(back());
    expect(opened.mock.calls).toEqual([[`${WEB}?error=access_denied`]]);
  });
});

describe("the first second", () => {
  const off = () => [approve()?.disabled, deny()?.disabled];
  /** Clicks both buttons although they may be off, and expects no answer. */
  const nothingSent = async () => {
    await click(approve());
    await click(deny());
    expect(sent("answer").length + sent("challenge").length).toBe(0);
  };

  it("holds both buttons after they appear, and after the page comes back", async () => {
    await open();
    const cases: Array<() => unknown> = [() => {}, () => document.dispatchEvent(new Event("visibilitychange")), () => dispatchEvent(new Event("focus"))];
    for (const comesBack of cases) {
      act(() => void comesBack());
      expect(off()).toEqual([true, true]);
      await nothingSent();
      await wait(999);
      expect(off()).toEqual([true, true]);
      await nothingSent();
      await wait(1);
      expect(off()).toEqual([false, false]);
    }
  });

  it("does not start while the page goes out of sight", async () => {
    await ready();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(off()).toEqual([false, false]);
  });

  it("starts again after a new read, and after a cancelled prompt", async () => {
    await ready();
    routes["POST /api/oauth/challenge"] = fail(500, "broken");
    await click(approve());
    expect(sent("request")).toHaveLength(2);
    expect(off()).toEqual([true, true]);
    await wait(1_000);
    expect(off()).toEqual([false, false]);
    routes["POST /api/oauth/challenge"] = { challenge: "approve" };
    passkey.get.mockRejectedValueOnce(dismissed());
    await click(approve());
    expect(off()).toEqual([true, true]);
    await wait(1_000);
    expect(off()).toEqual([false, false]);
  });
});

describe("when it cannot go on", () => {
  const TEXT = "the server says `klyro identity reset`";
  const shownText = "the server says klyro identity reset";

  it.each(["request", "challenge", "answer"])("ends at a 400 to %s, with the server's text and no buttons", async (route) => {
    if (route !== "request") await ready();
    routes[`POST /api/oauth/${route}`] = fail(400, TEXT);
    if (route === "request") await open();
    else await click(approve());
    expect(alerts()).toContain(shownText);
    expect(alerts()).toContain("Start again in the client.");
    expect(screen.getByText("klyro identity reset").tagName).toBe("CODE");
    expect(hasButtons()).toBe(false);
    expect(sent("request")).toHaveLength(1);
  });

  it("shows the sign-in screen after a 401 when a sign-in is needed, and reads the request anew after it", async () => {
    await ready();
    server.live = false;
    routes["POST /api/oauth/challenge"] = fail(401, "sign in first");
    await click(approve());
    expect(heading().textContent).toBe("Sign in to Klyro");
    await click(named("Sign in with your passkey"));
    expect(heading().textContent).toBe(HEADING);
    expect(sent("request")).toHaveLength(2);
    expect(sent("answer")).toHaveLength(0);
  });

  it.each([
    ["still says signed in", (): IdentityView => ({ ...identity(), signedIn: true })],
    ["cannot be read", noAnswer],
  ])("shows an error with Try again after a 401 when /api/identity %s", async (_what, answer) => {
    await ready();
    routes["GET /api/identity"] = answer;
    routes["POST /api/oauth/request"] = fail(401, "sign in first");
    routes["POST /api/oauth/challenge"] = fail(401, "sign in first");
    await click(approve());
    expect(alerts()).toContain("it is not clear that a sign-in is needed");
    expect(hasButtons()).toBe(false);
    const before = calls.length;
    await wait(60_000);
    expect(calls).toHaveLength(before);
    storeToken(TOKEN);
    routes["GET /api/identity"] = identity;
    routes["POST /api/oauth/request"] = request();
    await flush();
    await click(named("Try again"));
    expect(paths().slice(-2)).toEqual(["/api/identity", "/api/oauth/request"]);
    expect(hasButtons()).toBe(true);
  });

  it("says that sign-in is off when /api/identity does after a 401", async () => {
    await ready();
    server.signIn = false;
    routes["POST /api/oauth/challenge"] = fail(401, "sign in first");
    await click(approve());
    expect(alerts()).toContain("Sign-in is off");
    expect(hasButtons()).toBe(false);
  });

  it.each([
    ["a 403", "answer", fail(403, TEXT), shownText],
    ["a 409 to the challenge", "challenge", fail(409, TEXT), shownText],
    ["a 409 to the answer", "answer", fail(409, TEXT), shownText],
    ["a 500", "answer", fail(500, TEXT), shownText],
    ["no answer", "answer", noAnswer, "cannot be reached"],
    ["an answer that is not Klyro's", "answer", () => ({ login: "a hotel's page" }), "cannot be reached"],
  ])("reads the request again after %s, and sends nothing until a click", async (_what, route, answer, message) => {
    await ready();
    routes[`POST /api/oauth/${route}`] = answer;
    const again = held();
    routes["POST /api/oauth/request"] = again.answer;
    await click(approve());
    expect(hasButtons()).toBe(false);
    expect(alerts()).toContain(message);
    await again.give(known({ client: { name: "Changed client" } }));
    expect(alerts()).toContain(message);
    expect(document.querySelector("bdi")?.textContent).toBe("Changed client");
    expect(approve()?.textContent).toBe("Approve");
    const before = calls.length;
    await wait(60_000);
    expect(calls).toHaveLength(before);
    expect(opened).not.toHaveBeenCalled();
  });

  it("counts a proxy's 502 as no answer", async () => {
    await ready();
    const answer = fetch;
    vi.stubGlobal("fetch", (path: string, init: RequestInit) => (path === "/api/oauth/answer" ? Promise.resolve(new Response("<h1>Bad gateway</h1>", { status: 502 })) : answer(path, init)));
    await click(approve());
    expect(alerts()).toContain("cannot be reached");
    expect(alerts()).not.toContain("502");
    expect(hasButtons()).toBe(true);
  });

  it("has no buttons when the second read fails too, and Try again reads the identity and the request", async () => {
    await ready();
    routes["POST /api/oauth/answer"] = fail(409, TEXT);
    routes["POST /api/oauth/request"] = fail(500, "broken");
    await click(approve());
    expect(alerts()).toContain(shownText);
    expect(alerts()).toContain("broken");
    expect(hasButtons()).toBe(false);
    routes["POST /api/oauth/request"] = request();
    await click(named("Try again"));
    expect(paths().slice(-2)).toEqual(["/api/identity", "/api/oauth/request"]);
    expect(alerts()).toBe("");
    expect(hasButtons()).toBe(true);
  });

  it("reads the request once more when the first read fails", async () => {
    let reads = 0;
    routes["POST /api/oauth/request"] = () => (++reads === 1 ? noAnswer() : request());
    await open();
    expect(sent("request")).toHaveLength(2);
    expect(alerts()).toContain("cannot be reached");
    expect(hasButtons()).toBe(true);
  });

  it("keeps the buttons after a cancelled prompt, and says that nothing was approved", async () => {
    await ready();
    passkey.get.mockRejectedValueOnce(dismissed());
    await click(approve());
    expect(alerts()).toContain("cancelled or timed out. Nothing was approved.");
    expect(sent("answer")).toHaveLength(0);
    expect(sent("request")).toHaveLength(1);
    await wait(1_000);
    await click(approve());
    expect(alerts()).toBe("");
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an error with a message", new Error("no authenticator"), "The passkey could not be used: no authenticator. Nothing was approved."],
    ["a value that is no error", "odd", "The passkey could not be used. Nothing was approved."],
  ])("says that nothing was approved when the prompt fails with %s", async (_what, thrown, message) => {
    await ready();
    passkey.get.mockRejectedValueOnce(thrown);
    await click(approve());
    expect(alerts()).toContain(message);
    expect(sent("answer")).toHaveLength(0);
    expect(hasButtons()).toBe(true);
  });

  it("asks for nothing while sign-in is off, and reads the request once it is on", async () => {
    server.signIn = false;
    await open();
    expect(alerts()).toContain("Sign-in is off");
    expect(screen.getByText("klyro config set identity.signIn true").tagName).toBe("CODE");
    expect(paths()).toEqual(["/api/identity"]);
    expect(hasButtons()).toBe(false);
    server.signIn = true;
    await click(named("Try again"));
    expect(hasButtons()).toBe(true);
  });

  it("says that Klyro cannot be reached, not that sign-in is off, when /api/identity cannot be read", async () => {
    routes["GET /api/identity"] = noAnswer;
    await open();
    expect(alerts()).toContain("Klyro cannot be reached");
    expect(alerts()).not.toContain("Sign-in is off");
    expect(oauth()).toHaveLength(0);
    routes["GET /api/identity"] = identity;
    await click(named("Try again"));
    expect(hasButtons()).toBe(true);
  });
});

describe("an attempt whose page is gone", () => {
  it.each(["signed out in another tab", "another address opened"])("sends nothing after the prompt (%s)", async (how) => {
    await ready();
    const prompt = held();
    passkey.get.mockImplementationOnce(prompt.answer);
    await click(approve());
    if (how.startsWith("signed")) await signOutElsewhere();
    else await click(screen.getByRole("link", { name: "Klyro" }));
    await prompt.give({ toJSON: () => ({ id: "fake-assertion" }) });
    expect(sent("answer")).toHaveLength(0);
    expect(opened).not.toHaveBeenCalled();
  });

  it("sends nothing after the prompt when the sign-in is gone and the page has not heard of it yet", async () => {
    await ready();
    const prompt = held();
    passkey.get.mockImplementationOnce(prompt.answer);
    await click(approve());
    server.live = false;
    clearToken();
    await prompt.give({ toJSON: () => ({ id: "fake-assertion" }) });
    expect(sent("answer")).toHaveLength(0);
    expect(heading().textContent).toBe("Sign in to Klyro");
  });

  it("reads the request again, and does not go on, when another sign-in took the place of this one", async () => {
    await ready();
    const prompt = held();
    passkey.get.mockImplementationOnce(prompt.answer);
    await click(approve());
    routes["GET /api/identity"] = { ...identity(), signIn: true, signedIn: true };
    storeToken("fake-other-token");
    await prompt.give({ toJSON: () => ({ id: "fake-assertion" }) });
    expect(sent("answer")).toHaveLength(0);
    expect(alerts()).toContain("The sign-in changed");
    expect(sent("request")).toHaveLength(2);
    expect(hasButtons()).toBe(true);
  });

  it("does not leave for an answer that comes after a sign-out", async () => {
    await ready(known());
    const answer = held();
    routes["POST /api/oauth/answer"] = answer.answer;
    await click(approve());
    await signOutElsewhere();
    await answer.give({ redirect: `${LOCAL}?code=${CODE}` });
    expect(opened).not.toHaveBeenCalled();
    expect(heading().textContent).toBe("Sign in to Klyro");
  });
});

describe("a client of the Klyro app's address", () => {
  const again = () => named("Open the app");
  const approved = `${APP}?code=${CODE}`;
  const denied = `${APP}?error=access_denied`;
  beforeEach(() => {
    routes["POST /api/oauth/answer"] = ({ approve }: { approve: boolean }) => ({ redirect: approve ? approved : denied });
  });

  it.each([
    ["a new client", [], "This client is new"],
    ["a client approved for read", ["read"], "and now it asks for more"],
  ] as const)("says what a request of %s that asks for answer lets it do, and on what that hangs", async (_what, held, standing) => {
    await ready(app({ scopes: ["read", "answer"], client: { scopes: [...held] } }));
    expect(text()).toContain(standing);
    const [sentence = ""] = [...document.querySelectorAll(".authorize-scopes li")].map((li) => li.textContent ?? "").filter((words) => words.startsWith("Answer"));
    for (const words of ["Answer and withdraw your decisions", "merging a pull request", "trusting a folder", "only once you registered the app's signing key in Settings > Access on Klyro's Mac", "An answer that must be signed is signed with that key", "one that needs no signature is taken with the app's access alone"]) expect(sentence).toContain(words);
    expect(text()).not.toContain("None of this lets it answer a decision");
    expect(text()).not.toContain("or change anything");
    expect(text()).toContain("None of this lets it change a setting.");
  });

  it("is shown by where its answer goes, in order, with no host", async () => {
    await ready(app());
    expect(heading().textContent).toBe("A client that uses the Klyro app's address asks for access to Klyro");
    const parts = [
      "A client that uses the Klyro app's address asks for access to Klyro",
      "Klyro cannot check that it is the app",
      "The client calls itself this. Klyro did not check it:Klyro",
      "Your answer goes to:The app on this device that opens the Klyro app's address",
      "This client is new",
      "It asks now to:Read your tracks and tickets, what shipped, your decisions, your settings and Klyro's updates, and your sessions with everything on their screens. It may also register its phone for notifications from Klyro.",
      "None of this lets it answer a decision or change a setting.",
      "Approve only what you started yourself a moment ago.",
      `The whole address your answer goes to:${APP}`,
      "Approve with your passkeyDeny",
      "Both lead to the app on this device that opens the Klyro app's address",
      "It registered no other address.",
    ];
    const places = parts.map((part) => text().indexOf(part));
    expect(places, parts.filter((_p, i) => places[i] === -1).join(" | ")).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(document.querySelector(".authorize-host")?.textContent).not.toBe("");
    for (const gone of ["MCP client", "another host", "a program on the device"]) expect(text()).not.toContain(gone);
  });

  it("gets its approval at once, and again from a button that is off for a second and goes with the code", async () => {
    await ready(app());
    await click(approve());
    expect(sent("answer")[0]?.body).toMatchObject({ query: QUERY, approve: true });
    expect(opened.mock.calls).toEqual([[approved]]);
    expect(heading().textContent).toBe("Access was approved");
    expect(again()?.disabled).toBe(true);
    await click(again());
    await wait(999);
    await click(again());
    expect(opened).toHaveBeenCalledTimes(1);
    await wait(1);
    await click(again());
    expect(opened.mock.calls).toEqual([[approved], [approved]]);
    await wait(58_999);
    expect(again()).not.toBeNull();
    await wait(1);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(text()).toContain("start again in the app");
    expect(document.documentElement.outerHTML).not.toContain(CODE);
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it("has no button when the page comes back after the code ended, though its timers stood still", async () => {
    const clock = vi.spyOn(Date, "now");
    const start = Date.now();
    clock.mockReturnValue(start);
    await ready(app({ needsSignature: false }));
    await click(approve());
    clock.mockReturnValue(start + 59_999);
    act(() => void dispatchEvent(new Event("focus")));
    expect(again()).not.toBeNull();
    clock.mockReturnValue(start + 60_000);
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(again()).toBeNull();
    expect(text()).toContain("start again in the app");
  });

  it("keeps the approval and the button when the browser throws for the address", async () => {
    opened.mockImplementationOnce(() => {
      throw new Error("unknown protocol");
    });
    await ready(app({ needsSignature: false }));
    await click(approve());
    expect(heading().textContent).toBe("Access was approved");
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
    await wait(1_000);
    await click(again());
    expect(opened.mock.calls).toEqual([[approved], [approved]]);
  });

  it.each([false, true])("hears of a denial only on a press (loopback %s)", async (loopback) => {
    await ready(app({ loopback }));
    await click(deny());
    expect(heading().textContent).toBe("Access was denied");
    await wait(999);
    await click(back());
    expect(opened).not.toHaveBeenCalled();
    await wait(1);
    expect(back()?.textContent).toBe("Go back to the app");
    await click(back());
    expect(opened.mock.calls).toEqual([[denied]]);
  });
});

describe("the address it opens", () => {
  it.each([
    ["https://host/cb", "https://host/cb?code=x"],
    ["https://host/cb?a=b", "https://host/cb?a=b&code=x"],
    ["https://host/cb?", "https://host/cb?&code=x"],
    ["http://localhost:4567/cb", "http://localhost:4567/cb?code=x"],
    ["http://[::1]:4567/cb", "http://[::1]:4567/cb?code=x"],
  ])("opens for %s the answer %s, once", async (redirectUri, redirect) => {
    routes["POST /api/oauth/answer"] = { redirect };
    await ready(known({ redirectUri }));
    await click(approve());
    expect(opened.mock.calls).toEqual([[redirect]]);
  });

  it.each([
    ["https://host/cb", "https://host/cb&code=x"],
    ["https://host/cb?a=b", "https://host/cb?a=b?code=x"],
    ["https://host/cb?", "https://host/cb??code=x"],
    ["https://host/cb", "https://host/cb"],
    ["https://host/cb", "https://other/cb?code=x"],
    ["https://host/cb", "https://host:8443/cb?code=x"],
    ["https://host/cb", "https://host/other?code=x"],
    ["https://host/cb?a=b", "https://host/cb?a=c&code=x"],
    ["https://host/cb", "https://host/cb/more?code=x"],
    ["https://host/cb", "https://host/cb.evil.example/?code=x"],
    ["javascript:alert(1)", "javascript:alert(1)?code=x"],
    ["data:text/html,x", "data:text/html,x?code=x"],
    ["myapp://cb", "myapp://cb?code=x"],
    ["http://a.example/cb", "http://a.example/cb?code=x"],
    ["https://u:p@host/cb", "https://u:p@host/cb?code=x"],
    ["http://localhost:6767/inbox", "http://localhost:6767/inbox?code=x"],
    ["http://127.0.0.1:6767/inbox", "http://127.0.0.1:6767/inbox?code=x"],
  ])("does not open for %s the answer %s, and says so", async (redirectUri, redirect) => {
    routes["POST /api/oauth/answer"] = { redirect };
    for (const [press, loopback] of [[approve, true], [deny, true], [deny, false]] as const) {
      await ready(known({ redirectUri, loopback }));
      await click(press());
      expect(alerts()).toContain("This page does not go back to the client");
      expect(screen.queryAllByRole("button")).toHaveLength(0);
      cleanup();
    }
    expect(opened).not.toHaveBeenCalled();
  });

  it.each([
    ["mcp", APP, `${APP}?code=x`],
    ["app", "myapp://cb", "myapp://cb?code=x"],
    ["app", "sh.klyro.app:/other", "sh.klyro.app:/other?code=x"],
    ["app", APP, "sh.klyro.app:/other?code=x"],
    ["app", APP, `${APP}/more?code=x`],
    ["app", APP, `${APP}&code=x`],
    ["app", APP, APP],
    ["app", APP, "https://a.example/cb?code=x"],
    ["app", WEB, `${WEB}?code=x`],
    ["app", "javascript:alert(1)", "javascript:alert(1)?code=x"],
  ] as const)("does not open for a client of the kind %s with %s the answer %s", async (kind, redirectUri, redirect) => {
    routes["POST /api/oauth/answer"] = { redirect };
    for (const press of [approve, deny]) {
      await ready(app({ kind, redirectUri, needsSignature: false }));
      await click(press());
      expect(alerts()).toContain("This page does not go back to the client");
      if (press === approve && kind === "app") expect(alerts()).toContain("Start again in the app.");
      expect(screen.queryAllByRole("button")).toHaveLength(0);
      cleanup();
    }
    expect(opened).not.toHaveBeenCalled();
  });

  it("keeps the title the same for every client, and no part of the query, the answer or the token anywhere", async () => {
    const entries = history.length;
    for (const name of ["One client", "Another client"]) {
      await ready(request({ client: { name } }));
      expect(document.title).toBe("Access request · Klyro");
      await click(approve());
      expect(document.title).toBe("Access request · Klyro");
      cleanup();
    }
    expect(history.length).toBe(entries);
    expect(logged).not.toHaveBeenCalled();
    // The sign-in keeps its token under its own key; the page adds nothing.
    expect([...kept.keys()]).toEqual(["klyro.signin"]);
    expect(document.documentElement.outerHTML).not.toContain(CODE);
  });
});
