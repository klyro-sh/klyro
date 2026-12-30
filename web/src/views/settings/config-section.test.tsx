// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ConfigField, type ConfigView, configCommand, type RemoteView } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { chosen, fill, optionsOf } from "../../test-select";
import { AREAS } from "./areas";
import { settingLabel } from "./SettingRow";
import { flipKey, saveKey, saveOf } from "./test-bar";
import { expectRow } from "./test-row";
import { configView, SETTINGS_VIEW } from "./test-defaults";

configure({ asyncUtilTimeout: 10_000 });

const keysOf = (id: string): readonly string[] => AREAS.find((area) => area.id === id)?.keys ?? [];
const KEYS = keysOf("housekeeping");
const DISPOSABLE = "janitor.disposableIgnored";
const FOLDER = "snapshots.dir";
const CHANNEL = "updates.channel";
const AUTO = "updates.auto";
const FIXES = "selfImprovement.fixes";
const REPO = "selfImprovement.repo";
const MERGES = "selfImprovement.autoMerge";
const SIGNED_MERGES = "selfImprovement.requireSignature";
const GATED_MERGES = "selfImprovement.qualityGate";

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
const part = () => screen.getByRole("heading", { level: 2, name: "Housekeeping", hidden: true }).closest("section") as HTMLElement;
const sentBodies = () => calls.filter((c) => c.body !== undefined);
const sentTo = (path: string) => calls.filter((c) => c.path === path && c.body !== undefined).map((c) => c.body);
const reads = () => calls.filter((c) => c.path === "/api/admin/config" && c.body === undefined).length;
const button = (key: string, name: string) => within(rowOf(key)).getByRole("button", { name, hidden: true }) as HTMLButtonElement;
const resetOf = (key: string) => button(key, `Reset ${settingLabel(key)} to default`);
/** The row's own status line, not the ListField's hidden one. */
const resultOf = (key: string) => rowOf(key).querySelector<HTMLElement>('p.status');
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const press = saveKey;
const field = (key: string) => screen.getByLabelText(settingLabel(key), { selector: ":not([role=group])" }) as HTMLInputElement;
const type = (key: string, value: string) => fill(field(key), value);
const addField = (key: string) => screen.getByLabelText(`Add to ${settingLabel(key)}`) as HTMLInputElement;
function add(key: string, item: string) {
  fill(addField(key), item);
  fireEvent.click(button(key, "Add"));
}
const question = (key: string) => SETTINGS_HELP[key]?.confirm?.text;
const sectionTab = (name: string) => within(screen.getByRole("tablist", { name: "Settings", hidden: true })).getByRole("tab", { name, hidden: true });
const section = () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent;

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
  await screen.findByLabelText("Janitor", { selector: "[role=switch]" });
  return page;
}

const GROUPS = ["Janitor", "Memory digest", "Snapshots", "Updates", "Release reminder", "Stalled sessions", "GitHub reads", "Daily triage"];
const notice = () => part().querySelector("p.notice")?.textContent;
const sent = () => sentBodies().map(({ path, body }) => [path, body]);
/** Opens the page with no passkey registered. */
const openUnsigned = (values: Record<string, string> = {}) => {
  routes["GET /api/admin/remote"] = remoteView(false);
  return open(undefined, configView(values, false));
};

