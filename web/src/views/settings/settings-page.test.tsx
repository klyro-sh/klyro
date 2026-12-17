// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoleChoices, RolesView, SettingsView } from "../../../../src/web/shared";
import type { RemoteView } from "../../../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../../../src/web/shared-settings-help";
import { App } from "../../App";
import { AREAS } from "./areas";
import { confirmed, settingLabel } from "./SettingRow";

interface Call {
  readonly path: string;
  readonly body?: unknown;
}

/** A route that answers an error status with `{ error }`, as the server does. */
class Failure {
  constructor(
    readonly status: number,
    readonly error: string,
  ) {}
}
const fail = (status: number, error: string) => new Failure(status, error);

configure({ asyncUtilTimeout: 3_000 });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  calls = [];
  routes = {};
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ path, ...(body !== undefined ? { body } : {}) });
    const key = `${init.method ?? "GET"} ${path}`;
    const answer = routes[key];
    if (answer === undefined) return new Response(JSON.stringify({ error: `no route ${key}` }), { status: 404 });
    if (answer instanceof Failure) return new Response(JSON.stringify({ error: answer.error }), { status: answer.status });
    return new Response(JSON.stringify(typeof answer === "function" ? await (answer as (b: unknown) => unknown)(body) : answer), { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "credentials");
});

function at(path: string) {
  history.replaceState(null, "", path);
}

const CHOICES: RoleChoices = { runtime: "claude-code", models: ["haiku", "sonnet", "opus", "fable"], acceptsOtherModels: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], autoCompact: true, remoteControl: true };
const SWITCHES = { autoMerge: false, requireSignature: true, scenarioBeforeMerge: false, requireBriefReview: true, paused: false, readyFloor: 2, qualityGate: true, holdNewDependencies: true };
const settingsView: SettingsView = {
  settings: {
    maxWorkingSessions: 3,
    timeZone: "UTC",
    awayHours: null,
    manager: { model: null, effort: null, autoCompactPercent: 50, remoteControl: "owner", choices: CHOICES },
    worker: { model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES, small: { model: null, effort: null } },
    triage: { model: null, effort: null, autoCompactPercent: null, remoteControl: "off", choices: CHOICES },
  },
  tracks: [{ ref: "o/r#1", switches: SWITCHES }],
  log: [],
  defaults: {
    config: {
      maxWorkingSessions: "3",
      timeZone: "UTC",
      awayHours: "null",
      "sessions.manager.model": "null",
      "sessions.manager.effort": "null",
      "sessions.manager.autoCompactPercent": "50",
      "sessions.manager.remoteControl": "owner",
      "sessions.worker.model": "null",
      "sessions.worker.effort": "null",
      "sessions.worker.autoCompactPercent": "null",
      "sessions.worker.remoteControl": "off",
      "sessions.worker.small.model": "null",
      "sessions.worker.small.effort": "null",
      "sessions.triage.model": "null",
      "sessions.triage.effort": "null",
      "sessions.triage.autoCompactPercent": "null",
      "sessions.triage.remoteControl": "off",
    },
    switches: SWITCHES,
  },
};
const rolesView: RolesView = {
  roles: [{ name: "klyro-lookup", kind: "agent", model: null, shippedModel: "haiku", tools: "Read", choices: { ...CHOICES, acceptsOtherModels: false }, shipped: "You run one lookup.", additions: "" }],
  maxAdditions: 4000,
  passkey: false,
};
const remoteView = (registered: boolean): RemoteView => ({
  enabled: true,
  login: "owner@example.com",
  localUrl: "http://localhost:6767/now",
  httpsPort: 8443,
  keys: [],
  passkey: { registered },
  full: true,
});

const withSettings = (settings: Partial<SettingsView["settings"]>, switches: Partial<typeof SWITCHES> = {}): SettingsView => ({
  ...settingsView,
  settings: { ...settingsView.settings, ...settings },
  tracks: [{ ref: "o/r#1", switches: { ...SWITCHES, ...switches } }],
});
const rowOf = (label: string) => (screen.getByLabelText(label) as HTMLElement).closest("[data-setting]") as HTMLElement;
const sentBodies = () => calls.filter((c) => c.body !== undefined);
const posted = (path: string) => calls.filter((c) => c.path === path && c.body !== undefined).map((c) => c.body);

