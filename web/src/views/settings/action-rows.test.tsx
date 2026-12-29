// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/settings?section=access"}
// The upper part of Access: a row for each thing to do, with what the owner must see outside its More.
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientRow, DeviceRow, IdentityView, RemoteView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { storeToken } from "../../session";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { flush, removePasskey, stubPasskey, stubStorage } from "../../test-passkey";
import { configView, SETTINGS_VIEW } from "./test-defaults";
import { describedBy } from "./test-row";

configure({ asyncUtilTimeout: 10_000 });

const MARKUP = "<img src=x>";
const ON_MAC = "Change this on Klyro's Mac.";
const PASSKEY_FIRST = "Register your passkey under Passkey first.";
const IN: IdentityView = { signIn: true, passkey: true, signedIn: true, recovery: "How to get back in." };
const OFF: IdentityView = { signIn: false, passkey: false, signedIn: false, recovery: "" };
const since = "2026-12-14T10:00:00.000Z";
const SINCE = new Date(since).toLocaleString();
const ES256 = { algorithm: "ES256", quantumSafe: false } as const;
const ML_DSA = { algorithm: "ML-DSA-44", quantumSafe: true } as const;
const device = (id: string, label: string, more: Partial<DeviceRow> = {}): DeviceRow => ({ id, label, kind: "remote-browser", enrolledAt: since, lastSeenAt: since, sessions: 1, current: false, ...more });
const DEVICES = [device("id-mac", "Safari", { kind: "local-browser", current: true, keyKind: ML_DSA }), device("id-phone", "Phone", { sessions: 0, keyKind: ES256 })];
const key = (id: string, label: string, keyKind: RemoteView["keys"][number]["keyKind"], origin = "https://mac.example.ts.net") => ({ id, label, origin, registeredAt: since, ...(keyKind !== undefined ? { keyKind } : {}) });
const KEYS = [key("tabletkey12345678", "Tablet", ML_DSA, "https://old.example.ts.net"), key("phonekey123456789", "Phone", ES256)];
const REMOTE: RemoteView = {
  enabled: true,
  login: "owner@example.com",
  localUrl: "http://localhost:6767/inbox",
  remoteUrl: "https://mac.example.ts.net/inbox",
  route: { ok: true, detail: "The route is in place." },
  httpsPort: 8443,
  keys: KEYS,
  passkey: { registered: true, registeredAt: since, keyKind: ES256 },
  full: true,
};
const NO_PASSKEY = { ...REMOTE, passkey: { registered: false } } satisfies RemoteView;
const TURNED_OFF = { enabled: false, login: null, localUrl: REMOTE.localUrl, httpsPort: 8443, keys: [], passkey: REMOTE.passkey, full: false } satisfies RemoteView;

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let confirm: ReturnType<typeof vi.fn>;

