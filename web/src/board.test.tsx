// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NeedItem, NowView, RelatedLink, TicketCard, TicketStatusName, TrackBoard } from "../../src/web/shared";
import { ActionHost } from "./action-dialog";
import { App } from "./App";
import { changed } from "./live";
import { at, type Call, stubFetch } from "./test-fetch";
import { Now } from "./views/Now";

configure({ asyncUtilTimeout: 3_000 });

const AT = "2026-12-10T12:00:00Z";
const XSS = "<img src=x>";
const since = (minutes: number) => new Date(Date.parse(AT) - minutes * 60_000).toISOString();

const card = (n: number, extra: Partial<TicketCard> = {}): TicketCard => ({
  ref: `o/r#${n}`,
  title: `T${n}`,
  url: `https://github.com/o/r/issues/${n}`,
  askBeforeMerge: false,
  blocked: false,
  urgent: false,
  ...extra,
});
const track = (n: number, columns: Partial<TrackBoard["columns"]>, extra: Partial<TrackBoard> = {}): TrackBoard => ({
  ref: `o/r#${n}`,
  title: `Track ${n}`,
  url: `https://github.com/o/r/issues/${n}`,
  paused: false,
  requireSignature: false,
  fresh: true,
  columns: { new: [], ready: [], working: [], review: [], held: [], done: [], ...columns },
  ...extra,
});
const view = (tracks: readonly TrackBoard[], needsYou: readonly NeedItem[] = []): NowView => ({ at: AT, needsYou, tracks, sessions: [], health: [] });
const need = (extra: Partial<NeedItem> = {}): NeedItem => ({ id: "held:o/r#2", kind: "held", text: "text", title: "Merge T2?", ticket: "o/r#2", ...extra });
const session = (extra: Partial<RelatedLink> = {}): RelatedLink => ({ kind: "worker-session", label: "w-2", href: "/sessions?session=w-2", ...extra });

let calls: Call[];
let routes: Record<string, unknown>;
/** The tab's history: happy-dom's own back() reloads the page. */
let entries: Array<{ address: string; state: unknown }>;
let current: number;
const here = () => location.pathname + location.search;

beforeEach(() => {
  calls = [];
  routes = { "GET /api/tracks/names": { names: [{ ref: "o/r#1", name: "Portal", set: true }] } };
  stubFetch(
    () => routes,
    () => calls,
  );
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.querySelectorAll("style").forEach((s) => s.remove());
});

/** What components.css does to Back on a wide window, or to Close on a phone; Vitest loads no stylesheet. */
function hide(selector: ".k-list-detail-back" | ".k-side-panel-close"): void {
  const style = document.createElement("style");
  style.textContent = `${selector} { display: none; }`;
  document.head.append(style);
}

async function show(now: NowView, address = "/board"): Promise<void> {
  routes["GET /api/now"] = now;
  at(address);
  render(<App />);
  await screen.findByRole("region", { name: "Board" });
}

/** Lets the page read another answer, as after an action. */
async function answer(now: NowView): Promise<void> {
  routes["GET /api/now"] = now;
  const reads = () => calls.filter((c) => c.path === "/api/now").length;
  const before = reads();
  changed();
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  await act(async () => {});
}

const cards = (n: number) => [...document.querySelectorAll<HTMLElement>(".now-ticket")].filter((b) => b.title === `o/r#${n}`);
const cardOf = (n: number, which = 0): HTMLElement => {
  const found = cards(n)[which];
  if (found === undefined) throw new Error(`no card for ${n}`);
  return found;
};
const state = (n: number) => cardOf(n).querySelector(".now-ticket-state")?.textContent;
/** A click as Chrome does it, which focuses the button first. */
const press = (element: HTMLElement) =>
  act(async () => {
    element.focus();
    fireEvent.click(element);
  });
