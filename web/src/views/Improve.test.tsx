// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionResult, FindingRow, FrictionRow, ImproveView, MemoryDigestView, TriageRunRow } from "../../../src/web/shared-admin";
import { App } from "../App";
import { changed } from "../live";
import { at, type Call, fail, stubFetch } from "../test-fetch";

configure({ asyncUtilTimeout: 3_000 });

const RUN = "POST /api/health/run";
const NOW = "2026-12-23T19:40:20Z";
let calls: Call[] = [];
let routes: Record<string, unknown> = {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
  calls = [];
  routes = { "GET /api/improve/memory-digest": { enabled: true, at: "09:00" } satisfies MemoryDigestView };
  stubFetch(
    () => routes,
    () => calls,
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const entry = (id: string, extra: Partial<FrictionRow> = {}): FrictionRow => ({
  id,
  at: "2026-12-23 16:40:20",
  session: `session-of-${id}`,
  what: `what failed (${id})`,
  workaround: "retried",
  cause: "a race",
  status: "open",
  detail: "seen twice",
  ...extra,
});
const handled = (id: string, outcome = "fixed", detail = `PR for ${id}`) => entry(id, { handled: { outcome, detail, at: "2026-12-23 18:00:00", by: "klyro-triage" } });
const run = (startedAt: string, extra: Partial<TriageRunRow> = {}): TriageRunRow => ({ startedAt, pending: 2, handled: {}, acted: 0, ...extra });
const finding = (id: string, extra: Partial<FindingRow> = {}): FindingRow => ({
  id,
  repo: "o/r",
  priority: "low",
  where: "src/a.ts:12",
  what: `a stale comment (${id})`,
  seen: 1,
  firstSeen: "2026-12-23T12:00:00.000Z",
  lastSeen: "2026-12-23T12:00:00.000Z",
  tracks: ["o/r#1"],
  ...extra,
});
const view = (extra: Partial<ImproveView> = {}): ImproveView => ({
  enabled: true,
  friction: [],
  pending: 0,
  runs: [],
  triage: { paused: false, idleRuns: 0, stopAfter: 3 },
  findings: [],
  ...extra,
});
const DIGEST: MemoryDigestView = {
  enabled: true,
  at: "09:00",
  digest: { file: "/s/reports/memory-2026-12-22.md", date: "2026-12-22", repos: [{ repo: "o/a", since: "2026-12-21 09:00 UTC", added: 1, retired: 0, recalls: 0, lines: ["added M-1 first"], moreAdded: 0, moreRetired: 0 }] },
};

const title = () => document.querySelector("main [role=tabpanel] h2")?.textContent;
const panel = () => document.querySelector("main [role=tabpanel]") as HTMLElement;
const sectionOf = (name: string) => screen.getByRole("heading", { name }).closest("section") as HTMLElement;
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const press = (name: string) => act(async () => void fireEvent.click(button(name)));
/** The details whose summary has this accessible name. */
const detailsOf = (name: string) =>
  [...panel().querySelectorAll("summary")].find((s) => (s.getAttribute("aria-label") ?? s.textContent) === name)?.parentElement as HTMLDetailsElement | undefined;
/** The list items of a list by the id its aria-labelledby names, open or not. */
const items = (labelledBy: string) => [...panel().querySelectorAll(`ul[aria-labelledby="${labelledBy}"] > li`)] as HTMLElement[];
const texts = (labelledBy: string) => items(labelledBy).map((li) => li.querySelector("p")?.textContent);
/** The rows of the findings, in their order. */
const findings = () => [...sectionOf("Small problems noticed").querySelectorAll<HTMLElement>("li.improve-row")];
const metaOf = (item: Element | undefined) => item?.querySelectorAll("p")[1]?.textContent;

async function show(data: unknown) {
  routes["GET /api/improve"] = data;
  at("/system?tab=improve");
  render(<App />);
  await waitFor(() => {
    expect(title()).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
}
/** Has the page read both routes again, and waits for both answers. */
async function readAgain(data: unknown, digest?: MemoryDigestView) {
  routes["GET /api/improve"] = data;
  if (digest !== undefined) routes["GET /api/improve/memory-digest"] = digest;
  const reads = () => calls.filter((c) => c.path.startsWith("/api/improve")).length;
  const before = reads();
  await act(async () => changed());
  await waitFor(() => expect(reads()).toBe(before + 2));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

describe("the Improve tab's heading", () => {
  it.each([
    [0, "Nothing waits for triage"],
    [1, "One problem waits for triage"],
    [3, "3 problems wait for triage"],
  ])("says what %i pending entries are", async (pending, text) => {
    await show(view({ pending }));
    expect(title()).toBe(text);
    expect(panel().querySelectorAll("h2")).toHaveLength(1);
  });

  it("is Improve before the answer, over the loading state", async () => {
    routes["GET /api/improve"] = () => new Promise(() => {});
    at("/system?tab=improve");
    render(<App />);
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(title()).toBe("Improve");
    expect(screen.queryByRole("button", { name: "Start triage" })).toBeNull();
  });

  it("is Improve after a failed first read, over the error", async () => {
    await show(fail(500, "boom"));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load:");
    expect(title()).toBe("Improve");
  });

  it("stays, with the lists, when a later read fails", async () => {
    await show(view({ pending: 1, friction: [entry("F-1")] }));
    await readAgain(fail(500, "boom"));
    expect(title()).toBe("One problem waits for triage");
    expect(texts("improve-friction")).toEqual(["what failed (F-1)"]);
    expect(panel().textContent).not.toContain("boom");
  });
});

describe("the line about the last run", () => {
  const startedAt = "2026-12-23T16:40:20Z";
  const usage = (requests: number) => ({ requests, inputTokens: 1, outputTokens: 1 });
  it.each<[string, readonly TriageRunRow[], string]>([
    [
      "all five outcomes",
      [run(startedAt, { handled: { declined: 2, duplicate: 2, issue: 2, pr: 2, fixed: 2 }, usage: usage(901) })],
      "The last run, 3 hours ago, fixed 2, opened 2 pull requests, opened 2 issues, closed 2 as duplicates and declined 2, for 901 requests.",
    ],
    ["one outcome", [run(startedAt, { handled: { fixed: 0, pr: 1 }, usage: usage(1) })], "The last run, 3 hours ago, opened one pull request, for one request."],
    ["none", [run(startedAt, { handled: { fixed: 0 }, usage: usage(4) })], "The last run, 3 hours ago, handled nothing, for 4 requests."],
    ["no usage", [run(startedAt, { handled: { fixed: 1, duplicate: 1 } })], "The last run, 3 hours ago, fixed one and closed one as a duplicate; what it spent is not known."],
    ["no runs", [], "No triage runs yet."],
  ])("says %s", async (_name, runs, text) => {
    await show(view({ runs }));
    expect(panel().querySelector(".improve-intro")?.textContent).toBe(text);
  });

  it("is about the newest of three, and Triage runs lists them all", async () => {
    const runs = [
      run("2026-12-23T18:40:20Z", { pending: 7, handled: { fixed: 1, pr: 2 }, usage: { requests: 12, inputTokens: 34567, outputTokens: 890 } }),
      run("2026-12-22T18:40:20Z", { pending: 5, usage: usage(3) }),
      run("2026-12-21T18:40:20Z", { pending: 4, handled: { declined: 1 } }),
    ];
    await show(view({ runs }));
    expect(panel().querySelector(".improve-intro")?.textContent).toContain("The last run, 1 hour ago, fixed one and opened 2 pull requests, for 12 requests.");
    const rows = [...(detailsOf("Triage runs (3)")?.querySelectorAll("tbody tr") ?? [])].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));
    expect(rows).toEqual([
      [new Date(runs[0]?.startedAt ?? "").toLocaleString(), "7", "1 fixed, 2 pr", `12 requests, ${(34567).toLocaleString()} in, 890 out`],
      [new Date(runs[1]?.startedAt ?? "").toLocaleString(), "5", "none", "3 requests, 1 in, 1 out"],
      [new Date(runs[2]?.startedAt ?? "").toLocaleString(), "4", "1 declined", "unknown"],
    ]);
  });

  it.each([
    [{ paused: false, idleRuns: 1, stopAfter: 3 }, "It pauses after 3 runs in a row that act on nothing (1 so far)."],
    [{ paused: false, idleRuns: 1, stopAfter: 0 }, "Its stop rule is off."],
    [{ paused: true, idleRuns: 3, stopAfter: 3 }, "Paused by its stop rule: the last 3 runs fixed nothing and opened no PR or issue."],
  ])("is followed by the stop rule %o", async (triage, text) => {
    await show(view({ triage }));
    expect(screen.getByText(text)).toBeTruthy();
  });
});

describe("the tab's actions", () => {
  const paused = { paused: true, idleRuns: 3, stopAfter: 3 };
  it.each([
    ["Start triage", "triage", "klyro triage", view()],
    ["Resume triage", "triage-resume", "klyro triage --resume", view({ triage: paused })],
    ["Write now", "scorecard", "klyro scorecard", view()],
  ] as const)("%s posts its action, disables the other, and shows what came of it", async (name, action, command, data) => {
    let answer: (result: ActionResult) => void = () => {};
    routes[RUN] = () => new Promise<ActionResult>((resolve) => (answer = resolve));
    await show(data);
    const other = name === "Write now" ? "Start triage" : "Write now";
    expect(button(name).parentElement?.querySelector("code.command")?.textContent).toBe(command);
    await press(name);
    expect(calls.find((c) => c.path === "/api/health/run")?.body).toEqual({ action });
    expect([button(name).disabled, button(name).getAttribute("aria-busy")]).toEqual([true, "true"]);
    expect([button(other).disabled, button(other).getAttribute("aria-busy")]).toEqual([true, null]);
    await act(async () => answer({ command: "klyro ran-this", ok: true, lines: ["line one", "line two"] }));
    const output = (await screen.findByText("klyro ran-this")).closest("[role=status]") as HTMLElement;
    expect(output.textContent).toContain("Ran: klyro ran-this");
    expect(output.querySelector("pre")?.textContent).toBe("line one\nline two");
    await waitFor(() => expect([button(name).disabled, button(other).disabled]).toEqual([false, false]));
  });

  it("shows a result that failed, and a request that did", async () => {
    routes[RUN] = { command: "klyro triage", ok: false, lines: ["no token"] } satisfies ActionResult;
    await show(view());
    await press("Start triage");
    expect((await screen.findByText("no token")).closest("[role=status]")?.textContent).toContain("Failed: klyro triage");
    routes[RUN] = fail(500, "boom");
    await press("Write now");
    const output = (await screen.findByText(/boom/)).closest("[role=status]") as HTMLElement;
    expect(output.textContent).toContain("Failed: klyro scorecard");
  });

  it("shows the off notice above the button", async () => {
    await show(view({ enabled: false }));
    const notice = screen.getByText(/The triage and the scorecard are off/);
    expect(notice.compareDocumentPosition(button("Start triage")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("What got in the way", () => {
  it("shows an entry's text, its age, workaround and cause, and the rest behind More", async () => {
    await show(view({ pending: 1, friction: [entry("F-1")] }));
    const [item] = items("improve-friction");
    expect(texts("improve-friction")).toEqual(["what failed (F-1)"]);
    expect(metaOf(item)).toBe("3 hours ago · retried · Cause: a race");
    const more = detailsOf("More about F-1");
    expect(more?.open).toBe(false);
    expect([...(more?.querySelectorAll(".k-fact") ?? [])].map((f) => [f.querySelector("dt")?.textContent, f.querySelector("dd")?.textContent])).toEqual([
      ["Id", "F-1"],
      ["Time", "2026-12-23 16:40:20 UTC"],
      ["Session", "session-of-F-1"],
      ["Status", "open"],
      ["Detail", "seen twice"],
    ]);
  });

  it("leaves out a workaround, a cause and a detail that are empty or a dash", async () => {
    await show(view({ pending: 1, friction: [entry("F-1", { workaround: "-", cause: "", detail: "-" })] }));
    expect(metaOf(items("improve-friction")[0])).toBe("3 hours ago");
    expect([...(detailsOf("More about F-1")?.querySelectorAll("dt") ?? [])].map((d) => d.textContent)).toEqual(["Id", "Time", "Session", "Status"]);
  });

  it("reads the log's time as UTC in any time zone, and shows one it cannot read as it came", async () => {
    vi.stubEnv("TZ", "America/New_York");
    expect(new Date(NOW).getHours()).toBe(14);
    const bare = { workaround: "-", cause: "-" };
    await show(
      view({
        pending: 4,
        friction: [entry("F-1", { ...bare, at: "2026-12-23 19:40:00" }), entry("F-2", { ...bare, at: "2026-12-23 19:40" }), entry("F-3", { ...bare, at: "soon" }), entry("F-4", { ...bare, at: "2026-13-45 10:00" })],
      }),
    );
    expect(items("improve-friction").map(metaOf)).toEqual(["just now", "just now", "soon", "2026-13-45 10:00"]);
  });

  it("puts handled and expected entries in their own closed list, each entry once", async () => {
    await show(view({ pending: 1, friction: [entry("F-1", { status: "expected" }), entry("F-2"), handled("F-3", "declined", "works as meant")] }));
    expect(texts("improve-friction")).toEqual(["what failed (F-2)"]);
    const group = detailsOf("Handled entries (2)");
    expect(group?.open).toBe(false);
    expect(texts("improve-handled")).toEqual(["what failed (F-1)", "what failed (F-3)"]);
    const [expected, done] = items("improve-handled");
    expect(expected?.querySelector(".k-badge")?.textContent).toBe("expected");
    expect(done?.querySelector(".k-badge")?.textContent).toBe("declined");
    expect(done?.textContent).toContain("works as meant");
    for (const id of ["F-1", "F-2", "F-3"]) expect(panel().textContent?.split(`what failed (${id})`)).toHaveLength(2);
    expect(screen.queryByRole("checkbox", { name: "Show handled entries" })).toBeNull();
  });

  it("counts the older entries the server did not send", async () => {
    const line = () => screen.getByText("klyro friction list --pending").parentElement?.textContent;
    await show(view({ pending: 230, friction: Array.from({ length: 200 }, (_, i) => entry(`F-${i}`)) }));
    expect(items("improve-friction")).toHaveLength(200);
    expect(line()).toBe("30 older ones are not listed here; klyro friction list --pending prints them all.");
    cleanup();
    await show(view({ pending: 2, friction: [entry("F-1")] }));
    expect(line()).toBe("One older one is not listed here; klyro friction list --pending prints them all.");
    cleanup();
    await show(view({ pending: 3, friction: [handled("F-1")] }));
    expect(line()).toBe("3 older ones are not listed here; klyro friction list --pending prints them all.");
    expect(screen.queryByText("Nothing waits for triage.")).toBeNull();
  });

  it("says when nothing waits, with no closed list that holds nothing", async () => {
    await show(view());
    const section = sectionOf("What got in the way");
    expect(within(section).getByText("Nothing waits for triage.")).toBeTruthy();
    expect(section.querySelector("details")).toBeNull();
    expect(section.textContent).not.toContain("not listed here");
  });
});

describe("Small problems noticed", () => {
  it("says how often each was seen when more than once, and its priority", async () => {
    await show(view({ findings: [finding("N-1"), finding("N-2", { seen: 3 }), finding("N-3", { seen: 2, priority: "unrated" }), finding("N-4", { priority: "lowest" })] }));
    expect(findings().map((li) => li.querySelector("p")?.textContent)).toEqual(["a stale comment (N-1)", "a stale comment (N-2)", "a stale comment (N-3)", "a stale comment (N-4)"]);
    expect(findings().map(metaOf)).toEqual(["Low", "Seen 3 times · Low", "Seen 2 times · Not rated", "Lowest"]);
    expect(sectionOf("Small problems noticed").textContent).not.toContain("Seen once");
  });

  it("holds the id, the place, the repo and the days under More, and nowhere else in the row", async () => {
    const days = { firstSeen: "2026-12-10T12:00:00.000Z", lastSeen: "2026-12-22T12:00:00.000Z" };
    await show(view({ findings: [finding("N-2", { what: "a stale comment", ...days })] }));
    const tenth = new Date(days.firstSeen).toLocaleDateString(undefined, { day: "numeric", month: "long" });
    const more = detailsOf("More about N-2") as HTMLDetailsElement;
    expect(more.open).toBe(false);
    expect([...more.querySelectorAll("dl > div")].map((f) => [f.querySelector("dt")?.textContent, f.querySelector("dd")?.textContent])).toEqual([
      ["Id", "N-2"],
      ["Place", "src/a.ts:12"],
      ["Repo", "o/r"],
      ["First seen", tenth],
      ["Last seen", "yesterday"],
    ]);
    expect([...more.querySelectorAll("time")].map((t) => [t.getAttribute("datetime"), t.getAttribute("title")])).toEqual([
      [days.firstSeen, days.firstSeen],
      [days.lastSeen, days.lastSeen],
    ]);
    const row = findings()[0] as HTMLElement;
    more.remove();
    // The name of its checkbox, for a screen reader only.
    row.querySelector(".k-sr-only")?.remove();
    expect(row.textContent).toBe("a stale commentLowMake a ticketDismiss");
  });

  it("says when there are none", async () => {
    await show(view());
    expect(within(sectionOf("Small problems noticed")).getByText("No open findings.")).toBeTruthy();
  });
});

describe("Reports", () => {
  it("shows the scorecard after Open, its headings under the report's", async () => {
    await show(view({ scorecard: { file: "/s/reports/scorecard-2026-12-21.md", text: "# Week 51\n\nMerged 12" } }));
    const row = sectionOf("Weekly scorecard");
    expect(within(row).getByText("/s/reports/scorecard-2026-12-21.md").closest("details")).toBeNull();
    expect(button("Write now").closest("details")).toBeNull();
    const details = detailsOf("Open the weekly scorecard") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    await act(async () => void fireEvent.click(details.querySelector("summary") as HTMLElement));
    expect(details.open).toBe(true);
    expect(within(details).getByText("Merged 12")).toBeTruthy();
    expect(details.querySelector("h5")?.textContent).toBe("Week 51");
  });

  it("show the scorecard's tables and bold as elements, and markup in its text as text", async () => {
    await show(view({ scorecard: { file: "s.md", text: "# Week **12**\n| Metric | Value |\n|---|---:|\n| merged | **3** |\n- <b>raw</b> item" } }));
    const details = detailsOf("Open the weekly scorecard") as HTMLDetailsElement;
    expect(details.querySelector("h5 strong")?.textContent).toBe("12");
    expect([...details.querySelectorAll("th")].map((c) => c.textContent)).toEqual(["Metric", "Value"]);
    expect([...details.querySelectorAll("td")].map((c) => c.textContent)).toEqual(["merged", "3"]);
    expect(details.querySelector("td strong")?.textContent).toBe("3");
    expect(details.querySelector("li")?.textContent).toBe("<b>raw</b> item");
    expect(details.querySelector("b")).toBeNull();
  });

  it.each<[string, unknown]>([
    ["none yet", { enabled: true, at: "09:00" }],
    ["off", { enabled: false, at: "09:00" }],
    ["an error", { enabled: true, at: "09:00", error: "not readable" }],
    ["a failed read", fail(500, "boom")],
  ])("have no Open without a scorecard or a digest: %s", async (_name, digest) => {
    routes["GET /api/improve/memory-digest"] = digest;
    await show(view());
    expect(within(sectionOf("Weekly scorecard")).getByText("No scorecard yet; the daily job writes one each week.")).toBeTruthy();
    for (const name of ["Weekly scorecard", "Memory digest"]) expect(sectionOf(name).querySelector("details")).toBeNull();
  });

  it("have no Open while the digest loads", async () => {
    routes["GET /api/improve/memory-digest"] = () => new Promise(() => {});
    routes["GET /api/improve"] = view();
    at("/system?tab=improve");
    render(<App />);
    await waitFor(() => expect(title()).toBe("Nothing waits for triage"));
    const row = sectionOf("Memory digest");
    expect(within(row).getByText("Loading…")).toBeTruthy();
    expect(row.querySelector("details")).toBeNull();
  });

  it("show the digest's error and its off notice outside the details", async () => {
    routes["GET /api/improve/memory-digest"] = { ...DIGEST, enabled: false, error: "one line was refused" } satisfies MemoryDigestView;
    await show(view());
    const row = sectionOf("Memory digest");
    expect(row.querySelector("details")?.open).toBe(false);
    for (const text of [/The memory digest is off/, /one line was refused/]) expect(within(row).getByText(text).closest("details")).toBeNull();
  });
});

describe("the tab's details", () => {
  const full = (friction: readonly FrictionRow[], runs: readonly TriageRunRow[]) => view({ pending: 1, friction, runs, scorecard: { file: "s.md", text: "Merged 12" }, findings: [finding("N-1")] });
  const RUNS = [run("2026-12-22T18:40:20Z")];

  it("each have a name of their own that starts with what they show", async () => {
    routes["GET /api/improve/memory-digest"] = DIGEST;
    await show(full([entry("F-1"), handled("F-2")], RUNS));
    const summaries = [...document.querySelectorAll("summary")];
    const names = summaries.map((s) => s.getAttribute("aria-label") ?? s.textContent ?? "");
    expect(names).toEqual(["More about F-1", "Handled entries (1)", "More about F-2", "Triage runs (1)", "More about N-1", "Open the weekly scorecard", "Open the memory digest"]);
    summaries.forEach((s, i) => expect(names[i]?.startsWith(s.textContent ?? "?")).toBe(true));
  });

  it("stay open when the page reads one more entry", async () => {
    routes["GET /api/improve/memory-digest"] = DIGEST;
    await show(full([entry("F-1"), handled("F-2")], RUNS));
    const open = ["More about F-1", "Handled entries (1)", "Triage runs (1)", "Open the weekly scorecard", "Open the memory digest"].map((name) => detailsOf(name) as HTMLDetailsElement);
    for (const details of open) details.open = true;
    const repos = DIGEST.digest?.repos ?? [];
    await readAgain(full([entry("F-9"), entry("F-1"), handled("F-8"), handled("F-2")], [run("2026-12-23T18:40:20Z"), ...RUNS]), {
      ...DIGEST,
      digest: { file: "f", date: "2026-12-23", repos: [...repos, ...repos.map((r) => ({ ...r, repo: "o/b" }))] },
    });
    await waitFor(() => expect(panel().textContent).toContain("o/b"));
    const after = ["More about F-1", "Handled entries (2)", "Triage runs (2)", "Open the weekly scorecard", "Open the memory digest"].map(detailsOf);
    expect(after.map((details, i) => [details === open[i], details?.open])).toEqual(open.map(() => [true, true]));
    expect(detailsOf("More about F-9")?.open).toBe(false);
  });
});

it("shows what sessions wrote as text, never as HTML", async () => {
  const bad = "<img src=x onerror=alert(1)>";
  const hostile = { at: bad, session: bad, what: bad, workaround: bad, cause: bad, status: bad, detail: bad };
  await show(
    view({
      pending: 1,
      friction: [entry("F-1", hostile), entry("F-2", { ...hostile, handled: { outcome: "fixed", detail: bad, at: "2026-12-23 18:00:00", by: "x" } })],
      findings: [finding("N-1", { what: bad, where: bad, repo: bad, tracks: [] })],
      scorecard: { file: "s.md", text: `# ${bad}\n\n${bad}\n- ${bad}\n| ${bad} |\n|---|\n| **${bad}** |` },
    }),
  );
  expect(panel().querySelector("img")).toBeNull();
  const count = (element: Element | undefined | null) => (element?.textContent?.split(bad).length ?? 0) - 1;
  // Text, age, workaround and cause, then the time, session, status and detail behind More; a handled one adds its outcome's detail.
  expect(count(items("improve-friction")[0])).toBe(8);
  expect(count(items("improve-handled")[0])).toBe(9);
  // What and the repo in the line about its missing track, then where and the repo behind More.
  expect(count(findings()[0])).toBe(4);
  expect(count(detailsOf("Open the weekly scorecard"))).toBe(5);
});
