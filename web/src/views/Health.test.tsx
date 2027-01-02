// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CheckFix, HEALTH_COMMANDS, HEALTH_LABELS, type HealthAction, type HealthCheck, type HealthView, type SignalRow, STALL_FIX_CAUSES, type StallFixRow } from "../../../src/web/shared-admin";
import { App } from "../App";
import { at, type Call, fail, stubFetch } from "../test-fetch";
import { removePasskey, stubPasskey } from "../test-passkey";
import { SETTINGS_VIEW } from "./settings/test-defaults";

configure({ asyncUtilTimeout: 3_000 });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let confirm: ReturnType<typeof vi.fn>;
const writeText = vi.fn(async (_text: string) => {});

const viewOf = (checks: readonly HealthCheck[], passkey = false): HealthView => ({ at: new Date().toISOString(), passkey, checks, fixes: [], signals: [] });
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
    const runtime: CheckFix = { kind: "page", page: "/settings", setting: "runtimes.claude-code.command", label: "Sign in to Claude Code in Settings", command: "klyro runtime sign-in claude-code" };
    await open(withFixes(status, signIn, linear, runtimes, runtime));
    const item = itemOf("disk");
    expect(primaryOf(item)).toBeUndefined();
    const link = within(item).getByRole("link", { name: "Open sign-in", hidden: true });
    expect(link.getAttribute("href")).toBe("/settings?setting=identity.signIn");
    expect(link.parentElement?.querySelector("code")?.textContent).toBe(signIn.command);
    expect(within(item).getByRole("link", { name: "Open Linear", hidden: true }).getAttribute("href")).toBe("/settings?setting=providers.linear");
    expect(within(item).getByRole("link", { name: runtime.label, hidden: true }).getAttribute("href")).toBe("/settings?setting=runtimes.claude-code.command");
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