beforeEach(() => {
  calls = [];
  routes = {
    "GET /api/identity": IN,
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/decisions": { decisions: [], passkey: true, remote: true, full: true },
    "GET /api/admin/remote": REMOTE,
    "GET /api/admin/config": configView({}, true),
    "GET /api/admin/devices": { devices: DEVICES },
    "GET /api/events": () => new Promise(() => {}),
    "GET /api/away": { away: false, hours: null, timeZone: "UTC" },
    "POST /api/admin/sign": { challenge: "abc" },
    "POST /api/sign/challenge": { challenge: "abc" },
  };
  stubStorage();
  stubFetch(
    () => routes,
    () => calls,
  );
  confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  stubPasskey();
  storeToken("fake-test-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
});

async function open({ remote = false, view = REMOTE, identity = IN }: { remote?: boolean; view?: RemoteView; identity?: IdentityView } = {}) {
  routes["GET /api/admin/remote"] = view;
  routes["GET /api/admin/config"] = configView({}, view.passkey.registered);
  routes["GET /api/identity"] = identity;
  at("/settings?section=access");
  render(<App remote={remote} />);
  await screen.findByRole("link", { name: view.localUrl });
  await flush();
}

const access = () => document.querySelector<HTMLElement>(".settings-body > div:not([hidden])")!;
const part = (name: string) => screen.getByRole("heading", { level: 2, name }).closest("section") as HTMLElement;
const actionRows = (within_: HTMLElement = access()) => [...within_.querySelectorAll<HTMLElement>(".setting-row:not([data-setting])")];
const nameOf = (row: HTMLElement) => row.querySelector(".setting-name")?.textContent ?? "";
function row(name: string, within_: HTMLElement = access()): HTMLElement {
  const found = actionRows(within_).filter((r) => nameOf(r).startsWith(name));
  if (found.length !== 1) throw new Error(`${found.length} rows named ${name}`);
  return found[0]!;
}
/** The sentence and the lines of a row, in their order. */
const texts = (r: HTMLElement) => [...r.querySelectorAll(".setting-text > p:not(.setting-name)")].map((p) => p.textContent);
const buttons = (r: HTMLElement) => within(r).queryAllByRole("button").map((b) => b.textContent);
const more = (r: HTMLElement) => r.querySelector<HTMLDetailsElement>("details.setting-more");
/** The text of More but for its summary; undefined with no More. */
const moreText = (r: HTMLElement) => more(r)?.querySelector(".setting-about")?.textContent ?? undefined;
const press = (name: string | RegExp, within_: HTMLElement = access()) => act(async () => void fireEvent.click(within(within_).getByRole("button", { name })));
const sent = () => calls.filter((c) => c.body !== undefined).map((c) => [c.path, c.body]);
/** Whether the page shows `text`, and not in a More. */
function expectOutside(text: string | RegExp) {
  const found = within(access()).getAllByText(text);
  for (const element of found) expect(element.closest("details"), String(text)).toBeNull();
}

describe("the rows of Access", () => {
  it.each([false, true])("stand in their order, each with a closed More only where it has something to say, in no box and no table (over Tailscale: %s)", async (remote) => {
    await open({ remote });
    expect(actionRows().map((r) => nameOf(r).replace(/\s+(This device|Signed|tabletkey|phonekey).*/, ""))).toEqual(["This browser", "Safari", "Phone", "Every browser", "Passkey of Klyro's Mac", "Status", "Set up", "Add a device", "Tablet", "Phone"]);
    for (const r of actionRows()) {
      expect(more(r)?.open ?? false, nameOf(r)).toBe(false);
      if (more(r) !== null) expect(moreText(r), nameOf(r)).not.toBe("");
    }
    const about = [...access().querySelectorAll(".setting-row:not([data-setting]) summary")].map((s) => s.textContent);
    const everywhere = ["Every browser", "Passkey of Klyro's Mac", "Status"];
    expect(about).toEqual([...everywhere, ...(remote ? [] : ["Set up"]), "Add a device", "Tablet (tabletkey123)", "Phone (phonekey1234)"].map((name) => `More about ${name}`));
    expect(document.querySelector(".settings-body :is(.card, .k-card, table)")).toBeNull();
  });

  it("hold what they say and do on the localhost page", async () => {
    await open();
    expect(texts(row("This browser"))).toEqual(["This browser is signed in with your passkey. Sign out ends its session; your passkey stays registered."]);
    expect(buttons(row("This browser"))).toEqual(["Sign out"]);
    expect(more(row("This browser"))).toBeNull();

    const devices = part("Signed-in devices");
    expect(nameOf(row("Safari"))).toBe("Safari This device Signed in");
    expect(nameOf(row("Phone", devices))).toMatch(/^Phone\s+Signed out$/);
    expect(texts(row("Phone", devices))).toEqual([expect.stringMatching(/^The page over Tailscale · added .* ago · last seen .* ago · classical, ES256$/)]);
    expect(buttons(row("Phone", devices))).toEqual(["Revoke"]);
    expect(texts(row("Every browser"))).toEqual(["Signs out every browser at once, this one too."]);
    expect(buttons(row("Every browser"))).toEqual(["Sign out everywhere"]);
    expect(moreText(row("Every browser"))).toBe("No command revokes a device or signs out everywhere. In a terminal, klyro identity reset removes every device and session.");
    expectOutside(/^Each browser that signed in with a passkey and a one-time code\./);

    const passkey = row("Passkey of Klyro's Mac");
    expect(texts(passkey)).toEqual([`A passkey is registered, since ${SINCE}. It signs risky answers and the changes on this page that weaken a safety check.`, "Its key: classical, ES256."]);
    expect(buttons(passkey)).toEqual(["Replace"]);
    expect(moreText(passkey)).toMatch(/^A classical key works as before\..*This page then shows what it is\..*Lost the passkey\? Remove it in a terminal with klyro passkey remove/);

    expect(texts(row("Status"))).toEqual(["On for owner@example.com", "The route is in place."]);
    expect(row("Status").querySelector(".setting-error")).toBeNull();
    expect(buttons(row("Status"))).toEqual(["Turn off"]);
    expect(moreText(row("Status"))).toBe("A press runs klyro remote off");
    const facts = [...part("Remote access").querySelectorAll(".k-fact")].map((f) => [f.querySelector("dt")?.textContent, f.querySelector("a")?.getAttribute("href")]);
    expect(facts).toEqual([["This page", REMOTE.localUrl], ["Over Tailscale", REMOTE.remoteUrl]]);

    expect(texts(row("Set up"))).toEqual([]);
    expect(buttons(row("Set up"))).toEqual(["Set up again"]);
    expect(within(row("Set up")).getByLabelText("HTTPS port").getAttribute("placeholder")).toBe("443 or 8443");

    expect(texts(row("Add a device"))).toEqual(["A device registers its own passkey on the Tailscale page with a one-time code from here. The code works once, for ten minutes, and needs your passkey."]);
    expect(buttons(row("Add a device"))).toEqual(["Generate a code"]);
    expect(moreText(row("Add a device"))).toMatch(/^A press runs klyro remote enrollA classical key works as before\..*Removing has a cost/);
    expect(within(part("Remote access")).getByRole("heading", { level: 3, name: "Device passkeys" })).toBeTruthy();

    const keys = screen.getByRole("list", { name: "Registered devices" });
    expect(nameOf(row("Phone", keys))).toBe("Phone phonekey1234");
    expect(texts(row("Phone", keys))).toEqual(["Its key: classical, ES256", "https://mac.example.ts.net", expect.stringMatching(/^registered .* ago$/)]);
    expect(moreText(row("Phone", keys))).toBe("A press runs klyro remote keys remove phonekey1234");
  });

  it("leave Tailscale what closes a way in, and say of the rest that it changes on the Mac", async () => {
    await open({ remote: true });
    for (const name of ["Passkey of Klyro's Mac", "Set up", "Add a device"]) {
      expect(row(name).querySelectorAll("button, input"), name).toHaveLength(0);
      expect(texts(row(name)).at(-1), name).toBe(ON_MAC);
    }
    expect(texts(row("Passkey of Klyro's Mac"))[0]).toBe(`Klyro's Mac has a passkey, since ${SINCE}.`);
    expect(texts(row("Add a device"))[0]).toContain("a one-time code from Access on Klyro's Mac");
    expect(moreText(row("Add a device"))).toMatch(/^A classical key works as before\./);
    expect(actionRows().flatMap(buttons)).toEqual(["Sign out", "Revoke", "Revoke", "Sign out everywhere", "Turn off", "Remove", "Remove"]);
  });

  it("have no More over Tailscale where only a classical key or a command would fill it", async () => {
    await open({ remote: true, view: { ...REMOTE, keys: [KEYS[0]!], passkey: { registered: true, keyKind: ML_DSA } } });
    for (const name of ["Passkey of Klyro's Mac", "Set up", "Add a device"]) expect(more(row(name)), name).toBeNull();
  });

  it("show a label, a login, an id and an address with markup as text", async () => {
    routes["GET /api/admin/devices"] = { devices: [device("id-x", MARKUP)] };
    await open({ view: { ...REMOTE, login: MARKUP, keys: [key(MARKUP, MARKUP, ES256, MARKUP)] } });
    expect(texts(row("Status"))[0]).toBe(`On for ${MARKUP}`);
    expect(nameOf(actionRows(part("Remote access")).at(-1)!)).toBe(`${MARKUP} ${MARKUP.slice(0, 12)}`);
    expect(nameOf(actionRows(part("Signed-in devices"))[0]!)).toContain(MARKUP);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("what stays outside More", () => {
  it.each([false, true])("is a route that is not in place, as an error (over Tailscale: %s)", async (remote) => {
    await open({ remote, view: { ...REMOTE, route: { ok: false, detail: "tailscale serve has no route" } } });
    const line = within(row("Status")).getByText("tailscale serve has no route");
    expect(line.classList.contains("setting-error")).toBe(true);
    expect(line.closest("details")).toBeNull();
    expect(describedBy(within(row("Status")).getByRole("button", { name: "Turn off" }))).toContain("tailscale serve has no route");
  });

  it("is what remote access does while it is off, with nothing to turn off and no devices", async () => {
    await open({ view: TURNED_OFF });
    expect(texts(row("Status"))).toEqual(["Off", expect.stringMatching(/^Your phone and other devices on your tailnet reach Klyro/)]);
    expect(buttons(row("Status"))).toEqual([]);
    expect(more(row("Status"))).toBeNull();
    expect(buttons(row("Set up"))).toEqual(["Set up"]);
    expect(screen.queryByRole("heading", { name: "Device passkeys" })).toBeNull();
  });

  it("is that a part still loads", async () => {
    for (const path of ["remote", "devices"]) routes[`GET /api/admin/${path}`] = () => new Promise(() => {});
    at("/settings?section=access");
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: "Signed-in devices" });
    await flush();
    for (const name of ["Passkey", "Remote access", "Signed-in devices"]) expect(within(part(name)).getByText("Loading…").closest("details"), name).toBeNull();
  });

  it("is that there is no device, or that the devices could not be read", async () => {
    routes["GET /api/admin/devices"] = { devices: [] };
    await open({ view: { ...REMOTE, keys: [] } });
    expectOutside("No device is signed in.");
    expectOutside("No remote passkeys.");
    cleanup();
    routes["GET /api/admin/devices"] = fail(500, "a file does not parse");
    await open();
    expectOutside("The devices could not be read");
    expect(screen.getByRole("button", { name: "Try again" }).closest("details")).toBeNull();
  });

  it.each([
    ["Nothing changed", 409],
    ["This may not have been done", 500],
  ])("is what came of a press: %s", async (title, status) => {
    routes["POST /api/admin/devices"] = fail(status, "no");
    await open();
    await press("Revoke Phone");
    await press("Revoke", screen.getByRole("dialog"));
    await flush();
    expectOutside(title);
  });

  it("is the result with its lines, and a device's revoke that was done", async () => {
    routes["POST /api/admin/action"] = { command: "klyro remote off", lines: ["Removed the route.", "Left another."], remote: TURNED_OFF };
    routes["POST /api/admin/devices"] = { devices: [DEVICES[0]] };
    await open();
    await press("Turn off");
    expectOutside("Ran: klyro remote off");
    expectOutside(/Removed the route\.\s+Left another\./);
    await press("Revoke Phone");
    await press("Revoke", screen.getByRole("dialog"));
    await flush();
    expectOutside("Revoked Phone.");
  });

  it.each([
    ["Replace", "/api/passkey/register", { registered: true }, "Replaced the passkey."],
    ["Replace", "/api/passkey/register", fail(409, "no"), "Not replaced: no"],
    ["Turn off", "/api/admin/action", fail(409, "no"), "Not done: no"],
    ["Generate a code", "/api/admin/remote/enroll", fail(409, "no"), "No code: no"],
  ])("is the result of %s from %s: %#", async (button, path, answer, result) => {
    routes["POST /api/admin/passkey/replace"] = { options: { challenge: "def" } };
    routes[`POST ${path}`] = answer;
    await open();
    await press(button);
    await flush();
    expectOutside(result);
  });

  it.each([
    [{ registered: true }, "Passkey registered."],
    [fail(409, "no"), "The passkey was not registered: no"],
  ])("is the result of Register a passkey: %#", async (answer, result) => {
    routes["POST /api/passkey/options"] = { challenge: "def" };
    routes["POST /api/passkey/register"] = answer;
    await open({ view: NO_PASSKEY, identity: OFF });
    await press("Register a passkey");
    await flush();
    expectOutside(result);
  });

  it("is a new code, under the row Add a device", async () => {
    routes["POST /api/admin/remote/enroll"] = { command: "klyro remote enroll", code: "ABCDE-FGHJK", expires: since, url: "https://mac.example.ts.net/inbox", remote: REMOTE };
    await open();
    await press("Generate a code");
    await flush();
    expectOutside("ABCDE-FGHJK");
    expect(row("Add a device").nextElementSibling?.textContent).toMatch(/^Code ABCDE-FGHJK: open .* It is shown only now\.$/);
  });
});

describe("with no passkey on the Mac", () => {
  it("Set up and Generate a code are off, and their description says why", async () => {
    await open({ view: NO_PASSKEY, identity: OFF });
    for (const name of ["Set up again", "Generate a code"]) {
      const button = screen.getByRole<HTMLButtonElement>("button", { name });
      expect(button.disabled, name).toBe(true);
      expect(describedBy(button), name).toContain(PASSKEY_FIRST);
    }
    expect(texts(row("Set up"))).toEqual([PASSKEY_FIRST]);
    const passkey = row("Passkey of Klyro's Mac");
    expect(texts(passkey)).toEqual(["No passkey yet. Answers to risky decisions, and changes that weaken a safety check, need one."]);
    expect(buttons(passkey)).toEqual(["Register a passkey"]);
    expect(more(passkey)).toBeNull();
  });

  it("the notice is the only text of the Passkey row while sign-in is on, with no action", async () => {
    await open({ view: NO_PASSKEY });
    const passkey = row("Passkey of Klyro's Mac");
    expect(texts(passkey)).toEqual([]);
    expect(passkey.querySelector(".notice")?.textContent).toContain("klyro identity code");
    expect(buttons(passkey)).toEqual([]);
    expect(more(passkey)).toBeNull();
  });
});

describe("a press", () => {
  const phoneKey = KEYS[1]!;
  it.each([false, true])("on the second device's Remove names it, signs and posts its id, and a no sends nothing (over Tailscale: %s)", async (remote) => {
    routes["POST /api/admin/action"] = { command: "x", lines: [], remote: REMOTE };
    await open({ remote });
    const button = within(part("Remote access")).getByRole("button", { name: "Remove Phone (phonekey1234)" });
    expect(describedBy(button)).toEqual(["Its key: classical, ES256", phoneKey.origin, expect.stringMatching(/^registered/)]);
    expect(describedBy(within(part("Remote access")).getByRole("button", { name: "Remove Tablet (tabletkey123)" }))).toEqual(["Its key: quantum-safe, ML-DSA-44", "https://old.example.ts.net", expect.stringMatching(/^registered/)]);
    confirm.mockReturnValueOnce(false);
    await press("Remove Phone (phonekey1234)");
    expect(confirm.mock.lastCall?.[0]).toMatch(/^Remove Phone\?/);
    expect(sent()).toEqual([]);
    await press("Remove Phone (phonekey1234)");
    await flush();
    const action = { id: "remote-key-remove", key: phoneKey.id };
    expect(sent()).toEqual([
      [remote ? "/api/sign/challenge" : "/api/admin/sign", { action: { kind: "admin", action } }],
      ["/api/admin/action", { action, assertion: { id: "fake-assertion" } }],
    ]);
  });

  it("on Remove tells two device passkeys with one label apart by their ids", async () => {
    const keys = [key("firstkey123456789", "iPhone", ML_DSA), key("secondkey12345678", "iPhone", ML_DSA)];
    routes["POST /api/admin/action"] = { command: "x", lines: [], remote: REMOTE };
    await open({ view: { ...REMOTE, keys } });
    const names = within(part("Remote access")).getAllByRole("button", { name: /^Remove / }).map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual(["Remove iPhone (firstkey1234)", "Remove iPhone (secondkey123)"]);
    const mores = [...part("Remote access").querySelectorAll("summary")].map((s) => s.textContent).filter((name) => name.includes("iPhone"));
    expect(mores).toEqual(["More about iPhone (firstkey1234)", "More about iPhone (secondkey123)"]);
    await press("Remove iPhone (secondkey123)");
    await flush();
    expect(sent().at(-1)).toEqual(["/api/admin/action", { action: { id: "remote-key-remove", key: keys[1]!.id }, assertion: { id: "fake-assertion" } }]);
  });

  it.each([false, true])("on the second device's Revoke names it, signs and posts its id, and a no sends nothing (over Tailscale: %s)", async (remote) => {
    routes["POST /api/admin/devices"] = { devices: [DEVICES[0]] };
    await open({ remote });
    expect(describedBy(screen.getByRole("button", { name: "Revoke Phone" }))).toEqual([expect.stringMatching(/^The page over Tailscale .*classical, ES256$/)]);
    expect(describedBy(screen.getByRole("button", { name: "Revoke Safari" }))).toEqual([expect.stringMatching(/^The page on Klyro's Mac .*quantum-safe, ML-DSA-44$/)]);
    await press("Revoke Phone");
    expect(screen.getByRole("dialog", { name: "Revoke Phone?" })).toBeTruthy();
    await press("Cancel", screen.getByRole("dialog"));
    expect(sent()).toEqual([]);
    await press("Revoke Phone");
    await press("Revoke", screen.getByRole("dialog"));
    await flush();
    const action = { id: "device-revoke", device: "id-phone" };
    expect(sent()).toEqual([
      [remote ? "/api/sign/challenge" : "/api/admin/sign", { action: { kind: "admin", action } }],
      ["/api/admin/devices", { action, assertion: { id: "fake-assertion" } }],
    ]);
  });

  it.each([false, true])("on a client's Revoke names it, signs and posts its id, and a no sends nothing (over Tailscale: %s)", async (remote) => {
    const editor = { id: "aaaaaaaa-1111-4222-8333-444455556666", name: "Editor", kind: "mcp", page: "localhost", redirectUris: ["http://127.0.0.1:4567/callback"], scopes: ["read"], approvedAt: since } as const satisfies ClientRow;
    routes["GET /api/admin/devices"] = { devices: DEVICES, clients: [editor] };
    routes["POST /api/admin/devices"] = { devices: DEVICES, clients: [] };
    await open({ remote });
    const own = row("Editor", part("Approved clients"));
    expect(more(own)?.open).toBe(false);
    expect(more(own)?.querySelector("summary")?.textContent).toBe("More about Editor");
    expect(describedBy(within(own).getByRole("button", { name: "Revoke Editor" }))).toEqual([expect.stringMatching(/^The page on Klyro's Mac · read · approved .* · never seen$/)]);
    await press("Revoke Editor");
    await press("Cancel", screen.getByRole("dialog", { name: "Revoke Editor?" }));
    expect(sent()).toEqual([]);
    await press("Revoke Editor");
    await press("Revoke", screen.getByRole("dialog"));
    await flush();
    const action = { id: "client-revoke", client: editor.id };
    expect(sent()).toEqual([
      [remote ? "/api/sign/challenge" : "/api/admin/sign", { action: { kind: "admin", action } }],
      ["/api/admin/devices", { action, assertion: { id: "fake-assertion" } }],
    ]);
    expect(part("Approved clients").textContent).toContain("No client is approved.");
  });

  it("on Set up posts the typed port, which its command follows", async () => {
    routes["POST /api/admin/action"] = { command: "x", lines: [], remote: REMOTE };
    await open({ view: TURNED_OFF });
    expect(moreText(row("Set up"))).toBe("A press runs klyro remote setup");
    fireEvent.change(within(row("Set up")).getByLabelText("HTTPS port"), { target: { value: "10443" } });
    expect(moreText(row("Set up"))).toBe("A press runs klyro remote setup --https-port 10443");
    await press("Set up", row("Set up"));
    await flush();
    const action = { id: "remote-setup", httpsPort: 10443 };
    expect(sent()).toEqual([
      ["/api/admin/sign", { action: { kind: "admin", action } }],
      ["/api/admin/action", { action, assertion: { id: "fake-assertion" } }],
    ]);
  });
});

describe("More over Tailscale with remote.full off", () => {
  it("has the row This browser with Sign out", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: true, remote: true, full: false };
    at("/more");
    render(<App remote />);
    const button = await screen.findByRole("button", { name: "Sign out" });
    const own = button.closest<HTMLElement>(".setting-row")!;
    expect(nameOf(own)).toBe("This browser");
    expect(more(own)).toBeNull();
    expect(describedBy(button)).toEqual([expect.stringMatching(/^This browser is signed in with your passkey\./)]);
  });
});
