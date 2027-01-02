// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionViewJson, NeedItem, NowView, SummaryGroup, SummaryTicket, SummaryTrack, SummaryView } from "../../src/web/shared";
import { App } from "./App";
import { type Call, fail, stubFetch } from "./test-fetch";
import { stubWidth } from "./test-media";
import { flush } from "./test-passkey";

const NOW = "2026-12-15T12:00:00Z";
const SUMMARY = "/api/now/summary";
const GONE = "This no longer needs you.";
const minutesAgo = (n: number) => new Date(Date.parse(NOW) - n * 60_000).toISOString();

let calls: Call[];
let routes: Record<string, unknown>;
let signals: AbortSignal[];
let store: DecisionViewJson[];
/** What GET /now and the summary list for the owner. */
let needs: NeedItem[];
let summary: SummaryView;
let remote: { remote?: boolean; full?: boolean };

const decision = (id: string, posted: Partial<DecisionViewJson["decision"]["posted"]> = {}): DecisionViewJson => ({
  decision: {
    status: "open",
    postedAt: minutesAgo(5),
    digest: `digest-${id}`,
    posted: {
      id,
      track: "o/r#1",
      session: "klyro-manager-o-r-1",
      question: `Question ${id}?`,
      why: "The brief does not say.",
      evidence: [{ fact: "Reads go to GitHub", source: "src/cli.ts:40" }],
      options: [
        { id: "yes", label: "Yes", effect: "It goes on.", example: "Now." },
        { id: "no", label: "No", effect: "It stops.", example: "Later." },
      ],
      recommended: "yes",
      recommendedBecause: "It is small.",
      meanwhile: "I build the parser.",
      important: false,
      ...posted,
    },
  },
  needsSignature: false,
  signature: { state: "unsigned" },
  signOnPage: false,
  settled: false,
});
const need = (id: string, extra: Partial<NeedItem> = {}): NeedItem => ({ id, kind: "session", label: "Stalled manager", title: `Title ${id}?`, text: `Text ${id}.`, since: minutesAgo(3), ...extra });
const entryOf = (id: string) => need(id, { kind: "decision", label: "Decision", track: "o/r#1" });
const held = (extra: Partial<NeedItem> = {}) => need("held:o/r#4", { kind: "held", label: "Merge", ticket: "o/r#4", track: "o/r#1", ...extra });
const ref = (n: number) => ({ ref: `o/r#${n}`, url: `https://github.com/o/r/issues/${n}` });
const pull = (n: number) => ({ ref: `o/r#${n}`, url: `https://github.com/o/r/pull/${n}` });
const group = (tickets: SummaryTicket[], extra: Partial<SummaryGroup> = {}): SummaryGroup => ({ id: "building", text: `${tickets.length} being built`, tickets, ...extra });
const track = (extra: Partial<SummaryTrack> = {}): SummaryTrack => ({ ref: "o/r#1", name: "sturdy", url: "https://github.com/o/r/issues/1", paused: false, fresh: true, groups: [], ...extra });
const summaryWith = (extra: Partial<SummaryView> = {}): SummaryView => ({ at: minutesAgo(2), needsYou: [], slow: [], slowMore: 0, tracks: [], ...extra });

