// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CheckFix, HEALTH_COMMANDS, HEALTH_LABELS, type HealthAction, type HealthCheck, type HealthView } from "../../../src/web/shared-admin";
import { App } from "../App";
import { at, type Call, fail, stubFetch } from "../test-fetch";
import { removePasskey, stubPasskey } from "../test-passkey";
import { SETTINGS_VIEW } from "./settings/test-defaults";

configure({ asyncUtilTimeout: 3_000 });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let confirm: ReturnType<typeof vi.fn>;
const writeText = vi.fn(async (_text: string) => {});

const viewOf = (checks: readonly HealthCheck[], passkey = false): HealthView => ({ at: new Date().toISOString(), passkey, checks, fixes: [] });
const many = (status: HealthCheck["status"], n: number): HealthCheck[] => Array.from({ length: n }, (_, i) => ({ name: `${status} check ${i}`, status, detail: `${status} detail ${i}` }));

function serve(checks: readonly HealthCheck[], passkey = false) {
  routes["GET /api/health"] = viewOf(checks, passkey);
  routes["GET /api/health?refresh=1"] = viewOf(checks, passkey);
}

beforeEach(() => {
  calls = [];
  routes = {
    "GET /api/decisions": { decisions: [], passkey: false },
    "GET /api/sessions": { sessions: [] },
    "GET /api/settings": SETTINGS_VIEW,
    "GET /api/health/jobs": {},
    "POST /api/health/run": { command: "klyro x", ok: true, lines: ["it ran"] },
  };
  stubFetch(
    () => routes,
    () => calls,
  );
  confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removePasskey();
  Reflect.deleteProperty(navigator, "clipboard");
});

const tabHeading = () => document.querySelector("main [role=tabpanel] h2")?.textContent;
const sent = () => calls.filter((c) => c.body !== undefined).map(({ path, body }) => ({ path, body }));
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const named = (name: string) => screen.getByRole("button", { name, hidden: true }) as HTMLButtonElement;
/** The list item that holds a check, found by its name as `klyro doctor` prints it. */
const itemOf = (name: string) => screen.getByText(name, { selector: ".health-meta > code" }).closest("li") as HTMLElement;
const banners = () => document.querySelectorAll(".k-banner");

async function open(checks: readonly HealthCheck[], options: { passkey?: boolean; remote?: boolean } = {}) {
  serve(checks, options.passkey);
  at("/system?tab=health");
  render(<App remote={options.remote === true} />);
  await screen.findByText(/^Checked /);
}

describe("the result", () => {
  it.each<[string, HealthCheck[]]>([
    ["One check fails, 18 pass", [...many("ok", 18), ...many("warn", 2), ...many("fail", 1)]],
    ["2 checks fail, 0 pass", many("fail", 2)],
    ["One check fails, one passes", [...many("ok", 1), ...many("fail", 1)]],
    ["No check fails, 2 need a look", [...many("ok", 3), ...many("warn", 2)]],
    ["No check fails, one needs a look", [...many("ok", 3), ...many("warn", 1)]],
    ["All 21 checks pass", many("ok", 21)],
    ["The one check passes", many("ok", 1)],
    ["No checks ran", []],
  ])("reads %s", async (heading, checks) => {
    await open(checks);
    expect(tabHeading()).toBe(heading);
    expect(screen.queryByRole("heading", { name: "Passing" }) !== null).toBe(checks.some((c) => c.status === "ok"));
  });

  it("shows no result before the answer, with every maintenance action", async () => {
    routes["GET /api/health"] = () => new Promise(() => {});
    at("/system?tab=health");
    render(<App />);
    expect(await screen.findByText("Running the checks…")).toBeTruthy();
    expect(tabHeading()).toBe("Health");
    for (const action of ACTIONS) expect(named(buttonName(action)).disabled).toBe(false);
    expect(screen.queryByText(/^Checked /)).toBeNull();
  });

  it("shows no result when the read fails, and still installs the jobs after its question", async () => {
    routes["GET /api/health"] = fail(500, "boom");
    routes["GET /api/health?refresh=1"] = fail(500, "boom");
    at("/system?tab=health");
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load: boom");
    expect(tabHeading()).toBe("Health");
    for (const action of ACTIONS) expect(named(buttonName(action))).toBeTruthy();
    await click(named("Run: Install the scheduled jobs"));
    expect(confirm).toHaveBeenCalledOnce();
    expect(sent()).toEqual([{ path: "/api/health/run", body: { action: "install" } }]);
  });

  it("runs the checks again past the cache, and says when they could not run", async () => {
    await open(many("ok", 2));
    serve(many("fail", 1));
    await click(named("Check again"));
    expect(calls.some((c) => c.path === "/api/health?refresh=1")).toBe(true);
    expect(tabHeading()).toBe("One check fails, 0 pass");
    routes["GET /api/health?refresh=1"] = fail(500, "no answer");
    await click(named("Check again"));
    expect((await screen.findByText("no answer")).closest("[role=status]")).not.toBeNull();
  });
});

