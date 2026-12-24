// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NowView, SessionRow } from "../../src/web/shared";
import { App } from "./App";

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly headers: Record<string, string>;
}

configure({ asyncUtilTimeout: 3_000 });

let calls: Call[] = [];
let routes: Record<string, unknown> = {};
/** What GET /api/events answers; by default the server has no stream. */
let stream: (() => Response) | undefined;

beforeEach(() => {
  calls = [];
  routes = {};
  stream = undefined;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const method = init.method ?? "GET";
    calls.push({ method, path, headers: init.headers as Record<string, string>, ...(body !== undefined ? { body } : {}) });
    if (path === "/api/events" && stream !== undefined) return stream();
    const answer = routes[`${method} ${path}`];
    if (answer === undefined) return new Response(JSON.stringify({ error: `no route ${method} ${path}` }), { status: 404 });
    return new Response(JSON.stringify(typeof answer === "function" ? (answer as (b: unknown) => unknown)(body) : answer), { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function at(path: string) {
  history.replaceState(null, "", path);
}

const empty = { new: [], ready: [], working: [], review: [], held: [], done: [] };
const card = (n: number) => ({ ref: `o/r#${n}`, title: `T${n}`, url: `https://github.com/o/r/issues/${n}`, askBeforeMerge: false, blocked: false, urgent: false });
const worker: SessionRow = { name: "klyro-worker-o-r-3", role: "worker", ref: "o/r#3", state: "running", startedAt: "2026-12-10T10:00:00Z", attach: "a" };

function nowView(extra: Partial<NowView> = {}): NowView {
  return {
    at: new Date().toISOString(),
    needsYou: [],
    tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: false, fresh: true, columns: { ...empty, ready: [card(2)], held: [card(4)] } }],
    sessions: [worker],
    health: [],
    ...extra,
  };
}

function posted(path: string): unknown {
  return calls.find((c) => c.method === "POST" && c.path === path)?.body;
}

describe("owner actions on an Inbox item", () => {
  beforeEach(() => void (routes["GET /api/decisions"] = { decisions: [], passkey: true }));
  /** The open item, once its text shows. */
  const opened = async (text: string) => (await screen.findByText(text, { selector: "article h2" })).closest("article") as HTMLElement;

  it("turns a Needs-you item's action into a button that shows the command, runs it and says what it ran", async () => {
    at("/inbox");
    routes["GET /api/now"] = nowView({
      needsYou: [{ kind: "held", text: "o/r#4 waits for your merge approval: T4", link: "/inbox", actions: [{ id: "approve-merge", label: "Approve merge", issue: "o/r#4" }] }],
    });
    routes["POST /api/tickets/approve-merge"] = { command: "klyro ticket approve-merge o/r#4", text: "Approved o/r#4 at abc1234." };
    render(<App />);
    const need = await opened("o/r#4 waits for your merge approval: T4");
    fireEvent.click(within(need).getByRole("button", { name: "Approve merge" }));
    const dialog = screen.getByRole("dialog", { name: "Approve the merge of o/r#4?" });
    expect(within(dialog).getByText("klyro ticket approve-merge o/r#4")).toBeTruthy();
    expect(posted("/api/tickets/approve-merge")).toBeUndefined();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Approve merge" })));
    expect(posted("/api/tickets/approve-merge")).toEqual({ issue: "o/r#4" });
    expect(await within(dialog).findByText("Approved o/r#4 at abc1234.")).toBeTruthy();
    expect(calls.every((c) => c.headers["X-Klyro"] === "1")).toBe(true);
  });

  it("offers a worker's stop options from its role, whatever the session is named", async () => {
    at("/inbox");
    routes["GET /api/now"] = nowView({
      needsYou: [
        { kind: "session", text: "w-odd went quiet", actions: [{ id: "stop", label: "Stop", session: "w-odd", role: "worker" }] },
        { kind: "session", text: "klyro-worker-like went quiet", actions: [{ id: "stop", label: "Stop", session: "klyro-worker-like", role: "manager" }] },
      ],
    });
    render(<App />);
    fireEvent.click(within(await opened("w-odd went quiet")).getByRole("button", { name: "Stop" }));
    expect(within(screen.getByRole("dialog", { name: "Stop w-odd?" })).getByLabelText("Keep the worktree and branch for a later start")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: /^klyro-worker-like went quiet/ }));
    fireEvent.click(within(await opened("klyro-worker-like went quiet")).getByRole("button", { name: "Stop" }));
    expect(within(screen.getByRole("dialog", { name: "Stop klyro-worker-like?" })).queryByLabelText("Keep the worktree and branch for a later start")).toBeNull();
  });

  it("links a session's terminal, never a command to type", async () => {
    at("/inbox");
    routes["GET /api/now"] = nowView({
      needsYou: [{ kind: "session", text: "klyro-worker-o-r-7 waits for you to trust its folder", actions: [{ id: "open-terminal", label: "Open terminal", session: "klyro-worker-o-r-7" }] }],
    });
    render(<App />);
    const need = await opened("klyro-worker-o-r-7 waits for you to trust its folder");
    expect(within(need).getByRole("link", { name: "Open terminal" }).getAttribute("href")).toBe("/sessions?session=klyro-worker-o-r-7");
    expect(within(need).queryByText(/klyro session attach/)).toBeNull();
  });
});

