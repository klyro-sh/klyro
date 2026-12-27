// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NowView } from "../../src/web/shared";
import type { FindingRow, ImproveView } from "../../src/web/shared-admin";
import { App } from "./App";
import { options } from "./test-board";
import { choose, optionsOf } from "./test-select";

configure({ asyncUtilTimeout: 3_000 });

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

/** Each route's answer: a body, or a status with its body. */
type Answer = { readonly status: number; readonly body: unknown };
let calls: Call[] = [];
let routes: Record<string, Answer> = {};

beforeEach(() => {
  calls = [];
  routes = {};
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const method = init.method ?? "GET";
    calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
    const answer = routes[`${method} ${path}`] ?? { status: 404, body: { error: `no route ${method} ${path}` } };
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = (body: unknown): Answer => ({ status: 200, body });
const refused = (error: string): Answer => ({ status: 409, body: { error } });

function row(id: string, extra: Partial<FindingRow> = {}): FindingRow {
  return {
    id,
    repo: "o/r",
    priority: "low",
    where: "src/a.ts:12",
    what: `the comment about retries is stale (${id})`,
    seen: 2,
    firstSeen: "2026-12-10T12:00:00.000Z",
    lastSeen: "2026-12-11T12:00:00.000Z",
    tracks: ["o/r#1", "o/r#3"],
    ...extra,
  };
}

function improve(findings: readonly FindingRow[], extra: Partial<ImproveView> = {}): ImproveView {
  return { enabled: true, friction: [], pending: 0, runs: [], triage: { paused: false, idleRuns: 0, stopAfter: 3 }, findings, ...extra };
}

async function show(view: ImproveView) {
  history.replaceState(null, "", "/system?tab=improve");
  routes["GET /api/improve"] = ok(view);
  render(<App />);
  return (await screen.findByRole("heading", { level: 3, name: "Findings to promote" })).closest("section") as HTMLElement;
}

function rowOf(section: HTMLElement, id: string): HTMLElement {
  return within(section).getByText(id).closest("li") as HTMLElement;
}

function posted(path: string): unknown {
  return calls.find((c) => c.method === "POST" && c.path === path)?.body;
}

describe("findings on the Improve page", () => {
  it("promotes a finding to a track of its repo, and shows the command it ran with a refusal", async () => {
    const section = await show(improve([row("N-aaaaaa")]));
    fireEvent.click(within(rowOf(section, "N-aaaaaa")).getByRole("button", { name: "Make a ticket: N-aaaaaa" }));
    const dialog = screen.getByRole("dialog", { name: "Make a ticket from N-aaaaaa" });
    const select = within(dialog).getByLabelText("Track");
    expect(optionsOf(select).map((o) => o.value)).toEqual(["o/r#1", "o/r#3"]);
    choose(select, "o/r#3");
    expect(within(dialog).getByText("klyro finding promote N-aaaaaa --track o/r#3")).toBeTruthy();
    routes["POST /api/findings/promote"] = refused("o/r#3 is closed");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Make a ticket" })));
    expect(posted("/api/findings/promote")).toEqual({ id: "N-aaaaaa", track: "o/r#3" });
    expect(await within(dialog).findByText("Result: o/r#3 is closed")).toBeTruthy();
    expect(within(dialog).getByText(/^Ran:/).textContent).toBe("Ran: klyro finding promote N-aaaaaa --track o/r#3");
  });

  it("dismisses a finding with a reason", async () => {
    const section = await show(improve([row("N-aaaaaa")]));
    fireEvent.click(within(rowOf(section, "N-aaaaaa")).getByRole("button", { name: "Dismiss: N-aaaaaa" }));
    const dialog = screen.getByRole("dialog", { name: "Dismiss N-aaaaaa" });
    expect((within(dialog).getByRole("button", { name: "Dismiss" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Why it needs no work"), { target: { value: "already fixed" } });
    expect(within(dialog).getByText("klyro finding dismiss N-aaaaaa --reason 'already fixed'")).toBeTruthy();
    routes["POST /api/findings/dismiss"] = ok({ command: "klyro finding dismiss N-aaaaaa --reason 'already fixed'", text: "Dismissed N-aaaaaa." });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss" })));
    expect(posted("/api/findings/dismiss")).toEqual({ id: "N-aaaaaa", reason: "already fixed" });
    expect(await within(dialog).findByText("Dismissed N-aaaaaa.")).toBeTruthy();
  });

  it("offers no Promote where its repo has no track, and says how to add one", async () => {
    const section = await show(improve([row("N-aaaaaa", { tracks: [] })]));
    const r = rowOf(section, "N-aaaaaa");
    expect(within(r).queryByRole("button", { name: "Make a ticket: N-aaaaaa" })).toBeNull();
    expect(r.textContent).toContain("No track of o/r; add one with klyro track add");
  });

  it("shows why the findings or their tracks could not be read, and then no hint to add a track", async () => {
    const section = await show(improve([row("N-aaaaaa", { tracks: [] })], { findingsError: "/s/tracks.json: not valid JSON" }));
    expect(within(section).getByText("/s/tracks.json: not valid JSON")).toBeTruthy();
    const r = rowOf(section, "N-aaaaaa");
    expect(within(r).queryByRole("button", { name: "Make a ticket: N-aaaaaa" })).toBeNull();
    expect(r.textContent).not.toContain("No track of");
  });

  it("lists at most 200 findings, and says how many more there are", async () => {
    const many = Array.from({ length: 201 }, (_, i) => row(`N-${i.toString(16).padStart(6, "0")}`));
    const section = await show(improve(many));
    expect(within(within(section).getByRole("list", { name: "Findings to promote" })).getAllByRole("listitem")).toHaveLength(200);
    expect(section.textContent).toContain("1 more open finding is not listed here; klyro finding list prints them all.");
  });

  it.each([
    [undefined, undefined],
    [{ count: 1 }, "Klyro closed 1 old finding in the last 30 days: one session saw it once. klyro finding list --all shows it."],
    [{ count: 3 }, "Klyro closed 3 old findings in the last 30 days: one session saw each of them once. klyro finding list --all shows them."],
  ])("says how many old findings Klyro closed: %j", async (expired, line) => {
    const section = await show(improve([row("N-aaaaaa")], expired === undefined ? {} : { expired }));
    const lines = [...section.querySelectorAll("p")].map((p) => p.textContent ?? "").filter((text) => text.startsWith("Klyro closed"));
    expect(lines).toEqual(line === undefined ? [] : [line]);
    expect(within(within(section).getByRole("list", { name: "Findings to promote" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("shows a finding's text and an error as text, never as HTML", async () => {
    const section = await show(improve([row("N-aaaaaa", { what: "<img src=x onerror=alert(1)>" })], { findingsError: "<b>x</b>" }));
    expect(within(section).getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
    expect(within(section).getByText("<b>x</b>")).toBeTruthy();
    expect(section.querySelector("img")).toBeNull();
    expect(section.querySelector("b")).toBeNull();
  });

  it("shows a finding a ticket took in with its ticket's link, and only Dismiss, which leaves the ticket alone", async () => {
    const related = [
      { kind: "finding" as const, label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" },
      { kind: "ticket" as const, label: "o/r#2", href: "https://github.com/o/r/issues/2" },
    ];
    const section = await show(improve([row("N-aaaaaa", { taken: { ticket: "o/r#2" }, tracks: [], related })]));
    const r = rowOf(section, "N-aaaaaa");
    expect(within(r).getByText("In a ticket")).toBeTruthy();
    expect(within(r).getByRole("link", { name: /o\/r#2/ }).getAttribute("href")).toBe("https://github.com/o/r/issues/2");
    expect(within(r).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Dismiss: N-aaaaaa"]);
    expect(r.textContent).not.toContain("No track of");
    fireEvent.click(within(r).getByRole("button", { name: "Dismiss: N-aaaaaa" }));
    expect(within(screen.getByRole("dialog", { name: "Dismiss N-aaaaaa" })).getByText("o/r#2 stays as it is.")).toBeTruthy();
  });

  it("shows an unfinished promotion with the command that finishes it, and says its issue stays open on a dismiss", async () => {
    const section = await show(improve([row("N-aaaaaa", { promotion: { track: "o/r#1", issue: "o/r#9" }, tracks: ["o/r#1"] })]));
    const r = rowOf(section, "N-aaaaaa");
    expect(within(r).getByText("Promotion unfinished")).toBeTruthy();
    expect(within(r).getByText("klyro finding promote N-aaaaaa --track o/r#1")).toBeTruthy();
    expect(r.textContent).toContain("o/r#9 on o/r#1");
    fireEvent.click(within(r).getByRole("button", { name: "Dismiss: N-aaaaaa" }));
    expect(within(screen.getByRole("dialog", { name: "Dismiss N-aaaaaa" })).getByText("o/r#9 stays open on GitHub.")).toBeTruthy();
  });

  it("links an unfinished promotion's track and issue, and never the row itself", async () => {
    const section = await show(
      improve([
        row("N-aaaaaa", {
          promotion: { track: "o/r#1", issue: "o/r#9" },
          tracks: ["o/r#1"],
          related: [
            { kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" },
            { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
            { kind: "ticket", label: "o/r#9", href: "https://github.com/o/r/issues/9" },
          ],
        }),
      ]),
    );
    const r = rowOf(section, "N-aaaaaa");
    const links = within(within(r).getByRole("list", { name: "Related to N-aaaaaa" })).getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["o/r#1", "https://github.com/o/r/issues/1"],
      ["o/r#9", "https://github.com/o/r/issues/9"],
    ]);
    for (const a of links) {
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    }
    expect(r.querySelector('a[href^="/system?tab=improve"]')).toBeNull();
    expect(r.textContent).toContain("o/r#9 on o/r#1");
  });

  it("shows no Related bar for a finding that was never promoted", async () => {
    const section = await show(
      improve([
        row("N-aaaaaa", {
          related: [
            { kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" },
            { kind: "ticket", label: "Ticket", missing: "not promoted" },
          ],
        }),
        row("N-bbbbbb"),
      ]),
    );
    expect(screen.queryByRole("list", { name: "Related to N-aaaaaa" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Related to N-bbbbbb" })).toBeNull();
    expect(rowOf(section, "N-aaaaaa").querySelector("a")).toBeNull();
    expect(rowOf(section, "N-bbbbbb").querySelector("a")).toBeNull();
    expect(rowOf(section, "N-aaaaaa").textContent).not.toContain("not promoted");
  });

  it("leaves out a missing issue", async () => {
    const section = await show(
      improve([
        row("N-aaaaaa", {
          promotion: { track: "o/r#1" },
          tracks: ["o/r#1"],
          related: [
            { kind: "finding", label: "N-aaaaaa", href: "/system?tab=improve&finding=N-aaaaaa" },
            { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
            { kind: "ticket", label: "Ticket", missing: "promoted; no issue made yet" },
          ],
        }),
      ]),
    );
    const r = rowOf(section, "N-aaaaaa");
    const list = within(r).getByRole("list", { name: "Related to N-aaaaaa" });
    expect(list.querySelectorAll("li")).toHaveLength(1);
    const links = within(list).getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["o/r#1", "https://github.com/o/r/issues/1"]]);
    expect(r.textContent).not.toContain("promoted; no issue made yet");
    expect(r.textContent).toContain("no issue yet on o/r#1");
  });

  it("never links a hostile href", async () => {
    const section = await show(
      improve([
        row("N-aaaaaa", {
          promotion: { track: "o/r#1", issue: "o/r#9" },
          tracks: ["o/r#1"],
          related: [
            { kind: "track", label: "o/r#1", href: "javascript:alert(1)" },
            { kind: "ticket", label: "o/r#9", href: "//evil.example/x" },
            { kind: "track", label: "o/r#2", href: "/api/now" },
            { kind: "finding", label: "N-aaaaaa", href: "https://evil.example/x" },
            { kind: "ticket", label: "Ticket", missing: "not a ticket ref" },
          ],
        }),
      ]),
    );
    const r = rowOf(section, "N-aaaaaa");
    expect(r.querySelectorAll("a")).toHaveLength(0);
    expect(r.querySelector('[href^="javascript:"]')).toBeNull();
    const items = [...within(r).getByRole("list", { name: "Related to N-aaaaaa" }).querySelectorAll("li")];
    expect(items.map((li) => li.textContent)).toEqual(["o/r#1 (link is not safe)", "o/r#9 (link is not safe)", "o/r#2 (link is not safe)"]);
    expect(r.textContent).not.toContain("evil.example");
    expect(r.textContent).not.toContain("not a ticket ref");
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });
});

describe("the action dialog", () => {
  it("shows the command an action ran above its refusal", async () => {
    history.replaceState(null, "", "/board");
    const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
    const now: NowView = {
      at: new Date().toISOString(),
      needsYou: [],
      tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: false, fresh: true, columns: empty }],
      sessions: [],
      health: [],
    };
    routes["GET /api/now"] = ok(now);
    routes["POST /api/settings"] = refused("tracks.json is locked");
    render(<App />);
    await screen.findByRole("article");
    fireEvent.click(options("o/r#1").getByRole("menuitem", { name: "Pause" }));
    const dialog = screen.getByRole("dialog", { name: "Pause o/r#1?" });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Pause" })));
    const error = await within(dialog).findByText("Result: tracks.json is locked");
    const ran = within(dialog).getByText(/^Ran:/);
    expect(ran.textContent).toBe("Ran: klyro track set o/r#1 paused true");
    expect(ran.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
