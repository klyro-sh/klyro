// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
// The rows of Access, and of the Runner and Providers groups in General.
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ConfigView, configCommand, type RemoteView } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { removePasskey, stubPasskey } from "../../test-passkey";
import { chosen, fill, optionsOf } from "../../test-select";
import { SHOWN_ONLY } from "./areas";
import { settingLabel } from "./SettingRow";
import { CHANGED, expectRow } from "./test-row";
import { flipKey, saveKey, saveOf } from "./test-bar";
import { configView, SETTINGS_VIEW } from "./test-defaults";

configure({ asyncUtilTimeout: 10_000 });

const FULL = "remote.full";
const PORT = "remote.port";
const HTTPS = "remote.httpsPort";
const SIGN_IN = "identity.signIn";
const TRACKER = "providers.tracker";
const RUNNER = "runner.intervalMinutes";
const ACCESS = ["remote.enabled", "remote.login", FULL, PORT, HTTPS, "inbox.port", SIGN_IN];
const LINEAR = "providers.linear";
const REPO_HOSTS = "providers.repoCodeHosts";
const GENERAL = [RUNNER, TRACKER, LINEAR, "providers.codeHost", REPO_HOSTS, "push.decisions", "push.merges", "push.questions", "push.failedChecks", "push.quietHours"];
const KEYS = [...ACCESS, ...GENERAL];

const remoteView = (more: Partial<RemoteView> = {}, registered = true): RemoteView => ({
  enabled: false,
  login: null,
  localUrl: "http://localhost:6767/inbox",
  httpsPort: 8443,
  keys: [],
  passkey: { registered },
  full: false,
  ...more,
});
const signInOff = { signIn: false, passkey: true, signedIn: false, recovery: "" };

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let agree = true;
let confirm: ReturnType<typeof vi.fn>;

function asJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value));
  } catch {
    return JSON.stringify(value);
  }
}

