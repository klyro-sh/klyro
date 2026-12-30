// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdatesView } from "../../src/web/shared";
import type { HealthView } from "../../src/web/shared-admin";
import { App } from "./App";

configure({ asyncUtilTimeout: 3_000 });

/** Each route's answer: a body, or a status with its body; a pending one waits until it is answered. */
type Answer = { readonly status: number; readonly body: unknown } | (() => Promise<Response>);
let routes: Record<string, Answer> = {};

beforeEach(() => {
  routes = {};
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const answer = routes[`${method} ${path}`] ?? { status: 404, body: { error: `no route ${method} ${path}` } };
    if (typeof answer === "function") return answer();
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (body: unknown): Answer => ({ status: 200, body });
const failed: Answer = { status: 500, body: { error: "boom" } };

function at(path: string) {
  history.replaceState(null, "", path);
}

/** The table's own scrolling region named `name`; its section, named by the same heading, is a region too. */
function tableRegion(name: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.k-table-wrap[role="region"][aria-label="${name}"]`);
}

/** The element's class list, for a toContain check. */
function classesOf(el: Element | null): string[] {
  return [...(el?.classList ?? [])];
}

describe("Health on the shared components", () => {
  const health: HealthView = {
    at: new Date().toISOString(),
    passkey: false,
    fixes: [],
    signals: [],
    checks: [
      { name: "config", status: "ok", detail: "valid" },
      { name: "jobs", status: "warn", detail: "runner not scheduled" },
      { name: "github", status: "fail", detail: "no token" },
    ],
  };

  it("puts a failure in a banner and a warning in a row, each with its status as a text badge", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = ok(health);
    render(<App />);
    const banner = await screen.findByRole("region", { name: "GitHub sign-in" });
    expect(classesOf(banner)).toContain("k-banner");
    expect(within(banner).getByText("no token")).toBeTruthy();
    expect(classesOf(screen.getByText("fail"))).toContain("k-badge-bad");
    expect(classesOf(screen.getByText("warn"))).toContain("k-badge-warn");
  });

  it("draws the page's buttons in their variants", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = ok(health);
    render(<App />);
    await screen.findByRole("heading", { name: "One check fails, one passes" });
    expect(classesOf(screen.getByRole("button", { name: "Check again" }))).toContain("k-button-secondary");
    expect(classesOf(screen.getByRole("button", { name: "Uninstall the scheduled jobs" }))).toContain("k-button-text-danger");
    expect(classesOf(screen.getByRole("button", { name: "Run: Start the triage now" }))).toContain("k-button-text");
  });

  it("announces the checks as they run", async () => {
    at("/system?tab=health");
    let answer: (r: Response) => void = () => {};
    routes["GET /api/health"] = () => new Promise<Response>((resolve) => (answer = resolve));
    render(<App />);
    expect((await screen.findByText("Running the checks…")).getAttribute("role")).toBe("status");
    await act(async () => answer(new Response(JSON.stringify(health), { status: 200 })));
    expect(await screen.findByRole("heading", { name: "One check fails, one passes" })).toBeTruthy();
  });

  it("shows a failed read as an alert", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = failed;
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load:");
  });
});

describe("Updates on the shared components", () => {
  const updates: UpdatesView = {
    channel: "branch",
    commit: "aaaaaaa1111111",
    built: "aaaaaaa1111111",
    upstream: "origin/main",
    behind: 2,
    fetchedAt: "2026-12-10T11:00:00Z",
    available: [
      { type: "fix", text: "Drafts survive a slow load.", file: "changes/flake.md", commit: "c2", date: "2026-12-10T10:00:00Z", pr: 18, prUrl: "https://github.com/o/r/pull/18" },
      { type: "feature", text: "A new Updates page.", file: "changes/updates.md", commit: "c1", date: "2026-12-09T10:00:00Z", pr: 17 },
    ],
    installed: [{ type: "change", text: "Older work.", file: "changes/old.md", commit: "c0", date: "2026-12-01T10:00:00Z" }],
    unlisted: 0,
    log: [],
    auto: { enabled: false, intervalMinutes: 30, skips: 0 },
  };

  const running = { state: "running", startedAt: "2026-12-10T12:00:00Z", by: "page", pid: 1 } as const;
  const other = "bbbbbbb2222222";

  /** Opens the tab with the answer; gives back the read's mock. */
  async function open(view: Partial<UpdatesView> = {}) {
    at("/system?tab=updates");
    const read = vi.fn(async () => new Response(JSON.stringify({ ...updates, ...view })));
    routes["GET /api/updates"] = read;
    render(<App />);
    await screen.findByRole("heading", { level: 3, name: "Installed" });
    return read;
  }
  /** A route's mock that answers with the view. */
  function answers(path: string, view: UpdatesView = updates) {
    const mock = vi.fn(async () => new Response(JSON.stringify(view)));
    routes[`POST ${path}`] = mock;
    return mock;
  }
  const state = () => document.querySelector("main [role=tabpanel] h2")?.textContent;
  const buttons = () => [...document.querySelectorAll(".updates-tools button")].map((b) => b.textContent);
  const versionLine = () => document.querySelector("main .updates-line")?.textContent;
  const checkNow = () => screen.getByRole<HTMLButtonElement>("button", { name: "Check now" });
  const days = () => screen.queryAllByRole("heading", { level: 4 }).map((h) => h.textContent);

  it("lists what an update brings, with a tone per type and each entry's date", async () => {
    await open();
    const list = screen.getByRole("list", { name: "What an update brings" });
    expect(within(list).getByRole("link", { name: "PR 18" }).getAttribute("href")).toBe("https://github.com/o/r/pull/18");
    expect(within(list).getByText("PR 17", { exact: false }).textContent).toBe(`PR 17 · ${new Date("2026-12-09T10:00:00Z").toLocaleDateString()}`);
    expect(within(list).queryByRole("link", { name: "PR 17" })).toBeNull();
    expect(classesOf(within(list).getByText("New"))).toContain("k-badge-accent");
    expect(classesOf(within(list).getByText("Fix"))).toContain("k-badge-good");
    expect(classesOf(screen.getByText("Change", { selector: "span" }))).toContain("k-badge-neutral");
    // An installed entry has its day in the heading, so its source is the commit alone.
    expect(screen.getByText("c0").textContent).toBe("c0");
    expect(document.querySelector("main table")).toBeNull();
  });

  it.each<[string, Partial<UpdatesView>, string, string[]]>([
    ["blocked", { blocked: "/k has local changes" }, "Klyro cannot update from here", ["Check now"]],
    ["running", { update: running }, "Klyro is updating", ["Check now"]],
    ["one behind", { behind: 1 }, "One change is ready", ["Update", "Check now"]],
    ["behind", { behind: 2 }, "2 changes are ready", ["Update", "Check now"]],
    ["behind and not rebuilt", { behind: 2, commit: other }, "2 changes are ready", ["Update", "Check now"]],
    ["not rebuilt", { behind: 0, commit: other }, "Klyro needs a rebuild", ["Rebuild", "Check now"]],
    ["up to date", { behind: 0 }, "Klyro is up to date", ["Check now"]],
    ["blocked, running, behind and not rebuilt", { blocked: "/k has local changes", update: running, behind: 2, commit: other }, "Klyro cannot update from here", ["Check now"]],
  ])("heads the tab with its state: %s", async (_, view, heading, shown) => {
    await open(view);
    expect([state(), buttons()]).toEqual([heading, shown]);
    expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual(["System"]);
    expect(document.title).toBe("Updates · Klyro");
  });

  it("shows why it cannot update as an alert", async () => {
    await open({ blocked: "/k has local changes" });
    expect(screen.getByRole("alert").textContent).toContain("Cannot update from here: /k has local changes.");
  });

  it.each([["Update", {}], ["Rebuild", { behind: 0, commit: other }]] as const)("asks before %s, and sends nothing when declined", async (name, view) => {
    const run = answers("/api/updates/run");
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    await open(view);
    await act(async () => fireEvent.click(screen.getByRole("button", { name })));
    expect(confirm).toHaveBeenLastCalledWith("Update Klyro now? The page and the jobs restart near the end; sessions keep running.");
    expect(run).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name })));
    expect(run).toHaveBeenCalledOnce();
  });

  describe("on the channel release", () => {
    const release: UpdatesView = {
      ...updates,
      channel: "release",
      target: { commit: other, tag: "v0.2.0", principal: "owner@example.com", fingerprint: "SHA256:abc" },
    };
    const { target: _target, ...bare } = release;
    const main = () => document.querySelector("main")?.textContent ?? "";

    it("names the waiting release, its signer and what it follows", async () => {
      await open(release);
      expect([state(), buttons()]).toEqual(["v0.2.0 is ready", ["Update", "Check now"]]);
      expect(versionLine()).toContain("follows signed releases");
      expect(main()).toContain("Release v0.2.0 (bbbbbbb), signed by owner@example.com with SHA256:abc");
      expect(screen.getByRole("list", { name: "What an update brings" })).toBeTruthy();
    });

    it("says that no newer release is signed, which is no alert", async () => {
      at("/system?tab=updates");
      routes["GET /api/updates"] = ok({ ...bare, behind: 0, available: [], noRelease: "no signed release newer than aaaaaaa; wait for the next one" });
      render(<App />);
      expect(await screen.findByText("No signed release newer than aaaaaaa; wait for the next one")).toBeTruthy();
      expect([state(), buttons()]).toEqual(["Klyro is up to date", ["Check now"]]);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it.each([
      ["offline", "could not fetch release tags: fatal: no host", "Could not reach origin/main: could not fetch release tags: fatal: no host. This page goes by the release tags the clone already has."],
      ["other", "could not fetch release tags: fatal: denied", "The check failed: could not fetch release tags: fatal: denied. This page goes by the release tags the clone already has."],
    ] as const)("keeps why a check could not fetch after the view reloads: %s", async (kind, message, says) => {
      const read = await open(release);
      const before = read.mock.calls.length;
      answers("/api/updates/check", { ...release, fetchFailed: true, fetchProblem: { kind, message } });
      await act(async () => fireEvent.click(checkNow()));
      expect(read.mock.calls.length).toBeGreaterThan(before);
      expect(screen.getByRole("alert").textContent).toContain(says);
      // The next check that works takes it away.
      answers("/api/updates/check", release);
      await act(async () => fireEvent.click(checkNow()));
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("shows a rejected tag once, as what blocks the update", async () => {
      const blocked = "the tag v0.2.0 in this clone differs from the remote's";
      await open({ channel: "release", behind: 0, available: [], blocked });
      answers("/api/updates/check", { ...bare, behind: 0, available: [], blocked, fetchFailed: true, fetchProblem: { kind: "rejected-tag", message: "rejected" } });
      await act(async () => fireEvent.click(checkNow()));
      expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([expect.stringContaining(`Cannot update from here: ${blocked}.`)]);
    });
  });

  it("disables each button while a request runs", async () => {
    vi.stubGlobal("confirm", () => true);
    routes["POST /api/updates/run"] = () => new Promise(() => {});
    await open();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Update" })));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Starting…" }).disabled).toBe(true);
    expect(checkNow().disabled).toBe(true);
    cleanup();
    routes["POST /api/updates/check"] = () => new Promise(() => {});
    await open();
    await act(async () => fireEvent.click(checkNow()));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Checking…" }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Update" }).disabled).toBe(true);
  });

  it("checks also when blocked, but not while an update runs", async () => {
    const check = answers("/api/updates/check");
    await open({ blocked: "/k has local changes" });
    await act(async () => fireEvent.click(checkNow()));
    expect(check).toHaveBeenCalledOnce();
    cleanup();
    await open({ blocked: "/k has local changes", update: running });
    expect(checkNow().disabled).toBe(true);
    cleanup();
    await open({ update: running });
    expect(checkNow().disabled).toBe(true);
  });

  it("reads every 3 seconds while an update runs", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const read = await open({ update: running });
      const before = read.mock.calls.length;
      await act(async () => vi.advanceTimersByTime(3_000));
      expect(read.mock.calls.length).toBe(before + 1);
      await act(async () => vi.advanceTimersByTime(3_000));
      expect(read.mock.calls.length).toBe(before + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, Partial<UpdatesView>]>([
    ["blocked", { blocked: "/k has local changes" }],
    ["ready", {}],
    ["rebuild", { behind: 0 }],
  ])("names the checkout's commit when it was not rebuilt: %s", async (_, view) => {
    await open({ ...view, commit: other });
    expect(versionLine()).toContain("Version aaaaaaa from origin/main (the checkout is at bbbbbbb; it was not rebuilt)");
  });

  it("names the version from the checkout without a build commit, and says when neither is known or nothing was checked", async () => {
    const { built: _built, fetchedAt: _fetchedAt, ...bare } = updates;
    at("/system?tab=updates");
    routes["GET /api/updates"] = ok({ ...bare, behind: 0 });
    render(<App />);
    await screen.findByRole("heading", { name: "Klyro is up to date" });
    expect(versionLine()).toMatch(/^Version aaaaaaa from origin\/main · Not checked yet · /);
    cleanup();
    const { commit: _commit, ...unknown } = bare;
    routes["GET /api/updates"] = ok({ ...unknown, behind: 0 });
    render(<App />);
    await screen.findByRole("heading", { name: "Klyro is up to date" });
    expect(versionLine()).toMatch(/^Version unknown from origin\/main · /);
  });

  it("says when it last checked", async () => {
    await open({ fetchedAt: new Date().toISOString() });
    expect(versionLine()).toContain(" · Checked just now · ");
  });

  it("shows a fine last check muted, and a failed or often skipped one as an error, with auto update off too", async () => {
    const last = { outcome: "current", message: "up to date" } as const;
    await open({ auto: { ...updates.auto, last } });
    expect(classesOf(screen.getByText("Last check: up to date."))).toContain("muted");
    expect(screen.queryByRole("alert")).toBeNull();
    for (const trouble of [{ failed: { commit: other, at: "2026-12-10T12:00:00Z", message: "the build failed" } }, { skips: 3 }]) {
      cleanup();
      await open({ auto: { ...updates.auto, last, ...trouble } });
      expect(screen.getByRole("alert").textContent).toContain("Last check: up to date.");
    }
  });

  it("is headed Updates, with no state, before the answer and when it cannot be read", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = () => new Promise(() => {});
    render(<App />);
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect([state(), buttons()]).toEqual(["Updates", []]);
    cleanup();
    routes["GET /api/updates"] = failed;
    render(<App />);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load: boom");
    expect([state(), buttons()]).toEqual(["Updates", []]);
  });

  it("opens the last update's log unless it succeeded", async () => {
    await open({ update: { ...running, state: "failed" }, log: ["boom"] });
    expect(document.querySelector("details")?.open).toBe(true);
    cleanup();
    await open({ update: { ...running, state: "succeeded" }, log: ["done"] });
    expect(document.querySelector("details")?.open).toBe(false);
  });

  it("shows what an update brings only when there is something", async () => {
    await open({ behind: 0, available: [] });
    expect(screen.queryByRole("heading", { name: "What an update brings" })).toBeNull();
    cleanup();
    await open({ behind: 1, available: [], unlisted: 1 });
    expect(screen.getByRole("heading", { level: 3, name: "What an update brings" })).toBeTruthy();
    expect(screen.getByText("1 more change without a changelog entry.")).toBeTruthy();
  });

  describe("the installed changes by day", () => {
    const entry = (commit: string, date: string) => ({ type: "change", text: `Entry ${commit}`, file: `changes/${commit}.md`, commit, date }) as const;

    beforeEach(() => {
      vi.stubEnv("TZ", "America/New_York");
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T17:00:00Z") });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it("heads each day in the browser's time zone", async () => {
      // 04:30 UTC on the 10th is still the 9th in New York; 05:30 is the 10th.
      await open({ installed: [entry("a1", "2026-12-10T05:30:00Z"), entry("a2", "2026-12-10T04:30:00Z"), entry("a3", "2026-12-08T17:00:00Z")] });
      expect(days()).toEqual(["Today", "Yesterday", new Date("2026-12-08T17:00:00Z").toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })]);
      expect(within(screen.getByRole("list", { name: "Yesterday" })).getByText("Entry a2")).toBeTruthy();
    });

    it("keeps the server's order, with a new heading where the day changes", async () => {
      await open({ installed: [entry("a1", "2026-12-10T15:00:00Z"), entry("b1", "2026-12-09T15:00:00Z"), entry("b2", "2026-12-09T16:00:00Z"), entry("a2", "2026-12-10T14:00:00Z")] });
      expect(days()).toEqual(["Today", "Yesterday", "Today"]);
      expect(screen.getAllByText(/^Entry /).map((e) => e.textContent)).toEqual(["Entry a1", "Entry b1", "Entry b2", "Entry a2"]);
    });

    it("says so when there are none", async () => {
      await open({ installed: [] });
      expect(days()).toEqual([]);
      expect(screen.getByText("No changelog entries yet.")).toBeTruthy();
    });
  });

  it("shows an entry's markup as text", async () => {
    const text = "<b onclick=alert(1)>x</b>";
    await open({ available: [{ type: "fix", text, file: "changes/x.md", commit: "c3", date: "2026-12-10T10:00:00Z" }] });
    expect(screen.getByText(text)).toBeTruthy();
    expect(document.querySelector("[onclick]")).toBeNull();
  });
});
