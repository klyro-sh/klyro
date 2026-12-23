// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RelatedLink, ShippedDetails, ShippedItem, ShippedView } from "../../src/web/shared";
import { App } from "./App";
import { type Call, fail, stubFetch } from "./test-fetch";

/** Two o'clock on Tuesday 15 December in Sofia; the days below are Sofia's. */
const NOW = "2026-12-15T12:00:00Z";
const ZONE = "Europe/Sofia";
const XSS = "<img src=x>";
const details = (n: number) => `/api/shipped/details?pr=o%2Fr%23${n}`;

const links = (ticket: string, pr: number, track = "o/r#1"): RelatedLink[] => [
  { kind: "track", label: track, href: `https://github.com/${track.replace("#", "/issues/")}` },
  { kind: "ticket", label: ticket, href: `https://github.com/${ticket.replace("#", "/issues/")}` },
  { kind: "change", label: `o/r#${pr}`, href: `https://github.com/o/r/pull/${pr}` },
];
const merge = (n: number, at: string, extra: Partial<ShippedItem> = {}): ShippedItem => ({
  track: "o/r#1",
  ticket: `o/r#${n}`,
  title: `Title ${n}`,
  pr: `o/r#${n + 100}`,
  at,
  detail: "merged",
  related: links(`o/r#${n}`, n + 100, extra.track),
  ...extra,
});
const closing = (n: number, at: string, extra: Partial<ShippedItem> = {}): ShippedItem => ({
  track: "o/r#1",
  ticket: `o/r#${n}`,
  title: `Title ${n}`,
  closed: true,
  at,
  detail: `closed as already fixed by m1: see src/${n}.ts`,
  related: [{ kind: "change", label: "PR", missing: "closed without a PR" }],
  ...extra,
});
const shipped = (...items: ShippedItem[]): ShippedView => {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
  const dates = [...new Set(items.map((i) => day.format(new Date(i.at))))];
  return { days: dates.map((date) => ({ date, items: items.filter((i) => day.format(new Date(i.at)) === date) })), timeZone: ZONE, total: items.filter((i) => i.closed !== true).length };
};
const answer = (n: number, extra: Partial<ShippedDetails> = {}): ShippedDetails => ({ pr: `o/r#${n}`, track: "o/r#1", mergedAt: "2026-12-15T09:44:00Z", change: { type: "feature", text: `What ${n} changed.` }, ...extra });

// 22:30 UTC on the 14th is already the 15th in Sofia: the browser's own day (UTC here) would say yesterday.
const TODAY = merge(2, "2026-12-15T09:44:00Z");
const NIGHT = merge(3, "2026-12-14T22:30:00Z", { track: "o/r#9" });
const YESTERDAY = merge(4, "2026-12-14T08:00:00Z");
const OLDER = merge(5, "2026-12-10T08:00:00Z", { track: "o/r#9" });
const ALL = [TODAY, NIGHT, YESTERDAY, OLDER];

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
/** The tab's history, as in use-chosen.test.tsx: happy-dom's own back() reloads the page. */
let entries: Array<{ address: string; state: unknown }>;
let current: number;
let widthListeners: Set<() => void>;
let narrow: boolean;

const here = () => location.pathname + location.search;

