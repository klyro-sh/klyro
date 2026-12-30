// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://localhost:6767/"}
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NowView, SessionRow } from "../../src/web/shared";
import { App } from "./App";
import { changed } from "./live";
import { options } from "./test-board";
import { dismissed, removePasskey, stubPasskey } from "./test-passkey";
import { choose, chosen } from "./test-select";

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
    const given = typeof answer === "function" ? (answer as (b: unknown) => unknown)(body) : answer;
    return given instanceof Response ? given : new Response(JSON.stringify(given), { status: 200 });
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

/** Opens ticket n, titled Tn, from its card, and gives its panel. */
async function openTicket(n: number): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: (name) => name.startsWith(`T${n} `) }));
  return screen.getByRole("complementary", { name: `T${n}` });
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
    routes["GET /api/admin/config"] = { passkey: false };
    render(<App />);
    const need = await opened("o/r#4 waits for your merge approval: T4");
    await act(async () => fireEvent.click(within(need).getByRole("button", { name: "Approve merge" })));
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

describe("owner actions on the Board", () => {
  it("adds a track from its dialog, starts a track's manager and says how to answer the trust prompt", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    routes["POST /api/tracks/add"] = { command: "klyro track add o/r#9", text: "Added o/r#9 as a track." };
    routes["POST /api/sessions/start"] = { command: "klyro session start manager o/r#1", text: "Started klyro-manager-o-r-1-abc.", session: "klyro-manager-o-r-1-abc" };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a track" }));
    const add = screen.getByRole("dialog", { name: "Add a track" });
    fireEvent.change(within(add).getByLabelText("Issue"), { target: { value: "o/r#9" } });
    expect(within(add).getByText("klyro track add o/r#9")).toBeTruthy();
    await act(async () => fireEvent.click(within(add).getByRole("button", { name: "Add track" })));
    expect(posted("/api/tracks/add")).toEqual({ issue: "o/r#9" });
    expect(await within(add).findByText("Added o/r#9 as a track.")).toBeTruthy();
    fireEvent.click(within(add).getByRole("button", { name: "Close" }));

    const lane = await screen.findByRole("article", { name: "o/r#1" });
    expect(within(lane).getByText("no manager running")).toBeTruthy();
    fireEvent.click(options("o/r#1").getByRole("menuitem", { name: "Start manager" }));
    const start = screen.getByRole("dialog");
    await act(async () => fireEvent.click(within(start).getByRole("button", { name: "Start manager" })));
    expect(posted("/api/sessions/start")).toEqual({ role: "manager", issue: "o/r#1" });
    expect((await within(start).findByRole("link", { name: "Open the terminal" })).getAttribute("href")).toBe("/sessions?session=klyro-manager-o-r-1-abc");
  });

  it("sets a ticket's status and starts its worker beside the board", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    routes["POST /api/tickets/status"] = { command: "klyro ticket status o/r#2 held", text: "o/r#2 is now held." };
    render(<App />);
    const panel = await openTicket(2);
    expect(within(panel).queryByRole("button", { name: "Restart worker" })).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Change" }));
    const dialog = screen.getByRole("dialog");
    // The choice starts at the ticket's own status.
    expect(chosen(within(dialog).getByLabelText("Status"))).toBe("ready");
    choose(within(dialog).getByLabelText("Status"), "held");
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
    fireEvent.click(within(await openTicket(2)).getByRole("button", { name: "Start worker" }));
    const claim = screen.getByRole("dialog");
    expect(within(claim).getByText("klyro runner --ticket o/r#2")).toBeTruthy();
    await act(async () => fireEvent.click(within(claim).getByRole("button", { name: "Claim and start" })));
    expect(posted("/api/tickets/claim")).toEqual({ issue: "o/r#2" });
    // The trust prompt is never a dead end: the page's terminal, or the command to copy.
    expect(await within(claim).findByText("klyro session attach klyro-worker-o-r-2-abc")).toBeTruthy();
    fireEvent.click(within(claim).getByRole("button", { name: "Close" }));

    const panel = await openTicket(6);
    expect(within(panel).queryByRole("button", { name: "Start worker" })).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Restart worker" }));
    const restart = screen.getByRole("dialog");
    await act(async () => fireEvent.click(within(restart).getByRole("button", { name: "Start worker" })));
    expect(posted("/api/sessions/start")).toEqual({ role: "worker", issue: "o/r#6", track: "o/r#1" });
  });

  it("closes the action dialog on Escape and gives focus back", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    render(<App />);
    const set = within(await openTicket(2)).getByRole("button", { name: "Change" });
    set.focus();
    fireEvent.click(set);
    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(set);
    expect(screen.getByRole("complementary", { name: "T2" })).toBeTruthy();
  });

  it("shows what the runner would claim before it runs it", async () => {
    at("/board");
    routes["GET /api/now"] = nowView();
    routes["POST /api/jobs/runner"] = (body: unknown) =>
      (body as { peek: boolean }).peek
        ? { command: "klyro runner --peek", text: "What the runner would claim now; nothing changed.", lines: ["CLAIMABLE o/r#2 o/r#1"] }
        : { command: "klyro runner", text: "The runner ran.", lines: ["claimed o/r#2"] };
    render(<App />);
    const runButton = await screen.findByRole("button", { name: "Start ready tickets" });
    await act(async () => fireEvent.click(runButton));
    const dialog = screen.getByRole("dialog", { name: "Start ready tickets now" });
    expect(within(dialog).getByText("First, what Klyro would start now. Running it restarts sessions that a reboot ended, claims those tickets and starts their workers. Klyro calls this job the runner.")).toBeTruthy();
    expect(within(dialog).getByText("klyro runner")).toBeTruthy();
    expect(await within(dialog).findByText("CLAIMABLE o/r#2 o/r#1")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/api/jobs/runner").map((c) => c.body)).toEqual([{ peek: true }]);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Start them now" })));
    expect(await within(dialog).findByText("claimed o/r#2")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/api/jobs/runner").map((c) => c.body)).toEqual([{ peek: true }, { peek: false }]);
  });
});