describe("owner actions on the Now page", () => {
  it("adds a track from the form, starts a track's manager and says how to answer the trust prompt", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    routes["POST /api/tracks/add"] = { command: "klyro track add o/r#9", text: "Added o/r#9 as a track." };
    routes["POST /api/sessions/start"] = { command: "klyro session start manager o/r#1", text: "Started klyro-manager-o-r-1-abc.", session: "klyro-manager-o-r-1-abc" };
    render(<App />);
    fireEvent.change(await screen.findByLabelText("Add a track"), { target: { value: "o/r#9" } });
    expect(screen.getByText("klyro track add o/r#9")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add track" }));
    const add = screen.getByRole("dialog");
    await act(async () => fireEvent.click(within(add).getByRole("button", { name: "Add track" })));
    expect(posted("/api/tracks/add")).toEqual({ issue: "o/r#9" });
    expect(await within(add).findByText("Added o/r#9 as a track.")).toBeTruthy();
    fireEvent.click(within(add).getByRole("button", { name: "Close" }));

    const lane = screen.getByRole("article", { name: "Track o/r#1" });
    expect(within(lane).getByText("no manager running")).toBeTruthy();
    fireEvent.click(within(lane).getByRole("button", { name: "Start manager" }));
    const start = screen.getByRole("dialog");
    await act(async () => fireEvent.click(within(start).getByRole("button", { name: "Start manager" })));
    expect(posted("/api/sessions/start")).toEqual({ role: "manager", issue: "o/r#1" });
    expect((await within(start).findByRole("link", { name: "Open the terminal" })).getAttribute("href")).toBe("/sessions?session=klyro-manager-o-r-1-abc");
  });

  it("sets a ticket's status and starts its worker from the card's menu", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    routes["POST /api/tickets/status"] = { command: "klyro ticket status o/r#2 held", text: "o/r#2 is now held." };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Actions for o/r#2" }));
    const menu = screen.getByRole("menu", { name: "Actions for o/r#2" });
    expect(within(menu).queryByRole("menuitem", { name: "Restart worker" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Set status" }));
    const dialog = screen.getByRole("dialog");
    // The choice starts at the ticket's own status.
    expect((within(dialog).getByLabelText("Status") as HTMLSelectElement).value).toBe("ready");
    fireEvent.change(within(dialog).getByLabelText("Status"), { target: { value: "held" } });
    expect(within(dialog).getByText("klyro ticket status o/r#2 held")).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Set status" })));
    expect(posted("/api/tickets/status")).toEqual({ issue: "o/r#2", status: "held" });
  });

  it("claims a ready ticket through the runner, and restarts a working ticket's worker on its track", async () => {
    at("/board");
    const view = nowView();
    const gone = { ...card(6), activity: { state: "no-worker" as const } };
    routes["GET /api/now"] = { ...view, tracks: [{ ...view.tracks[0]!, columns: { ...view.tracks[0]!.columns, working: [gone] } }] };
    routes["POST /api/tickets/claim"] = { command: "klyro runner --ticket o/r#2", text: "claimed o/r#2 on o/r#1; its worker started.", session: "klyro-worker-o-r-2-abc" };
    routes["POST /api/sessions/start"] = { command: "klyro session start worker o/r#6 --track o/r#1", text: "Started.", session: "klyro-worker-o-r-6-abc" };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Actions for o/r#2" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Actions for o/r#2" })).getByRole("menuitem", { name: "Start worker" }));
    const claim = screen.getByRole("dialog");
    expect(within(claim).getByText("klyro runner --ticket o/r#2")).toBeTruthy();
    await act(async () => fireEvent.click(within(claim).getByRole("button", { name: "Claim and start" })));
    expect(posted("/api/tickets/claim")).toEqual({ issue: "o/r#2" });
    // The trust prompt is never a dead end: the page's terminal, or the command to copy.
    expect(await within(claim).findByText("klyro session attach klyro-worker-o-r-2-abc")).toBeTruthy();
    fireEvent.click(within(claim).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: "Actions for o/r#6" }));
    const menu = screen.getByRole("menu", { name: "Actions for o/r#6" });
    expect(within(menu).queryByRole("menuitem", { name: "Start worker" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Restart worker" }));
    const restart = screen.getByRole("dialog");
    await act(async () => fireEvent.click(within(restart).getByRole("button", { name: "Start worker" })));
    expect(posted("/api/sessions/start")).toEqual({ role: "worker", issue: "o/r#6", track: "o/r#1" });
  });

  it("closes the action dialog on Escape and gives focus back", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    render(<App />);
    const open = await screen.findByRole("button", { name: "Actions for o/r#2" });
    fireEvent.click(open);
    const set = within(screen.getByRole("menu", { name: "Actions for o/r#2" })).getByRole("menuitem", { name: "Set status" });
    set.focus();
    fireEvent.click(set);
    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    // The menu closed when its item was chosen and gave focus back to its trigger.
    expect(document.activeElement).toBe(open);
  });

  it("points a held ticket to the signed answer on a track that requires signatures", async () => {
    at("/board");
    const view = nowView();
    const held = { ...card(4), related: [{ kind: "change" as const, label: "o/r#14", href: "https://github.com/o/r/pull/14" }] };
    routes["GET /api/now"] = { ...view, tracks: [{ ...view.tracks[0]!, requireSignature: true, columns: { ...view.tracks[0]!.columns, held: [held] } }] };
    render(<App />);
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    const trigger = await screen.findByRole("button", { name: "Actions for o/r#4" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Actions for o/r#4" });
    expect(within(menu).queryByRole("menuitem", { name: "Approve merge" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open PR" }));
    expect(opened).toHaveBeenCalledExactlyOnceWith("https://github.com/o/r/pull/14", "_blank", "noopener,noreferrer");
    opened.mockRestore();

    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole("menu", { name: "Actions for o/r#4" })).getByRole("menuitem", { name: "Approve on Decisions (signed)" }));
    expect(location.pathname).toBe("/inbox");
  });

  it("opens a ticket's issue in a new tab, and only over https", async () => {
    at("/board");
    const view = nowView();
    const unsafe = { ...card(5), url: "javascript:alert(1)" };
    routes["GET /api/now"] = { ...view, tracks: [{ ...view.tracks[0]!, columns: { ...view.tracks[0]!.columns, new: [unsafe] } }] };
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Actions for o/r#2" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Actions for o/r#2" })).getByRole("menuitem", { name: "Open issue" }));
    expect(opened).toHaveBeenCalledExactlyOnceWith("https://github.com/o/r/issues/2", "_blank", "noopener,noreferrer");

    opened.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Actions for o/r#5" }));
    const item = within(screen.getByRole("menu", { name: "Actions for o/r#5" })).getByRole("menuitem", { name: "Open issue" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item);
    expect(opened).not.toHaveBeenCalled();
    opened.mockRestore();
  });

  it("leaves Open PR off for a ticket with no PR link or an unsafe one", async () => {
    at("/board");
    const view = nowView();
    const none = card(5);
    const unsafe = { ...card(6), related: [{ kind: "change" as const, label: "o/r#16", href: "javascript:alert(1)" }] };
    routes["GET /api/now"] = { ...view, tracks: [{ ...view.tracks[0]!, columns: { ...view.tracks[0]!.columns, review: [none, unsafe] } }] };
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    render(<App />);
    for (const ref of ["o/r#5", "o/r#6"]) {
      fireEvent.click(await screen.findByRole("button", { name: `Actions for ${ref}` }));
      const item = within(screen.getByRole("menu", { name: `Actions for ${ref}` })).getByRole("menuitem", { name: "Open PR" });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(item);
      fireEvent.keyDown(screen.getByRole("menu", { name: `Actions for ${ref}` }), { key: "Escape" });
    }
    expect(opened).not.toHaveBeenCalled();
    opened.mockRestore();
  });

  it("peeks at a session at once, and stops a worker keeping its worktree", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    routes["POST /api/sessions/peek"] = { command: "klyro session peek klyro-worker-o-r-3 --lines 40", text: "The last 40 lines.", screen: "> Do you want to proceed?\n 1. Yes\n 2. No" };
    routes["POST /api/sessions/stop"] = { command: "klyro session stop klyro-worker-o-r-3 --keep-worktree", text: "Stopped klyro-worker-o-r-3." };
    render(<App />);
    const peekButton = await screen.findByRole("button", { name: "Peek at klyro-worker-o-r-3" });
    await act(async () => fireEvent.click(peekButton));
    const peek = screen.getByRole("dialog");
    expect(await within(peek).findByText(/Do you want to proceed\?/)).toBeTruthy();
    expect(posted("/api/sessions/peek")).toEqual({ session: "klyro-worker-o-r-3", lines: 40 });
    fireEvent.click(within(peek).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: "Stop klyro-worker-o-r-3" }));
    const stop = screen.getByRole("dialog");
    fireEvent.click(within(stop).getByLabelText("Keep the worktree and branch for a later start"));
    expect(within(stop).getByText("klyro session stop klyro-worker-o-r-3 --keep-worktree")).toBeTruthy();
    await act(async () => fireEvent.click(within(stop).getByRole("button", { name: "Stop" })));
    expect(posted("/api/sessions/stop")).toEqual({ session: "klyro-worker-o-r-3", keepWorktree: true, force: false });
  });

  it("shows what the runner would claim before it runs it", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    routes["POST /api/jobs/runner"] = (body: unknown) =>
      (body as { peek: boolean }).peek
        ? { command: "klyro runner --peek", text: "What the runner would claim now; nothing changed.", lines: ["CLAIMABLE o/r#2 o/r#1"] }
        : { command: "klyro runner", text: "The runner ran.", lines: ["claimed o/r#2"] };
    render(<App />);
    const runButton = await screen.findByRole("button", { name: "Run runner" });
    await act(async () => fireEvent.click(runButton));
    const dialog = screen.getByRole("dialog");
    expect(await within(dialog).findByText("CLAIMABLE o/r#2 o/r#1")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/api/jobs/runner").map((c) => c.body)).toEqual([{ peek: true }]);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Run runner now" })));
    expect(await within(dialog).findByText("claimed o/r#2")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/api/jobs/runner").map((c) => c.body)).toEqual([{ peek: true }, { peek: false }]);
  });
});