beforeEach(() => {
  calls = [];
  stream = undefined;
  routes = {
    "GET /api/tracks/names": { names: [{ ref: "o/r#1", name: "sturdy", set: true }, { ref: "O/R#9", name: "calm", set: true }] },
    "GET /api/shipped": shipped(...ALL),
    ...Object.fromEntries([102, 103, 104, 105, 106].map((n) => [`GET ${details(n)}`, answer(n)])),
  };
  vi.stubEnv("TZ", "UTC");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date(NOW));
  stubFetch(() => routes, () => calls);
  const plain = fetch;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path !== "/api/events") return plain(path, init);
    return new Response(new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
  entries = [];
  current = 0;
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
  vi.spyOn(history, "back").mockImplementation(() => {
    current -= 1;
    const entry = entries[current];
    if (entry === undefined) throw new Error("no entry to go back to");
    queueMicrotask(() => {
      history.replaceState(entry.state, "", entry.address);
      dispatchEvent(new PopStateEvent("popstate", { state: entry.state }));
    });
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function stubWidth(isNarrow: boolean): void {
  narrow = isNarrow;
  widthListeners = new Set();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query === "(max-width: 720px)" && narrow;
    },
    addEventListener: (_: string, l: () => void) => widthListeners.add(l),
    removeEventListener: (_: string, l: () => void) => widthListeners.delete(l),
  }));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await act(async () => {});
}

async function show(address = "/shipped", width: "wide" | "narrow" | "unknown" = "narrow"): Promise<void> {
  if (width === "unknown") vi.stubGlobal("matchMedia", undefined);
  else stubWidth(width === "narrow");
  history.replaceState(null, "", address);
  render(<App />);
  await flush();
}

