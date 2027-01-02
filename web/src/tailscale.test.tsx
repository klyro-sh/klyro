// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
// The Tailscale page with `remote.full` on: which changes it signs with this device's passkey, and which it leaves to the Mac.
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RolesView } from "../../src/web/shared";
import { ROLE_HELP, roleHelpParts } from "../../src/web/shared-role-help";
import { type ConfigField, type ConfigView, configStaysOnMac, type HealthView, type RemoteView } from "../../src/web/shared-admin";
import { SETTINGS_HELP } from "../../src/web/shared-settings-help";
import { App } from "./App";
import { api, ApiError } from "./api";
import { at, type Call, fail, stubFetch } from "./test-fetch";
import { dismissed, removePasskey, stubPasskey } from "./test-passkey";
import { fill } from "./test-select";
import { AREAS } from "./views/settings/areas";
import { settingLabel } from "./views/settings/SettingRow";
import { BLIND_PICK_MODEL, CHOICES, configView, helperRoles, SETTINGS_VIEW } from "./views/settings/test-defaults";
import { CHANGED, expectRow, outside } from "./views/settings/test-row";
import { flipKey, saveKey, saveLabel } from "./views/settings/test-bar";

configure({ asyncUtilTimeout: 3_000 });

const SENTENCE = "Change this on Klyro's Mac.";
const REFUSAL = "This page has no passkey of yours; make a code on Klyro's Mac first.";
const ASSERTION = { id: "fake-assertion" };
const OFF_QUESTION = "Turn remote access off? Your devices stop reaching Klyro over Tailscale; Klyro removes only the route it added.";
const PROBABLY_OFF = /remote access is probably off now/;

const remoteView = (passkey: boolean): RemoteView => ({
  enabled: true,
  login: "o@example.com",
  localUrl: "http://localhost:6767/inbox",
  remoteUrl: "https://mac.example.ts.net",
  httpsPort: 8443,
  keys: [{ id: "phonekey123456", label: "phone", origin: "https://mac.example.ts.net", registeredAt: "2026-12-14T10:00:00Z" }],
  passkey: { registered: passkey, ...(passkey ? { registeredAt: "2026-12-14T10:00:00Z" } : {}) },
  full: true,
});
const rolesView = (passkey: boolean): RolesView => ({
  roles: [
    { name: "manager", kind: "session", model: null, effort: null, autoCompactPercent: 50, remoteControl: "owner", choices: CHOICES, shipped: "The manager.", additions: "" },
    { name: "klyro-lookup", kind: "agent", model: null, shippedModel: "haiku", tools: "Read", choices: CHOICES, shipped: "Looks up.", additions: "" },
    ...helperRoles(),
  ],
  maxAdditions: 4000,
  passkey,
});
const healthView = (passkey: boolean): HealthView => ({
  at: "2026-12-14T10:00:00Z",
  passkey,
  fixes: [],
  signals: [],
  checks: [
    { name: "bypass", status: "warn", detail: "a bypass", fixes: [{ kind: "setting", key: "github.acceptedBypass", value: '["o/r"]', label: "Keep the bypass", command: "klyro config set github.acceptedBypass", why: "You know it." }] },
    { name: "sandbox", status: "warn", detail: "no sandbox", fixes: [{ kind: "setting", key: "sessions.sandbox.enabled", value: "true", label: "Turn it on", command: "klyro config set sessions.sandbox.enabled true", why: "Workers run unconfined." }] },
  ],
});

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let confirm: ReturnType<typeof vi.fn>;
let passkey: ReturnType<typeof stubPasskey>;

function serve(registered: boolean, config: ConfigView = configView({}, registered)) {
  routes = {
    "GET /api/decisions": { decisions: [], passkey: false, remote: true, full: true },
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/roles": rolesView(registered),
    "GET /api/admin/remote": remoteView(registered),
    "GET /api/admin/config": config,
    "GET /api/health": healthView(registered),
    "GET /api/health?refresh=1": healthView(registered),
    "GET /api/health/jobs": {},
    "POST /api/sign/challenge": { challenge: "abc" },
    "POST /api/admin/config": { command: "klyro config set", config },
    "POST /api/health/run": { command: "klyro uninstall", ok: true, lines: [] },
    "POST /api/roles/prompt": { command: "klyro role prompt", added: 9, removed: 0, roles: rolesView(registered) },
    "POST /api/admin/action": { command: "klyro remote", lines: [], remote: { ...remoteView(registered), enabled: false, keys: [] } },
  };
}