describe("a ticket's priority on the Now page", () => {
  type Card = NowView["tracks"][number]["columns"]["new"][number];
  const board = (columns: Partial<NowView["tracks"][number]["columns"]>) =>
    nowView({ tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: false, fresh: true, columns: { ...empty, ...columns } }] });
  const cardOf = async (n: number) => (await screen.findByText(`#${n}`)).closest(".now-ticket") as HTMLElement;
  const openMenu = async (n: number) => {
    fireEvent.click(within(await cardOf(n)).getByRole("button", { name: `Actions for o/r#${n}` }));
  };
  const item = (name: string) => screen.queryByRole("menuitem", { name });

  it("flags a prioritized card, offers each card its own action, and shows the new state after it", async () => {
    at("/board");
    let urgent = false;
    routes["GET /api/now"] = () => board({ new: [{ ...card(2), urgent }], ready: [{ ...card(3), urgent: true }] });
    routes["POST /api/tickets/priority"] = (body: { on: boolean }) => {
      urgent = body.on;
      return { command: `klyro ticket priority o/r#2 ${body.on ? "on" : "off"}`, text: "Done." };
    };
    render(<App />);
    expect(within(await cardOf(3)).getByText("Prioritized")).toBeTruthy();
    expect(within(await cardOf(2)).queryByText("Prioritized")).toBeNull();
    await openMenu(2);
    expect(item("Remove priority")).toBeNull();
    fireEvent.click(item("Prioritize") as HTMLElement);
    let dialog = screen.getByRole("dialog", { name: "Prioritize o/r#2?" });
    expect(within(dialog).getByText("klyro ticket priority o/r#2 on")).toBeTruthy();
    expect(dialog.textContent).not.toContain("cannot");
    fireEvent.click(within(dialog).getByRole("button", { name: "Prioritize" }));
    expect(await within(dialog).findByText("Done.")).toBeTruthy();
    expect(posted("/api/tickets/priority")).toEqual({ issue: "o/r#2", on: true });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await vi.waitFor(async () => expect(within(await cardOf(2)).getByText("Prioritized")).toBeTruthy());

    calls = [];
    await openMenu(2);
    expect(item("Prioritize")).toBeNull();
    fireEvent.click(item("Remove priority") as HTMLElement);
    dialog = screen.getByRole("dialog", { name: "Remove the priority of o/r#2?" });
    expect(within(dialog).getByText("klyro ticket priority o/r#2 off")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove priority" }));
    expect(await within(dialog).findByText("Done.")).toBeTruthy();
    expect(posted("/api/tickets/priority")).toEqual({ issue: "o/r#2", on: false });
  });

  it("works on a board headed by the track's short name, after a rename", async () => {
    at("/board");
    let name = "Portal";
    routes["GET /api/now"] = board({ new: [card(2)] });
    routes["GET /api/tracks/names"] = () => ({ names: [{ ref: "o/r#1", name, set: true }] });
    routes["POST /api/tracks/name"] = (body: { name: string }) => {
      name = body.name;
      return { command: "klyro track name o/r#1 Web", text: "Renamed." };
    };
    routes["POST /api/tickets/priority"] = { command: "klyro ticket priority o/r#2 on", text: "Done." };
    render(<App />);
    const lane = await screen.findByRole("article", { name: "Track o/r#1" });
    expect(await within(lane).findByRole("link", { name: "Portal" })).toBeTruthy();
    fireEvent.click(within(lane).getByRole("button", { name: "Rename" }));
    let dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Short name"), { target: { value: "Web" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
    expect(await within(dialog).findByText("Renamed.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(await within(lane).findByRole("link", { name: "Web" })).toBeTruthy();
    await openMenu(2);
    fireEvent.click(item("Prioritize") as HTMLElement);
    dialog = screen.getByRole("dialog", { name: "Prioritize o/r#2?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Prioritize" }));
    expect(await within(dialog).findByText("Done.")).toBeTruthy();
    expect(posted("/api/tickets/priority")).toEqual({ issue: "o/r#2", on: true });
  });

  it("names the open blockers of a card in any column, and says nothing of blockers for a label problem", async () => {
    at("/board");
    const blocked: Card = { ...card(2), blockers: { open: ["o/r#8"], unread: 1 } };
    routes["GET /api/now"] = board({ new: [blocked], ready: [{ ...card(3), blocked: true, problem: "two status labels" }] });
    render(<App />);
    await openMenu(2);
    fireEvent.click(item("Prioritize") as HTMLElement);
    let dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("It cannot start before o/r#8 close. It also has 1 blocker Klyro cannot read.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await openMenu(3);
    fireEvent.click(item("Prioritize") as HTMLElement);
    dialog = screen.getByRole("dialog");
    expect(dialog.textContent).not.toMatch(/cannot start|blocker/);
  });

  it("offers a closed card nothing, and an open one marked done its action", async () => {
    at("/board");
    routes["GET /api/now"] = board({ done: [{ ...card(5), closed: true }, card(6)] });
    render(<App />);
    expect(within(await cardOf(5)).queryByText("Prioritized")).toBeNull();
    await openMenu(5);
    expect(item("Open issue")).toBeTruthy();
    expect(item("Prioritize")).toBeNull();
    expect(item("Remove priority")).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await openMenu(6);
    expect(item("Prioritize")).toBeTruthy();
  });

  it("shows a prioritized sixth card of a column that shows five, before the others", async () => {
    at("/board");
    const working: Card[] = [10, 11, 12, 13, 14].map((n) => ({ ...card(n), problem: "two status labels" }));
    routes["GET /api/now"] = board({ working: [...working, { ...card(15), urgent: true }], done: [{ ...card(20), urgent: true }, ...[21, 22, 23, 24, 25].map(card)] });
    render(<App />);
    const shown = async (name: string) => [...(await screen.findByRole("region", { name })).querySelectorAll(".now-ticket-ref")].map((e) => e.textContent);
    expect(await shown("working, 6")).toEqual(["#15", "#10", "#11", "#12", "#13"]);
    expect(await shown("done, 6")).toEqual(["#20", "#25", "#24", "#23", "#22"]);
  });
});

describe("away mode at the foot of the navigation", () => {
  it("shows away mode and the away hours, and turns it on", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    let on = false;
    routes["GET /api/away"] = () => ({ away: on, ...(on ? { why: "flag", since: "2026-12-10T12:00:00Z" } : {}), hours: { start: "23:00", end: "07:00" }, timeZone: "Europe/Sofia" });
    routes["POST /api/away"] = (body: unknown) => {
      on = (body as { on: boolean }).on;
      return { command: `klyro away ${on ? "on" : "off"}`, away: { away: on, hours: null, timeZone: "UTC" } };
    };
    render(<App />);
    expect(await screen.findByText("Away is off")).toBeTruthy();
    expect(screen.getByText("away hours 23:00–07:00 Europe/Sofia")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("klyro away on")).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" })));
    expect(posted("/api/away")).toEqual({ on: true });
    expect(await screen.findByText("Away is on")).toBeTruthy();
  });

  it("offers to keep away mode on after the hours while the away hours hold it on", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    routes["GET /api/away"] = { away: true, why: "hours", hours: { start: "23:00", end: "07:00" }, timeZone: "Europe/Sofia" };
    routes["POST /api/away"] = { command: "klyro away on", away: { away: true, why: "flag", hours: null, timeZone: "UTC" } };
    render(<App />);
    expect(await screen.findByText("Away is on (away hours)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep on" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Keep away mode on after the away hours?")).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Keep on" })));
    expect(posted("/api/away")).toEqual({ on: true });
  });
});