describe("the checks", () => {
  const mixed: HealthCheck[] = [
    { name: "git", status: "ok", detail: "git 2.54" },
    { name: "jobs", status: "warn", detail: "runner not scheduled" },
    { name: "constructor", status: "fail", detail: "odd" },
    { name: "disk", status: "ok", detail: "28 worktrees" },
    { name: "new thing", status: "fail", detail: "unknown" },
    { name: "gates", status: "warn", detail: "loosened" },
    { name: "tmux", status: "ok", detail: "tmux 3.8a" },
  ];

  it("puts failures first, then warnings, in the server's order and open, and every check once", async () => {
    await open(mixed);
    const list = screen.getByRole("list", { name: "What needs you" });
    expect(within(list).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["constructor", "new thing", "Scheduled jobs", "Gates"]);
    expect(list.closest("details")).toBeNull();
    expect(list.querySelector("details")).toBeNull();
    expect([...document.querySelectorAll(".health-meta > code")].map((c) => c.textContent).sort()).toEqual(mixed.map((c) => c.name).sort());
    for (const check of mixed) expect(screen.getAllByText(check.detail), check.name).toHaveLength(1);
    for (const name of ["constructor", "new thing"]) expect(within(itemOf(name)).getByText("fail")).toBeTruthy();
    for (const name of ["jobs", "gates"]) expect(within(itemOf(name)).getByText("warn")).toBeTruthy();
  });

  it("groups what passes, closed, with its labels and count", async () => {
    await open([...mixed.filter((c) => c.status === "ok"), { name: "new thing", status: "ok", detail: "d1" }, { name: "constructor", status: "ok", detail: "d2" }]);
    const groups = [...document.querySelectorAll<HTMLDetailsElement>("details.health-group")];
    expect(groups.map((g) => [g.open, ...[...(g.querySelector("summary")?.children ?? [])].map((c) => c.textContent)])).toEqual([
      [false, "Tools", "git, tmux", "2 pass"],
      [false, "Storage", "Disk", "one passes"],
      [false, "Other", "new thing, constructor", "2 pass"],
    ]);
    expect(within(groups[1] as HTMLElement).getByText("28 worktrees")).toBeTruthy();
  });

  it("shows as many banners as the sidebar counts to fix", async () => {
    await open([...many("fail", 3), ...many("warn", 2), ...many("ok", 1)]);
    expect(banners()).toHaveLength(3);
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Views" }).textContent).toContain("3 to fix"));
  });

  it.each(["ok", "warn", "fail"] as const)("shows markup in the detail of a check with status %s as text", async (status) => {
    const detail = "<b onclick=alert(1)>x</b>";
    await open([{ name: "git", status, detail }]);
    expect(screen.getByText(detail).tagName).toBe("P");
    expect(document.querySelector("b[onclick]")).toBeNull();
  });
});

