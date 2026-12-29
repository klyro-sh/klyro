// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RolesView, SettingsView } from "../../../../src/web/shared";
import type { ConfigField, ConfigView, RemoteView } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { areaOf, AREAS, settingHref, SHOWN_ONLY } from "./areas";
import { BLIND_PICK_MODEL, CHOICES, configView, helperRoles, SETTINGS_DEFAULTS } from "./test-defaults";
import { at, type Call, fail, stubFetch } from "../../test-fetch";
import { confirmed, settingLabel } from "./SettingRow";
import { CHANGED, expectRow } from "./test-row";
import { barCommand, barLine, flipLabel, saveLabel, saveOfLabel } from "./test-bar";

configure({ asyncUtilTimeout: 10_000 });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  calls = [];
  routes = {};
  stubFetch(
    () => routes,
    () => calls,
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "credentials");
});

const SWITCHES = SETTINGS_DEFAULTS.switches;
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
  tracks: [{ ref: "o/r#1", switches: SWITCHES, looser: [] }],
  log: [],
  defaults: SETTINGS_DEFAULTS,
};
const rolesView: RolesView = {
  roles: [{ name: "klyro-lookup", kind: "agent", model: null, shippedModel: "haiku", tools: "Read", choices: { ...CHOICES, acceptsOtherModels: false }, shipped: "You run one lookup.", additions: "" }],
  maxAdditions: 4000,
  passkey: false,
};
const remoteView = (registered: boolean): RemoteView => ({
  enabled: true,
  login: "owner@example.com",
  localUrl: "http://localhost:6767/inbox",
  httpsPort: 8443,
  keys: [],
  passkey: { registered },
  full: true,
});

const withSettings = (settings: Partial<SettingsView["settings"]>, switches: Partial<typeof SWITCHES> = {}): SettingsView => ({
  ...settingsView,
  settings: { ...settingsView.settings, ...settings },
  tracks: [{ ref: "o/r#1", switches: { ...SWITCHES, ...switches }, looser: [] }],
});
const rowOf = (label: string) => (screen.getByLabelText(label) as HTMLElement).closest("[data-setting]") as HTMLElement;
const sentBodies = () => calls.filter((c) => c.body !== undefined);
const posted = (path: string) => calls.filter((c) => c.path === path && c.body !== undefined).map((c) => c.body);

function signing() {
  vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
  Object.defineProperty(navigator, "credentials", { value: { get: vi.fn(async () => ({ toJSON: () => ({ id: "cred" }) })) }, configurable: true });
}