const panel = () => screen.queryByRole("complementary");
const inPanel = () => within(screen.getByRole("complementary"));
const standing = () => document.querySelector(".now-standing")?.textContent;
/** The texts of the panel's buttons, the primary one marked with a star. */
const actions = () => [...document.querySelectorAll(".now-actions .k-button")].map((b) => `${b.classList.contains("k-button-primary") ? "*" : b.classList.contains("k-button-text") ? "_" : ""}${b.textContent}`);
const pressed = () => [...document.querySelectorAll<HTMLElement>('.now-ticket[aria-pressed="true"]')];
const focused = () => document.activeElement;

describe("a card's state", () => {
  const states: ReadonlyArray<readonly [string, TicketStatusName, Partial<TicketCard>, string]> = [
    ["a new one", "new", {}, "Needs a brief"],
    ["a ready one", "ready", {}, "Ready"],
    ["one with blockers", "ready", { blocked: true, blockers: { open: ["o/r#8"], unread: 0 } }, "Waits for other tickets"],
    ["one that is blocked without blockers", "ready", { blocked: true }, "Cannot start yet"],
    ["a working one", "working", { activity: { state: "working", since: since(5) } }, "Building"],
    ["a stuck worker", "working", { activity: { state: "stalled", since: since(41) } }, "Stalled 41 min"],
    ["a missing worker", "working", { activity: { state: "no-worker" } }, "No worker running"],
    ["an idle worker", "working", { activity: { state: "idle", since: since(3) } }, "Turn ended 3 min ago"],
    ["one in review", "review", {}, "In review"],
    ["a stalled worker in review", "review", { activity: { state: "stalled", since: since(41) } }, "Stalled 41 min"],
    ["an idle worker in review", "review", { activity: { state: "idle", since: since(41) } }, "In review"],
    ["a held one", "held", {}, "On hold"],
    ["a held one with a reason", "held", { heldReason: "waits for a merge approval" }, "Waits for a merge approval"],
    ["a done one", "done", {}, "Done"],
    ["one with a problem", "working", { problem: "two status labels", activity: { state: "stalled", since: since(41) } }, "two status labels"],
    ["a prioritized one", "new", { urgent: true }, "Prioritized, Needs a brief"],
  ];

  it("says each in words, and holds nothing else and no link", async () => {
    await show(view(states.map(([, status, extra], i) => track(100 + i, { [status]: [card(i + 10, extra)] }))));
    // The cards behind a count.
    for (const count of screen.getAllByRole("button", { expanded: false }).filter((b) => b.classList.contains("now-count"))) fireEvent.click(count);
    for (const [i, [name, , , text]] of states.entries()) {
      const button = cardOf(i + 10);
      expect(button.textContent, name).toBe(`T${i + 10} ${text}`);
      expect(button.getAttribute("aria-pressed")).toBe("false");
      expect(button.querySelector("a, button, .k-badge")).toBeNull();
      expect(button.closest(".now-stage")?.querySelectorAll("a")).toHaveLength(0);
    }
  });

  it("marks only a card that an entry names, in any case of its ref", async () => {
    await show(view([track(1, { held: [card(2, { urgent: true }), card(3), card(4)] })], [need({ ticket: "O/R#2" }), need({ id: "x", ticket: "o/r#3" }), need({ id: "y", ticket: undefined as never })]));
    fireEvent.click(screen.getByRole("button", { name: "1 on hold" }));
    expect(state(2)).toBe("Needs you: Prioritized, On hold");
    expect(state(3)).toBe("Needs you: On hold");
    expect(state(4)).toBe("On hold");
    expect([2, 3, 4].map((n) => cardOf(n).classList.contains("now-ticket-needs"))).toEqual([true, true, false]);
  });

  it("shows markup in every text of a ticket as text", async () => {
    const names = [card(2, { title: XSS, problem: XSS, related: [session({ label: XSS })] }), card(3, { heldReason: XSS })];
    await show(view([track(1, { held: names })], [need({ title: XSS })]));
    fireEvent.click(screen.getByRole("button", { name: "1 on hold" }));
    expect(cardOf(2).textContent).toBe(`${XSS} Needs you: ${XSS}`);
    expect(state(3)).toBe(XSS);
    await press(cardOf(2));
    expect(inPanel().getByRole("heading", { name: XSS })).toBeTruthy();
    expect(standing()).toBe(`${XSS}. ${XSS}`);
    expect(inPanel().getByRole("link", { name: `Session ${XSS}` })).toBeTruthy();
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("the open ticket", () => {
  it("opens on a click with its ref in the address, and closes with the browser's Back", async () => {
    await show(view([track(1, { ready: [card(2), card(3)] })]));
    expect(panel()).toBeNull();
    await press(cardOf(2));
    expect(here()).toBe("/board?ticket=o%2Fr%232");
    expect(inPanel().getByRole("heading", { level: 2, name: "T2" })).toBeTruthy();
    await waitFor(() => expect(document.querySelector(".now-panel-about")?.textContent).toBe("#2, Portal"));
    expect(pressed()).toEqual([cardOf(2)]);
    await press(cardOf(3));
    expect(inPanel().getByRole("heading", { name: "T3" })).toBeTruthy();
    await act(async () => history.back());
    expect(panel()).toBeNull();
    expect(here()).toBe("/board");
  });

  it("is a native button, which Enter presses", async () => {
    await show(view([track(1, { ready: [card(2)] })]));
    // The browser turns Enter on a focused button into a click with no pointer; happy-dom does not.
    expect(cardOf(2).tagName).toBe("BUTTON");
    expect(cardOf(2).getAttribute("type")).toBe("button");
    await act(async () => {
      cardOf(2).focus();
      if (fireEvent.keyDown(cardOf(2), { key: "Enter" })) fireEvent.click(cardOf(2), { detail: 0 });
    });
    expect(here()).toBe("/board?ticket=o%2Fr%232");
    expect(panel()).not.toBeNull();
  });

  it("opens from the address in another case, also one that its stage does not show", async () => {
    const done = [1, 2, 3, 4, 5, 6, 7].map((n) => card(n + 10));
    await show(view([track(1, { done })]), "/board?ticket=O%2FR%2311");
    expect(cards(11)).toEqual([]);
    expect(inPanel().getByRole("heading", { name: "T11" })).toBeTruthy();
    expect(pressed()).toEqual([]);
  });

  it("says that it knows no such ticket, only once the board has answered, and opens nothing", async () => {
    const line = "That ticket is on no track here.";
    let release: (v: NowView) => void = () => {};
    routes["GET /api/now"] = () => new Promise((resolve) => (release = resolve));
    at("/board?ticket=%3Cimg%20src%3Dx%3E");
    render(<App />);
    await waitFor(() => expect(calls.some((c) => c.path === "/api/now")).toBe(true));
    const region = () => document.querySelector(".now > .now-said") as HTMLElement;
    expect(region().getAttribute("role")).toBe("status");
    expect(region().textContent).toBe("");
    await act(async () => release(view([track(1, { ready: [card(2)] })])));
    await waitFor(() => expect(region().textContent).toBe(line));
    expect(panel()).toBeNull();
    await answer(view([track(1, { ready: [card(2)] }), track(5, {}, { error: "rate limited" })]));
    await waitFor(() => expect(region().textContent).toBe("Klyro could not read every track, so it cannot find that ticket now."));
    expect(calls.filter((c) => c.body !== undefined)).toEqual([]);
  });

  it("opens the card that was clicked when a ref stands on two tracks, with that track's actions", async () => {
    const gone = card(2, { activity: { state: "no-worker" } });
    await show(view([track(1, { working: [gone] }), track(5, { working: [gone] })]));
    await press(cardOf(2, 1));
    expect(pressed()).toEqual([cardOf(2, 1)]);
    expect(document.querySelector(".now-panel-about")?.textContent).toBe("#2, o/r#5");
    fireEvent.click(inPanel().getByRole("button", { name: "Restart worker" }));
    expect(screen.getByText("klyro session start worker o/r#2 --track o/r#5")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await press(cardOf(2, 0));
    expect(pressed()).toEqual([cardOf(2, 0)]);
  });

  it("opens the clicked track's card also while the browser still goes back from the last one", async () => {
    await show(view([track(1, { ready: [card(2), card(3)] }), track(5, { ready: [card(2)] })]));
    await press(cardOf(3));
    // Not awaited: each click renders before the popstate comes.
    fireEvent.click(inPanel().getByRole("button", { name: "Close" }));
    fireEvent.click(cardOf(2, 1));
    expect(inPanel().getByRole("heading", { name: "T3" })).toBeTruthy();
    await waitFor(() => expect(inPanel().getByRole("heading", { name: "T2" })).toBeTruthy());
    expect(pressed()).toEqual([cardOf(2, 1)]);
  });

  it("forgets the clicked track once the ticket has closed", async () => {
    await show(view([track(1, { ready: [card(2)] }), track(5, { ready: [card(2)] })]));
    await press(cardOf(2, 1));
    expect(pressed()).toEqual([cardOf(2, 1)]);
    await press(inPanel().getByRole("button", { name: "Close" }));
    await waitFor(() => expect(panel()).toBeNull());
    // The browser's Forward: the address names the ticket again, with no click.
    await act(async () => {
      history.replaceState(null, "", "/board?ticket=o%2Fr%232");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(pressed()).toEqual([cardOf(2, 0)]);
  });

  it("takes the first track for a ref that the address names", async () => {
    await show(view([track(1, { ready: [card(2)] }), track(5, { ready: [card(2)] })]), "/board?ticket=o%2Fr%232");
    expect(pressed()).toEqual([cardOf(2, 0)]);
  });

  it("stays open as the ticket moves from ready to working", async () => {
    await show(view([track(1, { ready: [card(2)] })]));
    await press(cardOf(2));
    expect(actions()).toEqual(["*Start worker", "Put on hold", "_Prioritize"]);
    await answer(view([track(1, { working: [card(2, { activity: { state: "working" }, related: [session()] })] })]));
    await waitFor(() => expect(standing()).toBe("Building."));
    expect(actions()).toEqual(["*Open terminal", "Send a message", "_Prioritize"]);
  });

  it("follows the ticket to another track", async () => {
    await show(view([track(1, { ready: [card(2)] }), track(5, {})]));
    await press(cardOf(2));
    await answer(view([track(1, {}), track(5, { ready: [card(2)] })]));
    await waitFor(() => expect(document.querySelector(".now-panel-about")?.textContent).toBe("#2, o/r#5"));
    expect(pressed()).toEqual([cardOf(2)]);
  });

  it("stays as it was last seen, with its links and no button, once the ticket is gone, and is live again when it comes back", async () => {
    const links = [session(), { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" }] as const;
    const before = view([track(1, { ready: [card(2, { related: links })] }), track(5, {})], [need()]);
    await show(before);
    await press(cardOf(2));
    const region = inPanel().getByRole("status");
    expect(region.textContent).toBe("");
    const said = standing();
    await answer(view([track(1, {}), track(5, {})]));
    await waitFor(() => expect(region.textContent).toBe("This ticket is no longer on the board."));
    expect(standing()).toBe(said);
    expect(inPanel().getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
    expect(inPanel().getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["https://github.com/o/r/issues/2", "/sessions?session=w-2"]);
    expect(document.querySelector(".now > .now-said")?.textContent).toBe("");
    await answer(before);
    await waitFor(() => expect(actions()).toContain("Start worker"));
    expect(region.textContent).toBe("");
    // Another track has it too, but its own cannot be read: that does not say that it moved.
    await answer(view([track(1, {}, { error: "rate limited" }), track(5, { ready: [card(2)] })]));
    await waitFor(() => expect(region.textContent).toBe("Klyro cannot read its track now. This is how it was last seen."));
    expect(inPanel().getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
    expect(pressed()).toEqual([]);
  });
});

describe("where the open ticket stands", () => {
  const blockers = { open: ["o/r#8"], unread: 1 };
  const cases: ReadonlyArray<readonly [string, TicketStatusName, Partial<TicketCard>, string, Partial<TrackBoard>?, NeedItem?]> = [
    ["new", "new", {}, "Needs a brief. Its manager writes the brief."],
    ["new, blocked", "new", { blockers }, "Needs a brief. It cannot start before o/r#8 close. It also has 1 blocker Klyro cannot read."],
    ["ready", "ready", { urgent: true }, "Prioritized. Ready. Klyro starts it when a worker is free and its brief is reviewed."],
    ["ready, only unread blockers", "ready", { blocked: true, blockers: { open: [], unread: 2 } }, "Waits for other tickets. It cannot start: it has 2 blockers Klyro cannot read."],
    ["ready, blocked without blockers", "ready", { blocked: true }, "Cannot start yet."],
    ["ready, paused", "ready", { blockers }, "Waits for other tickets. Its track is paused.", { paused: true }],
    ["working, paused", "working", {}, "Building. Its track is paused.", { paused: true }],
    ["working", "working", {}, "Building."],
    ["working, asked", "working", { activity: { state: "waiting-manager", since: since(5), detail: "Which cache?" } }, "Waiting on manager 5 min: Which cache?"],
    ["review", "review", {}, "In review. Its checks and its review come first."],
    ["review, paused, asks", "review", { askBeforeMerge: true }, "In review. Its checks and its review come first. Klyro merges it only with your go-ahead.", { paused: true }],
    ["held", "held", {}, "On hold. The board cannot say why."],
    ["held, reason, asks", "held", { heldReason: "waits for a file", askBeforeMerge: true }, "Waits for a file. Klyro merges it only with your go-ahead."],
    ["done, asks", "done", { askBeforeMerge: true }, "Done."],
    ["problem", "ready", { problem: "two status labels" }, "Two status labels."],
    ["entry", "held", { askBeforeMerge: true, problem: "p" }, "P. Merge T2?", {}, need()],
  ];

  for (const [name, status, extra, text, board, entry] of cases) {
    it(`says it of one that is ${name}`, async () => {
      await show(view([track(1, { [status]: [card(2, extra)] }, board)], entry === undefined ? [] : [entry]), "/board?ticket=o%2Fr%232");
      expect(standing()).toBe(text);
    });
  }
});

describe("the open ticket's buttons", () => {
  const noWorker = { activity: { state: "no-worker" } };
  const live = { related: [session()] };
  const cases: ReadonlyArray<readonly [TicketStatusName, Partial<TicketCard>, readonly string[], readonly string[]]> = [
    ["new", {}, ["_Prioritize"], ["_Prioritize"]],
    ["ready", {}, ["*Start worker", "Put on hold", "_Prioritize"], ["*Start worker", "Put on hold", "_Prioritize"]],
    ["working", { ...live, urgent: true }, ["*Open terminal", "Send a message", "_Remove priority"], ["*Open terminal", "Send a message", "_Remove priority"]],
    ["working", noWorker, ["*Restart worker", "_Prioritize"], ["*Restart worker", "_Prioritize"]],
    ["review", live, ["*Approve merge", "Open terminal", "Send a message", "_Prioritize"], ["*Open terminal", "Send a message", "_Prioritize"]],
    ["held", {}, ["*Approve merge", "_Prioritize"], ["_Prioritize"]],
    ["done", { closed: true }, [], []],
    ["done", {}, ["_Prioritize"], ["_Prioritize"]],
  ];
  const LINE = "If Klyro asks you about its merge, you answer in the Inbox, with your passkey.";
  const line = () => [...(panel()?.querySelectorAll("p.muted") ?? [])].some((p) => p.textContent === LINE);

  it.each(cases)("are those of a %s ticket, on a track without and with signatures", async (status, extra, plain, signed) => {
    for (const [requireSignature, wanted] of [[false, plain], [true, signed]] as const) {
      await show(view([track(1, { [status]: [card(2, extra)] }, { requireSignature })]), "/board?ticket=o%2Fr%232");
      expect(actions()).toEqual(wanted);
      expect(line()).toBe(requireSignature && (status === "review" || status === "held"));
      expect(inPanel().getByRole("button", { name: "Change" })).toBeTruthy();
      cleanup();
    }
  });

  it.each([
    ["ready", {}, "Start worker", "Claim and start", "klyro runner --ticket o/r#2", "/api/tickets/claim", { issue: "o/r#2" }],
    ["ready", {}, "Put on hold", "Put on hold", "klyro ticket status o/r#2 held", "/api/tickets/status", { issue: "o/r#2", status: "held" }],
    ["working", noWorker, "Restart worker", "Start worker", "klyro session start worker o/r#2 --track o/r#1", "/api/sessions/start", { role: "worker", issue: "o/r#2", track: "o/r#1" }],
    ["review", {}, "Approve merge", "Approve merge", "klyro ticket approve-merge o/r#2", "/api/tickets/approve-merge", { issue: "o/r#2" }],
    ["new", {}, "Prioritize", "Prioritize", "klyro ticket priority o/r#2 on", "/api/tickets/priority", { issue: "o/r#2", on: true }],
    ["new", {}, "Change", "Set status", "klyro ticket status o/r#2 new", "/api/tickets/status", { issue: "o/r#2", status: "new" }],
  ] as const)("on a %s ticket (%j), %s opens its dialog and sends its request", async (status, extra, label, run, command, path, body) => {
    routes[`POST ${path}`] = { command, text: "Done." };
    await show(view([track(1, { [status]: [card(2, extra)] })]), "/board?ticket=o%2Fr%232");
    await press(inPanel().getByRole("button", { name: label }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(command)).toBeTruthy();
    if (label === "Put on hold") expect(dialog.getByRole("heading", { name: "Put o/r#2 on hold?" })).toBeTruthy();
    await press(dialog.getByRole("button", { name: run }));
    expect(calls.filter((c) => c.body !== undefined).map(({ path: p, body: b }) => ({ path: p, body: b }))).toEqual([{ path, body }]);
  });

  it("sends a message to the session its entry names, and opens its terminal with a page load", async () => {
    routes["POST /api/sessions/send"] = { command: "klyro session send w-2", text: "Sent." };
    await show(view([track(1, { working: [card(2, live)] })]), "/board?ticket=o%2Fr%232");
    expect(inPanel().getByRole("link", { name: "Open terminal" }).getAttribute("href")).toBe("/sessions?session=w-2");
    await press(inPanel().getByRole("button", { name: "Send a message" }));
    const dialog = within(screen.getByRole("dialog", { name: "Send a message to w-2" }));
    fireEvent.change(dialog.getByLabelText("Message"), { target: { value: "Go on" } });
    await press(dialog.getByRole("button", { name: "Send" }));
    expect(calls.find((c) => c.path === "/api/sessions/send")?.body).toEqual({ session: "w-2", text: "Go on" });
  });

  it.each([
    ["is missing", { kind: "worker-session", label: "Worker session", missing: "no worker running" }, "Session (no worker running)"],
    ["leads elsewhere", session({ href: "/settings" }), "Session (link is not safe)"],
    ["leaves the page", session({ href: "https://evil.example/sessions?session=w-2" }), "Session (link is not safe)"],
  ] as const)("offers no session whose link %s", async (_name, link, text) => {
    await show(view([track(1, { working: [card(2, { related: [link] })] })]), "/board?ticket=o%2Fr%232");
    expect(actions()).toEqual(["_Prioritize"]);
    expect(inPanel().queryAllByRole("link")).toEqual([]);
    expect(inPanel().getByText(text).className).toContain("muted");
  });

  it("leaves only the ways to the Inbox and the terminal where the page cannot act", async () => {
    const open = async (needsYou: readonly NeedItem[]) => {
      routes["GET /api/now"] = view([track(1, { review: [card(2, live)] }, { requireSignature: true })], needsYou);
      at("/board?ticket=o%2Fr%232");
      render(
        <ActionHost remote>
          <Now />
        </ActionHost>,
      );
      await screen.findByRole("complementary");
    };
    await open([need()]);
    expect(actions()).toEqual(["*Answer in the Inbox", "Open terminal"]);
    expect(inPanel().getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
    cleanup();
    await open([]);
    expect(actions()).toEqual(["*Open terminal"]);
    expect(line()).toBe(true);
  });
});

describe("the link to the Inbox", () => {
  const decision = need({ id: "merge-2", kind: "decision", title: "Merge it?", since: since(1) });
  it.each([
    ["the decision before an older entry", [need({ since: since(60) }), decision], "Answer in the Inbox", "/inbox?id=merge-2", "Merge it?"],
    ["the oldest of the others", [need({ id: "session:b", kind: "session", title: "B", since: since(5) }), need({ id: "session:a", kind: "session", title: "A", since: since(9) })], "Open in the Inbox", "/inbox?id=session%3Aa", "A"],
    ["the decision that asks the same", [need({ decision: "merge-9" })], "Answer in the Inbox", "/inbox?id=merge-9", "Merge T2?"],
    ["the entry itself", [need()], "Answer in the Inbox", "/inbox?id=held%3Ao%2Fr%232", "Merge T2?"],
  ] as const)("goes to %s", async (_name, needsYou, label, href, title) => {
    routes["GET /api/decisions"] = { decisions: [], passkey: true };
    await show(view([track(1, { held: [card(2)] }, { requireSignature: true })], needsYou), "/board?ticket=o%2Fr%232");
    expect(standing()).toBe(`On hold. ${title}`);
    expect(actions()[0]).toBe(`*${label}`);
    const link = inPanel().getByRole("link", { name: label });
    expect(link.getAttribute("href")).toBe(href);
    // With a modifier key the click is the browser's.
    const stop = (e: Event) => e.preventDefault();
    addEventListener("click", stop);
    fireEvent.click(link, { metaKey: true });
    removeEventListener("click", stop);
    expect(location.pathname).toBe("/board");
    await press(link);
    expect(here()).toBe(href);
    expect(calls.filter((c) => c.body !== undefined)).toEqual([]);
  });
});

describe("the open ticket's rows", () => {
  it("name its status and each link, and say why one does not open", async () => {
    const related: RelatedLink[] = [
      { kind: "track", label: "o/r#1", href: "https://github.com/o/r/issues/1" },
      { kind: "ticket", label: "o/r#2", href: "https://github.com/o/r/issues/2" },
      session(),
      { kind: "change", label: "PR", missing: "no PR yet" },
      { kind: "ci-run", label: "CI run", href: "javascript:alert(1)" },
    ];
    await show(view([track(1, { held: [card(2, { related })] })]), "/board?ticket=o%2Fr%232");
    expect(document.querySelector(".now-status")?.textContent).toBe("Status On holdChange");
    await waitFor(() => expect([...document.querySelectorAll(".k-link-row")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Ticket and brief o/r#2 (opens in a new tab)", "https://github.com/o/r/issues/2"],
      ["Session w-2", "/sessions?session=w-2"],
      ["Track Portal (opens in a new tab)", "https://github.com/o/r/issues/1"],
    ]));
    expect([...document.querySelectorAll(".now-missing")].map((p) => p.textContent)).toEqual(["Pull request (no PR yet)", "CI run (link is not safe)"]);
  });
});

describe("the focus", () => {
  const close = () => inPanel().getByRole("button", { name: "Close" });
  const escape = () => act(async () => void fireEvent.keyDown(focused() ?? document.body, { key: "Escape" }));

  it.each(["Close", "Escape"])("goes back to the card after %s", async (way) => {
    hide(".k-list-detail-back");
    await show(view([track(1, { ready: [card(2)] })]));
    await press(cardOf(2));
    if (way === "Close") await press(close());
    else await escape();
    await waitFor(() => expect(panel()).toBeNull());
    expect(focused()).toBe(cardOf(2));
  });

  it.each(["Close", "Escape"])("goes to the page's heading after %s when no stage shows the card", async (way) => {
    hide(".k-list-detail-back");
    await show(view([track(1, { done: [11, 12, 13, 14, 15, 16].map((n) => card(n)) })]), "/board?ticket=o%2Fr%2311");
    close().focus();
    if (way === "Close") await press(close());
    else await escape();
    await waitFor(() => expect(panel()).toBeNull());
    expect(focused()).toBe(screen.getByRole("heading", { level: 1, name: "Board" }));
  });

  it("stays where it is when ListDetail leaves it there", async () => {
    await show(view([track(1, { done: [11, 12, 13, 14, 15, 16].map((n) => card(n)) })]), "/board?ticket=o%2Fr%2311");
    const outside = screen.getByRole("button", { name: "Run runner" });
    outside.focus();
    await act(async () => {
      history.replaceState(null, "", "/board");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(panel()).toBeNull();
    expect(focused()).toBe(outside);
  });

  it.each([
    [".k-list-detail-back", "Close"],
    [".k-side-panel-close", "Back"],
  ] as const)("moves on, with %s hidden, to %s once the dialog closes whose button is gone", async (hidden, target) => {
    hide(hidden);
    routes["POST /api/tickets/claim"] = { command: "c", text: "Claimed." };
    await show(view([track(1, { ready: [card(2)] })]));
    await press(cardOf(2));
    await press(inPanel().getByRole("button", { name: "Start worker" }));
    const dialog = () => within(screen.getByRole("dialog"));
    routes["GET /api/now"] = view([track(1, { working: [card(2)] })]);
    await press(dialog().getByRole("button", { name: "Claim and start" }));
    await waitFor(() => expect(standing()).toBe("Building."));
    expect(panel()?.contains(focused())).toBe(false);
    await press(dialog().getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(focused()?.textContent).toBe(target);
  });

  it("goes to Close when a button that has it goes away, also as the ticket changes its track", async () => {
    hide(".k-list-detail-back");
    await show(view([track(1, { ready: [card(2)] }), track(5, {})]));
    await press(cardOf(2));
    inPanel().getByRole("button", { name: "Put on hold" }).focus();
    await answer(view([track(1, {}), track(5, { ready: [card(2)] })]));
    await waitFor(() => expect(document.querySelector(".now-panel-about")?.textContent).toBe("#2, o/r#5"));
    expect(focused()).toBe(close());
    await answer(view([track(1, {}), track(5, {})]));
    await waitFor(() => expect(actions()).toEqual([]));
    expect(focused()).toBe(close());
  });

  it("goes with the open card to its new stage, and to Close when that does not show it", async () => {
    hide(".k-list-detail-back");
    await show(view([track(1, { ready: [card(2)] })]));
    await press(cardOf(2));
    expect(focused()).toBe(cardOf(2));
    const old = cardOf(2);
    await answer(view([track(1, { working: [card(2)] })]));
    await waitFor(() => expect(old.isConnected).toBe(false));
    expect(focused()).toBe(cardOf(2));
    // A done ticket stands behind the count.
    await answer(view([track(1, { done: [2, 12, 13, 14, 15, 16].map((n) => card(n)) })]));
    await waitFor(() => expect(cards(2)).toEqual([]));
    expect(focused()).toBe(close());
  });
});
