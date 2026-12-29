// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/settings?section=access"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ClientRow, type DeviceRow, type IdentityView, keyFingerprint, type RemoteView, type SigningKeyRow } from "../../../../src/web/shared-admin";
import vectors from "../../../../test/fixtures/device-key/vectors.json";
import { App } from "../../App";
import { storedToken, storeToken } from "../../session";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { dismissed, flush, removePasskey, stubPasskey, stubStorage } from "../../test-passkey";
import { configView, SETTINGS_VIEW } from "./test-defaults";

configure({ asyncUtilTimeout: 10_000 });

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
    [`GET ${DEVICES}`]: { devices: [MINE, PHONE], clients: [], keys: [] },
    [`POST ${DEVICES}`]: () => (order.push("action"), { devices: [MINE], clients: [], keys: [] }),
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
      keys: [],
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
    routes[`GET ${DEVICES}`] = { devices: [mine], clients: [], keys: [] };
    routes["POST /api/admin/passkey/replace"] = { options: { challenge: "abc" } };
    routes["POST /api/passkey/register"] = () => {
      routes[`GET ${DEVICES}`] = { devices: [{ ...mine, keyKind: { algorithm: "ML-DSA-44", quantumSafe: true } }], clients: [], keys: [] };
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
      return { devices: [], clients: [], keys: [] };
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
    answer({ devices: [MINE, PHONE], clients: [], keys: [] });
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
  const APP = client("bbbbbbbb", { name: "Klyro", kind: "app", page: "tailscale", scopes: ["read", "answer"], redirectUris: ["sh.klyro.app:/oauth/callback"] });
  const both = { devices: [MINE, PHONE], clients: [MCP, APP], keys: [] };
  const REVOKE = { id: "client-revoke", client: MCP.id };
  const section = () => screen.getByRole("heading", { level: 2, name: "Approved clients" }).closest("section") as HTMLElement;
  /** The rows only: a client's addresses are list items too. */
  const clients = () => [...screen.getByRole("list", { name: "Approved clients" }).children] as HTMLElement[];
  /** Opens the page with these clients; `undefined` is an answer without them. */
  async function openWith(list: readonly ClientRow[] | undefined, remote = false) {
    routes[`GET ${DEVICES}`] = { devices: [MINE, PHONE], ...(list !== undefined ? { clients: list } : {}), keys: [] };
    await open(remote);
  }
  const names = () => clients().map((c) => c.querySelector("bdi")?.textContent);

  it("lists each with its name, kind, page, scopes and times, and its id and addresses in More", async () => {
    await openWith(both.clients);
    const [mcp, app] = clients().map((c) => c.textContent);
    expect(mcp).toMatch(/^Editor MCP client.*The page on Klyro's Mac · read, records · approved .* ago · last seen .* ago/);
    expect(app).toMatch(/^Klyro Mobile app.*The page over Tailscale · read, answer · approved .* ago · never seen/);
    const more = clients()[0]?.querySelector(".setting-about");
    for (const text of [MCP.id, "http://127.0.0.1:4567/callback", "The client chose its name. Klyro did not check it."]) expect(more?.textContent).toContain(text);
    expect(section().querySelector("a")).toBeNull();
    expect(section().textContent).toContain("The programs you approved to use Klyro.");
  });

  it("says that an app registered its phone for push notifications, for which platform and since when, and nothing of it for any other", async () => {
    await openWith([MCP, APP, { ...APP, id: "eeeeeeee-1111-4222-8333-444455556666", push: { platform: "ios", registeredAt: APP.approvedAt } }]);
    const texts = clients().map((c) => c.textContent ?? "");
    expect(texts.map((t) => t.includes("push notifications"))).toEqual([false, false, true]);
    expect(texts[2]).toMatch(/Registered for push notifications: iOS, .* ago/);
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
    routes[`POST ${DEVICES}`] = () => (order.push("action"), { devices: [MINE, PHONE], clients: [APP], keys: [] });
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

describe("the app's signing keys", () => {
  const valid = (n: number) => {
    const { publicKey = "", id = "" } = vectors.publicKeys.filter((k) => k.valid)[n] ?? {};
    return { publicKey, id };
  };
  const [FIRST, SECOND] = [valid(0), valid(1)];
  const ID = "bbbbbbbb-1111-4222-8333-444455556666";
  const APP: ClientRow = { id: ID, name: "Klyro", kind: "app", page: "tailscale", scopes: ["read"], redirectUris: ["sh.klyro.app:/oauth/callback"], approvedAt: at0 };
  const MCP: ClientRow = { ...APP, id: "aaaaaaaa-1111-4222-8333-444455556666", name: "Editor", kind: "mcp", page: "localhost", redirectUris: ["http://127.0.0.1:4567/callback"] };
  const KEY: SigningKeyRow = { id: FIRST.id, client: ID, label: "My phone", registeredAt: at0, keyKind: { algorithm: "ES256", quantumSafe: false } };
  const lineOf = (publicKey: string, client = ID) => `klyro-key-1.${client}.${publicKey}.fake-proof`;
  const REGISTER = "Register its signing key: Klyro";
  const YES = "The same: register it";
  const UNREAD = "The signing keys could not be read";
  const actionOf = (publicKey: string) => ({ id: "device-key-add", client: ID, publicKey, proof: "fake-proof", label: "My phone" });
  const section = () => screen.getByRole("heading", { level: 2, name: "Approved clients" }).closest("section") as HTMLElement;
  const row = (name: string) => [...screen.getByRole("list", { name: "Approved clients" }).children].find((c) => c.querySelector("bdi")?.textContent === name) as HTMLElement;
  const button = (name: string) => screen.queryByRole("button", { name }) as HTMLButtonElement | null;

  async function openWith(view: { clients?: readonly ClientRow[]; keys?: readonly SigningKeyRow[] }, remote = false) {
    routes[`GET ${DEVICES}`] = { devices: [MINE], ...view };
    await open(remote);
  }
  const type = (label: string, value: string) => act(async () => void fireEvent.change(within(question()).getByLabelText(label), { target: { value } }));
  const fill = async (line: string, label = "  My phone ") => {
    await type("The line the app shows", line);
    await type("What you call this phone", label);
    await act(async () => void fireEvent.submit(question().querySelector("form") as HTMLFormElement));
  };
  /** Opens the dialog and goes to the comparison. */
  async function compare(publicKey = FIRST.publicKey) {
    await openWith({ clients: [MCP, APP], keys: [] });
    await press(REGISTER);
    await fill(`  ${lineOf(publicKey)}\n`);
    await waitFor(() => expect(question().textContent).toContain("Fingerprint: "));
  }

  it("shows the client's name and the key's fingerprint before anything is sent, then signs and sends exactly that action", async () => {
    routes[`POST ${DEVICES}`] = () => (order.push("action"), { devices: [MINE], clients: [MCP, APP], keys: [KEY] });
    await compare();
    for (const text of [keyFingerprint(FIRST.id), "Label: My phone", "Client: Klyro", "Klyro did not check it", "the phone's own screen", "your own phone", "The key signs your answers in the app", "it ends when you revoke the client"]) expect(question().textContent).toContain(text);
    expect(question().textContent).not.toContain("signs nothing");
    expect(sent()).toEqual([]);
    await press(YES);
    await flush();
    expect(order).toEqual(["challenge", "prompt", "action"]);
    expect(sent()).toEqual([
      ["/api/admin/sign", { action: { kind: "admin", action: actionOf(FIRST.publicKey) } }],
      [DEVICES, { action: actionOf(FIRST.publicKey), assertion: { id: "fake-assertion" } }],
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Registered the signing key of Klyro.")).toBeDefined();
    expect(row("Klyro").textContent).toMatch(/My phone · 2a97 .* · classical, ES256 · registered .* ago/);
    expect(button(REGISTER)).toBeNull();
  });

  it("sends nothing on Cancel, in either step", async () => {
    await compare();
    await press("Cancel", question());
    await press(REGISTER);
    await press("Cancel", question());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent()).toEqual([]);
    expect(passkey.get).not.toHaveBeenCalled();
  });

  it.each([
    ["no text", "", "not the line"],
    ["another start", lineOf(FIRST.publicKey).replace("key-1", "key-2"), "not the line"],
    ["a part too few", `klyro-key-1.${ID}.${FIRST.publicKey}`, "not the line"],
    ["a part too many", `${lineOf(FIRST.publicKey)}.x`, "not the line"],
    ["padding", lineOf(`${FIRST.publicKey}==`), "not the line"],
    ["a space inside", lineOf(FIRST.publicKey).replace(".fake", ". fake"), "not the line"],
    ["another client", lineOf(FIRST.publicKey, MCP.id), "another client"],
    ["a key that does not decode", lineOf("AAAAA"), "cannot be read"],
    ["a key in a second spelling", lineOf("AB"), "cannot be read"],
  ])("refuses a line with %s in the dialog, with no request and no prompt", async (_what, line, problem) => {
    await openWith({ clients: [APP], keys: [] });
    await press(REGISTER);
    await fill(line);
    await flush();
    expect(within(question()).getByLabelText("The line the app shows").getAttribute("aria-invalid")).toBe("true");
    expect(question().textContent).toContain(problem);
    expect(sent()).toEqual([]);
    expect(passkey.get).not.toHaveBeenCalled();
  });

  it.each(["", "  ", "x".repeat(81), "a\u202eb", "a\u061cb", "\ud800"])("refuses the label %j before it asks for anything", async (label) => {
    await openWith({ clients: [APP], keys: [] });
    await press(REGISTER);
    await fill(lineOf(FIRST.publicKey), label);
    expect(within(question()).getByLabelText("What you call this phone").getAttribute("aria-invalid")).toBe("true");
    expect(sent()).toEqual([]);
  });

  it("throws the fingerprint away on Back, and sends the key whose fingerprint was shown last", async () => {
    await compare();
    await press("Back", question());
    expect(question().textContent).not.toContain(keyFingerprint(FIRST.id));
    await fill(lineOf(SECOND.publicKey));
    await waitFor(() => expect(question().textContent).toContain(keyFingerprint(SECOND.id)));
    expect(question().textContent).not.toContain(keyFingerprint(FIRST.id));
    await press(YES);
    await flush();
    expect(sent().at(-1)).toEqual([DEVICES, { action: actionOf(SECOND.publicKey), assertion: { id: "fake-assertion" } }]);
  });

  it("keeps the button off until the fingerprint shows, and never lets a digest that ends late replace a newer one", async () => {
    const ends: Array<() => void> = [];
    const real = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (name, data) => {
      const digest = await real(name, data);
      await new Promise<void>((done) => void ends.push(done));
      return digest;
    });
    try {
      await openWith({ clients: [APP], keys: [] });
      await press(REGISTER);
      await fill(lineOf(FIRST.publicKey));
      await waitFor(() => expect(ends).toHaveLength(1));
      expect(button(YES)?.disabled).toBe(true);
      await press("Back", question());
      await fill(lineOf(SECOND.publicKey));
      await waitFor(() => expect(ends).toHaveLength(2));
      await act(async () => ends[0]?.());
      await flush();
      expect(button(YES)?.disabled).toBe(true);
      expect(question().textContent).not.toContain(keyFingerprint(FIRST.id));
      await act(async () => ends[1]?.());
      await waitFor(() => expect(question().textContent).toContain(keyFingerprint(SECOND.id)));
      expect(button(YES)?.disabled).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("says that the fingerprint cannot be shown where the browser has no crypto.subtle, and keeps the button off", async () => {
    vi.stubGlobal("crypto", {});
    await openWith({ clients: [APP], keys: [] });
    await press(REGISTER);
    await fill(lineOf(FIRST.publicKey));
    await flush();
    expect(question().textContent).toContain("cannot show the fingerprint");
    expect(button(YES)?.disabled).toBe(true);
  });

  it.each([
    ["a cancelled prompt", () => void passkey.get.mockRejectedValueOnce(dismissed()), "Nothing was registered", 0],
    ["a 409", () => void (routes[`POST ${DEVICES}`] = fail(409, "that app key is already registered")), "Nothing was registered", 1],
    ["a 500", () => void (routes[`POST ${DEVICES}`] = fail(500, "so nothing was registered")), "Nothing was registered", 1],
    ["a lost answer", () => void (routes[`POST ${DEVICES}`] = () => Promise.reject(new TypeError("Failed to fetch"))), "This may not have been done", 1],
  ])("shows %s in the dialog and keeps the line and the label", async (_what, arrange, title, more) => {
    arrange();
    await compare();
    const before = reads();
    await press(YES);
    await flush();
    expect(within(question()).getByRole("alert").textContent).toContain(title);
    expect(reads()).toBe(before + more);
    await press("Back", question());
    expect((within(question()).getByLabelText("The line the app shows") as HTMLTextAreaElement).value).toContain(lineOf(FIRST.publicKey));
    expect((within(question()).getByLabelText("What you call this phone") as HTMLInputElement).value).toBe("  My phone ");
  });

  it.each([true, false])("says that the Mac needs a passkey first, and opens nothing (known before the press: %s)", async (known) => {
    routes["GET /api/admin/remote"] = known ? { ...REMOTE, passkey: { registered: false } } : fail(500, "no answer");
    if (known) routes["GET /api/admin/config"] = configView({}, false);
    await openWith({ clients: [APP], keys: [] });
    await flush();
    if (!known) {
      routes["GET /api/admin/config"] = configView({}, false);
      await press(REGISTER);
      await flush();
    }
    expect(row("Klyro").textContent).toContain("first register a passkey on this Mac, under Passkey");
    expect(button(REGISTER)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("goes on when nobody can say whether there is a passkey, and shows what the server says", async () => {
    routes["GET /api/admin/remote"] = fail(500, "no answer");
    await openWith({ clients: [APP], keys: [] });
    routes["GET /api/admin/config"] = fail(500, "no answer");
    routes["POST /api/admin/sign"] = fail(403, "no passkey is registered for this page yet");
    await press(REGISTER);
    await flush();
    await fill(lineOf(FIRST.publicKey));
    await waitFor(() => expect(button(YES)?.disabled).toBe(false));
    await press(YES);
    await flush();
    expect(within(question()).getByRole("alert").textContent).toContain("Nothing was registeredno passkey is registered for this page yet");
  });

  it("offers no form at an MCP client or on the Tailscale page, which says where the key is registered", async () => {
    await openWith({ clients: [MCP, APP], keys: [] }, true);
    expect(button(REGISTER)).toBeNull();
    expect(row("Klyro").textContent).toContain("registered on Klyro's Mac");
    expect(row("Editor").textContent).not.toContain("key");
    cleanup();
    await openWith({ clients: [MCP, APP], keys: [] });
    expect(button(REGISTER)).not.toBeNull();
    expect(row("Editor").textContent).not.toContain("key");
    expect(screen.queryAllByRole("button", { name: /signing key/ })).toHaveLength(1);
  });

  it("shows a key without a client with the command that removes it, but not when the clients could not be read", async () => {
    await openWith({ clients: [MCP], keys: [KEY] });
    expect(section().textContent).toContain("signs nothing");
    expect(within(section()).getByText(`klyro remote keys remove ${KEY.id}`)).toBeDefined();
    cleanup();
    await openWith({ keys: [KEY] });
    expect(section().textContent).not.toContain("klyro remote keys");
    expect(section().textContent).toContain("The clients could not be read");
  });

  it.each([false, true])("says that the keys could not be read, and nothing of a key at any client (over Tailscale: %s)", async (remote) => {
    await openWith({ clients: [APP] }, remote);
    expect(within(section()).getByRole("alert").textContent).toContain(UNREAD);
    expect(within(section()).getByRole("alert").textContent).toContain("klyro remote keys in a terminal on Klyro's machine");
    expect(row("Klyro").textContent).not.toMatch(/key/i);
    await press("Revoke Klyro");
    expect(question().textContent).toContain("A key this client has goes too");
    cleanup();
    await openWith({}, remote);
    expect(within(section()).getAllByRole("alert").map((a) => a.textContent)).toEqual([expect.stringContaining("The clients could not be read"), expect.stringContaining(UNREAD)]);
  });

  it("names the key in the question before Revoke only when the client has one", async () => {
    await openWith({ clients: [MCP, APP], keys: [KEY] });
    await press("Revoke Klyro");
    expect(question().textContent).toContain("Its signing key goes too, and answers that key signed will stop counting as signed.");
    await press("Cancel", question());
    await press("Revoke Editor");
    expect(question().textContent).not.toContain("key");
  });

  it.each([
    ["the client is gone", { devices: [MINE], clients: [MCP] }, "Revoked, but something is left"],
    ["the client is still there", { devices: [MINE], clients: [MCP, APP], keys: [KEY] }, "This may not have been done"],
    ["the clients could not be read", { devices: [MINE], keys: [KEY] }, "This may not have been done"],
    ["the read fails", fail(500, "no answer"), "This may not have been done"],
  ])("reads the lists before it says what a revoke that answered 500 did: %s", async (_what, after, title) => {
    await openWith({ clients: [MCP, APP], keys: [KEY] });
    routes[`POST ${DEVICES}`] = () => ((routes[`GET ${DEVICES}`] = after), Promise.resolve(undefined));
    const answer = fetch;
    vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
      const response = await answer(path, init);
      return init.method === "POST" && path === DEVICES ? new Response(JSON.stringify({ error: "The client was revoked and its access ended. MORE" }), { status: 500 }) : response;
    });
    await press("Revoke Klyro");
    await press("Revoke", question());
    await flush();
    const alert = screen.getAllByRole("alert").find((a) => a.textContent?.includes("MORE"));
    expect(alert?.textContent).toContain(title);
    expect(alert?.textContent).toContain("The client was revoked and its access ended. MORE");
  });
});