beforeEach(() => {
  calls = [];
  agree = true;
  confirm = vi.fn(() => agree);
  stubFetch(
    () => routes,
    () => calls,
  );
  vi.stubGlobal("confirm", confirm);
  stubPasskey();
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const findRow = (key: string) => document.querySelector<HTMLElement>(`[data-setting="${key}"]`);
function rowOf(key: string): HTMLElement {
  const row = findRow(key);
  if (row === null) throw new Error(`no row for ${key}`);
  return row;
}
const controls = (key: string) => findRow(key)?.querySelectorAll("input, .k-select, textarea, button, [role=switch]").length ?? 0;
const value = (key: string) => rowOf(key).querySelector(".setting-value")?.textContent;
const resultOf = (key: string) => rowOf(key).querySelector<HTMLElement>('p.status')?.textContent;
const sent = () => calls.filter((c) => c.body !== undefined).map(({ path, body }) => [path, body]);
const reads = (path: string) => calls.filter((c) => c.path === path && c.body === undefined).length;
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const field = (key: string) => within(rowOf(key)).getByLabelText(settingLabel(key)) as HTMLInputElement;
const button = (within_: HTMLElement, name: string) => within(within_).getByRole("button", { name, hidden: true });
const type = (key: string, text: string) => fill(field(key), text);
async function change(key: string, text: string) {
  type(key, text);
  await saveKey(key);
}
const question = (key: string) => SETTINGS_HELP[key]?.confirm?.text;
const part = (name: string) => screen.getByRole("heading", { level: 2, name, hidden: true }).closest("section") as HTMLElement;
const section = () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
const signedAndPosted = (key: string, text: string) => [
  ["/api/admin/sign", { action: { kind: "config", key, value: text } }],
  ["/api/admin/config", { key, value: text, assertion: { id: "fake-assertion" } }],
];

interface Setup {
  readonly path?: string;
  readonly values?: Readonly<Record<string, string>>;
  readonly passkey?: boolean;
  readonly remote?: Partial<RemoteView>;
  readonly view?: ConfigView;
}

/** Opens the page on a server that stores each value it is sent and answers the whole config. */
async function open({ path = "/settings?section=access", values = {}, passkey = true, remote = {}, view }: Setup = {}) {
  const saved: Record<string, string> = { ...values };
  routes = {
    "GET /api/identity": signInOff,
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/admin/remote": remoteView(remote, passkey),
    "GET /api/admin/config": view ?? configView(values, passkey),
    "POST /api/admin/sign": { challenge: "abc" },
    "POST /api/admin/config": ({ key, value: text }: { key: string; value: string }) => {
      saved[key] = asJson(text);
      return { command: configCommand(key, text), config: configView(saved, passkey) };
    },
  };
  at(path);
  render(<App />);
  await waitFor(() => expect(findRow(RUNNER)).not.toBeNull());
  await screen.findByText("http://localhost:6767/inbox");
}

describe("the rows", () => {
  it("are below the other parts of Access and the other rows of General, each with its help, default and Link", async () => {
    await open();
    expect(section()).toBe("Access");
    const rows = (name: string) => [...part(name).querySelectorAll<HTMLElement>("[data-setting]")].map((r) => r.dataset.setting);
    expect(rows("Access settings")).toEqual(ACCESS);
    expect(part("Access settings").nextElementSibling).toBeNull();
    expect([...part("Access settings").querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["Remote access", "This Mac"]);
    expect(rows("General")).toEqual(["maxWorkingSessions", "timeZone", "awayHours", ...GENERAL]);
    expect([...part("General").querySelectorAll(":scope > .setting-list > .setting-block-head > h3")].map((h) => h.textContent)).toEqual(["Basics", "Runner", "Providers", "Push notifications"]);
    for (const key of KEYS) {
      expect(document.querySelectorAll(`[data-setting="${key}"]`), key).toHaveLength(1);
      expect(document.getElementById(`config-${key}`), key).toBeNull();
      expectRow(rowOf(key), key);
      expect(within(rowOf(key)).getByRole("link", { name: `Link to ${settingLabel(key)}`, hidden: true }).getAttribute("href")).toBe(`/settings?setting=${key}`);
    }
  });

  it("open from an address and change nothing", async () => {
    await open({ path: `/settings?setting=${PORT}` });
    expect(section()).toBe("Access");
    await waitFor(() => expect(document.activeElement).toBe(field(PORT)));
    expect(sent()).toEqual([]);
  });

  it("are found by search, with their section beside them", async () => {
    await open({ path: "/settings" });
    fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value: "tracker" } });
    const link = within(screen.getByRole("region", { name: "Search results" })).getByRole("link", { name: "Tracker" });
    expect(within(link.closest("li") as HTMLElement).getByText("General")).toBeTruthy();
  });

  it("show no control before the config is read or when the read fails, and leave the rest of General usable", async () => {
    for (const answer of [() => new Promise(() => {}), fail(500, "config.json is broken")]) {
      calls = [];
      routes = { "GET /api/identity": signInOff, "GET /api/settings": SETTINGS_VIEW, "GET /api/admin/remote": remoteView(), "GET /api/admin/config": answer, "POST /api/settings": { command: "x", settings: SETTINGS_VIEW } };
      at("/settings");
      render(<App />);
      await screen.findByLabelText("Most workers at once");
      await act(async () => {});
      expect(KEYS.filter((key) => controls(key) > 0)).toEqual([]);
      await change("maxWorkingSessions", "5");
      expect(sent()).toEqual([["/api/settings", { kind: "config", key: "maxWorkingSessions", value: "5" }]]);
      expect(reads("/api/admin/config")).toBe(1);
      cleanup();
    }
  });

  it("show markup in a value as text", async () => {
    const xss = "<img src=x>";
    await open({ values: { "remote.enabled": "true", "remote.login": JSON.stringify(xss), [REPO_HOSTS]: JSON.stringify({ [xss]: "github" }) } });
    expect(value("remote.login")).toBe(xss);
    expect(value(REPO_HOSTS)).toBe(JSON.stringify({ [xss]: "github" }));
    expect(document.querySelector('img[src="x"]')).toBeNull();
    cleanup();
    await open({ values: { [REPO_HOSTS]: JSON.stringify({ "o/r": xss }) } });
    const host = within(rowOf(REPO_HOSTS)).getByLabelText("Code host of o/r");
    expect(optionsOf(host).find((o) => o.value === chosen(host))?.label).toBe(xss);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("the rows that are only shown", () => {
  it("have no control, and say how the value is changed", async () => {
    await open();
    expect([...SHOWN_ONLY.keys()]).not.toContain(REPO_HOSTS);
    for (const key of SHOWN_ONLY.keys()) expect(controls(key), key).toBe(0);
    expect(value("remote.enabled")).toBe("Off");
    expect(value("remote.login")).toBe("Not set");
    expect(value("providers.codeHost")).toBe("github");
    for (const key of ["remote.enabled", "remote.login"]) for (const name of ["Set up", "Turn off"]) expect(rowOf(key).textContent, key).toContain(name);
    expect(within(rowOf("providers.codeHost")).queryByText(CHANGED)).toBeNull();
  });

  it("give the code host a choice once the server sends a second one", async () => {
    const view = configView();
    await open({ view: { ...view, fields: view.fields.map((f) => (f.key === "providers.codeHost" ? { ...f, choices: ["github", "other"] } : f)) } });
    expect(optionsOf(field("providers.codeHost")).map((o) => o.value)).toEqual(["github", "other"]);
  });

  it("keep the control of a saved code host that is not the one choice, so that it can be reset, and name it in the notice", async () => {
    await open({ values: { "providers.codeHost": '"other"' }, passkey: false });
    expect(button(rowOf("providers.codeHost"), `Reset ${settingLabel("providers.codeHost")} to default`)).toBeTruthy();
    expect(part("General").querySelector("p.notice")?.textContent).toContain(settingLabel("providers.codeHost"));
  });

  it("are not every setting with one choice", async () => {
    const view = configView();
    await open({ path: "/settings", view: { ...view, fields: view.fields.map((f) => (f.key === TRACKER ? { ...f, choices: ["github"] } : f)) } });
    expect(controls(TRACKER)).toBeGreaterThan(0);
  });

  it("say that set up is not finished while remote access is on with no login", async () => {
    await open({ values: { "remote.enabled": "true" } });
    expect(rowOf("remote.enabled").textContent).toContain("Set up is not finished");
    cleanup();
    await open({ values: { "remote.enabled": "true", "remote.login": '"o@example.com"' } });
    expect(rowOf("remote.enabled").textContent).not.toContain("Set up is not finished");
  });

  const ON = { "remote.enabled": "true", "remote.login": '"o@example.com"' };
  it.each([
    ["Set up", { id: "remote-setup" }, {}, { enabled: true, login: "o@example.com" }, ON, ["On", "o@example.com"]],
    ["Turn off", { id: "remote-off" }, ON, {}, { ...ON, "remote.enabled": "false" }, ["Off", "o@example.com"]],
  ] as const)("show the new values after %s, with no event and no poll", async (name, action, before, after, values, shown) => {
    await open({ values: before, remote: name === "Turn off" ? { enabled: true, login: "o@example.com" } : {} });
    routes["POST /api/admin/action"] = () => {
      routes["GET /api/admin/config"] = configView(values);
      return { command: "klyro remote", lines: [], remote: remoteView(after) };
    };
    await click(button(part("Remote access"), name));
    expect(sent()).toEqual([
      ["/api/admin/sign", { action: { kind: "admin", action } }],
      ["/api/admin/action", { action, assertion: { id: "fake-assertion" } }],
    ]);
    await waitFor(() => expect([value("remote.enabled"), value("remote.login")]).toEqual(shown));
  });

  it("show what Turn off wrote before it failed", async () => {
    await open({ values: ON, remote: { enabled: true, login: "o@example.com" } });
    routes["POST /api/admin/action"] = () => {
      routes["GET /api/admin/config"] = configView({ ...ON, "remote.enabled": "false" });
      routes["GET /api/admin/remote"] = remoteView({ login: "o@example.com" });
      throw new TypeError("tailscale serve refused");
    };
    await click(button(part("Remote access"), "Turn off"));
    expect(screen.getByText("Not done: tailscale serve refused")).toBeTruthy();
    await waitFor(() => expect(value("remote.enabled")).toBe("Off"));
    expect(button(part("Remote access"), "Set up")).toBeTruthy();
  });
});

describe("the kind of each passkey", () => {
  const ES256 = { keyKind: { algorithm: "ES256", quantumSafe: false } };
  const ML_DSA = { keyKind: { algorithm: "ML-DSA-44", quantumSafe: true } };
  const keyRow = (id: string, kind: object) => ({ id, label: id, origin: "https://mac.example.ts.net", registeredAt: "2026-12-14T10:00:00Z", ...kind });
  const show = (mac: object, ...keys: object[]) =>
    open({ remote: { enabled: true, login: "o@example.com", passkey: { registered: true, ...mac }, keys: keys.map((kind, i) => keyRow(`device${i}`, kind)) } });
  const text = (name: string) => part(name).textContent ?? "";
  const times = (name: string, words: string) => text(name).split(words).length - 1;
  const COST = ["stop counting as signed", "become ordinary facts"];
  const EXPLAINED = "A classical key works as before";

  it("is said in words in both parts, and a classical one is explained once in each, as no alert", async () => {
    await show(ES256, ES256, ES256, {});
    expect(text("Passkey")).toContain("classical, ES256");
    expect(within(part("Remote access")).getAllByText("Its key: classical, ES256")).toHaveLength(2);
    expect(within(part("Remote access")).getAllByText("Its key: algorithm not known")).toHaveLength(1);
    for (const name of ["Passkey", "Remote access"]) {
      expect(times(name, EXPLAINED), name).toBe(1);
      for (const words of ["Most devices cannot make another kind yet", "nothing needs to be done now", "the new key may be classical again", ...COST]) expect(text(name), name).toContain(words);
      expect(within(part(name)).queryByRole("alert", { hidden: true }), name).toBeNull();
    }
    expect(text("Passkey")).toContain("use Replace");
    for (const words of ["Klyro's Mac at hand", "First remove the passkey", "register the device again with a new code", "signed out at once", "only with a new code", "MCP clients it approved lose their access", "does not replace its passkey"]) {
      expect(text("Remote access")).toContain(words);
    }
  });

  it.each([
    ["quantum-safe", ML_DSA, "quantum-safe, ML-DSA-44"],
    ["not known", {}, "algorithm not known"],
  ])("has no explanation where every key is %s", async (_, kind, words) => {
    await show(kind, kind, kind);
    expect(text("Passkey")).toContain(words);
    expect(times("Remote access", words)).toBe(2);
    expect(document.body.textContent).not.toContain(EXPLAINED);
    expect(text("Passkey") + text("Remote access")).not.toContain("classical");
  });

  it.each([
    ["Passkey", "Replace", ["may be classical again", ...COST]],
    ["Remote access", "Remove device0 (device0)", ["The device is signed out", "MCP clients its passkey approved lose their access", ...COST]],
  ] as const)("is part of what the part %s asks before %s, and a no sends nothing", async (name, action, words) => {
    await show(ES256, ES256);
    agree = false;
    await click(button(part(name), action));
    expect(confirm).toHaveBeenCalledOnce();
    for (const word of words) expect(confirm.mock.calls[0]?.[0]).toContain(word);
    expect(sent()).toEqual([]);
  });
});

describe("the full portal", () => {
  it("asks once before it is turned on, sends nothing when declined, and is the page's only control for it", async () => {
    await open({ remote: { enabled: true, login: "o@example.com" } });
    expect(part("Remote access").textContent).not.toContain("Full portal");
    agree = false;
    await flipKey(FULL);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(FULL));
    expect(sent()).toEqual([]);
    expect(saveOf(FULL)).not.toBeNull();
  });

  it("signs exactly the change it posts, also while remote access is off, and reads Remote access again", async () => {
    await open();
    const before = reads("/api/admin/remote");
    await flipKey(FULL);
    expect(sent()).toEqual(signedAndPosted(FULL, "true"));
    expect(resultOf(FULL)).toBe(`Ran: ${configCommand(FULL, "true")}`);
    expect(field(FULL).checked).toBe(true);
    expect(reads("/api/admin/remote")).toBe(before + 1);
  });

  it("is posted without an assertion while no passkey is registered", async () => {
    await open({ passkey: false });
    await flipKey(FULL);
    expect(sent()).toEqual([["/api/admin/config", { key: FULL, value: "true" }]]);
  });

  it("is turned off with no question, and shows a refusal on the row", async () => {
    await open({ values: { [FULL]: "true" } });
    routes["POST /api/admin/config"] = fail(403, "the server says no");
    await flipKey(FULL);
    expect(confirm).not.toHaveBeenCalled();
    expect(sent()).toEqual(signedAndPosted(FULL, "false"));
    expect(resultOf(FULL)).toBe("Not changed: the server says no");
    expect(field(FULL).checked).toBe(false);
    expect(saveOf(FULL)).not.toBeNull();
  });

  it("is named in the question before Set up only while it is on", async () => {
    agree = false;
    await open();
    await click(button(part("Remote access"), "Set up"));
    expect(confirm).toHaveBeenLastCalledWith("Turn remote access on? Devices signed in to your Tailscale login can then read Klyro and answer decisions.");
    cleanup();
    await open({ values: { [FULL]: "true" }, remote: { full: true } });
    await click(button(part("Remote access"), "Set up"));
    expect(confirm.mock.lastCall?.[0]).toMatch(/whole portal opens/);
    expect(sent()).toEqual([]);
  });
});

describe("the ports", () => {
  it.each([PORT, HTTPS])("sign and post a confirmed change of %s once, and read Remote access again", async (key) => {
    await open();
    const before = reads("/api/admin/remote");
    await change(key, "7443");
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(sent()).toEqual(signedAndPosted(key, "7443"));
    expect(resultOf(key)).toBe(`Ran: ${configCommand(key, "7443")}`);
    expect(reads("/api/admin/remote")).toBe(before + 1);
  });

  it("send nothing when the question is declined", async () => {
    agree = false;
    await open();
    await change(PORT, "7443");
    expect(sent()).toEqual([]);
    expect(field(PORT).value).toBe("7443");
  });

  it("say that a passkey is needed while none is registered", async () => {
    await open({ passkey: false });
    await change(PORT, "7443");
    expect(resultOf(PORT)).toMatch(/^Not changed: remote\.port needs your passkey/);
    expect(sent()).toEqual([]);
  });

  it("change the web app's with no question, and leave Remote access alone", async () => {
    await open({ passkey: false });
    const before = reads("/api/admin/remote");
    await change("inbox.port", "6800");
    expect(confirm).not.toHaveBeenCalled();
    expect(sent()).toEqual([["/api/admin/config", { key: "inbox.port", value: "6800" }]]);
    expect(resultOf("inbox.port")).toBe("Ran: klyro config set inbox.port 6800");
    expect(reads("/api/admin/remote")).toBe(before);
  });
});

describe("passkey sign-in", () => {
  it.each([
    ["on", "false", "true"],
    ["off", "true", "false"],
  ])("asks once before it is turned %s, sends nothing when declined, and signs what it posts", async (_, saved, to) => {
    await open({ values: { [SIGN_IN]: saved } });
    agree = false;
    await flipKey(SIGN_IN);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(SIGN_IN));
    expect(sent()).toEqual([]);
    agree = true;
    await saveKey(SIGN_IN);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(sent()).toEqual(signedAndPosted(SIGN_IN, to));
  });

  it("brings the sign-in screen with the way back once a request is refused after it was turned on", async () => {
    await open({ values: { [SIGN_IN]: "false" } });
    await flipKey(SIGN_IN);
    const recovery = "Run `klyro identity code`, or `klyro config set identity.signIn false`.";
    routes["GET /api/identity"] = { signIn: true, passkey: true, signedIn: false, recovery };
    for (const path of ["remote", "config"]) routes[`GET /api/admin/${path}`] = fail(401, "sign in first");
    // The page reads again as its tab shows.
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    expect(await screen.findByText("klyro identity code")).toBeTruthy();
    expect(screen.getByText("klyro config set identity.signIn false")).toBeTruthy();
    expect(findRow(SIGN_IN)).toBeNull();
  });

  it("needs a passkey to exist", async () => {
    await open({ passkey: false });
    await flipKey(SIGN_IN);
    expect(resultOf(SIGN_IN)).toMatch(/^Not changed: identity\.signIn needs your passkey/);
    expect(sent()).toEqual([]);
  });

  it("is marked as changed while off, and Reset asks before it turns it on", async () => {
    await open();
    expect(within(rowOf(SIGN_IN)).queryByText(CHANGED)).toBeNull();
    cleanup();
    await open({ values: { [SIGN_IN]: "false" } });
    expect(within(rowOf(SIGN_IN)).getByText(CHANGED)).toBeTruthy();
    await click(button(rowOf(SIGN_IN), `Reset ${settingLabel(SIGN_IN)} to default`));
    expect(confirm).not.toHaveBeenCalled();
    await saveKey(SIGN_IN);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(SIGN_IN));
    expect(sent()).toEqual(signedAndPosted(SIGN_IN, "true"));
  });
});

describe("the runner and the tracker", () => {
  it("posts the runner's interval once, and offers no Save out of its range", async () => {
    await open({ path: "/settings", passkey: false });
    for (const bad of ["4", "61"]) {
      type(RUNNER, bad);
      expect(within(rowOf(RUNNER)).getByText("Must be a whole number from 5 to 60.")).toBeTruthy();
      expect(saveOf(RUNNER)).toBeNull();
    }
    await change(RUNNER, "10");
    expect(sent()).toEqual([["/api/admin/config", { key: RUNNER, value: "10" }]]);
    expect(resultOf(RUNNER)).toBe("Ran: klyro config set runner.intervalMinutes 10");
  });

  it("offers both trackers with their texts, asks, and signs what it posts", async () => {
    await open({ path: "/settings" });
    expect(optionsOf(field(TRACKER)).map((o) => o.value)).toEqual(["github", "linear"]);
    for (const { value: id, text } of SETTINGS_HELP[TRACKER]?.options ?? []) {
      type(TRACKER, id);
      expect(rowOf(TRACKER).querySelector('[id$="-chosen"]')?.textContent).toBe(text);
    }
    agree = false;
    await saveKey(TRACKER);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(TRACKER));
    expect(sent()).toEqual([]);
    agree = true;
    await saveKey(TRACKER);
    expect(sent()).toEqual(signedAndPosted(TRACKER, "linear"));
  });

  it("shows the server's refusal of Linear on the row, and keeps the draft", async () => {
    await open({ path: "/settings" });
    const refusal = 'tracker "linear" needs providers.linear';
    routes["POST /api/admin/config"] = fail(400, refusal);
    await change(TRACKER, "linear");
    expect(resultOf(TRACKER)).toBe(`Not changed: ${refusal}`);
    expect(chosen(field(TRACKER))).toBe("linear");
    expect(saveOf(TRACKER)).not.toBeNull();
  });

  it("needs a passkey to exist for the tracker", async () => {
    await open({ path: "/settings", passkey: false });
    await change(TRACKER, "linear");
    expect(resultOf(TRACKER)).toMatch(/^Not changed: providers\.tracker needs your passkey/);
    expect(sent()).toEqual([]);
  });
});