describe("Settings rows", () => {
  it("gives every key of every area a row under its own tab, with its help, default and Reset", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/roles"] = { ...rolesView, roles: [...rolesView.roles, ...helperRoles()] };
    const config = configView();
    routes["GET /api/admin/config"] = { ...config, fields: [...config.fields, BLIND_PICK_MODEL] };
    render(<App />);
    await screen.findByLabelText("klyro-lookup Model");
    await screen.findByLabelText("Session sandbox");
    for (const area of AREAS) {
      fireEvent.click(screen.getByRole("tab", { name: area.label }));
      for (const key of area.keys) {
        const row = document.querySelector<HTMLElement>(`[data-setting="${key}"]`);
        expect(row, key).not.toBeNull();
        expect(row!.closest<HTMLElement>(".settings-body > div")?.hidden, key).toBe(false);
        const name = key === "sessions.agents" ? "Model" : key.startsWith("sessions.agentRuntimes.") ? "Runtime" : undefined;
        expectRow(row!, key, name === undefined ? {} : { name });
        if (!SHOWN_ONLY.has(key) && !["awayHours", "providers.linear"].includes(key)) within(row!).getAllByLabelText(settingLabel(key, row!.dataset.scope));
      }
    }
  });

  it("marks a changed setting, and Reset saves its default", async () => {
    at("/settings");
    routes["GET /api/settings"] = withSettings({ maxWorkingSessions: 5 });
    routes["POST /api/settings"] = () => ({ command: "klyro config set maxWorkingSessions 3", settings: settingsView });
    render(<App />);
    await screen.findByLabelText("Most workers at once");
    const row = rowOf("Most workers at once");
    expect(within(row).getByText(CHANGED)).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Reset Most workers at once to default" }));
    expect(barCommand()).toBe("klyro config set maxWorkingSessions 3");
    await saveLabel("Most workers at once");
    expect(posted("/api/settings")).toEqual([{ kind: "config", key: "maxWorkingSessions", value: "3" }]);
  });

  it("shows no changed mark and a disabled Reset on a setting at its default", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    render(<App />);
    await screen.findByLabelText("Most workers at once");
    const row = rowOf("Most workers at once");
    expect(within(row).queryByText(CHANGED)).toBeNull();
    expect((within(row).getByRole("button", { name: "Reset Most workers at once to default" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("marks a gate looser than its default, with what loosens it", async () => {
    const badge = async (from: "gates" | "track") => {
      at("/settings?section=tracks");
      routes["GET /api/settings"] = { ...settingsView, tracks: [{ ref: "o/r#1", switches: { ...SWITCHES, autoMerge: true }, looser: [{ name: "autoMerge", from }] }] };
      render(<App />);
      const label = settingLabel("track.autoMerge", "o/r#1");
      await screen.findByLabelText(label);
      const marked = screen.getAllByText(/looser than default/);
      expect(marked).toHaveLength(1);
      expect(rowOf(label).contains(marked[0]!)).toBe(true);
      cleanup();
      return marked[0]!.textContent;
    };
    expect(await badge("gates")).toBe("looser than default, from gates.autoMerge");
    expect(await badge("track")).toBe("looser than default, set on this track");
  });

  it("shows why a value is refused, offers no Save, and sends nothing", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/roles"] = rolesView;
    render(<App />);
    await screen.findByLabelText("Most workers at once");
    for (const [label, value, message] of [
      ["Most workers at once", "21", "Must be a whole number from 1 to 20."],
      ["Most workers at once", "0", "Must be a whole number from 1 to 20."],
      ["Most workers at once", "05", "Must be a whole number from 1 to 20."],
      ["Time zone", "Mars/Base", "Must be an IANA time zone such as Europe/Sofia."],
      ["Manager auto-compact point", "0", "Must be a whole number from 1 to 100."],
      ["o/r#1 Ready floor", "51", "Must be a whole number from 0 to 50."],
    ] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      const row = rowOf(label);
      expect(within(row).getByText(message), `${label} ${value}`).toBeTruthy();
      expect(saveOfLabel(label), `${label} ${value}`).toBeNull();
    }
    expect(sentBodies()).toEqual([]);
  });

  it("refuses away hours that are not 24-hour times", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    render(<App />);
    fireEvent.click(await screen.findByLabelText("Away hours"));
    fireEvent.change(screen.getByLabelText("Away from"), { target: { value: "25:00" } });
    const row = rowOf("Away hours");
    expect(within(row).getByText("Must be a 24-hour time such as 23:00.")).toBeTruthy();
    expect(saveOfLabel("Away hours")).toBeNull();
  });

  it("marks only the away-hours field that is wrong", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    render(<App />);
    fireEvent.click(await screen.findByLabelText("Away hours"));
    fireEvent.change(screen.getByLabelText("Away until"), { target: { value: "" } });
    expect(screen.getByLabelText("Away until").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("Away from").getAttribute("aria-invalid")).toBeNull();
    expect(saveOfLabel("Away hours")).toBeNull();
  });

  it("saves an empty auto-compact point as null", async () => {
    at("/settings?section=roles");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro config set sessions.manager.autoCompactPercent null", settings: settingsView });
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Manager auto-compact point"), { target: { value: "" } });
    await saveLabel("Manager auto-compact point");
    expect(posted("/api/settings")).toEqual([{ kind: "config", key: "sessions.manager.autoCompactPercent", value: "null" }]);
  });
});

describe("Settings switches", () => {
  it("shows in the bar the command a switch runs once it is pressed", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = withSettings({}, { autoMerge: true });
    render(<App />);
    await screen.findByLabelText("o/r#1 Auto merge");
    for (const [label, name] of [["o/r#1 Auto merge", "autoMerge"], ["o/r#1 Quality gate", "qualityGate"]] as const) {
      fireEvent.click(screen.getByLabelText(label));
      expect([barLine(), barCommand()]).toEqual([`${label}: On to Off`, `klyro track set o/r#1 ${name} false`]);
    }
    expect(sentBodies()).toEqual([]);
  });
});

