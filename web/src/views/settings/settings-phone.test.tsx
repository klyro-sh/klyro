// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RolesView, SettingsView } from "../../../../src/web/shared";
import type { ConfigField, DeviceRow, RemoteView } from "../../../../src/web/shared-admin";
import { App } from "../../App";
import { storeToken } from "../../session";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { stubWidth } from "../../test-media";
import { removePasskey, stubPasskey, stubStorage } from "../../test-passkey";
import { CHOICES, configView, SETTINGS_DEFAULTS } from "./test-defaults";
import { barButton, barError } from "./test-bar";

configure({ asyncUtilTimeout: 10_000 });

const DEVICES = "/api/admin/devices";
const SECTIONS = [
  ["General", "general", "Theme, workers at once, time zone, away hours, providers, push notifications"],
  ["Roles", "roles", "Runtime, model, effort and instructions of each role"],
  ["Tracks", "tracks", "The switches of each track"],
  ["Safety", "safety", "Sandbox, AI runtimes, what Klyro asks you first"],
  ["Housekeeping", "housekeeping", "Clean-up, snapshots, updates, daily triage"],
  ["Access", "access", "Passkey, remote access, signed-in devices"],
  ["History", "history", "What changed, and from where"],
] as const;

const role = { runtime: null, model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES } as const;
const settingsView: SettingsView = {
  settings: {
    maxWorkingSessions: 3,
    timeZone: "UTC",
    awayHours: null,
    manager: role,
    worker: { ...role, small: { model: null, effort: null }, allowPreviewRuntime: false },
    triage: role,
    "track-author": role,
    runtimes: { ids: ["claude-code"], sessionIds: ["claude-code"], roleIds: { manager: ["claude-code"], worker: ["claude-code"], triage: ["claude-code"], "track-author": ["claude-code"] }, helperIds: ["claude-code"], default: "claude-code", blindPick: null },
  },
  tracks: [{ ref: "o/r#1", switches: { ...SETTINGS_DEFAULTS.switches, autoMerge: false }, looser: [] }],
  log: [],
  defaults: SETTINGS_DEFAULTS,
};
const rolesView: RolesView = {
  roles: [{ name: "klyro-lookup", kind: "agent", model: null, shippedModel: "haiku", tools: "Read", choices: { ...CHOICES, acceptsOtherModels: false }, shipped: "You run one lookup.", additions: "" }],
  maxAdditions: 4000,
  passkey: false,
};
const remoteView: RemoteView = { enabled: true, login: "owner@example.com", localUrl: "http://localhost:6767/inbox", httpsPort: 8443, keys: [], passkey: { registered: false }, full: true };
const device = (id: string, current: boolean): DeviceRow => ({ id, kind: "local-browser", label: id, enrolledAt: "2026-12-14T10:00:00.000Z", lastSeenAt: "2026-12-14T10:00:00.000Z", sessions: 1, current });

let calls: Call[];
let routes: Record<string, unknown>;
let confirm: ReturnType<typeof vi.fn>;
let scrolledTo: Element[];
/** The tab's history, as in inbox.test.tsx: happy-dom's own back() reloads the page. */
let entries: Array<{ address: string; state: unknown }>;
let current: number;
let toTop: ReturnType<typeof vi.fn>;
let resize: (narrow: boolean) => void;
const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

const here = () => location.pathname + location.search;

/** What the browser does on Back and Forward: the entry's address and state first, then popstate. */
function travel(by: number): void {
  const entry = entries[current + by];
  if (entry === undefined) throw new Error("no entry to go to");
  current += by;
  queueMicrotask(() => {
    history.replaceState(entry.state, "", entry.address);
    dispatchEvent(new PopStateEvent("popstate", { state: entry.state }));
  });
}

