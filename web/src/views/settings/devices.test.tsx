// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/settings?section=access"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientRow, DeviceRow, IdentityView, RemoteView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { storedToken, storeToken } from "../../session";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { dismissed, flush, removePasskey, stubPasskey, stubStorage } from "../../test-passkey";
import { configView, SETTINGS_VIEW } from "./test-defaults";

configure({ asyncUtilTimeout: 3_000 });

const DEVICES = "/api/admin/devices";
const OUT: IdentityView = { signIn: true, passkey: true, signedIn: false, recovery: "How to get back in." };
const IN: IdentityView = { ...OUT, signedIn: true };
const REMOTE: RemoteView = { enabled: true, login: "owner@example.com", localUrl: "http://localhost:6767/inbox", httpsPort: 8443, keys: [], passkey: { registered: true }, full: true };
const long = "x".repeat(80);
const MARKUP = `<b>phone</b> ${long}`;
const at0 = "2026-12-14T10:00:00.000Z";
const MINE: DeviceRow = { id: "id-mine", kind: "local-browser", label: "Safari", enrolledAt: at0, lastSeenAt: at0, sessions: 1, current: true };
const PHONE: DeviceRow = { id: "id-phone", kind: "remote-browser", label: MARKUP, enrolledAt: at0, lastSeenAt: at0, sessions: 0, current: false };
const REVOKE_PHONE = { id: "device-revoke", device: PHONE.id };
const EVERYWHERE = { id: "sign-out-everywhere" };

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let order: string[] = [];
let passkey: ReturnType<typeof stubPasskey>;