async function send(type: string): Promise<void> {
  stream?.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify({ type, at: NOW })}\n\n`));
  await flush();
  await act(async () => vi.advanceTimersByTime(300));
  await flush();
}

const click = async (el: Element) => {
  await act(async () => void fireEvent.click(el));
  await flush();
};
const main = () => within(screen.getByRole("main"));
const h1 = () => main().getByRole("heading", { level: 1 }).textContent;
const days = () => [...document.querySelectorAll(".shipped-day > h2")].map((h) => h.textContent);
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".shipped-list button")];
const titles = () => rows().map((r) => r.querySelector(".k-row-title")?.textContent);
const row = (title: string) => {
  const found = rows().find((r) => r.querySelector(".k-row-title")?.textContent === title);
  if (found === undefined) throw new Error(`no row ${title}`);
  return found;
};
const pressed = () => rows().filter((r) => r.getAttribute("aria-pressed") === "true").map((r) => r.querySelector(".k-row-title")?.textContent);
const panel = () => document.querySelector<HTMLElement>(".k-side-panel");
const inPanel = () => within(panel() as HTMLElement);
const heading = () => panel()?.querySelector("h2")?.textContent;
const facts = () => [...(panel()?.querySelectorAll(".k-fact") ?? [])].map((f) => [f.querySelector("dt")?.textContent, f.querySelector("dd")?.textContent]);
const filter = () => screen.getByLabelText<HTMLSelectElement>("Track");
const pick = async (label: string) => {
  const value = [...filter().options].find((o) => o.textContent === label)?.value;
  filter().focus();
  await act(async () => void fireEvent.change(filter(), { target: { value } }));
  await flush();
};
const asked = () => calls.filter((c) => c.path.startsWith("/api/shipped/details")).map((c) => c.path);
const time = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: ZONE });
const UNKNOWN = "That item is not among the last 7 days.";

describe("the list", () => {
  it.each([
    ["Nothing merged in 7 days", [closing(7, TODAY.at)]],
    ["1 merged in 7 days", [TODAY, closing(7, YESTERDAY.at)]],
    ["4 merged in 7 days", ALL],
  ])("is headed %s", async (text, items) => {
    routes["GET /api/shipped"] = shipped(...items);
    await show();
    expect(h1()).toBe(text);
    expect(main().getByText(ZONE)).toBeTruthy();
  });

  it("is headed Shipped before the first answer", async () => {
    routes["GET /api/shipped"] = () => new Promise(() => {});
    await show();
    expect(h1()).toBe("Shipped");
  });

  it("filters by a track in the page only, with no request", async () => {
    await show();
    expect([...filter().options].map((o) => o.textContent)).toEqual(["All tracks", "calm", "sturdy"]);
    const before = calls.length;
    await pick("calm");
    expect([h1(), days(), titles()]).toEqual(["2 merged in 7 days", ["Today 1", "Thursday, December 10 1"], ["Title 3", "Title 5"]]);
    expect(here()).toBe("/shipped");
    expect(calls).toHaveLength(before);
    await pick("All tracks");
    expect(titles()).toHaveLength(4);
  });

  it("keeps a chosen track that has no item any more until another is chosen", async () => {
    await show();
    await pick("calm");
    routes["GET /api/shipped"] = shipped(TODAY);
    await send("merged");
    expect([h1(), days(), filter().selectedOptions[0]?.textContent]).toEqual(["Nothing merged in 7 days", [], "calm"]);
    await pick("sturdy");
    expect([...filter().options].map((o) => o.textContent)).toEqual(["All tracks", "sturdy"]);
  });

  it("adds the ref to two tracks with one name", async () => {
    routes["GET /api/tracks/names"] = { names: [{ ref: "o/r#1", name: "same", set: true }, { ref: "o/r#9", name: "same", set: true }] };
    await show();
    expect([...filter().options].map((o) => o.textContent)).toEqual(["All tracks", "same (o/r#1)", "same (o/r#9)"]);
  });

  it("groups by the server's day, with each day's count", async () => {
    expect(new Date(NIGHT.at).getDate()).toBe(14);
    await show();
    expect(days()).toEqual(["Today 2", "Yesterday 1", "Thursday, December 10 1"]);
    expect(rows().map((r) => r.querySelector(".k-row-lead")?.textContent)).toEqual(["11:44 AM", "12:30 AM", "10:00 AM", "10:00 AM"]);
    expect(within(screen.getByRole("region", { name: "Today 2" })).getAllByRole("button")).toHaveLength(2);
  });

  it("turns Today into Yesterday as the day ends, with no event", async () => {
    await show();
    vi.setSystemTime(new Date("2026-12-15T22:00:30Z"));
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(days()[0]).toBe("Yesterday 2");
  });

  it("names a row by its title, else its ticket, else its detail, and says that a ticket was closed", async () => {
    routes["GET /api/shipped"] = shipped({ track: "o/r#1", ticket: "o/r#2", at: TODAY.at, detail: "merged" }, { track: "o/r#1", at: TODAY.at, detail: "accepted" }, closing(7, TODAY.at));
    await show();
    expect(titles()).toEqual(["o/r#2", "accepted", "Title 7"]);
    expect(rows().map((r) => r.querySelector(".k-row-status")?.textContent)).toEqual(["sturdy", "sturdy", "Closed, already fixed sturdy"]);
  });

  it("says which tracks could not be read, and reads again after a failure", async () => {
    routes["GET /api/shipped"] = fail(500, "broken");
    await show();
    expect(screen.getByRole("alert").textContent).toContain("Could not loadbroken");
    routes["GET /api/shipped"] = { ...shipped(TODAY), unread: ["o/r#1"] };
    await click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("alert").textContent).toContain("Could not read the events of o/r#1.");
    expect(titles()).toEqual(["Title 2"]);
  });
});

describe("opening an item", () => {
  it("opens on a click, once, with the PR's ref in the address", async () => {
    await show();
    await click(row("Title 4"));
    expect([heading(), pressed(), here()]).toEqual(["Title 4", ["Title 4"], "/shipped?item=o%2Fr%23104"]);
    expect(asked()).toEqual([details(104)]);
    await click(row("Title 4"));
    expect([heading(), asked().length, entries.length]).toEqual(["Title 4", 1, 2]);
  });

  it("opens on Enter: each row is a native button that is not disabled", async () => {
    await show();
    // happy-dom does not turn Enter into a click, as a browser does on a native button.
    const target = row("Title 3");
    target.focus();
    expect([target.tagName, target.type, target.disabled, document.activeElement === target]).toEqual(["BUTTON", "button", false, true]);
    if (fireEvent.keyDown(target, { key: "Enter" })) await click(target);
    expect([heading(), pressed(), here()]).toEqual(["Title 3", ["Title 3"], "/shipped?item=o%2Fr%23103"]);
  });

  it.each(["O/R%23104", "O/R%234"])("opens the item /shipped?item=%s names", async (item) => {
    await show(`/shipped?item=${item}`, "wide");
    expect([heading(), pressed(), asked()]).toEqual(["Title 4", ["Title 4"], [details(104)]]);
  });

  it("opens the newest item of a ticket, and keeps it when a newer one arrives", async () => {
    const again = merge(4, "2026-12-15T08:00:00Z", { title: "Title 4 again", pr: "o/r#106" });
    routes["GET /api/shipped"] = shipped(again, YESTERDAY);
    await show("/shipped?item=o/r%234");
    expect(heading()).toBe("Title 4 again");
    routes["GET /api/shipped"] = shipped(merge(4, "2026-12-15T09:00:00Z", { title: "Title 4 third", pr: "o/r#105" }), again, YESTERDAY);
    await send("merged");
    expect([heading(), titles()[0], asked()]).toEqual(["Title 4 again", "Title 4 third", [details(106)]]);
  });

  it("opens nothing for an unknown item, and says so", async () => {
    await show("/shipped?item=evil/repo%231", "wide");
    expect([panel(), pressed(), asked()]).toEqual([null, [], []]);
    expect(main().getByText(UNKNOWN).className).toBe("muted");
    await click(row("Title 2"));
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });

  it("gives one ticket closed twice two rows that open one each", async () => {
    const [newer, older] = [closing(7, "2026-12-15T09:00:00Z", { title: "newer" }), closing(7, "2026-12-15T08:00:00Z", { title: "older" })];
    routes["GET /api/shipped"] = shipped(newer, older);
    await show();
    await click(row("older"));
    expect([heading(), pressed(), new URL(location.href).searchParams.get("item")]).toEqual(["older", ["older"], "o/r#7@2026-12-15T08:00:00Z"]);
    await click(row("newer"));
    expect([heading(), pressed(), new URL(location.href).searchParams.get("item")]).toEqual(["newer", ["newer"], "o/r#7"]);
  });
});

describe("the newest item", () => {
  it("opens by itself on a wide window, and leaves the address, the history and the focus alone", async () => {
    const before = history.length;
    await show("/shipped", "wide");
    expect([heading(), pressed(), here(), history.length, entries.length]).toEqual(["Title 2", ["Title 2"], "/shipped", before, 1]);
    expect(document.activeElement).toBe(document.body);
    routes["GET /api/shipped"] = shipped(merge(6, "2026-12-15T11:00:00Z"), ...ALL);
    await send("merged");
    expect([titles()[0], heading(), asked()]).toEqual(["Title 6", "Title 2", [details(102)]]);
  });

  it("goes into the address when its row is clicked, and is not read again", async () => {
    await show("/shipped", "wide");
    await click(row("Title 2"));
    expect([heading(), here(), asked().length]).toEqual(["Title 2", "/shipped?item=o%2Fr%23102", 1]);
  });

  it("stays closed after Close, also when the list is read again", async () => {
    await show("/shipped", "wide");
    await click(inPanel().getByRole("button", { name: "Close" }));
    expect([panel(), here()]).toEqual([null, "/shipped"]);
    await send("merged");
    expect(panel()).toBeNull();
  });

  it("does not open once the address named an item", async () => {
    await show("/shipped?item=o/r%23104", "wide");
    await click(within(screen.getByRole("navigation", { name: "Views" })).getByRole("link", { name: "Shipped" }));
    expect([here(), panel()]).toEqual(["/shipped", null]);
  });

  it("closes when it falls out of the list, and nothing opens in its place", async () => {
    await show("/shipped", "wide");
    routes["GET /api/shipped"] = shipped(YESTERDAY);
    await send("merged");
    expect([titles(), panel()]).toEqual([["Title 4"], null]);
    routes["GET /api/shipped"] = shipped(...ALL);
    await send("merged");
    expect(panel()).toBeNull();
  });

  it("closes for good when the window becomes narrow", async () => {
    await show("/shipped", "wide");
    for (const next of [true, false]) {
      narrow = next;
      await act(async () => widthListeners.forEach((l) => l()));
      expect(panel()).toBeNull();
    }
  });

  it.each(["narrow", "unknown"] as const)("does not open on a window whose width is %s", async (width) => {
    await show("/shipped", width);
    expect([titles().length, panel(), asked()]).toEqual([4, null, []]);
  });

  it("does not open later when the first answer was empty", async () => {
    routes["GET /api/shipped"] = shipped();
    await show("/shipped", "wide");
    routes["GET /api/shipped"] = shipped(TODAY);
    await send("merged");
    expect([titles(), panel()]).toEqual([["Title 2"], null]);
  });
});

describe("closing", () => {
  it.each([
    ["Close", async () => click(inPanel().getByRole("button", { name: "Close" }))],
    ["Back above the item", async () => click(main().getByRole("button", { name: "Back" }))],
    ["Escape", async () => act(async () => void fireEvent.keyDown(document.body, { key: "Escape" }))],
    ["the browser's Back", async () => act(async () => history.back())],
  ])("%s returns to the list, however many rows were opened", async (_, close) => {
    await show("/shipped", "wide");
    await click(row("Title 3"));
    await click(row("Title 4"));
    await close();
    await flush();
    expect([panel(), pressed(), here(), current]).toEqual([null, [], "/shipped", 0]);
  });

  it("closes when the filter changes, also when it still lists the item, and keeps the focus there", async () => {
    await show("/shipped", "wide");
    await pick("sturdy");
    expect([panel(), titles()[0], document.activeElement === filter()]).toEqual([null, "Title 2", true]);
    await click(row("Title 4"));
    await pick("All tracks");
    expect([panel(), here(), document.activeElement === filter()]).toEqual([null, "/shipped", true]);
  });

  it("leaves /shipped in the address of a page loaded at an item", async () => {
    await show("/shipped?item=o/r%23104");
    await click(inPanel().getByRole("button", { name: "Close" }));
    expect([panel(), entries.map((e) => e.address)]).toEqual([null, ["/shipped"]]);
  });

  it("says that an item is unknown once it falls out of the list", async () => {
    await show("/shipped?item=o/r%23105");
    routes["GET /api/shipped"] = shipped(TODAY);
    await send("merged");
    expect(panel()).toBeNull();
    expect(main().getByText(UNKNOWN)).toBeTruthy();
  });
});

describe("the panel", () => {
  const open = async (extra: Partial<ShippedDetails>, item: Partial<ShippedItem> = {}) => {
    const { change: _, ...base } = answer(102);
    routes["GET /api/shipped"] = shipped({ ...TODAY, ...item });
    routes[`GET ${details(102)}`] = { ...base, ...extra };
    await show("/shipped?item=o/r%23102");
  };
  const linkNames = () => inPanel().getAllByRole("link").map((a) => [a.querySelector(".k-link-row-label")?.textContent, a.querySelector(".k-link-row-value")?.textContent, a.getAttribute("href")]);
  /** Each link opens in a new tab that cannot reach this page. */
  const targets = () => inPanel().getAllByRole("link").map((a) => [a.getAttribute("target"), a.getAttribute("rel")]);
  const LINKS = [
    ["Pull request", "o/r#102", "https://github.com/o/r/pull/102"],
    ["Ticket and brief", "o/r#2", "https://github.com/o/r/issues/2"],
    ["Track", "sturdy", "https://github.com/o/r/issues/1"],
  ];

  it("shows the title, the time, the track and the links while the details load", async () => {
    routes[`GET ${details(102)}`] = () => new Promise(() => {});
    await show("/shipped?item=o/r%23102");
    expect(heading()).toBe("Title 2");
    expect(inPanel().getByText(/^Today at/).textContent).toBe(`Today at ${time(TODAY.at)}, sturdy`);
    expect(inPanel().getByRole("status").textContent).toBe("Loading…");
    expect([linkNames(), facts()]).toEqual([LINKS, []]);
    expect(targets()).toEqual(LINKS.map(() => ["_blank", "noopener noreferrer"]));
  });

  it("shows the server's text when the read fails, and asks once more on Try again", async () => {
    routes[`GET ${details(102)}`] = fail(500, "details broke");
    await show("/shipped?item=o/r%23102");
    expect(inPanel().getByRole("alert").textContent).toContain("Could not read the detailsdetails broke");
    expect(linkNames()).toEqual(LINKS);
    routes[`GET ${details(102)}`] = answer(102);
    await click(inPanel().getByRole("button", { name: "Try again" }));
    expect(asked()).toHaveLength(2);
    expect(inPanel().getByText("What 102 changed.")).toBeTruthy();
    expect([inPanel().queryByRole("alert"), linkNames()]).toEqual([null, LINKS]);
  });

  it("shows the reason also when the read fails with no Error", async () => {
    routes[`GET ${details(102)}`] = () => Promise.reject("the tab went offline");
    await show("/shipped?item=o/r%23102");
    expect(inPanel().getByRole("alert").textContent).toContain("the tab went offline");
  });

  it("drops a slow answer for an item that is no longer open", async () => {
    let give: (d: ShippedDetails) => void = () => {};
    routes[`GET ${details(102)}`] = () => new Promise<ShippedDetails>((done) => void (give = done));
    await show();
    await click(row("Title 2"));
    await click(row("Title 4"));
    give(answer(102));
    await flush();
    expect(heading()).toBe("Title 4");
    expect(inPanel().getByText("What 104 changed.")).toBeTruthy();
    expect(inPanel().queryByText("What 102 changed.")).toBeNull();
  });

  it("asks again each time an item is opened", async () => {
    await show();
    for (const title of ["Title 2", "Title 4", "Title 2"]) await click(row(title));
    expect(asked()).toEqual([details(102), details(104), details(102)]);
  });

  it("shows every fact", async () => {
    await open({
      builtMs: 11_400_000,
      review: { verdict: "approved", rounds: 2 },
      checks: "success",
      size: { files: 14, added: 420, removed: 12 },
      owner: { approvedAt: "2026-12-15T09:40:00Z" },
      next: { items: [{ ref: "o/r#8", title: XSS }, { ref: "o/r#9", title: "Next" }], more: 3 },
    });
    expect(facts()).toEqual([
      ["Built in", "3 h 10 min"],
      ["AI review", "Approved after 2 rounds"],
      ["Checks", "All passed"],
      ["Size", "14 files, 420 lines added, 12 removed"],
      ["You", `Approved the merge at ${time("2026-12-15T09:40:00Z")}`],
      ["Comes next", `${XSS} o/r#8Next o/r#9and 3 more`],
    ]);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it.each<[string, Partial<ShippedDetails>, string, string]>([
    ["one round", { review: { verdict: "approved", rounds: 1 } }, "AI review", "Approved first time"],
    ["one round of changes", { review: { verdict: "changes-requested", rounds: 1 } }, "AI review", "Asked for changes, 1 round"],
    ["more rounds of changes", { review: { verdict: "changes-requested", rounds: 3 } }, "AI review", "Asked for changes, 3 rounds"],
    ["failed checks", { checks: "failure" }, "Checks", "Some failed"],
    ["running checks", { checks: "pending" }, "Checks", "Still running"],
    ["one file and line", { size: { files: 1, added: 1, removed: 0 } }, "Size", "1 file, 1 line added, 0 removed"],
    ["an approval the day before, in the server's zone", { owner: { approvedAt: "2026-12-14T21:50:00Z" } }, "You", "Approved the merge yesterday at 11:50 PM"],
    ["an approval days before", { owner: { approvedAt: "2026-12-11T22:10:00Z" } }, "You", "Approved the merge on December 12 at 12:10 AM"],
    ["next tickets with no more", { next: { items: [{ ref: "o/r#8", title: "Next" }], more: 0 } }, "Comes next", "Next o/r#8"],
  ])("words %s, and leaves every other fact out", async (_, extra, label, text) => {
    await open(extra);
    expect(facts()).toEqual([[label, text]]);
  });

  it("says nothing of an approval, or of any field, that is missing", async () => {
    await open({ next: { items: [], more: 0 } });
    expect(facts()).toEqual([]);
    for (const text of ["You", "Not asked"]) expect(panel()?.textContent).not.toContain(text);
  });

  it("does not take a title for what changed, and heads an item that has none with it", async () => {
    await open({ change: { text: "The ticket's title" } });
    expect([heading(), panel()?.textContent?.includes("The ticket's title")]).toEqual(["Title 2", false]);
    cleanup();
    routes["GET /api/shipped"] = shipped({ track: "o/r#1", ticket: "o/r#2", pr: "o/r#102", at: TODAY.at, detail: "merged" });
    await show("/shipped?item=o/r%23102");
    expect([heading(), panel()?.querySelector(".shipped-what"), panel()?.querySelector("h3")]).toEqual(["The ticket's title", null, null]);
  });

  it("shows who closed a ticket and why, and why it has no PR link, and asks for nothing", async () => {
    routes["GET /api/shipped"] = shipped(closing(7, "2026-12-10T08:00:00Z"));
    await show("/shipped", "wide");
    expect(inPanel().getByText(/^Closed/).textContent).toBe("Closed December 10 at 10:00 AM, sturdy");
    expect(inPanel().getByText("closed as already fixed by m1: see src/7.ts")).toBeTruthy();
    expect(inPanel().getByText("Pull request (closed without a PR)").className).toContain("muted");
    expect([asked(), inPanel().queryByRole("status")]).toEqual([[], null]);
  });

  it("asks for nothing when an item has no PR", async () => {
    routes["GET /api/shipped"] = shipped({ track: "o/r#1", at: TODAY.at, detail: "accepted" });
    await show("/shipped", "wide");
    expect([heading(), new URL(location.href).search, asked()]).toEqual(["accepted", "", []]);
    await click(row("accepted"));
    expect(new URL(location.href).searchParams.get("item")).toBe(`o/r#1@${TODAY.at}`);
  });

  it("stays open with its details as a merge arrives, and asks for nothing again", async () => {
    await show();
    await click(row("Title 4"));
    routes["GET /api/shipped"] = shipped(merge(6, "2026-12-15T11:00:00Z"), ...ALL);
    await send("merged");
    expect(titles()).toEqual(["Title 6", "Title 2", "Title 3", "Title 4", "Title 5"]);
    expect(inPanel().getByText("What 104 changed.")).toBeTruthy();
    expect(asked()).toEqual([details(104)]);
  });

  it("shows markup as text, and makes no link of an unsafe address", async () => {
    await open({ change: { type: "fix", text: XSS } }, { title: XSS, related: [{ kind: "change", label: "o/r#102", href: "javascript:alert(1)" }] });
    expect([heading(), panel()?.querySelector(".shipped-what")?.textContent, titles()]).toEqual([XSS, XSS, [XSS]]);
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(inPanel().queryByRole("link")).toBeNull();
    expect(panel()?.textContent).toContain("Pull request link is not safe");
  });

  it("says that GitHub is rate limited only when it is", async () => {
    const text = "GitHub is rate limited, so some details are missing. Open it again later.";
    await open({ limited: true });
    expect(inPanel().getByText(text)).toBeTruthy();
    cleanup();
    await open({});
    expect(inPanel().queryByText(text)).toBeNull();
  });
});
