// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NeedItem, NowView, RelatedLink, SessionRow, TicketCard, TicketStatusName, TrackBoard } from "../../src/web/shared";
import { ActionHost } from "./action-dialog";
import { App } from "./App";
import { timeOf } from "./by-day";
import { dayOf } from "./day";
import { changed } from "./live";
import { at, type Call, stubFetch } from "./test-fetch";
import { stubWidth } from "./test-media";
import { choose, chosen, optionsOf } from "./test-select";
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
  // The region can be there before React has run the effects of what is in it, such as the panel's Escape listener.
  await act(async () => {});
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
    ["a held one with blockers", "held", { blockers: { open: ["o/r#8"], unread: 0 } }, "On hold, waits for other tickets"],
    ["a held one with unread blockers only", "held", { blockers: { open: [], unread: 1 } }, "On hold, waits for other tickets"],
    ["a held one with a reason and blockers", "held", { heldReason: "waits for a merge approval", blockers: { open: ["o/r#8"], unread: 0 } }, "Waits for a merge approval"],
    ["a done one", "done", {}, "Done"],
    ["one with a problem", "working", { problem: "two status labels", activity: { state: "stalled", since: since(41) } }, "two status labels"],
    ["a prioritized one", "new", { urgent: true }, "Prioritized, Needs a brief"],
  ];

  it("says each in words, and holds nothing else but its number and no link", async () => {
    await show(view(states.map(([, status, extra], i) => track(100 + i, { [status]: [card(i + 10, extra)] }))));
    // The cards behind a count.
    for (const count of screen.getAllByRole("button", { expanded: false }).filter((b) => b.classList.contains("now-count"))) fireEvent.click(count);
    for (const [i, [name, , , text]] of states.entries()) {
      const button = cardOf(i + 10);
      expect(button.textContent, name).toBe(`T${i + 10} ${text} Issue #${i + 10}`);
      expect(button.getAttribute("aria-pressed")).toBe("false");
      expect(button.querySelector("a, button, .k-badge")).toBeNull();
      expect(button.closest(".now-stage")?.querySelectorAll("a")).toHaveLength(0);
    }
  });

  it("shows a hold's reason and time on the card, on a phone too", async () => {
    const until = "2026-12-20T19:14:00Z";
    for (const phone of [false, true]) {
      stubWidth(phone);
      await show(view([track(1, { held: [card(3, { readyPull: true, hold: { reason: "waits for o/r#978", until } })] })]));
      expect(state(3)).toBe(`On hold: waits for o/r#978, until ${dayOf(until, new Date(AT))}, ${timeOf(until)}`);
      cleanup();
    }
  });

  describe("a worker's own text", () => {
    const question = `Which cache? ${"The brief names two and the code has a third. ".repeat(8)}I recommend disk <img src=x onerror=1>`;
    const cases: ReadonlyArray<readonly [string, number | undefined, string]> = [
      ["waiting-manager", 5, "Waiting on manager 5 min"],
      ["waiting-permission", 5, "Waiting for permission 5 min"],
      ["waiting-input", 5, "Waiting for an answer 5 min"],
      ["stalled", 12, "Stalled 12 min"],
      ["retrying", 1, "Retrying after an API error"],
    ];
    const both = cases.flatMap(([name, minutes, text]) => [false, true].map((phone) => [name, phone, minutes, text] as const));

    it.each(both)("of one that is %s is in the open ticket and not on the card (phone: %s)", async (name, phone, minutes, text) => {
      expect(question.length).toBeGreaterThanOrEqual(300);
      stubWidth(phone);
      await show(view([track(1, { working: [card(2, { activity: { state: name, since: since(minutes ?? 0), detail: question } })] })]));
      expect(state(2)).toBe(text);
      await press(cardOf(2));
      expect(standing()).toBe(`${text}: ${question}.`);
      expect(document.querySelector(".now-standing")?.children).toHaveLength(0);
      expect(document.querySelector("img[onerror]")).toBeNull();
    });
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
    const reason = `<img src=x onerror=alert(1)> [a](https://x.test) **b** https://x.test`;
    const names = [card(2, { title: XSS, problem: XSS, related: [session({ label: XSS })] }), card(3, { heldReason: XSS }), card(4, { hold: { reason } })];
    await show(view([track(1, { held: names })], [need({ title: XSS })]));
    fireEvent.click(screen.getByRole("button", { name: "2 on hold" }));
    expect(cardOf(2).textContent).toBe(`${XSS} Needs you: ${XSS} Issue #2`);
    expect(state(3)).toBe(XSS);
    expect(state(4)).toBe(`On hold: ${reason}`);
    await press(cardOf(4));
    expect(standing()).toBe(`On hold: ${reason}.`);
    expect(document.querySelector(".now-standing")?.children).toHaveLength(0);
    expect(cardOf(4).querySelector("img, a, strong")).toBeNull();
    await press(cardOf(2));
    expect(inPanel().getByRole("heading", { name: XSS })).toBeTruthy();
    expect(standing()).toBe(`${XSS}. ${XSS}`);
    expect(inPanel().getByRole("link", { name: `Session ${XSS}` })).toBeTruthy();
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });
});