beforeEach(() => {
  calls = [];
  order = [];
  routes = {
    "GET /api/identity": IN,
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/decisions": { decisions: [], passkey: false, remote: true, full: true },
    "GET /api/admin/remote": REMOTE,
    "GET /api/admin/config": configView({}, true),
    "GET /api/events": () => new Promise(() => {}),
    "GET /api/away": { away: false, hours: null, timeZone: "UTC" },
    [`GET ${DEVICES}`]: { devices: [MINE, PHONE], clients: [] },
    [`POST ${DEVICES}`]: () => (order.push("action"), { devices: [MINE], clients: [] }),
    "POST /api/admin/sign": () => (order.push("challenge"), { challenge: "abc" }),
    "POST /api/sign/challenge": () => (order.push("challenge"), { challenge: "abc" }),
  };
  stubStorage();
  stubFetch(
    () => routes,
    () => calls,
  );
  passkey = stubPasskey();
  passkey.get.mockImplementation(async () => (order.push("prompt"), { toJSON: () => ({ id: "fake-assertion" }) }));
  at("/settings?section=access");
  storeToken("fake-test-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
});

async function open(remote = false) {
  render(<App remote={remote} />);
  return screen.findByRole("list", { name: "Signed-in devices" });
}
const rows = () => within(screen.getByRole("list", { name: "Signed-in devices" })).getAllByRole("listitem");
const press = (name: string, within_: HTMLElement = document.body) => act(async () => void fireEvent.click(within(within_).getByRole("button", { name })));
const question = () => screen.getByRole("dialog");
const sent = () => calls.filter((c) => c.body !== undefined).map((c) => [c.path, c.body]);
const reads = () => calls.filter((c) => c.path === DEVICES && c.body === undefined).length;
const KEEPS = ["Approved clients keep their access", "revoke one under Approved clients on this page", "remove the passkey that approved them", "klyro identity reset"];

describe("the signed-in devices", () => {
  it("lists each with its page, its times and its state in words, marks this one, and shows a label as text", async () => {
    await open();
    const [mine, phone] = rows().map((r) => r.textContent);
    expect(mine).toMatch(/Safari.*This device.*Signed in.*The page on Klyro's Mac.*added .*ago.*last seen .*ago/);
    expect(phone).toContain(MARKUP);
    expect(phone).toMatch(/Signed out.*The page over Tailscale/);
    expect(phone).not.toContain("This device");
    expect(document.querySelector(".devices-list b")).toBeNull();
    // The card of the devices' passkeys has a name of its own.
    expect(screen.getByRole("heading", { name: "Device passkeys" })).toBeDefined();
  });

  it("says in words whether each key is classical or quantum-safe, with its algorithm, or that it is not known", async () => {
    routes[`GET ${DEVICES}`] = {
      devices: [
        { ...MINE, keyKind: { algorithm: "ES256", quantumSafe: false } },
        { ...MINE, id: "id-safe", label: "Laptop", keyKind: { algorithm: "ML-DSA-44", quantumSafe: true } },
        PHONE,
      ],
      clients: [],
    };
    await open();
    const [classical, safe, unknown] = rows().map((r) => r.textContent);
    expect(classical).toContain("classical, ES256");
    expect(classical).not.toContain("quantum-safe");
    expect(safe).toContain("quantum-safe, ML-DSA-44");
    expect(safe).not.toContain("classical");
    expect(unknown).toContain("algorithm not known");
    expect(unknown).not.toMatch(/classical|quantum-safe/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the new key's kind once the Mac's passkey is replaced, without waiting for the next read", async () => {
    const mine = { ...MINE, keyKind: { algorithm: "ES256", quantumSafe: false } };
    routes[`GET ${DEVICES}`] = { devices: [mine], clients: [] };
    routes["POST /api/admin/passkey/replace"] = { options: { challenge: "abc" } };
    routes["POST /api/passkey/register"] = () => {
      routes[`GET ${DEVICES}`] = { devices: [{ ...mine, keyKind: { algorithm: "ML-DSA-44", quantumSafe: true } }], clients: [] };
      return { registered: true };
    };
    vi.stubGlobal("confirm", () => true);
    await open();
    await press("Replace");
    await flush();
    expect(screen.getByText("Replaced the passkey.")).toBeDefined();
    expect(rows()[0]?.textContent).toContain("quantum-safe, ML-DSA-44");
  });

  it("asks before a revoke: what it does, what it leaves, and nothing is sent on a no", async () => {
    await open();
    await press(`Revoke ${MARKUP}`);
    for (const text of ["signed out at once", "one-time code", "can still sign answers", "remove its passkey under Remote access", ...KEEPS]) expect(question().textContent).toContain(text);
    expect(question().textContent).not.toContain("clients revoke");
    expect(question().textContent).not.toContain("this page signs out");
    await press("Cancel", question());
    expect(screen.queryByRole("dialog")).toBeNull();
    await press("Revoke Safari");
    for (const text of ["this page signs out", "remove its passkey under Passkey", ...KEEPS]) expect(question().textContent).toContain(text);
    await press("Cancel", question());
    await press("Sign out everywhere");
    for (const text of ["Every browser", "with its passkey, without a code", ...KEEPS]) expect(question().textContent).toContain(text);
    expect(question().textContent).not.toContain("clients revoke");
    await press("Cancel", question());
    expect(sent()).toEqual([]);
    expect(passkey.get).not.toHaveBeenCalled();
  });

  it.each([
    [false, "/api/admin/sign"],
    [true, "/api/sign/challenge"],
  ])("revokes with challenge, prompt and action in that order, and shows the new list (over Tailscale: %s)", async (remote, signs) => {
    await open(remote);
    await press(`Revoke ${MARKUP}`);
    await press("Revoke", question());
    await flush();
    expect(order).toEqual(["challenge", "prompt", "action"]);
    expect(sent()).toEqual([
      [signs, { action: { kind: "admin", action: REVOKE_PHONE } }],
      [DEVICES, { action: REVOKE_PHONE, assertion: { id: "fake-assertion" } }],
    ]);
    expect(rows()).toHaveLength(1);
    expect(screen.getByText(`Revoked ${MARKUP}.`)).toBeDefined();
  });

  it.each([
    ["revoking this device", "Revoke Safari", "Revoke", { id: "device-revoke", device: MINE.id }],
    ["signing out everywhere", "Sign out everywhere", "Sign out everywhere", EVERYWHERE],
  ])("brings the sign-in screen after %s, with no view left", async (_what, button, yes, action) => {
    routes[`POST ${DEVICES}`] = () => {
      routes["GET /api/identity"] = OUT;
      return { devices: [], clients: [] };
    };
    await open();
    await press(button);
    await press(yes, question());
    await flush();
    expect(sent().at(-1)).toEqual([DEVICES, { action, assertion: { id: "fake-assertion" } }]);
    expect(await screen.findByRole("heading", { name: "Sign in to Klyro" })).toBeDefined();
    expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(storedToken()).toBeUndefined();
  });

  it.each([
    ["a cancelled prompt", () => void passkey.get.mockRejectedValueOnce(dismissed()), "Nothing changed"],
    ["a 409", () => void (routes[`POST ${DEVICES}`] = fail(409, "no device has the id id-phone")), "Nothing changed"],
    ["a 500", () => void (routes[`POST ${DEVICES}`] = fail(500, "disk full")), "This may not have been done"],
  ])("keeps the list after %s, and says so in an alert", async (_what, arrange, title) => {
    arrange();
    await open();
    await press(`Revoke ${MARKUP}`);
    await press("Revoke", question());
    await flush();
    expect(screen.getByRole("alert").textContent).toContain(title);
    expect(rows()).toHaveLength(2);
    expect(screen.queryByText(`Revoked ${MARKUP}.`)).toBeNull();
  });

  it.each([
    ["one is registered", true, ["challenge", "prompt", "action"]],
    ["none is registered", false, ["action"]],
    ["nobody can say", undefined, ["challenge", "prompt", "action"]],
  ])("revokes when the page could not read whether there is a passkey: %s", async (_, registered, expected) => {
    // As when the file of the devices' passkeys does not parse: this read fails every time.
    routes["GET /api/admin/remote"] = fail(500, "no answer");
    await open();
    routes["GET /api/admin/config"] = registered === undefined ? fail(500, "no answer") : configView({}, registered);
    await press(`Revoke ${MARKUP}`);
    await press("Revoke", question());
    await flush();
    expect(order).toEqual(expected);
    expect(rows()).toHaveLength(1);
  });

  it("keeps the list after a revoke when a read that began before it answers later", async () => {
    await open();
    let answer: (view: unknown) => void = () => {};
    routes[`GET ${DEVICES}`] = () => new Promise((done) => (answer = done));
    // The tab shows again, so the card reads; the answer is held.
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(reads()).toBe(2);
    await press(`Revoke ${MARKUP}`);
    await press("Revoke", question());
    await flush();
    expect(rows()).toHaveLength(1);
    answer({ devices: [MINE, PHONE], clients: [] });
    await flush();
    expect(rows()).toHaveLength(1);
  });

  it("says when the list cannot be read, and reads it again", async () => {
    const good = routes[`GET ${DEVICES}`];
    routes[`GET ${DEVICES}`] = fail(500, "a sign-in file does not parse");
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain("a sign-in file does not parse");
    routes[`GET ${DEVICES}`] = good;
    await press("Try again");
    await flush();
    expect(rows()).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["with sign-in off", "/settings?section=access", { signIn: false, passkey: true, signedIn: false, recovery: "" }],
    ["in another section", "/settings?section=general", IN],
  ])("asks for nothing %s", async (_what, path, identity) => {
    routes["GET /api/identity"] = identity;
    at(path);
    render(<App />);
    await screen.findByRole("heading", { name: "Settings" });
    await flush();
    expect(reads()).toBe(0);
    expect(screen.queryByText("Signed-in devices")).toBeNull();
  });
});

describe("the approved clients", () => {
  const client = (id: string, more: Partial<ClientRow> = {}): ClientRow => ({ id: `${id}-1111-4222-8333-444455556666`, kind: "mcp", page: "localhost", redirectUris: ["http://127.0.0.1:4567/callback"], scopes: ["read", "records"], approvedAt: at0, ...more });
  const MCP = client("aaaaaaaa", { name: "Editor", lastSeenAt: at0 });
  const APP = client("bbbbbbbb", { name: "Klyro", kind: "app", page: "tailscale", scopes: ["read"], redirectUris: ["sh.klyro.app:/oauth/callback"] });
  const both = { devices: [MINE, PHONE], clients: [MCP, APP] };
  const REVOKE = { id: "client-revoke", client: MCP.id };
  const section = () => screen.getByRole("heading", { level: 2, name: "Approved clients" }).closest("section") as HTMLElement;
  /** The rows only: a client's addresses are list items too. */
  const clients = () => [...screen.getByRole("list", { name: "Approved clients" }).children] as HTMLElement[];
  /** Opens the page with these clients; `undefined` is an answer without them. */
  async function openWith(list: readonly ClientRow[] | undefined, remote = false) {
    routes[`GET ${DEVICES}`] = { devices: [MINE, PHONE], ...(list !== undefined ? { clients: list } : {}) };
    await open(remote);
  }
  const names = () => clients().map((c) => c.querySelector("bdi")?.textContent);

  it("lists each with its name, kind, page, scopes and times, and its id and addresses in More", async () => {
    await openWith(both.clients);
    const [mcp, app] = clients().map((c) => c.textContent);
    expect(mcp).toMatch(/^Editor MCP client.*The page on Klyro's Mac · read, records · approved .* ago · last seen .* ago/);
    expect(app).toMatch(/^Klyro Mobile app.*The page over Tailscale · read · approved .* ago · never seen/);
    const more = clients()[0]?.querySelector(".setting-about");
    for (const text of [MCP.id, "http://127.0.0.1:4567/callback", "The client chose its name. Klyro did not check it."]) expect(more?.textContent).toContain(text);
    expect(section().querySelector("a")).toBeNull();
    expect(section().textContent).toContain("The programs you approved to use Klyro.");
  });

  it("shows a name as text, with what cannot be seen as its code point", async () => {
    await openWith([
      client("aaaaaaaa", { name: MARKUP }),
      client("bbbbbbbb", { name: "a\u202Eb" }),
      client("cccccccc", { name: "\u3164" }),
      client("dddddddd", { name: "\\u200b" }),
      client("eeeeeeee"),
    ]);
    expect(names()).toEqual([MARKUP, "a\\u202eb", "(no name)", "\\u200b", "(no name)"]);
    expect(section().querySelector("b")).toBeNull();
  });

  it("names each Revoke button apart: with the id's start when there is no name or another client shows the same", async () => {
    await openWith([client("aaaaaaaa", { name: "Editor" }), client("bbbbbbbb", { name: "Editor" }), client("cccccccc"), client("dddddddd", { name: "Other" })]);
    expect(within(section()).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Revoke Editor (aaaaaaaa)", "Revoke Editor (bbbbbbbb)", "Revoke (no name) (cccccccc)", "Revoke Other"]);
  });

  it("takes names that differ only in spaces, which look the same, for the same name", async () => {
    await openWith([client("aaaaaaaa", { name: "My Editor" }), client("bbbbbbbb", { name: " My   Editor " })]);
    expect(names()).toEqual(["My Editor", "My Editor"]);
    expect(within(section()).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Revoke My Editor (aaaaaaaa)", "Revoke My Editor (bbbbbbbb)"]);
  });

  it("asks before a revoke, and sends nothing on Cancel", async () => {
    await openWith(both.clients);
    await press("Revoke Editor");
    expect(screen.getByRole("dialog", { name: "Revoke Editor?" })).toBeDefined();
    for (const text of ["aaaaaaaa", "its tokens end at once", "register and be approved again", "signs no browser out"]) expect(question().textContent).toContain(text);
    expect(question().textContent).not.toContain("keep their access");
    await press("Cancel", question());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent()).toEqual([]);
    expect(passkey.get).not.toHaveBeenCalled();
  });

  it.each([
    ["localhost", false, "/api/admin/sign"],
    ["Tailscale", true, "/api/sign/challenge"],
  ])("revokes on the %s page: the challenge, the prompt, then exactly the signed action", async (_page, remote, signs) => {
    routes[`POST ${DEVICES}`] = () => (order.push("action"), { devices: [MINE, PHONE], clients: [APP] });
    await openWith(both.clients, remote);
    const asked = calls.filter((c) => c.path === "/api/identity").length;
    await press("Revoke Editor");
    await press("Revoke", question());
    await flush();
    expect(order).toEqual(["challenge", "prompt", "action"]);
    expect(sent()).toEqual([
      [signs, { action: { kind: "admin", action: REVOKE } }],
      [DEVICES, { action: REVOKE, assertion: { id: "fake-assertion" } }],
    ]);
    expect(names()).toEqual(["Klyro"]);
    expect(rows()).toHaveLength(2);
    expect(screen.getByText("Revoked Editor.")).toBeDefined();
    expect(calls.filter((c) => c.path === "/api/identity")).toHaveLength(asked);
    expect(screen.queryByRole("heading", { name: "Sign in to Klyro" })).toBeNull();
  });

  it.each([
    ["a cancelled prompt", () => void passkey.get.mockRejectedValueOnce(dismissed()), "Nothing changed"],
    ["a 409", () => void (routes[`POST ${DEVICES}`] = fail(409, "no approved client has the id")), "Nothing changed"],
    ["a 500", () => void (routes[`POST ${DEVICES}`] = fail(500, "the OAuth clients could not be read")), "This may not have been done"],
  ])("keeps the list after %s, and says so as for a device", async (_what, arrange, title) => {
    arrange();
    await openWith(both.clients);
    await press("Revoke Editor");
    await press("Revoke", question());
    await flush();
    expect(screen.getByRole("alert").textContent).toContain(title);
    expect(names()).toEqual(["Editor", "Klyro"]);
    expect(screen.queryByText("Revoked Editor.")).toBeNull();
  });

  it("says that no client is approved, beside the devices", async () => {
    await openWith([]);
    expect(section().textContent).toContain("No client is approved.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it("says that the clients could not be read, and what says why, beside the devices", async () => {
    await openWith(undefined);
    const alert = within(section()).getByRole("alert");
    expect(alert.textContent).toContain("The clients could not be read");
    expect(alert.textContent).toContain("klyro identity clients in a terminal on Klyro's machine");
    expect(section().textContent).not.toContain("No client is approved.");
    expect(rows()).toHaveLength(2);
  });

  it("shows nothing of its own while the first read runs or after it failed", async () => {
    let answer: (view: unknown) => void = () => {};
    routes[`GET ${DEVICES}`] = () => new Promise((done) => (answer = done));
    render(<App />);
    const devices = (await screen.findByRole("heading", { name: "Signed-in devices" })).closest("section") as HTMLElement;
    expect(within(devices).getAllByText("Loading…")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Approved clients" })).toBeNull();
    answer(both);
    await flush();
    expect(names()).toEqual(["Editor", "Klyro"]);
    cleanup();

    routes[`GET ${DEVICES}`] = fail(500, "a sign-in file does not parse");
    render(<App />);
    expect((await screen.findAllByRole("alert")).map((a) => a.textContent)).toEqual([expect.stringContaining("The devices could not be read")]);
    expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Approved clients" })).toBeNull();
  });
});
