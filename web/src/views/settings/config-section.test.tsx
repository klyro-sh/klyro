// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ConfigField, type ConfigView, configCommand, type RemoteView } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { AREAS } from "./areas";
import { settingLabel } from "./SettingRow";
import { configView, SETTINGS_VIEW } from "./test-defaults";

configure({ asyncUtilTimeout: 3_000 });

const keysOf = (id: string): readonly string[] => AREAS.find((area) => area.id === id)?.keys ?? [];
const KEYS = [...keysOf("housekeeping"), ...keysOf("feedback")];
const DISPOSABLE = "janitor.disposableIgnored";
const FOLDER = "snapshots.dir";
const AUTO = "updates.auto";
const FIXES = "selfImprovement.fixes";
const REPO = "selfImprovement.repo";
const TRACK = "selfImprovement.track";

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
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/admin/remote": remoteView(true),
    "GET /api/admin/config": configView(),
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
const part = (name: string) => screen.getByRole("heading", { level: 2, name, hidden: true }).closest("section") as HTMLElement;
const sentBodies = () => calls.filter((c) => c.body !== undefined);
const sentTo = (path: string) => calls.filter((c) => c.path === path && c.body !== undefined).map((c) => c.body);
const reads = () => calls.filter((c) => c.path === "/api/admin/config" && c.body === undefined).length;
const button = (key: string, name: string) => within(rowOf(key)).getByRole("button", { name, hidden: true }) as HTMLButtonElement;
const saveOf = (key: string) => within(rowOf(key)).queryByRole("button", { name: "Save", hidden: true }) as HTMLButtonElement | null;
const resetOf = (key: string) => button(key, `Reset ${settingLabel(key)} to default`);
/** The row's own status line, not the ListField's hidden one. */
const resultOf = (key: string) => rowOf(key).querySelector<HTMLElement>('p.status[role="status"]');
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const press = async (key: string) => {
  const save = saveOf(key);
  if (save === null) throw new Error(`no Save on ${key}`);
  await click(save);
};
const field = (key: string) => screen.getByLabelText(settingLabel(key)) as HTMLInputElement;
const type = (key: string, value: string) => fireEvent.change(field(key), { target: { value } });
const addField = (key: string) => screen.getByLabelText(`Add to ${settingLabel(key)}`) as HTMLInputElement;
function add(key: string, item: string) {
  fireEvent.change(addField(key), { target: { value: item } });
  fireEvent.click(button(key, "Add"));
}
const question = (key: string) => SETTINGS_HELP[key]?.confirm?.text;
const sectionLink = (name: string) => within(screen.getByRole("navigation", { name: "Settings sections", hidden: true })).getByRole("link", { name, hidden: true });
const section = () => document.querySelector('nav.settings-nav a[aria-current="page"]')?.textContent;

/** Holds a route's answers back; the function it returns sends one, to the oldest request that waits. */
function hold(route: string) {
  const waiting: Array<(answer: unknown) => void> = [];
  routes[route] = () => new Promise((resolve) => waiting.push(resolve));
  return (answer: unknown) => act(async () => waiting.shift()?.(answer));
}

async function open(path = "/settings?section=housekeeping", view?: ConfigView) {
  if (view !== undefined) routes["GET /api/admin/config"] = view;
  at(path);
  const page = render(<App />);
  await screen.findByLabelText("Janitor");
  return page;
}

const SECTIONS = [
  ["Housekeeping", "housekeeping", ["Janitor", "Memory digest", "Snapshots", "Updates", "Stalled sessions", "GitHub reads"]],
  ["Feedback", "feedback", ["Daily triage"]],
] as const;
const notice = (name: string) => part(name).querySelector("p.notice")?.textContent;
const sent = () => sentBodies().map(({ path, body }) => [path, body]);
/** Opens the page with no passkey registered. */
const openUnsigned = (values: Record<string, string> = {}) => {
  routes["GET /api/admin/remote"] = remoteView(false);
  return open(undefined, configView(values, false));
};