describe("a card's numbers", () => {
  const change = (label: string): RelatedLink => ({ kind: "change", label, href: "https://github.com/o/r/pull/978" });
  const numbered = (ref: string, related?: readonly RelatedLink[]): TicketCard => ({ ...card(976), ref, ...(related !== undefined ? { related } : {}) });
  /** The one card of the page. */
  const only = (): HTMLElement => {
    const found = [...document.querySelectorAll<HTMLElement>(".now-ticket")];
    expect(found).toHaveLength(1);
    return found[0]!;
  };
  /** A browser's own style, which happy-dom leaves out: a name gets a space around each element that is not inline. now.css keeps the comma inline too. */
  const inlineSpans = () => {
    const style = document.createElement("style");
    style.textContent = "span { display: inline; }";
    document.head.append(style);
  };
  const line = () => only().querySelector(".now-ticket-numbers")?.textContent;

  const places: ReadonlyArray<readonly [string, TicketStatusName, Partial<TicketCard>, string, string | undefined]> = [
    ["in Building", "working", {}, "Building", undefined],
    ["behind the blocked count", "ready", { blocked: true }, "Cannot start yet", "1 blocked"],
    ["behind the done count", "done", {}, "Done", "1 done"],
  ];
  describe.each([["wide", false], ["on a phone", true]] as const)("%s", (_, phone) => {
    it.each(places)("name the issue and the pull request %s", async (_where, status, extra, words, count) => {
      stubWidth(phone);
      inlineSpans();
      await show(view([track(1, { [status]: [{ ...numbered("o/r#976", [change("o/r#978")]), ...extra }] })]));
      if (count !== undefined) await press(screen.getByRole("button", { name: count }));
      const button = screen.getByRole("button", { name: `T976 ${words} Issue #976, PR #978` });
      expect(button).toBe(only());
      expect(button.title).toBe("o/r#976");
      expect(within(button).getByText("Issue #976")).toBeTruthy();
      expect(within(button).getByText("PR #978")).toBeTruthy();
      expect(within(button).getByText(",").className).toBe("sr-only");
      const icons = [...button.querySelectorAll("svg")];
      expect(icons.map((i) => i.getAttribute("aria-hidden"))).toEqual(["true", "true"]);
      expect(icons[0]!.innerHTML).not.toBe(icons[1]!.innerHTML);
    });
  });

  it("name only the issue, without a comma, where Klyro knows no pull request", async () => {
    await show(view([track(1, { working: [numbered("o/r#976", [{ kind: "change", label: "PR", missing: "no PR yet" }])] })]));
    expect(screen.getByRole("button", { name: "T976 Building Issue #976" })).toBe(only());
    expect(only().textContent).not.toMatch(/PR|,/);
    expect(only().querySelectorAll("svg")).toHaveLength(1);
  });

  it.each([
    ["o/site#12", "o/site#13", "Issue site#12, PR #13"],
    ["o/site#12", "O/Site#13", "Issue site#12, PR #13"],
    ["o/site#12", "o/other#13", "Issue site#12, PR other#13"],
    ["O/R#976", undefined, "Issue #976"],
    ["linear:acme:o/r:APP-123", "o/r#978", "Issue APP-123, PR #978"],
    ["linear:acme:o/r:APP-123", "o/other#13", "Issue APP-123, PR other#13"],
    ["linear:acme:o/other:APP-123", undefined, "Issue APP-123"],
  ])("of %s with %s are %s", async (ref, pull, text) => {
    await show(view([track(1, { working: [numbered(ref, pull === undefined ? undefined : [change(pull)])] })]));
    expect(line()).toBe(text);
  });

  it.each([XSS, "", "PR", "o/r", "o/r#0", " o/r#978", "https://github.com/o/r/issues/978"])("leave out a pull request whose label is %j", async (label) => {
    await show(view([track(1, { working: [numbered("o/r#976", [change(label)])] })]));
    expect(only().textContent).toBe("T976 Building Issue #976");
    expect(only().querySelector("img")).toBeNull();
  });

  it("are not there for a ref that does not parse, and the other cards stay as they are", async () => {
    await show(view([track(1, { working: [numbered("nonsense", [change("o/r#978")]), card(3)] })]));
    const [odd, other] = [...document.querySelectorAll<HTMLElement>(".now-ticket")];
    expect(odd!.textContent).toBe("T976 Building");
    expect(odd!.querySelector("svg")).toBeNull();
    expect(other!.textContent).toBe("T3 Building Issue #3");
  });

  it("name the issue's repository on a track whose ref does not parse", async () => {
    await show(view([track(1, { working: [numbered("o/r#976", [change("o/r#978")])] }, { ref: "nonsense" }), track(5, { ready: [card(3)] })]));
    expect([...document.querySelectorAll(".now-ticket")].map((c) => c.textContent)).toEqual(["T976 Building Issue r#976, PR #978", "T3 Ready Issue #3"]);
  });

  it("are a part of the button: a press on them opens the ticket, and they are no links", async () => {
    await show(view([track(1, { working: [numbered("o/r#976", [change("o/r#978")])] })]));
    expect(only().querySelector("a, button")).toBeNull();
    await act(async () => void fireEvent.click(within(only()).getByText("PR #978")));
    expect(here()).toBe("/board?ticket=o%2Fr%23976");
    expect(panel()).not.toBeNull();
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
    ["held, one blocker", "held", { blockers: { open: ["o/r#978"], unread: 0 } }, "On hold, waits for other tickets. It waits for o/r#978 to close."],
    ["held, two blockers", "held", { blockers: { open: ["o/r#978", "o/r#979"], unread: 0 } }, "On hold, waits for other tickets. It waits for o/r#978 and o/r#979 to close."],
    ["held, an unread blocker", "held", { blockers: { open: [], unread: 1 } }, "On hold, waits for other tickets. It has 1 blocker Klyro cannot read."],
    ["held, both kinds", "held", { blockers: { open: ["o/r#7", "o/r#8", "o/r#9"], unread: 2 } }, "On hold, waits for other tickets. It waits for o/r#7, o/r#8 and o/r#9 to close. It also has 2 blockers Klyro cannot read."],
    ["held, a manager's reason", "held", { hold: { reason: "waits for o/r#978" } }, "On hold: waits for o/r#978."],
    ["held, a manager's reason and blockers", "held", { hold: { reason: "waits for a file" }, blockers: { open: ["o/r#978"], unread: 0 } }, "On hold: waits for a file. It waits for o/r#978 to close."],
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
    routes["GET /api/admin/config"] = { passkey: false };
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
    const outside = screen.getByRole("button", { name: JOBS[0] });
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

const stage = (name: string, trackName = "Portal") => screen.getByRole("region", { name: `${name}, ${trackName}` });
const titles = (within_: HTMLElement) => [...within_.querySelectorAll<HTMLElement>(".now-ticket")].map((b) => Number(b.title.split("#")[1]));
const button = (name: string | RegExp, inside: HTMLElement = document.body) => within(inside).getByRole("button", { name });
const maybe = (name: string | RegExp, inside: HTMLElement = document.body) => within(inside).queryByRole("button", { name });
const many = (count: number, extra: Partial<TicketCard> = {}, from = 100) => Array.from({ length: count }, (_, i) => card(from + i, extra));
const boardHeading = () => screen.getByRole("heading", { level: 1, name: "Board" });
const named = async () => void (await screen.findByRole("heading", { level: 2, name: "Portal" }));

describe("showing more of a stage", () => {
  it("shows 5, 25 and 45 cards, then goes back, with the focus on a button of the stage throughout", async () => {
    await show(view([track(1, { review: many(45) })]));
    await named();
    const review = stage("In review");
    expect([titles(review).length, maybe("Show fewer", review)]).toEqual([5, null]);
    const more = button("40 more", review);
    await press(more);
    expect([titles(review).length, more.textContent]).toEqual([25, "20 more"]);
    expect(focused()).toBe(more);
    const fewer = button("Show fewer", review);
    // It stays open as a new answer comes.
    await answer(view([track(1, { review: many(46) })]));
    await waitFor(() => expect(more.textContent).toBe("21 more"));
    await press(more);
    expect(titles(review).length).toBe(45);
    await press(more);
    expect([titles(review).length, more.isConnected]).toEqual([46, false]);
    expect(focused()).toBe(fewer);
    await press(fewer);
    expect(titles(review).length).toBe(5);
    expect(focused()).toBe(button("41 more", review));
    expect(maybe("Show fewer", review)).toBeNull();
    expect(within(review).queryByRole("link")).toBeNull();
  });

  it("shows all that need the owner at once", async () => {
    await show(view([track(1, { review: many(10) })], [101, 103, 105, 107, 108, 109].map((n) => need({ id: `${n}`, ticket: `o/r#${n}` }))));
    await named();
    expect(titles(stage("In review"))).toEqual([101, 103, 105, 107, 108, 109]);
    expect(button("4 more")).toBeTruthy();
  });

  it("opens a count 20 at a time and closes it with a second press", async () => {
    await show(view([track(1, { done: many(45) })]));
    await named();
    const shipped = stage("Shipped");
    const count = button("45 done", shipped);
    expect([count.getAttribute("aria-expanded"), titles(shipped).length]).toEqual(["false", 0]);
    await press(count);
    expect([count.getAttribute("aria-expanded"), titles(shipped).length, titles(shipped)[0]]).toEqual(["true", 20, 144]);
    expect(focused()).toBe(count);
    const more = button("25 more", shipped);
    await press(more);
    expect([titles(shipped).length, more.textContent]).toEqual([40, "5 more"]);
    expect(focused()).toBe(more);
    await press(more);
    expect(titles(shipped).length).toBe(45);
    expect(focused()).toBe(count);
    await press(count);
    expect([count.getAttribute("aria-expanded"), titles(shipped).length]).toEqual(["false", 0]);
    expect(focused()).toBe(count);
    await press(count);
    expect(titles(shipped).length).toBe(20);
  });

  it("opens the blocked before those on hold, and keeps them open after a new answer", async () => {
    const waits = { ready: many(15, { blocked: true }), held: many(10, {}, 200) };
    await show(view([track(1, waits)]));
    await named();
    const next = stage("Up next");
    await press(button("15 blocked, 10 on hold", next));
    expect(titles(next)).toEqual([...many(15), ...many(5, {}, 200)].map((c) => Number(c.ref.split("#")[1])));
    expect(within(next).queryByText("Nothing")).toBeNull();
    await answer(view([track(1, { ...waits, held: many(9, {}, 200) })]));
    await waitFor(() => expect(button("15 blocked, 9 on hold", next).getAttribute("aria-expanded")).toBe("true"));
    await press(button("4 more", next));
    expect(titles(next).length).toBe(24);
  });

  it("shows a done card that needs the owner once, above the count", async () => {
    await show(view([track(1, { done: [card(2), card(3)] })], [need()]));
    await named();
    const shipped = stage("Shipped");
    expect(cardOf(2).compareDocumentPosition(button("2 done", shipped)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await press(button("2 done", shipped));
    expect(titles(shipped)).toEqual([2, 3]);
    await answer(view([track(1, { done: [card(2)] })], [need()]));
    await waitFor(() => expect(within(shipped).getByText("1 done").tagName).toBe("P"));
    expect(maybe("1 done")).toBeNull();
    // The count was a button with the focus, and the stage has no other.
    expect(focused()).toBe(boardHeading());
  });

  it("moves the focus when an answer takes its button away", async () => {
    const waits = { ready: [...many(8), ...many(25, { blocked: true }, 200)] };
    await show(view([track(1, waits)]));
    await named();
    const next = stage("Up next");
    const count = () => button(/blocked$/, next);
    // "N more" under the count goes to the count, and "N more" of the stage goes to the count when it has no "Show fewer".
    await press(count());
    button("5 more", next).focus();
    await answer(view([track(1, { ready: [...many(8), ...many(20, { blocked: true }, 200)] })]));
    await waitFor(() => expect(focused()).toBe(count()));
    button("3 more", next).focus();
    await answer(view([track(1, { ready: [...many(5), ...many(20, { blocked: true }, 200)] })]));
    await waitFor(() => expect(focused()).toBe(count()));
    // The count goes to "N more", and that to the heading once the whole track is gone.
    await answer(view([track(1, { ready: many(8) })]));
    await waitFor(() => expect(focused()).toBe(button("3 more", next)));
    await answer(view([]));
    await waitFor(() => expect(focused()).toBe(boardHeading()));
  });

  it("says Nothing only for a stage with no card and no count", async () => {
    await show(view([track(1, { ready: [card(2, { blocked: true })] })]));
    await named();
    expect(["Up next", "Building", "In review", "Shipped"].map((s) => within(stage(s)).queryByText("Nothing") !== null)).toEqual([false, true, true, true]);
  });

  it("goes back to a card that was shown only after the ticket opened", async () => {
    hide(".k-list-detail-back");
    await show(view([track(1, { ready: many(8) })]), "/board?ticket=o%2Fr%23107");
    await named();
    expect(cards(107)).toEqual([]);
    await press(button("3 more"));
    await press(inPanel().getByRole("button", { name: "Close" }));
    await waitFor(() => expect(panel()).toBeNull());
    expect(focused()).toBe(cardOf(107));
  });
});

describe("the last merge", () => {
  const day = (...items: object[]) => ({ days: [{ date: "d", items: items.map((i) => ({ track: "o/r#1", detail: "merged", ...i })) }], timeZone: "UTC", total: items.length });
  const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
  const line = () => screen.queryByText(/^Last merged/)?.textContent;
  const done = view([track(1, { done: [card(2)] })]);

  it("comes from the newest item that merged, and goes when a later read fails", async () => {
    routes["GET /api/shipped"] = day({ at: hours(1), closed: true }, { at: hours(3) }, { at: hours(9) });
    await show(done);
    await waitFor(() => expect(line()).toBe("Last merged 3 hours ago"));
    delete routes["GET /api/shipped"];
    await answer(done);
    await waitFor(() => expect(line()).toBeUndefined());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["the read fails", undefined],
    ["it has no item of the track", day({ at: hours(1), track: "o/r#5" })],
    ["the track's events could not be read", { ...day({ at: hours(1) }), unread: ["o/r#1"] }],
  ])("does not show when %s", async (_name, shipped) => {
    if (shipped !== undefined) routes["GET /api/shipped"] = shipped;
    await show(done);
    await waitFor(() => expect(calls.some((c) => c.path === "/api/shipped")).toBe(true));
    await act(async () => {});
    expect(line()).toBeUndefined();
    expect(screen.queryByText("Could not load")).toBeNull();
  });
});

describe("a track's options", () => {
  const manager = { name: "m-1", role: "manager", ref: "O/R#1", state: "running", startedAt: AT, attach: "a" };
  const items = () => within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent);
  const lane = () => screen.getByRole("article", { name: "Portal" });

  it.each([
    ["stalled", "manager stalled 41 min"],
    ["waiting-input", "manager waiting for an answer 41 min"],
  ])("stand beside what a manager that is %s does, without its text", async (name, text) => {
    await show({ ...view([track(1, {})]), sessions: [{ ...manager, activity: { state: name, since: since(41), detail: "Which cache?" } }] });
    await named();
    expect(lane().querySelector(".now-manager")?.textContent).toBe(text);
    expect(document.body.textContent).not.toContain("Which cache?");
  });

  it.each([
    ["Start manager", false, {}, "Start manager", "klyro session start manager o/r#1", "/api/sessions/start", { role: "manager", issue: "o/r#1" }],
    ["Stop manager", true, {}, "Stop session", "klyro session stop m-1", "/api/sessions/stop", { session: "m-1", force: false, keepWorktree: false }],
    ["Pause", false, {}, "Pause", "klyro track set o/r#1 paused true", "/api/settings", { kind: "switch", track: "o/r#1", name: "paused", value: "true" }],
    ["Resume", true, { paused: true }, "Resume", "klyro track set o/r#1 paused false", "/api/settings", { kind: "switch", track: "o/r#1", name: "paused", value: "false" }],
    ["Remove track", false, {}, "Remove track", "klyro track remove o/r#1", "/api/tracks/remove", { issue: "o/r#1" }],
  ] as const)("%s opens its dialog, for its own track, and sends its request", async (label, runs, extra, run, command, path, body) => {
    routes[`POST ${path}`] = { command, text: "Done." };
    routes["GET /api/admin/config"] = { passkey: false };
    await show({ ...view([track(5, {}), track(1, {}, extra)]), sessions: runs ? [manager] : [] });
    await named();
    expect(within(lane()).queryByText("Paused") !== null).toBe("paused" in extra);
    expect(within(lane()).getByText(runs ? "manager running" : "no manager running")).toBeTruthy();
    const trigger = button("Options for Portal");
    expect(trigger.textContent).toBe("Options");
    await press(trigger);
    expect(items()).toEqual([runs ? "Stop manager" : "Start manager", "paused" in extra ? "Resume" : "Pause", "Rename", "Remove track"]);
    await press(screen.getByRole("menuitem", { name: label }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(command)).toBeTruthy();
    await press(dialog.getByRole("button", { name: run }));
    const sent = calls.filter((c) => c.body !== undefined);
    expect(sent.map((c) => c.path)).toEqual([path]);
    expect(sent[0]?.body).toMatchObject(body);
  });

  it("leaves only the terminal's link where the page cannot act, which loads the page", async () => {
    routes["GET /api/now"] = { ...view([track(1, {})]), sessions: [manager] };
    render(<ActionHost remote><Now /></ActionHost>);
    const link = await screen.findByRole("link", { name: "Open terminal" });
    expect(link.getAttribute("href")).toBe("/sessions?session=m-1");
    expect(screen.queryAllByRole("button")).toEqual([]);
    let prevented: boolean | undefined;
    const stop = (e: Event) => {
      prevented = e.defaultPrevented;
      e.preventDefault();
    };
    addEventListener("click", stop);
    fireEvent.click(link);
    removeEventListener("click", stop);
    expect(prevented).toBe(false);
  });

  it("names two tracks that share a short name with their refs", async () => {
    routes["GET /api/tracks/names"] = { names: [1, 5].map((n) => ({ ref: `o/r#${n}`, name: n === 1 ? "Portal" : "portal", set: true })) };
    await show(view([track(1, {}), track(5, {})]));
    await screen.findByRole("article", { name: "Portal (o/r#1)" });
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Portal (o/r#1)", "portal (o/r#5)"]);
    expect(screen.getAllByRole("button", { name: /^Options for/ }).map((b) => b.getAttribute("aria-label"))).toEqual(["Options for Portal (o/r#1)", "Options for portal (o/r#5)"]);
    expect(stage("Building", "portal (o/r#5)")).toBeTruthy();
  });

  it("keeps the focus in the open menu when an answer changes the item that has it", async () => {
    await show(view([track(1, {})]));
    await named();
    await press(button("Options for Portal"));
    expect(focused()).toBe(screen.getByRole("menuitem", { name: "Start manager" }));
    await answer({ ...view([track(1, {})]), sessions: [manager] });
    const stop = await screen.findByRole("menuitem", { name: "Stop manager" });
    expect(focused()).toBe(stop);
    fireEvent.keyDown(stop, { key: "Escape" });
    expect(focused()).toBe(button("Options for Portal"));
  });

  it("gives the heading the focus once the dialog closes whose track is gone", async () => {
    routes["POST /api/tracks/remove"] = { command: "c", text: "Removed." };
    await show(view([track(1, {}), track(5, {})]));
    await named();
    await press(button("Options for Portal"));
    await press(screen.getByRole("menuitem", { name: "Remove track" }));
    const dialog = within(screen.getByRole("dialog", { name: "Remove Portal (o/r#1)?" }));
    routes["GET /api/now"] = view([track(5, {})]);
    await press(dialog.getByRole("button", { name: "Remove track" }));
    await waitFor(() => expect(screen.queryByRole("article", { name: "Portal" })).toBeNull());
    await press(dialog.getByRole("button", { name: "Close" }));
    expect(focused()).toBe(boardHeading());
  });
});

describe("what Klyro could not read", () => {
  const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const lines = (n: number) => [...(document.querySelectorAll(".now-board")[n]?.querySelectorAll(".now-unread p") ?? [])].map((p) => p.textContent);

  it("says so of each track, shows no stage of one it knows nothing of, and heads every stage of the others", async () => {
    await show(
      view([track(1, {}, { title: XSS, error: XSS, fresh: false }), track(5, { ready: [card(2)] }, { error: "gone", fetchedAt: old }), track(6, {}, { fresh: false, fetchedAt: old }), track(7, {})]),
    );
    await named();
    expect([0, 1, 2, 3].map(lines)).toEqual([
      [`Could not read this track: ${XSS}`],
      ["Could not read this track: gone", "This is from 2 hours ago."],
      ["GitHub's limit is reached.", "This is from 2 hours ago."],
      [],
    ]);
    const rows = [...document.querySelectorAll(".now-board")];
    expect(rows.map((r) => r.querySelectorAll(".now-stage").length)).toEqual([0, 4, 4, 4]);
    const heads = ["Up next", "Building", "In review", "Shipped"];
    expect(rows.map((r) => [...r.querySelectorAll(".now-stage > h3")].map((h) => h.textContent))).toEqual([[], heads, heads, heads]);
    expect(rows.map((r) => r.className)).toEqual(Array(4).fill("now-board track-block"));
    expect(within(rows[0] as HTMLElement).queryByText("Nothing")).toBeNull();
    expect(within(rows[0] as HTMLElement).getByRole("link", { name: "Portal" }).title).toContain(XSS);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it("does not take a worker for missing, or a manager for stopped, when the sessions could not be listed", async () => {
    const lost = card(2, { activity: { state: "no-worker" }, related: [{ kind: "worker-session", label: "Worker session", missing: "no worker running" }] });
    await show({ ...view([track(1, { working: [lost] })]), sessionsError: "tmux broke" }, "/board?ticket=o%2Fr%232");
    await named();
    expect(screen.getByText("Could not list sessions")).toBeTruthy();
    expect(screen.getByText(/tmux broke/)).toBeTruthy();
    expect(screen.getByText("Klyro cannot tell whether its manager runs")).toBeTruthy();
    expect(state(2)).toBe("Building");
    expect(actions()).toEqual(["_Prioritize"]);
    expect(panel()?.textContent).not.toMatch(/Session|no worker/);
    await press(button("Options for Portal"));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["Pause", "Rename", "Remove track"]);
    // The page has rendered again with no new answer.
    await press(screen.getByRole("menuitem", { name: "Pause" }));
    await press(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(standing()).toBe("Building.");
    expect(calls.filter((c) => c.path === "/api/now")).toHaveLength(1);
  });
});

/** The two jobs' buttons, in their order. */
const JOBS = ["Start ready tickets", "Check and merge pull requests"] as const;
const HOW_OFTEN = "By itself, Klyro starts ready tickets every 15 minutes, and checks the pull requests and merges those that are ready every 10 minutes. These buttons only do it now.";
const WITHOUT_NUMBERS = "By itself, Klyro starts ready tickets, and checks the pull requests and merges those that are ready. These buttons only do it now.";
const often = { runnerMinutes: 15, clerkMinutes: 10 };
const strip = () => screen.getByRole("group", { name: "Jobs Klyro runs by itself" });
/** What a screen reader says of the strip after its name. */
const described = () => document.getElementById(strip().getAttribute("aria-describedby") ?? "")?.textContent;
const buttonsIn = (element: HTMLElement) => within(element).getAllByRole("button").map((b) => b.textContent);
const head = () => document.querySelector<HTMLElement>(".view-head")!;

describe("the jobs' strip", () => {
  it("stands after the head, which has Add a track alone, with its two buttons and how often Klyro does both", async () => {
    await show({ ...view([track(1, {})]), jobs: often });
    expect(buttonsIn(head())).toEqual(["Add a track"]);
    expect(head().nextElementSibling).toBe(strip());
    expect(buttonsIn(strip())).toEqual([...JOBS]);
    expect(described()).toBe(HOW_OFTEN);
    const add = button("Add a track");
    expect(strip().contains(add)).toBe(false);
    expect(add.compareDocumentPosition(button(JOBS[0])) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await answer({ ...view([track(1, {})]), jobs: { runnerMinutes: 60, clerkMinutes: 10 } });
    await waitFor(() => expect(described()).toContain("starts ready tickets every 60 minutes,"));
  });

  it("names no number when the answer has none, or when there is no answer", async () => {
    await show(view([track(1, {})]));
    expect(described()).toBe(WITHOUT_NUMBERS);
    expect(buttonsIn(strip())).toEqual([...JOBS]);
    cleanup();
    delete routes["GET /api/now"];
    at("/board");
    render(<App />);
    expect(await screen.findByText("Could not load")).toBeTruthy();
    expect(described()).toBe(WITHOUT_NUMBERS);
    expect(buttonsIn(strip())).toEqual([...JOBS]);
  });

  it.each([false, true])("is not there, its sentence neither, where the owner cannot act (phone: %s)", async (phone) => {
    stubWidth(phone);
    routes["GET /api/now"] = { ...view([track(1, {}, { paused: true })]), jobs: often };
    at("/board");
    render(<ActionHost remote><Now /></ActionHost>);
    await screen.findByRole("region", { name: "Board" });
    expect(screen.queryByRole("group", { name: "Jobs Klyro runs by itself" })).toBeNull();
    expect(document.body.textContent).not.toContain("By itself");
    expect([...JOBS, "Add a track"].filter((name) => maybe(name) !== null)).toEqual([]);
    expect(document.querySelector(".now-add")).toBeNull();
  });

  it.each(JOBS)("moves the focus from %s to the picker as the window gets narrow", async (name) => {
    const setNarrow = stubWidth(false);
    await show(view([track(1, {})]));
    button(name).focus();
    await act(async () => setNarrow(true));
    expect(focused()).toBe(screen.getByRole("combobox", { name: "Track" }));
  });
});

describe("the head", () => {
  it("adds a track from its dialog, with the typed text trimmed", async () => {
    routes["POST /api/tracks/add"] = { command: "klyro track add o/r#9", text: "Added." };
    await show(view([]));
    expect(screen.getByText("No tracks yet. Add a parent issue to run it as a track.")).toBeTruthy();
    expect([...JOBS, "Add a track"].map((name) => button(name).classList.contains("k-button-secondary"))).toEqual([true, true, true]);
    await press(button("Add a track"));
    const dialog = within(screen.getByRole("dialog", { name: "Add a track" }));
    expect(dialog.getByText(/Once Linear is connected in Settings, it takes a Linear issue too, as linear:workspace:owner\/repo:APP-1\./)).toBeTruthy();
    const run = dialog.getByRole<HTMLButtonElement>("button", { name: "Add track" });
    const field = dialog.getByLabelText<HTMLInputElement>("Issue");
    expect([run.disabled, field.placeholder]).toEqual([true, "owner/repo#123 or the issue's URL"]);
    fireEvent.change(field, { target: { value: "  " } });
    expect(run.disabled).toBe(true);
    fireEvent.change(field, { target: { value: " o/r#9 " } });
    expect(dialog.getByText("klyro track add o/r#9")).toBeTruthy();
    await press(run);
    expect(calls.find((c) => c.path === "/api/tracks/add")?.body).toEqual({ issue: "o/r#9" });
  });

  it("shows a dry run of the clerk before it runs it", async () => {
    routes["POST /api/jobs/clerk"] = (body: { dryRun: boolean }) => ({ command: body.dryRun ? "klyro clerk --dry-run" : "klyro clerk", text: "Ran.", lines: [] });
    await show(view([]));
    await press(button(JOBS[1]));
    const dialog = within(screen.getByRole("dialog", { name: "Check and merge pull requests now" }));
    expect(dialog.getByText("First, what Klyro would do now (a dry run). Running it moves tickets, merges what is ready and writes events. Klyro calls this job the clerk.")).toBeTruthy();
    expect(dialog.getByText("klyro clerk")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/api/jobs/clerk").map((c) => c.body)).toEqual([{ dryRun: true }]);
    await press(dialog.getByRole("button", { name: "Do it now" }));
    expect(calls.filter((c) => c.path === "/api/jobs/clerk").map((c) => c.body)).toEqual([{ dryRun: true }, { dryRun: false }]);
  });

  it("takes the focus as a ticket closes when the list has no button", async () => {
    hide(".k-list-detail-back");
    routes["GET /api/now"] = view([track(1, { held: [card(2)] })]);
    at("/board?ticket=o%2Fr%232");
    render(<ActionHost remote><Now /></ActionHost>);
    await screen.findByRole("complementary");
    routes["GET /api/now"] = view([track(1, {})]);
    await answer(view([track(1, {})]));
    expect(document.querySelectorAll(".k-list-detail-list button")).toHaveLength(0);
    await press(inPanel().getByRole("button", { name: "Close" }));
    await waitFor(() => expect(panel()).toBeNull());
    expect(focused()).toBe(boardHeading());
  });
});

describe("on a phone", () => {
  let setNarrow: (next: boolean) => void;
  beforeEach(() => {
    setNarrow = stubWidth(true);
    hide(".k-side-panel-close");
    routes["GET /api/tracks/names"] = { names: [{ ref: "o/r#1", name: "Portal", set: true }, { ref: "o/r#5", name: "Calm", set: true }] };
  });

  const manager = (n: number, extra: Partial<SessionRow> = {}): SessionRow => ({ name: `m-${n}`, role: "manager", ref: `O/R#${n}`, state: "running", startedAt: AT, attach: "a", ...extra });
  const picker = () => screen.getByRole("combobox", { name: "Track" });
  const choices = () => optionsOf(picker()).map((o) => o.label);
  const pick = async (ref: string) => {
    choose(picker(), ref);
    await act(async () => {});
  };
  const isNamed = (name = "Portal") => waitFor(() => expect(choices().some((c) => c.startsWith(name))).toBe(true));
  const open = async (now: NowView, address?: string) => {
    await show(now, address);
    if (now.tracks.length > 0) await isNamed();
  };
  const h2s = () => screen.queryAllByRole("heading", { level: 2 }).map((h) => h.textContent);
  const part = (name: RegExp) => screen.getByRole("region", { name });
  const unread = () => [...document.querySelectorAll(".now-unread p")].map((p) => p.textContent);
  const lines = () => [...document.querySelectorAll(".now-aside > p")].map((p) => p.textContent);
  const heads = [...JOBS, "Add a track"];
  const present = (names: readonly string[]) => names.filter((n) => maybe(n) !== null);
  const dialog = () => within(screen.getByRole("dialog"));
  const back = () => press(inItem().getByRole("button", { name: "Back" }));
  const inItem = () => within(document.querySelector<HTMLElement>(".k-list-detail-item")!);

  describe("the stages", () => {
    it("show each card once with its number, and leave out what is empty", async () => {
      const working = many(7);
      await open(view([track(1, { working, ready: [card(2, { blocked: true })], held: [card(3)], done: [card(4), card(5)] })], [need({ ticket: "o/r#4" })]));
      expect(h2s()).toEqual(["Needs you 1", "Building 7", "Up next", "On hold 1", "Shipped", "Tracks"]);
      expect(titles(part(/^Building/)).length).toBe(5);
      await press(button("1 blocked"));
      await press(button("2 done"));
      expect(titles(part(/^Up next/))).toEqual([2]);
      expect(titles(part(/^Shipped/))).toEqual([5]);
      expect(cards(4)).toHaveLength(1);
      expect(state(4)).toBe("Needs you: Done");
      expect(document.querySelector(".now-board")).toBeNull();
    });

    it("show all seven that need the owner, the longest waiting first", async () => {
      const seven = many(7);
      await open(view([track(1, { held: seven })], seven.map((c, i) => need({ id: c.ref, ticket: c.ref, since: since(i) }))));
      expect(titles(part(/^Needs you 7$/))).toEqual([106, 105, 104, 103, 102, 101, 100]);
    });

    it("go over all tracks together, and keep what is opened for each pick apart", async () => {
      await open(view([track(1, { ready: many(10), new: [card(50)], done: many(3, {}, 300) }), track(5, { ready: [card(60), card(61, { urgent: true }), card(62, { blocked: true })], done: many(2, {}, 400) })]));
      const next = () => part(/^Up next/);
      expect(titles(next())).toEqual([61, 100, 101, 102, 103]);
      const more = button("8 more", next());
      await press(more);
      expect(titles(next())).toEqual([61, ...many(10).map((c) => Number(c.ref.slice(4))), 60, 50]);
      expect(focused()).toBe(button("Show fewer", next()));
      await press(button("1 blocked", next()));
      await press(button("5 done"));
      expect(titles(part(/^Shipped/))).toEqual([302, 301, 300, 401, 400]);
      await pick("o/r#1");
      expect(titles(next())).toEqual([100, 101, 102, 103, 104]);
      expect(button("3 done").getAttribute("aria-expanded")).toBe("false");
      await pick("");
      expect(titles(next()).length).toBe(14);
      await press(button("Show fewer", next()));
      expect(focused()).toBe(button("8 more", next()));
    });

    it("name the track after the state only where the cards stand under more than one", async () => {
      await open(view([track(1, { working: [card(2)] }), track(5, { working: [card(3)] })]));
      expect([state(2), state(3)]).toEqual(["Building, Portal", "Building, Calm"]);
      await pick("o/r#5");
      expect([cards(2).length, state(3)]).toEqual([0, "Building"]);
      cleanup();
      await open(view([track(1, { working: [card(2)] })]));
      expect(state(2)).toBe("Building");
    });

    it("say when the newest of the tracks shown merged, and nothing when one could not be read", async () => {
      const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
      const items = [{ track: "o/r#5", detail: "merged", at: hours(2) }, { track: "o/r#1", detail: "merged", at: hours(4) }];
      const shipped = { days: [{ date: "d", items }], timeZone: "UTC", total: 2 };
      const both = view([track(1, { done: [card(2)] }), track(5, { done: [card(3)] })]);
      routes["GET /api/shipped"] = shipped;
      await open(both);
      await screen.findByText("Last merged 2 hours ago");
      await pick("o/r#1");
      expect(screen.getByText("Last merged 4 hours ago")).toBeTruthy();
      cleanup();
      calls = [];
      routes["GET /api/shipped"] = { ...shipped, unread: ["o/r#1"] };
      await open(both);
      await waitFor(() => expect(calls.some((c) => c.path === "/api/shipped")).toBe(true));
      await act(async () => {});
      expect(screen.queryByText(/^Last merged/)).toBeNull();
      await pick("o/r#5");
      expect(screen.getByText("Last merged 2 hours ago")).toBeTruthy();
    });
  });

  describe("the picker", () => {
    it("has all tracks, then each by name, with the ref where two share one, and is first in the list", async () => {
      routes["GET /api/tracks/names"] = { names: [[1, "Portal"], [5, "portal"], [6, "Calm"]].map(([n, name]) => ({ ref: `o/r#${n}`, name, set: true })) };
      await show(view([track(1, { working: [card(2)] }), track(5, {}, { paused: true }), track(6, {})]));
      await isNamed();
      expect(choices()).toEqual(["All tracks", "Calm", "Portal (o/r#1)", "portal (o/r#5)"]);
      expect(chosen(picker())).toBe("");
      expect(document.querySelector(".k-list-detail-list .k-select, .k-list-detail-list button, .k-list-detail-list a")).toBe(picker());
      expect(state(2)).toBe("Building, Portal (o/r#1)");
      expect(lines()).toContain("portal (o/r#5): paused, no manager running");
    });

    it("shows one track, also after a ticket was opened and closed, and gives its card the focus back", async () => {
      await open(view([track(1, { ready: [card(2)] }), track(5, { ready: [card(3)] })]));
      await pick("o/r#5");
      expect(document.querySelectorAll(".now-ticket")).toHaveLength(1);
      await press(cardOf(3));
      expect(inPanel().getByRole("heading", { name: "T3" })).toBeTruthy();
      await back();
      await waitFor(() => expect(panel()).toBeNull());
      expect(chosen(picker())).toBe("o/r#5");
      expect(focused()).toBe(cardOf(3));
    });

    it("goes back to all tracks for good when the picked one leaves the answer", async () => {
      const both = view([track(1, {}), track(5, {})]);
      await open(both);
      await pick("o/r#5");
      button("Pause").focus();
      await answer(view([track(1, {})]));
      await waitFor(() => expect(choices()).toEqual(["All tracks", "Portal"]));
      expect(chosen(picker())).toBe("");
      expect(focused()).toBe(picker());
      await answer(both);
      await waitFor(() => expect(choices()).toHaveLength(3));
      expect(chosen(picker())).toBe("");
    });
  });

  it("has under the stages the lines, the sentence, the two jobs and Add a track, with no track picked", async () => {
    await open({ ...view([track(1, {}, { paused: true }), track(5, {})]), jobs: often });
    const tracks = part(/^Tracks$/);
    const parts = [...tracks.querySelectorAll("p, button")].map((e) => e.textContent);
    expect(parts).toEqual(["Portal: paused, no manager running", "Calm: no manager running", HOW_OFTEN, ...heads]);
    expect(buttonsIn(strip())).toEqual([...JOBS]);
    expect(described()).toBe(HOW_OFTEN);
    await pick("o/r#1");
    expect(present(heads)).toEqual([]);
    expect(document.body.textContent).not.toContain("By itself");
    cleanup();
    await open({ ...view([]), jobs: often });
    expect(present(heads)).toEqual(["Add a track"]);
    expect(document.body.textContent).not.toContain("By itself");
  });

  it("shows a ref on two tracks twice, and opens the pressed one on its own track", async () => {
    await open(view([track(1, { ready: [card(2)] }), track(5, { ready: [card(2)] })]));
    expect(cards(2)).toHaveLength(2);
    await press(cardOf(2, 1));
    expect(pressed()).toEqual([cardOf(2, 1)]);
    expect(document.querySelector(".now-panel-about")?.textContent).toBe("#2, Calm");
  });

  describe("the lines", () => {
    it("say which tracks are paused and which managers are not at work", async () => {
      const names = ["paused", "none", "both", "trust", "works", "ended", "bare", "stalled"].map((name, i) => ({ ref: `o/r#${i + 11}`, name, set: true }));
      routes["GET /api/tracks/names"] = { names };
      const sessions = [
        manager(11),
        manager(14, { state: "needs-trust" }),
        manager(15, { activity: { state: "working" } }),
        manager(16, { activity: { state: "idle", since: since(3) } }),
        manager(17),
        manager(18, { activity: { state: "stalled", since: since(41) } }),
      ];
      const tracks = names.map((_, i) => track(i + 11, {}, { paused: i === 0 || i === 2 }));
      await show({ ...view(tracks), sessions });
      await isNamed("both");
      expect(lines()).toEqual(["paused: paused", "none: no manager running", "both: paused, no manager running", "trust: manager waits for you to trust its folder", "stalled: manager stalled 41 min"]);
      await answer({ ...view(tracks), sessionsError: "tmux broke" });
      await screen.findByText("Could not list sessions");
      expect(lines()).toEqual(["paused: paused", "both: paused"]);
      await pick("o/r#12");
      expect(screen.getByText(/tmux broke/)).toBeTruthy();
      expect(lines()).toEqual(["Klyro cannot tell whether its manager runs"]);
      expect(present(["Start manager", "Stop manager"])).toEqual([]);
    });

    it("say what a manager does without its text, with all tracks and with one picked", async () => {
      const sessions = [manager(1, { activity: { state: "stalled", since: since(41), detail: "Which cache?" } }), manager(5, { activity: { state: "waiting-input", since: since(5), detail: "Which cache?" } })];
      await open({ ...view([track(1, {}), track(5, {})]), sessions });
      expect(lines()).toEqual(["Portal: manager stalled 41 min", "Calm: manager waiting for an answer 5 min"]);
      await pick("o/r#5");
      expect(lines()).toEqual(["manager waiting for an answer 5 min"]);
    });

    it("say what could not be read, before the stages, and never No tickets of a track nothing is known of", async () => {
      const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
      await open(view([track(1, {}, { error: "gone", fresh: false }), track(5, {}, { fresh: false, fetchedAt: old })]));
      expect(unread()).toEqual(["Portal: Could not read this track: gone", "Calm: GitHub's limit is reached.", "This is from 2 hours ago."]);
      expect(screen.queryByText("No tickets.")).toBeNull();
      await pick("o/r#1");
      expect(unread()).toEqual(["Could not read this track: gone"]);
      expect(screen.queryByText("No tickets.")).toBeNull();
      const link = screen.getByRole("link", { name: "Open its issue" });
      expect([link.getAttribute("href"), link.title]).toEqual(["https://github.com/o/r/issues/1", "o/r#1 Track 1"]);
      await pick("o/r#5");
      expect(unread()).toEqual(["GitHub's limit is reached.", "This is from 2 hours ago."]);
      expect(screen.getByText("No tickets.")).toBeTruthy();
    });

    it("stand above the first stage", async () => {
      await open(view([track(1, { ready: [card(2)] }, { error: "gone" })]));
      expect(document.querySelector(".now-unread")!.compareDocumentPosition(cardOf(2)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("say No tickets of a track that was read, and only how to add one when there is no track", async () => {
      await open(view([track(1, {})]));
      expect(screen.getByText("No tickets.")).toBeTruthy();
      cleanup();
      await open(view([]));
      expect(document.querySelector(".k-list-detail-list")?.textContent).toBe("No tracks yet. Add a parent issue to run it as a track.Add a track");
      expect(screen.queryByRole("combobox")).toBeNull();
    });

    it("show markup in a track's name, title and error and in a card's title as text", async () => {
      routes["GET /api/tracks/names"] = { names: [{ ref: "o/r#1", name: XSS, set: true }] };
      await show(view([track(1, { ready: [card(2, { title: XSS })] }, { title: XSS, error: XSS }), track(5, {})]));
      await isNamed(XSS);
      expect(cardOf(2).textContent).toBe(`${XSS} Ready, ${XSS} Issue #2`);
      expect(unread()).toEqual([`${XSS}: Could not read this track: ${XSS}`]);
      await pick("o/r#1");
      expect(h2s()).toContain(`Options for ${XSS}`);
      expect(screen.getByRole("link", { name: "Open its issue" }).title).toBe(`o/r#1 ${XSS}`);
      expect(document.querySelector('img[src="x"]')).toBeNull();
    });
  });

  describe("the options", () => {
    const options = () => within(part(/^Options for /)).queryAllByRole("button").map((b) => b.textContent);

    it.each([
      ["Start manager", false, {}, "Start manager", "klyro session start manager o/r#1", "/api/sessions/start", { role: "manager", issue: "o/r#1" }],
      ["Stop manager", true, {}, "Stop session", "klyro session stop m-1", "/api/sessions/stop", { session: "m-1", force: false, keepWorktree: false }],
      ["Pause", false, {}, "Pause", "klyro track set o/r#1 paused true", "/api/settings", { kind: "switch", track: "o/r#1", name: "paused", value: "true" }],
      ["Resume", true, { paused: true }, "Resume", "klyro track set o/r#1 paused false", "/api/settings", { kind: "switch", track: "o/r#1", name: "paused", value: "false" }],
      ["Rename", false, {}, "Rename", "klyro track name o/r#1 Portal", "/api/tracks/name", { issue: "o/r#1", name: "Portal" }],
      ["Remove track", false, {}, "Remove track", "klyro track remove o/r#1", "/api/tracks/remove", { issue: "o/r#1" }],
    ] as const)("%s is a button with its dialog, command and request", async (label, runs, extra, run, command, path, body) => {
      routes[`POST ${path}`] = { command, text: "Done." };
      await open({ ...view([track(5, {}), track(1, {}, extra)]), sessions: runs ? [manager(1)] : [] });
      expect(present(heads)).toEqual(heads);
      expect(screen.queryByRole("region", { name: /^Options for/ })).toBeNull();
      await pick("o/r#1");
      expect(present(heads)).toEqual([]);
      expect(options()).toEqual([runs ? "Stop manager" : "Start manager", "paused" in extra ? "Resume" : "Pause", "Rename", "Remove track"]);
      expect(lines()).toEqual([...("paused" in extra ? ["Paused"] : []), runs ? "manager running" : "no manager running"]);
      expect(screen.queryByRole("link", { name: "Open terminal" })?.getAttribute("href")).toBe(runs ? "/sessions?session=m-1" : undefined);
      await press(button(label));
      expect(dialog().getByText(command)).toBeTruthy();
      await press(dialog().getByRole("button", { name: run }));
      const sent = calls.filter((c) => c.body !== undefined);
      expect(sent.map((c) => c.path)).toEqual([path]);
      expect(sent[0]?.body).toMatchObject(body);
    });

    it("are the second track's after the pick changes", async () => {
      routes["POST /api/settings"] = { command: "c", text: "Done." };
      routes["POST /api/tracks/remove"] = { command: "c", text: "Done." };
      await open(view([track(1, {}), track(5, {})]));
      await pick("o/r#1");
      const first = button("Pause");
      await pick("o/r#5");
      expect(first.isConnected).toBe(false);
      await press(button("Pause"));
      expect(screen.getByRole("dialog", { name: "Pause Calm (o/r#5)?" })).toBeTruthy();
      await press(dialog().getByRole("button", { name: "Pause" }));
      await press(dialog().getByRole("button", { name: "Close" }));
      await press(button("Remove track"));
      expect(screen.getByRole("dialog", { name: "Remove Calm (o/r#5)?" })).toBeTruthy();
      await press(dialog().getByRole("button", { name: "Remove track" }));
      expect(calls.filter((c) => c.body !== undefined).map((c) => c.body)).toMatchObject([{ track: "o/r#5", value: "true" }, { issue: "o/r#5" }]);
    });

    it("leave only the links where the page cannot act, and no empty section", async () => {
      const remote = async (now: NowView) => {
        routes["GET /api/now"] = now;
        render(<ActionHost remote><Now /></ActionHost>);
        await screen.findByRole("region", { name: "Board" });
      };
      await remote({ ...view([track(1, {})]), sessions: [manager(1)] });
      expect(h2s()).toEqual([]);
      await pick("o/r#1");
      expect(screen.queryAllByRole("button")).toEqual([]);
      expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual(["Open its issue", "Open terminal"]);
      cleanup();
      await remote(view([track(1, {})]));
      expect(h2s()).toEqual(["Tracks"]);
      cleanup();
      await remote(view([]));
      expect(screen.queryAllByRole("button")).toEqual([]);
    });
  });

  describe("the focus", () => {
    /** Runs an option, and closes its dialog once the page shows the new answer. */
    const run = async (label: string, confirm: string, then: NowView, shows: () => void) => {
      await press(button(label));
      routes["GET /api/now"] = then;
      await press(dialog().getByRole("button", { name: confirm }));
      await waitFor(shows);
      await press(dialog().getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("dialog")).toBeNull();
    };

    it("stays on the manager's button as its text changes", async () => {
      routes["POST /api/sessions/start"] = { command: "c", text: "Started." };
      await open(view([track(1, {})]));
      await pick("o/r#1");
      const start = button("Start manager");
      await run("Start manager", "Start manager", { ...view([track(1, {})]), sessions: [manager(1)] }, () => expect(start.textContent).toBe("Stop manager"));
      expect(focused()).toBe(start);
    });

    it.each([
      ["the picker", [track(5, {})]],
      ["the heading", []],
    ] as const)("goes to %s after Remove track", async (where, left) => {
      routes["POST /api/tracks/remove"] = { command: "c", text: "Removed." };
      await open(view([track(1, {}), ...left]));
      await pick("o/r#1");
      await run("Remove track", "Remove track", view(left), () => expect(screen.queryByRole("region", { name: /^Options for/ })).toBeNull());
      expect(focused()).toBe(where === "the picker" ? picker() : boardHeading());
    });

    it("goes to the picker when the manager stops whose terminal's link has it", async () => {
      await open({ ...view([track(1, {})]), sessions: [manager(1)] });
      await pick("o/r#1");
      screen.getByRole("link", { name: "Open terminal" }).focus();
      await answer(view([track(1, {})]));
      await waitFor(() => expect(screen.queryByRole("link", { name: "Open terminal" })).toBeNull());
      expect(focused()).toBe(picker());
    });

    it("goes to the picker once the first track is added", async () => {
      routes["POST /api/tracks/add"] = { command: "c", text: "Added." };
      await open(view([]));
      await press(button("Add a track"));
      fireEvent.change(dialog().getByLabelText("Issue"), { target: { value: "o/r#1" } });
      routes["GET /api/now"] = view([track(1, {})]);
      await press(dialog().getByRole("button", { name: "Add track" }));
      await waitFor(() => expect(document.querySelector(".now-picker")).not.toBeNull());
      await press(dialog().getByRole("button", { name: "Close" }));
      expect(focused()).toBe(picker());
    });

    it("goes to the heading as a ticket closes whose card is not shown", async () => {
      await open(view([track(1, { done: [card(2)] })]), "/board?ticket=o%2Fr%232");
      inItem().getByRole("button", { name: "Back" }).focus();
      await back();
      await waitFor(() => expect(panel()).toBeNull());
      expect(focused()).toBe(boardHeading());
    });

    it("goes to another button of the stage when the picked track leaves with its own", async () => {
      await open(view([track(1, { ready: many(8) }), track(5, { ready: many(8, {}, 200) })]));
      await pick("o/r#5");
      await press(button("3 more"));
      expect(focused()).toBe(button("Show fewer"));
      await answer(view([track(1, { ready: many(8) })]));
      await waitFor(() => expect(chosen(picker())).toBe(""));
      expect(focused()).toBe(button("3 more"));
    });
  });

  it("changes with the window's width, with the open ticket left open and the pick started again", async () => {
    await open(view([track(1, { ready: [card(2)] }), track(5, {})]));
    expect(within(head()).queryAllByRole("button")).toEqual([]);
    await pick("o/r#1");
    await press(cardOf(2));
    await act(async () => setNarrow(false));
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.querySelectorAll(".now-board")).toHaveLength(2);
    expect(buttonsIn(head())).toEqual(["Add a track"]);
    expect(buttonsIn(strip())).toEqual([...JOBS]);
    expect(inPanel().getByRole("heading", { name: "T2" })).toBeTruthy();
    await act(async () => setNarrow(true));
    expect(document.querySelector(".now-board")).toBeNull();
    expect(chosen(picker())).toBe("");
    expect(inPanel().getByRole("heading", { name: "T2" })).toBeTruthy();
  });
});

describe.each([["wide", false], ["on a phone", true]] as const)("the search, %s", (_, phone) => {
  let setNarrow: (next: boolean) => void;
  beforeEach(() => {
    setNarrow = stubWidth(phone);
    hide(phone ? ".k-side-panel-close" : ".k-list-detail-back");
    routes["GET /api/tracks/names"] = { names: [{ ref: "o/r#1", name: "Portal", set: true }, { ref: "o/r#5", name: "Calm", set: true }, { ref: "o/r#6", name: "Third", set: true }] };
  });

  const pulls = (...numbers: number[]) => ({ triage: { pulls: numbers.map((n) => ({ ref: `o/k#${n}`, url: `https://github.com/o/k/pull/${n}`, title: `Fix ${n}`, standing: "ready" as const })) } });
  const withPull = (n: number, pull: number, extra: Partial<TicketCard> = {}) => card(n, { ...extra, related: [{ kind: "change", label: `o/r#${pull}`, href: `https://github.com/o/r/pull/${pull}` }] });
  const field = () => screen.getByRole<HTMLInputElement>("searchbox", { name: "Find a ticket" });
  const type = (text: string) => act(async () => {
    field().focus();
    fireEvent.change(field(), { target: { value: text } });
  });
  const line = () => document.querySelector<HTMLElement>(".now-found > [role=status]")!;
  const shownCards = () => titles(document.body);
  /** What the page is made of, in order: the tracks of a wide window or a phone's stages, and the triage's. */
  const groups = () => [...document.querySelectorAll(phone ? ".now-stage > h2" : ".now-board h2")].map((h) => h.textContent);
  const key = (init: KeyboardEventInit, at: Element = document.body) => {
    const event = new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true, ...init });
    act(() => void at.dispatchEvent(event));
    return event.defaultPrevented;
  };
  const closeIt = () => press(phone ? button("Back") : inPanel().getByRole("button", { name: "Close" }));

  it.each([
    ["blocked", { ready: [withPull(976, 978, { blocked: true }), card(20, { blocked: true })] }],
    ["on hold", { held: [withPull(976, 978), card(20)] }],
    ["done", { done: [withPull(976, 978), card(20)] }],
  ] as const)("shows the ticket of a pull request that is behind %s, and no other track", async (_where, columns) => {
    await show(view([track(5, { ready: [card(3)] }), track(1, columns)]));
    await type("978");
    expect(shownCards()).toEqual([976]);
    expect(screen.queryByRole("button", { name: /blocked|on hold|done|more/ })).toBeNull();
    expect(screen.queryByText(/^Last merged/)).toBeNull();
    if (phone) expect(groups()).toHaveLength(1);
    else {
      expect(groups()).toEqual(["Portal"]);
      expect(document.querySelectorAll(".now-stage")).toHaveLength(4);
      expect(screen.getAllByText("Nothing")).toHaveLength(3);
    }
    expect(line().textContent).toBe("1 match.");
  });

  it("puts exact matches first in their stage, and their track or stage before the others", async () => {
    await show(view([track(5, { working: [card(781)] }), track(1, { review: [card(782), card(78), card(783)] })]));
    await type("78");
    expect(shownCards()).toEqual([78, 782, 783, 781]);
    expect(groups()).toEqual(phone ? ["In review 3", "Building 1"] : ["Portal", "Calm"]);
  });

  it("puts an exact match of the triage after the groups with one and before those without", async () => {
    const tracks = [track(5, { working: [card(781)] }), track(1, { review: [card(78)] })];
    await show({ ...view(tracks), ...pulls(780, 78) });
    await type("78");
    expect(groups()).toEqual(phone ? ["In review 1", "Triage 2", "Building 1"] : ["Portal", "Triage", "Calm"]);
    expect([...document.querySelectorAll<HTMLElement>(".now-triage a")].map((a) => a.title)).toEqual(["o/k#78", "o/k#780"]);
    expect(line().textContent).toBe("4 matches.");
    await answer({ ...view(tracks), ...pulls(780) });
    await waitFor(() => expect(groups()).toEqual(phone ? ["In review 1", "Building 1", "Triage 1"] : ["Portal", "Calm", "Triage"]));
    await type("fix");
    expect(groups()).toEqual(phone ? ["Triage 1"] : ["Triage"]);
  });

  it("shows 20 of 45 matches, then 40, then all, and starts again for another text", async () => {
    // More than 20 need the owner, who are no exception here.
    await show(view([track(1, { review: many(45) })], many(30).map((c) => need({ id: c.ref, ticket: c.ref }))));
    await type("T1");
    const more = () => maybe(/more$/);
    if (phone) {
      // Two stages at first: what needs the owner stands in its own.
      expect(groups()).toEqual(["Needs you 30", "In review 15"]);
      expect([shownCards().length, more()?.textContent]).toEqual([35, "10 more"]);
      await answer(view([track(1, { review: many(45) })]));
      await waitFor(() => expect(groups()).toEqual(["In review 45"]));
    }
    expect([shownCards().length, more()?.textContent]).toEqual([20, "25 more"]);
    await press(more()!);
    expect([shownCards().length, more()?.textContent]).toEqual([40, "5 more"]);
    expect(maybe("Show fewer")).toBeNull();
    await press(more()!);
    expect([shownCards().length, more()]).toEqual([45, null]);
    expect(focused()).toBe(field());
    await type("T");
    expect([shownCards().length, more()?.textContent]).toEqual([20, "25 more"]);
  });

  it.each(["Escape", "Clear the search", "emptying the field"])("leaves the Board as it was after %s", async (way) => {
    await show(view([track(1, { done: many(3) }), track(5, { ready: [card(3)] })]));
    if (phone) {
      await choose(screen.getByRole("combobox", { name: "Track" }), "o/r#1");
      await press(button("Remove track"));
      await press(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    }
    await press(button("3 done"));
    const before = document.querySelector(phone ? ".now-phone" : ".now-tracks")!.textContent;
    await type("T3");
    // Also a ticket of a track that is not picked.
    expect(shownCards()).toEqual([3]);
    if (phone) {
      expect(state(3)).toBe("Ready, Calm");
      expect(screen.queryByRole("combobox")).toBeNull();
      expect(document.querySelector(".now-aside")).toBeNull();
    }
    if (way === "Clear the search") {
      await type("zzz");
      await press(button("Clear the search"));
    } else if (way === "Escape") await act(async () => void fireEvent.keyDown(field(), { key: "Escape" }));
    else await type("");
    expect(field().value).toBe("");
    expect(focused()).toBe(field());
    expect(document.querySelector(phone ? ".now-phone" : ".now-tracks")!.textContent).toBe(before);
    expect(button("3 done").getAttribute("aria-expanded")).toBe("true");
    if (phone) expect(chosen(screen.getByRole("combobox", { name: "Track" }))).toBe("o/r#1");
    expect(line().textContent).toBe("");
  });

  it("says how much it found in an element that is there before", async () => {
    const both = [track(1, { ready: many(12) }), track(5, { ready: [card(3)] })];
    await show(view(both));
    const said = line();
    expect([said.textContent, said.getAttribute("role"), said.classList.contains("now-said")]).toEqual(["", "status", false]);
    await type("  ");
    expect(said.textContent).toBe("");
    expect(shownCards().length).toBeGreaterThan(1);
    for (const [text, words] of [["T3", "1 match."], ["T1", "12 matches."], ["zzz", "Nothing on the Board matches."]] as const) {
      await type(text);
      expect(said.textContent).toBe(words);
      expect(maybe("Clear the search") !== null).toBe(text === "zzz");
    }
    expect(groups()).toEqual([]);
    await answer({ ...view([both[0]!, track(5, {}, { error: "gone" })]), triage: { pulls: [], error: "broken" } });
    await waitFor(() => expect(said.textContent).toBe("Nothing on the Board matches. Klyro could not read every track. Klyro could not read the triage's pull requests."));
    await type("T1");
    expect(said.textContent).toBe("12 matches. Klyro could not read every track. Klyro could not read the triage's pull requests.");
    expect(document.querySelector(".now-triage")).toBeNull();
    expect(line()).toBe(said);
  });

  it("is there once the answer holds a track or a pull request of the triage", async () => {
    await show(view([]));
    expect(screen.queryByRole("searchbox")).toBeNull();
    await answer({ ...view([]), ...pulls(7) });
    await waitFor(() => expect(field()).toBeTruthy());
    expect(field().parentElement?.closest(".k-list-detail-list")?.querySelector("input, button, a")).toBe(field());
    expect([field().maxLength, field().placeholder]).toEqual([200, "Number, pull request or words"]);
    await type("zzz");
    expect(screen.queryByText(/^No tracks yet/)).toBeNull();
  });

  it("gives the heading the focus when the field goes away with the last track", async () => {
    await show(view([track(1, { ready: [card(2)] })]));
    await type("T2");
    await answer(view([]));
    await waitFor(() => expect(screen.queryByRole("searchbox")).toBeNull());
    expect(focused()).toBe(boardHeading());
    expect(screen.getByText(/^No tracks yet/)).toBeTruthy();
  });

  it("keeps what it could not list, and hides nothing of it", async () => {
    await show({ ...view([track(1, { ready: [card(2)] })]), sessionsError: "tmux broke" });
    await type("zzz");
    expect(screen.getByText("Could not list sessions")).toBeTruthy();
  });

  it("sends nothing and keeps the text nowhere", async () => {
    await show(view([track(1, { ready: [card(2)] })]));
    const kept = () => [location.href, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), calls.length, entries.length];
    const before = kept();
    await type("T2");
    await type("zzz");
    expect(kept()).toEqual(before);
  });

  it("clears on Escape and leaves an open ticket open", async () => {
    await show(view([track(1, { ready: [card(2)] })]), "/board?ticket=o%2Fr%232");
    await type("zzz");
    await act(async () => void fireEvent.keyDown(field(), { key: "Escape" }));
    expect([field().value, panel() !== null]).toEqual(["", true]);
    await act(async () => void fireEvent.keyDown(field(), { key: "Escape" }));
    expect(panel()).not.toBeNull();
  });

  it("has the focus after Cmd+K and Ctrl+K, with its text selected, and leaves the other keys to the browser", async () => {
    await show(view([track(1, { ready: [card(2)] })]));
    await type("T2");
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { metaKey: true, key: "K" }]) {
      cardOf(2).focus();
      field().setSelectionRange(0, 0);
      expect(key(init)).toBe(true);
      expect([focused(), field().selectionStart, field().selectionEnd]).toEqual([field(), 0, 2]);
    }
    field().setSelectionRange(1, 1);
    expect(key({ ctrlKey: true }, field())).toBe(false);
    expect(field().selectionStart).toBe(1);
    expect(key({ metaKey: true }, field())).toBe(true);
    expect(field().selectionStart).toBe(0);
    cardOf(2).focus();
    for (const init of [{}, { metaKey: true, shiftKey: true }, { ctrlKey: true, shiftKey: true }, { metaKey: true, altKey: true }, { ctrlKey: true, altKey: true }, { metaKey: true, key: "j" }]) {
      expect(key(init)).toBe(false);
      expect(focused()).toBe(cardOf(2));
    }
    expect(field().getAttribute("aria-keyshortcuts")).toBe("Meta+K Control+K");
  });

  it("leaves Cmd+K and Ctrl+K alone while a dialog is open, and on a phone while a ticket is", async () => {
    await show(view([track(1, { ready: [card(2)] })]));
    await press(cardOf(2));
    expect(key({ metaKey: true })).toBe(!phone);
    await press(inPanel().getByRole("button", { name: "Put on hold" }));
    const { activeElement } = document;
    for (const init of [{ metaKey: true }, { ctrlKey: true }]) expect(key(init)).toBe(false);
    expect(focused()).toBe(activeElement);
  });

  it("opens a match as any card, keeps it open for another text, and gives its card the focus back", async () => {
    await show(view([track(1, { done: many(3) })]));
    await type("T101");
    await press(cardOf(101));
    expect(inPanel().getByRole("heading", { name: "T101" })).toBeTruthy();
    fireEvent.change(document.querySelector(".now-search input")!, { target: { value: "zzz" } });
    expect(inPanel().getByRole("heading", { name: "T101" })).toBeTruthy();
    fireEvent.change(document.querySelector(".now-search input")!, { target: { value: "T10" } });
    await closeIt();
    await waitFor(() => expect(panel()).toBeNull());
    expect(focused()).toBe(cardOf(101));
    expect(field().value).toBe("T10");
    expect(shownCards()).toHaveLength(3);
  });

  it("searches a new answer, and takes the focus of a card or a button that it takes away", async () => {
    await show(view([track(1, { ready: many(21) })]));
    await type("T1");
    cardOf(100).focus();
    await answer(view([track(1, { ready: many(21, {}, 101) })]));
    await waitFor(() => expect(cards(100)).toEqual([]));
    expect(focused()).toBe(field());
    button("1 more").focus();
    await answer(view([track(1, { ready: many(3) })]));
    await waitFor(() => expect(shownCards()).toHaveLength(3));
    expect(focused()).toBe(field());
    await type("T9");
    button("Clear the search").focus();
    await answer(view([track(1, { ready: [card(9)] })]));
    await waitFor(() => expect(shownCards()).toEqual([9]));
    expect(focused()).toBe(field());
  });

  it("leaves the focus of a card that goes away as it is without a search", async () => {
    await show(view([track(1, { ready: [card(2), card(3)] })]));
    cardOf(2).focus();
    await answer(view([track(1, { ready: [card(3)] })]));
    await waitFor(() => expect(cards(2)).toEqual([]));
    expect(focused()).toBe(document.body);
  });

  it("shows markup in a title and in the field as text", async () => {
    const title = "<img src=x onerror=1>";
    await show(view([track(1, { ready: [card(2, { title }), card(3)] })]));
    await type("<img");
    expect(shownCards()).toEqual([2]);
    expect(cardOf(2).querySelector(".now-ticket-title")?.textContent).toBe(title);
    expect(document.querySelector('img[src="x"]')).toBeNull();
    for (const text of [".*", "(", "\\"]) {
      await type(text);
      expect(line().textContent).toBe("Nothing on the Board matches.");
    }
  });

  it("keeps the text as the window's width changes", async () => {
    await show(view([track(1, { ready: [card(2), card(3)] })]));
    await type("T3");
    const same = field();
    await act(async () => setNarrow(!phone));
    expect(field()).toBe(same);
    expect(shownCards()).toEqual([3]);
  });

  if (!phone)
    it("takes the focus of the open ticket's card once an answer no longer has it", async () => {
      await show(view([track(1, { ready: [card(2), card(3)] })]));
      await type("T");
      await press(cardOf(2));
      expect(focused()).toBe(cardOf(2));
      await answer(view([track(1, { working: [card(2)], ready: [card(3)] })]));
      await waitFor(() => expect(state(2)).toBe("Building"));
      expect(focused()).toBe(cardOf(2));
      await answer(view([track(1, { ready: [card(3)] })]));
      await waitFor(() => expect(cards(2)).toEqual([]));
      expect(focused()).toBe(field());
    });
});