beforeEach(() => {
  calls = [];
  signals = [];
  store = [];
  needs = [];
  summary = summaryWith();
  remote = {};
  const decisions = () => ({ decisions: store, passkey: true, ...remote });
  routes = {
    "GET /api/tracks/names": { names: [{ ref: "o/r#1", name: "sturdy", set: true }] },
    "GET /api/now": (): NowView => ({ at: NOW, needsYou: needs, tracks: [], sessions: [], health: [] }),
    [`GET ${SUMMARY}`]: () => summary,
    "GET /api/decisions": decisions,
    "GET /api/decisions?all=1": decisions,
  };
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date(NOW));
  stubFetch(() => routes, () => calls);
  const plain = fetch;
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    if (path === SUMMARY && init?.signal) signals.push(init.signal);
    return plain(path, init);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function show({ narrow = false, tailscale = false } = {}): Promise<void> {
  stubWidth(narrow);
  history.replaceState(null, "", "/inbox");
  render(<App remote={tailscale} />);
  await flush();
}
const click = async (el: Element) => {
  await act(async () => void fireEvent.click(el));
  await flush();
};
/** Holds a route's answer back until the function it gives is called. */
function hold(route: string): () => Promise<void> {
  const answer = routes[route] as () => unknown;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  routes[route] = async () => {
    await held;
    return answer();
  };
  return async () => {
    release();
    await flush();
    routes[route] = answer;
  };
}

const loads = (path: string) => calls.filter((c) => c.path === path).length;
const here = () => location.pathname + location.search;
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const checkNow = () => button("Check now");
const dialog = () => screen.queryByRole("dialog", { name: "How work is going" });
const inDialog = () => within(dialog() as HTMLElement);
const has = (text: string) => dialog()?.textContent?.includes(text);
const part = (name: string) => inDialog().getByRole("region", { name });
const entries = (name: string) => [...part(name).querySelectorAll(":scope > ul > li")].map((li) => li.textContent);
const links = (within_: Element | null = dialog()) => [...(within_?.querySelectorAll("a") ?? [])].map((a) => [a.textContent, a.getAttribute("href"), a.target]);
const needRow = (title: string) => inDialog().getByRole("button", { name: new RegExp(`^${title.replace("?", "\\?")}`) });
const openItem = () => document.querySelector<HTMLElement>("article[data-item]")?.dataset.item ?? document.querySelector<HTMLElement>("article[data-decision]")?.dataset.decision;
const press = async () => click(checkNow());

describe("the button and its read", () => {
  it("asks for nothing before the press, and once after it", async () => {
    await show();
    expect([loads(SUMMARY), dialog()]).toEqual([0, null]);
    await press();
    expect([loads(SUMMARY), has("As of 2 minutes ago")]).toEqual([1, true]);
  });

  it("ends the request when it closes before the answer, which then changes nothing", async () => {
    const release = hold(`GET ${SUMMARY}`);
    await show();
    await press();
    expect([inDialog().getByRole("status").textContent, inDialog().getAllByRole("button").map((b) => b.textContent)]).toEqual(["Loading…", ["Close"]]);
    await click(inDialog().getByRole("button", { name: "Close" }));
    expect([signals[0]?.aborted, dialog()]).toEqual([true, null]);
    await release();
    expect(dialog()).toBeNull();
  });

  it("keeps the old summary during Check again, which takes one press at a time", async () => {
    summary = summaryWith({ needsYou: [need("session:old")] });
    await show();
    await press();
    summary = summaryWith({ at: NOW, needsYou: [need("session:new")] });
    const release = hold(`GET ${SUMMARY}`);
    const again = inDialog().getByRole<HTMLButtonElement>("button", { name: "Check again" });
    await act(async () => {
      again.click();
      again.click();
    });
    expect([loads(SUMMARY), again.disabled, has("Title session:old?")]).toEqual([2, true, true]);
    await release();
    expect([again.disabled, has("Title session:old?"), has("Title session:new?"), has("As of just now")]).toEqual([false, false, true, true]);
  });

  it("says why a read failed, above the summary read before, and reads again on Try again", async () => {
    routes[`GET ${SUMMARY}`] = fail(500, "the clock is broken");
    await show();
    await press();
    expect([inDialog().getByRole("alert").textContent?.includes("the clock is broken"), has("As of")]).toEqual([true, false]);
    routes[`GET ${SUMMARY}`] = () => summary;
    await click(inDialog().getByRole("button", { name: "Try again" }));
    expect([inDialog().queryByRole("alert"), has("As of 2 minutes ago")]).toEqual([null, true]);
    routes[`GET ${SUMMARY}`] = fail(500, "again");
    await click(inDialog().getByRole("button", { name: "Check again" }));
    const alert = inDialog().getByRole("alert");
    expect(alert.compareDocumentPosition(inDialog().getByText("As of 2 minutes ago")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(["needsYou", "slow", "tracks"] as const)("takes an answer without %s for a failed one", async (key) => {
    const { [key]: _, ...rest } = summary;
    routes[`GET ${SUMMARY}`] = rest;
    await show();
    await press();
    expect(inDialog().getByRole("alert").textContent).toContain("The answer was not Klyro's.");
  });

  it("lets the reads that waited for the dialog run once it closes", async () => {
    await show();
    await press();
    const before = loads("/api/now");
    await act(async () => vi.advanceTimersByTime(31_000));
    await flush();
    expect(loads("/api/now")).toBe(before);
    await click(inDialog().getByRole("button", { name: "Close" }));
    expect(loads("/api/now")).toBe(before + 1);
  });
});

describe("what needs the owner", () => {
  /** Shows the Inbox with `known` and opens the dialog, whose summary has `listed`. */
  const openWith = async (listed: NeedItem[], known: NeedItem[] = listed, narrow = false) => {
    needs = known;
    summary = summaryWith({ needsYou: listed });
    await show({ narrow });
    await press();
  };

  it("lists each question once, with its label and its track's name, and markup as text", async () => {
    await openWith([entryOf("merge-4"), held({ decision: "merge-4" }), need("ticket:x", { title: "<b>bold</b>" }), { kind: "health", text: "No title." }]);
    expect(entries("Needs you")).toEqual(["Title merge-4? Decision, sturdy", "<b>bold</b> Stalled manager", "No title."]);
    expect(dialog()?.querySelector("b")).toBeNull();
  });

  it.each([false, true])("opens a decision and another item, at its address, with the focus (narrow: %s)", async (narrow) => {
    store = [decision("a")];
    await openWith([entryOf("a"), need("ticket:a&b#1")], undefined, narrow);
    const reads = loads("/api/now");
    await click(needRow("Title ticket:a&b#1?"));
    expect([dialog(), here(), openItem(), loads("/api/now")]).toEqual([null, "/inbox?id=ticket%3Aa%26b%231", "ticket:a&b#1", reads + 1]);
    expect(document.activeElement).toBe(narrow ? button("Back") : checkNow());
    cleanup();
    await openWith([entryOf("a")], undefined, narrow);
    await click(needRow("Title a?"));
    expect([dialog(), here(), openItem()]).toEqual([null, "/inbox?id=a", "a"]);
    expect(document.activeElement).toBe(narrow ? button("Back") : checkNow());
  });

  it("opens the decision that the list has in a held ticket's place", async () => {
    store = [decision("merge-9", { session: "clerk", ticket: "O/R#4" }), decision("b")];
    await openWith([held()]);
    await click(needRow("Title held:o/r#4?"));
    expect([here(), openItem()]).toEqual(["/inbox?id=merge-9", "merge-9"]);
  });

  it.each([false, true])("opens an item that only the next read has, and says nothing before (narrow: %s)", async (narrow) => {
    await openWith([need("session:new")], [], narrow);
    needs = [need("session:new")];
    const release = hold("GET /api/now");
    await click(needRow("Title session:new?"));
    expect([openItem(), screen.queryByText(GONE), document.querySelector(".inbox-nothing")]).toEqual([undefined, null, null]);
    expect(document.activeElement).toBe(checkNow());
    await release();
    expect([openItem(), screen.queryByText(GONE)]).toEqual(["session:new", null]);
    expect(document.activeElement).toBe(narrow ? button("Back") : checkNow());
  });

  it.each([false, true])("says that an item in neither read is gone, once the read answered, and keeps the focus (narrow: %s)", async (narrow) => {
    await openWith([need("session:x")], [], narrow);
    const release = hold("GET /api/now");
    await click(needRow("Title session:x?"));
    expect(screen.queryByText(GONE)).toBeNull();
    await release();
    expect([openItem(), screen.queryByText(GONE) !== null, document.activeElement]).toEqual([undefined, true, checkNow()]);
  });

  it("says it too when that read failed", async () => {
    await openWith([need("session:x")], []);
    routes["GET /api/now"] = fail(500, "down");
    await click(needRow("Title session:x?"));
    expect(screen.queryByText(GONE)).not.toBeNull();
  });

  it("does not call an item gone that was open before, until the read answered", async () => {
    await openWith([need("session:x")]);
    await click(needRow("Title session:x?"));
    needs = [];
    await act(async () => vi.advanceTimersByTime(31_000));
    await flush();
    expect(screen.queryByText(GONE)).not.toBeNull();
    await press();
    needs = [need("session:x")];
    const release = hold("GET /api/now");
    await click(needRow("Title session:x?"));
    expect([openItem(), screen.queryByText(GONE)]).toEqual(["session:x", null]);
    await release();
    expect(screen.queryByText(GONE)).toBeNull();
  });

  it("leaves the focus alone when the owner went on before the item came", async () => {
    await openWith([need("session:new")], [], true);
    needs = [need("session:new")];
    const release = hold("GET /api/now");
    await click(needRow("Title session:new?"));
    const elsewhere = screen.getByRole("link", { name: /^Board/ });
    elsewhere.focus();
    await release();
    expect([openItem(), document.activeElement]).toEqual(["session:new", elsewhere]);
  });

  it("gives the focus back to the button on Close and on Escape", async () => {
    await show();
    await press();
    await click(inDialog().getByRole("button", { name: "Close" }));
    expect([dialog(), document.activeElement]).toEqual([null, checkNow()]);
    await press();
    await act(async () => void fireEvent.keyDown(dialog() as HTMLElement, { key: "Escape" }));
    expect([dialog(), document.activeElement]).toEqual([null, checkNow()]);
  });
});

describe("what slows work down and the tracks", () => {
  const openWith = async (extra: Partial<SummaryView>, where: Parameters<typeof show>[0] = {}) => {
    summary = summaryWith(extra);
    await show(where);
    await press();
  };

  it("says one sentence for each empty part", async () => {
    await openWith({});
    for (const sentence of ["Nothing needs you.", "Nothing is known to slow work down.", "No tracks yet."]) expect(inDialog().getByText(sentence)).toBeTruthy();
    cleanup();
    await openWith({ slowUnread: true });
    expect([has("What slows work down could not be read."), has("Nothing is known")]).toEqual([true, false]);
  });

  it("links each signal to its pull request and ticket, and counts the others", async () => {
    await openWith({ slow: [{ text: "CI is slow.", pr: pull(9), ticket: ref(5), since: NOW }, { text: "No room on the disk.", since: NOW }, { text: "It waits.", ticket: ref(6), since: NOW }], slowMore: 2 });
    expect(entries("What slows work down")).toEqual(["CI is slow. PR r#9, ticket r#5", "No room on the disk.", "It waits. ticket r#6", "and 2 more"]);
    expect(inDialog().getByRole("link", { name: "Pull request o/r#9 (opens in a new tab)" }).getAttribute("href")).toBe("https://github.com/o/r/pull/9");
    expect(inDialog().getByRole("link", { name: "Ticket o/r#5" }).getAttribute("href")).toBe("/board?ticket=o%2Fr%235");
  });

  it("shows 5 tickets of a group, each with its pull request, and how many more there are", async () => {
    await openWith({ tracks: [track({ groups: [group([{ ...ref(11), pr: pull(21) }, ...[12, 13, 14, 15, 16, 17, 18].map(ref)])] })] });
    expect(dialog()?.querySelector("[data-group]")?.textContent).toBe("8 being built: r#11 (PR r#21), r#12, r#13, r#14, r#15 and 3 more");
  });

  it("says what a ticket waits for, at most 3, and how many Klyro cannot read", async () => {
    const waits = (open: number[], unread: number, n: number) => ({ ...ref(n), waitsFor: { open: open.map(ref), unread } });
    await openWith({ tracks: [track({ groups: [group([waits([1, 2, 3, 4], 2, 31), waits([], 1, 32), waits([5, 6], 0, 33)], { id: "waits", text: "3 wait for other tickets" })] })] });
    expect(dialog()?.querySelector("[data-group]")?.textContent).toBe(
      "3 wait for other tickets: r#31 for r#1 and r#2 and r#3 and 1 more and 2 that Klyro cannot read, r#32 for 1 that Klyro cannot read, r#33 for r#5 and r#6",
    );
    expect(inDialog().getByRole("link", { name: "Ticket o/r#3" })).toBeTruthy();
  });

  it("says how each track stands", async () => {
    const some = [group([ref(5)])];
    const old = { fresh: false, fetchedAt: minutesAgo(7) };
    const tracks = [
      track({ ref: "o/r#1", ...old, error: "GitHub is down", groups: some }),
      track({ ref: "o/r#2", fresh: false, error: "no copy" }),
      track({ ref: "o/r#3", ...old, groups: some }),
      track({ ref: "o/r#4", fresh: false, groups: some }),
      track({ ref: "o/r#5", paused: true }),
      track({ ref: "o/r#6" }),
    ];
    await openWith({ tracks, sessionsError: "tmux is gone" });
    expect(entries("Tracks")).toEqual([
      "sturdyCould not be read: GitHub is down1 being built: r#5",
      "sturdyCould not be read: no copy",
      "sturdy as of 7 minutes ago1 being built: r#5",
      "sturdy1 being built: r#5",
      "sturdy Paused, Nothing open",
      "sturdy Nothing open",
    ]);
    const named = part("Tracks").querySelector("a");
    expect([named?.title, named?.getAttribute("href"), named?.target]).toEqual(["o/r#1", "https://github.com/o/r/issues/1", "_blank"]);
    const sessions = inDialog().getByText("What the workers do could not be read: tmux is gone");
    expect(sessions.compareDocumentPosition(part("Tracks")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("works over Tailscale with remote.full off, with no link to the Board and none to an unsafe address", async () => {
    remote = { remote: true, full: false };
    const bad = { ref: "o/r#8", url: "javascript:alert(1)" };
    const tracks = [track({ url: bad.url, groups: [group([{ ...ref(5), pr: { ...pull(9), url: bad.url } }, bad])] })];
    await openWith({ slow: [{ text: "Slow.", ticket: ref(6), pr: pull(7), since: NOW }], tracks }, { narrow: true, tailscale: true });
    expect(links()).toEqual([
      ["r#7", "https://github.com/o/r/pull/7", "_blank"],
      ["r#6", "https://github.com/o/r/issues/6", "_blank"],
      ["r#5", "https://github.com/o/r/issues/5", "_blank"],
    ]);
    expect(entries("Tracks")).toEqual(["sturdy2 being built: r#5 (PR r#9), r#8"]);
  });
});