describe("the sections", () => {
  it("come between Safety and Access in the menu", async () => {
    await open();
    expect([...document.querySelectorAll("nav.settings-nav a")].map((a) => a.textContent)).toEqual([
      "General",
      "Sessions & roles",
      "Tracks",
      "Safety",
      "Housekeeping",
      "Feedback",
      "Access",
      "All settings",
      "Recent changes",
    ]);
  });

  it.each(SECTIONS)("%s shows its groups and a row per key, with its help, default, Reset and Link", async (name, id, groups) => {
    await open(`/settings?section=${id}`);
    expect(section()).toBe(name);
    expect([...part(name).querySelectorAll("div.setting-list > h3")].map((h) => h.textContent)).toEqual(groups);
    expect([...part(name).querySelectorAll<HTMLElement>("[data-setting]")].map((r) => r.dataset.setting)).toEqual(keysOf(id));
    for (const key of keysOf(id)) {
      const help = SETTINGS_HELP[key]!;
      expect(rowOf(key).querySelector(".setting-help")?.textContent, key).toBe(`${help.what} ${help.when}`);
      expect(within(rowOf(key)).getByText(`Default: ${help.default}`)).toBeTruthy();
      expect(resetOf(key).disabled, key).toBe(true);
      expect(within(rowOf(key)).getByRole("link", { name: `Link to ${settingLabel(key)}` }).getAttribute("href")).toBe(`/settings?setting=${key}`);
    }
  });

  it("leave All settings every key that no section built on the config view shows", async () => {
    const stays = [
      "defaultRuntime", "runtimes", "inbox.blindPickModel", "providers.linear", "maxWorkingSessions", "sessions.worker.model",
      "gates.autoMerge", "gates.holdNewDependencies", "gates.requireSignature", "gates.acceptResults", "gates.messagePeople", "gates.breakingChanges", "gates.folderTrust",
    ];
    const view = configView();
    const have = new Set(view.fields.map((f) => f.key));
    const extra = stays.filter((key) => !have.has(key)).map((key): ConfigField => ({ key, group: "x", type: "string", nullable: false, value: '"x"', default: '"x"', set: false, signed: false }));
    await open("/settings?section=advanced", { ...view, fields: [...view.fields, ...extra] });
    expect([...part("All settings").querySelectorAll("[id^='config-']")].map((e) => e.id.slice("config-".length)).sort()).toEqual([...stays].sort());
    const intro = part("All settings").querySelector("h2 + p")?.textContent;
    for (const name of ["Safety", "Housekeeping", "Feedback", "Access", "Runner", "Providers", "General"]) expect(intro).toContain(name);
  });

  it("leaves a runtime's single settings out of All settings, and gives no key two rows elsewhere", async () => {
    const view = configView({ runtimes: '{"second":{"kind":"codex"}}' });
    const command: ConfigField = { key: "runtimes.second.command", group: "runtimes", type: "string", nullable: false, value: '"codex"', default: '"codex"', set: false, signed: true };
    await open("/settings?section=advanced", { ...view, fields: [...view.fields, command] });
    const shown = [...part("All settings").querySelectorAll("[id^='config-']")].map((e) => e.id.slice("config-".length));
    expect(shown.filter((key) => key.startsWith("runtimes"))).toEqual(["runtimes"]);
    const rows = [...document.querySelectorAll<HTMLElement>("[data-setting]:not([data-scope])")].map((row) => row.dataset.setting);
    expect(rows).toContain(command.key);
    expect(rows.filter((key, i) => rows.indexOf(key) !== i)).toEqual([]);
  });

  it("show a saved value as text, never as markup", async () => {
    await open(undefined, configView({ [FOLDER]: '"/<img src=x>"', [DISPOSABLE]: '["<img src=x>"]' }));
    expect(field(FOLDER).value).toBe("/<img src=x>");
    expect(rowOf(DISPOSABLE).querySelector(".k-list-text")?.textContent).toBe("<img src=x>");
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("reading the config", () => {
  it("sends one GET for the page, and shows no control before its answer", async () => {
    const answer = hold("GET /api/admin/config");
    at("/settings?section=housekeeping");
    render(<App />);
    await screen.findByRole("heading", { name: "Housekeeping" });
    for (const [name] of SECTIONS) {
      expect(within(part(name)).getByText("Loading…")).toBeTruthy();
      expect(part(name).querySelector("input, select, button")).toBeNull();
    }
    await answer(configView());
    expect(KEYS.filter((key) => findRow(key) === null)).toEqual([]);
    expect(reads()).toBe(1);
  });

  it("shows the error and no control when the read fails", async () => {
    routes["GET /api/admin/config"] = fail(500, "config.json is broken");
    at("/settings?section=feedback");
    render(<App />);
    await screen.findByRole("heading", { name: "Feedback" });
    for (const [name] of SECTIONS) {
      expect(await within(part(name)).findByText("config.json is broken")).toBeTruthy();
      expect(part(name).querySelector("input, select, button")).toBeNull();
    }
  });

  it("gives a key the answer does not hold no row", async () => {
    const view = configView();
    await open(undefined, { ...view, fields: view.fields.filter((f) => f.key !== FOLDER) });
    expect(KEYS.filter((key) => findRow(key) === null)).toEqual([FOLDER]);
  });
});

describe("the passkey notice", () => {
  /** The titles of a section's rows its notice names. */
  const named = (name: string, id: string) => keysOf(id).map((key) => settingLabel(key)).filter((title) => notice(name)?.includes(title));

  it("names exactly the rows that need one while none is registered", async () => {
    await openUnsigned();
    // The list alone, so no title is found inside another's.
    const list = (name: string) => notice(name)?.split(": ")[1]?.split(". ")[0]?.split(", ");
    expect(list("Housekeeping")).toEqual(["Disposable ignored files", "Auto update"]);
    expect(list("Feedback")).toEqual([FIXES, REPO, TRACK].map((key) => settingLabel(key)));
    for (const [name] of SECTIONS) for (const text of ["passkey", "Access on the localhost page", "terminal"]) expect(notice(name)).toContain(text);
  });

  it("follows the server's signed fields", async () => {
    const view = configView({}, false);
    routes["GET /api/admin/remote"] = remoteView(false);
    await open(undefined, { ...view, fields: view.fields.map((f) => (f.key === "janitor.docker" ? { ...f, signed: true } : f)) });
    expect(named("Housekeeping", "housekeeping")).toContain("Docker cleanup");
  });

  it("is not there once a passkey is registered", async () => {
    await open();
    for (const [name] of SECTIONS) expect(notice(name)).toBeUndefined();
  });
});

describe("the controls", () => {
  it("takes a fraction for the kept worktrees warning only", async () => {
    await open();
    expect(field("janitor.warnGb").step).toBe("any");
    type("janitor.warnGb", "2.5");
    await press("janitor.warnGb");
    expect(sentTo("/api/admin/config")).toMatchObject([{ key: "janitor.warnGb", value: "2.5" }]);

    expect(field("snapshots.keepDays").type).toBe("number");
    expect(["", "1"]).toContain(field("snapshots.keepDays").step);
    expect(within(rowOf("snapshots.keepDays")).getByText("days, 1–365")).toBeTruthy();
    type("snapshots.keepDays", "2.5");
    expect(within(rowOf("snapshots.keepDays")).getByText("Must be a whole number from 1 to 365.")).toBeTruthy();
    expect(saveOf("snapshots.keepDays")).toBeNull();
  });

  it("uses a text field for a time and a select for a choice", async () => {
    await open();
    expect(field("memoryDigest.at").type).toBe("text");
    expect([...(field(FIXES) as unknown as HTMLSelectElement).options].map((o) => o.value)).toEqual(["issues", "prs"]);
  });

  it.each([
    [TRACK, '"o/r#1"'],
    [FOLDER, '"/backups"'],
  ])("shows an empty %s as Not set, and sends null when it is emptied", async (key, value) => {
    await open(undefined, configView({ [key]: value }));
    type(key, "");
    expect(field(key).placeholder).toBe("Not set");
    await press(key);
    expect(sentTo("/api/admin/config")).toMatchObject([{ key, value: "null" }]);
    expect(field(key).value).toBe("");
  });

  it.each([
    [REPO, "klyro", "Must be owner/repo."],
    [TRACK, "klyro-sh/klyro", "Must be owner/repo#number, such as klyro-sh/klyro#14."],
    ["memoryDigest.at", "9:00", "Must be a 24-hour time such as 23:00."],
    [FOLDER, "backups", "Must be an absolute folder path, such as /Users/me/backups."],
    [FOLDER, `/${"x".repeat(4000)}`, "At most 4000 characters."],
    ["janitor.warnGb", "0.5", "Must be a number from 1 to 10000."],
    ["watchdog.stopAfter", "11", "Must be a whole number from 1 to 10."],
    ["watchdog.stopAfter", "", "Must be a whole number from 1 to 10."],
  ])("refuses a bad value for %s and offers no Save: %s", async (key, bad, message) => {
    await open();
    type(key, bad);
    expect(within(rowOf(key)).getByText(message)).toBeTruthy();
    expect(saveOf(key)).toBeNull();
    expect(sentBodies()).toEqual([]);
  });
});

describe("saving", () => {
  it("posts an unsigned key without an assertion while no passkey is registered", async () => {
    await openUnsigned();
    type("janitor.intervalMinutes", "120");
    await press("janitor.intervalMinutes");
    expect(sent()).toEqual([["/api/admin/config", { key: "janitor.intervalMinutes", value: "120" }]]);
    expect(resultOf("janitor.intervalMinutes")?.textContent).toMatch(/^Ran: /);
  });

  it("needs a passkey to exist for a signed key, and sends nothing without one", async () => {
    await openUnsigned();
    await click(field(AUTO));
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(AUTO));
    expect(resultOf(AUTO)?.textContent).toMatch(/^Not changed: updates\.auto needs your passkey/);
    expect(field(AUTO).checked).toBe(false);
    expect(sentBodies()).toEqual([]);
  });

  it.each([
    ["watchdog.autoFix", "false", () => click(field("watchdog.autoFix")), () => expect(field("watchdog.autoFix").checked).toBe(false)],
    ["snapshots.keepDays", "30", () => (type("snapshots.keepDays", "30"), press("snapshots.keepDays")), () => expect(field("snapshots.keepDays").value).toBe("30")],
    [REPO, "o/r", () => (type(REPO, "o/r"), press(REPO)), () => expect(field(REPO).value).toBe("o/r")],
    [FIXES, "prs", () => (type(FIXES, "prs"), press(FIXES)), () => expect(field(FIXES).value).toBe("prs")],
    [DISPOSABLE, '["dist","tmp"]', () => (add(DISPOSABLE, "tmp"), press(DISPOSABLE)), () => expect(rowOf(DISPOSABLE).querySelectorAll(".k-list-text")).toHaveLength(2)],
  ] as ReadonlyArray<[string, string, () => Promise<unknown>, () => void]>)("signs exactly the change of %s it then posts, and shows the server's value", async (key, value, change, shown) => {
    routes["GET /api/admin/config"] = configView({ [DISPOSABLE]: '["dist"]' });
    await open();
    await change();
    expect(sent()).toEqual([
      ["/api/admin/sign", { action: { kind: "config", key, value } }],
      ["/api/admin/config", { key, value, assertion: { id: "cred" } }],
    ]);
    expect(resultOf(key)?.textContent).toBe(`Ran: ${configCommand(key, value)}`);
    expect(saveOf(key)).toBeNull();
    shown();
  });

  it("shows the server's refusal, the switch as saved, and keeps a field's draft", async () => {
    await open();
    routes["POST /api/admin/config"] = fail(409, "the server says no");
    await click(field("janitor.docker"));
    expect(resultOf("janitor.docker")?.textContent).toBe("Not changed: the server says no");
    expect(field("janitor.docker").checked).toBe(true);
    type("snapshots.keepDays", "30");
    await press("snapshots.keepDays");
    expect(resultOf("snapshots.keepDays")?.textContent).toBe("Not changed: the server says no");
    expect(field("snapshots.keepDays").value).toBe("30");
    expect(saveOf("snapshots.keepDays")?.disabled).toBe(false);
  });

  it("updates one section from a save in the other", async () => {
    await open("/settings?section=feedback");
    routes["POST /api/admin/config"] = { command: "x", config: configView({ "selfImprovement.enabled": "false", "snapshots.keepDays": "99" }) };
    await click(field("selfImprovement.enabled"));
    expect(field("selfImprovement.enabled").checked).toBe(false);
    expect(field("snapshots.keepDays").value).toBe("99");
  });
});

describe("the question before a change", () => {
  it.each([
    ["turning auto update on", AUTO, {}, () => click(field(AUTO))],
    ["what the triage does", FIXES, {}, () => (type(FIXES, "prs"), press(FIXES))],
    ["the triage's repository", REPO, {}, () => (type(REPO, "o/r"), press(REPO))],
    ["the triage's track", TRACK, {}, () => (type(TRACK, "o/r#1"), press(TRACK))],
    ["an emptied track", TRACK, { [TRACK]: '"o/r#1"' }, () => (type(TRACK, ""), press(TRACK))],
    ["a longer list of disposable files", DISPOSABLE, {}, () => (add(DISPOSABLE, "tmp"), press(DISPOSABLE))],
  ] as ReadonlyArray<[string, string, Record<string, string>, () => Promise<unknown>]>)("sends nothing when the owner declines %s", async (_, key, values, change) => {
    agree = false;
    await open(undefined, configView(values));
    await change();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(key));
    expect(sentBodies()).toEqual([]);
    expect(resultOf(key)?.textContent).toBe("");
  });

  it.each([
    ["auto update off", AUTO, "true", "false"],
    ["the janitor off", "janitor.enabled", "true", "false"],
    ["the janitor on", "janitor.enabled", "false", "true"],
  ])("asks nothing before turning %s", async (_, key, saved, value) => {
    await open(undefined, configView({ [key]: saved }));
    await click(field(key));
    expect(confirm).not.toHaveBeenCalled();
    expect(sentTo("/api/admin/config")).toMatchObject([{ key, value }]);
  });
});

describe("over Tailscale with the full portal on", () => {
  async function openRemote(passkey: boolean) {
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    routes["GET /api/admin/remote"] = remoteView(passkey);
    routes["GET /api/admin/config"] = configView({}, passkey);
    at("/settings?section=housekeeping");
    render(<App remote />);
    await screen.findByLabelText("Janitor");
  }

  it("changes a key without an assertion while no passkey is registered", async () => {
    await openRemote(false);
    for (const [name] of SECTIONS) expect(part(name).textContent).not.toContain("change only on the localhost page");
    await click(field("janitor.enabled"));
    expect(sent()).toEqual([["/api/admin/config", { key: "janitor.enabled", value: "false" }]]);
    expect(resultOf("janitor.enabled")?.textContent).toMatch(/^Ran: /);
  });

  it("sends what a change in All settings sends once one is, and shows the refusal on the row", async () => {
    const refusal = "this page has no passkey of yours; enroll one first";
    routes["POST /api/sign/challenge"] = fail(403, refusal);
    await openRemote(true);
    const workers = document.getElementById("config-maxWorkingSessions") as HTMLInputElement;
    fireEvent.change(workers, { target: { value: "7" } });
    await click(within(workers.closest(".row") as HTMLElement).getByRole("button", { name: "Save", hidden: true }));
    const paths = sentBodies().map((c) => c.path);
    expect(paths).toEqual(["/api/sign/challenge"]);
    calls.length = 0;
    await click(field("janitor.enabled"));
    expect(sentBodies().map((c) => c.path)).toEqual(paths);
    expect(resultOf("janitor.enabled")?.textContent).toBe(`Not changed: ${refusal}`);
    expect(field("janitor.enabled").checked).toBe(true);
  });
});

describe("links, search and drafts", () => {
  it("opens the row an address names, and changes nothing", async () => {
    await open(`/settings?setting=${AUTO}`);
    expect(section()).toBe("Housekeeping");
    await waitFor(() => expect(document.activeElement).toBe(field(AUTO)));
    expect(sentBodies()).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("finds the janitor by search, with its section beside it", async () => {
    await open("/settings");
    fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: "janitor" } });
    const link = within(screen.getByRole("region", { name: "Search results" })).getByRole("link", { name: "Janitor" });
    expect(within(link.closest("li") as HTMLElement).getByText("Housekeeping")).toBeTruthy();
  });

  it("keeps a draft through another section and a search", async () => {
    await open();
    type("snapshots.keepDays", "30");
    await click(sectionLink("Feedback"));
    expect(section()).toBe("Feedback");
    await click(sectionLink("Housekeeping"));
    for (const query of ["merge", ""]) fireEvent.change(screen.getByLabelText("Search settings"), { target: { value: query } });
    expect(field("snapshots.keepDays").value).toBe("30");
    expect(saveOf("snapshots.keepDays")).not.toBeNull();
    expect(sentBodies()).toEqual([]);
  });
});