beforeEach(() => {
  calls = [];
  routes = {
    "GET /api/settings": settingsView,
    "GET /api/roles": rolesView,
    "GET /api/admin/config": configView(),
    "GET /api/admin/remote": remoteView,
    "GET /api/admin/linear-key": { status: { state: "none" }, tracker: "github", tracks: [] },
    "GET /api/identity": { signIn: true, passkey: true, signedIn: true, recovery: "How to get back in." },
    [`GET ${DEVICES}`]: { devices: [device("Mac", true), device("Phone", false)] },
  };
  stubStorage();
  stubFetch(
    () => routes,
    () => calls,
  );
  stubPasskey();
  storeToken("fake-test-token");
  confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  scrolledTo = [];
  Object.defineProperty(Element.prototype, "scrollIntoView", { value(this: Element) { scrolledTo.push(this); }, configurable: true, writable: true });
  toTop = vi.fn();
  vi.stubGlobal("scrollTo", toTop);
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  vi.spyOn(history, "pushState").mockImplementation((state, unused, url) => {
    push(state, unused, url);
    entries = [...entries.slice(0, current + 1), { address: here(), state }];
    current = entries.length - 1;
  });
  vi.spyOn(history, "replaceState").mockImplementation((state, unused, url) => {
    replace(state, unused, url);
    entries[current] = { address: here(), state };
  });
  vi.spyOn(history, "back").mockImplementation(() => travel(-1));
  vi.spyOn(history, "length", "get").mockImplementation(() => entries.length);
});

afterEach(() => {
  cleanup();
  removePasskey();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (original === undefined) Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  else Object.defineProperty(Element.prototype, "scrollIntoView", original);
});

/** Loads the page at an address, after another page, and waits for its first answers. */
async function load(address: string, { narrow = true, state = null }: { narrow?: boolean; state?: unknown } = {}) {
  resize = stubWidth(narrow);
  entries = [{ address: "/more", state: null }, { address, state }];
  current = 1;
  history.replaceState(state, "", address);
  render(<App />);
  await screen.findByLabelText("klyro-lookup Model");
  await screen.findByLabelText("Session sandbox");
  await screen.findByRole("heading", { name: "Remote access", level: 2, hidden: true });
}
const setWidth = (narrow: boolean) => act(async () => resize(narrow));
const travelled = (by: number) => act(async () => travel(by));
const title = () => screen.getByRole("heading", { level: 1 }).textContent;
const row = (name: string) => screen.getByRole("link", { name: (text) => text.startsWith(`${name} `) });
const backButton = () => screen.getByRole("button", { name: "Back" });
const search = () => screen.getByLabelText("Find a setting") as HTMLInputElement;
const tap = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const press = () => tap(backButton());
const focused = () => document.activeElement;
const settingLink = (name: string) => screen.getByRole("link", { name: `Link to ${name}` });
const result = (query: string, name: string) => {
  fireEvent.change(search(), { target: { value: query } });
  return within(screen.getByRole("region", { name: "Search results" })).getByRole("link", { name });
};
const zone = () => screen.getByLabelText("Time zone") as HTMLInputElement;
const changedNothing = () => {
  expect(calls.filter((c) => c.body !== undefined)).toEqual([]);
  expect(confirm).not.toHaveBeenCalled();
};
const expectList = () => {
  expect(title()).toBe("Settings");
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  expect(document.querySelectorAll(".setting-sections > a")).toHaveLength(SECTIONS.length);
  expect(document.querySelector(".k-tabs")!.closest("[hidden]")).not.toBeNull();
};
const expectSection = (name: string) => {
  expect(title()).toBe(name);
  expect(screen.getAllByRole("heading", { name })).toHaveLength(1);
  expect(backButton()).toBeTruthy();
  expect(screen.queryByRole("tab", { hidden: true })).toBeNull();
  expect(screen.queryByLabelText("Find a setting")).toBeNull();
  expect(document.querySelector(".setting-sections")).toBeNull();
  expect([...document.querySelectorAll<HTMLElement>(".settings-body > div")].filter((div) => !div.hidden)).toHaveLength(1);
};