describe("Settings risk confirmation", () => {
  it("asks the catalogue's question with no prefix when the row has no scope", () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    expect(confirmed("track.autoMerge", "true")).toBe(true);
    expect(confirm).toHaveBeenCalledWith(SETTINGS_HELP["track.autoMerge"]?.confirm?.text);
    expect(confirmed("track.autoMerge", "false")).toBe(true);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it("sends nothing and leaves the change in the bar when the owner declines auto merge", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = remoteView(true);
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    await screen.findByLabelText("o/r#1 Auto merge");
    await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/remote")).toBe(true));
    await flipLabel("o/r#1 Auto merge");
    expect(confirm).toHaveBeenCalledWith(`o/r#1: ${SETTINGS_HELP["track.autoMerge"]?.confirm?.text}`);
    expect(sentBodies()).toEqual([]);
    expect(calls.some((c) => c.path === "/api/admin/sign")).toBe(false);
    expect(saveOfLabel("o/r#1 Auto merge")).not.toBeNull();
  });

  it("signs turning the quality gate off with the local passkey, and sends nothing when that is refused", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = remoteView(true);
    routes["POST /api/admin/sign"] = fail(403, "refused");
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    await screen.findByLabelText("o/r#1 Quality gate");
    await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/remote")).toBe(true));
    await act(async () => {});
    await flipLabel("o/r#1 Quality gate");
    expect(posted("/api/admin/sign")).toEqual([{ action: { kind: "switch", track: "o/r#1", name: "qualityGate", value: "false" } }]);
    expect(await within(rowOf("o/r#1 Quality gate")).findByText(/^Not changed:/, { selector: "p.status" })).toBeTruthy();
    expect(posted("/api/settings")).toEqual([]);
  });

  it("asks before Reset loosens a switch, and signs it once the owner agrees", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = withSettings({}, { scenarioBeforeMerge: true });
    routes["GET /api/admin/remote"] = remoteView(true);
    routes["POST /api/admin/sign"] = { challenge: "abc" };
    routes["POST /api/settings"] = () => ({ command: "klyro track set o/r#1 scenarioBeforeMerge false", settings: settingsView });
    signing();
    let answer = false;
    const confirm = vi.fn(() => answer);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    await screen.findByLabelText("o/r#1 Scenario before merge");
    await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/remote")).toBe(true));
    await act(async () => {});
    const reset = within(rowOf("o/r#1 Scenario before merge")).getByRole("button", { name: "Reset o/r#1 Scenario before merge to default" });
    await act(async () => fireEvent.click(reset));
    expect(confirm).not.toHaveBeenCalled();
    await saveLabel("o/r#1 Scenario before merge");
    expect(confirm).toHaveBeenCalledWith(`o/r#1: ${SETTINGS_HELP["track.scenarioBeforeMerge"]?.confirm?.text}`);
    expect(sentBodies()).toEqual([]);

    answer = true;
    await saveLabel("o/r#1 Scenario before merge");
    await waitFor(() => expect(posted("/api/settings")).toHaveLength(1));
    expect(posted("/api/admin/sign")).toEqual([{ action: { kind: "switch", track: "o/r#1", name: "scenarioBeforeMerge", value: "false" } }]);
    const order = calls.filter((c) => c.body !== undefined).map((c) => c.path);
    expect(order.indexOf("/api/admin/sign")).toBeLessThan(order.indexOf("/api/settings"));
    expect(posted("/api/settings")[0]).toMatchObject({ kind: "switch", track: "o/r#1", name: "scenarioBeforeMerge", value: "false", assertion: { id: "cred" } });
  });
});

describe("Settings over Tailscale", () => {
  beforeEach(() => {
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
  });

  it("signs a Reset with a remote passkey, and sends nothing when the challenge fails", async () => {
    at("/settings");
    routes["GET /api/settings"] = withSettings({ timeZone: "Europe/London" });
    routes["POST /api/sign/challenge"] = fail(500, "no challenge");
    render(<App remote />);
    await screen.findByLabelText("Time zone");
    const row = rowOf("Time zone");
    fireEvent.click(within(row).getByRole("button", { name: "Reset Time zone to default" }));
    await saveLabel("Time zone");
    expect(posted("/api/sign/challenge")).toEqual([{ action: { kind: "settings", change: { kind: "config", key: "timeZone", value: "UTC" } } }]);
    expect(await screen.findByText(/^Not changed:/, { selector: ".setting-row .status" })).toBeTruthy();
    expect(posted("/api/settings")).toEqual([]);
    expect(calls.some((c) => c.path === "/api/admin/sign")).toBe(false);
  });

  it("sends nothing when the owner cancels turning auto merge on", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = settingsView;
    vi.stubGlobal("confirm", vi.fn(() => false));
    render(<App remote />);
    // Found before act(): act holds back renders until it ends, so a find inside it never sees the page.
    const box = await screen.findByLabelText("o/r#1 Auto merge");
    await act(async () => fireEvent.click(box));
    expect(calls.some((c) => c.path === "/api/sign/challenge")).toBe(false);
    expect(posted("/api/settings")).toEqual([]);
  });
});