describe("a ticket's priority on the Board", () => {
  type Card = NowView["tracks"][number]["columns"]["new"][number];
  const board = (columns: Partial<NowView["tracks"][number]["columns"]>) =>
    nowView({ tracks: [{ ref: "o/r#1", title: "Cache work", url: "https://github.com/o/r/issues/1", paused: false, requireSignature: false, fresh: true, columns: { ...empty, ...columns } }] });
  const cardOf = (n: number) => screen.findByRole("button", { name: (name) => name.startsWith(`T${n} `) });
  const item = (name: string) => screen.queryByRole("button", { name });

  it("says that a card is prioritized, offers each ticket its own action, and shows the new state after it", async () => {
    at("/board");
    let urgent = false;
    routes["GET /api/now"] = () => board({ new: [{ ...card(2), urgent }], ready: [{ ...card(3), urgent: true }] });
    routes["POST /api/tickets/priority"] = (body: { on: boolean }) => {
      urgent = body.on;
      return { command: `klyro ticket priority o/r#2 ${body.on ? "on" : "off"}`, text: "Done." };
    };
    render(<App />);
    expect((await cardOf(3)).textContent).toBe("T3 Prioritized, Ready Issue #3");
    expect((await cardOf(2)).textContent).toBe("T2 Needs a brief Issue #2");
    await openTicket(2);
    expect(item("Remove priority")).toBeNull();
    fireEvent.click(item("Prioritize") as HTMLElement);
    let dialog = screen.getByRole("dialog", { name: "Prioritize o/r#2?" });
    expect(within(dialog).getByText("klyro ticket priority o/r#2 on")).toBeTruthy();
    expect(dialog.textContent).not.toContain("cannot");
    fireEvent.click(within(dialog).getByRole("button", { name: "Prioritize" }));
    expect(await within(dialog).findByText("Done.")).toBeTruthy();
    expect(posted("/api/tickets/priority")).toEqual({ issue: "o/r#2", on: true });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await vi.waitFor(async () => expect((await cardOf(2)).textContent).toBe("T2 Prioritized, Needs a brief Issue #2"));

    calls = [];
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
    const lane = await screen.findByRole("article");
    expect(await within(lane).findByRole("link", { name: "Portal" })).toBeTruthy();
    fireEvent.click(options("Portal").getByRole("menuitem", { name: "Rename" }));
    let dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Short name"), { target: { value: "Web" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename" }));
    expect(await within(dialog).findByText("Renamed.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(await within(lane).findByRole("link", { name: "Web" })).toBeTruthy();
    await openTicket(2);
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
    fireEvent.click(await screen.findByRole("button", { name: "2 blocked" }));
    await openTicket(2);
    fireEvent.click(item("Prioritize") as HTMLElement);
    let dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("It cannot start before o/r#8 close. It also has 1 blocker Klyro cannot read.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await openTicket(3);
    fireEvent.click(item("Prioritize") as HTMLElement);
    dialog = screen.getByRole("dialog");
    expect(dialog.textContent).not.toMatch(/cannot start|blocker/);
  });

  it("offers a closed card nothing, and an open one marked done its action", async () => {
    at("/board");
    routes["GET /api/now"] = board({ done: [{ ...card(5), closed: true }, card(6)] });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "2 done" }));
    expect((await cardOf(5)).textContent).toBe("T5 Done Issue #5");
    await openTicket(5);
    expect(item("Change")).toBeTruthy();
    expect(item("Prioritize")).toBeNull();
    expect(item("Remove priority")).toBeNull();
    await openTicket(6);
    expect(item("Prioritize")).toBeTruthy();
  });

  it("shows a prioritized sixth card of a column that shows five, before the others", async () => {
    at("/board");
    const working: Card[] = [10, 11, 12, 13, 14].map((n) => ({ ...card(n), problem: "two status labels" }));
    routes["GET /api/now"] = board({ working: [...working, { ...card(15), urgent: true }], done: [{ ...card(20), urgent: true }, ...[21, 22, 23, 24, 25].map(card)] });
    render(<App />);
    const shown = async (name: string) => [...(await screen.findByRole("region", { name })).querySelectorAll(".now-ticket")].map((e) => e.getAttribute("title"));
    expect(await shown("Building, o/r#1")).toEqual(["o/r#15", "o/r#10", "o/r#11", "o/r#12", "o/r#13"]);
    fireEvent.click(screen.getByRole("button", { name: "6 done" }));
    expect(await shown("Shipped, o/r#1")).toEqual(["o/r#20", "o/r#25", "o/r#24", "o/r#23", "o/r#22", "o/r#21"]);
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

describe.each([
  ["the localhost page", false, "/api/admin/sign"],
  ["the Tailscale page", true, "/api/sign/challenge"],
] as const)("approving a merge on %s", (_name, remote, challenge) => {
  const TEXT = "o/r#4 waits for your merge approval: T4";
  const SIGNS = "Your passkey signs this approval.";
  let prompt: ReturnType<typeof stubPasskey>["get"];
  const sent = () => calls.filter((c) => c.method === "POST").map(({ path, body }) => ({ path, body }));
  const error = (status: number, text: string) => new Response(JSON.stringify({ error: text }), { status });

  beforeEach(() => {
    prompt = stubPasskey().get;
    at("/inbox");
    // The page's own passkey says the opposite of the Mac's in each test that has one.
    routes = {
      "GET /api/decisions": { decisions: [], passkey: true, ...(remote ? { remote, full: true } : {}) },
      "GET /api/now": nowView({ needsYou: [{ kind: "held", text: TEXT, link: "/inbox", actions: [{ id: "approve-merge", label: "Approve merge", issue: "o/r#4" }] }] }),
      "GET /api/admin/config": { passkey: true },
      [`POST ${challenge}`]: { challenge: "abc" },
      "POST /api/tickets/approve-merge": { command: "klyro ticket approve-merge o/r#4", text: "Approved o/r#4 at abc1234." },
    };
  });
  afterEach(removePasskey);

  /** Opens the button's dialog. */
  const ask = async () => {
    render(<App remote={remote} />);
    const need = (await screen.findByText(TEXT, { selector: "article h2" })).closest("article") as HTMLElement;
    const press = await within(need).findByRole("button", { name: "Approve merge" });
    await act(async () => fireEvent.click(press));
    return within(screen.getByRole("dialog"));
  };
  const approve = async (dialog: Awaited<ReturnType<typeof ask>>) => act(async () => fireEvent.click(dialog.getByRole("button", { name: "Approve merge" })));

  it("asks for the challenge, then the passkey, then sends the assertion", async () => {
    const dialog = await ask();
    expect(dialog.getByText(SIGNS)).toBeTruthy();
    expect(sent()).toEqual([]);
    await approve(dialog);
    expect(await dialog.findByText("Approved o/r#4 at abc1234.")).toBeTruthy();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual([
      { path: challenge, body: { action: { kind: "approve-merge", issue: "o/r#4" } } },
      { path: "/api/tickets/approve-merge", body: { issue: "o/r#4", assertion: { id: "fake-assertion" } } },
    ]);
  });

  it("sends the request alone, with no prompt, while the Mac has no passkey", async () => {
    routes["GET /api/admin/config"] = { passkey: false };
    const dialog = await ask();
    expect(dialog.queryByText(SIGNS)).toBeNull();
    await approve(dialog);
    expect(sent()).toEqual([{ path: "/api/tickets/approve-merge", body: { issue: "o/r#4" } }]);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("says that nothing was approved after a cancelled prompt and a refusal, and keeps the item", async () => {
    prompt.mockRejectedValueOnce(dismissed());
    const cancelled = await ask();
    await approve(cancelled);
    expect(await cancelled.findByText(/Nothing was approved: The operation/)).toBeTruthy();
    expect(sent().map((c) => c.path)).toEqual([challenge]);
    fireEvent.click(cancelled.getByRole("button", { name: "Close" }));
    expect(screen.getByText(TEXT, { selector: "article h2" })).toBeTruthy();
    cleanup();

    routes["POST /api/tickets/approve-merge"] = () => error(403, "the signature is for another change");
    const refused = await ask();
    await approve(refused);
    expect(await refused.findByText("Result: Nothing was approved: the signature is for another change")).toBeTruthy();
  });

  it("does not claim that nothing was approved when the server failed after it was asked", async () => {
    routes["POST /api/tickets/approve-merge"] = () => error(500, "internal error");
    const dialog = await ask();
    await approve(dialog);
    expect(await dialog.findByText("Result: It is not clear whether the merge was approved: internal error")).toBeTruthy();
  });

  it.each([
    ["fails", () => error(500, "internal error")],
    ["is not Klyro's", () => ({})],
  ])("sends nothing and says so when the read of the config %s", async (_why, answer) => {
    routes["GET /api/admin/config"] = answer;
    const dialog = await ask();
    expect(await dialog.findByText(/Nothing was approved: /)).toBeTruthy();
    expect(dialog.queryByRole("button", { name: "Approve merge" })).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("cannot be run before the config is read", async () => {
    let answer: (r: Response) => void = () => {};
    routes["GET /api/admin/config"] = undefined;
    const plain = fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => (path === "/api/admin/config" ? new Promise<Response>((resolve) => (answer = resolve)) : plain(path, init)));
    const dialog = await ask();
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Approve merge" }).disabled).toBe(true);
    expect(dialog.queryByText(SIGNS)).toBeNull();
    await act(async () => answer(new Response(JSON.stringify({ passkey: true }))));
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Approve merge" }).disabled).toBe(false);
    expect(dialog.getByText(SIGNS)).toBeTruthy();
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
          signOnPage: false,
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
  it("shows an ended session's last lines at once, and stops a worker keeping its worktree", async () => {
    at("/sessions");
    routes["GET /api/sessions"] = { sessions: [{ ...worker, state: "exited" }] };
    routes["POST /api/sessions/peek"] = { command: "klyro session peek klyro-worker-o-r-3 --lines 40", text: "The last 40 lines.", screen: "> Do you want to proceed?\n 1. Yes\n 2. No" };
    routes["POST /api/sessions/stop"] = { command: "klyro session stop klyro-worker-o-r-3 --keep-worktree", text: "Stopped klyro-worker-o-r-3." };
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "o/r#3 Ended" }));
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Show the last lines" })));
    const peek = screen.getByRole("dialog");
    expect(await within(peek).findByText(/Do you want to proceed\?/)).toBeTruthy();
    expect(posted("/api/sessions/peek")).toEqual({ session: "klyro-worker-o-r-3", lines: 40 });
    fireEvent.click(within(peek).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    const stop = screen.getByRole("dialog");
    fireEvent.click(within(stop).getByLabelText("Keep the worktree and branch for a later start"));
    expect(within(stop).getByText("klyro session stop klyro-worker-o-r-3 --keep-worktree")).toBeTruthy();
    await act(async () => fireEvent.click(within(stop).getByRole("button", { name: "Stop session" })));
    expect(posted("/api/sessions/stop")).toEqual({ session: "klyro-worker-o-r-3", keepWorktree: true, force: false });
  });

  it("is a view on the localhost page too, and offers no actions over Tailscale", async () => {
    at("/sessions");
    routes["GET /api/sessions"] = { sessions: [worker] };
    const { unmount } = render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "o/r#3 Running" }));
    expect(screen.getByRole("button", { name: "Stop session" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /^Sessions/ }).getAttribute("aria-current")).toBe("page");
    unmount();
    render(<App remote />);
    expect(await screen.findByRole("heading", { name: "o/r#3", level: 2 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop session" })).toBeNull();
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
    await screen.findByRole("article", { name: "o/r#1" });
    await vi.waitFor(() => expect(calls.filter((c) => c.path === "/api/now").length).toBeGreaterThanOrEqual(2));
    const events = calls.find((c) => c.path === "/api/events");
    expect(events?.headers["X-Klyro"]).toBe("1");
  });
});

describe.each([["the localhost page", false], ["the Tailscale page", true]] as const)("putting off the release reminder on %s", (_name, remote) => {
  const TITLE = "Time to cut a release?";
  const TEXT = "A security fix is in no release yet: pull request #12.";
  const commit = "a".repeat(40);

  const show = async (answer: () => unknown) => {
    at("/inbox");
    routes = {
      "GET /api/decisions": { decisions: [], passkey: true, ...(remote ? { remote, full: true } : {}) },
      "POST /api/updates/release-not-now": answer,
      "GET /api/now": () => nowView({ needsYou: open ? [{ kind: "release", id: "release:o/r", label: "Release", title: TITLE, text: TEXT, link: "/system?tab=updates", actions: [{ id: "release-not-now", label: "Not now", commit }] }] : [] }),
    };
    render(<App remote={remote} />);
    const need = (await screen.findByText(TITLE, { selector: "article h2" })).closest("article") as HTMLElement;
    expect(within(need).getByText(TEXT)).toBeTruthy();
    expect((await within(need).findByRole("link", { name: "Open Updates" })).getAttribute("href")).toBe("/system?tab=updates");
    await act(async () => fireEvent.click(await within(need).findByRole("button", { name: "Not now" })));
    const dialog = within(screen.getByRole("dialog"));
    expect([dialog.queryByText(/Runs:/), dialog.queryByText("Your passkey signs this.")]).toEqual([null, null]);
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Not now" })));
    return dialog;
  };
  let open = true;
  beforeEach(() => void (open = true));

  it("sends the commit the page showed, unsigned, and the item goes", async () => {
    const dialog = await show(() => ((open = false), { until: "2026-12-17T12:00:00.000Z" }));
    expect(await dialog.findByText("Hidden for 7 days, or until a security fix is merged.")).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST").map(({ path, body }) => ({ path, body }))).toEqual([{ path: "/api/updates/release-not-now", body: { commit } }]);
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Not now" })).toBeNull());
  });

  it("shows why it was refused", async () => {
    const dialog = await show(() => new Response(JSON.stringify({ error: "the reminder changed since the page showed it" }), { status: 409 }));
    expect(await dialog.findByText(/the reminder changed since the page showed it/)).toBeTruthy();
  });
});

describe("settling a misuse of a secret", () => {
  const TITLE = "Did the worker on A ticket misuse a secret?";
  const session = "klyro-worker-o-r-2-0a1b2c";
  const PATH = "/api/secrets/misuse/settle";
  const FIRST_SEEN = "2026-12-10T12:00:00.000Z 1";
  let seen: string | undefined;
  beforeEach(() => void (seen = FIRST_SEEN));
  const show = async (remote: boolean, full: boolean, answer: () => unknown = () => ({})) => {
    at("/inbox");
    routes = {
      "GET /api/decisions": { decisions: [], passkey: true, ...(remote ? { remote, full } : {}) },
      [`POST ${PATH}`]: answer,
      "GET /api/now": () => nowView({ needsYou: seen === undefined ? [] : [{ kind: "session", id: `misuse:${session}`, label: "Secret misuse", title: TITLE, text: "Stopped.", actions: [{ id: "settle-misuse", label: "Settle", session, seen }] }] }),
    };
    render(<App remote={remote} />);
    return within((await screen.findByText(TITLE, { selector: "article h2" })).closest("article") as HTMLElement);
  };
  const press = async (where: Pick<typeof screen, "findByRole">) => {
    const button = await where.findByRole("button", { name: "Settle" });
    await act(async () => void fireEvent.click(button));
  };
  const posts = () => calls.filter((c) => c.method === "POST").map(({ path, body }) => ({ path, body }));
  const reads = () => calls.filter((c) => c.path === "/api/now").length;

  it.each([false, true])("asks first, then sends the item's session and seen, and the item goes (over Tailscale: %s)", async (remote) => {
    await press(await show(remote, true, () => ((seen = undefined), { command: `klyro secret misuse settle ${session}`, text: "Settled." })));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(/^The item goes away. Nothing changes for the worker, and a new misuse makes a new item. .* also what this item does not show.$/)).toBeTruthy();
    expect(dialog.getByText(`klyro secret misuse settle ${session}`)).toBeTruthy();
    expect(posts()).toEqual([]);
    await press(dialog);
    expect(await dialog.findByText("Settled.")).toBeTruthy();
    expect(posts()).toEqual([{ path: PATH, body: { session, seen: FIRST_SEEN } }]);
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    expect(await screen.findByText("This no longer needs you.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Settle" })).toBeNull();
  });

  it("after a 409 shows why and no way to send the old one again, reads the item again, and a second try sends its new seen", async () => {
    const newer = "2026-12-10T12:00:00.000Z 2";
    await press(await show(false, false, () => ((seen = newer), new Response(JSON.stringify({ error: `There are new misuses of ${session}; look again.` }), { status: 409 }))));
    const dialog = within(screen.getByRole("dialog"));
    const before = reads();
    await press(dialog);
    expect(await dialog.findByText(/There are new misuses of .*; look again\./)).toBeTruthy();
    expect(dialog.queryByRole("button", { name: "Settle" })).toBeNull();
    await act(async () => void fireEvent.click(dialog.getByRole("button", { name: "Close" })));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await act(async () => {});
    await press(within(screen.getByText(TITLE, { selector: "article h2" }).closest("article") as HTMLElement));
    await press(within(screen.getByRole("dialog")));
    expect(posts().map(({ body }) => body)).toEqual([{ session, seen: FIRST_SEEN }, { session, seen: newer }]);
  });

  it("shows no Settle over Tailscale while remote.full is off", async () => {
    const need = await show(true, false);
    await act(async () => {});
    expect(need.queryByRole("button", { name: "Settle" })).toBeNull();
  });
});

describe("settling an edit of an approved section", () => {
  const TITLE = "Did you make the changes to the approved section of o/r#2?";
  const PATH = "/api/drafts/dr-0a1b2c3d/changes/settle";
  let open: boolean;
  const show = async (remote: boolean, full: boolean) => {
    open = true;
    at("/inbox");
    routes = {
      "GET /api/decisions": { decisions: [], passkey: true, ...(remote ? { remote, full } : {}) },
      [`POST ${PATH}`]: () => ((open = false), { command: "klyro draft settle dr-0a1b2c3d 2", text: "Settled." }),
      "GET /api/now": () => nowView({ needsYou: open ? [{ kind: "ticket", id: "section-edit:dr-0a1b2c3d:2", label: "Section edit", title: TITLE, text: "Changed.", actions: [{ id: "settle-section-edit", label: "Settle", issue: "o/r#2", draft: "dr-0a1b2c3d", number: 2 }] }] : [] }),
    };
    render(<App remote={remote} />);
    return within((await screen.findByText(TITLE, { selector: "article h2" })).closest("article") as HTMLElement);
  };

  it("says what settling does and what to do first, names the command, and the item goes without a reload", async () => {
    fireEvent.click(await (await show(false, false)).findByRole("button", { name: "Settle" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("The item goes away, and a later edit makes a new one. It approves nothing. If an edit was not yours, first stop the ticket's worker if one runs and put the approved text back on GitHub.")).toBeTruthy();
    expect(dialog.getByText("klyro draft settle dr-0a1b2c3d 2")).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
    fireEvent.click(dialog.getByRole("button", { name: "Settle" }));
    expect(await dialog.findByText("Settled.")).toBeTruthy();
    expect(calls.filter((c) => c.method === "POST").map(({ path, body }) => ({ path, body }))).toEqual([{ path: PATH, body: { number: 2 } }]);
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    expect(await screen.findByText("This no longer needs you.")).toBeTruthy();
  });

  it("goes from an open Inbox on the live event of a settling in the terminal", async () => {
    await show(false, false);
    open = false;
    await act(async () => changed(false, "drafts"));
    expect(await screen.findByText("This no longer needs you.")).toBeTruthy();
  });

  it("shows no Settle over Tailscale while remote.full is off", async () => {
    const need = await show(true, false);
    await act(async () => {});
    expect(need.queryByRole("button", { name: "Settle" })).toBeNull();
  });
});

describe.each([
  ["the localhost page", false, "/api/admin/sign"],
  ["the Tailscale page", true, "/api/sign/challenge"],
] as const)("confirming a new device or client on %s", (_name, remote, challenge) => {
  const ID = "0f0f0f0f-1111-4222-8333-444444444444";
  const TITLE = "Did you sign in on a new browser?";
  let prompt: ReturnType<typeof stubPasskey>["get"];
  let open: boolean;
  const sent = () => calls.filter((c) => c.method === "POST").map(({ path, body }) => ({ path, body }));
  const error = (status: number, text: string) => new Response(JSON.stringify({ error: text }), { status });

  beforeEach(() => {
    prompt = stubPasskey().get;
    open = true;
    at("/inbox");
  });
  afterEach(removePasskey);

  const ask = async (kind: "device" | "client" = "device") => {
    const notice = `${kind}:${ID}`;
    routes = {
      "GET /api/decisions": { decisions: [], passkey: true, ...(remote ? { remote, full: true } : {}) },
      "GET /api/admin/config": { passkey: true },
      [`POST ${challenge}`]: { challenge: "abc" },
      "POST /api/admin/devices": () => ((open = false), { devices: [], clients: [] }),
      ...routes,
      "GET /api/now": () => nowView({ needsYou: open ? [{ kind: "access", id: notice, label: "New device", title: TITLE, text: "It was added.", link: "/settings?section=access", actions: [{ id: "settle-notice", label: "It was me", notice }] }] : [] }),
    };
    render(<App remote={remote} />);
    const need = (await screen.findByText(TITLE, { selector: "article h2" })).closest("article") as HTMLElement;
    const press = await within(need).findByRole("button", { name: "It was me" });
    await act(async () => fireEvent.click(press));
    return within(screen.getByRole("dialog"));
  };
  const yes = async (dialog: Awaited<ReturnType<typeof ask>>) => act(async () => fireEvent.click(dialog.getByRole("button", { name: "It was me" })));

  it.each(["device", "client"] as const)("asks for the challenge, then the passkey, then sends exactly the action for a %s, and the item goes", async (kind) => {
    routes = {};
    const dialog = await ask(kind);
    expect(dialog.getByRole("heading", { name: `Confirm this ${kind}?` })).toBeTruthy();
    expect(dialog.getByText("The Inbox stops showing it. It gives no access and takes none away.")).toBeTruthy();
    expect(dialog.getByText("Your passkey signs this.")).toBeTruthy();
    expect([dialog.queryByText(/Runs:/), sent()]).toEqual([null, []]);
    await yes(dialog);
    expect(await dialog.findByText("Confirmed.")).toBeTruthy();
    expect(dialog.queryByText(/Ran:/)).toBeNull();
    const action = { id: "settle-notice", notice: `${kind}:${ID}` };
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual([
      { path: challenge, body: { action: { kind: "admin", action } } },
      { path: "/api/admin/devices", body: { action, assertion: { id: "fake-assertion" } } },
    ]);
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "It was me" })).toBeNull());
  });

  it("sends nothing on Cancel", async () => {
    routes = {};
    const dialog = await ask();
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Cancel" })));
    expect(sent()).toEqual([]);
  });

  it("shows no button for an item that names no device or client", async () => {
    routes = {
      "GET /api/decisions": { decisions: [], passkey: true, ...(remote ? { remote, full: true } : {}) },
      "GET /api/now": nowView({ needsYou: [{ kind: "access", id: `device:${ID}`, label: "New device", title: TITLE, text: "It was added.", link: "/settings?section=access", actions: [{ id: "settle-notice", label: "It was me" }] }] }),
    };
    render(<App remote={remote} />);
    const need = (await screen.findByText(TITLE, { selector: "article h2" })).closest("article") as HTMLElement;
    expect(await within(need).findByRole("link", { name: "Open Access" })).toBeTruthy();
    expect(within(need).queryByRole("button", { name: "It was me" })).toBeNull();
  });

  it("says that nothing was confirmed after a refusal, a cancelled prompt and a passkey check that failed", async () => {
    routes = { "POST /api/admin/devices": () => error(409, "this device is new itself") };
    const refused = await ask();
    await yes(refused);
    expect(await refused.findByText("Result: Nothing was confirmed: this device is new itself")).toBeTruthy();
    expect(refused.queryByText(/Ran:/)).toBeNull();
    cleanup();

    calls.length = 0;
    prompt.mockRejectedValueOnce(dismissed());
    const cancelled = await ask();
    await yes(cancelled);
    expect(await cancelled.findByText(/Nothing was confirmed: The operation/)).toBeTruthy();
    expect(sent().map((c) => c.path)).toEqual([challenge]);
    cleanup();

    calls.length = 0;
    routes = { "GET /api/admin/config": () => error(500, "internal error") };
    const unread = await ask();
    expect(await unread.findByText(/Nothing was confirmed: /)).toBeTruthy();
    expect([unread.queryByRole("button", { name: "It was me" }), sent()]).toEqual([null, []]);
  });

  it("does not claim that nothing was confirmed after a server error or a lost answer", async () => {
    for (const answer of [() => error(500, "internal error"), () => { throw new Error("internal error"); }]) {
      routes = { "POST /api/admin/devices": answer };
      const dialog = await ask();
      await yes(dialog);
      expect(await dialog.findByText("Result: It is not clear whether it was confirmed: internal error")).toBeTruthy();
      cleanup();
    }
  });
});