const SETTING: CheckFix = { kind: "setting", key: "github.acceptedBypass", value: '["o/r"]', label: "Keep the bypass", command: "klyro config set github.acceptedBypass", why: "You know it." };
const ACTION: CheckFix = { kind: "action", action: "janitor-run", label: "Free some space", command: "klyro janitor run" };
const PAGE: CheckFix = { kind: "page", page: "/settings", section: "access", label: "Set it up in Settings", command: "klyro remote setup" };
const COMMAND: CheckFix = { kind: "command", command: "gh auth login", why: "Only you can do that." };
const ON_MAC: CheckFix = { kind: "setting", key: "sessions.sandbox.enabled", value: "true", label: "Turn it on", command: "klyro config set sessions.sandbox.enabled true", why: "Workers run unconfined." };
const withFixes = (status: HealthCheck["status"], ...fixes: CheckFix[]): HealthCheck[] => [{ name: "disk", status, detail: "d", fixes }];
/** The button a banner or a row shows beside its text. */
const primaryOf = (item: HTMLElement) => item.querySelector(".k-banner > button, .health-row > button")?.textContent;

describe.each(["fail", "warn", "ok"] as const)("the fixes of a check with status %s", (status) => {
  it("signs a setting fix and sends it, with its command and reason in view", async () => {
    const passkey = stubPasskey();
    routes["POST /api/admin/sign"] = { challenge: "abc" };
    routes["POST /api/admin/config"] = { command: "klyro config set", config: {} };
    await open(withFixes(status, PAGE, SETTING), { passkey: true });
    const item = itemOf("disk");
    expect(primaryOf(item)).toBe("Keep the bypass");
    expect(within(item).getByText(SETTING.command)).toBeTruthy();
    expect(within(item).getByText("You know it.")).toBeTruthy();
    await click(named("Keep the bypass"));
    expect(passkey.get).toHaveBeenCalledOnce();
    expect(sent()).toEqual([
      { path: "/api/admin/sign", body: { action: { kind: "config", key: "github.acceptedBypass", value: '["o/r"]' } } },
      { path: "/api/admin/config", body: { key: "github.acceptedBypass", value: '["o/r"]', assertion: { id: "fake-assertion" } } },
    ]);
  });

  it("asks before an action fix, sends nothing when declined, and else sends it", async () => {
    await open(withFixes(status, ACTION));
    const item = itemOf("disk");
    expect(primaryOf(item)).toBe("Free some space");
    expect(within(item).getByText("klyro janitor run")).toBeTruthy();
    confirm.mockReturnValueOnce(false);
    await click(named("Free some space"));
    expect(confirm.mock.calls[0]?.[0]).toMatch(/^Clean up now\?/);
    expect(sent()).toEqual([]);
    await click(named("Free some space"));
    expect(sent()).toEqual([{ path: "/api/health/run", body: { action: "janitor-run" } }]);
    expect(screen.getByText("it ran").closest("[role=status]")).not.toBeNull();
  });

  it("shows a page fix and a command fix with no primary button", async () => {
    await open(withFixes(status, PAGE, COMMAND));
    const item = itemOf("disk");
    expect(primaryOf(item)).toBeUndefined();
    expect(within(item).getByRole("link", { name: PAGE.label, hidden: true }).getAttribute("href")).toBe("/settings?section=access");
    expect(within(item).getByText("klyro remote setup")).toBeTruthy();
    expect(within(item).getByText("gh auth login")).toBeTruthy();
    expect(within(item).getByText("Only you can do that.")).toBeTruthy();
    await click(within(item).getByRole("button", { name: "Copy", hidden: true }));
    expect(writeText).toHaveBeenCalledWith("gh auth login");
  });

  it("links to the setting a fix names, with its command, and changes nothing", async () => {
    const signIn: CheckFix = { kind: "page", page: "/settings", setting: "identity.signIn", label: "Open sign-in", command: "klyro config set identity.signIn true" };
    const linear: CheckFix = { kind: "page", page: "/settings", setting: "providers.linear", label: "Open Linear", command: "klyro config explain providers.linear" };
    const runtimes: CheckFix = { kind: "page", page: "/settings", setting: "runtimes", label: "Open runtimes", command: "klyro config explain runtimes" };
    await open(withFixes(status, signIn, linear, runtimes));
    const item = itemOf("disk");
    expect(primaryOf(item)).toBeUndefined();
    const link = within(item).getByRole("link", { name: "Open sign-in", hidden: true });
    expect(link.getAttribute("href")).toBe("/settings?setting=identity.signIn");
    expect(link.parentElement?.querySelector("code")?.textContent).toBe(signIn.command);
    expect(within(item).getByRole("link", { name: "Open Linear", hidden: true }).getAttribute("href")).toBe("/settings?setting=providers.linear");
    // A key with no row of its own.
    expect(within(item).getByRole("link", { name: "Open runtimes", hidden: true }).getAttribute("href")).toBe("/settings?section=advanced");
    await click(link);
    expect(sent()).toEqual([]);
  });

  it("offers no button over Tailscale for a setting that stays on the Mac, and makes the next fix primary", async () => {
    routes["GET /api/decisions"] = { decisions: [], passkey: false, remote: true, full: true };
    await open(withFixes(status, ON_MAC, ACTION), { remote: true });
    const item = itemOf("disk");
    expect(primaryOf(item)).toBe("Free some space");
    expect(within(item).getAllByRole("button", { hidden: true })).toHaveLength(1);
    expect(within(item).getByText("Change this on Klyro's Mac.")).toBeTruthy();
    expect(within(item).getByText("Workers run unconfined.")).toBeTruthy();
    expect(item.textContent).not.toContain("klyro config set");
  });
});