describe("Automatic fixes", () => {
  const MINUTE = 60_000;
  const NOT_SOLVED = { outcome: "not-cleared" } as const;
  /** A stall of its own per `n`, `n` minutes ago: a restart, solved unless told otherwise. */
  const stall = (n: number, over: Partial<StallFixRow> = {}): StallFixRow => ({
    at: new Date(Date.now() - n * MINUTE).toISOString(),
    session: `klyro-worker-o-r-${n}`,
    track: "o/r#1",
    ticket: `o/r#${n}`,
    title: `Ticket ${n}`,
    head: String(1_000 + n),
    cause: "api-error",
    action: "restart",
    what: `restarted klyro-worker-o-r-${n}`,
    outcome: "cleared",
    ...over,
  });
  const review = (n: number, over: Partial<StallFixRow> = {}) => stall(n, { cause: "review-finding", action: "message", pr: `o/r#${n + 100}`, head: "abcdef1234567890", ...over });
  const stalls = (count: number, over: Partial<StallFixRow> = {}) => Array.from({ length: count }, (_, i) => stall(i + 1, over));

  const show = async (fixes: readonly StallFixRow[], over: Partial<HealthView> = {}) => {
    routes["GET /api/health"] = { ...viewOf([]), fixes, ...over };
    at("/system?tab=health");
    render(<App />);
    await screen.findByText(/^Checked /);
  };
  /** The next read of the page brings these. */
  const readAgain = async (fixes: readonly StallFixRow[]) => {
    routes["GET /api/health?refresh=1"] = { ...viewOf([]), fixes };
    await click(named("Check again"));
  };
  const section = () => screen.getByRole("heading", { name: "Automatic fixes" }).closest("section") as HTMLElement;
  const items = () => [...section().querySelectorAll<HTMLElement>(".health-fix")];
  const names = () => items().map((i) => i.querySelector(".health-fix-name")?.textContent);
  const rowOf = (name: string) => items().find((i) => i.querySelector(".health-fix-name")?.textContent === name) as HTMLElement;
  const detailsOf = (name: string) => rowOf(name).querySelector("details") as HTMLDetailsElement;
  const openRow = (name: string) =>
    act(async () => {
      const details = detailsOf(name);
      details.open = true;
      fireEvent(details, new Event("toggle"));
    });
  /** What shows while every row is closed. */
  const closedText = () => {
    const copy = section().cloneNode(true) as HTMLElement;
    for (const inside of copy.querySelectorAll("details > :not(summary)")) inside.remove();
    return copy.textContent ?? "";
  };

  it("sums the rows up, and puts what is not solved first, then what waits", async () => {
    await show([stall(1), review(2, { action: "report", outcome: "reported" }), review(2, { outcome: "pending" }), stall(3, NOT_SOLVED), stall(4, { outcome: "ended" }), review(5, { action: "report", outcome: "reported" }), stall(6, NOT_SOLVED)]);
    expect(names()).toEqual(["Ticket 3", "Ticket 6", "Ticket 2", "Ticket 1", "Ticket 4", "Ticket 5"]);
    const summary = section().querySelector(".health-fix-summary")?.textContent ?? "";
    expect(summary).toBe("6 in the last day: 2 not solved, 1 waiting, 1 solved, 1 told to a manager, 1 ended with its session.");
    const [total, ...counts] = [...summary.replace("the last day", "").matchAll(/\d+/g)].map((m) => Number(m[0]));
    expect(total).toBe(items().length);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(total);
  });

  it("shows ten rows, and the rest with the button, which gives the focus to the first of them", async () => {
    await show(stalls(14));
    expect(items()).toHaveLength(10);
    await click(named("Show all 14"));
    expect(items()).toHaveLength(14);
    expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
    expect(document.activeElement).toBe(rowOf("Ticket 11").querySelector("summary"));
  });

  it("always shows every row that is not solved", async () => {
    await show([...stalls(12, NOT_SOLVED), stall(13), stall(14)]);
    expect(names()).toContain("Ticket 12");
    expect(items()).toHaveLength(12);
    expect(named("Show all 14")).toBeTruthy();
  });

  it("shows no session and no code name before a row is opened", async () => {
    const { ticket: _, title: _title, ...short } = stall(5, { session: "klyro-manager-o-r-1", cause: "ready-short", action: "report", outcome: "reported" });
    await show([stall(1, NOT_SOLVED), review(2), stall(3, { cause: "unclassified", action: "message" }), stall(4, { cause: "unsent-prompt", action: "report", outcome: "reported" }), short]);
    const text = closedText();
    expect(text).toContain("Ticket 1");
    expect(text).toContain("The track had too few tickets ready to start");
    expect(text).not.toMatch(/klyro-(worker|manager)/);
    for (const code of STALL_FIX_CAUSES.filter((c) => c.includes("-") || c === "unclassified")) expect(text, code).not.toContain(code);
  });

  it("holds the names, the pull request and its commit in a review row, and no commit in a restart or a compaction", async () => {
    await show([review(1, { action: "raise", outcome: "raised", count: 2, what: "raised it" }), stall(2), stall(3, { cause: "unclassified", action: "message" })]);
    const inside = (name: string) => detailsOf(name).textContent ?? "";
    for (const text of ["klyro-worker-o-r-1", "review-finding", "o/r#101", "abcdef1", "raised it", "Tries before2"]) expect(inside("Ticket 1")).toContain(text);
    expect(inside("Ticket 1")).not.toContain("abcdef12");
    for (const [name, head] of [["Ticket 2", "1002"], ["Ticket 3", "1003"]] as const) {
      expect(inside(name)).not.toContain("commit");
      expect(inside(name)).not.toContain(head);
    }
  });

  it("names a row by its ticket's ref with no title, and a short track by its short name", async () => {
    routes["GET /api/tracks/names"] = { names: [{ ref: "o/r#1", name: "providers" }] };
    const { title: _, ...untitled } = stall(1);
    const { ticket: _ticket, title: _title, ...short } = stall(2, { cause: "ready-short", action: "report", outcome: "reported" });
    await show([untitled, short]);
    await waitFor(() => expect(names()).toEqual(["o/r#1", "providers"]));
  });

  it("keeps an open row and Show all when a new read brings one more", async () => {
    const before = stalls(12);
    await show(before);
    await openRow("Ticket 10");
    // The new row takes a place among the first ten; the open one stays.
    await readAgain([stall(0), ...before]);
    expect(names()).toContain("Ticket 0");
    expect(detailsOf("Ticket 10").open).toBe(true);
    await click(named("Show all 13"));
    await readAgain([stall(0, { ticket: "o/r#99", title: "Another", session: "klyro-worker-o-r-99" }), stall(0), ...before]);
    expect(items()).toHaveLength(14);
    expect(detailsOf("Ticket 10").open).toBe(true);
    expect(items().filter((i) => i.querySelector("details")?.open)).toHaveLength(1);
  });

  it("links a row that is not solved to its ticket on the Board, outside its summary", async () => {
    const { title: _, ...untitled } = stall(2, NOT_SOLVED);
    await show([stall(1, NOT_SOLVED), untitled, stall(3)]);
    const link = within(rowOf("Ticket 1")).getByRole("link", { name: "Open on the Board: Ticket 1" });
    expect(link.getAttribute("href")).toBe("/board?ticket=o%2Fr%231");
    expect(link.closest("details")).toBeNull();
    expect(within(rowOf("o/r#2")).getByRole("link", { name: "Open on the Board: o/r#2" })).toBeTruthy();
    expect(rowOf("Ticket 1").textContent).toContain("Its manager decides what happens next; you are asked if you are needed.");
    expect(rowOf("Ticket 3").textContent).not.toContain("Its manager decides");
    expect(rowOf("Ticket 3").querySelector('a[href^="/board"]')).toBeNull();
  });

  it("links a row to its session, but not one whose session ended", async () => {
    await show([stall(1), stall(2, { outcome: "ended" })]);
    expect(within(rowOf("Ticket 1")).getByRole("link", { name: "Open the session", hidden: true }).getAttribute("href")).toBe("/sessions?session=klyro-worker-o-r-1");
    expect(rowOf("Ticket 2").querySelector("a")).toBeNull();
  });

  it("shows markup in a title and in the log's text as text", async () => {
    const title = "<b onclick=alert(1)>title</b>";
    const what = "<img src=x onerror=1>";
    await show([stall(1, { title, what, ...NOT_SOLVED })]);
    expect(names()).toEqual([title]);
    expect(rowOf(title).textContent).toContain(what);
    expect(section().querySelector("b, img")).toBeNull();
    expect(rowOf(title).querySelector(".health-fix-next a")?.getAttribute("href")).toBe("/board?ticket=o%2Fr%231");
  });

  it("says when there was no fix, and when the record could not be read", async () => {
    await show([]);
    expect(section().textContent).toContain("Klyro made no automatic fix in the last 7 days.");
    expect(section().textContent).toContain("When a session stops making progress, Klyro nudges it or tells its manager.");
    cleanup();
    await show([], { fixesUnread: true });
    expect(section().textContent).toContain("Klyro could not read its record of fixes.");
    expect(section().textContent).not.toContain("in the last");
  });
});

