// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsView } from "../../../../src/web/shared";
import { type ConfigView, configCommand, type RemoteView } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { chosen, fill, optionsOf } from "../../test-select";
import { AREAS } from "./areas";
import { settingLabel } from "./SettingRow";
import { CHANGED, expectRow } from "./test-row";
import { barCommand, flipKey, saveKey, saveOf } from "./test-bar";
import { CHOICES, configView, SETTINGS_DEFAULTS } from "./test-defaults";

configure({ asyncUtilTimeout: 10_000 });

const KEYS: readonly string[] = AREAS.find((area) => area.id === "safety")?.keys ?? [];
const HOSTS = "sessions.network.allow";
const SANDBOX = "sessions.sandbox.enabled";
const NO_SANDBOX = "sessions.sandbox.whenUnavailable";
const SCANNERS = "qualityGate.requiredScanners";
const FOLDERS = "sessions.sandbox.writable";
const PATHS = "sensitivePaths";
const GUARD = "runtimes.claude-code.plugin";
const MODE = "runtimes.claude-code.permissionMode";
const COMMAND = "runtimes.claude-code.command";
const HOST_COMMAND = `klyro config set ${HOSTS} '["a.example"]'`;

const settingsView: SettingsView = {
  settings: {
    maxWorkingSessions: 3,
    timeZone: "UTC",
    awayHours: null,
    manager: { runtime: null, model: null, effort: null, autoCompactPercent: 50, remoteControl: "owner", choices: CHOICES },
    worker: { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES, small: { model: null, effort: null }, allowPreviewRuntime: false },
    triage: { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES },
    "track-author": { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES },
    runtimes: { ids: ["claude-code"], sessionIds: ["claude-code"], roleIds: { manager: ["claude-code"], worker: ["claude-code"], triage: ["claude-code"], "track-author": ["claude-code"] }, helperIds: ["claude-code"], default: "claude-code", blindPick: null },
  },
  tracks: [],
  log: [],
  defaults: SETTINGS_DEFAULTS,
};
const remoteView = (registered: boolean): RemoteView => ({ enabled: true, login: "o@example.com", localUrl: "http://localhost:6767/inbox", httpsPort: 8443, keys: [], passkey: { registered }, full: true });

/** A posted value as the config view holds it: text that is not JSON becomes a JSON string. */
function asJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value));
  } catch {
    return JSON.stringify(value);
  }
}

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let agree = true;
let confirm: ReturnType<typeof vi.fn>;
let sign: ReturnType<typeof vi.fn>;

beforeEach(() => {
  calls = [];
  agree = true;
  confirm = vi.fn(() => agree);
  sign = vi.fn(async () => ({ toJSON: () => ({ id: "cred" }) }));
  // The server: it stores each value it is sent and answers the whole config.
  const values: Record<string, string> = {};
  routes = {
    "GET /api/settings": settingsView,
    "GET /api/admin/remote": remoteView(true),
    "GET /api/admin/config": configView(),
    "GET /api/admin/runtimes": { runtimes: [] },
    "POST /api/admin/sign": { challenge: "abc" },
    "POST /api/admin/config": ({ key, value }: { key: string; value: string }) => {
      values[key] = asJson(value);
      return { command: configCommand(key, value), config: configView(values) };
    },
  };
  stubFetch(
    () => routes,
    () => calls,
  );
  vi.stubGlobal("confirm", confirm);
  vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
  Object.defineProperty(navigator, "credentials", { value: { get: sign, create: sign }, configurable: true });
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "credentials");
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

const findRow = (key: string) => document.querySelector<HTMLElement>(`[data-setting="${key}"]`);
function rowOf(key: string): HTMLElement {
  const row = findRow(key);
  if (row === null) throw new Error(`no row for ${key}`);
  return row;
}
const safety = () => screen.getByRole("heading", { name: "Safety", hidden: true }).closest("section") as HTMLElement;
const sentBodies = () => calls.filter((c) => c.body !== undefined);
const sentTo = (path: string) => calls.filter((c) => c.path === path && c.body !== undefined).map((c) => c.body);
const reads = () => calls.filter((c) => c.path === "/api/admin/config" && c.body === undefined).length;
const button = (key: string, name: string) => within(rowOf(key)).getByRole("button", { name, hidden: true }) as HTMLButtonElement;
const resetOf = (key: string) => button(key, `Reset ${settingLabel(key)} to default`);
/** The row's own status line, not the ListField's hidden one. */
const resultOf = (key: string) => rowOf(key).querySelector<HTMLElement>('p.status');
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const press = saveKey;
const field = (key: string) => screen.getByLabelText(settingLabel(key)) as HTMLInputElement;
const type = (key: string, value: string) => fill(field(key), value);
const addField = (key: string) => screen.getByLabelText(`Add to ${settingLabel(key)}`) as HTMLInputElement;
function add(key: string, item: string) {
  fill(addField(key), item);
  fireEvent.click(button(key, "Add"));
}
const items = (key: string) => [...rowOf(key).querySelectorAll(".k-list-text")].map((e) => e.textContent);
const question = (key: string) => SETTINGS_HELP[key]?.confirm?.text;
const sectionTab = (name: string) => within(screen.getByRole("tablist", { name: "Settings", hidden: true })).getByRole("tab", { name, hidden: true });
const section = () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent;

/** Holds a route's answers back; the function it returns sends one, to the oldest request that waits. */
function hold(route: string) {
  const waiting: Array<(answer: unknown) => void> = [];
  routes[route] = () => new Promise((resolve) => waiting.push(resolve));
  return (answer: unknown) => act(async () => waiting.shift()?.(answer));
}

async function open(path = "/settings?section=safety", view?: ConfigView) {
  if (view !== undefined) routes["GET /api/admin/config"] = view;
  at(path);
  const page = render(<App />);
  await screen.findByLabelText("Session sandbox");
  return page;
}

/** A stream or a timer is not needed to read again: the page reads as its tab shows while the stream is down. */
const readAgain = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));