beforeEach(() => {
  calls = [];
  serve(true);
  stubFetch(
    () => routes,
    () => calls,
  );
  confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  passkey = stubPasskey();
  Object.defineProperty(Element.prototype, "scrollIntoView", { value: vi.fn(), configurable: true, writable: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  Reflect.deleteProperty(navigator, "clipboard");
});

const sent = () => calls.filter((c) => c.body !== undefined).map(({ path, body }) => ({ path, body }));
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const rowsOf = (key: string) => [...document.querySelectorAll<HTMLElement>(`[data-setting="${key}"]`)];
function rowOf(key: string): HTMLElement {
  const [row] = rowsOf(key);
  if (row === undefined) throw new Error(`no row for ${key}`);
  return row;
}
const card = (name: string) => screen.getByRole("heading", { level: 2, name, hidden: true }).closest("section") as HTMLElement;
const button = (within_: HTMLElement, name: string) => within(within_).getByRole("button", { name, hidden: true });
const controls = (row: HTMLElement) => row.querySelectorAll("input, .k-select, textarea, button, [role=switch]").length;

/** Opens a page and waits until every read it makes on load is in. */
async function open(path: string, remote = true) {
  at(path);
  render(<App remote={remote} />);
  if (path.startsWith("/system")) await screen.findByText("a bypass");
  else {
    await waitFor(() => expect(rowsOf("sensitivePaths")).toHaveLength(1));
    await waitFor(() => expect(rowsOf("inbox.blindPickRuntime")).toHaveLength(1));
    await screen.findByText("https://mac.example.ts.net", { selector: "a", ignore: false });
  }
}

const save = async (label: string, value: string) => {
  fill(screen.getByLabelText(label), value);
  await saveLabel(label);
};
const MAPPING = { workspace: "acme", prefix: "APP", team: "11111111-1111-4111-8111-111111111111", repo: "o/r" };
async function saveMapping() {
  const row = rowOf("providers.linear");
  for (const [name, value] of Object.entries(MAPPING)) fireEvent.change(within(row).getByLabelText(new RegExp(`^Linear team mapping ${name}`)), { target: { value } });
  await saveKey("providers.linear");
}
const config = (key: string, value: string) => ({ action: { kind: "settings", change: { kind: "config", key, value } }, route: "/api/admin/config", body: { key, value } });
const admin = (action: { id: string; key?: string }) => ({ action: { kind: "admin", action }, route: "/api/admin/action", body: { action } });

const removeDevice = () => click(button(card("Remote access"), "Remove phone (phonekey1234)"));
const turnOff = () => click(button(card("Remote access"), "Turn off"));

/** Each change: the page, what the owner does, the action signed, and the change's route and body without the assertion. */
const CHANGES: ReadonlyArray<{ name: string; path: string; change: () => Promise<void>; action: unknown; route: string; body: object }> = [
  { name: "a row of Before a merge", path: "/settings?section=safety", change: () => save(settingLabel("github.checksApp.id"), "7"), ...config("github.checksApp.id", "7") },
  { name: "a row of Housekeeping", path: "/settings?section=housekeeping", change: () => flipKey("janitor.docker"), ...config("janitor.docker", "false") },
  { name: "the Linear mapping in General", path: "/settings?setting=providers.linear", change: () => saveMapping(), ...config("providers.linear", JSON.stringify(MAPPING)) },
  { name: "the web app's port in Access", path: "/settings?section=access", change: () => save(settingLabel("inbox.port"), "6800"), ...config("inbox.port", "6800") },
  { name: "the runner's interval in General", path: "/settings", change: () => save(settingLabel("runner.intervalMinutes"), "10"), ...config("runner.intervalMinutes", "10") },
  { name: "the tracker in General", path: "/settings", change: () => save(settingLabel("providers.tracker"), "linear"), ...config("providers.tracker", "linear") },
  { name: "a setting fix in Health", path: "/system?tab=health", change: () => click(screen.getByRole("button", { name: "Keep the bypass" })), ...config("github.acceptedBypass", '["o/r"]') },
  {
    name: "a role's prompt",
    path: "/settings?section=roles",
    change: async () => {
      const additions = screen.getByLabelText("manager additions");
      fireEvent.change(additions, { target: { value: "Be brief." } });
      await click(button(additions.closest(".setting-role") as HTMLElement, "Save additions"));
    },
    action: { kind: "prompt", role: "manager", text: "Be brief." },
    route: "/api/roles/prompt",
    body: { role: "manager", text: "Be brief." },
  },
  {
    name: "uninstalling the jobs",
    path: "/system?tab=health",
    change: () => click(screen.getByRole("button", { name: "Uninstall the scheduled jobs" })),
    action: { kind: "admin", action: { id: "uninstall" } },
    route: "/api/health/run",
    body: { action: "uninstall" },
  },
  { name: "turning remote access off", path: "/settings?section=access", change: turnOff, ...admin({ id: "remote-off" }) },
  { name: "removing a device's passkey", path: "/settings?section=access", change: removeDevice, ...admin({ id: "remote-key-remove", key: "phonekey123456" }) },
];

describe("a change signed with this device's passkey", () => {
  it.each(CHANGES)("signs exactly $name, then sends it", async ({ path, change, action, route, body }) => {
    await open(path);
    await change();
    // Every body the page sent: so neither /api/admin/sign nor /api/roles/prompt/challenge was called.
    expect(sent()).toEqual([
      { path: "/api/sign/challenge", body: { action } },
      { path: route, body: { ...body, assertion: ASSERTION } },
    ]);
  });

  it.each(CHANGES)("shows the refusal of a challenge for $name, and sends no change", async ({ path, change }) => {
    routes["POST /api/sign/challenge"] = fail(403, REFUSAL);
    await open(path);
    await change();
    expect(document.body.textContent).toContain(REFUSAL);
    expect(sent().map((c) => c.path)).toEqual(["/api/sign/challenge"]);
  });

  it.each(CHANGES.filter((c) => c.route !== "/api/admin/config" || c.name === "a row of Housekeeping"))("sends $name unsigned while the Mac has no passkey", async ({ path, change, route, body }) => {
    serve(false);
    await open(path);
    await change();
    expect(sent()).toEqual([{ path: route, body }]);
    expect(passkey.get).not.toHaveBeenCalled();
  });

  it("names Klyro's Mac, and no step of the localhost page, for a signed key while the Mac has no passkey", async () => {
    serve(false);
    await open("/settings?section=safety");
    await save(settingLabel("github.checksApp.id"), "7");
    const said = rowOf("github.checksApp.id").querySelector('p.status')?.textContent ?? "";
    expect(said).toContain("register one on Klyro's Mac");
    expect(said).not.toContain("terminal");
    expect(sent()).toEqual([]);
  });
});

/** A config answer with every key of the catalogue, which a test keeps equal to the schema's. */
function everyKey(registered: boolean): ConfigView {
  const view = configView({ "sessions.sandbox.enabled": "false", "sessions.network.allow": '["a.example","b.example"]' }, registered);
  const known = new Set(view.fields.map((f) => f.key));
  const rest = Object.keys(SETTINGS_HELP)
    .filter((key) => !known.has(key) && !key.startsWith("track."))
    .map((key): ConfigField => ({ key, group: key.split(".")[0] ?? key, type: "string", nullable: false, value: `"value of ${key}"`, default: '"x"', set: true, signed: false }));
  return { ...view, fields: [...view.fields, ...rest] };
}

describe("a ticket's priority", () => {
  const ticket = { ref: "o/r#2", title: "Two", url: "https://github.com/o/r/issues/2", askBeforeMerge: false, blocked: false, urgent: false };
  const now = {
    at: "2026-12-14T10:00:00Z",
    needsYou: [],
    tracks: [{ ref: "o/r#1", title: "Track", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: false, fresh: true, columns: { new: [ticket], ready: [], working: [], review: [], held: [], done: [] } }],
    sessions: [],
    health: [],
  };
  const prioritize = async () => {
    routes["GET /api/now"] = now;
    at("/board");
    render(<App remote />);
    await click(await screen.findByRole("button", { name: "Two Needs a brief Issue #2" }));
    // The page offers its actions once it has read that `remote.full` is on.
    await click(await screen.findByRole("button", { name: "Prioritize" }));
    const dialog = screen.getByRole("dialog");
    await click(within(dialog).getByRole("button", { name: "Prioritize" }));
    return dialog;
  };

  it("is signed over the same ref and value it sends", async () => {
    routes["POST /api/tickets/priority"] = { command: "klyro ticket priority o/r#2 on", text: "o/r#2 is prioritized." };
    const dialog = await prioritize();
    expect(await within(dialog).findByText("o/r#2 is prioritized.")).toBeTruthy();
    expect(sent()).toEqual([
      { path: "/api/sign/challenge", body: { action: { kind: "ticket-priority", issue: "o/r#2", on: true } } },
      { path: "/api/tickets/priority", body: { issue: "o/r#2", on: true, assertion: ASSERTION } },
    ]);
  });

  it("says how to enroll a passkey when this page has none, and sends nothing", async () => {
    routes["POST /api/sign/challenge"] = fail(403, REFUSAL);
    const dialog = await prioritize();
    expect(await within(dialog).findByText(`Result: ${REFUSAL}`)).toBeTruthy();
    expect(sent().map((c) => c.path)).toEqual(["/api/sign/challenge"]);
  });
});

describe("what stays on the Mac", () => {
  it.each([true, false])("shows its value and the sentence in place of its control, for exactly the server's keys (a passkey on the Mac: %s)", async (registered) => {
    const view = everyKey(registered);
    serve(registered, view);
    await open("/settings?section=safety");

    const areas = AREAS.filter((area) => ["safety", "housekeeping", "roles"].includes(area.id));
    const rows = areas.flatMap((area) => [...area.keys].flatMap((key) => rowsOf(key).map((row) => ({ key, row }))));
    // A row that is not there would otherwise be passed over below.
    expect(areas.flatMap((area) => [...area.keys].filter((key) => rowsOf(key).length === 0))).toEqual([]);
    expect(rows.filter(({ key }) => configStaysOnMac(key)).map(({ key }) => key)).toEqual([
      "defaultRuntime",
      "sessions.manager.runtime",
      "sessions.worker.runtime",
      "sessions.triage.runtime",
      "sessions.track-author.runtime",
      "sessions.worker.allowPreviewRuntime",
      "inbox.blindPickRuntime",
      "sessions.agentRuntimes.klyro-brief-reviewer",
      "sessions.agentRuntimes.klyro-code-reviewer",
      "sessions.agentRuntimes.klyro-premise-checker",
      "sessions.agentRuntimes.klyro-security-reviewer",
      "sessions.sandbox.enabled",
      "sessions.sandbox.whenUnavailable",
      "sessions.sandbox.writable",
      "sessions.network.allow",
      "sessions.network.egressProxy",
      "runtimes.claude-code.plugin",
      "runtimes.claude-code.permissionMode",
      "runtimes.claude-code.command",
    ]);
    for (const { key, row } of rows) {
      const onMac = configStaysOnMac(key);
      expect(row.textContent?.includes(SENTENCE), key).toBe(onMac);
      if (!onMac) expect(controls(row), key).toBeGreaterThan(0);
      else {
        expect(controls(row), key).toBe(0);
        expect(row.querySelector("code"), key).toBeNull();
        expect(outside(row), key).toContain(SENTENCE);
        expect(row.getAttribute("aria-label"), key).toBe(settingLabel(key));
        expectRow(row, key, { shown: true, ...(key.startsWith("sessions.agentRuntimes.") ? { name: "Runtime" } : {}) });
      }
    }
    const value = (key: string) => rowOf(key).querySelector(".setting-value");
    expect(value("sessions.sandbox.enabled")?.textContent).toBe("Off");
    expect(within(rowOf("sessions.sandbox.enabled")).getByText(CHANGED)).toBeTruthy();
    expect(value("runtimes.claude-code.plugin")?.textContent).toBe("On");
    expect(within(rowOf("runtimes.claude-code.plugin")).queryByText(CHANGED)).toBeNull();
    expect(value("sessions.sandbox.whenUnavailable")?.textContent).toBe("refuse");
    expect(value("sessions.sandbox.writable")?.textContent).toBe("None");
    expect([...(value("sessions.network.allow")?.querySelectorAll("li") ?? [])].map((li) => li.textContent)).toEqual(["a.example", "b.example"]);
    expect(value("runtimes.claude-code.permissionMode")?.textContent).toBe("Not set");
    expect(value("sessions.worker.runtime")?.textContent).toBe("Default (claude-code)");
    expect(value("sessions.worker.allowPreviewRuntime")?.textContent).toBe("Off");
    expect(value("sessions.agentRuntimes.klyro-code-reviewer")?.textContent).toBe("In the session that calls it");
    expect(value("sessions.triage.runtime")?.textContent).toBe("The manager's (claude-code)");
  });

  it.each([true, false])("shows the config file as the Mac's page does, with no control but Copy (a passkey on the Mac: %s)", async (registered) => {
    const view = configView({ runtimes: '{"second":{"kind":"codex"}}', timeZone: '"UTC"' }, registered);
    serve(registered, view);
    routes["GET /api/identity"] = { signIn: false, passkey: true, signedIn: false, recovery: "" };
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn() }, configurable: true });
    const shown: string[] = [];
    for (const remote of [false, true]) {
      await open("/settings?section=advanced", remote);
      const file = screen.getByText("Config file", { selector: "summary" }).parentElement as HTMLDetailsElement;
      expect(file.open).toBe(true);
      expect([...file.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Copy", "Copy"]);
      expect(controls(file)).toBe(2);
      expect(file.textContent).toContain(`${view.configFile}Copy`);
      expect(file.textContent?.includes("on Klyro's Mac. A key")).toBe(remote);
      shown.push(file.querySelector("pre")?.textContent ?? "");
      cleanup();
    }
    expect(shown).toEqual([view.file, view.file]);
    expect(sent()).toEqual([]);
  });

  it.each([true, false])("shows every runtime's rows with no control, form or Remove (a passkey on the Mac: %s)", async (registered) => {
    const local = { server: "openai-compatible", model: "tiny", baseUrl: "http://127.0.0.1:8080/v1" };
    const view = configView({ runtimes: JSON.stringify({ second: { kind: "claude-code", plugin: false }, desk: { kind: "local-pi", local } }) }, registered);
    const field = (key: string, type: ConfigField["type"], value: unknown): ConfigField => ({ key, group: "runtimes", type, nullable: false, value: JSON.stringify(value), set: true, signed: true });
    const own = [field("runtimes.second.command", "string", "/opt/claude"), field("runtimes.second.permissionMode", "string", "plan"), field("runtimes.second.plugin", "boolean", false), field("runtimes.desk.local", "object", local)];
    serve(registered, { ...view, fields: [...view.fields, ...own] });
    await open("/settings?section=safety");
    const shown = { "runtimes.second.command": "/opt/claude", "runtimes.second.permissionMode": "plan", "runtimes.second.plugin": "Off", "runtimes.desk.local": "tiny", defaultRuntime: "claude-code" };
    for (const [key, text] of Object.entries(shown)) {
      expect(controls(rowOf(key)), key).toBe(0);
      expect(rowOf(key).textContent, key).toContain(SENTENCE);
      expect(rowOf(key).querySelector(".setting-value")?.textContent, key).toContain(text);
    }
    expect(document.querySelectorAll(".setting-runtime")).toHaveLength(3);
    expect(document.querySelector("form.setting-form")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Remove the runtime/, hidden: true })).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("shows what each role does and when to change it, as the Mac does", async () => {
    serve(true);
    const view = rolesView(true);
    const listed = new Set(view.roles.map((r) => r.name));
    const others = Object.keys(ROLE_HELP).filter((name) => name.startsWith("klyro-") && !listed.has(name));
    routes["GET /api/roles"] = { ...view, roles: [...view.roles, ...others.map((name) => ({ name, kind: "agent", model: null, choices: CHOICES, shipped: "Helps.", additions: "" }))] };
    await open("/settings?section=roles");
    await waitFor(() => expect(document.querySelectorAll(".setting-role")).toHaveLength(Object.keys(ROLE_HELP).length));
    const text = [...document.querySelectorAll(".setting-role")].map((role) => role.textContent).join("\n");
    for (const [name, help] of Object.entries(ROLE_HELP)) {
      for (const part of [help.does, ...roleHelpParts(help).flatMap((p) => [p.label, p.text, ...(p.example === undefined ? [] : [p.example])])]) expect(text, name).toContain(part);
    }
    expect(text).toContain(`${ROLE_HELP.worker?.small} Empty uses the worker's.`);
  });

  it("changes the blind pick's model with the device's own passkey", async () => {
    const view = configView({}, true);
    serve(true, { ...view, fields: [...view.fields, BLIND_PICK_MODEL] });
    await open("/settings?section=roles");
    await waitFor(() => expect(rowsOf(BLIND_PICK_MODEL.key)).toHaveLength(1));
    await save(settingLabel(BLIND_PICK_MODEL.key), "opus");
    const change = { key: BLIND_PICK_MODEL.key, value: "opus" };
    expect(sent()).toEqual([
      { path: "/api/sign/challenge", body: { action: { kind: "settings", change: { kind: "config", ...change } } } },
      { path: "/api/admin/config", body: { ...change, assertion: ASSERTION } },
    ]);
  });

  it("changes a gate with the device's own passkey", async () => {
    serve(true);
    await open("/settings?section=safety");
    const key = "gates.autoMerge";
    await waitFor(() => expect(rowsOf(key)).toHaveLength(1));
    await flipKey(key);
    expect(confirm).toHaveBeenCalledOnce();
    expect(sent()).toEqual([
      { path: "/api/sign/challenge", body: { action: { kind: "settings", change: { kind: "config", key, value: "true" } } } },
      { path: "/api/admin/config", body: { key, value: "true", assertion: ASSERTION } },
    ]);
  });

  it("opens a Health check's link to the sign-in setting at a row that says where it changes", async () => {
    serve(true);
    const key = "identity.signIn";
    const fix = { kind: "page", page: "/settings", setting: key, label: "Open sign-in", command: "klyro config set identity.signIn true" } as const;
    routes["GET /api/health"] = { ...healthView(true), checks: [...healthView(true).checks, { name: "identity", status: "warn", detail: "sign-in off", fixes: [fix] }] };
    await open("/system?tab=health");
    const href = (await screen.findByRole("link", { name: "Open sign-in" })).getAttribute("href") ?? "";
    cleanup();
    await open(href);
    await waitFor(() => expect(rowsOf(key)).toHaveLength(1));
    expect(controls(rowOf(key))).toBe(0);
    expect(rowOf(key).textContent).toContain(SENTENCE);
    expect(sent()).toEqual([]);
  });

  it("keeps every control on the localhost page", async () => {
    serve(true, everyKey(true));
    routes["GET /api/identity"] = { signIn: false, passkey: true, signedIn: false, recovery: "" };
    await open("/settings?section=safety", false);
    expect(document.body.textContent).not.toContain(SENTENCE);
    expect(controls(rowOf("sessions.sandbox.enabled"))).toBeGreaterThan(0);
  });

  it.each([true, false])("leaves Access only what closes a way in (a passkey on the Mac: %s)", async (registered) => {
    serve(registered);
    await open("/settings?section=access");
    const remote = card("Remote access");
    expect(within(remote).getAllByRole("button").map((b) => b.textContent)).toEqual(["Turn off", "Remove"]);
    expect(remote.querySelector("input")).toBeNull();
    // Set up with its port, and Generate a code.
    expect(within(remote).getAllByText(SENTENCE)).toHaveLength(2);
    for (const command of ["remote setup", "remote enroll", "config set"]) expect(remote.textContent).not.toContain(command);
    expect(remote.textContent).toContain("a one-time code from Access on Klyro's Mac");

    const mac = card("Passkey");
    expect(controls(mac)).toBe(0);
    expect(within(mac).getByText(SENTENCE)).toBeTruthy();
    expect(mac.textContent).toContain(registered ? `Klyro's Mac has a passkey, since ${new Date("2026-12-14T10:00:00Z").toLocaleString()}.` : "Klyro's Mac has no passkey.");
    expect(mac.textContent).not.toContain("klyro passkey remove");
  });

  it("shows the kind of the Mac's passkey and of each device's, and explains a classical one with no control this page lacks", async () => {
    const view = remoteView(true);
    const [phone] = view.keys;
    if (phone === undefined) throw new Error("no key");
    routes["GET /api/admin/remote"] = {
      ...view,
      passkey: { ...view.passkey, keyKind: { algorithm: "ES256", quantumSafe: false } },
      keys: [{ ...phone, keyKind: { algorithm: "ES256", quantumSafe: false } }, { ...phone, id: "tabletkey12345", label: "tablet", keyKind: { algorithm: "ML-DSA-44", quantumSafe: true } }],
    } satisfies RemoteView;
    await open("/settings?section=access");
    const mac = card("Passkey");
    expect(mac.textContent).toContain("classical, ES256");
    expect(mac.textContent).toContain("do it on Klyro's Mac");
    expect(controls(mac)).toBe(0);
    const devices = card("Remote access");
    for (const words of ["classical, ES256", "quantum-safe, ML-DSA-44", "a new code from Access on Klyro's Mac"]) expect(devices.textContent).toContain(words);
    for (const words of ["use Replace", "a new code from here"]) expect(mac.textContent + (devices.textContent ?? "")).not.toContain(words);

    confirm.mockReturnValue(false);
    await click(within(devices).getAllByRole("button", { name: /^Remove /, hidden: true })[0] as HTMLElement);
    expect(confirm).toHaveBeenCalledOnce();
    for (const words of ["The device is signed out", "the MCP clients its passkey approved lose their access"]) expect(confirm.mock.calls[0]?.[0]).toContain(words);
    expect(sent()).toEqual([]);
  });

  it.each([true, false])("shows the rows of remote access and sign-in without a control, and no notice in Access (a passkey on the Mac: %s)", async (registered) => {
    serve(registered, configView({ "remote.enabled": "true", "remote.login": '"o@example.com"', "remote.full": "true", "remote.port": "6790" }, registered));
    await open("/settings?section=access");
    const values = { "remote.enabled": "On", "remote.login": "o@example.com", "remote.full": "On", "remote.port": "6790", "remote.httpsPort": "8443", "identity.signIn": "On" };
    for (const [key, value] of Object.entries(values)) {
      expect(rowOf(key).querySelector(".setting-value")?.textContent, key).toBe(value);
      expect(within(rowOf(key)).getByText(SENTENCE), key).toBeTruthy();
      expect(controls(rowOf(key)), key).toBe(0);
      expect(rowOf(key).querySelector("code"), key).toBeNull();
    }
    expect(controls(rowOf("inbox.port"))).toBeGreaterThan(0);
    expect(card("Access settings").querySelector("p.notice")).toBeNull();
  });

  it("keeps the reason of a Health fix, without its button and command", async () => {
    await open("/system?tab=health");
    const fix = screen.getByText("Workers run unconfined.").closest(".pending") as HTMLElement;
    expect(within(fix).getByText(SENTENCE)).toBeTruthy();
    expect(controls(fix)).toBe(0);
    expect(fix.querySelector("code")).toBeNull();
    expect(screen.getByRole("button", { name: "Keep the bypass" })).toBeTruthy();
    expect(screen.getAllByText(SENTENCE)).toHaveLength(1);
  });

  it("shows markup in a value as text", async () => {
    const xss = "<img src=x onerror=alert(1)>";
    serve(true, configView({ "sessions.sandbox.writable": JSON.stringify([xss]) }));
    await open("/settings?section=safety");
    expect(within(rowOf("sessions.sandbox.writable")).getByText(xss).tagName).toBe("LI");
    expect(document.querySelector("img[src='x']")).toBeNull();
  });

  it("counts a changed row without a control in its block", async () => {
    serve(true, configView({ "runtimes.claude-code.plugin": "false" }));
    await open("/settings?section=safety");
    expect(controls(rowOf("runtimes.claude-code.plugin"))).toBe(0);
    const badge = (name: string) => screen.getByRole("group", { name: `Settings: ${name}` }).querySelector(".setting-block-head > .k-badge")?.textContent;
    expect(badge("Runtimes")).toBe("1 changed");
    expect(badge("Sandbox")).toBeUndefined();
  });

  it.each([true, false])("says that a value with no default is changed only when the config file sets it (%s)", async (set) => {
    const view = configView();
    serve(true, { ...view, fields: view.fields.map((f) => {
      if (f.key !== "sessions.sandbox.writable") return f;
      const { default: _, ...rest } = f;
      return { ...rest, set };
    }) });
    await open("/settings?section=safety");
    expect(within(rowOf("sessions.sandbox.writable")).queryByText(CHANGED) !== null).toBe(set);
  });

  it.each(["not JSON", '{"a":1}', "[1]"])("shows a list value that is %s as it came, and keeps the section", async (value) => {
    serve(true, configView({ "sessions.sandbox.writable": value }));
    await open("/settings?section=safety");
    expect(rowOf("sessions.sandbox.writable").querySelector(".setting-value")?.textContent).toBe(value);
    expect(rowOf("sensitivePaths")).toBeTruthy();
  });

  it.each([
    ["sessions.sandbox.enabled", "Safety"],
    ["sessions.worker.runtime", "Roles"],
  ])("opens the section of %s and focuses its row", async (key, section) => {
    await open(`/settings?setting=${key}`);
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(section);
    await waitFor(() => expect(document.activeElement).toBe(rowOf(key)));
    expect(sent()).toEqual([]);
  });

  it("finds the guard by search, and focuses its row", async () => {
    await open("/settings");
    fireEvent.change(screen.getByLabelText("Find a setting"), { target: { value: "guard" } });
    await click(within(screen.getByRole("region", { name: "Search results" })).getByRole("link", { name: "Klyro plugin" }));
    expect(document.activeElement).toBe(rowOf("runtimes.claude-code.plugin"));
  });
});

describe("the passkey notice", () => {
  const notice = (name: string) => card(name).querySelector("p.notice")?.textContent;
  const labels = (keys: readonly string[]) => keys.map((key) => settingLabel(key));

  it("names the signed rows this page can change, and Klyro's Mac", async () => {
    serve(false);
    await open("/settings?section=safety");
    const named = (name: string) => notice(name)?.split(": ")[1]?.split(". ")[0]?.split(", ");
    expect(named("Safety")).toEqual(
      labels(["gates.autoMerge", "gates.holdNewDependencies", "gates.requireSignature", "gates.acceptResults", "gates.upheldFindings", "gates.messagePeople", "gates.breakingChanges", "gates.folderTrust", "qualityGate.requiredScanners", "qualityGate.semgrepConfig", "github.checksApp.id", "sensitivePaths", "gates.sensitiveExcept", "github.acceptedBypass"]),
    );
    expect(named("Housekeeping")).toEqual(["Disposable ignored files", "What updates follow", "Auto update", "Version pull request", ...labels(["selfImprovement.fixes", "selfImprovement.autoMerge", "selfImprovement.requireSignature", "selfImprovement.qualityGate", "selfImprovement.repo"])]);
    for (const name of ["Safety", "Housekeeping"]) {
      expect(notice(name)).toContain("Register one on Klyro's Mac first.");
      expect(notice(name)).not.toContain("terminal");
    }
  });

  it("is not there when no row it could name is left, or once the Mac has a passkey", async () => {
    const view = configView({}, false);
    serve(false, { ...view, fields: view.fields.map((f) => ({ ...f, signed: f.signed && configStaysOnMac(f.key) })) });
    await open("/settings?section=safety");
    expect(notice("Safety")).toBeUndefined();
    cleanup();
    serve(true);
    await open("/settings?section=safety");
    for (const name of ["Safety", "Housekeeping"]) expect(notice(name)).toBeUndefined();
  });
});

describe("turning remote access off", () => {
  /** Makes one route answer with `respond`, or fail as a lost network does. */
  function answerWith(route: string, respond?: () => Response) {
    const others = fetch;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path !== route) return others(path, init);
      if (respond === undefined) throw new TypeError("Load failed");
      return respond();
    });
  }
  const ACTION = "/api/admin/action";

  it("asks more on the Tailscale page, and sends nothing when declined", async () => {
    confirm.mockReturnValue(false);
    await open("/settings?section=access");
    await turnOff();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(`${OFF_QUESTION} This device stops reaching Klyro too, and only Klyro's Mac can turn remote access on again.`);
    expect(sent()).toEqual([]);
  });

  it("asks the same question as before on the localhost page", async () => {
    confirm.mockReturnValue(false);
    routes["GET /api/identity"] = { signIn: false, passkey: true, signedIn: false, recovery: "" };
    await open("/settings?section=access", false);
    await turnOff();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(OFF_QUESTION);
  });

  it.each([
    ["the network fails", undefined, "Load failed"],
    ["a 502 comes without JSON", () => new Response("<h1>Bad gateway</h1>", { status: 502 }), "request failed (502)"],
    ["a 200 is not JSON", () => new Response("<h1>Tailscale</h1>", { status: 200 }), "the answer was not Klyro's"],
    ["a 200 is not the answer", () => new Response("{}", { status: 200 }), "the answer was not Klyro's"],
  ] as ReadonlyArray<[string, (() => Response) | undefined, string]>)("says it is probably off, and why, when %s", async (_, respond, why) => {
    answerWith(ACTION, respond);
    await open("/settings?section=access");
    await turnOff();
    expect(screen.getByText(PROBABLY_OFF).textContent).toContain(`(${why})`);
    expect(screen.queryByText(/Not done/)).toBeNull();
  });

  it.each([
    ["the challenge's network fails", () => answerWith("/api/sign/challenge"), "Load failed"],
    ["the passkey prompt is cancelled", () => passkey.get.mockRejectedValue(dismissed()), dismissed().message],
    ["Klyro refuses", () => answerWith(ACTION, () => new Response(JSON.stringify({ error: REFUSAL }), { status: 403 })), REFUSAL],
  ] as ReadonlyArray<[string, () => unknown, string]>)("says it was not done when %s", async (_, arrange, text) => {
    arrange();
    await open("/settings?section=access");
    await turnOff();
    expect(screen.getByText(`Not done: ${text}`)).toBeTruthy();
    expect(screen.queryByText(PROBABLY_OFF)).toBeNull();
  });

  it("never says so of removing a device, or on the localhost page", async () => {
    answerWith(ACTION);
    await open("/settings?section=access");
    await removeDevice();
    expect(screen.getByText("Not done: Load failed")).toBeTruthy();
    cleanup();
    routes["GET /api/identity"] = { signIn: false, passkey: false, signedIn: false, recovery: "" };
    routes["GET /api/admin/remote"] = remoteView(false);
    await open("/settings?section=access", false);
    await turnOff();
    expect(screen.getByText("Not done: Load failed")).toBeTruthy();
    expect(screen.queryByText(PROBABLY_OFF)).toBeNull();
  });

  it("leaves api() as it was for its other callers", async () => {
    answerWith("/api/x", () => new Response("not JSON", { status: 200 }));
    await expect(api("/api/x")).resolves.toEqual({});
    answerWith("/api/x", () => new Response("not JSON", { status: 502 }));
    const error = await api("/api/x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: "request failed (502)", status: 502 });
  });
});