describe("the providers", () => {
  const add = async (repo: string) => {
    fireEvent.change(within(rowOf(REPO_HOSTS)).getByLabelText(`Add to ${settingLabel(REPO_HOSTS)}`), { target: { value: repo } });
    await click(button(rowOf(REPO_HOSTS), "Add"));
  };

  it("name no terminal and no command before a change, More included", async () => {
    await open({ path: "/settings", values: { [REPO_HOSTS]: '{"o/r":"github"}' } });
    for (const key of GENERAL.filter((k) => k.startsWith("providers."))) {
      expect(rowOf(key).textContent, key).not.toContain("in a terminal");
      expect(rowOf(key).textContent, key).not.toContain("klyro config set");
    }
  });

  it("need a passkey to exist for the code host per repo, for Save and for Reset", async () => {
    await open({ path: "/settings", values: { [REPO_HOSTS]: '{"o/r":"github"}' }, passkey: false });
    const refused = /^Not changed: providers\.repoCodeHosts needs your passkey/;
    await add("o/new");
    await saveKey(REPO_HOSTS);
    expect(resultOf(REPO_HOSTS)).toMatch(refused);
    await click(button(rowOf(REPO_HOSTS), `Reset ${settingLabel(REPO_HOSTS)} to default`));
    await saveKey(REPO_HOSTS);
    expect(resultOf(REPO_HOSTS)).toMatch(refused);
    expect(sent()).toEqual([]);
  });

  it("have the code host per repo on the Tailscale page, where Save asks this device's passkey for exactly its value", async () => {
    routes = {
      "GET /api/decisions": { decisions: [], passkey: false, remote: true, full: true },
      "GET /api/settings": SETTINGS_VIEW,
      "GET /api/admin/remote": remoteView({ full: true }),
      "GET /api/admin/config": configView(),
      "POST /api/sign/challenge": fail(403, "this page has no passkey of yours; enroll one first"),
    };
    at("/settings");
    render(<App remote />);
    await waitFor(() => expect(controls(REPO_HOSTS)).toBeGreaterThan(0));
    await add("o/r");
    await saveKey(REPO_HOSTS);
    expect(sent()).toEqual([["/api/sign/challenge", { action: { kind: "settings", change: { kind: "config", key: REPO_HOSTS, value: '{"o/r":"github"}' } } }]]);
    expect(resultOf(REPO_HOSTS)).toBe("Not changed: this page has no passkey of yours; enroll one first");
  });
});

describe("the passkey notice", () => {
  const named = (name: string) => part(name).querySelector("p.notice")?.textContent?.split(": ")[1]?.split(". ")[0]?.split(", ");

  it("names only the rows with a control that need a passkey", async () => {
    await open({ passkey: false });
    expect(named("Access settings")).toEqual([PORT, HTTPS, SIGN_IN].map((key) => settingLabel(key)));
    expect(named("General")).toEqual([TRACKER, LINEAR, REPO_HOSTS].map((key) => settingLabel(key)));
    expect(part("General").querySelector("p.notice")?.closest(".setting-list")?.querySelector("h3")?.textContent).toBe("Providers");
  });

  it("is not there once a passkey is registered", async () => {
    await open();
    for (const name of ["Access settings", "General"]) expect(part(name).querySelector("p.notice")).toBeNull();
  });
});