describe("what slows work down", () => {
  const signal = (over: Partial<SignalRow> = {}): SignalRow => ({
    kind: "conflicted-often",
    ticket: "o/r#2",
    title: "Fix the build",
    track: "o/r#1",
    pr: "o/r#10",
    count: 5,
    since: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
    text: "o/r#10 had merge conflicts on 5 different commits",
    ...over,
  });
  const show = async (signals: readonly SignalRow[], over: Partial<HealthView> = {}) => {
    routes["GET /api/health"] = { ...viewOf([]), signals, ...over };
    at("/system?tab=health");
    render(<App />);
    await screen.findByText(/^Checked /);
  };
  const section = () => screen.getByRole("heading", { name: "What slows work down" }).closest("section") as HTMLElement;
  const rows = () => within(section()).getAllByRole("listitem");

  it("shows each signal's title or ref, its sentence, its age, whether it got worse, and a link when it has a track", async () => {
    const { title: _, ...untitled } = signal({ kind: "many-review-rounds", ticket: "o/r#3", text: "Reviewers asked for changes 6 times on o/r#11" });
    const { title: _title, track: _track, pr: _pr, ...untracked } = signal({ kind: "holds-up-many", ticket: "o/r#4", text: "4 open tickets wait on o/r#4" });
    await show([signal({ worseAt: new Date().toISOString() }), untitled, untracked]);
    expect(rows().map((r) => r.querySelector("h4")?.textContent)).toEqual(["Fix the build", "o/r#3", "o/r#4"]);
    expect(rows().map((r) => r.querySelector("h4 + p")?.textContent)).toEqual(["o/r#10 had merge conflicts on 5 different commits", "Reviewers asked for changes 6 times on o/r#11", "4 open tickets wait on o/r#4"]);
    for (const row of rows()) expect(row.textContent).toMatch(/Began 3\s?h/);
    expect(rows().map((r) => within(r).queryByText("Got worse") !== null)).toEqual([true, false, false]);
    expect(rows().map((r) => r.querySelector("a")?.getAttribute("href"))).toEqual(["/board?ticket=o%2Fr%232", "/board?ticket=o%2Fr%233", undefined]);
  });

  it("shows a signal about the computer as such, with no link, beside one about a ticket", async () => {
    const errors = vi.spyOn(console, "error");
    const since = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const memory = "This computer has been short of memory for at least 3 hours; node uses the most";
    const disk = "This computer has had less than 10 GB of free disk space for at least 3 hours";
    await show([{ kind: "low-memory", count: 3, since, text: memory }, signal(), { kind: "low-disk", count: 3, since, text: disk }]);
    expect(rows().map((r) => r.querySelector("h4")?.textContent)).toEqual(["This computer", "Fix the build", "This computer"]);
    expect(rows().map((r) => r.querySelector("h4 + p")?.textContent)).toEqual([memory, "o/r#10 had merge conflicts on 5 different commits", disk]);
    for (const row of rows()) expect(row.textContent).toMatch(/Began 3\s?h/);
    expect(rows().map((r) => r.querySelector("a")?.getAttribute("href"))).toEqual([undefined, "/board?ticket=o%2Fr%232", undefined]);
    expect(errors.mock.calls.filter(([message]) => String(message).includes("key"))).toEqual([]);
    errors.mockRestore();
  });

  it("shows the weekly usage of each runtime as AI usage, with no link, beside one about the computer", async () => {
    const errors = vi.spyOn(console, "error");
    const since = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const disk = "This computer has had less than 10 GB of free disk space for at least 3 hours";
    const claude = "Claude Code has used 50% of its weekly usage; at this pace it runs out before the reset";
    const codex = "Codex CLI has used up its weekly usage";
    await show([
      { kind: "usage-running-out", runtime: "claude-code", count: 100, since, text: claude },
      { kind: "low-disk", count: 3, since, text: disk },
      { kind: "usage-running-out", runtime: "codex", count: 120, since, text: codex },
    ]);
    expect(rows().map((r) => r.querySelector("h4")?.textContent)).toEqual(["AI usage", "This computer", "AI usage"]);
    expect(rows().map((r) => r.querySelector("h4 + p")?.textContent)).toEqual([claude, disk, codex]);
    for (const row of rows()) expect(row.querySelector("a")).toBeNull();
    expect(errors.mock.calls.filter(([message]) => String(message).includes("key"))).toEqual([]);
    errors.mockRestore();
  });

  it("stands after the checks that need the owner and before those that pass, and leaves the heading alone", async () => {
    await show([signal()], { checks: [...many("ok", 2), ...many("fail", 1)] });
    expect(tabHeading()).toBe("One check fails, 2 pass");
    const needs = screen.getByRole("list", { name: "What needs you" });
    const passing = screen.getByRole("heading", { name: "Passing" });
    expect(needs.compareDocumentPosition(section()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(section().compareDocumentPosition(passing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
    await show([signal()], { checks: many("ok", 2) });
    expect(tabHeading()).toBe("All 2 checks pass");
  });

  it("shows markup in a title as text", async () => {
    const title = "<img src=x onerror=alert(1)><b>title</b>";
    await show([signal({ title })]);
    expect(rows()[0]?.querySelector("h4")?.textContent).toBe(title);
    expect(section().querySelector("img, b")).toBeNull();
  });

  it("says when nothing is slow, and when the record could not be read", async () => {
    await show([]);
    expect(section().textContent).toContain("Nothing slows work down right now.");
    cleanup();
    await show([], { signalsUnread: true });
    expect(section().textContent).toContain("Klyro could not read its record of signals.");
    expect(section().textContent).not.toContain("Nothing slows");
  });
});