/** The error stands above the tabs, and the section has none. */
function expectErrorAbove(error: HTMLElement) {
  expect(error.compareDocumentPosition(screen.getByRole("tablist", { name: "Settings" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(safety().querySelector("[role=alert]")).toBeNull();
}

describe("the Safety section", () => {
  it("comes after Tracks and before Housekeeping, with a row per key", async () => {
    await open();
    expect(section()).toBe("Safety");
    const names = [...document.querySelectorAll('[role="tab"]')].map((a) => a.textContent);
    expect(names.slice(names.indexOf("Tracks"), names.indexOf("Access") + 1)).toEqual(["Tracks", "Safety", "Housekeeping", "Access"]);
    expect([...safety().querySelectorAll<HTMLElement>("[data-setting]")].map((r) => r.dataset.setting)).toEqual(KEYS);
    expect([...safety().querySelectorAll(".setting-block-head > h3")].map((h) => h.textContent)).toEqual(["Sandbox", "Runtimes", "What Klyro asks you first", "Before a merge"]);
    for (const key of KEYS) {
      expectRow(rowOf(key), key);
      expect(resetOf(key).disabled, key).toBe(true);
      expect(within(rowOf(key)).getByRole("link", { name: `Link to ${settingLabel(key)}` }).getAttribute("href")).toBe(`/settings?setting=${key}`);
      expect(resultOf(key)?.textContent, key).toBe("");
    }
  });

  it("says where a runtime is added, removed and picked for a role", async () => {
    await open();
    const note = safety().querySelector("h2 + p") as HTMLElement;
    for (const text of ["Runtimes", "add and remove", "Roles"]) expect(note.textContent).toContain(text);
  });

  it("shows the guard off, and changed, when that is the value in use", async () => {
    await open(undefined, configView({ [GUARD]: "false" }));
    expect(field(GUARD).checked).toBe(false);
    expect(within(rowOf(GUARD)).getByText(CHANGED)).toBeTruthy();
  });

  it("shows a saved value as text, never as markup", async () => {
    await open(undefined, configView({ [FOLDERS]: JSON.stringify(["/<img src=x>"]), [COMMAND]: '"/<img src=x>"' }));
    expect(items(FOLDERS)).toEqual(["/<img src=x>"]);
    expect(field(COMMAND).value).toBe("/<img src=x>");
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("reading the config", () => {
  it.each([true, false])("sends one GET per page load, passkey %s", async (passkey) => {
    routes["GET /api/admin/remote"] = remoteView(passkey);
    await open(undefined, configView({}, passkey));
    await act(async () => {});
    expect(calls.some((c) => c.path === "/api/admin/remote")).toBe(true);
    expect(reads()).toBe(1);
  });

  it("shows no control until the config is read", async () => {
    const answer = hold("GET /api/admin/config");
    at("/settings?section=safety");
    render(<App />);
    await screen.findByRole("heading", { name: "Safety" });
    expect(within(safety()).getByText("Loading…")).toBeTruthy();
    expect(safety().querySelector("input, .k-select, button")).toBeNull();
    await answer(configView());
    expect(findRow(SANDBOX)).not.toBeNull();
    expect(within(safety()).queryByText("Loading…")).toBeNull();
  });

  it("shows the error and no control when the read fails", async () => {
    routes["GET /api/admin/config"] = fail(500, "config.json is broken");
    at("/settings?section=safety");
    render(<App />);
    await screen.findByRole("heading", { name: "Safety" });
    expectErrorAbove(await screen.findByText("config.json is broken"));
    expect(safety().querySelector("input, .k-select, button")).toBeNull();
  });

  it("keeps the rows under the error when a later read fails", async () => {
    await open(undefined, configView({ [HOSTS]: '["a.example"]' }));
    routes["GET /api/admin/config"] = fail(500, "config.json is broken");
    await readAgain();
    expectErrorAbove(await screen.findByText("config.json is broken"));
    expect(items(HOSTS)).toEqual(["a.example"]);
  });

  it("gives a key the answer does not hold no row", async () => {
    const view = configView();
    await open(undefined, { ...view, fields: view.fields.filter((f) => f.key !== "github.acceptedBypass") });
    expect([...safety().querySelectorAll<HTMLElement>("[data-setting]")].map((r) => r.dataset.setting)).toEqual(KEYS.filter((k) => k !== "github.acceptedBypass"));
  });

  it("does not bring an old value back from a read that began before a save", async () => {
    await open();
    const answer = hold("GET /api/admin/config");
    await readAgain();
    add(HOSTS, "a.example");
    await press(HOSTS);
    expect(items(HOSTS)).toEqual(["a.example"]);
    await answer(configView());
    expect(items(HOSTS)).toEqual(["a.example"]);
    expect(saveOf(HOSTS)).toBeNull();
    // A read that began after the save does replace it.
    routes["GET /api/admin/config"] = configView({ [HOSTS]: '["b.example"]' });
    await readAgain();
    expect(items(HOSTS)).toEqual(["b.example"]);
  });

  it("shares a save with the other sections", async () => {
    await open();
    routes["POST /api/admin/config"] = { command: "klyro config set janitor.docker false", config: configView({ "janitor.docker": "false", [HOSTS]: '["a.example"]' }) };
    await flipKey("janitor.docker");
    expect(items(HOSTS)).toEqual(["a.example"]);
  });
});

describe("checking what is typed", () => {
  const LISTS: ReadonlyArray<[string, string, string]> = [
    [HOSTS, "https://a.example", "Must be a host such as example.com or *.example.com."],
    [FOLDERS, "/a/../b", "Must be an absolute folder path such as /Users/me/.cache/tool, with no .. in it."],
    ["github.acceptedBypass", "o", "Must be owner/repo."],
    [PATHS, "/etc", "Must be relative to the repo's top folder, such as deploy/**, and at most 200 characters."],
  ];
  it.each(LISTS)("refuses a bad item for %s and sends nothing", async (key, bad, message) => {
    await open();
    add(key, bad);
    expect(within(rowOf(key)).getByText(message, { selector: ".k-error" })).toBeTruthy();
    expect(items(key)).toEqual([]);
    expect(saveOf(key)).toBeNull();
    expect(sentBodies()).toEqual([]);
  });

  const TEXTS: ReadonlyArray<[string, string, string]> = [
    ["qualityGate.semgrepConfig", "", "Must be one ruleset, such as p/default."],
    ["qualityGate.semgrepConfig", "123", "Must be one ruleset, such as p/default."],
    ["qualityGate.semgrepConfig", "x".repeat(201), "At most 200 characters."],
    [COMMAND, "", "Must be a name on PATH, such as claude, or an absolute path, such as /opt/claude."],
    [COMMAND, "claude --x", "Must be a name on PATH, such as claude, or an absolute path, such as /opt/claude."],
    ["github.checksApp.id", "abc", "Must be a whole number, 1 or more."],
    ["github.checksApp.id", "15368", "must be your own Klyro GitHub App's id, not GitHub Actions' (15368)"],
  ];
  it.each(TEXTS)("refuses a bad value for %s and offers no Save: %s", async (key, bad, message) => {
    await open();
    type(key, bad);
    expect(within(rowOf(key)).getByText(message)).toBeTruthy();
    expect(saveOf(key)).toBeNull();
    expect(sentBodies()).toEqual([]);
  });

  it("takes a folder with .. in a name, and one over 200 characters", async () => {
    await open();
    const long = `/${"x".repeat(250)}`;
    add(FOLDERS, "/a/..b");
    add(FOLDERS, long);
    expect(items(FOLDERS)).toEqual(["/a/..b", long]);
    expect(saveOf(FOLDERS)).not.toBeNull();
  });

  it("offers no Save for a list the server would refuse whole", async () => {
    await open(undefined, configView({ [FOLDERS]: JSON.stringify([`/${"x".repeat(3_980)}`]), [PATHS]: JSON.stringify(Array.from({ length: 200 }, (_, i) => `d${i}`)) }));
    add(FOLDERS, "/one-more-folder");
    expect(within(rowOf(FOLDERS)).getByText("At most 4000 characters in all.")).toBeTruthy();
    expect(saveOf(FOLDERS)).toBeNull();
    add(PATHS, "one-more");
    expect(within(rowOf(PATHS)).getByText("At most 200 entries.")).toBeTruthy();
    expect(saveOf(PATHS)).toBeNull();
    expect(sentBodies()).toEqual([]);
  });

  it("offers the scanners not yet in the list, each with what it finds", async () => {
    await open();
    expect(optionsOf(addField(SCANNERS)).map((o) => o.label)).toEqual(["Choose…", "osv-scanner: Finds known vulnerabilities in dependencies.", "semgrep: Finds unsafe code patterns.", "cve-lite: Finds known vulnerabilities in JavaScript and Python dependencies, with a fix command where it changes the found package itself. Install it with brew install cve-lite-cli or npm install -g cve-lite-cli."]);
    expect(rowOf(SCANNERS).querySelector("input")).toBeNull();
    add(SCANNERS, "semgrep");
    expect(barCommand()).toBe(`klyro config set ${SCANNERS} '["gitleaks","semgrep"]'`);
  });

  it("sends an emptied App id as null", async () => {
    await open(undefined, configView({ "github.checksApp.id": "42" }));
    expect(field("github.checksApp.id").value).toBe("42");
    expect(field("github.checksApp.id").placeholder).toBe("Not set");
    type("github.checksApp.id", "");
    await press("github.checksApp.id");
    expect(sentTo("/api/admin/config")).toMatchObject([{ key: "github.checksApp.id", value: "null" }]);
  });
});

describe("saving", () => {
  it("signs exactly the list it then posts, and shows the server's answer", async () => {
    await open(undefined, configView({ [HOSTS]: '["old.example"]' }));
    routes["POST /api/admin/config"] = { command: "klyro config set hosts", config: configView({ [HOSTS]: '["old.example","from-server.example"]' }) };
    add(HOSTS, "a.example");
    expect(sentBodies()).toEqual([]);
    await press(HOSTS);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(HOSTS));
    const value = '["old.example","a.example"]';
    expect(sentBodies().map(({ path, body }) => [path, body])).toEqual([
      ["/api/admin/sign", { action: { kind: "config", key: HOSTS, value } }],
      ["/api/admin/config", { key: HOSTS, value, assertion: { id: "cred" } }],
    ]);
    expect(resultOf(HOSTS)?.textContent).toBe("Ran: klyro config set hosts");
    expect(items(HOSTS)).toEqual(["old.example", "from-server.example"]);
  });

  it("shows a list as being saved until the server answers", async () => {
    await open();
    const answer = hold("POST /api/admin/config");
    add(HOSTS, "a.example");
    await press(HOSTS);
    expect(sentTo("/api/admin/config")).toHaveLength(1);
    expect(resultOf(HOSTS)?.textContent).toBe("");
    expect(saveOf(HOSTS)?.getAttribute("aria-busy")).toBe("true");
    expect(button(HOSTS, "Add").disabled).toBe(true);
    expect(button(HOSTS, "Remove a.example").disabled).toBe(true);
    await click(resetOf(HOSTS));
    expect(items(HOSTS)).toEqual(["a.example"]);
    await answer({ command: HOST_COMMAND, config: configView({ [HOSTS]: '["a.example"]' }) });
    expect(resultOf(HOSTS)?.textContent).toBe(`Ran: ${HOST_COMMAND}`);
    expect(button(HOSTS, "Add").disabled).toBe(false);
  });

  it("shows the sandbox switch as being saved until the server answers, and sends one change", async () => {
    await open();
    const answer = hold("POST /api/admin/config");
    await click(field(SANDBOX));
    expect(barCommand()).toBe(`klyro config set ${SANDBOX} false`);
    await press(SANDBOX);
    expect(field(SANDBOX).disabled).toBe(true);
    expect(saveOf(SANDBOX)?.getAttribute("aria-busy")).toBe("true");
    expect(within(rowOf(SANDBOX)).queryByText(CHANGED)).toBeNull();
    expect(resultOf(SANDBOX)?.textContent).toBe("");
    const sent = sentBodies().length;
    await press(SANDBOX);
    await click(resetOf(SANDBOX));
    expect(sentBodies()).toHaveLength(sent);
    expect(confirm).toHaveBeenCalledOnce();
    await answer({ command: "x", config: configView({ [SANDBOX]: "false" }) });
    expect(field(SANDBOX).checked).toBe(false);
    expect(within(rowOf(SANDBOX)).getByText(CHANGED)).toBeTruthy();
    expect(saveOf(SANDBOX)).toBeNull();
    expect(resultOf(SANDBOX)?.textContent).toBe("Ran: x");
  });

  it.each(["POST /api/admin/sign", "POST /api/admin/config"])("empties an old result while %s is held back", async (route) => {
    await open();
    add(HOSTS, "a.example");
    await press(HOSTS);
    expect(resultOf(HOSTS)?.textContent).toBe(`Ran: ${HOST_COMMAND}`);
    hold(route);
    add(HOSTS, "b.example");
    await press(HOSTS);
    expect(resultOf(HOSTS)?.textContent).toBe("");
  });
});

describe("the Claude Code rows", () => {
  it.each([
    ["the guard", GUARD, {}, "false", () => flipKey(GUARD)],
    ["the permission mode", MODE, {}, "plan", () => (type(MODE, "plan"), press(MODE))],
    ["an unset permission mode", MODE, { [MODE]: '"plan"' }, "null", () => (type(MODE, ""), press(MODE))],
    ["the command", COMMAND, {}, "/opt/claude", () => (type(COMMAND, "/opt/claude"), press(COMMAND))],
    ["the command after Reset", COMMAND, { [COMMAND]: '"/opt/claude"' }, "claude", async () => (await click(resetOf(COMMAND)), await press(COMMAND))],
  ] as ReadonlyArray<[string, string, Record<string, string>, string, () => Promise<unknown>]>)("asks, then signs and posts exactly the change of %s", async (_, key, values, value, change) => {
    await open(undefined, configView(values));
    await change();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(sentBodies().map(({ path, body }) => [path, body])).toEqual([
      ["/api/admin/sign", { action: { kind: "config", key, value } }],
      ["/api/admin/config", { key, value, assertion: { id: "cred" } }],
    ]);
    expect(resultOf(key)?.textContent).toMatch(/^Ran: /);
  });

  it("shows an unset permission mode as Not set, with nothing to save", async () => {
    await open();
    const select = field(MODE);
    expect(optionsOf(select).find((o) => o.value === chosen(select))?.label).toBe("Not set");
    expect(optionsOf(select).map((o) => o.value)).toEqual(["", "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"]);
    expect(saveOf(MODE)).toBeNull();
  });

  it("marks the guard as changed only once the server has accepted it, and keeps a refused draft in the bar", async () => {
    await open();
    const answer = hold("POST /api/admin/config");
    await flipKey(GUARD);
    expect(sentTo("/api/admin/config")).toHaveLength(1);
    expect(within(rowOf(GUARD)).queryByText(CHANGED)).toBeNull();
    await answer({ command: "x", config: configView({ [GUARD]: "false" }) });
    expect(within(rowOf(GUARD)).getByText(CHANGED)).toBeTruthy();
    routes["POST /api/admin/config"] = fail(409, "the server says no");
    await flipKey(GUARD);
    expect(within(rowOf(GUARD)).getByText(CHANGED)).toBeTruthy();
    expect(saveOf(GUARD)).not.toBeNull();
    expect(resultOf(GUARD)?.textContent).toBe("Not changed: the server says no");
  });

  it("needs a passkey for each, and sends nothing without one", async () => {
    routes["GET /api/admin/remote"] = remoteView(false);
    await open(undefined, configView({}, false));
    await flipKey(GUARD);
    type(MODE, "plan");
    await press(MODE);
    type(COMMAND, "/opt/claude");
    await press(COMMAND);
    expect(confirm).toHaveBeenCalledTimes(3);
    for (const key of [GUARD, MODE, COMMAND]) expect(resultOf(key)?.textContent).toContain(`Not changed: ${key} needs your passkey`);
    expect(sentBodies()).toEqual([]);
  });
});

describe("the focus after a save", () => {
  /** Leaves the focus on nothing, as a browser does when the focused button is disabled; happy-dom keeps it there and will not blur it. */
  const loseFocus = () => {
    act(() => {
      screen.getByLabelText("Find a setting").focus();
      screen.getByLabelText("Find a setting").blur();
    });
    expect(document.activeElement).toBe(document.body);
  };
  /** Saves a host from a focused Save, with the answer held back and the focus lost. */
  async function savingFromSave() {
    await open();
    add(HOSTS, "a.example");
    const answer = hold("POST /api/admin/config");
    act(() => saveOf(HOSTS)?.focus());
    expect(document.activeElement).toBe(saveOf(HOSTS));
    await press(HOSTS);
    loseFocus();
    return answer;
  }

  it("goes to the row's first control once Save is gone", async () => {
    const answer = await savingFromSave();
    await answer({ command: "x", config: configView({ [HOSTS]: '["a.example"]' }) });
    expect(saveOf(HOSTS)).toBeNull();
    expect(document.activeElement).toBe(addField(HOSTS));
  });

  it("goes back to Save when the change is refused", async () => {
    await open();
    add(HOSTS, "a.example");
    let refuse: () => void = () => {};
    sign.mockImplementationOnce(() => new Promise((_, reject) => (refuse = () => reject(new Error("cancelled")))));
    act(() => saveOf(HOSTS)?.focus());
    await press(HOSTS);
    loseFocus();
    await act(async () => refuse());
    expect(resultOf(HOSTS)?.textContent).toBe("Not changed: cancelled");
    expect(document.activeElement).toBe(saveOf(HOSTS));
  });

  it("stays where the owner moved it", async () => {
    const answer = await savingFromSave();
    act(() => addField(FOLDERS).focus());
    await answer({ command: "x", config: configView({ [HOSTS]: '["a.example"]' }) });
    expect(document.activeElement).toBe(addField(FOLDERS));
  });
});

describe("the question before a change", () => {
  const cases: ReadonlyArray<[string, string, Record<string, string>, () => Promise<unknown>]> = [
    ["turning the sandbox off", SANDBOX, {}, () => flipKey(SANDBOX)],
    ["turning the guard off", GUARD, {}, () => flipKey(GUARD)],
    ["saving a permission mode", MODE, {}, () => (type(MODE, "plan"), press(MODE))],
    ["saving Not set", MODE, { [MODE]: '"plan"' }, () => (type(MODE, ""), press(MODE))],
    ["saving the command", COMMAND, {}, () => (type(COMMAND, "/opt/claude"), press(COMMAND))],
    ["saving the command after Reset", COMMAND, { [COMMAND]: '"/opt/claude"' }, async () => (await click(resetOf(COMMAND)), await press(COMMAND))],
    [
      "saving a changed list",
      HOSTS,
      {},
      () => {
        add(HOSTS, "a.example");
        return press(HOSTS);
      },
    ],
    [
      "saving after Reset",
      HOSTS,
      { [HOSTS]: '["a.example"]' },
      async () => {
        await click(resetOf(HOSTS));
        expect(items(HOSTS)).toEqual([]);
        await press(HOSTS);
      },
    ],
    [
      "saving guard-only",
      NO_SANDBOX,
      {},
      () => {
        type(NO_SANDBOX, "guard-only");
        return press(NO_SANDBOX);
      },
    ],
  ];
  it.each(cases)("sends nothing when the owner declines %s", async (_, key, values, change) => {
    agree = false;
    await open(undefined, configView(values));
    await change();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(sentBodies()).toEqual([]);
    expect(resultOf(key)?.textContent).toBe("");
    // The draft stays, and the bar still says that it is not saved.
    expect(saveOf(key)).not.toBeNull();
  });

  it.each([
    ["a click", SANDBOX, () => field(SANDBOX)],
    ["Reset", SANDBOX, () => resetOf(SANDBOX)],
    ["a click", GUARD, () => field(GUARD)],
    ["Reset", GUARD, () => resetOf(GUARD)],
  ])("asks nothing when %s turns %s on, and still signs it", async (_, key, control) => {
    await open(undefined, configView({ [key]: "false" }));
    await click(control());
    expect(sentBodies()).toEqual([]);
    await press(key);
    expect(confirm).not.toHaveBeenCalled();
    expect(sentTo("/api/admin/sign")).toEqual([{ action: { kind: "config", key, value: "true" } }]);
    expect(sentTo("/api/admin/config")).toEqual([{ key, value: "true", assertion: { id: "cred" } }]);
  });
});

describe("the gates", () => {
  const TRUST = "gates.folderTrust";
  const choose = (key: string, value: string) => async () => {
    type(key, value);
    await press(key);
  };
  const trust = async () => {
    add(TRUST, "o/r");
    await press(TRUST);
  };
  const untrust = async () => {
    await click(within(rowOf(TRUST)).getByRole("button", { name: /^Remove o\/r/ }));
    await press(TRUST);
  };
  /** Each gate with a value that is not its default, as saved and as sent, and how the owner changes it there and back. */
  const switched = (key: string, value: "true" | "false") => [key, value, value, () => flipKey(key), value === "true" ? "false" : "true", () => flipKey(key)] as const;
  const chosen = (key: string, value: string) => [key, `"${value}"`, value, choose(key, value), "ask", choose(key, "ask")] as const;
  const GATES: ReadonlyArray<readonly [key: string, saved: string, sent: string, loosen: () => Promise<unknown>, back: string, tighten: () => Promise<unknown>]> = [
    switched("gates.autoMerge", "true"),
    switched("gates.holdNewDependencies", "false"),
    switched("gates.requireSignature", "false"),
    chosen("gates.acceptResults", "auto"),
    chosen("gates.messagePeople", "decide"),
    chosen("gates.breakingChanges", "decide"),
    [TRUST, '["o/r"]', '["o/r"]', trust, "[]", untrust],
  ];
  const ways = GATES.flatMap(([key, saved, sent, loosen, back, tighten]) => [
    { key, way: "looser", values: {}, value: sent, change: loosen },
    { key, way: "back to its default", values: { [key]: saved }, value: back, change: tighten },
  ]);

  it.each(ways)("asks before $key goes $way, and sends nothing when declined", async ({ key, values, change }) => {
    agree = false;
    await open(undefined, configView(values));
    await change();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(sentBodies()).toEqual([]);
    expect(resultOf(key)?.textContent).toBe("");
  });

  it.each(ways)("signs and posts once when $key goes $way", async ({ key, values, value, change }) => {
    await open(undefined, configView(values));
    await change();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(sentBodies().map(({ path, body }) => [path, body])).toEqual([
      ["/api/admin/sign", { action: { kind: "config", key, value } }],
      ["/api/admin/config", { key, value, assertion: { id: "cred" } }],
    ]);
    expect(resultOf(key)?.textContent).toBe(`Ran: ${configCommand(key, value)}`);
  });

  it.each(GATES)("%s needs a passkey, and sends nothing without one", async (key, _saved, _sent, loosen) => {
    routes["GET /api/admin/remote"] = remoteView(false);
    await open(undefined, configView({}, false));
    await loosen();
    expect(resultOf(key)?.textContent).toMatch(/^Not changed: gates\.\w+ needs your passkey/);
    expect(sentBodies()).toEqual([]);
  });

  it.each([...GATES.map(([key, saved]) => [key, saved] as const), ["gates.sensitiveExcept", '["build.ts"]'] as const])("marks %s only while it is looser than its default", async (key, saved) => {
    const view = configView({ [key]: saved });
    await open(undefined, { ...view, fields: view.fields.map((f) => (f.key === key ? { ...f, looser: true } : f)) });
    expect(within(rowOf(key)).getByText("looser than default")).toBeTruthy();
    expect(screen.getAllByText("looser than default")).toHaveLength(1);
    cleanup();
    await open(undefined, configView());
    expect(screen.queryByText("looser than default")).toBeNull();
  });

  it("refuses a repository in upper case or listed twice, and sends nothing", async () => {
    await open(undefined, configView({ [TRUST]: '["o/r"]' }));
    add(TRUST, "O/r");
    expect(rowOf(TRUST).textContent).toContain("Must be owner/repo in lower case.");
    add(TRUST, "o/r");
    expect(rowOf(TRUST).textContent).toContain("o/r is already in the list.");
    expect(saveOf(TRUST)).toBeNull();
    expect(sentBodies()).toEqual([]);
  });
});

describe("a change that is refused", () => {
  it("says a passkey is needed, and sends nothing without one", async () => {
    routes["GET /api/admin/remote"] = remoteView(false);
    await open(undefined, configView({}, false));
    expect(safety().querySelector("p.notice")?.textContent).toContain("needs your passkey");
    await flipKey(SANDBOX);
    expect(resultOf(SANDBOX)?.textContent).toMatch(/^Not changed: sessions\.sandbox\.enabled needs your passkey/);
    expect(resultOf(SANDBOX)?.className).toBe("status error");
    expect(sentBodies()).toEqual([]);
  });

  it("drops the notice once a passkey is registered on the page", async () => {
    routes["GET /api/admin/remote"] = remoteView(false);
    routes["POST /api/passkey/options"] = {};
    routes["POST /api/passkey/register"] = () => {
      routes["GET /api/admin/config"] = configView();
      return {};
    };
    await open(undefined, configView({}, false));
    await click(sectionTab("Access"));
    await click(await screen.findByRole("button", { name: "Register a passkey" }));
    await waitFor(() => expect(safety().querySelector("p.notice")).toBeNull());
  });

  it.each([
    ["the challenge fails", () => void (routes["POST /api/admin/sign"] = fail(500, "no challenge")), "no challenge"],
    ["the passkey prompt is cancelled", () => void sign.mockRejectedValue(new Error("cancelled")), "cancelled"],
  ])("posts no change when %s", async (_, breakIt, message) => {
    await open();
    breakIt();
    await flipKey(SANDBOX);
    expect(within(rowOf(SANDBOX)).queryByText(CHANGED)).toBeNull();
    expect(saveOf(SANDBOX)?.disabled).toBe(false);
    expect(resultOf(SANDBOX)?.textContent).toBe(`Not changed: ${message}`);
    add(HOSTS, "a.example");
    await press(HOSTS);
    expect(resultOf(HOSTS)?.textContent).toBe(`Not changed: ${message}`);
    expect(items(HOSTS)).toEqual(["a.example"]);
    expect(saveOf(HOSTS)?.disabled).toBe(false);
    expect(sentTo("/api/admin/config")).toEqual([]);
  });

  it.each([409, 400])("shows the server's message on a %i and keeps the draft", async (status) => {
    await open();
    routes["POST /api/admin/config"] = fail(status, "the server says no");
    await flipKey(SANDBOX);
    expect(resultOf(SANDBOX)?.textContent).toBe("Not changed: the server says no");
    expect(within(rowOf(SANDBOX)).queryByText(CHANGED)).toBeNull();
    expect(saveOf(SANDBOX)).not.toBeNull();
    type(NO_SANDBOX, "guard-only");
    await press(NO_SANDBOX);
    expect(resultOf(NO_SANDBOX)?.textContent).toBe("Not changed: the server says no");
    expect(within(rowOf(NO_SANDBOX)).queryByText("changed")).toBeNull();
    expect(chosen(field(NO_SANDBOX))).toBe("guard-only");
  });

  it("sends the owner to the localhost page over Tailscale, and shows the refusal", async () => {
    const refusal = "this page has no passkey of yours; enroll one first";
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["POST /api/sign/challenge"] = fail(403, refusal);
    at("/settings?section=safety");
    render(<App remote />);
    await screen.findByLabelText(settingLabel("qualityGate.semgrepConfig"));
    expect(safety().querySelector("p.notice")).toBeNull();
    for (const key of [SANDBOX, GUARD]) expect(within(rowOf(key)).getByText("Change this on Klyro's Mac.")).toBeTruthy();
    type("qualityGate.semgrepConfig", "p/ci");
    await press("qualityGate.semgrepConfig");
    expect(resultOf("qualityGate.semgrepConfig")?.textContent).toBe(`Not changed: ${refusal}`);
    expect(sentTo("/api/admin/config")).toEqual([]);
  });
});

describe("links, search and drafts", () => {
  it.each([
    ["the add field of a list", HOSTS, {}, () => addField(HOSTS)],
    ["the guard's switch", GUARD, {}, () => field(GUARD)],
    ["a Remove button when nothing can be added", SCANNERS, { [SCANNERS]: '["gitleaks","osv-scanner","semgrep","cve-lite"]' }, () => rowOf(SCANNERS).querySelector(".k-list-item button")],
  ] as ReadonlyArray<[string, string, Record<string, string>, () => Element | null]>)("focuses %s and changes nothing", async (_, key, values, target) => {
    await open(`/settings?setting=${key}`, configView(values));
    expect(section()).toBe("Safety");
    await waitFor(() => expect(document.activeElement).toBe(target()));
    expect(sentBodies()).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("finds the guard by search", async () => {
    await open("/settings");
    fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value: "guard" } });
    const link = within(screen.getByRole("region", { name: "Search results" })).getByRole("link", { name: "Klyro plugin" });
    expect(within(link.closest("li") as HTMLElement).getByText("Safety")).toBeTruthy();
  });

  it("finds the sandbox by search and focuses its switch", async () => {
    await open("/settings");
    fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value: "sandbox" } });
    const link = within(screen.getByRole("region", { name: "Search results" })).getByRole("link", { name: "Session sandbox" });
    expect(within(link.closest("li") as HTMLElement).getByText("Safety")).toBeTruthy();
    fireEvent.click(link);
    expect(section()).toBe("Safety");
    expect(document.activeElement).toBe(field(SANDBOX));
  });

  it("adds with Enter and keeps the focus in the list after Remove", async () => {
    await open();
    for (const host of ["a.example", "b.example"]) {
      fireEvent.change(addField(HOSTS), { target: { value: host } });
      fireEvent.keyDown(addField(HOSTS), { key: "Enter" });
    }
    expect(items(HOSTS)).toEqual(["a.example", "b.example"]);
    const remove = button(HOSTS, "Remove a.example");
    act(() => remove.focus());
    await click(remove);
    expect(document.activeElement).toBe(button(HOSTS, "Remove b.example"));
    expect(sentBodies()).toEqual([]);
  });

  it("keeps a list draft until that key's saved value changes", async () => {
    await open();
    add(HOSTS, "a.example");
    await click(sectionTab("General"));
    await click(sectionTab("Safety"));
    for (const query of ["merge", ""]) fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value: query } });
    const before = reads();
    // New objects with the same values, and another key changed.
    routes["GET /api/admin/config"] = configView({ [PATHS]: '["deploy/**"]' });
    await readAgain();
    expect(reads()).toBe(before + 1);
    expect(items(PATHS)).toEqual(["deploy/**"]);
    expect(items(HOSTS)).toEqual(["a.example"]);
    routes["GET /api/admin/config"] = configView({ [HOSTS]: '["other.example"]' });
    await readAgain();
    expect(items(HOSTS)).toEqual(["other.example"]);
    expect(saveOf(HOSTS)).toBeNull();
  });
});