const ACTIONS: readonly HealthAction[] = ["install", "janitor-dry-run", "janitor-run", "janitor-status", "snapshot", "triage", "triage-resume", "scorecard", "uninstall"];
const ASKS: readonly HealthAction[] = ["install", "janitor-run", "uninstall"];
const buttonName = (action: HealthAction) => (action === "uninstall" ? HEALTH_LABELS[action] : `Run: ${HEALTH_LABELS[action]}`);

describe("Maintenance", () => {
  it.each(ACTIONS)("runs %s, after its question where it has one", async (action) => {
    await open([]);
    const button = named(buttonName(action));
    expect(button.getAttribute("aria-label")).toContain(button.textContent);
    expect(within(button.closest("li") as HTMLElement).getByText(HEALTH_COMMANDS[action])).toBeTruthy();
    await click(button);
    expect(confirm).toHaveBeenCalledTimes(ASKS.includes(action) ? 1 : 0);
    expect(sent()).toEqual([{ path: "/api/health/run", body: { action } }]);
  });

  it("signs the uninstall once a passkey is registered", async () => {
    stubPasskey();
    routes["POST /api/admin/sign"] = { challenge: "abc" };
    await open([], { passkey: true });
    await click(named("Uninstall the scheduled jobs"));
    expect(sent()).toEqual([
      { path: "/api/admin/sign", body: { action: { kind: "admin", action: { id: "uninstall" } } } },
      { path: "/api/health/run", body: { action: "uninstall", assertion: { id: "fake-assertion" } } },
    ]);
  });

  it("disables every other action, setting fix and Check again while one runs, and marks that one busy", async () => {
    let answer: (v: unknown) => void = () => {};
    routes["POST /api/health/run"] = () => new Promise((resolve) => (answer = resolve));
    await open([
      { name: "disk", status: "fail", detail: "d", fixes: [ACTION, SETTING] },
      { name: "gates", status: "warn", detail: "d", fixes: [{ ...SETTING, label: "Tighten it" }] },
    ]);
    const names = ["Check again", "Free some space", "Keep the bypass", "Tighten it", ...ACTIONS.map(buttonName)];
    expect(names.filter((name) => named(name).disabled)).toEqual([]);
    await click(named("Run: Take a snapshot now"));
    expect(names.filter((name) => !named(name).disabled)).toEqual([]);
    const running = named("Run: Take a snapshot now");
    expect([running.getAttribute("aria-busy"), running.textContent]).toEqual(["true", "Run"]);
    await act(async () => answer({ command: "klyro snapshot", ok: true, lines: [] }));
    await waitFor(() => expect(names.filter((name) => named(name).disabled)).toEqual([]));
  });
});
