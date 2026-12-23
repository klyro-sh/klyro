// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdatesView } from "../../src/web/shared";
import type { FindingRow, FrictionRow, HealthView, ImproveView } from "../../src/web/shared-admin";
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
    checks: [
      { name: "config", status: "ok", detail: "valid" },
      { name: "jobs", status: "warn", detail: "runner not scheduled" },
      { name: "github", status: "fail", detail: "no token" },
    ],
  };

  it("puts the checks in a table with a text badge per status", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = ok(health);
    render(<App />);
    const region = await screen.findByRole("region", { name: "Every check" });
    expect(region.querySelector("table")).not.toBeNull();
    const fail = within(region).getByText("fail");
    expect(classesOf(fail)).toContain("k-badge-bad");
    expect(classesOf(within(region).getByText("warn"))).toContain("k-badge-warn");
    expect(classesOf(within(region).getByText("ok"))).toContain("k-badge-good");
    expect(within(region).getByText("no token")).toBeTruthy();
  });

  it("draws the page's buttons in their variants", async () => {
    at("/system?tab=health");
    routes["GET /api/health"] = ok(health);
    render(<App />);
    await screen.findByRole("region", { name: "Every check" });
    expect(classesOf(screen.getByRole("button", { name: "Re-run checks" }))).toContain("k-button-secondary");
    expect(classesOf(screen.getByRole("button", { name: "Uninstall the scheduled jobs" }))).toContain("k-button-secondary");
    expect(classesOf(screen.getByRole("button", { name: "Start the triage now" }))).toContain("k-button-primary");
    expect(screen.getByRole("region", { name: "Maintenance commands" })).toBeTruthy();
  });

  it("announces the checks as they run", async () => {
    at("/system?tab=health");
    // The view and the navigation's count each ask.
    const answers: Array<(r: Response) => void> = [];
    routes["GET /api/health"] = () => new Promise<Response>((resolve) => void answers.push(resolve));
    render(<App />);
    expect((await screen.findByText("Running the checks…")).getAttribute("role")).toBe("status");
    await act(async () => {
      for (const answer of answers) answer(new Response(JSON.stringify(health), { status: 200 }));
    });
    expect(await screen.findByRole("region", { name: "Every check" })).toBeTruthy();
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

  it("lists what an update brings in a table, with a tone per type", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = ok(updates);
    render(<App />);
    await screen.findByText("Drafts survive a slow load.");
    const region = tableRegion("What an update brings") as HTMLElement;
    expect(within(region).getByRole("link", { name: "PR 18" }).getAttribute("href")).toBe("https://github.com/o/r/pull/18");
    expect(within(region).getByText("PR 17", { exact: false })).toBeTruthy();
    expect(within(region).queryByRole("link", { name: "PR 17" })).toBeNull();
    expect(classesOf(within(region).getByText("New"))).toContain("k-badge-accent");
    expect(classesOf(within(region).getByText("Fix"))).toContain("k-badge-good");
    const installed = tableRegion("Already installed") as HTMLElement;
    expect(classesOf(within(installed).getByText("Change", { selector: "span" }))).toContain("k-badge-neutral");
  });

  it("shows why it cannot update as an alert", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = ok({ ...updates, blocked: "/k has local changes" });
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Cannot update from here: /k has local changes.");
  });

  it("says nothing is new, and shows no table for it", async () => {
    at("/system?tab=updates");
    routes["GET /api/updates"] = ok({ ...updates, behind: 0, available: [], unlisted: 0 });
    render(<App />);
    expect(await screen.findByText("Nothing new on origin/main.")).toBeTruthy();
    expect(tableRegion("What an update brings")).toBeNull();
    expect(tableRegion("Already installed")).not.toBeNull();
  });

  it("shows an entry's markup as text", async () => {
    at("/system?tab=updates");
    const text = "<img src=x onerror=1>";
    routes["GET /api/updates"] = ok({ ...updates, available: [{ type: "fix", text, file: "changes/x.md", commit: "c3", date: "2026-12-10T10:00:00Z" }] });
    const { container } = render(<App />);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(container.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("Improve on the shared components", () => {
  const friction = (id: string, extra: Partial<FrictionRow> = {}): FrictionRow => ({
    id,
    at: "2026-12-10 10:00",
    session: "klyro-worker-o-r-2",
    what: `what failed (${id})`,
    workaround: "retried",
    cause: "-",
    status: "open",
    detail: "",
    ...extra,
  });
  const finding: FindingRow = {
    id: "F1",
    repo: "o/r",
    priority: "low",
    where: "src/a.ts:12",
    what: "a stale comment",
    seen: 1,
    firstSeen: "2026-12-10T12:00:00.000Z",
    lastSeen: "2026-12-10T12:00:00.000Z",
    tracks: ["o/r#1"],
  };
  const improve: ImproveView = {
    enabled: true,
    pending: 1,
    triage: { paused: false, idleRuns: 0, stopAfter: 3 },
    runs: [{ startedAt: "2026-12-14T09:30:00Z", pending: 2, handled: { fixed: 1 }, acted: 1 }],
    friction: [friction("FR-1"), friction("FR-2", { handled: { outcome: "fixed", detail: "PR 9", at: "2026-12-11", by: "triage" } })],
    findings: [finding],
  };

  it("puts each list in its own table region", async () => {
    at("/system?tab=improve");
    routes["GET /api/improve"] = ok(improve);
    render(<App />);
    expect(await screen.findByRole("region", { name: "Triage runs" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Friction log entries" })).toBeTruthy();
    const findings = screen.getByRole("region", { name: "Open findings" });
    expect(within(findings).getAllByRole("columnheader")[3]?.textContent).toBe("Actions");
  });

  it("shows handled entries once the box is checked", async () => {
    at("/system?tab=improve");
    routes["GET /api/improve"] = ok(improve);
    render(<App />);
    const box = await screen.findByLabelText("Show handled entries");
    expect(classesOf(box)).toContain("k-checkbox");
    expect(screen.queryByText("what failed (FR-2)")).toBeNull();
    await act(async () => fireEvent.click(box));
    expect(screen.getByText("what failed (FR-2)")).toBeTruthy();
  });

  it("shows a failed read as an alert", async () => {
    at("/system?tab=improve");
    routes["GET /api/improve"] = failed;
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load:");
  });
});