describe("Settings links and search", () => {
  const AUTO_MERGE = "/settings?setting=track.autoMerge&in=o%2Fr%231";
  const autoMergeOff: SettingsView = {
    ...settingsView,
    tracks: ["o/r#1", "o/r#2"].map((ref) => ({ ref, switches: { ...SWITCHES, autoMerge: false }, looser: [] })),
  };
  let scrolled: ReturnType<typeof vi.fn>;
  let confirm: ReturnType<typeof vi.fn>;
  const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

  beforeEach(() => {
    routes["GET /api/settings"] = autoMergeOff;
    routes["GET /api/roles"] = rolesView;
    routes["GET /api/admin/config"] = configView();
    scrolled = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: scrolled, configurable: true, writable: true });
    confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (original === undefined) Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    else Object.defineProperty(Element.prototype, "scrollIntoView", original);
  });

  /** Opens an address and waits until the settings, the helper agents and the config have loaded. */
  async function open(path: string) {
    at(path);
    render(<App />);
    await screen.findByLabelText("klyro-lookup Model");
    await screen.findByLabelText("Session sandbox");
  }
  const section = () => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
  const sectionTab = (name: string) => within(screen.getByRole("tablist", { name: "Settings", hidden: true })).getByRole("tab", { name, hidden: true });
  const focused = () => document.activeElement;
  const search = () => screen.getByLabelText("Find a setting") as HTMLInputElement;
  const type = (value: string) => fireEvent.change(search(), { target: { value } });
  const results = () => screen.getByRole("region", { name: "Search results" });
  const changedNothing = () => {
    expect(sentBodies()).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
  };

  it("gives every row a Link to its own address", async () => {
    await open("/settings");
    const rows = [...document.querySelectorAll<HTMLElement>("[data-setting]")];
    expect(rows.length).toBeGreaterThan(AREAS.flatMap((area) => [...area.keys]).length);
    for (const row of rows) {
      const { setting = "", scope } = row.dataset;
      expect(areaOf(setting), setting).toBeDefined();
      const link = within(row).getByRole("link", { name: `Link to ${settingLabel(setting, scope)}`, hidden: true });
      expect(link.getAttribute("href")).toBe(settingHref(setting, scope));
    }
  });

  it("opens at a setting of General", async () => {
    await open("/settings?setting=maxWorkingSessions");
    expect(section()).toBe("General");
    expect(focused()).toBe(screen.getByLabelText("Most workers at once"));
    expect(scrolled).toHaveBeenCalledExactlyOnceWith({ block: "center" });
    changedNothing();
  });

  it("opens the closed role a setting is in", async () => {
    await open("/settings?setting=sessions.worker.model");
    const input = screen.getByLabelText("Worker model");
    expect(section()).toBe("Roles");
    expect(input.closest("details")!.open).toBe(true);
    expect(screen.getByLabelText("Manager model").closest("details")!.open).toBe(false);
    expect(focused()).toBe(input);
    changedNothing();
  });

  it("opens the track the address names", async () => {
    await open("/settings?setting=track.qualityGate&in=o%2Fr%232");
    const input = screen.getByLabelText("o/r#2 Quality gate");
    expect(section()).toBe("Tracks");
    expect(input.closest("details")!.open).toBe(true);
    expect(focused()).toBe(input);
    changedNothing();
  });

  it("opens the first track when the address names none", async () => {
    await open("/settings?setting=track.qualityGate");
    expect(focused()).toBe(screen.getByLabelText("o/r#1 Quality gate"));
    expect(screen.getByLabelText("o/r#2 Quality gate").closest("details")!.open).toBe(false);
    changedNothing();
  });

  it("focuses nothing when the track the address names is gone", async () => {
    await open("/settings?setting=track.qualityGate&in=o%2Fr%239");
    expect(section()).toBe("Tracks");
    expect(focused()).toBe(document.body);
    expect(scrolled).not.toHaveBeenCalled();
    changedNothing();
  });

  describe("a row that comes late", () => {
    /** Opens a helper agent's address with the roles held back; the answer is sent by the function it returns. */
    async function openHeld() {
      let answer: (view: RolesView) => void = () => {};
      const held = new Promise<RolesView>((resolve) => (answer = resolve));
      routes["GET /api/roles"] = () => held;
      at("/settings?setting=sessions.agents&in=klyro-lookup");
      render(<App />);
      await screen.findByLabelText("Most workers at once");
      expect(section()).toBe("Roles");
      return async () => {
        answer(rolesView);
        return screen.findByLabelText("klyro-lookup Model");
      };
    }

    it("is shown once it is there", async () => {
      const release = await openHeld();
      const input = await release();
      await waitFor(() => expect(focused()).toBe(input));
      expect(input.closest("details")!.open).toBe(true);
      expect(scrolled).toHaveBeenCalledOnce();
      changedNothing();
    });

    it.each([
      ["a pointer press", () => fireEvent.pointerDown(document.body)],
      ["a key press", () => fireEvent.keyDown(document.body)],
      ["the wheel", () => fireEvent.wheel(document.body)],
      ["another section", () => fireEvent.click(sectionTab("General"))],
    ])("leaves the focus alone after %s", async (_, ownerActs) => {
      const release = await openHeld();
      ownerActs();
      const input = await release();
      await act(async () => {});
      expect(focused()).not.toBe(input);
      expect(scrolled).not.toHaveBeenCalled();
      changedNothing();
    });
  });

  it("shows the row once: a later save neither scrolls nor focuses it again", async () => {
    const saved = { ...autoMergeOff, settings: { ...autoMergeOff.settings, timeZone: "Europe/Sofia" } };
    routes["POST /api/settings"] = () => ({ command: "klyro config set timeZone Europe/Sofia", settings: saved });
    await open("/settings?setting=maxWorkingSessions");
    const first = screen.getByLabelText("Most workers at once");
    expect(focused()).toBe(first);
    const zone = screen.getByLabelText("Time zone");
    act(() => zone.focus());
    fireEvent.change(zone, { target: { value: "Europe/Sofia" } });
    await saveLabel("Time zone");
    expect(await screen.findByText("Ran: klyro config set timeZone Europe/Sofia", { selector: "p.status" })).toBeTruthy();
    expect(posted("/api/settings")).toHaveLength(1);
    expect(scrolled).toHaveBeenCalledOnce();
    expect(focused()).not.toBe(first);
  });

  it.each([
    ["markup as the setting", `/settings?setting=${encodeURIComponent("<img src=x onerror=1>")}`, "General"],
    ["markup and a quote as the track", `/settings?setting=track.qualityGate&in=${encodeURIComponent('"]<img src=x>')}`, "Tracks"],
    ["a selector as the setting", `/settings?setting=${encodeURIComponent('"],[data-setting')}`, "General"],
    ["a broken escape", "/settings?setting=%E0%A4%A", "General"],
    ["an unknown setting with a section", "/settings?setting=nonsense&section=tracks", "Tracks"],
    ["a setting with no area", "/settings?setting=runtimes", "General"],
  ])("takes %s as plain text", async (_, path, shown) => {
    await open(path);
    expect(section()).toBe(shown);
    expect(focused()).toBe(document.body);
    expect(scrolled).not.toHaveBeenCalled();
    expect(document.querySelector('img[src="x"]')).toBeNull();
    changedNothing();
  });

  it("leaves a switch as saved, and still asks before the owner's own change is sent", async () => {
    await open(AUTO_MERGE);
    const box = screen.getByLabelText("o/r#1 Auto merge") as HTMLInputElement;
    expect(focused()).toBe(box);
    expect(box.checked).toBe(false);
    changedNothing();
    await flipLabel("o/r#1 Auto merge");
    expect(confirm).toHaveBeenCalledOnce();
    expect(sentBodies()).toEqual([]);
  });

  it("follows a row's Link in place, once per address, and leaves a modified click to the browser", async () => {
    await open("/settings?section=tracks");
    const pushed = vi.spyOn(history, "pushState");
    const link = screen.getByRole("link", { name: "Link to o/r#1 Auto merge" });
    // On window, so it runs after React's handlers and sees whether they prevented the click.
    let prevented: boolean | undefined;
    const last = (e: Event) => {
      prevented = e.defaultPrevented;
      e.preventDefault();
    };
    addEventListener("click", last);
    try {
      fireEvent.click(link, { metaKey: true });
      expect(prevented).toBe(false);
      expect(location.search).toBe("?section=tracks");
      expect(pushed).not.toHaveBeenCalled();

      fireEvent.click(link);
      expect(prevented).toBe(true);
    } finally {
      removeEventListener("click", last);
    }
    expect(location.search).toBe("?setting=track.autoMerge&in=o%2Fr%231");
    expect(focused()).toBe(screen.getByLabelText("o/r#1 Auto merge"));
    act(() => link.focus());
    fireEvent.click(link);
    expect(pushed).toHaveBeenCalledOnce();
    expect(focused()).toBe(screen.getByLabelText("o/r#1 Auto merge"));
    changedNothing();
  });

  it("follows the address back to the setting", async () => {
    await open("/settings?setting=track.autoMerge");
    fireEvent.click(sectionTab("General"));
    expect(section()).toBe("General");
    expect(location.search).toBe("?section=general");
    act(() => (focused() as HTMLElement).blur());
    history.replaceState(null, "", "/settings?setting=track.autoMerge");
    act(() => void dispatchEvent(new PopStateEvent("popstate")));
    expect(section()).toBe("Tracks");
    expect(focused()).toBe(screen.getByLabelText("o/r#1 Auto merge"));
    changedNothing();
  });

  it("lists what matches in place of the sections, and a result opens its setting", async () => {
    await open("/settings");
    type("merge");
    const link = within(results()).getByRole("link", { name: "Auto merge" });
    expect(link.getAttribute("href")).toBe("/settings?setting=track.autoMerge");
    expect(within(link.closest("li")!).getByText("Tracks")).toBeTruthy();
    const wrapper = document.querySelector(".k-tabs")!.parentElement!;
    expect(wrapper.hasAttribute("hidden")).toBe(true);
    expect(wrapper.className).toBe("");
    fireEvent.click(link);
    expect(search().value).toBe("");
    expect(screen.queryByRole("region", { name: "Search results" })).toBeNull();
    expect(wrapper.hasAttribute("hidden")).toBe(false);
    expect(section()).toBe("Tracks");
    expect(focused()).toBe(screen.getByLabelText("o/r#1 Auto merge"));
    changedNothing();
  });

  it("opens the part Config file of General for a result with no area, and focuses its line", async () => {
    await open("/settings");
    type("runtimes");
    const link = within(results()).getByRole("link", { name: settingLabel("runtimes") });
    expect(link.getAttribute("href")).toBe("/settings?section=advanced");
    expect(within(link.closest("li")!).getByText("General")).toBeTruthy();
    fireEvent.click(link);
    expectPart();
    // Again, once the owner closed it and went elsewhere.
    part().open = false;
    act(() => search().focus());
    type("runtimes");
    fireEvent.click(within(results()).getByRole("link", { name: settingLabel("runtimes") }));
    expectPart(2);
    changedNothing();
  });

  const part = () => screen.getByText("Config file", { selector: "summary" }).parentElement as HTMLDetailsElement;
  /** General shows with the part open, scrolled to and focused, and the file in it closed. */
  const expectPart = (times = 1) => {
    expect(section()).toBe("General");
    expect(part().open).toBe(true);
    expect([...part().querySelectorAll("details")].map((d) => d.open)).toEqual([false, false]);
    expect(focused()).toBe(part().querySelector("summary"));
    expect(scrolled.mock.contexts).toEqual(Array.from({ length: times }, () => part().querySelector("summary")));
    expect(scrolled).toHaveBeenLastCalledWith({ block: "center" });
  };

  it("opens the part Config file at its old address, and with Back to it", async () => {
    await open(settingHref("runtimes"));
    expectPart();
    fireEvent.click(sectionTab("Roles"));
    act(() => (focused() as HTMLElement).blur());
    history.replaceState(null, "", "/settings?section=advanced");
    act(() => void dispatchEvent(new PopStateEvent("popstate")));
    expectPart(2);
    changedNothing();
  });

  describe("the part Config file before the config is read", () => {
    async function openHeld() {
      let settle: (answer: ConfigView | Promise<never>) => void = () => {};
      const held = new Promise<ConfigView>((resolve) => (settle = resolve));
      routes["GET /api/admin/config"] = () => held;
      at("/settings?section=advanced");
      render(<App />);
      await screen.findByLabelText("klyro-lookup Model");
      expect(section()).toBe("General");
      expect(scrolled).not.toHaveBeenCalled();
      expect(focused()).toBe(document.body);
      return (answer: ConfigView | Promise<never>) => act(async () => settle(answer));
    }

    it("is scrolled to after the answer, once the rows above it are there", async () => {
      const settle = await openHeld();
      scrolled.mockImplementation(() => expect(document.querySelector('[data-setting="runner.intervalMinutes"]')).not.toBeNull());
      await settle(configView());
      expectPart();
      changedNothing();
    });

    it("is scrolled to once the read failed", async () => {
      const settle = await openHeld();
      await settle(Promise.reject(new Error("config.json is broken")));
      await screen.findByText("Could not load the settings");
      expect(part().open).toBe(true);
      expect(focused()).toBe(part().querySelector("summary"));
      expect(scrolled).toHaveBeenCalledOnce();
    });

    it("is left alone after the owner did something", async () => {
      const settle = await openHeld();
      fireEvent.wheel(document.body);
      await settle(configView());
      expect(part().open).toBe(false);
      expect(scrolled).not.toHaveBeenCalled();
      expect(focused()).toBe(document.body);
    });
  });

  it("opens General at the Linear mapping's own address, and focuses its row", async () => {
    routes["GET /api/admin/config"] = configView();
    await open(settingHref("providers.linear"));
    expect(section()).toBe("General");
    await waitFor(() => expect(focused()).toBe(screen.getByLabelText("Linear team mapping workspace")));
    changedNothing();
  });

  it("focuses the chosen tab for a track setting when there is no track", async () => {
    routes["GET /api/settings"] = { ...settingsView, tracks: [] };
    await open("/settings");
    type("merge");
    fireEvent.click(within(results()).getByRole("link", { name: "Auto merge" }));
    expect(section()).toBe("Tracks");
    expect(focused()).toBe(sectionTab("Tracks"));
  });

  it("says how many settings match", async () => {
    await open("/settings");
    const said = () => document.querySelector('p.k-sr-only[role="status"]')?.textContent;
    expect(said()).toBe("");
    type("zzzz");
    expect(within(results()).getByText("No setting matches.")).toBeTruthy();
    expect(said()).toBe("0 settings match.");
    type("merge");
    expect(said()).toBe(`${within(results()).getAllByRole("listitem").length} settings match.`);
    type("maxWorkingSessions");
    expect(within(results()).getAllByRole("listitem")).toHaveLength(1);
    expect(said()).toBe("1 setting matches.");
    type("<img src=x>");
    expect(within(results()).getByText("No setting matches.")).toBeTruthy();
    expect(document.querySelector('img[src="x"]')).toBeNull();
    type("   ");
    expect(screen.queryByRole("region", { name: "Search results" })).toBeNull();
    expect(said()).toBe("");
  });

  it("keeps a draft through a search", async () => {
    await open("/settings");
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "Europe/So" } });
    type("merge");
    type("");
    expect((screen.getByLabelText("Time zone") as HTMLInputElement).value).toBe("Europe/So");
    expect(sentBodies()).toEqual([]);
  });
});