describe("Settings on a phone", () => {
  it.each(["/settings", "/settings?section=nope", "/settings?setting=nope"])("lists the seven sections at %s, and shows no tab and no setting", async (address) => {
    await load(address);
    expectList();
    const links = [...document.querySelectorAll(".setting-sections > a")];
    expect(links.map((a) => [a.querySelector(".k-link-row-label")?.textContent, a.getAttribute("href"), a.querySelector(".k-link-row-value")?.textContent])).toEqual(SECTIONS.map(([name, id, holds]) => [name, `/settings?section=${id}`, holds]));
    expect(search()).toBeTruthy();
    expect(screen.queryByRole("tab", { hidden: true })).toBeNull();
    for (const control of ["textbox", "spinbutton", "combobox", "checkbox", "switch"]) expect(screen.queryAllByRole(control), control).toEqual([]);
    expect(calls.some((c) => c.path === DEVICES)).toBe(false);
    expect(focused()).toBe(document.body);
    changedNothing();
  });

  it.each(SECTIONS)("opens %s from its row", async (name, id) => {
    await load("/settings");
    await tap(row(name));
    expectSection(name);
    expect(here()).toBe(`/settings?section=${id}`);
    expect(focused()).toBe(backButton());
    expect(toTop).toHaveBeenLastCalledWith(0, 0);
    if (name === "Access") expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(expect.arrayContaining(["Passkey", "Remote access", "Access settings"]));
    else expect(screen.getByRole("region", { name })).toBeTruthy();
    changedNothing();
  });

  it("opens Housekeeping at the old address of Feedback", async () => {
    await load("/settings?section=feedback");
    expectSection("Housekeeping");
  });

  it.each([
    ["a row", () => row("Tracks")],
    ["a search result", () => result("merge", "Auto merge")],
  ])("goes back from what %s opened, with Back and with the browser's", async (_, link) => {
    await load("/settings");
    for (const goBack of [press, () => travelled(-1)]) {
      vi.mocked(history.back).mockClear();
      vi.mocked(history.pushState).mockClear();
      await tap(link());
      expectSection("Tracks");
      expect(history.pushState).toHaveBeenCalledOnce();
      expect(entries).toHaveLength(3);
      await goBack();
      expect(vi.mocked(history.back).mock.calls).toHaveLength(goBack === press ? 1 : 0);
      expectList();
      expect(search().value).toBe("");
      expect(focused()).toBe(row("Tracks"));
      expect(scrolledTo.at(-1)).toBe(row("Tracks"));
      expect(current).toBe(1);
    }
    changedNothing();
  });

  it("puts the list in place of a section the page was loaded at", async () => {
    await load("/settings?section=tracks");
    expectSection("Tracks");
    expect(focused()).toBe(document.body);
    await press();
    expectList();
    expect(focused()).toBe(row("Tracks"));
    expect(history.back).not.toHaveBeenCalled();
    expect(here()).toBe("/settings");
    expect(entries).toEqual([{ address: "/more", state: null }, { address: "/settings", state: null }]);
  });

  it("goes back in the history from a marked entry after a reload, but not in a tab with no other entry", async () => {
    await load("/settings");
    await tap(row("Tracks"));
    const { state } = entries[2]!;
    cleanup();
    render(<App />);
    await screen.findByRole("button", { name: "Back" });
    await press();
    expect(history.back).toHaveBeenCalledOnce();
    cleanup();
    vi.mocked(history.back).mockClear();
    entries = [{ address: "/settings?section=tracks", state }];
    current = 0;
    history.replaceState(state, "", "/settings?section=tracks");
    render(<App />);
    await screen.findByRole("button", { name: "Back" });
    await press();
    expect(history.back).not.toHaveBeenCalled();
    expect(entries).toEqual([{ address: "/settings", state: null }]);
  });

  it.each([["a text", "klyroSettingsSection"], ["another's mark", { klyroChosen: true }], ["a mark that is not true", { klyroSettingsSection: "yes" }]])("takes %s in the entry for no mark", async (_, state) => {
    await load("/settings?section=tracks", { state });
    await press();
    expect(history.back).not.toHaveBeenCalled();
    expect(here()).toBe("/settings");
  });

  it("leads to the list with one Back after a link inside a section", async () => {
    await load("/settings");
    await tap(row("Tracks"));
    await tap(settingLink("o/r#1 Auto merge"));
    expect(here()).toBe("/settings?setting=track.autoMerge&in=o%2Fr%231");
    expect(focused()).toBe(screen.getByLabelText("o/r#1 Auto merge"));
    await press();
    expectList();
    expect(focused()).toBe(row("Tracks"));
    changedNothing();
  });

  it("leads to the list with one Back after a link from Safety to a role", async () => {
    // A second runtime that a role names: Safety links to that role from the runtime's Remove.
    const config = configView({ runtimes: '{"cx":{"kind":"codex"}}' });
    const named: ConfigField = { key: "sessions.worker.runtime", group: "sessions", type: "string", nullable: true, value: '"cx"', set: true, signed: true };
    routes["GET /api/admin/config"] = { ...config, fields: [...config.fields, named] };
    await load("/settings");
    await tap(row("Safety"));
    const link = [...document.querySelectorAll<HTMLAnchorElement>(".setting-remove a")].find((a) => a.getAttribute("href") === "/settings?setting=sessions.worker.runtime");
    expect(link).toBeDefined();
    await tap(link!);
    expectSection("Roles");
    expect(entries).toHaveLength(3);
    await press();
    expectList();
    expect(focused()).toBe(row("Roles"));
  });

  it("goes back once for two quick presses", async () => {
    await load("/settings");
    await tap(row("Tracks"));
    const button = backButton();
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(history.back).toHaveBeenCalledOnce();
    expect(current).toBe(1);
    expectList();
  });

  it("puts the list in place of a marked section when the browser has nothing to go back to", async () => {
    await load("/settings");
    await tap(row("Tracks"));
    vi.mocked(history.back).mockImplementationOnce(() => undefined);
    vi.useFakeTimers();
    try {
      fireEvent.click(backButton());
      act(() => void vi.advanceTimersByTime(999));
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Tracks");
      act(() => void vi.advanceTimersByTime(1));
    } finally {
      vi.useRealTimers();
    }
    expectList();
    expect(focused()).toBe(row("Tracks"));
    expect(history.state).toBeNull();
    // The rows work again.
    await tap(row("Roles"));
    expect(focused()).toBe(backButton());
  });

  it("opens a section again with Forward, with the focus on Back", async () => {
    await load("/settings");
    await tap(row("Tracks"));
    await press();
    toTop.mockClear();
    await travelled(1);
    expectSection("Tracks");
    expect(focused()).toBe(backButton());
    expect(toTop).toHaveBeenCalledWith(0, 0);
    // Once more in the next frame: the browser restores the entry's own scroll after popstate.
    await waitFor(() => expect(toTop).toHaveBeenCalledTimes(2));
  });

  it("focuses Back when the browser returns from another place to a section", async () => {
    await load("/settings");
    await tap(row("Tracks"));
    await tap(within(screen.getByRole("navigation", { name: "Views" })).getByRole("link", { name: /^More/ }));
    expect(here()).toBe("/more");
    await travelled(-1);
    expectSection("Tracks");
    expect(focused()).toBe(backButton());
  });

  it("shows the list after a marked section, another tab in a wide window, and a phone again", async () => {
    await load("/settings");
    await tap(row("Tracks"));
    await setWidth(false);
    await tap(screen.getByRole("tab", { name: "Roles" }));
    expect(entries.at(-1)).toEqual({ address: "/settings?section=roles", state: null });
    await setWidth(true);
    expectSection("Roles");
    await press();
    expect(history.back).not.toHaveBeenCalled();
    expectList();
    expect(focused()).toBe(row("Roles"));
  });

  it.each([
    ["/settings?setting=maxWorkingSessions", "General", "Most workers at once"],
    ["/settings?setting=track.autoMerge&in=o%2Fr%231", "Tracks", "o/r#1 Auto merge"],
  ])("opens %s at its row, and changes nothing", async (address, name, label) => {
    await load(address);
    expectSection(name);
    expect(focused()).toBe(screen.getByLabelText(label));
    changedNothing();
  });

  it("holds the focus on Back until a row that loads late is there", async () => {
    let answer: (view: RolesView) => void = () => {};
    const held = new Promise<RolesView>((resolve) => (answer = resolve));
    routes["GET /api/roles"] = () => held;
    resize = stubWidth(true);
    entries = [{ address: "/settings", state: null }];
    current = 0;
    at("/settings");
    render(<App />);
    await screen.findByLabelText("Find a setting");
    await tap(result("sessions.agents", "Helper agent models"));
    expectSection("Roles");
    expect(focused()).toBe(backButton());
    expect(toTop).toHaveBeenLastCalledWith(0, 0);
    await act(async () => answer(rolesView));
    await waitFor(() => expect(focused()).toBe(screen.getByLabelText("klyro-lookup Model")));
    changedNothing();
  });

  /** General shows with its part Config file open, scrolled to and focused, and the file in it closed. */
  const expectPart = () => {
    expectSection("General");
    const summary = screen.getByText("Config file", { selector: "summary" });
    const part = summary.parentElement as HTMLDetailsElement;
    expect(part.open).toBe(true);
    expect([...part.querySelectorAll("details")].map((d) => d.open)).toEqual([false, false]);
    expect(focused()).toBe(summary);
    expect(scrolledTo.at(-1)).toBe(summary);
  };
  const expectBackOnGeneral = () => {
    expectList();
    expect(focused()).toBe(row("General"));
    expect(scrolledTo.at(-1)).toBe(row("General"));
    changedNothing();
  };

  it.each([
    ["the page's Back", press],
    ["the browser's", () => travelled(-1)],
  ])("opens the part Config file of General from a search result, and leads to the list with %s", async (_, goBack) => {
    await load("/settings");
    await tap(result("runtimes", "Runtimes"));
    expectPart();
    expect(here()).toBe("/settings?section=advanced");
    await goBack();
    expectBackOnGeneral();
    // Forward, and once more in the next frame.
    scrolledTo = [];
    await travelled(1);
    expectPart();
    await waitFor(() => expect(scrolledTo).toHaveLength(2));
    expect(new Set(scrolledTo).size).toBe(1);
  });

  it("opens the part at its address, and Back puts the list in its place", async () => {
    await load("/settings?section=advanced");
    expectPart();
    await press();
    expectBackOnGeneral();
    expect(here()).toBe("/settings");
  });

  it("opens the part at the address a link from Health has, which loads the page", async () => {
    const fix = { kind: "page", page: "/settings", setting: "runtimes", label: "Open runtimes", command: "klyro config explain runtimes" };
    const health = { at: new Date().toISOString(), passkey: false, checks: [{ name: "disk", status: "warn", detail: "d", fixes: [fix] }], fixes: [], signals: [] };
    Object.assign(routes, { "GET /api/health": health, "GET /api/health?refresh=1": health, "GET /api/health/jobs": {} });
    resize = stubWidth(true);
    entries = [{ address: "/system?tab=health", state: null }];
    current = 0;
    at("/system?tab=health");
    render(<App />);
    const href = (await screen.findByRole("link", { name: "Open runtimes", hidden: true })).getAttribute("href")!;
    cleanup();
    await load(href);
    expectPart();
    await press();
    expectBackOnGeneral();
  });

  it("shows an error of the config once, above the list, in a section and over the results of a search", async () => {
    await load("/settings");
    routes["GET /api/admin/config"] = fail(500, "config.json is broken");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    const error = () => screen.getByText("Could not load the settings").closest<HTMLElement>("[role=alert]")!;
    const once = () => expect(error().textContent).toBe("Could not load the settingsconfig.json is broken");
    once();
    expectList();
    expect(error().compareDocumentPosition(row("General")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    result("merge", "Auto merge");
    once();
    fireEvent.change(search(), { target: { value: "" } });
    for (const [name] of SECTIONS) {
      await tap(row(name));
      once();
      await press();
    }
  });

  it("focuses Back for Forward to a track that is gone", async () => {
    await load("/settings");
    await tap(row("General"));
    await press();
    entries.push({ address: "/settings?setting=track.autoMerge&in=o%2Fr%239", state: null });
    current = entries.length - 2;
    await travelled(1);
    expectSection("Tracks");
    expect(focused()).toBe(backButton());
  });

  it("keeps a draft and its field through every move, and sends and asks nothing", async () => {
    await load("/settings?setting=timeZone");
    const input = zone();
    expect(focused()).toBe(input);
    fireEvent.change(input, { target: { value: "Europe/So" } });
    const kept = () => {
      expect(screen.getByLabelText("Time zone")).toBe(input);
      expect(input.value).toBe("Europe/So");
      changedNothing();
    };
    await setWidth(false);
    kept();
    await setWidth(true);
    kept();
    await press();
    kept();
    await tap(row("General"));
    kept();
    await travelled(-1);
    kept();
    await tap(result("merge", "Auto merge"));
    kept();
    await press();
    await tap(row("General"));
    kept();
    expect(input.closest("[hidden]")).toBeNull();
  });

  describe("when the width changes", () => {
    it("keeps an open section, and adds no entry", async () => {
      await load("/settings");
      await tap(row("Tracks"));
      await setWidth(false);
      expect(title()).toBe("Settings");
      expect(screen.getByRole("tab", { selected: true }).textContent).toBe("Tracks");
      // Back is gone.
      expect(focused()).toBe(screen.getByRole("tab", { name: "Tracks" }));
      await setWidth(true);
      expectSection("Tracks");
      expect(focused()).toBe(screen.getByRole("heading", { level: 1 }));
      expect([entries.length, here()]).toEqual([3, "/settings?section=tracks"]);
    });

    it("shows General for the list, and the list again", async () => {
      await load("/settings");
      act(() => row("Tracks").focus());
      await setWidth(false);
      expect(screen.getByRole("tab", { selected: true }).textContent).toBe("General");
      expect(focused()).toBe(screen.getByRole("tab", { name: "General" }));
      act(() => zone().focus());
      await setWidth(true);
      expectList();
      // Still on the page, but inside what is hidden now.
      expect(focused()).toBe(screen.getByRole("heading", { level: 1 }));
      expect([entries.length, here()]).toEqual([2, "/settings"]);
    });

    it("leaves the focus on what still shows", async () => {
      await load("/settings");
      const find = search();
      act(() => find.focus());
      await setWidth(false);
      expect(focused()).toBe(find);
      await setWidth(true);
      expect(focused()).toBe(find);
      await tap(row("General"));
      act(() => zone().focus());
      await setWidth(false);
      expect(focused()).toBe(zone());
    });

    it("does not let a query from above 720px hide an open section, and has it again after", async () => {
      await load("/settings?section=tracks", { narrow: false });
      result("merge", "Auto merge");
      await setWidth(true);
      expectSection("Tracks");
      expect(screen.queryByRole("region", { name: "Search results" })).toBeNull();
      act(() => backButton().focus());
      await setWidth(false);
      // The results hide the tabs.
      expect(focused()).toBe(screen.getByRole("heading", { level: 1 }));
      expect(search().value).toBe("merge");
      expect(screen.getByRole("region", { name: "Search results" })).toBeTruthy();
    });
  });

  it("shows Back, the section's name and the error when the settings cannot be read, and Back to a list with no rows", async () => {
    let refuse: () => void = () => {};
    const held = new Promise<never>((_, reject) => (refuse = () => reject(new Error("config.json is broken"))));
    routes["GET /api/settings"] = () => held;
    resize = stubWidth(true);
    entries = [{ address: "/settings?section=tracks", state: null }];
    current = 0;
    at("/settings?section=tracks");
    render(<App />);
    // Both are there before the first answer.
    expect((await screen.findByRole("button", { name: "Back" })).textContent).toBe("Back");
    expect(title()).toBe("Tracks");
    await act(async () => refuse());
    expect(await screen.findByText("config.json is broken")).toBeTruthy();
    await press();
    expect(title()).toBe("Settings");
    expect(focused()).toBe(screen.getByRole("heading", { level: 1 }));
    expect(screen.getByText("config.json is broken")).toBeTruthy();
    // Rows that come later leave the focus where it is.
    routes["GET /api/settings"] = settingsView;
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(row("Tracks")).toBeTruthy());
    expect(focused()).toBe(screen.getByRole("heading", { level: 1 }));
  });

  it("says what a save did in the section, and also once the owner went back", async () => {
    let answer: () => void = () => {};
    routes["POST /api/settings"] = () => ({ command: "klyro config set timeZone Europe/Sofia", settings: settingsView });
    await load("/settings");
    await tap(row("General"));
    const save = async (value: string) => {
      fireEvent.change(zone(), { target: { value } });
      await tap(barButton("Save"));
    };
    const said = () => zone().closest("[data-setting]")?.querySelector("p.status")?.textContent;
    await save("Europe/Sofia");
    expect(said()).toBe("Ran: klyro config set timeZone Europe/Sofia");
    await press();
    expect(said()).toBe("Ran: klyro config set timeZone Europe/Sofia");

    await tap(row("General"));
    const held = new Promise<void>((resolve) => (answer = resolve));
    routes["POST /api/settings"] = () => held.then(() => Promise.reject(new Error("the config is locked")));
    await save("Europe/Rome");
    await press();
    expectList();
    await act(async () => answer());
    expect(barError()).toBe("Not changed: the config is locked");
    expect(said()).toBe("Not changed: the config is locked");
  });
});

describe("Settings above 720px", () => {
  it("keeps what the signed-in devices said through a search, and reads them once", async () => {
    routes[`POST ${DEVICES}`] = { devices: [device("Mac", true)] };
    await load("/settings?section=access", { narrow: false });
    await screen.findByRole("list", { name: "Signed-in devices" });
    await tap(screen.getByRole("button", { name: "Revoke Phone" }));
    await tap(within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke" }));
    expect(await screen.findByText("Revoked Phone.")).toBeTruthy();
    const reads = () => calls.filter((c) => c.path === DEVICES && c.body === undefined).length;
    const before = reads();
    result("merge", "Auto merge");
    fireEvent.change(search(), { target: { value: "" } });
    await act(async () => {});
    expect(screen.getByText("Revoked Phone.")).toBeTruthy();
    expect(reads()).toBe(before);
  });
});