describe("the Housekeeping section", () => {
  it.each(["housekeeping", "feedback"])("shows its groups and a row per key at ?section=%s, with its help, default, Reset and Link", async (id) => {
    await open(`/settings?section=${id}`);
    expect(section()).toBe("Housekeeping");
    expect([...part().querySelectorAll(".setting-block-head > h3")].map((h) => h.textContent)).toEqual(GROUPS);
    expect([...part().querySelectorAll<HTMLElement>("[data-setting]")].map((r) => r.dataset.setting)).toEqual(KEYS);
    for (const key of KEYS) {
      expectRow(rowOf(key), key);
      expect(resetOf(key).disabled, key).toBe(true);
      expect(within(rowOf(key)).getByRole("link", { name: `Link to ${settingLabel(key)}` }).getAttribute("href")).toBe(`/settings?setting=${key}`);
    }
  });

  it("gives no key two rows, a second runtime's setting among them", async () => {
    const view = configView({ runtimes: '{"second":{"kind":"codex"}}' });
    const command: ConfigField = { key: "runtimes.second.command", group: "runtimes", type: "string", nullable: false, value: '"codex"', default: '"codex"', set: false, signed: true };
    await open("/settings?section=advanced", { ...view, fields: [...view.fields, command] });
    const rows = [...document.querySelectorAll<HTMLElement>("[data-setting]:not([data-scope])")].map((row) => row.dataset.setting);
    expect(rows).toContain(command.key);
    expect(rows).toContain("providers.linear");
    expect(rows).not.toContain("runtimes");
    expect(rows.filter((key, i) => rows.indexOf(key) !== i)).toEqual([]);
  });

  it("shows a saved value as text, never as markup", async () => {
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
    expect(within(part()).getByText("Loading…")).toBeTruthy();
    expect(part().querySelector("input, .k-select, button")).toBeNull();
    await answer(configView());
    expect(KEYS.filter((key) => findRow(key) === null)).toEqual([]);
    expect(reads()).toBe(1);
  });

  it("shows the error and no control when the read fails", async () => {
    routes["GET /api/admin/config"] = fail(500, "config.json is broken");
    at("/settings?section=housekeeping");
    render(<App />);
    await screen.findByRole("heading", { name: "Housekeeping" });
    const error = await screen.findByText("config.json is broken");
    expect(error.compareDocumentPosition(screen.getByRole("tablist", { name: "Settings" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(part().querySelector("[role=alert]")).toBeNull();
    expect(part().querySelector("input, .k-select, button")).toBeNull();
  });

  it("gives a key the answer does not hold no row", async () => {
    const view = configView();
    await open(undefined, { ...view, fields: view.fields.filter((f) => f.key !== FOLDER) });
    expect(KEYS.filter((key) => findRow(key) === null)).toEqual([FOLDER]);
  });
});

describe("the passkey notice", () => {
  /** The rows the one notice names: the list alone, so no title is found inside another's. */
  const named = () => notice()?.split(": ")[1]?.split(". ")[0]?.split(", ");

  it("names exactly the rows that need one while none is registered", async () => {
    await openUnsigned();
    expect(part().querySelectorAll("p.notice")).toHaveLength(1);
    expect(named()).toEqual([DISPOSABLE, CHANNEL, AUTO, FIXES, MERGES, SIGNED_MERGES, GATED_MERGES, REPO].map((key) => settingLabel(key)));
    expect(named()?.slice(0, 3)).toEqual(["Disposable ignored files", "What updates follow", "Auto update"]);
    for (const text of ["passkey", "Access on the localhost page", "terminal"]) expect(notice()).toContain(text);
  });

  it("follows the server's signed fields", async () => {
    const view = configView({}, false);
    routes["GET /api/admin/remote"] = remoteView(false);
    await open(undefined, { ...view, fields: view.fields.map((f) => (f.key === "janitor.docker" ? { ...f, signed: true } : f)) });
    expect(named()).toContain("Docker cleanup");
  });

  it("is not there once a passkey is registered", async () => {
    await open();
    expect(notice()).toBeUndefined();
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
    expect(within(rowOf("snapshots.keepDays")).getByText("Range: 1–365")).toBeTruthy();
    type("snapshots.keepDays", "2.5");
    expect(within(rowOf("snapshots.keepDays")).getByText("Must be a whole number from 1 to 365.")).toBeTruthy();
    expect(saveOf("snapshots.keepDays")).toBeNull();
  });

  it("uses a text field for a time and a select for a choice", async () => {
    await open();
    expect(field("memoryDigest.at").type).toBe("text");
    expect(optionsOf(field(FIXES)).map((o) => o.value)).toEqual(["issues", "prs"]);
  });

  it("shows an empty folder as Not set, and sends null when it is emptied", async () => {
    await open(undefined, configView({ [FOLDER]: '"/backups"' }));
    type(FOLDER, "");
    expect(field(FOLDER).placeholder).toBe("Not set");
    await press(FOLDER);
    expect(sentTo("/api/admin/config")).toMatchObject([{ key: FOLDER, value: "null" }]);
    expect(field(FOLDER).value).toBe("");
  });

  it("turns the release reminder off when its repository is cleared", async () => {
    await open(undefined, configView({ "releaseReminder.repo": '"o/r"' }));
    type("releaseReminder.repo", "");
    await press("releaseReminder.repo");
    expect(sentTo("/api/admin/config")).toMatchObject([{ key: "releaseReminder.repo", value: "null" }]);
  });

  it.each([
    [REPO, "klyro", "Must be owner/repo."],
    ["releaseReminder.repo", "klyro", "Must be owner/repo. Clear the field to turn the reminder off."],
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
    await flipKey(AUTO);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(question(AUTO));
    expect(resultOf(AUTO)?.textContent).toMatch(/^Not changed: updates\.auto needs your passkey/);
    expect(saveOf(AUTO)).not.toBeNull();
    expect(sentBodies()).toEqual([]);
  });

  it.each([
    ["watchdog.autoFix", "false", () => flipKey("watchdog.autoFix"), () => expect(field("watchdog.autoFix").checked).toBe(false)],
    ["snapshots.keepDays", "30", () => (type("snapshots.keepDays", "30"), press("snapshots.keepDays")), () => expect(field("snapshots.keepDays").value).toBe("30")],
    [MERGES, "true", () => flipKey(MERGES), () => expect(field(MERGES).checked).toBe(true)],
    [SIGNED_MERGES, "false", () => flipKey(SIGNED_MERGES), () => expect(field(SIGNED_MERGES).checked).toBe(false)],
    [GATED_MERGES, "false", () => flipKey(GATED_MERGES), () => expect(field(GATED_MERGES).checked).toBe(false)],
    [REPO, "o/r", () => (type(REPO, "o/r"), press(REPO)), () => expect(field(REPO).value).toBe("o/r")],
    [FIXES, "prs", () => (type(FIXES, "prs"), press(FIXES)), () => expect(chosen(field(FIXES))).toBe("prs")],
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

  it("shows the server's refusal, and keeps the draft of a switch and of a field", async () => {
    await open();
    routes["POST /api/admin/config"] = fail(409, "the server says no");
    await flipKey("janitor.docker");
    expect(resultOf("janitor.docker")?.textContent).toBe("Not changed: the server says no");
    expect(field("janitor.docker").checked).toBe(false);
    expect(saveOf("janitor.docker")?.disabled).toBe(false);
    type("snapshots.keepDays", "30");
    await press("snapshots.keepDays");
    expect(resultOf("snapshots.keepDays")?.textContent).toBe("Not changed: the server says no");
    expect(field("snapshots.keepDays").value).toBe("30");
    expect(saveOf("snapshots.keepDays")?.disabled).toBe(false);
  });

  it("updates the other rows from a save", async () => {
    await open();
    routes["POST /api/admin/config"] = { command: "x", config: configView({ "selfImprovement.enabled": "false", "snapshots.keepDays": "99" }) };
    await flipKey("selfImprovement.enabled");
    expect(field("selfImprovement.enabled").checked).toBe(false);
    expect(field("snapshots.keepDays").value).toBe("99");
  });
});

describe("the question before a change", () => {
  it.each([
    ["turning auto update on", AUTO, {}, () => flipKey(AUTO)],
    ["the triage's own merges on", MERGES, {}, () => flipKey(MERGES)],
    ["the passkey for the triage's merges off", SIGNED_MERGES, {}, () => flipKey(SIGNED_MERGES)],
    ["the gate of the triage's pull requests off", GATED_MERGES, {}, () => flipKey(GATED_MERGES)],
    ["what the triage does", FIXES, {}, () => (type(FIXES, "prs"), press(FIXES))],
    ["the triage's repository", REPO, {}, () => (type(REPO, "o/r"), press(REPO))],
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
    ["the triage's own merges off", MERGES, "true", "false"],
    ["the passkey for the triage's merges on", SIGNED_MERGES, "false", "true"],
    ["the gate of the triage's pull requests on", GATED_MERGES, "false", "true"],
    ["the janitor off", "janitor.enabled", "true", "false"],
    ["the janitor on", "janitor.enabled", "false", "true"],
  ])("asks nothing before turning %s", async (_, key, saved, value) => {
    await open(undefined, configView({ [key]: saved }));
    await flipKey(key);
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
    await screen.findByLabelText("Janitor", { selector: "[role=switch]" });
  }

  it("changes a key without an assertion while no passkey is registered", async () => {
    await openRemote(false);
    expect(part().textContent).not.toContain("change only on the localhost page");
    await flipKey("janitor.enabled");
    expect(sent()).toEqual([["/api/admin/config", { key: "janitor.enabled", value: "false" }]]);
    expect(resultOf("janitor.enabled")?.textContent).toMatch(/^Ran: /);
  });

  it("asks this device's passkey once one is, and shows the refusal on the row", async () => {
    const refusal = "this page has no passkey of yours; enroll one first";
    routes["POST /api/sign/challenge"] = fail(403, refusal);
    await openRemote(true);
    await flipKey("janitor.enabled");
    expect(sentBodies().map((c) => c.path)).toEqual(["/api/sign/challenge"]);
    expect(resultOf("janitor.enabled")?.textContent).toBe(`Not changed: ${refusal}`);
    expect(saveOf("janitor.enabled")).not.toBeNull();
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
    fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value: "janitor" } });
    const link = within(screen.getByRole("region", { name: "Search results" })).getByRole("link", { name: "Janitor" });
    expect(within(link.closest("li") as HTMLElement).getByText("Housekeeping")).toBeTruthy();
  });

  it("keeps a draft through another section and a search", async () => {
    await open();
    type("snapshots.keepDays", "30");
    await click(sectionTab("Access"));
    expect(section()).toBe("Access");
    await click(sectionTab("Housekeeping"));
    for (const query of ["merge", ""]) fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value: query } });
    expect(field("snapshots.keepDays").value).toBe("30");
    expect(saveOf("snapshots.keepDays")).not.toBeNull();
    expect(sentBodies()).toEqual([]);
  });
});