describe("decisions", () => {
  it("withdraws an open decision with a reason", async () => {
    at("/inbox");
    routes["GET /api/decisions"] = {
      decisions: [
        {
          decision: {
            status: "open",
            postedAt: "2026-12-10T10:00:00Z",
            digest: "d",
            posted: { id: "cache", track: "o/r#1", session: "m", question: "Question cache?", why: "w", evidence: [], options: [], recommended: "x", recommendedBecause: "b", meanwhile: "m", important: false },
          },
          needsSignature: false,
          signature: { state: "unsigned" },
          settled: false,
        },
      ],
      passkey: true,
    };
    routes["POST /api/decisions/cache/withdraw"] = { command: "klyro decision withdraw cache --reason 'not needed'", text: "Withdrew cache." };
    render(<App />);
    const decision = await screen.findByRole("article", { name: "Question cache?" });
    fireEvent.click(within(decision).getByRole("button", { name: "Withdraw" }));
    const dialog = screen.getByRole("dialog");
    expect((within(dialog).getByRole("button", { name: "Withdraw" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("Why it is no longer needed"), { target: { value: "not needed" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Withdraw" })));
    expect(posted("/api/decisions/cache/withdraw")).toEqual({ reason: "not needed" });
    expect(await within(dialog).findByText("Withdrew cache.")).toBeTruthy();
  });
});

describe("sessions", () => {
  it("is a view on the localhost page too, and offers no actions over Tailscale", async () => {
    at("/sessions");
    routes["GET /api/sessions"] = { sessions: [worker] };
    const { unmount } = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "o/r#3 Running" }));
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /^Sessions/ }).getAttribute("aria-current")).toBe("page");
    unmount();
    render(<App remote />);
    expect(await screen.findByRole("heading", { name: "o/r#3", level: 2 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
});

describe("live updates", () => {
  it("reloads the view when the event stream reports a change, sending the X-Klyro header", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    stream = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            // The stream stays open, as the server's does.
            controller.enqueue(new TextEncoder().encode("retry: 5000\n\n: ping\n\nid: 3\nevent: decision\ndata: {\"type\":\"decision\"}\n\n"));
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
      );
    render(<App />);
    await screen.findByRole("article", { name: "Track o/r#1" });
    await vi.waitFor(() => expect(calls.filter((c) => c.path === "/api/now").length).toBeGreaterThanOrEqual(2));
    const events = calls.find((c) => c.path === "/api/events");
    expect(events?.headers["X-Klyro"]).toBe("1");
  });
});