function signing() {
  vi.stubGlobal("PublicKeyCredential", { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
  Object.defineProperty(navigator, "credentials", { value: { get: vi.fn(async () => ({ toJSON: () => ({ id: "cred" }) })) }, configurable: true });
}

describe("Settings rows", () => {
  it("gives every key of General, Sessions & roles and Tracks a row with its help, default and Reset", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/roles"] = rolesView;
    render(<App />);
    await screen.findByLabelText("klyro-lookup Model");
    for (const area of AREAS) {
      for (const key of area.keys) {
        const row = document.querySelector<HTMLElement>(`[data-setting="${key}"]`);
        expect(row, key).not.toBeNull();
        const help = SETTINGS_HELP[key]!;
        expect(row!.querySelector(".setting-help")?.textContent, key).toContain(help.what);
        expect(within(row!).getByText(`Default: ${help.default}`)).toBeTruthy();
        const scope = row!.dataset.scope;
        within(row!).getByRole("button", { name: `Reset ${settingLabel(key, scope)} to default`, hidden: true });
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
    expect(within(row).getByText("changed")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Reset Most workers at once to default" }));
    expect(within(row).getByText("klyro config set maxWorkingSessions 3")).toBeTruthy();
    await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Save" })));
    expect(posted("/api/settings")).toEqual([{ kind: "config", key: "maxWorkingSessions", value: "3" }]);
  });

  it("shows no changed mark and a disabled Reset on a setting at its default", async () => {
    at("/settings");
    routes["GET /api/settings"] = settingsView;
    render(<App />);
    await screen.findByLabelText("Most workers at once");
    const row = rowOf("Most workers at once");
    expect(within(row).queryByText("changed")).toBeNull();
    expect((within(row).getByRole("button", { name: "Reset Most workers at once to default" }) as HTMLButtonElement).disabled).toBe(true);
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
      expect(within(row).queryByRole("button", { name: "Save", hidden: true }), `${label} ${value}`).toBeNull();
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
    expect(within(row).queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("saves an empty auto-compact point as null", async () => {
    at("/settings?section=roles");
    routes["GET /api/settings"] = settingsView;
    routes["POST /api/settings"] = () => ({ command: "klyro config set sessions.manager.autoCompactPercent null", settings: settingsView });
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Manager auto-compact point"), { target: { value: "" } });
    await act(async () => fireEvent.click(within(rowOf("Manager auto-compact point")).getByRole("button", { name: "Save" })));
    expect(posted("/api/settings")).toEqual([{ kind: "config", key: "sessions.manager.autoCompactPercent", value: "null" }]);
  });
});

describe("Settings switches", () => {
  it("shows the command a switch runs before it is clicked", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = withSettings({}, { autoMerge: true });
    render(<App />);
    await screen.findByLabelText("o/r#1 Auto merge");
    expect(within(rowOf("o/r#1 Auto merge")).getByText("klyro track set o/r#1 autoMerge false")).toBeTruthy();
    expect(within(rowOf("o/r#1 Quality gate")).getByText("klyro track set o/r#1 qualityGate false")).toBeTruthy();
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

  it("sends nothing and leaves the switch off when the owner declines auto merge", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = remoteView(true);
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    render(<App />);
    const box = (await screen.findByLabelText("o/r#1 Auto merge")) as HTMLInputElement;
    await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/remote")).toBe(true));
    await act(async () => fireEvent.click(box));
    expect(confirm).toHaveBeenCalledWith(`o/r#1: ${SETTINGS_HELP["track.autoMerge"]?.confirm?.text}`);
    expect(sentBodies()).toEqual([]);
    expect(calls.some((c) => c.path === "/api/admin/sign")).toBe(false);
    expect(box.checked).toBe(false);
  });

  it("signs turning the quality gate off with the local passkey, and sends nothing when that is refused", async () => {
    at("/settings?section=tracks");
    routes["GET /api/settings"] = settingsView;
    routes["GET /api/admin/remote"] = remoteView(true);
    routes["POST /api/admin/sign"] = fail(403, "refused");
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    const box = await screen.findByLabelText("o/r#1 Quality gate");
    await waitFor(() => expect(calls.some((c) => c.path === "/api/admin/remote")).toBe(true));
    await act(async () => {});
    await act(async () => fireEvent.click(box));
    expect(posted("/api/admin/sign")).toEqual([{ action: { kind: "switch", track: "o/r#1", name: "qualityGate", value: "false" } }]);
    expect(await screen.findByText(/^Not changed:/)).toBeTruthy();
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
    expect(confirm).toHaveBeenCalledWith(`o/r#1: ${SETTINGS_HELP["track.scenarioBeforeMerge"]?.confirm?.text}`);
    expect(sentBodies()).toEqual([]);

    answer = true;
    await act(async () => fireEvent.click(reset));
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
    await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Save" })));
    expect(posted("/api/sign/challenge")).toEqual([{ action: { kind: "settings", change: { kind: "config", key: "timeZone", value: "UTC" } } }]);
    expect(await screen.findByText(/^Not changed:/)).toBeTruthy();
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