describe("Settings tabs", () => {
  const TABS = [
    ["General", "general"],
    ["Roles", "roles"],
    ["Tracks", "tracks"],
    ["Safety", "safety"],
    ["Housekeeping", "housekeeping"],
    ["Access", "access"],
    ["History", "history"],
  ] as const;
  let confirm: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/roles"] = rolesView;
    routes["GET /api/admin/config"] = configView();
    routes["GET /api/admin/remote"] = remoteView(true);
  });
  afterEach(() => Reflect.deleteProperty(Element.prototype, "scrollIntoView"));

  async function open(path: string) {
    at(path);
    render(<App />);
    await screen.findByLabelText("klyro-lookup Model");
    await screen.findByLabelText("Session sandbox");
    await screen.findByRole("heading", { name: "Remote access", level: 2, hidden: true });
  }
  const list = () => screen.getByRole("tablist", { name: "Settings" });
  const tab = (name: string) => within(list()).getByRole("tab", { name });
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
  /** The browser's Back, as the page sees it: the address is the old one again, then popstate. */
  const back = (path: string) => {
    history.replaceState(null, "", path);
    act(() => void dispatchEvent(new PopStateEvent("popstate")));
  };
  const visible = () => [...document.querySelectorAll<HTMLElement>(".settings-body > div")].filter((div) => !div.hidden);
  /** The one tab that is chosen, and the one section that shows. */
  const expectOpen = (name: string) => {
    expect(within(list()).getAllByRole("tab", { selected: true }).map((t) => t.textContent)).toEqual([name]);
    expect(visible()).toHaveLength(1);
    // Access has a heading per card, and none that repeats its tab.
    expect(within(visible()[0]!).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toContain(name === "Access" ? "Passkey" : name);
  };
  const changedNothing = () => {
    expect(sentBodies()).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
  };

  it.each(TABS)("shows the seven tabs in order, and %s at ?section=%s", async (name, id) => {
    await open(`/settings?section=${id}`);
    expect(within(list()).getAllByRole("tab").map((t) => t.textContent)).toEqual(TABS.map(([label]) => label));
    expectOpen(name);
    changedNothing();
  });

  it("follows a click, the arrow keys, Home, End and Back, with an entry in the history for each choice", async () => {
    await open("/settings");
    const pushed = vi.spyOn(history, "pushState");
    fireEvent.click(tab("Safety"));
    expectOpen("Safety");
    act(() => tab("Safety").focus());
    for (const [key, name, id] of [
      ["ArrowRight", "Housekeeping", "housekeeping"],
      ["ArrowLeft", "Safety", "safety"],
      ["End", "History", "history"],
      ["ArrowRight", "General", "general"],
      ["End", "History", "history"],
      ["Home", "General", "general"],
    ] as const) {
      press(key);
      expectOpen(name);
      expect(location.pathname + location.search).toBe(`/settings?section=${id}`);
      expect(document.activeElement).toBe(tab(name));
    }
    expect(pushed.mock.calls.map((call) => call[2])).toEqual(["safety", "housekeeping", "safety", "history", "general", "history", "general"].map((id) => `/settings?section=${id}`));
    back("/settings?section=history");
    expectOpen("History");
    changedNothing();
  });

  it.each(["/settings", "/settings?section=general", "/settings?section=nope", "/settings?setting=timeZone"])("adds no entry for the tab that is open at %s, and keeps the address", async (path) => {
    await open(path);
    const pushed = vi.spyOn(history, "pushState");
    fireEvent.click(tab("General"));
    expect(pushed).not.toHaveBeenCalled();
    expect(location.pathname + location.search).toBe(path);
    expectOpen("General");
  });

  it("keeps a draft and its field through every move, and sends and asks nothing", async () => {
    await open("/settings");
    const zone = screen.getByLabelText("Time zone") as HTMLInputElement;
    fireEvent.change(zone, { target: { value: "Europe/So" } });
    const kept = () => {
      expect(screen.getByLabelText("Time zone")).toBe(zone);
      expect(zone.value).toBe("Europe/So");
      changedNothing();
    };
    fireEvent.click(tab("Tracks"));
    kept();
    act(() => tab("Tracks").focus());
    press("ArrowRight");
    expectOpen("Safety");
    kept();
    back("/settings");
    expectOpen("General");
    kept();
    const search = screen.getByLabelText("Find a setting");
    fireEvent.change(search, { target: { value: "auto merge" } });
    kept();
    fireEvent.click(within(screen.getByRole("region", { name: "Search results" })).getAllByRole("link", { name: "Auto merge" })[0]!);
    expectOpen("Tracks");
    kept();
    back("/settings?setting=track.autoMerge");
    kept();
  });

  it("shows each heading that repeats its tab to a screen reader only, and those of Access to everyone", async () => {
    await open("/settings");
    const names = new Set<string>(TABS.map(([name]) => name));
    const headings = [...document.querySelectorAll<HTMLElement>(".settings-body h2")];
    expect(headings.filter((h) => h.classList.contains("k-sr-only")).map((h) => h.textContent)).toEqual(["General", "Roles", "Tracks", "Safety", "Housekeeping", "History"]);
    const others = headings.filter((h) => !h.classList.contains("k-sr-only")).map((h) => h.textContent ?? "");
    expect(others).toEqual(expect.arrayContaining(["Passkey", "Remote access", "Access settings"]));
    expect(others.filter((name) => names.has(name))).toEqual([]);
  });

  it("has the search in the heading's line, then what it says of its results, then the tabs", async () => {
    await open("/settings");
    const find = screen.getByLabelText("Find a setting") as HTMLInputElement;
    expect(find.placeholder).toBe("Find a setting");
    expect(find.labels?.[0]?.className).toBe("k-sr-only");
    const head = screen.getByRole("heading", { level: 1 }).parentElement!;
    expect(head.contains(find)).toBe(true);
    const status = head.nextElementSibling as HTMLElement;
    expect([status.getAttribute("role"), status.textContent]).toEqual(["status", ""]);
    expect(status.compareDocumentPosition(list()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("waits for the first answer with the search and the tabs, not with the heading", async () => {
    routes["GET /api/settings"] = fail(500, "config.json is broken");
    at("/settings");
    render(<App />);
    expect(await screen.findByText("config.json is broken")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
    expect(screen.queryByLabelText("Find a setting")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("names Housekeeping, not Feedback, beside a result of the daily triage", async () => {
    await open("/settings");
    fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value: "selfImprovement" } });
    const names = within(screen.getByRole("region", { name: "Search results" }))
      .getAllByRole("listitem")
      .map((li) => li.querySelector(".muted")?.textContent);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names)).toEqual(new Set(["Housekeeping"]));
  });
});
